import { SessionState, WithParts } from "./state"
import { AssistantMessage, UserMessage } from "@opencode-ai/sdk/v2"
import { Logger } from "./logger"
import { countTokens as anthropicCountTokens } from "@anthropic-ai/tokenizer"
import { getLastUserMessage, isMessageCompacted } from "./shared-utils"
import {
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
} from "./messages/apply-management"

/**
 * Get current token usage from the last assistant message.
 * Returns total tokens (input + output + reasoning + cache).
 */
export function getCurrentTokenUsage(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "assistant") {
            const assistantInfo = msg.info as AssistantMessage
            if (assistantInfo.tokens?.output > 0) {
                const input = assistantInfo.tokens?.input || 0
                const output = assistantInfo.tokens?.output || 0
                const reasoning = assistantInfo.tokens?.reasoning || 0
                const cacheRead = assistantInfo.tokens?.cache?.read || 0
                const cacheWrite = assistantInfo.tokens?.cache?.write || 0
                return input + output + reasoning + cacheRead + cacheWrite
            }
        }
    }
    return 0
}

export function getCurrentParams(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): {
    providerId: string | undefined
    modelId: string | undefined
    agent: string | undefined
    variant: string | undefined
} {
    const userMsg = getLastUserMessage(messages)
    if (!userMsg) {
        logger.debug("No user message found when determining current params")
        return {
            providerId: undefined,
            modelId: undefined,
            agent: undefined,
            variant: state.variant,
        }
    }
    const userInfo = userMsg.info as UserMessage
    const agent: string = userInfo.agent
    const providerId: string | undefined = userInfo.model.providerID
    const modelId: string | undefined = userInfo.model.modelID
    const variant: string | undefined = state.variant ?? userInfo.variant

    return { providerId, modelId, agent, variant }
}

export function countTokens(text: string): number {
    if (!text) return 0
    try {
        return anthropicCountTokens(text)
    } catch {
        return Math.round(text.length / 4)
    }
}

export function estimateTokensBatch(texts: string[]): number {
    if (texts.length === 0) return 0
    return countTokens(texts.join(" "))
}

export function extractToolContent(part: any): string[] {
    const contents: string[] = []

    // Extract tool input for ALL tools (not just edit/write/question).
    // Tool inputs contribute to context tokens and must be counted
    // when estimating savings from management.
    if (part.state?.input) {
        const inputContent =
            typeof part.state.input === "string"
                ? part.state.input
                : JSON.stringify(part.state.input)
        contents.push(inputContent)
    }

    // Extract tool output or error
    if (part.state?.status === "completed" && part.state?.output) {
        const content =
            typeof part.state.output === "string"
                ? part.state.output
                : JSON.stringify(part.state.output)
        contents.push(content)
    } else if (part.state?.status === "error" && part.state?.error) {
        const content =
            typeof part.state.error === "string"
                ? part.state.error
                : JSON.stringify(part.state.error)
        contents.push(content)
    }

    return contents
}

export function countToolTokens(part: any): number {
    const contents = extractToolContent(part)
    return estimateTokensBatch(contents)
}

/**
 * Value the live token reduction a management op actually produces, per tool type
 * (CP-ICM-compress-accuracy-and-planning §1.3.6). The previous implementation summed
 * input + output + overhead for EVERY managed tool, but applyManagement() stubs OUTPUTS ONLY for normal
 * completed tools (input + wrapper survive). That over-credited the lifetime stat AND prune's
 * own post-op sticky-baseline estimate. This mirrors what applyManagement() removes:
 *   - edit / write          → whole part removed (removeManagedFullTools): input + output + envelope
 *   - normal completed tool → output stubbed (removeManagedToolOutputs): output − stub; input survives
 *   - question (completed)  → questions input replaced (removeManagedToolInputs): input delta; output survives
 *   - errored tool          → string inputs replaced (removeManagedToolErrors): input delta; error survives
 *   - already extract-distilled → management keeps the replacement (skipped): 0 (delta credited to distill)
 */
export const calculateTokensSaved = (
    state: SessionState,
    messages: WithParts[],
    managedToolIds: string[],
): number => {
    try {
        const idSet = new Set(managedToolIds)
        const stubTokens = countTokens(REMOVED_TOOL_OUTPUT_REPLACEMENT)
        const questionStubTokens = countTokens(REMOVED_QUESTION_INPUT_REPLACEMENT)
        const errorStubTokens = countTokens(REMOVED_TOOL_ERROR_INPUT_REPLACEMENT)
        // Structural overhead: API counts tool_use + tool_result wrappers, base64 IDs, and
        // content block markers not in text content. Only recovered when the whole part is removed.
        const TOOL_OVERHEAD = 65
        let saved = 0
        for (const msg of messages) {
            if (isMessageCompacted(state, msg)) {
                continue
            }
            const parts = Array.isArray(msg.parts) ? msg.parts : []
            for (const part of parts) {
                const p = part as any
                if (p.type !== "tool" || !idSet.has(p.callID)) {
                    continue
                }
                // Already extract-distilled: management keeps the replacement (removeManagedToolOutputs skips
                // it), so management frees nothing further — the original→replacement delta was
                // already credited to the distill op.
                if (state.extractDistillReplacements.has(p.callID)) {
                    continue
                }
                const status = p.state?.status
                if (p.tool === "edit" || p.tool === "write") {
                    // removeManagedFullTools removes the entire part regardless of status.
                    saved += estimateTokensBatch(extractToolContent(p)) + TOOL_OVERHEAD
                } else if (status === "error") {
                    // removeManagedToolErrors replaces every string input; output/error survives.
                    const input = p.state?.input
                    if (input && typeof input === "object") {
                        for (const key of Object.keys(input)) {
                            if (typeof input[key] === "string") {
                                saved += Math.max(0, countTokens(input[key]) - errorStubTokens)
                            }
                        }
                    }
                } else if (status === "completed" && p.tool === "question") {
                    // removeManagedToolInputs replaces input.questions; output survives.
                    const questions = p.state?.input?.questions
                    if (questions !== undefined) {
                        const originalQ =
                            typeof questions === "string"
                                ? questions
                                : JSON.stringify(questions)
                        saved += Math.max(0, countTokens(originalQ) - questionStubTokens)
                    }
                } else if (status === "completed") {
                    // Normal completed tool: removeManagedToolOutputs stubs the output; input survives.
                    const output = p.state?.output
                    if (output !== undefined && output !== null) {
                        const outStr =
                            typeof output === "string" ? output : JSON.stringify(output)
                        saved += Math.max(0, countTokens(outStr) - stubTokens)
                    }
                }
                // else (pending / running): applyManagement() removes nothing → 0
            }
        }
        return saved
    } catch (error: any) {
        return 0
    }
}
