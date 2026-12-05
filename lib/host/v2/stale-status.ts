import type { Logger } from "../../logger"

/**
 * CP-ctx-094 C-2 (Sean's DD-1): under stored delivery ICM writes its status while preparing request k, and Core first shows
 * it after response k. When response k's own execute-management applies a queue, that status describes the context
 * before the application yet reads as what the application left. ICM withdraws it, while it still waits in Core's inbox,
 * through Core's `session.withdrawNotice` (CP-ocp-124). This module holds the two pieces that need no driver state: the
 * seam adapter, and the test for the bare figure, the only text withdrawn (a notice with anything beside the figure,
 * such as a threshold sentence, is kept whole: CP-ctx-094 r10 review S1).
 */

/** Core's four answers, plus `failed` for an error, an unrecognized answer or an interrupted call (no outcome known). */
export type NoticeWithdrawOutcome = "withdrawn" | "delivered" | "absent" | "not-owner" | "failed"
export type NoticeWithdraw = (input: { sessionID: string; noticeID: string; key: string }) => Promise<NoticeWithdrawOutcome>

const OUTCOMES = new Set<unknown>(["withdrawn", "delivered", "absent", "not-owner"])
type WithdrawSeam = (input: { sessionID: string; noticeID: string; key: string }) => Promise<{ status?: unknown } | undefined>

/**
 * The adapter when the host carries the seam, detected by `typeof withdrawNotice === "function"` (the Promise adapter can
 * expose the property as undefined); `undefined` otherwise, so ICM behaves as before. Total: it awaits the call once,
 * contains every failure and never retries. A returned error means Core changed nothing; a call that never settles leaves
 * the outcome unknown, which ICM never reads as withdrawn (CP-ocp-124 P-8).
 */
export function createNoticeWithdraw(session: unknown, logger: Logger): NoticeWithdraw | undefined {
    const seam = (session as { withdrawNotice?: unknown } | undefined)?.withdrawNotice
    if (typeof seam !== "function") return undefined
    return async (input) => {
        try {
            const result = await (seam as WithdrawSeam).call(session, input)
            if (OUTCOMES.has(result?.status)) return result!.status as NoticeWithdrawOutcome
            logger.forSession(input.sessionID).warn("ICM notice withdrawal returned an unrecognized result", {
                key: input.key, status: String(result?.status) })
            return "failed"
        } catch (error) {
            logger.forSession(input.sessionID).warn("ICM notice withdrawal failed; the notice is left as it was", {
                key: input.key, error: error instanceof Error ? error.message : String(error) })
            return "failed"
        }
    }
}

/** `formatTopologyTokens`'s two forms: a whole count below 1,000, else thousands with one decimal. */
const TOKENS = String.raw`(?:\d+\.\dK|\d+)`
/**
 * Exactly `formatContextFigure`'s output (`lib/messages/inject.ts`): the used figure, the display ceiling, the percentage
 * and the optional headroom suffix, closing bracket last. Any threshold sentence extends the bracket and fails this.
 */
const BARE_STATUS = new RegExp(
    String.raw`^ICM · \[context: ~?${TOKENS}/${TOKENS} tokens \(~?\d+(?:\.\d+)?%\)` +
    String.raw`(?: \| ~${TOKENS} before model input limit(?:, ICM-derived estimate)?)?\]$`,
)

/** True only for a notice whose whole text is the bare status figure: one line, nothing else. */
export function isBareContextStatus(text: unknown): boolean {
    return typeof text === "string" && BARE_STATUS.test(text.trim()) && !text.trim().includes("\n")
}

/** The response row a preparation notice key names (`prep:<row>` or `prep:<row>:floor`), else undefined. */
export function preparationNoticeRow(key: string): string | undefined {
    return /^prep:([^:]+)(?::floor)?$/.exec(key)?.[1]
}
