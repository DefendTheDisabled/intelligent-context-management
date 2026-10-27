import { createReadStream, createWriteStream } from "node:fs"
import { link, lstat, open, readdir, rmdir, unlink, utimes } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { Transform, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGunzip, createGzip } from "node:zlib"
import { dirname, join } from "node:path"
import { utcDateOf } from "./activity-clock"
import { identityFromStats, sameIncarnation } from "./object-identity"
import type { ObjectIdentity } from "./object-identity"
import {
    EMPTY_FOLDER_MIN_AGE_HOURS,
    MILLISECONDS_PER_DAY,
    STALE_STAGING_TEMP_MINUTES,
    TRANSIENT_FOLDER_REFUSAL_CODES,
} from "./constants"
import { assertExistingPathConfined, assertLexicallyInside, isErrno } from "./path-confinement"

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
 *  1. **Compress.** A log whose last write is more than `plainDays` ago, and which
 *     is still exactly the file the scan judged, is gzipped to a new segment beside
 *     it: `<stem>.log.gz`, or `<stem>.<n>.log.gz` above the highest segment of that
 *     stem already present, so suffix order is write order. The segment carries the
 *     log's last-write time truncated to the millisecond, which keeps its UTC date;
 *     expiry allows 1 ms for the truncation, so it may err late, never early. The plain file is removed only after the segment's content has
 *     been read back and matched byte for byte, it has been published under a name
 *     that never overwrites, its time has been set and it has been flushed to
 *     storage, and only if both the plain file and the segment are still exactly
 *     what was checked. A segment already holding this log, with this log's time —
 *     what an interrupted or overlapping sweep leaves — is used instead of a
 *     duplicate. Compression is lossless, so its clock is the wall clock alone
 *     (CP-044's rule for archiving).
 *
 *  2. **Expire.** A compressed segment is deleted once it is `retainDays` old on
 *     BOTH the wall clock and an activity count: the number of distinct UTC dates,
 *     later than its own last-write date and not after today, that some surviving
 *     debug log carries as its last-write date. The count is recomputed from the
 *     tree each sweep and needs no stored state, because segments keep their log's
 *     time and the evidence a candidate needs — newer logs — outlives it. It is a
 *     LOWER BOUND on active days, not a clock: a long-lived session file records
 *     only its latest write. Every way evidence is lost (a tree copied without
 *     times, logs deleted by hand, debug logging turned off) lowers the count, so
 *     every failure delays expiry; none hastens it. A plain log is never deleted,
 *     and a deletion is bound to the object that was judged, not to its name.
 *
 * Selection is by name and age only. Anything in `daily/` that is not one of the
 * names the logger writes — or this step's own segment and temporary names — is
 * left alone. A date folder is removed only once it is empty and has not changed
 * for EMPTY_FOLDER_MIN_AGE_HOURS (r4, C3). The logger caches "this directory
 * exists" per process (`logger.ts` `ensuredLogDirs`), so an append that finds its
 * folder gone recreates it and tries once more (`appendRecreatingFolder`, C1).
 */

export const DAILY_DIRNAME = "daily"

export interface DailyLogRetentionPolicy {
    plainDays: number
    retainDays: number
}

export interface DailyLogSummary {
    /** Admitted plain logs and compressed segments seen by the scan. */
    scanned: number
    compressed: number
    /** Bytes of admitted logs and segments when the step began. */
    bytesBefore: number
    /** Bytes of admitted logs and segments re-measured when it ended; `null` if that failed. */
    bytesAfter: number | null
    expired: number
    /** Logs left plain because they changed after the scan or while being compressed. */
    changedDuringCompression: number
    failures: number
    /** r4 C3: date folders removed because they were empty and unchanged for a day. */
    emptyFoldersRemoved: number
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
        emptyFoldersRemoved: 0,
    }
}

const DATE = String.raw`\d{4}-\d{2}-\d{2}`
const SESSION = String.raw`[A-Za-z0-9_-]+`
const DATE_FOLDER = new RegExp(`^${DATE}$`)
const TOP_PLAIN = new RegExp(`^(${DATE})\\.log$`)
const TOP_COMPRESSED = new RegExp(`^(${DATE})(?:\\.([1-9]\\d*))?\\.log\\.gz$`)
const FOLDER_PLAIN = new RegExp(`^(${DATE}_${SESSION})\\.log$`)
const FOLDER_COMPRESSED = new RegExp(`^(${DATE}_${SESSION})(?:\\.([1-9]\\d*))?\\.log\\.gz$`)
const TEMP = /^(.+\.log\.gz)\.(\d+)\.([0-9a-fA-F-]{36})\.tmp$/

/** Generations past this suffix mean something is wrong; stop rather than loop. */
const MAX_NAME_SUFFIX = 1000

type Kind = "plain" | "compressed" | "temp"

/**
 * What a decision about a file rests on. Read with `bigint: true` so the 64-bit
 * file identity is exact (CP-044's reason, `removal.ts` `readIdentity`). Birth
 * distinguishes recycled inode occupants without treating our own utimes as a
 * replacement. Timestamp resolution/restores and the check/action gap remain;
 * overlay copy-up can conservatively retain a file for the next sweep.
 */
export interface FileState extends ObjectIdentity {
    size: number
    mtimeNs: bigint
    mtime: Date
    atime: Date
}

async function readFileState(path: string): Promise<FileState | null> {
    let stats
    try {
        stats = await lstat(path, { bigint: true })
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null
        throw error
    }
    const identity = identityFromStats(stats)
    if (identity === null) return null
    return {
        size: Number(stats.size),
        mtimeNs: stats.mtimeNs,
        mtime: stats.mtime,
        atime: stats.atime,
        ...identity,
    }
}

/** Same incarnation, same size and last-write time; content guards stay distinct. */
function sameFileState(left: FileState | null, right: FileState | null): boolean {
    if (left === null || right === null) return false
    return (
        sameIncarnation(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs
    )
}

function mtimeMsOf(state: FileState): number {
    return Number(state.mtimeNs) / 1e6
}

/**
 * The time a segment carries for its log: the log's last write truncated to the
 * millisecond, because `utimes` through a `Date` carries no finer precision.
 * Truncation keeps the write's UTC date, so the activity count never gains a date
 * no log was written on (re-audit RA2: rounding up could cross midnight). The
 * segment may therefore read up to 1 ms older than its log; the wall-age test adds
 * that 1 ms back (`SEGMENT_TIME_SLACK_MS`), so expiry is never earlier (audit F8).
 */
function retentionTimeOf(state: FileState): Date {
    return new Date(Number(state.mtimeNs / 1_000_000n))
}

/** The most a segment's carried time can understate its log's true last write. */
const SEGMENT_TIME_SLACK_MS = 1

/** The verified object a plain log's removal relies on (re-audit RA1). */
interface SegmentWitness extends ObjectIdentity {
    size: number
}

/** Still the verified object, carrying exactly the expected time. */
function isWitnessed(current: FileState | null, witness: SegmentWitness, timeMs: number): boolean {
    return (
        current !== null &&
        sameIncarnation(witness, current) &&
        current.size === witness.size &&
        Number(current.mtimeNs / 1_000_000n) === timeMs
    )
}

interface DailyEntry {
    directory: string
    name: string
    path: string
    kind: Kind
    /** For plain logs and segments: the stem segment names are built from. */
    stem: string
    /** For segments: 1 for the unsuffixed name, else its suffix. */
    generation: number
    state: FileState
}

/** Classify one name in its location; `null` means "not ours — leave it alone". */
export function classifyDailyName(
    name: string,
    inDateFolder: boolean,
): { kind: Kind; stem: string; generation: number } | null {
    const plain = (inDateFolder ? FOLDER_PLAIN : TOP_PLAIN).exec(name)
    if (plain) return { kind: "plain", stem: plain[1], generation: 0 }
    const compressed = (inDateFolder ? FOLDER_COMPRESSED : TOP_COMPRESSED).exec(name)
    if (compressed) {
        return {
            kind: "compressed",
            stem: compressed[1],
            generation: compressed[2] === undefined ? 1 : Number(compressed[2]),
        }
    }
    const temp = TEMP.exec(name)
    if (temp && classifyDailyName(temp[1], inDateFolder)?.kind === "compressed") {
        return { kind: "temp", stem: "", generation: 0 }
    }
    return null
}

/** The segment name for generation `n` of a plain log's stem (1 is unsuffixed). */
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

/** `emptyDateFolders`, when given, collects each date folder whose listing was empty. */
async function scanDailyTree(
    dailyRoot: string,
    emptyDateFolders?: string[],
): Promise<DailyEntry[]> {
    const entries: DailyEntry[] = []
    const visit = async (directory: string, inDateFolder: boolean): Promise<void> => {
        const dirents = await listDirectory(directory)
        if (inDateFolder && dirents.length === 0) emptyDateFolders?.push(directory)
        for (const dirent of dirents) {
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

interface PlacedSegment {
    name: string
    witness: SegmentWitness
}

/**
 * A segment of this stem holding exactly this log's content AT this log's
 * retention time. Equal content alone is not enough: an older segment would lend
 * the log an earlier expiry (audit F1).
 */
async function findReusableSegment(
    target: CompressTarget,
    retentionTimeMs: number,
    sourceDigest: string,
    sourceBytes: number,
): Promise<PlacedSegment | null> {
    for (const segment of target.segments) {
        const occupantPath = join(target.directory, segment.name)
        const occupant = await readFileState(occupantPath)
        if (occupant === null || occupant.ino === 0n) continue
        if (Number(occupant.mtimeNs / 1_000_000n) !== retentionTimeMs) continue
        const content = await decompressedDigest(occupantPath).catch(() => null)
        if (content !== null && content.digest === sourceDigest && content.bytes === sourceBytes) {
            return {
                name: segment.name,
                witness: {
                    dev: occupant.dev,
                    ino: occupant.ino,
                    birthNs: occupant.birthNs,
                    size: occupant.size,
                },
            }
        }
    }
    return null
}

/**
 * Publish the verified temporary above every segment of this stem the scan saw, so
 * suffix order stays write order (audit F9), with `link`, which fails on an
 * existing name (`rename` would replace it). The temporary's own object is the
 * witness.
 */
async function publishSegment(target: CompressTarget, temp: string): Promise<PlacedSegment> {
    const verified = await readFileState(temp)
    if (verified === null || verified.ino === 0n) {
        throw new Error(`the verified copy of ${target.name} has no readable identity`)
    }
    const witness = {
        dev: verified.dev,
        ino: verified.ino,
        birthNs: verified.birthNs,
        size: verified.size,
    }
    const highest = target.segments.reduce((max, segment) => Math.max(max, segment.generation), 0)
    for (let generation = highest + 1; generation <= MAX_NAME_SUFFIX; generation += 1) {
        const candidate = compressedNameFor(target.stem, generation)
        try {
            await link(temp, join(target.directory, candidate))
            return { name: candidate, witness }
        } catch (error) {
            if (!isErrno(error, "EEXIST")) throw error
        }
    }
    throw new Error(`no free segment name for ${target.name} below suffix ${MAX_NAME_SUFFIX}`)
}

export type CompressOutcome =
    | { status: "compressed"; finalName: string }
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
    /** r4 C3: a writer creates a log after the scan, before an empty date folder's removal. */
    beforeFolderRemoval?: (path: string) => Promise<void> | void
}

export interface CompressTarget {
    directory: string
    name: string
    path: string
    stem: string
    /** The state the scan judged old enough; compression proceeds only from exactly this. */
    state: FileState
    /** Segment names of this stem the scan saw, used to place the new one above them. */
    segments: Array<{ name: string; generation: number }>
}

/** Only a missing leaf is benign; missing/unsafe parents remain failures. */
async function confinedDailyLeaf(logRoot: string, path: string): Promise<boolean> {
    try {
        await assertExistingPathConfined(logRoot, path)
        return true
    } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error
        await assertExistingPathConfined(logRoot, dirname(path))
        try {
            await lstat(path)
        } catch (missing) {
            if (isErrno(missing, "ENOENT")) return false
            throw missing
        }
        throw error // A reappeared leaf is not evidence of absence.
    }
}

/**
 * Compress one plain log. Throws on an I/O, flush or verification failure; the
 * caller reports it. On every path but `compressed` and `already-compressed` the
 * plain file remains. A failure after publication can leave a published segment
 * beside the plain log; the next sweep finds it and uses it (step 4).
 */
export async function compressDailyLog(
    logRoot: string,
    target: CompressTarget,
    hooks: DailyHooks = {},
): Promise<CompressOutcome> {
    if (!(await confinedDailyLeaf(logRoot, target.path))) return { status: "absent" }
    const before = await readFileState(target.path)
    if (before === null) return { status: "absent" }
    // 1. Only the file the scan judged: a write since then makes it young again,
    //    and a replacement is a different file (audit F2).
    if (!sameFileState(target.state, before)) return { status: "changed" }
    const retentionTime = retentionTimeOf(before)

    const temp = join(
        target.directory,
        `${compressedNameFor(target.stem, 1)}.${process.pid}.${randomUUID()}.tmp`,
    )
    const discardTemp = async (): Promise<void> => {
        try {
            await unlink(temp)
        } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error
        }
    }

    try {
        // 2. Read the source once: hash what is read, and gzip the same bytes. The
        //    temporary keeps its own current time while it exists, so the 15-minute
        //    stale-temporary rule measures real inactivity (audit F10).
        const sourceHash = createHash("sha256")
        let sourceBytes = 0
        await pipeline(
            createReadStream(target.path),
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

        // 3. What was read must be the whole file as it stands now, and the
        //    compressed copy must reproduce it exactly.
        await hooks.beforePublish?.(target.path)
        if (
            sourceBytes !== before.size ||
            !sameFileState(before, await readFileState(target.path))
        ) {
            await discardTemp()
            return { status: "changed" }
        }
        const verified = await decompressedDigest(temp)
        if (verified.digest !== sourceDigest || verified.bytes !== sourceBytes) {
            await discardTemp()
            throw new Error(
                `compressed copy of ${target.name} did not reproduce its source (${verified.bytes} of ${sourceBytes} bytes)`,
            )
        }

        // 4. A segment already holding exactly this log at exactly this log's
        //    retention time is what an interrupted or overlapping sweep leaves: use
        //    it rather than publish a duplicate (findReusableSegment).
        // 5. Otherwise publish the verified temporary above every segment of this
        //    stem the scan saw (publishSegment).
        //    Either way the object judged or published becomes the witness the plain
        //    log's removal relies on; step 7 requires the name to still hold exactly
        //    it, which also binds the digest read before to it.
        const reusable = await findReusableSegment(
            target,
            retentionTime.getTime(),
            sourceDigest,
            sourceBytes,
        )
        const placed = reusable ?? (await publishSegment(target, temp))
        await discardTemp()
        const { name: finalName, witness } = placed
        const alreadyCompressed = reusable !== null

        // 6. Carry the time, then flush: the flush follows the last metadata change
        //    and precedes relying on the segment. A reused segment is flushed too,
        //    since an interrupted sweep may have published it without flushing.
        const finalPath = join(target.directory, finalName)
        if (!alreadyCompressed) await utimes(finalPath, retentionTime, retentionTime)
        await (hooks.syncFile ?? syncFile)(finalPath)
        await syncDirectory(target.directory)

        // 7. Remove the plain file only if it is still exactly what was read and the
        //    segment at the published name is still the verified witness, with this
        //    log's time — whatever happened to the name between verification and now
        //    (re-audit RA1). The gap between this check and the unlink is residual
        //    R1: an append landing in it, from a session idle for `plainDays` that
        //    resumes at that moment, is lost.
        await hooks.beforeUnlink?.(target.path)
        if (!sameFileState(before, await readFileState(target.path))) return { status: "changed" }
        if (!isWitnessed(await readFileState(finalPath), witness, retentionTime.getTime())) {
            return { status: "changed" }
        }
        if (!(await confinedDailyLeaf(logRoot, target.path))) return { status: "absent" }
        try {
            await unlink(target.path)
        } catch (error) {
            if (isErrno(error, "ENOENT") && !(await confinedDailyLeaf(logRoot, target.path)))
                return { status: "absent" }
            throw error
        }

        return alreadyCompressed
            ? { status: "already-compressed", finalName }
            : { status: "compressed", finalName }
    } catch (error) {
        await discardTemp().catch(() => {})
        throw error
    }
}

/**
 * Distinct UTC last-write dates of every admitted log and segment, oldest first,
 * excluding dates after today: a file stamped in the future must not age older ones.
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

function segmentKey(entry: Pick<DailyEntry, "directory" | "stem">): string {
    return `${entry.directory}\u0000${entry.stem}`
}

interface StepContext {
    logRoot: string
    policy: DailyLogRetentionPolicy
    nowMs: number
    summary: DailyLogSummary
    fail: (message: string, data?: unknown) => void
    hooks?: DailyHooks
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * Abandoned temporaries: the plain log beside each is intact, so removing one
 * costs a recompression, never data. Age is a sound criterion only for that reason
 * (the same reasoning as CP-044's STALE_STAGING_TEMP_MINUTES).
 */
async function removeStaleTemporaries(step: StepContext, entries: DailyEntry[]): Promise<void> {
    for (const entry of entries) {
        if (entry.kind !== "temp") continue
        if (step.nowMs - mtimeMsOf(entry.state) < STALE_STAGING_TEMP_MINUTES * 60 * 1000) continue
        try {
            await assertExistingPathConfined(step.logRoot, entry.path)
            if (!sameFileState(entry.state, await readFileState(entry.path))) continue
            await unlink(entry.path)
        } catch (error) {
            if (isErrno(error, "ENOENT")) continue
            step.fail("stale temporary could not be removed", {
                path: entry.path,
                error: errorText(error),
            })
        }
    }
}

async function compressEligible(step: StepContext, logs: DailyEntry[]): Promise<void> {
    const segmentsByStem = new Map<string, Array<{ name: string; generation: number }>>()
    for (const entry of logs) {
        if (entry.kind !== "compressed") continue
        const list = segmentsByStem.get(segmentKey(entry)) ?? []
        list.push({ name: entry.name, generation: entry.generation })
        segmentsByStem.set(segmentKey(entry), list)
    }
    for (const entry of logs) {
        if (entry.kind !== "plain") continue
        if (step.nowMs - mtimeMsOf(entry.state) <= step.policy.plainDays * MILLISECONDS_PER_DAY)
            continue
        try {
            const segments = segmentsByStem.get(segmentKey(entry)) ?? []
            const outcome = await compressDailyLog(step.logRoot, { ...entry, segments }, step.hooks)
            if (outcome.status === "compressed" || outcome.status === "already-compressed") {
                step.summary.compressed += 1
            } else if (outcome.status === "changed") {
                step.summary.changedDuringCompression += 1
            }
        } catch (error) {
            step.fail("compression failed; inspect the plain log and compressed segments", {
                path: entry.path,
                error: errorText(error),
            })
        }
    }
}

/**
 * Candidates are the segments this sweep's scan saw, so a segment created in this
 * sweep is never deleted by it. Each deletion is bound to the object the scan
 * judged: identity, size and time must all still match, so a different file that
 * has since taken the name is never deleted on an old decision (CP-044's object
 * binding, `removal.ts` `unlinkConfined`).
 */
async function expireEligible(
    step: StepContext,
    logs: DailyEntry[],
    dates: string[],
): Promise<void> {
    for (const entry of logs) {
        if (entry.kind !== "compressed") continue
        // A segment's time may understate its log's by up to SEGMENT_TIME_SLACK_MS.
        const wallAge =
            (step.nowMs - mtimeMsOf(entry.state) - SEGMENT_TIME_SLACK_MS) / MILLISECONDS_PER_DAY
        if (wallAge < step.policy.retainDays) continue
        if (activityAgeOf(dates, utcDateOf(entry.state.mtime)) < step.policy.retainDays) continue
        try {
            await step.hooks?.beforeExpire?.(entry.path)
            await assertExistingPathConfined(step.logRoot, entry.path)
            if (!sameFileState(entry.state, await readFileState(entry.path))) continue
            await unlink(entry.path)
            step.summary.expired += 1
        } catch (error) {
            if (isErrno(error, "ENOENT")) continue
            step.fail("expiry failed; the compressed log is kept", {
                path: entry.path,
                error: errorText(error),
            })
        }
    }
}

/**
 * r4 C3 (D-7, D-11): a date folder the scan listed as empty is removed once its own
 * modification time is at least EMPTY_FOLDER_MIN_AGE_HOURS old. One non-recursive
 * `rmdir`: the operating system refuses it unless the folder is still empty, so a
 * log written since the scan keeps it. A transient refusal is left for a later
 * sweep and is not a failure; the logger recreates a folder it finds gone
 * (`logger.ts` `appendRecreatingFolder`). A folder emptied by this sweep's own
 * expiry has a fresh modification time, so it goes at a later sweep.
 */
async function removeEmptyDateFolders(step: StepContext, folders: string[]): Promise<void> {
    for (const folder of folders) {
        try {
            assertLexicallyInside(step.logRoot, folder)
            await assertExistingPathConfined(step.logRoot, folder)
            // Read immediately before the removal, never carried from the scan
            // (r4 design review, finding 2).
            const stats = await lstat(folder)
            if (!stats.isDirectory()) continue
            if (step.nowMs - stats.mtimeMs < EMPTY_FOLDER_MIN_AGE_HOURS * 60 * 60 * 1000) continue
            await step.hooks?.beforeFolderRemoval?.(folder)
            await rmdir(folder)
            step.summary.emptyFoldersRemoved += 1
        } catch (error) {
            if (TRANSIENT_FOLDER_REFUSAL_CODES.some((code) => isErrno(error, code))) continue
            step.fail("empty date folder could not be removed", {
                path: folder,
                error: errorText(error),
            })
        }
    }
}

/**
 * Measured, not derived: whatever each attempt left behind — a segment beside a log
 * that changed after publication included — is what is on disk (audit F3).
 */
async function remeasure(step: StepContext, dailyRoot: string): Promise<void> {
    try {
        let bytesAfter = 0
        for (const entry of await scanDailyTree(dailyRoot)) {
            if (entry.kind !== "temp") bytesAfter += entry.state.size
        }
        step.summary.bytesAfter = bytesAfter
    } catch (error) {
        step.summary.bytesAfter = null
        step.fail("could not re-measure the debug logs after the step", { error: errorText(error) })
    }
}

export async function maintainDailyLogs(
    options: DailyMaintenanceOptions,
): Promise<DailyLogSummary> {
    const summary = emptyDailyLogSummary()
    const step: StepContext = {
        logRoot: options.logRoot,
        policy: options.policy,
        nowMs: options.now.getTime(),
        summary,
        hooks: options.hooks,
        fail: (message, data) => {
            summary.failures += 1
            options.reportFailure(`debug logs: ${message}`, data)
        },
    }
    const dailyRoot = join(options.logRoot, DAILY_DIRNAME)

    const emptyDateFolders: string[] = []
    const entries = await scanDailyTree(dailyRoot, emptyDateFolders)
    const logs = entries.filter((entry) => entry.kind !== "temp")
    summary.scanned = logs.length
    for (const entry of logs) summary.bytesBefore += entry.state.size
    const dates = activityDates(entries, options.now)

    await removeStaleTemporaries(step, entries)
    await options.beat?.("archiving")
    await compressEligible(step, logs)
    await options.beat?.("expiring")
    await expireEligible(step, logs, dates)
    await removeEmptyDateFolders(step, emptyDateFolders)
    await remeasure(step, dailyRoot)
    return summary
}
