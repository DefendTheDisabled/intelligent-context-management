/**
 * ICM Sweep command handler.
 * Removes tool outputs since the last user message, or the last N tools.
 *
 * Usage:
 *   /icm sweep        - Remove all tools since the previous user message
 *   /icm sweep 10     - Remove the last 10 tools
 */

import { buildManagementActiveView } from "../messages/target-classification"
import { activeManagedCallIds } from "../state/output-authority-candidate-render"
import { prepareSweepCandidateAtBoundary } from "../state/output-authority-sweep-candidate"
import { validateOutputAuthorityCandidateGraph } from "../state/output-authority-candidate-graph"
import { buildRawMessageIndex, classifyOperation } from "../messages/active-representation"
import type { Logger } from "../logger"
import type { SessionState, WithParts, ToolParameterEntry } from "../state"
import type { PluginConfig } from "../config"
import { sendIgnoredMessage } from "../ui/notification"
import { formatManagedItemsList } from "../ui/utils"
import { getCurrentParams, calculateTokensSaved } from "../token-utils"
import { buildToolIdList, isIcmTurnBoundaryMessage } from "../messages/utils"
import { markPersistPending, saveSessionState } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { isMessageOutsideModelView, getLastUserMessage, getDisplayCeiling } from "../shared-utils"
import { deriveCurrentCompressionSnapshot } from "../messages/apply-management"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { syncToolCache } from "../state/tool-cache"
import { isStepProtected } from "../state/utils"

export interface SweepCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
    workingDirectory: string
}

interface SweepSkippedCounts {
    managed: number
    protectedTool: number
    protectedFile: number
    userMessage: number
    inoperable: number
    unknown: number
}

// CP-040 §4.1 — sweep's own turn boundary, routed to the explicit predicate rather than to a
// negated visibility test. This is a LOCAL selector: it does not go through
// `getLastUserMessage`, so routing it reaches none of the current-turn protection guards
// (`promote.ts` C-2, `compress.ts` C-4) that share the module-level selector. Sweep's targets
// stay tool-only; only the boundary it scans back from changes.
function findLastUserMessageIndex(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (isIcmTurnBoundaryMessage(msg)) {
            return i
        }
    }

    return -1
}

function collectToolIdsAfterIndex(
    state: SessionState,
    messages: WithParts[],
    afterIndex: number,
    compressionOmittedMessageIds: ReadonlySet<string>,
): string[] {
    const toolIds: string[] = []

    for (let i = afterIndex + 1; i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }

    return toolIds
}

function formatNoUserMessage(): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      ICM Sweep                            │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Nothing swept: no user message found.")

    return lines.join("\n")
}

function appendSkippedSummary(lines: string[], skipped: SweepSkippedCounts): void {
    const skippedParts = [
        skipped.managed > 0 ? `${skipped.managed} already managed` : "",
        skipped.protectedTool > 0 ? `${skipped.protectedTool} protected tool(s)` : "",
        skipped.protectedFile > 0 ? `${skipped.protectedFile} protected file path(s)` : "",
        skipped.userMessage > 0 ? `${skipped.userMessage} in user message(s)` : "",
        skipped.inoperable > 0 ? `${skipped.inoperable} inoperable` : "",
        skipped.unknown > 0 ? `${skipped.unknown} unknown (recent or uncached)` : "",
    ].filter((part) => part !== "")
    if (skippedParts.length > 0) {
        lines.push(`(skipped: ${skippedParts.join(", ")})`)
    }
    if (skipped.unknown > 0) {
        lines.push(
            "Unknown outputs are skipped rather than swept: their metadata is not cached yet (within step protection) or was evicted, so their protection could not be checked.",
        )
    }
    if (skipped.inoperable > 0) {
        lines.push("Inoperable outputs have no manageable body or are not terminal; sweep leaves them unchanged.")
    }
}

function formatSweepMessage(
    toolCount: number,
    tokensSaved: number,
    mode: "since-user" | "last-n",
    toolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
    skipped: SweepSkippedCounts = {
        managed: 0,
        protectedTool: 0,
        protectedFile: 0,
        userMessage: 0,
        inoperable: 0,
        unknown: 0,
    },
): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      ICM Sweep                            │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")

    if (toolCount === 0) {
        if (mode === "since-user") {
            lines.push("No tools found since the previous user message.")
        } else {
            lines.push(`No tools found to sweep.`)
        }
    } else {
        if (mode === "since-user") {
            lines.push(`Swept ${toolCount} tool(s) since the previous user message.`)
        } else {
            lines.push(`Swept the last ${toolCount} tool(s).`)
        }
        lines.push(`Tokens managed: ~${tokensSaved.toLocaleString()}`)
    }

    appendSkippedSummary(lines, skipped)

    if (toolCount > 0) {
        lines.push("")
        const itemLines = formatManagedItemsList(toolIds, toolMetadata, workingDirectory)
        lines.push(...itemLines)
    }

    return lines.join("\n")
}

export async function handleSweepCommand(ctx: SweepCommandContext): Promise<void> {
    const { client, config, logger, sessionId, args, workingDirectory } = ctx
    const response = await client.session.messages({ path: { id: sessionId } })
    const messages: WithParts[] = response.data
    if (!Array.isArray(messages)) throw new Error("Sweep refused: fresh raw messages unavailable")
    const state = { ...ctx.state, outputAuthority: structuredClone(ctx.state.outputAuthority),
        stats: { ...ctx.state.stats }, contextAwareness: { ...ctx.state.contextAwareness } }

    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const compressionOmittedMessageIds = compression.view.omittedMessageIds
    const active = buildManagementActiveView(state, messages,
        compression.raw.orderedToolCallIds, undefined, compression)
    syncToolCache(state, config, logger, messages, compressionOmittedMessageIds, active)
    const params = getCurrentParams(state, messages, logger)
    const protectedTools = config.commands.protectedTools

    // Parse optional numeric argument
    const numArg = args[0] ? parseInt(args[0], 10) : null
    const isLastNMode = numArg !== null && !isNaN(numArg) && numArg > 0

    let toolIdsToSweep: string[]
    let mode: "since-user" | "last-n"

    if (isLastNMode) {
        // Mode: Sweep last N tools
        mode = "last-n"
        const allToolIds = buildToolIdList(state, messages, logger, compressionOmittedMessageIds)
        const startIndex = Math.max(0, allToolIds.length - numArg!)
        toolIdsToSweep = allToolIds.slice(startIndex)
        logger.info(`Sweep command: last ${numArg} mode, found ${toolIdsToSweep.length} tools`)
    } else {
        // Mode: Sweep since last user message
        mode = "since-user"
        const lastUserMsgIndex = findLastUserMessageIndex(messages)

        if (lastUserMsgIndex === -1) {
            // No user message found - show message and return
            const message = formatNoUserMessage()
            await sendIgnoredMessage(client, sessionId, message, params, logger)
            logger.info("Sweep command: no user message found")
            return
        } else {
            toolIdsToSweep = collectToolIdsAfterIndex(
                state,
                messages,
                lastUserMsgIndex,
                compressionOmittedMessageIds,
            )
            logger.info(
                `Sweep command: found last user at index ${lastUserMsgIndex}, sweeping ${toolIdsToSweep.length} tools`,
            )
        }
    }

    const userMessageToolIds = new Set<string>()
    if (config.protectedUserMessages) {
        for (const message of messages) {
            if (message.info.role !== "user") continue
            const parts = Array.isArray(message.parts) ? message.parts : []
            for (const part of parts) {
                if (part.type === "tool" && part.callID) userMessageToolIds.add(part.callID)
            }
        }
    }

    const skipped: SweepSkippedCounts = {
        managed: 0,
        protectedTool: 0,
        protectedFile: 0,
        userMessage: 0,
        inoperable: 0,
        unknown: 0,
    }
    const newToolIds: string[] = []
    const managed = activeManagedCallIds(active)
    // Supplying currentStep asks the shared predicate only whether the governing hold is active
    // (including reset lift); cache admission already decided each occurrence's chronology.
    const missingMetadataNeedsFailClosed =
        protectedTools.length > 0 ||
        config.protectedFilePatterns.length > 0 ||
        isStepProtected(state, config, state.currentStep)

    // Classify each candidate exactly once. Cache admission carries the governing step-hold
    // decision: a recent output has no entry until the hold expires (or reset lifts it).
    for (const id of toolIdsToSweep) {
        if (managed.has(id)) {
            skipped.managed++
            continue
        }
        const entry = state.toolParameters.get(id)
        if (entry && protectedTools.includes(entry.tool)) {
            logger.debug(`Sweep: skipping protected tool ${entry.tool} (${id})`)
            skipped.protectedTool++
            continue
        }
        const filePaths = entry ? getFilePathsFromParameters(entry.tool, entry.parameters) : []
        if (entry && isProtected(filePaths, config.protectedFilePatterns)) {
            logger.debug(`Sweep: skipping protected file path(s) ${filePaths.join(", ")} (${id})`)
            skipped.protectedFile++
            continue
        }
        if (userMessageToolIds.has(id)) {
            logger.debug(`Sweep: skipping tool output in user message (${id})`)
            skipped.userMessage++
            continue
        }
        const form = active.get(id)
        if (form && classifyOperation(form, "prune").kind === "reject") {
            skipped.inoperable++
            continue
        }
        if (!form || (!entry && missingMetadataNeedsFailClosed)) {
            logger.debug(`Sweep: skipping output with unknown metadata (${id})`)
            skipped.unknown++
            continue
        }
        newToolIds.push(id)
    }

    if (newToolIds.length === 0) {
        const message = formatSweepMessage(0, 0, mode, [], new Map(), workingDirectory, skipped)
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        logger.info("Sweep command: no new tools to sweep", { skipped })
        return
    }

    // Add to manage list and record origins
    const originMessageId = getLastUserMessage(messages)?.info.id || ""
    const prepared = prepareSweepCandidateAtBoundary(() => messages, newToolIds)
    if (prepared.status === "refused") throw new Error(`Sweep refused: ${prepared.reason}`)

    // Calculate tokens managed
    const tokensSaved = calculateTokensSaved(
        state,
        messages,
        newToolIds,
        compressionOmittedMessageIds,
        { compression, active },
    )
    for (const [id, revision] of prepared.revisions) {
        const stream = state.outputAuthority.outputs.revisions[id]
        if (stream) stream.revisions.push(revision)
        else state.outputAuthority.outputs.revisions[id] = { renderFrom: 0, revisions: [revision] }
    }
    validateOutputAuthorityCandidateGraph(state.outputAuthority, buildRawMessageIndex(messages), { rawMode: "historical" })
    logger.debug("Sweep boundary captured", { boundary: prepared.boundary, lastUserOriginMessageId: originMessageId })
    state.stats.manageTokenCounter += tokensSaved
    state.stats.totalManageTokens += state.stats.manageTokenCounter
    state.stats.manageTokenCounter = 0

    // Collect metadata for logging
    const toolMetadata: Map<string, ToolParameterEntry> = new Map()
    for (const id of newToolIds) {
        const entry = state.toolParameters.get(id)
        if (entry) {
            toolMetadata.set(id, entry)
        }
    }

    // Arm the sticky post-management baseline (CP-ICM-sticky-baseline-accounting). Sweep is a
    // separate handler that writes no post-op estimate today, so it self-arms via the same
    // helper (the shared tool path does NOT cover it). The existing save below already sits
    // after this block → atomic (§2.5/§2.6). Display ceiling (limit.input || contextLimit)
    // matches updateContextUsage and the three tool sites — NOT raw contextLimit — so the
    // post-management % cannot flip denominators vs a clean step.
    const lastTokens = state.contextAwareness.lastTokenCount
    const ctxLimit = state.modelContextLimit
    if (lastTokens !== null && ctxLimit && ctxLimit > 0) {
        const approxNewTokens = Math.max(0, lastTokens - tokensSaved)
        const approxNewPct = Math.round((approxNewTokens / getDisplayCeiling(state)) * 100)
        armPostManagementBaseline(state, messages, approxNewTokens, approxNewPct)
    }

    // Persist state. Awaited + checked (CP-038 §2.14 / DD-61 `required` half): sweep is a
    // durable-candidate class mutation, and `saveSessionState` never rejects, so the former
    // `.catch()` was dead code that let a failed write diverge from disk permanently.
    if (!(await saveSessionState(state, logger, messages))) {
        logger.error("Failed to persist state after sweep", { sessionId: state.sessionId })
        throw new Error("Sweep candidate could not be persisted; nothing applied")
    }
    Object.assign(ctx.state, state)

    const message = formatSweepMessage(
        newToolIds.length,
        tokensSaved,
        mode,
        newToolIds,
        toolMetadata,
        workingDirectory,
        skipped,
    )
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Sweep command completed", {
        toolsSwept: newToolIds.length,
        tokensSaved,
        skipped,
        mode,
        tools: Array.from(toolMetadata.entries()).map(([id, entry]) => ({
            id,
            tool: entry.tool,
        })),
    })
}
