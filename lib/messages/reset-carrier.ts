/**
 * CP-ctx-065 §6 - reset's method arrives in the result of the `icm-cmd reset` call that starts it.
 *
 * Until this change `reset.md` was appended to the system prompt while `resetActive` held. The
 * user: reset "was never supposed to add text to the system prompt." The method now rides the
 * invoking Bash call's returned output, in every mode, through three pieces that share one record
 * (`SessionState.resetCarrier`):
 *
 *   1. `handleReset` writes the record on success, naming the invoking call the IPC invoker fence
 *      resolved before any authority changed (`ipc-server.ts`).
 *   2. `appendResetMethod` - ICM's `tool.execute.after` handler - appends the method to that call's
 *      output. OpenCode awaits the hook after the tool's own truncation and before storage
 *      (`session/tools.ts:126-134`, `tool/tool.ts:120-145` at opencode `31301107b2`), so the
 *      method is stored with the result and is never truncated.
 *   3. `checkResetFirstPresentation` runs at the first preparation after initiation, after ICM's
 *      management and overflow handling and before its notices: if the result is in the view ICM
 *      will send, with the method, delivery is settled; if not, the reset ELEVATION ends.
 *
 * No notice message, no session-start text and no new host interface are involved. Authority is
 * unchanged: eligibility, the empty-queue requirement, immediate activation and sibling
 * `promote`/`enumerate` all stay in `commands/reset.ts`; copied method text grants nothing.
 */

import type { Logger } from "../logger"
import { ensureEnrolledContextAwarenessPolicy, type PluginConfig } from "../config"
import type { SessionState, ToolCallBoundary, WithParts } from "../state"
import { clearStagedOps } from "../state/staged-queue"
import { stayOpenManagementPhase } from "../state/phase-lifecycle"
import { getCapacityThresholdPct } from "../state/context-count"
import { renderResetPrompt } from "../prompts"
import { wrapDirective } from "./inject"

/**
 * The method block appended to the reset call's result: canonical `reset.md`, headed
 * `ICM · Reset protocol.` inside the usual ICM directive wrapper (§8.6).
 *
 * Line endings are normalized because the generated prompt keeps whatever the checkout has
 * (CRLF on a Windows working tree); the stored result must be the same bytes on every checkout.
 */
export function renderResetMethodBlock(): string {
    const method = renderResetPrompt().replace(/\r\n/g, "\n").trim()
    return wrapDirective(`Reset protocol.\n\n${method}`)
}

/** The `tool.execute.after` input/output shapes (`packages/plugin/src/index.ts:297-304`). */
export interface ToolExecuteAfterInput {
    tool: string
    sessionID: string
    callID: string
}

export interface ToolExecuteAfterOutput {
    title: string
    output: string
    metadata: any
}

/**
 * Append the method to the reset call's returned output - once, and only to that call.
 *
 * Matched by call ID alone, as the invoker fence matches it: a call ID names exactly one tool
 * call, so a tool-name literal would add coupling without discrimination
 * (`state/invoker-boundary.ts`).
 *
 * Declines when the episode has already ended (`resetActive` false): a sibling call in the same
 * step can apply the queue and complete the reset before this call returns, and the method must
 * not be taught for a phase that has closed. The first-presentation check then drops the record.
 */
export function appendResetMethod(
    state: SessionState,
    input: ToolExecuteAfterInput,
    output: ToolExecuteAfterOutput,
    logger: Logger,
): boolean {
    const carrier = state.resetCarrier
    if (!carrier || carrier.appended || input.callID !== carrier.invoker.callId) return false
    if (!state.resetActive) {
        logger.info("Reset protocol not appended - its episode ended before the call returned", {
            callId: input.callID,
        })
        return false
    }
    if (typeof output?.output !== "string") {
        logger.warn("Reset protocol not appended - the call's output is not text", {
            callId: input.callID,
            tool: input.tool,
        })
        return false
    }
    const base = output.output
    const separator = base.length === 0 ? "" : base.endsWith("\n") ? "\n" : "\n\n"
    const block = renderResetMethodBlock()
    output.output = base + separator + block
    carrier.appended = true
    logger.info("Reset protocol appended to its invoking call's result", {
        callId: input.callID,
        tool: input.tool,
        methodChars: block.length,
    })
    return true
}

/** ICM's `tool.execute.after` hook. Every tool call passes through; only the reset call is touched. */
export function createResetCarrierHandler(sessions: Map<string, SessionState>, logger: Logger) {
    return async (input: ToolExecuteAfterInput, output: ToolExecuteAfterOutput): Promise<void> => {
        const state = sessions.get(input.sessionID)
        if (!state?.resetCarrier) return
        appendResetMethod(state, input, output, logger.forSession(input.sessionID))
    }
}

export type ResetPresentationVerdict =
    | { presented: true }
    | {
          presented: false
          cause:
              | "call-absent"
              | "errored-response-suppressed"
              | "call-not-completed"
              | "result-cleared"
              | "method-absent"
      }

/**
 * OpenCode drops an errored assistant response from the model request unless it was aborted
 * with something besides step markers and reasoning (`session/message-v2.ts:336-353` at
 * `31301107b2`; `replayed-reasoning.ts` mirrors the same rule).
 */
function isSuppressedErroredResponse(message: WithParts): boolean {
    const info = message.info as any
    if (info?.role !== "assistant" || !info.error) return false
    const aborted =
        info.error.name === "MessageAbortedError" &&
        (message.parts ?? []).some(
            (part: any) => part.type !== "step-start" && part.type !== "reasoning",
        )
    return !aborted
}

/**
 * Is the reset call's result, with the method, in the view ICM will send? Read off the prepared
 * view itself - after management materialization and overflow withholding - so every way the
 * method can fail to arrive is observed rather than inferred: the call is gone, OpenCode will
 * suppress its errored response, the call failed before the hook (status `error`, or never
 * completed), OpenCode will send a cleared placeholder, or the output no longer holds the
 * method (overflow withheld it, or the hook never ran).
 */
export function findResetPresentation(
    messages: readonly WithParts[],
    invoker: ToolCallBoundary,
): ResetPresentationVerdict {
    const method = renderResetMethodBlock()
    for (const message of messages) {
        for (const raw of message.parts ?? []) {
            const part = raw as any
            if (part?.type !== "tool" || part.callID !== invoker.callId) continue
            if (isSuppressedErroredResponse(message)) {
                return { presented: false, cause: "errored-response-suppressed" }
            }
            if (part.state?.status !== "completed") {
                return { presented: false, cause: "call-not-completed" }
            }
            if (part.state.time?.compacted) {
                return { presented: false, cause: "result-cleared" }
            }
            const result = part.state.output
            if (typeof result !== "string" || !result.includes(method)) {
                return { presented: false, cause: "method-absent" }
            }
            return { presented: true }
        }
    }
    return { presented: false, cause: "call-absent" }
}

export type ResetElevationPhaseOutcome = "capacity" | "overflow" | "closing" | "inactive"

/**
 * End the reset ELEVATION only (CP-ctx-065 §6, P12).
 *
 * Clears reset's grants (the tool-name lift, the step-protection and floor lifts, promotions) and
 * its staged operations. Applied edits and earned completion stay: no journal, count, evidence or
 * settlement field is touched, so this is neither a completion nor a cancellation of evidence.
 *
 * Deliberately NOT `cancelUnappliedReset`: that routes through `exitManagementPhase`, which closes
 * the whole phase and clears this preparation's overflow facts (`state/phase-lifecycle.ts:81-83`),
 * erasing a fresh overflow directive. Here the overflow event and projection are left alone.
 *
 * The phase is then decided as it would be without reset: it stays open as ordinary management if
 * capacity (the same PATH A test `resolvePostOverflowDisposition` applies) or this preparation's
 * overflow event holds it, and closes otherwise - through the ordinary cooldown close in
 * `insertManagementContext`, so the close keeps its single home. Everything built afterwards in
 * the same preparation (phase line, eligibility, overflow directive) reads that outcome; there is
 * no second accounting pass and no request rebuild.
 */
export function endResetElevation(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
): { discardedOps: number; phase: ResetElevationPhaseOutcome; thresholdPct: number } {
    const discardedOps = state.stagedOps.length
    state.allPromoted = false
    state.resetActive = false
    state.promotedCallIds.clear()
    clearStagedOps(state)
    // Surfaces reset re-derived under its grants rebuild without them.
    state.manageableIdMap.clear()
    state.manageableIdMapFrozen = false
    state.asyncRegionListMap.clear()
    // §8.6's disclosure rides this preparation's notice; the status line accompanies it.
    state.resetPresentationDisclosurePending = true
    state.managementStatusDueThisStep = true

    const thresholdPct = getCapacityThresholdPct(state)
    if (!state.contextAwareness.managementPhaseActive) {
        return { discardedOps, phase: "inactive", thresholdPct }
    }
    const policy = ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, (m, d) =>
        logger.warn(m, d),
    )
    const threshold = policy?.thresholds.managementPhase ?? 0
    if (threshold > 0 && thresholdPct >= threshold) {
        // Ordinary capacity management. A pending close is held by PATH A in the notice build.
        state.phaseReason = "capacity-threshold"
        return { discardedOps, phase: "capacity", thresholdPct }
    }
    if (state.overflowEventThisStep) {
        // This preparation's overflow directive tells the agent its tools are licensed; the phase
        // overflow would otherwise have opened is the one that stays.
        state.phaseReason = "overflow"
        if (state.cooldownPending) stayOpenManagementPhase(state)
        return { discardedOps, phase: "overflow", thresholdPct }
    }
    state.cooldownPending = true
    return { discardedOps, phase: "closing", thresholdPct }
}

export type ResetPresentationOutcome = "none" | "dropped" | "settled" | "ended"

/**
 * The episode's one first-presentation check. Consumes the record whatever the outcome.
 *
 * Dropped when its episode has already completed or been cancelled: `resetActive` is set only
 * beside the record, and every reset end clears it.
 */
export function checkResetFirstPresentation(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: readonly WithParts[],
): ResetPresentationOutcome {
    const carrier = state.resetCarrier
    if (!carrier) return "none"
    state.resetCarrier = null
    const callId = carrier.invoker.callId
    if (!state.resetActive) {
        logger.info("Reset first-presentation check dropped - its episode already ended", {
            callId,
        })
        return "dropped"
    }
    const verdict = findResetPresentation(messages, carrier.invoker)
    if (verdict.presented) {
        logger.info("Reset protocol presented", { callId })
        return "settled"
    }
    const outcome = endResetElevation(state, config, logger)
    logger.info("Reset elevation ended - protocol not presented", {
        callId,
        cause: verdict.cause,
        appended: carrier.appended,
        discardedOps: outcome.discardedOps,
        phase: outcome.phase,
        thresholdPct: outcome.thresholdPct,
        overflowEvent: state.overflowEventThisStep,
    })
    return "ended"
}
