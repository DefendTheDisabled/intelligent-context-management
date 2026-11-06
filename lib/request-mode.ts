import {
    ensureEnrolledContextAwarenessPolicy,
    resolveEnrolledContextAwarenessPolicy,
    type PluginConfig,
} from "./config"
import { effectiveDelivery } from "./request-context"
import type { ManagementMode, SessionState } from "./state/types"

let warnedRequestOnlyCompact = false

/** Refresh mode only: numeric policy, queues, protections and accumulation stay intact. */
export function resolveRequestMode(
    state: SessionState,
    config: PluginConfig,
    observed?: { providerID?: string; modelID?: string },
    warn?: (message: string, details?: Record<string, unknown>) => void,
): ManagementMode | undefined {
    const enrolled = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        warn ?? (() => {}),
    )
    if (!enrolled) return undefined
    const serving = state.requestContext.servingModel ?? observed
    const preferences = state.requestContext.servingModel
        ? resolveEnrolledContextAwarenessPolicy(
              config.contextAwareness,
              state.agentName!,
              serving?.modelID,
              serving?.providerID,
          )
        : enrolled
    if (
        preferences.configuredMode !== enrolled.configuredMode ||
        preferences.modeSource !== enrolled.modeSource
    ) {
        state.enrolledContextAwareness = Object.freeze({
            ...enrolled,
            configuredMode: preferences.configuredMode,
            modeSource: preferences.modeSource,
        })
    }
    let mode = preferences.configuredMode
    if (mode === "compact" && effectiveDelivery(state.requestContext) !== "refuse") {
        mode = "optimize"
        if (!warnedRequestOnlyCompact) {
            warnedRequestOnlyCompact = true
            warn?.("Compact requires stored delivery; using optimize for request-only delivery", {
                servingModel: serving,
                requestOnly: state.requestContext.requestOnly ?? "unspecified",
            })
        }
    }
    if (mode === "auto" && state.modelContextLimit) {
        mode =
            state.modelContextLimit >= config.contextAwareness.modeAutoThreshold
                ? "optimize"
                : "cyclic"
    }
    state.resolvedMode = mode
    return mode
}
