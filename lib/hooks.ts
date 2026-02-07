import type { SessionState, WithParts } from "./state"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import { syncToolCache } from "./state/tool-cache"
import { deduplicate, supersedeWrites, purgeErrors } from "./strategies"
import { prune, insertPruneToolContext } from "./messages"
import { buildToolIdList } from "./messages/utils"
import { checkSession } from "./state"
import { renderSystemPrompt } from "./prompts"
import { handleStatsCommand } from "./commands/stats"
import { handleContextCommand } from "./commands/context"
import { handleHelpCommand } from "./commands/help"
import { handleSweepCommand } from "./commands/sweep"
import { ensureSessionInitialized } from "./state/state"

/**
 * Extract token usage from the last assistant message and update context awareness state.
 *
 * Counts all tokens the model processes:
 *   count = input + cache.read + cache.write + output + reasoning
 * against contextLimit (model.limit.context), matching the TUI display.
 *
 * For Anthropic, input/cache.read/cache.write are disjoint partitions of total input
 * (per Anthropic docs: total_input = input_tokens + cache_read + cache_creation).
 * cache.write MUST be included — excluding it causes dramatic underreporting,
 * especially with DCP active (DCP's message modifications invalidate prefix caches,
 * shifting tokens from cache.read to cache.write).
 */
function updateContextUsage(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void {
    if (!config.contextAwareness.enabled) {
        return
    }

    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) {
        return // No model limits captured yet
    }

    // Find the last assistant message with token data
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "assistant") continue

        const assistantInfo = msg.info as any
        if (assistantInfo.tokens?.input != null && assistantInfo.tokens.input > 0) {
            const inputTokens = assistantInfo.tokens.input
            const cacheRead = assistantInfo.tokens?.cache?.read ?? 0
            const cacheWrite = assistantInfo.tokens?.cache?.write ?? 0
            const outputTokens = assistantInfo.tokens?.output ?? 0
            const reasoning = assistantInfo.tokens?.reasoning ?? 0
            const count = inputTokens + cacheRead + cacheWrite + outputTokens + reasoning

            const contextLimit = state.modelContextLimit
            const pct = Math.round((count / contextLimit) * 100)

            state.contextAwareness.lastTokenCount = count
            state.contextAwareness.lastUsagePct = pct

            // Re-arm advisory when utilization drops below advisory threshold
            // (e.g., after compression or compaction)
            if (
                state.contextAwareness.advisoryShown &&
                pct < config.contextAwareness.thresholds.advisory
            ) {
                state.contextAwareness.advisoryShown = false
                logger.debug("Advisory re-armed — utilization dropped below threshold", {
                    pct,
                    threshold: config.contextAwareness.thresholds.advisory,
                })
            }

            logger.debug("Context usage updated", {
                count,
                contextLimit,
                pct,
                breakdown: { inputTokens, cacheRead, cacheWrite, outputTokens, reasoning },
            })
            return
        }
    }
}

const INTERNAL_AGENT_SIGNATURES = [
    "You are a title generator",
    "You are a helpful AI assistant tasked with summarizing conversations",
    "Summarize what was done in this conversation",
]

export function createSystemPromptHandler(
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
) {
    return async (
        input: { sessionID?: string; model: { limit: { context: number } } },
        output: { system: string[] },
    ) => {
        if (input.model?.limit?.context) {
            state.modelContextLimit = input.model.limit.context
            logger.debug("Cached model context limit", { limit: state.modelContextLimit })
        }

        if (state.isSubAgent) {
            return
        }

        const systemText = output.system.join("\n")
        if (INTERNAL_AGENT_SIGNATURES.some((sig) => systemText.includes(sig))) {
            logger.info("Skipping DCP system prompt injection for internal agent")
            return
        }

        const flags = {
            prune: config.tools.prune.permission !== "deny",
            distill: config.tools.distill.permission !== "deny",
            compress: config.tools.compress.permission !== "deny",
            contextAwareness: config.contextAwareness.enabled,
        }

        if (!flags.prune && !flags.distill && !flags.compress) {
            return
        }

        output.system.push(renderSystemPrompt(flags))
    }
}

export function createChatMessageTransformHandler(
    client: any,
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
) {
    return async (input: {}, output: { messages: WithParts[] }) => {
        await checkSession(client, state, logger, output.messages)

        if (state.isSubAgent) {
            return
        }

        updateContextUsage(state, config, logger, output.messages)
        syncToolCache(state, config, logger, output.messages)
        buildToolIdList(state, output.messages, logger)

        deduplicate(state, logger, config, output.messages)
        supersedeWrites(state, logger, config, output.messages)
        purgeErrors(state, logger, config, output.messages)

        prune(state, logger, config, output.messages)

        insertPruneToolContext(state, config, logger, output.messages)

        if (state.sessionId) {
            await logger.saveContext(state.sessionId, output.messages)
        }
    }
}

export function createCommandExecuteHandler(
    client: any,
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    workingDirectory: string,
) {
    return async (
        input: { command: string; sessionID: string; arguments: string },
        _output: { parts: any[] },
    ) => {
        if (!config.commands.enabled) {
            return
        }

        if (input.command === "dcp") {
            const messagesResponse = await client.session.messages({
                path: { id: input.sessionID },
            })
            const messages = (messagesResponse.data || messagesResponse) as WithParts[]

            await ensureSessionInitialized(client, state, input.sessionID, logger, messages)

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const subcommand = args[0]?.toLowerCase() || ""
            const _subArgs = args.slice(1)

            if (subcommand === "context") {
                await handleContextCommand({
                    client,
                    state,
                    logger,
                    sessionId: input.sessionID,
                    messages,
                })
                throw new Error("__DCP_CONTEXT_HANDLED__")
            }

            if (subcommand === "stats") {
                await handleStatsCommand({
                    client,
                    state,
                    logger,
                    sessionId: input.sessionID,
                    messages,
                })
                throw new Error("__DCP_STATS_HANDLED__")
            }

            if (subcommand === "sweep") {
                await handleSweepCommand({
                    client,
                    state,
                    config,
                    logger,
                    sessionId: input.sessionID,
                    messages,
                    args: _subArgs,
                    workingDirectory,
                })
                throw new Error("__DCP_SWEEP_HANDLED__")
            }

            await handleHelpCommand({
                client,
                state,
                logger,
                sessionId: input.sessionID,
                messages,
            })
            throw new Error("__DCP_HELP_HANDLED__")
        }
    }
}
