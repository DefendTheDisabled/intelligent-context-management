/** ICM 3.0.1 maintenance fixes, each with its control:
 * - TUI toasts and command reports follow a managed reconnect (the plugin context's `client` getter, acf-opencode V2-85);
 * - ICM's shell hook puts its command folder in PATH once (SAMS context-management:2992).
 * Time is mocked (`setTimeout` only), so every backoff and every "nothing more happens" check is deterministic. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import tui, { type IcmTuiContext } from "../tui"
import {
    followIcmEvent,
    resubscribeDelay,
    RESUBSCRIBE_INITIAL_MS,
    RESUBSCRIBE_MAX_MS,
    type IcmTuiEvents,
} from "../lib/host/tui-events"
import { createShellEnvironment, entriesWithoutShim } from "../lib/host/v2/shell"

// ---------------------------------------------------------------------------------------------------------------
// TUI: a fake window client whose event connection the test ends, as a managed reconnect does.

type Event = { data: Readonly<Record<string, unknown>> }
type Waiter = { resolve: (result: IteratorResult<Event>) => void; reject: (error: unknown) => void }
interface Stream { name: string; closed: boolean; push(event: Event): void; end(error?: unknown): void; iterable: AsyncIterable<Event> }

/** One window client. Its streams end when the test ends them (a connection ending) or the caller aborts. Without
 * `subscribe` it is an RPC handle offering only `events.on`. */
function fakeClient(options: { subscribe?: boolean } = {}) {
    const streams: Stream[] = []
    const calls = { subscribe: 0, on: 0 }
    function open(name: string, signal?: AbortSignal) {
        const queued: Event[] = [], waiting: Waiter[] = []
        let error: unknown
        const stream: Stream = {
            name,
            closed: false,
            push(event) {
                if (stream.closed) return
                const waiter = waiting.shift()
                if (waiter) waiter.resolve({ done: false, value: event })
                else queued.push(event)
            },
            end(failure) {
                if (stream.closed) return
                stream.closed = true
                error = failure
                for (const waiter of waiting.splice(0))
                    if (failure === undefined) waiter.resolve({ done: true, value: undefined })
                    else waiter.reject(failure)
            },
            iterable: {
                [Symbol.asyncIterator]() {
                    return {
                        next: () => {
                            const value = queued.shift()
                            if (value) return Promise.resolve({ done: false as const, value })
                            if (stream.closed)
                                return error === undefined ? Promise.resolve({ done: true as const, value: undefined }) : Promise.reject(error)
                            return new Promise<IteratorResult<Event>>((resolve, reject) => { waiting.push({ resolve, reject }) })
                        },
                        return: () => {
                            stream.end()
                            return Promise.resolve({ done: true as const, value: undefined })
                        },
                    }
                },
            },
        }
        signal?.addEventListener("abort", () => stream.end(), { once: true })
        streams.push(stream)
        return stream
    }
    const events: IcmTuiEvents = {
        on(name, handler) {
            calls.on++
            const stream = open(name)
            void (async () => { for await (const event of stream.iterable) handler(event) })().catch(() => {})
            return () => stream.end()
        },
    }
    if (options.subscribe ?? true)
        events.subscribe = (name, subscribeOptions) => {
            calls.subscribe++
            return open(name, subscribeOptions?.signal).iterable
        }
    return {
        calls,
        live: (name: string) => streams.filter((stream) => stream.name === name && !stream.closed),
        endAll: () => { for (const stream of streams) stream.end() },
        client: { rpc: () => ({ events }) },
    }
}
type Shown = { via: "toast" | "dialog"; message: string }
/** A window whose plugin context reads the current client through a getter (V2-85), or keeps one as data. Its command
 * dialog never closes, as when the operator leaves it open. */
function window(first: ReturnType<typeof fakeClient>, getter: boolean) {
    let current = first
    const shown: Shown[] = []
    const base = {
        location: { directory: "A", workspaceID: "one" },
        ui: {
            toast: { show: (value: { message: string }) => { shown.push({ via: "toast", message: value.message }) } },
            dialog: {
                alert: (value: { message: string }) => {
                    shown.push({ via: "dialog", message: value.message })
                    return new Promise<void>(() => {})
                },
            },
        },
    }
    const context = getter
        ? Object.defineProperty({ ...base }, "client", { get: () => current.client, enumerable: true }) as unknown as IcmTuiContext
        : { ...base, client: first.client } as unknown as IcmTuiContext
    return { context, shown, replace: (next: ReturnType<typeof fakeClient>) => { current = next } }
}
const scope = { directory: "A", workspaceID: "one" }
const toast = (message: string): Event => ({ data: { ...scope, message } })
const notice = (text: string): Event => ({ data: { ...scope, kind: "notice", text } })
const command = (text: string): Event => ({ data: { ...scope, kind: "command", text } })
/** Settles every pending promise chain; `setImmediate` is not mocked. */
const flush = async () => { for (let n = 0; n < 50; n++) await new Promise((done) => setImmediate(done)) }
const mockTime = (t: TestContext) => t.mock.timers.enable({ apis: ["setTimeout"] })

test("3.0.1 TUI: after a managed reconnect, toasts and reports arrive on the window's new client, once each", async (t) => {
    mockTime(t)
    const one = fakeClient(), two = fakeClient()
    const w = window(one, true)
    const dispose = tui.setup(w.context)
    t.after(dispose)
    assert.equal(typeof dispose, "function", "setup returns at once (no awaited RPC during first paint)")
    await flush()
    assert.equal(one.live("toast").length, 1)
    assert.equal(one.live("report").length, 1)
    assert.equal(one.calls.on, 0, "the reconnect-following path subscribes; it does not use events.on")
    one.live("toast")[0].push(toast("before"))
    one.live("report")[0].push(command("command before"))
    one.live("report")[0].push(notice("notice before"))
    await flush()
    assert.deepEqual(w.shown, [{ via: "toast", message: "before" }, { via: "dialog", message: "command before" },
        { via: "toast", message: "notice before" }], "a command dialog left open does not hold later reports")
    // The window reconnects to a moved service: its client is replaced and the old connection ends.
    w.replace(two)
    one.endAll()
    await flush()
    t.mock.timers.tick(RESUBSCRIBE_INITIAL_MS - 1)
    await flush()
    assert.equal(two.calls.subscribe, 0, "the retry waits out its backoff")
    t.mock.timers.tick(1)
    await flush()
    assert.equal(two.live("toast").length, 1)
    assert.equal(two.live("report").length, 1)
    two.live("toast")[0].push(toast("after"))
    two.live("report")[0].push(notice("notice after"))
    two.live("report")[0].push(command("command after"))
    await flush()
    assert.deepEqual(w.shown.slice(3), [{ via: "toast", message: "after" }, { via: "toast", message: "notice after" },
        { via: "dialog", message: "command after" }])
    assert.equal(one.live("toast").length + one.live("report").length, 0, "nothing still listens on the old client")
    assert.equal(one.calls.subscribe, 2)
    assert.equal(two.calls.subscribe, 2, "exactly one live subscription per event on the new client")
    t.mock.timers.tick(RESUBSCRIBE_MAX_MS * 2)
    await flush()
    assert.equal(w.shown.length, 6, "no duplicate delivery")
    dispose()
    await flush()
    assert.equal(two.live("toast").length + two.live("report").length, 0, "dispose ends the live subscriptions")
    t.mock.timers.tick(RESUBSCRIBE_MAX_MS * 2)
    await flush()
    assert.equal(one.calls.subscribe + two.calls.subscribe, 4, "dispose stops the loop: no later resubscription")
})

test("3.0.1 TUI CONTROL: a context that keeps its setup client (before V2-85) subscribes once with events.on, as 3.0.0 did", async (t) => {
    mockTime(t)
    const one = fakeClient(), two = fakeClient()
    const w = window(one, false)
    const dispose = tui.setup(w.context)
    t.after(dispose)
    assert.equal(one.calls.on, 2)
    assert.equal(one.calls.subscribe, 0)
    w.replace(two)
    one.endAll()
    await flush()
    t.mock.timers.tick(RESUBSCRIBE_MAX_MS * 2)
    await flush()
    assert.equal(one.calls.on + one.calls.subscribe + two.calls.on + two.calls.subscribe, 2, "no resubscription without the getter")
})

test("3.0.1 TUI CONTROL: a getter whose RPC events lack subscribe uses events.on once", async (t) => {
    mockTime(t)
    const one = fakeClient({ subscribe: false }), two = fakeClient({ subscribe: false })
    const w = window(one, true)
    const dispose = tui.setup(w.context)
    t.after(dispose)
    assert.equal(one.calls.on, 2)
    one.live("toast")[0].push(toast("delivered"))
    await flush()
    assert.deepEqual(w.shown, [{ via: "toast", message: "delivered" }])
    w.replace(two)
    one.endAll()
    await flush()
    t.mock.timers.tick(RESUBSCRIBE_MAX_MS * 2)
    await flush()
    assert.equal(one.calls.on + two.calls.on, 2, "no resubscription without subscribe")
})

test("3.0.1 TUI: resubscription backoff is 1 s doubling to 15 s, back to 1 s once a subscription delivers; dispose ends a wait", async (t) => {
    const waits: number[] = []
    let refuse = true, delivered = 0
    // Waits resolve at once, except the eighth, which only dispose ends.
    const wait = (ms: number, signal: AbortSignal) => {
        waits.push(ms)
        return new Promise<void>((resolve) => {
            if (waits.length >= 8) signal.addEventListener("abort", () => resolve(), { once: true })
            else resolve()
        })
    }
    const one = fakeClient()
    const events = () => {
        if (refuse && waits.length < 6) throw new Error("connection refused")
        refuse = false
        return one.client.rpc().events
    }
    const off = followIcmEvent(events, "toast", () => { delivered++ }, wait)
    t.after(off)
    await flush()
    assert.equal(one.live("toast").length, 1)
    assert.deepEqual(waits, [RESUBSCRIBE_INITIAL_MS, 2_000, 4_000, 8_000, RESUBSCRIBE_MAX_MS, RESUBSCRIBE_MAX_MS])
    one.live("toast")[0].push(toast("delivered"))
    await flush()
    assert.equal(delivered, 1)
    one.endAll()
    await flush()
    assert.equal(waits.length, 7)
    assert.equal(one.live("toast").length, 1)
    assert.equal(waits[6], RESUBSCRIBE_INITIAL_MS, "a subscription that delivered resets the backoff")
    one.endAll()
    await flush()
    assert.equal(waits.length, 8)
    assert.equal(waits[7], 2_000, "an ended subscription that delivered nothing doubles it")
    off()
    await flush()
    assert.equal(one.live("toast").length, 0)
    assert.equal(waits.length, 8, "dispose during a wait ends the loop")
    assert.equal(one.calls.subscribe, 2, "six refused attempts, then two subscriptions")
})

test("3.0.1 TUI: the real backoff wait ends at once on dispose, clearing its timer; without dispose it ends only at its time", async (t) => {
    mockTime(t)
    // Record the (mocked) timer each wait sets and the timers cleared.
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout
    const timers: unknown[] = [], cleared: unknown[] = []
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
        const timer = set(...args)
        timers.push(timer)
        return timer
    }) as typeof setTimeout
    globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => {
        cleared.push(timer)
        return clear(timer)
    }) as typeof clearTimeout
    t.after(() => { globalThis.setTimeout = set; globalThis.clearTimeout = clear })
    const stop = new AbortController()
    let ended = false
    void resubscribeDelay(RESUBSCRIBE_MAX_MS, stop.signal).then(() => { ended = true })
    await flush()
    assert.equal(ended, false)
    assert.equal(timers.length, 1, "PREMISE: the wait set one timer")
    stop.abort()
    await flush()
    assert.equal(ended, true, "dispose ends the wait without its timer")
    assert.equal(cleared.length === 1 && cleared[0] === timers[0], true, "dispose clears the wait's timer")
    const control = new AbortController()
    let timed = false
    void resubscribeDelay(RESUBSCRIBE_INITIAL_MS, control.signal).then(() => { timed = true })
    t.mock.timers.tick(RESUBSCRIBE_INITIAL_MS - 1)
    await flush()
    assert.equal(timed, false, "CONTROL: an undisposed wait lasts its time")
    t.mock.timers.tick(1)
    await flush()
    assert.equal(timed, true)
    // Through the loop: an ended subscription's real wait, then dispose; no later attempt however long time runs.
    const one = fakeClient()
    const off = followIcmEvent(() => one.client.rpc().events, "toast", () => {})
    t.after(off)
    await flush()
    one.endAll()
    await flush()
    off()
    t.mock.timers.tick(RESUBSCRIBE_MAX_MS * 2)
    await flush()
    assert.equal(one.calls.subscribe, 1)
})

// ---------------------------------------------------------------------------------------------------------------
// Shell hook: ICM's command folder once.

const coordinates = { url: "http://127.0.0.1:1", mint: () => "credential", runtime: "bun", cli: "cli.js", shim: "C:\\pkt\\bin\\" }
const source = { type: "tool" as const, sessionID: "ses_a", messageID: "msg_a", callID: "call_a" }
/** The PATH the hook gives a shell whose inherited PATH is `path` (unset when undefined). */
const hooked = (path: string | undefined, shim: string, platform: NodeJS.Platform) => {
    const key = platform === "win32" ? "Path" : "PATH"
    const event = { env: (path === undefined ? {} : { [key]: path }) as Record<string, string | undefined>, source }
    createShellEnvironment({ ...coordinates, shim }, () => true, platform, {})(event)
    return event.env[key]
}

test("3.0.1 shell: an inherited ICM command folder is removed before ICM's is put first; other entries keep their places", () => {
    assert.deepEqual(entriesWithoutShim("C:\\pkt\\bin;C:\\Windows;c:/pkt/bin/;\"C:\\pkt\\bin\";C:\\other\\bin", "C:\\pkt\\bin\\", "win32"),
        ["C:\\Windows", "C:\\other\\bin"], "quotes, either slash, trailing slashes and the drive letter's case")
    assert.deepEqual(entriesWithoutShim("C:\\pkt\\bin2;C:\\pkt\\bin\\sub;D:\\pkt\\bin;;C:\\Windows", "C:\\pkt\\bin\\", "win32"),
        ["C:\\pkt\\bin2", "C:\\pkt\\bin\\sub", "D:\\pkt\\bin", "", "C:\\Windows"], "CONTROL: look-alike folders and empty entries stay")
    assert.deepEqual(entriesWithoutShim("/pkt/bin:/usr/bin:/pkt/bin/:/PKT/bin:/pkt/bin2", "/pkt/bin/", "linux"),
        ["/usr/bin", "/PKT/bin", "/pkt/bin2"], "POSIX compares case-sensitively")
    assert.deepEqual(entriesWithoutShim(undefined, "/pkt/bin", "linux"), [])
    assert.deepEqual(entriesWithoutShim("", "/pkt/bin", "linux"), [])
    // Through the hook.
    assert.equal(hooked("C:\\pkt\\bin\\;C:\\Windows;C:\\pkt\\bin", "C:\\pkt\\bin\\", "win32"), "C:\\pkt\\bin\\;C:\\Windows")
    const once = hooked("C:\\pkt\\bin\\;C:\\Windows;C:\\pkt\\bin", "C:\\pkt\\bin\\", "win32")
    assert.equal(hooked(once, "C:\\pkt\\bin\\", "win32"), once, "a shell started from an ICM shell gets the same PATH, not one more copy")
    assert.equal(hooked("/usr/bin", "/pkt/bin/", "linux"), "/pkt/bin/:/usr/bin", "CONTROL: without an inherited copy the shim is prepended as before")
    assert.equal(hooked(undefined, "/pkt/bin", "linux"), "/pkt/bin", "CONTROL: an unset PATH gets the shim alone, as before")
    assert.equal(hooked("", "/pkt/bin", "linux"), "/pkt/bin", "CONTROL: an empty PATH gets the shim alone, as before")
    assert.equal(hooked("::", "/pkt/bin", "linux"), "/pkt/bin:::", "CONTROL: empty entries stay, as before (3.0.0: shim + ':' + '::')")
})

test("3.0.1 shell: Windows keeps distinct folders that only whitespace or folder-name case folding would equate with the shim", () => {
    // No copy of the shim is inherited, so each PATH must be exactly 3.0.0's: the shim, then the original.
    for (const original of [
        "C:\\pkt\\bin\u00a0;C:\\Windows", // a trailing no-break space: a different folder
        "C:\\pkt\\bin  ;C:\\Windows", // trailing ASCII spaces: kept, a missed alias rather than a guess
        "C:\\p\u212at\\bin;C:\\Windows", // KELVIN SIGN, which full Unicode lowercasing turns into an ASCII k
        "C:\\pkt\\b\u0130n;C:\\Windows", // LATIN CAPITAL LETTER I WITH DOT ABOVE
        "C:\\pkt\\bin\t;C:\\Windows",
        "C:\\PKT\\bin;C:\\Windows", // folder-name case: distinct in a case-sensitive NTFS folder
        "C:\\pkt\\BIN;C:\\Windows",
    ])
        assert.equal(hooked(original, "C:\\pkt\\bin", "win32"), `C:\\pkt\\bin;${original}`, JSON.stringify(original))
})

test("3.0.1 shell: POSIX keeps a distinct name ending in a space and a sole remaining empty (current-directory) entry", () => {
    assert.equal(hooked("/pkt/bin:/pkt/bin :/usr/bin", "/pkt/bin", "linux"), "/pkt/bin:/pkt/bin :/usr/bin",
        "'/pkt/bin ' is a different folder on POSIX")
    assert.equal(hooked("/pkt/bin:", "/pkt/bin", "linux"), "/pkt/bin:", "the empty entry after the removed copy stays")
    assert.equal(hooked(":/pkt/bin", "/pkt/bin", "linux"), "/pkt/bin:", "a leading empty entry stays too")
})
