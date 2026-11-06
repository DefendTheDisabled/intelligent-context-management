/**
 * ICM sweep: v1's selection, valuation and report, used by the native `/icm sweep`
 * (`lib/host/v2/sweep.ts`), which commits through Core. Removes tool outputs since the last user
 * message, or the last N tools.
 *
 * Usage:
 *   /icm sweep        - Remove all tools since the previous user message
 *   /icm sweep 10     - Remove the last 10 tools
 */

import { buildManagementActiveView } from "../messages/target-classification"
import { configuredTool } from "../host/tool-binding"
import { activeManagedCallIds } from "../state/output-authority-candidate-render"
import { prepareSweepCandidateAtBoundary } from "../state/output-authority-sweep-candidate"
import { validateOutputAuthorityCandidateGraph } from "../state/output-authority-candidate-graph"
import { buildRawMessageIndex, classifyOperation } from "../messages/active-representation"
import type { Logger } from "../logger"
import type { SessionState, WithParts, ToolParameterEntry } from "../state"
import type { PluginConfig } from "../config"
import { formatManagedItemsList } from "../ui/utils"
import { calculateToolTokenReductions } from "../token-utils"
import { buildToolIdList, isIcmTurnBoundaryMessage } from "../messages/utils"
import { isMessageOutsideModelView, getLastUserMessage } from "../shared-utils"
import { deriveCurrentCompressionSnapshot } from "../messages/apply-management"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { syncToolCache } from "../state/tool-cache"
import { isStepProtected } from "../state/utils"
import { prepareStatsForPositiveCredit } from "../state/ordinary-counter-epoch"

interface SweepSkippedCounts {
    managed: number
    protectedTool: number
    protectedFile: number
    userMessage: number
    inoperable: number
    unknown: number
    inFlight: number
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
        skipped.inFlight > 0 ? `${skipped.inFlight} in the running step` : "",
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

export function formatSweepMessage(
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
        inFlight: 0,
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

/** The detached candidate both entries build: graph, stats and awareness are copied, so nothing
 * reaches live state before the candidate is durable. */
export function detachSweepState(live: SessionState): SessionState {
    const state = { ...live, outputAuthority: structuredClone(live.outputAuthority),
        stats: { ...live.stats }, contextAwareness: { ...live.contextAwareness } }
    // CP-ctx-053/054 integration: this isolated candidate executes ordinary body arithmetic
    // (`calculateToolTokenReductions` below, in the selected currency since L6b). The registry is
    // deliberately non-enumerable, so the spread above cannot carry it; copy the process capability
    // explicitly, just as the restore projection does. It remains absent from persistence and
    // structural comparisons.
    Object.defineProperty(state, "ordinaryCounters", {
        value: live.ordinaryCounters,
        writable: true,
        configurable: true,
        enumerable: false,
    })
    return state
}

export type SweepSelection =
    | { kind: "report"; message: string; skipped?: SweepSkippedCounts }
    | {
          kind: "selected"
          mode: "since-user" | "last-n"
          newToolIds: string[]
          skipped: SweepSkippedCounts
          compression: ReturnType<typeof deriveCurrentCompressionSnapshot>
          active: ReturnType<typeof buildManagementActiveView>
      }

/** Selection and protection for the native sweep, as v1 selects. A `report`
 * result is v1's own no-target text; nothing is mutated except the detached tool cache. */
export function selectSweepTargets(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    args: string[],
    inFlight?: (callID: string) => boolean,
): SweepSelection {
    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const compressionOmittedMessageIds = compression.view.omittedMessageIds
    const active = buildManagementActiveView(state, messages,
        compression.raw.orderedToolCallIds, undefined, compression)
    syncToolCache(state, config, logger, messages, compressionOmittedMessageIds, active)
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
            logger.info("Sweep command: no user message found")
            return { kind: "report", message: formatNoUserMessage() }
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
        inFlight: 0,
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
        // CP-ctx-074 R-40 (v2 only): Core binds an operator commit to its newest durable row, so a
        // running step's outputs are left out and reported rather than refusing the whole batch.
        if (inFlight?.(id)) {
            skipped.inFlight++
            continue
        }
        const entry = state.toolParameters.get(id)
        if (entry && configuredTool(protectedTools, entry.tool)) {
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
        logger.info("Sweep command: no new tools to sweep", { skipped })
        return {
            kind: "report",
            message: formatSweepMessage(0, 0, mode, [], new Map(), undefined, skipped),
            skipped,
        }
    }
    return { kind: "selected", mode, newToolIds, skipped, compression, active }
}

/** Value and author the selected sweep on the DETACHED candidate: one certified valuation pass,
 * the after-part revisions, v1's graph validation and the positive credit. */
export function creditSweepCandidate(
    state: SessionState,
    messages: WithParts[],
    selection: Extract<SweepSelection, { kind: "selected" }>,
    logger: Logger,
): { tokensSaved: number; toolMetadata: Map<string, ToolParameterEntry> } {
    const { newToolIds, compression, active } = selection
    const compressionOmittedMessageIds = compression.view.omittedMessageIds
    // Count every target in both BODY currencies before any representation/stat mutation.
    // The certified before-view is handed over (CP-ctx-054): one snapshot per invocation, so the
    // valued body is the same population the manageable list and active stats were built from.
    const reductions = calculateToolTokenReductions(
        state,
        messages,
        newToolIds,
        compressionOmittedMessageIds,
        { compression, active },
    )
    const tokensSaved = Object.values(reductions).reduce((sum, value) => sum + value, 0)

    // Add to manage list and record origins
    const originMessageId = getLastUserMessage(messages)?.info.id || ""
    const prepared = prepareSweepCandidateAtBoundary(() => messages, newToolIds)
    if (prepared.status === "refused") throw new Error(`Sweep refused: ${prepared.reason}`)

    // `tokensSaved` is already computed above from the SAME certified before-view, so
    // CP-ctx-054's separate `calculateTokensSaved` call is not repeated here: one valuation pass,
    // and since L6b retired the twin, one currency.
    for (const [id, revision] of prepared.revisions) {
        const stream = state.outputAuthority.outputs.revisions[id]
        if (stream) stream.revisions.push(revision)
        else state.outputAuthority.outputs.revisions[id] = { renderFrom: 0, revisions: [revision] }
    }
    validateOutputAuthorityCandidateGraph(state.outputAuthority, buildRawMessageIndex(messages), { rawMode: "historical" })
    logger.debug("Sweep boundary captured", { boundary: prepared.boundary, lastUserOriginMessageId: originMessageId })
    // Credit the selected path — since L6b there is no sibling count to distinguish it from.
    prepareStatsForPositiveCredit(state, tokensSaved)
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
    return { tokensSaved, toolMetadata }
}
