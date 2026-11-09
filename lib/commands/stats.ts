/**
 * ICM Stats command handler.
 * Shows management statistics for the current session and all-time totals.
 */

import { buildManagementActiveView } from "../messages/target-classification"
import { deriveCurrentCompressionSnapshot } from "../state/current-compression"
import { activeManagedCallIds } from "../state/output-authority-candidate-render"
import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"
import { loadAllSessionStatsFromCounters, type CounterAggregatedStats } from "../state/persistence"
import { getCurrentParams } from "../token-utils"
import { deriveCommandCompressionView } from "./message-counts"
import { LEGACY_STATS_EPOCH } from "../state/ordinary-counter-epoch"

export interface StatsCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
    /** The saved-session aggregate. Default: v1's durable sidecar counters. `null`: the host has no
     * all-session counter reader (OpenCode v2 keeps counters in each session's Core context
     * state), so the block is omitted rather than reporting sidecars this host never writes. */
    loadAllTime?: ((epoch: string) => Promise<CounterAggregatedStats>) | null
}

function formatStatsMessage(
    sessionTokens: number,
    sessionTools: number,
    sessionMessages: number | null,
    allTime: CounterAggregatedStats | null,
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
    lines.push(`  Cumulative tokens managed: ~${formatTokenCount(sessionTokens)}`)
    lines.push(`  Active managed tool outputs: ${sessionTools}`)
    lines.push(`  Messages omitted now: ${sessionMessages === null ? "unavailable" : sessionMessages}`)
    const lastMgmt = lastManagementTimestamp
        ? new Date(lastManagementTimestamp).toISOString()
        : "none"
    lines.push(`  Last managed:    ${lastMgmt}`)
    if (allTime === null) return lines.join("\n")
    lines.push("")
    // The all-time block reports DURABLE COUNTERS only. `totalManageTokens` is written at
    // application time, so summing it needs no host round-trip and no certified replay. The two
    // figures that were here before — active managed tool outputs and messages omitted now — are
    // not counters: each required reading every session's raw messages back from the host and
    // re-certifying its graph, which is what made this command scale with the whole corpus. They
    // remain exact for THIS session above, where the state is already in memory.
    lines.push("Saved sessions (summed from durable counters, not replay-certified):")
    lines.push("─".repeat(60))
    lines.push(`  Cumulative tokens managed: ~${formatTokenCount(allTime.totalTokens)}`)
    lines.push(`  Sessions included: ${allTime.sessionCount}`)
    // The exclusion gate is COUNTER METADATA only. Saying "saved state unreadable or invalid"
    // overclaimed: a session whose graph would fail certification, or whose transcript is gone
    // entirely, is deliberately INCLUDED here — its counters are still readable and still record
    // work it really did. Only a sidecar whose counters cannot be read is dropped.
    lines.push(`  Sessions excluded: ${allTime.unavailableSessionCount} (counter metadata unreadable or invalid)`)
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
    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const sessionTools = activeManagedCallIds(buildManagementActiveView(state, messages,
        compression.raw.orderedToolCallIds, undefined, compression)).size
    const sessionMessages = deriveCommandCompressionView(state, messages, compression).messagesOmittedNow

    // All-time totals from DURABLE COUNTERS: no `readRaw` per session, no graph certification.
    // The certified `loadAllSessionStats` is retained in `persistence.ts` as the only producer of
    // the evidenced tool/message counts and stays covered by its existing suites; this command no
    // longer pays that cost to print a token total that was already counter-derived.
    const selectedEpoch = state.stats.counterEpoch ?? LEGACY_STATS_EPOCH
    const load = ctx.loadAllTime === undefined
        ? (epoch: string) => loadAllSessionStatsFromCounters(logger, epoch)
        : ctx.loadAllTime
    const allTime = load ? await load(selectedEpoch) : null

    const message = formatStatsMessage(
        sessionTokens,
        sessionTools,
        sessionMessages,
        allTime,
        state.contextAwareness.lastManagementTimestamp,
        state.ordinaryCounterEpoch,
    )

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger, "ICM · Management statistics")

    logger.info("Stats command executed", {
        sessionTokens,
        sessionTools,
        sessionMessages,
        allTimeTokens: allTime?.totalTokens ?? null,
        allTimeSessions: allTime?.sessionCount ?? null,
        allTimeUnavailable: allTime?.unavailableSessionCount ?? null,
        selectedEpoch,
        omittedEpochSidecars: allTime?.omittedEpochSidecars ?? null,
    })
}
