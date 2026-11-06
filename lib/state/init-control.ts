import type { SessionState } from "./types"
import { markPersistPending } from "./persistence"

/**
 * CP-038 §4.12 (B5) + QF-3 + DD-40 — retiring the `InitControlRecord`.
 *
 * `init-management` is the ONE branch control ICM persists: it changes a LATCH
 * (`initManagementUsedThisEpoch`) that outlives the process, so the record keeps what to put
 * back if cleanup removes the command that set it. On the 3.x line that repair belongs to the
 * native lifecycle (`host/v2/lifecycle.ts`, `repairInvoker`), which reads Core's invoker
 * evidence; v1's QF-4 transform row (`reconcileInitControlRecord`) left with the v1 repair set
 * (CP-ctx-074 necessity recheck N4). What remains here is DD-40's (c) and (d).
 */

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
