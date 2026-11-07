/**
 * CP-ctx-054 Addendum §3.9 — current journal-authority output materialization and projections.
 * Lane 6 wired these functions into model rendering, body tools, list admission, valuation,
 * overflow and statistics. The candidate names remain for the shared off-live construction
 * callers; they no longer mean this module is inert or has no production importers.
 *
 * Numeric `renderFrom` selection never visits dormant pre-floor rows. The table shares a
 * raw/commit-survival memo across its target set and uses the common representation renderer
 * in `active-representation.ts`; that module's operation/body matrix remains the only one.
 * `projectCandidateModelView` is a copy-on-write projection whose disposition distinguishes
 * borrowed presentation-owned parts from reachable bodies. Named consumer projections use
 * this same `ActiveOutput` algebra, not retired flat membership or a hidden raw-body fallback.
 *
 * Compression visibility is an input. CURRENT model/body/count consumers supply the certified
 * current snapshot (including per-block F17 suppression); structural validation and genuinely
 * incomplete-raw speculative calculations are different questions. This module does not
 * certify that supplied view, install session state, or change records/floors/commit ownership.
 * It imports validators and shared representation primitives, not its tool/command/hook callers.
 */
import type {
    ActiveOutput,
    CommitBoundary,
    DeepReadonly,
    ActiveRepresentationTable,
    CanonicalToolPart,
    DerivedCompressionView,
    MaterializationSnapshot,
    MigrationBarrierRevision,
    NativeCompactionView,
    OutputRepresentationState,
    RawMessageIndex,
    TargetAddress,
    ToolRepresentation,
    ToolRevision,
    ToolRevisionStream,
    WithholdingView,
    WithParts,
} from "./types"
import {
    admitRepresentationForTarget,
    buildRawMessageIndex,
    externalBodylessReason,
    getCanonicalBody,
    renderActiveOutputForTarget,
    resolveTargetIdentity,
} from "../messages/active-representation"
import { validateToolRevisionStreamShape } from "./output-authority-candidate-validators"
import { validateOutputRepresentationCandidate } from "./output-authority-migration-candidate"

// ============================================================================
// 1. Numeric-floor active-revision selection (Addendum §3.11.1's render-time counterpart)
// ============================================================================

/**
 * The outcome of selecting one `ToolRevisionStream`'s currently-active revision against fresh
 * raw. Exposes enough SOURCE/INDEX evidence for diagnostics and tests (`sourceIndex`, whether
 * the selected row was the migration barrier) but mints no persisted identity — there is no
 * `barrierId` field anywhere in this type, matching DD-10's own rationale ("a stable barrier
 * identifier would add a new persisted identity... without distinguishing any additional
 * state"). `sourceIndex` is a transient array position recomputed on every call, never stored.
 */
export type CandidateActiveRevisionSelection =
    | {
          readonly kind: "raw"
          /** `"no-stream"`: no entry for this callID at all (an empty authority MAP is
           *  authoritative and yields raw — distinct from a present-but-empty stream, which
           *  Lane 2's validator rejects as malformed). `"no-surviving-revision"`: a stream
           *  exists, but no revision at or after `renderFrom` has a surviving commit. */
          readonly reason: "no-stream" | "no-surviving-revision"
      }
    | {
          /** The selected row is a migration barrier whose stored form was
           *  `{kind:"raw-baseline"}` — the model's visible form at cutover WAS fresh raw, not a
           *  stored body. A migration barrier therefore never by itself grants body reach: this
           *  arm resolves to raw exactly as `{kind:"raw"}` does at the render layer, and is kept
           *  distinct only so a caller/test can see WHY raw was selected. */
          readonly kind: "raw-baseline"
          readonly sourceIndex: number
      }
    | {
          readonly kind: "representation"
          readonly representation: ToolRepresentation
          readonly sourceIndex: number
          readonly isBarrier: boolean
      }

/** True only for a genuine, own-property `source: "migration-barrier"` marker — an inherited or
 *  merely-present-as-undefined `source` never masquerades as a barrier (mirrors the identical
 *  own-property discriminant `output-authority-candidate-validators.ts#validateToolRevisionStreamShape`
 *  already uses, reused verbatim here rather than re-invented). */
function isMigrationBarrierRevision(
    revision: ToolRevision | MigrationBarrierRevision,
): revision is MigrationBarrierRevision {
    return (
        Object.prototype.hasOwnProperty.call(revision, "source") &&
        (revision as { source?: unknown }).source === "migration-barrier"
    )
}

/**
 * Selects one `ToolRevisionStream`'s currently-active revision against fresh raw: validates the
 * WHOLE stream first (fail closed on a malformed floor/barrier/revision shape — never clamp,
 * default, or silently tolerate one), then searches strictly newest-to-oldest, bounded below by
 * `stream.renderFrom` INCLUSIVE, for the first revision whose `commitSurvives`. A migrated
 * stream's rows strictly BELOW `renderFrom` are the dormant pre-cutover history the floor exists
 * to hide — this loop's lower bound is exactly that floor, so a dormant row is NEVER inspected
 * for survival, regardless of whether its own commit would in fact still survive. That is the
 * discriminating property a naive "search the whole array" selector would get wrong (Addendum
 * F-A1/F-A2's failure class, at render time rather than fork time).
 *
 * `stream === undefined` (no map entry for this callID at all) is the ORDINARY "never managed"
 * case and resolves `{kind:"raw", reason:"no-stream"}` without touching the validator — an
 * empty authority MAP is itself authoritative, matching `materializeActiveOutput`'s own
 * `journal === undefined` handling in the live path. A PRESENT stream with zero revisions is a
 * different, malformed case entirely (Lane 2 forbids it structurally) and `validateToolRevisionStreamShape`
 * throws on it here exactly as it does everywhere else that type is trusted.
 */
export function selectCandidateActiveRevision(
    stream: ToolRevisionStream | undefined,
    raw: RawMessageIndex,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
): CandidateActiveRevisionSelection {
    if (stream === undefined) {
        return { kind: "raw", reason: "no-stream" }
    }

    validateToolRevisionStreamShape(stream)
    return selectValidatedCandidateRevision(stream, candidateCommitSurvival(raw, fingerprintOrderedPartIds))
}

/** Called only within one synchronous build over one immutable raw snapshot. Never cache
 * across requests. Part membership is already indexed, so only prefix hashing needs a memo.
 * Keys encode message/prefix, not object identity: persisted rows commonly contain independent
 * objects for the same commit. Distinct expected fingerprints share the actual prefix hash
 * but are compared independently. Cost: O(revisions + sum of distinct hashed prefix lengths),
 * not revisions times the shared boundary's part count. Distinct prefix lengths are not free;
 * the hash callback is opaque, so this does not claim an incremental-prefix hash algorithm.
 */
/** Candidate graph validation also uses this request-local closure; never retain it in state. */
export function candidateCommitSurvival(
    raw: RawMessageIndex,
    fingerprint: (partIds: readonly string[]) => string,
): (commit: CommitBoundary) => boolean {
    const prefixHashes = new Map<string, string>()
    return (commit) => {
        if (commit.kind === "legacy-unanchored") return true
        if (commit.kind === "legacy-message") return raw.messagesById.has(commit.messageId)
        const parts = raw.partsByMessageId.get(commit.messageId)
        let survives = false
        if (parts) {
            if (commit.kind === "tool-call") {
                survives = parts.toolPairs.has(JSON.stringify([commit.partId, commit.callId]))
            } else if (commit.kind === "after-part") {
                survives = parts.ids.has(commit.partId)
            } else if (parts.orderedIds[commit.tailPartIndex] === commit.tailPartId) {
                const prefixKey = JSON.stringify([commit.messageId, commit.tailPartIndex])
                if (!prefixHashes.has(prefixKey)) {
                    prefixHashes.set(prefixKey, fingerprint(parts.orderedIds.slice(0, commit.tailPartIndex + 1)))
                }
                survives = prefixHashes.get(prefixKey) === commit.orderedPartIdsFingerprint
            }
        }
        return survives
    }
}

function selectValidatedCandidateRevision(
    stream: ToolRevisionStream | undefined,
    survives: (commit: CommitBoundary) => boolean,
): CandidateActiveRevisionSelection {
    if (!stream) return { kind: "raw", reason: "no-stream" }
    for (let index = stream.revisions.length - 1; index >= stream.renderFrom; index--) {
        const revision = stream.revisions[index]
        if (!survives(revision.commit)) continue

        if (isMigrationBarrierRevision(revision)) {
            if (revision.representation.kind === "raw-baseline") {
                return { kind: "raw-baseline", sourceIndex: index }
            }
            return {
                kind: "representation",
                representation: revision.representation,
                sourceIndex: index,
                isBarrier: true,
            }
        }

        return {
            kind: "representation",
            representation: revision.representation,
            sourceIndex: index,
            isBarrier: false,
        }
    }

    return { kind: "raw", reason: "no-surviving-revision" }
}

// ============================================================================
// 2. Candidate materialization — the stream-domain caller of the ONE shared renderer
// ============================================================================

/**
 * The candidate-domain sibling of `materializeActiveOutput` (`../messages/active-representation.ts`):
 * identical shape, identical precedence, differing only in WHERE the selected `ToolRepresentation`
 * comes from. Both resolve identity, then call the SAME `renderActiveOutputForTarget` — so the
 * required precedence ("absent → compressed-parent → other external bodyless → nonterminal →
 * selected representation/raw") is structural, not a convention this function has to re-implement
 * or could get out of sync with the live path on. `identity.kind === "absent"` is handled by this
 * function directly (mirroring the live caller) because it needs no `target`/`address` at all.
 *
 * Integration-review correction: the representation-selection thunk passed to
 * `renderActiveOutputForTarget` is LAZY — `selectCandidateActiveRevision` runs only if and when
 * the shared renderer actually reaches the point where it needs a representation, i.e. strictly
 * AFTER every bodyless/nonterminal check has failed to match. The original, pre-correction
 * version called `selectCandidateActiveRevision` EAGERLY, before `renderActiveOutputForTarget`
 * ran at all — and `selectCandidateActiveRevision` begins by calling
 * `validateToolRevisionStreamShape`, which THROWS on a malformed stream. An occurrence that is
 * ALSO currently compressed/withheld/nonterminal for an unrelated reason would then have thrown
 * instead of correctly resolving to `external-bodyless`/`nonterminal`. The thunk closes that hole:
 * a compressed/withheld/nonterminal target never triggers stream validation at all.
 *
 * SCOPE OF THAT GUARANTEE (integration-review correction — the original comment overstated it):
 * laziness here is a property of THIS FUNCTION CALLED IN ISOLATION — several of this suite's own
 * tests call it directly, and any future caller that does the same inherits the same guarantee.
 * It is NOT a claim that a malformed stream can never surface as an error anywhere in the
 * candidate domain. `materializeCandidateActiveTable` below — the normal entry point for
 * building a table — calls `validateOutputRepresentationCandidate` FIRST, unconditionally, over
 * the WHOLE `OutputRepresentationState`: every stream for every callID the state carries, not
 * only `targetCallIds`, and not only streams whose occurrence currently happens to be active. A
 * malformed stream anywhere in the state — including one belonging to an occurrence that is
 * currently bodyless, nonterminal, or not even requested — DOES throw there, before this
 * function is called for any target. The two behaviors are not in tension: whole-state
 * validation is a stronger, earlier gate that happens to sit in front of this function's own
 * laziness on the table-building path; this function's laziness is what governs when it is
 * called directly, without that gate ahead of it.
 */
interface CandidateOutputInput {
    identity: ReturnType<typeof resolveTargetIdentity>
    stream: ToolRevisionStream | undefined
    snapshot: Pick<MaterializationSnapshot, "raw" | "compressionView" | "withholdingView" | "nativeCompactionView">
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string
}

export function materializeActiveOutputFromCandidateStream(input: CandidateOutputInput): ActiveOutput {
    return materializeWithSelection(input, () => selectCandidateActiveRevision(
        input.stream, input.snapshot.raw, input.fingerprintOrderedPartIds,
    ))
}

function materializeWithSelection(input: CandidateOutputInput, select: () => CandidateActiveRevisionSelection): ActiveOutput {
    const { identity, snapshot } = input

    if (identity.kind === "absent") {
        return { kind: "absent", callID: identity.callID, reason: identity.reason }
    }

    const target = identity.target
    const address = { callID: target.callID, parentMessageId: target.parentMessageId, partId: target.partId }

    const active = renderActiveOutputForTarget(
        target,
        address,
        () => {
            const selection = select()
            return selection.kind === "representation" ? selection.representation : null
        },
        snapshot,
    )
    // Historical edit/write pruning removed the entire part even while pending. Preserve
    // that appearance only for the selected migration barrier; keep the nonterminal class
    // so body operations still reject, and ordinary revisions cannot gain this exception.
    const floor = input.stream?.revisions?.[input.stream.renderFrom]
    if (active.kind === "nonterminal" && floor && isMigrationBarrierRevision(floor) &&
        (hostToolIs(target.rawPart.tool, "edit") || hostToolIs(target.rawPart.tool, "write"))) {
        const selection = select()
        if (selection.kind === "representation" && selection.isBarrier && selection.representation.kind === "prune") {
            return { ...active, historicalPartSuppressed: true }
        }
    }
    return active
}

/**
 * Addendum §9.3 Lane 5 item 3 — the views a candidate table build needs, mirroring the live
 * `MaterializationSnapshot` field-for-field except `journal: ToolRevisionJournal` (the flat
 * per-call array map) is replaced by `state: OutputRepresentationState` (the whole candidate
 * authority, marker included). Sharing the view TYPES (`DerivedCompressionView`,
 * `WithholdingView`, `NativeCompactionView`) with the live snapshot means a caller building both
 * a live and a candidate snapshot for the SAME differential comparison constructs those three
 * views exactly once.
 */
export interface CandidateMaterializationSnapshot {
    raw: RawMessageIndex
    targetCallIds: readonly string[]
    state: OutputRepresentationState
    compressionView: DerivedCompressionView
    withholdingView: WithholdingView
    nativeCompactionView: NativeCompactionView
}

/** One synchronous candidate request. Compression replay supplies its one view; this builds
 * the raw index and active table once and shares them with projection and all adapters.
 * Input state/views are borrowed immutably for this call, never cached across calls.
 * This is the output layer, not a second compression renderer: it honors all omissions,
 * including text-only parents, but summary insertion and request presentation remain external.
 */
export function projectCandidateRequest(
    input: Omit<CandidateMaterializationSnapshot, "raw" | "targetCallIds"> & {
        messages: readonly WithParts[]
        targetCallIds?: readonly string[]
    },
    fingerprint: (partIds: readonly string[]) => string,
) {
    const raw = buildRawMessageIndex(input.messages)
    const table = materializeCandidateActiveTable({
        ...input, raw, targetCallIds: input.targetCallIds ?? raw.orderedToolCallIds,
    }, fingerprint)
    return { raw, table, messages: projectCandidateModelView(input.messages, table, input.compressionView.omittedMessageIds) }
}

/**
 * Builds an `ActiveRepresentationTable` (the SAME live type `../messages/active-representation.ts`
 * produces) for `snapshot.targetCallIds`, from a validated `OutputRepresentationState`.
 *
 * Validates the WHOLE state first — `validateOutputRepresentationCandidate` (Lane 4A), which
 * itself validates the marker, every stream (via `validateToolRevisionStreamShape`), and
 * `unresolvedLegacyOutputBaselines`' shape/ordering — so a malformed candidate fails closed
 * before any target is materialized, never partially. `unresolvedLegacyOutputBaselines` entries
 * are validated but never consulted below: per their own type's doc comment (`./types`) they
 * have exactly three intended consumers (strict load validation, an operator diagnostic, and
 * retirement/filtering), none of which is materialization, eligibility, or accounting — this
 * function is deliberately not a fourth. Selective affected closure (matching the live
 * `materializeActiveTable`'s AM-7 discipline): only `targetCallIds` are materialized, never
 * every key in `state.revisions`.
 * A caller already replaying this same immutable raw snapshot may pass its survival closure
 * to share prefix hashes with replay/another policy view. The closure must not cross raw or
 * authority mutation boundaries; omission/withholding policy remains an explicit snapshot input.
 */
export function materializeCandidateActiveTable(
    snapshot: CandidateMaterializationSnapshot,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
    survives = candidateCommitSurvival(snapshot.raw, fingerprintOrderedPartIds),
): ActiveRepresentationTable {
    validateOutputRepresentationCandidate(snapshot.state)
    if (snapshot.raw.duplicateToolCallIds.size || snapshot.raw.duplicateMessageIds.size) {
        throw new Error("ambiguous raw identity in candidate materialization")
    }

    const table = new Map<string, ActiveOutput>()
    for (const callID of snapshot.targetCallIds) {
        if (table.has(callID)) continue
        table.set(callID, materializeCandidateTarget(snapshot, callID, fingerprintOrderedPartIds, survives))
    }
    return table
}

function materializeCandidateTarget(snapshot: CandidateMaterializationSnapshot, callID: string,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string, survives: ReturnType<typeof candidateCommitSurvival>): ActiveOutput {
    return materializeWithSelection({
        identity: resolveTargetIdentity(snapshot.raw, callID),
        stream: snapshot.state.revisions[callID],
        snapshot,
        fingerprintOrderedPartIds,
    }, () => selectValidatedCandidateRevision(snapshot.state.revisions[callID], survives))
}

/** A reader of the active table by call ID only. */
export interface ActiveOutputResolver {
    get(callID: string): ActiveOutput | undefined
}

/**
 * Cost fix D3 review B1: every refusal the eager table's per-target materialization raises, raised
 * here for all targets before any lazy answer, without building a canonical part. A target can be
 * refused only by its selected representation disagreeing with its current raw form
 * (`admitRepresentationForTarget`): a target with no stream renders raw, and a bodyless or
 * nonterminal target never reaches its representation. This walk takes the renderer's own steps
 * in the same order (identity, bodyless, nonterminal, surviving revision) and the targets in the
 * eager table's order, so the first refusal is the one the eager table would raise. The canonical
 * part copy it skips is a structured clone of decoded plain data, which does not throw.
 */
function admitCandidateTargets(snapshot: CandidateMaterializationSnapshot, survives: ReturnType<typeof candidateCommitSurvival>): void {
    const seen = new Set<string>()
    for (const callID of snapshot.targetCallIds) {
        if (seen.has(callID)) continue
        seen.add(callID)
        const stream = snapshot.state.revisions[callID]
        if (!stream) continue
        const identity = resolveTargetIdentity(snapshot.raw, callID)
        if (identity.kind === "absent") continue
        const target = identity.target
        if (externalBodylessReason(target, snapshot) || target.kind === "nonterminal") continue
        const selection = selectValidatedCandidateRevision(stream, survives)
        if (selection.kind === "representation") admitRepresentationForTarget(target, selection.representation)
    }
}

/**
 * Cost fix D3 (F1): the table `materializeCandidateActiveTable` builds, materialized one call at
 * a time on first `get`. Before any value is returned it refuses every snapshot the eager table
 * refuses: the whole state and the raw identities are validated exactly as the eager table does,
 * and every target's representation is admitted against its raw form (review B1), so a malformed
 * stream or a form conflict on a target no caller asks for still refuses the whole snapshot.
 * `get` answers only `targetCallIds`, each target from the same immutable snapshot and survival
 * closure, so every answer equals the eager table's.
 * For a reader that looks targets up by ID and never iterates (the floor's candidate walk).
 */
export function createCandidateActiveResolver(
    snapshot: CandidateMaterializationSnapshot,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
    survives = candidateCommitSurvival(snapshot.raw, fingerprintOrderedPartIds),
): ActiveOutputResolver {
    validateOutputRepresentationCandidate(snapshot.state)
    if (snapshot.raw.duplicateToolCallIds.size || snapshot.raw.duplicateMessageIds.size) {
        throw new Error("ambiguous raw identity in candidate materialization")
    }
    admitCandidateTargets(snapshot, survives)
    const targets = new Set(snapshot.targetCallIds), table = new Map<string, ActiveOutput>()
    return {
        get(callID) {
            if (!targets.has(callID)) return undefined
            let active = table.get(callID)
            if (!active) table.set(callID, active = materializeCandidateTarget(snapshot, callID, fingerprintOrderedPartIds, survives))
            return active
        },
    }
}

// ============================================================================
// 3. Model-view projection — explicit, non-ambiguous per-occurrence disposition
// ============================================================================

/**
 * What one tool part's rendering does at the model-view layer, named explicitly per the
 * Addendum's own instruction ("Name the model disposition explicitly so future Lane 6 wiring
 * cannot confuse 'leave raw for downstream presentation' with 'body is reachable'"):
 *
 *  - `"unchanged"`             — no canonical byte change for this occurrence. This is not a
 *                                 body-reach grant (absent/nonterminal still reject). Projection
 *                                 detaches addressed parts rather than exposing raw aliases;
 *                                 untouched, unaddressed subtrees remain borrowed read-only.
 *  - `"leave-for-presentation"` — `external-bodyless` with reason `overflow-withheld`,
 *                                 `storage-only`, or `native-compacted`. The bytes are untouched
 *                                 at THIS layer on purpose, but the body is NOT reachable: an
 *                                 `overflow-withheld` occurrence is replaced downstream by
 *                                 request-presentation's notice (`replace-tool-output`);
 *                                 `storage-only`/`native-compacted` occurrences are likewise
 *                                 owned elsewhere (a distinct downstream/host layer, never this
 *                                 projection). Deliberately DISTINCT from `"unchanged"` even
 *                                 though both leave the part's bytes untouched here — collapsing
 *                                 them would be exactly the confusion this type exists to
 *                                 prevent.
 *  - `"remove-parent-message"`  — `external-bodyless` with reason `compressed-parent`
 *                                 SPECIFICALLY, split out from `"leave-for-presentation"` by
 *                                 integration-review correction. Compression removes at MESSAGE
 *                                 granularity, not per-part: `filterCompressedRanges`
 *                                 (`apply-management.ts`) deletes an omitted parent's message
 *                                 wholesale before the five flat mutators ever run, so on the
 *                                 live path a compressed-parent occurrence's message is already
 *                                 absent by the time any per-part disposition would apply.
 *                                 `materializeCandidateActiveTable`, however, can resolve
 *                                 `external-bodyless{compressed-parent}` directly from a raw,
 *                                 UNFILTERED `RawMessageIndex` — the compression view is a fact
 *                                 about a call/message's CURRENT status, independent of whether
 *                                 the caller has already filtered `messages` to match. Mapping
 *                                 `compressed-parent` to `"leave-for-presentation"` would let
 *                                 that omitted parent's raw bytes reappear in
 *                                 `projectCandidateModelView`'s own output whenever it is handed
 *                                 an unfiltered clone — contradicting the invariant "compression
 *                                 omitted parent cannot reappear". `"remove-parent-message"`
 *                                 instead directs the projection to remove the WHOLE containing
 *                                 message (every part in it, not just the flagged call) —
 *                                 idempotent if the message was already absent (nothing to
 *                                 remove) and correct if it was not.
 *  - `"replace"`                — a canonical visible variant (journal-body, journal-prune, or
 *                                 either legacy-opaque form) replaces the part with its
 *                                 already-materialized, independently-owned `canonicalPart`.
 *  - `"remove-part"`            — `journal-part-removed` (v3-parity edit/write full-part
 *                                 removal, at any status). The whole part is removed; if that
 *                                 empties its message, the message is removed too (mirroring
 *                                 `apply-management.ts#removeManagedFullTools`).
 */
export type ModelPartDisposition =
    | { readonly kind: "unchanged" }
    | { readonly kind: "leave-for-presentation" }
    | { readonly kind: "remove-parent-message" }
    | { readonly kind: "replace"; readonly canonicalPart: CanonicalToolPart }
    | { readonly kind: "remove-part" }

/** The one place `ActiveOutput.kind` maps to a model-view disposition — total over the algebra
 *  (every `ActiveOutput` arm is handled), so a future arm added to `ActiveOutput` fails to
 *  compile here rather than silently falling through to `"unchanged"`. `external-bodyless`
 *  discriminates on `reason`: only `compressed-parent` maps to `"remove-parent-message"`; the
 *  other three reasons stay `"leave-for-presentation"` (see the type's own doc comment for why
 *  compression is architecturally distinct — message-existence versus a downstream/host-owned
 *  replacement of an already-present part). */
export function modelPartDispositionFor(active: ActiveOutput): ModelPartDisposition {
    switch (active.kind) {
        case "absent":
        case "raw-terminal":
            return { kind: "unchanged" }
        case "nonterminal":
            return { kind: active.historicalPartSuppressed ? "remove-part" : "unchanged" }
        case "external-bodyless":
            return active.reason === "compressed-parent"
                ? { kind: "remove-parent-message" }
                : { kind: "leave-for-presentation" }
        case "journal-part-removed":
            return { kind: "remove-part" }
        case "journal-body":
        case "journal-prune":
        case "legacy-opaque-edit-write":
        case "legacy-opaque-question":
            return { kind: "replace", canonicalPart: active.canonicalPart }
    }
}

/**
 * Thrown by `projectCandidateModelView` when a table entry's own `ActiveOutput.address` (via
 * `addressOf` below) does not match the tool-part occurrence it is about to be applied to
 * (integration-hardening addition). `materializeCandidateActiveTable`/
 * `materializeActiveOutputFromCandidateStream` resolve `address` FROM the same raw index the
 * caller is expected to pass to this function, so under normal use address and occurrence always
 * agree by construction — but nothing at the type level enforces that `messages` and `table`
 * were built from the same source, or are still current with each other. Trusting `callID` alone
 * to gate a MUTATING disposition (`replace`/`remove-part`/`remove-parent-message`) would let a
 * stale or mismatched table silently replace or remove the wrong occurrence — a much worse
 * failure than simply doing nothing. This error makes that failure loud instead: the projection
 * refuses to proceed rather than guess which occurrence the table actually meant.
 */
export class ProjectionIdentityMismatchError extends Error {
    constructor(
        public readonly callID: string,
        public readonly expected: TargetAddress | undefined,
        public readonly actual: { parentMessageId: string; partId: string },
    ) {
        super(
            expected
                ? `ProjectionIdentityMismatchError: table entry for callID "${callID}" claims address ` +
                      `{parentMessageId:"${expected.parentMessageId}", partId:"${expected.partId}"}, but the ` +
                      `occurrence being projected is {parentMessageId:"${actual.parentMessageId}", partId:"${actual.partId}"}. ` +
                      `A mismatched table must never be trusted to replace or remove the wrong occurrence.`
                : `ProjectionIdentityMismatchError: table entry for callID "${callID}" is a MUTATING disposition ` +
                      `with NO address to verify against the occurrence being projected ` +
                      `{parentMessageId:"${actual.parentMessageId}", partId:"${actual.partId}"}. ` +
                      `An unverifiable mutating claim must never be trusted — including a compressed-parent claim, ` +
                      `where silently leaving the occurrence unchanged would expose the very raw content the table ` +
                      `says must be hidden.`,
        )
        this.name = "ProjectionIdentityMismatchError"
    }
}

/** Every `ActiveOutput` arm except `absent` carries some notion of address — mandatory for six
 *  arms, optional for `external-bodyless`. Centralizing the read here keeps the identity gate
 *  below exhaustive (a future `ActiveOutput` arm fails to compile here) and avoids an unsafe
 *  cast at each of the gate's call sites. */
function addressOf(active: ActiveOutput): TargetAddress | undefined {
    switch (active.kind) {
        case "absent":
            return undefined
        case "external-bodyless":
        case "nonterminal":
        case "raw-terminal":
        case "journal-body":
        case "journal-prune":
        case "journal-part-removed":
        case "legacy-opaque-edit-write":
        case "legacy-opaque-question":
            return active.address
    }
}

/**
 * The identity gate a MUTATING disposition (`replace`/`remove-part`/`remove-parent-message`)
 * must pass before `projectCandidateModelView` acts on it. Non-mutating dispositions
 * (`unchanged`/`leave-for-presentation`) never call this: they never touch the part, so a
 * mismatch — or even an absent address — is harmless by construction there, and checking it
 * would only reject perfectly safe input for no reason.
 *
 *  - `address` PRESENT and matching `callID`/`parentMessageId`/`partId` exactly → returns
 *    normally (authorized; the caller proceeds).
 *  - `address` PRESENT but disagreeing on any of the three → throws
 *    `ProjectionIdentityMismatchError`. Genuine EVIDENCE of an inconsistency between the table
 *    and the messages being projected — failing closed is the only safe response.
 *  - `address` ABSENT → ALSO throws `ProjectionIdentityMismatchError` (SAFETY CORRECTION —
 *    integration review). The original version returned `false`/"not authorized, leave
 *    unchanged" here; that was itself unsafe, specifically for `remove-parent-message`. An
 *    addressless `external-bodyless{compressed-parent}` claim asserts this occurrence's raw
 *    content is supposed to be HIDDEN — its parent message is meant to be compressed away.
 *    "Leave unchanged" does not conservatively preserve safe content in that case; it EXPOSES
 *    the very raw content the table says must not be visible. There is no direction here that is
 *    safe without verification — only a hard failure is, exactly as for a present-but-mismatched
 *    address. `replace`/`remove-part` never actually reach this branch in well-typed use (their
 *    `address` field is MANDATORY, not optional, in `ActiveOutput`); throwing here regardless is
 *    defense-in-depth for a malformed/hand-constructed table, keeping the gate's behavior
 *    uniform across all three mutating dispositions rather than special-casing an
 *    otherwise-unreachable branch.
 */
function verifyIdentityOrThrow(
    callID: string,
    address: TargetAddress | undefined,
    parentMessageId: string,
    partId: string,
): void {
    if (!address || address.callID !== callID || address.parentMessageId !== parentMessageId || address.partId !== partId) {
        throw new ProjectionIdentityMismatchError(callID, address, { parentMessageId, partId })
    }
}

/**
 * Read-only copy-on-write projection: traverse messages/parts once; detach addressed raw and
 * replacement parts; allocate a message shell only when its parts change. Untouched subtrees
 * (including metadata) are borrowed read-only. Downstream mutation uses
 * copyCandidateMessageForWrite on precisely the message it will change. No whole-transcript
 * clone, proxy, freezing of caller input, or cross-request cache is involved. Cost is
 * O(messages + parts + bytes of detached addressed parts). Sibling projections own their
 * detached parts independently of the raw snapshot, journal and active table.
 *
 * Walks every message/part in ORIGINAL ORDER (no reordering); a part with no `table` entry (an
 * occurrence this materialization pass was not asked about) is left byte-identical, exactly as a
 * flat-authority mutator would leave a callID absent from `manage.toolIds`. `"leave-for-presentation"`
 * keeps borrowed read-only content for the downstream presentation owner; addressed
 * `"unchanged"` parts are detached without changing their bytes.
 *
 * Every MUTATING disposition (`replace`/`remove-part`/`remove-parent-message`) passes through
 * `verifyIdentityOrThrow` first (integration-hardening addition) — see that function's own doc
 * comment for the full match/mismatch/absent-address contract, and its SAFETY CORRECTION note on
 * why an absent address fails closed (throws) rather than falling back to "leave unchanged":
 * for `remove-parent-message` specifically, "leave unchanged" is not the conservative choice —
 * it would expose raw content the table says must be hidden. A wrong-message removal is
 * destructive in a way a wrong-part replacement is not, which is exactly why NEITHER "guess and
 * mutate" NOR "give up and leave exposed" is treated as safe here — only a thrown error is.
 *
 * `"remove-parent-message"` removes the ENTIRE containing message the moment ANY of its parts
 * resolves to it AND passes the identity gate — including any OTHER part in that same message,
 * regardless of that other part's own disposition, since compression is not partial at the
 * message level (see the type's own doc comment). Detected in a single forward pass per message:
 * once found, classifying the rest of that message's parts is abandoned and the whole message is
 * queued for removal rather than assigning a partially-built `nextParts`. This is idempotent when
 * called after `apply-management.ts#filterCompressedRanges` has already removed the message (the
 * loop simply never visits an absent message — nothing to detect, nothing to remove) and correct
 * when called on raw, unfiltered `messages` (the message is removed now, here). `messagesToRemove`
 * is a `Set` (integration-hardening correction — was an array, whose `.includes` inside the final
 * `.filter` made removal O(messages²) worst-case) so the whole pass stays O(messages+parts).
 */
export function projectCandidateModelView(
    messages: readonly DeepReadonly<WithParts>[],
    table: ActiveRepresentationTable,
    omittedMessageIds?: ReadonlySet<string>,
    declare?: import("../request-context").PresentationDeclare,
): readonly DeepReadonly<WithParts>[] {
    const projected: DeepReadonly<WithParts>[] = []
    const messagesToRemove = new Set<string>()

    for (const msg of messages) {
        if (omittedMessageIds?.has(msg.info.id)) {
            declare?.([msg.info.id])
            continue
        }
        const parts: readonly DeepReadonly<WithParts["parts"][number]>[] = msg.parts ?? []
        let ownedParts = false
        let removedAnyPart = false
        let parentCompressed = false
        const nextParts: DeepReadonly<WithParts["parts"][number]>[] = []

        for (const part of parts) {
            if (part?.type !== "tool" || !part.callID) {
                nextParts.push(part)
                continue
            }
            const active = table.get(part.callID)
            if (!active) {
                nextParts.push(part)
                continue
            }
            const disposition = modelPartDispositionFor(active)
            switch (disposition.kind) {
                case "unchanged":
                    // Addressed raw/nonterminal occurrences are detached, just like replacements.
                    // Unaddressed content and message metadata are borrowed read-only.
                    nextParts.push(structuredClone(part))
                    ownedParts = true
                    break
                case "leave-for-presentation":
                    nextParts.push(part)
                    break
                case "replace":
                    verifyIdentityOrThrow(part.callID, addressOf(active), msg.info.id, part.id)
                    nextParts.push(structuredClone(disposition.canonicalPart))
                    declare?.([part.id])
                    ownedParts = true
                    break
                case "remove-part":
                    verifyIdentityOrThrow(part.callID, addressOf(active), msg.info.id, part.id)
                    removedAnyPart = true
                    declare?.([part.id])
                    break
                case "remove-parent-message":
                    // SAFETY CORRECTION (integration review): an absent OR mismatched address now
                    // throws uniformly via verifyIdentityOrThrow — there is no "unverifiable,
                    // leave unchanged" fallback here anymore. For compressed-parent specifically,
                    // leaving the occurrence unchanged when the claim can't be verified would
                    // EXPOSE the raw content the table says must be hidden; only a thrown error is
                    // safe when identity cannot be confirmed.
                    verifyIdentityOrThrow(part.callID, addressOf(active), msg.info.id, part.id)
                    // Compression removes at MESSAGE granularity: this one part resolving here
                    // means the WHOLE containing message is gone, regardless of its other parts'
                    // dispositions (a mixed-part omitted parent) — stop classifying the rest of
                    // this message; whatever `nextParts` holds so far is discarded below.
                    parentCompressed = true
                    break
            }
            if (parentCompressed) break
        }

        if (parentCompressed) {
            messagesToRemove.add(msg.info.id)
            declare?.([msg.info.id])
            continue
        }
        if (removedAnyPart && nextParts.length === 0) {
            messagesToRemove.add(msg.info.id)
            declare?.([msg.info.id])
        }
        projected.push(ownedParts || removedAnyPart ? { ...msg, parts: nextParts } : msg)
    }

    return messagesToRemove.size === 0 ? projected : projected.filter((msg) => !messagesToRemove.has(msg.info.id))
}

/** Ownership boundary for a downstream mutator. The model view is deeply read-only and
 * may share untouched subtrees with raw. Copy precisely the message that will be written;
 * never cast the borrowed view back to mutable. The caller installs this detached copy into
 * its own presentation array. No input, table, journal, or sibling projection is modified.
 */
export function copyCandidateMessageForWrite(message: DeepReadonly<WithParts>): WithParts {
    return structuredClone(message) as WithParts
}

// ============================================================================
// 4. Named consumer projections (§9.3 Lane 5 — body tools/list/valuation/overflow/context/stats)
// ============================================================================

/**
 * "Body tools" (extract-distill/prune reach and classification) and "valuation" beyond the
 * dedicated text projection below are DELIBERATELY not separate adapters here. `classifyOperation`,
 * `getManageableBody`, `getCanonicalBody`, and `describeActiveOutput`
 * (`../messages/active-representation.ts`) already operate purely on `ActiveOutput`, and every
 * `ActiveOutput` this module produces (via `materializeActiveOutputFromCandidateStream`/
 * `materializeCandidateActiveTable`) is a genuine value of that same algebra — reusing those four
 * functions IS the projection; wrapping them here would be the "second operation matrix" the
 * Addendum explicitly forbids re-deriving.
 */

/**
 * "List"/"context"/"stats" — the active managed call set: occurrences whose current active form
 * is a genuine managed transformation (journal-body, journal-prune, journal-part-removed, or
 * either legacy-opaque form), excluding raw-terminal (unmanaged), nonterminal, absent, and
 * external-bodyless. Overflow likewise consumes active form, never historical membership.
 * This is a REPLAY/MATERIALIZATION-DERIVED active count (Addendum §3.12 C5: "active
 * output/message/block counts derive from replay/materialization, not journal-row or flat-set
 * cardinality") — the analogue of today's `state.manage.toolIds.size`, but survival-filtered
 * rather than merely monotone.
 */
export function activeManagedCallIds(table: ActiveRepresentationTable): ReadonlySet<string> {
    const result = new Set<string>()
    for (const [callID, active] of table) {
        switch (active.kind) {
            case "nonterminal":
                if (active.historicalPartSuppressed) result.add(callID)
                break
            case "journal-body":
            case "journal-prune":
            case "journal-part-removed":
            case "legacy-opaque-edit-write":
            case "legacy-opaque-question":
                result.add(callID)
                break
            default:
                break
        }
    }
    return result
}

/**
 * Overflow's representation gate. Record death can restore raw; that body is recoverable again.
 * A live managed/bodyless form is not. No separate history diagnostic has a caller or purpose.
 */
export function candidateOverflowRecoverable(active: ActiveOutput): boolean {
    // This answers representation only. The caller retains excluded-tool, terminal output,
    // native-compaction, minimum-yield, reach and reproducibility-tier checks.
    return active.kind === "raw-terminal" && toolBodyEditable(active.canonicalPart)
}

/**
 * "Valuation"/token-counting input — the current representation text a token counter should
 * measure for one occurrence, named for that consumer even though it is a direct, unwrapped reuse
 * of `getCanonicalBody` (see the file-header note on why body-tool reach and the rest of
 * valuation are not separately wrapped). `null` means no live text exists to count (bodyless,
 * nonterminal, absent, or a full-part-removed occurrence) — a caller must not fall back to raw
 * host bytes in that case, exactly as `getCanonicalBody`'s own contract already requires.
 */
export function candidateValuationText(active: ActiveOutput): string | null {
    return getCanonicalBody(active)
}

// Re-exported so a caller of this module's table/selection functions never has to import
// `buildRawMessageIndex` from `../messages/active-representation` separately merely to build the
// `raw` argument every function above requires.
export { buildRawMessageIndex }
import { hostToolIs, toolBodyEditable } from "../host/tool-binding"
