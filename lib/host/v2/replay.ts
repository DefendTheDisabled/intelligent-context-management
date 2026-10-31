import type { StoredRow } from "./evidence"
// TODO(C-11): replay eligibility consumes Core's serving-model facts, not P's converter.

/** U/A to-llm-message.ts: row-wide, not just the reasoning part being inspected. */
export function reasoningAsText(row: StoredRow): boolean {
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
