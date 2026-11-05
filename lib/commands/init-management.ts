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

import type { InitControlRecord, SessionState, ToolCallBoundary, WithParts } from "../state"
import type { PluginConfig } from "../config"
import { ensureEnrolledContextAwarenessPolicy } from "../config"
import type { Logger } from "../logger"
// sendIgnoredMessage removed — handlers are called from IPC server (F46).
// Feedback goes via IPC JSON response (immediate) and hook injection (next step).
// TUI rejection in hooks.ts handles its own notification.
import type { CommandInstallation, CommandResult } from "./types"
import {
    formatContextReadout,
    hasCheckpointDistanceAuthority,
    NO_USAGE_READING_MESSAGE,
} from "./context-status"
import { formatTopologyTokens } from "../messages/topology-surface"
import { saveCandidateSessionState, snapshotPersistedSessionState } from "../state/persistence"

export interface InitManagementContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    /**
     * §2.6 QF-2's resolved invoker boundary, threaded from the fence that already proved it
     * exists. Optional in the TYPE because the in-process callers this module also serves
     * cannot always supply one, and a required field they satisfy with `undefined` would be
     * a guarantee the runtime does not hold; the handler warns rather than pretending.
     */
    invoker?: ToolCallBoundary
    /** Native entry supplies a candidate-first Core writer; absent keeps v1 persistence. */
    persistCandidate?: (
        candidate: ReturnType<typeof snapshotPersistedSessionState>,
    ) => Promise<boolean>
    /** Last native lifetime/command-basis admission; the following installation has no await. */
    check?: () => CommandInstallation | void
}

export async function handleInitManagement(ctx: InitManagementContext): Promise<CommandResult> {
    const { state, config, logger } = ctx
    const compact = state.resolvedMode === "compact"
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
    if (!compact && !state.contextAwareness.activated) {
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
    if (!compact && state.initManagementUsedThisEpoch) {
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
            effectiveMode === "compact"
                ? enrolledPolicy.accumulationInterval.compact
                : effectiveMode === "optimize"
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
                ? `init-management unavailable: the management opportunity for this interval has been used. Next assessment checkpoint after ~${formatTopologyTokens(remaining!)} additional tokens of accumulated work.`
                : "init-management unavailable: the management opportunity for this interval has been used. The next assessment checkpoint distance is unavailable until ICM obtains a measured token total.",
        )
        logger.info("init-management rejected — epoch rate limit", {
            remaining,
            accumulationCounter: state.accumulationCounter,
        })
        return { success: false, message }
    }

    // === CANDIDATE (§4.12) — persist BEFORE the live swap ===
    //
    // This command changes a LATCH that outlives the process, so §4.12 makes it the one
    // durable candidate in the branch-control family: "persist record + persisted latch
    // projection before live phase swap", and "persistence failure installs no candidate".
    //
    // The ordering is what makes "did not persist ⇒ did not apply" true by construction
    // (ML-3). The former shape mutated first and saved afterwards, so a failed write left
    // the latch consumed in memory and absent on disk — the divergence a restart would
    // resolve by silently handing the epoch's opportunity back.
    //
    // Written through the ordinary per-session save queue (DD-6), NOT a direct write: a
    // concurrent hook save carrying pre-command state must not land after this candidate.
    //
    // The exclusive lane is already held by the caller (`ipc-server.ts` routes every
    // authority command through `runLocalMutation`), which is what makes the persist
    // `await` below safe to span — re-entering the lane here would deadlock, so this
    // performs ML-3's ORDERING locally rather than calling `runDurableMutation`.
    const record: InitControlRecord | null = ctx.invoker
        ? {
              invoker: ctx.invoker,
              preCommandInitManagementUsedThisEpoch: state.initManagementUsedThisEpoch,
              checkpointEpoch: state.checkpointEpoch,
          }
        : null
    if (!record && !ctx.persistCandidate) {
        // Unreachable from the IPC path: QF-2's fence refuses an authority command whose
        // invoker cannot be resolved, so production always supplies one. Warned rather than
        // refused because the caller that can reach it is a direct in-process caller, and
        // the honest consequence is narrow: the latch still persists, but QF-4 has no
        // boundary to repair it against if cleanup later removes the command.
        logger.warn("init-management has no invoker boundary — QF-4 cannot repair this latch", {
            sessionId: state.sessionId,
        })
    }

    const sessionId = state.sessionId
    const candidate = snapshotPersistedSessionState(state)
    candidate.session.initManagementUsedThisEpoch = true
    if (record) candidate.session.initControlRecord = record
    const serializedAwareness = candidate.session.contextAwareness
    if (
        !serializedAwareness ||
        typeof serializedAwareness !== "object" ||
        Array.isArray(serializedAwareness)
    ) {
        throw new Error("init-management snapshot lacks serialized context awareness")
    }
    candidate.session.contextAwareness = {
        ...serializedAwareness,
        managementPhaseActive: true,
        ...(compact ? { activated: true } : {}),
    }

    const persisted =
        sessionId &&
        (ctx.persistCandidate
            ? await ctx.persistCandidate(candidate)
            : await saveCandidateSessionState(sessionId, candidate, logger, ctx.messages))
    if (!persisted) {
        logger.error("init-management refused — control candidate could not be persisted", {
            sessionId,
        })
        return {
            success: false,
            message: appendContextReadout(
                "init-management unavailable: ICM could not durably record the command, so nothing was changed.",
            ),
        }
    }

    ctx.check?.()

    // === INSTALL — no fallible work past this point (ML-3) ===

    // Close assessment if active (§8.3 step 1)
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        state.assessmentCompletePending = false
    }

    // Compact manual entry is an activation event; the other modes retain B2.
    if (compact) state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "optimization-checkpoint"
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = record
    const entryTokenCount = state.contextAwareness.lastTokenCount
    // H6: cycle count increments at exit, not entry (§3.6)

    logger.info("Management phase initiated via init-management", {
        phaseReason: state.phaseReason,
        entryTokens: entryTokenCount,
        cycleCount: state.contextAwareness.managementCycleCount,
        initControlRecorded: record !== null,
    })

    const message =
        entryTokenCount === null
            ? `Management phase initiated. ${NO_USAGE_READING_MESSAGE}`
            : "Management phase initiated."
    return { success: true, message }
}
