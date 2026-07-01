import { tool } from "@opencode-ai/plugin"
import type { CompressToolArgs, BoundaryReference } from "./compress-utils"
import type { ManageToolContext } from "./types"
import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import { ensureSessionInitialized } from "../state"
import { saveSessionState } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { loadPrompt } from "../prompts"
import { countTokens, estimateTokensBatch, extractToolContent, getCurrentParams } from "../token-utils"
import { formatTokenCount } from "../messages/inject"
import { getDisplayCeiling, getEffectiveInputBoundary, isMessageCompacted } from "../shared-utils"
import { sendCompressNotification } from "../ui/notification"
import { assignMessageRefs } from "../message-ids"
import { applyManagement } from "../messages/apply-management"
import { Logger } from "../logger"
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

export function createCompressTool(ctx: ManageToolContext): ReturnType<typeof tool> {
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

            // Filter message IDs: only remove messages where ALL tool parts are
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

            // Empty-removal-set guard (§1.3.5 / DD-4): if every item in range is
            // protected/preserved, compress would only inject a summary → net GROWTH.
            // ICM preserves at message-level granularity (a message with a protected `task`
            // part is excluded entirely), so a tight delegation-stretch range is genuinely
            // all-protected. Error with actionable feedback rather than silently growing.
            if (manageableMessageIds.length === 0 && manageableToolIds.length === 0) {
                throw new Error(
                    "Nothing to compress in range — all content is protected or preserved. No changes applied. Choose a range containing manageable (non-protected) messages/tools.",
                )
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

            // === Compress post-op estimate: single-pass subset delta (anchored on lastTokens) ===
            // This block runs BEFORE the state mutations (upsertCompressedSummary below, state.manage
            // adds further down). All reads therefore precede mutation: consumed (bN) summaries are
            // still present to count (HIGH-1), and the removed-message clone reflects pre-this-compress
            // state. `lastTokens` is the last real API count — ICM's true current size — so only the
            // removed-message delta is estimated (the dominant unchanged context lives in lastTokens).
            const lastTokens = state.contextAwareness.lastTokenCount
            const newSummaryTokens = countTokens(storedSummary)
            const estimate = computeLiveRemoved(
                state,
                ctx.config,
                rawMessages,
                manageableMessageIds,
                injected.consumedBlockIds,
            )
            const liveRemoved = estimate === null ? null : estimate.liveRemoved
            if (estimate === null) {
                // Degradation rung (DD-5): clone/transform failure ⇒ skip the corrected estimate +
                // baseline THIS op. Do NOT fall back to the old buggy subset sum; the next genuine
                // reading self-corrects.
                logger.warn("compress estimate skipped (clone/transform failed)")
            } else {
                logger.debug("compress estimate", {
                    liveRemoved: estimate.liveRemoved,
                    consumedSummaryTokens: estimate.consumedSummaryTokens,
                    newSummaryTokens,
                    lastTokens,
                    // Observability for the all-standalone corner (audit N6): when removedMessages=0
                    // but manageableTools>0, the estimate intentionally omits the standalone
                    // output→stub reduction (§1.10) → liveRemoved≈consumedSummaryTokens and the
                    // post-op may show slight growth. Safe direction (overstates fullness), self-
                    // corrects on the next genuine reading; surfaced here for §9 live validation.
                    removedMessages: manageableMessageIds.length,
                    manageableTools: manageableToolIds.length,
                })
            }

            // 14. Upsert compressed summary
            state.compressSummaries = upsertCompressedSummary(
                state.compressSummaries,
                blockId,
                anchorMessageId,
                storedSummary,
                injected.consumedBlockIds,
            )

            // 15. Apply message/tool ID tracking to manage state (Set-based).
            // Adding already-present IDs to a Set is idempotent. The estimate (computeLiveRemoved,
            // above) already valued the live reduction via the real transform on a clone, so no
            // de-dup id-filter is needed here — the transform reflects prior ops' stubs/removals.
            for (const id of manageableToolIds) {
                state.manage.toolIds.add(id)
            }
            for (const id of manageableMessageIds) {
                state.manage.messageIds.add(id)
            }

            // Lifetime "tokens saved" total (clamped): a cumulative savings total should not tick
            // negative on a growth op (summary > removed). The signed post-op estimate below still
            // surfaces growth (HIGH-4). Skipped on the degradation rung (liveRemoved === null).
            if (liveRemoved !== null) {
                state.stats.manageTokenCounter += computeLifetimeCredit(liveRemoved, newSummaryTokens)
            }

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
                newSummaryTokens,
                protectedToolIds.size,
                liveRemoved,
                currentParams,
            )

            state.stats.totalManageTokens += state.stats.manageTokenCounter
            state.stats.manageTokenCounter = 0
            state.contextAwareness.lastManagementTimestamp = Date.now()
            state.lastManagementSucceeded = true
            state.turnHadSuccessfulManagement = true
            state.phaseHadManagementTool = true // H6: track for §3.6 cycle count
            logger.debug("compress: turnHadSuccessfulManagement set", {
                lastUserMessageId: state.lastUserMessageId,
            })

            // 19. Return result. Report the ACTUAL removal counts (§1.3.5), not the span:
            // messagesCompressed was endIndex−startIndex+1 (the whole range), which overstates
            // what was removed when the range contains protected/preserved/user messages.
            const messagesCompressed = manageableMessageIds.length
            let compressResult = `Compressed ${messagesCompressed} messages (${manageableToolIds.length} tool calls) into summary. The content will be replaced with your summary.`
            if (protectedToolIds.size > 0) {
                compressResult += ` ${protectedToolIds.size} tool output(s) preserved within range.`
            }

            // 16-17. ICM: Post-operation utilization feedback + turn-lag writeback.
            // `lastTokens` was captured above (single capture block). Gated on liveRemoved !== null
            // so the degradation rung skips the estimate + baseline entirely (next reading self-corrects).
            const contextLimit = state.modelContextLimit
            if (liveRemoved !== null && lastTokens !== null && contextLimit && contextLimit > 0) {
                // Signed: when the new summary exceeds what it replaced, liveRemoved − newSummaryTokens
                // < 0 ⇒ approxNewTokens > lastTokens (growth shown — HIGH-4). The max(0,…) floor guards
                // only impossible over-removal (the removed-message delta ≤ the conversation).
                const approxNewTokens = computeApproxNewTokens(lastTokens, liveRemoved, newSummaryTokens)
                // Display ceiling (limit.input || contextLimit) — must match updateContextUsage so the
                // post-management % does not flip denominators vs a clean step (CP-ICM-displaypct-input-ceiling).
                const approxNewPct = Math.round((approxNewTokens / getDisplayCeiling(state)) * 100)
                const prevPct = state.contextAwareness.lastUsagePct ?? 0
                // Estimate remaining before the effective input boundary after this operation.
                const boundary = getEffectiveInputBoundary(state, ctx.config) ?? contextLimit
                const approxRemaining = Math.max(0, boundary - approxNewTokens)
                compressResult += `\n\nContext: ~${approxNewPct}% (~${formatTokenCount(approxRemaining)} before model input limit) — was ~${prevPct}%`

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

// === Compress estimate helpers (§1.3.2) ===
// Structural overhead: the API counts per-message/tool/thinking envelope (role markers, tool_use
// + tool_result wrappers, content-block framing) not present in the text content. Added so the
// removed-message delta is dimensionally consistent with the API-anchored lastTokens. Constants
// are empirically derived from Anthropic API token accounting (unchanged from the prior estimate).
const MSG_OVERHEAD = 15 // per message: role, content array, JSON syntax
const TOOL_OVERHEAD = 65 // per tool cycle: tool_use + tool_result wrappers, base64 IDs
const THINKING_OVERHEAD = 12 // per thinking block: content block wrapper

/**
 * Sum the live token size of the removed messages at their CURRENT representation. `messages`
 * is the post-applyManagement() clone; only ids in `removedIds` are counted — any synthetic summary that
 * filterCompressedRanges injected into the clone has a different id and is skipped. Compacted /
 * already-removed messages contribute 0 (already gone). Content + per-view structural overhead
 * (DD-6) keeps the sum dimensionally consistent with lastTokens.
 */
export function sumRemovedMessages(
    state: SessionState,
    removedIds: Set<string>,
    messages: WithParts[],
): number {
    const contents: string[] = []
    let msgCount = 0
    let toolCount = 0
    let thinkingCount = 0
    for (const msg of messages) {
        if (!removedIds.has(msg.info.id) || isMessageCompacted(state, msg)) continue
        msgCount++
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            const p = part as any
            if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
                contents.push(p.text)
                if (p.type === "reasoning") thinkingCount++
            } else if (p.type === "tool") {
                contents.push(...extractToolContent(p))
                toolCount++
            }
        }
    }
    return (
        estimateTokensBatch(contents) +
        msgCount * MSG_OVERHEAD +
        toolCount * TOOL_OVERHEAD +
        thinkingCount * THINKING_OVERHEAD
    )
}

/**
 * Compute the compress operation's live token reduction (§1.3.2). MUST be called BEFORE the
 * caller mutates state.compressSummaries (upsertCompressedSummary) and state.manage, so:
 *   (1) consumed (bN) summaries are still present to count (HIGH-1), and
 *       (2) the removed-message clone runs through applyManagement() with PRE-this-compress state — applying
 *       only prior ops' stubs / distill replacements / edit-write removals, never this op's own
 *       (the removed messages are freed at their full current weight by the wholesale removal).
 * RAM-only and transient: clones just the removed messages, runs the real transform on the clone
 * (logger disabled so the estimate pass emits nothing — MED-a), discards it. Returns null on any
 * clone/transform failure (degradation rung DD-5: caller skips the estimate + baseline this op).
 */
export function computeLiveRemoved(
    state: SessionState,
    config: PluginConfig,
    rawMessages: WithParts[],
    manageableMessageIds: string[],
    consumedBlockIds: number[],
): { liveRemoved: number; consumedSummaryTokens: number } | null {
    try {
        const removedIds = new Set(manageableMessageIds)
        // (1) Consumed prior compressed summaries (HIGH-1) — read NOW, before the caller's
        //     upsertCompressedSummary drops them from state.compressSummaries.
        const consumedSummaryTokens = state.compressSummaries
            .filter((s) => consumedBlockIds.includes(s.blockId))
            .reduce((n, s) => n + countTokens(s.summary), 0)
        // (2) Removed messages at CURRENT representation: clone just those messages and run the
        //     real applyManagement() once with a disabled logger (no log pollution of the session daily file).
        const onlyRemoved = rawMessages.filter((mm) => removedIds.has(mm.info.id))
        let removedCopy: WithParts[]
        try {
            removedCopy = structuredClone(onlyRemoved)
        } catch {
            // Fallback: JSON round-trip (drops functions/undefined — fine for token counting).
            removedCopy = JSON.parse(JSON.stringify(onlyRemoved))
        }
        applyManagement(state, new Logger(false), config, removedCopy)
        const liveRemoved = sumRemovedMessages(state, removedIds, removedCopy) + consumedSummaryTokens
        return { liveRemoved, consumedSummaryTokens }
    } catch {
        return null
    }
}

/**
 * Post-op live estimate (signed): when the new summary exceeds what it replaced,
 * liveRemoved − newSummaryTokens < 0 ⇒ result > lastTokens (growth shown — HIGH-4). The max(0,…)
 * floor guards only impossible over-removal (the removed-message delta ≤ the conversation).
 */
export function computeApproxNewTokens(
    lastTokens: number,
    liveRemoved: number,
    newSummaryTokens: number,
): number {
    return Math.max(0, lastTokens - liveRemoved + newSummaryTokens)
}

/**
 * Lifetime "tokens saved" credit (clamped): a cumulative savings total should never tick negative
 * on a growth op. (The post-op estimate stays signed so growth is still surfaced.)
 */
export function computeLifetimeCredit(liveRemoved: number, newSummaryTokens: number): number {
    return Math.max(0, liveRemoved - newSummaryTokens)
}
