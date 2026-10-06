import type { WithParts } from "../state/types"
import { isCompleteClosurePair } from "./closure-record"
import { isNoticeMessage } from "./notice"
import { isIcmGeneratedMessage } from "./utils"

export interface ReplayedRequestModel {
    readonly providerID: string
    readonly modelID: string
}

// CP-ctx-067 §B1, "Why 0.8": pilot removal credit, not a transport bound.
export const REPLAYED_REASONING_REMOVAL_WEIGHT = 0.8

/** Mirrors MessageV2.compareChronological at OpenCode 814a7f5: undated rows first,
 * then creation time, with RAW id order for ties (not localeCompare). */
function compareChronological(a: WithParts, b: WithParts): number {
    const left = a.info.time?.created
    const right = b.info.time?.created
    const leftOk = typeof left === "number" && Number.isFinite(left)
    const rightOk = typeof right === "number" && Number.isFinite(right)
    if (leftOk !== rightOk) return leftOk ? 1 : -1
    if (leftOk && rightOk) {
        if (left < right) return -1
        if (left > right) return 1
    }
    return a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0
}

/** H4's serving tuple (or its cached result) wins; only its absence reaches the chronological
 * history fallback. Replay compatibility is independent of the bound E/P counter currencies. */
export function selectReplayedRequestModel(
    messages: readonly WithParts[],
    suppliedRequestModel?: ReplayedRequestModel | null,
): ReplayedRequestModel | null {
    if (suppliedRequestModel) return { ...suppliedRequestModel }
    let latest: WithParts | undefined
    for (const message of messages) {
        if (
            message.info.role !== "user" ||
            isNoticeMessage(message) ||
            isIcmGeneratedMessage(message) ||
            isCompleteClosurePair(message)
        )
            continue
        if (!latest || compareChronological(message, latest) > 0) latest = message
    }
    const model = latest?.info.role === "user" ? latest.info.model : undefined
    return model &&
        typeof model.providerID === "string" &&
        model.providerID.length > 0 &&
        typeof model.modelID === "string" &&
        model.modelID.length > 0
        ? { providerID: model.providerID, modelID: model.modelID }
        : null
}

function encrypted(part: any): boolean {
    const payload =
        part.type === "reasoning" ? part.metadata?.openai?.reasoningEncryptedContent : undefined
    return typeof payload === "string" && payload !== ""
}

/** Host message-v2.ts:331–353,459–473 at 814a7f5. No API-model alias equivalence. */
export function replaysEncrypted(
    message: WithParts,
    requestModel: ReplayedRequestModel | null,
): boolean {
    const info = message.info
    if (
        info.role !== "assistant" ||
        !requestModel ||
        isIcmGeneratedMessage(message) ||
        info.providerID !== requestModel.providerID ||
        info.modelID !== requestModel.modelID
    )
        return false
    const parts = message.parts ?? []
    if (
        info.error &&
        !(
            info.error.name === "MessageAbortedError" &&
            parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
        )
    )
        return false
    return parts.some(encrypted)
}

export type ReplayedReasoning =
    | { readonly kind: "reported"; readonly tokens: number }
    | { readonly kind: "unknown"; readonly payloadCharacters: number }

/** One amount per message. Usage is recorded per step, not in message.info.tokens.
 * An encrypted step that has not finished has unknown usage even if earlier steps finished. */
export function replayedReasoning(message: WithParts): ReplayedReasoning {
    let tokens = 0
    let finishes = 0
    let pendingEncrypted = false
    let unknown = false
    for (const part of message.parts ?? []) {
        const p = part as any
        if (p.type === "step-start" && pendingEncrypted) unknown = true
        if (encrypted(p)) pendingEncrypted = true
        if (p.type === "step-finish") {
            const amount = p.tokens?.reasoning
            if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) unknown = true
            else tokens += amount
            finishes++
            pendingEncrypted = false
        }
    }
    if (!unknown && finishes > 0 && !pendingEncrypted) return { kind: "reported", tokens }
    // Length is read ONLY for unknown usage. The encrypted bytes are never passed to a counter.
    let payloadCharacters = 0
    for (const part of message.parts ?? []) {
        if (encrypted(part))
            payloadCharacters += (part as any).metadata.openai.reasoningEncryptedContent.length
    }
    return { kind: "unknown", payloadCharacters }
}

export type ReasoningJob = "removal" | "addition" | "information"

export function reasoningAmountTokens(amount: ReplayedReasoning, job: ReasoningJob): number {
    if (amount.kind === "unknown")
        return job === "removal" ? 0 : Math.ceil(amount.payloadCharacters / 8)
    // Ordinary epoch totals persist whole token credits. Quantize each message here,
    // conservatively, so both queue views cancel the same whole-token component.
    return job === "removal"
        ? Math.floor(amount.tokens * REPLAYED_REASONING_REMOVAL_WEIGHT)
        : amount.tokens
}

export function replayedReasoningTokens(
    message: WithParts,
    requestModel: ReplayedRequestModel | null,
    job: ReasoningJob,
): number {
    if (!replaysEncrypted(message, requestModel)) return 0
    return reasoningAmountTokens(replayedReasoning(message), job)
}

/** A message component, never a Part. Stable identity also detects eligibility changes in coverage. */
export function replayedReasoningComponent(
    message: WithParts,
    requestModel: ReplayedRequestModel | null,
) {
    if (!replaysEncrypted(message, requestModel)) return null
    const amount = replayedReasoning(message)
    return {
        id: replayedReasoningComponentId(message.info.id),
        formId:
            amount.kind === "reported"
                ? `reported:${amount.tokens}`
                : `unknown:${amount.payloadCharacters}`,
        tokens:
            amount.kind === "reported" ? amount.tokens : Math.ceil(amount.payloadCharacters / 8),
        mediaTokens: 0,
    }
}

export const replayedReasoningComponentId = (messageId: string): string =>
    `replayed-reasoning:${messageId}`
