import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import { appendBaseDailyLine } from "../../logger"
import { installArchiveReader } from "../../log-maintenance"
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
 */
export function startIcmV2Maintenance(options: {
    activation: Activation
    config: PluginConfig
    logger: Logger
    reporter: V2MaintenanceReporter
    /** Test seam: the sweep this schedule runs. */
    sweep?: typeof runMaintenanceSweep
}): void {
    const { activation, config, logger, reporter } = options
    if (!currentLogRoot().available) return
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
