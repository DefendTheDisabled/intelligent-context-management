import type { Logger } from "../logger"
import type { SessionState } from "../state"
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

export type ManageReason = "completion" | "noise" | "extraction"
export const MANAGE_REASON_LABELS: Record<ManageReason, string> = {
    completion: "Task Complete",
    noise: "Noise Removal",
    extraction: "Extraction",
}

function buildMinimalMessage(
    state: SessionState,
    reason: ManageReason | undefined,
    distillation: string[] | undefined,
    showDistillation: boolean,
): string {
    const extractedTokens = countDistillationTokens(distillation)
    const extractedSuffix =
        extractedTokens > 0 ? ` (distilled ${formatTokenCount(extractedTokens)})` : ""
    const reasonSuffix = reason && extractedTokens === 0 ? ` — ${MANAGE_REASON_LABELS[reason]}` : ""
    let message =
        formatStatsHeader(state.stats.totalManageTokens, state.stats.manageTokenCounter) +
        reasonSuffix +
        extractedSuffix

    return message + formatExtracted(showDistillation ? distillation : undefined)
}

function buildDetailedMessage(
    state: SessionState,
    reason: ManageReason | undefined,
    managedToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory: string,
    distillation: string[] | undefined,
    showDistillation: boolean,
): string {
    let message = formatStatsHeader(state.stats.totalManageTokens, state.stats.manageTokenCounter)

    if (managedToolIds.length > 0) {
        const manageTokenCounterStr = `~${formatTokenCount(state.stats.manageTokenCounter)}`
        const extractedTokens = countDistillationTokens(distillation)
        const extractedSuffix =
            extractedTokens > 0 ? `, distilled ${formatTokenCount(extractedTokens)}` : ""
        const reasonLabel =
            reason && extractedTokens === 0 ? ` — ${MANAGE_REASON_LABELS[reason]}` : ""
        message += `\n\n▣ Pruning (${manageTokenCounterStr}${extractedSuffix})${reasonLabel}`

        const itemLines = formatManagedItemsList(managedToolIds, toolMetadata, workingDirectory)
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

export async function sendUnifiedNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    managedToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    reason: ManageReason | undefined,
    params: any,
    workingDirectory: string,
    distillation?: string[],
): Promise<boolean> {
    const hasManaged = managedToolIds.length > 0
    if (!hasManaged) {
        return false
    }

    if (config.manageNotification === "off") {
        return false
    }

    const showDistillation = config.tools.distill.showDistillation

    const message =
        config.manageNotification === "minimal"
            ? buildMinimalMessage(state, reason, distillation, showDistillation)
            : buildDetailedMessage(
                  state,
                  reason,
                  managedToolIds,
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
    params: any,
): Promise<boolean> {
    if (config.manageNotification === "off") {
        return false
    }

    let message: string

    if (config.manageNotification === "minimal") {
        message = formatStatsHeader(state.stats.totalManageTokens, state.stats.manageTokenCounter)
    } else {
        message = formatStatsHeader(state.stats.totalManageTokens, state.stats.manageTokenCounter)

        const manageTokenCounterStr = `~${formatTokenCount(state.stats.manageTokenCounter)}`
        const progressBar = formatProgressBar(
            totalMessages,
            startResult.messageIndex,
            endResult.messageIndex,
            25,
        )
        message += `\n\n▣ Compressing (${manageTokenCounterStr}) ${progressBar}`
        message += `\n→ Topic: ${topic}`
        message += `\n→ Items: ${messageIds.length} messages`
        if (toolIds.length > 0) {
            message += ` and ${toolIds.length} tools condensed`
        } else {
            message += ` condensed`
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
    successes: { ref: string; callID: string; description: string; tokensSaved: number }[],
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

    // Parity with sendCompressNotification: header reads manageTokenCounter as THIS op's delta
    // (the caller fires this before folding it into totalManageTokens).
    let message = formatStatsHeader(state.stats.totalManageTokens, state.stats.manageTokenCounter)

    if (config.manageNotification !== "minimal") {
        const distilledStr = `~${formatTokenCount(state.stats.manageTokenCounter)}`
        message += `\n\n▣ Extract-distilling (${distilledStr})`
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

export async function sendIgnoredMessage(
    client: any,
    sessionID: string,
    text: string,
    params: any,
    logger: Logger,
): Promise<void> {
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
