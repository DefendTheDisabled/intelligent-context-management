/**
 * ICM context-status CLI command handler.
 * Returns the current model-facing context figure and assessment-checkpoint distance.
 *
 * This is a read-only CLI command (NOT a registered tool). It must not move session state,
 * consume status latches, trigger injection, or persist anything.
 */

import { resolveEnrolledContextAwarenessPolicy, type PluginConfig } from "../config"
import type { ManagementMode, SessionState } from "../state"
import { formatContextFigure, formatTokenCount } from "../messages/inject"
import type { CommandResult } from "./types"

export interface ContextStatusContext {
    state: SessionState
    config: PluginConfig
}

export const CONTEXT_STATUS_DISABLED_MESSAGE =
    "Context status unavailable: context awareness is disabled for this session."
export const NO_USAGE_READING_MESSAGE = "No usage reading recorded yet for this session."

function getEffectiveMode(
    state: SessionState,
    config: PluginConfig,
    configuredMode: ManagementMode,
): ManagementMode {
    const mode = state.resolvedMode ?? configuredMode
    if (mode !== "auto") return mode
    return (state.modelContextLimit ?? 0) >= config.contextAwareness.modeAutoThreshold
        ? "optimize"
        : "cyclic"
}

export function handleContextStatus(ctx: ContextStatusContext): CommandResult {
    const { state, config } = ctx
    if (!config.contextAwareness.enabled) {
        return { success: true, message: CONTEXT_STATUS_DISABLED_MESSAGE }
    }

    const figure = formatContextFigure(state, config)
    if (!figure) {
        return { success: true, message: NO_USAGE_READING_MESSAGE }
    }

    const enrolledPolicy =
        state.enrolledContextAwareness ??
        (state.agentName
            ? resolveEnrolledContextAwarenessPolicy(
                  config.contextAwareness,
                  state.agentName,
                  state.modelId,
              )
            : undefined)
    if (!enrolledPolicy) {
        return { success: true, message: figure }
    }

    const effectiveMode = getEffectiveMode(state, config, enrolledPolicy.configuredMode)
    const accumulationInterval =
        effectiveMode === "optimize"
            ? enrolledPolicy.accumulationInterval.optimize
            : enrolledPolicy.accumulationInterval.cyclic

    if (accumulationInterval === 0) {
        return {
            success: true,
            message: `${figure}\nNo assessment checkpoint is scheduled for this session.`,
        }
    }

    const remaining = Math.max(0, accumulationInterval - state.accumulationCounter)
    return {
        success: true,
        message: `${figure}\nNext assessment checkpoint: ~${formatTokenCount(remaining)} more tokens of accumulated work`,
    }
}
