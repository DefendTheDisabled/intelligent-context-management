import type { SessionState, WithParts } from "../state"
import type { Logger } from "../logger"

/**
 * Sync manage origins with current message state.
 * Removes orphaned origins (tool no longer in the manage set) and
 * reconciles undo operations (origin message removed → undo the management).
 */
export const syncToolOrigins = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): void => {
    if (!state.manage.origins?.size) {
        return
    }

    const messageIds = new Set(messages.map((msg) => msg.info.id))
    let removedToolCount = 0
    let removedOriginCount = 0

    // DERIVED manage.* reconciliation — recomputed from persisted origins + the current message set
    // every transform; idempotent, so it re-derives on resume and is intentionally NOT flushed
    // (audit F6; see persistence.ts PersistedManage for the STORE-vs-DERIVED note).
    for (const [toolId, origin] of state.manage.origins.entries()) {
        // Orphan: tool is no longer in the manage set
        if (!state.manage.toolIds.has(toolId)) {
            state.manage.origins.delete(toolId)
            removedOriginCount++
            continue
        }

        // Undo reconciliation: origin message no longer exists → undo the management
        if (!messageIds.has(origin.originMessageId)) {
            state.manage.origins.delete(toolId)
            removedOriginCount++
            if (state.manage.toolIds.delete(toolId)) {
                removedToolCount++
            }
        }
    }

    if (removedToolCount > 0 || removedOriginCount > 0) {
        logger.info("Synced manage origins", {
            removedToolCount,
            removedOriginCount,
        })
    }
}
