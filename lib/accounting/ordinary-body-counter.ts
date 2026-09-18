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
    /** A qualified association exists but its engine FAILED to initialize in this process. */
    | "engine-unavailable"
    /**
     * A qualified association exists and its engine has simply not been prepared yet.
     *
     * Distinct from `engine-unavailable` on purpose: this one is a LIFECYCLE state that a
     * completed preparation resolves, not a defect. Collapsing the two would make a missed
     * ingress indistinguishable from a corrupt asset, and would teach an operator to ignore
     * the message that actually means the artifact is broken.
     */
    | "engine-not-prepared"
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
    /**
     * CP-ctx-058 A4/EP-G — the class-proxy POLICY that qualified this selection, or `null`.
     *
     * NOT the executable's identity. A class proxy's counter is an ordinary qualified engine
     * (o200k today) whose descriptor says nothing about WHY it was selected for this route, so a
     * consumer holding only `counter` can name the thing that counted and not the policy that
     * chose it. EP-G promises basis text "naming the proxy and its pending confirmation", and this
     * is the only field that can supply the proxy.
     *
     * Non-null EXACTLY when `admission === "class-proxy"`: the other three admissions are keyed at
     * a route or a corroborated model, which the identity already names. Deliberately narrow
     * rather than a general "what qualified this" handle — a field that sometimes holds a policy,
     * sometimes a route and sometimes a model id would push the discrimination back onto every
     * consumer, which is the shape `fallbackCause` exists to avoid.
     */
    readonly classProxyId: string | null
}

/**
 * How a dependency's engines reached — or failed to reach — readiness.
 *
 * `dependencyId` is the descriptor's `assetId`: the ARTIFACT is what gets loaded, so profiles
 * sharing one artifact share one initialization. That is not a convention to remember; it falls
 * out of keying on the asset, which is why A2's two Claude facades cost one engine, not two.
 */
export interface OrdinaryCounterPreparationResult {
    readonly dependencyId: string
    readonly ready: boolean
    /** Profiles this preparation made usable (empty when it failed). */
    readonly profileIds: readonly string[]
    /** The recorded failure, cached so a failed dependency is not retried per count. */
    readonly failure: { readonly code: string; readonly reason: string } | null
    /** True when readiness came from the measured synchronous bounded fallback, not the async path. */
    readonly synchronous: boolean
}

/**
 * A profile registered as METADATA plus the means to obtain its engine — never the engine itself.
 * Registration is what makes a descriptor readable; preparation is what makes it executable.
 */
export interface OrdinaryCounterProfileRegistration {
    readonly descriptor: OrdinaryBodyCounterDescriptor
    /** The async preparation path. */
    readonly load: () => Promise<OrdinaryBodyCounter>
    /**
     * The measured synchronous bounded fallback (CP EP-5), used only when a synchronous consumer
     * reaches an unprepared dependency. Absent means no sync path exists for this profile.
     */
    readonly loadSync?: () => OrdinaryBodyCounter
}

/**
 * A record that the synchronous bounded fallback was taken — i.e. a consumer needed an engine no
 * ingress had prepared.
 *
 * `surface` names the CONSUMER that missed it, not the ingress: the registry is process-shared and
 * receives no session or call-site context, so claiming to name the ingress would be a claim it
 * cannot support. In steady state after L1b-ii this list stays empty, which is what makes it a
 * usable assertion rather than a log line nobody reads.
 */
export interface SynchronousFallbackRecord {
    readonly dependencyId: string
    readonly surface: "selection" | "descriptor-resolution"
}

export interface OrdinaryCounterRegistry {
    readonly legacy: OrdinaryBodyCounter
    /** Every synchronous-fallback use so far, oldest first. Empty when every ingress prepared. */
    synchronousFallbacks(): readonly SynchronousFallbackRecord[]
    /** The full selection and its truthful status. */
    selectPreferred(identity: OrdinaryCounterLookupIdentity): OrdinaryCounterSelection
    /** The selected counter alone, for consumers that do not report status. */
    resolvePreferred(identity: OrdinaryCounterLookupIdentity): OrdinaryBodyCounter
    /** EXECUTABLE resolution. `null` when no prepared engine serves the descriptor. */
    resolveDescriptor(descriptor: OrdinaryBodyCounterDescriptor): OrdinaryBodyCounter | null
    /**
     * METADATA resolution, deliberately separate from `resolveDescriptor`. A historical identity
     * stays readable without initializing its engine, so diagnostics and display never force a
     * load — CP A1: "Keep preferred current selection, immutable descriptor metadata, and
     * executable historical resolution distinct."
     */
    describeDescriptor(descriptor: OrdinaryBodyCounterDescriptor): OrdinaryBodyCounterDescriptor | null
    /**
     * CP-ctx-058 L4 fix — IDENTITY → METADATA. Which body profile this identity WOULD use, without
     * resolving an executable. `null` when the identity qualifies no profile, i.e. it would take
     * the declared legacy fallback.
     *
     * The third corner of A1's trichotomy, which previously had only two: `describeDescriptor`
     * reads a known descriptor's metadata, and `selectPreferred` resolves an identity all the way
     * to a COUNTER. A consumer that merely wants to COMPARE two identities' arithmetic had to use
     * the latter — and `selectProfile` takes the synchronous bounded fallback when the profile's
     * engine is unprepared (`registry.ts:535-537`, `surface: "selection"`). So a diagnostic
     * comparison against a HISTORICAL model could force that model's engine to load mid-render.
     * `resolveAssociation` already answers this question without touching an engine; this exposes
     * it, keeping `synchronousFallbacks()` empty for comparison-only callers.
     */
    describeIdentity(identity: OrdinaryCounterLookupIdentity): string | null
    /** Whether the descriptor's dependency is already prepared. Synchronous; no side effect. */
    isPrepared(descriptor: OrdinaryBodyCounterDescriptor): boolean
    /**
     * Prepare the engine the identity's qualified profile depends on, at an ingress's last async
     * point. `null` when the identity resolves to no qualified profile — there is nothing to load.
     */
    prepareFor(identity: OrdinaryCounterLookupIdentity): Promise<OrdinaryCounterPreparationResult | null>
    /**
     * Prepare a specific descriptor's dependency — the RETAINED-EPOCH ingress. `activeOrdinaryCounter`
     * resolves the accepted epoch, not today's model, so restore must prepare what the epoch names.
     */
    prepareDescriptor(
        descriptor: OrdinaryBodyCounterDescriptor,
    ): Promise<OrdinaryCounterPreparationResult | null>
}

export type OrdinaryBodyCounterInitializationErrorCode =
    | "manifest-read"
    | "manifest-invalid"
    | "asset-read"
    | "asset-integrity"
    | "wasm-compile"
    | "wasm-abi"
    | "wasm-instantiate"
    /**
     * CP-ctx-058 L8a (design Rev 2 §8) — the LOADER package could not be established: it did not
     * resolve, its declared version disagreed with the qualified pin, one of its pinned files or
     * its primary module failed its digest, or importing it threw.
     *
     * Distinct from `asset-integrity`, which is about the VENDORED VOCABULARY's bytes. A Phase-B
     * profile has two independently mutable halves — the checked-in vocabulary and the installed npm
     * module that executes it — and an operator's action differs: reinstall dependencies versus
     * investigate a corrupted checked-in asset. Collapsing them would send every diagnosis to the
     * wrong half half the time.
     */
    | "loader-identity"
    /**
     * CP-ctx-058 L8a (design Rev 2 §8) — the vendored vocabulary declares a component operator or
     * pattern SHAPE this adapter's rule does not cover, or names a counting rule this adapter does
     * not implement.
     *
     * It exists because constructor acceptance is not a fail-closed guarantee: B1 §5.2 measured that
     * `@huggingface/tokenizers` WARNS rather than throws on some unknown pattern types, so an
     * unvalidated asset could construct successfully and then count by a rule nobody qualified.
     */
    | "tokenizer-schema"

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
