import type { ModelAdmission } from "./model-registrations.js"

export interface OrdinaryBodyCounterDescriptor {
    readonly profileId: string
    readonly algorithmRevision: string
    readonly assetId: string
}

export interface OrdinaryBodyCounter extends OrdinaryBodyCounterDescriptor {
    count(text: string): number
    countBatch(texts: readonly string[]): number
}

/**
 * CP-ctx-058 A1: resolution is ROUTE-FIRST, so `modelId` is required rather than optional.
 * `observeReadingCurrency` already computes all three terms and previously discarded `modelId` at
 * this boundary. Making it optional would let a caller silently skip the route step and fall
 * through to an API-identity match — the uncorroborated-proxy admission this order exists to
 * prevent.
 */
export interface OrdinaryCounterLookupIdentity {
    readonly providerId: string
    readonly modelId: string
    readonly apiModelId: string | null
}

/** Which of the four resolution steps produced a selection. */
export type OrdinaryCounterSelectionBasis =
    | "route-qualification"
    | "corroborated-model"
    | "class-proxy"
    | "declared-fallback"

/**
 * Why a declared fallback was selected, as a closed union rather than prose.
 *
 * Consumers must be able to DISCRIMINATE these without parsing `reason`. In particular
 * `registered-not-admitted` is the one an observation gate needs: a model this registry knows and
 * declines to admit is a different diagnosis from one it has no association for at all, and from a
 * registry that simply prefers some other profile than a retained descriptor.
 */
export type OrdinaryCounterFallbackCause =
    /** The route-resolved association names a registered model that carries no admitted profile. */
    | "registered-not-admitted"
    /** A qualified association exists but its engine is unavailable in this process. */
    | "engine-unavailable"
    /** No qualified association applies to this identity at all. */
    | "no-qualified-profile"

/**
 * A selection and its status. The registry REPORTS; it does not mint a notice — its input is
 * provider/model/API identity only and it is process-shared, so it holds no session context.
 * Creating and emitting a first-use notice belongs to the session-scoped callers (A4).
 */
export interface OrdinaryCounterSelection {
    readonly counter: OrdinaryBodyCounter
    readonly admission: ModelAdmission
    readonly basis: OrdinaryCounterSelectionBasis
    /** Why a qualified profile was not selected, when one was registered but unusable. */
    readonly reason: string | null
    /**
     * The discriminable fallback cause; `null` exactly when a qualified profile WAS selected.
     * Derived from this registry instance's own route-first resolution, so a consumer never has to
     * re-derive admission from global tables and cannot contradict the route that qualified.
     */
    readonly fallbackCause: OrdinaryCounterFallbackCause | null
    /** The evidence backing a qualified admission; `null` for a declared fallback. */
    readonly evidenceRef: string | null
}

export interface OrdinaryCounterRegistry {
    readonly legacy: OrdinaryBodyCounter
    /** The full selection and its truthful status. */
    selectPreferred(identity: OrdinaryCounterLookupIdentity): OrdinaryCounterSelection
    /** The selected counter alone, for consumers that do not report status. */
    resolvePreferred(identity: OrdinaryCounterLookupIdentity): OrdinaryBodyCounter
    resolveDescriptor(descriptor: OrdinaryBodyCounterDescriptor): OrdinaryBodyCounter | null
}

export type OrdinaryBodyCounterInitializationErrorCode =
    | "manifest-read"
    | "manifest-invalid"
    | "asset-read"
    | "asset-integrity"
    | "wasm-compile"
    | "wasm-abi"
    | "wasm-instantiate"

export type OrdinaryBodyCounterRuntimeErrorCode =
    | "input-too-large"
    | "wasm-allocation-trap"
    | "wasm-invalid-pointer"
    | "wasm-memory-range"
    | "wasm-count-trap"
    | "wasm-invalid-result"
    | "wasm-deallocation-trap"

export class OrdinaryBodyCounterInitializationError extends Error {
    readonly code: OrdinaryBodyCounterInitializationErrorCode
    readonly profileId: string

    constructor(
        code: OrdinaryBodyCounterInitializationErrorCode,
        profileId: string,
        message: string,
        cause?: unknown,
    ) {
        super(message, cause === undefined ? undefined : { cause })
        this.name = "OrdinaryBodyCounterInitializationError"
        this.code = code
        this.profileId = profileId
    }
}

export class OrdinaryBodyCounterRuntimeError extends Error {
    readonly code: OrdinaryBodyCounterRuntimeErrorCode
    readonly profileId: string

    constructor(
        code: OrdinaryBodyCounterRuntimeErrorCode,
        profileId: string,
        message: string,
        cause?: unknown,
    ) {
        super(message, cause === undefined ? undefined : { cause })
        this.name = "OrdinaryBodyCounterRuntimeError"
        this.code = code
        this.profileId = profileId
    }
}

function assertDescriptor(descriptor: OrdinaryBodyCounterDescriptor): void {
    for (const [name, value] of [
        ["profileId", descriptor.profileId],
        ["algorithmRevision", descriptor.algorithmRevision],
        ["assetId", descriptor.assetId],
    ] as const) {
        if (typeof value !== "string" || value.length === 0) {
            throw new TypeError(`Ordinary body counter ${name} must be a non-empty string`)
        }
    }
}

/**
 * Wrap a synchronous body-count primitive without changing its representation semantics.
 * The batch operation is deliberately the incumbent space-join: empty is zero; every
 * non-empty batch is exactly one count of `texts.join(" ")`.
 */
export function createOrdinaryBodyCounter(
    descriptor: OrdinaryBodyCounterDescriptor,
    countPrimitive: (text: string) => number,
): OrdinaryBodyCounter {
    assertDescriptor(descriptor)
    if (typeof countPrimitive !== "function") {
        throw new TypeError("Ordinary body counter count primitive must be a function")
    }
    const immutableDescriptor = Object.freeze({
        profileId: descriptor.profileId,
        algorithmRevision: descriptor.algorithmRevision,
        assetId: descriptor.assetId,
    })
    return Object.freeze({
        ...immutableDescriptor,
        count(text: string): number {
            return countPrimitive(text)
        },
        countBatch(texts: readonly string[]): number {
            return texts.length === 0 ? 0 : countPrimitive(texts.join(" "))
        },
    })
}

export function ordinaryBodyCounterDescriptorsEqual(
    left: OrdinaryBodyCounterDescriptor,
    right: OrdinaryBodyCounterDescriptor,
): boolean {
    return (
        left.profileId === right.profileId &&
        left.algorithmRevision === right.algorithmRevision &&
        left.assetId === right.assetId
    )
}
