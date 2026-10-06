import type { EnrolledContextAwarenessPolicy, SessionState } from "./state/types"

export type CompactThreshold =
    | { readonly percent: number; readonly reserveTokens?: never }
    | { readonly reserveTokens: number; readonly percent?: never }

/** An exact, unrounded boundary; reserve form is never converted into a percentage. */
export type CapacityThreshold =
    | { readonly kind: "percent"; readonly percent: number; readonly enabled: boolean }
    | { readonly kind: "reserve"; readonly reserveTokens: number; readonly usableCapacity: number }

const warnedInvalidReserves = new Set<string>()

export function parseCompactThreshold(value: unknown): CompactThreshold | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return undefined
    const keys = Object.keys(value)
    if (keys.length !== 1) return undefined
    if (keys[0] === "percent") {
        const percent = (value as { percent: unknown }).percent
        return typeof percent === "number" &&
            Number.isFinite(percent) &&
            percent >= 0 &&
            percent <= 100
            ? { percent }
            : undefined
    }
    if (keys[0] === "reserveTokens") {
        const reserveTokens = (value as { reserveTokens: unknown }).reserveTokens
        return typeof reserveTokens === "number" &&
            Number.isSafeInteger(reserveTokens) &&
            reserveTokens >= 0
            ? { reserveTokens }
            : undefined
    }
    return undefined
}

export function resolveCapacityThreshold(
    state: SessionState,
    policy: EnrolledContextAwarenessPolicy,
    warn?: (message: string, details?: Record<string, unknown>) => void,
): CapacityThreshold {
    const inherited = policy.thresholds.managementPhase
    if ((state.resolvedMode ?? policy.configuredMode) === "compact") {
        for (const candidate of [policy.compactThreshold, policy.inheritedCompactThreshold]) {
            if (!candidate) continue
            if (candidate.percent !== undefined) {
                // Zero disables capacity management, as it does for the inherited percentage.
                return {
                    kind: "percent",
                    percent: candidate.percent,
                    enabled: candidate.percent > 0,
                }
            }
            const usable = state.contextAwareness.usableCapacity
            // Unknown capacity cannot establish invalidity; the eventual predicate is unknown too.
            if (usable === null || !Number.isFinite(usable) || usable <= 0) continue
            if (candidate.reserveTokens < usable) {
                return {
                    kind: "reserve",
                    reserveTokens: candidate.reserveTokens,
                    usableCapacity: usable,
                }
            }
            if (warn) {
                const providerId =
                    state.requestContext.servingModel?.providerID ??
                    state.modelLimitsFor?.providerId ??
                    null
                const modelId =
                    state.requestContext.servingModel?.modelID ??
                    state.modelLimitsFor?.modelId ??
                    null
                const key = JSON.stringify([providerId, modelId, candidate.reserveTokens, usable])
                if (!warnedInvalidReserves.has(key)) {
                    warnedInvalidReserves.add(key)
                    warn("Invalid compactThreshold reserve; using the inherited setting", {
                        providerId,
                        modelId,
                        reserveTokens: candidate.reserveTokens,
                        usableCapacity: usable,
                    })
                }
            }
        }
    }
    return { kind: "percent", percent: inherited, enabled: inherited > 0 }
}

/** null is unknown, not evidence of either a crossing or adequate recovery (§5.3). */
export function capacityThresholdHolds(
    threshold: CapacityThreshold,
    count: number | null,
    usableCapacity: number | null,
): boolean | null {
    // A disabled boundary has no entry/hold authority and needs no count to establish that.
    if (threshold.kind === "percent" && !threshold.enabled) return false
    if (
        count === null ||
        !Number.isFinite(count) ||
        usableCapacity === null ||
        !Number.isFinite(usableCapacity) ||
        usableCapacity <= 0
    )
        return null
    if (threshold.kind === "reserve")
        return count >= threshold.usableCapacity - threshold.reserveTokens
    return Math.round((count / usableCapacity) * 100) >= threshold.percent
}
