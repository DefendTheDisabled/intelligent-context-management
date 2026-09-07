import type { SessionState, WithParts } from "../state"
import { deriveCurrentCompressionSnapshot, certifiedCurrentCompressionSnapshot, type CurrentCompressionSnapshot } from "../state/current-compression"
import { UnrenderableCompressionError } from "../state/compress-journal"
import { isNativelyCompacted } from "../shared-utils"

export interface CommandCompressionView {
    omittedMessageIds: ReadonlySet<string>
    messagesOmittedNow: number | null
}

/**
 * CP-ctx-051 §8.1 — one command-local certified view for current omission statistics.
 *
 * A typed no-progress failure cannot authorize a "now" count. The command may still use a fresh
 * non-certifying replay for its older diagnostic categories, but it reports this count as
 * unavailable rather than substituting that weaker view. Graph and other failures still throw.
 */
export function deriveCommandCompressionView(
    state: SessionState,
    messages: WithParts[],
    existing?: CurrentCompressionSnapshot,
): CommandCompressionView {
    try {
        const snapshot = certifiedCurrentCompressionSnapshot(state, messages, existing)
        return {
            omittedMessageIds: snapshot.view.omittedMessageIds,
            messagesOmittedNow: countRawPresentOmissions(
                state,
                snapshot.raw.messagesById,
                snapshot.view.omittedMessageIds,
            ),
        }
    } catch (error) {
        if (!(error instanceof UnrenderableCompressionError)) throw error
        const snapshot = deriveCurrentCompressionSnapshot(state, messages, "non-certifying")
        return {
            omittedMessageIds: snapshot.view.omittedMessageIds,
            messagesOmittedNow: null,
        }
    }
}

function countRawPresentOmissions(
    state: SessionState,
    messagesById: ReadonlyMap<
        string,
        { readonly info: { readonly id: string; readonly time: { readonly created: number } } }
    >,
    omittedMessageIds: ReadonlySet<string>,
): number {
    let count = 0
    for (const messageId of omittedMessageIds) {
        const message = messagesById.get(messageId)
        if (message && !isNativelyCompacted(state, message as WithParts)) count++
    }
    return count
}
