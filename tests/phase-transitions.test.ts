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

// Default input: below threshold (70 < 90), above floor (70 > 40),
// no signals, no management tools.
const defaults: ExitEvaluationInput = {
    thresholdPct: 70,
    managementPhaseThreshold: 90,
    overManagementFloor: 40,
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
    // Hard floor (Tier 1) is suspended by caller passing overManagementFloor=0.
    // Tier 2 (turn-end) and Tier 3 (sunset) still evaluate normally during reset.
    describe("Reset guard", () => {
        it("hard floor suspended during reset (Tier 1 bypass via caller floor=0)", () => {
            // During reset, caller passes overManagementFloor=0 — Tier 1 cannot fire.
            // No other exit signals → no exit.
            const result = evaluateExitCondition(
                input({ overManagementFloor: 0, thresholdPct: 30 }),
            )
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
        })

        it("Tier 3 sunset still fires during reset", () => {
            const result = evaluateExitCondition(
                input({
                    overManagementFloor: 0,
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
                    overManagementFloor: 0,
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

        it("Tier 1 hard floor still fires when below floor", () => {
            const result = evaluateExitCondition(
                input({ managementPhaseThreshold: 0, thresholdPct: 30, overManagementFloor: 40 }),
            )
            assert.equal(result.shouldExit, true)
            assert.equal(result.exitTier, 1)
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

        it("runs before Tier 1 hard floor once PATH A is not active", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 20, overManagementFloor: 40, executeCompleted: true }),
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
    // Path B: Below threshold — Tier 1 (Hard Floor)
    // ================================================================
    describe("Tier 1: Hard floor", () => {
        it("exits when below overManagementFloor", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 35 }))
            assert.equal(result.exitTier, 1)
            assert.equal(result.shouldExit, true)
        })

        it("consumes turnBoundaryExit on hard floor exit", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 35, turnBoundaryExit: true }),
            )
            assert.equal(result.exitTier, 1, "hard floor takes priority")
            assert.equal(result.turnBoundaryConsumed, true)
        })

        it("does NOT exit at exact floor boundary (40 is not < 40)", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 40 }))
            assert.notEqual(result.exitTier, 1)
        })

        it("exits just below floor", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 39 }))
            assert.equal(result.exitTier, 1)
        })

        it("exits at 0%", () => {
            const result = evaluateExitCondition(input({ thresholdPct: 0 }))
            assert.equal(result.exitTier, 1)
        })

        it("does not fire at retention 0.5 while a staged queue remains", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 35, overManagementFloor: 40, stagedOpsEmpty: false }),
            )
            assert.notEqual(result.exitTier, 1)
            assert.equal(result.shouldExit, false)
        })

        it("does not fire at retention 1.0 while a staged queue remains", () => {
            const result = evaluateExitCondition(
                input({ thresholdPct: 70, overManagementFloor: 80, stagedOpsEmpty: false }),
            )
            assert.notEqual(result.exitTier, 1)
            assert.equal(result.shouldExit, false)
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

        it("does NOT override the hard floor (Tier 1 still wins)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 30, // below floor 40
                    stepsSinceManagement: 5,
                    cliManagementOccurred: true,
                }),
            )
            assert.equal(result.exitTier, 1, "hard floor takes priority over promote")
            assert.equal(result.shouldExit, true)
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
        it("hard floor (T1) overrides turn boundary (T2) + sunset (T3)", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 30,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 10,
                }),
            )
            assert.equal(result.exitTier, 1, "hard floor wins")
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

        it("sunset (T3) only fires when T1 and T2 don't apply", () => {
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

        it("zero floor: everything below threshold exits via T1", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 70,
                    overManagementFloor: 89,
                }),
            )
            // 70 < 89 → hard floor fires
            assert.equal(result.exitTier, 1)
        })

        it("floor equals threshold: only Path A prevents exit", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 85,
                    managementPhaseThreshold: 90,
                    overManagementFloor: 90,
                }),
            )
            // 85 < 90 (below threshold), 85 < 90 (below floor) → T1
            assert.equal(result.exitTier, 1)
        })

        it("all signals active below floor: T1 wins", () => {
            const result = evaluateExitCondition(
                input({
                    thresholdPct: 20,
                    turnBoundaryExit: true,
                    stepsSinceManagement: 100,
                }),
            )
            assert.equal(result.exitTier, 1)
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
            hardFloor: { enabled: false, retentionPct: 0.5 }, // overManagementFloor = 0 → no Tier 1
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

    it("execute then restage blocks Tier 1 at retention 0.5 and 1.0", () => {
        for (const retentionPct of [0.5, 1] as const) {
            const state = createSessionState()
            state.contextAwareness.managementPhaseActive = true
            state.managementEntryTokenCount = 800_000
            stageOperation(state, pruneDraft("call-first", 200_000))
            applyStagedQueue(state, [], queueLogger)
            stageOperation(state, pruneDraft("call-new-tail", 50_000))

            const overManagementFloor = (state.managementEntryTokenCount * retentionPct) / 10_000
            const result = evaluateExitCondition(
                input({
                    thresholdPct: overManagementFloor - 5,
                    overManagementFloor,
                    executeCompleted: true,
                    stagedOpsEmpty: state.stagedOps.length === 0,
                }),
            )
            assert.equal(state.stagedOps.length, 1)
            assert.equal(result.shouldExit, false, `retention ${retentionPct}`)
            assert.equal(result.exitTier, null, `retention ${retentionPct}`)
            assert.equal(result.executeCompletedConsumed, false, `retention ${retentionPct}`)
        }
    })
})
