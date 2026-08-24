import { randomUUID } from "crypto"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"
import type { SessionState, WithParts } from "./state"
import { handleInitManagement } from "./commands/init-management"
import { handlePromote } from "./commands/promote"
import { handleQueueClear } from "./commands/queue-clear"
import { handleReset } from "./commands/reset"
import { handleContextStatus } from "./commands/context-status"
import { ICM_CLI_COMMANDS, type CommandResult } from "./commands/types"

const MAX_PAYLOAD_BYTES = 8 * 1024
const HOSTNAME = "127.0.0.1"

interface BunServer {
    url?: URL
    port: number
    stop?: () => void
    unref?: () => void
}

interface BunRuntime {
    serve(options: {
        hostname: string
        port: number
        fetch: (request: Request) => Response | Promise<Response>
    }): BunServer
}

export interface IcmIpcServer {
    url: string
    token: string
    stop: () => void
}

export interface IcmIpcServerOptions {
    client: any
    sessions: Map<string, SessionState>
    config: PluginConfig
    logger: Logger
}

interface IpcPayload {
    command: string
    args: string[]
    sessionId: string
}

function jsonResponse(result: CommandResult, status: number): Response {
    return new Response(JSON.stringify(result), {
        status,
        headers: { "Content-Type": "application/json" },
    })
}

function reject(message: string, status = 400): Response {
    return jsonResponse({ success: false, message }, status)
}

function isValidPayload(value: unknown): value is IpcPayload {
    if (!value || typeof value !== "object") return false
    const payload = value as Partial<IpcPayload>
    return (
        typeof payload.command === "string" &&
        typeof payload.sessionId === "string" &&
        Array.isArray(payload.args) &&
        payload.args.every((arg) => typeof arg === "string")
    )
}

async function readPayload(request: Request): Promise<IpcPayload | string> {
    const contentLength = Number(request.headers.get("content-length") ?? 0)
    if (contentLength > MAX_PAYLOAD_BYTES) {
        return "Payload too large."
    }

    const text = await request.text()
    if (new TextEncoder().encode(text).byteLength > MAX_PAYLOAD_BYTES) {
        return "Payload too large."
    }

    try {
        const parsed = JSON.parse(text) as unknown
        if (!isValidPayload(parsed)) {
            return "Invalid IPC payload."
        }
        return parsed
    } catch {
        return "Invalid JSON payload."
    }
}

function getIpcUrl(server: BunServer): string {
    if (server.url) {
        return server.url.toString().replace(/\/$/, "")
    }
    return `http://${HOSTNAME}:${server.port}`
}

export function createIcmIpcServer(options: IcmIpcServerOptions): IcmIpcServer {
    const { client, sessions, config, logger } = options
    const token = randomUUID()
    const validCommands = ICM_CLI_COMMANDS as readonly string[]
    const bun = (globalThis as { Bun?: BunRuntime }).Bun

    if (!bun?.serve) {
        throw new Error("ICM IPC server requires Bun.serve at runtime.")
    }

    const server = bun.serve({
        hostname: HOSTNAME,
        port: 0,
        fetch: async (request: Request): Promise<Response> => {
            // Defaults to the base logger; upgraded to the per-session logger once
            // the payload sessionId is validated (LOW-1). A post-validation handler
            // throw is then logged to the session's file, while pre-validation
            // failures (no valid sessionId yet) correctly stay on the base logger.
            let slog = logger
            try {
                const url = new URL(request.url)
                if (request.method !== "POST" || url.pathname !== "/command") {
                    return reject("Invalid IPC endpoint.")
                }

                if (request.headers.get("authorization") !== `Bearer ${token}`) {
                    return reject("Authentication failed.", 401)
                }

                const payload = await readPayload(request)
                if (typeof payload === "string") {
                    return reject(payload)
                }

                if (!validCommands.includes(payload.command)) {
                    return reject(`Unknown ICM CLI command: ${payload.command}`)
                }

                const state = sessions.get(payload.sessionId)
                if (!state) {
                    return reject("ICM not active for this session.")
                }

                // Upgrade to the session-scoped logger now that sessionId is
                // validated (DD-1/R1): handler dispatch AND any post-validation
                // catch both log to this session's per-session daily file.
                slog = logger.forSession(payload.sessionId)

                const messagesResponse = await client.session.messages({
                    path: { id: payload.sessionId },
                })
                const messages = (messagesResponse.data || messagesResponse) as WithParts[]

        // SCOPE NOTE (CP-038 §2.14 / §4.4-4.5) — these authority-changing handlers are NOT
        // yet routed through the per-session mutation lane, and this is deliberately
        // recorded rather than left to inference.
        //
        // `execute-management` already runs inside the exclusive critical section
        // (`tools/execute.ts`), but `promote` / `queue-clear` / `reset` still mutate live
        // state directly off this path. That is precisely the interleaving reproduced in
        // `tests/mutation-lane.test.ts`: a promote landing inside another mutation's persist
        // window can be erased by a whole-object reference swap AFTER the agent was told it
        // succeeded. Today the window is narrow because those mutations are synchronous, but
        // it widens as soon as persist-before-install lands for the queue path.
        //
        // Lane-routing these handlers belongs with the `ICM_CALL_ID` invoker-boundary fence
        // (QF-2), which is the same edit to the same call sites — splitting them would touch
        // each handler twice. Until that lands, treat this dispatch as unrouted.
        let result: CommandResult
        if (payload.command === "init-management") {
                    result = await handleInitManagement({
                        client,
                        state,
                        config,
                        logger: slog,
                        sessionId: payload.sessionId,
                        messages,
                    })
                } else if (payload.command === "promote") {
                    result = await handlePromote({
                        client,
                        state,
                        config,
                        logger: slog,
                        sessionId: payload.sessionId,
                        messages,
                        args: payload.args,
                    })
                } else if (payload.command === "reset") {
                    result = await handleReset({
                        client,
                        state,
                        config,
                        logger: slog,
                        sessionId: payload.sessionId,
                        messages,
                    })
                } else if (payload.command === "queue-clear") {
                    result = handleQueueClear(state, payload.args, slog)
                } else if (payload.command === "context-status") {
                    result = handleContextStatus({ state, config })
                } else {
                    return reject(`Unknown ICM CLI command: ${payload.command}`)
                }

                return jsonResponse(result, result.success ? 200 : 400)
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                slog.error("ICM IPC command failed", { error: message })
                return reject(`ICM IPC command failed: ${message}`)
            }
        },
    })

    server.unref?.()

    const url = getIpcUrl(server)
    logger.info("ICM IPC server started", { url })

    return {
        url,
        token,
        stop: () => server.stop?.(),
    }
}
