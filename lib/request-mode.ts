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
    /** The request's own agent (its context event's `agent`). Mode only: the pinned numeric policy stays. */
    readonly agentName?: string
    /**
     * The request's own context window (its preRender capacity), 0 when that window is unknown. `auto`
     * chooses by it, and an unknown window selects `cyclic`. Omitted only by a caller with no
     * request of its own, which then uses `state.modelContextLimit`. That field is bound by the
     * accounting preparation, which a request can skip until after its mode is chosen, leaving the
     * previous request's window there.
     */
    readonly contextLimit?: number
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
              // The request's own agent where the caller has it: `state.agentName` is bound by the
              // accounting preparation, which a request can skip until after its mode is chosen.
              selection?.agentName ?? state.agentName!,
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
        // One warning attempt per process, made only through a caller-supplied sink; a caller
        // without one leaves it owed. Whether the sink records it is the sink's (a log level).
        if (!warnedRequestOnlyCompact && warn) {
            warnedRequestOnlyCompact = true
            warn("Compact requires stored delivery; using optimize for request-only delivery", {
                servingModel: serving,
                requestOnly: state.requestContext.requestOnly ?? "unspecified",
            })
        }
    }
    const requestWindow = selection?.contextLimit
    const window = requestWindow !== undefined ? requestWindow : state.modelContextLimit
    if (mode === "auto") {
        if (window) mode = window >= config.contextAwareness.modeAutoThreshold ? "optimize" : "cyclic"
        // A request whose own window is unknown runs cyclic, its prompt and its phase policy alike. Left
        // unresolved, `auto` would be resolved again by the phase policy (sync.ts) from the window an
        // earlier request bound.
        else if (requestWindow !== undefined) mode = "cyclic"
    }
    state.resolvedMode = mode
    if (
        selection?.debug &&
        (mode !== previousMode || preferences.modeSource !== enrolled.modeSource)
    ) {
        // Scalars only: the logger drops object fields whose JSON is 50 characters or longer.
        selection.debug("Mode selected", {
            mode,
            configuredMode: preferences.configuredMode,
            modeSource: preferences.modeSource,
            servingModel: serving ? `${serving.providerID ?? ""}/${serving.modelID ?? ""}` : null,
            apiModelId: selection.apiModelId ?? null,
            agent: selection.agentName ?? state.agentName ?? null,
        })
    }
    return mode
}
