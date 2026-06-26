import { SessionState, WithParts } from "./state"
import { isIgnoredUserMessage } from "./messages/utils"

/**
 * Resolve the denominator/ceiling for the model-facing display percentage and the
 * status-line `limit` label (CP-ICM-displaypct-input-ceiling).
 *
 * Mirrors the OpenCode TUI verbatim (header.tsx:59-63 / sidebar.tsx:59-62):
 *   const ceiling = model.limit.input || model.limit.context
 * Input-limited models (codex/GPT-5.x via OAuth) overflow at the input window
 * (e.g. gpt-5.5: 258,400), NOT the nominal context total (400,000) that bundles the
 * output budget. Dividing by `context` there understates pressure and diverges from
 * the TUI. Absent `modelInputLimit` (Anthropic/Google today) falls through to
 * `modelContextLimit` → current behavior preserved exactly.
 *
 * Guard is truthy + `> 0` (NOT `??`): a zero `limit.input` is schema-legal, and a
 * zero denominator would divide-by-zero (NaN%). This matches the TUI's `||`.
 * Callers always gate on modelContextLimit > 0 before calling, so the `?? 0`
 * (type-completeness only) never reaches a live division.
 */
export const getDisplayCeiling = (state: SessionState): number => {
    return state.modelInputLimit && state.modelInputLimit > 0
        ? state.modelInputLimit
        : (state.modelContextLimit ?? 0)
}

export const isMessageCompacted = (state: SessionState, msg: WithParts): boolean => {
    if (msg.info.time.created < state.lastCompaction) {
        return true
    }
    if (state.manage.messageIds.has(msg.info.id)) {
        return true
    }
    return false
}

export const getLastUserMessage = (
    messages: WithParts[],
    startIndex?: number,
): WithParts | null => {
    const start = startIndex ?? messages.length - 1
    for (let i = start; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "user" && !isIgnoredUserMessage(msg)) {
            return msg
        }
    }
    return null
}
