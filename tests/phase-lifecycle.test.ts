import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"

// The 16 fields exitManagementPhase canonicalizes (D2 shared cleanup; +3 from
// CP-ICM-capacity-list-refresh: surfaced refs / surface counter / rearm count).
function read16(state: any) {
    return {
        cooldownPending: state.cooldownPending,
        managementPhaseActive: state.contextAwareness.managementPhaseActive,
        managementPhaseShown: state.contextAwareness.managementPhaseShown,
        stepsSinceManagement: state.stepsSinceManagement,
        promotedCallIdsSize: state.promotedCallIds.size,
        nudgePrimedThisPhase: state.nudgePrimedThisPhase,
        phaseReason: state.phaseReason,
        manageableIdMapSize: state.manageableIdMap.size,
        manageableIdMapFrozen: state.manageableIdMapFrozen,
        lastExitTier: state.lastExitTier,
        phaseHadManagementTool: state.phaseHadManagementTool,
        managementListInitialized: state.managementListInitialized,
        entryListLinesLen: state.entryListLines.length,
        entryListOverflow: state.entryListOverflow,
        cliManagementOccurredLastStep: state.cliManagementOccurredLastStep,
        manageableListSurfacedRefsSize: state.manageableListSurfacedRefs.size,
        capacitySurfaceCounter: state.capacitySurfaceCounter,
        capacityRearmCount: state.capacityRearmCount,
    }
}

const CANONICAL = {
    cooldownPending: false,
    managementPhaseActive: false,
    managementPhaseShown: false,
    stepsSinceManagement: 0,
    promotedCallIdsSize: 0,
    nudgePrimedThisPhase: false,
    phaseReason: null,
    manageableIdMapSize: 0,
    manageableIdMapFrozen: false,
    lastExitTier: null,
    phaseHadManagementTool: false,
    managementListInitialized: false,
    entryListLinesLen: 0,
    entryListOverflow: "",
    cliManagementOccurredLastStep: false,
    manageableListSurfacedRefsSize: 0,
    capacitySurfaceCounter: 0,
    capacityRearmCount: 0,
}

// A state with every one of the 16 shared fields set to a non-canonical value.
function dirtyState(): any {
    const state = createSessionState()
    state.cooldownPending = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.stepsSinceManagement = 5
    state.promotedCallIds.add("toolu_x")
    state.nudgePrimedThisPhase = true
    state.phaseReason = "capacity-threshold"
    state.manageableIdMap.set("msg0001-aaaaaa", "toolu_x")
    state.manageableIdMapFrozen = true
    state.lastExitTier = 3
    state.phaseHadManagementTool = true
    state.managementListInitialized = true
    state.entryListLines = [{ ref: "msg0001-aaaaaa", line: "msg0001-aaaaaa: read, /x (~100 tokens)" }]
    state.entryListOverflow = "+1 more eligible — eligibility map remains complete (target any by ref; compress handles ranges)."
    state.cliManagementOccurredLastStep = true
    state.manageableListSurfacedRefs.add("msg0001-aaaaaa")
    state.capacitySurfaceCounter = 7
    state.capacityRearmCount = 2
    return state
}

describe("exitManagementPhase (D2 shared cleanup)", () => {
    it("canonicalizes all phase-exit fields (incl. B6 entryListLines/entryListOverflow)", () => {
        const state = dirtyState()
        exitManagementPhase(state)
        assert.deepEqual(read16(state), CANONICAL)
    })

    it("does NOT touch reset-specific, cycle-count, or per-turn fields", () => {
        const state = dirtyState()
        // Fields that MUST stay inline at call sites / are per-turn — helper must not clear them.
        state.allPromoted = true
        state.resetActive = true
        state.contextAwareness.managementCycleCount = 4
        state.capacityManagementOccurred = true
        state.initManagementUsedThisEpoch = true
        state.accumulationCounter = 12345
        state.resetNoticeShown = true
        state.contextAwareness.activated = true
        state.turnHadSuccessfulManagement = true // per-turn (drives Tier-2), intentionally excluded
        state.turnBoundaryExit = true // per-turn signal, not part of the shared phase-exit set

        exitManagementPhase(state)

        assert.equal(state.allPromoted, true, "allPromoted untouched (reset-specific)")
        assert.equal(state.resetActive, true, "resetActive untouched (reset-specific)")
        assert.equal(state.contextAwareness.managementCycleCount, 4, "cycle count untouched")
        assert.equal(state.capacityManagementOccurred, true, "untouched")
        assert.equal(state.initManagementUsedThisEpoch, true, "untouched")
        assert.equal(state.accumulationCounter, 12345, "untouched")
        assert.equal(state.resetNoticeShown, true, "untouched")
        assert.equal(state.contextAwareness.activated, true, "activated untouched")
        assert.equal(
            state.turnHadSuccessfulManagement,
            true,
            "per-turn field NOT cleared by phase exit (intentional — drives Tier-2 closure)",
        )
        assert.equal(state.turnBoundaryExit, true, "per-turn signal not in shared phase-exit set")
    })
})
