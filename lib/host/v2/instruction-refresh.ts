import type { Logger } from "../../logger"

/**
 * CP-ctx-080 P5 (CP-ctx-074 §2.18, C-19): the agent's opt-in instruction refresh through Core's
 * `session.refreshInstructions` (CP-ocp-094, `acf-main-v2` `42a5a07612`). Detection is the seam's presence
 * (I-1); the adapter is total (I-2): it awaits the call once, contains every failure, never retries and never
 * falls back to compaction, a command, an HTTP route or S2. A reported failure can follow Core's durable commit
 * (R-3), so a failure says only that the refresh did not report success.
 */
export type InstructionRefreshOutcome = "refreshed" | "unchanged" | "failed"
export type InstructionRefresh = (sessionID: string) => Promise<InstructionRefreshOutcome>

/** I-5: each line answers the agent's own request; the queue result above it already gives the management verdict. */
export const INSTRUCTION_REFRESH_LINES: Readonly<Record<InstructionRefreshOutcome, string>> = {
    refreshed: "OpenCode refreshed its instruction sources; your next request carries the current copy.",
    unchanged: "No non-date instruction updates to consolidate; nothing refreshed.",
    failed: "Instruction refresh did not report success.",
}

/** I-4a: the argument's description, in every mode, only on a capable host. CP-ctx-080 owns the text. */
export const INSTRUCTION_REFRESH_DESCRIPTION =
    'Optional. Consider true when instruction updates have accumulated in your context. After your queue applies, or with an empty queue, OpenCode replaces the instruction copy at the start of your context with the current values it observed for this step and stops sending the earlier updates. It does not reread files, reload activated skill bodies or path-scoped instructions, or change agent or plugin text. The session-start line and the "Date is now" lines are kept. Your next request changes from its start, so the conversation can need reprocessing. With no non-date update to consolidate, nothing changes. Later instruction changes still arrive as updates.'

/** I-1: the activation report on an ACF host without the seam (one entry per activation). */
export const INSTRUCTION_REFRESH_ABSENT =
    "ICM: instruction refresh is unavailable; this OpenCode build has no session.refreshInstructions (acf-opencode v2.2.5-acf.1 or later). Without this OpenCode patch, instruction changes keep arriving as separate updates and agents cannot consolidate them."

type RefreshSeam = (input: { sessionID: string }) => Promise<{ status?: unknown; retired?: unknown } | undefined>

/** The adapter when the host carries the seam; `undefined` otherwise, so no argument and no prompt text appear. */
export function createInstructionRefresh(session: unknown, logger: Logger): InstructionRefresh | undefined {
    const seam = (session as { refreshInstructions?: unknown } | undefined)?.refreshInstructions
    if (typeof seam !== "function") return undefined
    return async (sessionID) => {
        const log = logger.forSession(sessionID)
        try {
            const result = await (seam as RefreshSeam).call(session, { sessionID })
            if (result?.status === "refreshed") {
                log.info("Instruction refresh", { result: "refreshed", retired: result.retired })
                return "refreshed"
            }
            if (result?.status === "unchanged") {
                log.info("Instruction refresh", { result: "unchanged" })
                return "unchanged"
            }
            log.warn("Instruction refresh returned an unrecognized result", { status: String(result?.status) })
            return "failed"
        } catch (error) {
            log.warn("Instruction refresh did not report success", {
                error: error instanceof Error ? error.message : String(error),
            })
            return "failed"
        }
    }
}
