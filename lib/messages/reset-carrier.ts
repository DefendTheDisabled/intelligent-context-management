/**
 * CP-ctx-065 §6 - reset's method arrives in the result of the `icm-cmd reset` call that starts it.
 *
 * Until this change `reset.md` was appended to the system prompt while `resetActive` held. The
 * user: reset "was never supposed to add text to the system prompt." The method now rides the
 * invoking Bash call's returned output, in every mode, through pieces that share one record
 * (`SessionState.resetCarrier`), which lives as long as the episode:
 *
 *   1. `handleReset` writes the record on success, naming the invoking call the IPC invoker fence
 *      resolved before any authority changed (`ipc-server.ts`), and the phase it retargeted.
 *   2. `appendResetMethod` - ICM's `tool.execute.after` handler - appends the method to that call's
 *      output. OpenCode awaits the hook after the tool's own truncation and before storage
 *      (`session/tools.ts:126-134`, `tool/tool.ts:120-145` at opencode `31301107b2`), so the
 *      method is stored with the result and is never truncated.
 *   3. `checkResetFirstPresentation` runs at the first preparation after initiation, after ICM's
 *      management and overflow handling and before its notices: if the result is in the view ICM
 *      will send, with the method, delivery is settled; if not, the reset ELEVATION ends.
 *   4. `reconcileResetInvoker` is CP-038 QF-4's `reset` row: for the rest of the episode, when
 *      cleanup removes the invoking call from a history that is evidence of deletion, the
 *      elevation ends. After first presentation the method is ordinary tool history, so an
 *      `/undo` past the call would otherwise leave every lifted protection with no method in view.
 *
 * Either end is decided the same way: the phase is what it would be without reset (§6). No
 * notice message, no session-start text and no new host interface are involved. Authority is
 * unchanged: eligibility, the empty-queue requirement, immediate activation and sibling
 * `promote`/`enumerate` all stay in `commands/reset.ts`; copied method text grants nothing.
 */

import type { Logger } from "../logger"
import { ensureEnrolledContextAwarenessPolicy, type PluginConfig } from "../config"
import type {
    ResetEnd,
    ResetEndCause,
    ResetEndPhaseOutcome,
    SessionState,
    ToolCallBoundary,
    WithParts,
} from "../state"
import { clearStagedOps } from "../state/staged-queue"
import { stayOpenManagementPhase } from "../state/phase-lifecycle"
import { getCapacityThresholdPct } from "../state/context-count"
import { renderResetPrompt } from "../prompts"
import { findLatestCompletedCompaction } from "../state/compaction-timestamp"
import { capacityPathAHolds, wrapDirective } from "./inject"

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
 * The exact call that started the episode: the recorded message, holding the recorded part, which
 * is that Bash call. CB-3's part-level rule, by the IDs the invoker fence resolved rather than by
 * re-resolving the call ID across the session, so a call elsewhere that reuses the ID
 * (message-scoped IDs on some routes) is never mistaken for it. The first-presentation check, its
 * storage corroboration and the QF-4 row all locate the call through this one rule.
 */
function locateRecordedInvoker(
    messages: readonly WithParts[],
    invoker: ToolCallBoundary,
): { message: WithParts | undefined; part: any } {
    const message = messages.find((m) => m?.info?.id === invoker.messageId)
    const part = (message?.parts ?? []).find((p: any) => p?.id === invoker.partId) as any
    const isCall = part?.type === "tool" && part.callID === invoker.callId
    return { message, part: isCall ? part : undefined }
}

/**
 * Is the reset call's result, with the method, in the view ICM will send? Read off the prepared
 * view itself - after management materialization and overflow withholding - so every way the
 * method can fail to arrive is observed rather than inferred: the call is not in the view,
 * OpenCode will suppress its errored response, the call failed before the hook (status `error`,
 * or never completed), OpenCode will send a cleared placeholder, or the output no longer holds
 * the method (overflow withheld it, or the hook never ran).
 */
export function findResetPresentation(
    messages: readonly WithParts[],
    invoker: ToolCallBoundary,
): ResetPresentationVerdict {
    const { message, part } = locateRecordedInvoker(messages, invoker)
    if (!message || !part) return { presented: false, cause: "call-absent" }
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
    if (typeof result !== "string" || !result.includes(renderResetMethodBlock())) {
        return { presented: false, cause: "method-absent" }
    }
    return { presented: true }
}

/** What host storage says of the recorded reset call. */
export type StoredInvokerVerdict = "intact" | "gone" | "unavailable"

/** Host evidence, not a numbering result. Core's population/lifecycle observation
 * supplies absence or a partial view; no message-label allocation is involved. */
export interface ResetHistoryEvidence {
    partialView?: boolean
    deletedMessageIds?: readonly string[]
}

/**
 * Corroborate a PENDING first presentation's call against host storage, when the view this host
 * passed lacks it and the host named no `purpose` (audit S1). That view may be the native
 * compactor's head, which can omit a freshly stored reset result while every numbered message
 * survives, so the numbering reconcile has nothing to corroborate; this reads for the one call.
 *
 * Undefined - no read - in every other case: no pending presentation, a named purpose (whose
 * paths decide as before), or the call in the view. A settled reset is never re-read, so there is
 * no continuous monitoring. Storage is the full stored history (a paged database read, which
 * native compaction never narrows), so where it answers, its verdict decides both the QF-4 row
 * and the first-presentation check before any view-dependent rule. As for the numbering
 * corroboration, a failed or empty read is no evidence: an empty read would "confirm" every
 * deletion at once.
 */
export async function corroboratePendingResetInvoker(
    state: SessionState,
    messages: readonly WithParts[],
    purpose: "prompt" | "compaction" | undefined,
    readStored: () => Promise<readonly WithParts[]>,
): Promise<StoredInvokerVerdict | undefined> {
    const carrier = state.resetCarrier
    if (!carrier || !state.resetActive || !carrier.presentationPending) return undefined
    if (purpose !== undefined) return undefined
    if (locateRecordedInvoker(messages, carrier.invoker).part) return undefined
    let stored: readonly WithParts[]
    try {
        stored = await readStored()
    } catch {
        return "unavailable"
    }
    if (stored.length === 0) return "unavailable"
    return locateRecordedInvoker(stored, carrier.invoker).part ? "intact" : "gone"
}

/**
 * Retire the record of an episode that has already ended - completed, cancelled, or cleared by
 * a native compaction. Returns true when a record was retired. A still-pending first-presentation
 * check is dropped with it: it belongs to the episode that started it.
 */
function retireEndedEpisode(state: SessionState, logger: Logger): boolean {
    const carrier = state.resetCarrier
    if (!carrier || state.resetActive) return false
    state.resetCarrier = null
    if (carrier.presentationPending) {
        logger.info("Reset first-presentation check dropped - its episode already ended", {
            callId: carrier.invoker.callId,
        })
    }
    return true
}

/**
 * End the reset ELEVATION only (CP-ctx-065 §6, P12; CP-038 QF-4's `reset` row).
 *
 * Clears reset's grants (the tool-name lift, step-protection lift, promotions) and
 * its staged operations, and retires the episode's record. Applied edits and earned completion
 * stay: no journal, count, evidence or settlement field is touched, so this is neither a
 * completion nor a cancellation of evidence.
 *
 * Deliberately NOT `cancelUnappliedReset`: that routes through `exitManagementPhase`, which closes
 * the whole phase and clears this preparation's overflow facts (`state/phase-lifecycle.ts:81-83`),
 * erasing a fresh overflow directive.
 *
 * The phase is decided as it would be without reset. When reset retargeted a phase that was
 * already open, that phase gets back its reason and continues as ordinary
 * management: the end does not close it - closing it would strand an agent whose entry (an
 * optimize checkpoint's once-per-interval `init-management`, say) is already spent - and it does
 * not override an ordinary exit either (a turn end, say), which closes it as it would have
 * closed without reset. When reset opened the phase itself, `decideResetEndPhase` decides it
 * once this preparation's overflow handling has run.
 */
export function endResetElevation(
    state: SessionState,
    cause: ResetEndCause,
    logger: Logger,
): ResetEnd {
    const retargetedPhase = state.resetCarrier?.retargetedPhase ?? null
    const discardedOps = state.stagedOps.length
    state.allPromoted = false
    state.resetActive = false
    state.resetCarrier = null
    state.promotedCallIds.clear()
    clearStagedOps(state)
    // Surfaces reset re-derived under its grants rebuild without them.
    state.manageableIdMap.clear()
    state.manageableIdMapFrozen = false
    state.asyncRegionListMap.clear()
    // §8.6's disclosure rides this preparation's notice; ordinary figure cadence still applies.
    state.managementStatusDueThisStep = true

    const end: ResetEnd = { cause, retargetedPhase, discardedOps }
    if (retargetedPhase && state.contextAwareness.managementPhaseActive) {
        state.phaseReason = retargetedPhase.reason
        end.phase = "restored"
    }
    state.resetEndThisPreparation = end
    logger.debug("Reset elevation ended", {
        cause,
        discardedOps,
        restoredPhaseReason: end.phase === "restored" ? retargetedPhase?.reason : undefined,
    })
    return end
}

/**
 * Decide the phase of an elevation that ended this preparation and has not been decided yet -
 * a phase reset opened itself. Runs after this preparation's management and overflow handling,
 * so its overflow facts count, and before the phase line, eligibility and notices are built.
 *
 * It stays open as ordinary management if capacity holds it (the PATH A test
 * `resolvePostOverflowDisposition` applies, through the same `capacityPathAHolds`) or this
 * preparation's overflow event does, and closes otherwise - through the ordinary cooldown close in
 * `insertManagementContext`, so the close keeps its single home. There is no second accounting
 * pass and no request rebuild.
 */
export function decideResetEndPhase(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
): ResetEndPhaseOutcome | undefined {
    const end = state.resetEndThisPreparation
    if (!end || end.phase !== undefined) return end?.phase
    if (!state.contextAwareness.managementPhaseActive) {
        end.phase = "inactive"
        return end.phase
    }
    const policy = ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, (m, d) =>
        logger.warn(m, d),
    )
    if (policy && capacityPathAHolds(state, policy, logger)) {
        // Ordinary capacity management. A pending close is held by PATH A in the notice build.
        state.phaseReason = "capacity-threshold"
        end.phase = "capacity"
    } else if (state.overflowEventThisStep) {
        // This preparation's overflow directive tells the agent its tools are licensed; the phase
        // overflow would otherwise have opened is the one that stays.
        state.phaseReason = "overflow"
        if (state.cooldownPending) stayOpenManagementPhase(state)
        end.phase = "overflow"
    } else {
        state.cooldownPending = true
        end.phase = "closing"
    }
    return end.phase
}

export type ResetPresentationOutcome = "none" | "dropped" | "deferred" | "settled" | "ended"

/**
 * The episode's one first-presentation check, and the phase decision for any reset end this
 * preparation. Settling clears `presentationPending`; the record itself lives on for QF-4.
 *
 * Dropped when its episode has already completed or been cancelled: `resetActive` is set only
 * beside the record, and every reset end clears it. Deferred on a native-compaction request,
 * whose view is the older head of history rather than what the agent is sent - named by the
 * host's `purpose` or by explicit partial-view evidence.
 *
 * On a host that supplies no `purpose`, a view WITHOUT the reset call is not by itself a view
 * the agent is sent: the native compactor's head can omit a freshly stored reset result while
 * every other message survives, so general deletion evidence finds nothing to corroborate
 * (audit S1). The check then decides by the evidence the QF-4 row reads (`resetInvokerEvidence`
 * with this preparation's `stored` verdict on the recorded call, from
 * `corroboratePendingResetInvoker`): it waits unless that evidence says the call is gone, so the
 * two never disagree on one view - and where the evidence does say gone, the QF-4 row, which runs
 * first, has already ended the episode. A failed storage read is no evidence, so the check waits
 * and reads again at the next preparation. No `stored` verdict on such a view means the call was
 * in the view before this preparation's own management removed it: the view ICM sends lacks it,
 * so it ends. A host that names the request a `"prompt"` is sending exactly this view; there an
 * absent call is not presented, whatever removed it.
 */
export function checkResetFirstPresentation(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: readonly WithParts[],
    purpose?: "prompt" | "compaction",
    history?: ResetHistoryEvidence,
    stored?: StoredInvokerVerdict,
    /** Native context conversion supplies an ephemeral part ID for the ALREADY authorized
     * row/call. A same-first-row accepted floor re-render may recheck that presentation;
     * neither option changes the recorded invoker or the default v1 behavior. */
    presentation?: { readonly partId?: string; readonly recheck?: boolean },
): ResetPresentationOutcome {
    const partialView =
        purpose === "compaction" ||
        history?.partialView === true
    const carrier = state.resetCarrier
    let outcome: ResetPresentationOutcome = "none"
    let cause: string | undefined
    if (carrier) {
        if (retireEndedEpisode(state, logger)) {
            outcome = carrier.presentationPending ? "dropped" : "none"
        } else if (!carrier.presentationPending && !presentation?.recheck) {
            outcome = "none"
        } else if (partialView) {
            logger.debug("Reset first-presentation check deferred - partial history view", {
                callId: carrier.invoker.callId,
                purpose,
                partialView: history?.partialView,
            })
            outcome = "deferred"
        } else {
            const verdict = findResetPresentation(messages, presentation?.partId === undefined
                ? carrier.invoker : { ...carrier.invoker, partId: presentation.partId })
            const evidence =
                !verdict.presented &&
                verdict.cause === "call-absent" &&
                purpose === undefined &&
                stored !== undefined
                    ? resetInvokerEvidence(carrier.invoker, messages, history, purpose, stored)
                    : undefined
            if (verdict.presented) {
                const pending = carrier.presentationPending
                carrier.presentationPending = false
                if (pending) logger.info("Reset protocol presented", { callId: carrier.invoker.callId })
                outcome = "settled"
            } else if (evidence !== undefined && evidence !== "gone") {
                logger.debug("Reset first-presentation check deferred - call outside this view", {
                    callId: carrier.invoker.callId,
                    stored,
                    evidence,
                })
                outcome = "deferred"
            } else {
                endResetElevation(state, "protocol-not-presented", logger)
                cause = verdict.cause
                outcome = "ended"
            }
        }
    }

    const phase = decideResetEndPhase(state, config, logger)
    if (outcome === "ended" && carrier) {
        logger.info("Reset elevation ended - protocol not presented", {
            callId: carrier.invoker.callId,
            cause,
            appended: carrier.appended,
            discardedOps: state.resetEndThisPreparation?.discardedOps,
            phase,
            thresholdPct: getCapacityThresholdPct(state),
            overflowEvent: state.overflowEventThisStep,
        })
    }
    return outcome
}

export type ResetInvokerEvidence = "survives" | "gone" | "no-evidence"

/**
 * Does the exact Bash call that started the episode still exist - and if not, is this history
 * evidence that cleanup removed it?
 *
 * Survival is CB-3's part-level rule, checked by the recorded message and part IDs rather than by
 * re-resolving the call ID across the session, so a later call that happens to reuse the ID
 * (message-scoped IDs on some routes) cannot make a surviving boundary look ambiguous.
 *
 * A history narrowed by native compaction is never evidence of deletion, as for the
 * `init-management` row; neither is a native-compaction
 * request's view of the older head. When the whole message is gone, a host that names the
 * request a `"prompt"` is authoritative; otherwise explicit host deletion evidence is required.
 *
 * `stored` is host storage's verdict on the recorded call, read only for a pending first
 * presentation on a host that named no purpose (`corroboratePendingResetInvoker`). Storage is the
 * full stored history, never narrowed, so it decides where it answers: a call stored intact is
 * outside this view, not deleted; a call storage no longer holds is gone.
 */
export function resetInvokerEvidence(
    invoker: ToolCallBoundary,
    messages: readonly WithParts[],
    history: ResetHistoryEvidence | undefined,
    purpose: "prompt" | "compaction" | undefined,
    stored?: StoredInvokerVerdict,
): ResetInvokerEvidence {
    const { message, part } = locateRecordedInvoker(messages, invoker)
    if (part) return "survives"
    if (purpose === "compaction") return "no-evidence"
    if (stored === "intact") return "no-evidence"
    if (stored === "gone") return "gone"
    if (findLatestCompletedCompaction(messages as WithParts[]) !== null) return "no-evidence"
    // The message survives without the call: part-level cleanup, observed directly.
    if (message) return "gone"
    if (purpose === "prompt") return "gone"
    if (history?.deletedMessageIds?.includes(invoker.messageId)) {
        return "gone"
    }
    return "no-evidence"
}

export type ResetInvokerReconciliation = "absent" | "retired" | "retained" | "no-evidence" | "ended"

/**
 * CP-038 QF-4's `reset` row, run once per transform BEFORE the `init-management` row and before
 * accounting.
 *
 * Ordered before the `init-management` row so that one cleanup removing both calls ends in one
 * coherent state: this row returns a retargeted `init-management` phase to its own reason, the
 * `init-management` row then finds that phase orphaned too, closes it and restores its latch.
 * Sited before accounting so the transition computes from the repaired grants and phase. A phase
 * reset opened itself is decided after overflow handling (`decideResetEndPhase`).
 *
 * `stored` is this preparation's storage verdict on a pending first presentation's call
 * (`corroboratePendingResetInvoker`); the first-presentation check reads the same verdict.
 */
export function reconcileResetInvoker(
    state: SessionState,
    logger: Logger,
    messages: readonly WithParts[],
    history: ResetHistoryEvidence | undefined,
    purpose: "prompt" | "compaction" | undefined,
    stored?: StoredInvokerVerdict,
): ResetInvokerReconciliation {
    const carrier = state.resetCarrier
    if (!carrier) return "absent"
    if (retireEndedEpisode(state, logger)) return "retired"
    const evidence = resetInvokerEvidence(carrier.invoker, messages, history, purpose, stored)
    if (evidence === "survives") return "retained"
    if (evidence === "no-evidence") {
        logger.debug("Reset invoker not found; this history is not evidence of deletion", {
            callId: carrier.invoker.callId,
            purpose,
            partialView: history?.partialView,
            stored,
        })
        return "no-evidence"
    }
    const end = endResetElevation(state, "invoker-gone", logger)
    logger.info("Reset elevation ended - its initiating call was removed by cleanup", {
        callId: carrier.invoker.callId,
        presentationPending: carrier.presentationPending,
        discardedOps: end.discardedOps,
        restoredPhaseReason: end.phase === "restored" ? end.retargetedPhase?.reason : undefined,
    })
    return "ended"
}
