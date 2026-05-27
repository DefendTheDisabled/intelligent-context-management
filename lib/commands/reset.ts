/**
 * ICM reset CLI command handler.
 * Initiates in-session reset for full context management.
 *
 * CLI command (NOT a registered tool) — requires deliberate, prompt-informed
 * invocation. Anti-eagerness by design (§8.1).
 *
 * Reset leverages existing v2 mechanisms:
 *   - allPromoted: bypasses all protection checks
 *   - Hard floor suspended via resetActive flag
 *   - Turn protection bypassed during reset
 *   - Management phase with phaseReason "in-session-reset"
 *
 * Gated access (§13.5.1): agents learn about reset ONLY through one-shot
 * notice E.12, injected when trigger criteria are met.
 */

import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../strategies/utils"
import type { CommandResult } from "./types"

export interface ResetContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

export async function handleReset(ctx: ResetContext): Promise<CommandResult> {
    const { client, state, config, logger, sessionId, messages } = ctx
    const params = getCurrentParams(state, messages, logger)

    // === VALIDATION (§13.5.3, E.13) ===

    // Already in reset
    if (state.resetActive) {
        const message = "icm reset unavailable: reset already active."
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        logger.info("reset rejected — already active")
        return { success: false, message }
    }

    // Reset disabled in config
    if (!config.contextAwareness.reset.enabled) {
        const message = "In-session reset is disabled in the current configuration."
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        logger.info("reset rejected — disabled in config")
        return { success: false, message }
    }

    // User-directed reset is always valid per §13.5.2, so no further
    // trigger criteria checks needed — user direction is always valid.

    // === STATE TRANSITION (§13.5.3) ===

    // Step 1: allPromoted — bypasses all protection checks
    state.allPromoted = true

    // Step 2: resetActive — gates reset-specific behavior
    state.resetActive = true

    // Step 3: Close assessment if active
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        state.assessmentCompletePending = false
    }

    // Step 4: Enter management phase
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "in-session-reset"

    // Step 5: Capture managementEntryTokenCount (for relative hard floor — suspended during reset)
    state.managementEntryTokenCount = state.contextAwareness.lastTokenCount ?? 0

    logger.info("In-session reset initiated", {
        phaseReason: state.phaseReason,
        entryTokens: state.managementEntryTokenCount,
        resetCount: state.resetCount,
    })

    // E.13: Success message
    const message =
        "In-session reset initiated. All content eligible for management. Hard floor suspended. Review context, plan management in batches, execute in close sequence."
    await sendIgnoredMessage(client, sessionId, message, params, logger)
    return { success: true, message }
}
