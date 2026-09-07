import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { countToolTokens } from "../token-utils"
import { isStepProtected, stepChronology } from "./utils"
import { buildManagementActiveView } from "../messages/target-classification"
import type { ActiveRepresentationTable } from "./types"

const MAX_TOOL_CACHE_SIZE = 1000

/**
 * Sync tool parameters from OpenCode's session.messages() API.
 */
export function syncToolCache(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    requestActiveTable?: ActiveRepresentationTable | null,
): void {
    try {
        logger.info("Syncing tool parameters from OpenCode messages")

        // CP-ctx-054 §4.6 — one absolute walk supplies both callback delivery age and this
        // cache's mid-message tool age. `toolOccurrences` preserves the incumbent ordering and
        // `[step-start, tool]` assignment; only the counter's home changed.
        const chronology = stepChronology(state, messages, compressionOmittedMessageIds, {
            includeToolParts: true,
        })
        // null is the transform's admission-only pass. Its renderer owns the final
        // post-queue table and refreshes valuation from that same table below.
        const active = requestActiveTable === null ? null : requestActiveTable ?? buildManagementActiveView(state, messages, chronology.toolOccurrences.map(({ part }) => part.callID))
        for (const { part, step: deliveryStep } of chronology.toolOccurrences) {
            if (!part.callID) continue

            // §13.5.3: Step protection bypassed during reset — recent content must be manageable
            const isProtectedByStep = isStepProtected(state, config, deliveryStep)

            const form = active?.get(part.callID)
            const tokenCount = form && "canonicalPart" in form ? countToolTokens(form.canonicalPart) : undefined
            const existing = state.toolParameters.get(part.callID)
            if (existing) {
                if (active) existing.tokenCount = tokenCount
                continue
            }

            if (isProtectedByStep) {
                continue
            }


            state.toolParameters.set(part.callID, {
                tool: part.tool,
                parameters: part.state?.input ?? {},
                status: part.state.status as ToolStatus | undefined,
                error: part.state.status === "error" ? part.state.error : undefined,
                step: deliveryStep,
                tokenCount,
            })
            logger.info(
                `Cached tool id: ${part.callID} (step ${deliveryStep}${tokenCount !== undefined ? `, ~${tokenCount} tokens` : ""})`,
            )
        }

        logger.info(
            `Synced cache - size: ${state.toolParameters.size}, currentStep: ${state.currentStep}`,
        )
        trimToolParametersCache(state)
    } catch (error) {
        logger.warn("Failed to sync tool parameters from OpenCode", {
            error: error instanceof Error ? error.message : String(error),
        })
    }
}

export function refreshToolCacheValuation(state: SessionState, active: ActiveRepresentationTable): void {
    for (const [callId, entry] of state.toolParameters) {
        const form = active.get(callId)
        entry.tokenCount = form && "canonicalPart" in form ? countToolTokens(form.canonicalPart) : undefined
    }
}

/**
 * Trim the tool parameters cache to prevent unbounded memory growth.
 * Uses FIFO eviction - removes oldest entries first.
 */
export function trimToolParametersCache(state: SessionState): void {
    if (state.toolParameters.size <= MAX_TOOL_CACHE_SIZE) {
        return
    }

    const keysToRemove = Array.from(state.toolParameters.keys()).slice(
        0,
        state.toolParameters.size - MAX_TOOL_CACHE_SIZE,
    )

    for (const key of keysToRemove) {
        state.toolParameters.delete(key)
    }
}
