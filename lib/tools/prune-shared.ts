import type { SessionState, ToolParameterEntry, WithParts, PruneOriginSource } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { PruneToolContext } from "./types"
import { syncToolCache } from "../state/tool-cache"
import { PruneReason, sendUnifiedNotification } from "../ui/notification"
import { formatPruningResultForTool } from "../ui/utils"
import { ensureSessionInitialized } from "../state"
import { getLastUserMessage } from "../shared-utils"
import { saveSessionState } from "../state/persistence"
import { calculateTokensSaved, getCurrentParams } from "../strategies/utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { formatTokenCount, getRemainingBeforeCompaction } from "../messages/inject"

// Shared logic for executing prune operations.
export async function executePruneOperation(
    ctx: PruneToolContext,
    toolCtx: { sessionID: string },
    ids: string[],
    reason: PruneReason,
    toolName: string,
    distillation?: string[],
): Promise<string> {
    const { client, logger, config, workingDirectory } = ctx
    const sessionId = toolCtx.sessionID
    const state = ctx.getState(sessionId)

    // Assume failure until successful processing proves otherwise
    state.lastManagementSucceeded = false

    logger.info(`${toolName} tool invoked`)
    logger.info(JSON.stringify(reason ? { ids, reason } : { ids }))

    if (!ids || ids.length === 0) {
        logger.debug(`${toolName} tool called but ids is empty or undefined`)
        throw new Error(
            `No IDs provided. Check the <manageable-items> list for available IDs to ${toolName.toLowerCase()}.`,
        )
    }

    const numericToolIds: number[] = ids
        .map((id) => parseInt(id, 10))
        .filter((n): n is number => !isNaN(n))

    if (numericToolIds.length === 0) {
        logger.debug(`No numeric tool IDs provided for ${toolName}: ` + JSON.stringify(ids))
        throw new Error("No numeric IDs provided. Format: ids: [id1, id2, ...]")
    }

    // Fetch messages to calculate tokens and find current agent
    const messagesResponse = await client.session.messages({
        path: { id: sessionId },
    })
    const messages: WithParts[] = messagesResponse.data || messagesResponse

    await ensureSessionInitialized(state, sessionId, logger, messages)
    syncToolCache(state, config, logger, messages)

    const currentParams = getCurrentParams(state, messages, logger)

    const manageableIdMap = state.manageableIdMap

    const validCallIds: string[] = []
    const skippedIds: string[] = []

    // Validate and filter IDs — dense IDs are 1-indexed, map via manageableIdMap
    for (const denseId of numericToolIds) {
        const index = denseId - 1 // Convert 1-indexed display ID to 0-indexed array position

        // Validate that index is within bounds of the dense map
        if (index < 0 || index >= manageableIdMap.length) {
            logger.debug(`Rejecting prune request - dense ID out of bounds: ${denseId}`)
            skippedIds.push(denseId.toString())
            continue
        }

        const callId = manageableIdMap[index]
        const metadata = state.toolParameters.get(callId)

        // Validate that the callID still exists in cache
        // (manageableIdMap entries are pre-filtered, but defend against stale maps)
        if (!metadata) {
            logger.debug(
                "Rejecting prune request - callID not in cache (stale manageableIdMap entry)",
                { denseId, callId },
            )
            skippedIds.push(denseId.toString())
            continue
        }

        // Defense-in-depth: re-check protection even though manageableIdMap is pre-filtered
        const allProtectedTools = config.tools.settings.protectedTools
        if (allProtectedTools.includes(metadata.tool)) {
            logger.debug("Rejecting prune request - protected tool", {
                denseId,
                callId,
                tool: metadata.tool,
            })
            skippedIds.push(denseId.toString())
            continue
        }

        const filePaths = getFilePathsFromParameters(metadata.tool, metadata.parameters)
        if (isProtected(filePaths, config.protectedFilePatterns)) {
            logger.debug("Rejecting prune request - protected file path", {
                denseId,
                callId,
                tool: metadata.tool,
                filePaths,
            })
            skippedIds.push(denseId.toString())
            continue
        }

        // Protected user messages: skip tool outputs in user-role messages
        if (config.protectedUserMessages) {
            const containingMessage = messages.find((msg) =>
                (Array.isArray(msg.parts) ? msg.parts : []).some(
                    (part) => part.type === "tool" && part.callID === callId,
                ),
            )
            if (containingMessage && containingMessage.info.role === "user") {
                logger.debug("Rejecting prune request - tool output in protected user message", {
                    denseId,
                    callId,
                    tool: metadata.tool,
                })
                skippedIds.push(denseId.toString())
                continue
            }
        }

        validCallIds.push(callId)
    }

    if (validCallIds.length === 0) {
        const errorMsg =
            skippedIds.length > 0
                ? `Invalid IDs provided: [${skippedIds.join(", ")}]. Only use numeric IDs from the <manageable-items> list.`
                : `No valid IDs provided to ${toolName.toLowerCase()}.`
        throw new Error(errorMsg)
    }

    // At least one ID validated — mark as successful
    state.lastManagementSucceeded = true
    state.turnHadSuccessfulManagement = true
    logger.debug(`${toolName}: turnHadSuccessfulManagement set`, {
        lastUserMessageId: state.lastUserMessageId,
    })

    const pruneToolIds: string[] = validCallIds
    const originMessageId = getLastUserMessage(messages)?.info.id || ""
    const originSource = toolName.toLowerCase() as PruneOriginSource
    for (const id of pruneToolIds) {
        state.prune.toolIds.add(id)
        if (originMessageId) {
            state.prune.origins.set(id, { source: originSource, originMessageId })
        }
    }

    const toolMetadata = new Map<string, ToolParameterEntry>()
    for (const id of pruneToolIds) {
        const toolParameters = state.toolParameters.get(id)
        if (toolParameters) {
            toolMetadata.set(id, toolParameters)
        } else {
            logger.debug("No metadata found for ID", { id })
        }
    }

    const tokensSaved = calculateTokensSaved(state, messages, pruneToolIds)
    state.stats.pruneTokenCounter += tokensSaved

    await sendUnifiedNotification(
        client,
        logger,
        config,
        state,
        sessionId,
        pruneToolIds,
        toolMetadata,
        reason,
        currentParams,
        workingDirectory,
        distillation,
    )

    state.stats.totalPruneTokens += state.stats.pruneTokenCounter
    state.stats.pruneTokenCounter = 0
    state.contextAwareness.lastManagementTimestamp = Date.now()

    saveSessionState(state, logger).catch((err) =>
        logger.error("Failed to persist state", { error: err.message }),
    )

    let result = formatPruningResultForTool(pruneToolIds, toolMetadata, workingDirectory)
    if (skippedIds.length > 0) {
        result += `\n\nNote: ${skippedIds.length} IDs were skipped (invalid, protected, or missing metadata): ${skippedIds.join(", ")}`
    }

    // Post-operation utilization feedback — gives agent a stopping signal
    const lastTokens = state.contextAwareness.lastTokenCount
    const contextLimit = state.modelContextLimit
    if (lastTokens !== null && contextLimit && contextLimit > 0) {
        const approxNewTokens = Math.max(0, lastTokens - tokensSaved)
        const approxNewPct = Math.round((approxNewTokens / contextLimit) * 100)
        const prevPct = state.contextAwareness.lastUsagePct ?? 0
        // Estimate remaining before compaction after this operation
        const usable = state.contextAwareness.usableCapacity ?? contextLimit
        const approxRemaining = Math.max(0, usable - approxNewTokens)
        result += `\n\nContext: ~${approxNewPct}% (~${formatTokenCount(approxRemaining)} before compaction) — was ~${prevPct}%`

        // Write estimate back to state so next injection and threshold logic use
        // compensated values instead of stale pre-management data. Authoritative
        // API-reported tokens will overwrite on the next step via updateContextUsage().
        state.contextAwareness.lastTokenCount = approxNewTokens
        state.contextAwareness.lastUsagePct = approxNewPct
    }

    return result
}
