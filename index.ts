import type { Plugin } from "@opencode-ai/plugin"
import { dirname, join, delimiter } from "path"
import { fileURLToPath } from "url"
import { getConfig } from "./lib/config"
import { Logger } from "./lib/logger"
import { createSessionState, isSubAgentSession, restoreFromPersistence } from "./lib/state"
import type { SessionState } from "./lib/state"
import { createPruneTool, createDistillTool, createCompressTool, createExecuteTool } from "./lib/tools"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createSystemPromptHandler,
    createTextCompleteHandler,
} from "./lib/hooks"
import { createSessionForkedHandler } from "./lib/fork"
import type { SessionForkInfo } from "./lib/fork"
import { createSessionDeletedHandler } from "./lib/session-delete"
import { configureClientAuth, isSecureMode } from "./lib/auth"
import { createIcmIpcServer } from "./lib/ipc-server"

type ShellEnvHook = (
    input: { cwd: string; sessionID?: string; callID?: string },
    output: { env: Record<string, string> },
) => Promise<void>

type PluginHooksWithShellEnv = Awaited<ReturnType<Plugin>> & {
    "shell.env"?: ShellEnvHook
    "experimental.session.forked"?: (input: SessionForkInfo) => Promise<void>
}

const plugin: Plugin = (async (ctx) => {
    const config = getConfig(ctx)

    if (!config.enabled) {
        return {}
    }

    const logger = new Logger(config.debug)
    const pluginDir = dirname(fileURLToPath(import.meta.url))
    const cliPath = join(pluginDir, "lib", "cli.js")
    const shimDir = join(pluginDir, "..", "bin")
    const runtimePath = process.execPath

    // Per-session state isolation: Map<sessionID, SessionState>
    // replaces singleton state for multi-session support.
    // All agents managed by default. Subagents in disabledAgents are exempt.
    const sessions = new Map<string, SessionState>()
    const disabledAgents = config.contextAwareness.disabledAgents ?? []

    /**
     * State resolver for tool factories. Tools call this with the sessionID
     * from their toolCtx to get the correct per-session state.
     * Throws if session is not in the Map — tools should only execute for
     * managed sessions where the Map entry was created by chat.message.
     * A missing entry indicates a hook ordering violation or internal bug.
     */
    const getState = (sessionID: string): SessionState => {
        const state = sessions.get(sessionID)
        if (!state) {
            logger.forSession(sessionID).error("getState called for unknown session — this indicates a bug", {
                sessionID,
                managedSessions: [...sessions.keys()],
            })
            throw new Error(
                `ICM internal error: no session state for sessionID="${sessionID}". ` +
                    `Managed sessions: [${[...sessions.keys()].join(", ")}]`,
            )
        }
        return state
    }

    if (isSecureMode()) {
        configureClientAuth(ctx.client)
    }

    const ipcServer = createIcmIpcServer({
        client: ctx.client,
        sessions,
        config,
        logger,
    })

    logger.info("ICM initialized", {
        disabledAgents,
        ipcUrl: ipcServer.url,
    })

    return {
        "experimental.chat.system.transform": createSystemPromptHandler(sessions, logger, config),

        "experimental.chat.messages.transform": createChatMessageTransformHandler(
            ctx.client,
            sessions,
            logger,
            config,
        ) as any,

        "chat.message": async (
            input: {
                sessionID: string
                agent?: string
                model?: { providerID: string; modelID: string }
                messageID?: string
                variant?: string
            },
            output: any,
        ) => {
            const sessionID = input.sessionID

            // Session-scoped logger (DD-1/R1): session-lifecycle logging lands in
            // this session's per-session daily file.
            const slog = logger.forSession(sessionID)

            // Check if session already has a Map entry
            const existing = sessions.get(sessionID)
            if (existing) {
                // Already managed — just update variant
                existing.variant = input.variant
                slog.debug("Cached variant from chat.message hook", {
                    variant: input.variant,
                    sessionID,
                })
                return
            }

            // New session — determine if it should be ICM-managed
            // Agent detection (H1): prefer output.message.agent (resolved), fallback to input.agent
            const agentName: string | undefined =
                (output?.message?.agent as string) ?? input.agent ?? undefined

            const isSubAgent = await isSubAgentSession(ctx.client, sessionID)

            if (isSubAgent) {
                // Subagent session — skip if agent is in disabledAgents (exempt)
                if (agentName && disabledAgents.includes(agentName)) {
                    slog.debug("Skipping exempt subagent session", {
                        sessionID,
                        agentName,
                        disabledAgents,
                    })
                    return
                }
                slog.info("Creating managed session for subagent", {
                    sessionID,
                    agentName: agentName ?? "(unknown)",
                })
            } else {
                slog.info("Creating managed session for primary agent", { sessionID })
            }

            // Create and initialize Map entry
            const state = createSessionState()
            state.sessionId = sessionID
            state.isSubAgent = isSubAgent
            state.agentName = agentName
            state.modelId = input.model?.modelID
            state.variant = input.variant

            // Load persisted state (if process restarted mid-session).
            // Called BEFORE sessions.set() so partial init doesn't leave
            // a deficient entry in the Map on error.
            await restoreFromPersistence(state, sessionID, slog)
            sessions.set(sessionID, state)
        },

        "experimental.text.complete": createTextCompleteHandler(),

        "experimental.session.forked": createSessionForkedHandler(ctx.client, sessions, logger),

        // CP-008 §14: clean up ICM's per-session sidecar when OpenCode deletes a session.
        // Generic bus-event hook; returns immediately for every non-"session.deleted" event.
        event: createSessionDeletedHandler(sessions, logger),

        "command.execute.before": createCommandExecuteHandler(
            ctx.client,
            sessions,
            logger,
            config,
            ctx.directory,
        ),

        "shell.env": async (
            input: { cwd: string; sessionID?: string; callID?: string },
            output: { env: Record<string, string> },
        ) => {
            if (!input.sessionID) return
            if (!sessions.has(input.sessionID)) return

            output.env.ICM_SESSION_ID = input.sessionID
            output.env.ICM_IPC_URL = ipcServer.url
            output.env.ICM_IPC_TOKEN = ipcServer.token
            output.env.ICM_RUNTIME = runtimePath
            output.env.ICM_CLI = cliPath

            const existingPath = output.env.PATH ?? process.env.PATH ?? ""
            output.env.PATH = shimDir + delimiter + existingPath
        },

        tool: {
            ...(config.tools.distill.permission !== "deny" && {
                "extract-distill": createDistillTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
            ...(config.tools.compress.permission !== "deny" && {
                compress: createCompressTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
            ...(config.tools.prune.permission !== "deny" && {
                prune: createPruneTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
            ...((config.tools.distill.permission !== "deny" ||
                config.tools.compress.permission !== "deny" ||
                config.tools.prune.permission !== "deny") && {
                "execute-management": createExecuteTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
        },

        config: async (opencodeConfig: any) => {
            // Capture OpenCode's resolved compaction reserve so computeUsableCapacity mirrors
            // isOverflow's ACTUAL reserve (CP-ICM-displaypct-input-ceiling DD-2 refinement).
            // Schema: config.compaction.reserved — number|undefined (config/config.ts:1189,
            // consumed compaction.ts:42). typeof guard at the `any` boundary; undefined stays
            // undefined so computeUsableCapacity falls back to min(COMPACTION_BUFFER, output),
            // and a configured 0 (zero reserve) is preserved via downstream `??`.
            const reserved = opencodeConfig?.compaction?.reserved
            config.compactionReserved = typeof reserved === "number" ? reserved : undefined
            const auto = opencodeConfig?.compaction?.auto
            config.compactionAuto = typeof auto === "boolean" ? auto : undefined

            if (config.commands.enabled) {
                opencodeConfig.command ??= {}
                opencodeConfig.command["icm"] = {
                    template: "",
                    description: "Show available ICM commands",
                }
            }

            // ICM tools are available to all agents. Internal agents (title gen,
            // summarizer) are filtered by H2 signature check and don't have Map entries.
            // Phase gating provides defense-in-depth for any unexpected tool calls.

            // Set tool permissions from ICM config
            const permission = opencodeConfig.permission ?? {}
            const executeEnabled =
                config.tools.distill.permission !== "deny" ||
                config.tools.compress.permission !== "deny" ||
                config.tools.prune.permission !== "deny"
            opencodeConfig.permission = {
                ...permission,
                "extract-distill": config.tools.distill.permission,
                compress: config.tools.compress.permission,
                prune: config.tools.prune.permission,
                ...(executeEnabled ? { "execute-management": "allow" } : {}),
            } as typeof permission
        },
    } satisfies PluginHooksWithShellEnv
}) satisfies Plugin

export default plugin
