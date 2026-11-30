import type { StoredRow } from "./evidence"
/** ae46ce0103 to-llm-message.ts, unchanged at b418ce8acc: row-wide, DROP rather than demote. */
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

/**
 * CP-ctx-101 C1: Core sends nothing from an assistant row whose response the provider's content filter refused
 * (b418ce8acc session/recent-text.ts `refused`; to-llm-message.ts `case "assistant"`). Its two stored forms: the
 * `content-filter` finish, and the typed `provider.content-filter` error a stream can fail with after streaming text.
 * Any other failed row still replays its text and calls (CP-ocp-054/097). A1-R certifies this mirror against Core.
 */
export function replayExcluded(row: StoredRow): boolean {
    return (
        row.type === "assistant" &&
        (row.finish === "content-filter" || (row.error as { type?: unknown } | undefined)?.type === "provider.content-filter")
    )
}
