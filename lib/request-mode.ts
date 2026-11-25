import {
    ensureEnrolledContextAwarenessPolicy,
    resolveEnrolledContextAwarenessPolicy,
    type PluginConfig,
} from "./config"
import { effectiveDelivery } from "./request-context"
import type { ManagementMode, SessionState } from "./state/types"

let warnedRequestOnlyCompact = false

type Sink = (message: string, details?: Record<string, unknown>) => void

/** This request's own route facts beyond its serving model (CP-ctx-089). */
export interface RequestModeSelection {
    /** The model ID Core sends to the provider: the request's context event `apiModelID`. */
    readonly apiModelId?: string
    /** Debug witness of the mode actually selected, written on first selection and on change. */
    readonly debug?: Sink
}

/** Refresh mode only: numeric policy, queues, protections and accumulation stay intact. */
export function resolveRequestMode(
    state: SessionState,
    config: PluginConfig,
    observed?: { providerID?: string; modelID?: string },
    warn?: Sink,
    selection?: RequestModeSelection,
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
              // The request's own API model ID, never a cached one: the same configured ID can name
              // another backing model, and a skipped preparation leaves the cache a request behind.
              { apiModelId: selection?.apiModelId },
          )
        : enrolled
    const previousMode = state.resolvedMode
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
        // The process's one warning goes to a sink that records it; a caller without one leaves it owed.
        if (!warnedRequestOnlyCompact && warn) {
            warnedRequestOnlyCompact = true
            warn("Compact requires stored delivery; using optimize for request-only delivery", {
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
    if (
        selection?.debug &&
        (mode !== previousMode || preferences.modeSource !== enrolled.modeSource)
    ) {
        selection.debug("Mode selected", {
            mode,
            configuredMode: preferences.configuredMode,
            modeSource: preferences.modeSource,
            servingModel: serving,
            apiModelId: selection.apiModelId ?? null,
        })
    }
    return mode
}
