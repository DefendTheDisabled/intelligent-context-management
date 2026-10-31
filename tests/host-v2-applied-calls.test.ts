import assert from "node:assert/strict"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow as CoreRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { readRecordGraph } from "../lib/host/v2/records/read"
import { createAppliedCallReconciler, planApplicationAppliedCalls, type AppliedCallRestore } from "../lib/host/v2/applied-calls"
import { commitFinishedGraph, type FinishedGraph } from "../lib/host/v2/records/compile"
import type { RecordCore, CoreCommit, CoreRecord } from "../lib/host/v2/records/types"
import { deriveAppliedCallIndex, applyAppliedCallPlaceholders, APPLIED_DISTILLATION_PLACEHOLDER } from "../lib/messages/active-representation"
import type { OverflowTokenCounter } from "../lib/token-utils"

const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }
const mid = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const product = "Findings with their rationale and unresolved consequences. ".repeat(40)
const input = { targets: [{ id: "msg0001-body12", distillation: product }] }
const tool = (id: string, name = "read", args: object = {}) => ({ type: "tool", id, name,
    state: { status: "completed", input: args, content: [{ type: "text", text: "raw output" }] },
    time: { created: 2, completed: 3 } })
const row = (seq: number, name: string, type: string, extra: object = {}): CoreRow => ({ seq,
    message: decodeRow({ id: mid(name), type, time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] } : {}), ...extra }) })
const counter = (kind = "A", count: (text: string) => number = (text) => text.length): OverflowTokenCounter =>
    ({ kind, count, countBatch: (texts) => count(texts.join(" ")) })
function slot(): RecordsSession {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    return slot
}
const source = (same = false, unsettled = false) => [
    row(1, "user", "user", { text: "goal" }),
    row(2, "body", "assistant", { content: [tool("call_body123")] }),
    ...(!same ? [row(3, "stage", "assistant", { content: [tool("call_STAGE123", "extract-distill", input)],
        ...(unsettled ? { time: { created: 3 } } : {}) })] : []),
    row(4, "execute", "assistant", { content: [...(same ? [tool("call_STAGE123", "extract-distill", input)] : []), tool("call_EXECUTE", "execute-management")] }),
]
const productRecord = (same = false): CoreRecord => ({ id: "product", kind: "replace", field: "tool.output",
    target: { messageID: mid("body"), callID: "call_body123" }, value: product,
    meta: { v: 1, kind: "tool", source: "extract-distill", form: "extract-distill",
        authored: { seq: same ? 4 : 3, callId: "call_STAGE123" } } })
async function fixture(same = false, unsettled = false, install = true) {
    const raw = source(same, unsettled), core = createFake(raw, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    await core.drive.enroll(facts())
    const cfg = structuredClone(defaultConfig); cfg.contextAwareness.stepProtection = 0
    const entry = slot(), jobs: Promise<void>[] = [], restores: AppliedCallRestore[] = [], logs: unknown[] = []
    let selected = counter(), clock = () => 0
    const batches: CoreCommit[] = [], bodyReads: (readonly string[] | undefined)[] = []
    const domain: RecordCore = { ...core.domain, bodies: async (id, ids, options) => {
        bodyReads.push(ids); return core.domain.bodies(id, ids, options)
    }, commit: async (id, batch) => {
        batches.push(batch); return core.domain.commit(id, batch)
    } }
    const make = () => createAppliedCallReconciler({ core: domain, config: cfg, counter: () => selected,
        track: (job) => jobs.push(job), restored: (_id, fact) => restores.push(fact),
        now: () => clock(), log: (...args) => logs.push(args) })
    let driver = make()
    if (install) {
        const view = await core.domain.view(SESSION, { presented: false })
        assert.equal((await core.domain.commit(SESSION, { base: view.revision,
            author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" }, records: [productRecord(same)] })).ok, true)
    }
    const pre = () => driver.preRender(facts(), entry)
    const drain = async () => { for (let n = 0; n < jobs.length; n++) await jobs[n] }
    const view = () => core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const live = async () => (await view()).records.filter((entry) => !entry.retired && !entry.masked && (entry.meta as any)?.kind === "applied-call")
    const shownInput = async () => {
        const messages = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
        const stage = messages.find((row) => row.id === mid(same ? "execute" : "stage")) as any
        return stage.content.find((item: any) => item.id === "call_STAGE123").state.input
    }
    const quiesce = async () => { await pre(); await drain(); for (let n = 0; n < 8 && driver.status(SESSION).pending; n++) { await pre(); await drain() }
        assert.equal(driver.status(SESSION).pending, false, JSON.stringify({ state: driver.status(SESSION), logs })) }
    return { core, domain, cfg, entry, pre, drain, view, live, shownInput, quiesce, batches, bodyReads, restores, logs,
        setCounter: (value: OverflowTokenCounter) => { selected = value },
        setClock: (value: () => number) => { clock = value },
        restart: () => { driver = make(); return driver }, get driver() { return driver } }
}

test("T-077 quiescent records equal canonical v1 and unchanged generations write nothing", async () => {
    const f = await fixture(); await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    const view = await f.view(), bodies = await f.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, bodies as unknown as StoredRow[], view.rows)
    const history = readRecordGraph(view, mapped)
    const oracle = await import(pathToFileURL("C:/ai-work/DTD/context-management/intelligent-context-management/lib/messages/active-representation.ts").href)
    const raw = structuredClone(mapped.messages)
    oracle.applyAppliedCallPlaceholders(raw, oracle.deriveAppliedCallIndex(history.graph, history.regions, () => true), new Set(), { counter: counter() })
    const expected = (raw.find((m: any) => m.info.id === mid("stage"))!.parts.find((p: any) => p.callID === "call_STAGE123") as any).state.input
    assert.deepEqual(await f.shownInput(), expected)
    const revision = view.revision
    f.restart(); await f.quiesce()
    assert.equal((await f.view()).revision, revision, "cold unchanged activation writes no records")
    f.driver.invalidate(SESSION) // A real lifecycle restore then re-hide is not a no-change trigger.
    await f.quiesce()
    const stable = (await f.view()).revision
    await f.pre(); await f.pre(); assert.equal((await f.view()).revision, stable)
    assert.ok(stable > revision)
    assert.ok(f.batches.every((batch) => batch.author.kind === "preparation"))
})

test("T-077 feature off restores before the first load; on re-hides; full-input pricing fact", async () => {
    const f = await fixture(); await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false; f.restart()
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.deepEqual(f.restores.at(-1)!.inputs[0].full, input)
    assert.equal(f.restores.at(-1)!.revision, (await f.view()).revision)
    assert.equal(f.driver.status(SESSION).pending, false)
    f.cfg.tools.settings.appliedCallPlaceholders = true; f.restart()
    await f.pre(); assert.deepEqual(await f.shownInput(), input, "hiding never holds this request")
    await f.drain(); await f.quiesce()
    assert.equal((await f.live()).length, 1)
})

test("T-077 counter A to B restores synchronously, then A re-hides", async () => {
    const f = await fixture(); await f.quiesce()
    f.setCounter(counter("B", () => 1)); await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    await f.drain(); await f.quiesce(); assert.equal((await f.live()).length, 0)
    f.setCounter(counter("A")); await f.quiesce(); assert.equal((await f.live()).length, 1)
})

test("T-077 fallback survives a no-op generation and repeated failures; recovery decides in that preRender", async () => {
    const f = await fixture(); let failing = true
    f.setCounter(counter("recovering", (text) => { if (failing) throw new Error("not ready"); return 1 }))
    await f.quiesce()
    assert.equal(((await f.live())[0].meta as any).basis, "character")
    const revision = (await f.view()).revision
    await f.pre(); await f.drain(); await f.pre()
    assert.equal((await f.view()).revision, revision)
    assert.equal(f.driver.status(SESSION).fallback, 1)
    failing = false; await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.driver.status(SESSION).fallback, 0)
})

test("T-077 fallback recovery that still shrinks supersedes basis without losing fallback history", async () => {
    const f = await fixture(); let failing = true
    f.setCounter(counter("recovering-positive", (text) => { if (failing) throw new Error("not ready"); return text.length }))
    await f.quiesce(); failing = false; await f.pre()
    assert.equal(((await f.live())[0].meta as any).basis, "token")
    assert.equal(f.driver.status(SESSION).fallback, 0)
    f.cfg.tools.settings.appliedCallPlaceholders = false; f.restart(); await f.pre()
    assert.deepEqual(await f.shownInput(), input, "retiring the head cannot resurrect its character predecessor")
})

test("T-077 stale ready batch is discarded and recomputed, never rebased", async () => {
    const f = await fixture(); await f.pre(); await f.drain()
    const view = await f.view()
    assert.equal((await f.core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: [], state: { version: 1, blob: {} } })).ok, true)
    await f.pre(); assert.equal((await f.live()).length, 0)
    assert.equal(f.driver.status(SESSION).pending, true)
    await f.drain(); await f.quiesce(); assert.equal((await f.live()).length, 1)
})

test("T-077 desired staging call in an unsettled row keeps generation pending", async () => {
    const f = await fixture(false, true); await f.pre(); await f.drain(); await f.pre(); await f.drain()
    assert.equal(f.driver.status(SESSION).pending, true)
    assert.equal((await f.live()).length, 0)
    // Fake has reopen but no settle driver: change only its decoded fixture time.
    const staged = f.core.drive.snapshot().rows.find((row) => row.message.id === mid("stage"))!
    ;(staged.message.time as any).completed = 4
    await f.quiesce(); assert.equal((await f.live()).length, 1)
})

test("T-077 application emits earlier-call placeholders in one batch; same-row is deferred to next preRender", async () => {
    for (const same of [false, true]) {
        const f = await fixture(same, false, false)
        const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
        const projectedView = { ...basis.view, records: [{ id: "product", kind: "replace", targets: [mid("body")],
            authorSeq: 4, authorMessageID: mid("execute"), createdSeq: basis.revision + 1,
            supersedes: [], masked: false, meta: productRecord(same).meta, record: productRecord(same) }] } as any
        const projected = readRecordGraph(projectedView, basis.mapped)
        const finished: FinishedGraph = { graph: projected.graph, regions: {}, state: f.entry.ownerState,
            delta: { wholeView: true } }
        const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
        const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter(), author)
        assert.equal(plan.records.length, same ? 0 : 1); assert.equal(plan.deferred.length, same ? 1 : 0)
        const result = await commitFinishedGraph(f.domain, SESSION, f.entry, basis, finished, author, {
            revalue: async () => { throw new Error("unexpected normalization") },
            appliedCalls: { plan, accepted: (revision) => f.driver.applied(SESSION, plan, revision) },
        })
        assert.equal(result.result.ok, true, JSON.stringify(result.result))
        if (same) {
            const illegal = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author, records: plan.deferred })
            assert.equal(illegal.ok, false)
            if (!illegal.ok) assert.ok(illegal.rejected.some((reason) => reason.code === "after-author"))
            await f.pre()
        }
        assert.equal((await f.live()).length, 1)
        assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    }
})

test("T-077 cold restart reseeds character fallback; no all-history bodies read in reconciliation", async () => {
    const f = await fixture(); f.setCounter(counter("cold", () => { throw new Error("offline") }))
    await f.quiesce(); f.restart(); await f.pre(); await f.drain()
    assert.ok(f.bodyReads.length)
    assert.ok(f.bodyReads.every((ids) => ids !== undefined), "reconciliation reads bodies by ID only")
    assert.equal(f.driver.status(SESSION).fallback, 1)
    assert.equal((await f.live()).length, 1)
})

test("T-077 a counter switch before deferred delivery never commits the old-counter decision", async () => {
    const f = await fixture(true, false, false)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const projected = readRecordGraph({ ...basis.view, records: [{ id: "product", kind: "replace", targets: [mid("body")],
        authorSeq: 4, authorMessageID: mid("execute"), createdSeq: basis.revision + 1,
        supersedes: [], masked: false, meta: productRecord(true).meta, record: productRecord(true) }] } as any, basis.mapped)
    const finished: FinishedGraph = { graph: projected.graph, regions: {}, state: f.entry.ownerState, delta: { wholeView: true } }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter("A"), author)
    const committed = await commitFinishedGraph(f.domain, SESSION, f.entry, basis, finished, author, {
        revalue: async () => { throw new Error("unexpected normalization") },
        appliedCalls: { plan, accepted: (revision) => f.driver.applied(SESSION, plan, revision) },
    })
    assert.equal(committed.result.ok, true)
    f.setCounter(counter("B", () => 1)); await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    await f.drain(); await f.quiesce()
    assert.equal((await f.live()).length, 0)
})

test("T-077 deferred targets still unsettled are retried, not committed as a defect", async () => {
    const f = await fixture(true, false, false)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const projected = readRecordGraph({ ...basis.view, records: [{ id: "product", kind: "replace", targets: [mid("body")],
        authorSeq: 4, authorMessageID: mid("execute"), createdSeq: basis.revision + 1,
        supersedes: [], masked: false, meta: productRecord(true).meta, record: productRecord(true) }] } as any, basis.mapped)
    const finished: FinishedGraph = { graph: projected.graph, regions: {}, state: f.entry.ownerState, delta: { wholeView: true } }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter(), author)
    const committed = await commitFinishedGraph(f.domain, SESSION, f.entry, basis, finished, author, {
        revalue: async () => { throw new Error("unexpected normalization") },
        appliedCalls: { plan, accepted: (revision) => f.driver.applied(SESSION, plan, revision) },
    })
    assert.equal(committed.result.ok, true)
    f.core.drive.reopen(mid("execute"))
    await f.pre(); await f.drain(); await f.pre(); await f.drain()
    assert.equal((await f.live()).length, 0)
    assert.equal(f.driver.status(SESSION).pending, true)
    assert.equal(f.driver.status(SESSION).blocked, false)
    assert.equal(f.logs.length, 0)
    const staged = f.core.drive.snapshot().rows.find((row) => row.message.id === mid("execute"))!
    ;(staged.message.time as any).completed = 5 // Fake has no settle driver.
    await f.quiesce(); assert.equal((await f.live()).length, 1)
})
