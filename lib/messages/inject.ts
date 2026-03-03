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

// Compute thresholdPct (against usableCapacity) for internal gating decisions.
// This is separate from displayPct (against contextLimit) which is what the model sees.
const getThresholdPct = (state: SessionState): number => {
    if (state.contextAwareness.lastTokenCount === null) return 0
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return 0
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    return Math.round((state.contextAwareness.lastTokenCount / usable) * 100)
}

// Compute remaining usable tokens before auto-compaction may trigger.
// Uses usableCapacity (contextLimit - output budget) as the ceiling.
export const getRemainingBeforeCompaction = (state: SessionState): number | null => {
    if (state.contextAwareness.lastTokenCount === null) return null
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    if (!usable || usable === 0) return null
    return Math.max(0, usable - state.contextAwareness.lastTokenCount)
}

// Format the "before compaction" suffix for context status strings.
const formatCompactionSuffix = (state: SessionState): string => {
    const remaining = getRemainingBeforeCompaction(state)
    if (remaining === null) return ""
    const estimateNote = state.lastStepHadManagementTool
        ? ", post-management estimate"
        : ""
    return ` | ~${formatTokenCount(remaining)} before compaction${estimateNote}`
}

// Build context status string. Uses displayPct (contextLimit) for model-facing text,
// but thresholdPct (usableCapacity) for threshold comparisons.
const buildContextStatus = (
    state: SessionState,
    config: PluginConfig,
    thresholdPct: number,
): string => {
    if (!config.contextAwareness.enabled) return ""
    if (
        state.contextAwareness.lastTokenCount === null ||
        state.contextAwareness.lastUsagePct === null
    )
        return ""
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return ""

    const isPostManagement = state.lastStepHadManagementTool
    const approx = isPostManagement ? "~" : ""
    const displayPct = state.contextAwareness.lastUsagePct
    const used = `${approx}${formatTokenCount(state.contextAwareness.lastTokenCount)}`
    const limit = formatTokenCount(state.modelContextLimit)
    const compactionSuffix = formatCompactionSuffix(state)
    const advisoryThreshold = config.contextAwareness.thresholds.advisory
    const managementPhaseThreshold = config.contextAwareness.thresholds.managementPhase
    const criticalThreshold = config.contextAwareness.thresholds.critical

    // Near-limit notice (uses thresholdPct for threshold check, displayPct for model-facing text)
    // Highest priority — fires first, subsumes lower tiers
    if (criticalThreshold > 0 && thresholdPct >= criticalThreshold) {
        state.contextAwareness.advisoryShown = true
        // Only suppress managementPhaseShown if NOT in active management cycle
        if (!state.contextAwareness.managementPhaseActive) {
            state.contextAwareness.managementPhaseShown = true
        }
        if (!state.contextAwareness.criticalShown) {
            state.contextAwareness.criticalShown = true
            return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — near usable context limit. If auto-compaction triggers, some earlier detail will be summarized by the system (some detail may be lost). If you want specific material preserved verbatim, consider whether any completed work can be distilled or compressed now. Otherwise, continue with your task.]`
        }
        // Near-limit already shown this crossing — just show status
        return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}]`
    }

    // Management-phase notice (uses thresholdPct for threshold check)
    // Cycle-count-conditioned: Phase 1 (cycles 1-3) vs Phase 2 (cycle 4+)
    if (
        managementPhaseThreshold > 0 &&
        thresholdPct >= managementPhaseThreshold &&
        !state.contextAwareness.managementPhaseShown
    ) {
        state.contextAwareness.managementPhaseShown = true
        state.contextAwareness.advisoryShown = true // suppress advisory if management-phase fires

        const cycleCount = state.contextAwareness.managementCycleCount
        const phase2Start = config.contextAwareness.phase2CycleStart ?? 4

        if (cycleCount >= phase2Start) {
            // Phase 2: Refined management — §5.2 canonical text
            return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — MANAGEMENT PHASE (cycle ${cycleCount}). Context has been refined through ${cycleCount - 1} prior cycles — expect fewer easy targets and harder decisions. You may be near an optimization-plateau: further refinement can trade away needed specificity. Review the prunable-tools list against the work ahead.\n\nIf remaining items are predominantly active work and refined signal, management is complete — even at higher utilization. If noise, superseded content, or trajectory-complete work remains, address it now. Consider: can any distillations be consolidated into broader synthesis? Are there items retained as insurance that you're now confident enough to release? Apply proportional rigor. Verify each operation improves your workspace.]`
        } else {
            // Phase 1: Normal management — §5.1 canonical text
            return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — MANAGEMENT PHASE. At a natural pause in your current work, review the prunable-tools list and refine your context for the work ahead — immediate task, expected follow-on, session/project goals.\n\nIf you cannot state the work ahead, defer management. If you're mid-task, continue — management is most productive at breakpoints.\n\n- Prune what dilutes signal (build outputs, confirmations, file listings)\n- Distill what informs your decisions into coherent synthesis\n- Compress trajectory-complete ranges into forward-serving synthesis\n- Preserve what you will need\n\nIf everything already serves the work ahead, no management needed.]`
        }
    }

    // Advisory notice (uses thresholdPct for threshold check)
    if (
        advisoryThreshold > 0 &&
        thresholdPct >= advisoryThreshold &&
        !state.contextAwareness.advisoryShown
    ) {
        state.contextAwareness.advisoryShown = true
        const remaining = getRemainingBeforeCompaction(state)
        const remainingStr = remaining !== null ? formatTokenCount(remaining) : formatTokenCount(state.modelContextLimit - state.contextAwareness.lastTokenCount)
        return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — context approaching advisory threshold. Remaining usable capacity: ${remainingStr} tokens. Auto-compaction may occur when usable capacity is exhausted, replacing older content with a lossy representation. Consider whether context allocation serves your current goals.]`
    }

    return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}]`
}

// XML wrappers
export const wrapPrunableTools = (content: string, inManagementCycle: boolean): string => {
    const header = inManagementCycle
        ? `MANAGEMENT PHASE. Review remaining items against the work ahead. Orient to purpose before managing.`
        : `The following tool outputs are in your context. No action is needed unless context management would serve your current work. If you do manage, batch for efficiency.`
    return `<prunable-tools>\n${header}\n${content}\n</prunable-tools>`
}

export const wrapCompressContext = (messageCount: number): string => `<compress-context>
Compress available. Conversation: ${messageCount} messages.
Compress collapses trajectory-complete sequences or exploration phases into summaries.
Use <icm-id> tags as boundaries [startId, endId] with topic and summary.
</compress-context>`

export const wrapCooldownMessage = (_flags: {
    prune: boolean
    distill: boolean
    compress: boolean
}): string => {
    return `<context-info>
Context management was just performed. Return to your primary work and related tasks.
WORK PHASE. Respect phase boundaries.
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

function getItemHint(tool: string, tokenCount?: number): string | null {
    if (tool === "bash" && (tokenCount ?? 0) < 200) return "build/command output"
    if (tool === "glob") return "file listing"
    if (tool === "grep" || tool === "mcp_grep") return "search results"
    if (tool === "read" || tool === "mcp_read") return "file content"
    if (tool === "mcp_session_read") return "session data"
    // Items created by ICM management tools:
    if (tool === "distill") return "prior distillation"
    return null
}

const buildPrunableToolsList = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
): string => {
    const lines: string[] = []
    // Rebuild dense ID mapping fresh each hook call
    const prunableIdMap: string[] = []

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

        if (!state.toolIdList.includes(toolCallId)) {
            logger.warn(`Tool in cache but not in toolIdList - possible stale entry`, {
                toolCallId,
                tool: toolParameterEntry.tool,
            })
            return
        }

        // Assign dense sequential ID (1-indexed for display)
        prunableIdMap.push(toolCallId)
        const denseId = prunableIdMap.length // 1-indexed

        const paramKey = extractParameterKey(toolParameterEntry.tool, toolParameterEntry.parameters)
        const description = paramKey
            ? `${toolParameterEntry.tool}, ${paramKey}`
            : toolParameterEntry.tool
        const tokenSuffix =
            toolParameterEntry.tokenCount !== undefined
                ? ` (~${toolParameterEntry.tokenCount} tokens)`
                : ""
        const hint = getItemHint(toolParameterEntry.tool, toolParameterEntry.tokenCount)
        const hintSuffix = hint ? ` [${hint}]` : ""
        lines.push(`${denseId}: ${description}${tokenSuffix}${hintSuffix}`)
        logger.debug(
            `Prunable tool found - Dense ID: ${denseId}, Tool: ${toolParameterEntry.tool}, Call ID: ${toolCallId}`,
        )
    })

    // Store mapping on state for validation in prune/distill tools
    state.prunableIdMap = prunableIdMap

    if (lines.length === 0) {
        return ""
    }

    return wrapPrunableTools(lines.join("\n"), state.contextAwareness.managementPhaseActive)
}

export const insertPruneToolContext = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void => {
    // === ACTIVATION GATE ===
    // If ICM has not activated, no operational injection of any kind
    if (!state.contextAwareness.activated) {
        return
    }

    const pruneEnabled = config.tools.prune.permission !== "deny"
    const distillEnabled = config.tools.distill.permission !== "deny"
    const compressEnabled = config.tools.compress.permission !== "deny"
    const anyToolEnabled = pruneEnabled || distillEnabled || compressEnabled

    if (!anyToolEnabled && !config.contextAwareness.enabled) {
        return
    }

    // === THRESHOLD-AWARE GATING ===
    // Modes set default thresholds; user overrides always respected.
    // Injection occurs when ANY user-configured threshold is met.
    // "Dormant" behavior emerges from thresholds being unmet, not hard gates.
    const thresholdPct = getThresholdPct(state)
    const thresholds = config.contextAwareness.thresholds

    const shouldInjectCritical =
        thresholds.critical > 0 && state.contextAwareness.criticalActive
    const shouldInjectManagementPhase =
        thresholds.managementPhase > 0 && state.contextAwareness.managementPhaseActive
    const shouldInjectAdvisory =
        thresholds.advisory > 0 && thresholdPct >= thresholds.advisory

    // If no configured thresholds are met, check for management phase or pending cooldown
    if (!shouldInjectCritical && !shouldInjectManagementPhase && !shouldInjectAdvisory) {
        if (!state.contextAwareness.managementPhaseActive && !state.cooldownPending) {
            return // Work phase — no injection
        }
        // managementPhaseActive = true → continue injection below normal thresholds
        // cooldownPending = true → allow cooldown message to fire (one-shot)
    }

    const contentParts: string[] = []

    // Context status always comes first (if available)
    const contextStatus = buildContextStatus(state, config, thresholdPct)
    if (contextStatus) {
        contentParts.push(contextStatus)
        logger.debug("Context status injected", { status: contextStatus })
    }

    // Performance cap advisory (one-shot per trigger, re-arms on compaction)
    if (
        state.contextAwareness.performanceCapTriggered &&
        !state.contextAwareness.performanceCapShown &&
        config.contextAwareness.performanceCap > 0
    ) {
        const count = state.contextAwareness.lastTokenCount ?? 0
        const cap = config.contextAwareness.performanceCap
        if (count >= cap) {
            state.contextAwareness.performanceCapShown = true
            contentParts.push(
                `[performance cap: ${formatTokenCount(count)} tokens reaches ${formatTokenCount(cap)} cap — consider managing context to maintain reasoning quality]`,
            )
        }
    }

    if (anyToolEnabled) {
        if (state.cooldownPending) {
            // Cooldown — one-shot mechanism. Fire cooldown + work phase transition.
            const cycleCount = state.contextAwareness.managementCycleCount
            const exitPct = getThresholdPct(state)
            state.cooldownPending = false
            state.contextAwareness.managementPhaseActive = false
            state.contextAwareness.managementPhaseShown = false // Re-arm for next cycle entry
            state.stepsSinceManagement = 0

            // D3: Post-cycle observability — include cycle number in cooldown
            const postCycleStatus = `Management cycle ${cycleCount} complete.`
            contentParts.push(`${postCycleStatus}\n\n${getCooldownMessage(config)}`)
            logger.info("Management cycle complete", {
                cycleCount,
                exitPct,
            })
        } else {
            const pruneOrDistillEnabled = pruneEnabled || distillEnabled
            const inManagementCycle = state.contextAwareness.managementPhaseActive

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

            // Suppress nudges during active management cycle
            if (!inManagementCycle) {
                // Nudge logic: compress-nudge (token-gated) takes priority over general nudge (count-gated)
                if (shouldInjectCompressNudge(config, state, messages)) {
                    logger.info("Inserting compress nudge - token usage exceeds contextLimit")
                    contentParts.push(renderCompressNudge())
                    state.nudgeCounter = 0
                } else {
                    // General nudge: gated on BOTH tool count AND context utilization.
                    const meetsToolCountThreshold =
                        state.nudgeCounter >= config.tools.settings.nudgeFrequency
                    const nudgeUtilizationGate = config.contextAwareness.enabled
                        ? config.contextAwareness.thresholds.nudge
                        : 50
                    const currentThresholdPct = getThresholdPct(state)
                    const meetsUtilizationThreshold =
                        !config.contextAwareness.enabled ||
                        currentThresholdPct >= nudgeUtilizationGate

                    if (
                        config.tools.settings.nudgeEnabled &&
                        meetsToolCountThreshold &&
                        meetsUtilizationThreshold
                    ) {
                        logger.info("Inserting prune nudge message", {
                            nudgeCounter: state.nudgeCounter,
                            nudgeFrequency: config.tools.settings.nudgeFrequency,
                            thresholdPct: currentThresholdPct,
                        })
                        contentParts.push(getNudgeString(config))
                        state.nudgeCounter = 0
                    }
                }
            }
        }
    }

    if (contentParts.length === 0) {
        return
    }

    // === DEBUG INVARIANT CHECKS ===
    // cooldownPending should always be consumed by the cooldown block above.
    // If it survives, something prevented the cooldown path from executing.
    if (state.cooldownPending) {
        logger.warn(
            "INVARIANT: cooldownPending not consumed by inject pipeline",
            {
                anyToolEnabled,
                cooldownPending: state.cooldownPending,
            },
        )
    }

    const combinedContent = "\n" + contentParts.join("\n")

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

    // User messages get text parts. For all other messages (assistant), always use
    // synthetic tool parts — they work across all models without disrupting behavior.
    // DCP's proven pattern: no model-specific text/tool gating for assistant messages.
    // (Session 30's rejectsTextParts gate caused Anthropic API "tool_use without tool_result"
    // errors because empty modelID fell through to text parts for Claude sessions.)
    if (lastNonIgnoredMessage.info.role === "user") {
        const textPart = createSyntheticTextPart(lastNonIgnoredMessage, combinedContent, `${lastNonIgnoredMessage.info.id}:context`)
        lastNonIgnoredMessage.parts.push(textPart)
    } else {
        const modelID = userInfo.model?.modelID || ""
        const toolPart = createSyntheticToolPart(lastNonIgnoredMessage, combinedContent, modelID, `${lastNonIgnoredMessage.info.id}:context`)
        lastNonIgnoredMessage.parts.push(toolPart)
    }
}
