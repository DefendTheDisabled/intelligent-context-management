/**
 * ICM Help command handler.
 * Shows available ICM commands and their descriptions.
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../token-utils"

export interface HelpCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

function formatHelpMessage(): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      ICM Commands                         │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("  /icm help              Show this list")
    lines.push("  /icm context           Show token usage breakdown for current session")
    lines.push("  /icm stats             Show ICM management statistics")
    lines.push("  /icm sweep [n]         Remove tools since last user message, or last n tools")
    lines.push("                         (immediate; not queued; coarse undo only)")
    lines.push("")
    lines.push("  Undo: after your next message, /undo can restore ICM output revisions and")
    lines.push("  ordinary compressions to their prior form. Refinements and earlier summaries")
    lines.push("  come back exactly; messages come back as OpenCode currently holds them.")
    lines.push("  Compressions made before this version, /icm sweep, and cleared queues are")
    lines.push("  not exactly restorable; full compaction retires undo history.")
    lines.push("")

    return lines.join("\n")
}

export async function handleHelpCommand(ctx: HelpCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages } = ctx

    const message = formatHelpMessage()

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Help command executed")
}
