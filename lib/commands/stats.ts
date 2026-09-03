/**
 * ICM Stats command handler.
 * Shows management statistics for the current session and all-time totals.
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"
import { loadAllSessionStats, type AggregatedStats } from "../state/persistence"
import { getCurrentParams } from "../token-utils"
import { deriveCommandCompressionView } from "./message-counts"
import { LEGACY_STATS_EPOCH } from "../state/ordinary-counter-epoch"

export interface StatsCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

function formatStatsMessage(
    sessionTokens: number,
    sessionTools: number,
    sessionMessages: number | null,
    allTime: AggregatedStats,
    lastManagementTimestamp: number | null,
    ordinaryCounterEpoch: string | null,
): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                    ICM Statistics                         │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Session:")
    lines.push("─".repeat(60))
    lines.push(`  Tokens managed:  ~${formatTokenCount(sessionTokens)}`)
    lines.push(`  Tools managed:    ${sessionTools}`)
    lines.push(`  Messages omitted now: ${sessionMessages === null ? "unavailable" : sessionMessages}`)
    const lastMgmt = lastManagementTimestamp
        ? new Date(lastManagementTimestamp).toISOString()
        : "none"
    lines.push(`  Last managed:    ${lastMgmt}`)
    lines.push("")
    lines.push("All-time:")
    lines.push("─".repeat(60))
    lines.push(`  Tokens managed:  ~${formatTokenCount(allTime.totalTokens)}`)
    lines.push(`  Tools managed:    ${allTime.totalTools}`)
    lines.push(
        `  Distinct messages represented in retained compression history: ${allTime.totalMessages}`,
    )
    lines.push(`  Sessions:         ${allTime.sessionCount}`)
    lines.push(`  Numeric epoch:    ${allTime.selectedEpoch}`)
    lines.push(`  Other-epoch sidecars omitted: ${allTime.omittedEpochSidecars}`)
    if (ordinaryCounterEpoch !== null && ordinaryCounterEpoch !== allTime.selectedEpoch) {
        lines.push("  Current ordinary epoch is pending the next positive-credit stats reset.")
    }

    return lines.join("\n")
}

export async function handleStatsCommand(ctx: StatsCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages } = ctx

    // Session stats from in-memory state
    const sessionTokens = state.stats.totalManageTokens
    const sessionTools = state.manage.toolIds.size
    const sessionMessages = deriveCommandCompressionView(state, messages).messagesOmittedNow

    // All-time stats from storage files
    const selectedEpoch = state.stats.counterEpoch ?? LEGACY_STATS_EPOCH
    const allTime = await loadAllSessionStats(logger, selectedEpoch)

    const message = formatStatsMessage(
        sessionTokens,
        sessionTools,
        sessionMessages,
        allTime,
        state.contextAwareness.lastManagementTimestamp,
        state.ordinaryCounterEpoch,
    )

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Stats command executed", {
        sessionTokens,
        sessionTools,
        sessionMessages,
        allTimeTokens: allTime.totalTokens,
        allTimeTools: allTime.totalTools,
        allTimeMessages: allTime.totalMessages,
        selectedEpoch,
        omittedEpochSidecars: allTime.omittedEpochSidecars,
    })
}
