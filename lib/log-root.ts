import { configuredIcmLogFolder, resolveIcmLogRoot } from "./log-paths.js"

/**
 * The process's one ICM log root (CP-ctx-072 D2, D3).
 *
 * Every consumer of the log folder — the Logger (base, session-scoped and
 * silent), the archive-reader install, the automatic sweep, and `icm-cmd
 * log-sweep` with `--status` — takes the root from here instead of resolving
 * it again. Once links above ICM's folder are followed, independent
 * resolutions could diverge: an ancestor link retargeted after start could make
 * the logger write one folder while `log-sweep` maintains another.
 *
 * Resolves on the first call, which plugin initialization makes before it
 * constructs the base Logger, and keeps the result for the life of the
 * process. Never throws: a root that cannot be resolved or created is reported
 * as unavailable, and its consumers switch off — no file logging, snapshots,
 * reader install or log maintenance in this process — while ICM itself loads.
 * Kept free of ICM-internal imports beyond `log-paths`, because `logger.ts`
 * imports it (see the import-direction note in `log-maintenance.ts`).
 */
export type LogRoot = { available: true; path: string } | { available: false; reason: string }

let current: LogRoot | null = null

export function currentLogRoot(): LogRoot {
    current ??= resolveOnce()
    return current
}

/** The reply every log-maintenance entry point gives when the root is unavailable. */
export function logMaintenanceUnavailableMessage(reason: string): string {
    return `ICM log maintenance is unavailable in this process: ${reason}`
}

/** Test-only: forget the resolved root so a test can switch XDG_CONFIG_HOME. */
export function resetLogRootForTests(): void {
    current = null
}

function resolveOnce(): LogRoot {
    try {
        return { available: true, path: resolveIcmLogRoot() }
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        let folder = "(location unknown)"
        try {
            folder = configuredIcmLogFolder()
        } catch {
            // The reason already says why resolution failed.
        }
        // Directly to stderr: the Logger is disabled by this very condition.
        try {
            console.error(
                `[ICM] Log folder ${folder} is unavailable: ${reason}. ` +
                    "File logging, snapshots, the archive reader and log maintenance are off in " +
                    "this OpenCode process; context management is unaffected. Fix the cause and " +
                    "restart OpenCode to restore them.",
            )
        } catch {
            // A failing stderr must not turn an unavailable root into a thrown error.
        }
        return { available: false, reason }
    }
}
