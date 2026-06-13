import { createHash } from "node:crypto"
import { isMessageCompacted } from "../shared-utils"
import { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import type { UserMessage } from "@opencode-ai/sdk/v2"

export const COMPRESS_SUMMARY_PREFIX = "[Compressed conversation block]\n\n"

const STABLE_ID_HASH_LENGTH = 16
const ICM_MESSAGE_ID_TAG_REGEX = /<icm-id>(?:msg\d{4}|b\d+)<\/icm-id>/g

const generateStableId = (prefix: string, seed: string): string => {
    const hash = createHash("sha256").update(seed).digest("hex").slice(0, STABLE_ID_HASH_LENGTH)
    return `${prefix}_${hash}`
}

const isGeminiModel = (modelID: string): boolean => {
    const lowerModelID = modelID.toLowerCase()
    return lowerModelID.includes("gemini")
}

export const rejectsTextParts = (modelID: string): boolean => {
    const lowerModelID = modelID.toLowerCase()
    return lowerModelID.includes("claude")
}

export const createSyntheticUserMessage = (
    baseMessage: WithParts,
    content: string,
    variant?: string,
    stableSeed?: string,
): WithParts => {
    const userInfo = baseMessage.info as UserMessage
    const now = Date.now()
    const seed = stableSeed?.trim() || userInfo.id
    const messageId = generateStableId("msg_icm_summary", seed)
    const partId = generateStableId("prt_icm_summary", seed)

    return {
        info: {
            id: messageId,
            sessionID: userInfo.sessionID,
            role: "user" as const,
            agent: userInfo.agent,
            model: userInfo.model,
            time: { created: now },
            ...(variant !== undefined && { variant }),
        },
        parts: [
            {
                id: partId,
                sessionID: userInfo.sessionID,
                messageID: messageId,
                type: "text" as const,
                text: content,
            },
        ],
    }
}

export const createSyntheticTextPart = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
) => {
    const userInfo = baseMessage.info as UserMessage
    const seed = stableSeed?.trim() || userInfo.id
    const partId = generateStableId("prt_icm_text", seed)

    return {
        id: partId,
        sessionID: userInfo.sessionID,
        messageID: userInfo.id,
        type: "text" as const,
        text: content,
    }
}

export const createSyntheticToolPart = (
    baseMessage: WithParts,
    content: string,
    modelID: string,
    stableSeed?: string,
) => {
    const userInfo = baseMessage.info as UserMessage
    const now = Date.now()

    const seed = stableSeed?.trim() || userInfo.id
    const partId = generateStableId("prt_icm_tool", seed)
    const callId = generateStableId("call_icm_tool", seed)

    // Gemini requires thoughtSignature bypass to accept synthetic tool parts
    const toolPartMetadata: Record<string, unknown> = isGeminiModel(modelID)
        ? {
              google: { thoughtSignature: "skip_thought_signature_validator" },
              vertex: { thoughtSignature: "skip_thought_signature_validator" },
          }
        : {}

    return {
        id: partId,
        sessionID: userInfo.sessionID,
        messageID: userInfo.id,
        type: "tool" as const,
        callID: callId,
        tool: "context_info",
        state: {
            status: "completed" as const,
            input: {},
            output: content,
            title: "Context Info",
            metadata: toolPartMetadata,
            time: { start: now, end: now },
        },
    }
}

/**
 * Extracts a human-readable key from tool metadata for display purposes.
 */
export const extractParameterKey = (tool: string, parameters: any): string => {
    if (!parameters) return ""

    if (tool === "read" && parameters.filePath) {
        const offset = parameters.offset
        const limit = parameters.limit
        if (offset !== undefined && limit !== undefined) {
            return `${parameters.filePath} (lines ${offset}-${offset + limit})`
        }
        if (offset !== undefined) {
            return `${parameters.filePath} (lines ${offset}+)`
        }
        if (limit !== undefined) {
            return `${parameters.filePath} (lines 0-${limit})`
        }
        return parameters.filePath
    }
    if ((tool === "write" || tool === "edit" || tool === "multiedit") && parameters.filePath) {
        return parameters.filePath
    }

    if (tool === "apply_patch" && typeof parameters.patchText === "string") {
        const pathRegex = /\*\*\* (?:Add|Delete|Update) File: ([^\n\r]+)/g
        const paths: string[] = []
        let match
        while ((match = pathRegex.exec(parameters.patchText)) !== null) {
            paths.push(match[1].trim())
        }
        if (paths.length > 0) {
            const uniquePaths = [...new Set(paths)]
            const count = uniquePaths.length
            const plural = count > 1 ? "s" : ""
            if (count === 1) return uniquePaths[0]
            if (count === 2) return uniquePaths.join(", ")
            return `${count} file${plural}: ${uniquePaths[0]}, ${uniquePaths[1]}...`
        }
        return "patch"
    }

    if (tool === "list") {
        return parameters.path || "(current directory)"
    }
    if (tool === "glob") {
        if (parameters.pattern) {
            const pathInfo = parameters.path ? ` in ${parameters.path}` : ""
            return `"${parameters.pattern}"${pathInfo}`
        }
        return "(unknown pattern)"
    }
    if (tool === "grep") {
        if (parameters.pattern) {
            const pathInfo = parameters.path ? ` in ${parameters.path}` : ""
            return `"${parameters.pattern}"${pathInfo}`
        }
        return "(unknown pattern)"
    }

    if (tool === "bash") {
        if (parameters.description) return parameters.description
        if (parameters.command) {
            return parameters.command.length > 50
                ? parameters.command.substring(0, 50) + "..."
                : parameters.command
        }
    }

    if (tool === "webfetch" && parameters.url) {
        return parameters.url
    }
    if (tool === "websearch" && parameters.query) {
        return `"${parameters.query}"`
    }
    if (tool === "codesearch" && parameters.query) {
        return `"${parameters.query}"`
    }

    if (tool === "todowrite") {
        return `${parameters.todos?.length || 0} todos`
    }
    if (tool === "todoread") {
        return "read todo list"
    }

    if (tool === "task" && parameters.description) {
        return parameters.description
    }
    if (tool === "skill" && parameters.name) {
        return parameters.name
    }

    if (tool === "lsp") {
        const op = parameters.operation || "lsp"
        const path = parameters.filePath || ""
        const line = parameters.line
        const char = parameters.character
        if (path && line !== undefined && char !== undefined) {
            return `${op} ${path}:${line}:${char}`
        }
        if (path) {
            return `${op} ${path}`
        }
        return op
    }

    if (tool === "question") {
        const questions = parameters.questions
        if (Array.isArray(questions) && questions.length > 0) {
            const headers = questions
                .map((q: any) => q.header || "")
                .filter(Boolean)
                .slice(0, 3)

            const count = questions.length
            const plural = count > 1 ? "s" : ""

            if (headers.length > 0) {
                const suffix = count > 3 ? ` (+${count - 3} more)` : ""
                return `${count} question${plural}: ${headers.join(", ")}${suffix}`
            }
            return `${count} question${plural}`
        }
        return "question"
    }

    const paramStr = JSON.stringify(parameters)
    if (paramStr === "{}" || paramStr === "[]" || paramStr === "null") {
        return ""
    }
    return paramStr.substring(0, 50)
}

export function buildToolIdList(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): string[] {
    const toolIds: string[] = []
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }
    state.toolIdList = toolIds
    return toolIds
}

export const isIgnoredUserMessage = (message: WithParts): boolean => {
    const parts = Array.isArray(message.parts) ? message.parts : []
    if (parts.length === 0) {
        return true
    }

    for (const part of parts) {
        if (!(part as any).ignored) {
            return false
        }
    }

    return true
}

export const findMessageIndex = (messages: WithParts[], messageId: string): number => {
    return messages.findIndex((msg) => msg.info.id === messageId)
}

/**
 * Extract a 6-character fragment from a callID for compound ref construction.
 * Strips known provider prefixes (e.g., "toolu_" for Anthropic) before taking chars.
 * If no prefix recognized, takes last N characters.
 */
export function extractFragment(callID: string, length: number = 6): string {
    // Known provider prefixes
    const prefixes = ["toolu_", "call_"]
    for (const prefix of prefixes) {
        if (callID.startsWith(prefix)) {
            return callID.slice(prefix.length, prefix.length + length)
        }
    }
    // No prefix recognized — use last N chars
    return callID.slice(-length)
}

/**
 * Parse a compound ref into its components.
 * Format: msgNNNN-NNNNNN (message ref + hyphen + 6-8 char fragment)
 */
export function parseCompoundRef(ref: string): { messageRef: string; fragment: string } | null {
    const match = ref.match(/^(msg\d{4,5})-([a-zA-Z0-9]{6,8})$/)
    if (!match) return null
    return { messageRef: match[1], fragment: match[2] }
}

/**
 * Check if a string is a valid compound ref format.
 */
export function isCompoundRef(ref: string): boolean {
    return /^msg\d{4,5}-[a-zA-Z0-9]{6,8}$/.test(ref)
}

/**
 * Format a continuous context-depth position hint for a manageable ref (F3a,
 * CP-ICM-cache-aware-operations). Renders the item's message position in the CURRENT context as a
 * percentile — a re-processing COST signal: managing an item invalidates the byte-exact prefix
 * cache from its position to the tip, so low-% items sit in the cache-anchor region and high-%
 * items are nearly free. Message-index proxy BY DESIGN (per-output `tokenCount` is not cumulative
 * byte position). Inform-only — never gates eligibility. Returns "" when positionHints is off or
 * the position cannot be resolved (no banding, no reordering — D2).
 */
export function formatPositionHint(
    compoundRef: string,
    state: SessionState,
    messages: WithParts[],
    config: PluginConfig,
): string {
    if (!config.contextAwareness.positionHints) return ""
    const parsed = parseCompoundRef(compoundRef)
    if (!parsed) return ""
    const rawId = state.messageRefs.byRef.get(parsed.messageRef)
    if (rawId === undefined) return ""
    const idx = messages.findIndex((m) => m.info.id === rawId)
    if (idx < 0) return ""
    const denom = Math.max(1, messages.length - 1)
    return ` (pos ~${Math.round((idx / denom) * 100)}%)`
}

/**
 * Check if a string is a message-level ref (msgNNNN without fragment).
 */
export function isMessageRef(ref: string): boolean {
    return /^msg\d{4,5}$/.test(ref)
}

/**
 * Strip hallucinated ICM tags from assistant message text and tool outputs.
 *
 * Models sometimes echo injected <icm-id> tags in their own output. Without
 * stripping, the hallucinated tag persists in context and reinforces the
 * pattern on subsequent turns. Runs early in the message transform pipeline
 * to clean history before it's sent back to the API.
 */
export const stripHallucinations = (messages: WithParts[]): void => {
    for (const message of messages) {
        for (const part of message.parts) {
            if (part.type === "text" && typeof part.text === "string") {
                part.text = part.text.replace(ICM_MESSAGE_ID_TAG_REGEX, "")
            }

            if (
                part.type === "tool" &&
                part.state?.status === "completed" &&
                typeof part.state.output === "string"
            ) {
                part.state.output = part.state.output.replace(ICM_MESSAGE_ID_TAG_REGEX, "")
            }
        }
    }
}
