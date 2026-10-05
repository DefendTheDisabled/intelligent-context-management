/**
 * CP-ctx-065 §4.3 (H1) - readers for OpenCode's stored-notice marker.
 *
 * A stored notice is an ordinary user-role message record whose `info.notice` carries
 * `{ producer, key, kind }`. The MARKER, never the part flags, identifies a notice: the record is
 * a notice even when read without its part, and text that imitates the `<notice producer>` wrapper
 * is not one. The predicate below mirrors the host's `MessageV2.isNotice(info)` exactly
 * (`info.role === "user" && info.notice !== undefined`, CP-ocp-048 §3.1), so ICM and OpenCode agree
 * on which records are notices.
 *
 * ICM typechecks against the published SDK, whose `UserMessage` predates the field, so the marker
 * is read structurally and defensively. On a host without H1 no record carries it and every
 * predicate here answers `false` - today's behaviour.
 */

export type NoticeKind = "event" | "context"

export interface NoticeMarker {
    producer: string
    key: string
    /**
     * The host stores `kind` explicitly (`"event"` when the producer omitted it). A record whose
     * kind is absent or unrecognized reads as `"event"`: the unprotected class, so a malformed
     * marker never gains the user-message hold that only `"context"` notices take (§4.3).
     */
    kind: NoticeKind
}

interface MessageLike {
    info: unknown
}

const rawMarker = (info: unknown): unknown => {
    if (info === null || typeof info !== "object") return undefined
    const record = info as { role?: unknown; notice?: unknown }
    if (record.role !== "user") return undefined
    return record.notice
}

/** True exactly when the host would classify this record as a notice (`MessageV2.isNotice`). */
export const isNoticeInfo = (info: unknown): boolean => rawMarker(info) !== undefined

/** True exactly when the message's record is a stored notice. Parts are never consulted. */
export const isNoticeMessage = (message: MessageLike): boolean => isNoticeInfo(message.info)

/**
 * The normalized marker, or `undefined` for a record that is not a notice. A notice whose marker
 * lacks string `producer`/`key` fields is still a notice for every non-turn rule (it satisfies
 * `isNoticeInfo`); its normalized fields are then empty strings.
 */
export const readNoticeMarker = (info: unknown): NoticeMarker | undefined => {
    const marker = rawMarker(info)
    if (marker === undefined) return undefined
    const fields =
        marker !== null && typeof marker === "object"
            ? (marker as { producer?: unknown; key?: unknown; kind?: unknown })
            : {}
    return {
        producer: typeof fields.producer === "string" ? fields.producer : "",
        key: typeof fields.key === "string" ? fields.key : "",
        kind: fields.kind === "context" ? "context" : "event",
    }
}

/** A `"context"` notice holds standing context - today only SAMS's stored session-start state. */
export const isContextNoticeMessage = (message: MessageLike): boolean =>
    readNoticeMarker(message.info)?.kind === "context"

/** Whether any record in the given history is a stored notice (§4.7, §7.4 render condition). */
export const historyHoldsNotice = (messages: readonly MessageLike[]): boolean =>
    messages.some(isNoticeMessage)
