import type { StoredRow } from "./evidence"
/** 56e72bb8c8 to-llm-message.ts: row-wide, DROP rather than demote. */
export function dropsReasoning(row: StoredRow): boolean {
    return (
        row.error !== undefined ||
        (Array.isArray(row.content) &&
            row.content.some(
                (p: any) =>
                    p.type === "reasoning" &&
                    p.time !== undefined &&
                    p.time.completed === undefined,
            ))
    )
}

/** Stored native OpenAI Responses item, not v1's SDK providerOptions spelling. */
export function encryptedPayload(part: any): string | undefined {
    const value =
        part.type === "reasoning" ? part.metadata?.native?.reasoningEncryptedContent : undefined
    return typeof value === "string" && value !== "" ? value : undefined
}
