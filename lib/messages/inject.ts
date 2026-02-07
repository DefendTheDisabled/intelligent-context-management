import type { SessionState, WithParts } from "../state"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { renderNudge, renderCompressNudge } from "../prompts"
import {
    extractParameterKey,
    createSyntheticTextPart,
    createSyntheticToolPart,
    isIgnoredUserMessage,
} from "./utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { getLastUserMessage, isMessageCompacted } from "../shared-utils"
import { getCurrentTokenUsage } from "../strategies/utils"

// Utility: format raw token counts for display (e.g., 168432 → "168K")
export const formatTokenCount = (tokens: number): string => {
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
    return `${tokens}`
}

// Build context status string based on current utilization
const buildContextStatus = (state: SessionState, config: PluginConfig): string => {
    if (!config.contextAwareness.enabled) return ""
    if (state.contextAwareness.lastTokenCount === null || state.contextAwareness.lastUsagePct === null)
        return ""
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return ""

    const pct = state.contextAwareness.lastUsagePct
    const used = formatTokenCount(state.contextAwareness.lastTokenCount)
    const limit = formatTokenCount(state.modelContextLimit)
    const advisoryThreshold = config.contextAwareness.thresholds.advisory
    const criticalThreshold = config.contextAwareness.thresholds.critical

    if (pct >= criticalThreshold) {
        state.contextAwareness.advisoryShown = true
        return `[context: ${used}/${limit} tokens (${pct}%) — approaching context capacity. Exceeding limits or triggering auto-compaction may cause context degradation requiring session recovery. Evaluate your context allocation to preserve task performance.]`
    }

    if (pct >= advisoryThreshold && !state.contextAwareness.advisoryShown) {
        state.contextAwareness.advisoryShown = true
        return `[context: ${used}/${limit} tokens (${pct}%) — context approaching advisory threshold. Remaining capacity: ${formatTokenCount(state.modelContextLimit - state.contextAwareness.lastTokenCount)} tokens. Auto-compaction occurs near capacity and is lossy. Consider whether context allocation serves your current goals.]`
    }

    return `[context: ${used}/${limit} tokens (${pct}%)]`
}

// XML wrappers
export const wrapPrunableTools = (content: string): string => {
    return `<prunable-tools>
The following tool outputs are in your context. No action is needed unless context management would genuinely serve your current work. If you do prune, batch for efficiency.
${content}
</prunable-tools>`
}

export const wrapCompressContext = (messageCount: number): string => `<compress-context>
Compress available. Conversation: ${messageCount} messages.
Compress collapses completed task sequences or exploration phases into summaries.
Uses text boundaries [startString, endString, topic, summary].
</compress-context>`

export const wrapCooldownMessage = (flags: {
    prune: boolean
    distill: boolean
    compress: boolean
}): string => {
    const enabledTools: string[] = []
    if (flags.distill) enabledTools.push("distill")
    if (flags.compress) enabledTools.push("compress")
    if (flags.prune) enabledTools.push("prune")

    let toolName: string
    if (enabledTools.length === 0) {
        toolName = "pruning tools"
    } else if (enabledTools.length === 1) {
        toolName = `${enabledTools[0]} tool`
    } else {
        const last = enabledTools.pop()
        toolName = `${enabledTools.join(", ")} or ${last} tools`
    }

    return `<context-info>
Context management was just performed. Do NOT use the ${toolName} again. A fresh list will be available after your next tool use.
</context-info>`
}

const resolveContextLimit = (config: PluginConfig, state: SessionState): number | undefined => {
    const configLimit = config.tools.settings.contextLimit
    if (configLimit === "model") {
        return state.modelContextLimit
    }
    return configLimit
}

const shouldInjectCompressNudge = (
    config: PluginConfig,
    state: SessionState,
    messages: WithParts[],
): boolean => {
    if (config.tools.compress.permission === "deny") {
        return false
    }

    const contextLimit = resolveContextLimit(config, state)
    if (contextLimit === undefined) {
        return false
    }

    const currentTokens = getCurrentTokenUsage(messages)
    return currentTokens > contextLimit
}

const getNudgeString = (config: PluginConfig): string => {
    const flags = {
        prune: config.tools.prune.permission !== "deny",
        distill: config.tools.distill.permission !== "deny",
        compress: config.tools.compress.permission !== "deny",
    }

    if (!flags.prune && !flags.distill && !flags.compress) {
        return ""
    }

    return renderNudge(flags)
}

const getCooldownMessage = (config: PluginConfig): string => {
    return wrapCooldownMessage({
        prune: config.tools.prune.permission !== "deny",
        distill: config.tools.distill.permission !== "deny",
        compress: config.tools.compress.permission !== "deny",
    })
}

const buildCompressContext = (state: SessionState, messages: WithParts[]): string => {
    const messageCount = messages.filter((msg) => !isMessageCompacted(state, msg)).length
    return wrapCompressContext(messageCount)
}

const buildPrunableToolsList = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
): string => {
    const lines: string[] = []
    const toolIdList = state.toolIdList

    state.toolParameters.forEach((toolParameterEntry, toolCallId) => {
        if (state.prune.toolIds.has(toolCallId)) {
            return
        }

        const allProtectedTools = config.tools.settings.protectedTools
        if (allProtectedTools.includes(toolParameterEntry.tool)) {
            return
        }

        const filePaths = getFilePathsFromParameters(
            toolParameterEntry.tool,
            toolParameterEntry.parameters,
        )
        if (isProtected(filePaths, config.protectedFilePatterns)) {
            return
        }

        const numericId = toolIdList.indexOf(toolCallId)
        if (numericId === -1) {
            logger.warn(`Tool in cache but not in toolIdList - possible stale entry`, {
                toolCallId,
                tool: toolParameterEntry.tool,
            })
            return
        }
        const paramKey = extractParameterKey(toolParameterEntry.tool, toolParameterEntry.parameters)
        const description = paramKey
            ? `${toolParameterEntry.tool}, ${paramKey}`
            : toolParameterEntry.tool
        const tokenSuffix =
            toolParameterEntry.tokenCount !== undefined
                ? ` (~${toolParameterEntry.tokenCount} tokens)`
                : ""
        lines.push(`${numericId}: ${description}${tokenSuffix}`)
        logger.debug(
            `Prunable tool found - ID: ${numericId}, Tool: ${toolParameterEntry.tool}, Call ID: ${toolCallId}`,
        )
    })

    if (lines.length === 0) {
        return ""
    }

    return wrapPrunableTools(lines.join("\n"))
}

export const insertPruneToolContext = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void => {
    const pruneEnabled = config.tools.prune.permission !== "deny"
    const distillEnabled = config.tools.distill.permission !== "deny"
    const compressEnabled = config.tools.compress.permission !== "deny"
    const anyToolEnabled = pruneEnabled || distillEnabled || compressEnabled

    // Context status is independent of tool enablement — agent needs awareness even
    // if all pruning tools are denied
    const contextStatus = buildContextStatus(state, config)

    if (!anyToolEnabled && !contextStatus) {
        return
    }

    const contentParts: string[] = []

    // Context status always comes first (if available)
    if (contextStatus) {
        contentParts.push(contextStatus)
        logger.debug("Context status injected", { status: contextStatus })
    }

    if (anyToolEnabled) {
        if (state.lastToolPrune) {
            logger.debug("Last tool was prune - injecting cooldown message")
            contentParts.push(getCooldownMessage(config))
        } else {
            const pruneOrDistillEnabled = pruneEnabled || distillEnabled

            if (pruneOrDistillEnabled) {
                const prunableToolsList = buildPrunableToolsList(state, config, logger)
                if (prunableToolsList) {
                    contentParts.push(prunableToolsList)
                }
            }

            if (compressEnabled) {
                const compressContext = buildCompressContext(state, messages)
                contentParts.push(compressContext)
            }

            // Nudge logic: compress-nudge (token-gated) takes priority over general nudge (count-gated)
            if (shouldInjectCompressNudge(config, state, messages)) {
                logger.info("Inserting compress nudge - token usage exceeds contextLimit")
                contentParts.push(renderCompressNudge())
                // Reset counter after compress nudge fires (periodic, not persistent)
                state.nudgeCounter = 0
            } else {
                // General nudge: gated on BOTH tool count AND context utilization.
                // Tool count alone can trigger nudges at low utilization (e.g., 30%),
                // which contradicts the conservation principle. Require at least 50%
                // context usage (or configurable nudge threshold) before nudging.
                const meetsToolCountThreshold =
                    state.nudgeCounter >= config.tools.settings.nudgeFrequency
                const nudgeUtilizationGate = config.contextAwareness.enabled
                    ? config.contextAwareness.thresholds.nudge
                    : 50
                const currentPct = state.contextAwareness.lastUsagePct ?? 0
                const meetsUtilizationThreshold =
                    !config.contextAwareness.enabled || currentPct >= nudgeUtilizationGate

                if (
                    config.tools.settings.nudgeEnabled &&
                    meetsToolCountThreshold &&
                    meetsUtilizationThreshold
                ) {
                    logger.info("Inserting prune nudge message", {
                        nudgeCounter: state.nudgeCounter,
                        nudgeFrequency: config.tools.settings.nudgeFrequency,
                        contextPct: currentPct,
                    })
                    contentParts.push(getNudgeString(config))
                    // Reset counter after nudge fires so it becomes periodic, not persistent.
                    // Without this, the nudge fires every turn once threshold is reached,
                    // creating unrelenting pressure that drives premature pruning.
                    state.nudgeCounter = 0
                }
            }
        }
    }

    if (contentParts.length === 0) {
        return
    }

    const combinedContent = contentParts.join("\n")

    const lastUserMessage = getLastUserMessage(messages)
    if (!lastUserMessage) {
        return
    }

    const userInfo = lastUserMessage.info as UserMessage

    const lastNonIgnoredMessage = messages.findLast(
        (msg) => !(msg.info.role === "user" && isIgnoredUserMessage(msg)),
    )

    if (!lastNonIgnoredMessage) {
        return
    }

    // When following a user message, append a synthetic text part since models like Claude
    // expect assistant turns to start with reasoning parts which cannot be easily faked.
    // For all other cases, append a synthetic tool part to the last message which works
    // across all models without disrupting their behavior.
    if (lastNonIgnoredMessage.info.role === "user") {
        const textPart = createSyntheticTextPart(lastNonIgnoredMessage, combinedContent)
        lastNonIgnoredMessage.parts.push(textPart)
    } else {
        const modelID = userInfo.model?.modelID || ""
        const toolPart = createSyntheticToolPart(lastNonIgnoredMessage, combinedContent, modelID)
        lastNonIgnoredMessage.parts.push(toolPart)
    }
}
