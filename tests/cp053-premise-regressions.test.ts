import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { computeReconciliation } from "../lib/messages/sync.js"
import { applyContextUsageTransition, updateContextUsage } from "../lib/hooks.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { establishTestOrdinaryEpoch, observeTestReadingRequest } from "./ordinary-epoch-fixture.js"

// Test-only counterexamples. Expected values are independent of the epoch resolver.
const A = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
const B = { providerId: "anthropic", modelId: "alias-b", apiModelId: "claude-sonnet-5" }
const C = { providerId: "anthropic", modelId: "alias-c", apiModelId: "claude-fable-5-1" }
const remapped = { ...A, apiModelId: B.apiModelId }
const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
const config: any = {
    contextAwareness: {
        enabled: true, mode: "optimize", modeAutoThreshold: 400_000,
        thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 3, hardFloor: { enabled: false, retentionPct: 0.5 },
        sunsetSteps: 6,
    },
}
function state(): any {
    const s = createSessionState()
    establishTestOrdinaryEpoch(s, A)
    s.agentName = "test-agent"
    s.modelContextLimit = 1_000_000
    s.contextAwareness.usableCapacity = 1_000_000
    s.contextAwareness.activated = true
    s.resolvedMode = "optimize"
    ensureEnrolledContextAwarenessPolicy(s, config.contextAwareness, () => {})
    return s
}
function reading(model = A, id = "reading-a", created = 100, total = 80_000): any[] {
    return [{ info: {
        id, role: "assistant", providerID: model.providerId, modelID: model.modelId,
        time: { created }, tokens: { input: total - 100, output: 100,
            reasoning: 17, cache: { read: 0, write: 0 } },
    }, parts: [{ type: "step-finish", id: `${id}-finish` }] }]
}
function observe(s: any, messages: any[]) {
    updateContextUsage(s, config, logger, messages, new Set<string>(), false)
}

describe("CP053 exact reading identity counterexamples", () => {
    it("REGRESSION: revisiting the identical accepted reading cannot relabel it from a newer alias mapping", async () => {
        const s = state()
        s.modelLimitsFor = A
        const old = reading()
        await observeTestReadingRequest(s, "reading-a", A)
        observe(s, old)
        assert.equal(s.ordinaryReadingIdentity.apiModelId, A.apiModelId)
        s.modelLimitsFor = remapped
        observe(s, old)
        assert.equal(s.ordinaryReadingIdentity.apiModelId, A.apiModelId)
    })

    it("CONTROL: a genuinely newer completed reading under the observed remap must advance", async () => {
        const s = state()
        await observeTestReadingRequest(s, "reading-a", A)
        s.modelLimitsFor = A
        observe(s, reading())
        s.modelLimitsFor = remapped
        // A request-limit remap is not historical evidence; the new response has its OWN hook ID.
        await observeTestReadingRequest(s, "reading-b", remapped)
        observe(s, [...reading(), ...reading(remapped, "reading-b", 200)])
        assert.equal(s.ordinaryReadingIdentity.apiModelId, B.apiModelId)
        assert.equal(s.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(remapped))
    })

    it("REGRESSION: cold historical bootstrap cannot invent exact identity from today's matching alias", () => {
        const s = state()
        s.ordinaryReadingIdentity = null
        s.ordinaryCounterEpoch = null
        s.modelLimitsFor = remapped
        observe(s, reading())
        assert.equal(s.ordinaryReadingIdentity.apiModelId, null)
    })

    it("REGRESSION: a persisted baseline anchor is not exact identity evidence for another reading", () => {
        const s = state()
        s.ordinaryReadingIdentity = null
        s.modelLimitsFor = { ...A, apiModelId: null }
        s.contextAwareness.postManagementBaseline = {
            active: true, baselineCount: 40_000, baselineUsagePct: 4,
            anchorMessageId: "reading-a", anchorCreatedAt: 100, overflowReasoningCarry: 9,
        }
        observe(s, [...reading(), ...reading(A, "unbound-newer", 200)])
        assert.equal(s.ordinaryReadingIdentity.apiModelId, null)
    })
})

describe("CP053 currency sanitation and decision freeze are independent", () => {
    it("establishment with a held sticky baseline retains safe capture during mismatch", () => {
        const s = state()
        s.ordinaryCounterEpoch = null
        s.ordinaryReadingIdentity = null
        s.modelLimitsFor = C
        s.accumulationCounter = 149_999
        s.accumulationAnchor = 200_000
        s.accumulationNeedsDerive = true
        s.contextAwareness.lastTokenCount = 40_000
        s.contextAwareness.postManagementBaseline = {
            active: true, baselineCount: 40_000, baselineUsagePct: 4,
            anchorMessageId: "reading-a", anchorCreatedAt: 100, overflowReasoningCarry: 9,
        }
        const outcome = computeReconciliation({
            state: s, config, policy: s.enrolledContextAwareness,
            messages: reading(), compressionOmittedMessageIds: new Set(), isNewTurn: false,
            ordinaryCurrency: { identity: A, epoch: buildOrdinaryCounterEpoch(A)!,
                relation: "unestablished", requestMismatch: true, preserveLegacyBaseline: true, binding: null },
        })
        assert.equal(outcome.readingUsable, true)
        if (!outcome.readingUsable) return
        const expected = { counter: 0, anchor: undefined, needsDerive: false, anchorNeedsReset: true }
        assert.equal(outcome.transition.resultingContextAwareness.count.provenance, "derived")
        assert.equal(outcome.transition.resultingContextAwareness.postManagementBaseline?.active, true)
        assert.deepEqual(outcome.transition.resultingAccumulation, expected)
        applyContextUsageTransition(s, outcome.transition)
        assert.deepEqual({ counter: s.accumulationCounter, anchor: s.accumulationAnchor,
            needsDerive: s.accumulationNeedsDerive, anchorNeedsReset: s.accumulationAnchorNeedsReset }, expected)
        assert.equal(s.contextAwareness.postManagementBaseline?.active, true)
    })

    for (const mode of ["transition-to-C", "transition-return-A", "establishment", "same", "same-settled"] as const) {
        // Both producer and applied-state assertions execute in distinct tests, so the first
        // failing producer assertion cannot conceal the applier's independently observed result.
        for (const boundary of ["producer", "applier"] as const) {
            it(`${mode.startsWith("same") ? "CONTROL" : "RED"}: ${mode} mismatch at ${boundary}`, () => {
                const s = state()
                const settled = mode === "same-settled"
                const same = mode === "same" || settled
                const establishing = mode === "establishment"
                const accepted = same ? A : B
                s.modelLimitsFor = mode === "transition-return-A" ? A : C
                if (establishing) {
                    s.ordinaryCounterEpoch = null
                    s.ordinaryReadingIdentity = null
                }
                s.contextAwareness.lastTokenCount = 400_000
                s.accumulationCounter = 149_999
                s.accumulationAnchor = 200_000
                s.accumulationNeedsDerive = !settled
                s.stepsSinceManagement = 5
                s.contextAwareness.managementPhaseActive = true
                s.turnBoundaryExit = true
                s.executeCompletedPendingExit = true
                const outcome = computeReconciliation({
                    state: s, config, policy: s.enrolledContextAwareness,
                    messages: reading(accepted), compressionOmittedMessageIds: new Set(),
                    isNewTurn: true,
                    ordinaryCurrency: { identity: accepted,
                        epoch: buildOrdinaryCounterEpoch(accepted)!,
                        relation: same ? "same" : establishing ? "unestablished" : "transition",
                        requestMismatch: true, preserveLegacyBaseline: false, binding: null },
                })
                assert.equal(outcome.readingUsable, true)
                if (!outcome.readingUsable) return
                const t = outcome.transition
                assert.equal(t.resultingPhaseState.stepsSinceManagement, 5)
                assert.equal(t.resultingPhaseState.turnBoundaryExit, true)
                assert.equal(t.resultingPhaseState.executeCompletedPendingExit, true)
                assert.equal(t.resultingPhaseState.assessmentCheckpointActive, false)
                // CP-ctx-068 R2: a frozen step still publishes its count, so it is the first
                // ordinary counted step and KEEPS a pending resume rebuild - max(0, 80K - 200K)
                // with the flag cleared - while every other accumulation field stays frozen.
                // `same-settled` (no rebuild pending) pins the freeze's preservation of the counter.
                const expected = settled
                    ? { counter: 149_999, anchor: 200_000, needsDerive: false, anchorNeedsReset: false }
                    : same
                      ? { counter: 0, anchor: 200_000, needsDerive: false, anchorNeedsReset: false }
                      : { counter: 0, anchor: 80_000, needsDerive: false, anchorNeedsReset: false }
                if (boundary === "producer") {
                    assert.deepEqual(t.resultingAccumulation, expected)
                } else {
                    applyContextUsageTransition(s, t)
                    assert.equal(s.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(accepted))
                    assert.deepEqual({ counter: s.accumulationCounter, anchor: s.accumulationAnchor,
                        needsDerive: s.accumulationNeedsDerive,
                        anchorNeedsReset: s.accumulationAnchorNeedsReset }, expected)
                }
            })
        }
    }
})
