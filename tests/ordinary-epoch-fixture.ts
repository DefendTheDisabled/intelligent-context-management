import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch"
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

export const TEST_ORDINARY_CURRENCY = {
    identity: TEST_ORDINARY_READING,
    epoch: TEST_ORDINARY_EPOCH,
    relation: "same" as const,
    requestMismatch: false,
    preserveLegacyBaseline: true,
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
