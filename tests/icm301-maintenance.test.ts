/** ICM 3.0.1 maintenance fixes, each with its control:
 * - TUI toasts and command reports follow a managed reconnect (the plugin context's `client` getter, acf-opencode V2-85);
 * - a row capture whose figure was overtaken by a revision move keeps its row (SAMS context-management:2936);
 * - ICM's shell hook puts its command folder in PATH once (SAMS context-management:2992). */
import assert from "node:assert/strict"
import { test } from "node:test"
import tui, { type IcmTuiContext } from "../tui"
import { followIcmEvent, RESUBSCRIBE_INITIAL_MS, RESUBSCRIBE_MAX_MS, type IcmTuiEvents } from "../lib/host/tui-events"
import { createShellEnvironment, withoutShim } from "../lib/host/v2/shell"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { createA3Fixture, model as a3Model, tool as a3Tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"

// ---------------------------------------------------------------------------------------------------------------
// TUI: a fake window client whose event connection the test ends, as a managed reconnect does.

type Event = { data: Readonly<Record<string, unknown>> }
type Waiter = { resolve: (result: IteratorResult<Event>) => void; reject: (error: unknown) => void }
interface Stream { name: string; closed: boolean; push(event: Event): void; end(error?: unknown): void; iterable: AsyncIterable<Event> }

/** One window client. Its streams end when the test ends them (a connection ending) or the caller aborts. */
function fakeClient() {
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
        subscribe(name, options) {
            calls.subscribe++
            return open(name, options?.signal).iterable
        },
    }
    return {
        calls,
        live: (name: string) => streams.filter((stream) => stream.name === name && !stream.closed),
        endAll: () => { for (const stream of streams) stream.end() },
        client: { rpc: () => ({ events }) },
    }
}
/** A window whose plugin context reads the current client through a getter (V2-85), or keeps one as data. */
function window(first: ReturnType<typeof fakeClient>, getter: boolean) {
    let current = first
    const shown: unknown[] = []
    const base = {
        location: { directory: "A", workspaceID: "one" },
        ui: {
            toast: { show: (value: unknown) => { shown.push(value) } },
            dialog: { alert: async (value: unknown) => { shown.push(value) } },
        },
    }
    const context = getter
        ? Object.defineProperty({ ...base }, "client", { get: () => current.client, enumerable: true }) as unknown as IcmTuiContext
        : { ...base, client: first.client } as unknown as IcmTuiContext
    return { context, shown, replace: (next: ReturnType<typeof fakeClient>) => { current = next } }
}
const toast = (message: string): Event => ({ data: { directory: "A", workspaceID: "one", message } })
const until = async (predicate: () => boolean, ms = 5_000) => {
    const start = Date.now()
    while (!predicate()) {
        if (Date.now() - start > ms) assert.fail("timed out waiting for the condition")
        await new Promise((done) => setTimeout(done, 10))
    }
}

test("3.0.1 TUI: after a managed reconnect, toasts and reports arrive on the window's new client, once each", { timeout: 20_000 }, async () => {
    const one = fakeClient(), two = fakeClient()
    const w = window(one, true)
    const dispose = tui.setup(w.context)
    assert.equal(typeof dispose, "function", "setup returns at once (no awaited RPC during first paint)")
    await until(() => one.live("toast").length === 1 && one.live("report").length === 1)
    assert.equal(one.calls.on, 0, "the reconnect-following path subscribes; it does not use events.on")
    one.live("toast")[0].push(toast("before"))
    await until(() => w.shown.length === 1)
    // The window reconnects to a moved service: its client is replaced and the old connection ends.
    w.replace(two)
    one.endAll()
    await until(() => two.live("toast").length === 1 && two.live("report").length === 1, 4_000)
    two.live("toast")[0].push(toast("after"))
    two.live("report")[0].push({ data: { directory: "A", workspaceID: "one", kind: "notice", text: "report after" } })
    await until(() => w.shown.length === 3)
    assert.deepEqual(w.shown.map((value: any) => value.message), ["before", "after", "report after"])
    assert.equal(one.live("toast").length + one.live("report").length, 0, "nothing still listens on the old client")
    assert.equal(two.calls.subscribe, 2, "exactly one live subscription per event on the new client")
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(w.shown.length, 3, "no duplicate delivery")
    dispose()
    await until(() => two.live("toast").length === 0 && two.live("report").length === 0)
    const subscriptions = one.calls.subscribe + two.calls.subscribe
    await new Promise((done) => setTimeout(done, RESUBSCRIBE_INITIAL_MS + 200))
    assert.equal(one.calls.subscribe + two.calls.subscribe, subscriptions, "dispose stops the loop: no later resubscription")
})

test("3.0.1 TUI CONTROL: a context that keeps its setup client (before V2-85) subscribes once with events.on, as 3.0.0 did", { timeout: 10_000 }, async () => {
    const one = fakeClient(), two = fakeClient()
    const w = window(one, false)
    const dispose = tui.setup(w.context)
    assert.equal(one.calls.on, 2)
    assert.equal(one.calls.subscribe, 0)
    w.replace(two)
    one.endAll()
    await new Promise((done) => setTimeout(done, RESUBSCRIBE_INITIAL_MS + 300))
    assert.equal(one.calls.on + one.calls.subscribe + two.calls.on + two.calls.subscribe, 2, "no resubscription without the getter")
    dispose()
})

test("3.0.1 TUI: resubscription backoff is 1 s doubling to 15 s, back to 1 s once a subscription delivers; dispose ends a wait", async () => {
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
    await until(() => one.live("toast").length === 1)
    assert.deepEqual(waits, [RESUBSCRIBE_INITIAL_MS, 2_000, 4_000, 8_000, RESUBSCRIBE_MAX_MS, RESUBSCRIBE_MAX_MS])
    one.live("toast")[0].push(toast("delivered"))
    await until(() => delivered === 1)
    one.endAll()
    await until(() => waits.length === 7 && one.live("toast").length === 1)
    assert.equal(waits[6], RESUBSCRIBE_INITIAL_MS, "a subscription that delivered resets the backoff")
    one.endAll()
    await until(() => waits.length === 8)
    assert.equal(waits[7], 2_000, "an ended subscription that delivered nothing doubles it")
    off()
    await new Promise((done) => setTimeout(done, 20))
    assert.equal(one.live("toast").length, 0)
    assert.equal(waits.length, 8, "dispose during a wait ends the loop")
})

// ---------------------------------------------------------------------------------------------------------------
// Shell hook: ICM's command folder once.

test("3.0.1 shell: an inherited ICM command folder is removed before ICM's is put first; other entries keep their places", () => {
    assert.equal(withoutShim("C:\\pkt\\bin;C:\\Windows;c:/PKT/BIN/;\"C:\\pkt\\bin\";C:\\other\\bin", "C:\\pkt\\bin\\", "win32"),
        "C:\\Windows;C:\\other\\bin")
    assert.equal(withoutShim("C:\\pkt\\bin2;C:\\pkt\\bin\\sub;D:\\pkt\\bin;;C:\\Windows", "C:\\pkt\\bin\\", "win32"),
        "C:\\pkt\\bin2;C:\\pkt\\bin\\sub;D:\\pkt\\bin;;C:\\Windows", "CONTROL: look-alike folders and empty entries stay")
    assert.equal(withoutShim("/pkt/bin:/usr/bin:/pkt/bin/:/PKT/bin:/pkt/bin2", "/pkt/bin/", "linux"),
        "/usr/bin:/PKT/bin:/pkt/bin2", "POSIX compares case-sensitively")
    const coordinates = { url: "http://127.0.0.1:1", mint: () => "credential", runtime: "bun", cli: "cli.js", shim: "C:\\pkt\\bin\\" }
    const source = { type: "tool" as const, sessionID: "ses_a", messageID: "msg_a", callID: "call_a" }
    const event = { env: { Path: "C:\\pkt\\bin\\;C:\\Windows;C:\\pkt\\bin" } as Record<string, string | undefined>, source }
    createShellEnvironment(coordinates, () => true, "win32", {})(event)
    assert.equal(event.env.Path, "C:\\pkt\\bin\\;C:\\Windows")
    const again = { env: { Path: event.env.Path }, source }
    createShellEnvironment(coordinates, () => true, "win32", {})(again)
    assert.equal(again.env.Path, event.env.Path, "a shell started from an ICM shell gets the same PATH, not one more copy")
    const posix = { env: { PATH: "/usr/bin" } as Record<string, string | undefined>, source }
    createShellEnvironment({ ...coordinates, shim: "/pkt/bin/" }, () => true, "linux", {})(posix)
    assert.equal(posix.env.PATH, "/pkt/bin/:/usr/bin", "CONTROL: without an inherited copy the shim is prepended as before")
})

// ---------------------------------------------------------------------------------------------------------------
// Row capture: a figure overtaken by a revision move keeps its row (the CP-088 build's rollback finding).

const change = (config: any) => { config.tools.settings.appliedCallPlaceholders = true }

/** A real compress + same-row execute, so the next request's figure must price applied-call inputs. */
async function applied() {
    const h = await createA3Fixture({ change })
    await h.prepare("msg_rc_warm"); await h.complete("msg_rc_warm", 10100)
    const args = { topic: "primary evidence", content: { startId: "msg0001", endId: "msg0001",
        summary: "The primary evidence establishes the needed facts, with their rationale. ".repeat(40) } }
    const running = { type: "tool", id: "call_rc_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }
    await h.prepare("msg_rc_both")
    h.append({ id: "msg_rc_both", type: "assistant", agent: "build", model: a3Model, content: [a3Tool("call_rc_stage", "staged", "compress", args), running] })
    h.state().contextAwareness.managementPhaseActive = true
    await createCompressTool(h.toolContext).execute(args, h.invocation("msg_rc_both", "call_rc_stage"))
    assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_rc_both", "call_rc_exec"))), /^Executed: 1 op/)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete("msg_rc_both", 10200, [a3Tool("call_rc_stage", "staged", "compress", args),
        { ...running, state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] }, time: { created: 900, completed: 901 } }])
    return h
}
/** ICM's own state-only write, as its policy writer makes one: it moves the revision and changes no record. */
const stateOnly = async (h: A3Fixture) => {
    const view = await h.core.domain.view(h.sid, { presented: false })
    const result = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], state: view.state } as any)
    assert.ok(result.ok, "state-only write accepted")
}
const messages = (h: A3Fixture, from: number) => h.logs.slice(from).map((log: any) => log.message as string)
const SUPERSEDED = "ICM row capture figure superseded; the row proceeds without a figure"
const CONSUMED = "ICM row capture failed; row consumed"

/** While armed, a row capture's applied-call pricing read (`readAppliedCallAccounting`, reached from `policyFigure`) is
 * preceded once by a state-only write, so that read sees a revision past the accounting facts it was asked for: the
 * session revision moving while a row capture prices the request, as on the CP-088 build's rejecting-provider rollback. */
function overtakeCapturePricing(h: A3Fixture) {
    const original = h.context.view
    let armed = true, fired = false
    assert.ok(Reflect.set(h.context, "view", async (sessionID: any, options: any) => {
        const stack = String(new Error().stack)
        if (armed && options && Object.keys(options).length === 1 && options.presented === false &&
            stack.includes("readAppliedCallAccounting") && stack.includes("policyFigure")) {
            armed = false; fired = true
            await stateOnly(h)
        }
        return original.call(h.context, sessionID, options)
    }))
    return { fired: () => fired, restore: () => { armed = false; Reflect.set(h.context, "view", original) } }
}
const settle = async (h: A3Fixture) => {
    for (let n = 0; n < 200 && h.runtime.appliedCalls.status(h.sid).running; n++) await new Promise((done) => setTimeout(done, 1))
}
/** New applied-call activity after the latest reading: the live head superseded by an identical copy. */
async function reapply(h: A3Fixture) {
    const view = await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" })
    const head = view.records.find((entry: any) => !entry.retired && !entry.masked && entry.meta?.kind === "applied-call")
    assert.ok(head, "PREMISE: the session holds a live applied-call input")
    const copy = `${head.id}_again`
    const result = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "preparation" },
        records: [{ ...head.record, id: copy }], supersede: [{ by: copy, ids: [head.id] }] } as any)
    assert.ok(result.ok, JSON.stringify(result))
}

test("3.0.1 row capture: a figure overtaken while it priced the request keeps the row's policy step; CONTROL nothing moved", { timeout: 90_000 }, async () => {
    const run = async (moved: boolean) => {
        const h = await applied()
        try {
            await h.prepare("msg_rc_next"); await h.complete("msg_rc_next", 10300); await settle(h)
            await reapply(h)
            const from = h.logs.length
            const gate = moved ? overtakeCapturePricing(h) : undefined
            await h.prepare("msg_rc_after")
            gate?.restore()
            const logs = h.logs.slice(from) as any[]
            await h.complete("msg_rc_after", 10400); await settle(h)
            await h.prepare("msg_rc_later")
            return { fired: gate?.fired() ?? false, logs, after: h.logs.slice(from) as any[] }
        } finally { await h.close() }
    }
    const control = await run(false), moved = await run(true)
    assert.ok(moved.fired, "PREMISE: the row capture priced applied-call inputs, and the overtaking write ran inside that read")
    const superseded = moved.logs.filter((log) => log.message === SUPERSEDED)
    assert.equal(superseded.length, 1, `the capture's figure was overtaken: ${JSON.stringify(moved.logs.map((log) => log.message))}`)
    assert.match(String(superseded[0].data?.error), /applied-call view revision differs from the request/)
    assert.ok(!moved.after.some((log) => log.message === CONSUMED), "the row is not consumed")
    assert.equal(control.after.filter((log) => log.message === SUPERSEDED).length, 0)
    assert.ok(!control.after.some((log) => log.message === CONSUMED))
    // The policy step ran as in the control: the row's capture still reports its usage.
    const step = (logs: any[]) => logs.filter((log) => log.message === "Context usage updated").length
    assert.ok(step(control.logs) > 0, "PREMISE: the control's row capture reports its usage")
    assert.equal(step(moved.logs), step(control.logs), "the overtaken row's capture still reports its usage")
})