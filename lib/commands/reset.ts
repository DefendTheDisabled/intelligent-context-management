/**
 * ICM reset CLI command handler.
 *
 * CLI command (NOT a registered tool) — requires deliberate, prompt-informed
 * invocation. Anti-eagerness by design.
 *
 * Reset opens ONE management phase for a deep re-curation of the whole context. Its residual
 * scope is exactly three things (CP-036 §5.2, DD-6; CP-037 §3.5; CP-ctx-073), and every broader claim this
 * file used to make was false (R-7):
 *   - protected-TOOL-NAME checks lift for existing outputs;
 *   - step protection is bypassed, so recently produced outputs become eligible;
 *   - user-authored messages lift, so compress reaches them with no per-message promotion act
 *     (CP-037) — except, WHILE `protectedUserMessages` IS IN FORCE, the instruction currently
 *     being executed, which compress refuses at validation (CP-037 C-4). That refusal is the
 *     ONLY current-turn guard on this path, because the promotion-time guard never runs where
 *     nothing is promoted per message. Under `protectedUserMessages: false` the floor is scoped
 *     out with the class it belongs to, and the current turn is ordinary content — the
 *     pre-CP-037 behavior that configuration must preserve (CP-037 §3.4, A-7). The floor is not
 *     to be re-tightened inside the protection regime; if it must hold regardless, it has to be
 *     lifted out of that regime instead.
 * Everything else stays exactly as configured. Output-level file-path guards still protect
 * output bodies, system/SAMS/synthetic exclusions still apply, and already-removed bodies do
 * not return. Reset resurrects nothing and deletes no raw session record.
 *
 * The third lift is not reset-specific machinery: `allPromoted` means every PROMOTABLE
 * occurrence is promoted, so a class enters reset's reach the moment its own CP makes that
 * class promotable (see `allPromoted` in state/types.ts).
 *
 * Entry is gated by the shared predicate in `state/reset-eligibility.ts` — never by whether
 * the E.12 notice was shown. That latch is presentation state with no authority role (DD-2).
 */

import type { SessionState, ToolCallBoundary, WithParts } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
// sendIgnoredMessage removed — handlers called from IPC server (F46).
// Feedback via IPC JSON response + hook injection on next step.
import type { CommandInstallation, CommandResult } from "./types"
import {
    evaluateResetEligibility,
    resolveManagementCapabilities,
    type ResetIneligibilityCode,
} from "../state/reset-eligibility"
import { snapshotPersistedSessionState } from "../state/persistence"
import { omitsReasoningCredit, omittedPlanReasoning, resolveRemovalRoute } from "../accounting/reasoning-credit"
import { countedQueueTotal } from "../tools/queue-result"

export interface ResetContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    /**
     * CP-ctx-065 §6 - the invoking Bash call the IPC invoker fence resolved before any
     * authority change. Production always supplies it (the fence refuses reset without one);
     * a direct caller without it starts a reset with no method carrier and no
     * first-presentation check.
     */
    invoker?: ToolCallBoundary
    /** The native IPC authority persists irreducible history before this handler installs transients. */
    persistCandidate: (
        candidate: ReturnType<typeof snapshotPersistedSessionState>,
    ) => Promise<boolean>
    /** Last native lifetime/command-basis admission; returns the already accepted cycle total. */
    check?: () => CommandInstallation | void
}

/**
 * §7.3 — one message per reason code. `queue-not-empty` is built separately because it
 * carries the tri-state diagnostic.
 */
const E13_MESSAGES: Record<Exclude<ResetIneligibilityCode, "queue-not-empty">, string> = {
    "reset-disabled": "In-session reset is disabled in the current configuration.",
    "context-awareness-disabled":
        "icm-cmd reset unavailable: context awareness is disabled, so reset's phase machinery is unavailable.",
    "not-activated":
        "icm-cmd reset unavailable: ICM has not activated in this session. Reset does not self-activate.",
    "capacity-management-required":
        "icm-cmd reset unavailable: no capacity-conditioned management has applied yet in this session.",
    "already-active": "icm-cmd reset unavailable: reset already active.",
    "cooldown-pending":
        "icm-cmd reset unavailable: a phase transition is pending. Let it close before retrying.",
    "no-usable-management-path":
        "icm-cmd reset unavailable: no management tool plus execute-management path is usable under the effective config and permissions.",
}

export async function handleReset(ctx: ResetContext): Promise<CommandResult> {
    const { state, config, logger, invoker } = ctx

    // === ELIGIBILITY (§3.3) ===
    //
    // ONE predicate, shared with the E.12 notice, so the two cannot disagree. Any ineligible
    // result returns below WITHOUT MUTATING ANYTHING — queue, maps, promotions, phase state,
    // reset fields, baselines, counters, or persistence dirtiness. That total-non-mutation
    // property is why the checks all happen here, before the transition begins.
    const capabilities = resolveManagementCapabilities(state, config)
    const eligibility = evaluateResetEligibility(state, config, capabilities)

    if (!eligibility.eligible) {
        if (eligibility.code === "queue-not-empty") {
            // DD-5 — reset NEVER discards staged work. Entry used to clear the queue and
            // report the loss only AFTER the destructive transition (R-2); now a nonempty
            // queue is a hard rejection and the agent keeps its authored intent.
            //
            // DD-19 tri-state: the op count is always truthful; the planned delta renders only
            // when the queue representation provides an authoritative total. An invalid
            // compiled plan carries errors without effects, so no total is fabricated.
            // `operation(s)` is rendered LITERALLY, per §7.3's exact string. An earlier draft
            // pluralized it; that is nicer prose but it is a change to agent-facing contract
            // text, which §13.1 snapshot-pins. Improving it is a CP revision to propose, not a
            // deviation to make silently.
            const ops = eligibility.queueOpCount ?? 0
            // CP-ctx-084 C-8: where the removal-credit policy holds, the displayed planned delta is the composed
            // (counted) queue total less the compress reasoning ICM will not credit. Elsewhere the display is
            // unchanged. The log below keeps the raw value either way.
            const route = resolveRemovalRoute(state, ctx.messages)
            const displayedDelta =
                eligibility.queuePlannedDelta !== undefined && omitsReasoningCredit(route)
                    ? countedQueueTotal(state, ctx.messages) - omittedPlanReasoning(state.stagedOps, route)
                    : eligibility.queuePlannedDelta
            const message =
                eligibility.queuePlannedDelta !== undefined
                    ? `icm-cmd reset unavailable: the management queue holds ${ops} staged operation(s) (planned delta ~${displayedDelta}). Execute it or use icm-cmd queue-clear; reset made no changes.`
                    : `icm-cmd reset unavailable: the management queue holds ${ops} staged operation(s); planned effect not fully estimable. Execute it or use icm-cmd queue-clear; reset made no changes.`
            logger.info("reset rejected — staged queue not empty", {
                opCount: ops,
                plannedDelta: eligibility.queuePlannedDelta ?? null,
            })
            return { success: false, message }
        }
        const message = E13_MESSAGES[eligibility.code]
        logger.info("reset rejected", { code: eligibility.code })
        return { success: false, message }
    }

    const candidate = snapshotPersistedSessionState(state)
    const awareness = candidate.session.contextAwareness
    if (!awareness || typeof awareness !== "object" || Array.isArray(awareness))
        throw new Error("reset snapshot lacks serialized context awareness")
    candidate.session.contextAwareness = {
        ...awareness,
        managementCycleCount:
            state.contextAwareness.managementCycleCount +
            (state.contextAwareness.managementPhaseActive && state.phaseHadManagementTool
                ? 1
                : 0),
    }
    if (!(await ctx.persistCandidate(candidate)))
        throw new Error("ICM reset control candidate could not be persisted")

    const installation = ctx.check?.()

    // === STATE TRANSITION (§5.1) ===
    // The predicate has already guaranteed the queue is empty, so nothing below can destroy
    // agent-authored work. `handleReset` runs inside the caller's exclusive mutation lane
    // (`ipc-server.ts` routes it through `runLocalMutation`), which is what preserves the
    // atomicity this transition assumes.

    // §5.1 item 1 — cycle-credit settlement. Retargeting an ACTIVE ordinary phase that already
    // applied a queue would otherwise silently destroy that phase's earned credit: the
    // increment normally happens only at normal cooldown, which retargeting skips. A fresh
    // WORK/assessment entry, or an active phase with no successful apply, settles nothing.
    // Native installation adopts its accepted total (including fresh rebased history),
    // whether or not this phase earned credit. Only the legacy path computes it here.
    if (installation) state.contextAwareness.managementCycleCount = installation.managementCycleCount
    if (state.contextAwareness.managementPhaseActive && state.phaseHadManagementTool) {
        if (!installation) state.contextAwareness.managementCycleCount++
        logger.info("Reset settled one earned cycle credit before retargeting", {
            managementCycleCount: state.contextAwareness.managementCycleCount,
        })
    }

    // §5.1 item 2 — rebuild the frozen manageable map under all-promote. Clearing the frozen
    // flag forces buildManageableIdMap to re-run on the next injection with allPromoted
    // active, so formerly-protected outputs become addressable. The managed-content skip stays
    // intact — `isManageableEligible` still gates on `bodyFormEligible`'s active-representation
    // check (CP-ctx-054's successor to the retired `manage.toolIds` skip) — so managed/
    // auto-removed content is correctly excluded.
    state.manageableIdMap.clear()
    state.manageableIdMapFrozen = false
    // CP-ctx-047 §3.6/§4.4 — `presentationCoordinate` and `observationSpine` are deliberately NOT
    // cleared here (same reasoning as `exitManagementPhase`). Both would have a cost, too: no
    // transform runs between this command and a `promote` or `enumerate` issued beside it, so
    // clearing would strip the position from exactly the promotions a retarget exists to enable,
    // and the composition from exactly the browsing that decides what to retarget — for a
    // coordinate and a composition that are both still accurate.
    //
    // Pinned by `tests/cp047-observation-spine.test.ts`, which drives this real handler and
    // asserts the spine survives it, with the handler's own success plus the address-map and
    // grant clears as controls — a refused reset clears nothing and would otherwise satisfy the
    // property for the wrong reason.
    // CP-040 §4.2 — cleared with the grants below for the same reason `manageableIdMap` is
    // cleared with them: it is grant-derived, and a retarget re-grants from scratch.
    state.asyncRegionListMap.clear()
    state.promotedCallIds.clear()
    // CP-ctx-047 §7 item 10 - map growth reaches an in-session reset. `growManageableIdMap` sits
    // on a phase-wide gate, so the map DOES grow during one. That is intended: this function
    // clears the map above and unsets the frozen flag so the next injection rebuilds it under
    // `allPromoted`, and growth then appends outputs arriving later in the phase.

    // allPromoted lifts protected-TOOL-NAME checks for EXISTING content, and (CP-037) the
    // compress veto on user-authored messages. Step protection is NOT its lift: that is
    // resetActive's, set just below. The two are distinct (CP-036 5.2) and were described here
    // as if interchangeable.
    // It does not resurrect managed content or auto-removals, and file-path safeguards stay.
    // While `protectedUserMessages` is in force, the instruction currently being executed stays
    // out of reach: compress refuses any range covering it at validation (CP-037 C-4), which is
    // what stands in for the per-message promotion act this path does not perform. That floor is
    // scoped to the config key that constitutes the protected class, so under
    // `protectedUserMessages: false` it is scoped out with the class and the current turn is
    // ordinary content — preserving pre-CP-037 behavior (CP-037 §3.4, A-7).
    state.allPromoted = true
    // resetActive gates reset-specific behaviour (step bypass).
    state.resetActive = true

    // §5.1 item 3 — clear phase-local exit/management staleness so stale values from a prior
    // management phase cannot cause premature closure during reset review/planning (D1).
    state.stepsSinceManagement = 0
    state.managementActivityGeneration = 0
    state.turnBoundaryExit = false
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
    state.turnHasUnresolvedManagementRetry = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.cliManagementOccurredLastStep = false

    // §5.1 item 4 / DD-18 — PRESERVE the held sticky baseline, its validation flag, and the
    // paired `overflowReasoningCarry`. Entry used to clear all three here; that is superseded.
    //
    // Between entry and the first apply NOTHING has transformed, so the held pair is still
    // accurate. Clearing it early exposes stale-high counts (the over-management cascade
    // `post-management-baseline.ts` documents) and orphans the reasoning carry. Cancellation
    // therefore returns the untouched triple to ordinary management.
    //
    // CARRY-TRANSFER RULE (supersede, never zero): at the first successful reset apply the
    // baseline and its validation flag are SUPERSEDED by fresh arming, while
    // `overflowReasoningCarry` is carried through untouched. `armPostManagementBaseline` reads
    // the live carry into the new baseline, and that field is the ONLY provenance for R_prev;
    // the overflow projection base is `lastTokenCount + overflowReasoningCarry`, so zeroing it
    // would UNDER-project the next request — the one error direction the transport floor
    // cannot absorb. ICM's "every baseline-null path clears the carry" invariant is untouched,
    // because supersession never nulls the baseline.

    // §5.1 item 5 — close an active assessment without emitting a false assessment-complete
    // notice.
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        state.assessmentCompletePending = false
    }

    // CP-ctx-065 §6 — the phase this reset retargets, as it stands before reset, so an elevation
    // that ends without completing returns it to its own reason. Null when reset
    // opens the phase itself.
    const retargetedPhase = state.contextAwareness.managementPhaseActive
        ? { reason: state.phaseReason }
        : null

    // §5.1 item 6 — enter/retarget management. No self-activation: `activated` is a
    // prerequisite the predicate enforces, and nothing here sets it.
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "in-session-reset"

    // Reset typically starts INSIDE an already-active management phase, so
    // managementPhaseEntryThisStep is false next transform and the status line would not
    // accompany the reset carrier. Flag the status as due so the phase-transition event
    // carries status.
    state.managementStatusDueThisStep = true

    // CP-ctx-065 §6 — this episode's record. The `tool.execute.after` handler appends `reset.md`
    // to the invoking call's result; the first preparation after initiation checks that the
    // result with the method is in the view ICM sends; and CP-038 QF-4's `reset` row watches the
    // same call for the rest of the episode (`messages/reset-carrier.ts`). Written beside
    // `resetActive = true` so the record and the episode begin together.
    state.resetCarrier = invoker
        ? { invoker, appended: false, presentationPending: true, retargetedPhase }
        : null
    state.resetEndThisPreparation = null
    state.initControlRecord = null

    // §5.1 item 8 — touch nothing else: `activated`, evidence, latch, `resetCount`,
    // accumulation state, and the journals/floor/high-water are all unchanged at entry.

    logger.info("In-session reset initiated", {
        phaseReason: state.phaseReason,
        entryTokens: state.contextAwareness.lastTokenCount,
        resetCount: state.resetCount,
        carrierCallId: invoker?.callId ?? null,
    })

    // §7.3 — states the exact residual scope. No "all content eligible", no "bypasses all // icm-sweep-allow: all content eligible
    // protection checks", and no after-the-fact cleared-queue count (nothing is cleared).
    const message =
        "In-session reset initiated. Outputs under tool-name or step protection are now eligible; all other rules unchanged. Review your context and plan before staging; `execute-management` applies the queue."
    return { success: true, message }
}
