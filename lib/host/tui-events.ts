/** The TUI plugin's subscriptions to ICM's RPC events (toasts and command reports). Dependency-free: tui.ts binds it to
 * the window's client. */

export type IcmEvent = { data: Readonly<Record<string, unknown>> }
export type IcmEventName = "toast" | "report"
export interface IcmTuiEvents {
    on(name: IcmEventName, handler: (event: IcmEvent) => void): () => void
    /** Ends when the client's event connection ends (a service death, move or restart). */
    subscribe?(name: IcmEventName, options?: { signal?: AbortSignal }): AsyncIterable<IcmEvent>
}

/** Resubscription backoff after a subscription ends: 1 s, doubling to at most 15 s, back to 1 s once one delivers. */
export const RESUBSCRIBE_INITIAL_MS = 1_000
export const RESUBSCRIBE_MAX_MS = 15_000

/** The default wait between attempts: resolves after `ms`, or at once when `signal` aborts, clearing its timer. */
export const resubscribeDelay = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        const done = () => {
            clearTimeout(timer)
            signal.removeEventListener("abort", done)
            resolve()
        }
        const timer = setTimeout(done, ms)
        signal.addEventListener("abort", done, { once: true })
    })

/** acf-opencode V2-85 makes the plugin context's `client` a getter for the window's current client. An RPC handle stays
 * with the client it was made from, and that client's event stream ends at a managed reconnect, so only a context with
 * the getter can follow the window to its new service. */
export const followsReconnect = (context: object) => {
    for (let object: object | null = context; object; object = Object.getPrototypeOf(object)) {
        const descriptor = Object.getOwnPropertyDescriptor(object, "client")
        if (descriptor) return typeof descriptor.get === "function"
    }
    return false
}

/** One live subscription to `name` at a time. Each attempt reads `events()` again, so after a managed reconnect it
 * subscribes on the window's new client; an ended or refused subscription retries after the bounded backoff. Events
 * published while no subscription is live are not replayed: a toast or report sent in that gap is missed. */
export function followIcmEvent(
    events: () => IcmTuiEvents,
    name: IcmEventName,
    handler: (event: IcmEvent) => void,
    wait: (ms: number, signal: AbortSignal) => Promise<void> = resubscribeDelay,
): () => void {
    const stop = new AbortController()
    void (async () => {
        let backoff = RESUBSCRIBE_INITIAL_MS
        while (!stop.signal.aborted) {
            try {
                for await (const event of events().subscribe!(name, { signal: stop.signal })) {
                    if (stop.signal.aborted) return
                    backoff = RESUBSCRIBE_INITIAL_MS
                    try {
                        handler(event)
                    } catch {
                        // One malformed event never ends the subscription.
                    }
                }
            } catch {
                // The connection ended with an error, or the subscription was refused: retried below.
            }
            if (stop.signal.aborted) return
            const ms = backoff
            backoff = Math.min(backoff * 2, RESUBSCRIBE_MAX_MS)
            await wait(ms, stop.signal)
        }
    })()
    return () => stop.abort()
}

/** Subscribes `handlers` and returns their disposer. With the context's client getter and RPC `subscribe`, each event
 * follows the window across reconnects; otherwise it subscribes once with `on`, as before V2-85. Never awaits. */
export function subscribeIcmEvents(
    context: object,
    events: () => IcmTuiEvents,
    handlers: Readonly<Record<IcmEventName, (event: IcmEvent) => void>>,
): () => void {
    const names = Object.keys(handlers) as IcmEventName[]
    const first = events()
    const unsubscribe =
        followsReconnect(context) && typeof first.subscribe === "function"
            ? names.map((name) => followIcmEvent(events, name, handlers[name]))
            : names.map((name) => first.on(name, handlers[name]))
    return () => {
        for (const off of unsubscribe) off()
    }
}
