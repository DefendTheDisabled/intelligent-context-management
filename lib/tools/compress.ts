import { tool } from "@opencode-ai/plugin"
import type { CompressToolArgs, BoundaryReference } from "./compress-utils"
import type { PruneToolContext } from "./types"
import type { WithParts } from "../state"
import { ensureSessionInitialized } from "../state"
import { saveSessionState } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { loadPrompt } from "../prompts"
import { countTokens, estimateTokensBatch, getCurrentParams } from "../strategies/utils"
import { formatTokenCount } from "../messages/inject"
import { getDisplayCeiling } from "../shared-utils"
import { sendCompressNotification } from "../ui/notification"
import { assignMessageRefs } from "../message-ids"
import {
    addCompressedBlockHeader,
    allocateBlockId,
    buildSearchContext,
    fetchSessionMessages,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveRange,
    upsertCompressedSummary,
    validateCompressArgs,
    validateSummaryPlaceholders,
} from "./compress-utils"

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

export function createCompressTool(ctx: PruneToolContext): ReturnType<typeof tool> {
    return tool({
        description: COMPRESS_TOOL_DESCRIPTION,
        args: {
            topic: tool.schema
                .string()
                .describe("Short label (3-5 words) for display - e.g., 'Auth System Exploration'"),
            content: tool.schema
                .object({
                    startId: tool.schema
                        .string()
                        .describe(
                            "Message or block ID marking the start of range (e.g., msg0003 or b1)",
                        ),
                    endId: tool.schema
                        .string()
                        .describe(
                            "Message or block ID marking the end of range (e.g., msg0015 or b2)",
                        ),
                    summary: tool.schema
                        .string()
                        .describe("Complete technical summary replacing all content in range"),
                })
                .describe("Compression details: ID boundaries and replacement summary"),
            preserve: tool.schema
                .array(tool.schema.string())
                .optional()
                .describe(
                    "Compound refs of tool outputs to preserve within the range — these survive alongside the summary",
                ),
        },
        async execute(args, toolCtx) {
            const { client } = ctx
            const sessionId = toolCtx.sessionID
            // Session-scoped logger (DD-1/R1): tool-execution logs land in this
            // session's per-session daily file.
            const logger = ctx.logger.forSession(sessionId)
            const state = ctx.getState(sessionId)

            // Phase-based tool gating: management tools only during management phase
            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error("Invalid ICM tool use; respect phase boundaries.")
            }

            // Assume failure until successful processing proves otherwise
            // (mirrors prune-shared.ts pattern)
            state.lastManagementSucceeded = false

            await toolCtx.ask({
                permission: "compress",
                patterns: ["*"],
                always: ["*"],
                metadata: {},
            })

            // 1. Parse + validate args
            const compressArgs = args as CompressToolArgs
            validateCompressArgs(compressArgs)

            // 2. Fetch raw messages
            const rawMessages = await fetchSessionMessages(client, sessionId)

            await ensureSessionInitialized(state, sessionId, logger, rawMessages)

            // 3. Assign message refs (ensures refs are current)
            assignMessageRefs(state, rawMessages)

            // 4. Build search context
            const searchContext = buildSearchContext(state, rawMessages)

            // 5. Resolve boundary IDs
            const { startReference, endReference } = resolveBoundaryIds(
                searchContext,
                state,
                compressArgs.content.startId,
                compressArgs.content.endId,
            )

            // 6. Resolve range
            const range = resolveRange(searchContext, startReference, endReference)

            // 7. ICM: Filter protected tool messages from range
            // Separate from the global protectedTools (which guards distill/prune/sweep),
            // this list is specific to compress's range-based operations. Default: ["task"]
            // to protect irreplaceable subagent returns. Set to [] in config to revert
            // to upstream DCP behavior (compress everything in range).
            const protectedTools = ctx.config.tools.compress.protectedTools
            const protectedToolIds = new Set<string>()
            const manageableToolIds: string[] = []

            // Resolve preserve refs to callIDs (§5.5 — survive alongside summary)
            const preserveCallIds = new Set<string>()
            const preserveRefs: string[] | undefined = (args as any).preserve
            if (preserveRefs && preserveRefs.length > 0) {
                const rangeToolIdSet = new Set(range.toolIds)
                for (const ref of preserveRefs) {
                    const callId = state.manageableIdMap.get(ref)
                    if (!callId || !rangeToolIdSet.has(callId)) {
                        throw new Error(
                            `Compress failed: preserve ref ${ref} not found in range. No changes applied. Verify the compound ref exists within the specified range boundaries.`,
                        )
                    }
                    preserveCallIds.add(callId)
                }
            }

            for (const toolCallId of range.toolIds) {
                const toolName = getToolNameFromMessages(
                    rawMessages,
                    startReference.rawIndex,
                    endReference.rawIndex,
                    toolCallId,
                )
                // Protection check with promotion override (§5.5)
                if (
                    toolName &&
                    protectedTools.includes(toolName) &&
                    !state.allPromoted &&
                    !state.promotedCallIds.has(toolCallId)
                ) {
                    protectedToolIds.add(toolCallId)
                } else if (preserveCallIds.has(toolCallId)) {
                    // Preserve parameter — these survive alongside the summary
                    protectedToolIds.add(toolCallId)
                } else {
                    manageableToolIds.push(toolCallId)
                }
            }

            if (protectedToolIds.size > 0) {
                logger.info(
                    `Compress: preserved ${protectedToolIds.size} protected/preserved tool(s) within range`,
                )
            }

            // Filter message IDs: only prune messages where ALL tool parts are
            // unprotected (or the message has no tool parts). Messages containing
            // any protected tool part must be preserved to keep that content in context.
            const manageableMessageIds: string[] = []
            for (const msgId of range.messageIds) {
                const msg = rawMessages.find((m) => m.info.id === msgId)
                if (!msg) {
                    manageableMessageIds.push(msgId)
                    continue
                }
                // Protected user messages: skip user-role messages from compression
                if (ctx.config.protectedUserMessages && msg.info.role === "user") {
                    continue
                }
                const parts = Array.isArray(msg.parts) ? msg.parts : []
                const hasProtectedPart = parts.some(
                    (part) =>
                        part.type === "tool" && part.callID && protectedToolIds.has(part.callID),
                )
                if (!hasProtectedPart) {
                    manageableMessageIds.push(msgId)
                }
            }

            // 8. Resolve anchor message ID
            const anchorMessageId = resolveAnchorMessageId(range.startReference)

            // 9-10. Parse and validate block placeholders from summary
            const parsedPlaceholders = parseBlockPlaceholders(compressArgs.content.summary)
            validateSummaryPlaceholders(
                parsedPlaceholders,
                range.requiredBlockIds,
                range.startReference,
                range.endReference,
                searchContext.summaryByBlockId,
            )

            // 11. Inject block placeholders
            const injected = injectBlockPlaceholders(
                compressArgs.content.summary,
                parsedPlaceholders,
                searchContext.summaryByBlockId,
                range.startReference,
                range.endReference,
            )

            // 12. Allocate block ID
            const blockId = allocateBlockId(state.compressSummaries)

            // 13. Build final summary with header
            const storedSummary = addCompressedBlockHeader(blockId, injected.expandedSummary)

            // 14. Upsert compressed summary
            state.compressSummaries = upsertCompressedSummary(
                state.compressSummaries,
                blockId,
                anchorMessageId,
                storedSummary,
                injected.consumedBlockIds,
            )

            // 15. Apply message/tool ID tracking to prune state (Set-based)
            // Filter out IDs already pruned by previous operations (avoid double-counting tokens).
            // Adding already-present IDs to a Set is idempotent, so we still add all to state.prune.
            const newToolIds = manageableToolIds.filter((id) => !state.prune.toolIds.has(id))
            const newMessageIds = manageableMessageIds.filter(
                (id) => !state.prune.messageIds.has(id),
            )

            for (const id of manageableToolIds) {
                state.prune.toolIds.add(id)
            }
            for (const id of manageableMessageIds) {
                state.prune.messageIds.add(id)
            }

            // Estimate tokens only for NEW (not previously pruned) content.
            // Collect text AND reasoning content from new message IDs,
            // plus tool tokens from new tool IDs.
            const newContents: string[] = []
            let thinkingPartCount = 0
            for (const msgId of newMessageIds) {
                const msg = rawMessages.find((m) => m.info.id === msgId)
                if (!msg) continue
                const parts = Array.isArray(msg.parts) ? msg.parts : []
                for (const part of parts) {
                    if (
                        (part.type === "text" || part.type === "reasoning") &&
                        typeof part.text === "string"
                    ) {
                        newContents.push(part.text)
                    }
                    if (part.type === "reasoning") thinkingPartCount++
                }
            }
            // Estimate tool tokens for newly-pruned tools only
            for (const msg of rawMessages) {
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
            // Structural overhead: API counts message wrappers, tool IDs, and
            // content block markers that aren't included in text content.
            // Constants are empirically derived from Anthropic API token accounting.
            const MSG_OVERHEAD = 15 // per message: role, content array, JSON syntax
            const TOOL_OVERHEAD = 65 // per tool cycle: tool_use + tool_result wrappers, base64 IDs
            const THINKING_OVERHEAD = 12 // per thinking block: content block wrapper
            const structuralOverhead =
                newMessageIds.length * MSG_OVERHEAD +
                newToolIds.length * TOOL_OVERHEAD +
                thinkingPartCount * THINKING_OVERHEAD
            const estimatedCompressedTokens = estimateTokensBatch(newContents) + structuralOverhead

            state.stats.pruneTokenCounter += estimatedCompressedTokens

            // Construct raw-index result objects for notification
            const rawStartResult = {
                messageId: getBoundaryMessageId(startReference),
                messageIndex: startReference.rawIndex,
            }
            const rawEndResult = {
                messageId: getBoundaryMessageId(endReference),
                messageIndex: endReference.rawIndex,
            }

            const currentParams = getCurrentParams(state, rawMessages, logger)
            await sendCompressNotification(
                client,
                logger,
                ctx.config,
                state,
                sessionId,
                manageableToolIds,
                manageableMessageIds,
                compressArgs.topic,
                injected.expandedSummary,
                rawStartResult,
                rawEndResult,
                rawMessages.length,
                currentParams,
            )

            state.stats.totalPruneTokens += state.stats.pruneTokenCounter
            state.stats.pruneTokenCounter = 0
            state.contextAwareness.lastManagementTimestamp = Date.now()
            state.lastManagementSucceeded = true
            state.turnHadSuccessfulManagement = true
            state.phaseHadManagementTool = true // H6: track for §3.6 cycle count
            logger.debug("compress: turnHadSuccessfulManagement set", {
                lastUserMessageId: state.lastUserMessageId,
            })

            // 19. Return result
            const messagesCompressed = endReference.rawIndex - startReference.rawIndex + 1
            let compressResult = `Compressed ${messagesCompressed} messages (${manageableToolIds.length} tool calls) into summary. The content will be replaced with your summary.`
            if (protectedToolIds.size > 0) {
                compressResult += ` ${protectedToolIds.size} protected tool output(s) preserved within range.`
            }

            // 16-17. ICM: Post-operation utilization feedback + turn-lag writeback
            const lastTokens = state.contextAwareness.lastTokenCount
            const contextLimit = state.modelContextLimit
            if (lastTokens !== null && contextLimit && contextLimit > 0) {
                // Net savings = removed tokens - summary replacement tokens.
                // The summary replaces the compressed messages, so its tokens
                // must be added back to the remaining estimate.
                const summaryTokens = countTokens(storedSummary)
                const approxNewTokens = Math.max(
                    0,
                    lastTokens - estimatedCompressedTokens + summaryTokens,
                )
                // Display ceiling (limit.input || contextLimit) — must match updateContextUsage so the
                // post-management % does not flip denominators vs a clean step (CP-ICM-displaypct-input-ceiling).
                const approxNewPct = Math.round((approxNewTokens / getDisplayCeiling(state)) * 100)
                const prevPct = state.contextAwareness.lastUsagePct ?? 0
                // Estimate remaining before compaction after this operation
                const usable = state.contextAwareness.usableCapacity ?? contextLimit
                const approxRemaining = Math.max(0, usable - approxNewTokens)
                compressResult += `\n\nContext: ~${approxNewPct}% (~${formatTokenCount(approxRemaining)} before compaction) — was ~${prevPct}%`

                // Arm the sticky post-management baseline (CP-ICM-sticky-baseline-accounting):
                // sets lastTokenCount/lastUsagePct (preserving the immediate post-op estimate)
                // AND records the management-step assistant as the provenance anchor. Uses
                // rawMessages (the fetched live array in this scope), NOT the transform param.
                armPostManagementBaseline(state, rawMessages, approxNewTokens, approxNewPct)
            }

            // Persist AFTER arming (HIGH-1 atomicity, §2.6): one direct save snapshots both
            // the compress decision and the baseline.
            saveSessionState(state, logger).catch((err) =>
                logger.error("Failed to persist state", { error: err.message }),
            )

            return compressResult
        },
    })
}

function getBoundaryMessageId(reference: BoundaryReference): string {
    if (reference.kind === "message") {
        if (!reference.messageId) {
            throw new Error("Failed to map boundary matches back to raw messages")
        }
        return reference.messageId
    }

    if (!reference.anchorMessageId) {
        throw new Error("Failed to map boundary matches back to raw messages")
    }
    return reference.anchorMessageId
}
