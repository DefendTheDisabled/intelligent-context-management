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
// Value import, safe against the cycle rule above: `basis-notice` has a single import of its own
// and it is type-only, so this edge is a leaf and closes nothing.
import { markCounterUsed } from "../accounting/basis-notice"
import { countMemoGet, countMemoKey, countMemoSet } from "../accounting/count-memo"
import type { SessionState } from "./types"
import {
    parseOrdinaryCounterEpoch,
    isKnownStructureRevision,
    NO_BRIDGE_REVISION,
} from "./ordinary-counter-epoch"

export function bodyCounterId(counter: OrdinaryBodyCounterDescriptor): string {
    return JSON.stringify([counter.profileId, counter.algorithmRevision, counter.assetId])
}
export class OrdinaryAccountingError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message, { cause })
        this.name = "OrdinaryAccountingError"
    }
}
/**
 * Record that THIS session's ordinary basis actually did arithmetic.
 *
 * CP-ctx-058 L4 fixes 3. The mark deliberately takes the SESSION STATE rather than living in
 * `countBody`: `countBody` has no session, and marking there is what made one session's arithmetic
 * vouch for another's (R3). Every session-scoped ordinary producer calls this, so use is attributed
 * wherever ICM's arithmetic actually shaped the user's numbers — not only where an informational
 * report happened to be available.
 */
export function markOrdinaryUse(state: SessionState, counter: OrdinaryBodyCounter): void {
    // DEFENSIVE, and the reason matters. Now that the mark rides on the counter object itself, it
    // fires from every ordinary count — including paths reached with partial states that predate
    // `countedProfileIds` and never carried it. Recording use is a DIAGNOSTIC duty; it must never
    // be able to fail the arithmetic it observes, which is the same rule the toast containment
    // established one landing earlier. A state with no scope simply records nothing.
    const scope = state?.countedProfileIds
    if (!scope) return
    markCounterUsed(scope, counter.profileId)
}

/**
 * Cost fix S3c: `countBody` through the process count memo (accounting/count-memo.ts), for the
 * management-state valuation sites that opt in. The memo is keyed by the UNDERLYING counter instance
 * and the exact text; a batch is its one `join(" ")` count. On a hit the session-bound counter still
 * records its use mark, exactly as the count it replaces would have.
 */
export function memoBodyCount(counter: OrdinaryBodyCounter, text: string | readonly string[]): number {
    const joined = typeof text === "string" ? text : text.length === 0 ? "" : text.join(" ")
    const key = countMemoKey(unwrapCounter(counter), joined)
    if (key === undefined) return countBody(counter, text)
    const known = countMemoGet(key)
    if (known !== undefined) { boundMarks.get(counter)?.(); return known }
    const value = countBody(counter, text)
    countMemoSet(key, value)
    return value
}

export function countBody(counter: OrdinaryBodyCounter, text: string | readonly string[]): number {
    // CP-ctx-058 L4 fixes 2 (R3) — the use mark that stood here is GONE. `countBody` has no
    // session, so marking here recorded use PROCESS-GLOBALLY: once any session counted with a
    // profile, an otherwise identical zero-count session announced "ICM is counting…". Use is now
    // recorded per-session in `countInformational`, against the scope bound by
    // `resolveInformationalBasis`.
    try {
        const count = typeof text === "string" ? counter.count(text) : counter.countBatch(text)
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid body count")
        return count
    } catch (cause) {
        throw new OrdinaryAccountingError(`Ordinary body count failed (${counter.profileId})`, cause)
    }
}
/**
 * The session's ONE body counter, resolved from the accepted epoch.
 *
 * ⚠ CP-ctx-058 L6b — THIS REPLACES `pairedBodyCounter`, AND THE SHAPE IS THE POINT. The superseded
 * form returned `{ordinary, legacy, legacyBasis, count(): BodyCountPair}` and its `count` ran the
 * Claude-2 twin on every qualified modern route. There is no second count and no second basis to
 * return, so what remains is the selected counter itself — and a caller that wanted the discarded
 * counterpart has no field to read it from rather than a comment telling it not to (SAMS
 * `context-management:1285` technique 1: narrow the type rather than warn).
 *
 * `activeOrdinaryCounter` session-binds, so `countBody(counter, …)` marks use by construction at
 * any call site — the L4 fixes-4 invariant, unchanged. The genuine legacy route (no accepted
 * epoch) resolves the Claude-2 counter HERE, as its selection, and counts once through the same
 * path as any other profile.
 */
export function selectedBodyCounter(state: SessionState): OrdinaryBodyCounter {
    return activeOrdinaryCounter(state)
}

export function epochBodyDescriptor(epoch: unknown): OrdinaryBodyCounterDescriptor | null {
    const d = parseOrdinaryCounterEpoch(epoch)
    return d &&
        isKnownStructureRevision(d.structureRevision) &&
        d.bridgeRevision === NO_BRIDGE_REVISION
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

/**
 * CP-ctx-058 L4 fixes 4 — THE MARK IS UNBYPASSABLE, because it lives on the object.
 *
 * Three times the use mark was placed at a call site and three times a producer reached around it:
 * `countBody` (session-less, R3), then `pairedBodyCounter().count()` (L4 fixes 3) — which
 * `post-management-baseline.ts` and `execute.ts` bypass by resolving a counter and calling
 * `countBody(counter, text)` themselves. Marking per site cannot be completed by inspection: every
 * new producer is a new chance to miss one, and two were missed.
 *
 * So the mark moves to the OBJECT A SESSION OBTAINS. Whatever a session resolves is bound to that
 * session, and `count`/`countBatch` mark before delegating — so `countBody(counter, text)` marks at
 * ANY site, by construction, with no per-site edit and no way to opt out short of resolving a
 * counter some other way (which the source census test then flags).
 *
 * IDENTITY IS MEMOIZED PER (session, underlying counter). Returning a fresh wrapper per call would
 * silently break `===` comparisons that already exist against the resolved counter; a stable
 * wrapper keeps them meaningful. Descriptor comparisons additionally use `sameCounterArithmetic`,
 * which is truer than object identity anyway: two objects with one descriptor are one arithmetic.
 */
const boundCounters = new WeakMap<object, Map<OrdinaryBodyCounter, OrdinaryBodyCounter>>()

export function sessionBoundCounter(
    state: SessionState,
    counter: OrdinaryBodyCounter,
): OrdinaryBodyCounter {
    let perState = boundCounters.get(state as unknown as object)
    if (!perState) {
        perState = new Map()
        boundCounters.set(state as unknown as object, perState)
    }
    const existing = perState.get(counter)
    if (existing) return existing
    const bound: OrdinaryBodyCounter = Object.freeze({
        profileId: counter.profileId,
        algorithmRevision: counter.algorithmRevision,
        assetId: counter.assetId,
        count(text: string): number {
            markOrdinaryUse(state, counter)
            return counter.count(text)
        },
        countBatch(texts: readonly string[]): number {
            markOrdinaryUse(state, counter)
            return counter.countBatch(texts)
        },
    })
    perState.set(counter, bound)
    underlyingCounters.set(bound, counter)
    boundMarks.set(bound, () => markOrdinaryUse(state, counter))
    return bound
}

/**
 * The counter a binding wraps, or the counter itself.
 *
 * ⚠ CP-ctx-058 L6b — THE FIVE TWIN COMPARISONS THIS EXISTED FOR ARE GONE, AND ONE DUTY REMAINS.
 * Every superseded site asked the same question: *is the selected counter the same OBJECT as the
 * Claude-2 twin?* — `pairedBodyCounter` skipping its second count, `currentLegacyPathCount`
 * returning the count unchanged, `setContextCount` demanding a paired witness,
 * `computePostManagementBaseline`'s second growth walk, and `compress`'s legacy consumed-summary
 * term. With the twin retired there is no second object to compare against, so all five retire
 * with it rather than being rewritten against a different right-hand side.
 *
 * WHAT SURVIVES IS THE WRAPPER PROBLEM, WHICH IS NOT ABOUT THE TWIN. `sessionBoundCounter` returns
 * a distinct object per (session, counter), so any `===` against a counter taken straight from the
 * registry is false for a bound selection regardless of arithmetic. A caller that must compare
 * identity — `cp058-route-first-registry` checking that a declared fallback resolves to the
 * registry's own counter — unwraps first. Descriptor comparisons should prefer descriptor equality;
 * this is for the cases that genuinely mean object identity.
 */
const underlyingCounters = new WeakMap<OrdinaryBodyCounter, OrdinaryBodyCounter>()
/** S3c: a bound counter's use mark, so a memo hit (memoBodyCount) records use as the count would. */
const boundMarks = new WeakMap<OrdinaryBodyCounter, () => void>()

export function unwrapCounter(counter: OrdinaryBodyCounter): OrdinaryBodyCounter {
    return underlyingCounters.get(counter) ?? counter
}

export function resolveEpochBodyCounter(state: SessionState, epoch: unknown): OrdinaryBodyCounter | null {
    const descriptor = epochBodyDescriptor(epoch)
    const resolved = descriptor
        ? (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).resolveDescriptor(descriptor)
        : null
    return resolved ? sessionBoundCounter(state, resolved) : null
}

/** A past accepted epoch selects this effect; today's request never selects its arithmetic. */
export function activeOrdinaryCounter(state: SessionState): OrdinaryBodyCounter {
    if (state.ordinaryCounterEpoch === null) {
        return sessionBoundCounter(state, (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).legacy)
    }
    const counter = resolveEpochBodyCounter(state, state.ordinaryCounterEpoch)
    if (!counter) throw new Error("ICM ordinary body counter for the accepted epoch is unavailable")
    return counter
}

// CP-ctx-058 L6b — `currentLegacyPathCount` IS GONE. It answered "what would the Claude-2 counter
// say the current context count is?", reading `ordinaryCounterpart.current` and falling back to the
// count itself when the selection WAS legacy. Its three consumers — sweep's base, overflow
// preflight's base (`hooks.ts`) and explicit execute's base — now denominate their bases in the one
// selected currency, which is what §5.5 row 1 retires it for. The genuine legacy route reaches the
// same number by the ordinary path: when no epoch is accepted, `activeOrdinaryCounter` RESOLVES the
// Claude-2 counter as the selection, so its arithmetic is the selected arithmetic.
