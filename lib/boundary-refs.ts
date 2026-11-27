import { formatMessageRef, parseBlockRef, parseMessageRef } from "./ref-grammar"

export type ParsedBoundaryId =
    | { kind: "message"; ref: string; index: number }
    | { kind: "compressed-block"; ref: string; blockId: number }

export function formatBlockRef(blockId: number): string {
    if (!Number.isInteger(blockId) || blockId < 1) {
        throw new Error(`Invalid block ID: ${blockId}`)
    }
    return `b${blockId}`
}

export function parseBoundaryId(id: string): ParsedBoundaryId | null {
    // Compress endpoints keep their existing whitespace and case tolerance. Bare block refs
    // and line-final carry markers go straight to the strict parser.
    const normalized = id.trim().toLowerCase()
    const messageIndex = parseMessageRef(normalized)
    if (messageIndex !== null) {
        return { kind: "message", ref: formatMessageRef(messageIndex), index: messageIndex }
    }
    const blockId = parseBlockRef(normalized)
    return blockId === null
        ? null
        : { kind: "compressed-block", ref: formatBlockRef(blockId), blockId }
}

/** Stored summary-header bytes only. Core owns label allocation and placement;
 * this formatter neither numbers messages nor inserts labels into a request. */
export function formatBlockIdTag(blockId: number): string {
    return `\n<icm-id>${formatBlockRef(blockId)}</icm-id>`
}
