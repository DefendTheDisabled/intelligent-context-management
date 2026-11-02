import type { SessionState } from "./types"
import { restComposedPlan } from "./composed-plan"
// Mutual import with `init-control.ts`, which imports `exitManagementPhase` from here. Safe by
// construction and consistent with the module graph already in this tree (`bind.ts` ↔
// `staged-queue.ts`): both sides use hoisted function declarations, called at runtime, never
// during module initialization. The alternative — inlining DD-40 (c)'s two-line record
// retirement here — would un-single-home a rule that `init-control.ts` owns.
import { clearInitControlRecord } from "./init-control"
import { markPersistPending } from "./persistence"
import { recordAccumulationZeroing } from "./accumulation-zeroing"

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
 *   - capacityManagementOccurred - NO LONGER a branch concern. CP-036 removed the
 *     exit-time writer entirely; evidence is now recorded at the APPLY boundary, so no exit
 *     branch here assigns it
 *   - notice emission (reset completion vs E.4/E.4b/E.4c) and logging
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
    // CP-ctx-047 §3.6/§4.4 — `presentationCoordinate` and `observationSpine` are deliberately NOT
    // cleared here, and the asymmetry with the line above is the decision, not an omission. Both
    // are TRANSFORM state, not phase state: closing a phase neither reorders the transcript nor
    // recomposes it, so the captured order and the captured composition are both still true
    // afterwards. Clearing either would invent unavailability, and the generation gate already
    // refuses any record a later transform superseded.
    //
    // Pinned by `tests/cp047-observation-spine.test.ts`, which drives this exit and asserts the
    // spine survives it — with the address map's clear as its control, so a silently no-opped
    // exit cannot satisfy the property. Restoring the symmetry here fails a test that states the
    // reason, rather than quietly costing `enumerate` the composition it browses.
    // CP-ctx-054 L3 — region enumeration is a phase-local cache of derived eligibility. Clear it
    // with the sync map and phase grants so stale refs, forms, or authority cannot cross phases.
    state.asyncRegionListMap.clear()
    state.lastExitTier = null
    state.phaseHadManagementTool = false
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
    state.managementActivityGeneration = 0
    clearTurnBoundary(state)
    state.turnHasUnresolvedManagementRetry = false
}

/** Ordinary close counts a completed cycle only when a nonempty queue previously applied. */
export function closeOrdinaryManagementPhase(state: SessionState): number {
    if (state.phaseHadManagementTool) state.contextAwareness.managementCycleCount++
    const cycleCount = state.contextAwareness.managementCycleCount
    exitManagementPhase(state)
    return cycleCount
}

/** Empty execution earns no apply credit; closing still settles any earlier applied reset work. */
export function closeEmptyCompactPhase(state: SessionState): void {
    if (state.resetActive) {
        if (state.phaseHadManagementTool) completeAppliedReset(state, Date.now())
        else cancelUnappliedReset(state)
    } else {
        closeOrdinaryManagementPhase(state)
    }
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

/**
 * CP-036 §6.2 — the SETTLEMENT half of an applied reset's completion: every field a completed
 * reset must settle, and nothing that touches a process-local container.
 *
 * WHY THE SPLIT, since a single helper would read better. `tools/execute.ts` must fold
 * completion into the PERSISTED CANDIDATE: under CP-038's persist-before-install ordering the
 * sidecar is written before the live mutation, so a completion applied only to live state
 * would leave the bytes claiming an applied queue with the reset still active until some later
 * flush (§6.1's persist-before-swap contract; §14.1 blocks a snapshot that precedes the live
 * completion). That candidate is built by `projectPostInstallState` over SHALLOW-cloned
 * containers, and it deliberately does NOT clone `promotedCallIds` or `manageableIdMap`, both
 * of which `exitManagementPhase` CLEARS. Running the whole completion over the candidate
 * would therefore clear them on the LIVE session, before the persist that is supposed to
 * gate it.
 *
 * The split is drawn where the persistence boundary already is, not for convenience. Every
 * field written here is persisted (`resetCount`, `capacityManagementOccurred`,
 * `initManagementUsedThisEpoch`, `initControlRecord`, `resetNoticeShown`,
 * `managementCycleCount`, `lastManagementTimestamp`) or is reset-lifecycle scalar state, while
 * everything `exitManagementPhase` adds on top is process-local — except the
 * `managementPhaseActive` diagnostic, which is never restored as phase authority and which
 * readers are told to treat as non-authoritative; its one reader, CP-ctx-068 R4 in
 * `restoreFromPersistence`, uses it only as evidence for returning the init latch.
 *
 * `now` is threaded in rather than read here so a candidate and the live install it models
 * carry the SAME timestamp — the discipline `execute.ts` already applies to its own `now`.
 */
export function settleAppliedReset(state: SessionState, now: number): void {
    state.allPromoted = false
    state.resetActive = false
    state.resetCount++
    state.accumulationCounter = 0
    // DD-1/B5 — re-anchor on the next non-writeback step, kept uniform with the compaction
    // path rather than inlined here (inlining would couple the reset anchor to
    // lastTokenCount/writeback semantics).
    // CP-ctx-068 R2 — the zeroing also cancels a pending resume rebuild. Leaving it armed made a
    // save in the window before the next capture write the pre-reset anchor, and a later restore
    // resurrected pre-reset progress (closure C-M2). With the flag cleared the save writes the
    // effective anchor `lastTokenCount - 0`, in the live state and in execute's projected
    // candidate alike, since both reach this function.
    state.accumulationNeedsDerive = false
    state.accumulationAnchorNeedsReset = true
    state.contextAwareness.managementCycleCount = 0
    // Reset's own applied work never establishes the prerequisite for the NEXT reset —
    // `qualifiesForCapacityEvidence` refuses it at the apply for the same reason. The epoch
    // this reset closes takes its evidence with it.
    state.capacityManagementOccurred = false
    state.initManagementUsedThisEpoch = false
    // DD-40 (c) — `reset` RETIRES the init-control record rather than replaying it. Reset
    // clears the latch on its own terms, so restoring a pre-command value on top would fight
    // the event that just ran.
    clearInitControlRecord(state, "reset-retire-init-control")
    // Assessment remnants, mirroring what reset ENTRY clears (`commands/reset.ts` §5.1 item 5)
    // so a completed reset cannot leave a half-open checkpoint behind it.
    state.assessmentCheckpointActive = false
    state.assessmentStepCounter = 0
    state.assessmentCompletePending = false
    // Presentation only (DD-2): eligibility may be re-earned, and the notice must be able to
    // fire again when it is.
    state.resetNoticeShown = false
    // §6.6 tuple members that are NOT process-local, so they belong in the persisted half.
    state.lastManagementSucceeded = true
    state.contextAwareness.lastManagementTimestamp = now
    // Self-marking rather than relying on all three call sites to remember. Two of them mark
    // for their own reasons a moment later (`overflow-queue-apply`, `phase-exit-cooldown`) and
    // `persistPendingReason` is last-writer-wins, so this is the floor, not the label.
    markPersistPending(state, "reset-completed")
}

/**
 * CP-036 §6.1/§6.2 — an applied reset COMPLETES: a successful nonempty queue application left
 * capacity below the management threshold (or thresholds are disabled), so the elevation ends
 * and ordinary management authority resumes from the transformed context.
 *
 * Precondition: `resetActive && phaseHadManagementTool && stagedOps.length === 0`. Under
 * UD-R4(B) a newer staged tail defers completion and every passive close — the caller holds
 * the phase open instead of calling this. Applied overlays are preserved: completion ends the
 * elevation, it does not undo the work.
 *
 * §6.6's tuple is pinned BY CONSTRUCTION rather than by a trailing assignment list: the
 * settlement runs first, `exitManagementPhase` supplies the shared cleanup that clears
 * `phaseHadManagementTool`, `executeCompletedPendingExit`, the turn boundary,
 * `turnHasUnresolvedManagementRetry` and `managementActivityGeneration`, and nothing runs
 * after it. `lastObservedTerminalAssistantId` is deliberately untouched — session-level
 * duplicate-observation protection, not phase authority.
 *
 * CALLER ORDERING (§6.4) — AND IT FAILS SILENTLY. `exitManagementPhase` clears
 * `overflowQueueAppliedThisStep`, `overflowEventThisStep` and `lastOverflowProjection`. The
 * overflow path's queue-applied event — including its reset-completion marker — must therefore
 * be assigned AFTER this returns. Assigning it before raises no error and breaks no naive
 * fixture; the overflow directive simply never mentions the reset, and every other consumer of
 * the event goes quiet too.
 */
export function completeAppliedReset(state: SessionState, now: number): void {
    settleAppliedReset(state, now)
    // R41 Phase A: the zeroing fact is recorded HERE, never in `settleAppliedReset`. Only live state
    // reaches this function (the persisted candidate, the floor's projection and valuation call the
    // settlement half on clones), so a refused or speculative settlement records nothing.
    recordAccumulationZeroing(state, "reset-settlement")
    exitManagementPhase(state)
}
