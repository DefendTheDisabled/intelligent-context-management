import { createReadStream, createWriteStream } from "node:fs"
import { link, lstat, open, readdir, unlink, utimes } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { Transform, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGunzip, createGzip } from "node:zlib"
import { join } from "node:path"
import { utcDateOf } from "./activity-clock"
import { MILLISECONDS_PER_DAY, STALE_STAGING_TEMP_MINUTES } from "./constants"
import { assertExistingPathConfined, isErrno } from "./path-confinement"

/**
 * Debug-log retention (CP-ctx-071 Part A).
 *
 * The debug log (`<log root>/daily/`) is written by `logger.ts` as one append-only
 * text file per session, `daily/<date>/<date>_<sessionId>.log`, plus the base
 * logger's legacy flat `daily/<date>.log`. Each line is its own `appendFile`, so no
 * writer keeps a log open between lines — though a single append does open, write
 * and close a handle, so "between lines" is not "never".
 *
 * This step does two things, inside the CP-044 sweep and under its lock:
 *
 *  1. **Compress.** A log whose last write is more than `plainDays` ago is gzipped
 *     in place to `<stem>.log.gz` (or `<stem>.<n>.log.gz` when that name holds a
 *     different log of the same name), carrying the original's modification time.
 *     The plain file is removed only after the compressed copy has been read back
 *     and matched byte for byte, flushed to storage and published under a name that
 *     never overwrites, and only if the plain file is still the same object with the
 *     same size and time as when it was read. Compression is lossless, so its clock
 *     is the wall clock alone (CP-044's rule for archiving).
 *
 *  2. **Expire.** A compressed log is deleted once it is `retainDays` old on BOTH
 *     the wall clock and an activity count: the number of distinct UTC dates, later
 *     than the log's own last-write date and not after today, that some surviving
 *     debug log carries as its last-write date. The count is recomputed from the
 *     tree each sweep and needs no stored state, because compression keeps each
 *     log's modification time and the evidence a candidate needs — newer logs —
 *     outlives it. It is a LOWER BOUND on active days, not a clock: a long-lived
 *     session file records only its latest write, so days whose only log was later
 *     appended to are not counted. Every way evidence is lost (a tree copied without
 *     times, logs deleted by hand, debug logging turned off) lowers the count, so
 *     every failure delays expiry; none hastens it. A plain log is never deleted, and
 *     deletion is bound to the object that was judged, not to its name.
 *
 * Selection is by name and age only. Anything in `daily/` that is not one of the
 * names the logger writes — or this step's own compressed and temporary names — is
 * left alone. Date folders are never removed, even when empty: the logger caches
 * "this directory exists" per process (`logger.ts` `ensuredLogDirs`), so removing a
 * folder a long-lived process still writes into would make its appends fail.
 */

export const DAILY_DIRNAME = "daily"

export interface DailyLogRetentionPolicy {
    plainDays: number
    retainDays: number
}

export interface DailyLogSummary {
    /** Admitted plain and compressed logs seen by the scan. */
    scanned: number
    compressed: number
    /** Bytes of the admitted logs (plain + compressed) before and after this step. */
    bytesBefore: number
    bytesAfter: number
    expired: number
    /** Logs left plain because they changed while being compressed. */
    changedDuringCompression: number
    failures: number
}

export function emptyDailyLogSummary(): DailyLogSummary {
    return {
        scanned: 0,
        compressed: 0,
        bytesBefore: 0,
        bytesAfter: 0,
        expired: 0,
        changedDuringCompression: 0,
        failures: 0,
    }
}

const DATE = String.raw`\d{4}-\d{2}-\d{2}`
const SESSION = String.raw`[A-Za-z0-9_-]+`
const DATE_FOLDER = new RegExp(`^${DATE}$`)
const TOP_PLAIN = new RegExp(`^(${DATE})\\.log$`)
const TOP_COMPRESSED = new RegExp(`^(${DATE})(?:\\.(\\d+))?\\.log\\.gz$`)
const FOLDER_PLAIN = new RegExp(`^(${DATE}_${SESSION})\\.log$`)
const FOLDER_COMPRESSED = new RegExp(`^(${DATE}_${SESSION})(?:\\.(\\d+))?\\.log\\.gz$`)
const TEMP = /^(.+\.log\.gz)\.(\d+)\.([0-9a-fA-F-]{36})\.tmp$/

/** Generations past this suffix mean something is wrong; stop rather than loop. */
const MAX_NAME_SUFFIX = 1000

type Kind = "plain" | "compressed" | "temp"

/**
 * What a decision about a file rests on. Read with `bigint: true` so the 64-bit
 * file identity is exact (CP-044's reason, `removal.ts` `readIdentity`).
 */
export interface FileState {
    size: number
    mtimeNs: bigint
    mtime: Date
    atime: Date
    dev: bigint
    ino: bigint
}

async function readFileState(path: string): Promise<FileState | null> {
    let stats
    try {
        stats = await lstat(path, { bigint: true })
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null
        throw error
    }
    if (!stats.isFile()) return null
    return {
        size: Number(stats.size),
        mtimeNs: stats.mtimeNs,
        mtime: stats.mtime,
        atime: stats.atime,
        dev: stats.dev,
        ino: stats.ino,
    }
}

/** Same object (non-zero identity), same size, same last-write time. */
function sameFileState(left: FileState | null, right: FileState | null): boolean {
    if (left === null || right === null) return false
    if (left.ino === 0n || right.ino === 0n) return false
    return (
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs
    )
}

function mtimeMsOf(state: FileState): number {
    return Number(state.mtimeNs) / 1e6
}

interface DailyEntry {
    directory: string
    name: string
    path: string
    kind: Kind
    /** For plain and compressed logs: the stem the compressed names are built from. */
    stem: string
    state: FileState
}

/** Classify one name in its location; `null` means "not ours — leave it alone". */
export function classifyDailyName(
    name: string,
    inDateFolder: boolean,
): { kind: Kind; stem: string } | null {
    const plain = (inDateFolder ? FOLDER_PLAIN : TOP_PLAIN).exec(name)
    if (plain) return { kind: "plain", stem: plain[1] }
    const compressed = (inDateFolder ? FOLDER_COMPRESSED : TOP_COMPRESSED).exec(name)
    if (compressed) return { kind: "compressed", stem: compressed[1] }
    const temp = TEMP.exec(name)
    if (temp && classifyDailyName(temp[1], inDateFolder)?.kind === "compressed") {
        return { kind: "temp", stem: "" }
    }
    return null
}

/** The compressed name for generation `n` of a plain log's stem (1 is unsuffixed). */
export function compressedNameFor(stem: string, generation: number): string {
    return generation === 1 ? `${stem}.log.gz` : `${stem}.${generation}.log.gz`
}

async function listDirectory(path: string) {
    try {
        return await readdir(path, { withFileTypes: true })
    } catch (error) {
        if (isErrno(error, "ENOENT")) return []
        throw error
    }
}

async function scanDailyTree(dailyRoot: string): Promise<DailyEntry[]> {
    const entries: DailyEntry[] = []
    const visit = async (directory: string, inDateFolder: boolean): Promise<void> => {
        for (const dirent of await listDirectory(directory)) {
            if (!inDateFolder && dirent.isDirectory() && DATE_FOLDER.test(dirent.name)) {
                await visit(join(directory, dirent.name), true)
                continue
            }
            if (!dirent.isFile()) continue
            const classified = classifyDailyName(dirent.name, inDateFolder)
            if (classified === null) continue
            const path = join(directory, dirent.name)
            const state = await readFileState(path)
            if (state === null) continue
            entries.push({ directory, name: dirent.name, path, ...classified, state })
        }
    }
    await visit(dailyRoot, false)
    return entries
}

async function decompressedDigest(path: string): Promise<{ digest: string; bytes: number }> {
    const hash = createHash("sha256")
    let bytes = 0
    await pipeline(
        createReadStream(path),
        createGunzip(),
        new Writable({
            write(chunk: Buffer, _encoding, callback) {
                hash.update(chunk)
                bytes += chunk.length
                callback()
            },
        }),
    )
    return { digest: hash.digest("hex"), bytes }
}

/** Flush a closed file's data and metadata to storage through a fresh handle. */
async function syncFile(path: string): Promise<void> {
    const handle = await open(path, "r+")
    try {
        await handle.sync()
    } finally {
        await handle.close()
    }
}

/**
 * Flush a directory entry on POSIX, as `archive-writer.ts` does for published
 * archives. Windows refuses a directory handle for this (CP-044 D-15 measured
 * `EPERM`), so there the published name rests on NTFS's own metadata journaling.
 */
async function syncDirectory(directory: string): Promise<void> {
    if (process.platform === "win32") return
    const handle = await open(directory, "r")
    try {
        await handle.sync()
    } finally {
        await handle.close()
    }
}

export type CompressOutcome =
    | { status: "compressed"; finalName: string; bytesAfter: number }
    | { status: "already-compressed"; finalName: string }
    | { status: "changed" }
    | { status: "absent" }

/** Test seams. Production passes none. */
export interface DailyHooks {
    /** A writer appends after the source was read, before publication. */
    beforePublish?: (sourcePath: string) => Promise<void> | void
    /** A writer appends after publication, before the source is removed. */
    beforeUnlink?: (sourcePath: string) => Promise<void> | void
    /** Replaces the flush, e.g. to make it fail. */
    syncFile?: (path: string) => Promise<void>
    /** Runs after an expiry decision, before the deletion it authorizes. */
    beforeExpire?: (path: string) => Promise<void> | void
}

/**
 * Compress one plain log in place. Throws on an I/O, flush or verification
 * failure; the caller reports it. On every path but `compressed` and
 * `already-compressed` the plain file remains.
 */
export async function compressDailyLog(
    logRoot: string,
    entry: Pick<DailyEntry, "directory" | "name" | "path" | "stem">,
    hooks: DailyHooks = {},
): Promise<CompressOutcome> {
    await assertExistingPathConfined(logRoot, entry.path)
    const before = await readFileState(entry.path)
    if (before === null) return { status: "absent" }

    const temp = join(
        entry.directory,
        `${compressedNameFor(entry.stem, 1)}.${process.pid}.${randomUUID()}.tmp`,
    )
    const discardTemp = async (): Promise<void> => {
        try {
            await unlink(temp)
        } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error
        }
    }

    try {
        // 1. Read the source once: hash what is read, and gzip the same bytes.
        const sourceHash = createHash("sha256")
        let sourceBytes = 0
        await pipeline(
            createReadStream(entry.path),
            new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                    sourceHash.update(chunk)
                    sourceBytes += chunk.length
                    callback(null, chunk)
                },
            }),
            createGzip(),
            createWriteStream(temp, { flags: "wx" }),
        )
        const sourceDigest = sourceHash.digest("hex")

        // 2. What was read must be the whole file as it stands now.
        await hooks.beforePublish?.(entry.path)
        if (
            sourceBytes !== before.size ||
            !sameFileState(before, await readFileState(entry.path))
        ) {
            await discardTemp()
            return { status: "changed" }
        }

        // 3. Carry the last-write time (expiry reads it from the compressed file),
        //    flush the complete copy, then read it back: it must reproduce exactly
        //    what was read. Read-back proves content; the flush is what makes the
        //    content outlive a crash once the source is gone.
        await utimes(temp, before.atime, before.mtime)
        await (hooks.syncFile ?? syncFile)(temp)
        const verified = await decompressedDigest(temp)
        if (verified.digest !== sourceDigest || verified.bytes !== sourceBytes) {
            await discardTemp()
            throw new Error(
                `compressed copy of ${entry.name} did not reproduce its source (${verified.bytes} of ${sourceBytes} bytes)`,
            )
        }

        // 4. Publish under a free name, never overwriting (`link` fails on an
        //    existing name; `rename` would replace it on POSIX and on Windows
        //    through libuv). An occupied name whose content is this log already —
        //    an interrupted or concurrent sweep — is taken as done; any other
        //    occupant moves this log to the next suffix.
        let finalName: string | null = null
        let alreadyCompressed = false
        for (let generation = 1; generation <= MAX_NAME_SUFFIX; generation += 1) {
            const candidate = compressedNameFor(entry.stem, generation)
            try {
                await link(temp, join(entry.directory, candidate))
                finalName = candidate
                break
            } catch (error) {
                if (!isErrno(error, "EEXIST")) throw error
            }
            let occupant: { digest: string; bytes: number } | null = null
            try {
                occupant = await decompressedDigest(join(entry.directory, candidate))
            } catch {
                occupant = null
            }
            if (
                occupant !== null &&
                occupant.digest === sourceDigest &&
                occupant.bytes === sourceBytes
            ) {
                finalName = candidate
                alreadyCompressed = true
                break
            }
        }
        await discardTemp()
        if (finalName === null) {
            throw new Error(
                `no free compressed name for ${entry.name} below suffix ${MAX_NAME_SUFFIX}`,
            )
        }
        await syncDirectory(entry.directory)

        // 5. Remove the plain file only if it is still exactly what was compressed.
        //    The gap between this check and the unlink is the accepted residual: an
        //    append that lands in it, from a session idle for `plainDays` that
        //    resumes at that moment, is lost (CP-ctx-071 §7 R1).
        await hooks.beforeUnlink?.(entry.path)
        if (!sameFileState(before, await readFileState(entry.path))) return { status: "changed" }
        await assertExistingPathConfined(logRoot, entry.path)
        await unlink(entry.path)

        if (alreadyCompressed) return { status: "already-compressed", finalName }
        const published = await readFileState(join(entry.directory, finalName))
        return { status: "compressed", finalName, bytesAfter: published?.size ?? 0 }
    } catch (error) {
        await discardTemp().catch(() => {})
        throw error
    }
}

/**
 * Distinct UTC last-write dates of every admitted log, oldest first, excluding
 * dates after today: a log stamped in the future must not age older ones.
 */
function activityDates(entries: DailyEntry[], now: Date): string[] {
    const today = utcDateOf(now)
    const dates = new Set<string>()
    for (const entry of entries) {
        if (entry.kind === "temp") continue
        const date = utcDateOf(entry.state.mtime)
        if (date <= today) dates.add(date)
    }
    return [...dates].sort()
}

/** Number of activity dates strictly later than `date`. */
export function activityAgeOf(sortedDates: string[], date: string): number {
    let low = 0
    let high = sortedDates.length
    while (low < high) {
        const middle = (low + high) >> 1
        if (sortedDates[middle] <= date) low = middle + 1
        else high = middle
    }
    return sortedDates.length - low
}

export interface DailyMaintenanceOptions {
    logRoot: string
    policy: DailyLogRetentionPolicy
    now: Date
    reportFailure: (message: string, data?: unknown) => void
    beat?: (phase: "archiving" | "expiring") => Promise<void>
    hooks?: DailyHooks
}

export async function maintainDailyLogs(
    options: DailyMaintenanceOptions,
): Promise<DailyLogSummary> {
    const { logRoot, policy, now } = options
    const summary = emptyDailyLogSummary()
    const dailyRoot = join(logRoot, DAILY_DIRNAME)
    const fail = (message: string, data?: unknown): void => {
        summary.failures += 1
        options.reportFailure(`debug logs: ${message}`, data)
    }

    const entries = await scanDailyTree(dailyRoot)
    const logs = entries.filter((entry) => entry.kind !== "temp")
    summary.scanned = logs.length
    for (const entry of logs) summary.bytesBefore += entry.state.size
    const dates = activityDates(entries, now)
    const nowMs = now.getTime()
    let bytesAfter = summary.bytesBefore

    // Abandoned temporaries: the plain log beside each is intact, so removing one
    // costs a recompression, never data. Age is a sound criterion only for that
    // reason (the same reasoning as CP-044's STALE_STAGING_TEMP_MINUTES).
    for (const entry of entries) {
        if (entry.kind !== "temp") continue
        if (nowMs - mtimeMsOf(entry.state) < STALE_STAGING_TEMP_MINUTES * 60 * 1000) continue
        try {
            await assertExistingPathConfined(logRoot, entry.path)
            if (!sameFileState(entry.state, await readFileState(entry.path))) continue
            await unlink(entry.path)
        } catch (error) {
            if (!isErrno(error, "ENOENT")) {
                fail("stale temporary could not be removed", {
                    path: entry.path,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }

    // --- Compress ------------------------------------------------------------
    await options.beat?.("archiving")
    for (const entry of logs) {
        if (entry.kind !== "plain") continue
        if (nowMs - mtimeMsOf(entry.state) <= policy.plainDays * MILLISECONDS_PER_DAY) continue
        try {
            const outcome = await compressDailyLog(logRoot, entry, options.hooks)
            if (outcome.status === "compressed") {
                summary.compressed += 1
                bytesAfter += outcome.bytesAfter - entry.state.size
            } else if (outcome.status === "already-compressed") {
                summary.compressed += 1
                bytesAfter -= entry.state.size
            } else if (outcome.status === "changed") {
                summary.changedDuringCompression += 1
            }
        } catch (error) {
            fail("compression failed; the plain log is kept", {
                path: entry.path,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    // --- Expire --------------------------------------------------------------
    // Candidates are the compressed logs this sweep's scan saw, so a log
    // compressed in this sweep is never deleted by it. Each deletion is bound to
    // the object the scan judged: identity, size and time must all still match,
    // so a different log that has since taken the name is never deleted on an
    // old decision (CP-044's object binding, `removal.ts` `unlinkConfined`).
    await options.beat?.("expiring")
    for (const entry of logs) {
        if (entry.kind !== "compressed") continue
        const wallAge = (nowMs - mtimeMsOf(entry.state)) / MILLISECONDS_PER_DAY
        if (wallAge < policy.retainDays) continue
        const activityAge = activityAgeOf(dates, utcDateOf(entry.state.mtime))
        if (activityAge < policy.retainDays) continue
        try {
            await options.hooks?.beforeExpire?.(entry.path)
            await assertExistingPathConfined(logRoot, entry.path)
            if (!sameFileState(entry.state, await readFileState(entry.path))) continue
            await unlink(entry.path)
            summary.expired += 1
            bytesAfter -= entry.state.size
        } catch (error) {
            if (isErrno(error, "ENOENT")) continue
            fail("expiry failed; the compressed log is kept", {
                path: entry.path,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    summary.bytesAfter = bytesAfter
    return summary
}
