import {
    OrdinaryBodyCounterInitializationError,
    ordinaryBodyCounterDescriptorsEqual,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterLookupIdentity,
    type OrdinaryCounterRegistry,
} from "./ordinary-body-counter.js"
import {
    loadSelectedCtokV5OpusCounter,
    SELECTED_CTOK_V5_OPUS_ARTIFACT,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
} from "./selected-ctok-v5-opus.js"

import { CLAUDE_MODEL_REGISTRATIONS, type ClaudeModelRegistration } from "./model-registrations.js"

export interface OrdinaryCounterRegistryLogger {
    warn(message: string, details: unknown): void
}

export interface OrdinaryCounterRegistryOptions {
    readonly legacyCounter: OrdinaryBodyCounter
    readonly logger: OrdinaryCounterRegistryLogger
    readonly selectedCounterLoader?: () => Promise<OrdinaryBodyCounter>
    readonly registrations?: ReadonlyMap<string, ClaudeModelRegistration>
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
 * complete legacy-only registry; operation-time selected-counter failures are never caught here and
 * therefore cannot return a legacy number under modern metadata.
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

    assertImmutableCounter(legacy, "Legacy")
    if (ordinaryBodyCounterDescriptorsEqual(legacy, SELECTED_CTOK_V5_OPUS_DESCRIPTOR)) {
        throw new TypeError(
            "Legacy ordinary body counter must not use the selected modern descriptor",
        )
    }

    let selected: OrdinaryBodyCounter | null = null
    try {
        const candidate = await selectedCounterLoader()
        assertImmutableCounter(candidate, "Selected")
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

    return Object.freeze({
        legacy,
        resolvePreferred(identity: OrdinaryCounterLookupIdentity) {
            const registration = identity.apiModelId === null ? undefined : qualified.get(identity.apiModelId)
            return selectedAtInitialization !== null &&
                identity.providerId === "anthropic" &&
                registration?.apiModelId === identity.apiModelId &&
                registration?.state === "validated" &&
                registration.bodyProfileId === selectedAtInitialization.profileId &&
                typeof registration.evidenceRef === "string" && registration.evidenceRef.length > 0
                ? selectedAtInitialization
                : legacy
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
