import { partial_ratio } from "fuzzball"
import type { WithParts } from "../state"
import type { Logger } from "../logger"
import { isIgnoredUserMessage } from "../messages/utils"

// Upstream DCP fixes 1+2+5: fuzzy matching, search transformed view, skip ignored parts/messages

export interface FuzzyConfig {
    minScore: number
    minGap: number
}

export const DEFAULT_FUZZY_CONFIG: FuzzyConfig = {
    minScore: 85,
    minGap: 15,
}

interface MatchResult {
    messageId: string
    messageIndex: number
    score: number
    matchType: "exact" | "fuzzy"
}

/**
 * Extracts all searchable text content from a message.
 * Handles all part types: text, reasoning, tool (input+output+error), compaction, subtask.
 * Skips parts marked as ignored (Fix 5: avoid searching pruned/ignored content).
 */
function extractMessageContent(msg: WithParts): string {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    let content = ""

    for (const part of parts) {
        const p = part as Record<string, unknown>
        // Fix 5: skip ignored parts
        if ((part as any).ignored) {
            continue
        }

        switch (part.type) {
            case "text":
            case "reasoning":
                if (typeof p.text === "string") {
                    content += " " + p.text
                }
                break

            case "tool": {
                const state = p.state as Record<string, unknown> | undefined
                if (!state) break

                // Include tool output (completed or error)
                if (state.status === "completed" && typeof state.output === "string") {
                    content += " " + state.output
                } else if (state.status === "error" && typeof state.error === "string") {
                    content += " " + state.error
                }

                // Include tool input
                if (state.input) {
                    content +=
                        " " +
                        (typeof state.input === "string"
                            ? state.input
                            : JSON.stringify(state.input))
                }
                break
            }

            case "compaction":
                if (typeof p.summary === "string") {
                    content += " " + p.summary
                }
                break

            case "subtask":
                if (typeof p.summary === "string") {
                    content += " " + p.summary
                }
                if (typeof p.result === "string") {
                    content += " " + p.result
                }
                break
        }
    }

    return content
}

/**
 * Finds exact substring matches across messages.
 * Fix 5: skips messages where all parts are ignored (isIgnoredUserMessage).
 */
function findExactMatches(messages: WithParts[], searchString: string): MatchResult[] {
    const matches: MatchResult[] = []

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i]
        if (isIgnoredUserMessage(msg)) {
            continue
        }
        const content = extractMessageContent(msg)
        if (content.includes(searchString)) {
            matches.push({
                messageId: msg.info.id,
                messageIndex: i,
                score: 100,
                matchType: "exact",
            })
        }
    }

    return matches
}

/**
 * Finds fuzzy substring matches across messages using fuzzball's partial_ratio.
 * Fix 5: skips messages where all parts are ignored.
 */
function findFuzzyMatches(
    messages: WithParts[],
    searchString: string,
    minScore: number,
): MatchResult[] {
    const matches: MatchResult[] = []

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i]
        if (isIgnoredUserMessage(msg)) {
            continue
        }
        const content = extractMessageContent(msg)
        const score = partial_ratio(searchString, content)
        if (score >= minScore) {
            matches.push({
                messageId: msg.info.id,
                messageIndex: i,
                score,
                matchType: "fuzzy",
            })
        }
    }

    return matches
}

/**
 * Searches messages for a string and returns the message ID where it's found.
 * Uses a multi-phase approach: exact match first, then fuzzy match with confidence gap,
 * then last-resort check of the final message.
 *
 * Upstream DCP fixes applied:
 * - Fix 1: No longer takes compressSummaries param (summaries are in transformed view)
 * - Fix 2: Fuzzy matching with configurable score/gap thresholds
 * - Fix 5: Skips ignored parts and ignored user messages
 */
export function findStringInMessages(
    messages: WithParts[],
    searchString: string,
    logger: Logger,
    stringType: "startString" | "endString",
    fuzzyConfig: FuzzyConfig = DEFAULT_FUZZY_CONFIG,
): { messageId: string; messageIndex: number } {
    // Search all messages except the last (current assistant message)
    const searchableMessages = messages.length > 1 ? messages.slice(0, -1) : messages
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined

    // Phase 1: exact match
    const exactMatches = findExactMatches(searchableMessages, searchString)

    if (exactMatches.length === 1) {
        return { messageId: exactMatches[0].messageId, messageIndex: exactMatches[0].messageIndex }
    }

    if (exactMatches.length > 1) {
        throw new Error(
            `Found multiple matches for ${stringType}. ` +
                `Provide more surrounding context to uniquely identify the intended match.`,
        )
    }

    // Phase 2: fuzzy match
    const fuzzyMatches = findFuzzyMatches(searchableMessages, searchString, fuzzyConfig.minScore)

    if (fuzzyMatches.length === 0) {
        // Last-resort: check the last message (exact only, skip if ignored)
        if (lastMessage && !isIgnoredUserMessage(lastMessage)) {
            const lastMsgContent = extractMessageContent(lastMessage)
            const lastMsgIndex = messages.length - 1
            if (lastMsgContent.includes(searchString)) {
                return {
                    messageId: lastMessage.info.id,
                    messageIndex: lastMsgIndex,
                }
            }
        }

        throw new Error(
            `${stringType} not found in conversation. ` +
                `Make sure the string exists and is spelled exactly as it appears.`,
        )
    }

    fuzzyMatches.sort((a, b) => b.score - a.score)

    const best = fuzzyMatches[0]
    const secondBest = fuzzyMatches[1]

    // Check confidence gap — best must be significantly better than second best
    if (secondBest && best.score - secondBest.score < fuzzyConfig.minGap) {
        throw new Error(
            `Found multiple matches for ${stringType}. ` +
                `Provide more unique surrounding context to disambiguate.`,
        )
    }

    logger.info(
        `Fuzzy matched ${stringType} with ${best.score}% confidence at message index ${best.messageIndex}`,
    )

    return { messageId: best.messageId, messageIndex: best.messageIndex }
}

/**
 * Collects all tool callIDs from messages between start and end indices (inclusive).
 */
export function collectToolIdsInRange(
    messages: WithParts[],
    startIndex: number,
    endIndex: number,
): string[] {
    const toolIds: string[] = []

    for (let i = startIndex; i <= endIndex; i++) {
        const msg = messages[i]
        const parts = Array.isArray(msg.parts) ? msg.parts : []

        for (const part of parts) {
            if (part.type === "tool" && part.callID) {
                if (!toolIds.includes(part.callID)) {
                    toolIds.push(part.callID)
                }
            }
        }
    }

    return toolIds
}

/**
 * Collects all message IDs from messages between start and end indices (inclusive).
 */
export function collectMessageIdsInRange(
    messages: WithParts[],
    startIndex: number,
    endIndex: number,
): string[] {
    const messageIds: string[] = []

    for (let i = startIndex; i <= endIndex; i++) {
        const msgId = messages[i].info.id
        if (!messageIds.includes(msgId)) {
            messageIds.push(msgId)
        }
    }

    return messageIds
}

/**
 * Collects all textual content (text parts, tool inputs, and tool outputs)
 * from a range of messages. Used for token estimation.
 */
export function collectContentInRange(
    messages: WithParts[],
    startIndex: number,
    endIndex: number,
): string[] {
    const contents: string[] = []
    for (let i = startIndex; i <= endIndex; i++) {
        const msg = messages[i]
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "text") {
                contents.push(part.text)
            } else if (part.type === "tool") {
                const toolState = part.state as any
                if (toolState?.input) {
                    contents.push(
                        typeof toolState.input === "string"
                            ? toolState.input
                            : JSON.stringify(toolState.input),
                    )
                }
                if (toolState?.status === "completed" && toolState?.output) {
                    contents.push(
                        typeof toolState.output === "string"
                            ? toolState.output
                            : JSON.stringify(toolState.output),
                    )
                } else if (toolState?.status === "error" && toolState?.error) {
                    contents.push(
                        typeof toolState.error === "string"
                            ? toolState.error
                            : JSON.stringify(toolState.error),
                    )
                }
            }
        }
    }
    return contents
}
