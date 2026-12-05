import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import ts from "typescript"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover"
import * as handover from "../lib/host/v2/handover"
import { createIcmIpcServer, type IpcPayload } from "../lib/ipc-server"
import type { ShellSource } from "../lib/ipc-credential"
import { shellCredential } from "./ipc-test-credential"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { commitIcmV2StateRebased } from "../lib/host/v2/state-commit"
import { lifetimeTenureOf, observeStateOnlyAccountingCommit } from "../lib/host/v2/accounting-facts"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { MISSING_INVOKER_MESSAGE } from "../lib/host/v2/shell"
import { v2ToolRow } from "../lib/host/tool-binding"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { handleInitManagement } from "../lib/commands/init-management"
import { handleReset } from "../lib/commands/reset"
import { isLaneHeld, runLocalMutation } from "../lib/state/mutation-lane"
import { stageOperation } from "../lib/state/staged-queue"
import { harness, id, row, restoreLifetime, type ServicesFixture } from "./host-v2-services-fixture"

const callID = "call_cli_f1"
const messageID = id("cli_f1")
const revoked = /authorization is no longer current/
const accepted = /Core accepted this command's durable write/

function gate() {
    let enter!: () => void, resume!: () => void
    const entered = new Promise<void>((done) => { enter = done })
    const wait = new Promise<void>((done) => { resume = done })
    let armed = true
    return { entered, resume, async pause() {
        if (!armed) return
        armed = false
        enter()
        await wait
    } }
}

/** The CAS-window tests decorate only the common-writer call boundary.
 * The entire current adapter module is transpiled unchanged; its real runtime
 * dependencies are supplied explicitly, with the real common writer behind the pause.
 * This is an adapter contract probe, NOT the production IPC import or a native worker. */
function adapterAtWriterBoundary(writer: typeof commitIcmV2StateRebased): typeof createIcmV2CommandServices {
    const source = readFileSync(new URL("../lib/host/v2/command-services.ts", import.meta.url), "utf8")
    const js = ts.transpileModule(source, { compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    } }).outputText
    const bindings: Record<string, object> = {
        "../tool-binding": { v2ToolRow },
        "./policy-view": { readPolicyView },
        "./loaded-state": { loadIcmV2State },
        "./state-commit": { commitIcmV2StateRebased: writer },
        "./accounting-facts": { lifetimeTenureOf, observeStateOnlyAccountingCommit },
        "./shell": { MISSING_INVOKER_MESSAGE },
        "./handover": handover,
    }
    const exports: Record<string, unknown> = {}
    new Function("require", "exports", js)((name: string) => {
        assert.ok(Object.hasOwn(bindings, name), `declared adapter dependency: ${name}`)
        return bindings[name]
    }, exports)
    assert.equal(typeof exports.createIcmV2CommandServices, "function")
    return exports.createIcmV2CommandServices as typeof createIcmV2CommandServices
}

type CommandFixture = Awaited<ReturnType<typeof commandFixture>>
async function commandFixture(factory = createIcmV2CommandServices, session = false, interval = 200000) {
    const h = await harness((config) => {
        config.contextAwareness.reset.enabled = true
        config.contextAwareness.accumulationInterval.optimize = interval
    }, { assemblyLifecycle: true })
    // This is the fixture-owned forwarding object, never Core's readonly domain.
    const context = h.context as { -readonly [K in keyof ServicesFixture["context"]]: ServicesFixture["context"][K] }
    h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "cli_user", "user", { text: "Refine the earlier investigation" }))
    h.core.drive.append(session ? row(h.core.drive.snapshot().clock + 1, "cli_f1", "shell", {
        command: "icm-cmd init-management", shellID: "sh_cli_f1_semantic", status: "running",
    }) : row(h.core.drive.snapshot().clock + 1, "cli_f1", "assistant", { content: [{
        type: "tool", id: callID, name: "shell", state: { status: "running", input: { command: "icm-cmd init-management" }, metadata: {} },
        time: { created: 1000, ran: 1000 },
    }] }))
    await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!
    assert.ok(entry?.policy)
    const state = entry.policy
    state.contextAwareness.activated = true // explicit eligible A; cold B inherits only the activation history actually saved in Core
    state.resolvedMode = "optimize"
    const activation = { closed: false }
    const native = factory({ context: h.context, config: h.config, logger: h.logger,
        activation, getSlot: (sessionID) => h.owner.sessions.get(sessionID) })
    await native.readMessages(SESSION)
    const goalRef = state.messageRefs.byRawId.get(id("goal"))!
    assert.ok(goalRef)
    const payload: IpcPayload = { command: "init-management", args: [], sessionId: SESSION,
        shellSource: session ? "session" : "tool", messageID, ...(!session ? { invokerCallId: callID } : {}) }
    return { h, context, entry, state, activation, native, goalRef, payload }
}

function resetReady(t: CommandFixture) {
    t.payload.command = "reset"
    t.state.contextAwareness.activated = true
    t.state.capacityManagementOccurred = true
    t.state.contextAwareness.managementPhaseActive = true
    t.state.phaseHadManagementTool = true
    observeManagementTools({ tools: { prune: {}, "execute-management": {} } } as any, t.state, t.h.config)
}

/** Actual public IPC request handler, real native adapter and real Core/owner lifecycle;
 * only Bun.serve's socket is captured. No shell, worker, provider or host is launched. */
function ipc(t: CommandFixture) {
    const prior = (globalThis as any).Bun
    let fetch!: (request: Request) => Promise<Response>
    let server: ReturnType<typeof createIcmIpcServer>
    try {
        ;(globalThis as any).Bun = { serve(input: any) { fetch = input.fetch; return { port: 9999, stop() {}, unref() {} } } }
        server = createIcmIpcServer({ client: {}, native: t.native, config: t.h.config, logger: t.h.logger })
    } finally { (globalThis as any).Bun = prior }
    assert.equal(typeof fetch, "function")
    // CP-ctx-086: the fixture's own shell (its source fixed at harness creation, not per request).
    const shell: ShellSource = t.payload.shellSource === "session"
        ? { type: "session", sessionID: SESSION, messageID: t.payload.messageID! }
        : { type: "tool", sessionID: SESSION, messageID: t.payload.messageID!, callID: t.payload.invokerCallId! }
    const token = shellCredential(server, shell)
    return { stop: server.stop, async invoke(payload = t.payload) {
        const response = await fetch(new Request(`${server.url}/command`, { method: "POST",
            headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(payload) }))
        return { status: response.status, ...(await response.json() as { success: boolean; message: string }) }
    } }
}

/** Part 2 replacement of the owned lifetime; Core emits no event for either transition.
 * Core hands the session over (the deliberate owns=false / proven-removal path), the host sets
 * A aside through the real owner.setAside (the seam the owner and observeHandoverContext use),
 * Core returns the session (owner state, records and template are kept), and the next
 * preparation cold-restores B from them. The raw invoker row survives all of it. */
async function replace(t: CommandFixture) {
    const raw = await t.h.core.domain.bodies(SESSION, [messageID], { presented: false })
    const before = await t.h.core.domain.view(SESSION, { presented: false })
    const activated = decodeIcmV2State(before.state!).activated
    assert.equal(raw.length, 1, "a still-live raw invoker does not transfer command authority")
    assert.ok(await t.h.core.drive.handover(), "Core handed the session over")
    assert.equal(t.h.core.drive.status().mode, "native")
    t.h.owner.setAside(SESSION, ICM_NOT_MANAGING)
    assert.equal(t.entry.policy, null, "set-aside A lost its policy lifetime")
    assert.equal(t.h.owner.sessions.has(SESSION), false, "set-aside removed A from the lifecycle-owned map")
    assert.equal(await t.h.core.drive.returned(), true)
    assert.equal(t.h.core.drive.status().mode, "managed")
    await t.h.prepare()
    const next = t.h.owner.sessions.get(SESSION)!
    assert.ok(next?.policy)
    assert.notEqual(next, t.entry)
    assert.notEqual(next.policy, t.state)
    assert.equal(next.policy.contextAwareness.activated, activated,
        "B inherits Core's durable activation history, never A's transient fixture input or late receipt")
    assert.equal(next.policy.contextAwareness.managementPhaseActive, false,
        "retained accepted activation is not a retained management phase")
    assert.equal(next.policy.initManagementUsedThisEpoch, false,
        "the handover boundary reset owns B's new command epoch")
    assert.equal(next.policy.stagedOps.length, 0)
    assert.deepEqual(await t.h.core.domain.bodies(SESSION, [messageID], { presented: false }), raw)
    return next
}

function isCommand(input: Parameters<ServicesFixture["context"]["commit"]>[1]) {
    return input.author.kind === "tool-call" && input.author.callID === callID
}
function controlWrites(t: CommandFixture) { return t.h.commits.filter(isCommand) }
async function init(t: CommandFixture) {
    const authority = await t.native.authorize(t.payload)
    return runLocalMutation(SESSION, () => handleInitManagement({ client: {}, state: t.state,
        config: t.h.config, logger: t.h.logger, sessionId: SESSION, messages: [], invoker: authority.invoker,
        check: authority.beforeInstall,
        persistCandidate: (candidate) => authority.persistCandidate("init-management", candidate),
    }))
}

test("CLI-F1 IPC positive: current init and reset keep durable-before-live ordering", async () => {
    for (const command of ["init-management", "reset"] as const) {
        const t = await commandFixture()
        if (command === "reset") resetReady(t)
        const presentation = t.entry.accounting!.presentationRevision
        const server = ipc(t)
        const commit = t.h.context.commit.bind(t.h.context)
        t.context.commit = async (...args) => {
            if (isCommand(args[1])) assert.equal(command === "reset" ? t.state.resetActive : t.state.initManagementUsedThisEpoch, false)
            return commit(...args)
        }
        try {
            const result = await server.invoke()
            assert.equal(result.success, true, result.message)
            assert.equal(controlWrites(t).length, 1)
            assert.equal(t.entry.accounting!.expectedRevision, (await t.h.core.domain.view(SESSION, { presented: false })).revision)
            assert.equal(t.entry.accounting!.presentationRevision, presentation, "CLI state-only write keeps the loaded presentation cut")
            assert.equal(t.state.contextAwareness.managementPhaseActive, true)
            if (command === "reset") { assert.equal(t.state.resetActive, true); assert.equal(t.state.contextAwareness.managementCycleCount, 1) }
            else assert.equal(t.state.initManagementUsedThisEpoch, true)
        } finally { server.stop(); await t.h.close() }
    }
})

test("CLI-F1 IPC: replacement after raw read cannot transplant A eligibility into cold B", async () => {
    const t = await commandFixture(), pause = gate(), server = ipc(t)
    const read = t.native.readMessages.bind(t.native)
    t.native.readMessages = async (...args) => { const value = await read(...args); await pause.pause(); return value }
    try {
        const pending = server.invoke()
        await pause.entered
        const next = await replace(t)
        pause.resume()
        const result = await pending
        assert.equal(controlWrites(t).length, 0, "A must not write through a reacquired B")
        assert.equal(result.success, false)
        assert.match(result.message, revoked)
        assert.equal(t.state.contextAwareness.managementPhaseActive, false)
        assert.equal(next.policy!.contextAwareness.activated, false)
    } finally { pause.resume(); server.stop(); await t.h.close() }
})

test("CLI-F1 IPC: replacement during author proof cannot authorize the surviving raw invoker for A", async () => {
    const t = await commandFixture(), pause = gate(), server = ipc(t)
    const bodies = t.h.context.bodies.bind(t.h.context)
    t.context.bodies = async (...args) => { const value = await bodies(...args); if (args[1]?.includes(messageID)) await pause.pause(); return value }
    try {
        const pending = server.invoke()
        await pause.entered
        await replace(t)
        pause.resume()
        const result = await pending
        assert.equal(controlWrites(t).length, 0)
        assert.equal(result.success, false)
        assert.match(result.message, revoked)
        assert.equal(t.state.initManagementUsedThisEpoch, false)
    } finally { pause.resume(); server.stop(); await t.h.close() }
})

test("CLI-F1 IPC raw reader: revocation fences the original entry's policy-view adoption", async () => {
    const t = await commandFixture(), pause = gate(), server = ipc(t)
    const bodies = t.h.context.bodies.bind(t.h.context)
    t.context.bodies = async (...args) => { const value = await bodies(...args); if (args[1] === undefined) await pause.pause(); return value }
    try {
        const pending = server.invoke()
        await pause.entered
        await replace(t)
        const ownerState = t.entry.ownerState, revision = t.entry.latestViewRevision, refs = t.state.messageRefs
        pause.resume()
        const result = await pending
        assert.equal(t.entry.ownerState, ownerState, "a revoked reader must not adopt B's K8 into A")
        assert.equal(t.entry.latestViewRevision, revision)
        assert.equal(t.state.messageRefs, refs)
        assert.equal(result.success, false)
        assert.match(result.message, revoked)
        assert.equal(controlWrites(t).length, 0)
    } finally { pause.resume(); server.stop(); await t.h.close() }
})

test("CLI-F1 IPC raw reader: adapter closure fences adoption with the original entry and policy intact", async () => {
    // Pick<Activation, "closed"> is the actual adapter capability. Unlike handover,
    // changing this contract input leaves policy-view's independent ready() guard live.
    for (const closed of [false, true]) {
        const t = await commandFixture(), pause = gate(), server = ipc(t)
        const bodies = t.h.context.bodies.bind(t.h.context)
        t.context.bodies = async (...args) => {
            const value = await bodies(...args)
            if (args[1] === undefined) await pause.pause()
            return value
        }
        try {
            const pending = server.invoke()
            await pause.entered
            const ownerState = t.entry.ownerState, revision = t.entry.latestViewRevision,
                refs = t.state.messageRefs, graph = t.state.outputAuthority
            const history = structuredClone(ownerState), products = structuredClone(graph)
            t.activation.closed = closed
            assert.equal(t.h.owner.sessions.get(SESSION), t.entry)
            assert.equal(t.entry.policy, t.state, "the reader's nonnull policy identity still qualifies")
            assert.equal(t.h.core.drive.status().mode, "managed", "no handover masks the adapter check")
            pause.resume()
            const result = await pending
            if (closed) {
                assert.equal(t.state.messageRefs, refs, "internal adoption must not precede an outer command rejection")
                assert.equal(t.entry.ownerState, ownerState)
                assert.deepEqual(t.entry.ownerState, history)
                assert.equal(t.entry.latestViewRevision, revision)
                assert.equal(t.state.outputAuthority, graph)
                assert.deepEqual(t.state.outputAuthority, products)
                assert.equal(result.success, false)
                assert.match(result.message, revoked)
                assert.equal(controlWrites(t).length, 0)
            } else {
                assert.equal(result.success, true, result.message)
                assert.notEqual(t.state.messageRefs, refs, "positive: this same reader really publishes its view")
                assert.equal(controlWrites(t).length, 1)
            }
        } finally { pause.resume(); server.stop(); await t.h.close() }
    }
})

test("CLI-F1 IPC: lifecycle restore during author proof fences the still-nonnull original policy", async () => {
    // The component exposes restore on an existing slot. No invented import or
    // return callback, and no reassignment that revives a deliberately dropped A.
    const t = await commandFixture(), pause = gate(), server = ipc(t)
    const bodies = t.h.context.bodies.bind(t.h.context)
    t.context.bodies = async (...args) => { const value = await bodies(...args); if (args[1]?.includes(messageID)) await pause.pause(); return value }
    try {
        const pending = server.invoke()
        await pause.entered
        const next = await restoreLifetime(t.h)
        assert.equal(t.entry.policy, t.state)
        pause.resume()
        const result = await pending
        assert.equal(controlWrites(t).length, 0)
        assert.equal(result.success, false)
        assert.match(result.message, revoked)
        assert.equal(t.state.initManagementUsedThisEpoch, false)
        assert.equal(next.policy!.initManagementUsedThisEpoch, false)
    } finally { pause.resume(); server.stop(); await t.h.close() }
})

test("P2 lifetime reader: a standalone read retains only its original live policy", async () => {
    // No CLI current() or application token supplies a second lifetime guard.
    // This component boundary is owner set-aside/replacement, not a Core event.
    for (const change of ["none", "set-aside", "policy-replaced"] as const) {
        const t = await commandFixture(), pause = gate()
        const bodies = t.context.bodies.bind(t.context)
        t.context.bodies = async (...args) => {
            const value = await bodies(...args)
            if (args[1] === undefined) await pause.pause()
            return value
        }
        try {
            const pending = readPolicyView(t.context, SESSION, t.entry,
                t.h.config, t.h.logger, "latest")
            await pause.entered
            if (change === "set-aside") t.h.owner.setAside(SESSION, ICM_NOT_MANAGING)
            if (change === "policy-replaced")
                t.entry.policy = restorePolicyHistory(t.entry.ownerState, SESSION)
            const state = t.entry.ownerState, revision = t.entry.latestViewRevision,
                refs = t.state.messageRefs
            pause.resume()
            if (change === "none") {
                const read = await pending
                assert.ok(read.rawMessages.length)
                assert.equal(t.entry.policy, t.state)
            } else {
                await assert.rejects(pending, revoked)
                assert.equal(t.entry.ownerState, state, "a revoked standalone read adopts no K8")
                assert.equal(t.entry.latestViewRevision, revision)
                assert.equal(t.state.messageRefs, refs)
            }
            assert.equal(controlWrites(t).length, 0)
        } finally { pause.resume(); await t.h.close() }
    }
})

for (const command of ["init-management", "promote", "queue-clear"] as const) {
    test(`CLI-F1 IPC lane: ${command} rechecks its original capture on admission`, async () => {
        const t = await commandFixture(), hold = gate(), read = gate(), proved = gate(), server = ipc(t)
        t.payload.command = command
        if (command !== "init-management") t.state.contextAwareness.managementPhaseActive = true
        if (command === "promote") t.payload.args = [t.goalRef]
        if (command === "queue-clear") stageOperation(t.state, { tool: "prune", callIDs: ["call_read"],
            origins: new Map(), plannedDelta: 10 })
        const reader = t.native.readMessages.bind(t.native), authorize = t.native.authorize.bind(t.native)
        t.native.readMessages = async (...args) => { const value = await reader(...args); await read.pause(); return value }
        t.native.authorize = async (...args) => { const value = await authorize(...args); await proved.pause(); return value }
        const holder = runLocalMutation(SESSION, () => hold.pause())
        try {
            await hold.entered
            read.resume(); proved.resume()
            const pending = server.invoke()
            await Promise.all([read.entered, proved.entered])
            await Promise.resolve() // dispatch is queued behind the independently held local lane
            await replace(t)
            const queue = t.state.stagedOps, grants = new Set(t.state.promotedCallIds)
            hold.resume(); await holder
            const result = await pending
            assert.equal(result.success, false)
            assert.match(result.message, revoked)
            assert.equal(controlWrites(t).length, 0)
            assert.equal(t.state.contextAwareness.managementPhaseActive, command !== "init-management")
            assert.equal(t.state.stagedOps, queue, "revoked queue-clear must not clear A's original queue")
            assert.deepEqual(t.state.promotedCallIds, grants, "revoked promote must not install a grant into A")
        } finally { hold.resume(); read.resume(); proved.resume(); await holder; server.stop(); await t.h.close() }
    })
}

/** CP-ctx-086: Core projects the invoking shell call's end; nothing else about the session changes. */
function finishInvoker(t: CommandFixture) {
    const stored: any = t.h.core.drive.snapshot().rows.find((item: any) => item.message.id === messageID)
    assert.ok(stored, "FIXTURE: the invoking row is stored")
    stored.message = row(stored.seq, "cli_f1", "assistant", { content: [{
        type: "tool", id: callID, name: "shell",
        state: { status: "completed", input: { command: "icm-cmd init-management" }, content: [{ type: "text", text: "done" }] },
        time: { created: 1000, ran: 1000, completed: 1001 },
    }] }).message
}

for (const command of ["promote", "queue-clear"] as const) {
    test(`CP-ctx-086 IPC lane: ${command} authorized while the lane is held acts only if its call is still running when it is admitted`, async () => {
        for (const finishes of [false, true]) {
            const t = await commandFixture(), hold = gate(), server = ipc(t)
            t.payload.command = command
            t.state.contextAwareness.managementPhaseActive = true
            if (command === "promote") t.payload.args = [t.goalRef]
            if (command === "queue-clear") stageOperation(t.state, { tool: "prune", callIDs: ["call_read"],
                origins: new Map(), plannedDelta: 10 })
            // Witness where the late proof runs: the real confirmLive records whether the lane is held at its start.
            let authorized!: () => void
            const authorizedP = new Promise<void>((done) => { authorized = done })
            const confirms: boolean[] = []
            const authorize = t.native.authorize.bind(t.native)
            t.native.authorize = async (...args) => {
                const value = await authorize(...args)
                authorized()
                return { ...value, async confirmLive() { confirms.push(isLaneHeld(SESSION)); return value.confirmLive() } }
            }
            const holder = runLocalMutation(SESSION, () => hold.pause())
            const before = { queue: t.state.stagedOps.length, grants: [...t.state.promotedCallIds] }
            try {
                await hold.entered
                const pending = server.invoke()
                // Authorization returned (the invoker was running); the command then joins the held lane.
                await authorizedP
                for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0))
                assert.deepEqual(confirms, [], "still waiting for the lane: the late proof has not run")
                if (finishes) finishInvoker(t) // only the stored invoker's liveness changes, during the lane wait
                hold.resume(); await holder
                const result = await pending
                const granted = [...t.state.promotedCallIds].filter((key) => !before.grants.includes(key))
                if (finishes) {
                    assert.equal(result.success, false, `${command}: finished invoker refused`)
                    assert.match(result.message, /already finished/)
                    assert.equal(t.state.stagedOps.length, before.queue, `${command}: no clear`)
                    assert.deepEqual(granted, [], `${command}: no grant`)
                } else if (command === "promote") {
                    assert.equal(result.success, true, "live promote succeeds")
                    assert.deepEqual(granted, [`msg:${id("goal")}`], "live promote grants exactly the named user message")
                } else {
                    assert.equal(result.success, true, "live queue-clear succeeds")
                    assert.equal(t.state.stagedOps.length, 0, "live queue-clear clears the staged operation")
                }
                assert.equal(controlWrites(t).length, 0, "local commands write nothing durable")
                assert.deepEqual(confirms, [true], "the late proof ran once, inside the session's mutation lane")
            } finally { hold.resume(); await holder; server.stop(); await t.h.close() }
        }
    })
}

test("CLI-F1 adapter contract: exact policy identity is required even when the entry object stays", async () => {
    const t = await commandFixture(), pause = gate()
    const bodies = t.h.context.bodies.bind(t.h.context)
    t.context.bodies = async (...args) => { const value = await bodies(...args); if (args[1]?.includes(messageID)) await pause.pause(); return value }
    try {
        const pending = t.native.authorize(t.payload)
        await pause.entered
        // Contract boundary, not a claim that the current worker replaces a published policy in-place.
        t.entry.policy = restorePolicyHistory(t.entry.ownerState, SESSION)
        pause.resume()
        await assert.rejects(pending, revoked)
        assert.equal(controlWrites(t).length, 0)
    } finally { pause.resume(); await t.h.close() }
})

test("CLI-F1 adapter: closing activation revokes an author proof already awaiting raw storage", async () => {
    const t = await commandFixture(), pause = gate()
    const bodies = t.h.context.bodies.bind(t.h.context)
    t.context.bodies = async (...args) => { const value = await bodies(...args); if (args[1]?.includes(messageID)) await pause.pause(); return value }
    try {
        const pending = t.native.authorize(t.payload)
        await pause.entered
        t.activation.closed = true
        pause.resume()
        await assert.rejects(pending, revoked)
        assert.equal(controlWrites(t).length, 0)
    } finally { pause.resume(); await t.h.close() }
})

test("CLI-F1 native persister: revocation during the initial K8 read still refuses before any CAS", async () => {
    const t = await commandFixture(), pause = gate()
    const authority = await t.native.authorize(t.payload)
    const view = t.h.context.view.bind(t.h.context)
    t.context.view = async (...args) => { const value = await view(...args); await pause.pause(); return value }
    try {
        const pending = handleInitManagement({ client: {}, state: t.state, config: t.h.config, logger: t.h.logger,
            sessionId: SESSION, messages: [], invoker: authority.invoker, check: authority.beforeInstall,
            persistCandidate: (candidate) => authority.persistCandidate("init-management", candidate) })
        await pause.entered
        await replace(t)
        pause.resume()
        const result = await pending.catch((error) => ({ success: false, message: String(error) }))
        assert.equal(result.success, false)
        assert.equal(controlWrites(t).length, 0)
        assert.equal(t.state.initManagementUsedThisEpoch, false)
    } finally { pause.resume(); await t.h.close() }
})

for (const turn of ["initial", "rebased"] as const) {
    test(`CLI-F1 adapter contract: revoked ${turn} common CAS is not dispatched`, async () => {
        let t!: CommandFixture
        const factory = adapterAtWriterBoundary(async (context, sessionID, input) => {
            if (turn === "initial") await replace(t)
            return commitIcmV2StateRebased(context, sessionID, { ...input,
                rebase: async (fresh) => {
                    const next = await input.rebase(fresh)
                    assert.ok(next, "the real adapter first composed its same-entry stale candidate")
                    if (turn === "rebased") await replace(t)
                    return next
                } })
        })
        t = await commandFixture(factory)
        const commit = t.h.context.commit.bind(t.h.context)
        let calls = 0
        t.context.commit = async (...args) => {
            if (isCommand(args[1]) && ++calls === 1 && turn === "rebased") {
                const view = await t.h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
                const loaded = await loadIcmV2State(t.h.core.domain, SESSION, view)
                loaded.state.stats.totalManageTokens = 99
                assert.equal((await t.h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" },
                    records: [], state: encodeIcmV2State(loaded.state) })).ok, true)
            }
            return commit(...args)
        }
        try {
            const result = await init(t).catch((error) => ({ success: false, message: String(error) }))
            assert.equal(result.success, false)
            assert.equal(calls, turn === "initial" ? 0 : 1, "common check must run immediately before BOTH attempts")
            assert.match(result.message, revoked)
            assert.equal(t.state.initManagementUsedThisEpoch, false)
        } finally { await t.h.close() }
    })
}

test("CLI-F1 native positive: one genuine stale rebase retains fresh stats and label high-water", async () => {
    const t = await commandFixture(), commit = t.h.context.commit.bind(t.h.context)
    let calls = 0
    t.context.commit = async (...args) => {
        if (isCommand(args[1]) && ++calls === 1) {
            const view = await t.h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
            const loaded = await loadIcmV2State(t.h.core.domain, SESSION, view)
            loaded.state.stats.totalManageTokens = 99
            loaded.state.blockLabelHighWater = 37
            assert.equal((await t.h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" },
                records: [], state: encodeIcmV2State(loaded.state) })).ok, true)
        }
        return commit(...args)
    }
    try {
        const result = await init(t)
        assert.equal(result.success, true, result.message)
        assert.equal(calls, 2)
        assert.equal(t.entry.ownerState.stats.totalManageTokens, 99)
        assert.equal(t.entry.ownerState.blockLabelHighWater, 37)
        assert.equal(decodeIcmV2State(controlWrites(t)[1].state).blockLabelHighWater, 37)
    } finally { await t.h.close() }
})

for (const command of ["init-management", "reset"] as const) {
    test(`CLI-F1 accepted ${command}: a delayed receipt preserves the Core fact without revoked local adoption`, async () => {
        const t = await commandFixture(), pause = gate(), server = ipc(t)
        if (command === "reset") resetReady(t)
        t.state.persistPending = true; t.state.persistPendingReason = "CLI-F1 retained dirtiness"
        const commit = t.h.context.commit.bind(t.h.context)
        let revision = -1
        t.context.commit = async (...args) => {
            const result = await commit(...args)
            if (isCommand(args[1])) {
                assert.equal(result.ok, true, "the actual Core transaction accepted BEFORE revocation")
                if (result.ok) revision = result.revision
                assert.ok((await t.h.core.domain.view(SESSION, { presented: false })).commits.some((item) => item.revision === revision))
                await pause.pause()
            }
            return result
        }
        try {
            const pending = server.invoke()
            await pause.entered
            await replace(t)
            const ownerState = t.entry.ownerState, latest = t.entry.latestViewRevision
            pause.resume()
            const result = await pending
            assert.equal(t.entry.ownerState, ownerState)
            assert.equal(t.entry.latestViewRevision, latest)
            assert.equal(t.state.persistPending, true)
            assert.equal(t.state.persistPendingReason, "CLI-F1 retained dirtiness")
            assert.equal(t.state.initManagementUsedThisEpoch, false)
            assert.equal(t.state.resetActive, false)
            assert.equal(result.success, false)
            assert.match(result.message, accepted)
            assert.doesNotMatch(result.message, /nothing was changed|nothing was applied|could not durably record/)
            assert.equal(controlWrites(t).length, 1)
            // Handover, set-aside and return drop only A's local lifetime; Core keeps the accepted commit fact.
            assert.ok((await t.h.core.domain.view(SESSION, { presented: false })).commits.some((item) => item.revision === revision))
        } finally { pause.resume(); server.stop(); await t.h.close() }
    })

    test(`CP-ctx-086 accepted ${command}: the invoker finishing after submission keeps the accepted write, its install and its receipt`, async () => {
        const t = await commandFixture(), pause = gate(), server = ipc(t)
        if (command === "reset") resetReady(t)
        const commit = t.h.context.commit.bind(t.h.context)
        let revision = -1
        t.context.commit = async (...args) => {
            const result = await commit(...args)
            if (isCommand(args[1])) {
                assert.equal(result.ok, true, "Core accepted the command's write while its invoker ran")
                if (result.ok) revision = result.revision
                await pause.pause()
            }
            return result
        }
        try {
            const pending = server.invoke()
            await pause.entered
            finishInvoker(t) // only the stored invoker's liveness changes: owner and eligibility stay
            pause.resume()
            const result = await pending
            assert.equal(result.success, true, "an accepted write is not cancelled by its call finishing")
            assert.doesNotMatch(result.message, /already finished|authorization is no longer current/)
            assert.equal(controlWrites(t).length, 1)
            assert.ok((await t.h.core.domain.view(SESSION, { presented: false })).commits.some((item) => item.revision === revision))
            assert.equal(t.state.contextAwareness.managementPhaseActive, true, "the ordinary local install happened")
            if (command === "reset") assert.equal(t.state.resetActive, true)
            else assert.equal(t.state.initManagementUsedThisEpoch, true)
        } finally { pause.resume(); server.stop(); await t.h.close() }
    })

    test(`CLI-F1 handler contract: ${command} independently fences installation after the persister's final check`, async () => {
        const t = await commandFixture()
        if (command === "reset") resetReady(t)
        const authority = await t.native.authorize(t.payload)
        const ctx = { client: {}, state: t.state, config: t.h.config, logger: t.h.logger,
            sessionId: SESSION, messages: [], invoker: authority.invoker, check: authority.beforeInstall,
            persistCandidate: async (candidate: Parameters<typeof authority.persistCandidate>[1]) => {
                const persisted = await authority.persistCandidate(command, candidate)
                assert.equal(persisted, true, "native persister returned after its own final check")
                // Legitimate await boundary in the handler's persister contract, no hostile getter.
                await replace(t)
                return persisted
            } }
        try {
            const result = await (command === "reset" ? handleReset(ctx) : handleInitManagement(ctx))
                .catch((error) => ({ success: false, message: String(error) }))
            assert.equal(result.success, false)
            assert.match(result.message, accepted)
            assert.equal(t.state.initManagementUsedThisEpoch, false)
            assert.equal(t.state.resetActive, false)
            assert.equal(t.state.contextAwareness.managementCycleCount, 0)
            assert.equal(controlWrites(t).length, 1, "accepted persistence is not cancelled or retried")
        } finally { await t.h.close() }
    })
}

test("CLI-F1 IPC diagnostics: status and enumerate do not acquire command authority or raw history", async () => {
    const t = await commandFixture(), server = ipc(t)
    t.native.authorize = async () => { throw new Error("a diagnostic must not authorize") }
    t.native.readMessages = async () => { throw new Error("a diagnostic must not read raw history") }
    try {
        assert.equal((await server.invoke({ ...t.payload, command: "context-status" })).success, true)
        const result = await server.invoke({ ...t.payload, command: "enumerate" })
        assert.doesNotMatch(result.message, /a diagnostic must not/)
        assert.equal(controlWrites(t).length, 0)
    } finally { server.stop(); await t.h.close() }
})

test("CLI-F1 IPC reply: owner revocation after synchronous installation reports an accepted but revoked command", async () => {
    for (const turns of [1, 2]) {
        const t = await commandFixture(), server = ipc(t), authorize = t.native.authorize.bind(t.native)
        const responses: { installed: boolean; revoked: boolean }[] = []
        // owner.setAside is the synchronous host-side revocation (Core emits no event for a
        // handover), so the order against the reply is placed, not counted in promise turns:
        // 1: queued from the handler's own install-time check, so it runs after the handler's
        //    synchronous installation and before the IPC reply check and Response construction;
        // 2: the confusable twin, taken only AFTER the valid response is constructed.
        const revoke = () => t.h.owner.setAside(SESSION, ICM_NOT_MANAGING)
        const Response = globalThis.Response
        // Observe actual response construction independently of the guard under test.
        globalThis.Response = class extends Response {
            constructor(...args: ConstructorParameters<typeof Response>) {
                super(...args)
                responses.push({ installed: t.state.initManagementUsedThisEpoch, revoked: t.h.owner.sessions.get(SESSION) !== t.entry })
                if (turns === 2) revoke()
            }
        }
        t.native.authorize = async (...args) => {
            const authority = await authorize(...args)
            return { ...authority,
                async persistCandidate(...input) {
                    const persisted = await authority.persistCandidate(...input)
                    assert.equal(persisted, true, "the actual Core transaction accepted BEFORE any revocation")
                    return persisted
                },
                beforeInstall() {
                    const installation = authority.beforeInstall()
                    if (turns === 1) queueMicrotask(revoke)
                    return installation
                } }
        }
        try {
            const result = await server.invoke()
            assert.deepEqual(responses, [{ installed: true, revoked: turns === 1 }],
                "the placed installation/revocation order is observed at response construction, not test resumption")
            assert.equal(t.h.owner.sessions.has(SESSION), false)
            assert.equal(t.entry.policy, null)
            assert.equal(t.state.initManagementUsedThisEpoch, true, "a later set-aside does not cancel a completed synchronous installation")
            assert.equal(result.success, turns === 2)
            if (turns === 1) assert.match(result.message, accepted)
            assert.equal(controlWrites(t).length, 1)
            assert.doesNotMatch(result.message, /nothing was changed|nothing was applied/)
        } finally { globalThis.Response = Response; server.stop(); await t.h.close() }
    }
})

/** Real new-row context consumer over the existing composed fixture. It runs the
 * actual observation/accounting/phase/render/C9 producer, not checkpoint++ or a
 * replacement reconciler. This is still C0 in-process composition, NOT a worker. */
async function ordinary(t: CommandFixture, name: string) {
    t.h.core.drive.append(row(t.h.core.drive.snapshot().clock + 1, name, "assistant", {
        content: [{ type: "text", text: "Continue the evidence investigation" }],
    }))
    await t.h.prepare()
    await t.h.driver.context(t.h.event(name))
    assert.ok(!t.h.logs.includes("ICM row capture failed; row consumed"), t.h.logs.join("\n"))
}
async function semanticFixture(factory = createIcmV2CommandServices) {
    const t = await commandFixture(factory, true, 1000)
    await ordinary(t, "cli_semantic_warm") // earn the observation's turn watermark before testing within-turn work
    assert.equal(t.state.contextAwareness.managementPhaseActive, false)
    assert.equal(t.state.assessmentCheckpointActive, false)
    assert.equal(t.state.initManagementUsedThisEpoch, false)
    return t
}
function armCheckpoint(t: CommandFixture) {
    const interval = t.state.enrolledContextAwareness!.accumulationInterval.optimize
    assert.equal(interval, 1000, "explicit fixture policy was enrolled, not changed at runtime")
    assert.ok(t.state.contextAwareness.lastTokenCount! > interval)
    t.state.accumulationCounter = interval // explicit starting work operand; never set the epoch or checkpoint result
    t.state.accumulationAnchor = t.state.contextAwareness.lastTokenCount! - interval
}
function checkpointProof(t: CommandFixture, epoch: number) {
    assert.equal(t.h.owner.sessions.get(SESSION), t.entry)
    assert.equal(t.entry.policy, t.state)
    assert.equal(t.activation.closed, false)
    assert.equal(t.state.checkpointEpoch, epoch + 1, "the real context producer advanced the same policy")
    assert.equal(t.state.isNewTurnThisStep, false)
    assert.equal(t.state.assessmentCheckpointActive, true)
    assert.equal(t.state.contextAwareness.managementPhaseActive, false)
    assert.equal(t.state.initManagementUsedThisEpoch, false)
    assert.equal(t.state.initControlRecord, null, "native user !shell has no local v1 tool-call control record")
    assert.ok(t.h.logs.includes("Assessment checkpoint fired"))
}
const operatorWrites = (t: CommandFixture) => t.h.commits.filter((input) => input.author.kind === "operator")

test("CLI-F1 semantic producer: an ordinary new row earns the same-pair next checkpoint", async () => {
    const t = await semanticFixture()
    try {
        const epoch = t.state.checkpointEpoch
        armCheckpoint(t)
        await ordinary(t, "cli_semantic_checkpoint_control")
        checkpointProof(t, epoch)
    } finally { await t.h.close() }
})

for (const turn of ["initial", "rebased"] as const) {
    test(`CLI-F1 semantic pre-CAS: ${turn} write refuses a real same-pair checkpoint transition`, async () => {
        let t!: CommandFixture, fired = false
        const factory = adapterAtWriterBoundary(async (context, sid, input) => {
            const advance = async () => {
                const epoch = t.state.checkpointEpoch
                await ordinary(t, `cli_semantic_before_${turn}`)
                checkpointProof(t, epoch)
                fired = true
            }
            if (turn === "initial") await advance()
            return commitIcmV2StateRebased(context, sid, { ...input, rebase: async (fresh) => {
                const next = await input.rebase(fresh)
                assert.ok(next, "original same-pair composition must first succeed")
                if (turn === "rebased") await advance()
                return next
            } })
        })
        t = await semanticFixture(factory)
        const commit = t.context.commit.bind(t.context), server = ipc(t)
        let calls = 0
        t.context.commit = async (...args) => {
            if (args[1].author.kind === "operator" && ++calls === 1 && turn === "rebased") {
                const view = await t.h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
                const loaded = await loadIcmV2State(t.h.core.domain, SESSION, view)
                loaded.state.stats.totalManageTokens = 99
                assert.equal((await t.h.core.domain.commit(SESSION, { base: view.revision,
                    author: { kind: "operator" }, records: [], state: encodeIcmV2State(loaded.state) })).ok, true)
            }
            return commit(...args)
        }
        try {
            const epoch = t.state.checkpointEpoch
            armCheckpoint(t)
            const result = await server.invoke()
            assert.equal(fired, true, "independent producer prerequisite, not the command's caught refusal")
            assert.equal(calls, turn === "initial" ? 0 : 1, "no obsolete semantic CAS may be dispatched")
            assert.equal(result.success, false)
            checkpointProof(t, epoch)
        } finally { server.stop(); await t.h.close() }
    })
}

test("CLI-F1 semantic post-accept: next checkpoint before its C9 write survives a delayed old init receipt", async () => {
    const t = await semanticFixture(), receipt = gate(), c9 = gate(), server = ipc(t)
    const commit = t.context.commit.bind(t.context), epoch = t.state.checkpointEpoch
    let contextJob: Promise<void> | undefined, acceptedRevision = -1
    let readyReturned = false
    const authorize = t.native.authorize.bind(t.native)
    t.native.authorize = async (...args) => {
        const authority = await authorize(...args)
        return { ...authority, async persistCandidate(...input) {
            const result = await authority.persistCandidate(...input)
            readyReturned = result
            return result
        } }
    }
    t.context.commit = async (...args) => {
        if (args[1].author.kind === "preparation" && decodeIcmV2State(args[1].state).checkpointEpoch === epoch + 1)
            await c9.pause() // live phase already changed; Core has not received its checkpoint write
        const result = await commit(...args)
        if (args[1].author.kind === "operator") {
            assert.equal(result.ok, true)
            if (result.ok) acceptedRevision = result.revision
            await receipt.pause()
        }
        return result
    }
    try {
        armCheckpoint(t)
        const pending = server.invoke()
        await receipt.entered
        contextJob = ordinary(t, "cli_semantic_while_receipt_waits")
        await c9.entered
        checkpointProof(t, epoch) // prerequisites OUTSIDE the command handler/catch
        const core = await t.h.core.domain.view(SESSION, { presented: false })
        assert.equal(decodeIcmV2State(core.state!).checkpointEpoch, epoch)
        assert.ok(core.commits.some((item) => item.revision === acceptedRevision))
        // Reading the old command's accepted history is not permission to consume
        // the newer checkpoint's opportunity, unlike the no-transition positives.
        await t.native.readMessages(SESSION)
        checkpointProof(t, epoch)
        const held = t.entry.ownerState
        receipt.resume()
        const result = await pending
        assert.equal(readyReturned, false, "the persister must not certify stale installation readiness")
        assert.equal(t.entry.ownerState, held, "old accepted reply must not republish its obsolete history")
        checkpointProof(t, epoch)
        assert.equal(result.success, false)
        assert.match(result.message, accepted)
        assert.doesNotMatch(result.message, /nothing was changed|nothing was applied/)
        assert.equal(operatorWrites(t).length, 1, "acceptance is neither cancelled nor retried")
        c9.resume()
        await contextJob
        contextJob = undefined
        checkpointProof(t, epoch)
        const completed = decodeIcmV2State((await t.h.core.domain.view(SESSION, { presented: false })).state!)
        assert.equal(completed.checkpointEpoch, epoch + 1)
        assert.equal(completed.initManagementUsedThisEpoch, false, "the completed checkpoint must durably keep its own unused opportunity")
    } finally { receipt.resume(); c9.resume(); await contextJob; server.stop(); await t.h.close() }
})

test("CLI-F1 semantic preinstall: a checkpoint after the persister returns cannot be closed by old init", async () => {
    const t = await semanticFixture(), server = ipc(t), authorize = t.native.authorize.bind(t.native)
    const epoch = t.state.checkpointEpoch
    let fired = false
    t.native.authorize = async (...args) => {
        const authority = await authorize(...args)
        return { ...authority, async persistCandidate(...input) {
            const result = await authority.persistCandidate(...input)
            assert.equal(result, true)
            await ordinary(t, "cli_semantic_before_handler_install")
            checkpointProof(t, epoch)
            fired = true
            return result
        } }
    }
    try {
        armCheckpoint(t)
        const result = await server.invoke()
        assert.equal(fired, true, "producer prerequisite is independent of the caught command result")
        checkpointProof(t, epoch)
        assert.equal(result.success, false)
        assert.match(result.message, accepted)
        assert.equal(operatorWrites(t).length, 1)
    } finally { server.stop(); await t.h.close() }
})

for (const command of ["init-management", "reset"] as const) {
    test(`CLI-F1 semantic own-adoption positive: ${command} installs once after reading its accepted K8`, async () => {
        const t = await semanticFixture(), receipt = gate(), server = ipc(t)
        if (command === "reset") resetReady(t)
        const commit = t.context.commit.bind(t.context), epoch = t.state.checkpointEpoch
        const cycles = t.state.contextAwareness.managementCycleCount
        t.context.commit = async (...args) => {
            const result = await commit(...args)
            if (args[1].author.kind === "operator") { assert.equal(result.ok, true); await receipt.pause() }
            return result
        }
        try {
            const pending = server.invoke()
            await receipt.entered
            const held = t.entry.ownerState
            await t.native.readMessages(SESSION) // genuine Core read + held-history adoption, before the RPC reply
            assert.notEqual(t.entry.ownerState, held)
            assert.equal(t.state.checkpointEpoch, epoch, "no intervening semantic transition")
            if (command === "reset") {
                assert.equal(t.state.contextAwareness.managementCycleCount, cycles + 1, "actual history adoption, not a supplied cycle bump")
                assert.equal(t.state.contextAwareness.managementPhaseActive, true)
                assert.equal(t.state.phaseHadManagementTool, true)
            } else {
                assert.equal(t.state.initManagementUsedThisEpoch, true, "actual history adoption consumed the original opportunity")
                assert.equal(t.state.contextAwareness.managementPhaseActive, false)
            }
            receipt.resume()
            const result = await pending
            assert.equal(result.success, true, result.message)
            assert.equal(t.state.contextAwareness.managementPhaseActive, true)
            assert.equal(t.state.initControlRecord, null)
            assert.equal(t.state.contextAwareness.managementCycleCount, cycles + (command === "reset" ? 1 : 0), "own history credit is settled once, not incremented twice")
            assert.equal(t.state.resetActive, command === "reset")
            assert.equal(operatorWrites(t).length, 1)
        } finally { receipt.resume(); server.stop(); await t.h.close() }
    })
}

/** Explicit applied-phase fixture inputs above; the actual ordinary context
 * producer supplies the six-step exit and its earned-credit settlement below. */
async function finishOrdinaryPhase(t: CommandFixture, prefix: string) {
    assert.equal(t.state.contextAwareness.managementPhaseActive, true)
    assert.equal(t.state.phaseHadManagementTool, true)
    const cycles = t.state.contextAwareness.managementCycleCount
    for (let n = 0; n < 8 && t.state.contextAwareness.managementPhaseActive; n++)
        await ordinary(t, `${prefix}_${n}`)
    assert.equal(t.state.contextAwareness.managementPhaseActive, false, "real within-turn sunset, not a supplied phase flip")
    assert.equal(t.state.phaseHadManagementTool, false)
    assert.equal(t.state.lastExitTier, null, "actual exit cleanup consumes the provisional tier")
    assert.ok(t.h.logs.includes("Management cycle ended — within-turn sunset"))
    assert.equal(t.state.contextAwareness.managementCycleCount, cycles + 1, "the actual phase close settled its one earned credit")
    assert.equal(t.state.resetActive, false)
    assert.equal(t.h.owner.sessions.get(SESSION), t.entry)
    assert.equal(t.entry.policy, t.state)
    assert.equal(t.activation.closed, false)
}

test("CLI-F1 semantic reset pre-CAS: ordinary sunset revokes the original earned-phase basis", async () => {
    let t!: CommandFixture, exited = false
    const factory = adapterAtWriterBoundary(async (context, sid, input) => {
        await finishOrdinaryPhase(t, "cli_reset_before_cas")
        exited = true
        return commitIcmV2StateRebased(context, sid, input)
    })
    t = await semanticFixture(factory)
    resetReady(t)
    const server = ipc(t), count = operatorWrites(t).length
    try {
        const result = await server.invoke()
        assert.equal(exited, true, `producer prerequisite is independent of command refusal: ${result.message}`)
        assert.equal(operatorWrites(t).length, count, "obsolete earned-phase CAS must not be dispatched")
        assert.equal(result.success, false)
        assert.equal(t.state.resetActive, false)
    } finally { server.stop(); await t.h.close() }
})

test("CLI-F1 semantic reset preinstall: accepted settlement does not retarget a phase that ordinarily ended", async () => {
    const t = await semanticFixture(), server = ipc(t), authorize = t.native.authorize.bind(t.native)
    resetReady(t)
    let exited = false, credits = -1
    t.native.authorize = async (...args) => {
        const authority = await authorize(...args)
        return { ...authority, async persistCandidate(...input) {
            const result = await authority.persistCandidate(...input)
            assert.equal(result, true)
            await finishOrdinaryPhase(t, "cli_reset_before_install")
            credits = t.state.contextAwareness.managementCycleCount
            exited = true
            return result
        } }
    }
    try {
        const result = await server.invoke()
        assert.equal(exited, true, `independent ordinary sunset prerequisite: ${result.message}`)
        assert.equal(t.state.resetActive, false)
        assert.equal(t.state.contextAwareness.managementPhaseActive, false)
        assert.equal(t.state.contextAwareness.managementCycleCount, credits)
        assert.equal(result.success, false)
        assert.match(result.message, accepted)
        assert.equal(operatorWrites(t).length, 1)
    } finally { server.stop(); await t.h.close() }
})

test("CLI-F1 semantic reset history positive: a genuine stale rebase adopts fresh history without unearned credit", async () => {
    // Core history is an explicit contract input, advanced by an actual separate
    // transaction. This is NOT seven fabricated management executions or a worker.
    for (const active of [false, true]) {
        const t = await semanticFixture(), server = ipc(t)
        resetReady(t)
        t.state.contextAwareness.managementPhaseActive = active
        t.state.phaseHadManagementTool = false
        const commit = t.context.commit.bind(t.context)
        let calls = 0
        t.context.commit = async (...args) => {
            if (args[1].author.kind === "operator" && ++calls === 1) {
                const view = await t.h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
                const loaded = await loadIcmV2State(t.h.core.domain, SESSION, view)
                loaded.state.managementCycleCount = 7
                assert.equal((await t.h.core.domain.commit(SESSION, { base: view.revision,
                    author: { kind: "operator" }, records: [], state: encodeIcmV2State(loaded.state) })).ok, true)
            }
            return commit(...args)
        }
        try {
            const result = await server.invoke()
            assert.equal(result.success, true, result.message)
            assert.equal(calls, 2, "one actual stale-base rebase, not a synthetic accepted outcome")
            assert.equal(t.entry.ownerState.managementCycleCount, 7)
            assert.equal(t.state.contextAwareness.managementCycleCount, 7, "install the actual accepted history total even when this reset earns no credit")
            assert.equal(t.state.resetActive, true)
        } finally { server.stop(); await t.h.close() }
    }
})
