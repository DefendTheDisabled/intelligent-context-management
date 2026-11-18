import { lstatSync, opendirSync } from "node:fs"
import { join } from "node:path"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import { appendBaseDailyLine } from "../../logger"
import { installArchiveReader } from "../../log-maintenance"
import { CONTEXT_DIRNAME, STAGING_DIRNAME } from "../../log-maintenance/constants"
import { DAILY_DIRNAME } from "../../log-maintenance/daily-logs"
import { runMaintenanceSweep, type SweepSummary } from "../../log-maintenance/sweeper"
import { currentLogRoot } from "../../log-root"
import type { Activation } from "./activation"

/** Every maintenance failure line starts with this; grep the daily log for it. */
export const MAINTENANCE_LINE_PREFIX = "[ICM log-maintenance]"

/** Where v2 maintenance failures go, as `icm-cmd log-sweep` names it. */
export const DAILY_LOG_DESTINATION =
    "ICM's base daily log, daily/<UTC date>.log under this log root, written whether or not debug is on"

/** The longest a due-check waits; the sweep lock's spacing decides whether a sweep runs. */
export const DUE_CHECK_MS = 60 * 60 * 1000
// setTimeout fires at once beyond this; a longer configured interval is reached in steps.
const MAX_TIMER_MS = 2 ** 31 - 1

/** CP-ctx-079's guarded form: describing a rejection never throws, whatever was rejected. */
function describe(error: unknown): string {
    try {
        return (error instanceof Error ? error.message : (JSON.stringify(error) ?? String(error))).slice(0, 1000)
    } catch {
        return "The error could not be serialized"
    }
}

export interface V2MaintenanceReporter {
    channel(message: string): void
    failure(): string | undefined
    destination: string
}

/**
 * D-1 option A. OpenCode v2 gives plugins no host log (CP-ctx-079's carrier), so failures
 * go to ICM's base daily log through `appendBaseDailyLine`. Nothing is written on a healthy
 * sweep, so a service with debug off creates no daily file. A failed append is remembered
 * for `--status`, as CP-ctx-079's reporter remembers a failed host-log delivery.
 */
export function createDailyLogMaintenanceReporter(
    append: (component: string, message: string) => Promise<void> = appendBaseDailyLine,
): V2MaintenanceReporter {
    let lastError: string | undefined
    const remember = (error: unknown): void => {
        lastError = describe(error)
    }
    return {
        destination: DAILY_LOG_DESTINATION,
        failure: () => lastError,
        channel(message: string): void {
            try {
                void append("log-maintenance", message).catch(remember)
            } catch (error) {
                remember(error)
            }
        },
    }
}

/** The top-level folders the sweep compresses, archives, expires or reconciles: its whole corpus. */
const CORPUS_FOLDERS = [DAILY_DIRNAME, CONTEXT_DIRNAME, STAGING_DIRNAME] as const

/** What a corpus probe established: nothing to maintain, output present, or neither shown. */
export type CorpusProbe = "empty" | "holds" | "unknown"

function errnoCode(error: unknown): unknown {
    return typeof error === "object" && error !== null && "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined
}

/**
 * CP-ctx-085 C-3: whether this log root's corpus holds ICM output, at a bounded synchronous
 * cost (at most three `lstat` and three `opendir`/one `read`/`close`, constant in folder size).
 * An absent folder is empty. A link or junction, a non-directory, or any error other than an
 * absent path is "unknown": the probe cannot show the corpus is empty, so maintenance, with its
 * own confinement checks and failure reporting, is admitted (D-3). `opendirSync` alone would
 * follow a link and could read an empty or dangling target as no corpus.
 */
export function probeIcmCorpus(root: string): CorpusProbe {
    let unknown = false
    for (const name of CORPUS_FOLDERS) {
        const folder = join(root, name)
        let stats
        try {
            stats = lstatSync(folder)
        } catch (error) {
            if (errnoCode(error) === "ENOENT") continue
            unknown = true
            continue
        }
        if (stats.isSymbolicLink() || !stats.isDirectory()) {
            unknown = true
            continue
        }
        let dir
        try {
            dir = opendirSync(folder)
        } catch (error) {
            if (errnoCode(error) !== "ENOENT") unknown = true
            continue
        }
        try {
            if (dir.readSync() !== null) return "holds"
        } catch {
            unknown = true
        } finally {
            try {
                dir.closeSync()
            } catch {
                // A failed close leaves nothing this probe relies on.
            }
        }
    }
    return unknown ? "unknown" : "empty"
}

/**
 * CP-ctx-085 C-3: maintenance is wanted while either diagnostic stream is on, or while the corpus
 * holds output from an earlier opt-in or cannot be shown empty. The probe runs only when both
 * streams are off, and no probe failure escapes: setup never fails on it.
 */
export function maintenanceWanted(
    config: Pick<PluginConfig, "debug" | "snapshots">,
    root: string,
    probe: (root: string) => CorpusProbe = probeIcmCorpus,
): boolean {
    if (config.debug || config.snapshots !== "off") return true
    try {
        return probe(root) !== "empty"
    } catch {
        return true
    }
}

/**
 * CP-ctx-074 M3a, SAMS context-management:2605 item 9: v1 installed the archive reader and
 * then swept once when the plugin loaded (canonical `index.ts:139-157`). A v2 service can run
 * for days, so this activation runs that same sweep at start and then re-checks: one interval
 * after a sweep it ran or one that failed, at most an hour after one the lock skipped (spacing
 * not yet elapsed, or another sweep running). An interval timer alone could land just inside
 * the spacing, which is measured from the last completion, and skip a whole interval.
 *
 * Retention, quarantine, locks and reporting are the sweeper's own. The timers are the
 * activation's (`defer`, cleared at close) and the sweep is activation-tracked, so disposal
 * waits for a running sweep before its lock is released. Not started without a log root
 * (CP-ctx-072 D3) or for a disabled or inactive activation (v1 swept neither).
 *
 * CP-ctx-085: nor when `maintenanceWanted` is false, decided once, here: with both diagnostic
 * streams off and an empty corpus, this activation installs no reader, sweeps nothing and
 * schedules no due-check. Output another activation on this root writes later is maintained by
 * the next activation that starts (it sees the corpus) or by `icm-cmd log-sweep` (D-2).
 */
export function startIcmV2Maintenance(options: {
    activation: Activation
    config: PluginConfig
    logger: Logger
    reporter: V2MaintenanceReporter
    /** Test seam: the sweep this schedule runs. */
    sweep?: typeof runMaintenanceSweep
    /** Test seam: the corpus probe the gate uses. */
    probe?: (root: string) => CorpusProbe
}): void {
    const { activation, config, logger, reporter } = options
    const root = currentLogRoot()
    if (!root.available) return
    if (!maintenanceWanted(config, root.path, options.probe)) return
    const sweep = options.sweep ?? runMaintenanceSweep
    const intervalMs = config.snapshotRetention.sweepIntervalHours * 60 * 60 * 1000
    // A wait longer than one timer allows is served in chunks; only the last one runs.
    const after = (delay: number): void => {
        const step = Math.min(delay, MAX_TIMER_MS)
        // Unreferenced: a pending due-check alone never holds the process open.
        activation.defer(() => (delay > step ? after(delay - step) : run()), step, true)
    }
    const run = (): void => {
        if (activation.closed) return
        // The whole attempt is tracked, the reader install included, so disposal returns
        // only once nothing this activation started can still write.
        void activation.track(installArchiveReader(logger)
            .then(() =>
                sweep({
                    activation,
                    logger,
                    channel: reporter.channel,
                    retention: config.snapshotRetention,
                    // CP-ctx-071: the debug-log step rides the same sweep, lock and spacing.
                    dailyRetention: config.dailyLogRetention,
                }),
            )
            .then(
                // The schema's one-hour minimum interval keeps a due-check no later than due.
                (summary: SweepSummary) => (summary.status === "swept" ? intervalMs : DUE_CHECK_MS),
                (error: unknown) => {
                    const message = describe(error)
                    reporter.channel(`${MAINTENANCE_LINE_PREFIX} automatic maintenance failed: ${message}`)
                    logger.error("ICM log maintenance sweep failed", { error: message })
                    return intervalMs
                },
            )
            .then(after)
            .catch(() => {
                // The reporters above never throw into this chain; nothing may become an
                // unhandled rejection of a fire-and-forget schedule.
            }))
    }
    run()
}
