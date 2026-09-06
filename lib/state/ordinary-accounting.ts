import type { OrdinaryBodyCounter, OrdinaryBodyCounterDescriptor } from "../accounting/ordinary-body-counter"
import { LEGACY_ONLY_REGISTRY } from "../accounting/legacy-body-counter"
import type { SessionState } from "./types"
import { parseOrdinaryCounterEpoch, LEGACY_STRUCTURE_REVISION, NO_BRIDGE_REVISION } from "./ordinary-counter-epoch"

export interface BodyCountPair { readonly ordinary: number; readonly legacy: number }
export interface CountBasis<R extends string> { readonly bodyCounterId: string; readonly representation: R }
export function bodyCounterId(counter: OrdinaryBodyCounterDescriptor): string {
    return JSON.stringify([counter.profileId, counter.algorithmRevision, counter.assetId])
}
export class OrdinaryAccountingError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message, { cause })
        this.name = "OrdinaryAccountingError"
    }
}
export function countBody(counter: OrdinaryBodyCounter, text: string | readonly string[]): number {
    try {
        const count = typeof text === "string" ? counter.count(text) : counter.countBatch(text)
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid body count")
        return count
    } catch (cause) {
        throw new OrdinaryAccountingError(`Ordinary body count failed (${counter.profileId})`, cause)
    }
}
export function pairedBodyCounter(state: SessionState) {
    const ordinary = activeOrdinaryCounter(state)
    const legacy = (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).legacy
    return Object.freeze({
        ordinary, legacy,
        legacyBasis: Object.freeze({ bodyCounterId: bodyCounterId(legacy), representation: "staged-placeholder" as const }),
        count(text: string | readonly string[]): BodyCountPair {
            const first = countBody(ordinary, text)
            return Object.freeze({ ordinary: first, legacy: ordinary === legacy ? first : countBody(legacy, text) })
        },
    })
}

export function epochBodyDescriptor(epoch: unknown): OrdinaryBodyCounterDescriptor | null {
    const d = parseOrdinaryCounterEpoch(epoch)
    return d && d.structureRevision === LEGACY_STRUCTURE_REVISION && d.bridgeRevision === NO_BRIDGE_REVISION
        ? { profileId: d.bodyProfileId, algorithmRevision: d.algorithmRevision, assetId: d.assetId }
        : null
}

export function resolveEpochBodyCounter(state: SessionState, epoch: unknown): OrdinaryBodyCounter | null {
    const descriptor = epochBodyDescriptor(epoch)
    return descriptor ? (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).resolveDescriptor(descriptor) : null
}

/** A past accepted epoch selects this effect; today's request never selects its arithmetic. */
export function activeOrdinaryCounter(state: SessionState): OrdinaryBodyCounter {
    if (state.ordinaryCounterEpoch === null) return (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).legacy
    const counter = resolveEpochBodyCounter(state, state.ordinaryCounterEpoch)
    if (!counter) throw new Error("ICM ordinary body counter for the accepted epoch is unavailable")
    return counter
}

export function currentLegacyPathCount(state: SessionState): number | null {
    const count = state.contextAwareness.lastTokenCount
    if (count === null) return null
    const current = state.ordinaryCounterpart.current
    if (
        current &&
        current.ordinaryCount === count &&
        current.epoch === state.ordinaryCounterEpoch &&
        current.ordinaryCounterId === bodyCounterId(activeOrdinaryCounter(state)) &&
        current.legacyCounterId === bodyCounterId(state.ordinaryCounters.legacy)
    ) {
        return current.legacyCount
    }
    if (activeOrdinaryCounter(state) === state.ordinaryCounters.legacy) return count
    throw new OrdinaryAccountingError(
        "Modern derived context count has no matching legacy-path counterpart",
    )
}
