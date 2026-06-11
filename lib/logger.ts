import { writeFile, mkdir } from "fs/promises"
import { join, dirname } from "path"
import { existsSync } from "fs"
import { homedir } from "os"

export class Logger {
    private logDir: string
    private sessionId?: string
    private startDate?: string
    public enabled: boolean

    constructor(enabled: boolean) {
        this.enabled = enabled
        const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
        this.logDir = join(configHome, "opencode", "logs", "icm")
    }

    /**
     * Derive a session-scoped logger (DD-1). The returned logger carries the
     * sessionId and a start-date captured ONCE here, so a session that crosses
     * midnight stays in its start-date file. Returns a `Logger` — preserving the
     * type means the existing `logger: Logger` call sites accept it with no change.
     */
    forSession(sessionId: string): Logger {
        const scoped = new Logger(this.enabled)
        scoped.logDir = this.logDir
        scoped.sessionId = sessionId
        scoped.startDate = new Date().toISOString().split("T")[0]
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
    private getLogFilePath(): string {
        const dailyDir = join(this.logDir, "daily")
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

    private async write(level: string, component: string, message: string, data?: any) {
        if (!this.enabled) return

        try {
            const timestamp = new Date().toISOString()
            const dataStr = this.formatData(data)

            const logLine = `${timestamp} ${level.padEnd(5)} ${component}: ${message}${dataStr ? " | " + dataStr : ""}\n`

            const logFile = this.getLogFilePath()
            const logFileDir = dirname(logFile)
            if (!existsSync(logFileDir)) {
                await mkdir(logFileDir, { recursive: true })
            }

            await writeFile(logFile, logLine, { flag: "a" })
        } catch (error) {}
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
     * - All IDs (id, sessionID, messageID, parentID, callID on parts)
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
        if (!this.enabled) return

        try {
            const contextDir = join(this.logDir, "context", sessionId)
            if (!existsSync(contextDir)) {
                await mkdir(contextDir, { recursive: true })
            }

            const minimized = this.minimizeForDebug(messages)
            const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
            const contextFile = join(contextDir, `${timestamp}.json`)
            await writeFile(contextFile, JSON.stringify(minimized, null, 2))
        } catch (error) {}
    }
}
