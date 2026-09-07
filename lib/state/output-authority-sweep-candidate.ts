/** CP054 P4 preparation only. No live sweep importer, flat writer, or persistence call.
 * The caller supplies host raw messages, never a model/presentation projection. Selection and
 * protection remain the command's responsibility; this establishes the command's coarse
 * after-part boundary immediately before constructing its candidate effects.
 */
import type { ToolRevision, WithParts } from "./types"
import { buildRawMessageIndex } from "../messages/active-representation"
import { buildSweepRevisionCandidates, type SweepRevisionBoundary } from "./output-authority-graded-revisions"

export type SweepCandidateRefusal = {
    status: "refused"
    reason: "sweep-boundary-unavailable" | "sweep-boundary-ambiguous" | "sweep-boundary-changed" | "sweep-raw-read-failed" | "sweep-target-unavailable"
    installable: false
}

/** Do not search backward past a malformed/empty final message: that would claim an earlier
 * boundary as the command's current tail. The boundary is coarse identity, not a byte hash,
 * a tool-call save point, or the separate last-user-message ManageOrigin.
 */
export function captureSweepAfterPartBoundary(messages: readonly WithParts[]):
    | { status: "captured"; boundary: SweepRevisionBoundary; installable: false }
    | SweepCandidateRefusal {
    const tail = messages.at(-1)
    const messageId = tail?.info?.id
    const partId = tail?.parts?.at(-1)?.id
    if (typeof messageId !== "string" || !messageId || typeof partId !== "string" || !partId) {
        return { status: "refused", reason: "sweep-boundary-unavailable", installable: false }
    }
    if (messages.filter((msg) => msg.info?.id === messageId).length !== 1 ||
        tail.parts.filter((part) => part.id === partId).length !== 1) {
        return { status: "refused", reason: "sweep-boundary-ambiguous", installable: false }
    }
    return { status: "captured", boundary: { messageId, partId }, installable: false }
}

/** Synchronous admission edge: fresh read -> capture/recheck -> candidate construction,
 * with no await and no mutation callback. A caller that awaits before applying must repeat
 * this step; a returned candidate is not a durable boundary grant or install permission.
 * An earlier planning capture is optional; if supplied, a raced tail refuses rather than
 * silently re-anchoring the planned command. No fallback from ManageOrigin is accepted.
 */
export function prepareSweepCandidateAtBoundary(
    readRaw: () => readonly WithParts[],
    callIds: readonly string[],
    expectedBoundary?: SweepRevisionBoundary,
): { status: "prepared"; boundary: SweepRevisionBoundary; revisions: ReadonlyMap<string, ToolRevision>; installable: false } | SweepCandidateRefusal {
    let messages: readonly WithParts[]
    try { messages = readRaw() } catch {
        return { status: "refused", reason: "sweep-raw-read-failed", installable: false }
    }
    const capture = captureSweepAfterPartBoundary(messages)
    if (capture.status === "refused") return capture
    if (expectedBoundary && (expectedBoundary.messageId !== capture.boundary.messageId || expectedBoundary.partId !== capture.boundary.partId)) {
        return { status: "refused", reason: "sweep-boundary-changed", installable: false }
    }
    const raw = buildRawMessageIndex(messages)
    if (raw.duplicateMessageIds.size || raw.duplicateToolCallIds.size || callIds.some((id) => !raw.toolsByCallId.has(id))) {
        return { status: "refused", reason: "sweep-target-unavailable", installable: false }
    }
    const revisions = buildSweepRevisionCandidates(callIds, capture.boundary)
    return { status: "prepared", boundary: capture.boundary, revisions, installable: false }
}
