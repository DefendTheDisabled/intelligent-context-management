import type { InitControlRecord, SessionState, WithParts } from "./types"
import type { Logger } from "../logger"
import { resolveInvokerBoundary } from "./invoker-boundary"
import { exitManagementPhase } from "./phase-lifecycle"
import { markPersistPending } from "./persistence"

/**
 * CP-038 §4.12 (B5) + QF-3/QF-4 + DD-40 — the `InitControlRecord` lifecycle.
 *
 * `init-management` is the ONE branch control ICM persists. Everything else in that family
 * — the staged queue, promotion grants, `reset`/`allPromoted`, queue-clear state — is
 * process-local by QF-3 and simply disappears on restart, which is safe because the queue
 * is already lost there. This one is different because it changes a LATCH
 * (`initManagementUsedThisEpoch`) that outlives the process, so if cleanup later removes
 * the command that set it there must be a durable record of what to put back.
 *
 * ## What the record is for, stated as the failure it prevents
 *
 * The agent runs `icm-cmd init-management`; the latch goes true and the optimization phase
 * opens. The user then undoes past that Bash call. Without a record, the epoch's one
 * management opportunity stays consumed by a command that no longer exists in the
 * conversation, and an optimization phase stays open with no invoker behind it. QF-4 calls
 * for both to be repaired: close the orphan phase, restore the pre-command latch once, and
 * durably clear the record.
 *
 * ## DD-40's survivor lifecycle — retention is the default
 *
 * Ordinary reconciliation RETAINS a current-epoch record while its exact invoker boundary
 * survives. The record is consumed or cleared by exactly four events: (a) cleanup that
 * removes the boundary, (b) epoch advance, (c) `reset`, (d) successful compaction.
 * *Reconciliation is not itself a clear trigger* — a point worth stating because the
 * obvious implementation, "consume the record on the first pass that sees it", would break
 * the guarantee on the very first step after the command.
 *
 * DD-40 also requires that a stale prior-epoch record must NOT alter the current latch,
 * which is why the epoch test below runs BEFORE the boundary test rather than after it.
 */

export type InitControlReconciliation =
    | "absent"
    | "retained"
    | "cleared-epoch-advance"
    | "restored-boundary-gone"

/**
 * Does the exact Bash tool-call that authored the record still exist in raw storage?
 *
 * Re-resolves by callID and then requires the SAME message and part, which is CB-3's
 * part-level survival rule for a `tool-call` boundary: part-level cleanup of the authoring
 * message invalidates the boundary even when the message object survives. Resolution
 * returning `null` — absent or ambiguous — is a non-surviving boundary either way.
 */
function invokerSurvives(invoker: InitControlRecord["invoker"], messages: WithParts[]): boolean {
    const current = resolveInvokerBoundary(messages, invoker.callId)
    return (
        current !== null &&
        current.messageId === invoker.messageId &&
        current.partId === invoker.partId
    )
}

/**
 * QF-4's `init-management` row, run once per transform BEFORE accounting so the transition
 * computes from the repaired latch and phase rather than from the orphan.
 *
 * Returns what it did, for the caller's log line — the caller must not re-derive it.
 */
export function reconcileInitControlRecord(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): InitControlReconciliation {
    const record = state.initControlRecord
    if (!record) return "absent"

    // (b) epoch advance. FIRST, because DD-40 forbids a stale prior-epoch record from
    // altering the current latch — and the restore below is exactly such an alteration.
    if (record.checkpointEpoch !== state.checkpointEpoch) {
        state.initControlRecord = null
        markPersistPending(state, "init-control-epoch-advance")
        logger.debug("Init control record cleared — epoch advanced", {
            recordEpoch: record.checkpointEpoch,
            currentEpoch: state.checkpointEpoch,
        })
        return "cleared-epoch-advance"
    }

    if (invokerSurvives(record.invoker, messages)) return "retained"

    // (a) cleanup removed the boundary. Close the orphan phase, restore the latch ONCE,
    // durably clear — in that order, so nothing reads a half-repaired state.
    //
    // The phase is closed only when THIS command opened it. A capacity-entered phase has no
    // CLI boundary and QF-4 sends it down a different row ("re-evaluate from the current
    // count"), so closing it here would destroy a phase the count still justifies. An
    // optimization phase that capacity later joined keeps `phaseReason` as authored —
    // capacity entry only writes the reason when it is the one opening the phase.
    const closedOrphanPhase =
        state.contextAwareness.managementPhaseActive && state.phaseReason === "optimization-checkpoint"
    if (closedOrphanPhase) exitManagementPhase(state)

    state.initManagementUsedThisEpoch = record.preCommandInitManagementUsedThisEpoch
    state.initControlRecord = null
    markPersistPending(state, "init-control-boundary-gone")
    logger.info("Init control record consumed — invoker boundary removed by cleanup", {
        invokerCallId: record.invoker.callId,
        restoredLatch: record.preCommandInitManagementUsedThisEpoch,
        closedOrphanPhase,
    })
    return "restored-boundary-gone"
}

/**
 * DD-40 (c) and (d) — `reset` and successful compaction retire the record outright.
 *
 * Neither restores the pre-command latch, and that is the point of a separate entry: both
 * events reset `initManagementUsedThisEpoch` themselves, on their own terms, so replaying a
 * pre-command value on top would fight the event that just ran. The record has no meaning
 * afterwards either way — reset opens a new phase and compaction retires the journals.
 */
export function clearInitControlRecord(state: SessionState, reason: string): void {
    if (!state.initControlRecord) return
    state.initControlRecord = null
    markPersistPending(state, reason)
}
