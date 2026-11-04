import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import ts from "typescript"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { createIcmIpcServer, type IpcPayload } from "../lib/ipc-server"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { commitIcmV2StateRebased } from "../lib/host/v2/state-commit"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { MISSING_INVOKER_MESSAGE } from "../lib/host/v2/shell"
import { v2ToolRow } from "../lib/host/tool-binding"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { handleInitManagement } from "../lib/commands/init-management"
import { handleReset } from "../lib/commands/reset"
import { runLocalMutation } from "../lib/state/mutation-lane"
import { stageOperation } from "../lib/state/staged-queue"
import { harness, id, row, type ServicesFixture } from "./host-v2-services-fixture"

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

/** Only these two CAS-window tests decorate the common-writer call boundary.
 * The entire current adapter module is transpiled unchanged; its five real runtime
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
        "./shell": { MISSING_INVOKER_MESSAGE },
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
async function commandFixture(factory = createIcmV2CommandServices) {
    const h = await harness((config) => { config.contextAwareness.reset.enabled = true }, { releaseLifecycle: true })
    // This is the fixture-owned forwarding object, never Core's readonly domain.
    const context = h.context as { -readonly [K in keyof ServicesFixture["context"]]: ServicesFixture["context"][K] }
    h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "cli_user", "user", { text: "Refine the earlier investigation" }))
    h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "cli_f1", "assistant", { content: [{
        type: "tool", id: callID, name: "shell", state: { status: "running", input: { command: "icm-cmd init-management" }, metadata: {} },
        time: { created: 1000, ran: 1000 },
    }] }))
    await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!
    assert.ok(entry?.policy)
    const state = entry.policy
    state.contextAwareness.activated = true // explicit eligible A; release/cold B must not inherit this transient fixture input
    state.resolvedMode = "optimize"
    const activation = { closed: false }
    const native = factory({ context: h.context, config: h.config, logger: h.logger,
        activation, getSlot: (sessionID) => h.owner.sessions.get(sessionID) })
    await native.readMessages(SESSION)
    const goalRef = state.messageRefs.byRawId.get(id("goal"))!
    assert.ok(goalRef)
    const payload: IpcPayload = { command: "init-management", args: [], sessionId: SESSION,
        shellSource: "tool", messageID, invokerCallId: callID }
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
    return { stop: server.stop, async invoke(payload = t.payload) {
        const response = await fetch(new Request(`${server.url}/command`, { method: "POST",
            headers: { authorization: `Bearer ${server.token}` }, body: JSON.stringify(payload) }))
        return { status: response.status, ...(await response.json() as { success: boolean; message: string }) }
    } }
}

async function replace(t: CommandFixture) {
    const raw = await t.h.core.domain.bodies(SESSION, [messageID], { presented: false })
    assert.equal(raw.length, 1, "a still-live raw invoker does not transfer command authority")
    await t.h.core.domain.release(SESSION)
    assert.equal(t.entry.released, true)
    assert.equal(t.h.owner.sessions.has(SESSION), false, "real release removed A from the lifecycle-owned map")
    assert.equal((await t.h.owner.reenroll(SESSION)).ok, true)
    assert.equal(await t.h.core.drive.enroll(facts()), true)
    await t.h.prepare()
    const next = t.h.owner.sessions.get(SESSION)!
    assert.ok(next?.policy)
    assert.notEqual(next, t.entry)
    assert.notEqual(next.policy, t.state)
    assert.equal(next.policy.contextAwareness.activated, false, "fresh B is not eligible merely because A was")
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
        check: authority.check,
        persistCandidate: (candidate) => authority.persistCandidate("init-management", candidate),
    }))
}

test("CLI-F1 IPC positive: current init and reset keep durable-before-live ordering", async () => {
    for (const command of ["init-management", "reset"] as const) {
        const t = await commandFixture()
        if (command === "reset") resetReady(t)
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
            sessionId: SESSION, messages: [], invoker: authority.invoker, check: authority.check,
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
            // Release itself intentionally clears K8. It does NOT erase the accepted commit fact.
            assert.ok((await t.h.core.domain.view(SESSION, { presented: false })).commits.some((item) => item.revision === revision))
        } finally { pause.resume(); server.stop(); await t.h.close() }
    })

    test(`CLI-F1 handler contract: ${command} independently fences installation after the persister's final check`, async () => {
        const t = await commandFixture()
        if (command === "reset") resetReady(t)
        const authority = await t.native.authorize(t.payload)
        const ctx = { client: {}, state: t.state, config: t.h.config, logger: t.h.logger,
            sessionId: SESSION, messages: [], invoker: authority.invoker, check: authority.check,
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
        let release: Promise<void> | undefined
        const responses: { installed: boolean; revoked: boolean }[] = []
        const Response = globalThis.Response
        // Observe actual response construction independently of the guard under test.
        globalThis.Response = class extends Response {
            constructor(...args: ConstructorParameters<typeof Response>) {
                super(...args)
                responses.push({ installed: t.state.initManagementUsedThisEpoch, revoked: t.entry.released })
            }
        }
        t.native.authorize = async (...args) => {
            const authority = await authorize(...args)
            return { ...authority, async persistCandidate(...input) {
                const persisted = await authority.persistCandidate(...input)
                assert.equal(persisted, true)
                const revoke = () => { release = t.h.core.domain.release(SESSION) }
                // The actual C0/owner lifecycle supplies the remaining promise turns.
                // The confusable twin revokes only AFTER the valid response is constructed.
                queueMicrotask(() => { if (turns === 2) queueMicrotask(revoke); else revoke() })
                return persisted
            } }
        }
        try {
            const result = await server.invoke()
            await release
            assert.deepEqual(responses, [{ installed: true, revoked: turns === 1 }],
                "calibrate actual installation/revocation order at response construction, not test resumption")
            assert.equal(t.entry.released, true)
            assert.equal(t.state.initManagementUsedThisEpoch, true, "a later release does not cancel a completed synchronous installation")
            assert.equal(result.success, turns === 2)
            if (turns === 1) assert.match(result.message, accepted)
            assert.equal(controlWrites(t).length, 1)
            assert.doesNotMatch(result.message, /nothing was changed|nothing was applied/)
        } finally { globalThis.Response = Response; await release; server.stop(); await t.h.close() }
    }
})
