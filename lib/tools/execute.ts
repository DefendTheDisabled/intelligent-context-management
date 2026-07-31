import { tool } from "@opencode-ai/plugin"
import type { ManageToolContext } from "./types"
import type { ApplyStagedQueueResult, SessionState, WithParts } from "../state"
import { applyStagedQueue } from "../state/staged-queue"
import { saveSessionState } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { getCurrentParams } from "../token-utils"
import { getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { formatTokenCount } from "../messages/inject"
import { sendExecuteNotification } from "../ui/notification"
import { formatTokenCount as formatTokenCountUi } from "../ui/utils"
import { loadPrompt } from "../prompts"
import { formatGroupedExecutionLines } from "./queue-result"

const EXECUTE_MANAGEMENT_DESCRIPTION = loadPrompt("execute-management-tool-spec")

export function createExecuteTool(ctx: ManageToolContext): ReturnType<typeof tool> {
    return tool({
        description: EXECUTE_MANAGEMENT_DESCRIPTION,
        args: {},
        async execute(_args, toolCtx) {
            const { client, config } = ctx
            const sessionId = toolCtx.sessionID
            const logger = ctx.logger.forSession(sessionId)
            const state = ctx.getState(sessionId)

            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error("Invalid ICM tool use; respect phase boundaries.")
            }

            if (state.stagedOps.length === 0) {
                return "Queue is empty — nothing to execute."
            }

            state.lastManagementSucceeded = false
            try {
                const messagesResponse = await client.session.messages({
                    path: { id: sessionId },
                })
                const messages: WithParts[] = messagesResponse.data || messagesResponse
                const beforeTokens = state.contextAwareness.lastTokenCount
                const beforePct =
                    beforeTokens !== null && getDisplayCeiling(state) > 0
                        ? Math.round((beforeTokens / getDisplayCeiling(state)) * 100)
                        : (state.contextAwareness.lastUsagePct ?? 0)

                const applied = applyStagedQueue(state, messages, logger)
                // Preserve Tier-3's pre-CP caller semantics: explicit execute is the only queue
                // application path that records a successful management-tool result here.
                // Overflow application supplies A and resolves R, but is not agent tool success.
                state.lastManagementSucceeded = true
                state.contextAwareness.lastManagementTimestamp = Date.now()
                const approx = armCumulativeBaseline(state, config, messages, applied.totalDelta)
                state.executeCompletedPendingExit = true

                saveSessionState(state, logger).catch((err) =>
                    logger.error("Failed to persist state", { error: err.message }),
                )

                await sendExecuteNotification(
                    client,
                    logger,
                    config,
                    state,
                    sessionId,
                    applied,
                    getCurrentParams(state, messages, logger),
                )

                return buildExecuteResult(applied, beforePct, approx, state.stats.totalManageTokens)
            } catch (error) {
                state.lastManagementSucceeded = false
                state.turnHasUnresolvedManagementRetry = true
                throw error
            }
        },
    })
}

function armCumulativeBaseline(
    state: SessionState,
    config: ManageToolContext["config"],
    messages: WithParts[],
    totalDelta: number,
): { approxNewPct: number; remaining: number } | null {
    const lastTokens = state.contextAwareness.lastTokenCount
    const displayCeiling = getDisplayCeiling(state)
    if (lastTokens === null || displayCeiling <= 0) {
        return null
    }

    const approxNewTokens = Math.max(0, lastTokens - totalDelta)
    const approxNewPct = Math.round((approxNewTokens / displayCeiling) * 100)
    armPostManagementBaseline(state, messages, approxNewTokens, approxNewPct)

    const boundary = getEffectiveInputBoundary(state, config) ?? state.modelContextLimit ?? displayCeiling
    return { approxNewPct, remaining: Math.max(0, boundary - approxNewTokens) }
}

function buildExecuteResult(
    applied: ApplyStagedQueueResult,
    beforePct: number,
    approx: { approxNewPct: number; remaining: number } | null,
    sessionTotalManaged: number,
): string {
    const lines = [
        `Executed management queue — ${applied.opCount} operations applied as one transformation:`,
        ...formatGroupedExecutionLines(applied.perOpSummaries),
        `Session total managed: ~${formatTokenCountUi(Math.max(0, sessionTotalManaged))}.`,
    ]
    if (approx !== null) {
        lines.push(
            "",
            `Context: ~${approx.approxNewPct}% (~${formatTokenCount(approx.remaining)} before model input limit) — was ~${beforePct}%.`,
        )
    }
    return lines.join("\n")
}
