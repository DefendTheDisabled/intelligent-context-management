import { link, lstat, readdir, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
    ARCHIVE_SUFFIX,
    RECOVERY_SUFFIX,
    formatRecoveryName,
    parseArchiveName,
    parseSnapshotName,
} from "../log-paths"
import { archiveDetachedGeneration, hashFile } from "./archive-writer"
import { readArchiveHeaderIndex, verifySnapshotArchive } from "./archive-verifier"
import type { ArchiveHeaderReadResult } from "./archive-verifier"
import { MILLISECONDS_PER_DAY, STALE_STAGING_TEMP_MINUTES } from "./constants"
import { findDuplicateInteriorKeys } from "./detectors"
import {
    assertExistingPathConfined,
    assertLexicallyInside,
    isErrno,
    isIoFailure,
} from "./path-confinement"
import type { QuarantineRegistry } from "./quarantine"
import {
    parseStagingDirectoryName,
    parseStagingTempName,
    performGuardedRemoval,
    readIdentity,
} from "./removal"
import type { Identity } from "./removal"
import { sameIncarnation } from "./object-identity"
import type { UnresolvedStagingRecord } from "./sweep-state"
import type { ArchiveManifest, ArchiveVerifierOptions, MaintenanceLogger } from "./types"

/**
 * §5.3.7 — the staging root's lifecycle, its disposition partition, and its two
 * postconditions.
 *
 * **Reconciliation runs first, every sweep**, before any new detachment anywhere
 * in the corpus. That ordering is not a preference: detaching into a staging
 * root that already holds unresolved work is how an unbounded set is built one
 * sweep at a time.
 *
 * **A generation's artifacts sit in two places, so reconciliation gathers from
 * both.** Detached originals and the unverified temp live in
 * `staging/<sessionId>.<uuid>/`; the recovery copy and the final archive live in
 * `context/`. The join is required rather than tidy: the R5-B1 window — copy
 * present, final lost, originals already reaped — leaves *nothing at all* in
 * staging, so a staging-only enumeration would never see it and the one recovery
 * path D-15 exists to provide would be unreachable.
 *
 * **Classification is by the most advanced durable artifact present** —
 * `final > verified copy > unverified temp > none` — crossed with whether
 * detached originals survive. That ordering makes the rows mutually exclusive
 * *by construction* rather than by inspection. Revision 12 proved its table a
 * partition and the defect survived anyway, because disjointness was never the
 * missing property: the ambiguity was in the **state list**, not the table.
 */

/** Bounded reclassification: row 3 -> row 1 -> done is the longest real chain. */
const MAX_DISPOSITION_PASSES = 5

export interface GenerationArtifacts {
    generation: string
    sessionId: string
    firstKey: string
    lastKey: string
    finalPath: string | null
    recoveryPath: string | null
    stagingDirectory: string | null
    survivingOriginals: string[]
    tempNames: string[]
    malformedReason: string | null
}

export type DispositionRow = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8

/**
 * Exactly one row matches any state §5.3.1 can leave behind. The switch is
 * rank-ordered and exhaustive, so disjointness holds by construction.
 */
export function classifyGeneration(artifacts: GenerationArtifacts): DispositionRow {
    if (artifacts.malformedReason !== null) return 8
    const originals = artifacts.survivingOriginals.length > 0
    const temps = artifacts.tempNames.length > 0

    if (artifacts.finalPath !== null) return originals ? 1 : 2
    if (artifacts.recoveryPath !== null) return 3
    if (temps) return originals ? 4 : 5
    return originals ? 6 : 7
}

export interface ReconcileContext {
    logRoot: string
    contextDirectory: string
    stagingRoot: string
    retainDays: number
    now: Date
    quarantine: QuarantineRegistry
    logger: MaintenanceLogger
    verifier?: ArchiveVerifierOptions
    reportFailure: (message: string, data?: unknown) => void
    beat: (phase: "archiving" | "expiring" | "checking") => Promise<void>
    /**
     * `attemptKey()` entries for every `(generation, stagingDirectory)` pair
     * whose manifest **this run** built from **those very objects** — the only
     * provenance under which the name-only staging↔archive join is sound. The
     * sweeper owns the set and adds to it as it archives, so the same object
     * survives both `reconcileCorpus` calls in one sweep.
     */
    sameAttemptArchives: Set<string>
}

/**
 * Keyed on the staging directory, never the generation alone. Two staging
 * directories can resolve to one generation (that is the collision case), and
 * exempting the second because this run archived the first is precisely the
 * mistake this check exists to catch. `<sessionId>.<uuid>` makes the pair
 * unique per attempt. **The key is exact and never normalised**: a miss costs
 * one hash per surviving original, while a false hit skips the check.
 */
export function attemptKey(generation: string, stagingDirectory: string | null): string {
    return `${generation}\u0000${stagingDirectory ?? ""}`
}

export interface GenerationOutcome {
    generation: string
    sessionId: string
    row: DispositionRow
    resolution: "reaped" | "complete" | "retried" | "removed" | "quarantined" | "unresolved"
    detail?: string
}

export interface ReconcileResult {
    outcomes: GenerationOutcome[]
    unresolved: UnresolvedStagingRecord[]
    sessionsWithUnresolvedStaging: Set<string>
    reaped: number
    archived: number
    quarantined: number
    /**
     * Generations this pass archived. A generation archived while already past
     * `retainDays` becomes expiry-eligible only on a **later** sweep, never the
     * one that archived it (D-16), so the caller excludes these from step 4.
     */
    archivedGenerations: string[]
}

interface ContextArtifactIndex {
    /**
     * `identity` comes from the **same open handle** the manifest was read out
     * of (`ArchiveHeaderReadResult.identity`), so a grant derived from this
     * entry names the object its manifest and endpoints came from rather than
     * the pathname they were read through.
     *
     * "Beside the header read" was not enough, and the distinction is the whole
     * of this note. Two resolutions of one pathname — `readArchiveHeaderIndex`
     * then `readIdentity` — admit a replacement *between* them, and the entry
     * that results is internally false before any consumer touches it:
     * `{ manifest: X, identity: Y }`. The expiry grant built from it then names
     * Y while the survivorship and age tests that authorised it were computed
     * from X's manifest, and `unlinkConfined` faithfully confirms Y. One
     * resolution has no between.
     */
    finals: Map<
        string,
        {
            path: string
            manifest: ArchiveManifest | null
            error: string | null
            identity: Identity | null
        }
    >
    recoveries: Map<string, { path: string; manifest: ArchiveManifest | null }>
}

interface StagingScan {
    path: string
    name: string
    sessionId: string
    originals: string[]
    temps: string[]
    unrecognized: string[]
}

function generationBounds(generation: string): { sessionId: string; firstKey: string; lastKey: string } | null {
    const parsed = parseArchiveName(`${generation}${ARCHIVE_SUFFIX}`)
    return parsed === null
        ? null
        : { sessionId: parsed.sessionId, firstKey: parsed.firstKey, lastKey: parsed.lastKey }
}

export interface ContextIndexHooks {
    /**
     * Test-only barrier between the header read and the entry it produces.
     * T-76 replaces the pathname here to prove the recorded identity is the
     * *opened object's* rather than the name's current occupant; production
     * leaves it absent.
     */
    afterHeaderRead?: (path: string) => Promise<void>
}

export async function indexContextArtifacts(
    logRoot: string,
    contextDirectory: string,
    hooks?: ContextIndexHooks,
): Promise<ContextArtifactIndex> {
    const finals: ContextArtifactIndex["finals"] = new Map()
    const recoveries: ContextArtifactIndex["recoveries"] = new Map()
    try {
        await assertExistingPathConfined(logRoot, contextDirectory)
    } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error
        // CP-ctx-072 E1: only the context folder itself may be absent. A
        // missing root/ancestor or a linked parent is still an error, and an
        // empty context index must not skip the separate staging scan.
        await assertExistingPathConfined(logRoot, dirname(contextDirectory))
        try {
            await lstat(contextDirectory)
        } catch (missing) {
            if (isErrno(missing, "ENOENT")) return { finals, recoveries }
            throw missing
        }
        throw error
    }

    for (const entry of await readdir(contextDirectory, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const path = join(contextDirectory, entry.name)
        assertLexicallyInside(logRoot, path)

        if (parseArchiveName(entry.name) !== null) {
            const generation = entry.name.slice(0, -ARCHIVE_SUFFIX.length)
            try {
                const header = await readArchiveHeaderIndex(path)
                await hooks?.afterHeaderRead?.(path)
                finals.set(generation, {
                    path,
                    manifest: header.manifest,
                    error: null,
                    identity: header.identity,
                })
            } catch (error) {
                finals.set(generation, {
                    path,
                    manifest: null,
                    error: error instanceof Error ? error.message : String(error),
                    identity: null,
                })
            }
            continue
        }

        if (entry.name.endsWith(RECOVERY_SUFFIX)) {
            const generation = entry.name.slice(0, -RECOVERY_SUFFIX.length)
            if (generationBounds(generation) === null) continue
            let manifest: ArchiveManifest | null = null
            try {
                manifest = (await readArchiveHeaderIndex(path)).manifest
            } catch {
                manifest = null
            }
            recoveries.set(generation, { path, manifest })
        }
    }
    return { finals, recoveries }
}

async function scanStagingRoot(logRoot: string, stagingRoot: string): Promise<StagingScan[]> {
    let entries
    try {
        await assertExistingPathConfined(logRoot, stagingRoot)
        entries = await readdir(stagingRoot, { withFileTypes: true })
    } catch (error) {
        if (isErrno(error, "ENOENT")) return []
        throw error
    }

    const scans: StagingScan[] = []
    for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const parsed = parseStagingDirectoryName(entry.name)
        const path = join(stagingRoot, entry.name)
        assertLexicallyInside(logRoot, path)
        if (parsed === null) {
            scans.push({
                path,
                name: entry.name,
                sessionId: entry.name,
                originals: [],
                temps: [],
                unrecognized: [entry.name],
            })
            continue
        }

        const originals: string[] = []
        const temps: string[] = []
        const unrecognized: string[] = []
        for (const child of await readdir(path, { withFileTypes: true })) {
            if (!child.isFile()) {
                unrecognized.push(child.name)
                continue
            }
            if (parseSnapshotName(child.name) !== null) originals.push(child.name)
            else if (parseStagingTempName(child.name) !== null) temps.push(child.name)
            else unrecognized.push(child.name)
        }
        originals.sort()
        scans.push({ path, name: entry.name, sessionId: parsed.sessionId, originals, temps, unrecognized })
    }
    return scans
}

function manifestCovers(manifest: ArchiveManifest | null, names: readonly string[]): boolean {
    if (manifest === null || names.length === 0) return false
    const members = new Set(manifest.files.map((file) => file.name))
    return names.every((name) => members.has(name))
}

/**
 * Resolve which generation a staging directory belongs to. A partial REAP leaves
 * a *subset*, so the surviving members' own endpoints are not the generation's —
 * the join must go through exact manifest membership.
 */
function resolveStagingGeneration(scan: StagingScan, index: ContextArtifactIndex): string | null {
    if (scan.temps.length > 0) {
        const fromTemps = [...new Set(scan.temps.map((name) => parseStagingTempName(name)!))]
        const anchored = fromTemps.find(
            (generation) => index.finals.has(generation) || index.recoveries.has(generation),
        )
        return anchored ?? fromTemps[0]
    }
    if (scan.originals.length === 0) return null

    for (const [generation, entry] of index.finals) {
        const bounds = generationBounds(generation)
        if (bounds?.sessionId !== scan.sessionId) continue
        if (manifestCovers(entry.manifest, scan.originals)) return generation
    }
    for (const [generation, entry] of index.recoveries) {
        const bounds = generationBounds(generation)
        if (bounds?.sessionId !== scan.sessionId) continue
        if (manifestCovers(entry.manifest, scan.originals)) return generation
    }

    const firstKey = parseSnapshotName(scan.originals[0])
    const lastKey = parseSnapshotName(scan.originals[scan.originals.length - 1])
    if (firstKey === null || lastKey === null) return null
    return `${scan.sessionId}.${firstKey}__${lastKey}`
}

export async function gatherGenerations(
    logRoot: string,
    contextDirectory: string,
    stagingRoot: string,
): Promise<{ generations: GenerationArtifacts[]; emptyStagingDirectories: StagingScan[]; index: ContextArtifactIndex }> {
    const index = await indexContextArtifacts(logRoot, contextDirectory)
    const staging = await scanStagingRoot(logRoot, stagingRoot)
    const byGeneration = new Map<string, GenerationArtifacts>()
    const emptyStagingDirectories: StagingScan[] = []

    const ensure = (generation: string, malformedReason: string | null = null): GenerationArtifacts | null => {
        const bounds = generationBounds(generation)
        if (bounds === null) return null
        const existing = byGeneration.get(generation)
        if (existing !== undefined) return existing
        const created: GenerationArtifacts = {
            generation,
            sessionId: bounds.sessionId,
            firstKey: bounds.firstKey,
            lastKey: bounds.lastKey,
            finalPath: index.finals.get(generation)?.path ?? null,
            recoveryPath: index.recoveries.get(generation)?.path ?? null,
            stagingDirectory: null,
            survivingOriginals: [],
            tempNames: [],
            malformedReason,
        }
        byGeneration.set(generation, created)
        return created
    }

    for (const generation of index.finals.keys()) ensure(generation)
    for (const generation of index.recoveries.keys()) ensure(generation)

    for (const scan of staging) {
        if (scan.unrecognized.length > 0) {
            const generation = resolveStagingGeneration(scan, index) ?? `${scan.sessionId}.unparsed`
            const record = ensure(generation, `unclassifiable staging entries: ${scan.unrecognized.join(", ")}`)
            if (record === null) {
                // A staging directory whose own name does not parse: row 8, and
                // it cannot be keyed by generation at all.
                byGeneration.set(`::malformed::${scan.name}`, {
                    generation: scan.name,
                    sessionId: scan.sessionId,
                    firstKey: "",
                    lastKey: "",
                    finalPath: null,
                    recoveryPath: null,
                    stagingDirectory: scan.path,
                    survivingOriginals: scan.originals,
                    tempNames: scan.temps,
                    malformedReason: `unclassifiable staging directory: ${scan.name}`,
                })
                continue
            }
            record.stagingDirectory = scan.path
            record.survivingOriginals = scan.originals
            record.tempNames = scan.temps
            record.malformedReason = `unclassifiable staging entries: ${scan.unrecognized.join(", ")}`
            continue
        }

        if (scan.originals.length === 0 && scan.temps.length === 0) {
            emptyStagingDirectories.push(scan)
            continue
        }

        const generation = resolveStagingGeneration(scan, index)
        if (generation === null) {
            emptyStagingDirectories.push(scan)
            continue
        }
        const record = ensure(generation)
        if (record === null) continue
        record.stagingDirectory = scan.path
        record.survivingOriginals = scan.originals
        record.tempNames = scan.temps
    }

    return { generations: [...byGeneration.values()], emptyStagingDirectories, index }
}

/**
 * **Postcondition 1 — the pair invariant.** Any row that leaves a verified final
 * standing ensures `<gen>.verified` is a second name for `<gen>.icmsnap`:
 * absent -> `fs.link` from the final; present but a different object -> unlink
 * and re-link. A correctly paired copy is by definition *not* a different
 * object, so this rule cannot reach a published-generation recovery name —
 * expiry remains its only unlink.
 */
/**
 * **There is no expiry-eligible exception, and one must not be re-added on an
 * age predicate.** §5.3.7's rationale for skipping restoration — "a *missing*
 * copy there is expiry in progress, and restoring it would resurrect a name the
 * same sweep is about to remove" — presumes the generation really is about to
 * be expired. Age alone does not establish that. Actual expiry (§5.3 step 4)
 * additionally requires that the generation is **not quarantined**, that **no
 * manifest member survives unreaped**, and that the archive's **manifest is
 * readable**; the last two are computed later in the sweep, after
 * reconciliation's own reaps have changed which members survive, so they are
 * not available here and cannot be guessed at.
 *
 * A predicate holding only the available conjuncts therefore skips restoration
 * for generations that will *not* expire, leaving them final-only. That is not
 * merely "a redundancy repair deferred": it is the D-15 pair standing down for
 * exactly as long as the generation is held back, and D-15 exists to survive
 * the loss of the final. Restoring unconditionally instead costs one `link()`
 * that step 4 unlinks moments later on the genuinely-expiring path — a metadata
 * operation on a rare path — and costs nothing at all on the common one, where
 * the pair is already intact and this returns `paired` without writing.
 */
/**
 * **`expectedFinal` binds this pairing to a *particular archive*.** Row 1 reads
 * a manifest, verifies the archive that manifest came out of, and proves its
 * surviving originals against it — then reaps on the strength of all three.
 * Every one of those steps addresses the final by **pathname**, so without an
 * object term the pairing and the reap are performed against whatever occupies
 * that pathname *now*, which need not be what was verified.
 *
 * **The window is not the §5.3.4 residual.** That residual is the unclosable
 * gap between one `lstat` and the `unlink` beside it. This one spans full
 * archive verification — every frame decompressed and hashed — plus the digest
 * proof, the duplicate-key scan, and the heartbeats between them: unbounded in
 * the archive's size, and wide enough for an ordinary peer to expire the
 * verified archive and for a successor to be published at the identical
 * bounds-derived name. The reap that follows then destroys detached originals
 * that matched the archive which is no longer there.
 *
 * Checking it *here* is not incidental placement. The final's identity is
 * already read on this line for the pairing itself, so the binding costs no
 * syscall; this runs immediately before the reap and its `failed` result
 * already gates it; and the same check protects the pair operation below, which
 * would otherwise unlink the verified archive's recovery name and re-link the
 * successor's — destroying D-15's redundancy in the window D-15 exists to hold.
 * Row 2 has no reap and no verified archive to name, so it passes nothing and
 * is unchanged.
 */
async function ensurePairInvariant(
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
    expectedFinal?: Identity,
): Promise<"paired" | "restored" | "replaced" | "failed"> {
    if (artifacts.finalPath === null) return "failed"

    const recoveryPath = join(context.contextDirectory, formatRecoveryName(`${artifacts.generation}${ARCHIVE_SUFFIX}`))
    const finalIdentity = await readIdentity(artifacts.finalPath)
    if (finalIdentity === null) {
        context.reportFailure("pair invariant could not read the final's identity — failing closed", {
            generation: artifacts.generation,
        })
        return "failed"
    }
    if (expectedFinal !== undefined && !sameIncarnation(expectedFinal, finalIdentity)) {
        // Refuse and reclassify: the next sweep re-reads the header, re-verifies
        // whatever is published, and re-proves the originals against *that*.
        context.reportFailure(
            "the object published at this generation is not the archive that was verified — refusing to pair or reap against it",
            { generation: artifacts.generation },
        )
        return "failed"
    }

    const occupant = await readIdentity(recoveryPath)
    // These are sequential, unpinned reads. Pairing success authorizes REAP,
    // so it needs the incarnation check too, not the conservative inode veto.
    if (occupant !== null && sameIncarnation(finalIdentity, occupant)) return "paired"

    if (occupant === null) {
        let present = true
        try {
            await lstat(recoveryPath)
        } catch (error) {
            if (isErrno(error, "ENOENT")) present = false
            else throw error
        }
        if (present) {
            // Identity unavailable or zero: never treat that as established
            // sameness, and never unlink on a guess.
            context.reportFailure(
                "recovery name identity is unavailable — leaving the occupant in place and reporting",
                { generation: artifacts.generation },
            )
            return "failed"
        }
        // Restored unconditionally — see the note on this function for why no
        // age-derived expiry exception belongs here.
        try {
            await link(artifacts.finalPath, recoveryPath)
            return "restored"
        } catch (error) {
            if (isErrno(error, "EEXIST")) {
                // Something took the pathname between the `lstat` above — which
                // reported `ENOENT` — and this `link`. **`EEXIST` proves only
                // that the name is occupied, never that this final occupies
                // it.** Returning `paired` here asserted the exact property
                // postcondition 1 exists to establish, and the reap downstream
                // then proceeds on that assertion. Re-read and compare instead;
                // on a foreign object leave it in place and report, so the next
                // sweep observes it as a wrong-object occupant and takes the
                // guarded repair rather than this one unlinking on a race.
                const raced = await readIdentity(recoveryPath)
                if (raced !== null && sameIncarnation(finalIdentity, raced)) return "paired"
                context.reportFailure(
                    "pair invariant lost a race for the recovery name and the occupant is not this final — leaving it and reporting",
                    { generation: artifacts.generation },
                )
                return "failed"
            }
            context.reportFailure("pair invariant could not restore the recovery name", {
                generation: artifacts.generation,
                error: error instanceof Error ? error.message : String(error),
            })
            return "failed"
        }
    }

    const removal = await performGuardedRemoval({
        class: "wrong-object-occupant",
        logRoot: context.logRoot,
        contextDirectory: context.contextDirectory,
        generation: artifacts.generation,
        finalPath: artifacts.finalPath,
        occupantIdentity: occupant,
    })
    if (removal.status === "refused") {
        context.reportFailure("pair-invariant repair refused by the destructive gate", {
            generation: artifacts.generation,
            reason: removal.reason,
        })
        return "failed"
    }
    try {
        await link(artifacts.finalPath, recoveryPath)
        return "replaced"
    } catch (error) {
        context.reportFailure("pair invariant could not re-link the recovery name after repair", {
            generation: artifacts.generation,
            error: error instanceof Error ? error.message : String(error),
        })
        return "failed"
    }
}

/**
 * **Prove the join before REAP — on the *recovery* join only.**
 *
 * `manifestCovers()` attributes a staging directory to an archive by **name
 * membership**, and `applyPublishedRow`'s pre-REAP `foreign` test is name-only
 * too. Within a single attempt that is sound: this run detached these very
 * objects, hashed them, and wrote the manifest *from* them (D-14), so the
 * name → bytes binding is one it established itself. **Across a crash-recovery
 * join it is not.** There the manifest comes from an *archive header* while the
 * objects come from a *directory scan*, and nothing establishes that the
 * surviving object's bytes are the bytes in the archived frame.
 *
 * **The schedule needs no adversary — two ordinary sweepers.** A and B freeze
 * object X at pathname K; B passes its identity check and pauses (the window
 * T-70 asserts is real and permitted); A detaches X, vacating K; a
 * backward-clock producer publishes a *different* object Y at the now-free K;
 * B's authorised rename transfers Y into B's staging; A publishes the archive
 * holding X; B crashes. The next sweep maps B's staging to A's archive
 * **because Y's name is in its manifest**, verifies that archive — which passes,
 * being internally consistent — finds no foreign *filename*, and reaps Y: bytes
 * that were never archived and exist nowhere else. A second route needs no
 * backward clock at all: after a differing-manifest `EEXIST` the attempt
 * correctly retains its colliding staging originals, and the next
 * reconciliation maps them back to the occupant final by name.
 *
 * **This is not the pre-unlink re-hash Revision 18 retired (D-6), and must not
 * be deleted on its reasoning.** That check ran on *every* reap, immediately
 * before `unlink`, inside the attempt that had just built the manifest, and its
 * only load-bearing rationale was **staging-root tampering** — a same-user
 * adversary explicitly outside the threat model. This one runs *only* where
 * provenance is absent, and closes a **legitimate ambiguity between two
 * ordinary ICM sweepers**. The scoping is what keeps Revision 18's economics on
 * the steady-state path, where every reap is same-attempt.
 *
 * **Stated at its actual strength.** `verifySnapshotArchive` has already proven
 * the manifest describes the archive's real contents, so a digest match against
 * the manifest *is* a match against the archived bytes. It remains
 * check-then-act and claims no more: the only actor that could swap bytes
 * underneath it is one already able to write inside the staging root — the same
 * out-of-model adversary above. A peer *sweeper* cannot make it wrong; if a
 * peer reaps the object first the unlink returns `ENOENT`, which reconciliation
 * already treats as reclassification rather than loss.
 */
async function findDivergentOriginals(
    artifacts: GenerationArtifacts,
    manifest: ArchiveManifest,
): Promise<{ divergent: string[]; unreadable: string[]; matched: number }> {
    const expected = new Map(manifest.files.map((file) => [file.name, file]))
    const divergent: string[] = []
    const unreadable: string[] = []
    let matched = 0
    for (const name of artifacts.survivingOriginals) {
        const entry = expected.get(name)
        if (entry === undefined) {
            divergent.push(`${name}: not a manifest member`)
            continue
        }
        let actual: { bytes: number; sha256: string }
        try {
            actual = await hashFile(join(artifacts.stagingDirectory!, name))
        } catch (error) {
            // A peer's completed reap is reclassification, not divergence.
            if (isErrno(error, "ENOENT")) continue
            unreadable.push(
                `${name}: unreadable (${error instanceof Error ? error.message : String(error)})`,
            )
            continue
        }
        if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) {
            divergent.push(
                `${name}: staging holds ${actual.bytes}B/${actual.sha256.slice(0, 12)} but the archived frame is ${entry.bytes}B/${entry.sha256.slice(0, 12)}`,
            )
        } else matched += 1
    }
    return { divergent, unreadable, matched }
}

/**
 * **Postcondition 2 — dominated artifacts are debris.** Rank
 * `final > verified copy > unverified temp`. Detached originals are **never**
 * debris — they are governed by the reap gate alone. Debris removal never runs
 * on a quarantine path, where a temp may still be the salvageable remains of an
 * attempt.
 */
async function clearDominatedArtifacts(
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
): Promise<void> {
    if (artifacts.finalPath === null && artifacts.recoveryPath === null) return
    if (artifacts.stagingDirectory === null) return
    for (const name of artifacts.tempNames) {
        const outcome = await performGuardedRemoval({
            class: "staging-temp",
            logRoot: context.logRoot,
            stagingDirectory: artifacts.stagingDirectory,
            name,
        })
        if (outcome.status === "refused") {
            context.reportFailure("dominated temp removal refused by the destructive gate", {
                generation: artifacts.generation,
                name,
                reason: outcome.reason,
            })
        }
    }
    artifacts.tempNames = []
}

async function isStale(path: string, now: Date): Promise<boolean> {
    try {
        const stats = await stat(path)
        return now.getTime() - stats.mtimeMs > STALE_STAGING_TEMP_MINUTES * 60 * 1000
    } catch {
        return false
    }
}

async function removeStagingDirectoryIfEmpty(
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
): Promise<void> {
    if (artifacts.stagingDirectory === null) return
    const name = artifacts.stagingDirectory.slice(context.stagingRoot.length + 1)
    const outcome = await performGuardedRemoval({
        class: "staging-directory",
        logRoot: context.logRoot,
        stagingRoot: context.stagingRoot,
        name,
    })
    if (outcome.status === "removed" || outcome.status === "absent") {
        artifacts.stagingDirectory = null
    }
}

async function quarantineGeneration(
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
    reasonCode: Parameters<QuarantineRegistry["record"]>[0]["reasonCode"],
    reason: string,
): Promise<void> {
    let bytes = 0
    if (artifacts.stagingDirectory !== null) {
        for (const name of artifacts.survivingOriginals) {
            try {
                bytes += (await stat(join(artifacts.stagingDirectory, name))).size
            } catch {
                // Counting is telemetry; a missing member does not block the record.
            }
        }
    }
    const lastKeyMs = Date.parse(
        artifacts.lastKey.replace(
            /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
            "$1T$2:$3:$4.$5Z",
        ),
    )
    context.quarantine.record({
        generation: artifacts.generation,
        sessionId: artifacts.sessionId,
        firstKey: artifacts.firstKey,
        lastKey: artifacts.lastKey,
        location: artifacts.stagingDirectory ?? "live-directory",
        bytes,
        ageDays: Number.isNaN(lastKeyMs)
            ? 0
            : (context.now.getTime() - lastKeyMs) / MILLISECONDS_PER_DAY,
        reasonCode,
        reason,
        at: context.now,
    })
    context.reportFailure(`generation quarantined: ${reason}`, {
        generation: artifacts.generation,
        reasonCode,
    })
}

type RowAction =
    | { status: "done"; resolution: GenerationOutcome["resolution"]; detail?: string }
    | { status: "reclassify" }
    | { status: "unresolved"; detail: string }

async function applyRow(
    row: DispositionRow,
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
): Promise<RowAction> {
    switch (row) {
        case 1:
            return await applyPublishedRow(artifacts, context)

        case 2: {
            if (context.quarantine.isRetryable(artifacts.generation)) {
                const result = await applyPublishedRow(artifacts, context)
                return result.status === "done" ? { ...result, resolution: "complete" } : result
            }
            // ARCHIVED — the generation is complete. Nothing is unlinked here but
            // debris, and no confirmation step exists.
            await ensurePairInvariant(artifacts, context)
            await clearDominatedArtifacts(artifacts, context)
            await removeStagingDirectoryIfEmpty(artifacts, context)
            return { status: "done", resolution: "complete" }
        }

        case 3: {
            // VERIFIED, or the R5-B1 window after REAP: publish from the recovery
            // copy, then re-enter the partition.
            const finalPath = join(context.contextDirectory, `${artifacts.generation}${ARCHIVE_SUFFIX}`)
            try {
                await link(artifacts.recoveryPath!, finalPath)
            } catch (error) {
                if (!isErrno(error, "EEXIST")) {
                    await quarantineGeneration(
                        artifacts,
                        context,
                        isIoFailure(error) ? "io-failure" : "archive-attempt-failed",
                        `could not publish from the recovery name: ${error instanceof Error ? error.message : String(error)}`,
                    )
                    return { status: "unresolved", detail: "republish failed" }
                }
            }
            return { status: "reclassify" }
        }

        case 4: {
            const staleTemps: string[] = []
            for (const name of artifacts.tempNames) {
                if (await isStale(join(artifacts.stagingDirectory!, name), context.now)) {
                    staleTemps.push(name)
                }
            }
            if (staleTemps.length === 0) {
                return {
                    status: "unresolved",
                    detail: "an unverified staging temp has not reached the stale threshold",
                }
            }
            for (const name of staleTemps) {
                // Age is a sound criterion *here*: discarding a temp another
                // process is still writing costs recompression, never data,
                // because the detached originals are intact beside it. D-17/D-18
                // forbid age standing in for writer quiescence only where the
                // consequence is destroying the only copy.
                const outcome = await performGuardedRemoval({
                    class: "staging-temp",
                    logRoot: context.logRoot,
                    stagingDirectory: artifacts.stagingDirectory!,
                    name,
                })
                if (outcome.status === "refused") {
                    context.reportFailure("stale temp removal refused by the destructive gate", {
                        generation: artifacts.generation,
                        name,
                        reason: outcome.reason,
                    })
                    return { status: "unresolved", detail: "stale temp could not be discarded" }
                }
            }
            artifacts.tempNames = artifacts.tempNames.filter((name) => !staleTemps.includes(name))
            return { status: "reclassify" }
        }

        case 5: {
            // A temp without originals would mean a reap preceded verification,
            // which §5.3.1 does not permit. Treat it as evidence of an unmodelled
            // state rather than dispositioning it.
            await quarantineGeneration(
                artifacts,
                context,
                "malformed-staging-entry",
                "an unverified temp survives with no detached originals, which no transition can produce",
            )
            return { status: "unresolved", detail: "unmodelled staging state" }
        }

        case 6: {
            await context.beat("archiving")
            const result = await archiveDetachedGeneration({
                logRoot: context.logRoot,
                contextDirectory: context.contextDirectory,
                stagingDirectory: artifacts.stagingDirectory!,
                sessionId: artifacts.sessionId,
                logger: context.logger,
                verifier: context.verifier,
            })
            if (result.status === "failed") {
                await quarantineGeneration(
                    artifacts,
                    context,
                    result.ioFailure
                        ? "io-failure"
                        : result.reason === "publication-collision" ||
                            result.reason === "promotion-collision" ||
                            result.reason === "duplicate-frame-name" ||
                            result.reason === "existing-archive-unreadable"
                          ? "archive-identity-collision"
                          : "archive-attempt-failed",
                    `${result.reason}: ${result.error}`,
                )
                return { status: "unresolved", detail: result.reason }
            }
            const published = result.archiveName.slice(0, -ARCHIVE_SUFFIX.length)
            // This run built `published`'s manifest by hashing exactly the
            // objects in this staging directory, so the reap that follows the
            // reclassify needs no digest proof.
            context.sameAttemptArchives.add(attemptKey(published, artifacts.stagingDirectory))
            return { status: "reclassify" }
        }

        case 7: {
            await removeStagingDirectoryIfEmpty(artifacts, context)
            return { status: "done", resolution: "removed" }
        }

        case 8: {
            await quarantineGeneration(
                artifacts,
                context,
                "malformed-staging-entry",
                artifacts.malformedReason ?? "unclassifiable staging entry",
            )
            return { status: "unresolved", detail: "malformed staging entry" }
        }

        default: {
            const exhaustive: never = row
            throw new Error(`unreachable disposition row ${String(exhaustive)}`)
        }
    }
}

async function applyPublishedRow(
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
): Promise<RowAction> {
    const finalPath = artifacts.finalPath!
    let header: ArchiveHeaderReadResult
    try {
        header = await readArchiveHeaderIndex(finalPath)
    } catch (error) {
        await quarantineGeneration(
            artifacts,
            context,
            isIoFailure(error) ? "io-failure" : "archive-identity-collision",
            `published archive header is unreadable: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { status: "unresolved", detail: "unreadable final" }
    }
    const manifest = header.manifest
    // The object this manifest was read out of, from the same handle. Every
    // step below addresses the final by pathname; this is the only term that
    // says *which archive* they are addressing.
    const verifiedFinal = header.identity
    if (verifiedFinal === null) {
        // Nothing to bind the verification and the reap to. Retain and report
        // rather than reap against a pathname.
        context.reportFailure(
            "the published archive's identity could not be established — retaining the detached originals rather than reaping",
            { generation: artifacts.generation },
        )
        return { status: "unresolved", detail: "no final identity" }
    }

    // A published archive must be verified **in full** before a surviving subset
    // licenses a reap: a subset match alone cannot prove the archive holds the
    // frames that did *not* survive.
    await context.beat("archiving")
    try {
        await verifySnapshotArchive(finalPath, manifest, context.verifier)
    } catch (error) {
        await quarantineGeneration(
            artifacts,
            context,
            isIoFailure(error) ? "io-failure" : "archive-identity-collision",
            `published archive failed full verification: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { status: "unresolved", detail: "verification failed" }
    }

    const members = new Set(manifest.files.map((file) => file.name))
    const foreign = artifacts.survivingOriginals.filter((name) => !members.has(name))
    if (foreign.length > 0) {
        await quarantineGeneration(
            artifacts,
            context,
            "malformed-staging-entry",
            `staging holds ${foreign.length} object(s) outside this generation's manifest`,
        )
        return { status: "unresolved", detail: "staging holds non-members" }
    }

    // The membership test above is by *name*. That is sound only where this run
    // built the manifest from these very objects; on a recovery join the bytes
    // must be proven. See `findDivergentOriginals` for the schedule this closes
    // and for why it is not the re-hash D-6 retired.
    let provedOriginals = context.sameAttemptArchives.has(
        attemptKey(artifacts.generation, artifacts.stagingDirectory),
    )
    if (!provedOriginals) {
        await context.beat("checking")
        const { divergent, unreadable, matched } = await findDivergentOriginals(artifacts, manifest)
        if (divergent.length > 0) {
            await quarantineGeneration(
                artifacts,
                context,
                "malformed-staging-entry",
                `${divergent.length} surviving original(s) diverge from the archived frame of the same name — ${divergent.join("; ")}`,
            )
            // Retain both: the originals are the only copy of their bytes, and
            // a quarantined generation is not expiry-eligible, so its archive
            // stands too.
            return { status: "unresolved", detail: "recovery join divergence" }
        }
        if (unreadable.length > 0) {
            await quarantineGeneration(artifacts, context, "io-failure", unreadable.join("; "))
            return { status: "unresolved", detail: "recovery originals unreadable" }
        }
        provedOriginals = matched > 0 && matched === artifacts.survivingOriginals.length
    }

    // The post-publication duplicate-key scan. Final links linearize, so a fresh
    // scan here closes what the racing pre-publication scan cannot.
    const duplicates = await findDuplicateInteriorKeys(
        context.logRoot,
        context.contextDirectory,
        artifacts.sessionId,
    )
    const involved = duplicates.filter((duplicate) =>
        duplicate.generations.includes(artifacts.generation),
    )
    if (involved.length > 0) {
        await quarantineGeneration(
            artifacts,
            context,
            "archive-identity-collision",
            `duplicate interior frame name(s) across this session's archives: ${involved
                .map((duplicate) => `${duplicate.frameName} in ${duplicate.generations.join(" + ")}`)
                .join("; ")}`,
        )
        // Retain the detached originals rather than reaping them.
        return { status: "unresolved", detail: "duplicate interior key" }
    }

    // Postcondition 1 runs *before* the reap, so D-15's recovery name exists
    // throughout the window it was created to cover — and its **result is
    // load-bearing**. Discarding it meant the reap proceeded even when the
    // recovery name could be neither confirmed nor repaired, destroying the
    // redundancy in exactly the window it exists to hold. Every non-`failed`
    // outcome leaves the pair standing, so the reap below is gated on an
    // established pair and never on an assumption about one.
    //
    // It is also where the archive verified above is re-established as the
    // archive still published here — closing the whole span from the header
    // read to the pairing check. Creation-time resolution/restores and the
    // accepted check-to-action gap remain; this is not an atomic handle binding.
    const pairing = await ensurePairInvariant(artifacts, context, verifiedFinal)
    if (pairing === "failed") {
        context.reportFailure(
            "pair invariant could not be established — retaining the detached originals rather than reaping",
            { generation: artifacts.generation },
        )
        return { status: "unresolved", detail: "pair invariant failed" }
    }

    for (const name of artifacts.survivingOriginals) {
        const outcome = await performGuardedRemoval({
            class: "detached-original",
            logRoot: context.logRoot,
            stagingDirectory: artifacts.stagingDirectory!,
            name,
        })
        if (outcome.status === "refused") {
            context.reportFailure("reap refused by the destructive gate", {
                generation: artifacts.generation,
                name,
                reason: outcome.reason,
            })
            return { status: "unresolved", detail: "reap refused" }
        }
    }
    artifacts.survivingOriginals = []

    await clearDominatedArtifacts(artifacts, context)
    await removeStagingDirectoryIfEmpty(artifacts, context)
    if (provedOriginals || context.quarantine.isRetryable(artifacts.generation))
        context.quarantine.clear(artifacts.generation)
    return { status: "done", resolution: "reaped" }
}

async function regather(
    artifacts: GenerationArtifacts,
    context: ReconcileContext,
): Promise<GenerationArtifacts> {
    const { generations } = await gatherGenerations(
        context.logRoot,
        context.contextDirectory,
        context.stagingRoot,
    )
    return (
        generations.find((candidate) => candidate.generation === artifacts.generation) ?? {
            ...artifacts,
            finalPath: null,
            recoveryPath: null,
            survivingOriginals: [],
            tempNames: [],
            stagingDirectory: null,
        }
    )
}

export async function reconcileCorpus(context: ReconcileContext): Promise<ReconcileResult> {
    const { generations, emptyStagingDirectories } = await gatherGenerations(
        context.logRoot,
        context.contextDirectory,
        context.stagingRoot,
    )

    for (const scan of emptyStagingDirectories) {
        // Row 7: post-REAP residue. It holds no data by construction, and an
        // empty set is not a generation to retry.
        await performGuardedRemoval({
            class: "staging-directory",
            logRoot: context.logRoot,
            stagingRoot: context.stagingRoot,
            name: scan.name,
        })
    }

    const outcomes: GenerationOutcome[] = []
    const unresolved: UnresolvedStagingRecord[] = []
    const sessionsWithUnresolvedStaging = new Set<string>()
    const archivedGenerations: string[] = []
    let reaped = 0
    let archived = 0
    let quarantined = 0

    for (const initial of generations) {
        await context.beat("checking")
        let artifacts = initial
        let outcome: GenerationOutcome | null = null

        for (let pass = 0; pass < MAX_DISPOSITION_PASSES; pass += 1) {
            const row = classifyGeneration(artifacts)
            let action: RowAction
            try {
                action = await applyRow(row, artifacts, context)
            } catch (error) {
                // An `ENOENT` or vanished artifact during reconciliation is
                // generation *reclassification*, never generic failure: a peer
                // sweeper's completion must be idempotent rather than a false
                // quarantine, which — because unresolved staging feeds
                // backpressure — could halt detachment corpus-wide over a
                // generation that completed correctly.
                if (isErrno(error, "ENOENT") && pass < MAX_DISPOSITION_PASSES - 1) {
                    artifacts = await regather(artifacts, context)
                    continue
                }
                throw error
            }

            if (action.status === "reclassify") {
                if (row === 6) {
                    archived += 1
                    archivedGenerations.push(artifacts.generation)
                }
                artifacts = await regather(artifacts, context)
                continue
            }
            if (action.status === "unresolved") {
                outcome = {
                    generation: artifacts.generation,
                    sessionId: artifacts.sessionId,
                    row,
                    resolution: "unresolved",
                    detail: action.detail,
                }
                break
            }
            if (action.resolution === "reaped") reaped += 1
            outcome = {
                generation: artifacts.generation,
                sessionId: artifacts.sessionId,
                row,
                resolution: action.resolution,
                detail: action.detail,
            }
            break
        }

        if (outcome === null) {
            outcome = {
                generation: artifacts.generation,
                sessionId: artifacts.sessionId,
                row: classifyGeneration(artifacts),
                resolution: "unresolved",
                detail: "reclassification did not converge",
            }
        }
        outcomes.push(outcome)

        if (outcome.resolution === "unresolved" && artifacts.stagingDirectory !== null) {
            let bytes = 0
            let oldestMs = context.now.getTime()
            for (const name of [...artifacts.survivingOriginals, ...artifacts.tempNames]) {
                try {
                    const stats = await stat(join(artifacts.stagingDirectory, name))
                    bytes += stats.size
                    oldestMs = Math.min(oldestMs, stats.mtimeMs)
                } catch {
                    // Telemetry only.
                }
            }
            unresolved.push({
                path: artifacts.stagingDirectory,
                bytes,
                oldestAgeDays: (context.now.getTime() - oldestMs) / MILLISECONDS_PER_DAY,
                reason: outcome.detail ?? "unresolved",
            })
            sessionsWithUnresolvedStaging.add(artifacts.sessionId)
        }
        if (context.quarantine.has(artifacts.generation)) quarantined += 1
    }

    return {
        outcomes,
        unresolved,
        sessionsWithUnresolvedStaging,
        reaped,
        archived,
        quarantined,
        archivedGenerations,
    }
}
