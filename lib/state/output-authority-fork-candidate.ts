/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4B (2026-09-04; integration-review coupling fix 2026-09-04) —
 * pure numeric-floor fork remap by source-survivor rank (Addendum §3.11.1), plus the coupled
 * exact-record fork projection (Addendum §3.12 C5's fork bullet).
 * P3: `output-authority-graph-fork.ts` now closes consumed edges, lineage, resealing and
 * shared graph/replay validation. The standalone record primitive remains validation-only;
 * its prepared argument is supplied by that whole-graph path, not a persistence permission.
 *
 * INERT: nothing here is called by `fork.ts`'s live `createSessionForkedHandler` /
 * `remapForkedState` / `verifyRemappedState` pipeline, and nothing here mutates any live
 * `SessionState`. It exists so a later, separately authorized lane (§9.3 Lane 6) has correct,
 * already-tested fork-remap logic for the NEW `ToolRevisionStream`/`ExactCompressCommitRecordCandidate`
 * domain — the domain the LIVE fork pipeline does not yet know about, because that pipeline
 * still remaps the OLD flat `ToolRevisionJournal` (`fork.ts#remapForkedRevisions`, which has no
 * floor to preserve) and the OLD `inducedOutputIds: string[]` (`fork.ts#projectExactRecord`).
 *
 * INTEGRATION-REVIEW COUPLING FIX (2026-09-04): the first pass of this module's exact-record
 * projection treated ANY carried stream for a `surviving-revision` effect as "matching" that
 * effect. That is unsound — a callId's stream can hold MULTIPLE revisions across its history
 * (an unrelated predecessor from an earlier, different commit; this record's own
 * `compress-induced` row; possibly more), and the record's OWN row could fail to survive a
 * fork's remap while an unrelated predecessor row survives instead. A caller reading only
 * `{status:"carried"}` would then believe this record's own effect travelled when it did not.
 * `projectForkedExactCandidateRecord` below replaces that unsound coupling with an EXACT match:
 * it proves, against the SOURCE stream, that a `surviving-revision` effect owns exactly one row
 * with `source:"compress-induced"` sharing this record's OWN commit identity, and that THAT
 * SPECIFIC row (not merely something) survives the remap — see that function's own doc comment.
 *
 * REUSES, NEVER DUPLICATES, THE LIVE REMAP PRIMITIVES. `fork.ts` already solved "remap one
 * `CommitBoundary`/`ToolRevision`/`AuthoredMutationKey` from a source session's raw addresses to
 * a target session's copied addresses" correctly and exhaustively — Lane 4B exports five of its
 * previously module-private pieces (`remapRevision`, `remapCommitBoundary`, `remapAuthoredKey`,
 * `ForkTargetIndex`, `buildForkTargetIndex`; see their own doc comments in `fork.ts` for the
 * "EXPORTED, behavior unchanged" note, matching Lane 4A's precedent of exporting
 * `classifyLegacyRepresentation`/`validateRevisionJournalShape` from `migration.ts`) and calls
 * them here rather than hand-copying a second version that could silently drift from the tested
 * one. `compress-journal.ts#commitIdentityKey` — the SAME "which application does this commit
 * belong to" formula CJ-3 sibling grouping already uses — is exported for the identical reason
 * and is THE identity this module matches a compress-induced row against its owning record.
 *
 * `mapMessageId`/`mapMessageIds` below ARE a small, deliberate exception to that reuse rule:
 * `fork.ts#mapCoupledIds` does the same one-line filter+map, but it takes a `ProjectionContext`
 * — a live-fork-only type carrying `soft`/`hopFor`/`copiedCallIDs` fields this module has no use
 * for and would have to fabricate just to call it. Duplicating three lines of filter+map is a
 * materially smaller and safer bet than forcing `fork.ts` to export a broad, fork-pipeline-
 * specific context type merely to unlock one trivial helper.
 *
 * A LEAF-ISH MODULE FOR PRODUCTION CODE: imports types plus the Lane-2/Lane-3 helpers from
 * `./types`, `./output-authority-candidate-validators`, and `./exact-candidate-topology`
 * (`buildValidatedExactCandidateRecord`/`ExactCandidateRecordShell` — the SAME shell-merge-and-
 * validate helper Lane 3 already built and this module's own test suite previously used
 * directly); `commitIdentityKey` from `./compress-journal`; and the five remap primitives above
 * from `../fork`. None of `compress-journal.ts`, `exact-candidate-topology.ts`, or `../fork`
 * imports from `staged-queue.ts`, `bind.ts`, `compress.ts`, or this module, so no import cycle
 * is introduced. `RawMessageIndex` construction for the target side reuses the ALREADY-exported
 * `buildRawMessageIndex` from `../messages/active-representation` — the same builder `fork.ts`
 * itself already imports for its own live `commitSurvives` checks.
 */
import type {
    CompressOutputEffect,
    ExactCandidateTopology,
    ExactCompressCommitRecordCandidate,
    ForkLineageHop,
    MigrationBarrierRevision,
    RawMessageIndex,
    ToolRevision,
    ToolRevisionStream,
    ToolRevisionStreamJournal,
} from "./types"
import type { ForkTargetIndex, SessionForkInfo } from "../fork"
import { buildForkTargetIndex, remapAuthoredKey, remapCommitBoundary, remapRevision } from "../fork"
import {
    OutputAuthorityCandidateError,
    validateExactCompressCommitRecordCandidateTopology,
    validateToolRevisionStreamShape,
} from "./output-authority-candidate-validators"
import { buildValidatedExactCandidateRecord } from "./exact-candidate-topology"
import type { ExactCandidateRecordShell } from "./exact-candidate-topology"
import { commitIdentityKey } from "./compress-journal"
import { computeCandidateRecordIntegrity } from "./fingerprints"

// Re-exported so a caller of this module never has to import `../fork` directly merely to build
// the `target` argument every function below requires — the SAME reasoning
// `exact-candidate-topology.ts` gives for re-exporting `ExactCandidateTopology`/
// `ExactCandidateTopologyResult` from `./types` rather than making every importer reach past it.
export type { ForkTargetIndex, SessionForkInfo }
export { buildForkTargetIndex }

// ============================================================================
// §3.11.1 — numeric-floor fork remap by source-survivor rank
// ============================================================================

export type ForkedToolRevisionStreamResult =
    | {
          readonly status: "carried"
          readonly stream: ToolRevisionStream
          /**
           * Integration-review addition — diagnostic only, NEVER persisted (no barrier ID is
           * introduced; §3.11.1's own rationale for why one is unnecessary is unchanged). One
           * entry per surviving revision, in the SAME order as `stream.revisions`:
           * `survivingSourceIndices[i]` is the ORIGINAL index within `source.revisions` of the
           * revision now at `stream.revisions[i]`. This is what lets a caller
           * (`projectForkedExactCandidateRecord` below, or a test) prove directly that a
           * SPECIFIC source row survived — via `survivingSourceIndices.indexOf(knownSourceIndex)`
           * — rather than merely that SOMETHING in the stream did. It is also how
           * `renderFrom` for a barrier-retained stream is computed below: the barrier's own
           * position within this same array IS its survivor rank, by construction.
           */
          readonly survivingSourceIndices: readonly number[]
      }
    | { readonly status: "dropped" }

/**
 * A candidate `MigrationBarrierRevision`'s `commit` is restricted to exactly
 * `legacy-message | legacy-unanchored` (`./types`), so it remaps through the SAME
 * `remapCommitBoundary` switch an ordinary revision uses — no barrier-specific remap formula to
 * keep in sync with it. `representation` never carries a host identity (it is either
 * `{kind:"raw-baseline"}` or an ordinary `ToolRepresentation`, none of whose fields are
 * message/part addresses) and passes through unchanged.
 */
function remapMigrationBarrierRevision(
    barrier: MigrationBarrierRevision,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): MigrationBarrierRevision | null {
    const commit = remapCommitBoundary(barrier.commit, input, target)
    if (!commit) return null
    if (commit.kind !== "legacy-message" && commit.kind !== "legacy-unanchored") {
        // Structurally unreachable: `remapCommitBoundary`'s switch is keyed on `commit.kind` and
        // preserves it on every branch a barrier's restricted union can reach, so a
        // `legacy-message`/`legacy-unanchored` input can never come back as a different kind.
        // Guarded anyway rather than asserted away, matching this codebase's own-property/
        // shape-paranoia elsewhere (`output-authority-candidate-validators.ts`'s `rawDisposition`
        // pattern) — a defect that could only be reached by a FUTURE change to that switch must
        // fail closed here, not silently mint a barrier with an out-of-domain commit kind.
        return null
    }
    return { ...barrier, commit }
}

/**
 * Addendum §3.11.1 — remaps one candidate `ToolRevisionStream` for a fork, preserving a migrated
 * floor's MEANING (a validated property of the filtered stream) rather than copying its byte
 * position. `source` must already be a valid stream — this function calls
 * `validateToolRevisionStreamShape` on it FIRST and lets a malformed source throw before any
 * remapping is attempted ("no clamp/default/copy of invalid floor; source ... invalidity fails
 * whole candidate"), and calls it again on the constructed result before returning ("child
 * invalidity fails whole candidate").
 *
 * THREE CASES, exactly Addendum §3.11.1 steps 2/4/5:
 *
 *  - NON-MIGRATED (no barrier, `renderFrom === 0`, already proven by the validator above):
 *    filter+remap every entry in order via the reused `remapRevision`, preserving relative
 *    order. A non-empty survivor list gets `renderFrom = 0`; an empty one returns `"dropped"`
 *    (the per-callID map entry this stream belongs to must be OMITTED, never stored as an empty
 *    array — Lane 2's own validator rejects a present-but-empty stream, so "dropped" is the only
 *    honest outcome here, matching `fork.ts#remapForkedRevisions`'s existing
 *    `if (carried.length > 0) result[callID] = carried` omission rule for the old flat domain).
 *
 *  - MIGRATED, BARRIER RETAINED (the barrier's own `remapMigrationBarrierRevision` succeeds):
 *    retain every OTHERWISE-remappable revision in source order — dormant pre-floor history
 *    included, not only the post-floor suffix — and set the child floor to the barrier's own
 *    position within the resulting SURVIVOR array (`survivingSourceIndices.indexOf(barrierIndex)`).
 *    That position and "count of surviving source indices strictly before `source.renderFrom`"
 *    are the same number by construction: walking the full source in order and pushing only
 *    survivors means every entry pushed before the barrier's own push is, by definition, a
 *    surviving index less than `source.renderFrom`. This computes RANK, never a copied numeric
 *    index — the discriminating property F-A1 exists to catch: a scenario where an earlier
 *    dormant row drops moves the barrier's own array position without moving its RANK-derived
 *    floor value. Deriving `renderFrom` from `survivingSourceIndices` (a single source of truth)
 *    rather than tracking it in a parallel counter is deliberate: two formulas that have to agree
 *    are how they eventually disagree.
 *
 *  - MIGRATED, BARRIER DROPPED (the barrier's commit does not survive the fork): drop every
 *    source row at or below the old floor UNCONDITIONALLY — even an individually remappable
 *    dormant predecessor — because a copied one would let a later death of a retained post-floor
 *    revision resurrect a representation the old renderer never showed (F-A2). Only the
 *    remappable POST-floor suffix is retained, at a fresh `renderFrom = 0`; an empty suffix
 *    returns `"dropped"`, matching the non-migrated empty case.
 *
 * DOES NOT PERSIST A BARRIER ID. The only two identities a barrier carries into the child are
 * its remapped `commit` (a host address, already required) and its ORDINAL POSITION in the
 * result array (`renderFrom` itself, recomputed fresh every remap) — Addendum §3.11.1's own
 * rationale for why one is unnecessary: "one stream has one cutline and fork already carries the
 * ordered source-index information needed to compute its survivor rank." `survivingSourceIndices`
 * is a diagnostic RETURN VALUE, not a barrier ID — it is discarded by any caller that does not
 * need it and is never itself persisted.
 */
export function remapToolRevisionStreamCandidate(
    source: ToolRevisionStream,
    input: SessionForkInfo,
    target: ForkTargetIndex,
    sourceCommitSurvives?: (commit: import("./types").CommitBoundary) => boolean,
): ForkedToolRevisionStreamResult {
    validateToolRevisionStreamShape(source)

    const barrierIndex = source.revisions.findIndex(
        (revision) =>
            Object.prototype.hasOwnProperty.call(revision, "source") &&
            (revision as { source?: unknown }).source === "migration-barrier",
    )

    if (barrierIndex === -1) {
        const survivors: ToolRevision[] = []
        const survivingSourceIndices: number[] = []
        source.revisions.forEach((revision, sourceIndex) => {
            const remapped = sourceCommitSurvives && !sourceCommitSurvives(revision.commit)
                ? null : remapRevision(revision as ToolRevision, input, target)
            if (remapped) {
                survivors.push(remapped)
                survivingSourceIndices.push(sourceIndex)
            }
        })
        if (survivors.length === 0) return { status: "dropped" }
        const stream: ToolRevisionStream = { revisions: survivors, renderFrom: 0 }
        validateToolRevisionStreamShape(stream)
        return { status: "carried", stream, survivingSourceIndices }
    }

    const barrier = source.revisions[barrierIndex] as MigrationBarrierRevision
    const remappedBarrier = sourceCommitSurvives && !sourceCommitSurvives(barrier.commit)
        ? null : remapMigrationBarrierRevision(barrier, input, target)

    if (remappedBarrier) {
        const survivors: Array<ToolRevision | MigrationBarrierRevision> = []
        const survivingSourceIndices: number[] = []
        source.revisions.forEach((revision, sourceIndex) => {
            if (sourceIndex === barrierIndex) {
                survivors.push(remappedBarrier)
                survivingSourceIndices.push(sourceIndex)
                return
            }
            const remapped = sourceCommitSurvives && !sourceCommitSurvives(revision.commit)
                ? null : remapRevision(revision as ToolRevision, input, target)
            if (remapped) {
                survivors.push(remapped)
                survivingSourceIndices.push(sourceIndex)
            }
        })
        // The barrier always survives its own remap in this branch, so it is always present in
        // `survivingSourceIndices` and `indexOf` never returns -1.
        const renderFrom = survivingSourceIndices.indexOf(barrierIndex)
        const stream: ToolRevisionStream = { revisions: survivors, renderFrom }
        validateToolRevisionStreamShape(stream)
        return { status: "carried", stream, survivingSourceIndices }
    }

    const survivors: ToolRevision[] = []
    const survivingSourceIndices: number[] = []
    for (let sourceIndex = barrierIndex + 1; sourceIndex < source.revisions.length; sourceIndex++) {
        const row = source.revisions[sourceIndex] as ToolRevision
        const remapped = sourceCommitSurvives && !sourceCommitSurvives(row.commit)
            ? null : remapRevision(row, input, target)
        if (remapped) {
            survivors.push(remapped)
            survivingSourceIndices.push(sourceIndex)
        }
    }
    if (survivors.length === 0) return { status: "dropped" }
    const stream: ToolRevisionStream = { revisions: survivors, renderFrom: 0 }
    validateToolRevisionStreamShape(stream)
    return { status: "carried", stream, survivingSourceIndices }
}

// ============================================================================
// §3.12 C5 fork bullet — coupled exact-record fork projection
// ============================================================================

export interface ForkedExactCandidateRecordCarried {
    readonly status: "carried"
    /**
     * Integration-review correction (2026-09-04, round 2) — renamed from `candidate` and paired
     * with the `installable: false` brand below. This is a FULLY VALIDATED candidate shape —
     * `validateExactCompressCommitRecordCandidateTopology` has already run (via
     * `buildValidatedExactCandidateRecord`) and thrown on any defect before this result could be
     * constructed — but it is NOT a genuine, installable/persistable forked record:
     * `consumedBlocks`, `integrity.forkLineage`, and `integrity.recordIntegrityFingerprint` are
     * carried through VALIDATION-ONLY (see this function's own doc comment for exactly which
     * fields are properly remapped versus passed through, and why). The name and the brand exist
     * together so a future caller cannot reach for `.candidate` and mistake structural validity
     * for installation-readiness — Lane 6 must compose this shape's topology/remapped shell
     * fields with the live `projectExactRecord`'s own consumed-edge/lineage/reseal logic
     * (`mapConsumedEdges`, `ctx.hopFor`, `recomputeRecordIntegrity`) before anything derived from
     * it may be installed or persisted.
     */
    readonly validationOnlyCandidate: ExactCompressCommitRecordCandidate
    /**
     * Explicit brand, not merely a doc comment — literal `false`, always, on this arm. Prevents
     * accidental future authority use: a caller reading `result.installable` gets a type-level
     * `false` it cannot silently coerce away, rather than relying on remembering that
     * `validationOnlyCandidate`'s name implies the same thing.
     */
    readonly installable: false
    /** Remapped streams for every callId this record has an effect on AND that was copied by
     *  this fork — for BOTH `surviving-revision` and `subsumed-by-parent-removal` effects, since
     *  a subsumed callId's stream may legitimately hold unrelated predecessor history that must
     *  still travel. A DELTA the caller merges into the target's own `ToolRevisionStreamJournal`,
     *  never a full journal. */
    readonly revisions: ToolRevisionStreamJournal
    /** CallIDs whose effect (and any matching stream) dropped because the call itself was not
     *  copied by this fork. Diagnostic parity with the live `projectExactRecord`'s soft-logged
     *  `droppedInduced`/`droppedEvidence` counts — never a persisted field, never consulted by
     *  this function's own control flow. */
    readonly droppedCallIds: readonly string[]
    /**
     * Post-audit correction — a `preserveEvidence` entry can be excluded from
     * `validationOnlyCandidate.preserveEvidence` below for either of two reasons the filter
     * below collapses into one silent `false`: the preserved call itself was not copied by this
     * fork (`copiedCallIDs`), or it WAS copied but its recorded parent did not map
     * (`mapMessageId`). BOTH are ordinary, non-failing post-fork attrition — a preserved call's
     * RETAINED PARENT can independently survive and map even when the preserve evidence naming
     * it cannot (the parent is what the stored summary was authored around; retaining it is
     * correct regardless — see `retainedMessageIds` above, filtered independently and never
     * dependent on any particular evidence entry surviving). But dropping the evidence SILENTLY
     * loses observability: nothing else in this result records that an authored-preserve
     * commitment quietly stopped being provable across this fork. Collected in the SAME order
     * as `record.preserveEvidence` (a plain push during that filter, matching `droppedCallIds`'s
     * own convention above) — diagnostic-only, exactly like `droppedCallIds`: never persisted,
     * never consulted by this function's own control flow, and it changes no record topology
     * and invents no authority. A future caller that wants to surface or act on this (an
     * operator diagnostic, or a decision to re-derive preserve evidence some other way) reads
     * it; this function itself does not.
     */
    readonly droppedPreserveEvidenceCallIds: readonly string[]
}

export type ForkedExactCandidateRecordOutcome =
    | ForkedExactCandidateRecordCarried
    | { readonly status: "dropped" }
    | { readonly status: "failed"; readonly reason: string }

/**
 * Addendum §3.12 C5 ("Fork: ... If the call is copied, its recorded parent must map and match
 * target raw or the compression carry fails whole — never drop only evidence while retaining its
 * revision") plus §9.3 Lane 4 items 1/3, as corrected by integration review (2026-09-04, two
 * rounds) — projects one FULL `ExactCompressCommitRecordCandidate` across a fork, exact-matching
 * each `surviving-revision` effect to the ONE source-stream row it actually owns (not merely "a"
 * carried stream), carrying the full remapped stream for every effect-bearing callId that was
 * copied, and finally validating the whole remapped candidate before returning it.
 *
 * VALIDATES THE SOURCE RECORD FIRST (round-2 correction). Before reading or mapping a single
 * effect, `record` is checked against its OWN raw snapshot via
 * `validateExactCompressCommitRecordCandidateTopology(record, sourceRaw)`. This is deliberately
 * the FIRST thing this function does: a malformed source record (a broken selected/removable/
 * retained partition, an effect whose parent does not resolve in `sourceRaw`, a duplicate output
 * callId, an inconsistent `preserveEvidence` entry — anything that validator already checks) must
 * fail as a TYPED candidate error, never as an uncaught `TypeError` from this function's own
 * per-effect loop reading a malformed field, and never as a fork-specific `{status:"failed"}`/
 * `{status:"dropped"}` result that would misrepresent a SOURCE-side defect as a FORK-side
 * outcome. `remapToolRevisionStreamCandidate` already validates each per-call STREAM this way
 * (via `validateToolRevisionStreamShape`, unchanged); this closes the matching gap for the
 * RECORD itself. This gate also makes the per-effect loop's own `seenCallIds` duplicate check
 * below UNREACHABLE in practice (the source validator already rejects a duplicate `outputEffects`
 * callId) — left in place as defense in depth rather than removed; the two checks cost nothing
 * meaningful to keep both.
 *
 * TAXONOMY OF OUTCOMES — deliberately three different mechanisms for three different kinds of
 * unsoundness, matching this codebase's existing distinction between a malformed INPUT (throw)
 * and a legitimate FORK OUTCOME that depends on the specific mapping (a status result):
 *
 *  - THROWS `OutputAuthorityCandidateError` when the INPUT is self-inconsistent independent of
 *    any particular fork — `record` fails `validateExactCompressCommitRecordCandidateTopology`
 *    against `sourceRaw` (checked FIRST, above); duplicate call ownership across `outputEffects`
 *    (also covered by that same check, kept as defense in depth); `record.commit` is
 *    the degraded-only `legacy-unanchored` kind (an EXACT record's own commit must be a real,
 *    falsifiable boundary — matching it via `commitIdentityKey` against `null` would be
 *    indistinguishable from every OTHER degraded record's own compress-induced rows, exactly the
 *    unsoundness `commitIdentityKey`'s own doc comment already warns against for CJ-3 grouping);
 *    a `subsumed-by-parent-removal` effect whose source stream nonetheless contains 1+ rows
 *    matching this record's own commit identity (a subsumed effect must own none); a
 *    `surviving-revision` effect whose source stream does not contain EXACTLY ONE such row (a
 *    well-formed record's own compress-induced revision is written atomically with the record
 *    itself at bind time — SOME OTHER count is a construction defect no fork could produce).
 *
 *  - RETURNS `{status:"dropped"}` when the record's own `commit` legitimately does not survive
 *    the copied prefix (DD-3's "commit survival first" — a temporal drop, not a loss, exactly as
 *    `fork.ts#projectExactRecord` treats it for the live type).
 *
 *  - RETURNS `{status:"failed", reason}` when the remap is ATTEMPTED against a specific fork's
 *    mapping and produces something incoherent: a copied effect's parent does not map, or maps
 *    to something `targetRaw` disagrees with; a `surviving-revision` effect's exactly-one matched
 *    source row does not itself survive the stream remap (found in source, but THIS SPECIFIC row
 *    drops — the coupling defect this rework corrects); the matched row's remapped commit
 *    disagrees with the record's own remapped commit (a defensive consistency check — see below
 *    for why it should never actually fire); the record's `anchorMessageId`/`authoredKey` does
 *    not map; or the final `buildValidatedExactCandidateRecord` call throws.
 *
 * THE EXACT-MATCH FIX (integration review, 2026-09-04). For each `surviving-revision` effect,
 * this function first searches the CALLID'S SOURCE STREAM (before any remapping) for rows whose
 * `source === "compress-induced"` AND whose `commitIdentityKey(row.commit)` equals
 * `commitIdentityKey(record.commit)` — the exact-record's OWN identity, computed once at entry.
 * There must be exactly one. That row's ORIGINAL INDEX is then required to appear in
 * `remapToolRevisionStreamCandidate`'s `survivingSourceIndices` for the WHOLE remapped stream —
 * proving the SPECIFIC row survived, not merely that the stream carried something. Only then is
 * the record's own remapped commit checked against that row's remapped commit (defensively;
 * since both started with the same identity and are remapped by the same deterministic
 * `remapCommitBoundary`, they are structurally the same commit value and must remap identically
 * — this check exists to fail loudly if that invariant is ever violated, not because it is
 * expected to fire). The FULL remapped stream (every revision that survived, not only the
 * matched one) is then carried into `revisions[callId]`, preserving whatever OTHER history that
 * callId also carries.
 *
 * UNRELATED PREDECESSOR HISTORY IS NEVER DISCARDED. For a copied `subsumed-by-parent-removal`
 * effect, this record owns no row in that callId's stream (checked, see the throw above) — but
 * the stream, if one exists in `sourceStreamsByCallId`, may still hold OLDER, UNRELATED
 * revisions from a different commit entirely. That stream is remapped and carried exactly as for
 * a surviving effect, with NO ownership requirement and NO fail-whole on a "dropped" outcome: a
 * subsumed effect's predecessor history is ordinary post-fork attrition when it does not survive,
 * never a coherence defect for THIS record.
 *
 *  - AN UN-COPIED CallID drops its effect and any matching stream in `sourceStreamsByCallId`
 *    together — recorded in `droppedCallIds`, never surfaced as a failure.
 *
 *  - `selectedSourceMessageIds` / `removableMessageIds` / `retainedMessageIds` / `omittedMessageIds`
 *    / `marginallyNewlyOmittedMessageIds` remap via the same filter+map rule as
 *    `fork.ts#projectExactRecord`'s `mapCoupledIds` (silent drop of an unmapped source ID, order
 *    preserved) — LOCATION facts, not authority grants, so an unmapped one is ordinary post-fork
 *    attrition. (The subset property `marginal ⊆ omitted` survives this independent filtering
 *    because both apply the SAME id-keyed function: an id in `marginal` is also in `omitted`, so
 *    if it maps when filtering one list it maps identically when filtering the other.)
 *
 *  - `preserveEvidence` remaps the SAME way `projectExactRecord` already treats it: filtered by
 *    `copiedCallIDs` AND a resolvable mapped parent, never fail-whole. Post-audit correction:
 *    every entry dropped by that filter now also has its callId collected into the returned
 *    `droppedPreserveEvidenceCallIds` (see that field's own doc comment) — diagnostic-only, so
 *    this remains a description of the SAME filtering behavior, not a new rule.
 *
 * SHELL FIELDS — REMAPPED WHERE INERT, VALIDATION-ONLY WHERE THAT WOULD BROADEN THIS LANE:
 *
 *  - `commit`: properly remapped via the reused `remapCommitBoundary` (already required for the
 *    DD-3 survival check above) — a real, address-bearing field this function's own correctness
 *    depends on.
 *  - `anchorMessageId`: properly remapped via this module's own `mapMessageId` — cheap, inert,
 *    and the live `projectExactRecord` treats an unmappable anchor as fail-whole for the same
 *    reason ("a CARRIED producer must have one; synthesizing it would fabricate evidence").
 *  - `authoredKey`: properly remapped via the reused, now-exported `remapAuthoredKey` — an
 *    EXACT record's authored key is REQUIRED (§2.3), so an unmappable one fails the record here
 *    exactly as it does live.
 *  - `createdBlockId` / `storedSummary`: passed through unchanged — neither is a host address
 *    (block IDs are ICM's own allocation, unaffected by a fork; stored summary is opaque prose
 *    the live code does not remap either).
 *  - `consumedBlocks`: passed through VALIDATION-ONLY (not remapped via a `mapConsumedEdges`
 *    equivalent). `validateExactCompressCommitRecordCandidateTopology` does not examine this
 *    field's values at all, so a genuine per-edge remap would add scope this lane's validation
 *    gate does not need. A future Lane 6 caller composing a REAL forked record must remap it
 *    properly, reusing `fork.ts#projectExactRecord`'s own `mapConsumedEdges` formula.
 *  - `integrity` (`originProof`/`forkLineage`/`recordIntegrityFingerprint`): passed through
 *    VALIDATION-ONLY. `originProof` is immutable across forks by the type's own contract, so
 *    passthrough is actually correct; `forkLineage`/`recordIntegrityFingerprint` are NOT given
 *    genuine fork-lineage treatment here (no new `ForkLineageHop` is appended, no fingerprint is
 *    recomputed) because doing so needs fork-boundary-level context (a `lastCopiedSourceMessageId`,
 *    a `mappingFingerprint`) this per-record function has no reason to also accept — exactly the
 *    "would broaden this lane" case the integration review names explicitly as acceptable to
 *    leave validation-only, since `validateExactCompressCommitRecordCandidateTopology` does not
 *    examine `integrity` either. A future Lane 6 caller reuses `fork.ts#projectExactRecord`'s own
 *    `ctx.hopFor` + the already-exported `recomputeRecordIntegrity` for a genuine reseal.
 *
 * "HISTORICAL OVERLAP ACROSS DIFFERENT COMMITS REMAINS LEGAL" is satisfied by SCOPE, not by a
 * check: this function processes exactly one record at a time and has no cross-record concept at
 * all, so it can never manufacture a same-callID conflict between unrelated commits — that
 * question belongs to the caller's own commit-group pass, exactly as Lane 2's
 * `validateNoSiblingOutputEffectCollision` doc comment requires ("Grouping records by commit
 * identity is the caller's job"). This module's own test suite demonstrates that pass directly,
 * over PROJECTED (not merely hand-authored) sibling candidates.
 */
export function projectForkedExactCandidateRecord(
    record: ExactCompressCommitRecordCandidate,
    sourceRaw: RawMessageIndex,
    sourceStreamsByCallId: ReadonlyMap<string, ToolRevisionStream>,
    input: SessionForkInfo,
    target: ForkTargetIndex,
    targetRaw: RawMessageIndex,
    prepared?: {
        hop: ForkLineageHop
        streams: ReadonlyMap<string, ForkedToolRevisionStreamResult>
        matches: ReadonlyMap<string, readonly number[]>
        targetIndices: ReadonlyMap<string, ReadonlyMap<number, number>>
    },
): ForkedExactCandidateRecordOutcome {
    // Round-2 correction: validate the SOURCE record against its own raw snapshot before
    // reading or mapping a single effect — see this function's own doc comment ("VALIDATES THE
    // SOURCE RECORD FIRST"). Throws OutputAuthorityCandidateError directly; never caught here,
    // never downgraded to a fork-specific status result.
    validateExactCompressCommitRecordCandidateTopology(record, sourceRaw, prepared ? "historical" : "construction")

    const sourceRecordCommitIdentity = commitIdentityKey(record.commit)
    if (sourceRecordCommitIdentity === null) {
        throw new OutputAuthorityCandidateError(
            `exact candidate record projection: record b${record.createdBlockId}'s own commit is the ` +
                'degraded-only "legacy-unanchored" kind, which has no stable commit identity to match a ' +
                "compress-induced revision against",
            { createdBlockId: record.createdBlockId },
        )
    }

    // DD-3 precedent: commit survival first. A legitimate temporal drop, never a failure.
    const remappedRecordCommit = remapCommitBoundary(record.commit, input, target)
    if (!remappedRecordCommit) return { status: "dropped" }

    const copiedCallIDs = new Set(input.copiedCallIDs)
    const mapMessageId = (id: string): string | undefined => {
        const mapped = input.messageIDMap[id]
        return typeof mapped === "string" && mapped ? mapped : undefined
    }
    const mapMessageIds = (ids: readonly string[]): string[] => {
        const out: string[] = []
        for (const id of ids) {
            const mapped = mapMessageId(id)
            if (mapped) out.push(mapped)
        }
        return out
    }

    const seenCallIds = new Set<string>()
    const droppedCallIds: string[] = []
    const outputEffects: CompressOutputEffect[] = []
    const revisions: ToolRevisionStreamJournal = {}

    for (const effect of record.outputEffects) {
        if (seenCallIds.has(effect.callId)) {
            throw new OutputAuthorityCandidateError(
                `exact candidate record projection: duplicate call ownership for ${effect.callId}`,
                { callId: effect.callId },
            )
        }
        seenCallIds.add(effect.callId)

        if (!copiedCallIDs.has(effect.callId)) {
            droppedCallIds.push(effect.callId)
            continue
        }

        const mappedParent = mapMessageId(effect.parentMessageId)
        if (!mappedParent) {
            return {
                status: "failed",
                reason:
                    `output ${effect.callId} is copied but its recorded parent ${effect.parentMessageId} ` +
                    "was not mapped by this fork",
            }
        }
        const located = targetRaw.toolsByCallId.get(effect.callId)
        if (!located || located.parentMessageId !== mappedParent) {
            return {
                status: "failed",
                reason:
                    `output ${effect.callId}'s mapped parent ${mappedParent} does not match its target ` +
                    `raw parent ${located ? located.parentMessageId : "(call not found in target raw)"}`,
            }
        }

        const sourceStream = sourceStreamsByCallId.get(effect.callId)

        // Exact-match the compress-induced row(s) this record itself owns in the source stream
        // — by IDENTITY (commitIdentityKey), never merely "a row exists". This is the coupling
        // fix's core: locate what THIS record actually owns before trusting anything survived.
        const matchingSourceIndices: number[] = [...(prepared?.matches.get(JSON.stringify([effect.callId, sourceRecordCommitIdentity])) ?? [])]
        if (!prepared && sourceStream) {
            sourceStream.revisions.forEach((row, index) => {
                const isCompressInduced =
                    Object.prototype.hasOwnProperty.call(row, "source") &&
                    (row as { source?: unknown }).source === "compress-induced"
                if (!isCompressInduced) return
                const rowIdentity = commitIdentityKey((row as ToolRevision).commit)
                if (rowIdentity !== null && rowIdentity === sourceRecordCommitIdentity) {
                    matchingSourceIndices.push(index)
                }
            })
        }

        if (effect.disposition === "subsumed-by-parent-removal") {
            if (matchingSourceIndices.length > 0) {
                throw new OutputAuthorityCandidateError(
                    `exact candidate record projection: output ${effect.callId} is ` +
                        `subsumed-by-parent-removal but its source stream contains ` +
                        `${matchingSourceIndices.length} compress-induced row(s) matching this record's ` +
                        "own commit identity — a subsumed effect must own none",
                    { callId: effect.callId },
                )
            }
            outputEffects.push({ callId: effect.callId, parentMessageId: mappedParent, disposition: "subsumed-by-parent-removal" })
            // Legitimate, UNRELATED predecessor history may still exist for this callId — remap
            // and carry whatever the stream holds for the global journal. Ordinary attrition if
            // it does not carry; never a failure for this record, which owns none of it.
            if (sourceStream) {
                const remappedStream = prepared?.streams.get(effect.callId) ?? remapToolRevisionStreamCandidate(sourceStream, input, target)
                if (remappedStream.status === "carried") revisions[effect.callId] = remappedStream.stream
            }
            continue
        }

        // surviving-revision — a well-formed record's own compress-induced row is written
        // atomically with the record at bind time, so any count other than exactly one is a
        // construction defect no fork could have produced.
        if (matchingSourceIndices.length !== 1) {
            throw new OutputAuthorityCandidateError(
                `exact candidate record projection: output ${effect.callId} is surviving-revision ` +
                    `but its source stream contains ${matchingSourceIndices.length} compress-induced ` +
                    "row(s) matching this record's own commit identity (exactly one is required)",
                { callId: effect.callId },
            )
        }
        const [matchedSourceIndex] = matchingSourceIndices
        const remappedStream = prepared?.streams.get(effect.callId) ?? remapToolRevisionStreamCandidate(sourceStream!, input, target)
        const targetIndexOfMatch = prepared
            ? prepared.targetIndices.get(effect.callId)?.get(matchedSourceIndex) ?? -1
            : remappedStream.status === "carried" ? remappedStream.survivingSourceIndices.indexOf(matchedSourceIndex) : -1
        if (remappedStream.status !== "carried" || targetIndexOfMatch < 0) {
            return {
                status: "failed",
                reason:
                    `output ${effect.callId}'s own compress-induced revision (source index ` +
                    `${matchedSourceIndex}) did not survive this fork's stream remap`,
            }
        }
        const matchedRemappedRow = remappedStream.stream.revisions[targetIndexOfMatch]
        if (commitIdentityKey(matchedRemappedRow.commit) !== commitIdentityKey(remappedRecordCommit)) {
            // Defensive only — see this function's own doc comment for why this should never
            // actually fire given deterministic remapping of two structurally-identical commits.
            return {
                status: "failed",
                reason:
                    `output ${effect.callId}'s remapped compress-induced revision commit does not ` +
                    "match this record's own remapped commit",
            }
        }

        outputEffects.push({
            callId: effect.callId,
            parentMessageId: mappedParent,
            disposition: "surviving-revision",
            parentBases: effect.parentBases,
        })
        revisions[effect.callId] = remappedStream.stream
    }

    // Post-audit correction — the same filter as before, but a dropped entry's callId is now
    // also collected (in the SAME order as `record.preserveEvidence`, matching `droppedCallIds`'s
    // own convention above) rather than silently discarded. See `droppedPreserveEvidenceCallIds`'s
    // own doc comment on `ForkedExactCandidateRecordCarried` for why this is diagnostic-only.
    const droppedPreserveEvidenceCallIds: string[] = []
    const preserveEvidence = record.preserveEvidence
        .filter((evidence) => {
            const survives = copiedCallIDs.has(evidence.callId) && mapMessageId(evidence.parentMessageId) !== undefined
            if (!survives) droppedPreserveEvidenceCallIds.push(evidence.callId)
            return survives
        })
        .map((evidence) => ({ ...evidence, parentMessageId: mapMessageId(evidence.parentMessageId)! }))

    const topology: ExactCandidateTopology = {
        selectedSourceMessageIds: mapMessageIds(record.selectedSourceMessageIds),
        removableMessageIds: mapMessageIds(record.removableMessageIds),
        retainedMessageIds: mapMessageIds(record.retainedMessageIds),
        omittedMessageIds: mapMessageIds(record.omittedMessageIds),
        outputEffects,
        preserveEvidence,
    }

    const remappedAnchor = mapMessageId(record.anchorMessageId)
    if (!remappedAnchor) {
        return {
            status: "failed",
            reason:
                `record b${record.createdBlockId} survives the copied prefix but its anchor message ` +
                `${record.anchorMessageId} was not mapped by this fork`,
        }
    }
    const remappedAuthoredKeyValue = remapAuthoredKey(record.authoredKey, input, target)
    if (!remappedAuthoredKeyValue) {
        return {
            status: "failed",
            reason: `record b${record.createdBlockId} survives the copied prefix but its authored key cannot be expressed in the target`,
        }
    }

    const consumedBlocks = prepared ? record.consumedBlocks.map((edge) => ({
        ...edge, anchorMessageId: mapMessageId(edge.anchorMessageId) ?? "",
    })) : record.consumedBlocks
    if (prepared && consumedBlocks.some((edge) => !edge.anchorMessageId)) {
        return { status: "failed", reason: "consumed edge anchor cannot be mapped" }
    }
    const shell: ExactCandidateRecordShell = {
        authoredKey: remappedAuthoredKeyValue,
        createdBlockId: record.createdBlockId,
        anchorMessageId: remappedAnchor,
        storedSummary: record.storedSummary,
        consumedBlocks,
        commit: remappedRecordCommit,
        integrity: {
            originProof: record.originProof, // immutable across forks — genuinely correct as-is
            forkLineage: prepared ? [...record.forkLineage, prepared.hop] : record.forkLineage,
            recordIntegrityFingerprint: record.recordIntegrityFingerprint, // validation-only
        },
        marginallyNewlyOmittedMessageIds: mapMessageIds(record.marginallyNewlyOmittedMessageIds),
    }

    let validationOnlyCandidate: ExactCompressCommitRecordCandidate
    try {
        validationOnlyCandidate = buildValidatedExactCandidateRecord(topology, shell, targetRaw)
        if (prepared) {
            validationOnlyCandidate.recordIntegrityFingerprint = computeCandidateRecordIntegrity(validationOnlyCandidate)
        }
    } catch (error) {
        return {
            status: "failed",
            reason: `remapped candidate record failed final validation: ${error instanceof Error ? error.message : String(error)}`,
        }
    }

    return {
        status: "carried",
        validationOnlyCandidate,
        installable: false,
        revisions,
        droppedCallIds,
        droppedPreserveEvidenceCallIds,
    }
}
