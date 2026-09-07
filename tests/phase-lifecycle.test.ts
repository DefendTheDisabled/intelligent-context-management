import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    cancelUnappliedReset,
    exitManagementPhase,
    stayOpenManagementPhase,
} from "../lib/state/phase-lifecycle.js"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"

// Phase-local fields exitManagementPhase canonicalizes.
function readPhaseFields(state: any) {
    return {
        cooldownPending: state.cooldownPending,
        managementPhaseActive: state.contextAwareness.managementPhaseActive,
        managementPhaseShown: state.contextAwareness.managementPhaseShown,
        stepsSinceManagement: state.stepsSinceManagement,
        promotedCallIdsSize: state.promotedCallIds.size,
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
        stagedOpsLen: state.stagedOps.length,
        stagedPrimaryTargetsSize: state.stagedPrimaryTargets.size,
        executeCompletedPendingExit: state.executeCompletedPendingExit,
        managementActivityGeneration: state.managementActivityGeneration,
        turnBoundaryExit: state.turnBoundaryExit,
        turnBoundaryGeneration: state.turnBoundaryGeneration,
        turnBoundaryVoluntary: state.turnBoundaryVoluntary,
        turnHasUnresolvedManagementRetry: state.turnHasUnresolvedManagementRetry,
    }
}

const CANONICAL = {
    cooldownPending: false,
    managementPhaseActive: false,
    managementPhaseShown: false,
    stepsSinceManagement: 0,
    promotedCallIdsSize: 0,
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
    stagedOpsLen: 0,
    stagedPrimaryTargetsSize: 0,
    executeCompletedPendingExit: false,
    managementActivityGeneration: 0,
    turnBoundaryExit: false,
    turnBoundaryGeneration: null,
    turnBoundaryVoluntary: false,
    turnHasUnresolvedManagementRetry: false,
}

// A state with every shared phase-exit field set to a non-canonical value.
function dirtyState(): any {
    const state = createSessionState()
    state.cooldownPending = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.stepsSinceManagement = 5
    state.promotedCallIds.add("toolu_x")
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
    state.stagedOps = [
        {
            tool: "prune",
            seq: 1,
            counterEpoch: TEST_ORDINARY_EPOCH,
            callIDs: ["toolu_x"],
            plannedDelta: 10,
            origins: new Map(),
        },
    ]
    state.stagedPrimaryTargets.add("toolu_x")
    state.executeCompletedPendingExit = true
    state.managementActivityGeneration = 9
    state.turnBoundaryExit = true
    state.turnBoundaryGeneration = 9
    state.turnBoundaryVoluntary = true
    state.turnHasUnresolvedManagementRetry = true
    return state
}

describe("exitManagementPhase (D2 shared cleanup)", () => {
    it("canonicalizes all phase-exit fields (incl. B6 entryListLines/entryListOverflow)", () => {
        const state = dirtyState()
        exitManagementPhase(state)
        assert.deepEqual(readPhaseFields(state), CANONICAL)
    })

    it("does not touch reset-specific/cycle fields or the session observation guard", () => {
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
        state.lastObservedTerminalAssistantId = "a-terminal"

        exitManagementPhase(state)

        assert.equal(state.allPromoted, true, "allPromoted untouched (reset-specific)")
        assert.equal(state.resetActive, true, "resetActive untouched (reset-specific)")
        assert.equal(state.contextAwareness.managementCycleCount, 4, "cycle count untouched")
        assert.equal(state.capacityManagementOccurred, true, "untouched")
        assert.equal(state.initManagementUsedThisEpoch, true, "untouched")
        assert.equal(state.accumulationCounter, 12345, "untouched")
        assert.equal(state.resetNoticeShown, true, "untouched")
        assert.equal(state.contextAwareness.activated, true, "activated untouched")
        assert.equal(state.lastObservedTerminalAssistantId, "a-terminal")
    })

    it("shared stay-open clears only provisional exit state", () => {
        const state = dirtyState()
        const queued = state.stagedOps
        const promoted = state.promotedCallIds
        state.contextAwareness.managementPhaseActive = true

        stayOpenManagementPhase(state)

        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.cooldownPending, false)
        assert.equal(state.lastExitTier, null)
        assert.equal(state.stepsSinceManagement, 0)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.stagedOps, queued)
        assert.equal(state.promotedCallIds, promoted)
    })

    it("reset cancellation clears phase/elevation but preserves maturity, capacity, grant, and count evidence", () => {
        const state = dirtyState()
        state.phaseHadManagementTool = false
        state.resetActive = true
        state.allPromoted = true
        state.resetCount = 2
        state.contextAwareness.managementCycleCount = 4
        state.capacityManagementOccurred = true
        state.initManagementUsedThisEpoch = true
        state.managementEntryTokenCount = 123_456

        cancelUnappliedReset(state)

        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.resetCount, 2)
        assert.equal(state.contextAwareness.managementCycleCount, 4)
        assert.equal(state.capacityManagementOccurred, true)
        assert.equal(state.initManagementUsedThisEpoch, true)
        assert.equal(state.managementEntryTokenCount, 123_456)
    })
})
