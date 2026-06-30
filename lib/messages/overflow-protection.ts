import type { PluginConfig } from "../config"
import type {
    OverflowOutcome,
    OverflowRecoveryTier,
    OverflowWithheldEntry,
    SessionState,
    WithParts,
} from "../state"
import type { Logger } from "../logger"
import { getDisplayCeiling, isMessageCompacted } from "../shared-utils"
import { countTokens, estimateTokensBatch, extractToolContent } from "../token-utils"
import { markPersistPending } from "../state/persistence"

const TOOL_RESULT_OVERHEAD = 65
const PER_MESSAGE_OVERHEAD = 4
const FUTURE_ICM_INJECTION_BUDGET = 3_000
const MESSAGE_ID_TAG_BUDGET = 10
const DEFAULT_OVERFLOW_PROTECTION_CONFIG: PluginConfig["contextAwareness"]["overflowProtection"] = {
    enabled: true,
    minHeadroomTokens: 12000,
    minWithholdTokens: 8000,
    maxWithheldOutputs: 8,
    reRunSafeTools: ["read", "grep", "glob", "list"],
    excludedTools: ["task"],
}

interface OverflowCandidate {
    part: any
    callID: string
    tool: string
    tier: OverflowRecoveryTier
    outputTokens: number
    noticeTokens: number
    netSaved: number
}

interface ProjectionComponents {
    baseTokens: number
    postReadingGrowth: number
    providerToolOverhead: number
    futureIcmInjection: number
    messageIdTags: number
}

export interface OverflowProtectionResult {
    triggered: boolean
    withheldCount: number
    projectedBefore: number
    projectedAfter: number
    deliveryTarget: number
    effectiveBoundary: number
    outcome?: OverflowOutcome
}

const getOverflowConfig = (config: PluginConfig) =>
    config.contextAwareness.overflowProtection ?? DEFAULT_OVERFLOW_PROTECTION_CONFIG

const formatTokenCount = (tokens: number): string => {
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
    return `${tokens}`
}

const getEffectiveBoundary = (state: SessionState): number | null => {
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    if (!usable || usable <= 0) return null
    const inputLimit = state.modelInputLimit && state.modelInputLimit > 0 ? state.modelInputLimit : Infinity
    return Math.min(usable, inputLimit)
}

export function buildOverflowReplacementNotice(
    callID: string,
    entry: OverflowWithheldEntry,
): string {
    const withheld = `~${formatTokenCount(entry.estimatedTokens)}`
    if (entry.tier === "rerun-safe") {
        return `[ICM removed this tool output — including it would have made the request too large to send]
The call ran and its full output is saved in your harness's session storage.
Tool: ${entry.tool} · Call ID: ${callID} · Withheld: ${withheld} tokens
To get it back, run the same call again once there is room — a file read or search returns the same result. You can also run it for just the part you need (a smaller line range, a narrower search), or keep working without it.`
    }
    return `[ICM removed this tool output — including it would have made the request too large to send]
The command ran and its full output is saved in your harness's session storage.
Tool: ${entry.tool} · Call ID: ${callID} · Withheld: ${withheld} tokens
To get it back, run the command again once there is room — but read the command first (shown above): unlike a file read, running it again may return a different result or change something. Or read its saved output from your harness's session storage, or keep working without it.`
}

export function buildOverflowDirectiveText(state: SessionState): string {
    const lines: string[] = []
    let total = 0
    const usableCapacity = state.contextAwareness.usableCapacity ?? state.modelContextLimit ?? 0
    const veryLargeThreshold = usableCapacity > 0 ? usableCapacity * 0.5 : Infinity
    const veryLargeLines: string[] = []
    for (const callID of state.overflowWithheldCallIds) {
        const entry = state.overflowWithheldOutputs.get(callID)
        if (!entry) continue
        total += entry.estimatedTokens
        lines.push(`· ${entry.tool} (call ${callID}) ~${formatTokenCount(entry.estimatedTokens)}`)
        if (entry.estimatedTokens > veryLargeThreshold) {
            veryLargeLines.push(
                `${entry.tool} (call ${callID}) is very large (~${formatTokenCount(entry.estimatedTokens)}, over half your context) — bring back only the part you need rather than the whole output.`,
            )
        }
    }
    if (lines.length > 0) {
        lines.push(`Total withheld: ~${formatTokenCount(total)}`)
        lines.push(...veryLargeLines)
        const projection = state.lastOverflowProjection
        if (
            projection?.withholdingCapped &&
            projection.eligibleCount > projection.withheldCount
        ) {
            lines.push(
                `${projection.withheldCount} of ${projection.eligibleCount} burst outputs withheld; the remainder are still present and may keep the request near the limit.`,
            )
        }
    } else {
        lines.push("· Output details unavailable in ICM metadata; check the in-place notices.")
    }

    const headroom = state.lastOverflowProjection
        ? Math.max(0, state.lastOverflowProjection.headroomAfter)
        : 0
    return `OVERFLOW-THRESHOLD. A burst of tool output would have made your next request too large to send — enough to trigger a native compaction or exceed the model's input limit. ICM withheld the output(s) below so the request could go through; each call ran and its output is saved in your harness's session storage:

${lines.join("\n")}

Your next request is now ~${formatTokenCount(headroom)} under the limit. What to do with the withheld output(s) is your call:
• To bring one back: running a file read or search again returns the same output; for a command, read it first (shown in its tool call), since running it again may return a different result or change something. A large output may not fit until you free room (extract-distill, compress, or prune) — how much to free, and whether to leave yourself room to keep working, is your judgment.
• Or keep working without it.

Management tools are licensed and the eligible items are shown.`
}

export function applyOverflowProtection(
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
): OverflowProtectionResult {
    state.overflowEventThisStep = false
    reapplyWithheldNotices(state, messages)

    const cfg = getOverflowConfig(config)
    const effectiveBoundary = getEffectiveBoundary(state)
    const baseTokens = state.contextAwareness.lastTokenCount
    if (!cfg.enabled || effectiveBoundary === null || baseTokens === null) {
        return emptyResult(baseTokens ?? 0, effectiveBoundary ?? 0)
    }

    const deliveryTarget = Math.max(0, effectiveBoundary - cfg.minHeadroomTokens)
    const projection = estimateCurrentProjection(state, messages, baseTokens)
    const projectedBefore =
        projection.baseTokens +
        projection.postReadingGrowth +
        projection.providerToolOverhead +
        projection.futureIcmInjection +
        projection.messageIdTags

    logger.debug("Overflow projection", {
        projected: projectedBefore,
        target: deliveryTarget,
        boundary: effectiveBoundary,
        components: projection,
    })

    if (projectedBefore <= deliveryTarget) {
        return {
            triggered: false,
            withheldCount: 0,
            projectedBefore,
            projectedAfter: projectedBefore,
            deliveryTarget,
            effectiveBoundary,
        }
    }

    const candidates = collectCandidates(state, config, messages)
    const selected = selectCandidates(candidates, projectedBefore - deliveryTarget, cfg)
    if (selected.length === 0) {
        logger.warn("Overflow projection exceeded target but no withholdable outputs were available", {
            projected: projectedBefore,
            target: deliveryTarget,
            boundary: effectiveBoundary,
            candidates: candidates.length,
        })
        return {
            triggered: true,
            withheldCount: 0,
            projectedBefore,
            projectedAfter: projectedBefore,
            deliveryTarget,
            effectiveBoundary,
            outcome: projectedBefore < effectiveBoundary ? "partial-success" : "prevention-failed",
        }
    }

    let netSaved = 0
    let withheldTokens = 0
    for (const c of selected) {
        const entry: OverflowWithheldEntry = {
            tool: c.tool,
            tier: c.tier,
            estimatedTokens: c.outputTokens,
        }
        c.part.state.output = buildOverflowReplacementNotice(c.callID, entry)
        state.overflowWithheldCallIds.add(c.callID)
        state.overflowWithheldOutputs.set(c.callID, entry)
        netSaved += c.netSaved
        withheldTokens += c.outputTokens
        logger.info("Overflow withholding applied", {
            callID: c.callID,
            tool: c.tool,
            tier: c.tier,
            est: c.outputTokens,
            netSaved: c.netSaved,
        })
    }

    const projectedAfter = Math.max(0, projectedBefore - netSaved)
    const withholdingCapped =
        selected.length >= cfg.maxWithheldOutputs &&
        candidates.length > selected.length &&
        projectedAfter > deliveryTarget
    const outcome: OverflowOutcome =
        projectedAfter <= deliveryTarget
            ? "full-success"
            : projectedAfter < effectiveBoundary
              ? "partial-success"
              : "prevention-failed"
    state.lastOverflowProjection = {
        projectedTokens: projectedAfter,
        deliveryTarget,
        effectiveBoundary,
        withheldTokens,
        withheldCount: selected.length,
        eligibleCount: candidates.length,
        withholdingCapped,
        headroomAfter: effectiveBoundary - projectedAfter,
        outcome,
    }
    state.overflowEventThisStep = true
    // Intentional transient for this step's downstream injection: updateContextUsage
    // self-corrects next step from the genuine post-withholding API reading (no sticky baseline).
    state.contextAwareness.lastTokenCount = projectedAfter
    state.contextAwareness.lastUsagePct = Math.round((projectedAfter / getDisplayCeiling(state)) * 100)
    if (config.contextAwareness.thresholds.critical > 0) {
        const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit ?? effectiveBoundary
        state.contextAwareness.criticalActive =
            Math.round((projectedAfter / usable) * 100) >= config.contextAwareness.thresholds.critical
    }
    markPersistPending(state, "overflow-withholding")

    if (!state.contextAwareness.managementPhaseActive) {
        enterOverflowPhase(state, projectedAfter, logger)
    }

    return {
        triggered: true,
        withheldCount: selected.length,
        projectedBefore,
        projectedAfter,
        deliveryTarget,
        effectiveBoundary,
        outcome,
    }
}

function emptyResult(baseTokens: number, boundary: number): OverflowProtectionResult {
    return {
        triggered: false,
        withheldCount: 0,
        projectedBefore: baseTokens,
        projectedAfter: baseTokens,
        deliveryTarget: boundary,
        effectiveBoundary: boundary,
    }
}

function enterOverflowPhase(state: SessionState, projectedAfter: number, logger: Logger): void {
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        logger.info("Assessment closed — overflow threshold override")
    }
    state.assessmentCompletePending = false
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseEntryThisStep = true
    state.managementEntryTokenCount = projectedAfter
    state.phaseReason = "overflow"
    state.accumulationCounter = 0
    state.accumulationAnchor = projectedAfter
    state.initManagementUsedThisEpoch = false
    logger.info("Overflow phase entered", {
        projectedTokens: projectedAfter,
        cycleCount: state.contextAwareness.managementCycleCount,
        phaseReason: "overflow",
    })
}

function reapplyWithheldNotices(state: SessionState, messages: WithParts[]): void {
    if (state.overflowWithheldOutputs.size === 0) return
    const seen = new Set<string>()
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) continue
        for (const part of msg.parts ?? []) {
            const p = part as any
            if (p.type !== "tool" || p.state?.status !== "completed" || !p.callID) continue
            seen.add(p.callID)
            if (state.manage.toolIds.has(p.callID) || state.extractDistillReplacements.has(p.callID)) {
                state.overflowWithheldCallIds.delete(p.callID)
                state.overflowWithheldOutputs.delete(p.callID)
                markPersistPending(state, "overflow-withholding-cleared")
                continue
            }
            const entry = state.overflowWithheldOutputs.get(p.callID)
            if (!entry) continue
            p.state.output = buildOverflowReplacementNotice(p.callID, entry)
        }
    }
    for (const callID of state.overflowWithheldCallIds) {
        if (seen.has(callID)) continue
        state.overflowWithheldCallIds.delete(callID)
        state.overflowWithheldOutputs.delete(callID)
        markPersistPending(state, "overflow-withholding-cleared")
    }
}

function estimateCurrentProjection(
    state: SessionState,
    messages: WithParts[],
    baseTokens: number,
): ProjectionComponents {
    const anchorIdx = findLastTokenizedAssistantIndex(messages)
    const { tokens: postReadingGrowth, toolCount } = estimatePostReadingGrowthForOverflow(
        state,
        messages,
        anchorIdx,
    )
    const messageIdTags = estimateMessageIdTagBudget(state, messages)
    return {
        baseTokens,
        postReadingGrowth,
        providerToolOverhead: toolCount * TOOL_RESULT_OVERHEAD,
        futureIcmInjection: FUTURE_ICM_INJECTION_BUDGET,
        messageIdTags,
    }
}

function findLastTokenizedAssistantIndex(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        const info = msg.info as any
        if (msg.info.role === "assistant" && info.tokens?.output != null && info.tokens.output > 0) {
            return i
        }
    }
    return -1
}

function estimatePostReadingGrowthForOverflow(
    state: SessionState,
    messages: WithParts[],
    anchorIdx: number,
): { tokens: number; toolCount: number } {
    const contents: string[] = []
    let messageCount = 0
    let toolCount = 0
    for (let i = Math.max(0, anchorIdx); i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageCompacted(state, msg)) continue
        const includeAllParts = anchorIdx === -1 || i > anchorIdx
        let countedThisMessage = false
        for (const part of msg.parts ?? []) {
            const p = part as any
            if (p.type === "step-start" || p.type === "step-finish") continue
            if (p.type === "tool") {
                contents.push(...extractToolContent(p))
                toolCount++
                countedThisMessage = true
                continue
            }
            if (!includeAllParts) continue
            if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
                contents.push(p.text)
                countedThisMessage = true
                continue
            }
            try {
                contents.push(JSON.stringify(p))
                countedThisMessage = true
            } catch {
                // Ignore non-serializable plugin metadata. Tool outputs dominate overflow cases.
            }
        }
        if (countedThisMessage) messageCount++
    }
    return { tokens: estimateTokensBatch(contents) + messageCount * PER_MESSAGE_OVERHEAD, toolCount }
}

function estimateMessageIdTagBudget(state: SessionState, messages: WithParts[]): number {
    let count = 0
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) continue
        if (msg.info.role === "user" && (msg.parts ?? []).every((p: any) => p.synthetic || p.ignored)) {
            continue
        }
        count++
    }
    return count * MESSAGE_ID_TAG_BUDGET
}

function collectCandidates(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
): OverflowCandidate[] {
    const out: OverflowCandidate[] = []
    const overflowConfig = getOverflowConfig(config)
    const excluded = new Set(overflowConfig.excludedTools)
    const anchorIdx = findLastTokenizedAssistantIndex(messages)
    for (let i = Math.max(0, anchorIdx); i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageCompacted(state, msg)) continue
        for (const part of msg.parts ?? []) {
            const p = part as any
            if (p.type !== "tool" || !p.callID || !p.tool) continue
            if (p.state?.status !== "completed" || typeof p.state.output !== "string") continue
            if (state.overflowWithheldCallIds.has(p.callID)) continue
            if (state.manage.toolIds.has(p.callID) || state.extractDistillReplacements.has(p.callID)) continue
            if (excluded.has(p.tool) || hasAttachmentOutput(p)) continue
            const outputTokens = countTokens(p.state.output)
            const tier: OverflowRecoveryTier = overflowConfig.reRunSafeTools.includes(p.tool)
                ? "rerun-safe"
                : "caution"
            const noticeTokens = countTokens(
                buildOverflowReplacementNotice(p.callID, {
                    tool: p.tool,
                    tier,
                    estimatedTokens: outputTokens,
                }),
            )
            const netSaved = Math.max(0, outputTokens - noticeTokens)
            if (netSaved <= 0) continue
            out.push({
                part: p,
                callID: p.callID,
                tool: p.tool,
                tier,
                outputTokens,
                noticeTokens,
                netSaved,
            })
        }
    }
    return out.sort((a, b) => b.netSaved - a.netSaved)
}

function hasAttachmentOutput(part: any): boolean {
    const attachments = part.state?.attachments
    return Array.isArray(attachments) && attachments.length > 0
}

function selectCandidates(
    candidates: OverflowCandidate[],
    neededTokens: number,
    cfg: PluginConfig["contextAwareness"]["overflowProtection"],
): OverflowCandidate[] {
    const max = cfg.maxWithheldOutputs
    if (max <= 0) return []
    const large = candidates.filter((c) => c.outputTokens >= cfg.minWithholdTokens)
    const largeSavings = large.reduce((sum, c) => sum + c.netSaved, 0)
    const pool = largeSavings >= neededTokens ? large : candidates
    const selected: OverflowCandidate[] = []
    let saved = 0
    for (const c of pool) {
        if (selected.length >= max) break
        selected.push(c)
        saved += c.netSaved
        if (saved >= neededTokens) break
    }
    return selected
}
