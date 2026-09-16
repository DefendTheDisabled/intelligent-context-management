import type { PluginConfig } from "../config"
import type { CompressOutputEffect, SessionState, WithParts } from "../state/types"
import type { OverflowProjectionTransaction } from "../state/types"
import type { OverflowTokenCounter } from "../token-utils"
import type { CompressSummary } from "../state/types"
import { tryCountBatch } from "../messages/overflow-currency"
import { createCertifiedSiblingValuerInP } from "../messages/certified-closure-valuation"
import {
    collectRemovedMass,
    removedMassOverhead,
    resolveRemovedMassRepresentation,
} from "./compress"

/**
 * CP-ctx-058 §5.3 step 4 — VALUE THE QUEUE'S CERTIFIED AFFECTED TOPOLOGY IN P.
 *
 * ## What this exists to close
 *
 * Staged effects are valued in E — the ordinary epoch's arithmetic. When an admitted
 * provider-measured base binds P = Q and Q differs from E, auto-applying the queue would subtract an
 * E-denominated saving from a P-denominated projection: the mixed basis §5 exists to close, arriving
 * through the credit rather than through the base. Until this module existed, `hooks.ts`'s preflight
 * gate took step 4's own failure clause early and RETAINED every such queue, which is safe but
 * spends queue-first recovery on exactly the sessions whose currencies disagree.
 *
 * ## The method is the point, not the arithmetic
 *
 * ⚠ THIS DELIBERATELY RE-RUNS THE STAGING-TIME METHOD RATHER THAN INVENTING AN APPLY-TIME ONE.
 * E's per-intent `before` is not an apply-time measurement: it is the staged `liveRemoved` that
 * `computeLiveRemoved` produced by a speculative re-render — clone the removed messages, run the
 * real `applyManagement` on the clone, resolve the unwithheld active table. A P figure priced by a
 * *different* method (a current-representation walk, say) would be cheaper and would NOT be
 * comparable to E; it would be a second opinion about the same mass, and this CP has corrected the
 * two-methods-that-agree-until-they-don't hazard at four separate seams already.
 *
 * So P and E share the representation decision (`resolveRemovedMassRepresentation`), the membership
 * walk (`collectRemovedMass`), the structural envelope (`removedMassOverhead`) and the certified
 * sibling presentation (`createCertifiedSiblingPresenter`). They differ in exactly one thing: which
 * counter prices the collected text, and which failure policy governs that counting. That is what
 * makes the calibration below meaningful — with P and E the same arithmetic and nothing changed
 * between staging and apply, the two figures are equal BY CONSTRUCTION rather than by luck.
 *
 * ## The counter's provenance is the contract
 *
 * The counter must come from `resolveTransactionCounter` over the step's bound `ProjectionCurrency`,
 * and nothing else. b2-ii rejected an *injectable* counter on the paired sibling valuer because an
 * arbitrary injected counter reopens "two counters that happen to agree" — the unit fixture prices
 * with one thing while production prices with another and no test can see the difference. The hazard
 * was arbitrary provenance, not arity: a counter obtained only from the bound currency IS the
 * production contract, because the number it produces is denominated in the arithmetic the
 * projection is actually spending.
 *
 * ## Failure is RETAIN, never a fallback
 *
 * Every counting failure throws `ProjectionValuationError`. The preflight caller turns that into the
 * disposition §5.3 step 4 names: retain the queue and continue the existing withholding recovery
 * path. ⚠ It must NOT degrade to the summary-only approximation the degraded route uses — measured
 * at `a14f961` to understate one fixture by 15 ordinary / 9 legacy. That approximation is acceptable
 * only where the failure disposition is already *retain*, so it can only ever describe a queue that
 * was not applied; standing in for a valuation the transport floor depends on is a different job it
 * is not fit for. Never install unvalued, never credit zero by absence, never abort transport.
 */
export class ProjectionValuationError extends Error {
    constructor(message: string, readonly cause?: unknown) {
        super(message)
        this.name = "ProjectionValuationError"
    }
}

/**
 * One compress intent's P-denominated effect, itemized so a caller can assert each population
 * separately rather than only their sum. A mutation that drops one population must be observable,
 * and a single total cannot expose it.
 */
export interface ProjectionIntentValuation {
    /** The removed messages at their certified presented form, priced in P. */
    readonly removedMass: number
    /** Consumed block summaries this intent absorbs, priced in P. */
    readonly consumedSummaries: number
    /** The REAL stored summary this intent leaves behind, priced in P. */
    readonly storedSummary: number
    /** The certified sibling closure (CI-1), signed, priced in P. */
    readonly siblings: number
    /**
     * What this intent removes from the projection, in P: mass and siblings recovered, less the
     * summary it leaves behind. Signed — a compress whose summary exceeds what it removes is growth
     * the projection must carry, and clamping it here would under-state what remains.
     */
    readonly delta: number
}

/** §5.4's guarded surface, bound to this transaction's counter. Failure is a throw, never bytes. */
function priceInP(
    counter: OverflowTokenCounter,
    texts: readonly string[],
    term: string,
): number {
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

/**
 * Value ONE compress intent in P, by the same speculative method that produced its E figure.
 *
 * `storedSummaryText` is the REAL committed summary — the bytes bind allocated with the real block
 * ID, not the staged `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE` valuation. The caller already
 * holds it (bind's `storedSummaryBySeq`, or the degraded route's `candidate.compressSummaries`), so
 * re-deriving it here would be a second authority over bytes that are already committed.
 */
export function valueCompressIntentInP(input: {
    state: SessionState
    config: PluginConfig
    rawMessages: WithParts[]
    manageableMessageIds: string[]
    consumedBlockIds: number[]
    storedSummaryText: string
    outputEffects: readonly CompressOutputEffect[]
    counter: OverflowTokenCounter
    activeBlocks?: ReadonlyMap<number, CompressSummary>
}): ProjectionIntentValuation {
    const representation = resolveRemovedMassRepresentation(
        input.state,
        input.config,
        input.rawMessages,
        input.manageableMessageIds,
        input.consumedBlockIds,
        input.activeBlocks,
    )
    if (!representation) {
        // A representation that cannot be resolved is NOT a zero — the same rule
        // `computeLiveRemoved` applies by returning null, restated here as the retain disposition.
        throw new ProjectionValuationError(
            "the removed-mass representation could not be resolved; the queue is unvalued in P " +
                "and must be retained",
        )
    }
    const collected = collectRemovedMass(
        representation.estimateState,
        representation.removedIds,
        representation.removedCopy,
        representation.omittedMessageIds,
        representation.unwithheldActive,
    )
    // The structural envelope is currency-free by construction (wrapper counts, not text), so both
    // currencies add the identical number and the comparison below stays about arithmetic alone.
    const removedMass =
        priceInP(input.counter, collected.contents, "the removed messages") +
        removedMassOverhead(collected)
    const consumedSummaries = priceInP(
        input.counter,
        representation.consumedSummaries,
        "the consumed block summaries",
    )
    const storedSummary = priceInP(
        input.counter,
        [input.storedSummaryText],
        "the committed block summary",
    )
    const valueSiblings = createCertifiedSiblingValuerInP(
        input.state,
        input.rawMessages,
        (texts) => priceInP(input.counter, texts, "a certified sibling's presented form"),
    )
    const siblings = valueSiblings(input.outputEffects)
    return {
        removedMass,
        consumedSummaries,
        storedSummary,
        siblings,
        // The SAME shape `computeLiveRemoved` reports to its caller — `liveRemoved` is
        // `removedMass + consumedSummaries` — less the summary left behind, plus the signed closure.
        delta: removedMass + consumedSummaries + siblings - storedSummary,
    }
}

/**
 * The E-comparable half of the valuation above, exposed for the calibration that pins "same method".
 *
 * Returns exactly what `computeLiveRemoved().liveRemoved` returns, priced in P instead of in the
 * ordinary counter: removed mass at its certified presented form, plus the consumed block summaries,
 * plus the structural envelope. When P and E are the same arithmetic and nothing has changed between
 * staging and apply, the two are equal — and that equality is the evidence that P re-runs E's method
 * rather than approximating it.
 */
export function valueRemovedMassInP(input: {
    state: SessionState
    config: PluginConfig
    rawMessages: WithParts[]
    manageableMessageIds: string[]
    consumedBlockIds: number[]
    counter: OverflowTokenCounter
    activeBlocks?: ReadonlyMap<number, CompressSummary>
}): number {
    const representation = resolveRemovedMassRepresentation(
        input.state,
        input.config,
        input.rawMessages,
        input.manageableMessageIds,
        input.consumedBlockIds,
        input.activeBlocks,
    )
    if (!representation) {
        throw new ProjectionValuationError(
            "the removed-mass representation could not be resolved; the queue is unvalued in P " +
                "and must be retained",
        )
    }
    const collected = collectRemovedMass(
        representation.estimateState,
        representation.removedIds,
        representation.removedCopy,
        representation.omittedMessageIds,
        representation.unwithheldActive,
    )
    return (
        priceInP(input.counter, collected.contents, "the removed messages") +
        removedMassOverhead(collected) +
        priceInP(input.counter, representation.consumedSummaries, "the consumed block summaries")
    )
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
 * invite it to be subtracted somewhere it does not belong.
 */
export function requiresProjectionValuation(
    transaction: OverflowProjectionTransaction | null | undefined,
): boolean {
    return transaction?.stale !== true && transaction?.requiresPValuation === true
}
