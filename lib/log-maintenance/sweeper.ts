import { lstat, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import {
    ARCHIVE_SUFFIX,
    parseArchiveName,
    parseSnapshotName,
    snapshotKeyToInstantMs,
} from "../log-paths"
import { currentLogRoot, logMaintenanceUnavailableMessage } from "../log-root"
import { trackIdentityComparisons, zeroBirthComparisonCount } from "./object-identity"
import { archiveDetachedGeneration } from "./archive-writer"
import {
    activityDateOf,
    foldActiveDates,
    resolveActivityAge,
    validateActivityBlock,
    type ActivityBlock,
} from "./activity-clock"
import {
    BACKPRESSURE_UNRESOLVED_SWEEPS,
    CONTEXT_DIRNAME,
    EMPTY_FOLDER_MIN_AGE_HOURS,
    MILLISECONDS_PER_DAY,
    RESIDUAL_REVERSAL_SHARE,
    STAGING_DIRNAME,
} from "./constants"
import {
    detectKeyAnomalies,
    findDuplicateInteriorKeys,
    type CorpusAnomaly,
} from "./detectors"
import {
    emptyDailyLogSummary,
    maintainDailyLogs,
    type DailyHooks,
    type DailyLogRetentionPolicy,
    type DailyLogSummary,
} from "./daily-logs"
import { acquireSweepLock, type LockHooks, type NotAcquiredReason, type SweepPhase } from "./lock"
import { assertExistingPathConfined, isErrno } from "./path-confinement"
import { QuarantineRegistry } from "./quarantine"
import { attemptKey, indexContextArtifacts, reconcileCorpus, type ReconcileResult } from "./reconcile"
import { performGuardedRemoval, parseStagingDirectoryName, type ExpiryAuthorization } from "./removal"
import {
    createGenerationStagingDirectory,
    detachFrozenSelection,
    findPostScanDaySplits,
    scanSnapshotSession,
    selectSnapshotGeneration,
    type DetachHooks,
} from "./selection"
import {
    loadSweepState,
    saveSweepState,
    type ResidualBlock,
    type SweepStateFile,
    type UnresolvedStagingRecord,
} from "./sweep-state"
import type { ArchiveVerifierOptions, MaintenanceLogger } from "./types"
import type { Activation } from "../host/v2/activation"

/**
 * The sweeper (C-12, C-13, §5.3).
 *
 * Non-blocking is a requirement on the *work*, not on the call site: an
 * unawaited async function still runs synchronously until its first real
 * asynchronous boundary, so every filesystem and compression operation here uses
 * async streaming primitives and never a `*Sync` variant on the plugin thread.
 * That is not merely host courtesy — a blocked loop also stops the heartbeat
 * timer, which would make a live owner look dead.
 */

export interface SnapshotRetentionPolicy {
    plainDays: number
    retainDays: number
    sweepIntervalHours: number
    sessionCapGiB: number
}

export interface SweepHooks {
    lock?: LockHooks
    detach?: DetachHooks
    /** Observation seam for T-44's per-phase heartbeat assertions. */
    afterPhase?: (phase: string) => Promise<void> | void
    /** T-51: a producer writes between the scan and the detach. */
    beforeDetach?: () => Promise<void> | void
    /** CP-ctx-071: seams inside the debug-log step. */
    daily?: DailyHooks
}

export interface SweepOptions {
    activation?: Activation
    logger: MaintenanceLogger
    retention: SnapshotRetentionPolicy
    /**
     * CP-ctx-071 Part A. Absent means the debug-log step does not run, which keeps
     * every caller that predates it - and every test written against it - unchanged.
     */
    dailyRetention?: DailyLogRetentionPolicy
    /**
     * CP-ctx-071 Part B: an operator-requested sweep (`icm-cmd log-sweep`) skips the
     * `sweepIntervalHours` spacing. The lock still decides who sweeps.
     */
    ignoreDebounce?: boolean
    logRoot?: string
    clock?: () => Date
    /** Required for a run: debug-independent, host-safe failure channel. */
    channel?: (line: string) => void
    verifier?: ArchiveVerifierOptions
    hooks?: SweepHooks
    scheduleHeartbeat?: boolean
}

export interface NonDormantResidual {
    sessionId: string
    files: number
    bytes: number
    oldestAgeDays: number
}

export interface StrandedPartsReport {
    count: number
    bytes: number
    oldestAgeDays: number
}

export interface SweepSummary {
    status: "swept" | "skipped"
    reason?: NotAcquiredReason
    scanned: number
    archived: number
    reaped: number
    expired: number
    quarantined: number
    failures: number
    bytesBefore: number
    bytesAfter: number
    strandedParts: StrandedPartsReport
    nonDormant: NonDormantResidual[]
    unresolvedStaging: UnresolvedStagingRecord[]
    backpressureActive: boolean
    residual: ResidualBlock
    anomalies: CorpusAnomaly[]
    capUnmet: string[]
    quarantineWarning: string | null
    takeoverFrom: { pid: number; host: string } | null
    /** CP-ctx-071 C2: session folders removed because they were empty and unchanged for a day. */
    emptyFoldersRemoved: number
    /** CP-ctx-071: the debug-log step's result; `null` when it did not run. */
    daily: DailyLogSummary | null
    /**
     * CP-ctx-071: whether this sweep's `.sweep-state.json` write succeeded, so a
     * caller that reports the sweep can say when its recorded result is missing.
     */
    stateSaved: boolean
}

interface SessionScanSummary {
    sessionId: string
    directory: string
    keys: string[]
    bytesByName: Map<string, number>
    dormant: boolean
    overAgeFiles: number
    overAgeBytes: number
    oldestAgeDays: number
}

function emptySummary(status: "skipped", reason: NotAcquiredReason): SweepSummary {
    return {
        status,
        reason,
        scanned: 0,
        archived: 0,
        reaped: 0,
        expired: 0,
        quarantined: 0,
        failures: 0,
        bytesBefore: 0,
        bytesAfter: 0,
        strandedParts: { count: 0, bytes: 0, oldestAgeDays: 0 },
        nonDormant: [],
        unresolvedStaging: [],
        backpressureActive: false,
        residual: {
            nonDormantOverAgeBytes: 0,
            logicalCorpusBytes: 0,
            sharePct: 0,
            consecutiveSweepsAboveThreshold: 0,
        },
        anomalies: [],
        capUnmet: [],
        quarantineWarning: null,
        takeoverFrom: null,
        emptyFoldersRemoved: 0,
        daily: null,
        stateSaved: false,
    }
}

/**
 * CP-ctx-071 C2: a session folder that listed empty is removed once its own
 * modification time is at least EMPTY_FOLDER_MIN_AGE_HOURS old (D-11), through
 * `removal.ts`'s confined, non-recursive `empty-session-directory` class. A
 * transient refusal — a writer resumed into it, another program holds it — leaves
 * it for the next sweep silently; any other refusal (a confinement check) is
 * reported and the folder kept. "gone" covers a folder already absent.
 */
async function removeEmptySessionFolder(
    logRoot: string,
    contextDirectory: string,
    sessionId: string,
    now: Date,
    reportFailure: (message: string, data?: unknown) => void,
): Promise<"removed" | "gone" | "kept"> {
    // The age is read here, immediately before the removal call, never carried
    // from an earlier look: a folder a writer has recreated since is young again
    // and is kept, even by an overlapping sweeper (r4 design review, finding 2).
    // The removal gate itself consults no timestamps (CP-044 T-9).
    let stats
    try {
        stats = await lstat(join(contextDirectory, sessionId))
    } catch (error) {
        if (isErrno(error, "ENOENT")) return "gone"
        reportFailure("empty session folder could not be examined", {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
        })
        return "kept"
    }
    if (!stats.isDirectory()) return "kept"
    if (now.getTime() - stats.mtimeMs < EMPTY_FOLDER_MIN_AGE_HOURS * 60 * 60 * 1000) return "kept"
    const outcome = await performGuardedRemoval({
        class: "empty-session-directory",
        logRoot,
        contextDirectory,
        sessionId,
    })
    if (outcome.status === "removed") return "removed"
    if (outcome.status === "absent") return "gone"
    if (outcome.transient !== true) {
        reportFailure("empty session folder could not be removed", {
            sessionId,
            reason: outcome.reason,
        })
    }
    return "kept"
}

async function safeReaddir(path: string) {
    try {
        return await readdir(path, { withFileTypes: true })
    } catch (error) {
        if (isErrno(error, "ENOENT")) return []
        throw error
    }
}

/**
 * Physical bytes, and the rule that makes the figure honest: a recovery copy is
 * a **second name** for its archive, not a second copy of it, so archives are
 * summed from `.icmsnap` entries only. A straightforward `readdir` plus
 * `stat.size` over `context/` counts every archive twice and overstates the
 * post-sweep footprint by up to 2x — a log line that is internally consistent
 * and merely wrong.
 */
async function measurePhysicalBytes(logRoot: string, contextDirectory: string): Promise<number> {
    let total = 0
    for (const entry of await safeReaddir(contextDirectory)) {
        const path = join(contextDirectory, entry.name)
        if (entry.isFile()) {
            if (parseArchiveName(entry.name) === null) continue
            total += (await stat(path)).size
            continue
        }
        if (!entry.isDirectory()) continue
        for (const child of await safeReaddir(path)) {
            if (child.isFile() && parseSnapshotName(child.name) !== null) {
                total += (await stat(join(path, child.name))).size
            }
        }
    }
    const stagingRoot = join(logRoot, STAGING_DIRNAME)
    for (const entry of await safeReaddir(stagingRoot)) {
        if (!entry.isDirectory()) continue
        const path = join(stagingRoot, entry.name)
        for (const child of await safeReaddir(path)) {
            if (child.isFile() && parseSnapshotName(child.name) !== null) {
                total += (await stat(join(path, child.name))).size
            }
        }
    }
    return total
}

/**
 * `logicalCorpusBytes` — the corpus's logical raw-equivalent size: every
 * **distinct logical member** counted **exactly once**, however many
 * representations of it exist on disk.
 *
 * The property that makes this checkable is invariance under representation
 * change: archiving a generation, reaping its originals, quarantining it, or
 * restoring a recovery copy alters how many representations exist and must not
 * move the figure by a single byte. Only writing a new snapshot or expiring an
 * archive may move it.
 *
 * Revision 12 summed live + staged + quarantined + every archive's manifest
 * total as if disjoint, so a PUBLISHED generation — which holds its originals
 * *and* a complete archive of exactly those originals — was counted twice. The
 * denominator inflated precisely while sweeping, which is when D-16's reversal
 * condition needs it to be stable.
 */
async function measureLogicalCorpusBytes(
    logRoot: string,
    contextDirectory: string,
): Promise<number> {
    const members = new Map<string, number>()

    for (const entry of await safeReaddir(contextDirectory)) {
        if (!entry.isDirectory()) continue
        const directory = join(contextDirectory, entry.name)
        for (const child of await safeReaddir(directory)) {
            if (!child.isFile() || parseSnapshotName(child.name) === null) continue
            members.set(
                `${entry.name}/${child.name}`,
                (await stat(join(directory, child.name))).size,
            )
        }
    }

    const stagingRoot = join(logRoot, STAGING_DIRNAME)
    for (const entry of await safeReaddir(stagingRoot)) {
        if (!entry.isDirectory()) continue
        const parsed = parseStagingDirectoryName(entry.name)
        if (parsed === null) continue
        const directory = join(stagingRoot, entry.name)
        for (const child of await safeReaddir(directory)) {
            if (!child.isFile() || parseSnapshotName(child.name) === null) continue
            members.set(
                `${parsed.sessionId}/${child.name}`,
                (await stat(join(directory, child.name))).size,
            )
        }
    }

    // Archive frames fill in only the members no extant original supplies.
    const index = await indexContextArtifacts(logRoot, contextDirectory)
    for (const [generation, entry] of index.finals) {
        if (entry.manifest === null) continue
        const bounds = parseArchiveName(`${generation}${ARCHIVE_SUFFIX}`)
        if (bounds === null) continue
        for (const file of entry.manifest.files) {
            const key = `${bounds.sessionId}/${file.name}`
            if (!members.has(key)) members.set(key, file.bytes)
        }
    }

    let total = 0
    for (const bytes of members.values()) total += bytes
    return total
}

export async function runMaintenanceSweep(options: SweepOptions): Promise<SweepSummary> {
    const promise = trackIdentityComparisons(() => runTrackedMaintenanceSweep(options))
    return options.activation ? options.activation.track(promise) : promise
}

/**
 * CP-ctx-072 D2: without an explicit root, the sweep maintains the process's one
 * root. Initialization does not start the sweep when that root is unavailable (D3);
 * any other caller gets the reason as an error rather than a second resolution.
 */
function processLogRoot(): string {
    const root = currentLogRoot()
    if (!root.available) throw new Error(logMaintenanceUnavailableMessage(root.reason))
    return root.path
}

async function runTrackedMaintenanceSweep(options: SweepOptions): Promise<SweepSummary> {
    const clock = options.clock ?? (() => new Date())
    const emit = options.channel
    if (!emit) throw new Error("ICM maintenance requires a host-safe failure channel")
    const logRoot = options.logRoot ?? processLogRoot()
    const contextDirectory = join(logRoot, CONTEXT_DIRNAME)
    const stagingRoot = join(logRoot, STAGING_DIRNAME)
    const { plainDays, retainDays, sweepIntervalHours, sessionCapGiB } = options.retention

    const failures: string[] = []
    const reportFailure = (message: string, data?: unknown): void => {
        failures.push(data === undefined ? message : `${message} ${JSON.stringify(data)}`)
        options.logger.error(`ICM log maintenance: ${message}`, data)
    }

    const acquisition = await acquireSweepLock({
        activation: options.activation,
        logRoot,
        sweepIntervalHours,
        ignoreDebounce: options.ignoreDebounce,
        clock,
        hooks: options.hooks?.lock,
        scheduleHeartbeat: options.scheduleHeartbeat,
        onFailure: reportFailure,
        onTakeover: (prior) =>
            options.logger.info("ICM log maintenance took over a stale sweep lock", prior),
    })
    if (acquisition.status === "not-acquired") {
        return emptySummary("skipped", acquisition.reason)
    }
    const lock = acquisition.lock

    const beat = async (phase: SweepPhase): Promise<void> => {
        await lock.beat(phase)
        await options.hooks?.afterPhase?.(phase)
    }

    // An absent state file is the ordinary first sweep and is not a failure.
    // A file that exists but cannot be read or parsed is: the durable half of
    // §5.3.3 was lost while the corpus it describes was not, and the resulting
    // clock fault silently defers every expiry until it is repaired.
    const state: SweepStateFile = await loadSweepState(logRoot, (status, detail) => {
        if (status === "present" || status === "absent") return
        reportFailure(`sweep state could not be read (${status}) — treating it as empty`, detail)
    })
    const quarantine = await QuarantineRegistry.load(logRoot)
    const summary: SweepSummary = {
        ...emptySummary("skipped", "held-by-live-owner"),
        status: "swept",
        takeoverFrom: lock.tookOverFrom,
    }
    delete (summary as { reason?: NotAcquiredReason }).reason

    let stagingBlock = state.staging ?? {
        unresolved: [],
        consecutiveUnresolvedSweeps: 0,
        backpressureActive: false,
    }
    let residualBlock: ResidualBlock = state.residual ?? {
        nonDormantOverAgeBytes: 0,
        logicalCorpusBytes: 0,
        sharePct: 0,
        consecutiveSweepsAboveThreshold: 0,
    }
    let activityBlock: ActivityBlock | null = null

    try {
        await beat("checking")

        // --- CP-ctx-071: debug logs --------------------------------------------
        // First, and in its own `try`, so that neither part of the sweep can stop
        // the other: a failure here is reported and the snapshot steps still run,
        // and a snapshot failure, which aborts the rest of this `try`, comes after
        // this step has finished. It shares nothing with the snapshot steps but the
        // lock and the failure channel.
        if (options.dailyRetention !== undefined) {
            try {
                summary.daily = await maintainDailyLogs({
                    logRoot,
                    policy: options.dailyRetention,
                    now: clock(),
                    reportFailure,
                    beat,
                    hooks: options.hooks?.daily,
                })
            } catch (error) {
                summary.daily = { ...emptyDailyLogSummary(), bytesAfter: null, failures: 1 }
                reportFailure(
                    `debug logs: step aborted: ${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }

        summary.bytesBefore = await measurePhysicalBytes(logRoot, contextDirectory)

        // --- Step 2: classify by generation, and determine dormancy here. ------
        await assertExistingPathConfined(logRoot, logRoot)
        const contextEntries = await safeReaddir(contextDirectory)
        const sessions: SessionScanSummary[] = []
        const observedDates = new Set<string>()
        const now = clock()
        let strandedCount = 0
        let strandedBytes = 0
        let strandedOldestMs = now.getTime()

        const archivedHighWater = new Map<string, string>()
        let oldestGenerationDate: string | null = null
        for (const entry of contextEntries) {
            if (!entry.isFile()) continue
            const parsed = parseArchiveName(entry.name)
            if (parsed === null) continue
            const current = archivedHighWater.get(parsed.sessionId)
            if (current === undefined || parsed.lastKey > current) {
                archivedHighWater.set(parsed.sessionId, parsed.lastKey)
            }
            const date = activityDateOf(parsed.lastKey)
            if (oldestGenerationDate === null || date < oldestGenerationDate) {
                oldestGenerationDate = date
            }
        }

        for (const entry of contextEntries) {
            if (!entry.isDirectory()) continue
            const sessionId = entry.name
            const directory = join(contextDirectory, sessionId)
            const bytesByName = new Map<string, number>()
            const keys: string[] = []
            let overAgeFiles = 0
            let overAgeBytes = 0
            let oldestMs = now.getTime()
            let newestMs: number | null = null

            const children = await safeReaddir(directory)
            if (children.length === 0) {
                const outcome = await removeEmptySessionFolder(
                    logRoot,
                    contextDirectory,
                    sessionId,
                    now,
                    reportFailure,
                )
                if (outcome === "removed") summary.emptyFoldersRemoved += 1
                // A removed or vanished folder holds nothing to scan.
                if (outcome !== "kept") continue
            }

            for (const child of children) {
                if (!child.isFile()) continue
                const path = join(directory, child.name)

                if (child.name.endsWith(".part")) {
                    // A stranded `.part` is counted and reported, and nothing
                    // else: never read, never parsed, never published, never
                    // quarantined, never deleted. The report is the *entire*
                    // mechanism, because liveness of a concurrent writer is not
                    // obtainable from a shared filesystem.
                    const stats = await stat(path)
                    strandedCount += 1
                    strandedBytes += stats.size
                    strandedOldestMs = Math.min(strandedOldestMs, stats.mtimeMs)
                    continue
                }

                const key = parseSnapshotName(child.name)
                if (key === null) continue
                const stats = await stat(path)
                keys.push(key)
                bytesByName.set(child.name, stats.size)
                observedDates.add(activityDateOf(key))
                const instant = snapshotKeyToInstantMs(key)
                oldestMs = Math.min(oldestMs, instant)
                newestMs = newestMs === null ? instant : Math.max(newestMs, instant)
                if (now.getTime() - instant > plainDays * MILLISECONDS_PER_DAY) {
                    overAgeFiles += 1
                    overAgeBytes += stats.size
                }
            }

            const dormant =
                newestMs !== null && newestMs < now.getTime() - plainDays * MILLISECONDS_PER_DAY
            sessions.push({
                sessionId,
                directory,
                keys: keys.sort(),
                bytesByName,
                dormant,
                overAgeFiles,
                overAgeBytes,
                oldestAgeDays: (now.getTime() - oldestMs) / MILLISECONDS_PER_DAY,
            })

            summary.anomalies.push(
                ...detectKeyAnomalies({
                    sessionId,
                    liveKeys: keys,
                    maxArchivedLastKey: archivedHighWater.get(sessionId) ?? null,
                    now,
                }),
            )
        }

        for (const scan of await safeReaddir(stagingRoot)) {
            if (!scan.isDirectory()) continue
            for (const child of await safeReaddir(join(stagingRoot, scan.name))) {
                const key = child.isFile() ? parseSnapshotName(child.name) : null
                if (key !== null) observedDates.add(activityDateOf(key))
            }
        }

        summary.strandedParts = {
            count: strandedCount,
            bytes: strandedBytes,
            oldestAgeDays:
                strandedCount === 0 ? 0 : (now.getTime() - strandedOldestMs) / MILLISECONDS_PER_DAY,
        }
        summary.nonDormant = sessions
            .filter((session) => !session.dormant && session.overAgeFiles > 0)
            .map((session) => ({
                sessionId: session.sessionId,
                files: session.overAgeFiles,
                bytes: session.overAgeBytes,
                oldestAgeDays: session.oldestAgeDays,
            }))

        // --- The activity clock (C-34, D-21) ----------------------------------
        const validation = validateActivityBlock(state.activity, now)
        if (validation.status === "invalid") {
            reportFailure(
                `activity clock is structurally invalid (${validation.reason}) — retaining every archive this sweep`,
            )
        }
        const priorBlock = validation.status === "valid" ? validation.block : null
        // The oldest date any generation may still need resolved: an existing
        // archive's `<lastKey>` date, or any date still represented in the live
        // or detached corpus. Self-limiting — in steady state archives expire at
        // `retainDays` active days, so this sits at the nominal entry bound.
        let retainThroughDate = oldestGenerationDate
        for (const date of observedDates) {
            if (retainThroughDate === null || date < retainThroughDate) retainThroughDate = date
        }
        activityBlock = foldActiveDates(
            priorBlock,
            observedDates,
            retainDays,
            retainThroughDate ?? undefined,
        )
        // A block that failed validation is never used as a *base*, but a fold
        // over a rejected block would resurrect its values, so expiry is
        // suppressed entirely for this sweep.
        //
        // **`valid`, not merely "not invalid".** `absent` is a third status, and
        // step 4 names it explicitly alongside unreadable and invalid: each
        // "resolves to *no age*, and nothing expires this sweep" (C-34: absent
        // ⇒ never expire by default). Admitting it let this sweep expire on a
        // clock it had just invented — `priorBlock` is null, so `foldActiveDates`
        // rebuilds from the dates *currently* observable, and a corpus holding
        // `retainDays + 1` live active days spanning an archive's own `<lastKey>`
        // resolves that archive to a full activity age on the first sweep after
        // `.sweep-state.json` is lost. Bootstrap is unaffected: this sweep still
        // writes the block below, and the next sweep validates it and may
        // expire — which is exactly "nothing expires *this* sweep".
        const clockUsable = validation.status === "valid" && activityBlock !== null

        /**
         * **The expiry predicate — a conjunction, never `max`.**
         *
         * Applied to two *ages*, `max` fires when *either* threshold passes,
         * which is strictly less safe than the wall clock alone and defeats D-21
         * entirely: sparse activity is precisely where wall age races ahead.
         */
        const ageResolution = (
            lastKey: string,
        ): { eligible: boolean; activityAge: number; wallAge: number; reason?: string } => {
            const wallAge = (now.getTime() - snapshotKeyToInstantMs(lastKey)) / MILLISECONDS_PER_DAY
            if (!clockUsable || activityBlock === null) {
                return { eligible: false, activityAge: 0, wallAge, reason: "activity clock unusable" }
            }
            const resolved = resolveActivityAge(activityBlock, activityDateOf(lastKey))
            if (resolved.status !== "resolved") {
                return {
                    eligible: false,
                    activityAge: 0,
                    wallAge,
                    reason:
                        resolved.status === "below-floor"
                            ? `generation predates the activity floor ${resolved.floorDate} — unresolved, never old`
                            : resolved.reason,
                }
            }
            return {
                eligible: resolved.activityAge >= retainDays && wallAge >= retainDays,
                activityAge: resolved.activityAge,
                wallAge,
            }
        }

        // --- Reconcile all staging before any new detachment (C-33, rule B) ---
        // One set for the whole sweep: step 3 archives *between* the two
        // `reconcileCorpus` calls, so the second call must see what the first
        // could not. Membership means "this run built that generation's
        // manifest from that staging directory's objects" — the only provenance
        // under which reconciliation's name-only join is sound.
        const sameAttemptArchives = new Set<string>()
        const reconcileContext = {
            logRoot,
            contextDirectory,
            stagingRoot,
            retainDays,
            now,
            quarantine,
            logger: options.logger,
            verifier: options.verifier,
            reportFailure,
            beat,
            sameAttemptArchives,
        }
        let reconciliation: ReconcileResult = await reconcileCorpus(reconcileContext)
        summary.reaped += reconciliation.reaped
        summary.archived += reconciliation.archived
        // D-16: a generation archived while already past `retainDays` becomes
        // eligible only on a *later* sweep, never the one that archived it.
        const archivedThisSweep = new Set<string>(reconciliation.archivedGenerations)

        // --- Backpressure (D-20) ----------------------------------------------
        const unresolvedNow = reconciliation.unresolved.length > 0
        const consecutive = unresolvedNow ? stagingBlock.consecutiveUnresolvedSweeps + 1 : 0
        const backpressureActive = consecutive >= BACKPRESSURE_UNRESOLVED_SWEEPS
        summary.backpressureActive = backpressureActive

        // --- Step 3: archive eligible generations ------------------------------
        const anomalousSessions = new Set(summary.anomalies.map((anomaly) => anomaly.sessionId))
        let detachedAny = false

        if (!backpressureActive) {
            for (const session of sessions) {
                await beat("archiving")
                summary.scanned += 1

                // The per-session residual guarantee that survives a global pass
                // which could not fully clear.
                if (reconciliation.sessionsWithUnresolvedStaging.has(session.sessionId)) continue
                // A flagged non-monotonic or future key is retained, never
                // archived silently.
                if (anomalousSessions.has(session.sessionId)) continue

                let scanRecord
                try {
                    scanRecord = await scanSnapshotSession({
                        logRoot,
                        sessionId: session.sessionId,
                        plainDays,
                        sessionCapGiB,
                        now,
                    })
                } catch (error) {
                    reportFailure("session scan refused", {
                        sessionId: session.sessionId,
                        error: error instanceof Error ? error.message : String(error),
                    })
                    continue
                }

                const selection = selectSnapshotGeneration(scanRecord)
                if (selection === null || selection.candidates.length === 0) continue
                if (selection.capUnmet) summary.capUnmet.push(session.sessionId)

                await options.hooks?.beforeDetach?.()
                const stagingDirectory = await createGenerationStagingDirectory(
                    logRoot,
                    session.sessionId,
                )
                const detached = await detachFrozenSelection(
                    selection,
                    stagingDirectory,
                    options.hooks?.detach ?? {},
                )
                if (detached.detached.length === 0) {
                    await performGuardedRemoval({
                        class: "staging-directory",
                        logRoot,
                        stagingRoot,
                        name: stagingDirectory.slice(stagingRoot.length + 1),
                    })
                    if (detached.status === "recompute-required") {
                        reportFailure("detach stopped and will recompute on the next sweep", {
                            sessionId: session.sessionId,
                            reason: detached.reason,
                            name: detached.failedName,
                        })
                    }
                    continue
                }
                detachedAny = true

                if (selection.trigger === "cap") {
                    const splits = await findPostScanDaySplits(selection)
                    if (splits.length > 0) {
                        options.logger.info(
                            "ICM log maintenance observed a post-scan day split (reported, not corrected)",
                            { sessionId: session.sessionId, days: splits },
                        )
                    }
                }

                await beat("archiving")
                const archived = await archiveDetachedGeneration({
                    logRoot,
                    contextDirectory,
                    stagingDirectory,
                    sessionId: session.sessionId,
                    logger: options.logger,
                    verifier: options.verifier,
                })
                if (archived.status === "failed") {
                    reportFailure("archive attempt failed; originals are retained in staging", {
                        sessionId: session.sessionId,
                        reason: archived.reason,
                    })
                } else {
                    summary.archived += 1
                    const generation = archived.archiveName.slice(0, -ARCHIVE_SUFFIX.length)
                    archivedThisSweep.add(generation)
                    // This run hashed exactly these staged objects to build the
                    // manifest, so the reap in the reconciliation below needs no
                    // digest proof of the name → bytes binding.
                    sameAttemptArchives.add(attemptKey(generation, stagingDirectory))
                }
            }
        }

        // Reconcile again so the freshly published generations are verified in
        // full and reaped through the single REAP implementation.
        if (detachedAny) {
            reconciliation = await reconcileCorpus(reconcileContext)
            summary.reaped += reconciliation.reaped
            for (const generation of reconciliation.archivedGenerations) {
                archivedThisSweep.add(generation)
            }
        }
        summary.unresolvedStaging = reconciliation.unresolved

        // --- Step 4: expire — archives only, and only after all reconciliation -
        await beat("expiring")
        const survivingMembers = new Set<string>()
        /**
         * A staging directory whose own **name** does not parse cannot be
         * attributed to a session, so its members cannot be keyed
         * `<sessionId>/<name>`. Skipping it made those members invisible to
         * rule B below — expiry proceeded while a member of the manifest
         * demonstrably survived unreaped, which is exactly what rule B forbids.
         * Such a directory is row 8: quarantined and reported under its own
         * name, which never equals the archive's generation, so nothing else
         * held expiry back either.
         *
         * Fail toward retention. The names are collected without a session and
         * block expiry for **any** session's manifest that contains one. Two
         * sessions sharing a snapshot name is an exact-millisecond coincidence,
         * and its only cost is over-retention.
         */
        const unattributedSurvivors = new Set<string>()
        for (const entry of await safeReaddir(stagingRoot)) {
            if (!entry.isDirectory()) continue
            const parsed = parseStagingDirectoryName(entry.name)
            for (const child of await safeReaddir(join(stagingRoot, entry.name))) {
                if (!child.isFile() || parseSnapshotName(child.name) === null) continue
                if (parsed === null) unattributedSurvivors.add(child.name)
                else survivingMembers.add(`${parsed.sessionId}/${child.name}`)
            }
        }

        const index = await indexContextArtifacts(logRoot, contextDirectory)

        // The all-existing-archive duplicate scan (D-22, T-73). Row 1 runs a
        // fresh post-link scan for a generation whose originals still survive;
        // this pass covers the recovery path that must not depend on the
        // crashing process — every session's archives, compared against each
        // other on their uncompressed header indexes alone. It quarantines and
        // reports; it never deletes, and a quarantined generation is not
        // expiry-eligible.
        const scannedSessions = new Set<string>()
        for (const generation of index.finals.keys()) {
            const bounds = parseArchiveName(`${generation}${ARCHIVE_SUFFIX}`)
            if (bounds === null || scannedSessions.has(bounds.sessionId)) continue
            scannedSessions.add(bounds.sessionId)
            const duplicates = await findDuplicateInteriorKeys(
                logRoot,
                contextDirectory,
                bounds.sessionId,
            )
            for (const duplicate of duplicates) {
                for (const involved of duplicate.generations) {
                    if (quarantine.has(involved)) continue
                    const involvedBounds = parseArchiveName(`${involved}${ARCHIVE_SUFFIX}`)
                    if (involvedBounds === null) continue
                    quarantine.record({
                        generation: involved,
                        sessionId: involvedBounds.sessionId,
                        firstKey: involvedBounds.firstKey,
                        lastKey: involvedBounds.lastKey,
                        location: "context",
                        bytes: 0,
                        ageDays:
                            (now.getTime() - snapshotKeyToInstantMs(involvedBounds.lastKey)) /
                            MILLISECONDS_PER_DAY,
                        reasonCode: "archive-identity-collision",
                        reason: `duplicate interior frame name ${duplicate.frameName} shared with ${duplicate.generations
                            .filter((name) => name !== involved)
                            .join(", ")}`,
                        at: now,
                    })
                    reportFailure("duplicate interior frame name across this session's archives", {
                        generation: involved,
                        frameName: duplicate.frameName,
                    })
                }
            }
        }

        for (const [generation, archive] of index.finals) {
            const bounds = parseArchiveName(`${generation}${ARCHIVE_SUFFIX}`)
            if (bounds === null || archive.manifest === null) continue
            if (archivedThisSweep.has(generation)) continue

            const age = ageResolution(bounds.lastKey)
            if (!age.eligible) {
                if (age.reason !== undefined && age.wallAge >= retainDays) {
                    options.logger.info("ICM retained an archive whose age could not be resolved", {
                        generation,
                        reason: age.reason,
                    })
                }
                continue
            }
            // No member of its manifest survives unreaped, and no member is
            // quarantined.
            if (quarantine.has(generation)) continue
            const anySurvives = archive.manifest.files.some((file) =>
                survivingMembers.has(`${bounds.sessionId}/${file.name}`),
            )
            if (anySurvives) continue
            const unattributed = archive.manifest.files.filter((file) =>
                unattributedSurvivors.has(file.name),
            )
            if (unattributed.length > 0) {
                options.logger.info(
                    "ICM retained an archive whose manifest member survives in an unattributable staging directory",
                    { generation, members: unattributed.map((file) => file.name) },
                )
                continue
            }

            // The grant must name the object it was derived from. Without an
            // identity there is nothing to authorize against, so retain and
            // report rather than expire on a pathname.
            if (archive.identity === null) {
                options.logger.info(
                    "ICM retained an archive whose identity could not be established",
                    { generation },
                )
                continue
            }
            const authorization: ExpiryAuthorization = {
                kind: "expiry",
                generation,
                activityAge: age.activityAge,
                wallAge: age.wallAge,
                retainDays,
                archiveIdentity: archive.identity,
            }
            // `<gen>.verified` FIRST, then `<gen>.icmsnap`. The reverse would
            // leave `{copy, no final}` — indistinguishable from the R5-B1 window
            // — so reconciliation would dutifully re-publish the archive it is in
            // the middle of expiring.
            const copyRemoval = await performGuardedRemoval({
                class: "expiry-recovery-name",
                logRoot,
                contextDirectory,
                generation,
                authorization,
            })
            if (copyRemoval.status === "refused") {
                reportFailure("expiry refused at the recovery name", {
                    generation,
                    reason: copyRemoval.reason,
                })
                continue
            }
            const archiveRemoval = await performGuardedRemoval({
                class: "archive",
                logRoot,
                contextDirectory,
                generation,
                authorization,
            })
            if (archiveRemoval.status === "refused") {
                reportFailure("expiry refused at the archive", {
                    generation,
                    reason: archiveRemoval.reason,
                })
                continue
            }
            summary.expired += 1
        }

        // --- Accounting and residual ------------------------------------------
        summary.bytesAfter = await measurePhysicalBytes(logRoot, contextDirectory)
        const logicalCorpusBytes = await measureLogicalCorpusBytes(logRoot, contextDirectory)
        const nonDormantOverAgeBytes = summary.nonDormant.reduce(
            (total, entry) => total + entry.bytes,
            0,
        )
        const sharePct =
            logicalCorpusBytes === 0 ? 0 : (nonDormantOverAgeBytes / logicalCorpusBytes) * 100
        residualBlock = {
            nonDormantOverAgeBytes,
            logicalCorpusBytes,
            sharePct,
            consecutiveSweepsAboveThreshold:
                sharePct >= RESIDUAL_REVERSAL_SHARE * 100
                    ? residualBlock.consecutiveSweepsAboveThreshold + 1
                    : 0,
        }
        summary.residual = residualBlock
        stagingBlock = {
            unresolved: reconciliation.unresolved,
            consecutiveUnresolvedSweeps: consecutive,
            backpressureActive,
        }
        summary.quarantined = quarantine.size
        summary.quarantineWarning = quarantine.warning()
    } catch (error) {
        reportFailure(`sweep aborted: ${error instanceof Error ? error.message : String(error)}`)
        throw error
    } finally {
        // Step 7 — release on every exit path. The `residual` and `staging`
        // blocks are written here on the failure paths as well as the success
        // path: `consecutiveUnresolvedSweeps` exists to detect *repeated*
        // failure, so a counter persisted only when a sweep succeeds could never
        // reach its threshold, and backpressure would never engage in exactly
        // the circumstance it was designed for.
        summary.failures = failures.length
        const nextState: SweepStateFile = {
            ...state,
            lastCompletedAt: clock().toISOString(),
            lastResult: {
                scanned: summary.scanned,
                archived: summary.archived,
                bytesBefore: summary.bytesBefore,
                bytesAfter: summary.bytesAfter,
                expired: summary.expired,
                quarantined: summary.quarantined,
                failures: failures.length,
                emptyFoldersRemoved: summary.emptyFoldersRemoved,
                ...(summary.daily !== null ? { daily: summary.daily } : {}),
            },
            residual: residualBlock,
            staging: stagingBlock,
        }
        if (activityBlock !== null) nextState.activity = activityBlock
        if (failures.length > 0) nextState.lastError = failures[0]
        else delete nextState.lastError

        try {
            await saveSweepState(logRoot, nextState)
            summary.stateSaved = true
        } catch (error) {
            emit(
                `[ICM log-maintenance] sweep state could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
        await quarantine.save(logRoot, (message) => emit(`[ICM log-maintenance] ${message}`))
        await lock.release()

        // Step 6 — report through a channel that survives `debug: false`.
        // `Logger.error()` is gated on `enabled`, which derives from `debug`, so
        // under the valid and required configuration `debug:false, snapshots:"all"`
        // every failure would otherwise be discarded while destructive
        // maintenance stayed active.
        if (failures.length > 0) {
            emit(
                `[ICM log-maintenance] ${failures.length} failure(s) this sweep (first: ${failures[0]})`,
            )
        }
        if (summary.quarantineWarning !== null) {
            emit(`[ICM log-maintenance] ${summary.quarantineWarning}`)
        }
        if (summary.backpressureActive) {
            emit(
                `[ICM log-maintenance] BACKPRESSURE ACTIVE — detachment suspended after ${stagingBlock.consecutiveUnresolvedSweeps} consecutive unresolved sweeps; ${stagingBlock.unresolved.length} staging generation(s) unresolved. Retries and expiry continue.`,
            )
        }
        options.logger.info("ICM log maintenance sweep complete", {
            zeroBirthComparisons: zeroBirthComparisonCount(),
            scanned: summary.scanned,
            archived: summary.archived,
            reaped: summary.reaped,
            bytesBefore: summary.bytesBefore,
            bytesAfter: summary.bytesAfter,
            expired: summary.expired,
            quarantined: summary.quarantined,
            failures: failures.length,
            strandedParts: summary.strandedParts,
            nonDormant: summary.nonDormant,
            unresolvedStaging: summary.unresolvedStaging,
            backpressureActive: summary.backpressureActive,
            anomalies: summary.anomalies,
            capUnmet: summary.capUnmet,
            emptyFoldersRemoved: summary.emptyFoldersRemoved,
            // Scalars, not the object: `Logger.formatData` drops object values of 50 or
            // more characters, which every daily summary is (audit F4).
            ...(summary.daily !== null
                ? {
                      dailyScanned: summary.daily.scanned,
                      dailyCompressed: summary.daily.compressed,
                      dailyExpired: summary.daily.expired,
                      dailyChanged: summary.daily.changedDuringCompression,
                      dailyFailures: summary.daily.failures,
                      dailyEmptyFoldersRemoved: summary.daily.emptyFoldersRemoved,
                      dailyBytesBefore: summary.daily.bytesBefore,
                      dailyBytesAfter: summary.daily.bytesAfter ?? "unmeasured",
                  }
                : {}),
        })
    }

    return summary
}
