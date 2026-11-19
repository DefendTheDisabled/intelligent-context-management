/** A7 audit fixes (relay 2026-11-08T19-02_review_icm3-a7-base-audit.md, CP-ctx-074 Rev 44):
 * A7-01 command policy reads keep the session's serving boundary; A7-02 a restart returns the init
 * opportunity of a phase it cut short (v1 CP-ctx-068 R4); A7-05 a late `prepared` never publishes its
 * accounting cut into a newer preparation. Each case runs the actual producer and its opposing control. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, fixtureRows, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { createIcmIpcServer } from "../lib/ipc-server"
import { shellCredential } from "./ipc-test-credential"
import { createCommandExecuteHandler } from "../lib/hooks"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { handleInitManagement } from "../lib/commands/init-management"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover"
import { createA3Fixture, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { setup as setupAccounting, id } from "./instruments/icm3-accounting-fixture"

const silent: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return silent } }

// ---------------------------------------------------------------------------------------------
// A7-01: the C0 rows the audit's witness uses. Core's native checkpoint at 90 was written by model
// `test/a`; a request served by another model keeps the older population (boundary 40). The newest
// assistant row (100) is served by that other model and holds the invoking shell call.
// ---------------------------------------------------------------------------------------------
const OTHER = { providerID: "other", id: "other" } as const
const NATIVE = { providerID: "test", id: "a" } as const
const INVOKER = "msg_a7_invoker", CALL = "call_a7_invoker"

async function boundaryScene(boundary: typeof OTHER | typeof NATIVE | null) {
    const restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    const rows = [...fixtureRows().filter((row) => ["msg_summary", "msg_between", "msg_native"].includes(row.message.id)),
        { seq: 100, message: decodeRow({ id: INVOKER, type: "assistant", agent: "build", model: OTHER,
            content: [{ type: "tool", id: CALL, name: "shell", state: { status: "running",
                input: { command: "icm-cmd queue-clear" }, metadata: {} }, time: { created: 100, ran: 100 } }],
            time: { created: 100 } }) }]
    const core = createFake(rows, { sessionID: SESSION })
    const registration = await core.domain.register({ ...FOUNDATION_OWNER, owns: () => true, labels: null })
    await core.drive.enroll(facts())
    const config = deepCloneConfig(defaultConfig)
    config.contextAwareness.stepProtection = 0
    const slot: any = createIcmV2SessionState()
    slot.policy = createSessionState()
    slot.policy.sessionId = SESSION
    applyEnrollmentContextAwarenessPolicy(slot.policy, config.contextAwareness, {
        sessionID: SESSION, isSubAgent: false, agentName: "build", modelId: OTHER.id, variant: undefined })
    slot.ownerState.writerSessionID = SESSION
    slot.boundary = boundary
    const commands = createIcmV2CommandServices({ context: core.domain, getSlot: () => slot, config, logger: silent,
        activation: { closed: false } })
    const refuse = () => { throw new Error("A7-01 reads only; no commit is valued here") }
    const bridge = recordsToolBridge(core.domain, () => slot, config, silent, { select: refuse as any, revalue: refuse as any })
    return { core, slot, config, commands, bridge,
        async close() { try { await registration.dispose() } finally { restoreBinding() } } }
}

/** The actual IPC request handler with the real native adapter; only Bun.serve's socket is captured. */
function ipc(scene: Awaited<ReturnType<typeof boundaryScene>>) {
    const prior = (globalThis as any).Bun
    let fetch!: (request: Request) => Promise<Response>
    let server: ReturnType<typeof createIcmIpcServer>
    try {
        ;(globalThis as any).Bun = { serve(input: any) { fetch = input.fetch; return { port: 9999, stop() {}, unref() {} } } }
        server = createIcmIpcServer({ client: {}, native: scene.commands, config: scene.config, logger: silent })
    } finally { (globalThis as any).Bun = prior }
    return { stop: () => server.stop(), async invoke() {
        const response = await fetch(new Request(`${server.url}/command`, { method: "POST",
            headers: { authorization: `Bearer ${shellCredential(server,
                { type: "tool", sessionID: SESSION, messageID: INVOKER, callID: CALL })}` },
            body: JSON.stringify({ command: "queue-clear", args: [],
                sessionId: SESSION, shellSource: "tool", messageID: INVOKER, invokerCallId: CALL }) }))
        return { status: response.status, ...(await response.json() as { success: boolean; message: string }) }
    } }
}

const population = (slot: any) => slot.policy.icmPopulation?.boundary

for (const [name, boundary, expected] of [
    ["fallback-model", OTHER, 40],
    ["matching-model", NATIVE, 90],
    // Before any preparation in this process: the newest assistant row's model (CP-ctx-074 §2.6).
    ["cold-command", null, 40],
] as const)
    test(`A7-01 ${name}: the actual IPC command read keeps the serving boundary, and the next tool read inherits nothing`, async () => {
        const scene = await boundaryScene(boundary)
        const server = ipc(scene)
        try {
            const reply = await server.invoke()
            assert.equal(reply.success, false, "queue-clear outside a management phase is refused by its handler, after the read")
            assert.match(reply.message, /management phase/i)
            assert.equal(population(scene.slot), expected, "the command's own policy read uses the serving boundary")
            assert.deepEqual(scene.slot.boundary, boundary, "a command read publishes no boundary of its own")
            const next = await scene.bridge.readPolicyView(SESSION)
            assert.equal(next.basis.view.population!.boundary, expected, "the following tool read is not moved by the command")
            assert.deepEqual(next.basis.boundary, boundary ?? OTHER)
            const ids = (next as unknown as { messages: Array<{ info: { id: string } }> }).messages.map((message) => message.info.id)
            if (expected === 40) assert.deepEqual(ids.slice(0, 2), ["msg_summary", "msg_between"])
            else assert.equal(ids.includes("msg_between"), false, "the matching model's own checkpoint hides the older rows")
        } finally { server.stop(); await scene.close() }
    })

test("A7-01 operator /icm stats: the actual command-execute handler keeps the fallback population for the next tool read", async () => {
    const scene = await boundaryScene(OTHER)
    try {
        const reports: string[] = []
        const handler = createCommandExecuteHandler({
            client: { session: { prompt: async ({ body }: any) => { reports.push(body.parts.map((part: any) => part.text).join("")) } } },
            getState: () => scene.slot.policy, readMessages: (id) => scene.commands.readMessages(id),
            sweep: async () => { throw new Error("not exercised") },
        }, silent, scene.config)
        await assert.rejects(handler({ command: "icm", sessionID: SESSION, arguments: "stats" }, { parts: [] }), /__ICM_STATS_HANDLED__/)
        assert.equal(reports.length, 1, "the operator report was produced from the read")
        assert.equal(population(scene.slot), 40)
        assert.deepEqual(scene.slot.boundary, OTHER)
        assert.equal((await scene.bridge.readPolicyView(SESSION)).basis.view.population!.boundary, 40)
    } finally { await scene.close() }
})

// ---------------------------------------------------------------------------------------------
// A7-02: the audit's Appendix A witness inverted, through the actual tool-shell command, native writer,
// policy-event writer and cold owner, in OPTIMIZE (compact bypasses the opportunity gate).
// ---------------------------------------------------------------------------------------------
async function initCommand(h: A3Fixture, suffix: string) {
    const id = `msg_a7_init_${suffix}`, call = `call_a7_init_${suffix}`
    await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model: h.runtime.owner.sessions.get(h.sid)!.boundary,
        content: [{ type: "tool", id: call, name: "shell", state: {
            status: "running", input: { command: "icm-cmd init-management" }, metadata: {},
        }, time: { created: 2000 } }] })
    const services = createIcmV2CommandServices({ context: h.context, config: h.config, logger: h.toolContext.logger,
        getSlot: (sid) => h.runtime.owner.sessions.get(sid), activation: h.activation })
    const authority = await services.authorize({ command: "init-management", args: [], sessionId: h.sid,
        shellSource: "tool", messageID: id, invokerCallId: call })
    const messages = await services.readMessages(h.sid, authority.check)
    let candidate: any
    const result = await handleInitManagement({ client: h.toolContext.client, state: h.state(), config: h.config,
        logger: h.toolContext.logger, sessionId: h.sid, messages, invoker: authority.invoker, check: authority.beforeInstall,
        persistCandidate: async (value) => { candidate = value; return authority.persistCandidate("init-management", value) } })
    await h.complete(id, undefined, [tool(call, result.message, "shell", { command: "icm-cmd init-management" })])
    return { result, candidate, messages }
}

/** An earned optimize checkpoint (10,000 -> 14,000 counted growth), then the deliberate entry. */
async function openedInit(sessionID?: typeof SESSION) {
    const h = await createA3Fixture({ mode: "optimize", ...(sessionID ? { sessionID } : {}) })
    await h.prepare("msg_a7_growth")
    await h.complete("msg_a7_growth", 14000)
    await h.prepare("msg_a7_checkpoint")
    assert.equal(h.state().contextAwareness.activated, true)
    assert.equal(h.state().contextAwareness.managementPhaseActive, false)
    assert.equal(h.state().initManagementUsedThisEpoch, false)
    const opened = await initCommand(h, "first")
    assert.equal(opened.result.success, true, opened.result.message)
    assert.equal(h.state().contextAwareness.managementPhaseActive, true)
    return { h, opened }
}
/** A normal close with no application: ordinary steps until the phase's own exit (no K-8 counter
 * changes, so only the phase diagnostic can record it). An optimize empty execute does not close. */
async function closeNormally(h: A3Fixture, suffix: string) {
    for (let step = 0; step < 12 && h.state().contextAwareness.managementPhaseActive; step++) {
        const id = `msg_a7_step${suffix}_${step}`
        await h.prepare(id)
        if (h.state().contextAwareness.managementPhaseActive)
            await h.complete(id, undefined, [{ type: "text", text: `ordinary work ${step}` }])
    }
    assert.equal(h.state().contextAwareness.managementPhaseActive, false, "the init phase closed normally")
    assert.equal(h.state().contextAwareness.managementCycleCount, 0, "no application: the close changed no K-8 counter")
    assert.ok(h.logs.some((line) => /Management cycle ended/.test(line.message)))
}
const durable = (h: A3Fixture) => decodeIcmV2State(h.core.drive.snapshot().state)
const restoredLog = (h: A3Fixture) => h.logs.filter((line) => /Init latch restored/.test(line.message))
const spent = /opportunity for this interval has been used/

test("A7-02 optimize: a restart returns the opportunity of an interrupted init phase, never the phase; v1 control agrees", async () => {
    let { h, opened } = await openedInit()
    try {
        const saved = durable(h)
        assert.equal(saved.initManagementUsedThisEpoch, true)
        assert.equal(saved.initControlRecord?.phaseOpen, true, "the actual native writer stores the record with its open-phase diagnostic")
        // v1 control: CP-068 R4 over the actual command candidate, varying only the saved phase diagnostic.
        const v1 = await pinnedV1(["lib/state/persistence.ts"])
        const log = { info() {}, debug() {}, warn() {}, error(message: string, detail: unknown) {
            throw new Error(`${message}: ${JSON.stringify(detail)}`) } }
        const controls: boolean[] = []
        for (const open of [true, false]) {
            const candidate = structuredClone(opened.candidate)
            candidate.session.contextAwareness.managementPhaseActive = open
            assert.equal(await v1.saveCandidateSessionState(h.sid, candidate, log, opened.messages), true)
            const cold = v1.createSessionState(h.state().ordinaryCounters)
            assert.ok(await v1.restoreFromPersistence(cold, h.sid, log, opened.messages))
            controls.push(cold.initManagementUsedThisEpoch)
        }
        assert.deepEqual(controls, [false, true], "v1: interrupted open phase returns the latch; a normally closed one stays spent")
        const snapshot = h.core.drive.snapshot()
        await h.close()
        h = await createA3Fixture({ mode: "optimize", snapshot })
        await h.prepare("msg_a7_resumed")
        assert.equal(h.state().contextAwareness.managementPhaseActive, false, "the phase itself never restores")
        assert.equal(h.state().stagedOps.length, 0)
        assert.equal(h.state().checkpointEpoch, saved.checkpointEpoch, "no new checkpoint: the same interval")
        assert.equal(h.state().initManagementUsedThisEpoch, controls[0], "v2 matches v1's interrupted-phase arm")
        assert.equal(restoredLog(h).length, 1)
        const stored = durable(h)
        assert.equal(stored.initManagementUsedThisEpoch, false, "the policy-event writer stored the returned latch")
        assert.equal(stored.initControlRecord?.phaseOpen, undefined, "and cleared the diagnostic of the lost phase")
        assert.equal(stored.initControlRecord?.messageID, saved.initControlRecord!.messageID, "the record stays for revert repair")
        const retry = await initCommand(h, "resumed")
        assert.equal(retry.result.success, true, retry.result.message)
        assert.equal(h.state().contextAwareness.managementPhaseActive, true)
        assert.equal(durable(h).initControlRecord?.phaseOpen, true)
    } finally { await h.close() }
})

test("A7-02 optimize control: a normally closed init phase stays spent across a restart", async () => {
    let { h } = await openedInit()
    try {
        await closeNormally(h, "_close")
        const saved = durable(h)
        assert.equal(saved.initManagementUsedThisEpoch, true)
        assert.ok(saved.initControlRecord, "the record survives a normal close")
        assert.equal(saved.initControlRecord!.phaseOpen, undefined, "the close itself cleared the diagnostic in K-8")
        const snapshot = h.core.drive.snapshot()
        await h.close()
        h = await createA3Fixture({ mode: "optimize", snapshot })
        await h.prepare("msg_a7_resumed_closed")
        assert.equal(h.state().initManagementUsedThisEpoch, true)
        assert.equal(restoredLog(h).length, 0)
        const retry = await initCommand(h, "refused")
        assert.equal(retry.result.success, false)
        assert.match(retry.result.message, spent)
    } finally { await h.close() }
})

test("A7-02 optimize control: a stale-epoch record proves nothing (constructed K-8, real cold owner)", async () => {
    let { h } = await openedInit()
    try {
        const snapshot = h.core.drive.snapshot(), state = decodeIcmV2State(snapshot.state)
        assert.equal(state.initControlRecord?.phaseOpen, true)
        // Constructed guard control: the record belongs to an earlier interval than the spent latch.
        state.checkpointEpoch++
        const forged = { ...snapshot, state: encodeIcmV2State(state) }
        await h.close()
        h = await createA3Fixture({ mode: "optimize", snapshot: forged })
        await h.prepare("msg_a7_stale")
        assert.equal(restoredLog(h).length, 0, "an older interval's open phase returns nothing in this one")
        assert.equal(h.state().contextAwareness.managementPhaseActive, false)
        assert.equal(h.state().initManagementUsedThisEpoch, true, "the spent latch is not returned by another interval's record")
        const retry = await initCommand(h, "stale")
        assert.match(retry.result.message, spent)
    } finally { await h.close() }
})

test("A7-02 fork controls: a child forked during an open init phase gets the opportunity back; one forked after a normal close does not", async () => {
    for (const closed of [false, true]) {
        const { h } = await openedInit()
        let child: A3Fixture | undefined
        try {
            if (closed) {
                await closeNormally(h, "_fork_close")
            }
            const childID = (closed ? "ses_a7_child_closed" : "ses_a7_child_open") as typeof SESSION
            const fork = h.core.drive.fork({ sessionID: childID, eventID: `evt_a7_fork_${closed}`,
                through: h.core.drive.snapshot().rows.at(-1)!.seq })
            assert.equal(fork.snapshot.fork!.parent, h.sid)
            assert.equal(h.state().initManagementUsedThisEpoch, true, "the parent's live latch is untouched by a fork")
            child = await createA3Fixture({ mode: "optimize", sessionID: childID, snapshot: fork.snapshot })
            await child.prepare("msg_a7_child_first")
            assert.equal(child.state().contextAwareness.managementPhaseActive, false)
            assert.equal(child.state().initManagementUsedThisEpoch, closed,
                closed ? "a normally closed parent opportunity stays spent in the child" : "the child never had the parent's phase")
            assert.equal(restoredLog(child).length, closed ? 0 : 1)
        } finally { await child?.close(); await h.close() }
    }
})

// Recheck RECHECK-01: a cold entry can also be published by a lifecycle reaction (reconcile, or a
// delivered fork) before any preparation. That publication rewrites every history slot from K-8, so
// these arms deliver the actual callback first; the cold-preRender arms are the opposing route.
test("A7-02 cold lifecycle ingress: a reconcile or delivered fork callback first keeps the returned opportunity; a normal close stays spent on every route", async () => {
    const outcomes: unknown[] = []
    for (const closed of [false, true]) {
        const { h } = await openedInit()
        let snapshot: ReturnType<A3Fixture["core"]["drive"]["snapshot"]>
        let fork: ReturnType<A3Fixture["core"]["drive"]["fork"]>
        const childID = `ses_a7_ingress_child_${closed}` as typeof SESSION
        try {
            if (closed) await closeNormally(h, "_ingress_close")
            snapshot = h.core.drive.snapshot()
            assert.equal(decodeIcmV2State(snapshot.state).initControlRecord?.phaseOpen, closed ? undefined : true)
            fork = h.core.drive.fork({ sessionID: childID, eventID: `evt_a7_ingress_${closed}`, through: snapshot.rows.at(-1)!.seq })
        } finally { await h.close() }
        for (const child of [false, true]) {
            for (const callback of [false, true]) {
                const copy = await createA3Fixture({ mode: "optimize", snapshot: structuredClone(child ? fork.snapshot : snapshot),
                    ...(child ? { sessionID: childID } : {}) })
                try {
                    assert.equal(copy.runtime.owner.sessions.size, 0, "premise: a cold entry, not a warm slot")
                    if (callback) {
                        await copy.core.drive.lifecycle(child ? fork.event : { type: "reconcile", sessionID: copy.sid })
                        assert.equal(copy.core.drive.status().status, "active", "the actual lifecycle callback succeeded")
                        assert.equal(copy.runtime.owner.sessions.size, 1, "the reaction published the cold entry")
                        assert.equal(copy.state().initManagementUsedThisEpoch, closed,
                            closed ? "a normal close stays spent after cold publication" : "cold publication keeps the returned opportunity")
                    }
                    await copy.prepare(`msg_a7_ingress_${closed}_${child}_${callback}`)
                    assert.equal(restoredLog(copy).length, closed ? 0 : 1, "returned once, by the entry that was published")
                    assert.equal(copy.state().contextAwareness.managementPhaseActive, false, "no phase is restored on any route")
                    assert.equal(copy.state().stagedOps.length, 0)
                    assert.equal(copy.state().promotedCallIds.size, 0)
                    assert.equal(copy.state().initManagementUsedThisEpoch, closed)
                    if (!closed) assert.equal(durable(copy).initManagementUsedThisEpoch, false, "the writer stored the returned latch")
                    const retry = await initCommand(copy, `ingress_${closed}_${child}_${callback}`)
                    assert.equal(retry.result.success, !closed, retry.result.message)
                    if (closed) assert.match(retry.result.message, spent)
                    outcomes.push({ closed, child, callback, retry: retry.result.success })
                } finally { await copy.close() }
            }
        }
    }
    assert.equal(outcomes.length, 8)
})

test("A7-02 return control: after a handover and return the session starts without the lost phase or its spent opportunity", async () => {
    const { h } = await openedInit()
    try {
        assert.ok(await h.core.drive.handover(), "Core handed the session over")
        h.runtime.owner.setAside(h.sid, ICM_NOT_MANAGING)
        assert.equal(await h.core.drive.returned(), true)
        await h.prepare("msg_a7_returned")
        assert.equal(h.state().contextAwareness.managementPhaseActive, false)
        assert.equal(h.state().stagedOps.length, 0)
        assert.equal(h.state().initManagementUsedThisEpoch, false)
        const retry = await initCommand(h, "after_return")
        assert.doesNotMatch(retry.result.message, spent)
    } finally { await h.close() }
})

// ---------------------------------------------------------------------------------------------
// A7-05: a request's `prepared` continuation that outlives Core's 25 ms wait must not publish its
// accounting cut into a newer preparation. Valuation scopes expose which prepared cut is current.
// ---------------------------------------------------------------------------------------------
function gate() {
    let release!: () => void, enter!: () => void
    return { pending: new Promise<void>((resolve) => { release = resolve }),
        entered: new Promise<void>((resolve) => { enter = resolve }), release: () => release(), enter: () => enter() }
}

async function scopes(h: A3Fixture) {
    const read = await h.services.toolBridge.readPolicyView(h.sid)
    const counter = activeOrdinaryCounter(h.state())
    const valued = await h.services.accounting.valueApplication({ basis: read.basis,
        finished: { graph: h.state().outputAuthority, regions: h.state().manage.regionRevisions, state: h.entry().ownerState },
        counter: { kind: counter.profileId, count: (s: string) => counter.count(s), countBatch: (ss: string[]) => counter.countBatch(ss) },
        beforeInputs: [], afterInputs: [], effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0,
            postAnchorDelta: 0, credit: 0, perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() } } as any)
    return ((valued.delta as any).scopes as Array<{ assistantMessageID: string; revision?: number }>)
        .map((scope) => `${scope.assistantMessageID}@${scope.revision}`)
}

/** Pause one request's `prepared` at the floor's receipt dependency (the audit's probe). `arm`:
 * serialized = A completes before B; late = A resumes after B; current = A resumes late, before any B. */
async function latePrepared(arm: "serialized" | "late" | "current", sameRow = false) {
    const h = await createA3Fixture({ carrier: "allow", budgets: { prepared: 25 } })
    const paused = gate(), completed = gate()
    const floor = h.services.floor.prepared, accounting = h.services.accounting.prepared
    const A = sameRow ? "msg_a7_row" : "msg_a7_old", B = sameRow ? "msg_a7_row" : "msg_a7_new"
    try {
        const old = await h.prepare(A, 0, { finish: false })
        const oldRevision = old.preparedInput.revision
        ;(h.services.floor as any).prepared = async (input: any) => {
            if (input.assistantMessageID === A && input.attempt === 0) { paused.enter(); await paused.pending }
            return floor(input)
        }
        ;(h.services.accounting as any).prepared = async (input: any) => {
            try { return await accounting(input) } finally { if (input.assistantMessageID === A && input.attempt === 0) completed.release() }
        }
        const waiting = h.core.drive.prepared(old.preparedInput)
        await paused.entered
        if (arm === "serialized") { paused.release(); await waiting; await completed.pending }
        else {
            await waiting // Core's real 25 ms wait expires; ICM's continuation stays alive
            assert.ok(h.core.drive.warnings().some((warning: any) => warning.hook === "prepared"))
        }
        if (arm === "current") {
            paused.release(); await completed.pending
            const current = await scopes(h)
            assert.ok(current.includes(`${A}@${oldRevision}`), `a late cut still current is published: ${current}`)
            return { scopes: current, oldRevision, logs: h.logs }
        }
        if (sameRow) {
            // A real Core commit between the attempts, so the two cuts are distinguishable by revision.
            const view = await h.core.domain.view(h.sid, { presented: false })
            assert.ok((await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" }, records: [] })).ok)
        }
        const next = await h.prepare(B, sameRow ? 1 : 0)
        await h.complete(B, undefined, [{ type: "text", text: "new row" }])
        if (arm === "late") { paused.release(); await completed.pending }
        return { scopes: await scopes(h), newRevision: next.preparedInput.revision, oldRevision, A, B, logs: h.logs }
    } finally { paused.release(); await h.close() }
}

test("A7-05 serialized control: the newer request's cut is current when the old prepared finished first", async () => {
    const result = await latePrepared("serialized")
    assert.ok(result.scopes.some((scope) => scope.startsWith(`${result.B}@`)), String(result.scopes))
    assert.ok(!result.scopes.some((scope) => scope.startsWith(`${result.A}@`)), String(result.scopes))
})

test("A7-05 late: an old prepared resuming after a newer request never replaces the newer cut", async () => {
    const result = await latePrepared("late")
    assert.ok(result.scopes.some((scope) => scope.startsWith(`${result.B}@`)), String(result.scopes))
    assert.ok(!result.scopes.some((scope) => scope.startsWith(`${result.A}@`)), `old scope leaked: ${result.scopes}`)
    assert.ok(result.logs.some((line: any) => /prepared cut not published/.test(line.message)))
})

test("A7-05 late-but-current control: a prepared that outlived Core's wait still publishes while its preparation is current", async () => {
    const result = await latePrepared("current")
    assert.ok(!result.logs.some((line: any) => /prepared cut not published/.test(line.message)))
})

test("A7-05 error-recovery ingress: a failed re-render receipt read leaves A's prepared a token-free floor read; B adopts first; A's cut never lands in B", async () => {
    const h = await createA3Fixture({ carrier: "allow", budgets: { prepared: 25 } })
    const paused = gate(), completed = gate()
    const A = "msg_a7_floor", B = "msg_a7_after_floor"
    try {
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        h.config.contextAwareness.overflowProtection.operationalRoom = 12000
        h.window(12000)
        const first = await h.prepare(A, 0, { finish: false })
        assert.equal(first.projection.overTrigger, true)
        assert.equal(h.state().stagedOps.length, 0, "nothing staged: the floor batch is withholding-only")
        // (1) An accepted, unnormalized, withholding-only floor batch at revision R.
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        const R = h.core.drive.snapshot().revision
        // (2) The re-render: accounting's early refresh learns the commit; the floor's receipt read then fails genuinely.
        let receiptReads = 0, pauseNext = false
        h.faults.view = async (id, input) => {
            if ((input as any)?.since === undefined) return h.core.domain.view(id, input)
            receiptReads++
            if (receiptReads === 1) throw new Error("fixture receipt read failure")
            if (pauseNext) { pauseNext = false; paused.enter(); await paused.pending }
            return h.core.domain.view(id, input)
        }
        await h.core.drive.preRender(first.f)
        assert.equal(receiptReads, 1)
        assert.deepEqual(h.hookFailures.map((entry) => entry.hook).slice(-1), ["preRender"], "the re-render's preparation failed on the receipt read")
        assert.equal(h.core.drive.status().status, "active", "Q-AW: one preRender failure is transient")
        assert.ok(h.entry().accounting!.expectedRevision >= R, "commit known to accounting")
        assert.ok(h.entry().floor!.offers.some((offer) => offer.batches.every((batch) => batch.accepted === undefined)),
            "offer not adopted by the floor")
        // (3)-(4) Core still calls prepared: its receipt read is a real, token-free view read, paused past Core's wait.
        const accounting = h.services.accounting.prepared
        ;(h.services.accounting as any).prepared = async (input: any) => {
            try { return await accounting(input) } finally { if (input.assistantMessageID === A) completed.release() }
        }
        pauseNext = true
        const waiting = h.core.drive.prepared({ ...first.preparedInput, revision: h.core.drive.snapshot().revision })
        await paused.entered
        await waiting
        assert.ok(h.core.drive.warnings().some((warning: any) => warning.hook === "prepared"))
        // (5) B adopts the offer and completes its own cut; then A's old reply loses the floor's guard.
        await h.prepare(B)
        await h.complete(B, undefined, [{ type: "text", text: "after floor" }])
        assert.ok(h.services.floorFacts(h.sid)?.acceptedReceipts.some((receipt) => receipt.revision === R), "B adopted the offer")
        paused.release(); await completed.pending
        const result = await scopes(h)
        assert.ok(result.some((scope) => scope.startsWith(`${B}@`)), String(result))
        assert.ok(!result.some((scope) => scope.startsWith(`${A}@`)), `old scope leaked: ${result}`)
    } finally { paused.release(); h.faults.view = undefined; await h.close() }
})

test("Q-AW per hook with A7-05's real receipt-read failure: one preRender failure is transient, two in a row stand failed, prepared's success does not clear them, preRender's own does", async () => {
    const h = await createA3Fixture({ carrier: "allow" })
    try {
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        h.config.contextAwareness.overflowProtection.operationalRoom = 12000
        h.window(12000)
        const first = await h.prepare("msg_qaw_floor", 0, { finish: false })
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        let failing = 2
        h.faults.view = async (id, input) => {
            if ((input as any)?.since !== undefined && failing > 0) { failing--; throw new Error("fixture receipt read failure") }
            return h.core.domain.view(id, input)
        }
        const status = () => h.core.drive.status().status
        const before = h.hookFailures.length
        await h.core.drive.preRender(first.f)
        assert.deepEqual(h.hookFailures.slice(before).map((entry) => entry.hook), ["preRender"], "PREMISE: the receipt read failed preRender")
        assert.equal(status(), "active", "Q-AW: one preRender failure is transient")
        await h.core.drive.preRender(first.f)
        assert.deepEqual(h.hookFailures.slice(before).map((entry) => entry.hook), ["preRender", "preRender"], "PREMISE: it failed again")
        assert.equal(status(), "failing", "Q-AW: two consecutive preRender failures stand failed")
        assert.ok(await h.core.drive.prepared({ ...first.preparedInput, revision: h.core.drive.snapshot().revision }), "prepared succeeded")
        assert.deepEqual(h.hookFailures.slice(before).map((entry) => entry.hook), ["preRender", "preRender"])
        assert.equal(status(), "failing", "Q-AW: another hook's success does not clear preRender's failure")
        await h.core.drive.preRender(first.f)
        assert.deepEqual(h.hookFailures.slice(before).map((entry) => entry.hook), ["preRender", "preRender"], "the read recovered")
        assert.equal(status(), "active", "Q-AW: preRender's own success clears it")
    } finally { h.faults.view = undefined; await h.close() }
})

test("A7-05 no-project fallback observes with its own preparation's facts, never a newer request's", async () => {
    const t = await setupAccounting()
    const old = id("a7_old_request")
    const publish = t.accounting.bindPrepared({ sessionID: SESSION, assistantMessageID: old, attempt: 0,
        revision: t.f.revision, boundary: t.f.model, request: { system: [], messages: [], tools: [] } } as any)
    assert.equal(t.slot.policy!.ordinaryRequestObservations.has(old), false, "PREMISE: its project was never observed")
    // A newer preparation, served by another model, replaces the producer before the old publication.
    await t.accounting.preRender({ ...t.f, model: { providerID: "test", id: "other" } as any, apiModelID: "other" })
    await publish()
    const observed = t.slot.policy!.ordinaryRequestObservations.get(old)
    assert.ok(observed, "the legitimate no-project observation still happens")
    assert.equal(observed!.modelId, t.f.model.id, `observed with the newer request's facts: ${JSON.stringify(observed)}`)
})

test("A7-05 same-row attempts: attempt 0 resuming after attempt 1 keeps attempt 1's cut", async () => {
    const result = await latePrepared("late", true)
    assert.ok(result.newRevision! > result.oldRevision, "PREMISE: the attempts have distinct revisions")
    assert.ok(result.scopes.includes(`${result.B}@${result.newRevision}`), String(result.scopes))
    assert.ok(!result.scopes.includes(`${result.A}@${result.oldRevision}`), `attempt 0's cut leaked: ${result.scopes}`)
})
