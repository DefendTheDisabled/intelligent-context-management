import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { isMessageOutsideModelView } from "../shared-utils"
import { countToolTokens } from "../token-utils"
import { isStepProtected } from "./utils"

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
): void {
    try {
        logger.info("Syncing tool parameters from OpenCode messages")

        // CP-040 §4.4 — the step-protection RULE now lives at one site (`isStepProtected`), so a
        // tool output and an async callback age by the same rule rather than by two rules that
        // happen to agree today. The wiring it replaced (v2 `contextAwareness.stepProtection`
        // vs DCP-compat top-level `stepProtection {enabled, steps}`) moved verbatim.
        //
        // THIS COUNTER IS DELIBERATELY NOT REPLACED by the shared `stepChronology`. They index
        // different things: this one advances mid-message, so a tool part following a
        // `step-start` in the SAME assistant message takes the incremented value, while
        // `stepAtMessage` records the count standing before a message's parts. Substituting it
        // here would shift every tool output's age by one step — a silent behavioral change to
        // an unrelated class. What is shared is the chronology's DEFINITION (non-compacted,
        // `step-start`-keyed) and the protection predicate, not the index assignment.
        let stepCounter = 0

        for (const msg of messages) {
            if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) {
                continue
            }

            const parts = Array.isArray(msg.parts) ? msg.parts : []
            for (const part of parts) {
                if (part.type === "step-start") {
                    stepCounter++
                    continue
                }

                if (part.type !== "tool" || !part.callID) {
                    continue
                }

                // §13.5.3: Step protection bypassed during reset — recent content must be manageable
                const isProtectedByStep = isStepProtected(state, config, stepCounter)

                if (state.toolParameters.has(part.callID)) {
                    continue
                }

                if (isProtectedByStep) {
                    continue
                }

                const allProtectedTools = config.tools.settings.protectedTools
                const isProtectedTool = allProtectedTools.includes(part.tool)
                const tokenCount = isProtectedTool ? undefined : countToolTokens(part)

                state.toolParameters.set(part.callID, {
                    tool: part.tool,
                    parameters: part.state?.input ?? {},
                    status: part.state.status as ToolStatus | undefined,
                    error: part.state.status === "error" ? part.state.error : undefined,
                    step: stepCounter,
                    tokenCount,
                })
                logger.info(
                    `Cached tool id: ${part.callID} (step ${stepCounter}${tokenCount !== undefined ? `, ~${tokenCount} tokens` : ""})`,
                )
            }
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
