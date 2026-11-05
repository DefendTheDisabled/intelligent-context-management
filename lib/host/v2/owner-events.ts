import type { Context } from "@opencode-v2/plugin"
import type { LifecycleLog } from "./lifecycle"

/** Core owns fork/revert/retirement/import/reconcile dispatch. The bus subscription
 * receives only the remaining event we handle; a move keeps the same session ID
 * and records. No second lifecycle implementation runs from session.* events. */
export function subscribeOwnerEvents(event: Context["event"], log: LifecycleLog) {
    const abort = new AbortController()
    const stream = event.subscribe({ types: ["session.moved"], signal: abort.signal })
    const done = (async () => {
        try {
            for await (const item of stream) {
                if (abort.signal.aborted) break
                log("ICM session moved; records retained", { sessionID: item.data.sessionID })
            }
        } catch (error) {
            if (!abort.signal.aborted) throw error
        }
    })()
    // Preserve the rejecting receipt without an unhandled background rejection.
    void done.catch((error) => log("ICM event subscription failed", { error }))
    return { done, dispose: async () => { abort.abort(); await done.catch(() => {}) } }
}
