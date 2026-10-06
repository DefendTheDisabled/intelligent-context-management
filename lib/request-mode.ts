import {
    ensureEnrolledContextAwarenessPolicy,
    resolveEnrolledContextAwarenessPolicy,
    type PluginConfig,
} from "./config"
import { effectiveDelivery, hostSuppliesPolicy } from "./request-context"
import type { ManagementMode, SessionState } from "./state/types"

let warnedRequestOnlyCompact = false

/** A legacy transform must not resolve an ordinary mode earlier than its old hydration path did. */
export function refreshTransformRequestMode(
    state: SessionState,
    config: PluginConfig,
    observed?: { providerID?: string; modelID?: string },
    warn?: (message: string, details?: Record<string, unknown>) => void,
): ManagementMode | undefined {
    const requestedMode =
        state.enrolledContextAwareness?.configuredMode ??
        (state.agentName
            ? resolveEnrolledContextAwarenessPolicy(
                  config.contextAwareness,
                  state.agentName,
                  state.modelId,
              ).configuredMode
            : undefined)
    if (
        state.requestContext.servingModel ||
        hostSuppliesPolicy(state.requestContext) ||
        state.resolvedMode === "compact" ||
        requestedMode === "compact"
    ) {
        return resolveRequestMode(state, config, observed, warn)
    }
    return state.resolvedMode
}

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

/** ICM config-hook default only. Host resolution runs after hooks; explicit values win. */
function ownRecord(parent: Record<string, any>, key: string): Record<string, any> {
    const present = Object.hasOwn(parent, key) ? parent[key] : undefined
    if (present && typeof present === "object" && !Array.isArray(present)) return present
    const value = Object.create(null)
    Object.defineProperty(parent, key, {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
    })
    return value
}

/** ICM config-hook default only. Host resolution runs after hooks; explicit values win. */
export function recommendCompactDelivery(host: Record<string, any>, config: PluginConfig): void {
    const rules = config.contextAwareness.modelModes
    for (const [key, mode] of Object.entries(rules)) {
        const slash = key.indexOf("/")
        if (mode !== "compact" || slash < 1 || slash === key.length - 1) continue
        const providerID = key.slice(0, slash)
        const modelID = key.slice(slash + 1)
        ownRecord(ownRecord(ownRecord(ownRecord(host, "provider"), providerID), "models"), modelID)
    }
    for (const [providerID, provider] of Object.entries(host.provider ?? {})) {
        for (const [modelID, model] of Object.entries((provider as any)?.models ?? {})) {
            const mode = Object.hasOwn(rules, `${providerID}/${modelID}`)
                ? rules[`${providerID}/${modelID}`]
                : Object.hasOwn(rules, modelID)
                  ? rules[modelID]
                  : undefined
            if (mode !== "compact") continue
            const entry = model as Record<string, any>
            const notices = ownRecord(entry, "notices")
            if (!Object.hasOwn(notices, "requestOnly") || notices.requestOnly === undefined)
                notices.requestOnly = "refuse"
        }
    }
}
