import type { SessionState, WithParts } from "./state"
import {
    createSyntheticTextPart,
    createSyntheticToolPart,
    isIgnoredUserMessage,
} from "./messages/utils"
import { getLastUserMessage } from "./shared-utils"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"

const MESSAGE_REF_REGEX = /^msg(\d{4})$/
const BLOCK_REF_REGEX = /^b([1-9]\d*)$/
const MESSAGE_ID_TAG_NAME = "icm-id"

const MESSAGE_REF_WIDTH = 4
const MESSAGE_REF_MIN_INDEX = 0
export const MESSAGE_REF_MAX_INDEX = 9999

export type ParsedBoundaryId =
    | {
          kind: "message"
          ref: string
          index: number
      }
    | {
          kind: "compressed-block"
          ref: string
          blockId: number
      }

export function formatMessageRef(index: number): string {
    if (
        !Number.isInteger(index) ||
        index < MESSAGE_REF_MIN_INDEX ||
        index > MESSAGE_REF_MAX_INDEX
    ) {
        throw new Error(
            `Message ID index out of bounds: ${index}. Supported range is 0-${MESSAGE_REF_MAX_INDEX}.`,
        )
    }
    return `msg${index.toString().padStart(MESSAGE_REF_WIDTH, "0")}`
}

export function formatBlockRef(blockId: number): string {
    if (!Number.isInteger(blockId) || blockId < 1) {
        throw new Error(`Invalid block ID: ${blockId}`)
    }
    return `b${blockId}`
}

export function parseMessageRef(ref: string): number | null {
    const normalized = ref.trim().toLowerCase()
    const match = normalized.match(MESSAGE_REF_REGEX)
    if (!match) {
        return null
    }
    const index = Number.parseInt(match[1], 10)
    return Number.isInteger(index) ? index : null
}

export function parseBlockRef(ref: string): number | null {
    const normalized = ref.trim().toLowerCase()
    const match = normalized.match(BLOCK_REF_REGEX)
    if (!match) {
        return null
    }
    const id = Number.parseInt(match[1], 10)
    return Number.isInteger(id) ? id : null
}

export function parseBoundaryId(id: string): ParsedBoundaryId | null {
    const normalized = id.trim().toLowerCase()
    const messageIndex = parseMessageRef(normalized)
    if (messageIndex !== null) {
        return {
            kind: "message",
            ref: formatMessageRef(messageIndex),
            index: messageIndex,
        }
    }

    const blockId = parseBlockRef(normalized)
    if (blockId !== null) {
        return {
            kind: "compressed-block",
            ref: formatBlockRef(blockId),
            blockId,
        }
    }

    return null
}

export function formatMessageIdTag(ref: string): string {
    return `\n<${MESSAGE_ID_TAG_NAME}>${ref}</${MESSAGE_ID_TAG_NAME}>`
}

export function assignMessageRefs(
    state: SessionState,
    messages: WithParts[],
): number {
    let assigned = 0

    for (const message of messages) {
        const rawMessageId = message.info.id
        if (typeof rawMessageId !== "string" || rawMessageId.length === 0) {
            continue
        }

        const existingRef = state.messageRefs.byRawId.get(rawMessageId)
        if (existingRef) {
            if (state.messageRefs.byRef.get(existingRef) !== rawMessageId) {
                state.messageRefs.byRef.set(existingRef, rawMessageId)
            }
            continue
        }

        const ref = allocateNextMessageRef(state)
        state.messageRefs.byRawId.set(rawMessageId, ref)
        state.messageRefs.byRef.set(ref, rawMessageId)
        assigned++
    }

    return assigned
}

function allocateNextMessageRef(state: SessionState): string {
    let candidate = Number.isInteger(state.messageRefs.nextRef)
        ? Math.max(MESSAGE_REF_MIN_INDEX, state.messageRefs.nextRef)
        : MESSAGE_REF_MIN_INDEX

    while (candidate <= MESSAGE_REF_MAX_INDEX) {
        const ref = formatMessageRef(candidate)
        if (!state.messageRefs.byRef.has(ref)) {
            state.messageRefs.nextRef = candidate + 1
            return ref
        }
        candidate++
    }

    throw new Error(
        `Message ID alias capacity exceeded. Cannot allocate more than ${formatMessageRef(MESSAGE_REF_MAX_INDEX)} aliases in this session.`,
    )
}

// Helper: find the last tool part in a message's parts array
function findLastToolPart(message: WithParts): any | null {
    for (let i = message.parts.length - 1; i >= 0; i--) {
        const part = message.parts[i]
        if (part.type === "tool") {
            return part
        }
    }
    return null
}

// Helper: append message ID tag to existing tool output (idempotent)
function appendMessageIdTagToToolOutput(
    part: any,
    tag: string,
): boolean {
    if (
        part.state?.status !== "completed" ||
        typeof part.state.output !== "string"
    ) {
        return false
    }
    if (part.state.output.includes(tag)) {
        return true
    }
    part.state.output = `${part.state.output}${tag}`
    return true
}

export const insertMessageIdContext = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void => {
    // Always-on — not gated on activation. Only check compress permission.
    if (config.tools.compress.permission === "deny") {
        return
    }

    const lastUserMessage = getLastUserMessage(messages)
    const toolModelId = lastUserMessage
        ? ((lastUserMessage.info as UserMessage).model?.modelID ?? "")
        : ""

    for (const message of messages) {
        if (message.info.role === "user" && isIgnoredUserMessage(message)) {
            continue
        }

        const messageRef = state.messageRefs.byRawId.get(message.info.id)
        if (!messageRef) {
            continue
        }

        const tag = formatMessageIdTag(messageRef)
        const messageIdSeed = `${message.info.id}:message-id:${messageRef}`

        if (message.info.role === "user") {
            message.parts.push(
                createSyntheticTextPart(message, tag, messageIdSeed),
            )
            continue
        }

        if (message.info.role !== "assistant") {
            continue
        }

        // For assistant messages: try appending to existing tool output first (cache-efficient)
        const lastToolPart = findLastToolPart(message)
        if (
            lastToolPart &&
            appendMessageIdTagToToolOutput(lastToolPart, tag)
        ) {
            continue
        }

        // Fallback: ALWAYS use synthetic tool parts for assistant messages.
        // CRITICAL: Do NOT use rejectsTextParts() here — Session 30 crash lesson.
        // ICM always uses tool parts for non-user messages to avoid tool_use/tool_result pairing issues.
        message.parts.push(
            createSyntheticToolPart(
                message,
                tag,
                toolModelId,
                messageIdSeed,
            ),
        )
    }
}
