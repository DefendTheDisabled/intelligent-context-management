import {
    OrdinaryBodyCounterInitializationError,
    ordinaryBodyCounterDescriptorsEqual,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterFallbackCause,
    type OrdinaryCounterLookupIdentity,
    type OrdinaryCounterRegistry,
    type OrdinaryCounterSelection,
} from "./ordinary-body-counter.js"
import {
    loadSelectedCtokV5OpusCounter,
    SELECTED_CTOK_V5_OPUS_ARTIFACT,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
} from "./selected-ctok-v5-opus.js"

import {
    CLAUDE_MODEL_REGISTRATIONS,
    corroboratesReportedApiModelId,
    isQualifiedRegistration,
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
 * Empty in production until A3 registers the GPT generation class.
 */
export interface ClassProxyPolicy {
    readonly id: string
    readonly bodyProfileId: string
    readonly evidenceRef: string
    matches(identity: OrdinaryCounterLookupIdentity): boolean
}

export interface OrdinaryCounterRegistryOptions {
    readonly legacyCounter: OrdinaryBodyCounter
    readonly logger: OrdinaryCounterRegistryLogger
    readonly selectedCounterLoader?: () => Promise<OrdinaryBodyCounter>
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
    const selectedCounterLoader =
        options.selectedCounterLoader ?? loadSelectedCtokV5OpusCounter
    // Snapshot qualification before await as well as runtime dependencies. A rollback can
    // prohibit NEW selection while resolveDescriptor still serves an already-active HOLD.
    const qualified = new Map(Array.from(options.registrations ?? CLAUDE_MODEL_REGISTRATIONS,
        ([key, registration]) => [key, Object.freeze({ ...registration })] as const))
    const routes = new Map(Array.from(options.routes ?? ROUTE_REGISTRATIONS,
        ([key, route]) => [key, Object.freeze({ ...route })] as const))
    const corroborators = new Map(options.providerCorroboration ?? PROVIDER_CORROBORATION)
    const classProxies = Object.freeze([...(options.classProxies ?? [])])
    // Validate every route's optional trio as a complete group BEFORE any lookup can consult a
    // half-qualified route. A registration defect fails construction, not a live count.
    for (const route of routes.values()) routeSelfQualification(route)

    assertImmutableCounter(legacy, "Legacy")
    if (ordinaryBodyCounterDescriptorsEqual(legacy, SELECTED_CTOK_V5_OPUS_DESCRIPTOR)) {
        throw new TypeError(
            "Legacy ordinary body counter must not use the selected modern descriptor",
        )
    }

    let selected: OrdinaryBodyCounter | null = null
    /** Per-dependency failure: recorded against the profile so unrelated engines stay usable. */
    const engineFailures = new Map<string, { code: string; reason: string }>()
    try {
        const candidate = await selectedCounterLoader()
        assertImmutableCounter(candidate, "Selected")
        // The minting rule, enforced: a profileId is admitted only alongside its whole pinned
        // descriptor triple, so a changed rule or asset under a reused id cannot be admitted.
        if (!ordinaryBodyCounterDescriptorsEqual(candidate, SELECTED_CTOK_V5_OPUS_DESCRIPTOR)) {
            throw new OrdinaryBodyCounterInitializationError(
                "manifest-invalid",
                SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
                "Selected ordinary body counter loader returned an unqualified descriptor",
            )
        }
        selected = candidate
    } catch (error) {
        const failure = reasonFor(error)
        engineFailures.set(SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId, failure)
        logger.warn(
            "Modern ordinary body counter unavailable; using the legacy counter for every model",
            {
                profileId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
                asset: SELECTED_CTOK_V5_OPUS_ARTIFACT.file,
                expectedSha256: SELECTED_CTOK_V5_OPUS_ARTIFACT.sha256,
                reasonCode: failure.code,
                reason: failure.reason,
                action: "Verify the packaged CP-ctx-053 runtime assets and rebuild ICM",
            },
        )
    }

    const selectedAtInitialization = selected
    const counters = selectedAtInitialization
        ? Object.freeze([legacy, selectedAtInitialization] as const)
        : Object.freeze([legacy] as const)
    /** profileId -> prepared counter. One modern entry today; A2/A3 add their facades here. */
    const profileCounters = new Map<string, OrdinaryBodyCounter>()
    if (selectedAtInitialization) {
        profileCounters.set(selectedAtInitialization.profileId, selectedAtInitialization)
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
        })

    /**
     * Resolve a qualified association to a prepared counter, or to a truthful declared fallback.
     * An engine that failed to initialize disables the models depending on THAT engine and no
     * others; the failure reason travels with the fallback.
     */
    const selectProfile = (
        bodyProfileId: string,
        admission: QualifiedAdmission,
        evidenceRef: string,
        basis: Exclude<OrdinaryCounterSelection["basis"], "declared-fallback">,
    ): OrdinaryCounterSelection => {
        const counter = profileCounters.get(bodyProfileId)
        if (counter) {
            return Object.freeze({
                counter,
                admission,
                basis,
                reason: null,
                fallbackCause: null,
                evidenceRef,
            })
        }
        const failure = engineFailures.get(bodyProfileId)
        return fallback(
            failure
                ? `profile ${bodyProfileId} failed to initialize (${failure.code}): ${failure.reason}`
                : `profile ${bodyProfileId} is not available in this process`,
            "engine-unavailable",
        )
    }

    const selectPreferred = (identity: OrdinaryCounterLookupIdentity): OrdinaryCounterSelection => {
        const route = routes.get(routeKey(identity.providerId, identity.modelId))

        // 1. ROUTE MAPPING. A route that qualifies itself resolves here, without consulting any
        //    reported API identity — the hosted-route case that has no trustworthy one.
        if (route) {
            const own = routeSelfQualification(route)
            if (own) {
                return selectProfile(
                    own.bodyProfileId,
                    own.admission,
                    own.evidenceRef,
                    "route-qualification",
                )
            }
        }

        // 2. CORROBORATED API IDENTITY. A reported `apiModelId` may select a model registration
        //    ONLY inside a corroboration scope this route actually records. A first-party direct
        //    provider corroborates what it reports; a gateway echoing a familiar model name does
        //    not, and must never inherit that model's qualification.
        const corroboration = route ? route.corroboration : corroborators.get(identity.providerId) ?? null
        const claimedApiModelId = route?.apiModelId ?? identity.apiModelId
        // The gate is whether the corroboration COVERS this claim, not whether a record exists.
        if (corroboratesReportedApiModelId(corroboration) && claimedApiModelId !== null) {
            const registration = qualified.get(claimedApiModelId)
            if (isQualifiedRegistration(registration)) {
                return selectProfile(
                    registration.bodyProfileId,
                    registration.admission,
                    registration.evidenceRef,
                    "corroborated-model",
                )
            }
            if (registration) {
                // KNOWN AND DECLINED. Discriminable from "no association at all", because an
                // observation holding a retained modern descriptor must refuse this case
                // specifically rather than read it as a mere preference difference.
                return fallback(
                    `model ${claimedApiModelId} is registered but not admitted`,
                    "registered-not-admitted",
                )
            }
        }

        // 3. CLASS PROXY. A labelled generation-class match, never promoted to exact-model
        //    validation and never closing that model's qualification cell.
        for (const policy of classProxies) {
            if (!policy.matches(identity)) continue
            return selectProfile(
                policy.bodyProfileId,
                "class-proxy",
                policy.evidenceRef,
                "class-proxy",
            )
        }

        // 4. DECLARED FALLBACK.
        if (claimedApiModelId === null) {
            return fallback("no corroborated API model identity for this route")
        }
        if (corroboration && !corroboratesReportedApiModelId(corroboration)) {
            // A corroboration record exists but does not cover model identity. Naming this
            // separately matters: it is the difference between "we have no evidence" and "the
            // evidence we hold is about something else".
            return fallback(
                `corroboration for ${identity.providerId}/${identity.modelId} is scoped to ${corroboration.scope}, which does not cover the reported API model identity`,
            )
        }
        return fallback(`no qualified profile for ${identity.providerId}/${identity.modelId}`)
    }

    return Object.freeze({
        legacy,
        selectPreferred,
        resolvePreferred(identity: OrdinaryCounterLookupIdentity) {
            return selectPreferred(identity).counter
        },
        resolveDescriptor(descriptor: OrdinaryBodyCounterDescriptor) {
            return (
                counters.find((counter) =>
                    ordinaryBodyCounterDescriptorsEqual(counter, descriptor),
                ) ?? null
            )
        },
    })
}
