import { randomUUID } from "crypto"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"
import type { SessionState, ToolCallBoundary, WithParts } from "./state"
import { handleInitManagement } from "./commands/init-management"
import { handlePromote } from "./commands/promote"
import { handleQueueClear } from "./commands/queue-clear"
import { handleReset } from "./commands/reset"
import { handleContextStatus } from "./commands/context-status"
import { handleEnumerate } from "./commands/enumerate"
import { handleLogSweep } from "./commands/log-sweep"
import { createMaintenanceReporter, type MaintenanceReporter } from "./log-maintenance/reporting"
import { ICM_CLI_COMMANDS, type CommandResult } from "./commands/types"
import { resolveInvokerBoundary } from "./state/invoker-boundary"
import { runLocalMutation } from "./state/mutation-lane"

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
    activation?: import("./host/v2/activation").Activation
    /** Optional v1 diagnostic override; native source fencing belongs to `native`. */
    missingInvokerMessage?: string
    runSession?: <T>(sessionID: string, work: () => Promise<T>) => Promise<T>
    client: any
    sessions?: Map<string, SessionState>
    /** Native activation supplies its lifecycle slot, raw reader and Core author proof.
     * Omission retains the v1 fence, save queue and dispatch semantics unchanged. */
    native?: {
        getState(sessionID: string): SessionState | undefined
        capture(sessionID: string, state: SessionState): IcmNativeCommandInvocation
        readMessages(sessionID: string, check?: () => void): Promise<WithParts[]>
        authorize(payload: IpcPayload, invocation?: IcmNativeCommandInvocation): Promise<IcmNativeCommandAuthority>
    }
    config: PluginConfig
    logger: Logger
    maintenanceReporter?: MaintenanceReporter
}

export interface IpcPayload {
    command: string
    args: string[]
    sessionId: string
    /** CP-038 §2.6 QF-2 — the Bash tool-call ID that invoked the CLI, when the host supplied one. */
    invokerCallId?: string
    messageID?: string
    shellSource?: "tool" | "session"
}

export interface IcmNativeCommandInvocation {
    readonly check: () => void
    authorize(payload: IpcPayload): Promise<IcmNativeCommandAuthority>
}

export interface IcmNativeCommandAuthority {
    invoker?: ToolCallBoundary
    readonly check: () => void
    /** Synchronous installation handoff, distinct from later lifetime-only reply checks. */
    beforeInstall(): import("./commands/types").CommandInstallation | void
    persistCandidate(
        command: "init-management" | "reset",
        candidate: ReturnType<typeof import("./state/persistence").snapshotPersistedSessionState>,
    ): Promise<boolean>
}

/**
 * CP-038 §2.6 QF-2 — the commands that change ICM authority and therefore carry an invoker
 * boundary. `context-status` is deliberately absent: it is a pure read whose §5.1 gating is
 * "none", available even before activation, so fencing it would convert a read that cannot
 * move state into one more thing that can fail.
 */
const AUTHORITY_COMMANDS: ReadonlySet<string> = new Set([
    "init-management",
    "promote",
    "reset",
    "queue-clear",
])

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
        payload.args.every((arg) => typeof arg === "string") &&
        (payload.invokerCallId === undefined || typeof payload.invokerCallId === "string") &&
        (payload.messageID === undefined || typeof payload.messageID === "string") &&
        (payload.shellSource === undefined ||
            payload.shellSource === "tool" ||
            payload.shellSource === "session")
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
    // Native Context exposes no public host-log sink. Leave the channel absent so
    // log-sweep's existing guard refuses; never manufacture a dead v1 app.log client.
    const reporter =
        options.maintenanceReporter ??
        (options.native ? undefined : createMaintenanceReporter(client))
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
                    return reject("Unknown ICM CLI command.")
                }

                // CP-ctx-071 - `log-sweep` is process-level log maintenance. It needs neither this
                // session's runtime state nor its transcript, so it is dispatched here, after
                // authentication and payload validation and BEFORE the session lookup and the
                // `client.session.messages` fetch below: that fetch grows with the conversation and
                // would otherwise spend the CLI's 5-second budget before a sweep could start. It is
                // outside `AUTHORITY_COMMANDS`, the fence and the lane (it changes no ICM authority
                // or session state), acts only on this process's own resolved log root, and takes no
                // path. Every other command keeps its path below unchanged.
                if (payload.command === "log-sweep") {
                    const result = await handleLogSweep({
                        config,
                        logger,
                        args: payload.args,
                        channel: reporter?.channel,
                        reportingFailure: reporter?.failure,
                        activation: options.activation,
                    })
                    return jsonResponse(result, result.success ? 200 : 400)
                }

                const sessionCommand = async (): Promise<Response> => {
                    const state = options.native
                        ? options.native.getState(payload.sessionId)
                        : sessions?.get(payload.sessionId)
                    if (!state) {
                        return reject("ICM has no runtime state for this session.")
                    }

                    // Upgrade to the session-scoped logger now that sessionId is
                    // validated (DD-1/R1): handler dispatch AND any post-validation
                    // catch both log to this session's per-session daily file.
                    slog = logger.forSession(payload.sessionId)

                    const isAuthorityCommand = AUTHORITY_COMMANDS.has(payload.command)
                    // Capture A synchronously, before either raw-history or invoker-proof I/O.
                    // The local mutation lane does not serialize owner/lifecycle replacement.
                    const nativeInvocation = isAuthorityCommand
                        ? options.native?.capture(payload.sessionId, state)
                        : undefined
                    const messagesResponse = options.native
                        ? isAuthorityCommand
                            ? await options.native.readMessages(payload.sessionId, nativeInvocation!.check)
                            : []
                        : await client.session.messages({
                              path: { id: payload.sessionId },
                          })
                    nativeInvocation?.check()
                    const messages = (messagesResponse.data || messagesResponse) as WithParts[]

                    // === CP-038 §2.6 QF-2 / §3.7 — the invoker-boundary fence ===
                    //
                    // An authority-changing command must prove the Bash tool call that invoked
                    // it still exists in raw storage BEFORE anything mutates. The proof is the
                    // callID ICM handed this shell through `shell.env`, resolved against the
                    // messages just fetched.
                    //
                    // Fail-closed is the specified disposition, and the cost of getting the
                    // direction wrong is asymmetric: an unfenced grant survives cleanup that
                    // removed the command authorizing it, leaving authority nobody asked for
                    // and QF-4 no boundary to reconcile against. A refused command changes
                    // nothing and says so.
                    //
                    // The two refusal causes are reported separately on purpose. "No callID at
                    // all" means the host never delivered one — a build/integration fact that
                    // would otherwise present as every ICM CLI authority command mysteriously
                    // failing; "unresolvable" means a boundary that was there and is not. §3.7
                    // makes the live env→CLI→IPC→raw-storage match a build-time gate, and these
                    // two messages are what that gate reads.
                    // Retained beyond the fence for `init-management`: §4.12's `InitControlRecord`
                    // stores exactly this boundary, so QF-4 can later ask whether the command
                    // that consumed the epoch's opportunity still exists. Resolving it a second
                    // time inside the handler would risk the two answers disagreeing.
                    let invokerBoundary: ToolCallBoundary | null = null
                    let nativeAuthority: IcmNativeCommandAuthority | undefined
                    if (isAuthorityCommand && options.native) {
                        nativeAuthority = await options.native.authorize(payload, nativeInvocation)
                        nativeInvocation!.check()
                        invokerBoundary = nativeAuthority.invoker ?? null
                    } else if (isAuthorityCommand) {
                        if (!payload.invokerCallId) {
                            slog.warn("ICM CLI authority command refused — no invoker call ID", {
                                command: payload.command,
                            })
                            return reject(
                                options.missingInvokerMessage ??
                                    "ICM could not authorize this command: no invoking shell tool-call ID was received.",
                            )
                        }
                        const boundary = resolveInvokerBoundary(messages, payload.invokerCallId)
                        if (!boundary) {
                            slog.warn(
                                "ICM CLI authority command refused — invoker boundary unresolved",
                                {
                                    command: payload.command,
                                    invokerCallId: payload.invokerCallId,
                                },
                            )
                            return reject(
                                "ICM could not authorize this command: the invoking shell tool call could not be resolved in this session.",
                            )
                        }
                        // F-5's observability lesson applied to this fence: a resolution that
                        // NEVER succeeds in production is indistinguishable from one that always
                        // does unless the success is observable. Every fixture supplies a
                        // resolvable boundary, so only a field reading separates the two worlds.
                        invokerBoundary = boundary
                        slog.debug("Invoker boundary resolved", {
                            command: payload.command,
                            messageId: boundary.messageId,
                            partId: boundary.partId,
                            callId: boundary.callId,
                        })
                    }

                    const dispatch = async (): Promise<CommandResult> => {
                        nativeInvocation?.check()
                        if (payload.command === "init-management") {
                            return await handleInitManagement({
                                client,
                                state,
                                config,
                                logger: slog,
                                sessionId: payload.sessionId,
                                messages,
                                // §4.12: non-null here by the fence above, which refuses the
                                // command outright when it cannot be resolved.
                                invoker: invokerBoundary ?? undefined,
                                ...(nativeAuthority
                                    ? {
                                          check: nativeAuthority.beforeInstall,
                                          persistCandidate: (candidate) =>
                                              nativeAuthority!.persistCandidate(
                                                  "init-management",
                                                  candidate,
                                              ),
                                      }
                                    : {}),
                            })
                        }
                        if (payload.command === "promote") {
                            return await handlePromote({
                                client,
                                state,
                                config,
                                logger: slog,
                                sessionId: payload.sessionId,
                                messages,
                                args: payload.args,
                            })
                        }
                        if (payload.command === "reset") {
                            return await handleReset({
                                client,
                                state,
                                config,
                                logger: slog,
                                sessionId: payload.sessionId,
                                messages,
                                // CP-ctx-065 §6: the fenced invoking call carries reset's method.
                                invoker: invokerBoundary ?? undefined,
                                ...(nativeAuthority
                                    ? {
                                          check: nativeAuthority.beforeInstall,
                                          persistCandidate: (candidate) =>
                                              nativeAuthority!.persistCandidate("reset", candidate),
                                      }
                                    : {}),
                            })
                        }
                        if (payload.command === "queue-clear") {
                            return handleQueueClear(state, payload.args, slog, messages, config)
                        }
                        if (payload.command === "context-status") {
                            return handleContextStatus({ state, config })
                        }
                        // CP-ctx-047 §7 item 7 — deliberately OUTSIDE `AUTHORITY_COMMANDS` above, so
                        // `:306-308` already dispatches it outside the mutation lane. It changes no
                        // ICM authority, and "adding a new authority barrier without need would
                        // convert a diagnostic read into one more thing that can fail" (§4.4). It
                        // takes neither `client` nor `messages`: composition rides
                        // `state.observationSpine`, position rides `state.presentationCoordinate`,
                        // and grants and queue are both already on `state`.
                        if (payload.command === "enumerate") {
                            return handleEnumerate({
                                state,
                                config,
                                logger: slog,
                                args: payload.args,
                            })
                        }
                        return { success: false, message: "Unknown ICM CLI command." }
                    }

                    // CP-038 §2.14 / §4.12 — authority mutations run in the session's exclusive
                    // critical section (1f). Before this, `execute-management` was the lane's
                    // ONLY caller, so DD-61's discriminating interleaving — one assistant message
                    // carrying `execute-management` AND `Bash("icm-cmd promote …")` — was closed
                    // in `tests/mutation-lane.test.ts` only because the fixture voluntarily
                    // wrapped its promote, i.e. supplied a discipline production did not have.
                    // It is now the production path's.
                    //
                    // `runLocalMutation` (ML-2), not `runDurableMutation`: QF-3 makes promotion
                    // grants, reset/all-promoted grants and queue-clear state PROCESS-LOCAL, so
                    // there is no sidecar candidate to persist first. QF-3's own words — "this
                    // does not mean those mutations bypass serialization: they use the local
                    // lane; only their sidecar persistence is omitted."
                    //
                    // `init-management` is here too, and its inclusion is deliberate beyond the
                    // three the scope note named. It persists (`saveSessionState` after the
                    // transition), so it is a mutator by any reading, and `bind.ts`'s F-8
                    // justification rests on "every mutator routes through the lane" — a premise
                    // that would still have been false with init outside. Today it cannot in
                    // fact collide with a bind, because it refuses when `managementPhaseActive`
                    // is true and `execute-management` requires that flag; but that is an
                    // EMERGENT guarantee resting on two unrelated checks agreeing, which is the
                    // class of unstated premise this wave has repeatedly had to go back and fix.
                    // One lane call makes it structural.
                    //
                    // What init does NOT get here is §4.12's candidate-first durability: its
                    // `InitControlRecord` persist-before-live-swap, and the record itself, are
                    // the control-durability increment's (§15 step 7). Its ordering remains
                    // install-then-persist-with-re-arm, unchanged by 1f. Stated so the lane call
                    // is not misread as having delivered ML-3 for this path.
                    //
                    // `context-status` is excluded because it mutates nothing; taking the lane
                    // for a read would let an in-flight mutation block a status the agent is
                    // entitled to at any time (§5.1 gating: "none").
                    const result = isAuthorityCommand
                        ? await runLocalMutation(payload.sessionId, dispatch)
                        : await dispatch()

                    nativeInvocation?.check()
                    return jsonResponse(result, result.success ? 200 : 400)
                }
                return options.runSession
                    ? await options.runSession(payload.sessionId, sessionCommand)
                    : await sessionCommand()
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
