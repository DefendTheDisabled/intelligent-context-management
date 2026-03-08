import type { Plugin } from "@opencode-ai/plugin"
import { getConfig } from "./lib/config"
import { Logger } from "./lib/logger"
import {
    createSessionState,
    isSubAgentSession,
    ensureSessionInitialized,
} from "./lib/state"
import type { SessionState } from "./lib/state"
import { createPruneTool, createDistillTool, createCompressTool } from "./lib/strategies"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createSystemPromptHandler,
    createTextCompleteHandler,
} from "./lib/hooks"
import { configureClientAuth, isSecureMode } from "./lib/auth"

const plugin: Plugin = (async (ctx) => {
    const config = getConfig(ctx)

    if (!config.enabled) {
        return {}
    }

    const logger = new Logger(config.debug)

    // Per-session state isolation: Map<sessionID, SessionState>
    // replaces singleton state for multi-session support.
    // Primary session is always managed. Subagent sessions are managed
    // only if their agent name is in config.contextAwareness.enabledAgents.
    const sessions = new Map<string, SessionState>()
    const enabledAgents = config.contextAwareness.enabledAgents ?? []

    /**
     * State resolver for tool factories. Tools call this with the sessionID
     * from their toolCtx to get the correct per-session state.
     * Throws if session is not in the Map (should not happen — tools only
     * execute for managed sessions where the Map entry already exists).
     */
    const getState = (sessionID: string): SessionState => {
        const state = sessions.get(sessionID)
        if (!state) {
            // Defensive: create state on-the-fly if somehow missing.
            // This shouldn't happen in normal flow (chat.message creates entries),
            // but guards against edge cases like tool calls during session init.
            logger.warn("getState called for unknown session — creating state on-the-fly", {
                sessionID,
            })
            const newState = createSessionState()
            newState.sessionId = sessionID
            sessions.set(sessionID, newState)
            return newState
        }
        return state
    }

    if (isSecureMode()) {
        configureClientAuth(ctx.client)
    }

    logger.info("ICM initialized", {
        strategies: config.strategies,
        enabledAgents,
    })

    return {
        "experimental.chat.system.transform": createSystemPromptHandler(
            sessions,
            logger,
            config,
        ),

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

            // Check if session already has a Map entry
            const existing = sessions.get(sessionID)
            if (existing) {
                // Already managed — just update variant
                existing.variant = input.variant
                logger.debug("Cached variant from chat.message hook", {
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
                // Subagent session — only manage if agent is in enabledAgents
                if (!agentName || !enabledAgents.includes(agentName)) {
                    logger.debug("Skipping unmanaged subagent session", {
                        sessionID,
                        agentName: agentName ?? "(unknown)",
                        enabledAgents,
                    })
                    return
                }
                logger.info("Creating managed session for enabled subagent", {
                    sessionID,
                    agentName,
                })
            } else {
                logger.info("Creating managed session for primary agent", { sessionID })
            }

            // Create and initialize Map entry
            const state = createSessionState()
            state.sessionId = sessionID
            state.isSubAgent = isSubAgent
            state.agentName = agentName
            state.variant = input.variant
            sessions.set(sessionID, state)

            // Load persisted state (if process restarted mid-session)
            await ensureSessionInitialized(state, sessionID, logger)
        },

        "experimental.text.complete": createTextCompleteHandler(),

        "command.execute.before": createCommandExecuteHandler(
            ctx.client,
            sessions,
            logger,
            config,
            ctx.directory,
        ),

        tool: {
            ...(config.tools.distill.permission !== "deny" && {
                distill: createDistillTool({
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
        },

        config: async (opencodeConfig: any) => {
            if (config.commands.enabled) {
                opencodeConfig.command ??= {}
                opencodeConfig.command["icm"] = {
                    template: "",
                    description: "Show available ICM commands",
                }
            }

            const toolsToAdd: string[] = []
            if (config.tools.distill.permission !== "deny") toolsToAdd.push("distill")
            if (config.tools.compress.permission !== "deny") toolsToAdd.push("compress")
            if (config.tools.prune.permission !== "deny") toolsToAdd.push("prune")

            if (toolsToAdd.length > 0) {
                const existingPrimaryTools = opencodeConfig.experimental?.primary_tools ?? []
                opencodeConfig.experimental = {
                    ...opencodeConfig.experimental,
                    primary_tools: [...existingPrimaryTools, ...toolsToAdd],
                }
                logger.info(
                    `Added ${toolsToAdd.map((t) => `'${t}'`).join(" and ")} to experimental.primary_tools via config mutation`,
                )
            }

            // C2 fix: Populate primary_tools_allow from enabledAgents.
            // This tells OpenCode to exempt listed agents from primary_tools denial,
            // allowing them to see ICM tools. Requires companion OpenCode change.
            if (enabledAgents.length > 0 && toolsToAdd.length > 0) {
                const primaryToolsAllow: Record<string, string[]> = {}
                for (const agentName of enabledAgents) {
                    primaryToolsAllow[agentName] = toolsToAdd
                }
                opencodeConfig.experimental = {
                    ...opencodeConfig.experimental,
                    primary_tools_allow: primaryToolsAllow,
                }
                logger.info("Populated primary_tools_allow for enabled agents", {
                    primaryToolsAllow,
                })
            }

            // Set tool permissions from ICM config
            const permission = opencodeConfig.permission ?? {}
            opencodeConfig.permission = {
                ...permission,
                distill: config.tools.distill.permission,
                compress: config.tools.compress.permission,
                prune: config.tools.prune.permission,
            } as typeof permission
        },
    }
}) satisfies Plugin

export default plugin
