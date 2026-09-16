import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state/types"
import type { OverflowProjectionTransaction } from "../state/types"
import type { PreApplyEvidenceCapture } from "../state/reset-eligibility"
import type { OverflowTokenCounter } from "../token-utils"
import { resolveTransactionCounter, tryCountBatch } from "../messages/overflow-currency"
import {
    findLastTokenizedAssistantIndex,
    presentedPartContribution,
    PER_MESSAGE_OVERHEAD,
} from "../messages/overflow-protection"
import { applyManagement } from "../messages/apply-management"
import { isMessageOutsideModelView } from "../shared-utils"
import {
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    valueQueueApplication,
} from "../state/staged-queue"
import { measureMessageTokenPairFor } from "./compress"
import { projectPostInstallState } from "./execute"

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
    readonly preAnchorMessageIds: ReadonlySet<string>
    /** The state each view was rendered over — the walk's model-view predicate reads it. */
    readonly beforeState: SessionState
    readonly beforeMessages: WithParts[]
    readonly afterState: SessionState
    readonly afterMessages: WithParts[]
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
        ordinaryCounterpart: {
            current: state.ordinaryCounterpart.current
                ? { ...state.ordinaryCounterpart.current }
                : null,
            baseline: state.ordinaryCounterpart.baseline
                ? { ...state.ordinaryCounterpart.baseline }
                : null,
        },
        stagedOps: [...state.stagedOps],
        stagedPrimaryTargets: new Set(state.stagedPrimaryTargets),
        manageableIdMap: new Map(state.manageableIdMap),
        toolParameters: new Map(state.toolParameters),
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
): void {
    applyManagement(viewState, logger, config, viewMessages, {})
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
    preAnchorMessageIds: ReadonlySet<string>,
    view: "before" | "after",
): ScopedViewTotals {
    const totals: ScopedViewTotals = { pre: 0, post: 0 }
    for (const msg of viewMessages) {
        if (isMessageOutsideModelView(viewState, msg, ALREADY_APPLIED_BY_RENDER)) continue
        const side: keyof ScopedViewTotals = preAnchorMessageIds.has(msg.info.id) ? "pre" : "post"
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
        for (const part of msg.parts ?? []) {
            const contribution = presentedPartContribution(part as any)
            if (!contribution) continue
            totals[side] +=
                priceInP(counter, contribution.texts, `a part of the ${view}-view`) +
                contribution.mediaTokens
        }
    }
    return totals
}

/**
 * The messages the projection base's measured reading covers.
 *
 * Mirrors `isPreAnchorOperation`'s rule exactly, including its `anchorIndex < 0` arm: with no
 * tokenized assistant there is no measured reading, so NOTHING is pre-anchor and the whole effect is
 * growth. Resolved from the LIVE array once, before any render, and applied to both views by message
 * ID rather than by index — a compress removes messages from the after-view, so index alignment
 * between the two views does not survive the one kind whose whole point is removing membership.
 */
function preAnchorMessageIdsOf(messages: WithParts[]): ReadonlySet<string> {
    const anchorIndex = findLastTokenizedAssistantIndex(messages)
    if (anchorIndex < 0) return new Set<string>()
    const ids = new Set<string>()
    for (let i = 0; i <= anchorIndex && i < messages.length; i++) {
        ids.add(messages[i].info.id)
    }
    return ids
}

/**
 * §5.3 step 4 — value the staged queue in this step's projection currency.
 *
 * Throws `ProjectionValuationError` for every failure, including one escaping from prepare, from the
 * projection, or from a render. The caller's disposition is RETAIN: the queue survives whole for a
 * later explicit execute that can bind it with exact records, and withholding recovers the capacity
 * in the meantime.
 */
export function valueStagedQueueInProjectionCurrency(input: {
    state: SessionState
    config: PluginConfig
    logger: Logger
    messages: WithParts[]
    compressionOmittedMessageIds: ReadonlySet<string>
}): ProjectionQueueEffect {
    const views = renderProjectionValuationViews(input)
    try {
        const before = priceViewInProjectionCurrency(
            views.beforeState,
            views.beforeMessages,
            views.counter,
            views.preAnchorMessageIds,
            "before",
        )
        const after = priceViewInProjectionCurrency(
            views.afterState,
            views.afterMessages,
            views.counter,
            views.preAnchorMessageIds,
            "after",
        )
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
export function renderProjectionValuationViews(input: {
    state: SessionState
    config: PluginConfig
    logger: Logger
    messages: WithParts[]
    compressionOmittedMessageIds: ReadonlySet<string>
}): ProjectionValuationViews {
    const preAnchorMessageIds = preAnchorMessageIdsOf(input.messages)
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
        renderValuationView(valuationState, beforeMessages, input.config, input.logger)

        const prepared = prepareDegradedCommitCandidate(
            valuationState,
            prepareStagedQueue(
                valuationState,
                input.messages,
                input.logger,
                measureMessageTokenPairFor(valuationState, input.compressionOmittedMessageIds),
            ),
            null,
        )
        // THE AFTER-VIEW RENDERS OVER A REAL POST-INSTALL PROJECTION. That is what makes one
        // observable out of six intent kinds, and it is the line mutation `cn` removes.
        const projected = projectPostInstallState(
            valuationState,
            prepared,
            null,
            Date.now(),
            VALUATION_EVIDENCE,
            input.config,
            input.messages,
            valueQueueApplication(prepared, null),
        )
        const afterMessages = cloneMessagesForValuation(input.messages)
        renderValuationView(projected, afterMessages, input.config, input.logger)

        return {
            counter,
            preAnchorMessageIds,
            beforeState: valuationState,
            beforeMessages,
            afterState: projected,
            afterMessages,
        }
    } catch (error) {
        throw asProjectionValuationError(error)
    }
}
