import type { SessionState } from "../state/types"
import type { Logger } from "../logger"
import { preparationNoticeKey, type NoticeStoreResult } from "../request-context"

let everyStepWarningShown = false

export function warnStoredEveryStep(logger: Pick<Logger, "warn">): void {
    if (everyStepWarningShown) return
    everyStepWarningShown = true
    logger.warn(
        "contextAwareness.statusInjection: every-step is ignored under stored notice delivery",
    )
}

export function __resetStoredEveryStepWarningForTests(): void {
    everyStepWarningShown = false
}

export interface PreparedIcmNotice {
    /** All carrier blocks, in U1 then U2 order; the HOST adds the notice wrapper. */
    text: string
    key: string | null
    shown: Array<() => void>
}

/** One composition point, with no whitelist that could omit a later reset/guard disclosure. */
export function composeStoredNotice(
    state: SessionState,
    carrier: readonly string[],
    directives: readonly string[],
    shown: Array<() => void>,
): PreparedIcmNotice | undefined {
    const text = [...carrier, ...directives].join("\n")
    if (!text) return undefined
    return {
        text,
        key: preparationNoticeKey(state.requestContext),
        shown,
    }
}

/** P10: store the already-captured text once. Never render again, retry, or add request text. */
export async function storePreparedNotice(
    state: SessionState,
    notice: PreparedIcmNotice | undefined,
    logger: Pick<Logger, "debug" | "warn" | "error">,
): Promise<NoticeStoreResult | undefined> {
    const { store, responseID } = state.requestContext
    if (!store || !responseID) {
        logger.warn("Stored ICM notice delivery unavailable; no request-only content added", {
            missing:
                !store && !responseID ? "writer and responseID" : !store ? "writer" : "responseID",
        })
        return undefined
    }
    if (!notice || !notice.key) return undefined
    try {
        const result = await store({
            producer: "icm",
            key: notice.key,
            text: notice.text,
            kind: "event",
        })
        if (result === "stored" || result === "existing") {
            for (const shown of notice.shown) shown()
            logger.debug("ICM notice stored", { key: notice.key, result })
        } else if (result === "withheld") {
            // CP-ctx-094 C-2: never shown, so no first-sight or latch callback runs.
            logger.debug("ICM notice withheld", { key: notice.key })
        } else {
            logger.error("ICM notice storage refused", { key: notice.key, result })
        }
        return result
    } catch (error) {
        logger.error("ICM notice storage failed", {
            key: notice.key,
            error: error instanceof Error ? error.message : String(error),
        })
        return undefined
    }
}
