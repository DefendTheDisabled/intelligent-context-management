/** R-77 assembled consumer traces. C0's real fake timeout selects the first load;
 * controlled I/O barriers are not native latency/incidence measurements (A4).
 * Policy/accounting remain deliberate fixture services, as in bounded A3. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { assembleIcmV2Driver } from "../lib/host/v2/assembly"
import { Activation } from "../lib/host/v2/activation"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { readAppliedCallEvidence } from "../lib/host/v2/records/read"
import { planAppliedCalls } from "../lib/host/v2/applied-calls"
import { APPLIED_DISTILLATION_PLACEHOLDER } from "../lib/messages/active-representation"
import { encodeIcmV2State } from "../lib/host/v2/state"

const mid = (name: string) => `msg_${name}` as any
const product = "Authored interpretation, not merely raw evidence. ".repeat(40)
const fullInput = { targets: [{ id: "msg0001-body12", distillation: product }] }
const counter = { kind: "R77", count: (text: string) => text.length, countBatch: (texts: readonly string[]) => texts.join(" ").length }
const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>((done) => resolve = done)
    return { promise, resolve }
}
const tool = (id: string, name: string, input: object) => ({ type: "tool", id, name,
    state: { status: "completed", input, content: [{ type: "text", text: "raw output" }] }, time: { created: 2, completed: 3 } })
async function fixture(blockReader = false, retiredAtStart = false) {
    const rows = [
        { seq: 1, message: decodeRow({ id: mid("user"), type: "user", text: "goal", time: { created: 1 } }) },
        ...[[2, "body", tool("call_body123", "read", {})],
            [3, "stage", tool("call_STAGE123", "extract-distill", fullInput)],
            [4, "execute", tool("call_EXECUTE", "execute-management", {})]].map(([seq, id, part]) => ({
            seq: seq as number, message: decodeRow({ id: mid(id as string), type: "assistant", agent: "build", model: facts().model,
                content: [part], time: { created: seq, completed: (seq as number) + 1 } }),
        })),
    ]
    const core = createFake(rows, { sessionID: SESSION })
    const setup = await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    await core.drive.enroll(facts())
    let view = await core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal((await core.domain.commit(SESSION, { base: view.revision,
        author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" }, records: [{
            id: "product", kind: "replace", field: "tool.output", target: { messageID: mid("body"), callID: "call_body123" }, value: product,
            meta: { v: 2, kind: "tool", source: "extract-distill", form: "extract-distill", authored: { seq: 3, callId: "call_STAGE123" } },
        }] })).ok, true)
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    view = await core.domain.view(SESSION, { presented: false, bodies: true })
    const mapped = mapRows(SESSION, await core.domain.bodies(SESSION, undefined, { presented: false }) as unknown as StoredRow[], view.rows)
    const plan = planAppliedCalls({ view, mapped, index: readAppliedCallEvidence(view, mapped, new Map()) }, config, counter, { kind: "preparation" })
    assert.equal(plan.records.length, 1, "actual CP-077 qualification supplies the input hide")
    assert.equal((await core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: plan.records })).ok, true)
    // A cold owner must not be published by the retirement callback itself.
    // The exported fake first performs the native retirement under the old owner.
    if (retiredAtStart) await core.drive.retire(["product"])
    await setup.dispose()
    const readerEntered = deferred(), readerRelease = deferred()
    const bodyEntered = deferred(), bodyRelease = deferred()
    let holdBodies = false, readerCalls = 0, bodyReads = 0, fullViews = 0
    const calls: Promise<void>[] = [], jobs: Promise<unknown>[] = [], logs: Array<{ text: string; data: any }> = []
    const activation = new Activation()
    const track = activation.track.bind(activation)
    activation.track = ((job: Promise<unknown>) => { jobs.push(job); return track(job) }) as typeof activation.track
    const logger: any = { forSession: () => logger, debug: (text: string, data: any) => logs.push({ text, data }), info() {}, warn() {}, error() {} }
    const domain = { ...core.domain,
        view: (...args: Parameters<typeof core.domain.view>) => {
            if (args[1].bodies) fullViews++
            return core.domain.view(...args)
        },
        bodies: async (...args: Parameters<typeof core.domain.bodies>) => {
            bodyReads++
            if (holdBodies) { bodyEntered.resolve(); await bodyRelease.promise }
            return core.domain.bodies(...args)
        },
        register: (registration: Parameters<typeof core.domain.register>[0]) => core.domain.register({ ...registration,
            hooks: { ...registration.hooks, preRender: (input) => {
                const call = Promise.resolve(registration.hooks.preRender(input)); calls.push(call); return call
            } },
        }),
    }
    const runtime = (await assembleIcmV2Driver({ context: domain,
        session: { hook: async () => ({ async dispose() {} }), synthetic: async () => ({ id: "msg_unused" }) },
        model: { transform: async () => ({ async dispose() {} }) },
        event: { subscribe: ({ signal }: any) => (async function* () {
            if (signal.aborted) return
            await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))
        })() },
    } as any, activation, { config, logger, isSubagent: async () => false, toast: async () => {},
        services: () => ({
            reader: { restore: async () => { readerCalls++; readerEntered.resolve(); if (blockReader) await readerRelease.promise }, operationsSurvive: async (_id, ops) => ops.map(() => true) },
            select: () => ({ counter, suppressed: new Set<number>() }), restored() {}, queueDropped() {},
            reconcile: async () => ({ messages: [], accumulationAnchor: null }),
            accounting: { project: async () => ({ figure: 1000, overTrigger: false }), floor: async () => ({}), prepared: async () => {} },
        }),
    }))!
    const prepare = () => core.drive.preRender(facts(core.drive.snapshot().revision))
    const drain = async () => { for (let i = 0; i < jobs.length; i++) await jobs[i]; await Promise.all(calls) }
    const load = () => ({ revision: core.drive.snapshot().revision, shown: core.drive.present({}, "latest").rows })
    const present = (snapshot: ReturnType<typeof load>, row: string, attempt = 0) => core.drive.prepared({ sessionID: SESSION,
        assistantMessageID: mid(row), attempt, revision: snapshot.revision, boundary: "latest",
        request: { system: [], messages: [], tools: [] } as any })
    const inputOf = (snapshot: ReturnType<typeof load>) => (snapshot.shown.find((row) => row.message.id === mid("stage"))!.message as any)
        .content.find((part: any) => part.id === "call_STAGE123").state.input
    const retire = async () => { await core.drive.retire(["product"]); runtime.appliedCalls.invalidate(SESSION, "retired") }
    return { core, runtime, logs, calls, prepare, drain, load, present, inputOf, retire, readerEntered, readerRelease,
        readerCalls: () => readerCalls, io: () => ({ bodyReads, fullViews }),
        hold: () => { holdBodies = true }, bodyEntered, release: () => { holdBodies = false; bodyRelease.resolve() } }
}

test("R77 A3 order: cold restoration precedes reader work that consumes the fake budget", async (t) => {
    const f = await fixture(true, true)
    try {
        const preparation = f.prepare()
        const captured = preparation.then(() => f.load())
        await f.readerEntered.promise
        const first = await captured // capture at the budget return, not at a later observation
        assert.deepEqual(f.inputOf(first), fullInput, "restoration must land BEFORE slow cold reader work")
        assert.ok(JSON.stringify(first.shown).includes(product), "the staged text, not the retired product, supplies it")
        assert.ok((await f.core.domain.view(SESSION, { presented: false })).records.find((record) => record.id === "product")!.retired)
        await f.present(first, "fast_cold")
        const included = f.logs.find((line) => line.text.includes("restoration included"))!
        assert.ok(included)
        assert.equal(included.data.cold, true)
        assert.equal(included.data.count, 0)
        t.diagnostic(JSON.stringify({ priority: "cold restore before unrelated blocked reader", telemetry: included.data,
            qualification: "in-process fake; elapsed time is not native A4 incidence" }))
    } finally { f.readerRelease.resolve(); await f.drain(); await f.runtime.dispose() }
})

for (const cold of [true, false]) test(`R77 A3 ${cold ? "cold" : "warm"}: one delayed load, then staged text restored; acknowledgment is not that load`, async (t) => {
    const f = await fixture(false, cold)
    try {
        if (!cold) { await f.prepare(); await f.drain() }
        if (!cold) await f.retire()
        f.hold()
        const start = performance.now()
        const preparation = f.prepare()
        const captured = preparation.then(() => f.load())
        await f.bodyEntered.promise
        const first = await captured
        assert.equal(f.inputOf(first).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
        assert.equal(JSON.stringify(first.shown).includes(product), false, "first load lacks both authored copies")
        if (cold) {
            assert.equal(f.readerCalls(), 0, "unrelated initialization must not overtake a pending restore")
            assert.equal(f.runtime.owner.sessions.has(SESSION), false)
            await f.present(first, "request_one") // measurement must not require a published entry
        }
        f.release()
        await f.drain() // accepted before prepared 1, AFTER its immutable captured load
        assert.ok(f.core.drive.snapshot().revision > first.revision)
        if (!cold) await f.present(first, "request_one")
        await f.prepare(); await f.drain()
        const second = f.load()
        assert.deepEqual(f.inputOf(second), fullInput)
        await f.present(second, "request_two")
        assert.equal(JSON.stringify(first.shown).includes(product), false)
        const telemetry = f.logs.filter((line) => /restoration.*(included|pending past)/i.test(line.text))
        const included = telemetry.filter((line) => line.text.includes("included"))
        assert.equal(included.length, 1, "assembled prepared observer must close the restoration episode")
        assert.equal(included[0].data.cold, cold, "cold is owner initialization, not merely a new reconciler Work")
        assert.equal(included[0].data.count, 1, "acknowledgment cannot erase the missing captured load")
        assert.ok(included[0].data.acceptedMs >= 0 && included[0].data.visibleMs >= included[0].data.acceptedMs)
        assert.equal(telemetry.some((line) => line.text.includes("pending past")), false)
        t.diagnostic(JSON.stringify({ cold, controlledElapsedMs: performance.now() - start, telemetry,
            qualification: "actual C0 fake timeout; forced I/O; prepared attempts, not native provider latency/incidence" }))
    } finally { f.release(); await f.drain(); await f.runtime.dispose() }
})

test("R77 A3 warm: unblocked restoration records acceptance and the first including load", async (t) => {
    const f = await fixture()
    try {
        await f.prepare(); await f.drain()
        await f.retire()
        const first = await f.prepare().then(() => f.load())
        await f.drain()
        assert.deepEqual(f.inputOf(first), fullInput)
        await f.present(first, "fast_warm")
        const included = f.logs.find((line) => line.text.includes("restoration included"))!
        assert.ok(included)
        assert.equal(included.data.cold, false)
        assert.equal(included.data.count, 0)
        t.diagnostic(JSON.stringify({ priority: "unblocked warm", telemetry: included.data,
            qualification: "in-process fake; no M2a accounting/native latency claim" }))
    } finally { await f.drain(); await f.runtime.dispose() }
})

test("R77 priority: a stale hide-only ready plan stays out of the restoring phase", async () => {
    const f = await fixture()
    try {
        await f.prepare(); await f.drain()
        let view = await f.core.domain.view(SESSION, { presented: false })
        const head = view.records.find((entry) => !entry.retired && !entry.masked && (entry.meta as any)?.kind === "applied-call")!
        assert.ok(head)
        assert.ok((await f.core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: [], retire: [head.id] })).ok)
        f.runtime.appliedCalls.invalidate(SESSION)
        await f.prepare(); await f.drain()
        assert.equal(f.runtime.appliedCalls.status(SESSION).ready, true, "a real background plan wants to re-hide the still-supported input")
        view = await f.core.domain.view(SESSION, { presented: false })
        assert.ok((await f.core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: [],
            state: encodeIcmV2State(f.runtime.owner.sessions.get(SESSION)!.ownerState) })).ok)
        const io = f.io()
        await f.runtime.appliedCalls.restoreFirst(facts(f.core.drive.snapshot().revision), f.runtime.owner.sessions.get(SESSION))
        assert.deepEqual(f.io(), io, "no full record/staging read or replan belongs ahead of required restoration")
    } finally { await f.drain(); await f.runtime.dispose() }
})
