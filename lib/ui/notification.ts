import type { Logger } from "../logger"
import type { ApplyStagedQueueResult, SessionState } from "../state"
import {
    countDistillationTokens,
    formatDistilledItemsList,
    formatExtracted,
    formatManagedItemsList,
    formatStatsHeader,
    formatTokenCount,
    formatProgressBar,
} from "./utils"
import { ToolParameterEntry } from "../state"
import { PluginConfig } from "../config"
import { formatGroupedExecutionLines } from "../tools/queue-result"

export type PruneReason = "completion" | "noise" | "extraction"
export const PRUNE_REASON_LABELS: Record<PruneReason, string> = {
    completion: "Task Complete",
    noise: "Noise Removal",
    extraction: "Extraction",
}

function buildMinimalMessage(
    outputCount: number,
    plannedTokens: number,
    reason: PruneReason | undefined,
    distillation: string[] | undefined,
    showDistillation: boolean,
): string {
    const extractedTokens = countDistillationTokens(distillation)
    const extractedSuffix =
        extractedTokens > 0 ? ` (distilled ${formatTokenCount(extractedTokens)})` : ""
    const reasonSuffix = reason && extractedTokens === 0 ? ` — ${PRUNE_REASON_LABELS[reason]}` : ""
    let message =
        `▣ ICM | Queued prune (${outputCount} ${outputCount === 1 ? "output" : "outputs"}, ~${formatTokenCount(plannedTokens)} planned)` +
        reasonSuffix +
        extractedSuffix

    return message + formatExtracted(showDistillation ? distillation : undefined)
}

function buildDetailedMessage(
    plannedTokens: number,
    reason: PruneReason | undefined,
    prunedToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory: string,
    distillation: string[] | undefined,
    showDistillation: boolean,
): string {
    const outputLabel = `${prunedToolIds.length} ${prunedToolIds.length === 1 ? "output" : "outputs"}`
    let message = `▣ ICM | Queued prune (${outputLabel}, ~${formatTokenCount(plannedTokens)} planned)`

    if (prunedToolIds.length > 0) {
        const extractedTokens = countDistillationTokens(distillation)
        const extractedSuffix =
            extractedTokens > 0 ? `, distilled ${formatTokenCount(extractedTokens)}` : ""
        const reasonLabel =
            reason && extractedTokens === 0 ? ` — ${PRUNE_REASON_LABELS[reason]}` : ""
        message += `\n\n▣ Queued prune (${outputLabel}, ~${formatTokenCount(plannedTokens)} planned${extractedSuffix})${reasonLabel}`

        const itemLines = formatManagedItemsList(prunedToolIds, toolMetadata, workingDirectory)
        message += "\n" + itemLines.join("\n")
    }

    return (message + formatExtracted(showDistillation ? distillation : undefined)).trim()
}

const TOAST_BODY_MAX_LINES = 12
const TOAST_SUMMARY_MAX_CHARS = 600

function truncateToastBody(body: string, maxLines: number = TOAST_BODY_MAX_LINES): string {
    const lines = body.split("\n")
    if (lines.length <= maxLines) {
        return body
    }
    const kept = lines.slice(0, maxLines - 1)
    const remaining = lines.length - maxLines + 1
    return kept.join("\n") + `\n... and ${remaining} more`
}

function truncateToastSummary(summary: string, maxChars: number = TOAST_SUMMARY_MAX_CHARS): string {
    if (summary.length <= maxChars) {
        return summary
    }
    return summary.slice(0, maxChars - 3) + "..."
}

function truncateExtractedSection(
    message: string,
    maxChars: number = TOAST_SUMMARY_MAX_CHARS,
): string {
    const marker = "\n\n▣ Extracted"
    const index = message.indexOf(marker)
    if (index === -1) {
        return message
    }
    const extracted = message.slice(index)
    if (extracted.length <= maxChars) {
        return message
    }
    return message.slice(0, index) + truncateToastSummary(extracted, maxChars)
}

export async function sendPruneNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    prunedToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    plannedTokens: number,
    reason: PruneReason | undefined,
    params: any,
    workingDirectory: string,
    distillation?: string[],
): Promise<boolean> {
    const hasPruned = prunedToolIds.length > 0
    if (!hasPruned) {
        return false
    }

    if (config.manageNotification === "off") {
        return false
    }

    const showDistillation = config.tools.distill.showDistillation

    const message =
        config.manageNotification === "minimal"
            ? buildMinimalMessage(
                  prunedToolIds.length,
                  plannedTokens,
                  reason,
                  distillation,
                  showDistillation,
              )
            : buildDetailedMessage(
                  plannedTokens,
                  reason,
                  prunedToolIds,
                  toolMetadata,
                  workingDirectory,
                  distillation,
                  showDistillation,
              )

    if (config.manageNotificationType === "toast") {
        let toastMessage = truncateExtractedSection(message)
        toastMessage =
            config.manageNotification === "minimal" ? toastMessage : truncateToastBody(toastMessage)

        await client.tui.showToast({
            body: {
                title: "ICM: Prune Notification",
                message: toastMessage,
                variant: "info",
                duration: 5000,
            },
        })
        return true
    }

    await sendIgnoredMessage(client, sessionId, message, params, logger)
    return true
}

export async function sendCompressNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    toolIds: string[],
    messageIds: string[],
    topic: string,
    summary: string,
    startResult: any,
    endResult: any,
    totalMessages: number,
    summaryTokens: number,
    preservedCount: number,
    removedTokens: number | null,
    params: any,
    /**
     * Earlier blocks this compress consolidates. `messageIds` and `toolIds` are then what it takes out
     * of the model's view, not its raw span: the messages those blocks folded are counted as blocks.
     */
    consolidatedBlocks: number = 0,
): Promise<boolean> {
    if (config.manageNotification === "off") {
        return false
    }

    let message: string
    const plannedTokens =
        removedTokens === null ? summaryTokens : Math.max(0, removedTokens - summaryTokens)
    const itemLabel = `${messageIds.length} ${messageIds.length === 1 ? "message" : "messages"}`
    const blockLabel = `${consolidatedBlocks} ${consolidatedBlocks === 1 ? "block" : "blocks"}`
    // A zero part is left out, except the message count of a compress that consolidates no block.
    const headline = [
        ...(messageIds.length > 0 || consolidatedBlocks === 0 ? [itemLabel] : []),
        ...(consolidatedBlocks > 0 ? [blockLabel] : []),
    ].join(", ")

    if (config.manageNotification === "minimal") {
        message = `▣ ICM | Queued compress (${headline}, ~${formatTokenCount(plannedTokens)} planned)`
    } else {
        message = `▣ ICM | Queued compress (${headline}, ~${formatTokenCount(plannedTokens)} planned)`

        const progressBar = formatProgressBar(
            totalMessages,
            startResult.messageIndex,
            endResult.messageIndex,
            25,
        )
        const headerTokens =
            removedTokens === null
                ? `~${formatTokenCount(summaryTokens)}`
                : `~${formatTokenCount(removedTokens, false)} → ~${formatTokenCount(summaryTokens)}`
        message += `\n\n▣ Queued compress (${headerTokens} planned) ${progressBar}`
        message += `\n→ Topic: ${topic}`
        if (consolidatedBlocks === 0) {
            message += `\n→ Items: ${messageIds.length} messages`
            if (toolIds.length > 0) {
                message += ` and ${toolIds.length} tools queued`
            } else {
                message += ` queued`
            }
        } else {
            // A consolidation names only its nonzero parts, each in its own number.
            const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`
            const live = [
                ...(messageIds.length > 0 ? [count(messageIds.length, "message")] : []),
                ...(toolIds.length > 0 ? [count(toolIds.length, "tool")] : []),
            ]
            const blocks = `${count(consolidatedBlocks, "earlier block")} consolidated`
            message += `\n→ Items: ${live.length > 0 ? `${live.join(" and ")} queued; ${blocks}` : blocks}`
        }
        if (preservedCount > 0) {
            message += `; ${preservedCount} ${preservedCount === 1 ? "tool" : "tools"} preserved`
        }
        if (config.tools.compress.showCompression) {
            message += `\n→ Compression: ${summary}`
        }
    }

    if (config.manageNotificationType === "toast") {
        let toastMessage = message
        if (config.tools.compress.showCompression) {
            const truncatedSummary = truncateToastSummary(summary)
            if (truncatedSummary !== summary) {
                toastMessage = toastMessage.replace(
                    `\n→ Compression: ${summary}`,
                    `\n→ Compression: ${truncatedSummary}`,
                )
            }
        }
        toastMessage =
            config.manageNotification === "minimal" ? toastMessage : truncateToastBody(toastMessage)

        await client.tui.showToast({
            body: {
                title: "ICM: Compress Notification",
                message: toastMessage,
                variant: "info",
                duration: 5000,
            },
        })
        return true
    }

    await sendIgnoredMessage(client, sessionId, message, params, logger)
    return true
}

export async function sendDistillNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    successes: {
        ref: string
        /** CP-040 §3.5.2 — absent for an async-callback region; see `formatDistilledItemsList`. */
        callID?: string
        description: string
        tokensSaved: number
        originalTokens: number
        replacementTokens: number
    }[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory: string,
    params: any,
): Promise<boolean> {
    if (config.manageNotification === "off") {
        return false
    }
    if (successes.length === 0) {
        return false
    }

    const plannedTokens = successes.reduce((sum, s) => sum + s.tokensSaved, 0)
    const targetLabel = `${successes.length} ${successes.length === 1 ? "target" : "targets"}`
    let message = `▣ ICM | Queued extract-distill (${targetLabel}, ~${formatTokenCount(plannedTokens)} planned)`

    if (config.manageNotification !== "minimal") {
        const beforeTotal = successes.reduce((sum, s) => sum + s.originalTokens, 0)
        const afterTotal = successes.reduce((sum, s) => sum + s.replacementTokens, 0)
        const distilledStr = `~${formatTokenCount(beforeTotal, false)} → ~${formatTokenCount(afterTotal)}`
        message += `\n\n▣ Queued extract-distill (${distilledStr} planned)`
        const itemLines = formatDistilledItemsList(successes, toolMetadata, workingDirectory)
        message += "\n" + itemLines.join("\n")
    }

    if (config.manageNotificationType === "toast") {
        const toastMessage =
            config.manageNotification === "minimal" ? message : truncateToastBody(message)
        await client.tui.showToast({
            body: {
                title: "ICM: Extract-Distill Notification",
                message: toastMessage,
                variant: "info",
                duration: 5000,
            },
        })
        return true
    }

    await sendIgnoredMessage(client, sessionId, message, params, logger)
    return true
}

/**
 * CP-ctx-094 C-5: what an explicit application recovered as ICM credits it, for the operator's receipt: what the
 * execute credited the count with (`creditedRelief`, set at `tools/execute.ts` install): on v2 the installed
 * adjustment's guarded credit, as the valuation states it (never that adjustment's pre/post pair, which partitions
 * the raw total: r10 review B2). `null` - the receipt then states no amount - where nothing was credited (no count).
 */
export function executeReceiptRecovered(applied: Pick<ApplyStagedQueueResult, "creditedRelief">): number | null {
    const value = applied.creditedRelief
    return typeof value === "number" && Number.isFinite(value) ? value : null
}

export async function sendExecuteNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    applied: ApplyStagedQueueResult,
    params: any,
    /**
     * CP-036 §7.4 — passed explicitly rather than read from `state.resetActive`, which
     * `completeAppliedReset` has already cleared by the time this runs.
     */
    completedReset: boolean,
    /**
     * Approximate tokens of the execute call's `continuity` addendum (`continuityTokenCount`);
     * `null` or omitted renders no line. The addendum stays in context with the call, so the
     * operator sees what it adds beside the queue's net change.
     */
    continuityTokens: number | null = null,
): Promise<boolean> {
    if (config.manageNotification === "off") {
        return false
    }

    const groups = ["prune", "extract-distill", "compress"].flatMap((toolName) => {
        const group = applied.perOpSummaries.filter((summary) => summary.tool === toolName)
        if (group.length === 0) return []
        const before = group.reduce((sum, summary) => sum + (summary.beforeTokens ?? 0), 0)
        const after = group.reduce((sum, summary) => sum + summary.afterTokens, 0)
        return [`${toolName} ${group.length} (~${formatTokenCount(before, false)}→~${formatTokenCount(after, false)})`]
    })
    // CP-ctx-094 (Sean, November 26): the operator reads what the agent's overflow directive says of an applied
    // queue, in its words: the capacity ICM credited, `~X tokens recovered`, or `no capacity recovered` when it
    // credited none (a summary longer than what it replaced, or removed reasoning on Anthropic-family and unknown
    // routes, CP-ctx-084), and no amount when that is unknown. Replaces CP-ctx-085's signed net content change.
    const recovered = executeReceiptRecovered(applied)
    const net = recovered === null ? null
        : recovered > 0 ? `~${formatTokenCount(recovered)} recovered`
        : "no capacity recovered"
    const sessionTotalManaged = Math.max(0, state.stats.totalManageTokens)
    let message = `Executed management queue — ${applied.opCount} ops: ${groups.join(" · ")}${net ? ` — ${net}` : ""}; session total ~${formatTokenCount(sessionTotalManaged)} managed.`

    if (continuityTokens !== null) {
        message += `\ncontinuity: ~${formatTokenCount(continuityTokens)}`
    }

    // CP-036 §7.4 — the out-of-model execute telemetry gains the completion fact. Appended
    // BEFORE the branch so both channels carry it; the agent learns it from the tool RESULT
    // instead (`buildExecuteResult`), which is a different surface for a different reader.
    if (completedReset) {
        message += "\nIn-session reset completed."
    }

    if (config.manageNotificationType === "toast") {
        await client.tui.showToast({
            body: {
                title: "ICM: Execute Management Notification",
                message,
                variant: "info",
                duration: 5000,
            },
        })
        return true
    }

    const title = `ICM · Executed management queue: ${applied.opCount} ${applied.opCount === 1 ? "op" : "ops"}${net ? `, ${net}` : ""}`
    await sendIgnoredMessage(client, sessionId, message, params, logger, title)
    return true
}

/** A receipt's one-line chat title (Q-AT): the first sentence of its
 * own headline, about what it holds. Frame lines are skipped; `▣ ICM | X` and `[ICM] X` read
 * `ICM · X`; a sentence that already names ICM stands as written. The body keeps the full text. */
export function receiptTitle(text: string): string {
    const first = (line: string) => /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line
    for (const raw of text.split("\n")) {
        const line = raw.replace(/[\u2500-\u257F]/g, "").replace(/^\s*▣\s*/, "").trim()
        if (!/\p{L}/u.test(line)) continue
        const tagged = /^(?:ICM \||\[ICM\]) /.exec(line)
        if (tagged) return `ICM · ${first(line.slice(tagged[0].length))}`
        return /^ICM\b/.test(line) ? first(line) : `ICM · ${first(line)}`
    }
    return "ICM receipt"
}

/** A note's body under a title `receiptTitle` drew from it. The chat row shows the title above the
 * body, so a first line the title states in full is left out with the blank lines after it. A
 * frame-led report, a headline holding more than the title's one sentence, and a text that is its
 * own title (one row, nothing to expand) keep their whole text. The chat and toast channels are
 * unchanged: there the text is the whole receipt. */
export function receiptNoteBody(text: string): string {
    const lines = text.split("\n")
    if (/[\u2500-\u257F]/.test(lines[0]) || receiptTitle(text) === text.trim()) return text
    const headline = lines[0].replace(/^\s*▣\s*/, "").trim()
    const tagged = /^(?:ICM \||\[ICM\]) /.exec(headline)
    const sentence = tagged ? headline.slice(tagged[0].length) : headline
    if (!/\p{L}/u.test(sentence) || (/^.*?[.!?](?=\s|$)/.exec(sentence)?.[0] ?? sentence) !== sentence) return text
    let next = 1
    while (next < lines.length && lines[next].trim() === "") next++
    return lines.slice(next).join("\n")
}

export async function sendIgnoredMessage(
    client: any,
    sessionID: string,
    text: string,
    params: any,
    logger: Logger,
    /** The collapsed chat title where the host keeps receipts as user-only notes; else unused. */
    title?: string,
): Promise<void> {
    // Q-AT: a host that stores user-only notes (ICM 3.x's clients) keeps the report as one
    // titled note: in chat for the operator, never model input. The v1 host has no `note`.
    if (typeof client.session?.note === "function") {
        try {
            await client.session.note(title === undefined
                ? { sessionID, title: receiptTitle(text), body: receiptNoteBody(text) }
                : { sessionID, title, body: text })
        } catch (error: any) {
            logger.error("Failed to send notification", { error: error?.message ?? String(error) })
        }
        return
    }
    const agent = params.agent || undefined
    const variant = params.variant || undefined
    const model =
        params.providerId && params.modelId
            ? {
                  providerID: params.providerId,
                  modelID: params.modelId,
              }
            : undefined

    try {
        await client.session.prompt({
            path: {
                id: sessionID,
            },
            body: {
                noReply: true,
                agent: agent,
                model: model,
                variant: variant,
                parts: [
                    {
                        type: "text",
                        text: text,
                        ignored: true,
                    },
                ],
            },
        })
    } catch (error: any) {
        logger.error("Failed to send notification", { error: error.message })
    }
}
