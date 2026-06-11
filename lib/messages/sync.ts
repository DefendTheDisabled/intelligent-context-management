import type { SessionState, WithParts } from "../state"
import type { Logger } from "../logger"

/**
 * Sync prune origins with current message state.
 * Removes orphaned origins (tool no longer pruned) and
 * reconciles undo operations (origin message removed → undo the prune).
 */
export const syncToolOrigins = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): void => {
    if (!state.prune.origins?.size) {
        return
    }

    const messageIds = new Set(messages.map((msg) => msg.info.id))
    let removedToolCount = 0
    let removedOriginCount = 0

    // DERIVED prune.* reconciliation — recomputed from persisted origins + the current message set
    // every transform; idempotent, so it re-derives on resume and is intentionally NOT flushed
    // (audit F6; see persistence.ts PersistedPrune for the STORE-vs-DERIVED note).
    for (const [toolId, origin] of state.prune.origins.entries()) {
        // Orphan: tool is no longer in the prune set
        if (!state.prune.toolIds.has(toolId)) {
            state.prune.origins.delete(toolId)
            removedOriginCount++
            continue
        }

        // Undo reconciliation: origin message no longer exists → undo the prune
        if (!messageIds.has(origin.originMessageId)) {
            state.prune.origins.delete(toolId)
            removedOriginCount++
            if (state.prune.toolIds.delete(toolId)) {
                removedToolCount++
            }
        }
    }

    if (removedToolCount > 0 || removedOriginCount > 0) {
        logger.info("Synced prune origins", {
            removedToolCount,
            removedOriginCount,
        })
    }
}
