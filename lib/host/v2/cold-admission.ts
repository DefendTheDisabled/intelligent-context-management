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

/** Cold-burst stall A/B (outer 53a9e3ac): a session whose stored history is tiny takes no slot. The slots bound
 * concurrent HEAVY cold restorations (memory and main thread); a tiny one imposes neither, but behind two large
 * restorations it waited minutes (a Task fan-out of fresh subagent sessions has exactly that shape). The signal is
 * exact and read before any history: the stored-row count of one metadata view (`view({presented: false})`, no
 * bodies). It is read only when every slot is held (review 7d0f13d8 R3): with a slot free the preparation takes it at
 * once and pays nothing. The count is an exact snapshot at decision time, not a lease on the history's later size and
 * not a byte or work bound: at 16 rows a full cold read costs about 1 ms at the measured mean (53 us/row, 37-39 KB
 * rows) and about 40 ms if every row were the largest measured output (1.6 MB). The bypassed session runs its FULL
 * preparation; only the wait for a slot is skipped. A failed count waits for a slot, as before. */
export const COLD_ADMISSION_TINY_ROWS = 16

export interface ColdAdmitterOptions {
    readonly queue: () => ColdAdmission
    /** The session's stored-row count, read before any history. */
    readonly rows: (sessionID: string) => Promise<number>
    readonly tinyRows?: number
    readonly debug?: (sessionID: string, text: string, data?: Record<string, unknown>) => void
}
/** The owner's `admitCold`: a slot, or none for a tiny history. Its release is idempotent either way. */
export function createColdAdmitter(options: ColdAdmitterOptions): (sessionID: string) => Promise<() => void> {
    const tiny = options.tinyRows ?? COLD_ADMISSION_TINY_ROWS
    return async (sessionID) => {
        const queue = options.queue()
        // A free slot is claimed at once, with no size read.
        if (queue.active < queue.slots) return admitCold(queue)
        let rows: number | undefined
        try { rows = await options.rows(sessionID) }
        catch (error) { options.debug?.(sessionID, "ICM cold admission size unavailable; the preparation takes a slot", { error: String(error) }) }
        if (rows !== undefined && Number.isInteger(rows) && rows >= 0 && rows <= tiny) {
            options.debug?.(sessionID, "ICM cold preparation takes no slot; its history is tiny", { rows, tiny })
            return () => {}
        }
        return admitCold(queue)
    }
}