import type { RequestPresentationOperation, SessionState, WithParts } from "./state"
import { generateStableId, isVisibleHostUserMessage } from "./messages/utils"
import { applyRequestPresentation } from "./messages/request-presentation"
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

export function assignMessageRefs(state: SessionState, messages: WithParts[]): number {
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

    // CP-038 §4.16: this function SELECTS which part carries each tag; writing the bytes is
    // `request-presentation.ts`'s alone. The gates below were CP-038's, kept verbatim then so
    // the set of tagged parts was unchanged across that reroute.
    //
    // CP-040 §4.1 DELIBERATELY CHANGES THAT SET, so the "unchanged" clause no longer holds and
    // has been withdrawn rather than left standing. The user-role gate now asks
    // `isVisibleHostUserMessage`: every host message the model pays for gets a `<icm-id>` tag,
    // including the all-synthetic producers ICM previously mistook for its own — async Task
    // callbacks, compaction continuations, command summaries, shell wrappers, plan-exit
    // acceptances. Untagged still means untagged for the right reasons: ICM's own U1/U2 and
    // compress-summary carriers (by identity, `isIcmGeneratedMessage`), and empty or all-ignored
    // messages (by their own clauses).
    //
    // A tag is VISIBILITY, never authority (§4.2): being addressable is not being manageable.
    // Expect the disclosed one-time cache cost (§0.9) on first appearance — previously untagged
    // historical messages receive a tag, invalidating the prefix from the earliest one. It is
    // deterministic and non-recurring.
    const operations: RequestPresentationOperation[] = []

    for (const message of messages) {
        if (message.info.role === "user" && !isVisibleHostUserMessage(message)) {
            continue
        }

        const messageRef = state.messageRefs.byRawId.get(message.info.id)
        if (!messageRef) {
            continue
        }

        const tag = formatMessageIdTag(messageRef)
        const messageIdSeed = `${message.info.id}:message-id:${messageRef}`
        const textPartId = generateStableId("prt_icm_text", messageIdSeed)

        if (message.info.role === "user") {
            operations.push({
                kind: "append-part-text",
                messageId: message.info.id,
                partId: textPartId,
                text: tag,
                reason: "message-id",
                carrier: "text-part",
            })
            continue
        }

        if (message.info.role !== "assistant") {
            continue
        }

        // For assistant messages: try appending to existing tool output first (cache-efficient)
        const lastToolPart = findLastToolPart(message)
        if (lastToolPart) {
            // Message has tool parts — append tag to last tool output, or skip.
            // Do NOT fall through to text-part injection: adding text parts alongside
            // tool_use blocks risks Session 30-style pairing issues.
            if (
                lastToolPart.state?.status === "completed" &&
                typeof lastToolPart.state.output === "string"
            ) {
                if (typeof lastToolPart.id === "string" && lastToolPart.id.length > 0) {
                    operations.push({
                        kind: "append-part-text",
                        messageId: message.info.id,
                        partId: lastToolPart.id,
                        text: tag,
                        reason: "message-id",
                        carrier: "tool-output",
                    })
                } else {
                    // Addressing a tool part by `part.id` is what the presentation boundary
                    // costs; an unidentified part would otherwise be silently untagged.
                    logger.debug("Skipped <icm-id> tag: tool part carries no id", {
                        messageId: message.info.id,
                        messageRef,
                    })
                }
            }
            continue
        }

        // Text-only assistant message — no tool_use blocks, text part is safe.
        operations.push({
            kind: "append-part-text",
            messageId: message.info.id,
            partId: textPartId,
            text: tag,
            reason: "message-id",
            carrier: "text-part",
        })
    }

    applyRequestPresentation(messages, { operations }, logger)
}
