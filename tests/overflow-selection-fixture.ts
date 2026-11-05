import assert from "node:assert/strict"
import type { PluginConfig } from "../lib/config.js"
import type { SessionState, WithParts } from "../lib/state/types.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { collectCandidates, projectOverflow, resolveStepOverflowCounter, selectCandidates } from "../lib/messages/overflow-protection.js"

/** Retained kernel projection/candidacy/selection ONLY. Never writes a notice or claims
 * Core accepted anything. The accepted/refused writer witnesses are host-v2-floor's
 * "T0 refusal falls back to independently priced withholding and keeps staged object"
 * and its real shell/subagent text-withholding cases. */
export function overflowSelectionFixture(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    omitted: ReadonlySet<string> = new Set(),
) {
    const counter = resolveStepOverflowCounter(state, config, messages)
    const projection = projectOverflow(state, config, messages, omitted, counter)
    assert.ok(projection, "fixture requires an actual countable overflow projection")
    const snapshot = deriveCurrentCompressionSnapshot(state, messages)
    const candidates = collectCandidates(state, config, messages, omitted,
        () => buildManagementActiveView(state, messages, snapshot.raw.orderedToolCallIds, undefined, snapshot),
        () => classifyAsyncCallbacks(messages), counter)
    const selected = selectCandidates(candidates, Math.max(0, projection.projected - projection.recoveryTarget),
        config.contextAwareness.overflowProtection)
    return { projection, candidates, selected, netSaved: selected.reduce((sum, candidate) => sum + candidate.netSaved, 0) }
}
