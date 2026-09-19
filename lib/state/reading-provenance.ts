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
    hasLegacyOrdinaryArithmetic,
    parseOrdinaryCounterEpoch,
    requestMatchesOrdinaryReading,
} from "./ordinary-counter-epoch"
import { isAtOrBeforeAnchor } from "./post-management-baseline"
import { LEGACY_ONLY_REGISTRY } from "../accounting/legacy-body-counter"
import { resolveEpochBodyCounter } from "./ordinary-accounting"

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
        // This records preparation, not arithmetic. Epoch validation happens at acceptance.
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
        // CP-ctx-058 L10e — THE FIRST READING'S IDENTITY IS MEMOISED HERE, BY ITS PRODUCER, AND
        // NOWHERE ELSE.
        //
        // WHY IT MOVED. L10d filled the memo at the CONSUMER, on the first attribution that
        // succeeded. That consumer is management- or checkpoint-gated, so in the configuration
        // that actually runs it is first reached well after the session opens — measured over 371
        // production sessions, 79 of the 140 that render topology at all (56.4%) first render
        // AFTER step 32, median step 38. By then this store has already evicted the first
        // reading's record, so there was nothing left for the consumer to capture and the memo
        // never filled for the MAJORITY of the sessions it exists to serve. §7.74 named that
        // residual and set its own reversal condition — "reversible by evidence that sessions
        // first rendering after step 32 are common" — which the audit's census met.
        //
        // The producer has no such gate: it runs on every `chat.params`, so it sees the first
        // record at the moment it is written, before anything can be evicted.
        //
        // THE RULE IS "THE FIRST RECORD THIS STORE HOLDS", not "the first provider reading" —
        // this handler has no message array and cannot ask `findFirstProviderReading`. The two
        // coincide in an ordinary session, and where they DIVERGE the memo is INERT rather than
        // wrong: the consult is keyed by message id, so a memo naming a preparation that never
        // produced usage simply never matches, and the live evidence path answers exactly as it
        // did before. That inertness is what lets a producer-side rule be safe without the
        // consumer's knowledge.
        //
        // IT FOLLOWS THE STORE, deliberately. Size reaches zero only through a deliberate clear
        // (reset, resume, compaction, delete), each of which drops the memo beside it; taking the
        // branch again after such a clear re-establishes the memo for whatever opening the
        // session now has. A cold resume still answers `unknown`, because the reading it asks
        // about predates every record this process holds — the documented limitation is preserved
        // rather than quietly widened.
        //
        // A CONFLICT RETRACTS IT. The handler writes `null` for a message whose retries disagreed
        // about the model; if that message is the one memoised, the identity captured from the
        // FIRST preparation is no longer a fact about who served the reading. The `has(id)` gate
        // in the consult refuses while the record survives, but the record is itself evictable —
        // so without this retraction an evicted conflict would let the memo answer with a guess.
        // Producer-fill makes that ordering reachable (the memo is now filled BEFORE any retry
        // can disagree), which is precisely why the retraction ships with it.
        const wasFirstRecord = observations.size === 0
        observations.set(id, conflict ? null : observation)
        if (conflict) {
            if (state.firstReadingIdentityMemo?.messageId === id) {
                state.firstReadingIdentityMemo = null
            }
        } else if (wasFirstRecord) {
            state.firstReadingIdentityMemo = { messageId: id, identity: observation }
        }
        while (observations.size > MAX_ORDINARY_REQUEST_OBSERVATIONS) {
            observations.delete(observations.keys().next().value!)
        }
    }
}

/** Baseline admission is not evidence of the selected reading's exact API identity. */
function canPreserveLegacyBaseline(
    state: SessionState,
    messages: WithParts[],
    selected: ProviderReadingSelection,
    identity: OrdinaryReadingIdentity,
    epoch: string,
    saved: AcceptedReadingBinding | null,
): boolean {
    const baseline = state.contextAwareness.postManagementBaseline
    if (
        !baseline?.active ||
        !hasLegacyOrdinaryArithmetic(epoch) ||
        !baselineAnchorMatchesOrdinaryIdentity(baseline, messages, identity)
    ) {
        return false
    }
    if (state.acceptedReadingBinding === null) {
        // The existing pre-binding migration knows only incumbent arithmetic and its own anchor.
        return (
            state.ordinaryCounterEpoch === null ||
            hasLegacyOrdinaryArithmetic(state.ordinaryCounterEpoch)
        )
    }
    if (!saved || !hasLegacyOrdinaryArithmetic(state.ordinaryCounterEpoch)) {
        return false
    }
    const source = messages.find((message) => message.info.id === saved.reading.messageId)
    const anchor = messages.find((message) => message.info.id === baseline.anchorMessageId)
    if (
        !source ||
        !bindingMatchesMessage(saved, source) ||
        (anchor?.info.sessionID !== undefined && anchor.info.sessionID !== state.sessionId) ||
        saved.identity.providerId !== identity.providerId
    ) {
        return false
    }
    // A newly known API must equal the saved source's known API; legacy arithmetic alone is
    // not equivalence. An unbound stale reading can retain only provider/alias-scoped HOLD.
    if (
        identity.apiModelId !== null
            ? saved.identity.apiModelId !== identity.apiModelId
            : saved.identity.modelId !== identity.modelId
    ) {
        return false
    }
    return isAtOrBeforeAnchor(
        selected.info.id,
        selected.info.time?.created ?? 0,
        baseline.anchorMessageId,
        baseline.anchorCreatedAt,
    )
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
    const counters = state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY
    let counter = counters.resolvePreferred(identity)
    const active = resolveEpochBodyCounter(state, state.ordinaryCounterEpoch)
    const baseline = state.contextAwareness.postManagementBaseline
    const currentEpoch =
        state.ordinaryReadingIdentity !== null || sameReading ? state.ordinaryCounterEpoch : null
    const legacyEpoch = buildOrdinaryCounterEpoch(identity, counters.legacy)
    const legacyAdmission = legacyEpoch !== null && messageBelongs && !conflicted &&
        canPreserveLegacyBaseline(state, messages, selected, identity, legacyEpoch, saved)
    if (baseline?.active && isAtOrBeforeAnchor(selected.info.id, selected.info.time?.created ?? 0,
        baseline.anchorMessageId, baseline.anchorCreatedAt)) {
        const inActiveArithmetic = active && buildOrdinaryCounterEpoch(identity, active)
        const modelRelation = inActiveArithmetic && classifyOrdinaryEpochRelation(
            currentEpoch, inActiveArithmetic, identity, sameReading && !conflicted,
        )
        if (active && (modelRelation === "same" || modelRelation === "refinement")) counter = active
        else if (currentEpoch === null && legacyAdmission) counter = counters.legacy
    }
    const epoch = buildOrdinaryCounterEpoch(identity, counter)
    if (!epoch) return null
    const binding = bindSelectedReading(state.sessionId, selected, identity, epoch, conflicted)
    // A different reading on resume still re-establishes currency and sanitizes accumulation.
    // The separate legacy HOLD admission below grants no exact identity or epoch equivalence.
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
            messageBelongs &&
            !conflicted &&
            hasLegacyOrdinaryArithmetic(epoch) && legacyAdmission,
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
