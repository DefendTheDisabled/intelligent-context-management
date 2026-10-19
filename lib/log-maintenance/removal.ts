import { lstat, readdir, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { ARCHIVE_SUFFIX, RECOVERY_SUFFIX, parseArchiveName, parseSnapshotName } from "../log-paths"
import {
    CONTEXT_DIRNAME,
    STAGING_DIRNAME,
    SWEEP_LOCK_FILENAME,
    TRANSIENT_FOLDER_REFUSAL_CODES,
} from "./constants"
import {
    assertExistingPathConfined,
    assertLexicallyInside,
    assertSafePathSegment,
    isErrno,
} from "./path-confinement"
import type { PromotionProvenance } from "./types"
import { identityFromStats, mayBeSameObject, sameIncarnation } from "./object-identity"
import type { ObjectIdentity } from "./object-identity"

/**
 * §5.3 step 5 — the class-directed destructive allowlist.
 *
 * Revisions 10–11 required every destructively-touched name to pass C-30's
 * snapshot filter, which rejects four legitimate ICM-owned classes and made
 * D-20's contract unsatisfiable. The gate is therefore per class: **every call
 * validates against its own class *and* the C-22 root**, and a name matching no
 * class is refused and reported rather than deleted.
 *
 * The three recovery-name classes all present the identical string
 * `<gen>.verified` inside `context/`, so the grammar alone cannot separate them
 * — a gate that validates only the name admits all three wherever it admits any.
 * What separates them is the **guard**, and each guard is evaluated here rather
 * than at the call site so the mechanical check is *"every recovery-name unlink
 * is one of three, at its own site."*
 *
 * A refusal is returned, never thrown: refusing one deletion must not abort a
 * sweep, and every refusal is reported.
 */

export type RemovalOutcome =
    | { status: "removed" }
    | { status: "absent" }
    /** `transient`: only the `empty-session-directory` class sets it (CP-ctx-071 C2). */
    | { status: "refused"; reason: string; transient?: boolean }

export interface ExpiryAuthorization {
    readonly kind: "expiry"
    readonly generation: string
    readonly activityAge: number
    readonly wallAge: number
    readonly retainDays: number
    /**
     * The archive this grant was actually derived from — the object whose
     * manifest was read, whose members were found not to survive, and whose
     * endpoints supplied the ages above.
     *
     * **Every other field is a reusable or derived value.** A generation, two
     * ages and a `retainDays` describe a *slot* in the corpus, not an occupant
     * of it, so a grant built from those alone authorizes unlinking whatever
     * currently sits at the bounds-derived pathname. A sweeper suspended
     * mid-expiry can resume after its archive was expired and a later
     * incarnation was published under the identical
     * `<sessionId>.<firstKey>__<lastKey>` name, and delete that instead.
     *
     * The pair invariant makes one identity sufficient for both unlinks:
     * `<gen>.verified` is a second name for `<gen>.icmsnap`, never a second
     * archive. Requiring the recovery name to *be* that object is therefore a
     * strengthening — a foreign occupant is refused and reported rather than
     * destroyed by an expiry that was never authorized against it.
     */
    readonly archiveIdentity: Identity
}

export type RemovalRequest =
    | {
          class: "detached-original"
          logRoot: string
          stagingDirectory: string
          name: string
      }
    | {
          class: "staging-temp"
          logRoot: string
          stagingDirectory: string
          name: string
      }
    | {
          /** EXPIRY only — the sole unlink of a published-generation recovery name. */
          class: "expiry-recovery-name"
          logRoot: string
          contextDirectory: string
          generation: string
          authorization: ExpiryAuthorization
      }
    | {
          /** Step 3f's quarantining branch only. */
          class: "attempt-owned-prepublication"
          logRoot: string
          contextDirectory: string
          generation: string
          provenance: PromotionProvenance
          detachedOriginalsSurvive: boolean
      }
    | {
          /** Postcondition 1's repair only. */
          class: "wrong-object-occupant"
          logRoot: string
          contextDirectory: string
          generation: string
          finalPath: string
          /**
           * The occupant the caller actually inspected and found foreign. The
           * pathname alone does not carry that finding forward: a peer may
           * repair the pair between the caller's read and this call, and the
           * repair must not then unlink the correct copy.
           */
          occupantIdentity: Identity
      }
    | {
          class: "archive"
          logRoot: string
          contextDirectory: string
          generation: string
          authorization: ExpiryAuthorization
      }
    | {
          class: "staging-directory"
          logRoot: string
          stagingRoot: string
          name: string
      }
    | {
          /**
           * CP-ctx-071 C2: a session folder in `context/` whose scan listing was
           * empty. This class decides only whether removal is safe — confinement,
           * and emptiness, which `rmdir` itself enforces. Whether it is time (the
           * age guard) is the sweeper's policy, read just before this call; this
           * gate consults no timestamps (CP-044 T-9). A `transient` refusal means
           * "try again next sweep"; any other refusal is reported by the caller.
           */
          class: "empty-session-directory"
          logRoot: string
          contextDirectory: string
          sessionId: string
      }
    | {
          class: "lock"
          logRoot: string
      }

function refuse(reason: string): RemovalOutcome {
    return { status: "refused", reason }
}

function comparable(path: string): string {
    const normalized = resolve(path)
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isValidGeneration(generation: string): boolean {
    return parseArchiveName(`${generation}${ARCHIVE_SUFFIX}`) !== null
}

/** `<gen>.<pid>.<rand>.tmp`, parsed from the right. `<rand>` carries no dots. */
export function parseStagingTempName(name: string): string | null {
    if (!name.endsWith(".tmp")) return null
    const stem = name.slice(0, -".tmp".length)
    const randomIndex = stem.lastIndexOf(".")
    if (randomIndex <= 0) return null
    const pidIndex = stem.lastIndexOf(".", randomIndex - 1)
    if (pidIndex <= 0) return null
    const random = stem.slice(randomIndex + 1)
    const pid = stem.slice(pidIndex + 1, randomIndex)
    const generation = stem.slice(0, pidIndex)
    if (random.length === 0 || !/^\d+$/.test(pid) || !isValidGeneration(generation)) return null
    return generation
}

/** `<sessionId>.<uuid>`, the only staging child-directory form. */
export function parseStagingDirectoryName(name: string): { sessionId: string } | null {
    const separator = name.lastIndexOf(".")
    if (separator <= 0 || separator === name.length - 1) return null
    const sessionId = name.slice(0, separator)
    const uuid = name.slice(separator + 1)
    if (sessionId.includes("/") || sessionId.includes("\\")) return null
    if (!/^[0-9a-fA-F-]{8,}$/.test(uuid)) return null
    return { sessionId }
}

function assertStagingGenerationDirectory(logRoot: string, stagingDirectory: string): void {
    const expectedParent = comparable(join(logRoot, STAGING_DIRNAME))
    if (comparable(dirname(stagingDirectory)) !== expectedParent) {
        throw new Error(`Not a staging generation directory: ${stagingDirectory}`)
    }
    if (parseStagingDirectoryName(basename(stagingDirectory)) === null) {
        throw new Error(`Staging directory name does not parse: ${stagingDirectory}`)
    }
}

function assertContextDirectory(logRoot: string, contextDirectory: string): void {
    if (comparable(contextDirectory) !== comparable(join(logRoot, CONTEXT_DIRNAME))) {
        throw new Error(`Not the C-22 context directory: ${contextDirectory}`)
    }
}

type Identity = ObjectIdentity

/**
 * Identity is read with `lstat(path, { bigint: true })` and compared as
 * **BigInts**. Node's default `bigint: false` returns Numbers, which are not an
 * exact carrier for 64-bit filesystem identities: on the target volume a live
 * inode measures `34621422138024444`, for which `Number.isSafeInteger()` is
 * `false`. A *false equality* there would silently retain a foreign generation's
 * bytes under this generation's recovery name — the exact hazard the rule exists
 * to close. Birth additionally distinguishes a later occupant of a recycled
 * inode. Zero inode fails closed; zero birth follows CP-ctx-072 DD-4. This is
 * not a nonce: finite timestamp resolution/restores can still collide, and an
 * overlay metadata transition can conservatively refuse an unchanged object.
 */
async function readIdentity(path: string): Promise<Identity | null> {
    try {
        const stats = await lstat(path, { bigint: true })
        return identityFromStats(stats)
    } catch {
        return null
    }
}

/**
 * The grant's **reusable** terms, which are the only ones decidable without
 * touching the filesystem. Its object term is deliberately not checked here:
 * one grant authorizes two *different pathnames*, so "is this the authorized
 * object" is a per-path question, and answering it early would answer it at the
 * wrong moment. It is asked once, in `unlinkConfined`, immediately before each
 * `unlink` — the only position where the answer is still true when acted on.
 */
function authorizationSatisfied(
    authorization: ExpiryAuthorization,
    generation: string,
): string | null {
    if (authorization.kind !== "expiry") return "authorization is not an expiry grant"
    if (authorization.generation !== generation) {
        return `authorization names generation ${authorization.generation}, not ${generation}`
    }
    // A grant built by `readIdentity` cannot carry a zero inode; a
    // hand-constructed one can, and a zero would compare equal to another zero.
    if (authorization.archiveIdentity.ino === 0n) {
        return "authorization carries a zero inode, which establishes no object"
    }
    if (!(authorization.activityAge >= authorization.retainDays)) {
        return `activity age ${authorization.activityAge} has not reached retainDays ${authorization.retainDays}`
    }
    if (!(authorization.wallAge >= authorization.retainDays)) {
        return `wall age ${authorization.wallAge} has not reached retainDays ${authorization.retainDays}`
    }
    return null
}

/**
 * The destructive call. **Two** things are re-established here rather than once
 * at classification: the resolved path's **confinement** (§5.3 step 5), and —
 * wherever an identity authorized the removal — the **object** itself.
 *
 * Binding the object is not a refinement of the path check; it closes a
 * different hole. Every other term a caller can hold is *reusable*: a pathname,
 * a generation, an age and a `retainDays` all name a **slot**, so an
 * authorization built from those alone licenses unlinking whatever currently
 * occupies the slot. That is the ABA — a sweeper suspended mid-operation
 * resumes after its object was removed and a *different* incarnation was
 * published under the same name. The incarnation record carries that decision
 * forward rather than treating a name as sufficient authority. It is not an
 * unconditional uniqueness proof: birth has finite resolution, and a restore
 * or NTFS name tunneling can preserve it. A successor with a changed file ID is
 * still refused even when it inherits the removed name's creation time (CP-ctx-072).
 *
 * **This narrows the window; it does not close it, and it must not pretend
 * to.** Creation time distinguishes measured recycled-inode successors, but
 * has finite resolution and may be preserved by a restore or name tunneling.
 * §5.3.4 established that no portable handle-relative deletion exists —
 * `unlinkat` is undefined here and no remover accepts a dirfd — so the gap
 * between this `lstat` and this `unlink` is unclosable without a lease or a
 * nonce, both deliberately removed (F5/D-10). What remains is a
 * syscall-adjacent check in place of trusting an old observation. A process can
 * still pause after that check; no duration or atomic-delete guarantee is made.
 */
async function unlinkConfined(
    logRoot: string,
    path: string,
    expected?: Identity,
): Promise<RemovalOutcome> {
    try {
        await assertExistingPathConfined(logRoot, path)
        if (expected !== undefined) {
            const current = await readIdentity(path)
            if (current === null) {
                // Absent and unreadable are different outcomes and must not be
                // collapsed. A peer's completed removal is reclassification, and
                // reporting it as a refusal would strand every caller that
                // legitimately races one. An identity that cannot be read while
                // the name *is* occupied fails closed.
                let present = true
                try {
                    await lstat(path)
                } catch (error) {
                    if (isErrno(error, "ENOENT")) present = false
                    else throw error
                }
                if (!present) return { status: "absent" }
                return refuse(
                    "identity is unavailable at the destructive call — fail closed rather than unlink a name",
                )
            }
            if (!sameIncarnation(expected, current)) {
                return refuse(
                    "the object at this pathname is not the object this removal was authorized against — reclassify and report",
                )
            }
        }
        await unlink(path)
        return { status: "removed" }
    } catch (error) {
        if (isErrno(error, "ENOENT")) return { status: "absent" }
        return refuse(error instanceof Error ? error.message : String(error))
    }
}

export async function performGuardedRemoval(request: RemovalRequest): Promise<RemovalOutcome> {
    try {
        switch (request.class) {
            case "detached-original": {
                if (parseSnapshotName(request.name) === null) {
                    return refuse(`not C-30 snapshot grammar: ${request.name}`)
                }
                assertStagingGenerationDirectory(request.logRoot, request.stagingDirectory)
                const path = join(request.stagingDirectory, request.name)
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(request.logRoot, path)
            }

            case "staging-temp": {
                if (parseStagingTempName(request.name) === null) {
                    return refuse(`not <gen>.<pid>.<rand>.tmp grammar: ${request.name}`)
                }
                assertStagingGenerationDirectory(request.logRoot, request.stagingDirectory)
                const path = join(request.stagingDirectory, request.name)
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(request.logRoot, path)
            }

            case "expiry-recovery-name": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                const denial = authorizationSatisfied(request.authorization, request.generation)
                if (denial !== null) return refuse(`expiry not authorized — ${denial}`)
                const path = join(
                    request.contextDirectory,
                    `${request.generation}${RECOVERY_SUFFIX}`,
                )
                assertLexicallyInside(request.logRoot, path)
                // The pair invariant makes the archive's identity the right
                // expectation here: this name is a second name for that object.
                // Absent is still `absent` — an interrupted prior expiry that
                // already removed the copy must not block removing the archive.
                return await unlinkConfined(
                    request.logRoot,
                    path,
                    request.authorization.archiveIdentity,
                )
            }

            case "attempt-owned-prepublication": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                // Provenance is established at step 3(e) and nowhere else. A
                // recovering sweep has none and cannot derive one, so this unlink
                // is simply not available to it — presence, name, mtime, age and
                // manifest similarity are all equally consistent with a peer
                // having published the same generation.
                if (request.provenance.kind !== "createdByThisAttempt") {
                    return refuse(
                        `recovery name is not attempt-owned (${request.provenance.kind}) — leave in place and report`,
                    )
                }
                // Removing it must discard reproducible work, never the last
                // representation.
                if (!request.detachedOriginalsSurvive) {
                    return refuse(
                        "detached originals do not survive — leave the recovery name in place and report",
                    )
                }
                const path = join(
                    request.contextDirectory,
                    `${request.generation}${RECOVERY_SUFFIX}`,
                )
                assertLexicallyInside(request.logRoot, path)
                // A Boolean is insufficient under concurrency: between (e) and
                // this cleanup a peer may unlink and re-create the pathname, so
                // compare the captured identity rather than a flag.
                const promoted: Identity = {
                    dev: request.provenance.dev,
                    ino: request.provenance.ino,
                    birthNs: request.provenance.birthNs,
                }
                const current = await readIdentity(path)
                if (current === null) {
                    return refuse(
                        "recovery name is absent or its identity is unavailable — reclassify and report",
                    )
                }
                if (!sameIncarnation(promoted, current)) {
                    return refuse(
                        "recovery name identity no longer matches the object promoted at (e) — reclassify and report",
                    )
                }
                // The comparison above classifies; the one inside `unlinkConfined`
                // is the syscall-adjacent floor. They are not one check written
                // twice — this one produces the reclassification signal the
                // caller reports, and that one is what the `unlink` stands on.
                return await unlinkConfined(request.logRoot, path, promoted)
            }

            case "wrong-object-occupant": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                const path = join(
                    request.contextDirectory,
                    `${request.generation}${RECOVERY_SUFFIX}`,
                )
                assertLexicallyInside(request.logRoot, path)
                if (
                    comparable(request.finalPath) !==
                    comparable(join(request.contextDirectory, `${request.generation}${ARCHIVE_SUFFIX}`))
                ) {
                    return refuse("repair requires the authoritative final for the same generation")
                }
                const finalIdentity = await readIdentity(request.finalPath)
                if (finalIdentity === null) {
                    return refuse(
                        "no authoritative final identity — fail closed rather than repair on a guess",
                    )
                }
                const occupant = await readIdentity(path)
                if (occupant === null) {
                    return refuse(
                        "occupant identity is unavailable or zero — fail closed, never treat as established sameness",
                    )
                }
                // The caller inspected an object and concluded it was foreign.
                // If what is here now is not that object, the caller's finding
                // no longer describes this pathname — most importantly when the
                // replacement is the correct paired copy a peer just published,
                // which this repair would otherwise unlink.
                if (!sameIncarnation(request.occupantIdentity, occupant)) {
                    return refuse(
                        "the occupant changed since the repair was decided — reclassify and report",
                    )
                }
                // A correctly paired copy is by definition not a different
                // object, so this rule cannot reach a published-generation
                // recovery name. Expiry remains its only unlink.
                if (mayBeSameObject(occupant, finalIdentity)) {
                    return refuse(
                        "occupant is the same object as its final — a published-generation recovery name is unlinked only by expiry",
                    )
                }
                return await unlinkConfined(request.logRoot, path, occupant)
            }

            case "archive": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                const denial = authorizationSatisfied(request.authorization, request.generation)
                if (denial !== null) return refuse(`expiry not authorized — ${denial}`)
                const path = join(request.contextDirectory, `${request.generation}${ARCHIVE_SUFFIX}`)
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(
                    request.logRoot,
                    path,
                    request.authorization.archiveIdentity,
                )
            }

            case "staging-directory": {
                if (parseStagingDirectoryName(request.name) === null) {
                    return refuse(`not <sessionId>.<uuid> grammar: ${request.name}`)
                }
                if (comparable(request.stagingRoot) !== comparable(join(request.logRoot, STAGING_DIRNAME))) {
                    return refuse(`not the staging root: ${request.stagingRoot}`)
                }
                const path = join(request.stagingRoot, request.name)
                assertLexicallyInside(request.logRoot, path)
                try {
                    await assertExistingPathConfined(request.logRoot, path)
                    const entries = await readdir(path)
                    // Only when already empty. A staging directory holding a
                    // detached original is never removed — the hard floor.
                    if (entries.length > 0) {
                        return refuse(`staging directory is not empty (${entries.length} entries)`)
                    }
                    await rmdir(path)
                    return { status: "removed" }
                } catch (error) {
                    if (isErrno(error, "ENOENT")) return { status: "absent" }
                    return refuse(error instanceof Error ? error.message : String(error))
                }
            }

            case "empty-session-directory": {
                assertContextDirectory(request.logRoot, request.contextDirectory)
                assertSafePathSegment(request.sessionId, "session folder name")
                const path = join(request.contextDirectory, request.sessionId)
                assertLexicallyInside(request.logRoot, path)
                try {
                    await assertExistingPathConfined(request.logRoot, path)
                    // One non-recursive rmdir. The operating system refuses it
                    // unless the folder is empty at this instant, so a snapshot
                    // or `.part` written since the caller's scan makes it refuse:
                    // nothing is deleted on the scan's word. A writer that loses
                    // the race recreates the folder (`logger.ts`
                    // `openPartRecreatingFolder`).
                    await rmdir(path)
                    return { status: "removed" }
                } catch (error) {
                    if (isErrno(error, "ENOENT")) return { status: "absent" }
                    const reason = error instanceof Error ? error.message : String(error)
                    if (TRANSIENT_FOLDER_REFUSAL_CODES.some((code) => isErrno(error, code))) {
                        return { status: "refused", reason, transient: true }
                    }
                    return refuse(reason)
                }
            }

            case "lock": {
                const path = join(request.logRoot, SWEEP_LOCK_FILENAME)
                assertLexicallyInside(request.logRoot, path)
                try {
                    await unlink(path)
                    return { status: "removed" }
                } catch (error) {
                    if (isErrno(error, "ENOENT")) return { status: "absent" }
                    return refuse(error instanceof Error ? error.message : String(error))
                }
            }

            default: {
                const exhaustive: never = request
                return refuse(`unknown removal class: ${JSON.stringify(exhaustive)}`)
            }
        }
    } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error))
    }
}

export { readIdentity }
export type { Identity }
