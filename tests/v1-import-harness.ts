// Author: Partner-Opus 2026-11-08T19:08-06:00
/** M3d test harness: v1 database rows from a v1 transcript, as v1 OpenCode stored them. */
import type { WithParts } from "../lib/state/types"
import type { V1SessionRows } from "../lib/v1-import/raw"

/** The inverse of `v1RawFromRows`: one `message` row per message and one `part` row per part,
 *  with the identity fields lifted out of `data` exactly as v1's storage held them. */
export function v1RowsFrom(raw: readonly WithParts[]): V1SessionRows {
    return {
        message: raw.map((message) => {
            const { id, sessionID, ...data } = message.info as any
            return {
                id,
                session_id: sessionID,
                time_created: message.info.time.created,
                time_updated: (message.info.time as any).completed ?? message.info.time.created,
                data: JSON.stringify(data),
            }
        }),
        part: raw.flatMap((message) =>
            message.parts.map((part) => {
                const { id, messageID: _messageID, sessionID: _sessionID, ...data } = part as any
                return {
                    id,
                    message_id: message.info.id,
                    session_id: (message.info as any).sessionID,
                    time_created: message.info.time.created,
                    time_updated: message.info.time.created,
                    data: JSON.stringify(data),
                }
            }),
        ),
    }
}

/** v1 storage orders parts by ID; a fixture whose part IDs do not sort in place is reordered
 *  BEFORE any management runs, so the sidecar is written against storage order. */
export function storageOrdered(raw: readonly WithParts[]): WithParts[] {
    return raw.map((message) => ({
        ...message,
        parts: [...message.parts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    }))
}
