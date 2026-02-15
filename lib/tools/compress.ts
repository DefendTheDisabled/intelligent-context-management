import { tool } from "@opencode-ai/plugin"
import type { WithParts, CompressSummary } from "../state"
import type { PruneToolContext } from "./types"
import { ensureSessionInitialized } from "../state"
import { saveSessionState } from "../state/persistence"
import { loadPrompt } from "../prompts"
import { estimateTokensBatch, getCurrentParams } from "../strategies/utils"
import { formatTokenCount } from "../messages/inject"
import {
    findStringInMessages,
    collectToolIdsInRange,
    collectMessageIdsInRange,
} from "./utils"
import { sendCompressNotification } from "../ui/notification"
// Fix 1: search transformed (pruned) view of messages so boundaries match what agent sees
import { prune as applyPruneTransforms } from "../messages/prune"

/**
 * Finds the tool name for a given callID within a message range.
 * Used to check whether a tool in a compress range is protected.
 */
function getToolNameFromMessages(
    messages: WithParts[],
    startIndex: number,
    endIndex: number,
    callID: string,
): string | null {
    for (let i = startIndex; i <= endIndex; i++) {
        const parts = Array.isArray(messages[i].parts) ? messages[i].parts : []
        for (const part of parts) {
            if (part.type === "tool" && part.callID === callID) {
                return part.tool ?? null
            }
        }
    }
    return null
}

const COMPRESS_TOOL_DESCRIPTION = loadPrompt("compress-tool-spec")

// Fix 3: store compress summary prefix at creation time (no longer prepended in prune.ts)
const COMPRESS_SUMMARY_PREFIX = "[Compressed conversation block]\n\n"

export function createCompressTool(ctx: PruneToolContext): ReturnType<typeof tool> {
    return tool({
        description: COMPRESS_TOOL_DESCRIPTION,
        args: {
            topic: tool.schema
                .string()
                .describe("Short label (3-5 words) for display - e.g., 'Auth System Exploration'"),
            content: tool.schema
                .object({
                    startString: tool.schema
                        .string()
                        .describe("Unique text from conversation marking the beginning of range"),
                    endString: tool.schema
                        .string()
                        .describe("Unique text marking the end of range"),
                    summary: tool.schema
                        .string()
                        .describe("Complete technical summary replacing all content in range"),
                })
                .describe("The compression details: boundaries and replacement summary"),
        },
        async execute(args, toolCtx) {
            const { client, state, logger } = ctx
            const sessionId = toolCtx.sessionID

            await toolCtx.ask({
                permission: "compress",
                patterns: ["*"],
                always: ["*"],
                metadata: {},
            })

            const { topic, content } = args
            const { startString, endString, summary } = content || {}

            if (!topic || typeof topic !== "string") {
                throw new Error("topic is required and must be a non-empty string")
            }
            if (!startString || typeof startString !== "string") {
                throw new Error("content.startString is required and must be a non-empty string")
            }
            if (!endString || typeof endString !== "string") {
                throw new Error("content.endString is required and must be a non-empty string")
            }
            if (!summary || typeof summary !== "string") {
                throw new Error("content.summary is required and must be a non-empty string")
            }

            logger.info("Compress tool invoked")
            // logger.info(
            //     JSON.stringify({
            //         startString: startString?.substring(0, 50) + "...",
            //         endString: endString?.substring(0, 50) + "...",
            //         topic: topic,
            //         summaryLength: summary?.length,
            //     }),
            // )

            const messagesResponse = await client.session.messages({
                path: { id: sessionId },
            })
            const messages: WithParts[] = messagesResponse.data || messagesResponse

            await ensureSessionInitialized(client, state, sessionId, logger, messages)

            // Fix 1: Search the transformed (pruned) view of messages.
            // The agent sees the transformed view (with pruned outputs replaced, compress
            // summaries injected), so boundary strings must be found in that same view.
            const transformedMessages = structuredClone(messages) as WithParts[]
            applyPruneTransforms(state, logger, ctx.config, transformedMessages)

            const startResult = findStringInMessages(
                transformedMessages,
                startString,
                logger,
                "startString",
            )
            const endResult = findStringInMessages(
                transformedMessages,
                endString,
                logger,
                "endString",
            )

            // Fix 1: Map transformed message indices back to raw message indices.
            // The transformed view may have different indices due to removed/injected messages.
            let rawStartIndex = messages.findIndex((m) => m.info.id === startResult.messageId)
            let rawEndIndex = messages.findIndex((m) => m.info.id === endResult.messageId)

            // Fix 1: Fallback for synthetic compress summary messages.
            // If a boundary was found in an injected summary text that doesn't exist
            // in raw messages, resolve back to the summary's anchor message.
            if (rawStartIndex === -1) {
                const s = state.compressSummaries.find((s) => s.summary.includes(startString))
                if (s) {
                    rawStartIndex = messages.findIndex((m) => m.info.id === s.anchorMessageId)
                }
            }
            if (rawEndIndex === -1) {
                const s = state.compressSummaries.find((s) => s.summary.includes(endString))
                if (s) {
                    rawEndIndex = messages.findIndex((m) => m.info.id === s.anchorMessageId)
                }
            }

            if (rawStartIndex === -1 || rawEndIndex === -1) {
                throw new Error(`Failed to map boundary matches back to raw messages`)
            }

            if (rawStartIndex > rawEndIndex) {
                throw new Error(
                    `startString appears after endString in the conversation. Start must come before end.`,
                )
            }

            // All subsequent operations use raw indices against raw messages
            const containedToolIds = collectToolIdsInRange(
                messages,
                rawStartIndex,
                rawEndIndex,
            )

            const containedMessageIds = collectMessageIdsInRange(
                messages,
                rawStartIndex,
                rawEndIndex,
            )

            // Filter out compress-protected tools from range.
            // Separate from the global protectedTools (which guards distill/prune/sweep),
            // this list is specific to compress's range-based operations. Default: ["task"]
            // to protect irreplaceable subagent returns. Set to [] in config to revert
            // to upstream DCP behavior (compress everything in range).
            const protectedTools = ctx.config.tools.compress.protectedTools
            const protectedToolIds = new Set<string>()
            const prunableToolIds: string[] = []

            for (const toolCallId of containedToolIds) {
                const toolName = getToolNameFromMessages(
                    messages,
                    rawStartIndex,
                    rawEndIndex,
                    toolCallId,
                )
                if (toolName && protectedTools.includes(toolName)) {
                    protectedToolIds.add(toolCallId)
                } else {
                    prunableToolIds.push(toolCallId)
                }
            }

            if (protectedToolIds.size > 0) {
                logger.info(
                    `Compress: preserved ${protectedToolIds.size} protected tool(s) within range`,
                )
            }

            // Filter message IDs: only prune messages where ALL tool parts are
            // unprotected (or the message has no tool parts). Messages containing
            // any protected tool part must be preserved to keep that content in context.
            const prunableMessageIds: string[] = []
            for (const msgId of containedMessageIds) {
                const msg = messages.find((m) => m.info.id === msgId)
                if (!msg) {
                    prunableMessageIds.push(msgId)
                    continue
                }
                const parts = Array.isArray(msg.parts) ? msg.parts : []
                const hasProtectedPart = parts.some(
                    (part) =>
                        part.type === "tool" &&
                        part.callID &&
                        protectedToolIds.has(part.callID),
                )
                if (!hasProtectedPart) {
                    prunableMessageIds.push(msgId)
                }
            }

            // Fix 8: Filter out IDs already pruned by previous operations (avoid double-counting tokens).
            // Adding already-present IDs to a Set is idempotent, so we still add all to state.prune.
            const newToolIds = prunableToolIds.filter((id) => !state.prune.toolIds.has(id))
            const newMessageIds = prunableMessageIds.filter((id) => !state.prune.messageIds.has(id))

            for (const id of prunableToolIds) {
                state.prune.toolIds.add(id)
            }
            for (const id of prunableMessageIds) {
                state.prune.messageIds.add(id)
            }

            // Remove any existing summaries whose anchors are now inside this range
            // This prevents duplicate injections when a larger compress subsumes a smaller one.
            // Uses prunableMessageIds — only summaries anchored to actually-pruned messages
            // should be removed. Summaries anchored to preserved (protected) messages stay.
            const removedSummaries = state.compressSummaries.filter((s) =>
                prunableMessageIds.includes(s.anchorMessageId),
            )
            if (removedSummaries.length > 0) {
                state.compressSummaries = state.compressSummaries.filter(
                    (s) => !prunableMessageIds.includes(s.anchorMessageId),
                )
            }

            // Fix 3: Store prefix at creation time so prune.ts doesn't need to prepend it
            const compressSummary: CompressSummary = {
                anchorMessageId: startResult.messageId,
                summary: COMPRESS_SUMMARY_PREFIX + summary,
            }
            state.compressSummaries.push(compressSummary)

            // Fix 8: Estimate tokens only for NEW (not previously pruned) content.
            // Collect text content from new message IDs and estimate tool tokens from new tool IDs.
            const newContents: string[] = []
            for (const msgId of newMessageIds) {
                const msg = messages.find((m) => m.info.id === msgId)
                if (!msg) continue
                const parts = Array.isArray(msg.parts) ? msg.parts : []
                for (const part of parts) {
                    if (part.type === "text" && typeof part.text === "string") {
                        newContents.push(part.text)
                    }
                }
            }
            // Estimate tool tokens for newly-pruned tools only
            for (const msg of messages) {
                const parts = Array.isArray(msg.parts) ? msg.parts : []
                for (const part of parts) {
                    if (part.type === "tool" && part.callID && newToolIds.includes(part.callID)) {
                        const toolState = part.state as any
                        if (toolState?.input) {
                            newContents.push(
                                typeof toolState.input === "string"
                                    ? toolState.input
                                    : JSON.stringify(toolState.input),
                            )
                        }
                        if (toolState?.status === "completed" && toolState?.output) {
                            newContents.push(
                                typeof toolState.output === "string"
                                    ? toolState.output
                                    : JSON.stringify(toolState.output),
                            )
                        } else if (toolState?.status === "error" && toolState?.error) {
                            newContents.push(
                                typeof toolState.error === "string"
                                    ? toolState.error
                                    : JSON.stringify(toolState.error),
                            )
                        }
                    }
                }
            }
            const estimatedCompressedTokens = estimateTokensBatch(newContents)

            state.stats.pruneTokenCounter += estimatedCompressedTokens

            // Construct raw-index result objects for notification
            const rawStartResult = { messageId: startResult.messageId, messageIndex: rawStartIndex }
            const rawEndResult = { messageId: endResult.messageId, messageIndex: rawEndIndex }

            const currentParams = getCurrentParams(state, messages, logger)
            await sendCompressNotification(
                client,
                logger,
                ctx.config,
                state,
                sessionId,
                prunableToolIds,
                prunableMessageIds,
                topic,
                summary,
                rawStartResult,
                rawEndResult,
                messages.length,
                currentParams,
            )

            state.stats.totalPruneTokens += state.stats.pruneTokenCounter
            state.stats.pruneTokenCounter = 0
            state.nudgeCounter = 0

            // logger.info("Compress range created", {
            //     startMessageId: startResult.messageId,
            //     endMessageId: endResult.messageId,
            //     toolIdsRemoved: containedToolIds.length,
            //     messagesInRange: containedMessageIds.length,
            //     estimatedTokens: estimatedCompressedTokens,
            // })

            saveSessionState(state, logger).catch((err) =>
                logger.error("Failed to persist state", { error: err.message }),
            )

            const messagesCompressed = rawEndIndex - rawStartIndex + 1
            let compressResult = `Compressed ${messagesCompressed} messages (${prunableToolIds.length} tool calls) into summary. The content will be replaced with your summary.`
            if (protectedToolIds.size > 0) {
                compressResult += ` ${protectedToolIds.size} protected tool output(s) preserved within range.`
            }

            // Post-operation utilization feedback — gives agent a stopping signal
            const lastTokens = state.contextAwareness.lastTokenCount
            const contextLimit = state.modelContextLimit
            if (lastTokens !== null && contextLimit && contextLimit > 0) {
                const approxNewTokens = Math.max(0, lastTokens - estimatedCompressedTokens)
                const approxNewPct = Math.round((approxNewTokens / contextLimit) * 100)
                const prevPct = state.contextAwareness.lastUsagePct ?? 0
                // Estimate remaining before compaction after this operation
                const usable = state.contextAwareness.usableCapacity ?? contextLimit
                const approxRemaining = Math.max(0, usable - approxNewTokens)
                compressResult += `\n\nContext: ~${approxNewPct}% (~${formatTokenCount(approxRemaining)} before compaction) — was ~${prevPct}%`

                // Write estimate back to state so next injection and threshold logic use
                // compensated values instead of stale pre-management data. Authoritative
                // API-reported tokens will overwrite on the next step via updateContextUsage().
                state.contextAwareness.lastTokenCount = approxNewTokens
                state.contextAwareness.lastUsagePct = approxNewPct
            }

            return compressResult
        },
    })
}
