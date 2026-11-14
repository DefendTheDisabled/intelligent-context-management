/**
 * CP-ctx-084 - NO REMOVAL CREDIT FOR REASONING WHOSE BILLING ICM CANNOT KNOW.
 *
 * Anthropic bills a kept thinking block only while it is shown to the model, at its full size, and a block
 * whose earlier history changed can be rejected, dropped or (on some models) still billed. ICM cannot know
 * which, so on an Anthropic-family route - or when the route is unknown - a REMOVED reasoning part earns no
 * removal debit, whichever model produced it. A removed block is no longer sent, so whatever it was billed
 * stops: crediting it 0 cannot over-credit it. That is the whole property; it promises nothing about the rest
 * of the figure, which the next qualifying provider reading replaces as before.
 *
 * ONE PREDICATE, `omitsReasoningCredit`, for every consumer (D-4): the removal guard, the v2 counts-only floor
 * relief, the pricing kind of converted reasoning, the thinking-wrapper fold and the agent-facing planned and
 * projected figures. A policy that differs between the guard and its consumers re-spends what the guard
 * omitted.
 */
import type { SessionState, StagedOperation, WithParts } from "../state/types"
import { selectReplayedRequestModel, type ReplayedRequestModel } from "../messages/replayed-reasoning"
import { isAnthropicFamilyRoute } from "../token-utils"

/** The route a removal is valued for; `null` is an unknown route. */
export type RemovalRoute = ReplayedRequestModel | null

/**
 * The serving request's model wins; otherwise the latest eligible user message's model (the existing
 * fallback, which skips notices, ICM-generated messages and closure pairs); otherwise unknown. No search
 * further back.
 */
export function resolveRemovalRoute(state: SessionState, messages: readonly WithParts[]): RemovalRoute {
    return selectReplayedRequestModel(messages, state.requestContext?.servingModel)
}

/** Unknown or Anthropic-family: a removed reasoning part earns no removal credit. */
export function omitsReasoningCredit(route: RemovalRoute | undefined): boolean {
    return !route || isAnthropicFamilyRoute({ providerId: route.providerID, modelId: route.modelID })
}

/**
 * C-8: the reasoning the staged compress operations would have credited, which the agent-facing planned and
 * projected figures exclude where the policy holds (0 elsewhere). Prune and extract-distill remove no
 * reasoning. Subtracted from a composed total, never summed into per-operation adjusted deltas.
 */
export function omittedPlanReasoning(ops: readonly StagedOperation[], route: RemovalRoute | undefined): number {
    if (!omitsReasoningCredit(route)) return 0
    return ops.reduce(
        (sum, op) => sum + (op.tool === "compress" ? (op.removedComponents?.reasoning ?? 0) : 0),
        0,
    )
}
