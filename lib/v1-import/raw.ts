// Author: Partner-Opus 2026-11-08T19:08-06:00
/**
 * CP-ctx-074 §2.15 (M3d): v1's raw transcript, rebuilt from the v1 database rows exactly as v1
 * OpenCode handed it to ICM. Pure: no file, database or network access. The extractor (Bun CLI)
 * reads the rows; tests supply fixture rows.
 */
import type { WithParts } from "../state/types"

/** One `message` row of the v1 database (`id, session_id, time_created, time_updated, data`). */
export interface V1MessageRow {
    readonly id: string
    readonly session_id: string
    readonly time_created: number
    readonly time_updated: number
    readonly data: string
}
/** One `part` row of the v1 database. */
export interface V1PartRow {
    readonly id: string
    readonly message_id: string
    readonly session_id: string
    readonly time_created?: number
    readonly time_updated?: number
    readonly data: string
}
export interface V1SessionRows {
    readonly message: readonly V1MessageRow[]
    readonly part: readonly V1PartRow[]
}

/** v1 storage order: messages by (time_created, id) and parts by id — the order v1's
 *  `MessageV2.stream` and the host importer (`v1-migration.bun.ts` transformSession) both use.
 *  Message IDs are not chronological after the 2026-08-14 36-bit wrap, so time leads. */
export function v1RawFromRows(rows: V1SessionRows): WithParts[] {
    const parts = new Map<string, any[]>()
    for (const row of [...rows.part].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
        const value = { ...JSON.parse(row.data), id: row.id, messageID: row.message_id, sessionID: row.session_id }
        const list = parts.get(row.message_id) ?? []
        list.push(value)
        parts.set(row.message_id, list)
    }
    return [...rows.message]
        .sort((a, b) => a.time_created - b.time_created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((row) => ({
            info: { ...JSON.parse(row.data), id: row.id, sessionID: row.session_id },
            parts: parts.get(row.id) ?? [],
        })) as WithParts[]
}

/**
 * v1 OpenCode's `filterCompacted` (acf-main f92dc8607a, packages/opencode/src/session/message-v2.ts):
 * the history v1's transform received, which is the history v1 ICM restored against and numbered
 * after a restart. `messages` is oldest-first; the host walked newest-first, as here. A retained
 * tail (`tail_start_id`) is presented AFTER the compaction and its summary, as the host did.
 */
export function v1FilterCompacted(messages: readonly WithParts[]): WithParts[] {
    const result: WithParts[] = []
    const completed = new Set<string>()
    let retain: string | undefined
    for (let index = messages.length - 1; index >= 0; index--) {
        const msg = messages[index]
        const info = msg.info as any
        result.push(msg)
        if (retain) {
            if (info.id === retain) break
            continue
        }
        if (info.role === "user" && completed.has(info.id)) {
            const part = msg.parts.find((item: any) => item.type === "compaction") as any
            if (!part) continue
            if (!part.tail_start_id) break
            retain = part.tail_start_id
            if (info.id === retain) break
            continue
        }
        if (info.role === "assistant" && info.summary && info.finish && !info.error) completed.add(info.parentID)
    }
    result.reverse()
    const compactionIndex = result.findLastIndex(
        (msg) =>
            (msg.info as any).role === "user" &&
            msg.parts.some((item: any) => item.type === "compaction" && item.tail_start_id !== undefined),
    )
    const compaction = result[compactionIndex]
    const part = compaction?.parts.find(
        (item: any) => item.type === "compaction" && item.tail_start_id !== undefined,
    ) as any
    const summaryIndex = compaction
        ? result.findIndex(
              (msg, index) =>
                  index > compactionIndex &&
                  (msg.info as any).role === "assistant" &&
                  (msg.info as any).summary &&
                  (msg.info as any).parentID === compaction.info.id,
          )
        : -1
    const tailIndex = part?.tail_start_id ? result.findIndex((msg) => msg.info.id === part.tail_start_id) : -1
    if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex)
        return [
            ...result.slice(compactionIndex, summaryIndex + 1),
            ...result.slice(tailIndex, compactionIndex),
            ...result.slice(summaryIndex + 1),
        ]
    return result
}

/** A v1 user message holding only ignored text (an ICM receipt or another report). The host
 *  importer projects it with no visible text; v1 numbered it but never showed its tag. */
export function isV1IgnoredOnly(message: WithParts): boolean {
    return (
        (message.info as any).role === "user" &&
        message.parts.length > 0 &&
        message.parts.every((part: any) => part.type === "text" && part.ignored === true)
    )
}
