import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { resolveInvokerBoundary } from "../lib/state/invoker-boundary.js"
import { runExclusive, __resetLanesForTests } from "../lib/state/mutation-lane.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

/**
 * CP-038 §2.6 QF-2 / §3.7 / §4.4 — item 1f: the `ICM_CALL_ID` invoker-boundary fence and
 * mutation-lane routing for CLI authority commands.
 */

const SESSION = "ses_fence"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function createSessionState(): any {
    const state = createRawSessionState()
    state.sessionId = SESSION
    state.agentName = "test-agent"
    return state
}

function toolPart(id: string, callID: string, tool = "bash"): any {
    return { type: "tool", id, callID, tool, state: { status: "running" } }
}

function assistantMessage(id: string, parts: any[]): any {
    return {
        info: { id, sessionID: SESSION, role: "assistant", time: { created: Date.now() } },
        parts,
    }
}

/** The ordinary shape: one Bash tool call, resolvable. */
function invokerMessages(callID = "call_bash_1"): any[] {
    return [assistantMessage("msg_a", [toolPart("prt_bash_1", callID)])]
}

// --- IPC harness -----------------------------------------------------------
//
// `createIcmIpcServer` requires `Bun.serve`, so the suite stubs it to capture the real
// `fetch` handler. This exercises the ACTUAL production request path — auth, payload
// validation, the fence, and lane routing — rather than a reimplementation of it.

interface Harness {
    request: (body: unknown, token?: string) => Promise<Response>
    stop: () => void
}

type FetchHandler = (req: Request) => Response | Promise<Response>

function startHarness(state: any, messages: any[], config = deepCloneConfig(defaultConfig)): Harness {
    const priorBun = (globalThis as any).Bun
    // Held in a box: assigning a bare `let` from inside the `serve` callback lets TS's
    // control-flow analysis narrow it to `null` at the read below (it cannot prove the
    // callback ran), which then narrows to `never` after the assertion.
    const box: { fetch: FetchHandler | null } = { fetch: null }
    ;(globalThis as any).Bun = {
        serve(options: any) {
            box.fetch = options.fetch
            return { port: 9999, unref() {}, stop() {} }
        },
    }

    const server = createIcmIpcServer({
        client: {
            session: {
                messages: async () => ({ data: messages }),
            },
        },
        sessions: new Map([[SESSION, state]]),
        config,
        logger: noopLogger,
    })

    const fetchHandler = box.fetch
    assert.ok(fetchHandler, "Bun.serve stub captured the fetch handler")

    return {
        request: (body: unknown, token = server.token) =>
            Promise.resolve(
                fetchHandler(
                    new Request("http://127.0.0.1:9999/command", {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${token}`,
                            "content-type": "application/json",
                        },
                        body: JSON.stringify(body),
                    }),
                ),
            ),
        stop: () => {
            ;(globalThis as any).Bun = priorBun
        },
    }
}

/** A management phase with three staged operations — `queue-clear`'s observable effect. */
function stagedState(): any {
    const state = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    stageOperation(state, {
        tool: "prune",
        callIDs: ["call-prune-a"],
        plannedDelta: 100,
        origins: new Map(),
    })
    stageOperation(state, {
        tool: "extract-distill",
        callID: "call-distill",
        replacementText: "distilled text",
        originalTokens: 200,
        replacementTokens: 20,
        plannedDelta: 180,
        origins: new Map(),
    })
    return state
}

describe("CP-038 1f — invoker boundary resolution (QF-2)", () => {
    it("resolves the unique Bash tool-call part naming the invoking callID", () => {
        const boundary = resolveInvokerBoundary(invokerMessages("call_x"), "call_x")
        assert.deepEqual(boundary, {
            kind: "tool-call",
            messageId: "msg_a",
            partId: "prt_bash_1",
            callId: "call_x",
        })
    })

    it("fails closed when the boundary is absent — cleanup removed it, or it never existed", () => {
        assert.equal(resolveInvokerBoundary(invokerMessages("call_x"), "call_gone"), null)
        assert.equal(resolveInvokerBoundary([], "call_x"), null)
    })

    it("fails closed on an empty callID rather than matching a part with no callID", () => {
        const messages = [assistantMessage("msg_a", [{ type: "tool", id: "p", tool: "bash" }])]
        assert.equal(resolveInvokerBoundary(messages, ""), null)
    })

    it("fails closed when two parts share the callID — 'the invoking call' would be undefined", () => {
        const messages = [
            assistantMessage("msg_a", [
                toolPart("prt_1", "call_dup"),
                toolPart("prt_2", "call_dup"),
            ]),
        ]
        assert.equal(resolveInvokerBoundary(messages, "call_dup"), null)
    })

    it("skips a matching part carrying no part id — with the positive control that adds one", () => {
        const idless = [
            assistantMessage("msg_a", [{ type: "tool", callID: "call_x", tool: "bash" }]),
        ]
        assert.equal(
            resolveInvokerBoundary(idless, "call_x"),
            null,
            "an unnamed part cannot serve as a boundary QF-4 could later re-find",
        )
        // Positive control: identical fixture, part id supplied → resolves. Without this the
        // null above could have come from the fixture being wrong in some other way.
        assert.ok(resolveInvokerBoundary(invokerMessages("call_x"), "call_x"))
    })

    it("ignores non-tool parts that happen to carry the callID field", () => {
        const messages = [
            assistantMessage("msg_a", [{ type: "text", id: "p", callID: "call_x", text: "hi" }]),
        ]
        assert.equal(resolveInvokerBoundary(messages, "call_x"), null)
    })
})

describe("CP-038 1f — the fence refuses authority commands before any mutation", () => {
    let harness: Harness | null = null

    beforeEach(() => {
        __resetLanesForTests()
    })

    afterEach(() => {
        harness?.stop()
        harness = null
    })

    it("POSITIVE CONTROL: a resolvable boundary lets queue-clear through and it clears", async () => {
        const state = stagedState()
        harness = startHarness(state, invokerMessages())
        const response = await harness.request({
            command: "queue-clear",
            args: [],
            sessionId: SESSION,
            invokerCallId: "call_bash_1",
        })
        const body = (await response.json()) as any
        assert.equal(response.status, 200)
        assert.equal(body.success, true)
        assert.equal(state.stagedOps.length, 0, "the queue actually cleared")
    })

    it("refuses when no invoker callID arrived, and names that cause distinctly", async () => {
        const state = stagedState()
        harness = startHarness(state, invokerMessages())
        const response = await harness.request({
            command: "queue-clear",
            args: [],
            sessionId: SESSION,
        })
        const body = (await response.json()) as any
        assert.equal(response.status, 400)
        assert.equal(body.success, false)
        assert.equal(
            body.message,
            "ICM could not authorize this command: no invoking shell tool-call ID was received.",
        )
        // CP-ctx-060 BLOCK 33 / §7 T-18 — the atomicity pin INVERTS, and becomes stronger for it.
        // A string assertion could only ever establish that ICM CLAIMED nothing changed; the
        // behavioural assertion below establishes that nothing changed. That is the blind
        // verdict's own argument — the sentence was never the evidence. A pre-mutation fence is
        // single-operation by construction, so "failed halfway" is not an outcome it has: where
        // the invariant holds the sentence is redundant, and where it fails the sentence is false
        // precisely when relied on.
        assert.ok(!body.message.includes("Nothing was changed"), "the re-statement is gone")
        assert.ok(!body.message.includes("icm-cmd "), "and the command mirror with it")
        assert.equal(state.stagedOps.length, 2, "refused BEFORE mutation — the queue survives")
    })

    it("refuses an unresolvable boundary, and names that cause distinctly", async () => {
        const state = stagedState()
        harness = startHarness(state, invokerMessages())
        const response = await harness.request({
            command: "queue-clear",
            args: [],
            sessionId: SESSION,
            invokerCallId: "call_that_was_cleaned_up",
        })
        const body = (await response.json()) as any
        assert.equal(body.success, false)
        assert.match(body.message, /the invoking shell tool call could not be resolved in this session/)
        assert.equal(state.stagedOps.length, 2)
    })

    it("refuses an ambiguous boundary", async () => {
        const state = stagedState()
        harness = startHarness(state, [
            assistantMessage("msg_a", [
                toolPart("prt_1", "call_dup"),
                toolPart("prt_2", "call_dup"),
            ]),
        ])
        const response = await harness.request({
            command: "queue-clear",
            args: [],
            sessionId: SESSION,
            invokerCallId: "call_dup",
        })
        const body = (await response.json()) as any
        assert.equal(body.success, false)
        assert.match(body.message, /the invoking shell tool call could not be resolved in this session/)
        assert.equal(state.stagedOps.length, 2)
    })

    it("fences every authority command — and only those", async () => {
        for (const command of ["init-management", "promote", "reset", "queue-clear"]) {
            const state = stagedState()
            const h = startHarness(state, invokerMessages())
            const response = await h.request({
                command,
                args: command === "promote" ? ["msg0005-01NFqK"] : [],
                sessionId: SESSION,
            })
            const body = (await response.json()) as any
            assert.equal(body.success, false, `${command} must be fenced`)
            assert.match(
                body.message,
                /ICM could not authorize this command/,
                `${command} must fail on the FENCE, not on its own gate`,
            )
            h.stop()
        }
    })

    it("leaves context-status unfenced — a pure read must not need a boundary (§5.1)", async () => {
        const state = createSessionState()
        harness = startHarness(state, invokerMessages())
        const response = await harness.request({
            command: "context-status",
            args: [],
            sessionId: SESSION,
        })
        const body = (await response.json()) as any
        assert.doesNotMatch(
            body.message,
            /was not authorized/,
            "context-status must never be refused for a missing invoker boundary",
        )
    })
})

describe("CP-038 1f — authority commands run in the session's exclusive lane", () => {
    let harness: Harness | null = null

    beforeEach(() => {
        __resetLanesForTests()
    })

    afterEach(() => {
        harness?.stop()
        harness = null
        __resetLanesForTests()
    })

    it("serializes a CLI authority mutation behind a lane already held", async () => {
        const state = stagedState()
        harness = startHarness(state, invokerMessages())

        let release: (() => void) | null = null
        const held = new Promise<void>((resolve) => {
            release = resolve
        })
        // Hold the lane the way `execute-management` does across its persist await.
        const holder = runExclusive(SESSION, () => held)

        let settled = false
        const pending = harness
            .request({
                command: "queue-clear",
                args: [],
                sessionId: SESSION,
                invokerCallId: "call_bash_1",
            })
            .then((r) => {
                settled = true
                return r
            })

        // Yield generously; the lane must still be blocking the mutation.
        for (let i = 0; i < 10; i++) await Promise.resolve()
        await new Promise((r) => setTimeout(r, 10))
        assert.equal(settled, false, "the CLI mutation waited for the lane")
        assert.equal(state.stagedOps.length, 2, "and mutated nothing while waiting")

        release!()
        await holder
        const body = (await (await pending).json()) as any
        assert.equal(body.success, true)
        assert.equal(state.stagedOps.length, 0, "it ran once the lane was free")
    })

    it("does NOT take the lane for context-status — a read is never blocked by a mutation", async () => {
        const state = createSessionState()
        harness = startHarness(state, invokerMessages())

        let release: (() => void) | null = null
        const held = new Promise<void>((resolve) => {
            release = resolve
        })
        const holder = runExclusive(SESSION, () => held)

        // If this awaited the lane it would never settle before `release`.
        const response = await harness.request({
            command: "context-status",
            args: [],
            sessionId: SESSION,
        })
        assert.equal(typeof ((await response.json()) as any).message, "string")

        release!()
        await holder
    })
})
