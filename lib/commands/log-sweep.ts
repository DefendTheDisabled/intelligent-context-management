import type { PluginConfig } from "../config"
import { currentLogRoot, logMaintenanceUnavailableMessage } from "../log-root"
import {
    installArchiveReader,
    loadSweepState,
    readSweepLockOwner,
    runMaintenanceSweep,
    type DailyLogSummary,
    type MaintenanceLogger,
    type SweepHooks,
    type SweepResultCounts,
    type SweepSummary,
} from "../log-maintenance"
import type { CommandResult } from "./types"

/**
 * `icm-cmd log-sweep` (CP-ctx-071 Part B).
 *
 * Runs ICM's log-maintenance sweep now, in the OpenCode process that serves the
 * calling agent's session, against that process's own log root — the same
 * `runMaintenanceSweep` that runs at plugin initialization, with the retention this
 * process loaded at start. It skips only the `sweepIntervalHours` spacing; the sweep
 * lock normally avoids overlapping work; stale takeovers can still overlap.
 *
 * Operator maintenance, not context management: it is not an authority command (no
 * invoker fence, no mutation lane), has no phase gate, and is deliberately absent
 * from the system prompt. It takes no path argument, so it cannot be pointed at
 * another log root (the benchmark venue's, for one).
 *
 * `--snapshot-plain-days N` changes the snapshot plain period for this sweep only
 * (archiving is lossless). Nothing here can shorten a `retainDays`: expiry deletes
 * the only copy.
 *
 * Every reply says only what this process observed: a result it saw, a lock or
 * state file it could or could not read, and a failure it caught. The durable
 * record is `.sweep-state.json`; when writing it failed, the reply says so.
 */

export const LOG_SWEEP_USAGE =
    "Usage: icm-cmd log-sweep [--snapshot-plain-days N]   (run now)\n" +
    "       icm-cmd log-sweep --status                     (report; changes nothing)"

/** Under the CLI's 5-second request timeout (`cli.ts`), with room for the IPC round trip. */
export const DEFAULT_LOG_SWEEP_WAIT_MS = 2_000

interface InFlightSweep {
    startedAt: Date
    snapshotPlainDays: number | null
    promise: Promise<SweepSummary>
}

interface FinishedSweep {
    startedAt: Date
    finishedAt: Date
    error: string | null
    /** Acquisition refused the request (another holder, an unreadable lock, a lost race). */
    skippedReason: string | null
    /** A sweep ran but its `.sweep-state.json` write failed. */
    saveFailed: boolean
}

/** One on-demand sweep per process; the cross-process lock is economy-only. */
let inFlight: InFlightSweep | null = null
/** The last on-demand sweep this process finished, so a late failure is not lost (audit F6). */
let lastFinished: FinishedSweep | null = null

/** Test-only. */
export function __resetLogSweepForTests(): void {
    inFlight = null
    lastFinished = null
}

export type LogSweepArgs =
    | { mode: "status" }
    | { mode: "run"; snapshotPlainDays: number | null }
    | { mode: "invalid"; message: string }

export function parseLogSweepArgs(args: string[], retainDays: number): LogSweepArgs {
    if (args.length === 0) return { mode: "run", snapshotPlainDays: null }
    if (args.length === 1 && args[0] === "--status") return { mode: "status" }

    let value: string | undefined
    if (args.length === 2 && args[0] === "--snapshot-plain-days") value = args[1]
    else if (args.length === 1 && args[0].startsWith("--snapshot-plain-days=")) {
        value = args[0].slice("--snapshot-plain-days=".length)
    }
    if (value === undefined) {
        return {
            mode: "invalid",
            message: `Unrecognized arguments: ${args.join(" ")}\n${LOG_SWEEP_USAGE}`,
        }
    }
    const days = /^\d+$/.test(value) ? Number(value) : Number.NaN
    if (!Number.isSafeInteger(days) || days < 1 || days > retainDays) {
        return {
            mode: "invalid",
            message: `--snapshot-plain-days must be a whole number from 1 to snapshotRetention.retainDays (${retainDays}); got ${JSON.stringify(value)}.\n${LOG_SWEEP_USAGE}`,
        }
    }
    return { mode: "run", snapshotPlainDays: days }
}

export function formatBytes(bytes: number): string {
    const units = [
        [2 ** 30, "GiB"],
        [2 ** 20, "MiB"],
        [2 ** 10, "KiB"],
    ] as const
    for (const [size, unit] of units) {
        if (bytes >= size) return `${(bytes / size).toFixed(bytes >= 100 * size ? 0 : 1)} ${unit}`
    }
    return `${bytes} B`
}

function formatAge(milliseconds: number): string {
    const seconds = Math.max(0, Math.round(milliseconds / 1000))
    if (seconds < 120) return `${seconds}s`
    const minutes = Math.round(seconds / 60)
    if (minutes < 120) return `${minutes} min`
    const hours = minutes / 60
    if (hours < 48) return `${hours.toFixed(1)} h`
    return `${(hours / 24).toFixed(1)} days`
}

function snapshotLine(counts: {
    scanned: number
    archived: number
    expired: number
    quarantined: number
    bytesBefore: number
    bytesAfter: number
    emptyFoldersRemoved?: number
}): string {
    const folders =
        (counts.emptyFoldersRemoved ?? 0) > 0
            ? `, ${counts.emptyFoldersRemoved} empty session folder(s) removed`
            : ""
    return (
        `Snapshots: ${counts.archived} session generation(s) archived, ${counts.expired} archive(s) expired, ` +
        `${counts.quarantined} quarantined, ${counts.scanned} session(s) scanned${folders}; ` +
        `${formatBytes(counts.bytesBefore)} -> ${formatBytes(counts.bytesAfter)}.`
    )
}

function dailyLine(daily: DailyLogSummary | null | undefined): string {
    if (daily === null || daily === undefined) return "Debug logs: not processed in that sweep."
    const changed =
        daily.changedDuringCompression > 0
            ? `, ${daily.changedDuringCompression} left plain because they were written to meanwhile`
            : ""
    const after = daily.bytesAfter === null ? "not re-measured" : formatBytes(daily.bytesAfter)
    const folders =
        daily.emptyFoldersRemoved > 0
            ? `, ${daily.emptyFoldersRemoved} empty date folder(s) removed`
            : ""
    return (
        `Debug logs: ${daily.compressed} compressed, ${daily.expired} expired${changed}${folders}, ` +
        `${daily.scanned} scanned; ${formatBytes(daily.bytesBefore)} -> ${after}.`
    )
}

function policyLine(config: PluginConfig, snapshotPlainDays: number | null): string {
    const snapshot = config.snapshotRetention
    const daily = config.dailyLogRetention
    const plain =
        snapshotPlainDays === null
            ? `${snapshot.plainDays}`
            : `${snapshotPlainDays} for this sweep only (configured ${snapshot.plainDays})`
    return (
        `Retention, as this OpenCode process loaded it at start: snapshots plain ${plain} idle days, ` +
        `archives kept ${snapshot.retainDays} days; debug logs plain ${daily.plainDays} days, ` +
        `compressed kept ${daily.retainDays} days.`
    )
}

/** Where failure lines go: OpenCode's host log on v1 (CP-ctx-079); the reporter names v2's. */
function deliveryName(destination: string | undefined): string {
    return destination === undefined ? "host-log" : "failure-report"
}

function resultLines(summary: SweepSummary, elapsedMs: number, destination?: string): string[] {
    const lines = [
        `Done in ${formatAge(elapsedMs)}.`,
        snapshotLine(summary),
        dailyLine(summary.daily),
    ]
    if (summary.nonDormant.length > 0) {
        lines.push(
            `${summary.nonDormant.length} active session(s) still hold snapshots older than the plain period; they are archived once idle.`,
        )
    }
    if (summary.failures > 0) {
        lines.push(
            summary.stateSaved
                ? `${summary.failures} failure(s); the first is recorded as lastError in .sweep-state.json (icm-cmd log-sweep --status shows it).`
                : `${summary.failures} failure(s); ${deliveryName(destination)} delivery was attempted (see --status for delivery failures).`,
        )
    }
    if (!summary.stateSaved) {
        lines.push(
            `Warning: this result could not be saved to .sweep-state.json (${deliveryName(destination)} delivery was attempted); this process's --status reports the save/delivery failure. The next automatic sweep is not deferred by it.`,
        )
    }
    if (summary.backpressureActive) {
        lines.push(
            "Snapshot archiving is suspended by backpressure (staging generations unresolved); --status lists them.",
        )
    }
    return lines
}

/** Why a sweep did not run, from what acquisition actually reported. */
function skipLine(reason: SweepSummary["reason"], holder: string): string {
    switch (reason) {
        case "held-by-live-owner":
            return `Not run: another sweep holds this log root's sweep lock${holder}.`
        case "malformed-within-grace":
            return "Not run: a sweep lock exists but cannot be read yet; another process may be starting a sweep. Try again in a minute."
        case "lost-takeover-race":
            return "Not run: another process took over a stale sweep lock at the same moment."
        default:
            return `Not run (${reason ?? "unknown reason"}).`
    }
}

export interface LogSweepOptions {
    activation?: import("../host/v2/activation").Activation
    config: PluginConfig
    logger: MaintenanceLogger
    args: string[]
    /** Test seam. Production uses this process's one root (`currentLogRoot`) and accepts no other. */
    logRoot?: string
    waitMs?: number
    clock?: () => Date
    /** Required for a run; never defaults to raw console output. */
    channel?: (line: string) => void
    reportingFailure?: () => string | undefined
    /** Where `channel` delivers, named by --status and run results. Absent: OpenCode's host log (v1). */
    reportingDestination?: string
    /** Test seam: the sweeper's own hooks. */
    hooks?: SweepHooks
}

async function statusReport(
    logRoot: string,
    config: PluginConfig,
    clock: () => Date,
    deliveryFailure?: string,
    destination?: string,
): Promise<CommandResult> {
    const now = clock()
    const lock = await readSweepLockOwner(logRoot, now)
    let loadStatus = "present"
    let loadDetail: string | undefined
    const state = await loadSweepState(logRoot, (status, detail) => {
        loadStatus = status
        loadDetail = detail
    })
    const lines = [`ICM log sweep status (log root ${logRoot})`]
    if (destination !== undefined)
        lines.push(`Maintenance failures are reported to ${destination}; each line contains [ICM log-maintenance].`)
    if (deliveryFailure !== undefined)
        lines.push(
            destination === undefined
                ? `Host-log delivery failed in this process: ${deliveryFailure}`
                : `Failure-report delivery failed in this process: ${deliveryFailure}`,
        )

    if (lock.kind === "owner" && lock.live) {
        const who = lock.pid === process.pid ? "this OpenCode process" : `process ${lock.pid}`
        lines.push(
            `Running: ${who}, phase ${lock.phase}, started ${lock.startedAt}, last heartbeat ${formatAge(now.getTime() - Date.parse(lock.heartbeatAt))} ago.`,
        )
    } else if (inFlight !== null) {
        lines.push(`Running in this OpenCode process, started ${inFlight.startedAt.toISOString()}.`)
    } else if (lock.kind === "unreadable") {
        lines.push(
            `A sweep lock exists but cannot be read (${lock.reason}); a sweep may be starting. Check again in a minute.`,
        )
    } else {
        lines.push("Not running.")
        if (lock.kind === "owner") {
            lines.push(
                `A stale sweep lock from process ${lock.pid} (last heartbeat ${lock.heartbeatAt}) remains; the next sweep takes it over.`,
            )
        }
    }
    if (inFlight !== null && inFlight.snapshotPlainDays !== null) {
        lines.push(
            `This process's running sweep uses --snapshot-plain-days ${inFlight.snapshotPlainDays}.`,
        )
    }

    if (loadStatus !== "present" && loadStatus !== "absent") {
        lines.push(
            `The sweep state file could not be read (${loadStatus}${loadDetail === undefined ? "" : `: ${loadDetail}`}); the last result is unknown.`,
        )
    } else if (state.lastCompletedAt === undefined) {
        // A missing record is not proof that no sweep ran (re-audit RA4).
        lines.push("No completed sweep is recorded in .sweep-state.json.")
    } else {
        const completed = Date.parse(state.lastCompletedAt)
        const ago = Number.isFinite(completed)
            ? ` (${formatAge(now.getTime() - completed)} ago)`
            : ""
        lines.push(`Last recorded completion: ${state.lastCompletedAt}${ago}.`)
        lines.push(
            "The following saved values are sweep observations, not a current raw-file census.",
        )
        const result: SweepResultCounts | undefined = state.lastResult
        if (result !== undefined) {
            lines.push(snapshotLine(result), dailyLine(result.daily))
            if (result.failures > 0) lines.push(`${result.failures} failure(s).`)
        }
    }
    if (state.lastError !== undefined) lines.push(`Last error: ${state.lastError}`)
    if (state.staging?.backpressureActive === true) {
        lines.push(
            `Snapshot archiving is suspended by backpressure after ${state.staging.consecutiveUnresolvedSweeps} unresolved sweep(s); unresolved staging: ${state.staging.unresolved.length}.`,
        )
        for (const record of state.staging.unresolved.slice(0, 5)) {
            lines.push(`  ${record.path} (${formatBytes(record.bytes)}): ${record.reason}`)
        }
        if (state.staging.unresolved.length > 5) {
            lines.push(`  ...and ${state.staging.unresolved.length - 5} more.`)
        }
    }
    if (lastFinished !== null && lastFinished.skippedReason !== null) {
        // A refused request is not a sweep (second re-audit S1).
        lines.push(
            `This process's last on-demand request, at ${lastFinished.finishedAt.toISOString()}, did not run (${lastFinished.skippedReason}).`,
        )
    } else if (lastFinished !== null && lastFinished.error === null && !lastFinished.saveFailed) {
        lines.push(
            `This process's last on-demand sweep finished at ${lastFinished.finishedAt.toISOString()}.`,
        )
    }
    if (lastFinished !== null && lastFinished.error !== null) {
        lines.push(
            `The last on-demand sweep this process started failed at ${lastFinished.finishedAt.toISOString()}: ${lastFinished.error}`,
        )
    } else if (lastFinished !== null && lastFinished.saveFailed) {
        lines.push(
            `The last on-demand sweep this process started (finished ${lastFinished.finishedAt.toISOString()}) could not save its result to .sweep-state.json.`,
        )
    }
    lines.push(policyLine(config, null))
    return { success: true, message: lines.join("\n") }
}

export async function handleLogSweep(options: LogSweepOptions): Promise<CommandResult> {
    const clock = options.clock ?? (() => new Date())
    const emit = options.channel
    const parsed = parseLogSweepArgs(options.args, options.config.snapshotRetention.retainDays)
    if (parsed.mode === "invalid") return { success: false, message: parsed.message }

    // CP-ctx-072 D2/D3: this process's one root, never a second resolution. When it is
    // unavailable, neither a sweep nor a status report has a root to act on.
    let logRoot = options.logRoot
    if (logRoot === undefined) {
        const root = currentLogRoot()
        if (!root.available) {
            return {
                success: parsed.mode === "status",
                message: logMaintenanceUnavailableMessage(root.reason),
            }
        }
        logRoot = root.path
    }
    if (parsed.mode === "status")
        return statusReport(
            logRoot,
            options.config,
            clock,
            options.reportingFailure?.(),
            options.reportingDestination,
        )

    if (inFlight !== null) {
        const lines = [
            `ICM log sweep: already running in this OpenCode process (started ${inFlight.startedAt.toISOString()}). ` +
                "`icm-cmd log-sweep --status` reports its result when it ends.",
            policyLine(options.config, inFlight.snapshotPlainDays),
        ]
        if (parsed.snapshotPlainDays !== inFlight.snapshotPlainDays) {
            lines.push(
                "The arguments of this request were not applied; run it again once the current sweep ends.",
            )
        }
        return { success: true, message: lines.join("\n") }
    }

    if (!emit)
        return {
            success: false,
            message: "No host-safe maintenance reporting channel; no sweep was started.",
        }
    const startedAt = clock()
    const header = [
        `ICM log sweep (log root ${logRoot})`,
        policyLine(options.config, parsed.snapshotPlainDays),
    ]
    const retention = {
        ...options.config.snapshotRetention,
        plainDays: parsed.snapshotPlainDays ?? options.config.snapshotRetention.plainDays,
    }

    const promise = (async () => {
        // CP-044 C-21: never an archive without its reader beside it. Memoized per
        // process, so after initialization this is a resolved promise.
        await installArchiveReader(options.logger)
        return runMaintenanceSweep({
            activation: options.activation,
            logger: options.logger,
            retention,
            dailyRetention: options.config.dailyLogRetention,
            ignoreDebounce: true,
            logRoot,
            clock: options.clock,
            channel: emit,
            hooks: options.hooks,
        })
    })()
    const record: InFlightSweep = {
        startedAt,
        snapshotPlainDays: parsed.snapshotPlainDays,
        promise,
    }
    inFlight = record
    // The completion observer: it records every outcome, and reports a failure on
    // the debug-independent channel even when the reply below has already been sent
    // (audit F6). It is attached before anything awaits, so no rejection goes unhandled.
    void promise.then(
        (summary) => {
            if (inFlight === record) inFlight = null
            lastFinished = {
                startedAt,
                finishedAt: clock(),
                error: null,
                skippedReason: summary.status === "skipped" ? (summary.reason ?? "unknown") : null,
                saveFailed: summary.status === "swept" && !summary.stateSaved,
            }
        },
        (error: unknown) => {
            if (inFlight === record) inFlight = null
            const message = error instanceof Error ? error.message : String(error)
            lastFinished = {
                startedAt,
                finishedAt: clock(),
                error: message,
                skippedReason: null,
                saveFailed: false,
            }
            // The reporters must not turn a recorded failure into an unhandled
            // rejection of this observer (re-audit RA3).
            try {
                emit(`[ICM log-maintenance] on-demand log sweep failed: ${message}`)
            } catch {
                // The outcome is already recorded for --status.
            }
            try {
                options.logger.error("ICM on-demand log sweep failed", { error: message })
            } catch {
                // As above.
            }
        },
    )

    let timer: NodeJS.Timeout | undefined
    const waited = await Promise.race([
        promise.then(
            (summary) => ({ kind: "done" as const, summary }),
            (error: unknown) => ({ kind: "error" as const, error }),
        ),
        new Promise<{ kind: "pending" }>((resolve) => {
            timer = setTimeout(
                () => resolve({ kind: "pending" }),
                options.waitMs ?? DEFAULT_LOG_SWEEP_WAIT_MS,
            )
            timer.unref?.()
        }),
    ])
    if (timer !== undefined) clearTimeout(timer)

    if (waited.kind === "pending") {
        return {
            success: true,
            message: [
                ...header,
                `Started ${startedAt.toISOString()} and still running in the background in this OpenCode process. ` +
                    "`icm-cmd log-sweep --status` reports progress and, once it ends, its result.",
            ].join("\n"),
        }
    }
    if (waited.kind === "error") {
        const message = waited.error instanceof Error ? waited.error.message : String(waited.error)
        return {
            success: false,
            message: [
                ...header,
                `The sweep stopped with an error: ${message}. \`icm-cmd log-sweep --status\` shows what, if anything, was recorded.`,
            ].join("\n"),
        }
    }

    const summary = waited.summary
    if (summary.status === "skipped") {
        let holder = ""
        if (summary.reason === "held-by-live-owner") {
            const lock = await readSweepLockOwner(logRoot, clock()).catch(() => null)
            if (lock !== null && lock.kind === "owner") {
                holder = ` (process ${lock.pid}${lock.pid === process.pid ? ", this one" : ""}, phase ${lock.phase}, last heartbeat ${lock.heartbeatAt})`
            }
        }
        return {
            success: true,
            message: [
                ...header,
                `${skipLine(summary.reason, holder)} \`icm-cmd log-sweep --status\` reports the current state.`,
            ].join("\n"),
        }
    }
    return {
        success: true,
        message: [...header, ...resultLines(summary, clock().getTime() - startedAt.getTime(), options.reportingDestination)].join(
            "\n",
        ),
    }
}
