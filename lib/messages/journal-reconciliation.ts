import { selectCandidateActiveRevision, materializeActiveOutputFromCandidateStream } from "../state/output-authority-candidate-render"
import type { OverflowProjectionTransaction, ToolRevisionStream } from "../state/types"
import type {
    CommitBoundary,
    ContextUsageTransition,
    DerivedCompressionView,
    MigrationBarrierRevision,
    RawMessageIndex,
    SessionState,
    ToolRevision,
    WithParts,
} from "../state/types"
import type { OverflowTokenCounter } from "../token-utils"
import {
    buildRawMessageIndex,
    appliedCallInputRestorations,
    deriveAppliedCallIndex,
    hasDeadAuthoredCall,
    commitSurvives,
    getCanonicalBody,
    MalformedJournalError,
    materializeActiveOutput,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    resolveTargetIdentity,
    selectSurvivingRevision,
} from "./active-representation"
import type { AsyncRegionKey, AsyncRegionRevision, AsyncRegionTarget } from "./async-task-return"
import {
    asyncRegionWithholdingView,
    classifyAsyncCallbacks,
    getActiveRegionPartText,
} from "./async-task-return"
import type { AsyncRegionContext } from "./target-classification"
import {
    accountingRegionEcho,
    materializeRegionAt,
    membershipFromRegionEvidence,
} from "./target-classification"
import {
    composeCompressionJournal,
    deriveCompressedParentCallIds,
    legacyOmitFloor,
    replayCompressionJournal,
} from "../state/compress-journal"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { collectMessageContents } from "../token-utils"
import { replayedReasoningTokens, selectReplayedRequestModel } from "./replayed-reasoning"
import { isNativelyCompacted } from "../shared-utils"
import { isIgnoredUserMessage } from "./utils"
// CP-ctx-058 L5a fixes B2 — §5.4's guarded surface. Journal restoration counts text on the way to
// a projection, so an unguarded throw here aborts the request before the transport floor runs.
import {
    appliedCallCountingFor,
    degradedBatchTokens,
    degradedTokens,
    recordDegradation,
    tryCount,
    tryCountBatch,
} from "./overflow-currency"

/**
 * CP-038 §2.8 PA-1 — the JOURNAL half of the pre-accounting reconciliation.
 *
 * PA-1 requires the pre-accounting transition to run "the output-journal reconciliation
 * **and the compress-journal survival-filtered replay (CJ-1)** against post-cleanup raw, so
 * undo-driven compression-source restoration (context **growth**) is projected by this same
 * transition (§9)". §9.4 then requires a conservative growth charge added to the projection
 * base before the first post-cleanup projection, preferring overestimation.
 *
 * ## Why this lives here and not in `sync.ts`
 *
 * `computeReconciliation` is a pure hoist of the accounting arithmetic and deliberately
 * imports no journal machinery. This module is the journal-side producer: the caller binds
 * it into `ReconciliationInput`, and `computeReconciliation` invokes it once it knows the
 * semantic request cutoff (which only the reading scan can supply). Purity is preserved on
 * both sides — nothing here writes state either.
 *
 * ## PA-1's compression half, as implemented (class-1 implementation reading)
 *
 * PA-1's letter says the replay runs inside reconciliation. Taken literally that would
 * RELOCATE the authoritative render replay, which `applyManagement` owns and which F-17's
 * per-block unrenderable suppression now wraps. Moving it would drag rendering, anchor
 * enforcement and suppression state into the accounting path for no accounting benefit.
 *
 * So reconciliation incorporates the replay's OUTCOME instead of its site: a pure,
 * read-only survival pass over the same journal against current raw — no rendering, no
 * `assertRenderable`, no suppression interaction, no mutation. The precedent is CJ-7's own
 * speculative-flag pattern (`enforceRenderability`), where one predicate serves a
 * certifying render and a non-certifying valuation. This is valuation.
 *
 * ## Currency (C-4 ruling)
 *
 * Every token in the returned charges is denominated in OVERFLOW's provider-accurate
 * counter (`resolveOverflowTokenCounter` — o200k / claude2×factor / bytelen), NEVER the
 * display estimator (`countTokens`/`estimateTokensBatch`). The charge exists solely to
 * adjust `getProjectionBase`, and a projection compared against the model input limit must
 * be denominated in the same units as everything else in that sum (§9.1, "active model's
 * overflow counter"). Mixing the display estimator in would silently corrupt the one
 * arithmetic ICM's transport safety rests on.
 */

/** Element of `ContextUsageTransition.selectedRevisionChanges`. */
type SelectedRevisionChange = ContextUsageTransition["selectedRevisionChanges"][number]

export interface JournalReconciliationResult {
    /** PA-2's `selectedRevisionChanges` — every target whose ACTIVE revision differs from
     *  the one the provider reading was denominated against. */
    changes: SelectedRevisionChange[]
    /**
     * Positive body growth from output revisions the reading does NOT reflect. Self-clearing:
     * once a newer reading exists the same revision classifies `included-in-reading` and the
     * term returns to zero without anyone clearing it.
     */
    postReadingOutputGrowth: number
    /**
     * The same quantity for ASYNC REGIONS (CP-040 §3.5.3, audit F-1) — positive growth from
     * region revisions the reading does not reflect.
     *
     * A SEPARATE FIELD rather than a widening of `postReadingOutputGrowth`, for two reasons. The
     * two are denominated over different units — a tool output's canonical BODY against a
     * region's complete canonical PART (§3.5.3 forbids counting a region body in isolation,
     * because the prefix/body tokenizer boundary belongs to the delta) — so summing them inside
     * one producer would hide which unit produced what. And a distinct field is what makes the
     * arm's absence observable: a mutation that stops charging regions drives this to zero while
     * leaving its sibling untouched, where a merged field would only shift a number that has
     * other legitimate reasons to move.
     *
     * Self-clearing on the same mechanism as its sibling: once a newer reading exists, the
     * revision classifies `included-in-reading` and the term returns to zero on its own.
     */
    postReadingRegionGrowth: number
    /**
     * Positive growth from compression records whose commit no longer survives — the skip IS
     * the undo (CJ-1), so whatever the record suppressed is live again. Charged by the caller
     * only while the effective count is a CARRIED estimate; see `computeReconciliation`.
     */
    compressionUndoGrowth: number
    /**
     * Gate C re-audit R2/S-B3 — positive growth from OUTPUT revisions whose own commit no longer
     * survives, i.e. the output half of "the skip IS the undo". A dead replacement means the body
     * it stood for is live again, exactly as a dead compression record means its sources are.
     *
     * A SEPARATE FIELD rather than part of `postReadingOutputGrowth`, and the reason is the same
     * one that separates `compressionUndoGrowth`: this term is NOT self-clearing. Its sibling
     * clears itself because a revision classifies `included-in-reading` as soon as a newer reading
     * exists — but a DEAD commit cannot be located in raw at all, so `classifyRelation` calls it
     * `post-reading` forever and no number of genuine readings retires it. Summed unconditionally
     * it became a permanent per-reading surcharge on honestly measured counts (S-B3: 164 tokens
     * charged identically against three successive genuine readings, each of which already
     * included the restored body).
     *
     * So the caller scopes it to a CARRIED estimate exactly as it scopes `compressionUndoGrowth`;
     * see `computeReconciliation`. Keeping it separable is also what makes that scoping testable:
     * a mutation that stops charging restoration drives this field to zero while leaving its
     * self-clearing sibling untouched.
     */
    restoredOutputGrowth: number
}

const EMPTY_RESULT: JournalReconciliationResult = {
    changes: [],
    postReadingOutputGrowth: 0,
    postReadingRegionGrowth: 0,
    compressionUndoGrowth: 0,
    restoredOutputGrowth: 0,
}

const EMPTY_CALL_IDS: ReadonlySet<string> = new Set<string>()

/**
 * Where a commit sits relative to the request that produced the reading.
 *
 * PA-3 pins the hard case: *"An `execute-management` commit in the same assistant message
 * BEFORE that message's physical step-finish is semantically post-reading; classify by
 * `semanticRequestCutoff`, not raw part index."* The reading's usage records the request
 * that PRODUCED that message, which was assembled before any of its own tool calls ran — so
 * every commit inside the reading message is post-reading regardless of part order, and
 * message ordinal alone is the correct discriminator.
 *
 * A commit that cannot be located in current raw is `post-reading`, and that is a
 * derivation rather than a default. Cleanup removes a contiguous branch, and the reading
 * message is by construction still present; anything cleanup removed therefore lay AFTER
 * the reading. The consequence is worth stating because it bounds what this function can
 * see: a revision the reading genuinely reflected always survives, so `from` below is
 * exactly what the reading saw.
 */
function classifyRelation(
    commit: CommitBoundary,
    ordinalById: ReadonlyMap<string, number>,
    readingOrdinal: number,
): SelectedRevisionChange["relation"] {
    if (commit.kind === "legacy-unanchored") {
        // A migrated baseline carries no position and predates every post-v4 commit, so it
        // is part of whatever the reading saw.
        return "included-in-reading"
    }
    const ordinal = ordinalById.get(commit.messageId)
    if (ordinal === undefined) return "post-reading"
    if (ordinal < readingOrdinal) return "included-in-reading"
    if (ordinal === readingOrdinal) return "same-assistant-post-reading"
    return "post-reading"
}

/** Visible body size for one occurrence under a given slice of its revision list. */
function bodySize(
    callID: string,
    stream: ToolRevisionStream | undefined,
    raw: RawMessageIndex,
    compressionView: DerivedCompressionView,
    withheldCallIds: ReadonlySet<string>,
    compactedCallIds: ReadonlySet<string>,
    counter: OverflowTokenCounter,
    /**
     * CP-ctx-058 L5a fixes 2 B7 — §5.4's surface, applied at the single choke point every output
     * revision valuation funnels through.
     *
     * All four callers reach `counter.count(body)` on the line below, and it was unguarded: an
     * ordinary counter error propagated out of `updateContextUsage` and took the transform down
     * before the transport floor could run. The two `try` blocks around the callers do NOT catch
     * it — they deliberately rethrow anything that is not a `MalformedJournalError`, because
     * journal corruption must stay fail-closed. That invariant is preserved exactly: guarding HERE
     * means a counter failure never reaches those catches, and a corrupt journal still does.
     */
    transaction?: OverflowProjectionTransaction | null,
    /** Reports whether THIS call degraded, so a before/after pair can refuse to mix units. */
    outcome?: { degraded: boolean },
): number {
    const active = materializeActiveOutputFromCandidateStream({
        identity: resolveTargetIdentity(raw, callID),
        stream,
        snapshot: {
            raw,
            compressionView,
            withholdingView: { withheldCallIds, storageOnlyCallIds: EMPTY_CALL_IDS },
            nativeCompactionView: { compactedCallIds },
        },
        fingerprintOrderedPartIds: computeOrderedPartIdsFingerprint,
    })
    const body = getCanonicalBody(active)
    if (body === null) return 0
    const counted = tryCount(counter, body)
    if (counted.ok) return counted.value
    if (outcome) outcome.degraded = true
    return degradedTokens(transaction, "journal-output-revision", body)
}

/**
 * Gate C re-audit R2 — what a DEAD revision's replacement cost the reading that was denominated
 * against it, valued from the revision's own representation rather than through the materializer.
 *
 * The materializer is survival-aware by construction, so it renders a dead commit as raw under
 * every slice of its own list — which is exactly why the both-null branch charges a whole body
 * instead of a delta. A representation, though, is self-describing text: no survival question
 * arises, so the displaced cost is directly readable here.
 *
 * `legacy-opaque` values at 0 DELIBERATELY. Its rendered form is a v3 baseline this pass has no
 * faithful reconstruction of, and returning 0 charges the whole restored body — over-projection,
 * which §9.4 prefers and the model input limit can absorb, where a guess could under-charge.
 * `prune` is valued at the ordinary stub; a question/error-form prune retains host output and so
 * cost the reading MORE than this, which again over-charges the difference rather than under.
 */
function displacedReplacementSize(
    revision: ToolRevision | MigrationBarrierRevision,
    counter: OverflowTokenCounter,
    /**
     * CP-ctx-058 L5a fixes 3 B9 — §5.4's surface. Both arms below counted unguarded, and this
     * value is consumed as `restored - displacedReplacementSize(...)` inside a `try` whose catch
     * deliberately rethrows anything that is not a `MalformedJournalError`. A counter failing on
     * the displaced stub alone therefore rejected the whole request hook, recorded nothing, and
     * the transport floor never ran.
     */
    transaction?: OverflowProjectionTransaction | null,
): number {
    const representation = revision.representation
    // ⚠ A FAILED SUBTRAHEND CREDITS ZERO — it does NOT degrade to bytes. This figure is
    // SUBTRACTED from a restoration charge, so a byte substitute would subtract bytes from tokens
    // and could over-credit the removal, under-projecting against the hard model input limit.
    // §5.4's rule for anything on the credit side is the same one the candidate row states:
    // "credit zero". Charging the full restoration over-projects, which is the absorbable
    // direction and exactly what the both-null branch already does by design.
    const guarded = (text: string): number => {
        const counted = tryCount(counter, text)
        if (counted.ok) return counted.value
        recordDegradation(transaction, "displaced-replacement")
        return 0
    }
    switch (representation.kind) {
        case "extract-distill":
            return guarded(representation.text)
        case "prune":
            return guarded(REMOVED_TOOL_OUTPUT_REPLACEMENT)
        default:
            return 0
    }
}

/**
 * Visible size of one ASYNC REGION under a given slice of its revision list — the sibling of
 * `bodySize`, and deliberately NOT the same measurement.
 *
 * IT COUNTS THE COMPLETE CANONICAL PART, not the body in isolation. §3.5.3 is explicit: *"Do not
 * widen tool-only `calculateTokensSaved` or count the body in isolation: prefix/body tokenizer
 * boundaries are part of the complete-part delta."* A region's envelope survives every body
 * operation, so the prefix and suffix are constant across `before` and `after` and contribute
 * nothing to the difference — except at the tokenizer boundary where prefix meets body, which is
 * exactly the byte the complete-part measurement captures and a body-only one loses.
 *
 * A bodyless form — overflow-withheld, compressed parent, natively compacted — exposes no part and
 * contributes zero. That is stable across both slices, because withholding and compression views
 * do not vary with the journal, so a bodyless region yields `0 - 0` rather than a spurious charge.
 */
function regionPartSize(
    context: AsyncRegionContext,
    target: AsyncRegionTarget,
    revisions: readonly AsyncRegionRevision[],
    counter: OverflowTokenCounter,
    /** CP-ctx-058 L5a fixes 3 B9 — §5.4's surface, on the region half of the same defect. */
    transaction?: OverflowProjectionTransaction | null,
    /** Reports whether THIS call degraded, so a before/after pair can refuse to mix units. */
    outcome?: { degraded: boolean },
): number {
    const { active } = materializeRegionAt(
        context,
        target.parentMessageId,
        target.region,
        accountingRegionEcho(target.parentMessageId, target.region),
        revisions,
    )
    const text = getActiveRegionPartText(active)
    if (text === null) return 0
    const counted = tryCount(counter, text)
    if (counted.ok) return counted.value
    if (outcome) outcome.degraded = true
    return degradedTokens(transaction, "region-part-size", text)
}

/**
 * BOTH OCCURRENCE CLASSES ARE CHARGED HERE — tool revisions and async task-return regions.
 * The region arm closes the Tier-B wave-end audit's **F-1** (CP-040 §3.5.3), landed in lane B6.
 *
 * WHY AN EXPLICIT TERM IS OWED AT ALL. The overflow projection base is READING-DERIVED, not
 * re-serialized: `getProjectionBase` starts from `lastTokenCount` — a number from the last
 * provider reading — and adds `growthCharge`, which only this function produces. So any content
 * change since that reading must be charged HERE or the projection silently under-states. Each
 * occurrence class needs its own term: tool outputs `postReadingOutputGrowth`, compression
 * `compressionUndoGrowth`, render-time suppression `computeSuppressionCharge`, and now regions
 * `postReadingRegionGrowth`. DIRECTION OF THE ERROR IT PREVENTS: under-projection against the
 * hard model input limit — the one direction §9.4's prefer-overestimation stance cannot absorb.
 *
 * TWO STRUCTURAL ZEROES HAD TO MOVE, not just the loop, and this is the part worth remembering.
 * Both early returns keyed on `callIDs` — `Object.keys(state.manage.revisions)`, the TOOL journal
 * — so a session whose only management was region work returned before any region could be
 * valued. An arm added without moving them would have been dead code that tested green against a
 * mixed fixture and charged nothing in the case it was written for.
 *
 * WHAT THE RESIDUAL ACTUALLY WAS, corrected against the deferral note this replaces. That note
 * claimed plain `/undo` is "partly self-correcting because the reading anchor falls back to a
 * pre-management reading". **That mechanism is wrong**: `validateRestoredBaseline` fires only when
 * `postManagementBaselineNeedsValidation` is set, which happens on RESTORE alone, so in a live
 * session an undo that removes the anchor message leaves the sticky baseline HOLDING its
 * post-management estimate rather than falling back. The fallback happens only when no baseline is
 * armed. Separately, undo-restoration is uncharged for BOTH classes by construction — a dead
 * commit makes `from` and `to` both null and the target is skipped — so that gap is class-neutral
 * and pre-existing, not something this arm creates or closes. What this arm does close is the
 * post-reading growth case, whose live path is overflow-preflight queue application: it applies a
 * staged region operation without arming the sticky baseline, so nothing else would have charged
 * it on any later step.
 */
export function computeJournalReconciliation(input: {
    state: SessionState
    messages: WithParts[]
    /** §9.1/§8.3 overflow counter for the active model — see the currency note above. */
    counter: OverflowTokenCounter
    /** PA-2's `providerReading.semanticRequestCutoff`. */
    cutoff: { messageId: string; partId: string }
    appliedCallPlaceholders?: boolean
}): JournalReconciliationResult {
    const { state, messages, counter, cutoff } = input

    const callIDs = Object.keys(state.outputAuthority.outputs.revisions)
    // Cast because `Object.keys` is typed `string[]` while the store is keyed by the branded
    // `AsyncRegionKey`. The brand is a compile-time nominal tag over `string` with no runtime
    // representation, so the keys of a `Record<AsyncRegionKey, T>` genuinely carry it — this
    // states a fact TypeScript cannot express, rather than suppressing a real mismatch.
    const regionKeys = Object.keys(state.manage.regionRevisions ?? {}) as AsyncRegionKey[]
    const journal = composeCompressionJournal(state)
    // Nothing has ever been managed in this session: no revision can have changed and no
    // record can have been undone. Skipping the raw index here keeps the ordinary
    // never-managed session exactly as cheap as it was before this producer existed.
    //
    // `regionKeys` JOINS THIS TEST, and its absence was half of audit F-1. The guard read
    // `callIDs.length === 0 && journal.length === 0`, where `callIDs` is the TOOL journal alone —
    // so a session whose only management was region work took this return and contributed a
    // structurally-zero charge, no matter how much a distillation had grown the region.
    if (callIDs.length === 0 && regionKeys.length === 0 && journal.length === 0) return EMPTY_RESULT

    const raw = buildRawMessageIndex(messages)
    const survives = (commit: CommitBoundary): boolean =>
        commitSurvives(commit, raw, computeOrderedPartIdsFingerprint)

    // --- compression half: replay's OUTCOME, read-only -----------------------
    const actual = replayCompressionJournal({
        journal,
        legacyCompressedMessageIds: legacyOmitFloor(state),
        commitSurvives: survives,
    })

    let compressionUndoGrowth = 0
    const requestModel = selectReplayedRequestModel(messages, state.requestContext?.servingModel)
    // Parents whose ENTIRE content the restoration loop below charges via
    // `collectMessageContents`. The output half must not charge a body inside one of them a
    // second time — that is the subsumed-by-parent-removal case, already covered here.
    const restoredOmittedMessageIds = new Set<string>()
    if (actual.skippedBlockIds.length > 0) {
        // The counterfactual is the world the carried count was measured in: every record
        // still standing. Diffing the two replays values exactly what the undo restored,
        // and it is the whole discriminator — with no skips the two replays are identical,
        // which is why the guard above is a correctness statement and not an optimization.
        const counterfactual = replayCompressionJournal({
            journal,
            legacyCompressedMessageIds: legacyOmitFloor(state),
            commitSurvives: () => true,
        })

        // Messages a surviving record would have suppressed and that are live again.
        for (const messageId of counterfactual.omittedMessageIds) {
            if (actual.omittedMessageIds.has(messageId)) continue
            const msg = raw.messagesById.get(messageId) as WithParts | undefined
            if (!msg) continue // absent from raw contributes nothing to the next request
            if (isNativelyCompacted(state, msg)) continue
            if (msg.info.role === "user" && isIgnoredUserMessage(msg)) continue
            restoredOmittedMessageIds.add(messageId)
            compressionUndoGrowth += replayedReasoningTokens(msg, requestModel, "addition")
            // CP-ctx-058 L5a fixes B2 — a POSITIVE RESTORATION term, guarded. This is additive
            // growth, so §5.4's growth row governs: byte length for the failed term only, labelled,
            // and the request completes. Unguarded, a counter throw here escaped `updateContextUsage`
            // entirely and took the transform down BEFORE the transport floor could run — the one
            // failure mode the floor exists to prevent.
            const restored = tryCountBatch(counter, collectMessageContents(msg))
            compressionUndoGrowth += restored.ok
                ? restored.value
                : degradedBatchTokens(
                      state.overflowBoundEffects?.transaction,
                      "compression-undo-growth",
                      collectMessageContents(msg),
                  )
        }

        // A predecessor block the skipped record had consumed renders again.
        for (const [blockId, summary] of actual.activeBlocks) {
            if (counterfactual.activeBlocks.has(blockId)) continue
            // Same §5.4 growth row: a predecessor block rendering again is additive.
            const block = tryCount(counter, summary.summary)
            compressionUndoGrowth += block.ok
                ? block.value
                : degradedTokens(
                      state.overflowBoundEffects?.transaction,
                      "restored-block-growth",
                      summary.summary,
                  )
        }

        // No credit for the skipped record's own summary ceasing to render. §9.5's
        // same-currency lower bound is the governing rule — charge all introduced content,
        // credit only proven removal — and a one-block summary is small against the source
        // it stood for, so the asymmetry costs little and can only over-project.
        //
        // ── TWO PROPERTIES OF THIS BLOCK THAT ARE NOT DEFECTS HERE ──
        //
        // (a) THE SOURCE-RESTORATION LOOP IS NOW LOAD-BEARING. Exact omissions live on their
        // record, so skipping that record removes its `omittedMessageIds` contribution and this
        // loop charges the source messages that return. A message separately owned by the
        // durable legacy floor remains omitted in both replays and correctly contributes no
        // restoration charge. Reconciliation and the authoritative renderer use the same
        // journal-derived view, which keeps their accounting in one currency.
        //
        // (b) THIS PASS CANNOT SEE RENDER SUPPRESSION — a real limit of the pass, and CLOSED
        // DOWNSTREAM rather than outstanding. F-17 may filter an unrenderable record at RENDER
        // time, which reactivates a predecessor this pass counted as consumed. `commitSurvives`
        // reports that record as surviving, so nothing HERE charges for it, and nothing here
        // can: survival is all this pass keys on, and the suppression outcome does not exist
        // yet when it runs.
        //
        // Left there it was an UNDER-estimate against the model input limit — the one direction
        // §9.4's prefer-overestimation stance cannot absorb — measured at 25,601 tokens on a
        // sealed graph-valid control against a default 16,000-token safety-margin-plus-
        // operational-room allowance, with no code-enforced summary bound making that allowance
        // an invariant. It is now charged at the suppression site, the only place both the
        // suppressed and unsuppressed views are known: `computeSuppressionCharge`
        // (`apply-management.ts`) values the delta and `getProjectionBase` takes it as a second
        // independently-clamped input beside this pass's `growthCharge`.
        //
        // Stated here because the division is load-bearing and easy to misread as a gap: the
        // two charges are produced by different passes that see different things, which is
        // exactly why neither can be folded into the other.
    }

    if (input.appliedCallPlaceholders !== false && hasDeadAuthoredCall(state.outputAuthority, state.manage.regionRevisions, survives)) {
        const actualCalls = deriveAppliedCallIndex(state.outputAuthority, state.manage.regionRevisions, survives)
        const allCalls = deriveAppliedCallIndex(state.outputAuthority, state.manage.regionRevisions, () => true)
        const excluded = new Set([...actual.omittedMessageIds, ...restoredOmittedMessageIds])
        for (const pair of appliedCallInputRestorations(messages, actualCalls, allCalls, excluded, appliedCallCountingFor(state, counter))) {
            // Test model membership only for an actual restoration, never an unrelated legacy
            // message. A session with no attributable author inputs takes no new message path.
            const msg = pair.message
            if (isNativelyCompacted(state, msg) || (msg.info.role === "user" && isIgnoredUserMessage(msg))) continue
            const full = tryCount(counter, pair.full)
            const placeholder = tryCount(counter, pair.placeholdered)
            if (!placeholder.ok) recordDegradation(state.overflowBoundEffects?.transaction, "undo-call-input-credit")
            compressionUndoGrowth += Math.max(0, (full.ok ? full.value : degradedTokens(
                state.overflowBoundEffects?.transaction, "undo-call-input", pair.full,
            )) - (placeholder.ok ? placeholder.value : 0))
        }
    }

    // THE SECOND HALF OF F-1. This returned on the tool journal alone, so a region-only session
    // that got past the first guard (because a compression record existed) still skipped the
    // region arm below. Both halves had to move for the charge to be reachable at all.
    //
    // The loops below are naturally inert when their own key list is empty, so admitting one class
    // costs the other nothing and no restructuring is needed.
    if (callIDs.length === 0 && regionKeys.length === 0) {
        return {
            changes: [],
            postReadingOutputGrowth: 0,
            postReadingRegionGrowth: 0,
            compressionUndoGrowth,
            restoredOutputGrowth: 0,
        }
    }

    // --- output half: what the reading saw vs what is active now -------------
    const ordinalById = new Map<string, number>()
    for (let i = 0; i < raw.orderedMessageIds.length; i++) {
        ordinalById.set(raw.orderedMessageIds[i], i)
    }
    const readingOrdinal = ordinalById.get(cutoff.messageId)
    if (readingOrdinal === undefined) {
        // The reading's own message is not in the array reconciliation was handed. Nothing
        // can be classified against it, and inventing a position would manufacture
        // relations. Compression growth stands on its own — it never consults the reading.
        // Regions are classified against the same ordinal, so they are equally unclassifiable
        // here and take the same zero rather than a guessed charge.
        return {
            changes: [],
            postReadingOutputGrowth: 0,
            postReadingRegionGrowth: 0,
            compressionUndoGrowth,
            restoredOutputGrowth: 0,
        }
    }

    const compressionView: DerivedCompressionView = {
        omittedMessageIds: actual.omittedMessageIds,
        compressedParentCallIds: deriveCompressedParentCallIds(raw, actual.omittedMessageIds),
        activeBlocks: actual.activeBlocks,
    }
    // Restricted to the valued targets: `materializeActiveOutput` consults this view only
    // for the occurrence it is resolving, so a whole-session scan would buy nothing.
    const compactedCallIds = new Set<string>()
    for (const callID of callIDs) {
        const located = raw.toolsByCallId.get(callID)
        if (!located) continue
        const parent = raw.messagesById.get(located.parentMessageId)
        if (parent && isNativelyCompacted(state, parent as WithParts)) compactedCallIds.add(callID)
    }

    const changes: SelectedRevisionChange[] = []
    let postReadingOutputGrowth = 0
    let restoredOutputGrowth = 0

    for (const callID of callIDs) {
        const stream = state.outputAuthority.outputs.revisions[callID]
        const revisions = stream.revisions

        // RJ-2 selection over the whole list — what the NEXT request will render.
        const selection = selectCandidateActiveRevision(stream, raw, computeOrderedPartIdsFingerprint)
        const to = "sourceIndex" in selection ? revisions[selection.sourceIndex] : null

        // What the reading was denominated against: the newest revision whose commit the
        // reading's request already carried.
        let fromIndex = -1
        for (let i = revisions.length - 1; i >= stream.renderFrom; i--) {
            if (classifyRelation(revisions[i].commit, ordinalById, readingOrdinal) === "included-in-reading") {
                fromIndex = i
                break
            }
        }
        const from = fromIndex >= 0 ? revisions[fromIndex] : null
        if (from === to) {
            // Normally exactly right: the reading and the next request agree, so there is no
            // change to report and nothing to charge.
            //
            // EXCEPT when both are null because every revision's OWNER DIED. A dead commit
            // cannot be located in raw, so `classifyRelation` calls it `post-reading` and the
            // backward scan leaves `from` null; no revision survives, so `to` is null; and the
            // equality then skips a target whose body has genuinely RETURNED TO RAW. The
            // compression half cannot see it either — a compound-preserved parent was never
            // omitted, so the restored body is neither a returned omitted message nor a
            // reactivated predecessor block. Left unhandled this UNDER-charges against the hard
            // model input limit, the one direction §9.4's prefer-overestimation stance cannot
            // absorb, because the carried baseline was denominated while the body was still a
            // replacement.
            if (from !== null || to !== null) {
                // Gate C re-audit R2 — THE OTHER RESTORATION OUTCOME, and the both-null branch
                // below cannot see it. A dead newer revision can reveal a surviving OLDER
                // revision rather than raw: an extract-distill lands a large body, a later
                // compress-induced prune stubs it, a reading is taken against that stub, and then
                // the compress owner dies. RJ-2 now selects the older extract-distill, and the
                // backward scan selects it too — because the prune's commit is unlocatable, so
                // `classifyRelation` calls it `post-reading` and the scan walks straight past it.
                // `from === to` non-null, and the equality skips a target whose rendered body
                // just GREW from a stub back to the full distillation.
                //
                // The reading was denominated against the STUB; the next request carries the
                // distillation. Charging the difference is the whole of the correction.
                //
                // WHY THE DISPLACED REPLACEMENT IS VALUABLE HERE and is not in the both-null
                // branch: there the dead commit renders raw under every slice of its own list, so
                // no `before` could be reconstructed. Here the dead revision's OWN representation
                // is in hand, and a representation is self-describing text — no materializer, no
                // survival question, no slice. A `legacy-opaque` arm values at 0 and so charges
                // the whole restored body: over-projection, the direction §9.4 prefers and the
                // model input limit can absorb.
                let displaced: ToolRevision | MigrationBarrierRevision | null = null
                for (let i = revisions.length - 1; i > fromIndex && i >= stream.renderFrom; i--) {
                    if (revisions[i].representation.kind === "raw-baseline") continue
                    if (survives(revisions[i].commit)) continue
                    displaced = revisions[i]
                    break
                }
                // No dead newer revision: the reading and the next request genuinely agree.
                if (!displaced) continue
                const restoredParentId = raw.toolsByCallId.get(callID)?.parentMessageId
                if (restoredParentId === undefined) continue // absent from raw renders nothing
                // Subsumed by parent removal, exactly as below: already charged whole.
                if (restoredOmittedMessageIds.has(restoredParentId)) continue
                try {
                    const restored = bodySize(
                        callID,
                        stream,
                        raw,
                        compressionView,
                        state.overflowWithheldCallIds,
                        compactedCallIds,
                        counter,
                        state.overflowBoundEffects?.transaction,
                    )
                    restoredOutputGrowth += Math.max(
                        0,
                        restored -
                    displacedReplacementSize(
                        displaced,
                        counter,
                        state.overflowBoundEffects?.transaction,
                    ),
                    )
                } catch (error) {
                    if (!(error instanceof MalformedJournalError)) throw error
                }
                continue
            }
            const parentMessageId = raw.toolsByCallId.get(callID)?.parentMessageId
            if (parentMessageId === undefined) continue // absent from raw renders nothing
            // Subsumed by parent removal: the restoration loop above already charged this
            // parent's entire content, so charging the body again would double-count it.
            if (restoredOmittedMessageIds.has(parentMessageId)) continue
            const restoredReplacement = revisions.some(
                (revision, index) =>
                    index >= stream.renderFrom &&
                    revision.representation.kind !== "raw-baseline" &&
                    !survives(revision.commit),
            )
            // No dead replacement: the reading saw raw and the next request renders raw.
            if (!restoredReplacement) continue
            try {
                // CHARGE THE WHOLE RESTORED BODY, not a delta against the replacement it
                // displaced — because that replacement CANNOT BE RECONSTRUCTED here. The
                // materializer is survival-aware by construction, so a dead commit renders raw
                // under every slice of its own revision list; a `before`/`after` pair would be
                // raw-vs-raw and value the restoration at zero. Verified against the production
                // shape: a `prune` revision committed to a removed executor renders the full
                // raw body in both.
                //
                // Charging the full body therefore over-charges by exactly the displaced
                // replacement — a prune stub — which is small against the source it stood for.
                // That is the same asymmetry §9.5 already applies a few lines above when it
                // declines to credit a vanished summary: charge all introduced content, credit
                // only proven removal. It can only over-project, and under-projection is the
                // direction the model input limit cannot absorb. Reaching into render internals
                // for the stub's own text would couple this valuation pass to them to recover
                // roughly ten tokens, which is not a trade worth making.
                restoredOutputGrowth += bodySize(
                    callID,
                    stream,
                    raw,
                    compressionView,
                    state.overflowWithheldCallIds,
                    compactedCallIds,
                    counter,
                    state.overflowBoundEffects?.transaction,
                )
            } catch (error) {
                if (!(error instanceof MalformedJournalError)) throw error
            }
            continue
        }

        const relation = to
            ? classifyRelation(to.commit, ordinalById, readingOrdinal)
            : "post-reading"
        changes.push({
            callID,
            from: from && from.representation.kind !== "raw-baseline" ? from.representation : null,
            to: to && to.representation.kind !== "raw-baseline" ? to.representation : null,
            relation,
        })

        try {
            const beforeOutcome = { degraded: false }
            const afterOutcome = { degraded: false }
            const before = bodySize(
                callID,
                fromIndex >= stream.renderFrom ? { ...stream, revisions: revisions.slice(0, fromIndex + 1) } : undefined,
                raw,
                compressionView,
                state.overflowWithheldCallIds,
                compactedCallIds,
                counter,
                state.overflowBoundEffects?.transaction,
                beforeOutcome,
            )
            const after = bodySize(
                callID,
                stream,
                raw,
                compressionView,
                state.overflowWithheldCallIds,
                compactedCallIds,
                counter,
                state.overflowBoundEffects?.transaction,
                afterOutcome,
            )
            // §9.4 "prefer overestimation": charge growth, never credit shrinkage. A
            // post-reading prune shrinks the view, and crediting it here would let an
            // estimate lower the projection base on the strength of an operation the next
            // request has not yet been measured with — §9.5's zero-credit rule.
            //
            // CP-ctx-058 L5a fixes 2 B7 — WHEN EITHER SIDE DEGRADED, CHARGE THE COMPLETE PRESENTED
            // AFTER-BODY, never the difference. §5.4's growth row is explicit that a failed
            // before/after is not rescued by a byte subtraction: `after - before` with one side in
            // tokens and the other in bytes is a unit mismatch whose sign is unpredictable, and
            // subtracting a byte length from a token count can silently CREDIT growth that
            // happened. The whole after-body is the conservative charge — it can only
            // over-project, which is the direction the model input limit absorbs.
            //
            // Both sides healthy is the untouched path, so the healthy control is bit-identical.
            postReadingOutputGrowth +=
                beforeOutcome.degraded || afterOutcome.degraded
                    ? after
                    : Math.max(0, after - before)
        } catch (error) {
            // A `MalformedJournalError` means persisted state is corrupt, and §2.9's
            // fail-closed belongs to the authoritative renderer a few lines later in the
            // same transform — which throws with the diagnostic the operator needs. A
            // valuation pass must not pre-empt it with an accounting-shaped failure, so
            // this target contributes no charge and the change stays reported.
            if (!(error instanceof MalformedJournalError)) throw error
        }
    }

    // --- region half: the same question, for async task-return regions ------
    //
    // AUDIT F-1, CLOSED. The projection base is READING-DERIVED — `getProjectionBase` starts from
    // `lastTokenCount`, a number from the last provider reading, and adds only what this producer
    // and `computeSuppressionCharge` supply — so any content change since that reading must be
    // charged explicitly or the projection silently under-states. Tool outputs had
    // `postReadingOutputGrowth`, compression had `compressionUndoGrowth`, render-time suppression
    // had `computeSuppressionCharge`; the region class had NONE, in any pass, and the error
    // direction was UNDER-projection against the hard model input limit — the one direction
    // §9.4's prefer-overestimation stance cannot absorb.
    //
    // The growth case is not hypothetical: an extract-distill replacement is model-authored text
    // of arbitrary length, so a region can finish larger than the raw body it replaced.
    //
    // REGIONS ARE DELIBERATELY ABSENT FROM `changes`. `SelectedRevisionChange` carries a mandatory
    // `callID`, and a region has none; putting a region key there would be the same category error
    // §4.8 bullet 7 forbids at `manage.toolIds`. F-1's obligation is the growth CHARGE, and PA-2's
    // change list remains the tool-output diagnostic it was defined as.
    let postReadingRegionGrowth = 0
    if (regionKeys.length > 0) {
        // Restricted to the valued targets, exactly as `compactedCallIds` is above: the
        // materializer consults this only for the region it is resolving.
        const nativeCompactedMessageIds = new Set<string>()
        for (const key of regionKeys) {
            const target = state.manage.regionEvidence[key]?.target
            if (!target) continue
            const parent = raw.messagesById.get(target.parentMessageId)
            if (parent && isNativelyCompacted(state, parent as WithParts)) {
                nativeCompactedMessageIds.add(target.parentMessageId)
            }
        }

        const regionContext: AsyncRegionContext = {
            raw,
            classifications: classifyAsyncCallbacks(messages),
            // NOT `membershipFromPersistedMessages`. That factory carries its safety property in
            // its input and is only a real gate over a storage read; this producer runs inside the
            // transform, over the transform view, which is the case its docblock names as the
            // vacuous one. Candidates here come from the durable evidence store, so membership is
            // answered from that store.
            membership: membershipFromRegionEvidence(state.manage.regionEvidence),
            journal: state.manage.regionRevisions,
            compressionView: { omittedMessageIds: actual.omittedMessageIds },
            withholding: asyncRegionWithholdingView(state.overflowWithheldRegionKeys),
            nativeCompactedMessageIds,
            fingerprintOrderedPartIds: computeOrderedPartIdsFingerprint,
        }

        for (const key of regionKeys) {
            const revisions = state.manage.regionRevisions[key]
            if (!revisions?.length) continue
            const evidence = state.manage.regionEvidence[key]
            // No evidence means no target coordinates. Reconstructing them from the key would
            // re-derive identity outside the class home, so a quarantined or absent entry
            // contributes nothing rather than a guess.
            if (!evidence) continue

            // What the reading was denominated against: the newest revision whose commit the
            // reading's request already carried. The SAME discriminator as the sibling above, over
            // the same `CommitBoundary` — a region revision carries the batch's existing
            // `tool-call` or `request-tail` boundary rather than a kind of its own (§3.5.2), which
            // is precisely what lets one `classifyRelation` serve both classes.
            let fromIndex = -1
            for (let i = revisions.length - 1; i >= 0; i--) {
                if (
                    classifyRelation(revisions[i].commit, ordinalById, readingOrdinal) ===
                    "included-in-reading"
                ) {
                    fromIndex = i
                    break
                }
            }

            const beforeRegion = { degraded: false }
            const afterRegion = { degraded: false }
            const before = regionPartSize(
                regionContext,
                evidence.target,
                fromIndex >= 0 ? revisions.slice(0, fromIndex + 1) : [],
                counter,
                state.overflowBoundEffects?.transaction,
                beforeRegion,
            )
            const after = regionPartSize(
                regionContext,
                evidence.target,
                revisions,
                counter,
                state.overflowBoundEffects?.transaction,
                afterRegion,
            )
            // §9.4 "prefer overestimation": charge growth, never credit shrinkage. A post-reading
            // prune shrinks the view, and crediting it here would lower the projection base on the
            // strength of an operation the next request has not yet been measured with (§9.5).
            //
            // CP-ctx-058 L5a fixes 3 B9 — a degraded side charges the COMPLETE PRESENTED
            // AFTER-BODY, never the difference, for the same reason as the tool-output pair:
            // `after - before` with one side in tokens and the other in bytes has an unpredictable
            // sign and can silently credit growth that happened. Both sides healthy is the
            // untouched path, so the healthy control is bit-identical.
            postReadingRegionGrowth +=
                beforeRegion.degraded || afterRegion.degraded
                    ? after
                    : Math.max(0, after - before)
        }
    }

    return {
        changes,
        postReadingOutputGrowth,
        postReadingRegionGrowth,
        compressionUndoGrowth,
        restoredOutputGrowth,
    }
}
