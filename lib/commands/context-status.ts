/**
 * ICM context-status CLI command handler.
 * Returns the current model-facing context figure and assessment-checkpoint distance.
 *
 * This is a read-only CLI command (NOT a registered tool). It must not move session state,
 * consume status latches, trigger injection, or persist anything.
 */

import type { PluginConfig } from "../config"
import type { ManagementMode, SessionState } from "../state"
import { formatContextFigure, formatTokenCount } from "../messages/inject"
import type { CommandResult } from "./types"

export interface ContextStatusContext {
    state: SessionState
    config: PluginConfig
}

function getEffectiveMode(state: SessionState, config: PluginConfig): ManagementMode {
    const configuredMode =
        state.enrolledContextAwareness?.configuredMode ??
        (config.contextAwareness.mode === "active" ? "cyclic" : config.contextAwareness.mode)
    const mode = state.resolvedMode ?? configuredMode
    if (mode !== "auto") return mode
    return (state.modelContextLimit ?? 0) >= config.contextAwareness.modeAutoThreshold
        ? "optimize"
        : "cyclic"
}

export function handleContextStatus(ctx: ContextStatusContext): CommandResult {
    const { state, config } = ctx
    const figure = formatContextFigure(state, config)
    if (!figure) {
        return {
            success: true,
            message: "No usage reading recorded yet for this session.",
        }
    }

    const effectiveMode = getEffectiveMode(state, config)
    const accumulationInterval =
        effectiveMode === "optimize"
            ? (state.enrolledContextAwareness?.accumulationInterval.optimize ??
              config.contextAwareness.accumulationInterval.optimize)
            : (state.enrolledContextAwareness?.accumulationInterval.cyclic ??
              config.contextAwareness.accumulationInterval.cyclic)

    if (accumulationInterval === 0) {
        return {
            success: true,
            message: `${figure}\nNo accumulation checkpoint is scheduled for the effective ${effectiveMode} mode.`,
        }
    }

    const remaining = Math.max(0, accumulationInterval - state.accumulationCounter)
    return {
        success: true,
        message: `${figure}\nNext assessment checkpoint: ~${formatTokenCount(remaining)} more tokens of accumulated work`,
    }
}
