import type {
    OrdinaryReadingIdentity,
    OrdinaryEpochRelation,
    RequestModelObservation,
    SessionState,
    WithParts,
} from "./types"
import type { OrdinaryBodyCounterDescriptor } from "../accounting/ordinary-body-counter"
import {
    LEGACY_BODY_COUNTER,
    LEGACY_BODY_PROFILE_ID,
    LEGACY_ALGORITHM_REVISION,
    LEGACY_ASSET_ID,
} from "../accounting/legacy-body-counter"
import { MODEL_REGISTRATIONS, PROVIDER_CORROBORATION } from "../accounting/model-registrations"
export { MODEL_REGISTRATIONS } from "../accounting/model-registrations"
export type { ModelAdmission, ModelProfileRegistration } from "../accounting/model-registrations"
export { LEGACY_BODY_PROFILE_ID, LEGACY_ALGORITHM_REVISION, LEGACY_ASSET_ID } from "../accounting/legacy-body-counter"

export const ORDINARY_EPOCH_PREFIX = "ordinary-delta:v1:"
export const LEGACY_STATS_EPOCH = "legacy-unscoped"
export const ORDINARY_EPOCH_MEMBER_MAX_BYTES = 512
export const ORDINARY_EPOCH_TOTAL_MAX_BYTES = 2048

export const LEGACY_STRUCTURE_REVISION = "structure-v1"
// B1's per-message floor(0.8 R) stays in replayed-reasoning.ts. This revision adds
// typed removal and the application guard; neither v1 nor the unlanded hotfix's v2
// amounts may be relabelled as this arithmetic.
export { GUARDED_STRUCTURE_REVISION } from "../accounting/removal-guard"
import { GUARDED_STRUCTURE_REVISION } from "../accounting/removal-guard"
export function isKnownStructureRevision(value: string): boolean {
    return value === LEGACY_STRUCTURE_REVISION || value === GUARDED_STRUCTURE_REVISION
}
export const NO_BRIDGE_REVISION = "none"

export interface OrdinaryCounterDescriptor {
    providerId: string
    modelIdentity: string
    bodyProfileId: string
    algorithmRevision: string
    assetId: string
    structureRevision: string
    bridgeRevision: string
}

function utf8Bytes(value: string): number {
    return new TextEncoder().encode(value).byteLength
}

function validMember(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        utf8Bytes(value) <= ORDINARY_EPOCH_MEMBER_MAX_BYTES
    )
}

export function buildOrdinaryCounterEpoch(
    identity: OrdinaryReadingIdentity,
    body: OrdinaryBodyCounterDescriptor = LEGACY_BODY_COUNTER,
    structureRevision = GUARDED_STRUCTURE_REVISION,
): string | null {
    if (!isKnownStructureRevision(structureRevision)) return null
    if (!validMember(identity.providerId) || !validMember(identity.modelId)) return null
    if (identity.apiModelId !== null && !validMember(identity.apiModelId)) return null

    const descriptor: OrdinaryCounterDescriptor = {
        providerId: identity.providerId,
        modelIdentity:
            identity.apiModelId === null
                ? `alias:${identity.modelId}`
                : `api:${identity.apiModelId}`,
        bodyProfileId: body.profileId,
        algorithmRevision: body.algorithmRevision,
        assetId: body.assetId,
        structureRevision,
        bridgeRevision: NO_BRIDGE_REVISION,
    }
    const members = [
        descriptor.providerId,
        descriptor.modelIdentity,
        descriptor.bodyProfileId,
        descriptor.algorithmRevision,
        descriptor.assetId,
        descriptor.structureRevision,
        descriptor.bridgeRevision,
    ]
    if (!members.every(validMember)) return null
    const epoch = ORDINARY_EPOCH_PREFIX + JSON.stringify(members)
    return utf8Bytes(epoch) <= ORDINARY_EPOCH_TOTAL_MAX_BYTES ? epoch : null
}

export function parseOrdinaryCounterEpoch(value: unknown): OrdinaryCounterDescriptor | null {
    if (
        typeof value !== "string" ||
        !value.startsWith(ORDINARY_EPOCH_PREFIX) ||
        utf8Bytes(value) > ORDINARY_EPOCH_TOTAL_MAX_BYTES
    ) {
        return null
    }

    let parsed: unknown
    try {
        parsed = JSON.parse(value.slice(ORDINARY_EPOCH_PREFIX.length))
    } catch {
        return null
    }
    if (!Array.isArray(parsed) || parsed.length !== 7 || !parsed.every(validMember)) return null
    const [
        providerId,
        modelIdentity,
        bodyProfileId,
        algorithmRevision,
        assetId,
        structureRevision,
        bridgeRevision,
    ] = parsed
    if (!modelIdentity.startsWith("api:") && !modelIdentity.startsWith("alias:")) return null
    if (modelIdentity === "api:" || modelIdentity === "alias:") return null

    const descriptor: OrdinaryCounterDescriptor = {
        providerId,
        modelIdentity,
        bodyProfileId,
        algorithmRevision,
        assetId,
        structureRevision,
        bridgeRevision,
    }
    return ORDINARY_EPOCH_PREFIX + JSON.stringify(parsed) === value ? descriptor : null
}

export function isValidOrdinaryCounterEpoch(value: unknown): value is string {
    return parseOrdinaryCounterEpoch(value) !== null
}

/** Old bare epochs prove at most their arithmetic, never the model of any reading. */
export function hasLegacyOrdinaryArithmetic(epoch: unknown): boolean {
    const d = parseOrdinaryCounterEpoch(epoch)
    return (
        d !== null &&
        d.bodyProfileId === LEGACY_BODY_PROFILE_ID &&
        d.algorithmRevision === LEGACY_ALGORITHM_REVISION &&
        d.assetId === LEGACY_ASSET_ID &&
        d.structureRevision === LEGACY_STRUCTURE_REVISION &&
        d.bridgeRevision === NO_BRIDGE_REVISION
    )
}

export function assertValidOrdinaryEpochTotals(
    value: unknown,
): asserts value is Record<string, { manageTokenCounter: number; totalManageTokens: number }> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("stats.epochTotals is not an object")
    }
    for (const [epoch, totals] of Object.entries(value)) {
        if (!isValidOrdinaryCounterEpoch(epoch) || hasLegacyOrdinaryArithmetic(epoch)) {
            throw new Error("stats.epochTotals key is not a canonical modern epoch")
        }
        if (
            !totals ||
            typeof totals !== "object" ||
            !Number.isSafeInteger((totals as any).manageTokenCounter) ||
            (totals as any).manageTokenCounter < 0 ||
            !Number.isSafeInteger((totals as any).totalManageTokens) ||
            (totals as any).totalManageTokens < 0
        ) {
            throw new Error("stats.epochTotals value is not a nonnegative integer pair")
        }
    }
}

export function classifyOrdinaryEpochRelation(
    currentEpoch: string | null,
    nextEpoch: string,
    identity: OrdinaryReadingIdentity,
    sameReading = false,
): OrdinaryEpochRelation {
    if (currentEpoch === null) return "unestablished"
    if (currentEpoch === nextEpoch) return "same"

    const current = parseOrdinaryCounterEpoch(currentEpoch)
    const next = parseOrdinaryCounterEpoch(nextEpoch)
    if (!current || !next) return "transition"
    const sameDescriptor =
        current.providerId === next.providerId &&
        current.bodyProfileId === next.bodyProfileId &&
        current.algorithmRevision === next.algorithmRevision &&
        current.assetId === next.assetId &&
        current.structureRevision === next.structureRevision &&
        current.bridgeRevision === next.bridgeRevision
    if (
        sameReading &&
        sameDescriptor &&
        current.modelIdentity === `alias:${identity.modelId}` &&
        identity.apiModelId !== null &&
        next.modelIdentity === `api:${identity.apiModelId}`
    ) {
        return "refinement"
    }
    return "transition"
}

/** Best-available decision screening, NOT authority for an in-response apply; see reading-provenance. */
export function requestMatchesOrdinaryReading(
    request: RequestModelObservation | null,
    reading: OrdinaryReadingIdentity | null,
): boolean {
    if (!request || !reading || request.providerId !== reading.providerId) return false
    if (request.apiModelId !== null && reading.apiModelId !== null) {
        return request.apiModelId === reading.apiModelId
    }
    return request.modelId === reading.modelId
}

export function hasStaleOrdinaryEpochOperation(state: SessionState): boolean {
    return state.stagedOps.some(
        (operation) =>
            state.ordinaryCounterEpoch === null ||
            operation.counterEpoch !== state.ordinaryCounterEpoch,
    )
}

export function baselineAnchorMatchesOrdinaryIdentity(
    baseline: SessionState["contextAwareness"]["postManagementBaseline"],
    messages: readonly WithParts[],
    identity: OrdinaryReadingIdentity,
): boolean {
    if (!baseline?.active) return false
    const anchor = messages.find((message) => message.info.id === baseline.anchorMessageId)
    if (anchor?.info.role !== "assistant") return false
    const info = anchor.info as { providerID?: string; modelID?: string }
    return info.providerID === identity.providerId && info.modelID === identity.modelId
}

export function rekeyOrdinaryEpochState(
    state: SessionState,
    fromEpoch: string,
    toEpoch: string,
): void {
    if (state.stats.counterEpoch === fromEpoch) state.stats.counterEpoch = toEpoch
    if (state.stats.epochTotals?.[fromEpoch]) {
        const totals = state.stats.epochTotals[fromEpoch]
        state.stats.epochTotals = { ...state.stats.epochTotals, [toEpoch]: totals }
        delete state.stats.epochTotals[fromEpoch]
    }
    for (const op of state.stagedOps) {
        if (op.counterEpoch === fromEpoch) op.counterEpoch = toEpoch
    }
    state.ordinaryCounterEpoch = toEpoch
}

/** Reset/stamp before positive credit, or retain the epoch an accepted correction already installed. */
export function prepareStatsForPositiveCredit(state: SessionState, credit: number, acceptedEpoch?: string): boolean {
    if (credit <= 0 && (acceptedEpoch === undefined || acceptedEpoch === state.stats.counterEpoch)) return false
    if (acceptedEpoch !== undefined && acceptedEpoch !== state.ordinaryCounterEpoch) throw new Error("Accepted statistics epoch changed before installation")
    const epoch = state.ordinaryCounterEpoch
    if (epoch === null) throw new Error("Ordinary counter epoch is not established")
    if (state.stats.counterEpoch === epoch) return false
    if (
        state.stats.counterEpoch &&
        isValidOrdinaryCounterEpoch(state.stats.counterEpoch) &&
        !hasLegacyOrdinaryArithmetic(state.stats.counterEpoch)
    ) {
        state.stats.epochTotals = {
            ...state.stats.epochTotals,
            [state.stats.counterEpoch]: {
                manageTokenCounter: state.stats.manageTokenCounter,
                totalManageTokens: state.stats.totalManageTokens,
            },
        }
    }
    const resumed = state.stats.epochTotals?.[epoch]
    state.stats.manageTokenCounter = resumed?.manageTokenCounter ?? 0
    state.stats.totalManageTokens = resumed?.totalManageTokens ?? 0
    state.stats.counterEpoch = epoch
    return true
}

/**
 * CP-ctx-058 A1: an identity whose model IS registered in the GLOBAL table but carries no admitted
 * profile. Generalized from the retired Anthropic-only `provisional` state — admission decides, not
 * provider.
 *
 * DIAGNOSTIC ONLY. Do NOT gate a counter decision on this. It reads the global registration tables,
 * so it knows nothing about which association a given registry instance actually resolved, and it
 * will contradict a route that qualified itself: same route, same executable, same admission, but a
 * different answer according to which API name the provider happened to echo. That defect was live
 * in `decideObservationCounter` and was corrected by deriving the gate from
 * `selectPreferred(...).fallbackCause === "registered-not-admitted"` instead. An admission decision
 * belongs to the registry that made the selection; this predicate only colours a log line.
 *
 * It stays scoped to corroborating providers because only they establish that a reported
 * `apiModelId` names the backing model at all; an echoed name on a gateway is not a registration
 * claim to contradict.
 */
export function isUnadmittedRegisteredModel(identity: OrdinaryReadingIdentity): boolean {
    if (identity.apiModelId === null) return false
    if (!PROVIDER_CORROBORATION.has(identity.providerId)) return false
    return MODEL_REGISTRATIONS.get(identity.apiModelId)?.admission === "unavailable"
}

interface OrdinaryEpochLogger {
    debug(message: string, details?: unknown): void
    warn(message: string, details?: unknown): void
}

/** One structured observability contract for enabled, overflow-only, and sweep transitions. */
export function logOrdinaryEpochObservation(
    logger: OrdinaryEpochLogger,
    input: {
        source: "ordinary-accounting" | "overflow-only" | "sweep"
        relation: OrdinaryEpochRelation
        requestMismatch: boolean
        identity: OrdinaryReadingIdentity
        counterEpoch: string
    },
): void {
    if (input.relation === "same" && !input.requestMismatch) return
    logger.debug("Ordinary counter epoch observed", {
        source: input.source,
        relation: input.relation,
        requestMismatch: input.requestMismatch,
        providerId: input.identity.providerId,
        modelId: input.identity.modelId,
        apiModelId: input.identity.apiModelId,
        counterEpoch: input.counterEpoch,
    })
    if (
        input.relation !== "same" &&
        PROVIDER_CORROBORATION.has(input.identity.providerId) &&
        (input.identity.apiModelId === null || isUnadmittedRegisteredModel(input.identity))
    ) {
        logger.warn("Ordinary accounting is using the declared fallback counter", {
            source: input.source,
            providerId: input.identity.providerId,
            modelId: input.identity.modelId,
            apiModelId: input.identity.apiModelId,
            counterEpoch: input.counterEpoch,
            reason:
                input.identity.apiModelId === null
                    ? "unresolved-api-model-id"
                    : "unadmitted-model-profile",
        })
    }
}
