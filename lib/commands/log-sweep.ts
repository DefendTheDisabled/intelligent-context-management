import type { PluginConfig } from "../config"
import { resolveIcmLogRoot } from "../log-paths"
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
 * lock still decides who sweeps, so a sweep already running anywhere on this log
 * root is reported, not doubled.
 *
 * Operator maintenance, not context management: it is not an authority command (no
 * invoker fence, no mutation lane), has no phase gate, and is deliberately absent
 * from the system prompt. It takes no path argument, so it cannot be pointed at
 * another log root (the benchmark venue's, for one).
 *
 * `--snapshot-plain-days N` changes the snapshot plain period for this sweep only
 * (archiving is lossless). Nothing here can shorten a `retainDays`: expiry deletes
 * the only copy.
 */

export const LOG_SWEEP_USAGE =
    "Usage: icm-cmd log-sweep [--snapshot-plain-days N]   (run now)\n" +
    "       icm-cmd log-sweep --status                     (report; changes nothing)"

/** Under the CLI's 5-second request timeout (`cli.ts`), with room for the IPC round trip. */
export const DEFAULT_LOG_SWEEP_WAIT_MS = 2_000

interface InFlightSweep {
    startedAt: Date
    promise: Promise<SweepSummary>
}

/** One on-demand sweep per process at a time; the lock covers every other case. */
let inFlight: InFlightSweep | null = null

/** Test-only. */
export function __resetLogSweepForTests(): void {
    inFlight = null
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
}): string {
    return (
        `Snapshots: ${counts.archived} session generation(s) archived, ${counts.expired} archive(s) expired, ` +
        `${counts.quarantined} quarantined, ${counts.scanned} session(s) scanned; ` +
        `${formatBytes(counts.bytesBefore)} -> ${formatBytes(counts.bytesAfter)}.`
    )
}

function dailyLine(daily: DailyLogSummary | null | undefined): string {
    if (daily === null || daily === undefined) return "Debug logs: not processed in that sweep."
    const changed =
        daily.changedDuringCompression > 0
            ? `, ${daily.changedDuringCompression} left plain because they were being written`
            : ""
    return (
        `Debug logs: ${daily.compressed} compressed, ${daily.expired} expired${changed}, ` +
        `${daily.scanned} scanned; ${formatBytes(daily.bytesBefore)} -> ${formatBytes(daily.bytesAfter)}.`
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

function resultLines(summary: SweepSummary, elapsedMs: number): string[] {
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
            `${summary.failures} failure(s); the first is recorded as lastError in .sweep-state.json (icm-cmd log-sweep --status shows it).`,
        )
    }
    if (summary.backpressureActive) {
        lines.push(
            "Snapshot archiving is suspended by backpressure (unresolved staging); see --status.",
        )
    }
    return lines
}

export interface LogSweepOptions {
    config: PluginConfig
    logger: MaintenanceLogger
    args: string[]
    /** Test seam. Production resolves this process's own root and accepts no other. */
    logRoot?: string
    waitMs?: number
    clock?: () => Date
    channel?: (line: string) => void
    /** Test seam: the sweeper's own hooks. */
    hooks?: SweepHooks
}

async function statusReport(logRoot: string, clock: () => Date): Promise<CommandResult> {
    const now = clock()
    const owner = await readSweepLockOwner(logRoot, now)
    const state = await loadSweepState(logRoot)
    const lines = [`ICM log sweep status (log root ${logRoot})`]

    if (owner !== null && owner.live) {
        const who = owner.pid === process.pid ? "this OpenCode process" : `process ${owner.pid}`
        lines.push(
            `Running: ${who}, phase ${owner.phase}, started ${owner.startedAt}, last heartbeat ${formatAge(now.getTime() - Date.parse(owner.heartbeatAt))} ago.`,
        )
    } else if (inFlight !== null) {
        lines.push(`Running in this OpenCode process, started ${inFlight.startedAt.toISOString()}.`)
    } else {
        lines.push("Not running.")
        if (owner !== null) {
            lines.push(
                `A stale sweep lock from process ${owner.pid} (last heartbeat ${owner.heartbeatAt}) remains; the next sweep takes it over.`,
            )
        }
    }

    if (state.lastCompletedAt === undefined) {
        lines.push("No sweep has completed on this log root.")
    } else {
        const completed = Date.parse(state.lastCompletedAt)
        const ago = Number.isFinite(completed)
            ? ` (${formatAge(now.getTime() - completed)} ago)`
            : ""
        lines.push(`Last completed: ${state.lastCompletedAt}${ago}.`)
        const result: SweepResultCounts | undefined = state.lastResult
        if (result !== undefined) {
            lines.push(snapshotLine(result), dailyLine(result.daily))
            if (result.failures > 0) lines.push(`${result.failures} failure(s).`)
        }
    }
    if (state.lastError !== undefined) lines.push(`Last error: ${state.lastError}`)
    return { success: true, message: lines.join("\n") }
}

export async function handleLogSweep(options: LogSweepOptions): Promise<CommandResult> {
    const clock = options.clock ?? (() => new Date())
    const parsed = parseLogSweepArgs(options.args, options.config.snapshotRetention.retainDays)
    if (parsed.mode === "invalid") return { success: false, message: parsed.message }

    const logRoot = options.logRoot ?? resolveIcmLogRoot()
    if (parsed.mode === "status") return statusReport(logRoot, clock)

    if (inFlight !== null) {
        return {
            success: true,
            message:
                `ICM log sweep: already running in this OpenCode process (started ${inFlight.startedAt.toISOString()}). ` +
                "`icm-cmd log-sweep --status` reports its result when it ends.",
        }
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
            logger: options.logger,
            retention,
            dailyRetention: options.config.dailyLogRetention,
            ignoreDebounce: true,
            logRoot,
            clock: options.clock,
            channel: options.channel,
            hooks: options.hooks,
        })
    })()
    const record: InFlightSweep = { startedAt, promise }
    inFlight = record
    void promise
        .then(
            () => undefined,
            () => undefined,
        )
        .finally(() => {
            if (inFlight === record) inFlight = null
        })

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
                `The sweep stopped with an error: ${message}. Its state and lastError are in .sweep-state.json; \`icm-cmd log-sweep --status\` shows them.`,
            ].join("\n"),
        }
    }

    const summary = waited.summary
    if (summary.status === "skipped") {
        const owner = await readSweepLockOwner(logRoot, clock()).catch(() => null)
        const holder =
            owner !== null
                ? ` (process ${owner.pid}${owner.pid === process.pid ? ", this one" : ""}, phase ${owner.phase}, last heartbeat ${owner.heartbeatAt})`
                : ""
        return {
            success: true,
            message: [
                ...header,
                `Not run: another sweep holds this log root's sweep lock${holder} [${summary.reason}]. ` +
                    "`icm-cmd log-sweep --status` reports it; run log-sweep again after it ends if needed.",
            ].join("\n"),
        }
    }
    return {
        success: true,
        message: [...header, ...resultLines(summary, clock().getTime() - startedAt.getTime())].join(
            "\n",
        ),
    }
}
