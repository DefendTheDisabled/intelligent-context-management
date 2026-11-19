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
 * The 3.x text (CP-ctx-074 2.12, C-27). Undo follows Core's record lifecycle (CP-ocp-097 3.7): a
 * revert deletes rows from its boundary on and every record whose author row went, so management
 * goes with the message it is attached to, not with the time it was applied. execute-management
 * attaches to its tool call; a sweep (`operator`) and an overflow-applied queue (`preparation`,
 * the loaded tail) attach to the newest row that is neither an unfinished assistant nor a
 * user-only note. A completed compaction leaves earlier records recorded and unshown until a
 * revert past it. The switch-off forms are Part 2's handover and return (2.20;
 * context-management:2482); ICM's configuration is read at setup, hence the restart.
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
    // M3d's line (its report, P6); the route is lib/hooks.ts's `import` branch.
    lines.push("  /icm import [--apply] [<packet>]")
    lines.push("                         Convert this session's v1 ICM state (dry run unless")
    lines.push("                         --apply); create the packet with")
    lines.push("                         scripts/v2/v1-import-extract.ts")
    lines.push("  !icm-cmd version       The loaded packet's ICM version, the commit it was")
    lines.push("                         built from and its host pin, the acf-opencode commit")
    lines.push("                         whose context API it was made against (run in this")
    lines.push("                         session's ! shell; /icm version shows this help)")
    lines.push("")
    lines.push("  /undo removes management (compress, prune, extract-distill, /icm sweep)")
    lines.push("  together with the message it is attached to; management attached to")
    lines.push("  messages you keep stays. Edits that execute-management applies attach to")
    lines.push("  its tool call. A sweep attaches to the newest stored message that is not")
    lines.push("  an unfinished reply or a user-only note; queued edits that overflow")
    lines.push("  protection applies attach to the newest such message the request had")
    lines.push("  loaded. Undo through the attached message to remove them.")
    lines.push("")
    lines.push("  ICM replaces OpenCode's compaction in the sessions it manages, so /compact")
    lines.push("  is disabled there. To use compaction instead, turn ICM off: remove every")
    lines.push("  ICM plugin entry (and any auto-discovered installation), add \"-icm\" to a")
    lines.push("  project's plugin list, or set \"enabled\": false in icm.jsonc; then restart")
    lines.push("  OpenCode so it loads the change. Each managed session moves to compaction")
    lines.push("  at its next use, though an unfinished reply can defer it. If OpenCode")
    lines.push("  cannot confirm the switch-off, the session stays managed. Check any")
    lines.push("  status notice for the cause, or restore a working ICM installation and")
    lines.push("  set \"enabled\": false. Turning ICM back on returns the sessions it")
    lines.push("  accepts at their next use. Compaction keeps earlier management recorded,")
    lines.push("  and /undo back past a compaction restores it.")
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
