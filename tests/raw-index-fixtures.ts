import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import type { RawMessageIndex, WithParts } from "../lib/state/types.js"

/** Neutral raw-message fixtures go through the production index builder. */
export function rawIndexFixture(
    entries: ReadonlyArray<readonly [callId: string, parentMessageId: string]>,
    messageIds: readonly string[] = [],
): RawMessageIndex {
    const ids = [...new Set([...messageIds, ...entries.map(([, parent]) => parent)])]
    return buildRawMessageIndex(ids.map((id) => ({
        info: { id, role: "assistant" },
        parts: entries.filter(([, parent]) => parent === id).map(([callID]) => ({
            id: `p-${callID}`,
            type: "tool",
            callID,
            tool: "read",
            state: { status: "completed", input: {}, output: "raw", time: { start: 0, end: 1 } },
        })),
    })) as unknown as WithParts[])
}
