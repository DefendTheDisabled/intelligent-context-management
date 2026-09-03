import type {
    OrdinaryReadingIdentity,
    OrdinaryEpochRelation,
    RequestModelObservation,
    SessionState,
    WithParts,
} from "./types"

export const ORDINARY_EPOCH_PREFIX = "ordinary-delta:v1:"
export const LEGACY_STATS_EPOCH = "legacy-unscoped"
export const ORDINARY_EPOCH_MEMBER_MAX_BYTES = 512
export const ORDINARY_EPOCH_TOTAL_MAX_BYTES = 2048

export const LEGACY_BODY_PROFILE_ID = "legacy-claude2"
export const LEGACY_ALGORITHM_REVISION = "0.0.4"
export const LEGACY_ASSET_ID =
    "lock-closure-sha256:f1c647718889aebfa9d138e34ac055f746702565b1c366e98115cacfbae87cc0"
export const LEGACY_STRUCTURE_REVISION = "structure-v1"
export const NO_BRIDGE_REVISION = "none"

export type ClaudeProfileState = "validated" | "provisional"

export interface ClaudeModelRegistration {
    readonly apiModelId: string
    readonly state: ClaudeProfileState
    readonly bodyProfileId?: string
    readonly evidenceRef?: string
}

export const CLAUDE_MODEL_REGISTRATIONS: ReadonlyMap<string, ClaudeModelRegistration> = new Map(
    ["claude-opus-5", "claude-sonnet-5", "claude-fable-5-1"].map((apiModelId) => [
        apiModelId,
        { apiModelId, state: "provisional" },
    ]),
)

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

export function buildOrdinaryCounterEpoch(identity: OrdinaryReadingIdentity): string | null {
    if (!validMember(identity.providerId) || !validMember(identity.modelId)) return null
    if (identity.apiModelId !== null && !validMember(identity.apiModelId)) return null

    const descriptor: OrdinaryCounterDescriptor = {
        providerId: identity.providerId,
        modelIdentity:
            identity.apiModelId === null
                ? `alias:${identity.modelId}`
                : `api:${identity.apiModelId}`,
        bodyProfileId: LEGACY_BODY_PROFILE_ID,
        algorithmRevision: LEGACY_ALGORITHM_REVISION,
        assetId: LEGACY_ASSET_ID,
        structureRevision: LEGACY_STRUCTURE_REVISION,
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

export function classifyOrdinaryEpochRelation(
    currentEpoch: string | null,
    nextEpoch: string,
    identity: OrdinaryReadingIdentity,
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
        sameDescriptor &&
        current.modelIdentity === `alias:${identity.modelId}` &&
        identity.apiModelId !== null &&
        next.modelIdentity === `api:${identity.apiModelId}`
    ) {
        return "refinement"
    }
    return "transition"
}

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

export function hasOrdinaryRequestMismatch(state: SessionState): boolean {
    return (
        state.modelLimitsFor !== null &&
        state.ordinaryReadingIdentity !== null &&
        !requestMatchesOrdinaryReading(state.modelLimitsFor, state.ordinaryReadingIdentity)
    )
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

export function resolveReadingIdentity(
    providerId: string,
    modelId: string,
    request: RequestModelObservation | null,
    previous: OrdinaryReadingIdentity | null,
): OrdinaryReadingIdentity | null {
    if (!validMember(providerId) || !validMember(modelId)) return null
    let apiModelId: string | null = null
    const previousMatches = previous?.providerId === providerId && previous.modelId === modelId
    if (request && request.providerId === providerId && request.modelId === modelId) {
        // A missing later observation is loss of knowledge, not evidence that an accepted exact
        // API-model mapping changed. A genuine alias re-point arrives as a different non-null ID.
        apiModelId = request.apiModelId ?? (previousMatches ? previous.apiModelId : null)
    } else if (previousMatches) {
        apiModelId = previous.apiModelId
    }
    return { providerId, modelId, apiModelId }
}

export function rekeyOrdinaryEpochState(
    state: SessionState,
    fromEpoch: string,
    toEpoch: string,
): void {
    if (state.stats.counterEpoch === fromEpoch) state.stats.counterEpoch = toEpoch
    for (const op of state.stagedOps) {
        if (op.counterEpoch === fromEpoch) op.counterEpoch = toEpoch
    }
    state.ordinaryCounterEpoch = toEpoch
}

/** Reset/stamp numeric totals only immediately before a positive credit. */
export function prepareStatsForPositiveCredit(state: SessionState, credit: number): boolean {
    if (credit <= 0) return false
    const epoch = state.ordinaryCounterEpoch
    if (epoch === null) throw new Error("Ordinary counter epoch is not established")
    if (state.stats.counterEpoch === epoch) return false
    state.stats.manageTokenCounter = 0
    state.stats.totalManageTokens = 0
    state.stats.counterEpoch = epoch
    return true
}

export function isProvisionalAnthropicModel(identity: OrdinaryReadingIdentity): boolean {
    if (identity.providerId !== "anthropic" || identity.apiModelId === null) return false
    return CLAUDE_MODEL_REGISTRATIONS.get(identity.apiModelId)?.state === "provisional"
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
        input.identity.providerId === "anthropic" &&
        (input.identity.apiModelId === null || isProvisionalAnthropicModel(input.identity))
    ) {
        logger.warn("Ordinary accounting is using the provisional legacy Claude counter", {
            source: input.source,
            providerId: input.identity.providerId,
            modelId: input.identity.modelId,
            apiModelId: input.identity.apiModelId,
            counterEpoch: input.counterEpoch,
            reason:
                input.identity.apiModelId === null
                    ? "unresolved-api-model-id"
                    : "provisional-claude-profile",
        })
    }
}
