/**
 * CP-ctx-066 P6(b) — ONE "is this output still inside the step hold?" decision for three tools.
 *
 * Extract-distill and prune resolve a ref through `manageableIdMap`, which holds an output only
 * once the tool cache has admitted it, and the cache admits it only once its step hold clears
 * (`tool-cache.ts:100-102`). So a ref to an output delivered in the last few steps misses the map,
 * and both tools answered "no matching tool output" — false, since the output is in the
 * conversation. `icm-cmd promote` already told the two apart, but from its MESSAGE's step, which
 * lags the tool call's own step by the step starts earlier in that message, so at the hold's last
 * step it called a still-held output "not addressable". This module ages an output exactly as the
 * cache does, so the three tools make one decision.
 *
 * FAIL-CLOSED: every question it cannot answer is "not held", so the caller keeps the refusal it
 * gave before. It never grants anything; it only chooses which refusal is true.
 */

import type { PluginConfig } from "../config"
import type { CurrentCompressionSnapshot } from "../state/current-compression"
import type { SessionState } from "../state/types"
import { isStepProtected, stepChronology } from "../state/utils"
import { createToolOutputRefResolver } from "./tool-output-ref-resolution"

type StepChronology = ReturnType<typeof stepChronology>

/**
 * The step of the tool part with this call ID in this message, as the tool cache ages it;
 * undefined when the message is ambiguous or the part is outside the model view. The chronology
 * must have been built with `includeToolParts`.
 */
export function toolOutputStep(
    chronology: StepChronology,
    parentMessageId: string,
    callID: string,
): number | undefined {
    if (chronology.ambiguousMessageIds.has(parentMessageId)) return undefined
    return chronology.toolOccurrences.find(
        (occurrence) =>
            occurrence.messageId === parentMessageId && occurrence.part.callID === callID,
    )?.step
}

/** Is the output this ref names still inside the step hold? */
export function isStepHeldToolRef(input: {
    state: SessionState
    config: PluginConfig
    compression: CurrentCompressionSnapshot
    /** Lazy: at most one walk per tool call, and none unless a ref reaches this question. */
    chronology: () => StepChronology
    ref: string
    /** Known when the ref is in the map but its output is not in the tool cache. */
    callID?: string
}): boolean {
    const { state, config, compression, ref } = input
    // No hold can be active — step protection off, or a reset lifting it. The shortcut compress
    // takes (`compress.ts:364`).
    if (!isStepProtected(state, config, state.currentStep)) return false

    let callID: string
    let parentMessageId: string
    if (input.callID !== undefined) {
        const tool = compression.raw.toolsByCallId.get(input.callID)
        if (!tool) return false
        callID = input.callID
        parentMessageId = tool.parentMessageId
    } else {
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: state.messageRefs.byRef,
            raw: compression.raw,
        })
        const parent = resolver.resolveParent(ref)
        if (parent.kind !== "parent") return false
        const output = resolver.resolveOutput(parent.target)
        if (output.kind !== "resolved") return false
        callID = output.callID
        parentMessageId = parent.target.parentMessageId
    }

    // Duplicate raw identity answers "not held". The resolver matches a fragment among ONE
    // parent's siblings, so it can succeed for a call ID another message repeats, and a duplicated
    // message has no single step. The body tools never reach this today — their active view
    // refuses the whole call on duplicate raw identity before the target loop — but the helper
    // stays fail-closed for any caller that does not pass through that view.
    if (compression.raw.duplicateToolCallIds.has(callID)) return false
    if (compression.raw.duplicateMessageIds.has(parentMessageId)) return false

    // An unknown step is not a hold. A message folded into a block, or natively compacted, is
    // outside the model view, so the chronology holds no step for its parts.
    const step = toolOutputStep(input.chronology(), parentMessageId, callID)
    return step !== undefined && isStepProtected(state, config, step)
}
