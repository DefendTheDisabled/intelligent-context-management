import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch"
import { createReadingProvenanceHandler } from "../lib/state/reading-provenance"
import type {
    OrdinaryReadingIdentity,
    ProviderReadingIdentity,
    RequestModelObservation,
    SessionState,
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
        legacyCounterId: "legacy-test",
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
    const epoch = buildOrdinaryCounterEpoch(identity)
    if (!epoch) throw new Error("Invalid test ordinary-reading identity")
    state.ordinaryReadingIdentity = identity
    state.ordinaryCounterEpoch = epoch
    state.stats.counterEpoch = epoch
    return state
}

export function createTestSessionState(
    ...args: Parameters<typeof createRawSessionState>
): ReturnType<typeof createRawSessionState> {
    return establishTestOrdinaryEpoch(createRawSessionState(...args))
}
