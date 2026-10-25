import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { evaluateExitCondition, type ExitEvaluationInput } from "../lib/state/phase-transitions.js"
import { updateContextUsage } from "../lib/hooks.js"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { applyStagedQueue, stageOperation } from "../lib/state/staged-queue.js"

const queueLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

// Default input: below threshold (70 < 90), no signals, no management tools.
const defaults: ExitEvaluationInput = {
    thresholdPct: 70,
    managementPhaseThreshold: 90,
    turnBoundaryExit: false,
    turnBoundaryGeneration: 0,
    turnBoundaryVoluntary: true,
    managementActivityGeneration: 0,
    lastStepHadManagementTool: false,
    lastManagementSucceeded: false,
    stepsSinceManagement: 0,
    sunsetTurns: 6,
    cliManagementOccurred: false,
    executeCompleted: false,
    stagedOpsEmpty: true,
}

function input(overrides: Partial<ExitEvaluationInput>): ExitEvaluationInput {
    return { ...defaults, ...overrides }
}

describe("evaluateExitCondition", () => {
    // ================================================================
    // Phase 3 guard
    // ================================================================
    // SPEC §13.5.5: "Exit via exit hierarchy or explicit completion"
    // Tier 2 (turn-end) and Tier 3 (sunset) still evaluate normally during reset.
    describe("Reset guard", () => {
        it("a small context without another exit signal stays open", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 30 }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
        })

        it("Tier 3 sunset still fires during reset", () => {
            const result = evaluateExitCondition(
                input({
                    stepsSinceManagement: 10,
                    thresholdPct: 30,
                }),
            )
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 3)
        })

        it("Tier 2 turn-end closure still fires during reset", () => {
            const result = evaluateExitCondition(
                input({
                    turnBoundaryExit: true,
                    thresholdPct: 30,
                }),
            )
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 2)
            assert.equal(result.turnBoundaryConsumed, true)
        })
    })

    // ================================================================
    // C3 (defect 13): managementPhaseThreshold = 0 no longer pins the phase
    // ================================================================
    // A CLI-entered (init-management/reset) phase with capacity management disabled
    // (managementPhaseThreshold = 0) must still exit via the tiers — PATH A is guarded off.
    describe("C3: managementPhaseThreshold = 0 (capacity management disabled)", () => {
        it("Tier 2 turn-end closure fires (PATH A no longer pins)", () => {
            const result = evaluateExitCondition(
                input({ managementPhaseThreshold: 0, thresholdPct: 40, turnBoundaryExit: true }),
            )
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 2)
        })

        it("Tier 3 sunset fires (PATH A no longer pins)", () => {
            const result = evaluateExitCondition(
                input({
                    managementPhaseThreshold: 0,
                    thresholdPct: 40,
                    stepsSinceManagement: 10,
                }),
            )
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 3)
        })

        it("a small context alone does not close when capacity management is disabled", () => {
            const result = evaluateExitCondition(
                input({ managementPhaseThreshold: 0, thresholdPct: 30 }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
        })

        it("contrast: threshold > 0 PATH A pins above threshold; threshold 0 releases it", () => {
            // threshold > 0 and above it: PATH A returns no-exit even with turn/sunset signals.
            const pinned = evaluateExitCondition(
                input({
                    managementPhaseThreshold: 90,
                    thresholdPct: 95,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 10,
                }),
            )
            assert.equal(pinned.shouldExit, false, "PATH A pins when threshold > 0 and above it")
            assert.equal(pinned.exitTier, null)
            // Same signals with threshold 0: PATH A skipped → tiers evaluate → turn-end wins.
            const released = evaluateExitCondition(
                input({
                    managementPhaseThreshold: 0,
                    thresholdPct: 95,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 10,
                }),
            )
            assert.equal(released.shouldExit, true, "threshold 0 releases PATH A → tiers evaluate")
            assert.equal(released.exitTier, 2)
        })
    })

    // ================================================================
    // Path A: Above threshold
    // ================================================================
    describe("Path A: Above threshold", () => {
        it("no exit when above managementPhaseThreshold", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 92 }))
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 0, "counter resets to 0 in Path A")
        })

        it("no exit at exact threshold boundary", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 90 }))
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
        })

        it("resets stepsSinceManagement to 0 regardless of input", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 95, stepsSinceManagement: 5 }),
            )
            assert.equal(result.newStepsSinceManagement, 0)
        })

        it("does not consume turnBoundaryExit above threshold", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 92,
                    turnBoundaryExit: true,
                    turnBoundaryGeneration: 7,
                    managementActivityGeneration: 7,
                }),
            )
            assert.equal(result.turnBoundaryConsumed, false)
            assert.equal(result.shouldExit, false)
            assert.equal(result.admittedTurnBoundaryGrade, null)
        })

        it("consumes execute-management completion without closing while threshold authority pins", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 92, executeCompleted: true }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
            assert.equal(result.executeCompletedConsumed, true)
        })
    })

    // ================================================================
    // Path B: Below threshold — Tier 0 (execute-management completion)
    // ================================================================
    describe("Tier 0: execute-management completion", () => {
        it("exits below threshold when execute completed and queue is empty", () => {
            const result = evaluateExitCondition(input({ executeCompleted: true }))
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 0)
            assert.equal(result.turnBoundaryConsumed, true)
            assert.equal(result.executeCompletedConsumed, true)
        })

        it("closes even at a small count once PATH A is not active", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 20, executeCompleted: true }),
            )
            assert.equal(result.exitTier, 0)
            assert.equal(result.shouldExit, true)
        })

        it("does not close when a new op was staged after execution", () => {
            const result = evaluateExitCondition(
                input({ executeCompleted: true, stagedOpsEmpty: false }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
            assert.equal(result.executeCompletedConsumed, false)
        })

        it("can close on a later execute after PATH A consumed an earlier completion flag", () => {
            const pinned = evaluateExitCondition(
                input({ thresholdPct: 92, executeCompleted: true }),
            )
            assert.equal(pinned.shouldExit, false)
            assert.equal(pinned.executeCompletedConsumed, true)

            const later = evaluateExitCondition(input({ thresholdPct: 70, executeCompleted: true }))
            assert.equal(later.shouldExit, true)
            assert.equal(later.exitTier, 0)
            assert.equal(later.executeCompletedConsumed, true)
        })
    })

    // ================================================================
    // CP-ctx-073: no count-only closer (below/equal/above the former 40% boundary)
    // ================================================================
    describe("CP-ctx-073: numerical reduction alone is not completion", () => {
        for (const thresholdPct of [0, 35, 39, 40, 41, 70]) {
            it(`stays open at ${thresholdPct}% without a close signal`, () => {
                const result = evaluateExitCondition(input({ thresholdPct }))
                assert.equal(result.shouldExit, false)
                assert.equal(result.exitTier, null)
                assert.equal(result.newStepsSinceManagement, 1)
            })
        }

        it("a low count does not preempt a matching terminal boundary", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 35, turnBoundaryExit: true }),
            )
            assert.equal(result.exitTier, 2)
            assert.equal(result.turnBoundaryConsumed, true)
        })

        it("a low count leaves a pending queue open without independent close authority", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 35, stagedOpsEmpty: false }),
            )
            assert.equal(result.exitTier, null)
            assert.equal(result.shouldExit, false)
        })

        it("a low count cannot turn a stale boundary into exit evidence", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 1, turnBoundaryExit: true, turnBoundaryGeneration: -1 }),
            )
            assert.equal(result.exitTier, null)
            assert.equal(result.shouldExit, false)
            assert.equal(result.turnBoundaryConsumed, true)
        })
    })

    // ================================================================
    // Path B: Below threshold — Tier 2 (Turn-end Closure)
    // ================================================================
    describe("Tier 2: Turn-end closure", () => {
        it("exits on turn boundary signal", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 70, turnBoundaryExit: true }),
            )
            assert.equal(result.exitTier, 2)
            assert.equal(result.shouldExit, true)
            assert.equal(result.turnBoundaryConsumed, true)
        })

        it("does NOT exit without turn boundary signal", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 70 }))
            assert.equal(result.exitTier, null)
            assert.equal(result.shouldExit, false)
        })

        it("works at just below threshold (89%)", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 89, turnBoundaryExit: true }),
            )
            assert.equal(result.exitTier, 2)
        })

        it("admits a generation-matching Grade V signal", () => {
            const result = evaluateExitCondition(
                input({
                    turnBoundaryExit: true,
                    turnBoundaryGeneration: 9,
                    managementActivityGeneration: 9,
                    turnBoundaryVoluntary: true,
                }),
            )
            assert.equal(result.exitTier, 2)
            assert.equal(result.turnBoundaryConsumed, true)
            assert.equal(result.admittedTurnBoundaryGrade, "V")
        })

        it("admits a generation-matching Grade I signal", () => {
            const result = evaluateExitCondition(
                input({
                    turnBoundaryExit: true,
                    turnBoundaryGeneration: 9,
                    managementActivityGeneration: 9,
                    turnBoundaryVoluntary: false,
                }),
            )
            assert.equal(result.exitTier, 2)
            assert.equal(result.admittedTurnBoundaryGrade, "I")
        })

        it("consumes a stale generation without treating it as terminal evidence", () => {
            const result = evaluateExitCondition(
                input({
                    turnBoundaryExit: true,
                    turnBoundaryGeneration: 8,
                    managementActivityGeneration: 9,
                    turnBoundaryVoluntary: true,
                }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
            assert.equal(result.turnBoundaryConsumed, true)
            assert.equal(result.admittedTurnBoundaryGrade, null)
            assert.equal(result.newStepsSinceManagement, 1)
        })

        it("consumes a stale generation then permits unchanged Tier 3 sunset", () => {
            const result = evaluateExitCondition(
                input({
                    turnBoundaryExit: true,
                    turnBoundaryGeneration: 8,
                    managementActivityGeneration: 9,
                    stepsSinceManagement: 5,
                }),
            )
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 3)
            assert.equal(result.turnBoundaryConsumed, true)
            assert.equal(result.admittedTurnBoundaryGrade, null)
        })
    })

    // ================================================================
    // Path B: Below threshold — Tier 3 (Within-turn Sunset)
    // ================================================================
    describe("Tier 3: Within-turn sunset", () => {
        it("exits when steps reach sunsetTurns", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: false,
                }),
            )
            // 5 + 1 = 6 >= 6 → sunset
            assert.equal(result.exitTier, 3)
            assert.equal(result.shouldExit, true)
            assert.equal(result.newStepsSinceManagement, 6)
        })

        it("does NOT exit one step before sunsetTurns", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 4,
                    lastStepHadManagementTool: false,
                }),
            )
            // 4 + 1 = 5 < 6 → no sunset
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 5)
        })

        it("resets counter on successful management tool", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: true,
                    lastManagementSucceeded: true,
                }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 0)
        })

        it("does NOT reset counter on failed management tool (intent-based)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: true,
                    lastManagementSucceeded: false,
                }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 5, "failed attempt: counter unchanged")
        })

        it("increments counter when no management tool", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 3,
                    lastStepHadManagementTool: false,
                }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 4)
        })

        it("does not consume turnBoundaryExit during sunset", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: false,
                }),
            )
            assert.equal(result.turnBoundaryConsumed, false)
        })

        it("sunset with custom sunsetTurns", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 9,
                    lastStepHadManagementTool: false,
                    sunsetTurns: 10,
                }),
            )
            // 9 + 1 = 10 >= 10 → sunset
            assert.equal(result.exitTier, 3)
            assert.equal(result.shouldExit, true)
        })

        it("does NOT sunset when last step had management tool (even at count)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 6,
                    lastStepHadManagementTool: true,
                    lastManagementSucceeded: true,
                }),
            )
            // Counter resets to 0, AND lastStepHadManagementTool blocks the sunset check
            assert.equal(result.shouldExit, false)
        })
    })

    // ================================================================
    // C1: cliManagementOccurred (successful `icm-cmd promote`) resets sunset (§3.5)
    // ================================================================
    describe("C1: promote resets sunset counter", () => {
        it("resets counter to 0 (no tool, below threshold)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: false,
                    cliManagementOccurred: true,
                }),
            )
            assert.equal(result.newStepsSinceManagement, 0, "promote reset the counter")
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
        })

        it("suppresses a sunset that would otherwise fire", () => {
            // Without promote: 5 + 1 = 6 >= 6 → sunset (Tier 3). With promote: reset → no sunset.
            const withPromote = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: false,
                    cliManagementOccurred: true,
                }),
            )
            const without = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: false,
                    cliManagementOccurred: false,
                }),
            )
            assert.equal(withPromote.shouldExit, false, "promote suppresses sunset")
            assert.equal(without.shouldExit, true, "control: sunset fires without promote")
            assert.equal(without.exitTier, 3)
        })

        it("resets sunset at a small context count too", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 30,
                    stepsSinceManagement: 5,
                    cliManagementOccurred: true,
                }),
            )
            assert.equal(result.exitTier, null)
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 0)
        })

        it("does NOT override turn-end closure (Tier 2 still fires)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    turnBoundaryExit: true,
                    cliManagementOccurred: true,
                }),
            )
            assert.equal(result.exitTier, 2, "turn boundary still closes")
            assert.equal(result.shouldExit, true)
        })
    })

    // ================================================================
    // Tier Priority (interaction tests)
    // ================================================================
    describe("Tier priority", () => {
        it("turn boundary (T2) wins over sunset (T3) even at a small count", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 30,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 10,
                }),
            )
            assert.equal(result.exitTier, 2, "turn boundary wins")
        })

        it("turn boundary (T2) overrides sunset (T3)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 10,
                }),
            )
            assert.equal(result.exitTier, 2, "turn boundary wins")
        })

        it("sunset (T3) fires when T2 does not apply", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    turnBoundaryExit: false,
                    stepsSinceManagement: 5,
                    lastStepHadManagementTool: false,
                }),
            )
            assert.equal(result.exitTier, 3)
        })
    })

    // ================================================================
    // Edge cases and boundary conditions
    // ================================================================
    describe("Edge cases", () => {
        it("just below threshold with no signals: only increments counter", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 89,
                    stepsSinceManagement: 0,
                }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 1)
        })

        it("a below-threshold count alone does not close", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                }),
            )
            assert.equal(result.exitTier, null)
        })

        it("being just below capacity alone does not close", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 85,
                    managementPhaseThreshold: 90,
                }),
            )
            assert.equal(result.exitTier, null)
        })

        it("terminal and sunset signals at a small count: T2 wins", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 20,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 100,
                }),
            )
            assert.equal(result.exitTier, 2)
        })

        it("stepsSinceManagement at exactly sunsetTurns with no increment", () => {
            // Steps already at 6, but lastStepHadManagementTool=true (success) → resets
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 6,
                    lastStepHadManagementTool: true,
                    lastManagementSucceeded: true,
                }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 0)
        })

        it("very high sunsetTurns prevents T3", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    stepsSinceManagement: 99,
                    sunsetTurns: 1000,
                }),
            )
            // 99 + 1 = 100 < 1000 → no sunset
            assert.equal(result.shouldExit, false)
            assert.equal(result.newStepsSinceManagement, 100)
        })
    })
})

// ================================================================
// C3 (defect 13) — hooks-level: the EXIT block is a sibling of the capacity-entry
// gate, so an active management phase exits even when managementPhaseThreshold = 0.
// Validates the gate split (Change 1): updateContextUsage must reach evaluateExitCondition
// for an active phase regardless of the threshold.
// ================================================================
describe("C3 hooks-level: exit runs for an active phase when managementPhaseThreshold = 0", () => {
    const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

    const cfg = (managementPhase: number): any => ({
        contextAwareness: {
            enabled: true,
            mode: "cyclic",
            thresholds: { advisory: 0, managementPhase, critical: 0 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            sunsetSteps: 6,
            modeAutoThreshold: 300_000,
        },
    })

    const msgs = (total: number): any[] => [
        {
            info: {
                role: "assistant",
                tokens: { input: total - 100, output: 100, cache: { read: 0, write: 0 }, reasoning: 0 },
            },
            parts: [],
        },
    ]

    function activePhaseState(tokens: number): any {
        const state = createSessionState()
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.activated = true
        state.resolvedMode = "cyclic"
        state.contextAwareness.managementPhaseActive = true // CLI-entered (init-management/reset)
        state.stepsSinceManagement = 10
        state.lastStepHadManagementTool = false
        state.contextAwareness.lastTokenCount = tokens
        return state
    }

    it("threshold 0: CLI-entered phase exits via Tier 3 sunset", () => {
        const state = activePhaseState(500_000)
        updateContextUsage(state, cfg(0), noopLogger, msgs(500_000), new Set<string>(), false)
        assert.equal(state.cooldownPending, true, "sibling exit ran and set cooldown")
        assert.equal(state.lastExitTier, 3, "Tier 3 sunset")
        assert.equal(state.contextAwareness.managementPhaseActive, true, "phase preserved until inject fires cooldown")
    })

    it("control (threshold 90, above it): PATH A pins — no exit, behavior unchanged", () => {
        const state = activePhaseState(950_000)
        updateContextUsage(state, cfg(90), noopLogger, msgs(950_000), new Set<string>(), false)
        // thresholdPct = 95 >= 90 → entry no-op (already active) + PATH A → no exit.
        assert.equal(state.cooldownPending, false, "PATH A pins above threshold")
        assert.equal(state.lastExitTier, null)
    })

    it("PATH A consumes execute completion without closing; a later execute can close", () => {
        const state = activePhaseState(950_000)
        state.executeCompletedPendingExit = true
        updateContextUsage(state, cfg(90), noopLogger, msgs(950_000), new Set<string>(), false)
        assert.equal(state.cooldownPending, false, "PATH A still pins")
        assert.equal(state.executeCompletedPendingExit, false, "PATH A consumed the completion flag")

        state.contextAwareness.lastTokenCount = 500_000
        state.executeCompletedPendingExit = true
        updateContextUsage(state, cfg(90), noopLogger, msgs(500_000), new Set<string>(), false)
        assert.equal(state.cooldownPending, true, "later execute below threshold closes")
        assert.equal(state.lastExitTier, 0)
        assert.equal(state.executeCompletedPendingExit, false)
    })
})

describe("CP-042 integrated incident sequences", () => {
    const pruneDraft = (callID: string, plannedDelta = 100): any => ({
        tool: "prune",
        callIDs: [callID],
        plannedDelta,
        origins: new Map(),
    })

    it("PATH A consumes explicit execute completion, then a later matching Grade V closes via Tier 2", () => {
        const pinned = evaluateExitCondition(
            input({ thresholdPct: 95, executeCompleted: true, turnBoundaryExit: false }),
        )
        assert.equal(pinned.shouldExit, false)
        assert.equal(pinned.executeCompletedConsumed, true)

        const laterTerminal = evaluateExitCondition(
            input({
                thresholdPct: 70,
                executeCompleted: false,
                turnBoundaryExit: true,
                turnBoundaryGeneration: 4,
                managementActivityGeneration: 4,
                turnBoundaryVoluntary: true,
            }),
        )
        assert.equal(laterTerminal.shouldExit, true)
        assert.equal(laterTerminal.exitTier, 2)
        assert.equal(laterTerminal.admittedTurnBoundaryGrade, "V")
    })

    it("July-15 sequence consumes a boundary made stale by stage/apply/restage activity", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = state.managementActivityGeneration
        state.turnBoundaryVoluntary = true

        const pinned = evaluateExitCondition(
            input({
                thresholdPct: 95,
                turnBoundaryExit: state.turnBoundaryExit,
                turnBoundaryGeneration: state.turnBoundaryGeneration,
                managementActivityGeneration: state.managementActivityGeneration,
            }),
        )
        assert.equal(pinned.turnBoundaryConsumed, false)

        stageOperation(state, pruneDraft("call-applied", 200))
        applyStagedQueue(state, [], queueLogger)
        stageOperation(state, pruneDraft("call-tail", 50))
        assert.equal(state.managementActivityGeneration, 3)

        const stale = evaluateExitCondition(
            input({
                thresholdPct: 70,
                turnBoundaryExit: state.turnBoundaryExit,
                turnBoundaryGeneration: state.turnBoundaryGeneration,
                managementActivityGeneration: state.managementActivityGeneration,
                stagedOpsEmpty: false,
            }),
        )
        assert.equal(stale.turnBoundaryConsumed, true)
        assert.equal(stale.admittedTurnBoundaryGrade, null)
        assert.equal(stale.shouldExit, false)
        assert.equal(stale.exitTier, null)
    })

    it("execute then restage preserves the queue at low and high below-capacity counts", () => {
        for (const thresholdPct of [1, 35, 75]) {
            const state = createSessionState()
            state.contextAwareness.managementPhaseActive = true
            stageOperation(state, pruneDraft("call-first", 200_000))
            applyStagedQueue(state, [], queueLogger)
            stageOperation(state, pruneDraft("call-new-tail", 50_000))

            const result = evaluateExitCondition(
                input({
                    thresholdPct,
                    executeCompleted: true,
                    stagedOpsEmpty: state.stagedOps.length === 0,
                }),
            )
            assert.equal(state.stagedOps.length, 1)
            assert.equal(result.shouldExit, false, `context ${thresholdPct}%`)
            assert.equal(result.exitTier, null, `context ${thresholdPct}%`)
            assert.equal(result.executeCompletedConsumed, false, `context ${thresholdPct}%`)
        }
    })
})
