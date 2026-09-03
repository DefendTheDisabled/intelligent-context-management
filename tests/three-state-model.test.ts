import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { updateContextUsage } from "../lib/hooks.js"

// --- Test Helpers ---

// No-op logger satisfying the Logger interface shape
const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
}

const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

// Default config: mode-optimize with 150K accumulation interval
const defaultConfig: any = {
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        thresholds: {
            advisory: 0,
            managementPhase: 90,
            critical: 94,
        },
        accumulationInterval: {
            cyclic: 0,
            optimize: 150_000,
        },
        assessmentStepLimit: 3,
        hardFloor: {
            enabled: false,
            retentionPct: 0.5,
        },
        sunsetSteps: 6,
    },
}

// Create a state pre-configured for checkpoint testing:
// 1M model, mode-optimize, already activated
function makeState() {
    const state = createSessionState()
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.activated = true
    state.resolvedMode = "optimize"
    return state
}

// Create a minimal messages array with one assistant message carrying
// the desired total token count. count = input + output (others zero).
function makeMessages(totalTokens: number): any[] {
    return [
        {
            info: {
                role: "assistant",
                tokens: {
                    input: totalTokens - 100,
                    output: 100,
                    cache: { read: 0, write: 0 },
                    reasoning: 0,
                },
            },
            parts: [],
        },
    ]
}

// ================================================================
// Accumulation counter (§3.6)
// ================================================================
describe("Accumulation counter", () => {
    it("positive delta increments counter", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 5_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(520_000),
            new Set<string>(),
            false,
        )

        // delta = 520K - 500K = 20K
        assert.equal(state.accumulationCounter, 25_000)
    })

    it("zero delta does NOT increment", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 5_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(500_000),
            new Set<string>(),
            false,
        )

        assert.equal(state.accumulationCounter, 5_000)
    })

    it("negative delta (post-management) does NOT decrement", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 50_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(480_000),
            new Set<string>(),
            false,
        )

        // delta = 480K - 500K = -20K → negative, ignored
        assert.equal(state.accumulationCounter, 50_000)
    })

    it("counter resets to 0 when checkpoint fires", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        // delta = 1100 → counter = 150100 >= 150000 → fires → resets to 0
        assert.equal(state.accumulationCounter, 0)
    })

    it("counter resets to 0 when capacity threshold fires", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 850_000
        state.accumulationCounter = 50_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(900_000),
            new Set<string>(),
            false,
        )

        // thresholdPct = 90% >= managementPhase (90) → management entry → reset
        assert.equal(state.accumulationCounter, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
    })
})

// ================================================================
// Checkpoint trigger (§3.3)
// ================================================================
describe("Checkpoint trigger", () => {
    it("counter at interval → checkpoint fires", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        assert.equal(
            state.assessmentCheckpointActive,
            true,
            "checkpoint activated",
        )
        assert.equal(
            state.assessmentStepCounter,
            1,
            "step counter incremented during assessment closure section",
        )
        assert.equal(state.accumulationCounter, 0, "counter reset")
    })

    it("counter below interval → no checkpoint", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 100_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(549_000),
            new Set<string>(),
            false,
        )

        // delta = 49K → counter = 149K < 150K
        assert.equal(state.assessmentCheckpointActive, false)
        assert.equal(state.accumulationCounter, 149_000)
    })

    it("checkpoint does NOT fire during management phase", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000
        state.contextAwareness.managementPhaseActive = true

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        // Guard: !managementPhaseActive is false → skipped
        assert.equal(state.assessmentCheckpointActive, false)
        assert.equal(
            state.accumulationCounter,
            150_100,
            "counter accumulated but not reset (no fire)",
        )
        assert.equal(state.checkpointEpoch, 0, "epoch not incremented")
    })

    it("checkpoint does NOT fire during existing assessment", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000
        state.assessmentCheckpointActive = true

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        // Guard: !assessmentCheckpointActive is false → skipped
        // Counter still accumulated but not reset by new checkpoint
        assert.equal(state.accumulationCounter, 150_100)
        assert.equal(state.checkpointEpoch, 0, "no new checkpoint fired")
    })

    it("checkpointEpoch increments on fire", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000
        state.checkpointEpoch = 3

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        assert.equal(state.checkpointEpoch, 4)
    })

    it("initManagementUsedThisEpoch resets on fire", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000
        state.initManagementUsedThisEpoch = true

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        assert.equal(
            state.initManagementUsedThisEpoch,
            false,
            "reset for new epoch",
        )
    })
})

// ================================================================
// Assessment closure (§3.4)
// ================================================================
describe("Assessment closure", () => {
    it("turn boundary → closes assessment", () => {
        const state = makeState()
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 0
        state.contextAwareness.lastTokenCount = 500_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(510_000),
            new Set<string>(),
            true, // isNewTurn
        )

        assert.equal(
            state.assessmentCheckpointActive,
            false,
            "assessment closed",
        )
        assert.equal(
            state.assessmentCompletePending,
            true,
            "completion pending",
        )
    })

    it("step limit reached → closes assessment", () => {
        const state = makeState()
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 2 // limit is 3; this call increments to 3
        state.contextAwareness.lastTokenCount = 500_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(510_000),
            new Set<string>(),
            false,
        )

        // stepCounter: 2 → 3 >= assessmentStepLimit (3) → closes
        assert.equal(state.assessmentCheckpointActive, false)
        assert.equal(state.assessmentCompletePending, true)
    })

    it("assessmentStepCounter tracks steps correctly", () => {
        const state = makeState()
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 0
        state.contextAwareness.lastTokenCount = 500_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(510_000),
            new Set<string>(),
            false,
        )

        // 0 → 1 (below limit of 3, no turn boundary)
        assert.equal(state.assessmentStepCounter, 1)
        assert.equal(
            state.assessmentCheckpointActive,
            true,
            "still active (below limit)",
        )
    })
})

// ================================================================
// Capacity threshold interaction with assessment
// ================================================================
describe("Capacity threshold interaction", () => {
    it("capacity threshold during assessment → closes assessment, enters management", () => {
        const state = makeState()
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 0
        state.contextAwareness.lastTokenCount = 850_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(900_000),
            new Set<string>(),
            false,
        )

        // thresholdPct = 90% → management entry overrides assessment
        assert.equal(
            state.assessmentCheckpointActive,
            false,
            "assessment closed by capacity override",
        )
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "capacity-threshold")
    })

    it("both accumulation and capacity trigger → capacity wins", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 890_000
        state.accumulationCounter = 149_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(900_000),
            new Set<string>(),
            false,
        )

        // delta = 10K → counter = 159K >= 150K → checkpoint fires first
        // Then: thresholdPct = 90% → management entry overrides assessment
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(
            state.assessmentCheckpointActive,
            false,
            "assessment overridden",
        )
        assert.equal(
            state.phaseReason,
            "capacity-threshold",
            "capacity wins precedence",
        )
        assert.equal(state.accumulationCounter, 0, "counter reset")
    })
})

// ================================================================
// Event-driven activation & mode gating
// ================================================================
describe("Event-driven activation", () => {
    it("checkpoint activates ICM when not yet activated", () => {
        const state = makeState()
        state.contextAwareness.activated = false // not yet activated
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 149_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(501_100),
            new Set<string>(),
            false,
        )

        assert.equal(
            state.contextAwareness.activated,
            true,
            "activated by checkpoint event",
        )
    })

    it("no checkpoint when accumulationInterval is 0 (mode-cyclic)", () => {
        const state = makeState()
        state.resolvedMode = "cyclic" // cyclic interval = 0
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 200_000

        updateContextUsage(
            state,
            defaultConfig,
            noopLogger,
            makeMessages(520_000),
            new Set<string>(),
            false,
        )

        // Interval = 0 → accumulationInterval > 0 check fails → no checkpoint
        assert.equal(state.assessmentCheckpointActive, false)
        // Counter still accumulated (delta applied before the guard)
        assert.equal(state.accumulationCounter, 220_000)
    })
})
