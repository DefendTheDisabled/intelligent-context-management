/**
 * CP-ctx-086 — `icm-cmd` is bound to the shell call that runs it.
 *
 * The listener verifies a per-shell credential and reads the caller's identity from it; every
 * session command must name the credential's session (and no other call or source); local
 * mutations re-prove their invoker live inside the mutation lane. These tests drive the real
 * fetch handler (Bun.serve stubbed); stored-row liveness itself is proved against Core's fake in
 * host-v2-native-commands ("CP-ctx-086 ..." tests).
 */
import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { runExclusive, __resetLanesForTests } from "../lib/state/mutation-lane.js"
import { createIcmIpcServer, IDENTITY_MISMATCH_MESSAGE } from "../lib/ipc-server.js"
import { createShellCredentials, MAX_CREDENTIAL_LENGTH, type ShellSource } from "../lib/ipc-credential.js"
import { createShellEnvironment } from "../lib/host/v2/shell.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { ipcNativeStub } from "./ipc-native-stub.js"

const A = "ses_binding_a"
const B = "ses_binding_b"
const TOOL_A: ShellSource = { type: "tool", sessionID: A, messageID: "msg_a_shell", callID: "call_a_shell" }
const BANG_A: ShellSource = { type: "session", sessionID: A, messageID: "msg_a_bang" }
const SIX = ["init-management", "promote", "reset", "queue-clear", "context-status", "enumerate"] as const
const KEY = Buffer.alloc(32, 0x5a)

function stagedState(sessionId: string): any {
    const state = createTestSessionState()
    state.sessionId = sessionId
    state.agentName = "test-agent"
    state.contextAwareness.managementPhaseActive = true
    stageOperation(state, { tool: "prune", callIDs: ["call-prune-a"], plannedDelta: 100, origins: new Map() })
    return state
}

type Lines = string[]
function captureLogger(lines: Lines): any {
    const logger: any = {}
    for (const level of ["info", "debug", "warn", "error"])
        logger[level] = (message: string, data?: unknown) => lines.push(`${level} ${message} ${JSON.stringify(data ?? {})}`)
    logger.forSession = () => logger
    return logger
}

function harness(options: { finished?: () => string | undefined; key?: Buffer } = {}) {
    const priorBun = (globalThis as any).Bun
    const box: { fetch: ((r: Request) => Response | Promise<Response>) | null } = { fetch: null }
    ;(globalThis as any).Bun = {
        serve(input: any) {
            box.fetch = input.fetch
            return { port: 9999, unref() {}, stop() {} }
        },
    }
    const states = new Map([
        [A, stagedState(A)],
        [B, stagedState(B)],
    ])
    const stub = ipcNativeStub(states)
    // Re-point confirmLive at a live/finished switch the test can flip while the command waits.
    const authorize = stub.native.authorize
    stub.native.authorize = async (payload, invocation) => {
        const authority = await authorize(payload, invocation)
        return {
            ...authority,
            async confirmLive() {
                await authority.confirmLive()
                const finished = options.finished?.()
                if (finished) throw new Error(finished)
            },
        }
    }
    const lines: Lines = []
    const routed: string[] = []
    const server = createIcmIpcServer({
        client: {},
        native: stub.native,
        config: deepCloneConfig(defaultConfig),
        logger: captureLogger(lines),
        credentials: createShellCredentials(options.key ?? KEY),
        runSession: async (id, work) => {
            routed.push(id)
            return work()
        },
    })
    ;(globalThis as any).Bun = priorBun
    assert.ok(box.fetch, "FIXTURE: the production fetch handler was captured")
    const send = async (body: unknown, authorization?: string) => {
        const response = await box.fetch!(
            new Request("http://127.0.0.1:9999/command", {
                method: "POST",
                headers: { ...(authorization === undefined ? {} : { authorization }), "content-type": "application/json" },
                body: JSON.stringify(body),
            }),
        )
        const text = await response.text()
        return { status: response.status, text, body: JSON.parse(text) as { success: boolean; message: string } }
    }
    return {
        server,
        states,
        calls: stub.calls,
        lines,
        routed,
        send: (body: unknown, shell: ShellSource = TOOL_A) => send(body, `Bearer ${server.mint(shell)}`),
        raw: send,
    }
}

const args = (command: string) => (command === "promote" ? ["msg0005-01NFqK"] : [])

describe("CP-ctx-086 credential (lib/ipc-credential)", () => {
    it("round-trips tool and ! sources; another key, a changed body or tag, and malformed forms do not verify", () => {
        const credentials = createShellCredentials(KEY)
        for (const source of [TOOL_A, BANG_A]) assert.deepEqual(credentials.verify(credentials.mint(source)), source)
        const token = credentials.mint(TOOL_A)!
        const [version, body, tag] = token.split(".")
        assert.equal(version, "icm1")
        // A second listener in the same process (its own key) rejects it; so does a known other key.
        assert.equal(createShellCredentials().verify(token), undefined)
        assert.equal(createShellCredentials(Buffer.alloc(32, 1)).verify(token), undefined)
        // Well-formed claims for B under A's tag, and a wrong valid-length tag: the MAC decides.
        const forged = Buffer.from(JSON.stringify(["tool", B, "msg_b", "call_b"])).toString("base64url")
        assert.equal(credentials.verify(`icm1.${forged}.${tag}`), undefined)
        const wrongTag = Buffer.alloc(32, 9).toString("base64url")
        assert.equal(credentials.verify(`icm1.${body}.${wrongTag}`), undefined)
        // A correctly signed body with the wrong shape is still refused.
        for (const shape of [["tool", A, "m"], ["session", A, "m", "c"], ["tool", A, "", "c"], ["other", A, "m"], { a: 1 }]) {
            const b = Buffer.from(JSON.stringify(shape)).toString("base64url")
            const t = createHmac("sha256", KEY).update(`icm1.${b}`).digest("base64url")
            assert.equal(credentials.verify(`icm1.${b}.${t}`), undefined, JSON.stringify(shape))
        }
        for (const bad of [
            undefined,
            null,
            "",
            token.slice(1),
            `${token}.x`,
            `icm2.${body}.${tag}`,
            `icm1.${body}.${tag}=`,
            `icm1.${body}=.${tag}`,
            `icm1.${body}.${tag.slice(0, -2)}`,
            `icm1.${body}+.${tag}`,
            crypto.randomUUID(),
            `icm1.${"A".repeat(MAX_CREDENTIAL_LENGTH)}.${tag}`,
        ])
            assert.equal(credentials.verify(bad as any), undefined, String(bad).slice(0, 40))
    })

    it("mint refuses a source too large to carry (the hook then gives that shell no IPC)", () => {
        const credentials = createShellCredentials(KEY)
        assert.equal(credentials.mint({ ...TOOL_A, callID: "c".repeat(MAX_CREDENTIAL_LENGTH) }), undefined)
        assert.equal(credentials.mint({ ...TOOL_A, messageID: "" }), undefined)
        let minted: string | undefined = "unset"
        const hook = createShellEnvironment(
            {
                url: "http://127.0.0.1:1",
                mint: (source) => (minted = credentials.mint(source)),
                runtime: "bun",
                cli: "cli.js",
                shim: "bin",
            },
            () => true,
            "linux",
            {},
        )
        const event: any = { env: { PATH: "prior" }, source: { ...TOOL_A, callID: "c".repeat(MAX_CREDENTIAL_LENGTH) } }
        hook(event)
        assert.equal(minted, undefined)
        for (const key of ["ICM_IPC_TOKEN", "ICM_IPC_URL", "ICM_SESSION_ID", "ICM_CALL_ID"]) assert.equal(event.env[key], "", key)
        assert.equal(event.env.PATH, "prior", "no shim for a shell without IPC")
    })
})

describe("CP-ctx-086 listener: identity comes from the credential", () => {
    beforeEach(() => __resetLanesForTests())
    afterEach(() => __resetLanesForTests())

    it("each of the six session commands naming another session is refused before routing, lookup or authorization", async () => {
        for (const command of SIX) {
            const h = harness()
            const reply = await h.send({ command, args: args(command), sessionId: B })
            assert.equal(reply.status, 403, command)
            assert.equal(reply.body.message, IDENTITY_MISMATCH_MESSAGE, command)
            assert.deepEqual(h.routed, [], `${command}: not routed`)
            assert.equal(h.calls.getState, 0, `${command}: no state lookup`)
            assert.deepEqual(h.calls.capture, [], `${command}: no capture`)
            assert.deepEqual(h.calls.authorize, [], `${command}: no authorization`)
            assert.equal(h.calls.readMessages, 0, `${command}: no Core read`)
            assert.equal(h.states.get(B).stagedOps.length, 1, `${command}: B's queue intact`)
            // Same request from B's own shell is served (the opposing control).
            const own = await h.send({ command, args: args(command), sessionId: B }, { ...TOOL_A, sessionID: B })
            assert.notEqual(own.status, 403, `${command}: B's own shell is not refused by the identity check`)
            assert.deepEqual(h.routed, [B], `${command}: B's own shell is routed to B`)
        }
    })

    it("each optional identity field that disagrees with the credential is refused on its own", async () => {
        const base = { command: "queue-clear", args: [], sessionId: A }
        for (const [label, body, shell] of [
            ["message", { ...base, messageID: "msg_other" }, TOOL_A],
            ["source type", { ...base, shellSource: "session" }, TOOL_A],
            ["call", { ...base, invokerCallId: "call_other" }, TOOL_A],
            ["call with a ! credential", { ...base, invokerCallId: "call_a_shell" }, BANG_A],
        ] as const) {
            const h = harness()
            const reply = await h.send(body, shell)
            assert.equal(reply.status, 403, label)
            assert.equal(h.calls.getState, 0, label)
            assert.equal(h.states.get(A).stagedOps.length, 1, label)
        }
    })

    it("omitted identity fields are filled from the credential, for both sources, and the command takes effect", async () => {
        for (const shell of [TOOL_A, BANG_A]) {
            const h = harness()
            const reply = await h.send({ command: "queue-clear", args: [], sessionId: A }, shell)
            assert.equal(reply.status, 200, reply.text)
            assert.equal(h.states.get(A).stagedOps.length, 0, "the queue actually cleared")
            assert.deepEqual(h.calls.payloads[0], {
                command: "queue-clear",
                args: [],
                sessionId: A,
                messageID: shell.messageID,
                shellSource: shell.type,
                ...(shell.type === "tool" ? { invokerCallId: shell.callID } : {}),
            })
            assert.equal(h.calls.confirmLive, 1)
        }
    })

    it("a full matching body is admitted with the credential's identity, not the body's", async () => {
        const h = harness()
        const reply = await h.send({
            command: "queue-clear",
            args: [],
            sessionId: A,
            messageID: TOOL_A.messageID,
            shellSource: "tool",
            invokerCallId: (TOOL_A as any).callID,
        })
        assert.equal(reply.status, 200, reply.text)
        assert.equal(h.calls.payloads[0].invokerCallId, "call_a_shell")
    })
})

describe("CP-ctx-086 listener: local mutations re-prove their invoker inside the lane", () => {
    beforeEach(() => __resetLanesForTests())
    afterEach(() => __resetLanesForTests())

    for (const command of ["promote", "queue-clear"] as const) {
        it(`${command}: an invoker that finishes while the command waits for the lane changes nothing; a live one acts`, async () => {
            for (const finishes of [true, false]) {
                let finished = false
                const h = harness({ finished: () => (finished ? "ICM could not authorize this command: the shell call that ran it has already finished. Authority commands must run inside a live shell call." : undefined) })
                const state = h.states.get(A)
                const grants = () =>
                    JSON.stringify([
                        [...(state.promotedCallIds ?? [])],
                        state.manageableIdMap?.size ?? 0,
                        state.turnHasUnresolvedManagementRetry ?? false,
                        state.cliManagementOccurredLastStep ?? false,
                    ])
                const before = { queue: state.stagedOps.length, grants: grants() }
                let release!: () => void
                const held = runExclusive(A, () => new Promise<void>((done) => (release = done)))
                const pending = h.send({ command, args: args(command), sessionId: A })
                await new Promise((done) => setTimeout(done, 20))
                assert.equal(h.calls.confirmLive, 0, "not yet proved: still waiting for the lane")
                finished = finishes
                release()
                await held
                const reply = await pending
                assert.equal(h.calls.confirmLive, 1)
                if (finishes) {
                    assert.equal(reply.body.success, false)
                    assert.match(reply.body.message, /already finished/)
                    assert.equal(state.stagedOps.length, before.queue, "no clear")
                    assert.equal(grants(), before.grants, "no grant")
                } else if (command === "queue-clear") {
                    assert.equal(reply.body.success, true, reply.text)
                    assert.equal(state.stagedOps.length, 0, "the live control clears")
                } else {
                    // promote's own ref gates may refuse this fixture's ref; the lane proof ran and did not refuse.
                    assert.doesNotMatch(reply.body.message, /already finished/)
                }
            }
        })
    }

    it("init-management and reset do not use the lane re-proof (they re-prove before each durable write)", async () => {
        for (const command of ["init-management", "reset"] as const) {
            const h = harness()
            await h.send({ command, args: [], sessionId: A })
            assert.equal(h.calls.confirmLive, 0, command)
        }
    })
})

describe("CP-ctx-086 listener: authentication and log-sweep", () => {
    it("log-sweep accepts any valid credential, from either session, with no session lookup", async () => {
        for (const shell of [TOOL_A, { ...TOOL_A, sessionID: B }, BANG_A, { ...TOOL_A, sessionID: "ses_unknown" }]) {
            const h = harness()
            const reply = await h.send({ command: "log-sweep", args: ["--status"], sessionId: shell.sessionID }, shell)
            assert.equal(reply.status, 200, reply.text)
            assert.equal(h.calls.getState, 0)
            assert.deepEqual(h.routed, [])
        }
    })

    it("missing, malformed, foreign and bare-UUID credentials get 401 with nothing echoed, for log-sweep and session commands", async () => {
        const h = harness()
        const good = h.server.mint(TOOL_A)!
        const [, body, tag] = good.split(".")
        const other = createShellCredentials(Buffer.alloc(32, 3)).mint(TOOL_A)!
        for (const authorization of [
            undefined,
            "",
            `Bearer ${crypto.randomUUID()}`,
            `Bearer ${other}`,
            `Bearer icm1.${body}.${Buffer.alloc(32, 9).toString("base64url")}`,
            `Bearer icm1.${Buffer.from(JSON.stringify(["tool", B, "m", "c"])).toString("base64url")}.${tag}`,
            `Basic ${good}`,
            good,
            `Bearer ${"x".repeat(MAX_CREDENTIAL_LENGTH + 1)}`,
        ]) {
            for (const command of ["log-sweep", "queue-clear", "context-status"]) {
                const reply = await h.raw({ command, args: [], sessionId: A }, authorization)
                assert.equal(reply.status, 401, `${command} ${String(authorization).slice(0, 30)}`)
                assert.equal(reply.body.message, "Authentication failed.")
                if (authorization) assert.ok(!reply.text.includes(authorization.slice(7, 40)), "nothing echoed")
            }
        }
        assert.equal(h.calls.getState, 0)
        assert.deepEqual(h.calls.authorize, [])
        assert.equal(h.states.get(A).stagedOps.length, 1)
    })
})

describe("CP-ctx-086 non-disclosure", () => {
    const forms = (key: Buffer) => [key.toString("hex"), key.toString("base64"), key.toString("base64url")]

    it("the key appears nowhere; a bearer appears only in its shell's environment and its Authorization header", async () => {
        const h = harness()
        const tokens = [h.server.mint(TOOL_A)!, h.server.mint(BANG_A)!]
        const texts: string[] = []
        for (const command of [...SIX, "log-sweep"]) {
            for (const [shell, sessionId] of [[TOOL_A, A], [BANG_A, A], [TOOL_A, B]] as const)
                texts.push((await h.send({ command, args: args(command), sessionId }, shell)).text)
        }
        texts.push((await h.raw({ command: "context-status", args: [], sessionId: A }, "Bearer bogus")).text)
        // Refusal from inside the lane, carrying the authority's error text.
        const finished = harness({ finished: () => "ICM could not authorize this command: the shell call that ran it has already finished. Authority commands must run inside a live shell call." })
        texts.push((await finished.send({ command: "queue-clear", args: [], sessionId: A })).text)
        const everything = [...texts, ...h.lines, ...finished.lines].join("\n")
        for (const form of forms(KEY)) assert.ok(!everything.includes(form), "the key never leaves the listener")
        for (const token of tokens) assert.ok(!everything.includes(token), "no reply or log carries a bearer")

        // The shell hook: only ICM_IPC_TOKEN carries the bearer, and the key appears in no value.
        const hook = createShellEnvironment(
            { url: "http://127.0.0.1:1", mint: (s) => h.server.mint(s), runtime: "bun", cli: "cli.js", shim: "bin" },
            () => true,
            "linux",
            {},
        )
        const event: any = { env: { PATH: "prior" }, source: TOOL_A }
        hook(event)
        assert.equal(event.env.ICM_IPC_TOKEN, tokens[0])
        for (const [name, value] of Object.entries(event.env)) {
            for (const form of forms(KEY)) assert.ok(!String(value).includes(form), name)
            if (name !== "ICM_IPC_TOKEN") assert.ok(!String(value).includes(tokens[0]), name)
        }
    })

    it("the CLI sends the bearer only in its Authorization header, never in the body or its output", async () => {
        const credentials = createShellCredentials(KEY)
        const token = credentials.mint(TOOL_A)!
        const seen: { authorization?: string; body?: string } = {}
        const server = createServer((request, response) => {
            let body = ""
            request.on("data", (chunk) => (body += chunk))
            request.on("end", () => {
                seen.authorization = request.headers.authorization
                seen.body = body
                response.writeHead(200, { "content-type": "application/json" })
                response.end(JSON.stringify({ success: true, message: "ok" }))
            })
        })
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()))
        const port = (server.address() as any).port
        try {
            const env: Record<string, string> = { ...process.env } as any
            for (const key of Object.keys(env)) if (/^(ICM_|OPENCODE_)/i.test(key)) delete env[key]
            Object.assign(env, {
                ICM_IPC_URL: `http://127.0.0.1:${port}`,
                ICM_IPC_TOKEN: token,
                ICM_SESSION_ID: A,
                ICM_MESSAGE_ID: TOOL_A.messageID,
                ICM_SHELL_SOURCE: "tool",
                ICM_CALL_ID: "call_a_shell",
                OPENCODE_SESSION_ID: A,
                OPENCODE_TOOL_CALL_ID: "call_a_shell",
            })
            const output = await new Promise<string>((done, fail) => {
                const child = spawn(process.execPath, ["--import", "tsx", "lib/cli.ts", "context-status"], { env })
                let text = ""
                child.stdout.on("data", (chunk) => (text += chunk))
                child.stderr.on("data", (chunk) => (text += chunk))
                child.on("error", fail)
                child.on("close", () => done(text))
            })
            assert.equal(seen.authorization, `Bearer ${token}`)
            assert.ok(seen.body && !seen.body.includes(token), "the body never carries the bearer")
            assert.ok(!output.includes(token), "the CLI prints no bearer")
            for (const form of forms(KEY)) assert.ok(!output.includes(form) && !seen.body!.includes(form))
        } finally {
            server.close()
        }
    })

    it("on Windows, a stale inherited case variant cannot shadow the issued bearer in a real child", { skip: process.platform !== "win32" }, async () => {
        const credentials = createShellCredentials(KEY)
        const inherited = { Icm_Ipc_Token: "stale-inherited", icm_session_id: "stale" }
        const hook = createShellEnvironment(
            { url: "http://127.0.0.1:1", mint: (s) => credentials.mint(s), runtime: "bun", cli: "cli.js", shim: "bin" },
            () => true,
            "win32",
            inherited,
        )
        const event: any = { env: { Path: process.env.Path ?? process.env.PATH ?? "", ...inherited }, source: TOOL_A }
        hook(event)
        const env = { ...process.env, ...event.env }
        const seen = await new Promise<string>((done, fail) => {
            const child = spawn(process.execPath, ["-e", "process.stdout.write(JSON.stringify([process.env.ICM_IPC_TOKEN, process.env.ICM_SESSION_ID]))"], { env })
            let text = ""
            child.stdout.on("data", (chunk) => (text += chunk))
            child.on("error", fail)
            child.on("close", () => done(text))
        })
        assert.deepEqual(JSON.parse(seen), [credentials.mint(TOOL_A), A])
    })
})
