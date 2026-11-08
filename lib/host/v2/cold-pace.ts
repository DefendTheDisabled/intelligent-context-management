/** Final cold scope (outer ffa9102 section 4): time-sliced event-loop turns inside a detached cold derivation.
 *
 * On a saturated main thread every pending session advances one step per loop pass, so a cold restoration's long
 * synchronous stretches (record decode, certification, graph, mapping) lengthen every other session's pass. A pacer
 * gives the loop one turn once this derivation has run COLD_SLICE_MS without one. Short restorations never reach the
 * slice, so they never pay a pass.
 *
 * Used only where the working state is unpublished and only outside synchronous sections: the cold restore
 * selection's record branch (a private read-model and locals) and the cold lifecycle restore's full read before its
 * single synchronous section (S2/R3). Every pace point is followed by the same supersession checks that already
 * follow those derivations' awaits, so a pace point adds no new kind of window. Warm paths never pace.
 *
 * Under load a turn costs the yielder one pass while it holds its cold-admission slot; the A/B in the final cold
 * re-measure decides whether the trade earns its place. */
import { testFreezeActive } from "../../state/test-freeze"

/** Uninterrupted cold work, ms, before a pacer gives the event loop a turn. */
export const COLD_SLICE_MS = 50

let paceOff = false
let stagePlant: number | undefined
let turns = 0

/** A pacer for one cold derivation: awaiting it gives the event loop a turn when this derivation has run at least
 * the slice since its start or its last turn, and otherwise returns at once. */
export function createColdPacer(sliceMs = COLD_SLICE_MS): () => Promise<void> {
    let last = performance.now()
    return async () => {
        if (stagePlant !== undefined) {
            const until = performance.now() + stagePlant
            while (performance.now() < until) { /* test-only stand-in for a heavy stage */ }
        }
        if (paceOff || performance.now() - last < sliceMs) return
        turns++
        await new Promise<void>((resolve) => setImmediate(resolve))
        last = performance.now()
    }
}

/** Test-only: no turns (the control arm); every pace point still runs its planted stage. */
export function setColdPaceForTests(enabled: boolean): void {
    if (!testFreezeActive()) throw new Error("setColdPaceForTests is test-only")
    paceOff = !enabled
}
/** Test-only: busy-wait `ms` at every pace point, standing in for a heavy synchronous stage before it. */
export function plantColdStageForTests(ms?: number): void {
    if (!testFreezeActive()) throw new Error("plantColdStageForTests is test-only")
    stagePlant = ms
}
/** Test-only: turns given since the last call. */
export function takeColdPaceTurnsForTests(): number {
    if (!testFreezeActive()) throw new Error("takeColdPaceTurnsForTests is test-only")
    const taken = turns
    turns = 0
    return taken
}
