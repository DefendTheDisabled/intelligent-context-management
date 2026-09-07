export interface OrdinaryBodyCounterDescriptor {
    readonly profileId: string
    readonly algorithmRevision: string
    readonly assetId: string
}

export interface OrdinaryBodyCounter extends OrdinaryBodyCounterDescriptor {
    count(text: string): number
    countBatch(texts: readonly string[]): number
}

export interface OrdinaryCounterLookupIdentity {
    readonly providerId: string
    readonly apiModelId: string | null
}

export interface OrdinaryCounterRegistry {
    readonly legacy: OrdinaryBodyCounter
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
