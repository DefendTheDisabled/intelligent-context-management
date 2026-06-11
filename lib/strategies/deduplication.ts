import { PluginConfig } from "../config"
import { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { calculateTokensSaved } from "./utils"
import { getLastUserMessage } from "../shared-utils"

/**
 * Deduplication strategy - prunes older tool calls that have identical
 * tool name and parameters, keeping only the most recent occurrence.
 * Modifies the session state in place to add pruned tool call IDs.
 */
export const deduplicate = (
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
): void => {
    if (!config.strategies.deduplication.enabled) {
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

    const strategyProtectedTools = config.strategies.deduplication.protectedTools
    const globalProtectedTools = config.tools.settings.protectedTools

    // Group by signature (tool name + normalized parameters)
    const signatureMap = new Map<string, string[]>()

    for (const id of unprunedIds) {
        const metadata = state.toolParameters.get(id)
        if (!metadata) {
            // logger.warn(`Missing metadata for tool call ID: ${id}`)
            continue
        }

        // Skip protected tools (strategy-specific list + global protectedTools fallback).
        // Global fallback ensures tools like task (subagent returns) are never
        // deduplicated even though they are unlikely to have identical signatures.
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

        const signature = createToolSignature(metadata.tool, metadata.parameters)
        if (!signatureMap.has(signature)) {
            signatureMap.set(signature, [])
        }
        const arr = signatureMap.get(signature)
        if (arr) arr.push(id)
    }

    // Find duplicates - keep only the most recent (last) in each group
    const newPruneIds: string[] = []

    for (const [, ids] of signatureMap.entries()) {
        if (ids.length > 1) {
            // All except last (most recent) should be pruned
            const idsToRemove = ids.slice(0, -1)
            newPruneIds.push(...idsToRemove)
        }
    }

    state.stats.totalPruneTokens += calculateTokensSaved(state, messages, newPruneIds)

    if (newPruneIds.length > 0) {
        // DERIVED prune.* mutation — recomputed from toolIdList every transform; intentionally
        // NOT flushed (audit F6; see persistence.ts PersistedPrune for the STORE-vs-DERIVED note).
        const originMessageId = getLastUserMessage(messages)?.info.id || ""
        for (const id of newPruneIds) {
            state.prune.toolIds.add(id)
            if (originMessageId) {
                state.prune.origins.set(id, { source: "deduplication", originMessageId })
            }
        }
        logger.debug(`Marked ${newPruneIds.length} duplicate tool calls for pruning`)
    }
}

function createToolSignature(tool: string, parameters?: any): string {
    if (!parameters) {
        return tool
    }
    const normalized = normalizeParameters(parameters)
    const sorted = sortObjectKeys(normalized)
    return `${tool}::${JSON.stringify(sorted)}`
}

function normalizeParameters(params: any): any {
    if (typeof params !== "object" || params === null) return params
    if (Array.isArray(params)) return params

    const normalized: any = {}
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            normalized[key] = value
        }
    }
    return normalized
}

function sortObjectKeys(obj: any): any {
    if (typeof obj !== "object" || obj === null) return obj
    if (Array.isArray(obj)) return obj.map(sortObjectKeys)

    const sorted: any = {}
    for (const key of Object.keys(obj).sort()) {
        sorted[key] = sortObjectKeys(obj[key])
    }
    return sorted
}
