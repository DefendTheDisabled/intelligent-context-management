/** Cost fix D3 P2 (director 2026-11-07, after the code review's S3): what a management render may keep
 * of its read for recovery, and how much the whole process may keep at once.
 *
 * P2 holds one indexed render read per session from the render to that request's `prepared`, the
 * floor's adoption, the session's next preparation, a lifecycle event or disposal. The read keeps the
 * bodies it fetched and a mapped skeleton of every stored row in its scope, so its heap is estimated
 * from both. A read over the per-read cap is not kept, and neither is one that would take the process
 * total over the ceiling; its floor then recovers by its own read, as before P2.
 *
 * The ceiling is held in the process coordination holder, so every ICM activation (one per Location)
 * shares it. It is separate from the index pool: retention never evicts an index. It binds among budget-aware
 * builds: coordination protocol 3 also admits the pre-ceiling P2 test packets, which retain without charging it
 * (recheck R2; none ships). Any later change to this member's shape or meaning bumps the coordination protocol,
 * as for the index pool. The limits are provisional admission limits on ESTIMATED retention, not heap bounds. */
import { coordinationHolder } from "../coordination"

const MiB = 1024 * 1024
/** Calibrated on the A4 heap probe (Core 15a754f4, held minus released at the floor request's
 * management render): g5k 58.1 MB held for 77.5 MB fetched (approxRowBytes) over 5,164 rows, g20k
 * 142.6 MB for 82.0 MB over 20,428 rows; estimate/held 1.01 and 1.00. Out of sample, g1k holds 13.5 MB
 * for 24.1 MB over 1,080 rows; the estimate is 15.5 MB (1.14). The body factor reflects JSC's one-byte strings against
 * approxRowBytes' two bytes a character; the row term is the mapped skeleton of every row. */
export const RETAINED_BODY_FACTOR = 0.4
export const RETAINED_BYTES_PER_ROW = 5400
/** The largest read kept: about 1.4 times the largest measured (A4 g20k, 142.6 MB; 192 MiB is 201.3 MB), and below a
 * never-compressed 20K session's read, which fetches every stored body. */
export const RECOVERY_RETAIN_MAX_BYTES = 192 * MiB
/** The process total without configuration: about three 20K reads or eight 5K reads at once. ICM sizes it from
 * icm.jsonc `memoryLimits.recoveryRetentionBytes` (fix4; "auto" by default). */
export const RECOVERY_RETENTION_CEILING_BYTES = 512 * MiB

/** Estimated heap a retained read holds: its fetched bodies and one mapped skeleton a row. */
export function retainedReadEstimate(hydratedBytes: number, rows: number): number {
    return Math.round(RETAINED_BODY_FACTOR * hydratedBytes) + RETAINED_BYTES_PER_ROW * rows
}

export interface RetentionBudget { ceilingBytes: number; usedBytes: number }

export function createRetentionBudget(ceilingBytes = RECOVERY_RETENTION_CEILING_BYTES): RetentionBudget {
    if (!(ceilingBytes >= 0)) throw new Error("ICM recovery retention needs a non-negative ceiling")
    return { ceilingBytes, usedBytes: 0 }
}

/** fix4: `ceilingBytes` sizes the process budget only when this call creates it; the first activation's wins. */
export function processRetentionBudget(ceilingBytes = RECOVERY_RETENTION_CEILING_BYTES): RetentionBudget {
    return coordinationHolder().recoveryRetention ??= createRetentionBudget(ceilingBytes)
}

/** Reserve `bytes`, or undefined when that would take the total over the ceiling. The release is idempotent. */
export function reserveRetention(budget: RetentionBudget, bytes: number): (() => void) | undefined {
    if (budget.usedBytes + bytes > budget.ceilingBytes) return undefined
    budget.usedBytes += bytes
    let released = false
    return () => {
        if (released) return
        released = true
        budget.usedBytes -= bytes
    }
}

let perReadCap = RECOVERY_RETAIN_MAX_BYTES
export const recoveryRetainCap = () => perReadCap
/** Test-only: the per-read cap; undefined restores the default. */
export function setRecoveryRetainCapForTests(bytes?: number): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setRecoveryRetainCapForTests is test-only")
    perReadCap = bytes ?? RECOVERY_RETAIN_MAX_BYTES
}
