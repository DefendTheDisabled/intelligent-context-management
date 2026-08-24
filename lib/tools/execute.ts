import { tool } from "@opencode-ai/plugin"
import type { ManageToolContext } from "./types"
import type { ApplyStagedQueueResult, SessionState, WithParts } from "../state"
import { applyStagedQueue } from "../state/staged-queue"
import { saveSessionState } from "../state/persistence"
import { runExclusive } from "../state/mutation-lane"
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

                // CP-038 §2.14 / DD-61 `required` half: the application and its persistence run
                // inside the session's exclusive critical section, so a concurrent
                // `icm-cmd promote` on the same assistant message cannot land between them.
                //
                // SCOPE NOTE — NARROWED 2026-08-24 (1d), not yet discharged.
                //
                // Two of the three properties ML-3 requires now hold:
                //   · exclusion — the application and its persistence share one lane turn, so a
                //     concurrent `icm-cmd promote` cannot land between them;
                //   · atomic application — `applyStagedQueue` is transactional (§4.7 obligation
                //     3): it computes the whole candidate before mutating anything, so a failure
                //     applies NOTHING and the queue is retained whole. The former hazard — a
                //     committed prefix with an ambiguous middle — no longer exists.
                //
                // What remains is the ORDERING itself: below, install (:applyStagedQueue) still
                // precedes persist (:saveSessionState). "Did not persist ⇒ did not apply" is
                // therefore still false — a failed write leaves an applied transformation on
                // disk-divergent state, surfaced loudly but not prevented.
                //
                // Closing it needs a candidate SessionState persisted BEFORE the live swap
                // (§6.1 `BoundCommitCandidate.candidateState`), because `saveSessionState`
                // snapshots synchronously from the live object — there is no way to write "the
                // state as it will be" without either composing that snapshot from
                // live-plus-candidate or cloning. §6.1 places `candidateState` inside the bound
                // candidate, so that ordering ships with bind (§15 steps 5-6) together with its
                // commit boundary and fingerprint, not as a bolt-on here.
                const { applied, approx, persisted } = await runExclusive(sessionId, async () => {
                    const applied = applyStagedQueue(state, messages, logger)
                    // Preserve Tier-3's pre-CP caller semantics: explicit execute is the only queue
                    // application path that records a successful management-tool result here.
                    // Overflow application supplies A and resolves R, but is not agent tool success.
                    state.lastManagementSucceeded = true
                    state.contextAwareness.lastManagementTimestamp = Date.now()
                    const approx = armCumulativeBaseline(state, config, messages, applied.totalDelta)
                    state.executeCompletedPendingExit = true

                    // `saveSessionState` never rejects — every path returns a boolean — so the
                    // former `.catch()` here was dead code. The failure is surfaced below on
                    // the `!persisted` branch, which is the only signal that can actually fire.
                    const persisted = await saveSessionState(state, logger)
                    return { applied, approx, persisted }
                })

                if (!persisted && state.sessionId) {
                    // Surfaced, not silent — but deliberately NOT routed into
                    // `turnHasUnresolvedManagementRetry`. That flag is CP-042's `R` axis,
                    // "a meaningful retry opportunity this turn", consumed by the
                    // post-overflow disposition's Grade × A/Q/R table. A failed write is not
                    // a retry opportunity: the transformation applied and there is nothing
                    // for the agent to re-run. Re-arming R here would also break the
                    // success-path settlement §4.7 obligation 2 requires this path to
                    // preserve (`staged-queue.ts` resolves retry on complete application),
                    // silently changing phase-exit behaviour.
                    //
                    // "Did not persist ⇒ did not apply" only becomes true at the
                    // bound-candidate sub-wave, where install follows the write. Until then
                    // the honest signal is a loud log, not a half-true state flag.
                    logger.error("Queue applied but state did not persist; live state may diverge on restart", {
                        sessionId: state.sessionId,
                    })
                }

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
