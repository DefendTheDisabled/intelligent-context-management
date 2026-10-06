/**
 * ICM context-status CLI command handler.
 * Returns the current model-facing context figure and assessment-checkpoint distance.
 *
 * This is a read-only CLI command (NOT a registered tool). It must not move session state,
 * consume status latches, trigger injection, or persist anything.
 */

import { resolveEnrolledContextAwarenessPolicy, type PluginConfig } from "../config"
import type { ManagementMode, SessionState } from "../state"
import { buildPhaseIndicator, formatContextFigure } from "../messages/inject"
import { formatTopologyTokens } from "../messages/topology-surface"
import { getCapacityFigure } from "../state/context-count"
import type { CommandResult } from "./types"

export interface ContextStatusContext {
    state: SessionState
    config: PluginConfig
}

export const CONTEXT_STATUS_DISABLED_MESSAGE =
    "Context status unavailable: context awareness is disabled for this session."
export const NO_USAGE_READING_MESSAGE =
    "No usable token reading is available since OpenCode last started. The conversation itself is unchanged; this implies nothing about how full the context is."
export const UNKNOWN_CONTEXT_LIMIT_MESSAGE =
    "Context usage cannot be reported as a percentage: no context limit is known for this session's model."
export const CHECKPOINT_DISTANCE_UNAVAILABLE_MESSAGE =
    "Next assessment checkpoint: distance unavailable until ICM obtains a measured token total"

/**
 * Shared pure readout classification for both context-status and init-management. This reads only
 * already-established live state; it performs no scan, model lookup, derivation, or state write.
 */
export function formatContextReadout(state: SessionState, config: PluginConfig): string {
    const figure = !config.contextAwareness.enabled
        ? CONTEXT_STATUS_DISABLED_MESSAGE
        : !getCapacityFigure(state)
          ? NO_USAGE_READING_MESSAGE
          : !state.modelContextLimit
            ? UNKNOWN_CONTEXT_LIMIT_MESSAGE
            : formatContextFigure(state, config) || NO_USAGE_READING_MESSAGE
    const phase = buildPhaseIndicator(state, config)
    return phase ? `${phase}\n${figure}` : figure
}

export function hasCheckpointDistanceAuthority(state: SessionState): boolean {
    return state.contextAwareness.lastTokenCount !== null && !state.accumulationNeedsDerive
}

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
    const figure = formatContextReadout(state, config)
    if (!config.contextAwareness.enabled || !figure.includes("\nICM · [context:")) {
        return { success: true, message: figure }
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
        effectiveMode === "compact"
            ? enrolledPolicy.accumulationInterval.compact
            : effectiveMode === "optimize"
              ? enrolledPolicy.accumulationInterval.optimize
              : enrolledPolicy.accumulationInterval.cyclic

    if (accumulationInterval === 0) {
        return {
            success: true,
            message: `${figure}\nNo assessment checkpoint is scheduled for this session.`,
        }
    }

    if (!hasCheckpointDistanceAuthority(state)) {
        return {
            success: true,
            message: `${figure}\n${CHECKPOINT_DISTANCE_UNAVAILABLE_MESSAGE}`,
        }
    }

    const remaining = Math.max(0, accumulationInterval - state.accumulationCounter)
    return {
        success: true,
        message: `${figure}\nNext assessment checkpoint: ~${formatTopologyTokens(remaining)} more tokens of accumulated work`,
    }
}
