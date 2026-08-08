import { randomUUID } from "node:crypto"
import { lstat, readdir, rename } from "node:fs/promises"
import { join } from "node:path"
import { parseSnapshotName } from "../log-paths"
import {
    assertExistingPathConfined,
    assertLexicallyInside,
    assertSafePathSegment,
    createConfinedDirectory,
    ensureConfinedChildDirectory,
    isErrno,
} from "./path-confinement"

const DAY_MS = 24 * 60 * 60 * 1000
const GIB_BYTES = 1024 ** 3
const RECENT_CALENDAR_DAY_FLOOR = 2

export const SESSION_CAP_TARGET_FRACTION = 0.75

export interface FrozenSnapshotIdentity {
    readonly name: string
    readonly dev: bigint
    readonly ino: bigint
}

interface ScannedSnapshot extends FrozenSnapshotIdentity {
    readonly key: string
    readonly day: string
    readonly timestampMs: number
    readonly bytes: bigint
}

export type SelectionTrigger = "dormancy" | "cap" | "none"

export interface SessionScanRecord {
    readonly logRoot: string
    readonly contextDirectory: string
    readonly sessionDirectory: string
    readonly sessionId: string
    readonly scannedAtMs: number
    readonly totalBytes: bigint
    readonly capBytes: bigint
    readonly capTargetBytes: bigint
    readonly newestTimestampMs: number | null
    readonly dormantAtScan: boolean
    readonly overCapAtScan: boolean
    readonly trigger: SelectionTrigger
    readonly entries: readonly ScannedSnapshot[]
}

export interface FrozenGenerationSelection {
    readonly scan: SessionScanRecord
    readonly trigger: Exclude<SelectionTrigger, "none">
    readonly candidates: readonly FrozenSnapshotIdentity[]
    readonly selectedBytes: bigint
    readonly selectedDays: readonly string[]
    readonly protectedDays: readonly string[]
    readonly capUnmet: boolean
}

export interface ScanSessionOptions {
    logRoot: string
    sessionId: string
    plainDays: number
    sessionCapGiB: number
    now?: Date
}

export interface DetachHooks {
    /**
     * Test-only barrier between the identity check and rename. T-70 uses this
     * to prove the stated check-then-act boundary; production leaves it absent.
     */
    afterIdentityCheck?: (candidate: FrozenSnapshotIdentity, index: number) => Promise<void>
}

export interface DetachResult {
    status: "detached" | "recompute-required"
    stagingDirectory: string
    detached: readonly FrozenSnapshotIdentity[]
    remaining: readonly FrozenSnapshotIdentity[]
    reason?: "identity-mismatch" | "source-vanished" | "rename-failed"
    failedName?: string
    error?: string
}

function snapshotKeyToTime(key: string): number {
    const iso = key.replace(
        /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
        "$1T$2:$3:$4.$5Z",
    )
    const time = Date.parse(iso)
    if (!Number.isFinite(time)) throw new Error(`Snapshot key is not a valid instant: ${key}`)
    return time
}

function capGiBToBytes(value: number): bigint {
    if (!Number.isFinite(value) || value < 0) {
        throw new Error(`sessionCapGiB must be a finite non-negative number, got ${value}`)
    }
    const bytes = Math.floor(value * GIB_BYTES)
    if (!Number.isSafeInteger(bytes)) {
        throw new Error(`sessionCapGiB is outside the safely representable byte range: ${value}`)
    }
    return BigInt(bytes)
}

function freezeIdentity(entry: ScannedSnapshot): FrozenSnapshotIdentity {
    return Object.freeze({ name: entry.name, dev: entry.dev, ino: entry.ino })
}

/**
 * Enumerate a session exactly once and freeze one immutable trigger decision.
 * No later phase receives `now`, `plainDays`, or `sessionCapGiB`, so it cannot
 * silently re-evaluate a cap-triggered directory as dormant mid-sweep.
 */
export async function scanSnapshotSession(options: ScanSessionOptions): Promise<SessionScanRecord> {
    assertSafePathSegment(options.sessionId, "session ID")
    if (!Number.isFinite(options.plainDays) || options.plainDays <= 0) {
        throw new Error(`plainDays must be a positive finite number, got ${options.plainDays}`)
    }

    await assertExistingPathConfined(options.logRoot, options.logRoot)
    const contextDirectory = join(options.logRoot, "context")
    await assertExistingPathConfined(options.logRoot, contextDirectory)
    const sessionDirectory = join(contextDirectory, options.sessionId)
    await assertExistingPathConfined(options.logRoot, sessionDirectory)

    const directoryEntries = await readdir(sessionDirectory, { withFileTypes: true })
    const snapshots: ScannedSnapshot[] = []
    for (const entry of directoryEntries) {
        const key = parseSnapshotName(entry.name)
        if (key === null) continue

        const path = join(sessionDirectory, entry.name)
        assertLexicallyInside(options.logRoot, path)
        const stats = await lstat(path, { bigint: true })
        if (stats.isSymbolicLink() || !stats.isFile()) {
            throw new Error(`Refusing non-regular snapshot entry: ${path}`)
        }
        await assertExistingPathConfined(options.logRoot, path)
        snapshots.push(
            Object.freeze({
                name: entry.name,
                key,
                day: key.slice(0, 10),
                timestampMs: snapshotKeyToTime(key),
                bytes: stats.size,
                dev: stats.dev,
                ino: stats.ino,
            }),
        )
    }
    snapshots.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))

    const totalBytes = snapshots.reduce((total, snapshot) => total + snapshot.bytes, 0n)
    const capBytes = capGiBToBytes(options.sessionCapGiB)
    const capTargetBytes = BigInt(Math.floor(Number(capBytes) * SESSION_CAP_TARGET_FRACTION))
    const scannedAtMs = (options.now ?? new Date()).getTime()
    const newestTimestampMs = snapshots.at(-1)?.timestampMs ?? null
    const dormantAtScan =
        newestTimestampMs !== null && newestTimestampMs < scannedAtMs - options.plainDays * DAY_MS
    const overCapAtScan = capBytes > 0n && totalBytes > capBytes
    const trigger: SelectionTrigger = dormantAtScan ? "dormancy" : overCapAtScan ? "cap" : "none"

    return Object.freeze({
        logRoot: options.logRoot,
        contextDirectory,
        sessionDirectory,
        sessionId: options.sessionId,
        scannedAtMs,
        totalBytes,
        capBytes,
        capTargetBytes,
        newestTimestampMs,
        dormantAtScan,
        overCapAtScan,
        trigger,
        entries: Object.freeze(snapshots),
    })
}

/** Derive the frozen rename list solely from the immutable scan record. */
export function selectSnapshotGeneration(
    scan: SessionScanRecord,
): FrozenGenerationSelection | null {
    if (scan.trigger === "none" || scan.entries.length === 0) return null

    if (scan.trigger === "dormancy") {
        const candidates = Object.freeze(scan.entries.map(freezeIdentity))
        const selectedDays = Object.freeze([...new Set(scan.entries.map((entry) => entry.day))])
        return Object.freeze({
            scan,
            trigger: "dormancy",
            candidates,
            selectedBytes: scan.totalBytes,
            selectedDays,
            protectedDays: Object.freeze([] as string[]),
            capUnmet: false,
        })
    }

    const byDay = new Map<string, ScannedSnapshot[]>()
    for (const entry of scan.entries) {
        const day = byDay.get(entry.day) ?? []
        day.push(entry)
        byDay.set(entry.day, day)
    }
    const days = [...byDay.keys()].sort()
    const protectedDays = days.slice(-RECENT_CALENDAR_DAY_FLOOR)
    const protectedSet = new Set(protectedDays)
    const selected: ScannedSnapshot[] = []
    let remainingBytes = scan.totalBytes

    for (const day of days) {
        if (protectedSet.has(day) || remainingBytes <= scan.capTargetBytes) break
        const members = byDay.get(day) ?? []
        selected.push(...members)
        remainingBytes -= members.reduce((total, member) => total + member.bytes, 0n)
    }

    const selectedBytes = selected.reduce((total, member) => total + member.bytes, 0n)
    return Object.freeze({
        scan,
        trigger: "cap",
        candidates: Object.freeze(selected.map(freezeIdentity)),
        selectedBytes,
        selectedDays: Object.freeze([...new Set(selected.map((entry) => entry.day))]),
        protectedDays: Object.freeze(protectedDays),
        capUnmet: remainingBytes > scan.capTargetBytes,
    })
}

export async function createGenerationStagingDirectory(
    logRoot: string,
    sessionId: string,
): Promise<string> {
    assertSafePathSegment(sessionId, "session ID")
    const stagingRoot = await ensureConfinedChildDirectory(logRoot, logRoot, "staging")
    return createConfinedDirectory(logRoot, stagingRoot, `${sessionId}.${randomUUID()}`)
}

/**
 * Detach only the passed frozen triples. This function has no enumeration
 * primitive and cannot expand or refresh the list while renaming.
 */
export async function detachFrozenSelection(
    selection: FrozenGenerationSelection,
    stagingDirectory: string,
    hooks: DetachHooks = {},
): Promise<DetachResult> {
    await assertExistingPathConfined(selection.scan.logRoot, selection.scan.sessionDirectory)
    await assertExistingPathConfined(selection.scan.logRoot, stagingDirectory)

    const detached: FrozenSnapshotIdentity[] = []
    for (let index = 0; index < selection.candidates.length; index += 1) {
        const candidate = selection.candidates[index]
        const source = join(selection.scan.sessionDirectory, candidate.name)
        const destination = join(stagingDirectory, candidate.name)
        assertLexicallyInside(selection.scan.logRoot, source)
        assertLexicallyInside(selection.scan.logRoot, destination)
        await assertExistingPathConfined(selection.scan.logRoot, selection.scan.sessionDirectory)
        await assertExistingPathConfined(selection.scan.logRoot, stagingDirectory)

        try {
            await lstat(destination, { bigint: true })
            return {
                status: "recompute-required",
                stagingDirectory,
                detached: Object.freeze(detached),
                remaining: Object.freeze(selection.candidates.slice(index)),
                reason: "rename-failed",
                failedName: candidate.name,
                error: "staging destination already exists; refusing overwrite",
            }
        } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error
        }

        let current
        try {
            current = await lstat(source, { bigint: true })
        } catch (error) {
            if (isErrno(error, "ENOENT")) {
                return {
                    status: "recompute-required",
                    stagingDirectory,
                    detached: Object.freeze(detached),
                    remaining: Object.freeze(selection.candidates.slice(index)),
                    reason: "source-vanished",
                    failedName: candidate.name,
                }
            }
            throw error
        }
        if (
            current.isSymbolicLink() ||
            !current.isFile() ||
            current.dev !== candidate.dev ||
            current.ino !== candidate.ino
        ) {
            return {
                status: "recompute-required",
                stagingDirectory,
                detached: Object.freeze(detached),
                remaining: Object.freeze(selection.candidates.slice(index)),
                reason: "identity-mismatch",
                failedName: candidate.name,
            }
        }

        await hooks.afterIdentityCheck?.(candidate, index)
        try {
            // D-14 deliberately uses rename for per-file detach. Publication
            // uses link and never rename; these are different operations.
            await rename(source, destination)
        } catch (error) {
            return {
                status: "recompute-required",
                stagingDirectory,
                detached: Object.freeze(detached),
                remaining: Object.freeze(selection.candidates.slice(index)),
                reason: "rename-failed",
                failedName: candidate.name,
                error: error instanceof Error ? error.message : String(error),
            }
        }
        detached.push(candidate)
    }

    return {
        status: "detached",
        stagingDirectory,
        detached: Object.freeze(detached),
        remaining: Object.freeze([]),
    }
}

/**
 * Observational only: report a post-scan backdated write that leaves one of the
 * selected calendar days split between staging and the live directory. Its
 * result never feeds membership or rename targets.
 */
export async function findPostScanDaySplits(
    selection: FrozenGenerationSelection,
): Promise<string[]> {
    if (selection.selectedDays.length === 0) return []
    const selectedDays = new Set(selection.selectedDays)
    const entries = await readdir(selection.scan.sessionDirectory, { withFileTypes: true })
    const splitDays = new Set<string>()
    for (const entry of entries) {
        if (!entry.isFile()) continue
        const key = parseSnapshotName(entry.name)
        if (key !== null && selectedDays.has(key.slice(0, 10))) splitDays.add(key.slice(0, 10))
    }
    return [...splitDays].sort()
}
