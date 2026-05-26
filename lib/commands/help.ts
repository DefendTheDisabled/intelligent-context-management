/**
 * ICM Help command handler.
 * Shows available ICM commands and their descriptions.
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../strategies/utils"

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
    lines.push("  /icm context           Show token usage breakdown for current session")
    lines.push("  /icm stats            Show ICM pruning statistics")
    lines.push("  /icm sweep [n]        Prune tools since last user message, or last n tools")
    lines.push("  /icm init-management  Enter management phase for context optimization")
    lines.push("  /icm promote <ref> [...]  Promote protected items to eligible for current phase")
    lines.push("  /icm reset            Initiate in-session reset (full context management)")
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
