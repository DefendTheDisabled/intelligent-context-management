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
 * CP-ctx-101 C1: Core sends nothing of this assistant row's own content and gives it no label. Two cases:
 * - a response the provider's content filter refused (b418ce8acc session/recent-text.ts `refused`; to-llm-message.ts
 *   `case "assistant"`), in either stored form: the `content-filter` finish, or the typed `provider.content-filter`
 *   error a stream can fail with after streaming text;
 * - (review R3-B2) a failed response, other than an abort, with no tool item and no non-empty text item: its reasoning
 *   is dropped (`dropsReasoning`), so nothing converts, and Core's label plan suppresses its label by exactly this rule
 *   (b418ce8acc acf/context/labels.ts `plan`; identity.ts `unconverted` creates no label-only message for it).
 * Any other failed row still replays its text and calls (CP-ocp-054/097), and an aborted empty row keeps a label-only
 * message. A1-R certifies both cases against Core's real converter and label plan.
 */
export function replayExcluded(row: StoredRow): boolean {
    if (row.type !== "assistant") return false
    const error = row.error as { type?: unknown } | undefined
    if (row.finish === "content-filter" || error?.type === "provider.content-filter") return true
    const content: any[] = Array.isArray(row.content) ? row.content : []
    return (
        error !== undefined &&
        error.type !== "aborted" &&
        !content.some((item) => item?.type === "tool") &&
        !content.some((item) => item?.type === "text" && typeof item.text === "string" && item.text.length > 0)
    )
}
