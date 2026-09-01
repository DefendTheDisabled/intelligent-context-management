/**
 * ICM queue-clear CLI command handler.
 * Clears staged management operations during the current management phase.
 *
 * Usage: icm-cmd queue-clear [prune|extract-distill|compress]
 */

import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { SessionState, StagedManagementTool, WithParts } from "../state"
import { clearStagedOps } from "../state/staged-queue"
import { recomposeStagedPlan } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import type { CommandResult } from "./types"

const QUEUE_CLEAR_TOOLS: readonly StagedManagementTool[] = [
    "prune",
    "extract-distill",
    "compress",
]

/**
 * `messages` and `config` are REQUIRED, not optional, because a scoped clear that leaves a
 * remainder must RECOMPILE the surviving plan (§5.3 row 1) and cannot do so without them.
 * Optional parameters would let a caller silently skip the recompose and leave
 * `state.composedPlan` describing operations that no longer exist — a stale plan, which is
 * precisely what CQ-10 forbids. Making them required moves that from a convention someone
 * must remember to a condition the compiler enforces.
 */
export function handleQueueClear(
    state: SessionState,
    args: string[],
    logger: Logger,
    messages: WithParts[],
    config: PluginConfig,
): CommandResult {
    if (!state.contextAwareness.managementPhaseActive) {
        const message = "queue-clear requires active management phase."
        logger.info("queue-clear rejected — not in management phase")
        return { success: false, message }
    }

    if (args.length > 1) {
        state.turnHasUnresolvedManagementRetry = true
        const message =
            "Invalid queue-clear usage. Usage: icm-cmd queue-clear [prune|extract-distill|compress]"
        logger.info("queue-clear rejected — too many arguments", { args })
        return { success: false, message }
    }

    const tool = args[0] as StagedManagementTool | undefined
    if (tool !== undefined && !QUEUE_CLEAR_TOOLS.includes(tool)) {
        state.turnHasUnresolvedManagementRetry = true
        const message =
            "Invalid queue-clear target. Usage: icm-cmd queue-clear [prune|extract-distill|compress]"
        logger.info("queue-clear rejected — invalid tool", { tool })
        return { success: false, message }
    }

    const beforeOps = [...state.stagedOps]
    const targetOps = tool === undefined ? beforeOps : beforeOps.filter((op) => op.tool === tool)
    const plannedTokens = targetOps.reduce((sum, op) => sum + op.plannedDelta, 0)

    if (targetOps.length === 0) {
        state.turnHasUnresolvedManagementRetry = false
        const message = tool === undefined ? "Queue is already empty." : `No staged ${tool} operations to clear.`
        logger.info("queue-clear completed — nothing to clear", { tool: tool ?? "all" })
        return { success: true, message }
    }

    clearStagedOps(state, tool)
    // §5.3 row 1 — a scoped clear that left a remainder must RECOMPILE the surviving plan.
    // Called unconditionally rather than guarded on a non-empty remainder: `clearStagedOps`
    // already rested the plan if this emptied the queue, and `recomposeStagedPlan` rests
    // through that same one definition, so the redundant path is idempotent in everything
    // that matters (`planGeneration` is an identity, not a count of revisions). One
    // unconditional call cannot drift the way a guard would if either side later changes.
    const remainingPlan = recomposeStagedPlan(
        state,
        messages,
        resolveQueueCurrencyIdentity(state, config, messages),
    )
    state.managementActivityGeneration++
    state.turnHasUnresolvedManagementRetry = !remainingPlan.valid
    state.cliManagementOccurredLastStep = true
    state.managementStatusDueThisStep = true

    logger.info("Queue cleared", {
        tool: tool ?? "all",
        count: targetOps.length,
        plannedTokens,
        beforeCount: beforeOps.length,
        remainingCount: state.stagedOps.length,
        remainingPlanValid: remainingPlan.valid,
        ...(!remainingPlan.valid
            ? {
                  planErrors: remainingPlan.errors.map((error) => ({
                      seq: error.seq,
                      code: error.code,
                      message: error.message,
                  })),
              }
            : {}),
    })

    if (!remainingPlan.valid) {
        const errors = remainingPlan.errors.map((error) => error.message)
        const message =
            `Cleared ${targetOps.length} staged operation(s). ${state.stagedOps.length} operation(s) remain, ` +
            `but the queue is invalid and cannot execute: ${errors.join("; ")}. Clear and re-queue the ` +
            "affected operations, or run `icm-cmd queue-clear` with no argument to clear the whole queue."
        return { success: true, message }
    }

    const message =
        tool === undefined
            ? `Cleared ${targetOps.length} staged operation(s).`
            : `Cleared ${targetOps.length} staged ${tool} operation(s).`
    return { success: true, message }
}
