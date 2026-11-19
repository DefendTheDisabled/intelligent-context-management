import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { runExclusive, __resetLanesForTests } from "../lib/state/mutation-lane.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { ipcNativeStub } from "./ipc-native-stub.js"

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
    /** CP-ctx-086: the listener's credential for an intended shell source (never derived from a body). */
    mint: (source: import("../lib/ipc-credential.js").ShellSource) => string
    stop: () => void
    calls: ReturnType<typeof ipcNativeStub>["calls"]
}

/** The intended shell: the fixture's one Bash call in `msg_a`. */
const INTENDED = { type: "tool", sessionID: SESSION, messageID: "msg_a", callID: "call_bash_1" } as const

type FetchHandler = (req: Request) => Response | Promise<Response>

function startHarness(
    state: any,
    messages: any[],
    config = deepCloneConfig(defaultConfig),
    refuse?: string,
): Harness {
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

    const stub = ipcNativeStub(new Map([[SESSION, state]]), { messages, refuse })
    const server = createIcmIpcServer({
        client: {},
        native: stub.native,
        config,
        logger: noopLogger,
    })

    const fetchHandler = box.fetch
    assert.ok(fetchHandler, "Bun.serve stub captured the fetch handler")

    const mint = (source: import("../lib/ipc-credential.js").ShellSource) => server.mint(source)!
    return {
        mint,
        request: (body: unknown, token = mint(INTENDED)) =>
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
        calls: stub.calls,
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

// RETIRED (v1-only): describe "CP-038 1f — invoker boundary resolution (QF-2)", 6 cases. Its subject,
// `resolveInvokerBoundary` (lib/state/invoker-boundary.ts, deleted), had no 3.x caller after QF-4's
// init-management row left (necessity recheck N4): the 3.x IPC fence resolves the invoker through
// the native authority. Native cover: host-v2-native-commands "native invoker: missing/forged/
// wrong-source/non-native calls refuse; absent ! row waits only the bounded interval".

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

    it("an authorizer refusal returns before any mutation (native proof causes: host-v2-native-commands)", async () => {
        const state = stagedState()
        harness = startHarness(state, invokerMessages(), undefined,
            "ICM could not authorize this command: the invoking shell tool call could not be resolved in this session.")
        // CP-ctx-086: a matching credential for a call whose raw row is gone, so the refusal is the
        // authorizer's, not the identity check's.
        const cleaned = { ...INTENDED, callID: "call_that_was_cleaned_up" }
        const response = await harness.request({
            command: "queue-clear",
            args: [],
            sessionId: SESSION,
            invokerCallId: "call_that_was_cleaned_up",
        }, harness.mint(cleaned))
        const body = (await response.json()) as any
        assert.equal(response.status, 400)
        assert.equal(body.success, false)
        assert.match(body.message, /the invoking shell tool call could not be resolved in this session/)
        assert.ok(!body.message.includes("Nothing was changed"), "the re-statement is gone")
        assert.equal(state.stagedOps.length, 2, "refused BEFORE mutation — the queue survives")
    })

    it("fences every authority command — and only those", async () => {
        for (const command of ["init-management", "promote", "reset", "queue-clear"]) {
            const state = stagedState()
            const h = startHarness(state, invokerMessages(), undefined, "ICM could not authorize this command: fixture")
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
            assert.deepEqual(h.calls.authorize, [command])
            assert.equal(h.calls.readMessages, 1, "an authority command reads raw history once")
            h.stop()
        }
        for (const command of ["context-status", "enumerate"]) {
            const h = startHarness(createSessionState(), invokerMessages(), undefined, "must not be asked")
            await h.request({ command, args: [], sessionId: SESSION })
            assert.deepEqual(h.calls.authorize, [], `${command} is not fenced`)
            assert.equal(h.calls.readMessages, 0, `${command} reads no raw history`)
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
