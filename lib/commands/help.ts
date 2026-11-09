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

/**
 * The 3.x text (CP-ctx-074 2.12, C-27). Each claim is Core's record lifecycle (CP-ocp-097 3.7):
 * a revert deletes rows from its boundary on and every record whose author row went; an
 * `operator` author (a sweep) is bound to the newest finished row; a completed compaction leaves
 * earlier records recorded and unshown until a revert past it. The switch-off forms and
 * "next use" are Part 2's handover and return (2.20; context-management:2482).
 */
export function formatHelpMessage(): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      ICM Commands                         │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("  /icm help              Show this list")
    lines.push("  /icm context           Show token usage breakdown for current session")
    lines.push("  /icm stats             Show ICM management statistics")
    lines.push("  /icm sweep [n]         Remove tool outputs since your last message, or the")
    lines.push("                         last n (applied immediately, not queued)")
    // M3d: the `/icm import <session>` line (dry run; --apply converts once, 2.15) joins this
    // list with its dispatcher route; T-HELP's import case is a todo until then.
    lines.push("")
    lines.push("  /undo removes management (compress, prune, extract-distill, /icm sweep)")
    lines.push("  applied after the point you undo to, and keeps management applied before")
    lines.push("  it. A sweep belongs to the newest finished message when it ran, so /undo")
    lines.push("  back past that message removes the sweep.")
    lines.push("")
    lines.push("  ICM replaces OpenCode's compaction in the sessions it manages, so /compact")
    lines.push("  is disabled there. To use compaction instead, turn ICM off: remove it from")
    lines.push("  your plugin list, add \"-icm\" to a project's plugin list, or set")
    lines.push("  \"enabled\": false in icm.jsonc. Each managed session moves to compaction at")
    lines.push("  its next use; turning ICM back on returns the session to ICM at its next")
    lines.push("  use. Compaction keeps earlier management recorded, and /undo back past a")
    lines.push("  compaction restores it.")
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
