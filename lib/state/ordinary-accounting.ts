import type {
    OrdinaryBodyCounter,
    OrdinaryBodyCounterDescriptor,
    OrdinaryCounterLookupIdentity,
} from "../accounting/ordinary-body-counter"
// TYPE-ONLY, and deliberately so: `messages/sync` already imports `resolveEpochBodyCounter` from
// this module, so a value import back would close a runtime cycle. The type is erased, and the
// selection itself arrives as a parameter from each ingress.
import type { ProviderReadingSelection } from "../messages/sync"
import { LEGACY_ONLY_REGISTRY } from "../accounting/legacy-body-counter"
// Value import, and safe against the cycle rule above: `basis-notice` has a single import of its
// own and it is type-only, so this edge is a leaf and closes nothing.
import { markCounterUsed } from "../accounting/basis-notice"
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
    // CP-ctx-058 L4 fix — the ordinary half of "actual use" (see `basis-notice.ts`). Marked on the
    // ATTEMPT rather than on success: the disclosure's claim is that this basis is doing the
    // session's arithmetic, which is true the moment ICM engages it, and a failed count still
    // shapes what the user sees (a withheld amount whose cause IS the basis).
    markCounterUsed(counter.profileId)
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

/**
 * CP-ctx-058 L1b — prepare every dependency this state may need, at an ingress's last async point.
 *
 * ONE function, called from every ingress, because the failure mode is an ingress preparing a
 * DIFFERENT set than its neighbours and drifting apart silently. Four sources, and each of the
 * last three was a real miss rather than a hypothetical:
 *
 *  - the outgoing request (`modelLimitsFor`) — what this transform is about to count for;
 *  - the retained epoch — `activeOrdinaryCounter` resolves the ACCEPTED EPOCH, not today's model,
 *    so a mixed-model session needs the historical profile too;
 *  - **the accepted reading's identity (F-C)** — `observeReadingCurrency` re-runs `resolvePreferred`
 *    on the READING's identity and may select a different counter as the next epoch. That is the
 *    supported legacy-to-modern handoff: a saved Opus reading under an outgoing GPT request
 *    selects Opus, which neither of the two above would have prepared;
 *  - the current reading identity, when it differs from the binding's.
 *
 * Preparation failure is absorbed per dependency by the registry, so this never throws out of a
 * hook: a broken engine is an admission outcome, not an exception.
 */
export async function prepareOrdinaryDependencies(
    state: SessionState,
    selectedReading?: ProviderReadingSelection | null,
): Promise<void> {
    const registry = state.ordinaryCounters
    if (!registry) return
    const seen = new Set<string>()
    const prepare = async (identity: OrdinaryCounterLookupIdentity | null | undefined) => {
        if (!identity) return
        const key = `${identity.providerId}\u0000${identity.modelId}\u0000${identity.apiModelId ?? ""}`
        if (seen.has(key)) return
        seen.add(key)
        await registry.prepareFor(identity)
    }
    for (const identity of [
        state.modelLimitsFor,
        state.acceptedReadingBinding?.identity,
        state.ordinaryReadingIdentity,
    ]) {
        await prepare(identity)
    }
    for (const identity of prospectiveReadingIdentities(state, selectedReading)) {
        await prepare(identity)
    }
    const epochDescriptor = epochBodyDescriptor(state.ordinaryCounterEpoch)
    if (epochDescriptor) await registry.prepareDescriptor(epochDescriptor)
}

/**
 * F-E — THE SELECTED RAW READING, which none of the stored identities can stand in for.
 *
 * The three stored identities above are all *recorded* facts: today's model, a saved binding, a
 * settled reading identity. A cold session has none of them, yet `observeReadingCurrency` still
 * resolves a counter from the raw provider reading — and a **self-qualified route** or a
 * **generation-class proxy** selects on `(providerId, modelId)` alone, so it can select a modern
 * profile that nothing stored has named. That is the gap: preparation examined what was
 * remembered, while selection reads what just arrived.
 *
 * TWO candidate identities, because the reading's `apiModelId` is not settled here. The real
 * resolution nulls it when the forward observation conflicts with a saved binding; we cannot
 * evaluate that without duplicating `observeReadingCurrency`'s conflict logic, and duplicating it
 * is precisely how two ingresses drift apart. So we prepare what the reading could select under
 * either outcome. This is BOUNDED, not eager: each identity resolves to at most one dependency,
 * the two usually resolve to the same one, and `prepareFor` short-circuits on an already-ready
 * dependency — so the second call costs nothing except in the case that would otherwise have
 * taken a synchronous fallback.
 */
function prospectiveReadingIdentities(
    state: SessionState,
    selectedReading?: ProviderReadingSelection | null,
): OrdinaryCounterLookupIdentity[] {
    if (!selectedReading) return []
    const providerId = selectedReading.info.providerID || "unknown-provider"
    const modelId = selectedReading.info.modelID || "unknown-model"
    const identities: OrdinaryCounterLookupIdentity[] = [{ providerId, modelId, apiModelId: null }]
    const forward = state.ordinaryRequestObservations.get(selectedReading.info.id)
    if (
        forward &&
        forward.providerId === selectedReading.info.providerID &&
        forward.modelId === selectedReading.info.modelID &&
        forward.apiModelId
    ) {
        identities.push({ providerId, modelId, apiModelId: forward.apiModelId })
    }
    return identities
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
