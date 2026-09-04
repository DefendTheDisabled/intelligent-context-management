/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 5 (§3.9 C2, and the render-time counterpart of §3.11's
 * `renderFrom` floor) — the inert candidate-domain output renderer and consumer projections.
 *
 * INERT: nothing in this module is called by any live producer, consumer, loader, saver, or
 * restore path. It exists so a later, separately authorized lane (§9.3 Lane 6, the indivisible
 * authority cutover) has a correct, already-tested renderer and projection surface ready to
 * wire in. Nothing here mutates a live `SessionState`, and nothing here reads or writes
 * `manage.toolIds`, `manage.origins`, or `extractDistillReplacements` — this module knows only
 * the candidate `OutputRepresentationState`/`ToolRevisionStream` domain.
 *
 * WHAT THIS ADDS, precisely, over Lanes 2-4:
 *
 *  1. `selectCandidateActiveRevision` — a pure numeric-floor active-revision selector over one
 *     validated `ToolRevisionStream` (Addendum §3.11.1's render-time counterpart: fork remaps
 *     the FLOOR across a copied prefix; this selects WHICH revision is active against fresh raw
 *     for ordinary rendering, never inspecting a dormant pre-floor row).
 *  2. `renderActiveOutputForTarget` in `../messages/active-representation.ts` — the ONE shared
 *     representation renderer, reused unchanged rather than duplicated (see that module's own
 *     doc comment on the extraction). `materializeActiveOutputFromCandidateStream` below is
 *     this module's candidate-domain caller of it, exactly mirroring how the live
 *     `materializeActiveOutput` calls it after `selectSurvivingRevision`.
 *  3. `materializeCandidateActiveTable` — builds an `ActiveRepresentationTable` (the SAME live
 *     type) for a set of target call IDs, from a validated `OutputRepresentationState` rather
 *     than the live flat `ToolRevisionJournal`.
 *  4. `projectCandidateModelView` — a pure, non-mutating model-view projection over cloned
 *     messages, driven only by an `ActiveRepresentationTable`, with an explicitly-named
 *     `ModelPartDisposition` per occurrence so a future Lane 6 wiring cannot conflate "leave
 *     raw because a downstream layer (or upstream compression) owns this" with "body is
 *     reachable".
 *  5. Small named consumer-projection adapters (§9.3 Lane 5's "named projections... for body
 *     tools, list, valuation, overflow, context, stats") that derive facts from
 *     `ActiveOutput`/`ActiveRepresentationTable`/`OutputRepresentationState` alone — never from
 *     flat fields, never from raw body behind a bodyless/part-removed form.
 *
 * WHAT THIS DELIBERATELY DOES NOT ADD. Body-tool reach and operation legality are NOT a new
 * function here: `classifyOperation`/`getCanonicalBody`/`getManageableBody`/`describeActiveOutput`
 * (`../messages/active-representation.ts`) already operate purely on `ActiveOutput`, indifferent
 * to whether it was materialized from the live flat journal or this module's candidate stream —
 * §2.11's matrix is (and must remain) the ONE normative resolver (RA-1/RA-3; the Addendum's own
 * "reuse `classifyOperation`, do not invent a second operation matrix"). A candidate `ActiveOutput`
 * is already a first-class citizen of that algebra the moment it exists; body-tool reach for the
 * candidate domain is therefore a consequence of §2 and §3 below, not a sixth adapter.
 *
 * A LEAF-ISH MODULE FOR PRODUCTION CODE, matching Lanes 3/4B's own precedent: imports types plus
 * the Lane-2 validators from `./types` and `./output-authority-candidate-validators`, the
 * whole-state validator from `./output-authority-migration-candidate` (Lane 4A, reused rather
 * than duplicated), and the shared renderer/raw-index/identity-resolution/commit-survival
 * primitives from `../messages/active-representation` — the SAME module the live path uses, so
 * neither path can drift from the other's canonical-part construction. No import from
 * `staged-queue.ts`, `bind.ts`, `compress.ts`, `apply-management.ts`, `hooks.ts`, or any
 * `lib/tools/*`/`lib/commands/*` module, and none of those modules imports this one — proven by
 * this lane's own static-gate test (`tests/output-authority-candidate-render.test.ts`), not by
 * assertion alone.
 */
import type {
    ActiveOutput,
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
    buildRawMessageIndex,
    commitSurvives,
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
 *  own-property discriminant `output-authority-fork-candidate.ts#remapToolRevisionStreamCandidate`
 *  and `output-authority-candidate-validators.ts#validateToolRevisionStreamShape` already use,
 *  reused verbatim here rather than re-invented a third time). */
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

    for (let index = stream.revisions.length - 1; index >= stream.renderFrom; index--) {
        const revision = stream.revisions[index]
        if (!commitSurvives(revision.commit, raw, fingerprintOrderedPartIds)) continue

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
export function materializeActiveOutputFromCandidateStream(input: {
    identity: ReturnType<typeof resolveTargetIdentity>
    stream: ToolRevisionStream | undefined
    snapshot: Pick<MaterializationSnapshot, "raw" | "compressionView" | "withholdingView" | "nativeCompactionView">
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string
}): ActiveOutput {
    const { identity, stream, snapshot, fingerprintOrderedPartIds } = input

    if (identity.kind === "absent") {
        return { kind: "absent", callID: identity.callID, reason: identity.reason }
    }

    const target = identity.target
    const address = { callID: target.callID, parentMessageId: target.parentMessageId, partId: target.partId }

    return renderActiveOutputForTarget(
        target,
        address,
        () => {
            const selection = selectCandidateActiveRevision(stream, snapshot.raw, fingerprintOrderedPartIds)
            return selection.kind === "representation" ? selection.representation : null
        },
        snapshot,
    )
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
 */
export function materializeCandidateActiveTable(
    snapshot: CandidateMaterializationSnapshot,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
): ActiveRepresentationTable {
    validateOutputRepresentationCandidate(snapshot.state)

    const table = new Map<string, ActiveOutput>()
    for (const callID of snapshot.targetCallIds) {
        table.set(
            callID,
            materializeActiveOutputFromCandidateStream({
                identity: resolveTargetIdentity(snapshot.raw, callID),
                stream: snapshot.state.revisions[callID],
                snapshot,
                fingerprintOrderedPartIds,
            }),
        )
    }
    return table
}

// ============================================================================
// 3. Model-view projection — explicit, non-ambiguous per-occurrence disposition
// ============================================================================

/**
 * What one tool part's rendering does at the model-view layer, named explicitly per the
 * Addendum's own instruction ("Name the model disposition explicitly so future Lane 6 wiring
 * cannot confuse 'leave raw for downstream presentation' with 'body is reachable'"):
 *
 *  - `"unchanged"`             — raw-terminal, nonterminal, or absent. The body genuinely IS
 *                                 reachable; nothing about this occurrence is currently managed.
 *                                 Integration-review correction: raw-terminal was originally
 *                                 grouped with `"replace"` below, pushing `ActiveOutput`'s
 *                                 `canonicalPart` — for raw-terminal ONLY, that field is
 *                                 `target.rawPart` itself (`../messages/active-representation.ts`),
 *                                 an UNCLONED reference into the caller's own raw
 *                                 `RawMessageIndex` (`buildRawMessageIndex` stores messages by
 *                                 reference, never clones). Splicing that reference into this
 *                                 function's own freshly-`structuredClone`d output array would
 *                                 create a cross-tree alias: mutating the returned projection
 *                                 could reach back and mutate the caller's original input,
 *                                 defeating this module's own no-input-mutation guarantee.
 *                                 `"unchanged"` instead pushes `part` — the part as it already
 *                                 exists on `cloned`, independent of `target.rawPart` from the
 *                                 moment `cloned` was made — closing the alias. The other four
 *                                 `"replace"` cases below carry no equivalent risk:
 *                                 journal-body/journal-prune/either legacy-opaque form all
 *                                 construct `canonicalPart` via
 *                                 `withOutput`/`withScrubbedQuestions`/`withScrubbedErrorInputs`,
 *                                 which internally `cloneToolPart` (a fresh `structuredClone`)
 *                                 before returning — genuinely independent objects, safe to
 *                                 splice.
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
        case "nonterminal":
        case "raw-terminal":
            return { kind: "unchanged" }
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
 * A pure, non-mutating model-view projection over `messages`, driven ONLY by `table`. Clones
 * `messages` internally via `structuredClone` before any write, so the caller's own array/objects
 * are never touched regardless of how the caller subsequently uses `table` — this is deliberately
 * stronger than the live `apply-management.ts` mutators, which mutate an ALREADY-throwaway
 * per-request clone the caller owns; this function has no such caller convention to rely on, so
 * it establishes its own. Integration-review correction closed two latent aliases here:
 * `"unchanged"` (which includes raw-terminal) pushes `part` — already independent, since it comes
 * from THIS function's own `cloned` — never `active.canonicalPart`, which for a raw-terminal
 * occurrence is an uncloned reference into the caller's raw index; and `"replace"` now
 * `structuredClone`s `disposition.canonicalPart` before pushing it, since that value is otherwise
 * the SAME object the table's own `ActiveOutput` holds — without cloning, mutating one projection's
 * output could mutate the table and silently affect a LATER, independent projection built from the
 * same table (see `ModelPartDisposition`'s doc comment and this module's alias-control tests).
 *
 * Walks every message/part in ORIGINAL ORDER (no reordering); a part with no `table` entry (an
 * occurrence this materialization pass was not asked about) is left byte-identical, exactly as a
 * flat-authority mutator would leave a callID absent from `manage.toolIds`. `"leave-for-presentation"`
 * and `"unchanged"` are mechanically identical here (the part is copied through untouched) — the
 * TYPE distinguishes them for a future consumer that needs to tell "body reachable" from "owned
 * elsewhere" apart; this projection itself does not need to.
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
    messages: readonly WithParts[],
    table: ActiveRepresentationTable,
): WithParts[] {
    const cloned = structuredClone(messages) as WithParts[]
    const messagesToRemove = new Set<string>()

    for (const msg of cloned) {
        const parts: any[] = Array.isArray(msg.parts) ? msg.parts : []
        let removedAnyPart = false
        let parentCompressed = false
        const nextParts: any[] = []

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
                case "leave-for-presentation":
                    nextParts.push(part)
                    break
                case "replace":
                    verifyIdentityOrThrow(part.callID, addressOf(active), msg.info.id, part.id)
                    nextParts.push(structuredClone(disposition.canonicalPart))
                    break
                case "remove-part":
                    verifyIdentityOrThrow(part.callID, addressOf(active), msg.info.id, part.id)
                    removedAnyPart = true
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
            continue
        }
        msg.parts = nextParts
        if (removedAnyPart && msg.parts.length === 0) messagesToRemove.add(msg.info.id)
    }

    return messagesToRemove.size === 0 ? cloned : cloned.filter((msg) => !messagesToRemove.has(msg.info.id))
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
 * external-bodyless (managed status is a DIFFERENT axis from bodylessness — see
 * `hasCandidateOutputHistory` below for the durable-membership sibling fact overflow needs
 * instead). This is a REPLAY/MATERIALIZATION-DERIVED active count (Addendum §3.12 C5: "active
 * output/message/block counts derive from replay/materialization, not journal-row or flat-set
 * cardinality") — the analogue of today's `state.manage.toolIds.size`, but survival-filtered
 * rather than merely monotone.
 */
export function activeManagedCallIds(table: ActiveRepresentationTable): ReadonlySet<string> {
    const result = new Set<string>()
    for (const [callID, active] of table) {
        switch (active.kind) {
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
 * "Overflow" — durable membership, DISTINCT from `activeManagedCallIds`'s current-survival fact.
 *
 * `overflow-protection.ts`'s existing mutual-exclusivity check (management and withholding are
 * mutually exclusive, management wins) is keyed on the journal's DURABLE membership — "exactly as
 * `manage.toolIds` is durable membership" (that module's own doc comment) — deliberately NOT on
 * whether the latest revision currently survives `commitSurvives`. The conservative direction is
 * the safe one: a region/output whose revisions no longer survive is merely NOT withheld (never
 * incorrectly treated as still-raw-and-withholdable), whereas withholding an occurrence the agent
 * has already refined would replace the agent's own body with a notice and price the saving
 * against bytes the model was never shown. This function answers exactly that "was this callID
 * EVER the target of a management decision" question — `callID in state.revisions`, regardless of
 * current survival — never consulting `activeManagedCallIds`'s survival-filtered notion.
 */
export function hasCandidateOutputHistory(state: OutputRepresentationState, callId: string): boolean {
    return Object.prototype.hasOwnProperty.call(state.revisions, callId)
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
// `raw` argument every function above requires — the same re-export convenience
// `output-authority-fork-candidate.ts` already extends to `buildForkTargetIndex`.
export { buildRawMessageIndex }
