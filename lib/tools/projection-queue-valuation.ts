import type { PluginConfig } from "../config"
import { replayedReasoningTokens, selectReplayedRequestModel } from "../messages/replayed-reasoning"
import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state/types"
import type { OverflowProjectionTransaction } from "../state/types"
import type { PreApplyEvidenceCapture } from "../state/reset-eligibility"
import type { OverflowTokenCounter } from "../token-utils"
import { resolveTransactionCounter, tryCountBatch } from "../messages/overflow-currency"
import {
    presentedPartContribution,
    PER_MESSAGE_OVERHEAD,
    resolveOverflowAnchorIndex,
} from "../messages/overflow-protection"
import { applyManagement } from "../messages/apply-management"
import { generateStableId } from "../messages/utils"
import { isMessageOutsideModelView } from "../shared-utils"
import { anchorPartSide } from "../state/utils"
import {
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    resolveAppliedCandidate,
    valueQueueApplication,
    type QueueCurrencyIdentity,
} from "../state/staged-queue"
import type { CommitBoundary } from "../state/types"
import {
    bindPreparedQueue,
    resolveRequestTailBoundary,
    type BoundCommit,
} from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import { activeOrdinaryCounter, countBody } from "../state/ordinary-accounting"
import { createCertifiedSiblingValuer } from "../messages/certified-closure-valuation"
import { measureMessageTokensFor } from "./compress"
import { projectPostInstallState } from "./execute"
import {
    emptyRemoval,
    addRemoval,
    type ScopedRemovalAccounting,
    type RemovalComponents,
} from "../accounting/removal-guard"

/**
 * CP-ctx-058 §5.3 step 4 — VALUE THE WHOLE STAGED QUEUE IN P (design C).
 *
 * ## What this exists to close
 *
 * Staged effects are valued in E — the ordinary epoch's arithmetic. When an admitted
 * provider-measured base binds P = Q and Q differs from E, auto-applying the queue would subtract an
 * E-denominated saving from a P-denominated projection: the mixed basis §5 exists to close, arriving
 * through the credit rather than through the base. Until this module was activated, `hooks.ts`'s
 * preflight gate took step 4's own failure clause early and RETAINED every such queue — safe, but it
 * spends queue-first recovery on exactly the sessions whose currencies disagree, and queue-first is
 * the floor's cheapest recovery tier.
 *
 * ## Why a WHOLE-QUEUE view difference, and not a per-intent sum
 *
 * ⚠ THE SUPERSEDED PER-INTENT ENTRY IS GONE, AND THE REASON IS STRUCTURAL RATHER THAN STYLISTIC.
 * `stagedDeltasOf` is the one producer of every intent's E delta, and five of the six intent kinds
 * read a scalar the tool STORED at staging time (block prune, region prune, region extract-distill,
 * sync prune, sync extract-distill). Only compress carries a re-runnable representation. A stored
 * scalar cannot be re-denominated, so "value each intent in P by the method that produced its E
 * figure" is not available for five kinds — a per-kind P entry would have been five FRESH apply-time
 * measurements wearing one name, each needing its own reconstruction of the form the operation would
 * install, plus a reimplementation of subsumption and withheld-class zeroing over freshly measured
 * values. That is the part most likely to be got wrong quietly.
 *
 * Design C asks the question once, at the level where every kind already has an answer: **render the
 * request as it stands, render it as it would stand with the queue installed, and price the
 * difference in P.** Installation is what turns six intent kinds into one observable — the forms the
 * provider would actually receive. Subsumption, withheld-class zeroing, sibling closure (CI-1) and
 * summary substitution are not reimplemented here because the real `installStagedQueue` already
 * performed them in the projection this renders over.
 *
 * ## The counter's provenance is the contract
 *
 * The counter comes from `resolveTransactionCounter` over the step's bound `ProjectionCurrency`, and
 * from nothing else. b2-ii rejected an *injectable* counter because arbitrary provenance reopens
 * "two counters that happen to agree" — the fixture prices with one thing while production prices
 * with another and no test can see the difference. The hazard was provenance, not arity: a counter
 * obtained only from the bound currency IS the production contract, because the number it produces
 * is denominated in the arithmetic the projection is actually spending. `resolveProjectionCounter`
 * below is the single call, and it is the seam mutation `cj` attacks.
 *
 * ## Isolation — measured, not assumed (R-C1/R-C4/R-C5, §7.42 → §7.43)
 *
 * `applyManagement` rewrites part bodies IN PLACE and rebuilds message membership in place
 * (`apply-management.ts:85`, `:96-104`, `:238`, `:683`), and a non-speculative render is CERTIFYING
 * (`:122`), so it writes to the state it renders FROM. The authoritative render at `hooks.ts:3073`
 * consumes the same `messages` array AFTER this runs. So the whole valuation phase runs against
 * clones: clone state → render the before-view → prepare on the clone → project on the clone →
 * render the after-view. Live `SessionState` and `output.messages` are byte-identical when the
 * figure is handed back, on success and on decline alike, which is what makes DECLINE leave no
 * trace — `managementActivityGeneration` cannot record an event that did not happen.
 *
 * ## Failure is RETAIN, never a fallback
 *
 * Every failure throws `ProjectionValuationError`. The preflight caller turns that into the
 * disposition §5.3 step 4 names: retain the queue and continue the existing withholding recovery
 * path. ⚠ It must NOT degrade to an approximation, must never install unvalued, must never credit
 * zero by absence, and must never abort transport.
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

/** Exported for the preflight's retain decision; see the module docblock's failure clause. */
export function isProjectionValuationFailure(error: unknown): error is ProjectionValuationError {
    return error instanceof ProjectionValuationError
}

/**
 * The transaction a P valuation belongs to, asserted rather than assumed.
 *
 * A caller that values in P must be valuing against a bound transaction whose gate actually asked
 * for it; valuing against an unbound or P == E transaction would produce a number nothing needs and
 * invite it to be subtracted somewhere it does not belong. A STALE transaction is refused for the
 * matching reason at the other end: `hooks.ts`'s adjustment site declines to consume a figure
 * against a stale record, so producing one would be work whose result nothing may spend.
 */
export function requiresProjectionValuation(
    transaction: OverflowProjectionTransaction | null | undefined,
): boolean {
    return transaction?.stale !== true && transaction?.requiresPValuation === true
}

/**
 * THE ONE PLACE A P COUNTER IS OBTAINED. Mutation `cj` substitutes another source here.
 *
 * Resolved against the CLONE rather than live state, because `resolveTransactionCounter` writes
 * `projectionBasisId` onto the transaction it resolves (`overflow-currency.ts`, declared-incumbent
 * arm) and may mark a degradation on the state it is given. Both writes land on the clone, which is
 * what keeps the decline path traceless. Nothing is lost by it: `projectOverflow` already resolved
 * the same counter over the same `ProjectionCurrency` earlier in this step — the clone's transaction
 * is a shallow copy, so `currency` is the SAME object, not a copy of one.
 */
function resolveProjectionCounter(
    valuationState: SessionState,
    transaction: OverflowProjectionTransaction,
): OverflowTokenCounter {
    return resolveTransactionCounter(valuationState, transaction)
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
 *  - RAW messages, classified by `preAnchorMessageIdsOf` below.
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
     * post-anchor, always. `hooks.ts` adjusts the transaction base by the PRE-anchor half only, so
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
 * The two rendered views, the counter that must price them, and the partition that splits them.
 *
 * Exported as its own step so the gate suite asserts against the views PRODUCTION renders rather
 * than against a hand-assembled pipeline that happens to resemble it. A consumer-level test that
 * rebuilds the producer's output asserts a contract the producer never signed — the premise-mismatch
 * class that hid a total compound-ref preserve failure for nine days inside a 2,300-test suite. The
 * public entry below is a thin arithmetic layer over exactly this.
 */
export interface ProjectionValuationViews {
    readonly counter: OverflowTokenCounter
    readonly partition: ViewSidePartition
    /**
     * R-C6 — the commit the after-view's install was bound with. Exposed so a test asserts against
     * the producer's own bind rather than reconstructing one beside it (the premise-mismatch class
     * that hid a total compound-ref preserve failure for nine days).
     */
    readonly bound: BoundCommit | null
    /** The state each view was rendered over — the walk's model-view predicate reads it. */
    readonly beforeState: SessionState
    readonly beforeMessages: WithParts[]
    readonly afterState: SessionState
    readonly afterMessages: WithParts[]
}

/**
 * CP-ctx-058 R-C6 — THE BIND INPUTS, BUILT ONCE BY THE CALLER AND SPENT ON BOTH BINDS.
 *
 * ## Why the valuation must bind at all
 *
 * The projected after-view has to be **the same install the live path performs**, or the valuation
 * prices a different event than the one that happens. Measured (§7.47): an UNBOUND
 * `installStagedQueue` withholds block-removal and region operations WHOLE and by design (CP-033
 * B-1, `staged-queue.ts:2617-2643`), so a `bound = null` projection silently priced three of six
 * staged kinds at zero while the live install expressed all six.
 *
 * ## Why these four travel from the caller, and `valueCertifiedSiblings` does NOT
 *
 * ⚠ MEASURED, NOT STYLISTIC. `commitBoundary`, `currency` and the two counters are **state-free or
 * identity-stable**: the counters read `ordinaryCounters`, whose object identity
 * `cloneStateForValuation` deliberately preserves BY REFERENCE, so a counter built from live state
 * *is* the clone's counter. Building them once is what makes P and E denominated by the same
 * arithmetic rather than by two call sites that happen to agree.
 *
 * `valueCertifiedSiblings` is the exception, and sharing one instance would be a silent defect.
 * `createCertifiedSiblingPresenter` captures its `state` BY REFERENCE and **memoizes** a
 * compression snapshot on first use (`certified-closure-valuation.ts:168-179`), then reads
 * `state.outputAuthority.outputs` and `.revisions` at call time (`:206`, `:214`, `:223`) — and
 * `outputAuthority` is precisely what the clone deep-copies. One shared instance would therefore
 * value the CLONE's bind against LIVE authority, and then hand the LIVE bind a snapshot cached
 * during the clone's. So each bind builds its own over the state it is valuing: one definition,
 * one counter pair, applied to its own subject. The equality that matters is asserted rather than
 * assumed — the clone-bind and the live bind must agree under P = E.
 *
 * A count performed during the clone-bind is a count that really happened, and any use-mark it
 * leaves lands on the CLONE, so a declined valuation still leaves no live trace.
 */
export interface ProjectionBindInputs {
    /**
     * `null` when the raw request tail cannot be proven (CB-4). The valuation then REFUSES rather
     * than falling back to an unbound projection, because an unbound projection is exactly the
     * partial-credit defect R-C7 closes.
     */
    readonly commitBoundary: CommitBoundary | null
    /**
     * ⚠ A RESOLVER, NOT A RESOLVED VALUE — and the difference is R-C5, measured.
     *
     * Resolving the currency MARKS the transaction it resolves: `resolveQueueCurrencyIdentity`
     * calls `resolveStepOverflowCounter` (`overflow-protection.ts:701`), which writes
     * `projectionBasisId` onto the bound transaction. Before R-C6 that call sat at the LIVE bind,
     * after the valuation, so a declined valuation never reached it. Hoisting a resolved VALUE
     * moved the write above the decline point, and the R-C5 digest control caught it immediately:
     * `overflowBoundEffects.transaction.projectionBasisId: undefined -> "claude2"` on live state,
     * on the declined outcome as well as the successful one.
     *
     * So the construction is hoisted while the MARK stays where each bind puts it: the clone-bind
     * resolves against the clone, the live bind against live, exactly as it always did. One
     * definition, two subjects — the same resolution the sibling valuer needs for the same reason.
     * That the two agree is asserted rather than assumed.
     */
    readonly resolveCurrency: (state: SessionState) => QueueCurrencyIdentity
    readonly countSummaryTokens: (storedSummary: string) => number
}

/**
 * THE ONE CONSTRUCTION of R-C6's bind inputs, so the preflight and every test build them alike.
 *
 * `commitBoundary` is returned rather than thrown on, because the caller owns the disposition: the
 * preflight has its own CB-4 disclosure (`COMMIT_BOUNDARY_UNRESOLVED`) and returns null before
 * valuing, while the valuation refuses with a `ProjectionValuationError`. Two dispositions, one
 * resolution.
 */
export function projectionBindInputsFor(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
): ProjectionBindInputs {
    return {
        commitBoundary: resolveRequestTailBoundary(messages),
        // Deliberately NOT resolved here — see `ProjectionBindInputs.resolveCurrency`. `state` is
        // still taken so callers keep one construction site per step.
        resolveCurrency: (subject) => resolveQueueCurrencyIdentity(subject, config, messages),
        countSummaryTokens: (summary) => countBody(activeOrdinaryCounter(state), summary),
    }
}

/**
 * ONE input shape for both entry points, so the view producer and the arithmetic layer above it
 * cannot drift apart in what they require.
 */
export interface ProjectionValuationInput {
    state: SessionState
    config: PluginConfig
    logger: Logger
    messages: WithParts[]
    compressionOmittedMessageIds: ReadonlySet<string>
    /** R-C6 — built ONCE by the caller and spent on this bind and on the live one alike. */
    bind: ProjectionBindInputs
}

/**
 * The whole-queue effect, in the transaction's own currency, partitioned by the projection base's
 * counted scope.
 *
 * The partition is not cosmetic: `hooks.ts` adjusts the transaction's base by the PRE-ANCHOR half
 * only, because the base covers the measured reading and the growth walk re-measures everything
 * after it. Charging the post-anchor half to the base would double-count it against a growth term
 * that is about to observe the same change. Mutation `cp` ignores the partition.
 */
export interface ProjectionQueueEffect {
    readonly removalAccounting?: ScopedRemovalAccounting
    /** Gross priced post-reading footprint, before coverage turns growth into net re-pricing. */
    readonly beforePostTokens?: number
    /** Inside the projection base's counted scope. This is the figure the base is adjusted by. */
    readonly preAnchorDelta: number
    /** After the anchor — the growth walk's business, reported so the split is observable. */
    readonly postAnchorDelta: number
    readonly totalDelta: number
    readonly beforeTokens: number
    readonly afterTokens: number
    /** The arithmetic that priced both sides, so a caller can disclose what it spent. */
    readonly counterKind: string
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
 * `projectPostInstallState` requires evidence, and this valuation has none to give.
 *
 * ⚠ STATED RATHER THAN IMPLIED. Production's evidence is captured later in the preflight, after the
 * gates this valuation sits among; hoisting the real capture above them would newly run
 * `ensureEnrolledContextAwarenessPolicy` (and its warnings) on steps that DECLINE, which is exactly
 * the decline-path footprint R-C5 was written to remove. These fields reach only the projected
 * state's capacity-evidence and reset-completion members; no rendered form reads them, and the gate
 * suite's claim — that the two views differ EXACTLY where the queue acts — is what holds that
 * boundary rather than this comment. `wasResetActive: false` is additionally the conservative
 * choice: it is the value under which a projection cannot complete a reset.
 */
const VALUATION_EVIDENCE: PreApplyEvidenceCapture = {
    wasResetActive: false,
    phaseReason: null,
    preApplyThresholdPct: 0,
    managementPhaseThreshold: 0,
    applyPath: "overflow",
}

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
        outputAuthority: structuredClone(state.outputAuthority),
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
                  transaction: state.overflowBoundEffects.transaction
                      ? { ...state.overflowBoundEffects.transaction }
                      : state.overflowBoundEffects.transaction,
              }
            : state.overflowBoundEffects,
    } as SessionState
}

/** R-C1 — a render NEVER receives `output.messages`; each view gets its own deep copy. */
export function cloneMessagesForValuation(messages: WithParts[]): WithParts[] {
    try {
        return structuredClone(messages)
    } catch {
        return JSON.parse(JSON.stringify(messages))
    }
}

/**
 * ONE definition of "render a view on its own clones", used by both sides.
 *
 * Non-speculative deliberately: R-C2 keeps P on the REAL install method and E on the staged-overlay
 * shaper, kept apart rather than reconciled, because reconciliation is what failed before
 * (`buildStagedEstimateState`'s deleted `stagedRegionCreditWithin`). The certification this render
 * performs is discarded with the clone and re-done authoritatively at `hooks.ts:3073`.
 */
function renderValuationView(
    viewState: SessionState,
    viewMessages: WithParts[],
    config: PluginConfig,
    logger: Logger,
    counter: OverflowTokenCounter,
): void {
    applyManagement(viewState, logger, config, viewMessages, { overflowCounter: counter })
}

/**
 * Price one rendered view in P, inside the projection base's counted scope, split at the anchor.
 *
 * `presentedPartContribution` is the SAME single definition the O writeback and the growth walk use
 * — two descriptions of "a part's presented form" is the drift class this CP has closed three times
 * at other addresses, and a before/after subtraction is precisely where a second description would
 * hide. Media tokens are added alongside the counted text for the same reason the growth walk keeps
 * them as a parallel term: they are part of the presented contribution, and a form change that moves
 * an image must move this figure too.
 */
export function priceViewInProjectionCurrency(
    viewState: SessionState,
    viewMessages: WithParts[],
    counter: OverflowTokenCounter,
    partition: ViewSidePartition,
    view: "before" | "after",
    requestModel = selectReplayedRequestModel(viewMessages, viewState.requestContext?.servingModel),
): ScopedViewTotals {
    return priceDetailedProjectionView(
        viewState,
        viewMessages,
        counter,
        partition,
        view,
        requestModel,
    ).totals
}

export type ProjectionPartMask = (key: string, side: "pre" | "post", kind: keyof RemovalComponents, texts: readonly string[]) => boolean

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
            const kind = part.type === "reasoning" && !converted ? "reasoning" : "ordinary"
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

/**
 * The messages the projection base's measured reading covers.
 *
 * ASKED OF THE PROJECTION'S OWN ANCHOR, and that is the correction rather than a refinement. This
 * used to call `findLastTokenizedAssistantIndex` unconditionally, which answers a NARROWER question
 * ("is there a tokenized assistant") than the one the consumer spends the answer on. `hooks.ts`
 * subtracts the pre-anchor half from the transaction base on the warrant that the growth term
 * re-measures the rest; the growth walk bounds itself with `resolveOverflowAnchorIndex`, which
 * answers -1 on three branches the narrower question cannot see - a full-projection requirement,
 * a bound record's `fullProjectionRequired`, and a bound reading whose message has left the array.
 * At -1 the walk starts at index 0 and re-measures EVERYTHING, so a saving called pre-anchor here
 * was subtracted from the base and observed again as negative growth: the projection fell by 2S for
 * a queue that removed S. Measured on both currencies (389 in P, 112 in E) before this repair.
 *
 * ONE HOME, TWO READERS - the same discipline `PER_MESSAGE_OVERHEAD` follows. A second predicate
 * spelling "where does growth begin" is the drift class this CP has closed at four addresses, and
 * here it would be invisible: the two agree on every step with a bound reading at the last
 * tokenized assistant, which is most of them.
 *
 * The `< 0` arm keeps its original meaning and gains a second one: with nothing the base bounds,
 * NOTHING is pre-anchor and the whole effect is growth. Resolved from the LIVE array once, before
 * any render, and applied to both views by message
 * ID rather than by index — a compress removes messages from the after-view, so index alignment
 * between the two views does not survive the one kind whose whole point is removing membership.
 */
function preAnchorMessageIdsOf(messages: WithParts[], anchorIndex: number): ReadonlySet<string> {
    if (anchorIndex < 0) return new Set<string>()
    const ids = new Set<string>()
    for (let i = 0; i <= anchorIndex && i < messages.length; i++) {
        ids.add(messages[i].info.id)
    }
    return ids
}

/**
 * Build the side partition once, from the LIVE raw array, for BOTH views.
 *
 * See `ViewSidePartition.preAnchorSummaryCarrierIds` for why the carrier half is minted from the
 * pre-anchor raw IDs rather than read off a per-view compression snapshot.
 */
function viewSidePartitionOf(state: SessionState, messages: WithParts[]): ViewSidePartition {
    // RESOLVED ONCE and spent on both halves. The message set and the anchor's own identity must
    // name the same message: were they derived by two calls that could disagree, the part-granular
    // split would be applied to a message the set had already placed wholly on one side.
    const anchorIndex = resolveOverflowAnchorIndex(state, messages)
    const preAnchorMessageIds = preAnchorMessageIdsOf(messages, anchorIndex)
    const preAnchorSummaryCarrierIds = new Set<string>()
    for (const anchorMessageId of preAnchorMessageIds) {
        preAnchorSummaryCarrierIds.add(generateStableId("msg_icm_summary", anchorMessageId))
    }
    return {
        preAnchorMessageIds,
        preAnchorSummaryCarrierIds,
        anchorMessageId:
            anchorIndex >= 0 && anchorIndex < messages.length
                ? messages[anchorIndex].info.id
                : null,
    }
}

/**
 * §5.3 step 4 — value the staged queue in this step's projection currency.
 *
 * Throws `ProjectionValuationError` for every failure, including one escaping from prepare, from the
 * projection, or from a render. The caller's disposition is RETAIN: the queue survives whole for a
 * later explicit execute that can bind it with exact records, and withholding recovers the capacity
 * in the meantime.
 */
export function valueStagedQueueInProjectionCurrency(
    input: ProjectionValuationInput,
): ProjectionQueueEffect {
    const views = renderProjectionValuationViews(input)
    const requestModel = selectReplayedRequestModel(input.messages, input.state.requestContext?.servingModel)
    try {
        const beforeDetail = priceDetailedProjectionView(
            views.beforeState,
            views.beforeMessages,
            views.counter,
            views.partition,
            "before",
            requestModel,
        )
        const afterDetail = priceDetailedProjectionView(
            views.afterState,
            views.afterMessages,
            views.counter,
            views.partition,
            "after",
            requestModel,
        )
        const before = beforeDetail.totals
        const after = afterDetail.totals
        let pre = { removed: emptyRemoval(), added: 0 }
        let post = { removed: emptyRemoval(), added: 0 }
        for (const [key, entry] of beforeDetail.entries) {
            if (afterDetail.entries.has(key)) continue
            const scope = entry.side === "pre" ? pre : post
            const component = { ...emptyRemoval(), [entry.kind]: entry.tokens }
            const next = { ...scope, removed: addRemoval(scope.removed, component) }
            if (entry.side === "pre") pre = next
            else post = next
        }
        for (const [key, entry] of afterDetail.entries) {
            if (beforeDetail.entries.has(key)) continue
            if (entry.side === "pre") pre = { ...pre, added: pre.added + entry.tokens }
            else post = { ...post, added: post.added + entry.tokens }
        }
        // SIGNED on both sides, and deliberately unclamped. A queue whose summary exceeds what it
        // removes is growth the projection must carry; clamping it to zero here would report a
        // saving that does not exist, which is the one error direction the transport floor cannot
        // absorb. The caller clamps the BASE, not this figure.
        return {
            preAnchorDelta: before.pre - after.pre,
            postAnchorDelta: before.post - after.post,
            totalDelta: before.pre + before.post - (after.pre + after.post),
            beforeTokens: before.pre + before.post,
            afterTokens: after.pre + after.post,
            counterKind: views.counter.kind,
            removalAccounting: { pre, post },
            beforePostTokens: before.post,
        }
    } catch (error) {
        throw asProjectionValuationError(error)
    }
}

/** Every failure arrives at the caller as ONE type with ONE disposition. */
function asProjectionValuationError(error: unknown): ProjectionValuationError {
    if (error instanceof ProjectionValuationError) return error
    // Everything the valuation phase can throw arrives here — prepare, the projection, a render.
    // None of it may escape into the transform hook, which has no top-level try/catch: an escaping
    // throw is a failed PROVIDER REQUEST rather than a failed operation.
    return new ProjectionValuationError(
        "the staged queue could not be valued in the projection currency; " +
            "the queue is unvalued in P and must be retained",
        error,
    )
}

/**
 * Render both views on clones — the load-bearing half of design C.
 *
 * ORDER IS MEASURED, NOT CHOSEN. The before-view renders FIRST and shares the valuation state clone
 * with prepare/project: the before-view's certification writes to the state it renders over, and
 * §7.43 measured that neither view is perturbed relative to an unshared run. Budget: one state clone
 * + two message clones.
 */
export function renderProjectionValuationViews(
    input: ProjectionValuationInput,
): ProjectionValuationViews {
    // LIVE state, not the clone: the anchor is a property of the bound record and the raw array,
    // and it must be the one the re-projection AFTER the install will resolve. The clone does not
    // exist yet here, which is the ordering this line has always had.
    const partition = viewSidePartitionOf(input.state, input.messages)
    try {
        const valuationState = cloneStateForValuation(input.state)
        const transaction = valuationState.overflowBoundEffects?.transaction
        if (!transaction) {
            throw new ProjectionValuationError(
                "no bound projection transaction to value against; the queue is unvalued in P " +
                    "and must be retained",
            )
        }
        const counter = resolveProjectionCounter(valuationState, transaction)

        const beforeMessages = cloneMessagesForValuation(input.messages)
        renderValuationView(valuationState, beforeMessages, input.config, input.logger, counter)

        // R-C6 — CB-4 FIRST. An unprovable request tail cannot bind, and an unbound projection is
        // the partial-credit defect itself, so this refuses rather than degrading into it. The
        // live path's own CB-4 gate gives the identical disposition: retain and withhold.
        if (!input.bind.commitBoundary) {
            throw new ProjectionValuationError(
                "no provable raw request-tail sequence (CB-4), so the queue cannot be bound for " +
                    "projection; it is unvalued in P and must be retained",
            )
        }

        const preparedClone = prepareStagedQueue(
            valuationState,
            input.messages,
            input.logger,
            measureMessageTokensFor(valuationState, input.compressionOmittedMessageIds),
        )
        // ⚠ THE CLONE-BIND — R-C6's whole point. `bound` is what turns the projected install into
        // the install the live path performs; see `ProjectionBindInputs` for why the sibling
        // valuer is built HERE, over the clone, while the counters travel from the caller.
        const boundClone = bindPreparedQueue({
            state: valuationState,
            messages: input.messages,
            prepared: preparedClone,
            // R-C5 — resolved against the CLONE, so the basis mark lands there and a declined
            // valuation leaves live state byte-identical.
            currency: input.bind.resolveCurrency(valuationState),
            commitBoundary: input.bind.commitBoundary,
            countSummaryTokens: input.bind.countSummaryTokens,
            valueCertifiedSiblings: createCertifiedSiblingValuer(valuationState, input.messages),
            path: "overflow-preflight",
            logger: input.logger,
        })
        const prepared = prepareDegradedCommitCandidate(valuationState, preparedClone, boundClone)
        const effects = valueQueueApplication(
            prepared,
            boundClone,
            {
                countSummaryTokens: input.bind.countSummaryTokens,
                valueCertifiedSiblings: createCertifiedSiblingValuer(
                    valuationState,
                    input.messages,
                ),
            },
            input.logger,
        )

        // ⚠ R-C7 — NO SILENT PARTIAL CREDIT, asked of the install's own rule rather than of a
        // second predicate that spells it here. `resolveAppliedCandidate` is the function
        // `installStagedQueue` itself consults (`staged-queue.ts:2643`), so this cannot drift from
        // what the projection will actually express. A queue that compiled empty or invalid binds
        // to `null`, and every block-removal/region effect is then withheld — which would credit
        // zero by absence, the one thing this module's contract forbids.
        const { withheldSeqs } = resolveAppliedCandidate(prepared, boundClone)
        if (withheldSeqs.length > 0) {
            throw new ProjectionValuationError(
                `the projected install would withhold staged effects (seq ` +
                    `${[...withheldSeqs].sort((a, b) => a - b).join(", ")}), so a P figure would ` +
                    `credit zero by absence for them; the queue is unvalued in P and must be retained`,
            )
        }

        // THE AFTER-VIEW RENDERS OVER A REAL POST-INSTALL PROJECTION, now a BOUND one. That is what
        // makes one observable out of six intent kinds, and it is the line mutation `cn` removes.
        const projected = projectPostInstallState(
            valuationState,
            prepared,
            boundClone,
            Date.now(),
            VALUATION_EVIDENCE,
            input.config,
            input.messages,
            effects,
        )
        const afterMessages = cloneMessagesForValuation(input.messages)
        renderValuationView(projected, afterMessages, input.config, input.logger, counter)

        return {
            counter,
            partition,
            bound: boundClone,
            beforeState: valuationState,
            beforeMessages,
            afterState: projected,
            afterMessages,
        }
    } catch (error) {
        throw asProjectionValuationError(error)
    }
}
