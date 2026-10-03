import type { WithParts } from "./types"

/**
 * CP-ctx-068 R3 step 1 — a native compaction counts only when OpenCode itself would apply it.
 *
 * OpenCode's rule (`message-v2.ts` `filterCompacted`, `compaction.ts`): the assistant summary
 * has `finish`, carries no `error`, and its parent is a user message holding a `compaction`
 * part. A summary that failed (`ContextOverflowError`, `MessageAbortedError`, ...) is no
 * compaction: OpenCode then presents the full history, so treating it as one would erase ICM's
 * state and mark earlier messages natively compacted while the model still sees them.
 *
 * Raw host chronology only; no lifecycle/persistence dependency.
 */
export interface CompletedCompaction {
    /** The assistant summary's message ID. */
    readonly messageId: string
    /** The summary's creation time — the compaction time ICM records as `lastCompaction`. */
    readonly created: number
    /**
     * OpenCode hides every message created before this time and keeps the rest: the creation
     * time of the message named by the compaction part's `tail_start_id` when that message is
     * in the transcript, otherwise that of the compaction's user message.
     */
    readonly hiddenBefore: number
}

type CompactionPartShape = { type: "compaction"; tail_start_id?: unknown }

function compactionPartOf(message: WithParts | undefined): CompactionPartShape | null {
    if (!message || message.info.role !== "user" || !Array.isArray(message.parts)) return null
    // `tail_start_id` postdates the installed SDK's `CompactionPart`; read it structurally.
    const part = message.parts.find((item) => (item as { type?: unknown }).type === "compaction")
    return part ? (part as unknown as CompactionPartShape) : null
}

function createdOf(message: WithParts): number {
    const created = message.info.time?.created
    return typeof created === "number" && Number.isFinite(created) ? created : 0
}

/** An assistant summary OpenCode has stored but neither finished nor failed (still running). */
export function isUnfinishedCompactionSummary(message: WithParts | null | undefined): boolean {
    if (!message || message.info.role !== "assistant") return false
    const info = message.info as WithParts["info"] & { summary?: boolean; finish?: unknown; error?: unknown }
    return info.summary === true && !info.finish && !info.error
}

/**
 * The latest compaction OpenCode completed, by the summary's creation time rather than array
 * position: restore callers pass storage order or the transform's `filterCompacted` view, and
 * the two order the retained tail differently.
 */
export function findLatestCompletedCompaction(
    messages: readonly WithParts[],
): CompletedCompaction | null {
    const byId = new Map<string, WithParts>()
    for (const message of messages) {
        const id = message?.info?.id
        if (typeof id === "string" && !byId.has(id)) byId.set(id, message)
    }
    let latest: CompletedCompaction | null = null
    for (const message of messages) {
        const info = message?.info as
            | (WithParts["info"] & { summary?: boolean; finish?: unknown; error?: unknown; parentID?: unknown })
            | undefined
        if (!info || info.role !== "assistant" || info.summary !== true) continue
        if (!info.finish || info.error) continue
        const parent = typeof info.parentID === "string" ? byId.get(info.parentID) : undefined
        const part = compactionPartOf(parent)
        if (!parent || !part) continue
        const created = createdOf(message)
        if (latest !== null && created <= latest.created) continue
        const tail =
            typeof part.tail_start_id === "string" ? byId.get(part.tail_start_id) : undefined
        latest = {
            messageId: info.id,
            created,
            hiddenBefore: tail ? createdOf(tail) : createdOf(parent),
        }
    }
    return latest
}

/** The latest completed compaction's time, or 0. Same completion rule as above. */
export function findLastCompactionTimestamp(messages: readonly WithParts[]): number {
    return findLatestCompletedCompaction(messages)?.created ?? 0
}
