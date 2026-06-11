import { PluginConfig } from "../config"
import { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { calculateTokensSaved } from "./utils"
import { getLastUserMessage } from "../shared-utils"

/**
 * Purge Errors strategy - prunes tool inputs for tools that errored
 * after they are older than a configurable number of turns.
 * The error message is preserved, but the (potentially large) inputs
 * are removed to save context.
 *
 * Modifies the session state in place to add pruned tool call IDs.
 */
export const purgeErrors = (
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
): void => {
    if (!config.strategies.purgeErrors.enabled) {
        return
    }

    const allToolIds = state.toolIdList
    if (allToolIds.length === 0) {
        return
    }

    // Filter out IDs already pruned
    const unprunedIds = allToolIds.filter((id) => !state.prune.toolIds.has(id))

    if (unprunedIds.length === 0) {
        return
    }

    const strategyProtectedTools = config.strategies.purgeErrors.protectedTools
    const globalProtectedTools = config.tools.settings.protectedTools
    const turnThreshold = config.strategies.purgeErrors.turns

    const newPruneIds: string[] = []

    for (const id of unprunedIds) {
        const metadata = state.toolParameters.get(id)
        if (!metadata) {
            continue
        }

        // Skip protected tools (strategy-specific list + global protectedTools fallback).
        // Global fallback ensures tools like task (subagent returns) are never
        // purged — even errored task calls may contain diagnostic information.
        if (
            strategyProtectedTools.includes(metadata.tool) ||
            globalProtectedTools.includes(metadata.tool)
        ) {
            continue
        }

        const filePaths = getFilePathsFromParameters(metadata.tool, metadata.parameters)
        if (isProtected(filePaths, config.protectedFilePatterns)) {
            continue
        }

        // Only process error tools
        if (metadata.status !== "error") {
            continue
        }

        // Check if the tool is old enough to prune
        const stepAge = state.currentStep - metadata.step
        if (stepAge >= turnThreshold) {
            newPruneIds.push(id)
        }
    }

    if (newPruneIds.length > 0) {
        // DERIVED prune.* mutation — recomputed from toolIdList every transform; intentionally
        // NOT flushed (audit F6; see persistence.ts PersistedPrune for the STORE-vs-DERIVED note).
        state.stats.totalPruneTokens += calculateTokensSaved(state, messages, newPruneIds)
        const originMessageId = getLastUserMessage(messages)?.info.id || ""
        for (const id of newPruneIds) {
            state.prune.toolIds.add(id)
            if (originMessageId) {
                state.prune.origins.set(id, { source: "purgeErrors", originMessageId })
            }
        }
        logger.debug(
            `Marked ${newPruneIds.length} error tool calls for pruning (older than ${turnThreshold} turns)`,
        )
    }
}
