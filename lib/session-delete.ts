import type { Logger } from "./logger"
import type { SessionState } from "./state/types"
import { deleteSessionState } from "./state/persistence"

/**
 * Minimal shape of the OpenCode plugin `event` hook input for the deletion case. Typed locally
 * (rather than against @opencode-ai/plugin's full Event union) because ICM's installed plugin
 * types (v1.1.49) lag the runtime host (v1.17.11); the `session.deleted` contract we depend on —
 * `{ type, properties: { info: { id } } }` — is stable across that skew (SDK EventSessionDeleted).
 */
export interface SessionDeletedEventInput {
    event: {
        type: string
        // Index signature keeps this assignable from the host's full `Event` union (whose other
        // members carry unrelated `properties` shapes, e.g. `{ directory }`) while still typing the
        // one field we read. `info.id` is the SDK EventSessionDeleted shape.
        properties?: { info?: { id?: string }; [key: string]: unknown }
    }
}

/**
 * CP-008 §14: on OpenCode's `session.deleted` bus event (delivered through the generic, directory-
 * scoped plugin `event` hook), drop the live per-session Map entry and delete the persisted
 * sidecar so ICM does not retain state for sessions the user removed in the session viewer. Mirrors
 * OpenCode's own codex plugin, which consumes the same event the same way
 * (packages/opencode/src/plugin/openai/codex.ts). No OpenCode change is required — the event and
 * the `event` hook already exist.
 *
 * OpenCode removes child sessions recursively and publishes `session.deleted` for each, so this
 * handler runs once per deleted session (parent + every descendant); no tree-walking is needed here.
 */
export function createSessionDeletedHandler(sessions: Map<string, SessionState>, logger: Logger) {
    return async (input: SessionDeletedEventInput): Promise<void> => {
        if (input.event.type !== "session.deleted") return
        const sessionID = input.event.properties?.info?.id
        if (typeof sessionID !== "string" || sessionID.length === 0) return
        // Forget any live state so deleted sessions don't accumulate in the in-memory Map.
        sessions.get(sessionID)?.ordinaryRequestObservations?.clear()
        sessions.delete(sessionID)
        // Remove the on-disk sidecar(s). Best-effort; failure is logged inside deleteSessionState.
        await deleteSessionState(sessionID, logger.forSession(sessionID))
    }
}
