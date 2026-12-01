import type { StoredRow } from "./evidence"
/** ae46ce0103 to-llm-message.ts, unchanged at 9ddacac735: row-wide, DROP rather than demote. */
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
 * (9ddacac735 session/recent-text.ts `refused`; to-llm-message.ts `case "assistant"`). Its two stored forms: the
 * `content-filter` finish, and the typed `provider.content-filter` error a stream can fail with after streaming text.
 * Any other failed row still replays its text and calls (CP-ocp-054/097). A1-R certifies this mirror against Core.
 *
 * Not here (Revision 5, review R4): a failed, non-abort row with no tool and no non-empty text also converts to nothing
 * and gets no label (labels.ts `plan`), but Core still PRESENTS it, and ICM's view mirrors Core's presented rows by
 * design (host-v2-m1f N-1: "ICM view matches Core presented rows, including an unseen error row"). It stays in view;
 * the reasoning it drops is valued nowhere (`shared-utils.ts::withoutDroppedReasoning`). Reads only top-level fields,
 * so an index skeleton's unloaded content leaves are never touched.
 */
export function replayExcluded(row: StoredRow): boolean {
    return (
        row.type === "assistant" &&
        (row.finish === "content-filter" || (row.error as { type?: unknown } | undefined)?.type === "provider.content-filter")
    )
}
