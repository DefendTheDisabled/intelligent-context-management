import type { SessionState } from "./types"

/**
 * R41 Phase A - the explicit, process-only fact that v1's accumulation counter was ZEROED, recorded
 * by the code that zeroes it.
 *
 * It names a source event, never a counter value: a zeroing at counter 0 is still an event, while a
 * counter decrease, a phase-entry flag or a persist-reason string either misses events or invents
 * them (`init-management` enters a phase without zeroing; `persistPendingReason` is last-writer-wins).
 * `serial` makes the slot an edge: a consumer compares it with the serial it last took, so re-reading
 * never repeats an event, and nothing here ever clears the slot, so a pending event outlives phase
 * exits, cancels and failed writes until a genuinely new zeroing replaces it. Several zeroings in one
 * render leave the last one, in v1's order.
 *
 * Plain and frozen: no timestamp, body, IO, callback or publisher. The slot is replaced, never
 * mutated, so the shallow clones `projectPostInstallState` and valuation make copy a reference they
 * never write. A candidate's fact stays local; `settleAppliedReset` stays silent, while
 * `completeAppliedReset`, which only live state reaches, records. Not persisted
 * (`snapshotPersistedSessionState` names its fields). Binding it to a K-8 cursor is Phase B.
 */
export type AccumulationZeroingCause =
    | "checkpoint-fire"
    | "capacity-entry"
    | "currency-transition"
    | "reset-settlement"

export interface AccumulationZeroing {
    readonly serial: number
    readonly cause: AccumulationZeroingCause
}

export function recordAccumulationZeroing(
    state: Pick<SessionState, "accumulationZeroing">,
    cause: AccumulationZeroingCause,
): void {
    state.accumulationZeroing = Object.freeze({
        serial: (state.accumulationZeroing?.serial ?? 0) + 1,
        cause,
    })
}

/** The source events of one phase step: the currency zeroing and the kernel's own two flags. */
export interface PhaseZeroingEvents {
    resetsAccumulation: boolean
    checkpointFired: boolean
    capacityEntered: boolean
}

/** One phase step's zeroings in the order v1 applies them: the currency zeroing, then a checkpoint or capacity entry. */
export function recordPhaseZeroings(
    state: Pick<SessionState, "accumulationZeroing">,
    events: PhaseZeroingEvents,
): void {
    if (events.resetsAccumulation) recordAccumulationZeroing(state, "currency-transition")
    if (events.checkpointFired) recordAccumulationZeroing(state, "checkpoint-fire")
    if (events.capacityEntered) recordAccumulationZeroing(state, "capacity-entry")
}
