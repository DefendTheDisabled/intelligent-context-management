/** Cost fix D2: process-wide first-come admission of cold restoration.
 *
 * A restart burst gives every session's first request a cold restoration at once: a full history read,
 * record decode, graph and kernel restore. Left alone, all of them advance together through their awaits,
 * so the median session finishes near the end of the burst's total work rather than halfway through it.
 * Admitting one or two at a time, first come first served, lets sessions finish in turn. The total work
 * is unchanged (the shared cold read in driver-services lowers it), and nothing waits on a hook budget:
 * the owner takes its slot inside preRender's own preparation, which Core stops waiting for after its
 * budget without marking the owner failing, and the context hook already waits for that preparation.
 *
 * Held in the process coordination holder, so every ICM activation (one per Location) shares one queue. */
import { coordinationHolder } from "../coordination"

export const COLD_ADMISSION_SLOTS = 2

export interface ColdAdmission {
    readonly slots: number
    active: number
    readonly waiting: Array<() => void>
}

export function createColdAdmission(slots = COLD_ADMISSION_SLOTS): ColdAdmission {
    if (!Number.isInteger(slots) || slots < 1) throw new Error("ICM cold admission needs at least one slot")
    return { slots, active: 0, waiting: [] }
}

export function processColdAdmission(): ColdAdmission {
    const holder = coordinationHolder()
    return (holder.coldAdmission ??= createColdAdmission()) as ColdAdmission
}

/** Wait for a slot; the returned release is idempotent and admits the next waiter. */
export async function admitCold(queue: ColdAdmission): Promise<() => void> {
    if (queue.active < queue.slots) queue.active++
    else await new Promise<void>((admit) => queue.waiting.push(admit)) // the releaser passes its slot on
    let released = false
    return () => {
        if (released) return
        released = true
        const next = queue.waiting.shift()
        if (next) next()
        else queue.active--
    }
}
