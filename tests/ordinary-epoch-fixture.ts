import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch"
import {
    bindingMatchesMessage,
    createReadingProvenanceHandler,
    validateAcceptedReadingBinding,
} from "../lib/state/reading-provenance"
import { selectProviderReading } from "../lib/messages/sync"
import type {
    OrdinaryReadingIdentity,
    ProviderReadingIdentity,
    RequestModelObservation,
    SessionState,
    WithParts,
} from "../lib/state/types"
import type { QueueCurrencyIdentity } from "../lib/state/staged-queue"
import { createSessionState as createRawSessionState } from "../lib/state/state"

export const TEST_ORDINARY_READING: OrdinaryReadingIdentity = {
    providerId: "unknown-provider",
    modelId: "unknown-model",
    apiModelId: null,
}

export const TEST_REQUEST_OBSERVATION: RequestModelObservation = {
    ...TEST_ORDINARY_READING,
}

export const TEST_ORDINARY_EPOCH = buildOrdinaryCounterEpoch(TEST_ORDINARY_READING)!

/** Use the real optional-ID hook contract, never modelLimitsFor as historical evidence. */
export function observeTestReadingRequest(state: SessionState, messageId: string, identity: OrdinaryReadingIdentity): Promise<void> {
    state.sessionId ??= "ses_epoch_fixture"
    return createReadingProvenanceHandler(new Map([[state.sessionId, state]]))({
        sessionID: state.sessionId, assistantMessageID: messageId,
        model: { providerID: identity.providerId, id: identity.modelId, api: { id: identity.apiModelId } },
    })
}

export const TEST_ORDINARY_CURRENCY = {
    identity: TEST_ORDINARY_READING,
    epoch: TEST_ORDINARY_EPOCH,
    relation: "same" as const,
    requestMismatch: false,
    preserveLegacyBaseline: true,
    binding: null,
}

export function testQueueCurrency(reading: ProviderReadingIdentity): QueueCurrencyIdentity {
    return {
        ordinaryCounterId: "provider-usage",
        ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
        reading,
        overflowCounterId: "overflow-o200k",
        provider: "openai",
        model: "gpt-5.5",
        tokenizer: "o200k",
    }
}

export function establishTestOrdinaryEpoch<T extends SessionState>(
    state: T,
    identity: OrdinaryReadingIdentity = TEST_ORDINARY_READING,
): T {
    const epoch = buildOrdinaryCounterEpoch(
        identity,
        state.ordinaryCounters.resolvePreferred(identity),
    )
    if (!epoch) throw new Error("Invalid test ordinary-reading identity")
    state.ordinaryReadingIdentity = identity
    state.ordinaryCounterEpoch = epoch
    state.stats.counterEpoch = epoch
    return state
}

/**
 * A session state with an established ordinary epoch/identity and a matching CURRENT REQUEST.
 * This wrapper does not construct a provider response or an accepted binding. Application fixtures
 * supply their raw usage-bearing reading and accept it through `establishTestAcceptedReading`.
 *
 * CP-ctx-058 L4 — why the current request lives here and NOT in `establishTestOrdinaryEpoch`.
 *
 * An established epoch plus an accepted reading but NO `modelLimitsFor` is not a state a session
 * sits in; it is the cold-resume instant between `restoreFromPersistence` and the first transform's
 * `hydrateCurrentModelLimits`. Two populations use this fixture and they mean opposite things by
 * that instant, so the primitive and the convenience wrapper answer separately:
 *
 *   - `establishTestOrdinaryEpoch` (the PRIMITIVE) sets the epoch and reading identity only.
 *     `state-persistence.test.ts` composes it onto a legacy state precisely to model cold resume,
 *     and asserts `modelLimitsFor === null` after restoring to prove restore does not resurrect
 *     per-request state. Setting the field there would make that assertion pass whether or not
 *     restore populated it — destroying its discrimination rather than satisfying it.
 *   - `createTestSessionState` (THIS) is the steady-state entry point. Tests whose subject is
 *     promotion lines, region entries or context categories mean a live session, and A4's shared
 *     basis decision reports `unavailable (noCurrentRequest)` without this — withholding every
 *     informational amount for a reason that is an artifact of the fixture, not of the subject.
 *
 * The request is the SAME identity the epoch was built from, so the reading/request relation is
 * resolved AND matching (`requestMatchesOrdinaryReading` passes) and the decision reports the
 * counter this identity actually selects. It manufactures no agreement a production state lacks: a
 * test whose subject IS a mismatch sets its own.
 */
/**
 * Record the provenance production writes for each assistant reading in `messages`.
 *
 * CP-ctx-058 L4 fixes 2 (R2). A message's `info` carries only the provider/model ALIAS. Production
 * additionally records a corroborated identity at `chat.params`
 * (`createReadingProvenanceHandler`, keyed by assistant message id), and the first-reading gate
 * now requires that evidence: with neither an observation nor a retained binding, a reading is
 * `unknown` and the fixed tier is withheld — because "absence of qualification evidence must not
 * prove legacy arithmetic".
 *
 * Fixtures that predate the gate supply only the alias, which is a state production does not
 * produce: any request whose model exposes an API id gets an observation. This helper supplies it,
 * so those fixtures assert their original duty over an attributable reading.
 *
 * The `apiModelId` is derived from the alias rather than invented: for an unregistered test model
 * it qualifies nothing either way, which is exactly the point — the reading becomes ESTABLISHED as
 * legacy arithmetic instead of assumed to be.
 */
export function recordAliasProvenance<T extends SessionState>(state: T, messages: readonly any[]): T {
    for (const message of messages) {
        const info = message?.info
        if (info?.role !== "assistant") continue
        if (!info.providerID || !info.modelID) continue
        state.ordinaryRequestObservations.set(info.id, {
            providerId: info.providerID,
            modelId: info.modelID,
            apiModelId: info.apiModelId ?? info.modelID,
        })
    }
    return state
}

export function createTestSessionState(
    ...args: Parameters<typeof createRawSessionState>
): ReturnType<typeof createRawSessionState> {
    const state = establishTestOrdinaryEpoch(createRawSessionState(...args))
    state.modelLimitsFor = { ...TEST_ORDINARY_READING }
    return state
}

// ============================================================================
// Owning-currency stories for positive-credit management
// ============================================================================
// CP-ctx-053's execute fence (`tools/execute.ts:79-96`, `:136-148`) admits a queue only with an
// established epoch, a validated reading identity, and no known owning-request mismatch. A fixture
// that drives `execute-management`, sweep, or an overflow apply must therefore model ONE coherent
// identity story. These two are the only coherent ones; mixing them is what produces the
// "different model identities" refusal.
//
//  (b) EXACT      — reading carries a valid `apiModelId` AND the owning message has a forward
//                   observation with the same providerId/apiModelId, so the observation branch
//                   (`reading-provenance.ts:343-349`) passes. This is the production shape:
//                   `createReadingProvenanceHandler` records `apiModelId = model.api.id` at
//                   `chat.params` for every request. Prefer this.
//  (a) ALIAS-ONLY — `apiModelId === null` AND no forward observation for the owning message, with
//                   the owner's `info.providerID/modelID` equal to the reading's alias
//                   (`:351`, then `owningRequestMatchesReading:408-412`). CP-ctx-053's deliberate
//                   old-host fallback. Use only where that fallback is the test's subject.
//
// `apiModelId` also gates recording: `observeTestReadingRequest` sends `api: { id: apiModelId }`
// and the handler requires `validId(model.api?.id)`, so a null-API identity records NOTHING. The
// two stories are therefore self-enforcing rather than merely conventional.

/** Story (b) identity. Alias fields match the neutral `providerID/modelID: "test"` transcripts the
 *  CP-ctx-054 fixtures author, so `owningRequestMatchesReading:397-399` corroborates the owner. The
 *  counter resolves legacy for this unregistered identity — representation assertions do not depend
 *  on counter selection. For the modern-Opus selected path use a registered identity from
 *  `lib/accounting/model-registrations.ts` instead. */
export const TEST_EXACT_READING: OrdinaryReadingIdentity = {
    providerId: "test",
    modelId: "test",
    apiModelId: "test-api",
}

/** Story (a) identity. */
export const TEST_ALIAS_ONLY_READING: OrdinaryReadingIdentity = {
    providerId: "test",
    modelId: "test",
    apiModelId: null,
}

/**
 * Story (b). Establishes the epoch, then records a forward observation for each owning message
 * through the REAL `chat.params` hook. Pass every message id the test will author a managed tool
 * call from; omit any id that is deliberately NOT the owner (an absent-executor case must keep its
 * missing forward evidence, or it stops discriminating anything).
 */
export async function establishExactOwningCurrency<T extends SessionState>(
    state: T,
    owningMessageIds: readonly string[],
    identity: OrdinaryReadingIdentity = TEST_EXACT_READING,
): Promise<T> {
    if (identity.apiModelId === null) {
        throw new Error("story (b) requires a non-null apiModelId; use the alias-only helper")
    }
    establishTestOrdinaryEpoch(state, identity)
    for (const messageId of owningMessageIds) {
        await observeTestReadingRequest(state, messageId, identity)
    }
    return state
}

/**
 * Story (b)'s durable half for a cold-resume fixture. The supplied message must itself be a
 * genuine tokenized provider reading and must corroborate the resulting binding. This uses the
 * production selector and validators so exact epoch bytes cannot accompany invented evidence.
 */
export function establishExactAcceptedReading<T extends SessionState>(
    state: T,
    message: WithParts,
    identity: OrdinaryReadingIdentity = TEST_EXACT_READING,
): T {
    if (identity.apiModelId === null) {
        throw new Error("story (b) requires a non-null apiModelId; use the alias-only helper")
    }
    const selected = selectProviderReading([message])
    if (!selected || selected.message !== message) {
        throw new Error("the accepted fixture reading must be a tokenized assistant message")
    }
    establishTestOrdinaryEpoch(state, identity)
    return establishTestAcceptedReading(state, message, identity)
}

/** Accept a genuine fixture reading in its ALREADY established epoch, using the same production
 * selector and validators as the exact helper. Does not restamp stats.counterEpoch: a historical
 * stats group is independent of the reading and must survive until real positive-credit logic.
 * Alias-only fixtures retain story (a); callers must supply matching raw metadata and usage. */
export function establishTestAcceptedReading<T extends SessionState>(
    state: T,
    message: WithParts,
    identity: OrdinaryReadingIdentity = state.ordinaryReadingIdentity!,
): T {
    const selected = selectProviderReading([message])
    if (!selected || selected.message !== message) {
        throw new Error("the accepted fixture reading must be a tokenized assistant message")
    }
    const stepFinishPartId = [...message.parts]
        .reverse()
        .find((part) => part.type === "step-finish")?.id
    const binding = validateAcceptedReadingBinding(
        {
            sessionId: state.sessionId,
            reading: {
                messageId: message.info.id,
                timeCreated: message.info.time?.created ?? 0,
                ...(stepFinishPartId ? { stepFinishPartId } : {}),
            },
            identity,
        },
        state.ordinaryCounterEpoch,
        state.sessionId,
    )
    if (!binding || !bindingMatchesMessage(binding, message)) {
        throw new Error("the fixture reading does not corroborate its accepted binding")
    }
    state.acceptedReadingBinding = binding
    state.ordinaryReadingIdentity = identity
    return state
}

/** Story (a). Establishes the epoch with an alias-only identity and asserts the absence the story
 *  depends on: no forward observation may survive for any owning message. */
export function establishAliasOnlyOwningCurrency<T extends SessionState>(
    state: T,
    identity: OrdinaryReadingIdentity = TEST_ALIAS_ONLY_READING,
): T {
    if (identity.apiModelId !== null) {
        throw new Error("story (a) requires a null apiModelId; use the exact helper")
    }
    state.ordinaryRequestObservations.clear()
    return establishTestOrdinaryEpoch(state, identity)
}
