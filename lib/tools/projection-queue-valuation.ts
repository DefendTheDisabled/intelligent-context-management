import { replayedReasoningTokens, selectReplayedRequestModel } from "../messages/replayed-reasoning"
import { omitsReasoningCredit } from "../accounting/reasoning-credit"
import type { OverflowProjectionTransaction, SessionState, WithParts } from "../state/types"
import type { OverflowTokenCounter } from "../token-utils"
import { tryCountBatch } from "../messages/overflow-currency"
import { presentedPartContribution, PER_MESSAGE_OVERHEAD } from "../messages/overflow-protection"
import { isMessageOutsideModelView } from "../shared-utils"
import { anchorPartSide } from "../state/utils"
import type { RemovalComponents } from "../accounting/removal-guard"
import { deepFreezeForTests } from "../state/test-freeze"

/**
 * Projection-currency pricing primitives and the valuation state clone.
 *
 * What remains here is shared machinery the v2 host spends: `priceDetailedProjectionView` prices a
 * rendered view in a bound counter, split at the measured reading (`ViewSidePartition`,
 * `viewSideOf`); `cloneStateForValuation` is the selective clone every v2 valuation runs on
 * (`host/v2/application-accounting.ts`, `accounting.ts`, `floor.ts`, `cold-selection.ts`,
 * `withholding.ts`, `withholding-recovery.ts`). The v2 host renders its own before/after views
 * (`renderApplicationViews`) and builds its own partition (`applicationPartition`).
 *
 * This module used to be CP-ctx-058 design C's whole-queue P valuation
 * (`valueStagedQueueInProjectionCurrency`, `renderProjectionValuationViews`), whose only caller was
 * v1's overflow tier zero. Both were removed from the 3.x line with that tier zero.
 *
 * ## Failure is a throw, never bytes
 *
 * A counter that cannot price a term throws `ProjectionValuationError`. A caller must not degrade to
 * an approximation, credit zero by absence, or price unvalued; v2's application accounting decides
 * whether an unchanged failed operand may be retried (`isProjectionValuationFailure`).
 */
export class ProjectionValuationError extends Error {
    constructor(message: string, readonly cause?: unknown) {
        super(message)
        this.name = "ProjectionValuationError"
    }
}

/** §5.4's guarded surface, bound to this transaction's counter. Failure is a throw, never bytes. */
function priceInP(counter: OverflowTokenCounter, texts: readonly string[], term: string): number {
    const attempt = tryCountBatch(counter, [...texts])
    if (!attempt.ok) {
        throw new ProjectionValuationError(
            `the projection currency (${counter.kind}) could not price ${term}; ` +
                `the queue is unvalued in P and must be retained`,
            attempt.cause,
        )
    }
    return attempt.value
}

/** Exported for v2 application accounting's retry decision (`host/v2/application-accounting.ts`). */
export function isProjectionValuationFailure(error: unknown): error is ProjectionValuationError {
    return error instanceof ProjectionValuationError
}

/** One view's P-denominated mass, split on the side of the anchor each message sits. */
export interface ScopedViewTotals {
    pre: number
    post: number
}

/**
 * Which side of the measured reading each message in a rendered view sits on.
 *
 * TWO SETS, ONE RULE, BOTH VIEWS. A rendered view holds two populations, and only one of them
 * exists in the raw array the sides are derived from:
 *
 *  - RAW messages: the builder (`applicationPartition`, `host/v2/application-accounting.ts`) takes
 *    those up to and including the reading's assistant message.
 *  - SYNTHESIZED compress-summary CARRIERS, which the renderer mints (`apply-management.ts:637`)
 *    and which are therefore in NEITHER view's raw ancestry.
 */
export interface ViewSidePartition {
    /** The raw messages the projection base's measured reading covers. */
    readonly preAnchorMessageIds: ReadonlySet<string>
    /**
     * The carrier IDs that stand at a PRE-anchor block anchor.
     *
     * ⚠ §7.48 FINDING 2, AND WHY THIS SET EXISTS. A carrier can never be in
     * `preAnchorMessageIds` — it is not a raw message — so every carrier was classified
     * post-anchor, always. v1's tier zero (since removed) adjusted the transaction base by the PRE-anchor half only, so
     * a block-only queue restored its credit into `totalDelta` and still moved the base by ZERO.
     * Conservative in direction (base under-adjusted → the projection stays HIGHER than reality →
     * overflow withholds more than strictly necessary) but it defeats the point of activation for
     * block-heavy queues: the queue applies and the withholding decision does not see it.
     *
     * A CARRIER TAKES THE ANCHOR SIDE OF THE RANGE IT REPLACES, which is not a new rule — it is the
     * one `targetPositions` already applies to a block prune itself: *"a block is positioned
     * by its ANCHOR, which is why the staged operation carries one per block"*
     * (`staged-queue.ts:3714-3719`). That is precisely why E called a pre-anchor block's saving
     * pre-anchor while design C called it post; the two currencies now agree on WHERE the saving
     * sits, and differ only by design C's per-message framing allowance (§7.49, pinned as an
     * identity rather than gated).
     *
     * ⚠ DERIVED FROM THE PRE-ANCHOR RAW IDS, NOT FROM A COMPRESSION SNAPSHOT, and the difference is
     * load-bearing. The carrier's identity is a PURE FUNCTION of its anchor —
     * `generateStableId("msg_icm_summary", anchorMessageId)`, the single definition both producers
     * call (`apply-management.ts:637`, `context-observation.ts:647`) — and `assertRenderable`
     * fails closed unless every active block's anchor is present in post-cleanup raw
     * (`compress-journal.ts:1050`). So minting the carrier ID for each pre-anchor raw message
     * yields a set that is COMPLETE over both views by construction, with no second derivation and
     * no snapshot side effects. Deriving per view from `deriveCurrentCompressionSnapshot` would
     * need TWO derivations that disagree by design — the before-view's snapshot holds a block the
     * queue prunes, the after-view's holds one a queued compress mints — and a rule that reads a
     * different input per view is the two-descriptions drift class this CP has closed at four
     * addresses. One set answers both.
     *
     * A carrier whose anchor is POST-anchor is simply absent here and falls through to "post",
     * which is the same answer the anchor gets. The prefix is shared with U1/U2
     * (`utils.ts:242-248`), but those are built by `inject.ts` per transform and never appear in a
     * view `applyManagement` renders; were one to, it is a tail injection and "post" is correct.
     */
    readonly preAnchorSummaryCarrierIds: ReadonlySet<string>
    /**
     * CP-ctx-058 L9-R1 — the ONE message whose parts are split at PART granularity, or `null` when
     * the projection full-projects and there is no anchor at all.
     *
     * Every other message sits wholly on one side, because the reading either covers it or does
     * not. The anchor message is the exception by construction: the host overwrites
     * `assistantMessage.tokens` at every step-finish, so the reading is that message's FINAL step's
     * usage and the message straddles the boundary — its earlier steps' parts are inside the base,
     * its final step's are not. `anchorPartSide` is the rule; see its docblock in `state/utils.ts`.
     *
     * Resolved from the LIVE raw array alongside `preAnchorMessageIds`, so the two cannot name
     * different messages. Applied to each VIEW's own copy of that message, because a prune rewrites
     * the part bodies the split is spent on.
     */
    readonly anchorMessageId: string | null
}

/**
 * THE side rule. One function, so the two views cannot answer it differently and a test can ask it
 * of a single ID rather than inferring it from a priced total.
 */
export function viewSideOf(
    messageId: string,
    partition: ViewSidePartition,
): keyof ScopedViewTotals {
    if (partition.preAnchorMessageIds.has(messageId)) return "pre"
    if (partition.preAnchorSummaryCarrierIds.has(messageId)) return "pre"
    return "post"
}

/**
 * ⚠ AN EMPTY OMISSION SET IS CORRECT HERE, and it is a fact about the input rather than a shortcut.
 *
 * `isMessageOutsideModelView` answers two questions — native compaction (read from state) and
 * compression omission (read from the caller's set). Both views walked below are POST-RENDER arrays,
 * and `filterCompressedRanges` has already removed every compressed range from them in place. So the
 * omission half is already applied to the membership; passing the pre-render set again would ask the
 * before-view to re-omit messages the after-view no longer contains, which is the one asymmetry that
 * would make the subtraction lie.
 */
const ALREADY_APPLIED_BY_RENDER: ReadonlySet<string> = new Set<string>()

/**
 * R-C4/R-C5's state clone — SELECTIVE, not `structuredClone`.
 *
 * MEASURED (§7.43): a naive `structuredClone(state)` cannot run the valuation at all. It drops
 * `ordinaryCounters`, and even a faithful structural copy would break accounting, because that
 * registry's OBJECT IDENTITY is load-bearing — `ordinary-accounting.ts:273`/`:281` compare against
 * `state.ordinaryCounters.legacy` with `===`, and `:277-280` records that a mismatched identity
 * makes the common path throw rather than return its count.
 *
 * This mirrors `projectPostInstallState`'s own spread, which carries `ordinaryCounters` BY REFERENCE
 * for exactly that reason, and additionally copies the mutable containers `prepareStagedQueue` and
 * the render write to. THE L5a HAZARD RUNS IN BOTH DIRECTIONS: too shallow and the valuation writes
 * through to live state; too deep and it severs the references the machinery needs. Mutation `cq`
 * removes the clone entirely.
 */
export function cloneStateForValuation(state: SessionState): SessionState {
    return {
        ...state,
        // BY REFERENCE, deliberately — identity is load-bearing (see docblock).
        ordinaryCounters: state.ordinaryCounters,
        manage: {
            ...state.manage,
            regionRevisions: { ...state.manage.regionRevisions },
            regionEvidence: { ...state.manage.regionEvidence },
        },
        // Cost fix D4: BY REFERENCE, not structuredClone (54% of ordinary ICM time at 20K rows in
        // A4). The valuation reads the graph; every graph writer clones and replaces it (bind.ts,
        // staged-queue.ts, applied-calls.ts, compress.ts) or installs a new one, so this clone's
        // `outputAuthority` can only be reassigned, never written through. Tests freeze the shared
        // graph, so an in-place writer anywhere in a valuation throws instead of leaking to live.
        outputAuthority: deepFreezeForTests(state.outputAuthority),
        stats: { ...state.stats },
        contextAwareness: { ...state.contextAwareness },
        stagedOps: [...state.stagedOps],
        stagedPrimaryTargets: new Set(state.stagedPrimaryTargets),
        manageableIdMap: new Map(state.manageableIdMap),
        toolParameters: new Map(state.toolParameters),
        // Real renders settle withholding and report suppression. Those container
        // mutations belong to the valuation clone, never the caller before accept.
        overflowWithheldCallIds: new Set(state.overflowWithheldCallIds),
        overflowWithheldOutputs: new Map([...state.overflowWithheldOutputs].map(([id, entry]) => [id, { ...entry }])),
        overflowWithheldRegionKeys: new Set(state.overflowWithheldRegionKeys),
        overflowWithheldRegions: new Map([...state.overflowWithheldRegions].map(([id, entry]) => [id, { ...entry }])),
        unrenderableBlocksWarned: new Set(state.unrenderableBlocksWarned),
        pendingUnrenderableBlockIds: [...state.pendingUnrenderableBlockIds],
        // MEASURED: `applyManagement` assigns `state.overflowBoundEffects.suppressionCharge`
        // (`apply-management.ts:160`), so an uncloned reference lets the valuation's own render write
        // through to live state — and it writes to the very record the P valuation is ABOUT, since
        // the transaction lives here. Shallow, not deep, for the same reason `ordinaryCounters` is
        // by-reference: `currency.profile` carries identity semantics.
        overflowBoundEffects: state.overflowBoundEffects
            ? {
                  ...state.overflowBoundEffects,
                  // CP-ctx-058 §5.4: the transaction's degradation record sits one level below this copy,
                  // and `recordDegradation`/`recordDroppedCandidate` append to an existing record's arrays
                  // in place. Shared, a valuation's tentative failure would reach the live ledger, so the
                  // valuation owns the record and its arrays (as `policy-view.ts`'s copy does, recheck SH1).
                  transaction: state.overflowBoundEffects.transaction
                      ? copyTransaction(state.overflowBoundEffects.transaction)
                      : state.overflowBoundEffects.transaction,
              }
            : state.overflowBoundEffects,
    } as SessionState
}

/** A valuation's copy of a bound transaction: its own degradation record and arrays, every other member shared. */
const copyTransaction = (transaction: OverflowProjectionTransaction): OverflowProjectionTransaction => ({
    ...transaction,
    degradation: transaction.degradation && {
        ...transaction.degradation,
        terms: [...transaction.degradation.terms],
        droppedCandidates: [...transaction.degradation.droppedCandidates],
    },
})

export type ProjectionPartMask = (key: string, side: "pre" | "post", kind: keyof RemovalComponents, texts: readonly string[]) => boolean

/**
 * Price one rendered view in P, inside the projection base's counted scope, split at the anchor.
 *
 * `presentedPartContribution` is the SAME single definition the growth walk and restoration pricing use
 * — two descriptions of "a part's presented form" is the drift class this CP has closed three times
 * at other addresses, and a before/after subtraction is precisely where a second description would
 * hide. Media tokens are added alongside the counted text for the same reason the growth walk keeps
 * them as a parallel term: they are part of the presented contribution, and a form change that moves
 * an image must move this figure too.
 */
export function priceDetailedProjectionView(
    viewState: SessionState,
    viewMessages: WithParts[],
    counter: OverflowTokenCounter,
    partition: ViewSidePartition,
    view: "before" | "after",
    requestModel = selectReplayedRequestModel(viewMessages, viewState.requestContext?.servingModel),
    mask?: ProjectionPartMask,
): {
    totals: ScopedViewTotals
    entries: Map<string, { side: "pre" | "post"; kind: keyof RemovalComponents; tokens: number }>
} {
    const totals: ScopedViewTotals = { pre: 0, post: 0 }
    const entries = new Map<
        string,
        { side: "pre" | "post"; kind: keyof RemovalComponents; tokens: number }
    >()
    for (const msg of viewMessages) {
        if (isMessageOutsideModelView(viewState, msg, ALREADY_APPLIED_BY_RENDER)) continue
        const side: keyof ScopedViewTotals = viewSideOf(msg.info.id, partition)
        // ⚠ THE FRAMING TERM — per message PRESENT in this view, and it is why a message removed
        // WHOLE credits more than its text.
        //
        // Measured before it existed: design C in E read 211 against E's own record of 240, a −29
        // divergence. That gap was not a method difference to be reported — it was design C omitting
        // the per-message framing of wholly removed messages, which E carries through
        // `removedMassOverhead` and CP §6 row 3 names "genuine removed-part overhead". A compress
        // removes messages from the after-view entirely, so without this term their envelopes were
        // priced at zero on both sides and silently cancelled.
        //
        // Counted for every in-scope message rather than only for messages with priced parts:
        // the allowance is the MESSAGE's framing, not its content's, which is exactly how
        // `estimatePostReadingGrowthForOverflow` spends it (`messageCount * PER_MESSAGE_OVERHEAD`,
        // added outside its degradation branch). Same constant, imported, never copied.
        //
        // It is CURRENCY-FREE: no counter prices it. That is what makes the before/after
        // subtraction credit a removed message's envelope without any tokenizer seeing it — and it
        // is why a doubling counter no longer doubles the whole figure. Mutation `cr` drops it.
        totals[side] += PER_MESSAGE_OVERHEAD
        entries.set(`${msg.info.id}:framing`, {
            side,
            kind: "framing",
            tokens: PER_MESSAGE_OVERHEAD,
        })
        const reasoning = replayedReasoningTokens(msg, requestModel, "removal")
        totals[side] += reasoning
        entries.set(`${msg.info.id}:replayed:${reasoning}`, {
            side,
            kind: "reasoning",
            tokens: reasoning,
        })
        // CP-ctx-058 L9-R1 — THE ANCHOR MESSAGE IS THE ONE MESSAGE THAT STRADDLES THE BOUNDARY.
        //
        // Its FRAMING stays on the message's own side (`side`, i.e. "pre"): the reading was taken
        // with that message present, so its envelope is inside the base whichever step delivered
        // its parts. Only the parts split, and only here — every other message is wholly covered by
        // the reading or wholly outside it, which is what `viewSideOf` answers. Asked of THIS
        // view's copy of the message, because a prune rewrites the very part bodies being priced.
        const atAnchor = msg.info.id === partition.anchorMessageId
        for (const [partIndex, part] of (msg.parts ?? []).entries()) {
            const contribution = presentedPartContribution(part as any)
            if (!contribution) continue
            // `?? side` is the DECLINE path, not a convenience default: `anchorPartSide` answers
            // `null` for a message carrying no step boundary, and this partition's pre-existing
            // answer for the anchor message is its own side. So an unclassifiable message is priced
            // exactly as it was before this rule existed.
            const partSide: keyof ScopedViewTotals =
                (atAnchor ? anchorPartSide(msg, part) : null) ?? side
            const converted =
                msg.info.role === "assistant" &&
                requestModel !== null &&
                (msg.info.providerID !== requestModel.providerID ||
                    msg.info.modelID !== requestModel.modelID)
            // CP-ctx-084 C-6: where the removal-credit policy holds, converted reasoning is still reasoning (v2's
            // ordinary Claude adapter omits it; v1 sends it as text, where credit 0 is conservative). Totals are
            // unchanged; only the guard's debit sees the kind.
            const kind =
                part.type === "reasoning" && (!converted || omitsReasoningCredit(requestModel))
                    ? "reasoning"
                    : "ordinary"
            // Content equality, not merely equal token count: a replacement priced the same
            // still has a removal and an addition. Signatures/encrypted bytes never enter here.
            const key = JSON.stringify([
                msg.info.id,
                part.id ?? partIndex,
                contribution.texts,
                contribution.mediaTokens,
            ])
            if (mask?.(key, partSide, kind, contribution.texts)) continue
            const tokens =
                priceInP(counter, contribution.texts, `a part of the ${view}-view`) +
                contribution.mediaTokens
            totals[partSide] += tokens
            entries.set(key, { side: partSide, kind, tokens })
        }
    }
    return { totals, entries }
}
