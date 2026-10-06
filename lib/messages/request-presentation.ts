import type { Logger } from "../logger"
import type { RequestPresentationOperation, RequestPresentationPlan, WithParts } from "../state"

/**
 * CP-038 §4.16 / AM-4 / AM-6 — the request-presentation boundary.
 *
 * The live CANONICAL mutation path is still hand-written in `apply-management.ts`:
 * `filterCompressedRanges`, the five full-tool/extract-distill/tool-part mutators, and
 * `writeCanonicalAsyncRegions`. `materializeActiveTable` is defined but unwired, and
 * `renderActiveOutput` was never built. Everything ICM adds to the request AFTER those mutators is
 * presentation: bytes the model sees for exactly one request, which never enter journal
 * payloads, boundary matching, retained fingerprints, re-distillation input, or a later
 * materialization source. This module is the only place those bytes are written.
 *
 * Four operations — §2.13's closed union, plus CP-040's async-region sibling:
 *
 *   append-message      trailing synthetic user messages (U1 byte-stable, U2 event-gated)
 *   append-part-text    the `<icm-id>` tag, on a tool output or its own text part
 *   replace-tool-output overflow withholding/recovery notices over a request-local output
 *   replace-async-region-part-text
 *                       CP-040 §4.7 — the same withholding act over a callback REGION, which
 *                       has no CallID and lives in a text part rather than a tool part. The
 *                       operation carries the COMPLETE canonical part text (envelope included),
 *                       because DR-7 requires the `<task id=…>` envelope to survive intact.
 *
 * WHAT THIS MODULE DOES NOT CHANGE, and the reason it matters more than the refactor.
 * Rerouting moves WHO writes presentation bytes. It must not move WHEN or HOW OFTEN anything
 * is injected. The cache rationale this comment used to carry was wrong, and is corrected in
 * grounding 6.6: OpenCode excludes ephemeral messages from breakpoint selection
 * (`provider/transform.ts:372`) and marks the whole request-only tail ephemeral
 * (`session/message-v2.ts:498`), so breakpoints land on DURABLE messages and U2's absence
 * protects no breakpoint. Cadence still matters - every injected step costs its own tokens as
 * ordinary uncached input - but that is a cost question, not a cache-safety one. Every gating
 * decision therefore stays with its producer: this module applies a plan, it never builds one.
 *
 * WHY IT MUTATES IN PLACE. §2.13 sketches `applyRequestPresentation(readonly
 * DeepReadonly<WithParts>[], plan): WithParts[]`. Implemented literally that would either deep
 * copy the request — which AM-7 forbids outright ("no full-context deep clone") — or shallow
 * copy, in which case the returned array shares every part object with the input and the
 * `readonly` typing buys nothing it does not already claim falsely. It would also strand
 * `applyOverflowProtection`, which holds candidate part references for its own netSaved
 * accounting. The array reaching this module is ALREADY the throwaway per-request clone
 * OpenCode rebuilds from SQLite each step, so the canonical/presentation split is enforced by
 * WHO writes and WHEN, not by copying. The array is returned for call-site readability; it is
 * the same object.
 *
 * REACH TODAY. `append-message` fires with reason `phase` (U1) and `status` (U2);
 * `replace-tool-output` fires with `overflow-withheld`. `directive` rides inside U2 rather than
 * a message of its own, and `overflow-recovery` has no producer — recovery is agent-directed
 * re-acquisition, never automatic restoration. Both are §2.13 vocabulary carried here unused,
 * not capabilities this module claims to exercise. `replace-async-region-part-text` is likewise
 * PRODUCERLESS AS LANDED: lane B7b's routing supplies its producer, and the arm lands first and
 * separately so the applier is exercisable before anything can reach it.
 */

interface PartIndex {
    byMessageId: Map<string, WithParts>
    toolPartsByCallId: Map<string, any[]>
}

function indexRequest(messages: WithParts[]): PartIndex {
    const byMessageId = new Map<string, WithParts>()
    const toolPartsByCallId = new Map<string, any[]>()
    for (const message of messages) {
        const id = message?.info?.id
        if (typeof id === "string" && id.length > 0 && !byMessageId.has(id)) {
            byMessageId.set(id, message)
        }
        for (const part of message?.parts ?? []) {
            const p = part as any
            if (p?.type !== "tool" || typeof p.callID !== "string" || !p.callID) continue
            const bucket = toolPartsByCallId.get(p.callID)
            if (bucket) bucket.push(p)
            else toolPartsByCallId.set(p.callID, [p])
        }
    }
    return { byMessageId, toolPartsByCallId }
}

function describe(operation: RequestPresentationOperation): string {
    switch (operation.kind) {
        case "append-message":
            return `append-message(${operation.reason})`
        case "append-part-text":
            return `append-part-text(${operation.messageId}#${operation.partId}, ${operation.carrier})`
        case "replace-tool-output":
            return `replace-tool-output(${operation.callID}, ${operation.reason})`
        case "replace-async-region-part-text":
            return `replace-async-region-part-text(${operation.messageId}#${operation.partId}, ${operation.reason})`
    }
}

/**
 * Apply a plan to the request-local message array.
 *
 * Unmatched operations are SKIPPED and reported, never thrown. Before this module the
 * producers held the part reference they were about to write, so a miss was unconstructable;
 * addressing by id makes one possible, and a miss is a defect in the producer's plan rather
 * than a condition the transform should die on. Throwing inside the transform hook would take
 * the session down for a presentation byte. The debug log is where a miss becomes visible.
 */
export function applyRequestPresentation(
    messages: WithParts[],
    plan: RequestPresentationPlan,
    logger?: Logger,
    declare?: import("../request-context").PresentationDeclare,
): WithParts[] {
    if (plan.operations.length === 0) return messages

    const index = indexRequest(messages)
    const unmatched: string[] = []

    for (const operation of plan.operations) {
        switch (operation.kind) {
            case "append-message": {
                // Appended verbatim. The producer owns construction (§2.13 carries the whole
                // message on the operation), so U1/U2 seeds and part ids stay byte-stable.
                messages.push(operation.message as WithParts)
                break
            }
            case "append-part-text": {
                if (!appendPartText(index, operation)) unmatched.push(describe(operation))
                else declare?.([operation.partId])
                break
            }
            case "replace-tool-output": {
                const parts = index.toolPartsByCallId.get(operation.callID) ?? []
                let applied = 0
                for (const p of parts) {
                    // Deliberately NOT gated on `typeof output === "string"`. The withheld-notice
                    // reapplication path never checked it, and a call whose stored output is not
                    // a string is exactly the one that must still be replaced by the notice.
                    if (p.state?.status !== "completed") continue
                    p.state.output = operation.text
                    declare?.([p.id])
                    applied++
                }
                if (applied === 0) unmatched.push(describe(operation))
                break
            }
            case "replace-async-region-part-text": {
                if (!replaceAsyncRegionPartText(index, operation)) unmatched.push(describe(operation))
                else declare?.([operation.partId])
                break
            }
        }
    }

    if (unmatched.length > 0) {
        logger?.warn("Request-presentation operation matched no target", {
            count: unmatched.length,
            operations: unmatched,
        })
    }

    return messages
}

/**
 * CP-040 §4.7 — write the complete canonical callback part.
 *
 * ADDRESSED BY MessageID + PartID, not by position. `admitStructuralCandidate` fixes a callback's
 * region at part index 0, but addressing by index here would silently write the wrong part if a
 * co-located reminder were ever ordered first; the producer proved which PartID it measured, so
 * this writes to exactly that one.
 *
 * TYPE-GUARDED to `text`. The sibling arm above deliberately does NOT gate on
 * `typeof output === "string"` — a non-string output is exactly the one that must still be
 * replaced. The reasoning does not carry across: there `p.state.output` is an output slot whose
 * content is being discarded either way, whereas here `part.text` on a NON-text part is a
 * different field of a different part kind, and assigning it would mint a stray property on, say,
 * a tool part rather than replace anything. Failing closed reports the producer's miss instead.
 *
 * NO IDEMPOTENCE GUARD IS NEEDED, unlike `append-part-text` above, because this ASSIGNS rather
 * than appends: writing the same complete text twice is byte-identical, where appending twice
 * would double the tag.
 */
function replaceAsyncRegionPartText(
    index: PartIndex,
    operation: Extract<RequestPresentationOperation, { kind: "replace-async-region-part-text" }>,
): boolean {
    const message = index.byMessageId.get(operation.messageId)
    if (!message) return false
    const part = (message.parts ?? []).find((p) => (p as any)?.id === operation.partId) as any
    if (!part || part.type !== "text") return false
    part.text = operation.text
    return true
}

function appendPartText(
    index: PartIndex,
    operation: Extract<RequestPresentationOperation, { kind: "append-part-text" }>,
): boolean {
    const message = index.byMessageId.get(operation.messageId)
    if (!message) return false

    if (operation.carrier === "tool-output") {
        const part = (message.parts ?? []).find((p) => (p as any)?.id === operation.partId) as any
        if (!part || part.type !== "tool") return false
        if (part.state?.status !== "completed" || typeof part.state.output !== "string") return false
        // Idempotent: the tag is re-stamped byte-for-byte every step, and a part that already
        // carries it must not accumulate a second copy.
        if (part.state.output.includes(operation.text)) return true
        part.state.output = `${part.state.output}${operation.text}`
        return true
    }

    // carrier === "text-part". Constructed here rather than by a shared util so that no module
    // outside this boundary retains the ability to mint a presentation part. `id` is the
    // producer's deterministic identity, which is what keeps the part byte-stable across steps.
    if ((message.parts ?? []).some((p) => (p as any)?.id === operation.partId)) return true
    message.parts.push({
        id: operation.partId,
        sessionID: (message.info as any).sessionID,
        messageID: message.info.id,
        type: "text" as const,
        text: operation.text,
    } as any)
    return true
}
