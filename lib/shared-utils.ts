import type { OpencodeClient } from "@opencode-ai/sdk"
import { SessionState, WithParts } from "./state"
import type { PluginConfig } from "./config"
import { isIcmTurnBoundaryMessage } from "./messages/utils"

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

/**
 * Resolve the model-facing boundary ICM should protect before the next request is sent.
 * OpenCode treats only `compaction.auto === false` as auto-compaction OFF; undefined/true
 * means auto-compaction is ON, so ICM must stay below usableCapacity in that degraded-safe mode.
 */
export const getEffectiveInputBoundary = (
    state: SessionState,
    config: PluginConfig,
): number | null => {
    const autoCompactionOn = config.compactionAuto !== false
    if (autoCompactionOn) {
        const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
        if (!usable || usable <= 0) return null
        return state.modelInputLimit && state.modelInputLimit > 0
            ? Math.min(usable, state.modelInputLimit)
            : usable
    }

    const boundary = getDisplayCeiling(state)
    return boundary > 0 ? boundary : null
}

/** CP-ctx-051 §4.2 — native host compaction only; no ICM omission authority is consulted. */
export const isNativelyCompacted = (state: Pick<SessionState, "lastCompaction">, msg: WithParts): boolean =>
    msg.info.time.created < state.lastCompaction

/**
 * CP-ctx-051 §4.2 / COA-2 — full current-model membership.
 *
 * The replay-derived omission set is REQUIRED: no fallback to flat state, an empty set, or a
 * hidden cache can silently answer the journal question on the caller's behalf.
 */
export const isMessageOutsideModelView = (
    state: SessionState,
    msg: WithParts,
    compressionOmittedMessageIds: ReadonlySet<string>,
): boolean =>
    isNativelyCompacted(state, msg) || compressionOmittedMessageIds.has(msg.info.id)

/**
 * Which host prompt may ICM treat as the CURRENT TURN?
 *
 * ROUTED BY CP-040 DR-1 to `isIcmTurnBoundaryMessage`, replacing a negated
 * `isIgnoredUserMessage` test. The old test skipped every all-synthetic message, which is how
 * ICM lost sight of host-produced content it does pay for: async Task callbacks, auto-compaction
 * continuations, command summaries, shell wrappers and plan-exit acceptances are all
 * host-produced and all all-synthetic. The concrete failure was the dormancy bug (§0.3) — a
 * compacted view holding only a host continuation left ICM with no current turn, and it exited
 * before doing anything.
 *
 * WHAT THIS SELECTION DOES **NOT** ESTABLISH, stated because inferring it is the defect CP-040
 * §4.1 repairs: a message being the turn boundary says nothing about whether a human AUTHORED an
 * instruction in it. The three CP-037 current-turn guards need that second question and consume
 * `getInstructionBeingExecuted` instead. A delivered async task return occupies this position
 * and is not an instruction — user ruling 2026-08-26 — so reading turnhood as authorship here
 * would leave the real instruction unprotected. Do not re-narrow this function to serve them:
 * narrowing it globally re-breaks the dormancy fix for its other ~11 consumers.
 *
 * Those consumers want turn-boundary semantics: session/agent/model and tokenizer selection,
 * U1/U2 and compress-summary base capture, Tier-3 sunset timing and per-turn resets, and
 * management-origin attribution.
 */
export const getLastUserMessage = (
    messages: WithParts[],
    startIndex?: number,
): WithParts | null => {
    const start = startIndex ?? messages.length - 1
    for (let i = start; i >= 0; i--) {
        if (isIcmTurnBoundaryMessage(messages[i])) {
            return messages[i]
        }
    }
    return null
}

/** Check the host's v2 assistant identity at the plugin SDK's v1 transport boundary. */
export async function readHostMessages(client: Pick<OpencodeClient, "session">, sessionId: string): Promise<WithParts[]> {
    const response = await client.session.messages({ path: { id: sessionId } })
    if (!Array.isArray(response.data)) throw new Error("Raw session messages unavailable")
    return response.data.map((message) => {
        if (message.info.role !== "assistant") return { ...message, info: message.info }
        const info = message.info
        if (!("agent" in info) || typeof info.agent !== "string") throw new Error("Raw assistant message lacks host agent identity")
        return { ...message, info: { ...info, agent: info.agent } }
    })
}
