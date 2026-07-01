import type { SessionState, ToolParameterEntry, WithParts, ManageOriginSource } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { ManageToolContext } from "./types"
import { syncToolCache } from "../state/tool-cache"
import { PruneReason, sendPruneNotification } from "../ui/notification"
import { formatPruningResultForTool } from "../ui/utils"
import { ensureSessionInitialized } from "../state"
import { getLastUserMessage, getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { saveSessionState } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { calculateTokensSaved, getCurrentParams } from "../token-utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { formatTokenCount } from "../messages/inject"

// Shared logic for executing prune operations.
export async function executePruneOperation(
    ctx: ManageToolContext,
    toolCtx: { sessionID: string },
    ids: string[],
    reason: PruneReason,
    toolName: string,
    distillation?: string[],
): Promise<string> {
    const { client, config, workingDirectory } = ctx
    const sessionId = toolCtx.sessionID
    // Session-scoped logger (DD-1/R1): prune-operation logs land in this session's
    // per-session daily file. Self-scoping here covers its only caller (the prune tool).
    const logger = ctx.logger.forSession(sessionId)
    const state = ctx.getState(sessionId)

    // Phase-based tool gating: management tools only during management phase
    if (!state.contextAwareness.managementPhaseActive) {
        throw new Error("Invalid ICM tool use; respect phase boundaries.")
    }

    // Assume failure until successful processing proves otherwise
    state.lastManagementSucceeded = false

    logger.info(`${toolName} tool invoked`)
    logger.info(JSON.stringify(reason ? { ids, reason } : { ids }))

    if (!ids || ids.length === 0) {
        logger.debug(`${toolName} tool called but ids is empty or undefined`)
        throw new Error(
            `No IDs provided. Check the <manageable-items> list for available compound refs to ${toolName.toLowerCase()}.`,
        )
    }

    const validRefs = ids.filter((id) => id && typeof id === "string" && id.trim() !== "")

    if (validRefs.length === 0) {
        logger.debug(`No valid compound refs provided for ${toolName}: ` + JSON.stringify(ids))
        throw new Error(`No valid compound refs provided. Format: ids: ["msg0005-01NFqK", ...]`)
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

    // Validate and filter IDs — compound refs resolved via Map lookup
    for (const ref of validRefs) {
        const callId = manageableIdMap.get(ref)

        if (!callId) {
            logger.debug(
                `Rejecting ${toolName.toLowerCase()} request - compound ref not in map: ${ref}`,
            )
            skippedIds.push(ref)
            continue
        }

        const metadata = state.toolParameters.get(callId)

        // Validate that the callID still exists in cache
        // (manageableIdMap entries are pre-filtered, but defend against stale maps)
        if (!metadata) {
            logger.debug("Rejecting request - callID not in cache (stale manageableIdMap entry)", {
                ref,
                callId,
            })
            skippedIds.push(ref)
            continue
        }

        // Defense-in-depth: re-check protection even though manageableIdMap is pre-filtered
        // C1 fix: honor allPromoted (reset) and promotedCallIds (promotion)
        const allProtectedTools = config.tools.settings.protectedTools
        if (
            allProtectedTools.includes(metadata.tool) &&
            !state.allPromoted &&
            !state.promotedCallIds.has(callId)
        ) {
            logger.debug("Rejecting request - protected tool", {
                ref,
                callId,
                tool: metadata.tool,
            })
            skippedIds.push(ref)
            continue
        }

        const filePaths = getFilePathsFromParameters(metadata.tool, metadata.parameters)
        if (isProtected(filePaths, config.protectedFilePatterns)) {
            logger.debug("Rejecting request - protected file path", {
                ref,
                callId,
                tool: metadata.tool,
                filePaths,
            })
            skippedIds.push(ref)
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
                logger.debug("Rejecting request - tool output in protected user message", {
                    ref,
                    callId,
                    tool: metadata.tool,
                })
                skippedIds.push(ref)
                continue
            }
        }

        validCallIds.push(callId)
    }

    if (validCallIds.length === 0) {
        const errorMsg =
            skippedIds.length > 0
                ? `Invalid refs provided: [${skippedIds.join(", ")}]. Only use compound refs from the <manageable-items> list.`
                : `No valid IDs provided to ${toolName.toLowerCase()}.`
        throw new Error(errorMsg)
    }

    // At least one ID validated — mark as successful
    state.lastManagementSucceeded = true
    state.turnHadSuccessfulManagement = true
    state.phaseHadManagementTool = true // H6: track for §3.6 cycle count
    logger.debug(`${toolName}: turnHadSuccessfulManagement set`, {
        lastUserMessageId: state.lastUserMessageId,
    })

    const pruneToolIds: string[] = validCallIds
    const originMessageId = getLastUserMessage(messages)?.info.id || ""
    const originSource = toolName.toLowerCase() as ManageOriginSource
    for (const id of pruneToolIds) {
        state.manage.toolIds.add(id)
        if (originMessageId) {
            state.manage.origins.set(id, { source: originSource, originMessageId })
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
    state.stats.manageTokenCounter += tokensSaved

    await sendPruneNotification(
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

    state.stats.totalManageTokens += state.stats.manageTokenCounter
    state.stats.manageTokenCounter = 0
    state.contextAwareness.lastManagementTimestamp = Date.now()

    let result = formatPruningResultForTool(pruneToolIds, toolMetadata, workingDirectory)
    if (skippedIds.length > 0) {
        result += `\n\nNote: ${skippedIds.length} IDs were skipped (invalid, protected, or missing metadata): ${skippedIds.join(", ")}`
    }

    // Post-operation utilization feedback — gives agent a stopping signal
    const lastTokens = state.contextAwareness.lastTokenCount
    const contextLimit = state.modelContextLimit
    if (lastTokens !== null && contextLimit && contextLimit > 0) {
        const approxNewTokens = Math.max(0, lastTokens - tokensSaved)
        // Display ceiling (limit.input || contextLimit) — must match updateContextUsage so the
        // post-management % does not flip denominators vs a clean step (CP-ICM-displaypct-input-ceiling).
        const approxNewPct = Math.round((approxNewTokens / getDisplayCeiling(state)) * 100)
        const prevPct = state.contextAwareness.lastUsagePct ?? 0
        // Estimate remaining before the effective input boundary after this operation.
        const boundary = getEffectiveInputBoundary(state, config) ?? contextLimit
        const approxRemaining = Math.max(0, boundary - approxNewTokens)
        result += `\n\nContext: ~${approxNewPct}% (~${formatTokenCount(approxRemaining)} before model input limit) — was ~${prevPct}%`

        // Arm the sticky post-management baseline (CP-ICM-sticky-baseline-accounting):
        // sets lastTokenCount/lastUsagePct (preserving the immediate post-op estimate —
        // the 2026-02-15 turn-lag compensation) AND records the management-step assistant
        // as the provenance anchor so a stale post-abort scan cannot resurface the
        // pre-prune count across the turn boundary.
        armPostManagementBaseline(state, messages, approxNewTokens, approxNewPct)
    }

    // Persist AFTER arming (HIGH-1 atomicity, §2.6): the single direct save snapshots both
    // the prune decision and the baseline, so a restart after the tool returns but before
    // the next transform flush cannot lose the baseline and reproduce the stale-scan bug.
    saveSessionState(state, logger).catch((err) =>
        logger.error("Failed to persist state", { error: err.message }),
    )

    return result
}
