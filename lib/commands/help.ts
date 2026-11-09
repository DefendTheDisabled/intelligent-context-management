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
    lines.push("  After your next message, /undo can restore journal-backed output revisions.")
    lines.push("  For an ordinary compression created while this updated ICM is running, /undo")
    lines.push("  removes its summary and returns source messages as OpenCode still holds them.")
    lines.push("  A compression carried from older ICM state, or created on the degraded")
    lines.push("  no-commit path, may keep source messages omitted. Full compaction retires")
    lines.push("  undo history.")
    lines.push("")

    return lines.join("\n")
}

export async function handleHelpCommand(ctx: HelpCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages } = ctx

    const message = formatHelpMessage()

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger, "ICM · Commands")

    logger.info("Help command executed")
}
