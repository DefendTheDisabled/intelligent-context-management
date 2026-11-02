import type { Logger } from "../logger"
import type { RequestPresentationOperation, WithParts } from "../state"

export type RequestTailOperation = Extract<RequestPresentationOperation, { kind: "append-message" }>
export interface RequestTailPlan {
    operations: readonly RequestTailOperation[]
}

/**
 * CP-ctx-074 C-13 — allow-delivery tail only.
 *
 * The notice producer decides cadence, ordering and carrier bytes. This applier appends
 * those messages verbatim to its invocation-local array; the v2 driver places the result
 * on event.tail only under allow. Refusing delivery uses stored synthetic rows instead.
 *
 * Core owns label placement and durable presentation of managed/withheld content. This
 * module neither tags history nor replaces tool outputs or callback parts. It makes no
 * full-context clone and does not declare mutations of historical parts.
 */
export function applyRequestPresentation(
    messages: WithParts[],
    plan: RequestTailPlan,
    _logger?: Logger,
): WithParts[] {
    for (const operation of plan.operations) messages.push(operation.message as WithParts)
    return messages
}
