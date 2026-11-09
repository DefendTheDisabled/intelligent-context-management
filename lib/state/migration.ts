import type {
    CommitBoundary,
    CompressJournal,
    CompressJournalRecord,
    CompressSummary,
    SessionState,
    ToolRepresentation,
    ToolRevision,
    ToolRevisionJournal,
    WithParts,
} from "./types"
import type { Logger } from "../logger"
import {
    CompressionGraphError,
    COMPRESSION_OMISSION_AUTHORITY,
    assignLegacyBlockIds,
    legacyRecordsFromV3,
    sealLegacyRecord,
    validateCompressionGraph,
} from "./compress-journal"
import { computeRecordIntegrityFingerprint } from "./fingerprints"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    evidenceTargetAgrees,
} from "../messages/async-task-return"
import type { AsyncRegionTargetEvidence } from "../messages/async-task-return"
import { isNativelyCompacted } from "../shared-utils"
import {
    LEGACY_STATS_EPOCH,
    assertValidOrdinaryEpochTotals,
    isValidOrdinaryCounterEpoch,
} from "./ordinary-counter-epoch"

/**
 * CP-038 §16 — the v3→v4 persisted-state migration, and §4.12's strict v4 load.
 *
 * The two halves ship as ONE unit, and the reason is §4.12's own decision table. A file
 * stamped v4 is read under *"valid v4, empty journal + empty legacy floor → load as empty;
 * **never** remigrate/re-create from stale flat fields"*. So a build that bumps
 * `PERSISTED_VERSION` without converting would stamp v4 over a v3 session, and the NEXT load
 * would read its empty journal and empty floor as authoritative — silently discarding the
 * legacy omit floor and every legacy block. A half-landed migration is worse than none.
 *
 * The current loader supplies raw to an isolated historical carrier, performs this conversion
 * there, and publishes the complete v7 graph before live installation. The pending flag belongs
 * only to that carrier. No current session or transform can hold a half-migrated graph.
 */

/**
 * CP-036 §8.1 — the version at which the v3→v4 CONVERSION applies, pinned separately from
 * `PERSISTED_VERSION`.
 *
 * WHY THIS CONSTANT EXISTS. "Which conversion does this file still need?" and "is this file
 * current?" are different questions. CP-038 answered both with `< PERSISTED_VERSION`, which was
 * correct only while the two coincided at v4. They stop coinciding the moment anything bumps
 * the version, and both failures are silent:
 *
 *   - The historical carrier arms `legacyPersistedMigrationPending` from that comparison, and
 *     ONLY `migratePersistedStateToV4` clears it. Keyed on the current version, a v5 build
 *     would hand every already-converted **v4** sidecar to the v3→v4 conversion, which
 *     overwrites `compressJournal` with `legacyRecordsFromV3` skeletons and rebuilds
 *     `manage.revisions` from the legacy form table — destroying every exact-compress record
 *     and the exact undo resting on it. Exactly the trap this module's own header names:
 *     "A half-landed migration is worse than none."
 *   - `validatePersistedV4` returns early below the current version, so at v5 a v4 file — the
 *     normal case — would skip journal shape, integrity-fingerprint and topology validation.
 *
 * Homed HERE rather than in `persistence.ts` because that module imports this one for the
 * loader's fail-closed; the reverse import would close a cycle. Adds no apparatus, and every
 * later bump in the chain inherits the separation instead of rediscovering it.
 */
export const V4_CONVERSION_VERSION = 4

/**
 * CP-040 §5.2 (lane B4) — the version at which the sibling async-region stores become durable,
 * pinned separately from `PERSISTED_VERSION` for the reason the constant above exists.
 *
 * "Is this file current?" and "does this file carry region state?" are different questions that
 * happen to share the answer 6 today. Keyed on `PERSISTED_VERSION` instead, the next bump would
 * silently re-ask the region question as a currency question: a v6 file under a v7 build would
 * stop being STRICT about its region graph, so a missing or malformed field would decode as the
 * empty form rather than aborting (§5.2 row 3) — which is exactly the "load it as empty"
 * outcome `PersistedStateError` exists to refuse, and here it silently resurrects callback
 * bodies the agent removed. Minting the constant now costs one line; CP-036 discovered the same
 * separation at v5 only after the coincidence had already made the defect undetectable.
 *
 * Homed HERE for the same cycle reason as `V4_CONVERSION_VERSION`, not because the two answer
 * the same question — they do not, and both are read by `state.ts`, which already imports from
 * this module.
 */
export const REGION_STATE_VERSION = 6

/**
 * §4.12's fail-closed: a malformed or future v4 sidecar. Raised BEFORE any state is
 * mutated, so the caller can refuse rather than continue from a half-restored session.
 *
 * Carries a recovery instruction because §17's answer to this condition is a human one —
 * restore the verified pre-v4 sidecar backup, or move the file aside — and an error that
 * does not say so leaves the user with a session that fails and no next step.
 */
export class PersistedStateError extends Error {
    constructor(
        readonly detail: string,
        readonly sessionId: string,
        readonly filePath: string,
    ) {
        super(
            `ICM cannot read this session's saved state: ${detail}. ` +
                `ICM has stopped rather than continue from state it cannot trust, because ` +
                `loading it as empty would resurrect previously compressed messages and ` +
                `previously managed tool output. To recover, restore the verified backup of ` +
                `${filePath}, or move that file aside to start this session's ICM state fresh.`,
        )
        this.name = "PersistedStateError"
    }
}

// --- §4.12 strict v4 load ----------------------------------------------------

const KNOWN_COMMIT_KINDS = new Set([
    "tool-call",
    "request-tail",
    "after-part",
    "legacy-message",
    "legacy-unanchored",
])

function isPositiveSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

/**
 * CP-ctx-056 (R-2, R-7) — the one nonnegative-integer domain these repairs share.
 *
 * EXPORTED for `output-authority-transaction-candidate.ts`'s top-level `checkpointEpoch` gate,
 * which must admit exactly what the nested `initControlRecord` gate below admits: the two values
 * are the SAME scope key, and an admission domain that differs between them is the incoherence
 * R-7 exists to remove. The import direction is the existing one — that module already imports
 * `validatePersistedV4` and friends from here — so this shares a predicate without adding an
 * edge, and without the reverse import (a producer into its importing migration module) that
 * would close a cycle.
 *
 * Distinct from `isPositiveSafeInteger` because zero is legal for both consumers: a session's
 * first checkpoint epoch is 0, and a request-tail boundary's first part index is 0.
 */
export function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0
}

/**
 * Arrays are EXCLUDED deliberately. `typeof [] === "object"` and `[] !== null`, so the obvious
 * two-clause guard admits an array as a record — and a JSON file can hold one anywhere an
 * object is expected. An array reaching the region walk below would iterate its indices as
 * region keys and fail with a misleading message instead of a shape error.
 */
function isPlainRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Recompute a record's current-integrity fingerprint exactly as `sealLegacyRecord` computes
 * it: the record minus its own fingerprint, minus the three fields that are named
 * separately. Excluding its own field is what makes the value well-founded.
 *
 * EXPORTED for CP-ctx-050 §5.4. The fork projection reseals every carried record after
 * remapping its identities and appending a lineage hop, and it must use THIS formula rather
 * than a third inline destructure. Two reseal formulas that have to agree is precisely the
 * defect this file's single-homing discipline exists to prevent. Behaviour is unchanged; only
 * the visibility moved.
 *
 * The division of labour with `sealLegacyRecord` is by WHAT IS MISSING, not by call site.
 * `sealLegacyRecord` is the adoption-time helper that can also mint a legacy origin proof, and
 * fork uses it for exactly one record — the unjournaled-summary bridge, which arrives with no
 * origin at all — and uses it BEFORE projection, in source coordinates, so the minted origin
 * attests the original (`fork.ts`'s `sealSourceBridgeRecords`). Every record that already has
 * an origin, at every stage, goes through THIS helper, which recomputes current integrity and
 * passes `originProof` through untouched: origin proof is immutable across forks
 * (`types.ts:1167-1170`), so no post-remap step may ever mint one.
 */
export function recomputeRecordIntegrity(record: CompressJournalRecord): string {
    const { recordIntegrityFingerprint, originProof, forkLineage, commit, ...currentTopology } =
        record
    void recordIntegrityFingerprint
    return computeRecordIntegrityFingerprint({
        originProof,
        currentTopology,
        currentCommit: commit,
        forkLineage,
    })
}

/** Also reused by the inert CP-054 graph gate for unchanged record-shell fields. */
export function validateJournalRecordShape(record: unknown, index: number): CompressJournalRecord {
    const fail = (why: string): never => {
        throw new Error(`compression record ${index}: ${why}`)
    }
    if (!record || typeof record !== "object") return fail("is not an object")
    const r = record as Record<string, unknown>
    if (r.kind !== "exact-compress" && r.kind !== "legacy-compress" && r.kind !== "block-removal") {
        return fail(`has unknown kind ${JSON.stringify(r.kind)}`)
    }
    if (!isPositiveSafeInteger(r.createdBlockId)) return fail("has no usable createdBlockId")
    // CP-033 §4.5 — the load validator is the ONE cascade site the compiler cannot reach,
    // because it validates `unknown` arriving from a sidecar. A `block-removal` record anchors
    // nothing and stores nothing, so requiring `anchorMessageId`/`storedSummary` of it would
    // make a session fail to load state it had just written itself. Its own required shape is
    // the consumed edges, checked here rather than left to the graph validator, so a malformed
    // record is refused at the boundary where the bytes arrive.
    if (r.kind === "block-removal") {
        if (!Array.isArray(r.consumedBlocks) || r.consumedBlocks.length === 0) {
            return fail("is a block-removal that consumes nothing, so it records no effect")
        }
    } else {
        if (!isNonEmptyString(r.anchorMessageId)) return fail("has no anchorMessageId")
        if (typeof r.storedSummary !== "string") return fail("has no storedSummary")
    }
    const commit = r.commit as CommitBoundary | undefined
    if (!commit || typeof commit !== "object" || !KNOWN_COMMIT_KINDS.has(commit.kind)) {
        return fail("has an unknown commit boundary")
    }
    const originProof = r.originProof as Record<string, unknown> | undefined
    if (!originProof || typeof originProof !== "object") return fail("has no origin proof")
    if (originProof.kind === "bound-candidate") {
        if (!isNonEmptyString(originProof.originBoundFingerprint)) {
            return fail("has an empty bound origin proof")
        }
    } else if (originProof.kind === "legacy-migration") {
        // Empty is REJECTED rather than tolerated (F-22): the in-memory bridge emits `""`
        // and never persists, so an empty proof on disk means an unsealed record was
        // written — and treating empty as "nothing to verify" is the check that passes
        // while proving nothing.
        if (!isNonEmptyString(originProof.originMigrationFingerprint)) {
            return fail("has an empty migration origin proof")
        }
    } else {
        return fail("has an unknown origin-proof kind")
    }
    if (!Array.isArray(r.forkLineage)) return fail("has no fork lineage array")
    if (!isNonEmptyString(r.recordIntegrityFingerprint)) {
        return fail("has no record-integrity fingerprint")
    }
    return record as CompressJournalRecord
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4A (2026-09-04) — EXPORTED, behavior unchanged, so the inert
 * output-authority migration-candidate engine (`./output-authority-migration-candidate.ts`)
 * decodes one persisted-shaped `manage.revisions` (its "old history" input) through the SAME
 * fail-closed shape validator the live v6 restore path already runs, instead of a second
 * hand-written parser that could silently diverge from it. No call site, signature, or behavior
 * changes; only visibility does.
 */
export function validateRevisionJournalShape(revisions: unknown): ToolRevisionJournal {
    if (!revisions || typeof revisions !== "object" || Array.isArray(revisions)) {
        throw new Error("manage.revisions is not an object")
    }
    for (const [callID, entries] of Object.entries(revisions as Record<string, unknown>)) {
        if (!Array.isArray(entries) || entries.length === 0) {
            throw new Error(`manage.revisions[${callID}] is not a non-empty array`)
        }
        for (const entry of entries) {
            if (!entry || typeof entry !== "object") {
                throw new Error(`manage.revisions[${callID}] holds a non-object revision`)
            }
            const revision = entry as Record<string, unknown>
            const representation = revision.representation as Record<string, unknown> | undefined
            if (!representation || typeof representation !== "object") {
                throw new Error(`manage.revisions[${callID}] holds no representation`)
            }
            const kind = representation.kind
            if (kind !== "prune" && kind !== "extract-distill" && kind !== "legacy-opaque") {
                throw new Error(`manage.revisions[${callID}] has unknown representation ${String(kind)}`)
            }
            if (kind !== "prune" && typeof representation.text !== "string") {
                throw new Error(`manage.revisions[${callID}] has a bodyless ${kind} representation`)
            }
            const commit = revision.commit as CommitBoundary | undefined
            if (!commit || typeof commit !== "object" || !KNOWN_COMMIT_KINDS.has(commit.kind)) {
                throw new Error(`manage.revisions[${callID}] has an unknown commit boundary`)
            }
        }
    }
    return revisions as ToolRevisionJournal
}

/**
 * §4.12 row 4 — *"Malformed/future v4 journal, legacy floor, high-water, or topology → Abort
 * before model conversion with a user-visible recovery error; never silently initialize
 * empty/raw or renumber."*
 *
 * Runs on the RAW parsed object before any typed access, and throws before the caller
 * assigns anything, so a refused file leaves live state untouched rather than half-built.
 *
 * Rows 1 and 2 are the same code path deliberately: a valid v4 file is loaded as it stands,
 * whether its journal and floor are populated or empty. Nothing here re-derives either from
 * `compressSummaries` or `manage.messageIds` — that is the whole content of "never
 * remigrate".
 */
/**
 * §4.12 QF-3 — shape of the one persisted branch control.
 *
 * Every field is load-bearing at restore: the three invoker identities are what QF-4 tests
 * for survival, `preCommandInitManagementUsedThisEpoch` is the value it writes back, and
 * `checkpointEpoch` is the scope key that distinguishes a current record from a stale one.
 * A record missing any of them cannot be reconciled, and reconciling it partially would be
 * worse than refusing the file.
 */
function validateInitControlRecordShape(value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("initControlRecord is not an object")
    }
    const record = value as Record<string, any>
    const invoker = record.invoker
    if (!invoker || typeof invoker !== "object" || invoker.kind !== "tool-call") {
        throw new Error("initControlRecord.invoker is not a tool-call boundary")
    }
    for (const field of ["messageId", "partId", "callId"] as const) {
        if (!isNonEmptyString(invoker[field])) {
            throw new Error(`initControlRecord.invoker.${field} is not a non-empty string`)
        }
    }
    if (typeof record.preCommandInitManagementUsedThisEpoch !== "boolean") {
        throw new Error("initControlRecord.preCommandInitManagementUsedThisEpoch is not a boolean")
    }
    // CP-ctx-056 §4.5 (R-7) — the SAME domain as the top-level epoch, through the same predicate.
    // The former check required a safe integer but permitted a NEGATIVE one, which no epoch can
    // be: the counter starts at 0 and only advances. A negative nested epoch could never equal
    // the live `state.checkpointEpoch`, so `reconcileInitControlRecord` would clear the record as
    // "epoch advanced" (`init-control.ts:78-86`) on the first transform after every resume — a
    // restored branch control that silently self-destructs instead of one that is refused.
    if (!isNonNegativeSafeInteger(record.checkpointEpoch)) {
        throw new Error("initControlRecord.checkpointEpoch is not a non-negative integer")
    }
}

/**
 * CP-040 §5.2 — the durable region graph's shape and topology, in one pass.
 *
 * THE KEY CHECK IS THE LOAD-BEARING ONE, and it is deliberately not a uniqueness scan. §5.2
 * asks for "unique `AsyncRegionKey(kind,parentMessageId,partId,region)`" and "no persisted key
 * or authoritative field contains `msgNNNN`". Both fall out of ONE stronger assertion: every
 * stored key must equal `asyncRegionKey(record.target)`, recomputed here from the record's own
 * fields. A canonical key cannot be duplicated (two entries agreeing on the four fields ARE one
 * entry, and an object cannot hold the same key twice), and it cannot carry a rendered
 * `msgNNNN` label, because it is derived from the raw identifiers the record actually holds.
 * Recompute-and-compare rather than "is a key present": a test that a key EXISTS passes on a
 * forged one.
 *
 * REFERENTIAL INTEGRITY IS DIRECTIONAL. Every journal key must resolve to an evidence record
 * (§5.2: "every region revision … resolves to one target-evidence record or fails the whole
 * graph") — a revision addressed to an unevidenced target would apply against a target whose
 * integrity nothing can check. The converse is NOT an error: an evidenced-but-unrevised target
 * is a legitimate state (§3.5.1 — "a target can be evidenced without yet being revised"), so
 * requiring the reverse direction would fail valid graphs.
 */
export function validateRegionGraphShape(rawEvidence: unknown, rawJournal: unknown): void {
    if (rawEvidence === undefined || rawJournal === undefined) {
        throw new Error("manage.regionEvidence/regionRevisions are required from v6")
    }
    if (!isPlainRecord(rawEvidence)) throw new Error("manage.regionEvidence is not an object")
    if (!isPlainRecord(rawJournal)) throw new Error("manage.regionRevisions is not an object")

    // §5.2: "unique active `sourceTaskCallId` pairing per episode … no duplicate active source
    // binding". Two regions claiming one Task episode means the one-to-one pairing the witness
    // asserts was violated somewhere upstream, and neither binding can be trusted.
    const boundSourceCallIds = new Set<string>()

    for (const [key, record] of Object.entries(rawEvidence)) {
        if (!isPlainRecord(record)) throw new Error(`region evidence ${key} is not an object`)
        const target = record.target
        if (!isPlainRecord(target)) throw new Error(`region evidence ${key} has no target`)
        if (target.kind !== "async-task-return-region") {
            throw new Error(`region evidence ${key} has target kind ${String(target.kind)}`)
        }
        if (
            !isNonEmptyString(target.parentMessageId) ||
            !isNonEmptyString(target.partId) ||
            !isNonEmptyString(target.region)
        ) {
            throw new Error(`region evidence ${key} has an incomplete target`)
        }
        const typedTarget = asyncRegionTargetFor({
            parentMessageId: target.parentMessageId,
            partId: target.partId,
            region: target.region,
        })
        // `null` means the tag is outside the exposed set — a region this build would never
        // address, so a durable revision against it could never be applied or audited.
        if (!typedTarget) {
            throw new Error(`region evidence ${key} names unexposed region ${target.region}`)
        }
        if (asyncRegionKey(typedTarget) !== key) {
            throw new Error(`region evidence key ${key} is not its target's canonical key`)
        }

        const witness = record.witness
        if (!isPlainRecord(witness)) throw new Error(`region evidence ${key} has no witness`)
        for (const field of [
            "parentSessionId",
            "parentMessageId",
            "partId",
            "childSessionId",
            "sourceTaskCallId",
            "canonicalTextSha256",
        ]) {
            if (!isNonEmptyString(witness[field])) {
                throw new Error(`region evidence ${key} witness lacks ${field}`)
            }
        }
        // Literals, not free strings: a witness claiming a different pairing or trust boundary
        // is asserting a correlation this build's classifier never makes.
        if (witness.pairing !== "one-to-one" || witness.trustBoundary !== "cooperative-plugin") {
            throw new Error(`region evidence ${key} witness has a foreign trust boundary`)
        }
        // PRESENCE IS THE CONTRACT; CONTENT IS NOT — and the distinction is the whole defect this
        // replaced. `sourceDescription` is diagnostic provenance, never a correlation conjunct
        // (`AsyncRegionTargetEvidence`), and `""` is a value the writer legitimately produces:
        // `presentResolvedRegion` defaults it, and `AsyncRegionListEntry` states `""` outright for
        // a source Task that has aged out of the tool cache. A non-empty requirement was therefore
        // unsatisfiable BY CONSTRUCTION — no producer could ever clear it — so the whole v6 graph
        // decoded clean and then failed this one line, taking every session carrying region
        // evidence permanently offline. It was landed at B4a while the machinery was still inert,
        // against a shape no writer existed to check it against.
        //
        // ABSENT and NON-STRING still fail: a missing field is a malformed record, and the
        // asymmetry with the graph's other checks is deliberate rather than inherited.
        if (typeof record.sourceDescription !== "string") {
            throw new Error(`region evidence ${key} lacks sourceDescription`)
        }
        // The decoder's cross-check, stated as code in the class module so the two field sets —
        // target IDENTITY versus correlation PROOF — can never silently diverge (§3.5.1).
        if (!evidenceTargetAgrees(record as unknown as AsyncRegionTargetEvidence)) {
            throw new Error(`region evidence ${key} disagrees with its own witness`)
        }
        if (boundSourceCallIds.has(witness.sourceTaskCallId)) {
            throw new Error(`region evidence ${key} rebinds source call ${witness.sourceTaskCallId}`)
        }
        boundSourceCallIds.add(witness.sourceTaskCallId)
    }

    for (const [key, revisions] of Object.entries(rawJournal)) {
        if (!Object.prototype.hasOwnProperty.call(rawEvidence, key)) {
            throw new Error(`region revisions ${key} resolve to no evidence record`)
        }
        if (!Array.isArray(revisions) || revisions.length === 0) {
            throw new Error(`region revisions ${key} is not a non-empty array`)
        }
        for (const revision of revisions) {
            if (!isPlainRecord(revision)) throw new Error(`region revision in ${key} is not an object`)
            const representation = revision.representation
            if (!isPlainRecord(representation)) {
                throw new Error(`region revision in ${key} has no representation`)
            }
            if (representation.kind === "extract-distill") {
                if (typeof representation.text !== "string") {
                    throw new Error(`region revision in ${key} has no replacement text`)
                }
            } else if (representation.kind !== "prune") {
                throw new Error(
                    `region revision in ${key} has representation kind ${String(representation.kind)}`,
                )
            }
            // CP-ctx-056 §4.2 (R-2) — validate the fields REPLAY AND FORK ACTUALLY CONSUME,
            // and only those. The former check admitted a bare `{kind:"tool-call"}`: the kind was
            // in the shared set, and no identifier was required. That is silent loss rather than
            // a crash — `commitSurvives` returns false for a commit whose message/part it cannot
            // find (`active-representation.ts:247-275`), and `remapRegionRevision` returns null
            // when the author cannot be remapped (`fork.ts:1667-1677`), so the revision simply
            // stops applying and the body it removed comes back.
            //
            // THE KIND RESTRICTION IS IMPOSED LOCALLY, NOT BY NARROWING `KNOWN_COMMIT_KINDS`.
            // That set is shared with the compression-record validators above (`:209`, `:269`),
            // whose historical boundary kinds are legitimate; withdrawing them there to tighten
            // regions would refuse valid compression history. The two REAL region commit
            // producers are explicit execute (CB-3, `tool-call`) and overflow auto-apply (CB-4,
            // `request-tail`). Region compilation has no sweep or historical/migration boundary
            // producer at all, so `after-part` / `legacy-message` / `legacy-unanchored` are not
            // merely unused here — `legacy-unanchored` in particular ALWAYS survives replay
            // (`active-representation.ts:241-242`), so admitting it would make an invalid region
            // revision permanently unfalsifiable.
            const commit = revision.commit
            if (!isPlainRecord(commit)) {
                throw new Error(`region revision in ${key} has an unknown commit boundary`)
            }
            if (commit.kind === "tool-call") {
                // All three: `commitSurvives` matches the part by id AND its callID, so a
                // boundary missing either cannot be evaluated against raw.
                for (const field of ["messageId", "partId", "callId"] as const) {
                    if (!isNonEmptyString(commit[field])) {
                        throw new Error(
                            `region revision in ${key} has a tool-call commit lacking ${field}`,
                        )
                    }
                }
            } else if (commit.kind === "request-tail") {
                for (const field of [
                    "messageId",
                    "tailPartId",
                    "orderedPartIdsFingerprint",
                ] as const) {
                    if (!isNonEmptyString(commit[field])) {
                        throw new Error(
                            `region revision in ${key} has a request-tail commit lacking ${field}`,
                        )
                    }
                }
                // Replay INDEXES and SLICES the part array with this value
                // (`active-representation.ts:267-275`), so a fractional or negative position has
                // no recorded meaning — it would read `parts[-1]` as undefined and fail the
                // boundary rather than evaluate it.
                if (!isNonNegativeSafeInteger(commit.tailPartIndex)) {
                    throw new Error(
                        `region revision in ${key} has a request-tail commit whose tailPartIndex ` +
                            `is not a non-negative integer`,
                    )
                }
            } else {
                throw new Error(
                    `region revision in ${key} has commit boundary kind ` +
                        `${String(commit.kind)}, which no region commit produces`,
                )
            }
            // `messageCreatedAt` and the other carried provenance stay BYTE-PRESERVED and
            // unchecked: their producers still populate them, fork re-derives the child's
            // coordinates, and no replay/fork consumer requires a domain for them. This
            // validator does not claim to fully validate `AuthoredMutationKey`, and adds no
            // historical rejection for its unconsumed numeric/part fields. `revision.source`
            // likewise remains written and carried unchanged — region replay does not branch on
            // it, so a new mandatory discriminator has earned no behavioral warrant.
            //
            // REQUIRED here where `ToolRevision`'s is optional, and the asymmetry is the point:
            // that field is optional only to admit a MIGRATED LEGACY baseline, and this class
            // has none — every region revision that can exist is authored post-v6
            // (`AsyncRegionRevision`'s own note). An absent key would read as migrated.
            if (!isPlainRecord(revision.authoredKey)) {
                throw new Error(`region revision in ${key} lacks an authored key`)
            }
            // The two persisted author identities v1's fork remap (`remapAuthoredKey`) resolved.
            // They identify the AUTHORING TOOL - not the callback and not the source Task - and a
            // v1 fork that could not resolve them dropped the revision silently.
            for (const field of ["messageId", "callId"] as const) {
                if (!isNonEmptyString(revision.authoredKey[field])) {
                    throw new Error(
                        `region revision in ${key} has an authored key lacking ${field}`,
                    )
                }
            }
        }
    }
}

/**
 * CP-040 §5.2 (lane B7b) — the WITHHOLDING half of the region state, validated to the same
 * standard as the graph above. It was landed without one, so a malformed current-version
 * sidecar decoded clean and installed unchecked.
 *
 * WHY ITS OWN VALIDATOR RATHER THAN A CALL TO `validateRegionGraphShape`. Overflow withholding
 * creates no `regionEvidence` record: it is a transport act over a freshly classified callback,
 * not an authored management decision, so the ordinary overflow-only sidecar legitimately holds
 * an EMPTY graph beside a non-empty withholding map. Routing these fields through the graph
 * validator would fail every such file. §5.2's "resolves to one target-evidence record"
 * invariant governs REVISIONS; a withholding entry carries its own locator and is checked
 * against itself.
 *
 * OPTIONAL WHERE THE GRAPH IS REQUIRED — decided, not inherited. An absent `regionEvidence`
 * would degrade a real graph to empty and RESURRECT callback bodies the agent removed, which is
 * the loss `PersistedStateError` exists to refuse. Absent withholding degrades to "nothing
 * withheld": the callback renders RAW, the agent sees more than transport last hid, overflow
 * re-fires on the next projection, and no decision of the agent's is lost. That is the same
 * conservative direction `RestoredRegionReconciliation` already chooses for a retired region.
 * So ABSENCE is accepted; PRESENCE must be well-formed.
 *
 * PAIRING IS PART OF THE SHAPE. `state.ts` writes and installs the two fields as one datum, so
 * one present without the other is malformed rather than partial: a key set with no metadata
 * marks regions withheld that no notice can be built for, and a metadata map with no key set is
 * unreachable. The bijection is asserted in both directions.
 *
 * RECOMPUTE-AND-COMPARE, exactly as the graph does it — and here it is the check with teeth.
 * `collectRegionReapplyOperations` looks an entry up by a key derived from FRESH classification
 * and then reads the recovery locator out of the stored entry, so a key that disagrees with its
 * own locator is precisely what would aim a withholding notice at a different message and part.
 * Asserting that a key merely EXISTS would pass on exactly that entry.
 */
function validateRegionWithholdingShape(rawKeys: unknown, rawEntries: unknown): void {
    if (rawKeys === undefined && rawEntries === undefined) return
    if (rawKeys === undefined || rawEntries === undefined) {
        throw new Error("overflowWithheldRegionKeys/overflowWithheldRegions must be present together")
    }
    if (!isStringArray(rawKeys)) {
        throw new Error("overflowWithheldRegionKeys is not an array of region keys")
    }
    if (!isPlainRecord(rawEntries)) throw new Error("overflowWithheldRegions is not an object")

    const keys = new Set(rawKeys)
    if (keys.size !== rawKeys.length) {
        throw new Error("overflowWithheldRegionKeys contains a duplicate region key")
    }
    const entryKeys = Object.keys(rawEntries)
    if (entryKeys.length !== keys.size) {
        throw new Error(
            `overflowWithheldRegions holds ${entryKeys.length} entries for ${keys.size} withheld keys`,
        )
    }

    for (const key of entryKeys) {
        if (!keys.has(key)) {
            throw new Error(`overflowWithheldRegions entry ${key} is not a withheld key`)
        }
        const entry = rawEntries[key]
        if (!isPlainRecord(entry)) throw new Error(`withheld region ${key} is not an object`)
        for (const field of [
            "parentSessionId",
            "parentMessageId",
            "partId",
            "region",
            "childSessionId",
        ]) {
            if (!isNonEmptyString(entry[field])) {
                throw new Error(`withheld region ${key} lacks ${field}`)
            }
        }
        // A token estimate drives the notice's "~N tokens" line and the overflow directive's
        // totals; a negative or non-integer would render as text and skew the reported recovery.
        if (
            typeof entry.estimatedTokens !== "number" ||
            !Number.isSafeInteger(entry.estimatedTokens) ||
            entry.estimatedTokens < 0
        ) {
            throw new Error(`withheld region ${key} has no non-negative estimatedTokens`)
        }
        const target = asyncRegionTargetFor({
            parentMessageId: entry.parentMessageId,
            partId: entry.partId,
            region: entry.region,
        })
        // `null` means the tag is outside the exposed set — a region this build would never
        // address, so a notice could never be rebuilt over it.
        if (!target) {
            throw new Error(`withheld region ${key} names unexposed region ${String(entry.region)}`)
        }
        if (asyncRegionKey(target) !== key) {
            throw new Error(`withheld region key ${key} is not its own locator's canonical key`)
        }
    }
}

export function validatePersistedV4(
    parsed: unknown,
    currentVersion: number,
    sessionId: string,
    filePath: string,
): void {
    const state = (parsed ?? {}) as Record<string, any>
    const version = state.persistedVersion

    if (typeof version === "number" && version > currentVersion) {
        throw new PersistedStateError(
            `it was written by a newer ICM (saved-state version ${version}, this build reads ${currentVersion})`,
            sessionId,
            filePath,
        )
    }
    try {
        if (
            state.ordinaryCounterEpoch !== undefined &&
            !isValidOrdinaryCounterEpoch(state.ordinaryCounterEpoch)
        ) {
            throw new Error("ordinaryCounterEpoch is not canonical")
        }
        const statsEpoch = state.stats?.counterEpoch
        if (
            statsEpoch !== undefined &&
            statsEpoch !== LEGACY_STATS_EPOCH &&
            !isValidOrdinaryCounterEpoch(statsEpoch)
        ) {
            throw new Error("stats.counterEpoch is not canonical")
        }
        const epochTotals = state.stats?.epochTotals
        if (epochTotals !== undefined) {
            assertValidOrdinaryEpochTotals(epochTotals)
        }

        // CP-ctx-051 §7.5 — the capability marker, not the numeric schema version, selects the
        // omission-authority era. This check deliberately precedes the v4 journal gate: flat
        // bytes in a v0-v3 sidecar are migration input too and must fail closed before they can
        // seed a floor.
        const markerPresent = Object.prototype.hasOwnProperty.call(
            state,
            "compressionOmissionAuthority",
        )
        if (!markerPresent) {
            if (!isStringArray(state.manage?.messageIds ?? [])) {
                throw new Error("manage.messageIds is not a string-array conversion input")
            }
        } else {
            if (state.compressionOmissionAuthority !== COMPRESSION_OMISSION_AUTHORITY) {
                throw new Error(
                    `compressionOmissionAuthority is not ${JSON.stringify(COMPRESSION_OMISSION_AUTHORITY)}`,
                )
            }
            if (!isStringArray(state.legacyCompressedMessageIds)) {
                throw new Error(
                    "legacyCompressedMessageIds is required as a string array under journal authority",
                )
            }
            if (Object.prototype.hasOwnProperty.call(state.manage ?? {}, "messageIds")) {
                if (!isStringArray(state.manage.messageIds)) {
                    throw new Error("manage.messageIds is malformed compatibility input")
                }
                if (state.manage.messageIds.length > 0) {
                    throw new Error(
                        "manage.messageIds is nonempty under journal omission authority",
                    )
                }
            }
        }

        // CP-036 §8.1 — validate every file that has REACHED the v4 shape, not merely the file
        // that matches the current version. Under CP-038 those were the same set; from v5 onward
        // a v4 file is the ordinary case, and returning here would load its journal unvalidated.
        if (typeof version !== "number" || version < V4_CONVERSION_VERSION) return

        let journal: CompressJournal = []
        if (state.compressJournal !== undefined) {
            if (!Array.isArray(state.compressJournal)) {
                throw new Error("compressJournal is not an array")
            }
            journal = state.compressJournal.map(validateJournalRecordShape)
            for (const record of journal) {
                if (recomputeRecordIntegrity(record) !== record.recordIntegrityFingerprint) {
                    throw new Error(
                        `compression record b${record.createdBlockId} fails its integrity fingerprint`,
                    )
                }
            }
        }

        if (
            state.legacyCompressedMessageIds !== undefined &&
            !isStringArray(state.legacyCompressedMessageIds)
        ) {
            throw new Error("legacyCompressedMessageIds is not an array of message IDs")
        }

        if (state.nextCompressBlockId !== undefined) {
            if (!isPositiveSafeInteger(state.nextCompressBlockId)) {
                throw new Error("nextCompressBlockId is not a positive integer")
            }
        }

        if (state.manage?.revisions !== undefined) validateRevisionJournalShape(state.manage.revisions)

        // CP-040 §5.2 (lane B4) — the sibling region graph, STRICT from v6.
        //
        // Gated on `REGION_STATE_VERSION` rather than on presence, because presence and
        // absence mean different things on either side of the boundary. Below v6 a file has
        // neither key and that is correct (§5.2 row 1: decode to the exact empty form). At v6
        // and above the keys are REQUIRED, and a missing or malformed one aborts installation
        // (§5.2 row 3) instead of degrading to empty — degrading is precisely the "load it as
        // empty" outcome `PersistedStateError` exists to refuse, and here it would resurrect
        // callback bodies the agent had removed.
        if (typeof version === "number" && version >= REGION_STATE_VERSION) {
            validateRegionGraphShape(state.manage?.regionEvidence, state.manage?.regionRevisions)
            // Lane B7b's sibling fields, homed at the same gate because they belong to the same
            // class — but OPTIONAL rather than required, for the reason stated on the validator.
            validateRegionWithholdingShape(
                state.overflowWithheldRegionKeys,
                state.overflowWithheldRegions,
            )
        }

        // §4.12 QF-3 — the one persisted branch control. Validated for the same reason the
        // journal is: QF-4 RESTORES a latch from it, so a malformed record would write a
        // fabricated branch-control value into a live session. Absent and `null` are both
        // "no record outstanding" and pass.
        if (state.initControlRecord !== undefined && state.initControlRecord !== null) {
            validateInitControlRecordShape(state.initControlRecord)
        }

        // §9.4 F2 - the inherited-reading cutoff. Validated because PRESENCE IS EVIDENCE: this
        // key exists only when a reduced-carry fork determined the correction was owed, so a
        // malformed present value must not degrade to absence. Absence in an old file
        // truthfully means no marker existed; malformed presence means one existed and its
        // boundary cannot be trusted, and silently converting the second into the first picks
        // the under-projecting branch (measured: 4,030 against 40,001 tokens of restored
        // source).
        //
        // Non-negative because it is a host creation timestamp and `Date.now()` has no
        // negative values; a negative would compare as older than every real reading and so
        // silently disable the correction it was written to carry. Bounded above by the same
        // safe-integer rule every other numeric field here uses.
        const cutoff = state.contextAwareness?.inheritedReadingCutoff
        if (cutoff !== undefined) {
            if (typeof cutoff !== "number" || !Number.isSafeInteger(cutoff) || cutoff < 0) {
                throw new Error("inheritedReadingCutoff is not a non-negative timestamp")
            }
        }

        // Topology last: the shape checks above are what make a topology failure legible.
        // `nextCompressBlockId` is passed so CJ-4.4's high-water ceiling is enforced on the
        // way in — a record at or above the counter means the counter was rewound.
        validateCompressionGraph(journal, {
            nextCompressBlockId: isPositiveSafeInteger(state.nextCompressBlockId)
                ? state.nextCompressBlockId
                : undefined,
        })
    } catch (error: any) {
        if (error instanceof PersistedStateError) throw error
        const detail =
            error instanceof CompressionGraphError
                ? `its compression history is inconsistent (${error.message})`
                : `it is malformed (${error?.message ?? String(error)})`
        throw new PersistedStateError(detail, sessionId, filePath)
    }
}

// --- §16 migration -----------------------------------------------------------

/**
 * §16 step 2 — `legacyCompressedMessageIds = stableUnique(v3.manage.messageIds)`.
 *
 * Syntactically valid but currently-missing IDs are PRESERVED (a compressed-away message is
 * exactly the thing no longer in raw); a non-string element aborts the migration rather than
 * being dropped, because a floor silently missing an entry resurrects that message.
 */
function migrateLegacyFloor(messageIds: Iterable<string>): string[] {
    const floor: string[] = []
    const seen = new Set<string>()
    for (const messageId of messageIds) {
        if (typeof messageId !== "string" || messageId.length === 0) {
            throw new Error("legacy omit floor holds a non-string message ID")
        }
        if (seen.has(messageId)) continue
        seen.add(messageId)
        floor.push(messageId)
    }
    return floor
}

/**
 * §16's form-aware output table, row for row.
 *
 * Every row is a statement about what the V3 RENDERER actually produced for that state, so
 * the migrated baseline reproduces the model-facing appearance exactly. The v3 pipeline is
 * `applyManagement` in `messages/apply-management.ts`, in this order:
 *
 *   1. `removeManagedFullTools`  — mark ∧ edit/write → the whole PART is dropped, at ANY status
 *   2. `applyExtractDistillReplacements` — replacement ∧ completed → output := replacement
 *   3. `removeManagedToolOutputs` — mark ∧ completed ∧ no replacement ∧ not question/edit/write → stub
 *   4. `removeManagedToolInputs`  — mark ∧ completed ∧ question → `input.questions` scrubbed
 *   5. `removeManagedToolErrors`  — mark ∧ error → every string input scrubbed
 *
 * Two consequences drive the table and are easy to get backwards:
 *   - Step 1 has NO status check and runs FIRST, so a marked edit/write is a full-part
 *     removal (a `prune` baseline) and never a visible replacement, error or not.
 *   - Step 2 requires `completed`, so a stale replacement on an ERROR part was INVISIBLE in
 *     v3. It must not become visible across the upgrade — hence no `legacy-opaque` for any
 *     error status, and no revision at all when an error part carries no mark.
 */
/** Historical pre-v4 migration input only; never a current SessionState. */
export interface LegacyV3MigrationState {
    manage: { toolIds: Set<string>; revisions: ToolRevisionJournal }
    extractDistillReplacements: Map<string, string>
    overflowWithheldCallIds: Set<string>
    lastCompaction: number
    pendingLegacyManageMessageIds: string[] | null
    legacyPersistedMigrationPending: boolean
    compressSummaries: CompressSummary[]
    compressJournal: CompressJournal
    legacyCompressedMessageIds: string[]
    nextCompressBlockId: number
}

export function migrateOutputRevisions(
    state: Pick<LegacyV3MigrationState, "manage" | "extractDistillReplacements" | "overflowWithheldCallIds" | "lastCompaction" | "pendingLegacyManageMessageIds">,
    messages: readonly WithParts[],
): ToolRevisionJournal {
    const revisions: ToolRevisionJournal = {}
    const pendingLegacyMessageIds = new Set(state.pendingLegacyManageMessageIds ?? [])

    for (const msg of messages) {
        // A compacted message's parts are not rendered at all, so there is no v3 appearance
        // to preserve and nothing to migrate.
        if (
            isNativelyCompacted(state, msg) ||
            pendingLegacyMessageIds.has(msg.info.id)
        ) {
            continue
        }

        const messageId = msg.info?.id
        if (typeof messageId !== "string" || messageId.length === 0) continue
        const commit: CommitBoundary = { kind: "legacy-message", messageId }

        for (const part of Array.isArray(msg.parts) ? msg.parts : []) {
            if (part.type !== "tool") continue
            const callID = (part as { callID?: string }).callID
            if (!callID) continue
            // Withheld output has its own active appearance (an overflow notice) that is
            // re-applied from `overflowWithheldOutputs`, not from a body revision.
            // §16: "no fabricated body revision; preserve the separate active appearance".
            if (state.overflowWithheldCallIds.has(callID)) continue

            const status = (part as any).state?.status
            if (status !== "completed" && status !== "error") continue // nonterminal → no revision

            const tool = (part as any).tool as string | undefined
            const marked = state.manage.toolIds.has(callID)
            const replacement = state.extractDistillReplacements.get(callID)

            const representation = classifyLegacyRepresentation({
                tool,
                status,
                marked,
                replacement,
            })
            if (!representation) continue

            const revision: ToolRevision = { representation, commit }
            revisions[callID] = [revision]
        }
    }

    return revisions
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4A (2026-09-04) — EXPORTED, behavior unchanged, so the
 * inert output-authority migration-candidate engine (`./output-authority-migration-candidate.ts`)
 * reuses this EXACT classification rather than hand-copying it. §3.11's migration algorithm
 * requires grounding "the actual pre-cutover latent flat body disposition under the current
 * five-mutator precedence" in EXECUTABLE source, not a restated copy that could silently drift
 * from this function the next time the five mutators in `apply-management.ts` change. This is
 * the single source of truth for "what does the flat classification currently compute" — the
 * v3→v4 migration below and the Addendum candidate engine both call it, so neither can diverge
 * from the other. No call site, signature, or behavior changes; only visibility does.
 */
export function classifyLegacyRepresentation(input: {
    tool: string | undefined
    status: "completed" | "error"
    marked: boolean
    replacement: string | undefined
}): ToolRepresentation | null {
    const { tool, status, marked, replacement } = input
    const isEditWrite = tool === "edit" || tool === "write"

    if (status === "error") {
        // Mark present (stale replacement present or absent) → `prune` baseline: error-input
        // scrub for ordinary/question forms, full-part removal for edit/write. Both are the
        // same v4 representation — `prune` renders per §2.11's per-form active-prune rows.
        // No mark → raw / no revision: the stale replacement was invisible in v3.
        return marked ? { kind: "prune" } : null
    }

    if (isEditWrite) {
        // Marked → step 1 removed the whole part before any replacement could apply.
        if (marked) return { kind: "prune" }
        // Replacement without a mark → v3 rendered it, so it stays visible and opaque.
        if (replacement !== undefined) {
            return { kind: "legacy-opaque", form: tool === "edit" ? "edit" : "write", text: replacement }
        }
        return null
    }

    if (tool === "question") {
        if (replacement !== undefined) {
            // v3 rendered the replacement AND, when marked, scrubbed `input.questions`.
            // Both byte-states must survive, which is what `questionInput` records (B4).
            return {
                kind: "legacy-opaque",
                form: "question",
                text: replacement,
                questionInput: marked ? "scrubbed" : "raw",
            }
        }
        // Mark without a replacement → the question-input scrub alone.
        return marked ? { kind: "prune" } : null
    }

    // Ordinary completed.
    if (replacement !== undefined) return { kind: "extract-distill", text: replacement }
    return marked ? { kind: "prune" } : null
}

export interface V4MigrationSummary {
    blocks: number
    floorSize: number
    revisions: number
    highWater: number
    duplicateBlockIds: number[]
}

/**
 * §16, applied to live state at first reconciliation. Mutates `state` and clears the
 * pending flag; the CALLER marks persistence pending, so this module never imports
 * `persistence.ts` (which imports this one for the loader's fail-closed).
 *
 * Order matters in one place only: the floor is migrated BEFORE the records are sealed,
 * because step 3 binds each record's immutable origin proof over its migration bytes plus
 * the FLOOR EVIDENCE. Sealing at adoption is the F-22 precedent — the value is fixed by the
 * state that actually adopted the record, not recomputed per render against an accumulating
 * floor.
 */
export function migratePersistedStateToV4(
    state: LegacyV3MigrationState,
    messages: readonly WithParts[],
    logger: Logger,
): V4MigrationSummary {
    const legacyFlat = state.pendingLegacyManageMessageIds
    if (legacyFlat === null) {
        throw new Error("v3→v4 migration has no pending legacy manage.messageIds input")
    }

    // Step 6 (EX-3), migration side. The restore path has already run the same two passes
    // over this array, so this is normally a no-op — but §16 step 6 governs what the
    // MIGRATION writes, and a journal is about to be built from these IDs and validated for
    // uniqueness. Re-running the one shared assignment is cheaper than depending on a
    // caller two modules away.
    const { duplicateBlockIds } = assignLegacyBlockIds(state.compressSummaries)

    // Step 2 first — step 3 seals over this evidence.
    const floor = migrateLegacyFloor(legacyFlat)

    // Step 1: each active v3 summary becomes a legacy record skeleton with
    // `commit:{kind:'legacy-unanchored'}`. No message boundary is inferred from the anchor.
    // Step 3: seal — immutable `originProof` over migration bytes + floor evidence, empty
    // `forkLineage`, then the initial `recordIntegrityFingerprint`. Migration cannot
    // fabricate an `originBoundFingerprint`; a legacy record has no bound candidate.
    const journal: CompressJournal = legacyRecordsFromV3(state.compressSummaries).map((record) =>
        sealLegacyRecord(record, floor),
    )

    // Step 4: the high-water is session-lineage, so it is the ceiling of everything ever
    // allocated, not of what is active now.
    const highWater = Math.max(
        1,
        state.nextCompressBlockId,
        ...state.compressSummaries.map((summary: CompressSummary) => summary.blockId + 1),
    )

    // Step 5 is a statement about what migration does NOT do: exact topology and
    // predecessors begin with post-v4 exact records only. Nothing is fabricated here.

    // The graph must be loadable by the same validator the loader runs, or the very next
    // start would fail closed on state this migration just wrote.
    validateCompressionGraph(journal, { nextCompressBlockId: highWater })

    // §7.4: output migration must see the SAME pre-v4 omission bytes when deciding which raw
    // messages were outside the v3 model view. Give the existing classifier a short-lived view;
    // the migration-only carrier never becomes live `Manage` authority.
    const revisions = migrateOutputRevisions(state, messages)

    state.compressJournal = journal
    state.legacyCompressedMessageIds = floor
    state.nextCompressBlockId = highWater
    state.manage.revisions = revisions
    state.pendingLegacyManageMessageIds = null
    state.legacyPersistedMigrationPending = false

    const summary: V4MigrationSummary = {
        blocks: journal.length,
        floorSize: floor.length,
        revisions: Object.keys(revisions).length,
        highWater,
        duplicateBlockIds,
    }
    logger.info("Migrated persisted session state to v4", summary)
    return summary
}
