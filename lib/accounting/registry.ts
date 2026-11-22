import {
    OrdinaryBodyCounterInitializationError,
    ordinaryBodyCounterDescriptorsEqual,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterFallbackCause,
    type OrdinaryCounterLookupIdentity,
    type OrdinaryCounterPreparationResult,
    type OrdinaryCounterProfileRegistration,
    type OrdinaryCounterRegistry,
    type OrdinaryCounterSelection,
    type SynchronousFallbackRecord,
} from "./ordinary-body-counter.js"
import {
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
    loadClaudeUtokV5OpusCounter,
    loadClaudeUtokV5OpusCounterSync,
    loadClaudeUtokV5SonnetCounter,
    loadClaudeUtokV5SonnetCounterSync,
} from "./claude-utok-all-family.js"
import {
    loadSelectedCtokV5OpusCounter,
    loadSelectedCtokV5OpusCounterSync,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
} from "./selected-ctok-v5-opus.js"
import {
    GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR,
    loadGemma4E4bItCompactCounter,
    loadGemma4E4bItCompactCounterSync,
} from "./gemma-4-e4b-it-compact.js"
import {
    DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR,
    loadDeepseekV4ProCompactCounter,
    loadDeepseekV4ProCompactCounterSync,
} from "./deepseek-v4-pro-compact.js"
import {
    KIMI_K3_COMPACT_DESCRIPTOR,
    loadKimiK3CompactCounter,
    loadKimiK3CompactCounterSync,
} from "./kimi-k3-compact.js"
import {
    GLM_5_3_COMPACT_DESCRIPTOR,
    loadGlm53CompactCounter,
    loadGlm53CompactCounterSync,
} from "./glm-5-3-compact.js"
import {
    loadO200kBodyCounter,
    loadO200kBodyCounterSync,
    O200K_BODY_COUNTER_DESCRIPTOR,
} from "./o200k-body-counter.js"
import { isEnginePendingElsewhere } from "./wasm-asset-engine.js"

import {
    CLAUDE_GENERATION_CLASS_POLICY_ID,
    CLAUDE_GENERATION_CLASS_EVIDENCE_REF,
    claudeGenerationClassProfileFor,
    MODEL_REGISTRATIONS,
    corroboratesReportedApiModelId,
    GPT_GENERATION_CLASS_PATTERN,
    GPT_GENERATION_CLASS_POLICY_ID,
    modelQualificationOf,
    O200K_BODY_PROFILE_ID,
    O200K_REFERENCE_EVIDENCE_REF,
    PROVIDER_CORROBORATION,
    ROUTE_REGISTRATIONS,
    routeKey,
    routeSelfQualification,
    type IdentityCorroboration,
    type ModelProfileRegistration,
    type QualifiedAdmission,
    type RouteRegistration,
} from "./model-registrations.js"

export interface OrdinaryCounterRegistryLogger {
    warn(message: string, details: unknown): void
}

/**
 * A generation-class policy: a labelled proxy that selects a counter WITHOUT claiming exact-model
 * validation. Registered as data so the registry never imports state-bearing `token-utils.ts`.
 */
export interface ClassProxyMatchContext {
    readonly corroboration: IdentityCorroboration | null
    readonly corroboratedApiModelId: string | null
    readonly claimedApiModelId?: string | null
}

export interface ClassProxyPolicy {
    readonly id: string
    readonly bodyProfileId: string
    readonly evidenceRef: string
    matches(identity: OrdinaryCounterLookupIdentity, context?: ClassProxyMatchContext): boolean
    readonly bodyProfileIdFor?: (
        identity: OrdinaryCounterLookupIdentity,
        context: ClassProxyMatchContext,
    ) => string | null
}

function claudeClassSelection(
    identity: OrdinaryCounterLookupIdentity,
    context: ClassProxyMatchContext,
): string | null {
    if (
        context.corroboration?.namespace !== "claude" ||
        context.corroboration.scope !== "reported-api-model-id"
    )
        return null
    if (context.claimedApiModelId && context.corroboratedApiModelId === null) return null
    // A corroborated API identity is authoritative even when it declines the class.
    return claudeGenerationClassProfileFor(context.corroboratedApiModelId ?? identity.modelId)
}

/**
 * Production class proxies: CP-ctx-058's provider-scoped GPT rule and CP-ctx-065's
 * corroborated Claude 5+ rule. Neither closes an exact model's qualification cell.
 *
 * The GPT rule remains PROVIDER-SCOPED, a deliberate TIGHTENING against the overflow path's rule. The overflow
 * resolver matches on model name alone, which is safe there because every arm of that resolver
 * over-projects by construction. Ordinary counting has no such cushion, so matching a name alone would
 * let any gateway serving a model it calls "gpt-6" inherit the o200k qualification from the NAME — the
 * uncorroborated-proxy admission EP-B's ordering exists to refuse, and what EP-4 means by "identities
 * merge only on corroboration". A non-`openai` provider therefore keeps the incumbent declared
 * fallback, however GPT-like its model id looks.
 *
 * Claude instead requires corroboration scoped to the reported Claude API identity.
 * A gateway's echoed name alone earns nothing. `id` identifies the policy, separately
 * from its executable counter; `decideObservationCounter` carries this classProxyId
 * to the declared-fallback readout, without representing a proxy as exact qualification.
 */
export const DEFAULT_CLASS_PROXIES: readonly ClassProxyPolicy[] = Object.freeze([
    Object.freeze({
        id: GPT_GENERATION_CLASS_POLICY_ID,
        bodyProfileId: O200K_BODY_PROFILE_ID,
        evidenceRef: O200K_REFERENCE_EVIDENCE_REF,
        matches(identity: OrdinaryCounterLookupIdentity): boolean {
            return (
                identity.providerId.toLowerCase().trim() === "openai" &&
                GPT_GENERATION_CLASS_PATTERN.test(identity.modelId.toLowerCase().trim())
            )
        },
    }),
    Object.freeze({
        id: CLAUDE_GENERATION_CLASS_POLICY_ID,
        bodyProfileId: "claudeUtokV5Opus",
        evidenceRef: CLAUDE_GENERATION_CLASS_EVIDENCE_REF,
        matches: (identity: OrdinaryCounterLookupIdentity, context?: ClassProxyMatchContext) =>
            context !== undefined && claudeClassSelection(identity, context) !== null,
        bodyProfileIdFor: claudeClassSelection,
    }),
])

/**
 * The production profile set, registered as METADATA ONLY. Nothing here loads until an ingress
 * prepares it. `assetId` is the dependency key, so the two all-family facades — same artifact,
 * different family rule — share ONE engine rather than adding a second dependency.
 *
 * THREE profiles, TWO dependencies, and the asymmetry is the point:
 *
 *   - `claudeUtokV5Opus` and `claudeUtokV5Sonnet` are the SELECTABLE profiles. They share the
 *     all-family artifact, so admitting Sonnet costs no second engine and no second load.
 *   - `selectedCtokV5Opus` is RETAINED FOR HISTORICAL RESOLUTION ONLY, on its own dependency, and
 *     nothing selects it for fresh counting. It stays registered because a persisted epoch names
 *     the whole descriptor triple and `state.ts:512-521` restores an epoch only when
 *     `buildOrdinaryCounterEpoch` over the RESTORED counter reproduces the persisted string
 *     exactly — so a pre-L2 epoch cannot be carried onto a new profileId by any aliasing, and
 *     dropping this registration would clear those epochs on the first resume after deployment.
 *
 * Its cost is package bytes only, not runtime work: preparation is keyed per dependency, so this
 * artifact loads only when a restore ingress actually names its descriptor.
 */
export const DEFAULT_PROFILE_REGISTRATIONS: readonly OrdinaryCounterProfileRegistration[] =
    Object.freeze([
        Object.freeze({
            descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
            load: loadClaudeUtokV5OpusCounter,
            loadSync: loadClaudeUtokV5OpusCounterSync,
        }),
        Object.freeze({
            descriptor: CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
            load: loadClaudeUtokV5SonnetCounter,
            loadSync: loadClaudeUtokV5SonnetCounterSync,
        }),
        Object.freeze({
            descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
            load: loadSelectedCtokV5OpusCounter,
            loadSync: loadSelectedCtokV5OpusCounterSync,
        }),
        // CP-ctx-058 A3 — the o200k profile, on its own PACKAGE dependency. Its engine kind differs
        // from both Claude facades, which is what makes failure isolation testable for real: a corrupt
        // WebAssembly artifact cannot disable this one, and this one's failure cannot disable them.
        Object.freeze({
            descriptor: O200K_BODY_COUNTER_DESCRIPTOR,
            load: loadO200kBodyCounter,
            loadSync: loadO200kBodyCounterSync,
        }),
        // CP-ctx-058 B-L1 — Gemma-4 on the compact WASM core: a THIRD engine kind, on its own
        // dependency. It landed registered but routed by nothing, because its only mapping evidence
        // covered gemini-3.1, not the 3.8 route in use, and offline conformance establishes the
        // RULE rather than what a host serves. Since B-L6 (2026-09-19)
        // `google/antigravity-gemini-3.8-flash-high` selects it as `exact` on hosted-parity
        // evidence. First-party Gemini routes and Gemini 4 have no registration and stay on the
        // declared fallback.
        //
        // It also completes the failure-isolation matrix for real: three engine kinds now sit on
        // three dependencies, so a corrupt packed table can disable this profile alone while both
        // Claude facades and the o200k package keep counting.
        Object.freeze({
            descriptor: GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR,
            load: loadGemma4E4bItCompactCounter,
            loadSync: loadGemma4E4bItCompactCounterSync,
        }),
        // CP-ctx-058 B-L2 — DeepSeek V4 Pro, the SECOND vocabulary on the SAME compact engine. That
        // is the architectural point rather than a second entry: adding a model shipped a data file
        // and an inventory row, not another binary, because the counting rule travels in each table's
        // header. Two vocabularies on one engine is also what makes the sharing claim testable —
        // one compiled module, two bound instances.
        //
        // It landed routed by nothing, for a DIFFERENT reason than Gemma's: Gemma had mapping
        // evidence for the wrong version, while DeepSeek had none at all, so whether the
        // `opencode-go` proxy serves the open-weight tokenizer was unestablished. Offline
        // conformance matches the RULE, never what a host serves. Since B-L6 (2026-09-19)
        // `opencode-go/deepseek-v4-pro` and `opencode-go/deepseek-v4.1-flash` select it as `exact`,
        // each on its own hosted-parity evidence.
        Object.freeze({
            descriptor: DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR,
            load: loadDeepseekV4ProCompactCounter,
            loadSync: loadDeepseekV4ProCompactCounterSync,
        }),
        // CP-ctx-058 B-L3 — GLM-5.3, the THIRD vocabulary on that same engine, and the first whose
        // rule needed something the engine did not already have: `ignore_merges`, arriving as a flag
        // bit and an appended table section rather than a second binary or a format version bump.
        // Three vocabularies on one compiled module is now the sharing claim's strongest form.
        //
        // It landed routed by nothing, for DeepSeek's reason rather than Gemma's:
        // `opencode-go/glm-5.3` is a proxy, with no evidence then either way that it serves the
        // open-weight tokenizer this table was packed from. Since B-L6 (2026-09-19)
        // `opencode-go/glm-5.3` and `opencode-go/glm-5.3-flash` select it as `exact`, each on its
        // own evidence; the flash route's is a frame-consistency rule, because its gateway overhead
        // drifts. Its table was the FIRST to carry multi-character upstream surface forms — 893 of
        // them, the count-equivalent reduction of 154,820 — which `licenses/NOTICES.md` §3 records.
        Object.freeze({
            descriptor: GLM_5_3_COMPACT_DESCRIPTOR,
            load: loadGlm53CompactCounter,
            loadSync: loadGlm53CompactCounterSync,
        }),
        // CP-ctx-058 B-L4 — Kimi K3, the FOURTH vocabulary on that same engine and the first on a
        // rule that is not HuggingFace BPE at all. tiktoken has no merges list: it keys ranks by BYTE
        // STRING and merges the pair whose CONCATENATION ranks lowest, so rule 3 runs its own merge
        // over byte offsets while sharing the engine's heap, and reproduces the pinned wrapper's
        // chunking because that decides where pre-tokens can form.
        //
        // It landed routed by nothing, for GLM's reason: `opencode/kimi-k3` is a proxy, and offline
        // conformance establishes the RULE, never what a host serves. Since B-L6 (2026-09-19)
        // `opencode/kimi-k3` selects it as `exact` on its hosted-parity evidence.
        //
        // Its table carries the WHOLE vocabulary — 163,584 surfaces, 1,105,983 bytes — because the
        // merge loop looks up arbitrary slices of the body and no reduction is available. That is the
        // largest redistribution fact in Phase B, and `licenses/NOTICES.md` §3 now answers it per
        // rule rather than per exception.
        Object.freeze({
            descriptor: KIMI_K3_COMPACT_DESCRIPTOR,
            load: loadKimiK3CompactCounter,
            loadSync: loadKimiK3CompactCounterSync,
        }),
    ])

export interface OrdinaryCounterRegistryOptions {
    readonly legacyCounter: OrdinaryBodyCounter
    readonly logger: OrdinaryCounterRegistryLogger
    /**
     * EAGER INJECTION of an already-built counter, awaited at construction.
     *
     * This is not the production path and does not exercise the preparation lifecycle: production
     * registers `profiles` and prepares at an ingress. It remains because a caller that already
     * HOLDS a counter has nothing to load, and making such a caller perform preparation ceremony
     * would couple it to a lifecycle it is not testing.
     */
    readonly selectedCounterLoader?: () => Promise<OrdinaryBodyCounter>
    /**
     * Which REGISTERED profile the injected counter stands in for.
     *
     * Optional, because on success the candidate's own descriptor names it. REQUIRED to attribute
     * a FAILED injection: a loader that threw returned no descriptor to read, and with more than
     * one registered dependency there is nothing left to infer from. Rather than guess — the old
     * branch hardcoded one descriptor, which silently became the retired one — an unattributable
     * failed injection is refused as a registration defect.
     */
    readonly selectedCounterProfileId?: string
    /** Profiles registered as metadata + loaders, prepared on demand per dependency. */
    readonly profiles?: readonly OrdinaryCounterProfileRegistration[]
    /**
     * Whether a synchronous consumer reaching an unprepared dependency may take the measured
     * bounded fallback (CP EP-5). Default `true`: a missed ingress should degrade to a slower
     * CORRECT count, not silently to legacy arithmetic. Set `false` to observe the unprepared
     * state itself — §4.1 requires both outcomes be assertable.
     */
    readonly synchronousFallback?: boolean
    readonly registrations?: ReadonlyMap<string, ModelProfileRegistration>
    readonly routes?: ReadonlyMap<string, RouteRegistration>
    readonly providerCorroboration?: ReadonlyMap<string, IdentityCorroboration>
    readonly classProxies?: readonly ClassProxyPolicy[]
}

function assertImmutableCounter(counter: OrdinaryBodyCounter, label: string): void {
    if (!Object.isFrozen(counter)) {
        throw new TypeError(`${label} ordinary body counter must be immutable`)
    }
    if (typeof counter.count !== "function" || typeof counter.countBatch !== "function") {
        throw new TypeError(`${label} ordinary body counter must provide count and countBatch`)
    }
}

function reasonFor(error: unknown): { code: string; reason: string } {
    if (error instanceof OrdinaryBodyCounterInitializationError) {
        return { code: error.code, reason: error.message }
    }
    if (error instanceof Error) {
        return { code: "selected-counter-initialization-failed", reason: error.message }
    }
    return { code: "selected-counter-initialization-failed", reason: String(error) }
}

/**
 * Initialize the immutable process registry once. A selected-profile startup failure produces a
 * complete legacy-only registry FOR THE MODELS THAT DEPEND ON THAT ENGINE; operation-time
 * selected-counter failures are never caught here and therefore cannot return a legacy number
 * under modern metadata.
 */
export async function createOrdinaryCounterRegistry(
    options: OrdinaryCounterRegistryOptions,
): Promise<OrdinaryCounterRegistry> {
    const legacy = options.legacyCounter
    const logger = options.logger
    const synchronousFallback = options.synchronousFallback ?? true
    // Snapshot qualification before await as well as runtime dependencies. A rollback can
    // prohibit NEW selection while resolveDescriptor still serves an already-active HOLD.
    const qualified = new Map(Array.from(options.registrations ?? MODEL_REGISTRATIONS,
        ([key, registration]) => [key, Object.freeze({ ...registration })] as const))
    const routes = new Map(Array.from(options.routes ?? ROUTE_REGISTRATIONS,
        ([key, route]) => [key, Object.freeze({ ...route })] as const))
    const corroborators = new Map(options.providerCorroboration ?? PROVIDER_CORROBORATION)
    const classProxies = Object.freeze([...(options.classProxies ?? DEFAULT_CLASS_PROXIES)])
    // Validate every route's optional trio as a complete group BEFORE any lookup can consult a
    // half-qualified route. A registration defect fails construction, not a live count.
    for (const route of routes.values()) routeSelfQualification(route)
    // CP-ctx-058 L8a (design Rev 2 §7) — and EVERY model registration, for the same reason at the
    // other level. `modelQualificationOf` is otherwise reached only when a lookup happens to touch
    // a row, so without this a malformed DORMANT row — an admitted registration with an empty
    // evidence reference, a class proxy that names no policy, an unadmitted row that still names a
    // profile — survives until the first identity that reaches it. That is to say, until
    // production. A registration defect must fail construction, not a live count.
    for (const registration of qualified.values()) modelQualificationOf(registration)

    assertImmutableCounter(legacy, "Legacy")

    // REGISTRATION, not loading. Metadata is available immediately; engines are not.
    const registered = options.profiles ?? DEFAULT_PROFILE_REGISTRATIONS
    /** profileId -> registration, so a descriptor stays READABLE without an engine. */
    const profileRegistrations = new Map<string, OrdinaryCounterProfileRegistration>()
    /** dependencyId (= descriptor.assetId) -> the profiles sharing that one engine. */
    const profilesByDependency = new Map<string, OrdinaryCounterProfileRegistration[]>()
    for (const profile of registered) {
        // THE LEGACY/MODERN COLLISION GUARD, checked against EVERY registered descriptor rather
        // than one hardcoded name. The former form compared only `SELECTED_CTOK_V5_OPUS_DESCRIPTOR`
        // — which L2b makes the RETIRED profile, so both selectable profiles would have been left
        // unguarded by a check that still looked correct. A guard naming one member of a set it
        // means to cover is the shape that rots the moment the set grows.
        if (ordinaryBodyCounterDescriptorsEqual(legacy, profile.descriptor)) {
            throw new TypeError(
                `Legacy ordinary body counter must not use a registered modern descriptor (${profile.descriptor.profileId})`,
            )
        }
        profileRegistrations.set(profile.descriptor.profileId, profile)
        const siblings = profilesByDependency.get(profile.descriptor.assetId)
        if (siblings) siblings.push(profile)
        else profilesByDependency.set(profile.descriptor.assetId, [profile])
    }

    /** Per-dependency failure, keyed by ENGINE: a broken artifact disables only its dependants. */
    const engineFailures = new Map<string, { code: string; reason: string }>()
    /** profileId -> prepared counter. Populated by preparation, never by construction. */
    const profileCounters = new Map<string, OrdinaryBodyCounter>()
    /** dependencyId -> in-flight preparation, so concurrent ingresses coalesce to ONE load. */
    const inflight = new Map<string, Promise<OrdinaryCounterPreparationResult>>()
    /** Dependencies that reached readiness through the synchronous bounded fallback. */
    const preparedSynchronously = new Set<string>()
    /**
     * Dependencies whose engine was SUPPLIED BY THE CALLER through eager injection, and which are
     * therefore CLOSED to loading.
     *
     * Without this, a dependency carrying two facades could be half-injected: the caller's object
     * published for one facade, and the registered loader still free to run for the sibling — which
     * would read the real artifact and overwrite the injected facade in the same publish. That is
     * the "test's object handed to production later in the same process" hazard the engine cache
     * already refuses in its own form (`shareable()`: an injected `instantiate` opts out of caching
     * in both directions), and it would also revive the F-A defect through a new door, since the
     * injected facade would stay admitted under a dependency whose recorded outcome was failure.
     *
     * So an injected dependency serves exactly what was injected. A sibling facade on it reports
     * `engine-not-prepared`, which is the truthful answer: this process's engine for that
     * dependency came from a caller and does not provide that facade.
     */
    const injectedDependencies = new Set<string>()
    /** Every fallback use, in order — the observable that lets a test assert the steady state. */
    const synchronousFallbackLog: SynchronousFallbackRecord[] = []

    const dependencyOf = (bodyProfileId: string): string | null =>
        profileRegistrations.get(bodyProfileId)?.descriptor.assetId ?? null

    const dependencyReady = (dependencyId: string): boolean => {
        const profiles = profilesByDependency.get(dependencyId)
        if (profiles === undefined || profiles.length === 0) return false
        return profiles.every((profile) => profileCounters.has(profile.descriptor.profileId))
    }

    const resultFor = (dependencyId: string): OrdinaryCounterPreparationResult =>
        Object.freeze({
            dependencyId,
            ready: dependencyReady(dependencyId),
            profileIds: Object.freeze(
                (profilesByDependency.get(dependencyId) ?? [])
                    .map((profile) => profile.descriptor.profileId)
                    .filter((profileId) => profileCounters.has(profileId)),
            ),
            failure: engineFailures.get(dependencyId) ?? null,
            synchronous: preparedSynchronously.has(dependencyId),
        })

    const recordFailure = (dependencyId: string, failure: { code: string; reason: string }): void => {
        // Cached, deliberately: a failed engine is not retried per count. Retrying inside a
        // synchronous counting region is exactly the unbounded work the invariant forbids.
        engineFailures.set(dependencyId, failure)
        const profiles = profilesByDependency.get(dependencyId) ?? []
        logger.warn(
            "Modern ordinary body counter unavailable; using the legacy counter for its dependants",
            {
                // F-D: name the dependency that ACTUALLY failed. Hardcoding the Opus artifact here
                // made every failure read as an Opus failure, which is precisely the misdirection
                // a second registered dependency would turn into wasted diagnosis.
                dependencyId,
                profileIds: profiles.map((profile) => profile.descriptor.profileId),
                algorithmRevisions: profiles.map((profile) => profile.descriptor.algorithmRevision),
                reasonCode: failure.code,
                reason: failure.reason,
                action: "Verify the packaged runtime assets for this dependency and rebuild ICM",
            },
        )
    }

    /**
     * Validate a loaded counter against its pinned descriptor and RETURN it — deliberately without
     * installing it.
     *
     * F-A: installation is a DEPENDENCY-level act. Writing each facade into `profileCounters` as it
     * loaded meant a later sibling's failure left the earlier one admitted and selectable as
     * `exact`, under a dependency whose recorded outcome was failure. CP A1 frames failure per
     * dependency — "a shared engine's failure disables both Claude facades" — so staging here and
     * publishing all-or-nothing is what makes that true rather than aspirational.
     */
    const validatePrepared = (
        profile: OrdinaryCounterProfileRegistration,
        counter: OrdinaryBodyCounter,
    ): OrdinaryBodyCounter => {
        assertImmutableCounter(counter, "Selected")
        // The minting rule, enforced: a profileId is admitted only alongside its whole pinned
        // descriptor triple, so a changed rule or asset under a reused id cannot be admitted.
        if (!ordinaryBodyCounterDescriptorsEqual(counter, profile.descriptor)) {
            throw new OrdinaryBodyCounterInitializationError(
                "manifest-invalid",
                profile.descriptor.profileId,
                "Ordinary body counter loader returned an unqualified descriptor",
            )
        }
        return counter
    }

    /** Publish a whole dependency's staged facades at once. Never called on a failed attempt. */
    const publishDependency = (staged: ReadonlyMap<string, OrdinaryBodyCounter>): void => {
        for (const [profileId, counter] of staged) profileCounters.set(profileId, counter)
    }

    const prepareDependency = (dependencyId: string): Promise<OrdinaryCounterPreparationResult> => {
        if (
            dependencyReady(dependencyId) ||
            engineFailures.has(dependencyId) ||
            // A caller-supplied engine is not reloadable; see `injectedDependencies`. An ingress
            // preparing it is a no-op rather than a second, different engine for the same key.
            injectedDependencies.has(dependencyId)
        ) {
            return Promise.resolve(resultFor(dependencyId))
        }
        const existing = inflight.get(dependencyId)
        if (existing) return existing
        const run = (async () => {
            const staged = new Map<string, OrdinaryBodyCounter>()
            try {
                for (const profile of profilesByDependency.get(dependencyId) ?? []) {
                    staged.set(
                        profile.descriptor.profileId,
                        validatePrepared(profile, await profile.load()),
                    )
                }
                // Published only once EVERY facade of this dependency has loaded and validated.
                publishDependency(staged)
            } catch (error) {
                // Nothing is published. A partially loaded dependency admits no facade at all,
                // so `ready:false` and a recorded failure can never coexist with a selectable
                // counter on the same dependency.
                recordFailure(dependencyId, reasonFor(error))
            } finally {
                inflight.delete(dependencyId)
            }
            return resultFor(dependencyId)
        })()
        inflight.set(dependencyId, run)
        return run
    }

    /**
     * CP EP-5's synchronous bounded fallback, reached only from a synchronous consumer that found
     * its dependency unprepared. Returns whether the dependency is now usable.
     */
    const prepareDependencySync = (
        dependencyId: string,
        surface: SynchronousFallbackRecord["surface"],
    ): boolean => {
        if (dependencyReady(dependencyId)) return true
        if (engineFailures.has(dependencyId) || synchronousFallback === false) return false
        // A caller-supplied engine is not reloadable; see `injectedDependencies`.
        if (injectedDependencies.has(dependencyId)) return false
        // F-B — PRECEDENCE, STATED. An async attempt already owns this dependency's outcome. A
        // synchronous consumer cannot wait for it, and must not race it: loading here would
        // initialize the same engine a second time and let the pending completion overwrite an
        // already-published result, so the dependency could report `ready` AND a recorded failure
        // at once. Declining gives this one call the truthful `engine-not-prepared` state it was
        // designed to receive, and the in-flight attempt settles the dependency for every later
        // one. Nothing is lost by declining: the async attempt reads the same pinned bytes, so a
        // failure there is a failure the sync path would reproduce.
        if (inflight.has(dependencyId)) return false
        const profiles = profilesByDependency.get(dependencyId) ?? []
        if (profiles.length === 0) return false
        if (!profiles.every((profile) => typeof profile.loadSync === "function")) return false
        const staged = new Map<string, OrdinaryBodyCounter>()
        try {
            for (const profile of profiles) {
                staged.set(
                    profile.descriptor.profileId,
                    validatePrepared(profile, profile.loadSync!()),
                )
            }
        } catch (error) {
            // F-F — A DECLINE IS NOT A FAILURE, and conflating them is the whole hazard here.
            // `inflight` above guards this registry's own attempt, but the engine cache is
            // MODULE state shared across every registry in the process, so another registry can
            // be mid-construction on this exact artifact. Recording that would cache a terminal
            // engine failure and permanently disable a profile because of a transient schedule.
            // Stay unprepared for this one call; the in-flight attempt settles the dependency.
            if (isEnginePendingElsewhere(error)) return false
            // Staged, so a mid-dependency failure publishes nothing (F-A on the sync path too).
            recordFailure(dependencyId, reasonFor(error))
            return false
        }
        // Past the loaders, nothing here can fail in a way that means "the engine is broken", so
        // this is deliberately OUTSIDE a catch: recording an engine failure because a logger threw
        // would cache a false terminal outcome for a dependency that is in fact ready.
        publishDependency(staged)
        preparedSynchronously.add(dependencyId)
        synchronousFallbackLog.push(Object.freeze({ dependencyId, surface }))
        // Surfaced, not silent: after L1b-ii every ingress prepares, so reaching this line
        // means a consumer was reached before its ingress ran. The count is correct either
        // way — what is wrong is WHERE the work happened.
        logger.warn(
            "Ordinary body counter prepared through the synchronous bounded fallback; an ingress did not prepare it first",
            {
                dependencyId,
                surface,
                profileIds: profiles.map((profile) => profile.descriptor.profileId),
            },
        )
        return true
    }

    if (options.selectedCounterLoader) {
        // EAGER INJECTION, now DESCRIPTOR-DRIVEN (see the option's docblock). Still awaited here,
        // so a caller holding a ready counter keeps its existing construction semantics.
        //
        // THE TRAP THIS AVOIDS. The obvious rewrite resolves the candidate's declared `profileId`
        // against the registered map and SYNTHESIZES a registration when it misses — as the former
        // hardcoded branch effectively did. That makes `validatePrepared` compare the candidate
        // against a descriptor derived from the candidate itself, so the minting rule CAN NEVER
        // FAIL: a mutated-descriptor test goes on passing while discriminating nothing. An injected
        // counter must resolve to a REGISTERED profile or be refused.
        const declaredProfileId = options.selectedCounterProfileId ?? null
        let attributedDependencyId: string | null = null
        if (declaredProfileId !== null) {
            const declared = profileRegistrations.get(declaredProfileId)
            if (declared === undefined) {
                throw new TypeError(
                    `Injected ordinary body counter declares profile ${declaredProfileId}, which this registry does not register`,
                )
            }
            attributedDependencyId = declared.descriptor.assetId
        }
        try {
            const candidate = await options.selectedCounterLoader()
            const profileId = declaredProfileId ?? candidate.profileId
            const profile = profileRegistrations.get(profileId)
            if (profile === undefined) {
                throw new TypeError(
                    `Injected ordinary body counter names profile ${profileId}, which this registry does not register`,
                )
            }
            // Set BEFORE validation, so a candidate that resolves but fails the minting rule is
            // still attributed to the dependency it claimed rather than escaping as a defect.
            attributedDependencyId = profile.descriptor.assetId
            publishDependency(
                new Map([
                    [profile.descriptor.profileId, validatePrepared(profile, candidate)],
                ]),
            )
            injectedDependencies.add(profile.descriptor.assetId)
        } catch (error) {
            if (attributedDependencyId === null) {
                // Unattributable: the loader failed before any profile was named, and with more
                // than one registered dependency there is nothing to infer from. Fail closed
                // rather than record the failure against a guessed dependency.
                throw new TypeError(
                    "An injected ordinary body counter loader failed before naming a profile; supply `selectedCounterProfileId` so the failure can be attributed to a dependency" +
                        ` (${reasonFor(error).reason})`,
                )
            }
            recordFailure(attributedDependencyId, reasonFor(error))
        }
    }

    const fallback = (
        reason: string | null,
        fallbackCause: OrdinaryCounterFallbackCause = "no-qualified-profile",
        admission: OrdinaryCounterSelection["admission"] = "unavailable",
    ): OrdinaryCounterSelection =>
        Object.freeze({
            counter: legacy,
            admission,
            basis: "declared-fallback" as const,
            reason,
            fallbackCause,
            evidenceRef: null,
            // A declared fallback selected the LEGACY counter, so no class policy qualified it —
            // including the case where a class proxy matched and its engine then failed, which is
            // reported by `fallbackCause`/`reason`, not by naming a policy that did not supply
            // this count.
            classProxyId: null,
        })

    /**
     * Resolve a qualified association to a prepared counter, or to a truthful declared fallback.
     * An engine that failed to initialize disables the models depending on THAT engine and no
     * others; the failure reason travels with the fallback.
     */
    const selectProfile = (association: QualifiedAssociation): OrdinaryCounterSelection => {
        const { bodyProfileId, admission, evidenceRef, basis, classProxyId } = association
        const dependencyId = dependencyOf(bodyProfileId)
        // A synchronous consumer that reached an unprepared dependency may take the measured
        // bounded fallback rather than silently degrade to legacy arithmetic.
        if (!profileCounters.has(bodyProfileId) && dependencyId !== null) {
            prepareDependencySync(dependencyId, "selection")
        }
        const counter = profileCounters.get(bodyProfileId)
        if (counter) {
            return Object.freeze({
                counter,
                admission,
                basis,
                reason: null,
                fallbackCause: null,
                evidenceRef,
                classProxyId,
            })
        }
        const failure = dependencyId === null ? undefined : engineFailures.get(dependencyId)
        if (failure) {
            return fallback(
                `profile ${bodyProfileId} failed to initialize (${failure.code}): ${failure.reason}`,
                "engine-unavailable",
            )
        }
        if (dependencyId === null) {
            return fallback(
                `profile ${bodyProfileId} is not registered in this process`,
                "engine-unavailable",
            )
        }
        // Registered, sound, and simply not prepared yet: a lifecycle state, not a defect.
        return fallback(
            `profile ${bodyProfileId} is registered but its engine is not prepared in this process`,
            "engine-not-prepared",
        )
    }

    /**
     * A qualified association, resolved WITHOUT touching an engine.
     *
     * Separated from selection so `prepareFor` can ask "what would this identity need?" without
     * the side effect selection now carries (the synchronous bounded fallback). An ingress must be
     * able to prepare asynchronously; if asking cost a synchronous load, the async path would be
     * unreachable by construction.
     */
    type QualifiedAssociation = {
        readonly bodyProfileId: string
        readonly admission: QualifiedAdmission
        readonly evidenceRef: string
        readonly basis: Exclude<OrdinaryCounterSelection["basis"], "declared-fallback">
        /**
         * CP-ctx-058 A4/EP-G — the class POLICY that qualified this association, or `null`.
         *
         * Carried on the association rather than recovered later, because by the time
         * `selectProfile` holds a counter the policy is gone: `bodyProfileId` names the o200k
         * engine a class proxy and an exact registration would BOTH select, so the executable
         * cannot distinguish which step chose it. `basis` records the STEP; this records WHICH
         * policy within it, which is what EP-G's "naming the proxy" requires.
         */
        readonly classProxyId: string | null
    }
    type Resolution =
        | { readonly kind: "association"; readonly value: QualifiedAssociation }
        | { readonly kind: "fallback"; readonly value: OrdinaryCounterSelection }

    const resolveAssociation = (identity: OrdinaryCounterLookupIdentity): Resolution => {
        const route = routes.get(routeKey(identity.providerId, identity.modelId))

        // 1. ROUTE MAPPING. A route that qualifies itself resolves here, without consulting any
        //    reported API identity — the hosted-route case that has no trustworthy one.
        if (route) {
            const own = routeSelfQualification(route)
            if (own) {
                return {
                    kind: "association",
                    value: {
                        bodyProfileId: own.bodyProfileId,
                        admission: own.admission,
                        evidenceRef: own.evidenceRef,
                        basis: "route-qualification",
                        // ⚠ WAS HARDCODED `null`, on the reasoning "a self-qualifying route is
                        // keyed at the route itself, so no class policy participated". That is
                        // true of an EXACT or qualified-proxy route and false of a class-proxy
                        // one, and generalizing from the first case shipped three roster GPT
                        // proxies whose basis text named the o200k EXECUTABLE — the same engine an
                        // exact `gpt-6-astra` registration selects, so the label could not tell
                        // exact-model evidence from a generation-class guess. `routeSelfQualification`
                        // now types this non-null for `class-proxy` and null otherwise.
                        classProxyId: own.classProxyId,
                    },
                }
            }
        }

        // 2. CORROBORATED API IDENTITY. A reported `apiModelId` may select a model registration
        //    ONLY inside a corroboration scope this route actually records. A first-party direct
        //    provider corroborates what it reports; a gateway echoing a familiar model name does
        //    not, and must never inherit that model's qualification.
        const corroboration = route ? route.corroboration : corroborators.get(identity.providerId) ?? null
        const claimedApiModelId = route?.apiModelId ?? identity.apiModelId
        // The gate is whether the corroboration COVERS this claim, not whether a record exists — and
        // "covers" now includes the IDENTITY NAMESPACE. A first-party provider vouches only for the
        // identities it serves, so an `openai` route reporting `claude-opus-5` no longer reaches the
        // Claude registration here; it falls through to the class policy or the declared fallback.
        if (corroboratesReportedApiModelId(corroboration, claimedApiModelId) && claimedApiModelId !== null) {
            const registration = qualified.get(claimedApiModelId)
            const own = registration === undefined ? null : modelQualificationOf(registration)
            if (own) {
                return {
                    kind: "association",
                    value: {
                        bodyProfileId: own.bodyProfileId,
                        admission: own.admission,
                        evidenceRef: own.evidenceRef,
                        basis: "corroborated-model",
                        // ⚠ WAS HARDCODED `null`, on the reasoning "keyed at the corroborated API
                        // identity, which the lookup identity names". True of an EXACT or
                        // qualified-proxy registration and false of a class-proxy one — the same
                        // over-generalization that shipped the L4a defect at the route level, one
                        // door over. The exhibit was Gemini 3.1 Pro, admitted at THIS step on a
                        // POLICY's evidence (a documented genai mapping to the Gemma-4 weights): a
                        // reader handed only `bodyProfileId` would have seen the Gemma-4 executable,
                        // the very engine an exact registration would select.
                        //
                        // L9-U withdrew that model row with the vocabulary it selected, so no
                        // MODEL-level class proxy is registered today and this field resolves null
                        // for every current admission here. The propagation is kept, not reverted:
                        // `modelQualificationOf` types it non-null for `class-proxy` and null
                        // otherwise, so the next model-level class proxy cannot read as exact.
                        // (CP-ctx-058 L10g corrects two defects this sentence carried. There is
                        // ONE route-level class proxy, not three — `openai/gpt-5.6-terra`, the
                        // only one left after L7 measured `gpt-6-astra` and `gpt-5.6-sol` and
                        // promoted both to `exact`; the comment became false without being
                        // edited, which is how it survived. And it resolves at STEP 1 through
                        // `routeSelfQualification`, not step 3: step 3 is where an UNREGISTERED
                        // successor lands on the generation-class pattern. Either way it does
                        // not reach this branch.)
                        classProxyId: own.classProxyId,
                    },
                }
            }
            if (registration) {
                // KNOWN AND DECLINED. Discriminable from "no association at all", because an
                // observation holding a retained modern descriptor must refuse this case
                // specifically rather than read it as a mere preference difference.
                return {
                    kind: "fallback",
                    value: fallback(
                        `model ${claimedApiModelId} is registered but not admitted`,
                        "registered-not-admitted",
                    ),
                }
            }
        }

        // 3. CLASS PROXY. A labelled generation-class match, never promoted to exact-model
        //    validation and never closing that model's qualification cell.
        // A recognizable configured Claude identity may supply a class hint when no API id
        // was reported, but may not bypass that same identity's explicit withdrawal.
        if (
            claimedApiModelId === null &&
            corroboration?.namespace === "claude" &&
            corroboration.scope === "reported-api-model-id" &&
            qualified.get(identity.modelId)?.admission === "unavailable"
        ) {
            return {
                kind: "fallback",
                value: fallback(
                    `model ${identity.modelId} is registered but not admitted`,
                    "registered-not-admitted",
                ),
            }
        }
        for (const policy of classProxies) {
            const context: ClassProxyMatchContext = {
                corroboration,
                claimedApiModelId,
                corroboratedApiModelId: corroboratesReportedApiModelId(
                    corroboration,
                    claimedApiModelId,
                )
                    ? claimedApiModelId
                    : null,
            }
            if (!policy.matches(identity, context)) continue
            return {
                kind: "association",
                value: {
                    bodyProfileId:
                        policy.bodyProfileIdFor?.(identity, context) ?? policy.bodyProfileId,
                    admission: "class-proxy",
                    evidenceRef: policy.evidenceRef,
                    basis: "class-proxy",
                    // THE ONE BRANCH THAT CARRIES A POLICY. `bodyProfileId` names the engine, which
                    // an exact registration could select too; only this says the GENERATION CLASS
                    // chose it, and it is what EP-G's basis text must name instead of the counter.
                    classProxyId: policy.id,
                },
            }
        }

        // 4. DECLARED FALLBACK.
        if (claimedApiModelId === null) {
            return {
                kind: "fallback",
                value: fallback("no corroborated API model identity for this route"),
            }
        }
        if (corroboration && !corroboratesReportedApiModelId(corroboration, claimedApiModelId)) {
            // A corroboration record exists but does not cover this claim. Naming the two causes
            // separately matters: "the evidence we hold is about something else" (scope) and "this
            // provider does not serve that model" (namespace) are different diagnoses, and the second
            // is the one that distinguishes a mis-keyed route from a gateway with no attestation.
            const outsideNamespace =
                corroboration.scope === "reported-api-model-id" && claimedApiModelId !== null
            return {
                kind: "fallback",
                value: fallback(
                    outsideNamespace
                        ? `${identity.providerId} corroborates ${corroboration.namespace} identities; the reported ${claimedApiModelId} is outside that namespace`
                        : `corroboration for ${identity.providerId}/${identity.modelId} is scoped to ${corroboration.scope}, which does not cover the reported API model identity`,
                ),
            }
        }
        return {
            kind: "fallback",
            value: fallback(`no qualified profile for ${identity.providerId}/${identity.modelId}`),
        }
    }

    const selectPreferred = (identity: OrdinaryCounterLookupIdentity): OrdinaryCounterSelection => {
        const resolution = resolveAssociation(identity)
        if (resolution.kind === "fallback") return resolution.value
        // ONE OBJECT, not five positional arguments. Two of the five were bare strings and a
        // third `string | null`, so a transposition would have typechecked — the association is
        // already the exact shape selection needs, and passing it whole makes the wrong call
        // unwritable rather than merely unlikely.
        return selectProfile(resolution.value)
    }

    /** Legacy plus whatever is prepared right now — never a registration without its engine. */
    const executableCounters = (): OrdinaryBodyCounter[] => [legacy, ...profileCounters.values()]

    const registrationFor = (
        descriptor: OrdinaryBodyCounterDescriptor,
    ): OrdinaryCounterProfileRegistration | null => {
        const registration = profileRegistrations.get(descriptor.profileId)
        return registration &&
            ordinaryBodyCounterDescriptorsEqual(registration.descriptor, descriptor)
            ? registration
            : null
    }

    return Object.freeze({
        legacy,
        synchronousFallbacks: () => Object.freeze([...synchronousFallbackLog]),
        selectPreferred,
        resolvePreferred(identity: OrdinaryCounterLookupIdentity) {
            return selectPreferred(identity).counter
        },
        resolveDescriptor(descriptor: OrdinaryBodyCounterDescriptor) {
            const found = executableCounters().find((counter) =>
                ordinaryBodyCounterDescriptorsEqual(counter, descriptor),
            )
            if (found) return found
            // The restore gate (`state.ts:493–508`) CLEARS an epoch whose descriptor does not
            // resolve. An unprepared dependency here would therefore drop a retained modern epoch
            // to legacy arithmetic while looking exactly like ordinary fresh state — §4.1's
            // "failure mode most likely to pass unnoticed". Take the bounded synchronous path
            // rather than lose the epoch; return null only when it genuinely cannot be served.
            const registration = registrationFor(descriptor)
            if (registration === null) return null
            if (!prepareDependencySync(registration.descriptor.assetId, "descriptor-resolution")) {
                return null
            }
            return profileCounters.get(descriptor.profileId) ?? null
        },
        describeDescriptor(descriptor: OrdinaryBodyCounterDescriptor) {
            if (ordinaryBodyCounterDescriptorsEqual(legacy, descriptor)) return legacy
            return registrationFor(descriptor)?.descriptor ?? null
        },
        describeIdentity(identity: OrdinaryCounterLookupIdentity) {
            // Engine-free by construction: `resolveAssociation` exists precisely so a caller can
            // ask "what would this identity need?" without selection's synchronous fallback, and
            // this returns only the association's profile id — never a counter.
            const resolution = resolveAssociation(identity)
            return resolution.kind === "association" ? resolution.value.bodyProfileId : null
        },
        isPrepared(descriptor: OrdinaryBodyCounterDescriptor) {
            if (ordinaryBodyCounterDescriptorsEqual(legacy, descriptor)) return true
            return profileCounters.has(descriptor.profileId)
        },
        async prepareFor(identity: OrdinaryCounterLookupIdentity) {
            const resolution = resolveAssociation(identity)
            if (resolution.kind === "fallback") return null
            const dependencyId = dependencyOf(resolution.value.bodyProfileId)
            return dependencyId === null ? null : await prepareDependency(dependencyId)
        },
        async prepareDescriptor(descriptor: OrdinaryBodyCounterDescriptor) {
            const registration = registrationFor(descriptor)
            return registration === null
                ? null
                : await prepareDependency(registration.descriptor.assetId)
        },
    })
}
