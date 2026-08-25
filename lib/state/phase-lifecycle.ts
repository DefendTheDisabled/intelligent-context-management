import type { SessionState } from "./types"
import { restComposedPlan } from "./composed-plan"

/**
 * Shared management-phase EXIT cleanup (CP-ICM-cli-gating D2).
 *
 * Extracted verbatim from the two cooldown branches in `messages/inject.ts`
 * (reset-completion and normal cooldown), which previously duplicated these 13
 * field resets identically. Centralizing them prevents the divergence hazard that
 * Stage 1 exposed (the two new fields had to be added to BOTH branches).
 *
 * This helper owns ONLY the cleanup shared by both branches. The following stay
 * inline at each call site because they differ between branches (or must be ordered
 * around captures):
 *   - reset-specific resets (allPromoted, resetActive, resetCount++, accumulationCounter,
 *     managementCycleCount=0, capacityManagementOccurred, initManagementUsedThisEpoch,
 *     assessmentCheckpointActive, resetNoticeShown) — reset-completion branch only
 *   - cycle-count handling (capture before zero vs. conditional ++ then capture)
 *   - capacityManagementOccurred (normal branch, conditioned on phaseReason)
 *   - notice emission (E.4 vs E.7/E.4b/E.4) and logging
 *
 * `lastObservedTerminalAssistantId` is intentionally NOT reset here. It is
 * session-local duplicate-observation protection, not phase authority.
 *
 * Callers must read any soon-to-be-cleared state — `phaseReason`, `lastExitTier`, and the
 * staged queue / `composedPlan` that discard telemetry reports on — BEFORE invoking this
 * helper (CQ-10: "telemetry derived first").
 */
export function exitManagementPhase(state: SessionState): void {
    state.cooldownPending = false
    state.contextAwareness.managementPhaseActive = false
    state.contextAwareness.managementPhaseShown = false
    state.stepsSinceManagement = 0
    state.promotedCallIds.clear()
    state.phaseReason = null
    state.manageableIdMap.clear()
    state.manageableIdMapFrozen = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.managementListInitialized = false
    state.entryListLines = []
    state.entryListOverflow = ""
    state.stagedOps = []
    state.stagedPrimaryTargets.clear()
    // CQ-10 — the plan rests ATOMICALLY with the queue and the target gates it describes.
    //
    // Bound to this function on purpose, and the binding is the substantive part. Under
    // CP-042 an exit decision is PROVISIONAL: `updateContextUsage` sets `cooldownPending`
    // and `lastExitTier`, and `resolvePostOverflowDisposition` may afterwards recheck PATH A
    // or resolve Grade × A/Q/R and call `stayOpenManagementPhase`, leaving the phase open
    // with its queue intact. Clearing on `cooldownPending` — which is how CQ-10's phrase
    // "close/cooldown path" reads literally — would destroy a plan the agent never abandoned,
    // reintroducing inside CP-038 the very loss class CP-042 exists to close. This function
    // is the single ACTUAL-exit path, so it is the only correct home.
    //
    // Telemetry obligation: any discard reporting must be derived from the plan BEFORE this
    // runs (see the caller note above, which now covers `composedPlan` as well).
    restComposedPlan(state)
    state.executeCompletedPendingExit = false
    state.cliManagementOccurredLastStep = false
    state.overflowEventThisStep = false
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
    // CP-ICM-capacity-list-refresh: phase-local surfacing state (must-fix 9)
    state.manageableListSurfacedRefs.clear()
    state.capacitySurfaceCounter = 0
    state.capacityRearmCount = 0
    state.managementActivityGeneration = 0
    clearTurnBoundary(state)
    state.turnHasUnresolvedManagementRetry = false
}

/** Clear every field carried by a terminal-assistant boundary signal. */
export function clearTurnBoundary(state: SessionState): void {
    state.turnBoundaryExit = false
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
}

/**
 * Shared stay-open transition for every provisional-exit unwind (CP-042 §4.4).
 * Deliberately leaves phase authority, queue, promotion, complete-application
 * evidence, and caller-owned retry state intact.
 *
 * CP-038 §5.3's constraint applies here as a PROHIBITION: this function MUST NOT touch
 * `stagedOps`, `stagedPrimaryTargets`, `composedPlan`, promotion grants, or the journals.
 * The phase did not close, so nothing was discarded and there is nothing to rest — no
 * discard, no telemetry, no notice. Adding a clear here would silently convert an unwound
 * provisional exit into queue loss.
 */
export function stayOpenManagementPhase(state: SessionState): void {
    state.cooldownPending = false
    state.lastExitTier = null
    state.stepsSinceManagement = 0
    clearTurnBoundary(state)
}

/**
 * Minimum CP-042 routing for a reset that closes before any queue application.
 * Precondition: resetActive && !phaseHadManagementTool. Reset maturity, capacity,
 * grant, and count evidence deliberately remain untouched for CP-036.
 */
export function cancelUnappliedReset(state: SessionState): void {
    state.allPromoted = false
    state.resetActive = false
    exitManagementPhase(state)
}
