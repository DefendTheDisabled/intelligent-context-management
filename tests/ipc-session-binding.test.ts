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
import { createHash, createHmac } from "node:crypto"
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
import { NO_OBSERVATION_GUIDANCE } from "../lib/commands/enumerate.js"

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

/** A reply body that is not JSON fails with its length only: a diagnostic never carries reply text. */
function parseReply(text: string): { success: boolean; message: string } {
    try {
        return JSON.parse(text)
    } catch {
        throw new Error(`FIXTURE: the listener's reply is not JSON (${text.length} characters, not shown)`)
    }
}

type Lines = string[]
function captureLogger(lines: Lines, selected: string[] = []): any {
    const logger: any = {}
    for (const level of ["info", "debug", "warn", "error"])
        logger[level] = (message: string, data?: unknown) => lines.push(`${level} ${message} ${JSON.stringify(data ?? {})}`)
    logger.forSession = (id: string) => (selected.push(id), logger)
    return logger
}

/** `productionKey`: no injected signer, so the listener makes its own key as production does. */
function harness(options: { finished?: () => string | undefined; key?: Buffer; productionKey?: boolean; reporter?: any; config?: any } = {}) {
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
    const sessionLoggers: string[] = []
    const routed: string[] = []
    const server = createIcmIpcServer({
        client: {},
        native: stub.native,
        config: options.config ?? deepCloneConfig(defaultConfig),
        logger: captureLogger(lines, sessionLoggers),
        ...(options.productionKey ? {} : { credentials: createShellCredentials(options.key ?? KEY) }),
        ...(options.reporter ? { maintenanceReporter: options.reporter } : {}),
        runSession: async (id, work) => {
            routed.push(id)
            return work()
        },
    })
    ;(globalThis as any).Bun = priorBun
    assert.ok(box.fetch, "FIXTURE: the production fetch handler was captured")
    /** The request body is passed through as given: a string goes to the listener byte for byte. */
    const sendText = async (bodyText: string, authorization?: string) => {
        const response = await box.fetch!(
            new Request("http://127.0.0.1:9999/command", {
                method: "POST",
                headers: { ...(authorization === undefined ? {} : { authorization }), "content-type": "application/json" },
                body: bodyText,
            }),
        )
        const text = await response.text()
        return { status: response.status, text, body: parseReply(text) }
    }
    const send = (body: unknown, authorization?: string) => sendText(JSON.stringify(body), authorization)
    return {
        server,
        states,
        calls: stub.calls,
        lines,
        sessionLoggers,
        routed,
        send: (body: unknown, shell: ShellSource = TOOL_A) => send(body, `Bearer ${server.mint(shell)}`),
        raw: send,
        rawText: sendText,
    }
}

const args = (command: string) => (command === "promote" ? ["msg0005-01NFqK"] : [])

/** Malformed credential forms derived from a valid one (parser and 401 matrices share them). */
function malformed(token: string): Array<string | null | undefined> {
    const [, body, tag] = token.split(".")
    return [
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
    ]
}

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
        // Fixed labels only: a failing assertion never prints credential material.
        malformed(token).forEach((bad, index) => assert.ok(credentials.verify(bad as any) === undefined, `malformed form #${index}`))
    })

    it("a correctly signed body that is not UTF-8 is refused (strict decoding, no replacement characters)", () => {
        const credentials = createShellCredentials(KEY)
        const json = Buffer.from(JSON.stringify(["tool", A, "msg_x", "call_x"]), "utf8")
        // The same tuple with one byte of the message ID replaced by a lone continuation byte.
        const at = json.indexOf("msg_x") + 3
        const invalid = Buffer.from(json)
        invalid[at] = 0x80
        for (const [label, bytes, expected] of [
            ["valid UTF-8 control", json, true],
            ["lone continuation byte", invalid, false],
        ] as const) {
            const b = bytes.toString("base64url")
            const t = createHmac("sha256", KEY).update(`icm1.${b}`).digest("base64url")
            assert.ok((credentials.verify(`icm1.${b}.${t}`) !== undefined) === expected, label)
        }
    })

    it("the size bound is exact: a credential of MAX_CREDENTIAL_LENGTH verifies and mints; one more character does not", () => {
        const credentials = createShellCredentials(KEY)
        // Find a callID length whose credential is exactly the bound (base64url growth is stepwise).
        let exact: string | undefined
        let over: string | undefined
        for (let n = 1; n < MAX_CREDENTIAL_LENGTH && !(exact && over); n++) {
            const source = { ...TOOL_A, callID: "c".repeat(n) }
            const b = Buffer.from(JSON.stringify(["tool", A, TOOL_A.messageID, source.callID])).toString("base64url")
            const t = createHmac("sha256", KEY).update(`icm1.${b}`).digest("base64url")
            const token = `icm1.${b}.${t}`
            if (token.length === MAX_CREDENTIAL_LENGTH) exact = token
            if (token.length === MAX_CREDENTIAL_LENGTH + 1) over = token
        }
        assert.ok(exact && over, "FIXTURE: both boundary lengths are reachable")
        assert.ok(credentials.verify(exact) !== undefined, "exactly the bound verifies")
        assert.ok(credentials.verify(over) === undefined, "one over the bound is refused")
        const at = JSON.parse(Buffer.from(exact!.split(".")[1], "base64url").toString("utf8"))[3] as string
        assert.ok(credentials.mint({ ...TOOL_A, callID: at }) === exact, "mint issues a credential exactly at the bound")
        const past = JSON.parse(Buffer.from(over!.split(".")[1], "base64url").toString("utf8"))[3] as string
        assert.ok(credentials.mint({ ...TOOL_A, callID: past }) === undefined, "mint refuses one past the bound")
    })

    it("mint refuses a source too large to carry (the hook then gives that shell no IPC)", () => {
        const credentials = createShellCredentials(KEY)
        // Boolean checks with fixed labels: a failure must not print the credential it minted.
        assert.ok(credentials.mint({ ...TOOL_A, callID: "c".repeat(MAX_CREDENTIAL_LENGTH) }) === undefined, "an oversize source mints nothing")
        assert.ok(credentials.mint({ ...TOOL_A, messageID: "" }) === undefined, "an empty message ID mints nothing")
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
        assert.ok(minted === undefined, "the hook minted nothing for the oversize source")
        for (const key of ["ICM_IPC_TOKEN", "ICM_IPC_URL", "ICM_SESSION_ID", "ICM_CALL_ID"]) assert.ok(event.env[key] === "", `${key} blanked`)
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
            assert.ok(reply.body.message === IDENTITY_MISMATCH_MESSAGE, `${command}: the mismatch refusal`)
            assert.deepEqual(h.routed, [], `${command}: not routed`)
            assert.equal(h.calls.getState, 0, `${command}: no state lookup`)
            assert.deepEqual(h.calls.capture, [], `${command}: no capture`)
            assert.deepEqual(h.calls.authorize, [], `${command}: no authorization`)
            assert.equal(h.calls.readMessages, 0, `${command}: no Core read`)
            assert.deepEqual(h.sessionLoggers, [], `${command}: no session logger selected`)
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
            assert.equal(reply.status, 200, `${shell.type}: admitted`)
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
        assert.equal(reply.status, 200, "the matching body is admitted")
        assert.equal(h.calls.payloads[0].invokerCallId, "call_a_shell")
    })
})

describe("CP-ctx-086 listener: local mutations re-prove their invoker inside the lane", () => {
    beforeEach(() => __resetLanesForTests())
    afterEach(() => __resetLanesForTests())

    // promote's real grant under the same race (real adapter over Core's fake, stored liveness
    // changed while the lane is held) is in host-v2-cli-lifetime ("CP-ctx-086 IPC lane: ...").
    for (const command of ["queue-clear"] as const) {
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
                    assert.ok(/already finished/.test(reply.body.message), "the finished-call refusal")
                    assert.equal(state.stagedOps.length, before.queue, "no clear")
                    assert.equal(grants(), before.grants, "no grant")
                } else {
                    assert.equal(reply.body.success, true, "the live control is admitted")
                    assert.equal(state.stagedOps.length, 0, "the live control clears")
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
    it("log-sweep accepts any valid credential whatever session the body names, with no session work", async () => {
        for (const [index, shell] of [TOOL_A, { ...TOOL_A, sessionID: B }, BANG_A, { ...TOOL_A, sessionID: "ses_unknown" }].entries()) {
            for (const sessionId of [shell.sessionID, "ses_unrelated_sentinel"]) {
                const h = harness()
                const reply = await h.send({ command: "log-sweep", args: ["--status"], sessionId }, shell)
                assert.equal(reply.status, 200, `log-sweep shell #${index} body ${sessionId === shell.sessionID ? "own" : "unrelated"}`)
                assert.equal(h.calls.getState, 0)
                assert.deepEqual(h.routed, [])
                assert.deepEqual(h.sessionLoggers, [], "no session logger selected")
            }
        }
    })

    it("log-sweep dispatch is witnessed at the maintenance handler: a valid credential enters it for any body session; a refused one never does", async () => {
        // Two witnesses at the maintenance handler itself. Common entry: handleLogSweep's first act, for every form, is to
        // parse its arguments against the configured snapshot retention, so a read of retainDays marks entry for --status
        // and a bare sweep alike (nothing else in this listener reads it). Status: the reporter's delivery-failure query,
        // asked once per --status entry. A bare sweep with no reporting channel answers its own no-channel line (no sweep runs).
        let entered = 0
        let parsed = 0
        const reporter = { failure: () => (entered++, undefined) }
        const config = deepCloneConfig(defaultConfig)
        const retainDays = config.snapshotRetention.retainDays
        Object.defineProperty(config.snapshotRetention, "retainDays", { get: () => (parsed++, retainDays), enumerable: true })
        const h = harness({ reporter, config })
        for (const [index, sessionId] of [A, "ses_unrelated_sentinel"].entries()) {
            const before = { entered, parsed }
            const reply = await h.send({ command: "log-sweep", args: ["--status"], sessionId })
            assert.equal(reply.status, 200, `status #${index}`)
            assert.ok(/^ICM log sweep status/.test(reply.body.message), `status #${index}: the handler's report`)
            assert.equal(entered, before.entered + 1, `status #${index}: the status report was entered once`)
            assert.ok(parsed > before.parsed, `status #${index}: the handler's common entry was reached`)
        }
        const beforeBare = parsed
        const bare = await h.send({ command: "log-sweep", args: [], sessionId: "ses_unrelated_sentinel" })
        assert.ok(bare.body.message === "No host-safe maintenance reporting channel; no sweep was started.", "a bare sweep reaches the handler and runs nothing")
        assert.ok(parsed > beforeBare, "the bare sweep reached the handler's common entry")
        const good = h.server.mint(TOOL_A)!
        const before = { entered, parsed }
        for (const [index, authorization] of [undefined, "Bearer bogus", `Bearer ${good.slice(0, -2)}`, good].entries()) {
            for (const args of [["--status"], []]) {
                const reply = await h.raw({ command: "log-sweep", args, sessionId: A }, authorization)
                assert.equal(reply.status, 401, `refused form #${index} ${args.length ? "status" : "bare"}`)
                assert.ok(reply.body.message === "Authentication failed.", `refused form #${index}: constant message`)
            }
        }
        assert.equal(entered, before.entered, "no refused --status request entered the status report")
        assert.equal(parsed, before.parsed, "no refused request, --status or bare, reached the handler's common entry")
        assert.equal(h.calls.getState, 0)
        assert.deepEqual(h.sessionLoggers, [])
    })

    it("two real listeners in one process make their own keys: one's credential gets 401 at the other", async () => {
        const first = harness({ productionKey: true })
        const second = harness({ productionKey: true })
        const fromFirst = first.server.mint(TOOL_A)!
        for (const command of ["log-sweep", "context-status", "queue-clear"]) {
            const own = await first.raw({ command, args: command === "log-sweep" ? ["--status"] : [], sessionId: A }, `Bearer ${fromFirst}`)
            assert.notEqual(own.status, 401, `${command}: accepted by the listener that minted it`)
            const other = await second.raw({ command, args: [], sessionId: A }, `Bearer ${fromFirst}`)
            assert.equal(other.status, 401, `${command}: refused by another listener`)
        }
        assert.equal(second.calls.getState, 0)
        assert.equal(second.states.get(A).stagedOps.length, 1)
    })

    it("missing, malformed, foreign and bare-UUID credentials get 401 with nothing echoed or dispatched, for log-sweep and session commands", async () => {
        const h = harness()
        const good = h.server.mint(TOOL_A)!
        const [, body, tag] = good.split(".")
        const other = createShellCredentials(Buffer.alloc(32, 3)).mint(TOOL_A)!
        const forms: Array<string | undefined> = [
            undefined,
            "",
            `Bearer ${crypto.randomUUID()}`,
            `Bearer ${other}`,
            `Bearer icm1.${body}.${Buffer.alloc(32, 9).toString("base64url")}`,
            `Bearer icm1.${Buffer.from(JSON.stringify(["tool", B, "m", "c"])).toString("base64url")}.${tag}`,
            `Basic ${good}`,
            good,
            `Bearer ${"x".repeat(MAX_CREDENTIAL_LENGTH + 1)}`,
            ...malformed(good).filter((bad): bad is string => typeof bad === "string").map((bad) => `Bearer ${bad}`),
        ]
        const linesBefore = h.lines.length
        for (const [index, authorization] of forms.entries()) {
            for (const command of ["log-sweep", "queue-clear", "context-status"]) {
                const reply = await h.raw({ command, args: [], sessionId: A }, authorization)
                // Fixed labels only: a failing assertion never prints credential material.
                assert.equal(reply.status, 401, `${command} form #${index}`)
                assert.ok(reply.body.message === "Authentication failed.", `${command} form #${index}: constant message`)
                const echo = authorization?.slice(7, 40)
                if (echo) assert.ok(!reply.text.includes(echo), `${command} form #${index}: nothing echoed`)
            }
        }
        assert.equal(h.calls.getState, 0)
        assert.deepEqual(h.calls.authorize, [])
        assert.deepEqual(h.routed, [])
        assert.deepEqual(h.sessionLoggers, [])
        assert.equal(h.lines.length, linesBefore, "no command was dispatched (nothing logged)")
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
        assert.ok(event.env.ICM_IPC_TOKEN === tokens[0], "the shell's ICM_IPC_TOKEN is its own credential")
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
            // Boolean checks with fixed labels: no assertion diagnostic carries the bearer.
            assert.ok(seen.authorization === `Bearer ${token}`, "the CLI sends its bearer in the Authorization header")
            assert.ok(seen.body && !seen.body.includes(token), "the body never carries the bearer")
            assert.ok(!output.includes(token), "the CLI prints no bearer (stdout and stderr)")
            for (const form of forms(KEY)) assert.ok(!output.includes(form) && !seen.body!.includes(form), "no key form")
        } finally {
            server.close()
        }
    })

    it("the real CLI through the real listener: its own call acts, a foreign session is refused, and neither stream carries the bearer", async () => {
        const h = harness()
        const token = h.server.mint(TOOL_A)!
        // A loopback bridge hands each request's raw body and header to the production fetch handler unchanged; a bridge
        // failure answers a fixed label, never the input.
        let bridgeFailures = 0
        const server = createServer((request, response) => {
            let body = ""
            request.on("data", (chunk) => (body += chunk))
            request.on("end", async () => {
                try {
                    const reply = await h.rawText(body, request.headers.authorization)
                    response.writeHead(reply.status, { "content-type": "application/json" })
                    response.end(reply.text)
                } catch {
                    bridgeFailures++
                    response.writeHead(500, { "content-type": "application/json" })
                    response.end(JSON.stringify({ success: false, message: "FIXTURE: bridge failure" }))
                }
            })
        })
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()))
        const port = (server.address() as any).port
        const run = (session: string) =>
            new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
                const env: Record<string, string> = { ...process.env } as any
                for (const key of Object.keys(env)) if (/^(ICM_|OPENCODE_)/i.test(key)) delete env[key]
                Object.assign(env, {
                    ICM_IPC_URL: `http://127.0.0.1:${port}`,
                    ICM_IPC_TOKEN: token,
                    ICM_SESSION_ID: session,
                    ICM_MESSAGE_ID: TOOL_A.messageID,
                    ICM_SHELL_SOURCE: "tool",
                    ICM_CALL_ID: "call_a_shell",
                    OPENCODE_SESSION_ID: session,
                    OPENCODE_TOOL_CALL_ID: "call_a_shell",
                })
                const child = spawn(process.execPath, ["--import", "tsx", "lib/cli.ts", "queue-clear"], { env })
                let stdout = ""
                let stderr = ""
                child.stdout.on("data", (chunk) => (stdout += chunk))
                child.stderr.on("data", (chunk) => (stderr += chunk))
                child.on("error", fail)
                child.on("close", (code) => done({ code, stdout, stderr }))
            })
        try {
            // Boolean checks with fixed labels: no diagnostic carries either stream or the bearer.
            const foreign = await run(B)
            assert.ok(foreign.code !== 0, "the foreign-session command exits non-zero")
            assert.ok(foreign.stderr.includes(IDENTITY_MISMATCH_MESSAGE), "it reports the mismatch refusal on stderr")
            assert.equal(h.states.get(A).stagedOps.length, 1, "A's queue untouched by the foreign command")
            assert.equal(h.calls.getState, 0, "no session work for the foreign command")
            const own = await run(A)
            assert.ok(own.code === 0, "the own-call command exits 0")
            assert.ok(/Cleared 1 staged operation/.test(own.stdout), "it reports the clear on stdout")
            assert.equal(h.states.get(A).stagedOps.length, 0, "A's queue actually cleared")
            assert.equal(bridgeFailures, 0, "the bridge passed both requests through")
            for (const result of [foreign, own]) {
                assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token), "no stream carries the bearer")
                for (const form of forms(KEY)) assert.ok(!result.stdout.includes(form) && !result.stderr.includes(form), "no key form")
            }
        } finally {
            server.close()
        }
    })

    it("CP-ctx-087 T-8b: the real CLI exits 0 with stdout for init-management with a phase open, recorded or not, so `&&` reaches enumerate; a refusal exits 1 with stderr", async () => {
        const h = harness()
        const token = h.server.mint(TOOL_A)!
        let bridgeFailures = 0
        const server = createServer((request, response) => {
            let body = ""
            request.on("data", (chunk) => (body += chunk))
            request.on("end", async () => {
                try {
                    const reply = await h.rawText(body, request.headers.authorization)
                    response.writeHead(reply.status, { "content-type": "application/json" })
                    response.end(reply.text)
                } catch {
                    bridgeFailures++
                    response.writeHead(500, { "content-type": "application/json" })
                    response.end(JSON.stringify({ success: false, message: "FIXTURE: bridge failure" }))
                }
            })
        })
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()))
        const port = (server.address() as any).port
        const run = (command = "init-management") =>
            new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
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
                const child = spawn(process.execPath, ["--import", "tsx", "lib/cli.ts", ...command.split(" ")], { env })
                let stdout = ""
                let stderr = ""
                child.stdout.on("data", (chunk) => (stdout += chunk))
                child.stderr.on("data", (chunk) => (stderr += chunk))
                child.on("error", fail)
                child.on("close", (code) => done({ code, stdout, stderr }))
            })
        // Shell composition is decided by the exit code alone (`a && b` runs b only when a exits 0). This models `&&` with
        // the real CLI's exit code; it invokes no shell and runs no `||` fallback. Each case runs init-management, then the
        // `&& icm-cmd enumerate` successor only after exit 0; its answer shows which observation state the phase holds.
        const composed = async (successor: string) => {
            const first = await run()
            const second = first.code === 0 ? await run(successor) : undefined
            return { first, second }
        }
        try {
            const state = h.states.get(A)
            const snapshot = () => JSON.stringify({ used: state.initManagementUsedThisEpoch, reason: state.phaseReason,
                control: state.initControlRecord ?? null, staged: state.stagedOps.length })
            const results: { code: number | null; stdout: string; stderr: string }[] = []
            // 1. Phase open, NO observation recorded: exit 0 on stdout, and `&&` reaches an enumerate that reports C3.
            assert.equal(state.observationSpine ?? null, null, "FIXTURE GUARD: no observation recorded")
            const before = snapshot()
            const unrecorded = await composed("enumerate")
            assert.equal(unrecorded.first.code, 0, "the already-open no-op exits 0")
            assert.ok(unrecorded.first.stdout.startsWith("Management phase already open.\n"), "it reports on stdout")
            assert.equal(unrecorded.first.stderr, "", "and nothing on stderr")
            assert.equal(snapshot(), before, "the no-op changes nothing")
            assert.equal(unrecorded.second?.code, 0, "`&&` ran its successor, which answers")
            assert.equal(unrecorded.second?.stdout.trimEnd(), `enumerate unavailable (no observation captured yet): ${NO_OBSERVATION_GUIDANCE}`)
            // 2. Phase open WITH a recorded observation. This fixture records an unavailable cause rather than a census, so
            //    the successor answers the bare recorded form (no C3 guidance); a successful browse of an available record
            //    through the real host is A6 refusal-texts' next-batch row.
            state.observationSpine = { kind: "unavailable", transformGeneration: 1, cause: "census incomplete" }
            const recorded = await composed("enumerate")
            assert.equal(recorded.first.code, 0, "the no-op exits 0 whatever the observation state")
            assert.ok(recorded.first.stdout.startsWith("Management phase already open.\n"))
            assert.equal(recorded.first.stderr, "")
            assert.equal(snapshot(), before, "the no-op changes nothing")
            assert.equal(recorded.second?.code, 0)
            assert.equal(recorded.second?.stdout.trimEnd(), "enumerate unavailable (census incomplete)")
            // 3. CONTROL: phase closed, opportunity spent - a genuine refusal exits exactly 1 on stderr, so `||` runs its fallback.
            state.contextAwareness.managementPhaseActive = false
            state.contextAwareness.activated = true
            state.initManagementUsedThisEpoch = true
            const refused = await composed("enumerate")
            assert.equal(refused.first.code, 1, "a refusal exits 1, so `||` runs its fallback and `&&` does not")
            assert.equal(refused.second, undefined)
            assert.ok(refused.first.stderr.startsWith("init-management unavailable"), "it reports on stderr")
            assert.equal(refused.first.stdout, "")
            assert.equal(bridgeFailures, 0)
            results.push(unrecorded.first, unrecorded.second!, recorded.first, recorded.second!, refused.first)
            for (const result of results)
                assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token), "no stream carries the bearer")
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
        // The hook blanks each inherited case variant individually, not only by winning a lookup.
        assert.ok(event.env.Icm_Ipc_Token === "", "inherited Icm_Ipc_Token blanked")
        assert.ok(event.env.icm_session_id === "", "inherited icm_session_id blanked")
        const env: Record<string, string | undefined> = { ...process.env, ...event.env }
        // The child reports only Booleans (exit status and a fixed label), never the credential.
        env.A6_EXPECT_SHA256 = createHash("sha256").update(credentials.mint(TOOL_A)!).digest("hex")
        env.A6_EXPECT_SESSION = A
        const script =
            "const { createHash } = require('node:crypto');" +
            "const token = createHash('sha256').update(process.env.ICM_IPC_TOKEN ?? '').digest('hex') === process.env.A6_EXPECT_SHA256;" +
            "const session = process.env.ICM_SESSION_ID === process.env.A6_EXPECT_SESSION;" +
            "process.stdout.write(JSON.stringify({ token, session })); process.exit(token && session ? 0 : 1)"
        const seen = await new Promise<{ code: number | null; text: string }>((done, fail) => {
            const child = spawn(process.execPath, ["-e", script], { env: env as NodeJS.ProcessEnv })
            let text = ""
            child.stdout.on("data", (chunk) => (text += chunk))
            child.on("error", fail)
            child.on("close", (code) => done({ code, text }))
        })
        assert.ok(seen.code === 0, `the real child sees the issued credential and session: ${seen.text}`)
    })
})
