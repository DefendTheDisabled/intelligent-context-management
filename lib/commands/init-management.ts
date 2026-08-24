/**
 * ICM init-management CLI command handler.
 * Enters management phase for context optimization.
 *
 * CLI command (NOT a registered tool) — requires deliberate, prompt-informed
 * invocation. Anti-eagerness by design: no tool-use schema push (§8.1).
 *
 * Usage conditions (§8.2):
 *   - At user direction, OR
 *   - When assessment concludes context optimization would serve the work ahead
 *
 * Rate-limited to once per accumulation interval (epoch).
 */

import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import { ensureEnrolledContextAwarenessPolicy } from "../config"
import type { Logger } from "../logger"
// sendIgnoredMessage removed — handlers are called from IPC server (F46).
// Feedback goes via IPC JSON response (immediate) and hook injection (next step).
// TUI rejection in hooks.ts handles its own notification.
import type { CommandResult } from "./types"
import {
    formatContextReadout,
    hasCheckpointDistanceAuthority,
    NO_USAGE_READING_MESSAGE,
} from "./context-status"
import { markPersistPending, saveSessionState } from "../state/persistence"

export interface InitManagementContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

export async function handleInitManagement(ctx: InitManagementContext): Promise<CommandResult> {
    const { state, config, logger } = ctx
    const appendContextReadout = (message: string): string => {
        return `${message}\n${formatContextReadout(state, config)}`
    }

    // === VALIDATION ===

    // Already in management phase
    if (state.contextAwareness.managementPhaseActive) {
        const message = appendContextReadout(
            "init-management unavailable: already in management phase.",
        )
        logger.info("init-management rejected — already in management phase")
        return { success: false, message }
    }

    // B2 (§8.3 step 1, Addendum A.1): activation precondition. ICM must have activated via a
    // prior assessment checkpoint, capacity threshold, or Overflow-Threshold — init-management is
    // NOT an activation event. Checked BEFORE the epoch limit per §8.3 ordering. No user-directed
    // bypass: user direction overrides the agent's discretion, not the system's precondition (§8.2).
    if (!state.contextAwareness.activated) {
        const message = appendContextReadout(
            "init-management unavailable: no assessment checkpoint, capacity-threshold event, or Overflow-Threshold event has occurred yet.",
        )
        logger.info("init-management rejected — not activated")
        return { success: false, message }
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) {
        return {
            success: false,
            message: appendContextReadout(
                "init-management unavailable: enrolled context-awareness policy is absent.",
            ),
        }
    }

    // Epoch rate limit — one use per accumulation interval (§8.4)
    if (state.initManagementUsedThisEpoch) {
        // Defense-in-depth: resolve "auto" inline (same pattern as updateContextUsage).
        // state.resolvedMode should be set by system prompt handler, but if unresolved,
        // "auto" === "optimize" is false → falls to cyclic interval, which may be 0
        // (disabled) — silently preventing the correct rate-limit message.
        let effectiveMode = state.resolvedMode ?? enrolledPolicy.configuredMode
        if (effectiveMode === "auto") {
            effectiveMode =
                (state.modelContextLimit ?? 0) >= config.contextAwareness.modeAutoThreshold
                    ? "optimize"
                    : "cyclic"
        }
        const accumulationInterval =
            effectiveMode === "optimize"
                ? enrolledPolicy.accumulationInterval.optimize
                : enrolledPolicy.accumulationInterval.cyclic
        if (accumulationInterval === 0) {
            return {
                success: false,
                message: appendContextReadout(
                    `No accumulation checkpoint is scheduled for the effective ${effectiveMode} mode.`,
                ),
            }
        }
        const hasDistance = hasCheckpointDistanceAuthority(state)
        const remaining = hasDistance
            ? Math.max(0, accumulationInterval - state.accumulationCounter)
            : null
        const message = appendContextReadout(
            hasDistance
                ? `init-management unavailable: the management opportunity for this interval has been used. Next assessment checkpoint after ~${Math.round(remaining! / 1000)}K additional tokens of accumulated work.`
                : "init-management unavailable: the management opportunity for this interval has been used. The next assessment checkpoint distance is unavailable until ICM obtains a measured token total.",
        )
        logger.info("init-management rejected — epoch rate limit", {
            remaining,
            accumulationCounter: state.accumulationCounter,
        })
        return { success: false, message }
    }

    // === STATE TRANSITION ===

    // Close assessment if active (§8.3 step 1)
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        state.assessmentCompletePending = false
    }

    // Enter management phase. No self-activation — activation is a precondition (B2);
    // init-management is NOT an activation event (§8.3, Addendum A.1).
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "optimization-checkpoint"
    state.initManagementUsedThisEpoch = true
    const entryTokenCount = state.contextAwareness.lastTokenCount
    state.managementEntryTokenCount = entryTokenCount ?? 0
    // H6: cycle count increments at exit, not entry (§3.6)

    logger.info("Management phase initiated via init-management", {
        phaseReason: state.phaseReason,
        entryTokens: entryTokenCount,
        entryFloorAvailable: entryTokenCount !== null,
        cycleCount: state.contextAwareness.managementCycleCount,
    })

    // A2: flush so initManagementUsedThisEpoch=true survives a restart (DD-3). Runs on the
    // IPC path (outside the message pipeline), so a direct write carries no §3.9 concern;
    // the per-session queue (DD-6) orders it with hook saves. `state` is the real session
    // state (ipc-server.ts: sessions.get) and `logger` is already session-scoped (slog).
    //
    // CP-038 §2.14 / DD-61 `required` half: awaited and checked, not fire-and-forget.
    // `saveSessionState` NEVER rejects — every path returns a boolean (no sessionId,
    // serialize failure, write failure, success) — so the former `.catch()` was dead code
    // and a failed write was silently lost. Check the resolved boolean instead, and re-arm
    // the coalesced flush so the divergence is transient rather than permanent.
    if (!(await saveSessionState(state, logger))) {
        logger.error("Failed to persist init-management state", { sessionId: state.sessionId })
        markPersistPending(state, "init-management-save-failed")
    }

    const message =
        entryTokenCount === null
            ? `Management phase initiated. Entry-relative hard floor unavailable: ${NO_USAGE_READING_MESSAGE.charAt(0).toLowerCase()}${NO_USAGE_READING_MESSAGE.slice(1)}`
            : "Management phase initiated."
    return { success: true, message }
}
