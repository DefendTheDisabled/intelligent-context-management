import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { selectProviderReading } from "../lib/messages/sync.js"
import { LEGACY_STATS_EPOCH } from "../lib/state/ordinary-counter-epoch.js"
import { message, productionFixture } from "./cp054-production-fixture.js"
import {
    createTestSessionState,
    establishTestAcceptedReading,
    TEST_ORDINARY_READING,
} from "./ordinary-epoch-fixture.js"

function aliasReading() {
    const state = createTestSessionState()
    state.sessionId = "ses_accounting_reading_fixture"
    state.contextAwareness.lastTokenCount = 1_000
    const raw = message("fixture-reading", 1, [
        { type: "step-finish", id: "prt_fixture_reading_finish" },
    ])
    Object.assign(raw.info, {
        sessionID: state.sessionId,
        providerID: TEST_ORDINARY_READING.providerId,
        modelID: TEST_ORDINARY_READING.modelId,
        tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    return { state, raw }
}

describe("accounting fixture evidence — actual readings, not scalar or epoch stand-ins", () => {
    it("accepts the alias-only reading without inventing API evidence or restamping historical stats", () => {
        const { state, raw } = aliasReading()
        state.stats.counterEpoch = LEGACY_STATS_EPOCH
        state.stats.totalManageTokens = 37
        const previousBinding = state.acceptedReadingBinding
        assert.equal(previousBinding, null)
        establishTestAcceptedReading(state, raw)
        assert.equal(state.acceptedReadingBinding?.reading.messageId, raw.info.id)
        assert.equal(state.acceptedReadingBinding?.identity.apiModelId, null)
        assert.equal(state.ordinaryRequestObservations.size, 0)
        assert.equal(state.stats.counterEpoch, LEGACY_STATS_EPOCH)
        assert.equal(state.stats.totalManageTokens, 37)
        assert.notEqual(state.stats.counterEpoch, state.ordinaryCounterEpoch)
    })

    it("rejects a confusable usage-bearing row with a different raw model without replacing the binding", () => {
        const { state, raw } = aliasReading()
        establishTestAcceptedReading(state, raw)
        const before = structuredClone(state.acceptedReadingBinding)
        const wrong = structuredClone(raw)
        Object.assign(wrong.info, { modelID: "different-model" })
        assert.ok(selectProviderReading([wrong]), "usage alone still selects this row")
        assert.throws(() => establishTestAcceptedReading(state, wrong), /corroborate/)
        assert.deepEqual(state.acceptedReadingBinding, before)
    })

    it("rejects a matching-alias row without usable usage rather than blessing the seeded scalar", () => {
        const { state, raw } = aliasReading()
        Object.assign(raw.info, {
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        assert.equal(selectProviderReading([raw]), null)
        assert.throws(() => establishTestAcceptedReading(state, raw), /tokenized assistant/)
        assert.equal(state.acceptedReadingBinding, null)
        assert.equal(state.contextAwareness.lastTokenCount, 1_000)
    })

    it("a fresh actual response releases HOLD without fabricating an outgoing P observation", async () => {
        const f = productionFixture()
        await f.body("prune", "prune-call")
        await f.execute()
        assert.ok(f.state.contextAwareness.postManagementBaseline)
        const beforeProjection = structuredClone(f.state.overflowBoundEffects)
        const fresh = await f.freshReading(100_000)
        assert.equal(selectProviderReading(f.raw)?.message, fresh)
        assert.equal(f.state.acceptedReadingBinding?.reading.messageId, fresh.info.id)
        assert.equal(f.state.contextAwareness.lastTokenCount, 100_000)
        assert.equal(f.state.contextAwareness.postManagementBaseline, null)
        assert.deepEqual(f.state.overflowBoundEffects, beforeProjection)
    })
})
