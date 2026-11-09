import { appendFile, link, mkdir, open, unlink, type FileHandle } from "fs/promises"
import { join, dirname } from "path"
import { existsSync } from "fs"
import { createSnapshotPublicationNames, type SnapshotPublicationNames } from "./log-paths.js"
import { encodeSnapshot, type SnapshotCapture } from "./host/v2/snapshot-record.js"
import { currentLogRoot } from "./log-root.js"
import { coordinationHolder } from "./host/coordination.js"

// === Per-file write serialization (DD-2 / R4) ===
// Appends are chained per log-file PATH at module scope, so that ALL Logger
// instances — the base logger and any number of forSession-scoped instances
// targeting the same file within a single hook pass — share one promise chain.
// A per-instance chain would re-introduce the intra-file interleaving (dropped
// and prefix-corrupted lines) this change exists to fix.
const { writeChains, ensuredLogDirs, sessionStartDates } = coordinationHolder().logs
// Per-session start-date cache (DD-1 / MED fix). The daily-file bucket date is
// captured ONCE per sessionId for the lifetime of the PROCESS. The runtime
// re-creates a forSession wrapper every step, so caching the date here (not on
// the wrapper) keeps a session in one start-date file even across UTC midnight.
// Cross-RESTART stability is intentionally out of scope: a restart is a new
// process, and re-bucketing by the restart date is acceptable (persisted-state
// territory — see CP-ICM-state-persistence).
let writeFailureReported = false
let snapshotCollisionReported = false
let exitDrainRegistered = false

// CP-ctx-072 audit C-2: keep creation private even if the resolved log root is deleted
// while this process runs. Recursive mkdir applies 0700 to every missing directory it
// creates, including a missing ancestor above icm; existing directory modes stay untouched.
async function ensureLogFileDir(dir: string): Promise<void> {
    if (ensuredLogDirs.has(dir)) return
    if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
    }
    ensuredLogDirs.add(dir)
}

function reportLogWriteFailure(error: unknown): void {
    // DD-2: surface write failures instead of silently swallowing them. One-time
    // stderr warning — keeps failures detectable without spamming on a storm.
    if (writeFailureReported) return
    writeFailureReported = true
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[ICM logger] debug-log write failed (further failures suppressed): ${message}`)
}

function reportSnapshotCollision(finalName: string): void {
    if (snapshotCollisionReported) return
    snapshotCollisionReported = true
    console.error(
        `[ICM logger] snapshot publication skipped because the final already exists (further collisions suppressed): ${finalName}`,
    )
}

function isErrorCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === code
    )
}

/**
 * CP-ctx-071 C1: the maintenance sweep removes a debug-log date folder once it has
 * been empty for a day, while a long-lived process may still hold that folder in
 * `ensuredLogDirs`. `appendFile` creates a missing file but not a missing folder,
 * so an append that finds its folder gone recreates it and tries once more. One
 * retry is enough: the folder it creates is younger than the sweep's 24-hour
 * guard. A second failure takes the caller's ordinary failure path.
 */
export async function appendRecreatingFolder(logFile: string, line: string): Promise<void> {
    try {
        await appendFile(logFile, line)
    } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error
        const dir = dirname(logFile)
        ensuredLogDirs.delete(dir)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        ensuredLogDirs.add(dir)
        await appendFile(logFile, line)
    }
}

/**
 * CP-ctx-071 C1: the sweep removes a session's snapshot folder once it has been
 * empty for a day. `saveContext` checks that the folder exists before it opens the
 * `.part`, so a folder removed between that check and the open makes the open fail
 * with ENOENT; the open then recreates the folder and tries once more. One retry is
 * enough for the same reason as `appendRecreatingFolder`.
 */
export async function openPartRecreatingFolder(
    contextDir: string,
    partPath: string,
): Promise<FileHandle> {
    try {
        return await open(partPath, "wx")
    } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error
        await mkdir(contextDir, { recursive: true, mode: 0o700 })
        return await open(partPath, "wx")
    }
}

/**
 * CP-ctx-074 M3a (D-1): append one ERROR line to the base daily log
 * (`daily/<UTC date>.log`) whether or not `debug` is on. OpenCode v2 gives plugins no
 * host log, so v2 maintenance failures are recorded here; nothing else may use it to
 * bypass `debug`. The line joins the same per-file chain as Logger writes, so it cannot
 * interleave with them, and `flushLogs` drains it. Unlike Logger writes it rejects when
 * the append fails, so the caller can report that delivery failed.
 */
export function appendBaseDailyLine(component: string, message: string): Promise<void> {
    const root = currentLogRoot()
    if (!root.available) return Promise.reject(new Error(`ICM log root unavailable: ${root.reason}`))
    const now = new Date().toISOString()
    // One record per line, so a grep for the caller's prefix returns whole records.
    const line = `${now} ${"ERROR".padEnd(5)} ${component}: ${message.replace(/\r?\n/g, "\\n")}\n`
    const logFile = join(root.path, "daily", `${now.split("T")[0]}.log`)
    const appended = (writeChains.get(logFile) ?? Promise.resolve())
        .then(() => ensureLogFileDir(dirname(logFile)))
        .then(() => appendRecreatingFolder(logFile, line))
    writeChains.set(logFile, appended.catch(() => {}))
    return appended
}

/**
 * Drain all pending per-file write chains. Exported for tests and used by the
 * best-effort exit drain. Resolves once every currently-queued append settles.
 */
export async function flushLogs(): Promise<void> {
    await Promise.allSettled([...writeChains.values()])
}

/**
 * Test-only: clear module-scope logging state so the per-session start-date
 * cache (and the chain/dir maps) cannot leak across tests. Not used in
 * production. Does NOT touch the one-time beforeExit registration.
 */
export function __resetSessionLogState(): void {
    sessionStartDates.clear()
    writeChains.clear()
    ensuredLogDirs.clear()
    writeFailureReported = false
    snapshotCollisionReported = false
}

// Best-effort flush on natural process exit (DD-2 / R5). `beforeExit` does NOT
// fire on process.exit(), fatal errors, or signals — those residual cases may
// drop queued writes. We deliberately do NOT install SIGINT/SIGTERM handlers:
// a plugin must not hijack the host's signal lifecycle.
function registerExitDrain(): void {
    if (exitDrainRegistered) return
    exitDrainRegistered = true
    process.on("beforeExit", () => {
        void flushLogs()
    })
}

export class Logger {
    /** Null when this process's log root is unavailable (CP-ctx-072 D3): nothing is written. */
    private logDir: string | null
    private sessionId?: string
    private startDate?: string
    private exitDrain: boolean
    public enabled: boolean
    public snapshotMode: "off" | "management" | "all"

    constructor(
        enabled: boolean,
        snapshotMode: "off" | "management" | "all" = enabled ? "all" : "off",
        exitDrain = true,
    ) {
        // CP-ctx-072 D2: the process's one root, resolved once and never thrown, so a
        // silent `new Logger(false)` cannot fail and every logger shares one folder.
        const root = currentLogRoot()
        this.logDir = root.available ? root.path : null
        this.enabled = enabled && this.logDir !== null
        this.snapshotMode = this.logDir === null ? "off" : snapshotMode
        this.exitDrain = exitDrain
    }

    /**
     * Derive a session-scoped logger (DD-1). The returned logger carries the
     * sessionId and the session's start-date. The start-date is captured ONCE per
     * sessionId (module-scope cache) and reused by every subsequent forSession for
     * that session — the runtime re-creates this wrapper each step, so a fresh
     * `new Date()` here would re-bucket the session at UTC midnight (the MED bug).
     * Returns a `Logger` — preserving the type means the existing `logger: Logger`
     * call sites accept it with no change.
     */
    forSession(sessionId: string): Logger {
        let startDate = sessionStartDates.get(sessionId)
        if (startDate === undefined) {
            startDate = new Date().toISOString().split("T")[0]
            sessionStartDates.set(sessionId, startDate)
        }
        // Do not run the constructor again: every scoped logger keeps the base
        // logger's root, including an unavailable one (CP-ctx-072 D3).
        const scoped = Object.create(Logger.prototype) as Logger
        scoped.enabled = this.enabled
        scoped.snapshotMode = this.snapshotMode
        scoped.logDir = this.logDir
        scoped.sessionId = sessionId
        scoped.startDate = startDate
        scoped.exitDrain = this.exitDrain
        return scoped
    }

    /**
     * Resolve the daily-log file path. Session-scoped loggers (DD-1/C1) write to
     * `daily/<startDate>/<startDate>_<sessId>.log`, bucketed by the session START
     * date (captured in forSession, not recomputed per write — a midnight-crossing
     * session stays in its start-date file). The base (unscoped) instance keeps the
     * legacy flat `daily/<date>.log` — forward-only migration (DD-4): existing flat
     * logs remain as historical artifacts.
     */
    private getLogFilePath(logDir: string): string {
        const dailyDir = join(logDir, "daily")
        if (this.sessionId && this.startDate) {
            return join(dailyDir, this.startDate, `${this.startDate}_${this.sessionId}.log`)
        }
        return join(dailyDir, `${new Date().toISOString().split("T")[0]}.log`)
    }

    private formatData(data?: any): string {
        if (!data) return ""

        const parts: string[] = []
        for (const [key, value] of Object.entries(data)) {
            if (value === undefined || value === null) continue

            // Format arrays compactly
            if (Array.isArray(value)) {
                if (value.length === 0) continue
                parts.push(
                    `${key}=[${value.slice(0, 3).join(",")}${value.length > 3 ? `...+${value.length - 3}` : ""}]`,
                )
            } else if (typeof value === "object") {
                const str = JSON.stringify(value)
                if (str.length < 50) {
                    parts.push(`${key}=${str}`)
                }
            } else {
                parts.push(`${key}=${value}`)
            }
        }
        return parts.join(" ")
    }

    private getCallerFile(skipFrames: number = 3): string {
        const originalPrepareStackTrace = Error.prepareStackTrace
        try {
            const err = new Error()
            Error.prepareStackTrace = (_, stack) => stack
            const stack = err.stack as unknown as NodeJS.CallSite[]
            Error.prepareStackTrace = originalPrepareStackTrace

            // Skip specified number of frames to get to actual caller
            for (let i = skipFrames; i < stack.length; i++) {
                const filename = stack[i]?.getFileName()
                if (filename && !filename.includes("/logger.")) {
                    // Extract just the filename without path and extension
                    const match = filename.match(/([^/\\]+)\.[tj]s$/)
                    return match ? match[1] : filename
                }
            }
            return "unknown"
        } catch {
            return "unknown"
        }
    }

    private write(level: string, component: string, message: string, data?: any): void {
        if (!this.enabled || this.logDir === null) return

        // Compose the line synchronously so its timestamp reflects when the log
        // was issued (not when the queued append eventually flushes).
        const timestamp = new Date().toISOString()
        const dataStr = this.formatData(data)
        const logLine = `${timestamp} ${level.padEnd(5)} ${component}: ${message}${dataStr ? " | " + dataStr : ""}\n`

        const logFile = this.getLogFilePath(this.logDir)
        const logFileDir = dirname(logFile)

        if (this.exitDrain) registerExitDrain()

        // Serialize appends per file (DD-2 / R4): chain on the previous write so
        // lines cannot interleave, drop, or have their prefixes overwritten. The
        // `.catch` keeps the chain alive (one failed append doesn't break the
        // file's chain) and surfaces the failure once instead of swallowing it.
        const prev = writeChains.get(logFile) ?? Promise.resolve()
        const next = prev
            .then(() => ensureLogFileDir(logFileDir))
            .then(() => appendRecreatingFolder(logFile, logLine))
            .catch(reportLogWriteFailure)
        writeChains.set(logFile, next)
    }

    info(message: string, data?: any): void {
        const component = this.getCallerFile(2)
        void this.write("INFO", component, message, data)
    }

    debug(message: string, data?: any): void {
        const component = this.getCallerFile(2)
        void this.write("DEBUG", component, message, data)
    }

    warn(message: string, data?: any): void {
        const component = this.getCallerFile(2)
        void this.write("WARN", component, message, data)
    }

    error(message: string, data?: any): void {
        const component = this.getCallerFile(2)
        void this.write("ERROR", component, message, data)
    }

    /**
     * Strips unnecessary metadata from messages for cleaner debug logs.
     *
     * Removed:
     * - All message IDs (id, sessionID, messageID, parentID)
     * - summary, path, cost, model, agent, mode, finish, providerID, modelID
     * - step-start and step-finish parts entirely
     * - snapshot fields
     * - ignored text parts
     *
     * Kept:
     * - role, time (created only), tokens (input, output, reasoning, cache)
     * - text, reasoning, tool parts with content
     * - tool calls with: tool, callID, input, output
     */
    private minimizeForDebug(messages: any[]): any[] {
        return messages.map((msg) => {
            const minimized: any = {
                role: msg.info?.role,
            }

            if (msg.info?.time?.created) {
                minimized.time = msg.info.time.created
            }

            if (msg.info?.tokens) {
                minimized.tokens = {
                    input: msg.info.tokens.input,
                    output: msg.info.tokens.output,
                    reasoning: msg.info.tokens.reasoning,
                    cache: msg.info.tokens.cache,
                }
            }

            if (msg.parts) {
                minimized.parts = msg.parts
                    .map((part: any) => {
                        if (part.type === "step-start" || part.type === "step-finish") {
                            return null
                        }

                        if (part.type === "text") {
                            if (part.ignored) return null
                            return { type: "text", text: part.text }
                        }

                        if (part.type === "reasoning") {
                            return {
                                type: "reasoning",
                                text: part.text,
                            }
                        }

                        if (part.type === "tool") {
                            const toolPart: any = {
                                type: "tool",
                                tool: part.tool,
                                callID: part.callID,
                            }

                            if (part.state?.status) {
                                toolPart.status = part.state.status
                            }
                            if (part.state?.input) {
                                toolPart.input = part.state.input
                            }
                            if (part.state?.output) {
                                toolPart.output = part.state.output
                            }
                            if (part.state?.error) {
                                toolPart.error = part.state.error
                            }

                            return toolPart
                        }

                        return null
                    })
                    .filter(Boolean)
            }

            return minimized
        })
    }

    async saveContext(sessionId: string, messages: any[]) {
        return this.saveSnapshot(sessionId, () => JSON.stringify(this.minimizeForDebug(messages), null, 2))
    }

    /** C-21: the final canonical request, observed only at prepared. No v1 minimizer or earlier/fallback
     * presentation is a substitute for this value. CP-ctx-081: written as a header-format record whose content
     * fields are exact and whose other fields are redacted (`host/v2/snapshot-record.ts`); not
     * `JSON.stringify(request)`.
     *
     * Cost fix D3: serialized one macrotask after this call, as compact JSON. Core runs prepared
     * inside its bounded wait before transport, so in-hook serialization delayed every request (A4:
     * 19.5 ms per request at 20K rows, pretty-printed). The macrotask alone does not keep it out of
     * that wait while the hook still awaits its own work, so the prepared hook calls this only once
     * that work has settled (request-driver.ts, the `prepared` wrapper). Deferral records the same
     * value because Core's final request is a `LLMRequest.update` value that transport encodes
     * without writing; that is an ownership contract, not a deep freeze (Core d053
     * `session/model-request.ts`; http hooks see the encoded web request, not this object). The
     * caller must not await the returned promise on the hook path; it settles when the snapshot is
     * published or its failure reported. */
    savePreparedRequest(sessionId: string, request: unknown, capture: SnapshotCapture): Promise<void> {
        if (this.snapshotMode === "off" || this.logDir === null) return Promise.resolve()
        return new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
            // CP-ctx-081: the header-format record, with the request as an allowlist projection (no credential-
            // bearing value is written). Published under the name `prepared` allocated and logged.
            let serialized: string
            try {
                serialized = encodeSnapshot(capture, request)
            } catch (error) {
                reportLogWriteFailure(error)
                return
            }
            return this.saveSnapshot(sessionId, () => serialized, capture.names)
        })
    }

    private async saveSnapshot(sessionId: string, data: () => string | undefined, preallocated?: SnapshotPublicationNames) {
        if (this.snapshotMode === "off" || this.logDir === null) return

        try {
            const contextDir = join(this.logDir, "context", sessionId)
            if (!existsSync(contextDir)) {
                await mkdir(contextDir, { recursive: true, mode: 0o700 })
            }

            const names = preallocated ?? createSnapshotPublicationNames()
            const partPath = join(contextDir, names.partName)
            const finalPath = join(contextDir, names.finalName)
            const handle = await openPartRecreatingFolder(contextDir, partPath)

            try {
                await handle.writeFile(data() as string)
            } finally {
                // D-17: no final name may exist until the producer's write handle
                // is closed. A close failure leaves only the non-selectable part.
                await handle.close()
            }

            try {
                await link(partPath, finalPath)
            } catch (error) {
                if (isErrorCode(error, "EEXIST")) {
                    await unlink(partPath)
                    reportSnapshotCollision(names.finalName)
                    return
                }
                // A non-collision publication failure retains the closed `.part`.
                throw error
            }

            // The producer owns this unlink. The sweeper never deletes `.part` files.
            await unlink(partPath)
        } catch (error) {
            // LOW (scope-adjacent): surface snapshot write failures rather than
            // swallowing them — the same anti-pattern C2 removed from the daily path.
            reportLogWriteFailure(error)
        }
    }
}
