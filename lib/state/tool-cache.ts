import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { isMessageCompacted } from "../shared-utils"
import { countToolTokens } from "../strategies/utils"

const MAX_TOOL_CACHE_SIZE = 1000

/**
 * Sync tool parameters from OpenCode's session.messages() API.
 */
export function syncToolCache(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void {
    try {
        logger.info("Syncing tool parameters from OpenCode messages")

        let stepCounter = 0

        // Step protection wiring (§6.6):
        // v2 (contextAwareness enabled): contextAwareness.stepProtection controls step count (0 = disabled)
        // DCP compat (contextAwareness disabled): top-level stepProtection { enabled, steps }
        const stepProtectionSteps = config.contextAwareness.enabled
            ? config.contextAwareness.stepProtection
            : config.stepProtection.steps
        const stepProtectionEnabled = config.contextAwareness.enabled
            ? config.contextAwareness.stepProtection > 0
            : config.stepProtection.enabled

        for (const msg of messages) {
            if (isMessageCompacted(state, msg)) {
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
                const isProtectedByStep =
                    !state.resetActive &&
                    stepProtectionEnabled &&
                    stepProtectionSteps > 0 &&
                    state.currentStep - stepCounter < stepProtectionSteps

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
