/**
 * ICM queue-clear CLI command handler.
 * Clears staged management operations during the current management phase.
 *
 * Usage: icm-cmd queue-clear [prune|extract-distill|compress]
 */

import type { Logger } from "../logger"
import type { SessionState, StagedManagementTool } from "../state"
import { clearStagedOps } from "../state/staged-queue"
import type { CommandResult } from "./types"

const QUEUE_CLEAR_TOOLS: readonly StagedManagementTool[] = [
    "prune",
    "extract-distill",
    "compress",
]

export function handleQueueClear(
    state: SessionState,
    args: string[],
    logger: Logger,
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
    state.managementActivityGeneration++
    state.turnHasUnresolvedManagementRetry = false
    state.cliManagementOccurredLastStep = true
    state.managementStatusDueThisStep = true

    logger.info("Queue cleared", {
        tool: tool ?? "all",
        count: targetOps.length,
        plannedTokens,
        beforeCount: beforeOps.length,
        remainingCount: state.stagedOps.length,
    })

    const message =
        tool === undefined
            ? `Cleared ${targetOps.length} staged operation(s).`
            : `Cleared ${targetOps.length} staged ${tool} operation(s).`
    return { success: true, message }
}
