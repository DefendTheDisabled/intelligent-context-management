import { randomUUID } from "node:crypto"
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { QUARANTINE_FILENAME, SWEEP_STATE_FILENAME } from "./constants"
import type { DailyLogSummary } from "./daily-logs"
import { assertFixedStateFilePath, isErrno } from "./path-confinement"

/**
 * `.sweep-state.json` — the durable half of §5.3.3's two-path design.
 *
 * Existence-as-lock requires the path to be absent when idle, while durable
 * status requires it to be present when idle, so one path cannot carry both.
 * This is the durable one; `.sweep.lock` is the other.
 *
 * The `residual` and `staging` blocks exist because D-16's reversal condition
 * and D-20's backpressure are *cross-sweep* controls, and every sweep runs in a
 * fresh process. A streak held in memory resets on each run, so neither control
 * could ever fire. Both are therefore written by step 7's `finally`, on the
 * failure paths as well as the success path.
 */

export interface SweepResultCounts {
    /** Generations, never directory entries (§5.3 step 6). */
    scanned: number
    /** Generations, never directory entries (§5.3 step 6). */
    archived: number
    /** Physical bytes. A recovery copy is a second name, not a second copy. */
    bytesBefore: number
    /** Physical bytes. A recovery copy is a second name, not a second copy. */
    bytesAfter: number
    expired: number
    quarantined: number
    failures: number
    /** CP-ctx-071 C2: empty session folders removed. Absent in older records. */
    emptyFoldersRemoved?: number
    /** CP-ctx-071: the debug-log step, when it ran. Diagnostic only; nothing decides on it. */
    daily?: DailyLogSummary
}

export interface ResidualBlock {
    nonDormantOverAgeBytes: number
    /** Representation-invariant: each logical member counted exactly once. */
    logicalCorpusBytes: number
    sharePct: number
    consecutiveSweepsAboveThreshold: number
}

export interface UnresolvedStagingRecord {
    path: string
    bytes: number
    oldestAgeDays: number
    reason: string
}

export interface StagingBlock {
    unresolved: UnresolvedStagingRecord[]
    consecutiveUnresolvedSweeps: number
    backpressureActive: boolean
}

export interface SweepStateFile {
    lastCompletedAt?: string
    lastResult?: SweepResultCounts
    lastError?: string
    residual?: ResidualBlock
    staging?: StagingBlock
    /** Validated by `activity-clock.ts` before any value in it is used. */
    activity?: unknown
}

export function sweepStatePath(logRoot: string): string {
    return join(logRoot, SWEEP_STATE_FILENAME)
}

export function quarantinePath(logRoot: string): string {
    return join(logRoot, QUARANTINE_FILENAME)
}

function asFiniteInteger(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function parseDailySummary(value: unknown): DailyLogSummary | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const record = value as Record<string, unknown>
    return {
        scanned: asFiniteInteger(record.scanned) ?? 0,
        compressed: asFiniteInteger(record.compressed) ?? 0,
        bytesBefore: asFiniteInteger(record.bytesBefore) ?? 0,
        bytesAfter: asFiniteInteger(record.bytesAfter),
        expired: asFiniteInteger(record.expired) ?? 0,
        changedDuringCompression: asFiniteInteger(record.changedDuringCompression) ?? 0,
        failures: asFiniteInteger(record.failures) ?? 0,
        emptyFoldersRemoved: asFiniteInteger(record.emptyFoldersRemoved) ?? 0,
    }
}

function parseResidual(value: unknown): ResidualBlock | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const record = value as Record<string, unknown>
    const streak = asFiniteInteger(record.consecutiveSweepsAboveThreshold)
    if (streak === null) return undefined
    return {
        nonDormantOverAgeBytes: asFiniteInteger(record.nonDormantOverAgeBytes) ?? 0,
        logicalCorpusBytes: asFiniteInteger(record.logicalCorpusBytes) ?? 0,
        sharePct: typeof record.sharePct === "number" && Number.isFinite(record.sharePct)
            ? record.sharePct
            : 0,
        consecutiveSweepsAboveThreshold: streak,
    }
}

function parseStaging(value: unknown): StagingBlock | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const record = value as Record<string, unknown>
    const streak = asFiniteInteger(record.consecutiveUnresolvedSweeps)
    if (streak === null) return undefined
    const unresolved: UnresolvedStagingRecord[] = []
    if (Array.isArray(record.unresolved)) {
        for (const entry of record.unresolved) {
            if (typeof entry !== "object" || entry === null) continue
            const item = entry as Record<string, unknown>
            if (typeof item.path !== "string") continue
            unresolved.push({
                path: item.path,
                bytes: asFiniteInteger(item.bytes) ?? 0,
                oldestAgeDays:
                    typeof item.oldestAgeDays === "number" && Number.isFinite(item.oldestAgeDays)
                        ? item.oldestAgeDays
                        : 0,
                reason: typeof item.reason === "string" ? item.reason : "unknown",
            })
        }
    }
    return {
        unresolved,
        consecutiveUnresolvedSweeps: streak,
        backpressureActive: record.backpressureActive === true,
    }
}

/**
 * How the load resolved. **`absent` and `unreadable` are different facts and
 * must not be collapsed.** Both yield `{}` — the tolerant behaviour is correct,
 * because every decision that consumes this file recomputes eligibility from
 * the filesystem and the activity clock's own absence defers expiry rather than
 * advancing it. But an absent file is the *ordinary* first sweep, while an
 * unreadable or corrupt one means the durable half of §5.3.3 was lost while the
 * corpus it describes was not. Returning the same value for both discarded the
 * only signal distinguishing them, so a torn write looked exactly like a fresh
 * install and reported nothing.
 */
export type SweepStateLoad = "present" | "absent" | "unreadable" | "unparseable" | "not-an-object"

/**
 * Tolerant load. An absent or unreadable state file is not fatal, but the two
 * are reported differently — see `SweepStateLoad`. `onLoad` is the diagnostic
 * channel; the returned value is deliberately unchanged so that nothing this
 * function reports can leak into the persisted shape via the caller's spread.
 */
export async function loadSweepState(
    logRoot: string,
    onLoad?: (status: SweepStateLoad, detail?: string) => void,
): Promise<SweepStateFile> {
    const report = (status: SweepStateLoad, detail?: string): SweepStateFile => {
        onLoad?.(status, detail)
        return {}
    }
    let raw: string
    try {
        raw = await readFile(sweepStatePath(logRoot), "utf8")
    } catch (error) {
        if (isErrno(error, "ENOENT")) return report("absent")
        return report("unreadable", error instanceof Error ? error.message : String(error))
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch (error) {
        return report("unparseable", error instanceof Error ? error.message : String(error))
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return report("not-an-object")
    }
    onLoad?.("present")
    const record = parsed as Record<string, unknown>
    const state: SweepStateFile = {}
    if (typeof record.lastCompletedAt === "string") state.lastCompletedAt = record.lastCompletedAt
    if (typeof record.lastError === "string") state.lastError = record.lastError
    if (typeof record.lastResult === "object" && record.lastResult !== null) {
        const counts = record.lastResult as Record<string, unknown>
        state.lastResult = {
            scanned: asFiniteInteger(counts.scanned) ?? 0,
            archived: asFiniteInteger(counts.archived) ?? 0,
            bytesBefore: asFiniteInteger(counts.bytesBefore) ?? 0,
            bytesAfter: asFiniteInteger(counts.bytesAfter) ?? 0,
            expired: asFiniteInteger(counts.expired) ?? 0,
            quarantined: asFiniteInteger(counts.quarantined) ?? 0,
            failures: asFiniteInteger(counts.failures) ?? 0,
            emptyFoldersRemoved: asFiniteInteger(counts.emptyFoldersRemoved) ?? 0,
        }
        const daily = parseDailySummary(counts.daily)
        if (daily !== undefined) state.lastResult.daily = daily
    }
    state.residual = parseResidual(record.residual)
    state.staging = parseStaging(record.staging)
    if (record.activity !== undefined) state.activity = record.activity
    return state
}

/**
 * Atomic replacement — temp-then-rename, which is correct *here* precisely
 * because this is replacement rather than exclusion. D-10 rejects rename for
 * the lock for the opposite reason: POSIX rename silently overwrites.
 */
export async function atomicReplaceJson(
    logRoot: string,
    path: string,
    value: unknown,
): Promise<void> {
    assertFixedStateFilePath(logRoot, path)
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8")
    await rename(temp, path)
}

export async function saveSweepState(logRoot: string, state: SweepStateFile): Promise<void> {
    await atomicReplaceJson(logRoot, sweepStatePath(logRoot), state)
}
