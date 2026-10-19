import { AsyncLocalStorage } from "node:async_hooks"
import type { BigIntStats } from "node:fs"

export interface ObjectIdentity {
    readonly dev: bigint
    readonly ino: bigint
    /** Creation time, not change time; zero means the filesystem reports none. */
    readonly birthNs: bigint
}

/** CP-ctx-072 DD-4(a), pending Sean's answer: change only this value for option (b). */
export const BOTH_ZERO_BIRTH_POLICY: "accept" | "refuse" = "accept"

interface ComparisonCounts {
    zeroBirthComparisons: number
}

// A sweep's diagnostic must not include a concurrent sweep's comparisons.
// This is process-only accounting, not a saved identity or a filesystem probe.
const comparisons = new AsyncLocalStorage<ComparisonCounts>()

export function trackIdentityComparisons<T>(run: () => T): T {
    return comparisons.run({ zeroBirthComparisons: 0 }, run)
}

export function zeroBirthComparisonCount(): number {
    return comparisons.getStore()?.zeroBirthComparisons ?? 0
}

export function identityFromStats(stats: BigIntStats): ObjectIdentity | null {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.ino === 0n) return null
    return {
        dev: stats.dev,
        ino: stats.ino,
        birthNs: typeof stats.birthtimeNs === "bigint" ? stats.birthtimeNs : 0n,
    }
}

/**
 * A temporal authorization binds an incarnation, not a reusable inode slot.
 * Birth survives our rename/link/unlink/utimes/fsync operations; ctime does not.
 * Finite timestamp resolution or a restore preserving creation time can still
 * collide. NTFS name tunneling can also give a new file the creation time of a
 * recently removed name; a changed file ID still refuses it, so birth alone is
 * never identity. Overlay copy-up can cause a conservative refusal. Neither this
 * predicate nor its caller closes the accepted check-to-action window.
 */
export function sameIncarnation(
    expected: ObjectIdentity | null,
    current: ObjectIdentity | null,
): boolean {
    if (expected?.birthNs === 0n || current?.birthNs === 0n) {
        const counts = comparisons.getStore()
        if (counts !== undefined) counts.zeroBirthComparisons += 1
    }
    if (
        expected === null ||
        current === null ||
        expected.ino === 0n ||
        current.ino === 0n ||
        expected.dev !== current.dev ||
        expected.ino !== current.ino
    )
        return false
    if (expected.birthNs === 0n && current.birthNs === 0n) {
        return BOTH_ZERO_BIRTH_POLICY === "accept"
    }
    return expected.birthNs !== 0n && expected.birthNs === current.birthNs
}

/** Conservative veto only. A true result must never authorize cleanup or REAP. */
export function mayBeSameObject(
    left: ObjectIdentity | null,
    right: ObjectIdentity | null,
): boolean {
    return (
        left !== null &&
        right !== null &&
        left.ino !== 0n &&
        right.ino !== 0n &&
        left.dev === right.dev &&
        left.ino === right.ino
    )
}
