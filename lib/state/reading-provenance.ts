import type { ProviderReadingSelection } from "../messages/sync"
import {
    isReadingIdentityString as validId,
    selectLastStepFinishIdentity,
} from "../messages/reading-identity"
import type {
    AcceptedReadingBinding,
    OrdinaryReadingIdentity,
    SessionState,
    WithParts,
} from "./types"
import {
    baselineAnchorMatchesOrdinaryIdentity,
    buildOrdinaryCounterEpoch,
    classifyOrdinaryEpochRelation,
    parseOrdinaryCounterEpoch,
    requestMatchesOrdinaryReading,
} from "./ordinary-counter-epoch"

export const MAX_ORDINARY_REQUEST_OBSERVATIONS = 32

function validTime(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function actualReading(message: WithParts): AcceptedReadingBinding["reading"] | null {
    const info = message.info
    if (!validId(info.id)) return null
    const partId = selectLastStepFinishIdentity(message)?.partId
    const time = info.time?.created
    // An actual part ID can identify an otherwise untimed reading; 0 means time unavailable.
    if (!partId && !validTime(time)) return null
    return {
        messageId: info.id,
        ...(partId ? { stepFinishPartId: partId } : {}),
        timeCreated: validTime(time) ? time : 0,
    }
}

/** Validate evidence without refusing the sidecar's unrelated managed representations. */
export function validateAcceptedReadingBinding(
    value: unknown,
    epoch: unknown,
    sessionId?: string | null,
): AcceptedReadingBinding | null {
    if (!value || typeof value !== "object") return null
    const v = value as AcceptedReadingBinding
    const r = v.reading
    const i = v.identity
    const descriptor = parseOrdinaryCounterEpoch(epoch)
    if (!validId(v.sessionId) || (sessionId != null && v.sessionId !== sessionId)) return null
    if (!r || !validId(r.messageId) || !Number.isSafeInteger(r.timeCreated) || r.timeCreated < 0) {
        return null
    }
    if (r.stepFinishPartId !== undefined && !validId(r.stepFinishPartId)) return null
    if (!r.stepFinishPartId && !validTime(r.timeCreated)) return null
    if (!i || !validId(i.providerId) || !validId(i.modelId)) return null
    if (i.apiModelId !== null && !validId(i.apiModelId)) return null
    if (v.conflicted !== undefined && v.conflicted !== true) return null
    if (v.conflicted && i.apiModelId !== null) return null
    if (
        !descriptor ||
        descriptor.providerId !== i.providerId ||
        descriptor.modelIdentity !==
            (i.apiModelId === null ? `alias:${i.modelId}` : `api:${i.apiModelId}`)
    ) {
        return null
    }
    return Object.freeze({
        sessionId: v.sessionId,
        reading: Object.freeze({
            messageId: r.messageId,
            timeCreated: r.timeCreated,
            ...(r.stepFinishPartId ? { stepFinishPartId: r.stepFinishPartId } : {}),
        }),
        identity: Object.freeze({
            providerId: i.providerId,
            modelId: i.modelId,
            apiModelId: i.apiModelId,
        }),
        ...(v.conflicted ? { conflicted: true as const } : {}),
    })
}

/** Available corroborators must agree; a saved part cannot be substituted or silently lost. */
export function bindingMatchesMessage(
    binding: AcceptedReadingBinding,
    message: WithParts,
): boolean {
    const r = actualReading(message)
    const info = message.info as WithParts["info"] & { providerID?: string; modelID?: string }
    return (
        r !== null &&
        info.role === "assistant" &&
        r.messageId === binding.reading.messageId &&
        (info.sessionID === undefined || info.sessionID === binding.sessionId) &&
        info.providerID === binding.identity.providerId &&
        info.modelID === binding.identity.modelId &&
        r.timeCreated === binding.reading.timeCreated &&
        r.stepFinishPartId === binding.reading.stepFinishPartId
    )
}

/** Only corroboratable actual readings earn reusable evidence; a token total alone does not. */
function bindSelectedReading(
    sessionId: string | null,
    selected: ProviderReadingSelection,
    identity: OrdinaryReadingIdentity,
    epoch: string,
    conflicted: boolean,
): AcceptedReadingBinding | null {
    const reading = actualReading(selected.message)
    if (
        !reading ||
        !validId(sessionId) ||
        !validId(selected.info.providerID) ||
        !validId(selected.info.modelID) ||
        (selected.message.info.sessionID !== undefined &&
            selected.message.info.sessionID !== sessionId)
    ) {
        return null
    }
    return validateAcceptedReadingBinding(
        { sessionId, reading, identity, ...(conflicted ? { conflicted: true } : {}) },
        epoch,
        sessionId,
    )
}

/**
 * Forward PREPARATION evidence, not dispatch acknowledgement. A failed preparation may never
 * produce usage; only the later usable-reading selector can install an ordinary epoch/binding.
 * The old installed plugin types do not expose assistantMessageID: this optional structural
 * read is runtime-guarded. No enrollment, event matching, I/O, or provider-payload mutation.
 * Host non-leak rests on explicit native/AI-SDK payload field enumeration, not on Prepared
 * omitting the field (the original StreamInput remains in scope at both lowerings).
 */
export function createReadingProvenanceHandler(sessions: Map<string, SessionState>) {
    return async (
        input: {
            sessionID?: string
            assistantMessageID?: string
            model?: { providerID?: string; id?: string; api?: { id?: unknown } }
        },
        _output?: unknown,
    ): Promise<void> => {
        if (!validId(input.sessionID) || !validId(input.assistantMessageID)) return
        const state = sessions.get(input.sessionID)
        if (!state || state.sessionId !== input.sessionID) return
        const model = input.model
        if (!model || !validId(model.providerID) || !validId(model.id) || !validId(model.api?.id)) {
            return
        }
        const observation = Object.freeze({
            providerId: model.providerID,
            modelId: model.id,
            apiModelId: model.api.id,
        })
        if (!buildOrdinaryCounterEpoch(observation)) return
        const id = input.assistantMessageID
        const observations = state.ordinaryRequestObservations
        const previous = observations.get(id)
        // chat.params runs per retry; message identity is processor-stable. Repeated equal
        // preparation is idempotent; conflicting model observations cannot label its usage.
        const accepted = state.acceptedReadingBinding
        const sameMessage = accepted?.reading.messageId === id
        const conflict =
            (observations.has(id) &&
                (previous === null || JSON.stringify(previous) !== JSON.stringify(observation))) ||
            (sameMessage &&
                (accepted.conflicted ||
                    accepted.identity.providerId !== observation.providerId ||
                    accepted.identity.modelId !== observation.modelId ||
                    (accepted.identity.apiModelId !== null &&
                        accepted.identity.apiModelId !== observation.apiModelId)))
        observations.set(id, conflict ? null : observation)
        while (observations.size > MAX_ORDINARY_REQUEST_OBSERVATIONS) {
            observations.delete(observations.keys().next().value!)
        }
    }
}

/** Pure reading-specific resolution. Current request identity is used ONLY for the mismatch result. */
export function observeReadingCurrency(
    state: SessionState,
    messages: WithParts[],
    selected: ProviderReadingSelection,
) {
    const saved = validateAcceptedReadingBinding(
        state.acceptedReadingBinding,
        state.ordinaryCounterEpoch,
        state.sessionId,
    )
    const sameReading = saved !== null && bindingMatchesMessage(saved, selected.message)
    const messageBelongs =
        selected.message.info.sessionID === undefined ||
        selected.message.info.sessionID === state.sessionId
    const forward = state.ordinaryRequestObservations.get(selected.info.id)
    const forwardMatches =
        forward != null &&
        selected.info.providerID === forward.providerId &&
        selected.info.modelID === forward.modelId &&
        messageBelongs
    const conflicted =
        forward === null ||
        (saved !== null &&
            saved.reading.messageId === selected.info.id &&
            saved.conflicted === true) ||
        (forward !== undefined && !forwardMatches) ||
        (sameReading &&
            saved.identity.apiModelId !== null &&
            forwardMatches &&
            saved.identity.apiModelId !== forward.apiModelId)
    const identity: OrdinaryReadingIdentity = {
        providerId: selected.info.providerID || "unknown-provider",
        modelId: selected.info.modelID || "unknown-model",
        apiModelId: conflicted
            ? null
            : forwardMatches
              ? forward.apiModelId
              : sameReading
                ? saved.identity.apiModelId
                : null,
    }
    const epoch = buildOrdinaryCounterEpoch(identity)
    if (!epoch) return null
    const binding = bindSelectedReading(state.sessionId, selected, identity, epoch, conflicted)
    // On resume the saved binding must be corroborated before its numeric continuity is used.
    // In-process state was already accepted; a different reading can legitimately share its epoch.
    const currentEpoch =
        state.ordinaryReadingIdentity !== null || sameReading ? state.ordinaryCounterEpoch : null
    const relation = classifyOrdinaryEpochRelation(
        currentEpoch,
        epoch,
        identity,
        sameReading && !conflicted,
    )
    return {
        identity,
        epoch,
        relation,
        binding,
        requestMismatch:
            state.modelLimitsFor !== null &&
            !requestMatchesOrdinaryReading(state.modelLimitsFor, identity),
        preserveLegacyBaseline:
            relation === "unestablished" &&
            // An uncorroborated saved binding is not the old pre-binding legacy migration.
            state.acceptedReadingBinding === null &&
            baselineAnchorMatchesOrdinaryIdentity(
                state.contextAwareness.postManagementBaseline,
                messages,
                identity,
            ),
    }
}

export function sameAcceptedReadingBinding(
    a: AcceptedReadingBinding | null,
    b: AcceptedReadingBinding | null,
): boolean {
    return JSON.stringify(a) === JSON.stringify(b)
}

/** Early rejection, not authorization: no-ID alias compatibility still needs the actual owner. */
export function hasKnownOwningRequestMismatch(
    state: SessionState,
    messageId: string,
    reading = state.ordinaryReadingIdentity,
): boolean {
    if (!reading || !validId(messageId)) return true
    const forward = state.ordinaryRequestObservations.get(messageId)
    if (state.ordinaryRequestObservations.has(messageId)) {
        return (
            !forward ||
            reading.apiModelId === null ||
            forward.providerId !== reading.providerId ||
            forward.apiModelId !== reading.apiModelId
        )
    }
    if (reading.apiModelId === null) return false
    // Completed-reading sweep/re-application can use its own corroborated saved binding.
    // An unbound NEW response cannot authorize an exact→unresolved currency transition.
    const saved = validateAcceptedReadingBinding(
        state.acceptedReadingBinding,
        state.ordinaryCounterEpoch,
        state.sessionId,
    )
    return (
        !saved ||
        saved.reading.messageId !== messageId ||
        saved.identity.providerId !== reading.providerId ||
        saved.identity.apiModelId !== reading.apiModelId
    )
}

/**
 * Post-request apply authority. The invocation's explicit ID selects forward preparation, never
 * global modelLimitsFor (which auxiliary system hooks may overwrite). Available raw corroborators
 * must agree. With no forward evidence, only the same completed binding or actual unresolved
 * provider/alias continuity qualifies; system/catalog API metadata cannot upgrade that guarantee.
 */
export function owningRequestMatchesReading(
    state: SessionState,
    messageId: string,
    owner: WithParts | null,
    reading = state.ordinaryReadingIdentity,
): boolean {
    if (!owner || !reading || hasKnownOwningRequestMismatch(state, messageId, reading)) {
        return false
    }
    const info = owner.info as WithParts["info"] & { providerID?: string; modelID?: string }
    if (
        info.id !== messageId ||
        info.role !== "assistant" ||
        (state.sessionId !== null &&
            info.sessionID !== undefined &&
            info.sessionID !== state.sessionId)
    ) {
        return false
    }
    const forward = state.ordinaryRequestObservations.get(messageId)
    if (forward) {
        // The actual response must be in the baseline's view. Its missing tool-part identity
        // may still take CB-3's attribution degrade; a missing response cannot stand in for it.
        return (
            (info?.providerID === undefined || info.providerID === forward.providerId) &&
            (info?.modelID === undefined || info.modelID === forward.modelId)
        )
    }
    if (!validId(info.providerID) || !validId(info.modelID)) return false
    const saved = validateAcceptedReadingBinding(
        state.acceptedReadingBinding,
        state.ordinaryCounterEpoch,
        state.sessionId,
    )
    if (saved && bindingMatchesMessage(saved, owner)) return true
    return (
        reading.apiModelId === null &&
        info.providerID === reading.providerId &&
        info.modelID === reading.modelId
    )
}
