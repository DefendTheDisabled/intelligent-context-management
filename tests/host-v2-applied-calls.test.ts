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
import { readRecordGraph, readAppliedCallEvidence, authoredAt } from "../lib/host/v2/records/read"
import { createAppliedCallReconciler, planApplicationAppliedCalls, planAppliedCalls, readAppliedCallRestorations, type AppliedCallRestore } from "../lib/host/v2/applied-calls"
import { commitFinishedGraph, type FinishedGraph } from "../lib/host/v2/records/compile"
import type { RecordCore, CoreCommit, CoreRecord, CoreResult } from "../lib/host/v2/records/types"
import { deriveAppliedCallIndex, applyAppliedCallPlaceholders, APPLIED_DISTILLATION_PLACEHOLDER } from "../lib/messages/active-representation"
import type { OverflowTokenCounter } from "../lib/token-utils"
import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { appliedSummaryPlaceholder } from "../lib/messages/active-representation"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"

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
async function fixture(same = false, unsettled = false, install = true, custom?: CoreRow[]) {
    const raw = custom ?? source(same, unsettled), core = createFake(raw, { sessionID: SESSION })
    let wrappedPre: ((input: any) => Promise<void>) | undefined
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true,
        hooks: { ...FOUNDATION_OWNER.hooks, preRender: async (input) => { await wrappedPre?.(input) } } })
    await core.drive.enroll(facts())
    const cfg = structuredClone(defaultConfig); cfg.contextAwareness.stepProtection = 0
    const entry = slot(), jobs: Promise<void>[] = [], restores: AppliedCallRestore[] = [], logs: unknown[] = []
    let selected = counter(), clock = () => 0
    let rejection: CoreResult | undefined, beforeBodies: (() => Promise<void>) | undefined, active = true
    let suppressed = new Set<number>()
    const batches: CoreCommit[] = [], bodyReads: (readonly string[] | undefined)[] = []
    const domain: RecordCore = { ...core.domain, bodies: async (id, ids, options) => {
        bodyReads.push(ids); return core.domain.bodies(id, ids, options)
    },
    // One-shot controllable body barrier exercises real background races.
    view: core.domain.view,
    commit: async (id, batch) => {
        batches.push(batch); return rejection ?? core.domain.commit(id, batch)
    } }
    const readBodies = domain.bodies
    domain.bodies = async (...args) => { await beforeBodies?.(); return readBodies(...args) }
    const make = () => createAppliedCallReconciler({ core: domain, config: cfg, counter: () => selected,
        track: (job) => jobs.push(job), restored: (_id, fact) => restores.push(fact),
        now: () => clock(), active: () => active, suppressed: () => suppressed, log: (...args) => logs.push(args) })
    let driver = make()
    wrappedPre = (input) => driver.preRender(input, entry)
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
        setRejection: (value?: CoreResult) => { rejection = value },
        setBodyBarrier: (value?: () => Promise<void>) => { beforeBodies = value },
        close: () => { active = false },
        setSuppressed: (value: Set<number>) => { suppressed = value },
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
    f.driver.invalidate(SESSION)
    await f.quiesce()
    const stable = (await f.view()).revision
    await f.pre(); await f.pre(); assert.equal((await f.view()).revision, stable)
    assert.equal(stable, revision, "an unchanged lifecycle generation neither restores nor re-hides")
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
    f.driver.invalidate(SESSION) // Force the genuinely empty job, not just an idle preparation.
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
    const restored = await readAppliedCallRestorations(f.domain, facts())
    assert.equal(restored.length, 1)
    assert.equal(restored[0].inputs.length, 1, "masked predecessors never add another restoration charge")
})

test("T-077 stale ready batch is discarded and recomputed, never rebased", async () => {
    const f = await fixture(); await f.pre(); await f.drain()
    const view = await f.view()
    assert.equal((await f.core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: [], state: { version: 1, blob: {} } })).ok, true)
    await f.pre(); assert.equal((await f.live()).length, 0)
    assert.equal(f.driver.status(SESSION).pending, true)
    await f.drain(); await f.quiesce(); assert.equal((await f.live()).length, 1)
})

test("T-077 Q-Z2 crash: first preRender cannot target the row; Step.Started settles it; request two lands", async () => {
    const f = await fixture(true); f.core.drive.reopen(mid("execute"))
    await f.pre(); await f.drain()
    assert.equal(f.driver.status(SESSION).pending, true)
    assert.equal((await f.live()).length, 0)
    assert.deepEqual(await f.shownInput(), input)
    // Physical negative control: Core really refuses this unsettled target now.
    const v = await f.view(), bodies = await f.core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, bodies as unknown as StoredRow[], v.rows)
    const history = readRecordGraph(v, mapped)
    const plan = planAppliedCalls({ view: v, mapped, index: deriveAppliedCallIndex(history.graph, history.regions, () => true) }, f.cfg, counter(), { kind: "preparation" })
    assert.equal(plan.waiting, 1)
    const refused = await f.core.domain.commit(SESSION, { base: v.revision, author: { kind: "preparation" }, records: plan.deferred })
    assert.equal(refused.ok, false)
    if (!refused.ok) assert.ok(refused.rejected.some((item) => item.code === "not-settled"))
    // C0 has no Step.Started driver. Simulate exactly the Core ruling's projection:
    // the new step settles the newest abandoned row before writing its own row.
    const staged = f.core.drive.snapshot().rows.find((row) => row.message.id === mid("execute"))!
    ;(staged.message.time as any).completed = 5
    f.core.drive.append(row(5, "new_step", "assistant", { time: { created: 5 }, content: [] }))
    await f.pre()
    assert.equal((await f.live()).length, 1, "the second request, not a third background cycle")
    assert.equal(f.driver.status(SESSION).pending, false)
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

const emptyPlan = () => ({ records: [], retire: [], supersede: [], deferred: [], waiting: 0 })
test("T-077 waiting counts desired writes only, not every indexed unsettled call", async () => {
    const f = await fixture(true); f.core.drive.reopen(mid("execute"))
    f.setCounter(counter("nonshortening", () => 1))
    await f.quiesce()
    assert.equal((await f.live()).length, 0)
    assert.equal(f.batches.length, 0)
})

test("T-077 reopening a row with an unchanged input head causes no restore or wait", async () => {
    const f = await fixture(true); await f.quiesce()
    const revision = (await f.view()).revision
    f.core.drive.reopen(mid("execute")); f.driver.invalidate(SESSION)
    await f.quiesce()
    assert.equal((await f.view()).revision, revision)
    assert.equal((await f.live()).length, 1)
    assert.equal(f.restores.length, 0)
})

test("T-077 recovery before a ready character decision is installed never hides stale input", async () => {
    const f = await fixture(); let failing = true
    f.setCounter(counter("recover-before-install", () => { if (failing) throw new Error("not ready"); return 1 }))
    const revision = (await f.view()).revision
    await f.pre(); await f.drain()
    assert.equal(f.driver.status(SESSION).ready, true)
    failing = false; await f.pre()
    assert.equal((await f.view()).revision, revision, "no phantom write for the now-empty diff")
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.driver.status(SESSION).pending, false)
})

test("T-077 lifecycle retirement restores a fallback head without waiting for its failing counter", async () => {
    const f = await fixture(); f.setCounter(counter("still-failing", () => { throw new Error("not ready") }))
    await f.quiesce(); await f.core.drive.retire(["product"])
    f.driver.invalidate(SESSION); await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.driver.status(SESSION).fallback, 0)
    assert.equal(f.restores.at(-1)?.inputs[0].seq, 3)
    assert.equal((f.restores.at(-1)?.inputs[0].previous as any).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
})

test("T-077 a rejected required restore refuses the component and is not resubmitted until a trigger", async () => {
    const f = await fixture(); await f.quiesce()
    f.setCounter(counter("B", () => 1)); f.setRejection({ ok: false, rejected: [{ code: "unknown-record" }] })
    await assert.rejects(f.pre(), /restoration was not accepted/)
    const count = f.batches.length
    await assert.rejects(f.pre(), /restoration was not accepted/)
    assert.equal(f.batches.length, count, "the same rejected write is not sent again")
    f.setRejection(); f.driver.invalidate(SESSION); await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.restores.at(-1)?.inputs[0].seq, 3)
})

test("C0 defect-path checkpoint: a refused restoration cannot veto the load through a throwing preRender", async () => {
    const f = await fixture(); await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false; f.restart()
    f.setRejection({ ok: false, rejected: [{ code: "unknown-record" }] })
    await assert.doesNotReject(f.core.drive.preRender(facts()))
    assert.equal(f.core.drive.status(), "failing")
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER,
        "Core keeps its accepted record; a component throw was not a request veto")
    assert.equal(f.restores.length, 0, "no fact claims that the rejected write landed")
})

test("T-077 a stale required restore can retry, unlike a defect rejection", async () => {
    const f = await fixture(); await f.quiesce(); f.setCounter(counter("B", () => 1))
    f.setRejection({ ok: false, rejected: [{ code: "stale-base" }] })
    await assert.rejects(f.pre(), /restoration was not accepted/)
    assert.equal(f.driver.status(SESSION).blocked, false)
    f.setRejection(); await f.pre(); assert.deepEqual(await f.shownInput(), input)
})

test("T-077 background ready retirements emit the full previous/row/revision fact", async () => {
    const f = await fixture(); await f.quiesce()
    await f.core.drive.retire(["product"])
    f.driver.applied(SESSION, emptyPlan(), (await f.view()).revision)
    await f.pre(); await f.drain(); await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    const fact = f.restores.at(-1)!
    assert.equal(fact.revision, (await f.view()).revision)
    assert.deepEqual(fact.inputs[0], { messageID: mid("stage"), seq: 3, callID: "call_STAGE123", full: input,
        previous: { targets: [{ id: input.targets[0].id, distillation: APPLIED_DISTILLATION_PLACEHOLDER }] } })
})

async function staleDeferred(f: Awaited<ReturnType<typeof fixture>>) {
    const view = await f.view(), head = (await f.live())[0].record as any
    f.driver.applied(SESSION, { ...emptyPlan(), deferred: [{ ...head, id: "deferred-stale" }] }, view.revision)
    await f.core.drive.retire(["product"])
}
test("T-077 a deferred stale recompile emits its restoring fact", async () => {
    const f = await fixture(); await f.quiesce(); await staleDeferred(f)
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.restores.at(-1)?.revision, (await f.view()).revision)
    assert.equal(f.restores.at(-1)?.inputs[0].seq, 3)
})

test("T-077 a deferred recompile read refusal is contained and blocks repeated defective work", async () => {
    const f = await fixture(); await f.quiesce(); await staleDeferred(f)
    let reads = 0
    f.setBodyBarrier(async () => { if (++reads === 2) throw new Error("deferred evidence unavailable") })
    await assert.doesNotReject(f.pre())
    assert.equal(f.driver.status(SESSION).blocked, true)
    const count = f.batches.length
    await f.pre(); assert.equal(f.batches.length, count)
    assert.ok(JSON.stringify(f.logs).includes("deferred evidence unavailable"))
})

test("T-077 an application restoration emits a fact, and the accessor follows Core/reading lifetime", async () => {
    const f = await fixture(); await f.quiesce()
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const finished: FinishedGraph = { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions, state: f.entry.ownerState }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter("B", () => 1), author)
    assert.equal(plan.retire.length, 1)
    const committed = await commitFinishedGraph(f.domain, SESSION, f.entry, basis, finished, author, {
        revalue: async () => { throw new Error("unexpected normalization") },
        appliedCalls: { plan, accepted: (revision, restoration) => f.driver.applied(SESSION, plan, revision, restoration) },
    })
    assert.equal(committed.result.ok, true)
    assert.deepEqual(committed.restoration, f.restores.at(-1))
    const factsNow = await readAppliedCallRestorations(f.domain, facts(), { afterRevision: basis.revision })
    assert.deepEqual(factsNow, [committed.restoration])
    assert.deepEqual(await readAppliedCallRestorations(f.domain, facts(), { afterRevision: (await f.view()).revision }), [])

    const g = await fixture(); await g.quiesce()
    g.core.drive.append(row(6, "restore_author", "user", { text: "newest durable row" }))
    g.cfg.tools.settings.appliedCallPlaceholders = false; g.restart(); await g.pre()
    assert.equal((await readAppliedCallRestorations(g.domain, facts())).length, 1)
    await g.core.drive.revert(6)
    assert.deepEqual(await readAppliedCallRestorations(g.domain, facts()), [])
    assert.equal((await g.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
})

test("T-077 a paused job never holds the request, and stale/forgotten/closed jobs cannot publish", async () => {
    for (const change of ["counter", "forget", "close"]) {
        const f = await fixture()
        let release!: () => void, entered!: () => void
        const waiting = new Promise<void>((resolve) => { entered = resolve })
        const gate = new Promise<void>((resolve) => { release = resolve })
        f.setBodyBarrier(async () => { entered(); await gate })
        await f.pre(); await waiting
        assert.equal(f.driver.status(SESSION).running, true)
        assert.deepEqual(await f.shownInput(), input, "the load is independent of the background body read")
        if (change === "counter") { f.setCounter(counter("B", () => 1)); await f.pre() }
        else if (change === "forget") f.driver.forget(SESSION)
        else f.close()
        f.setBodyBarrier(); release(); await f.drain()
        assert.equal(f.driver.status(SESSION).ready, false, change)
        assert.equal((await f.live()).length, 0)
    }
})

test("T-077 hidden compress carrier remains historical evidence; suppression and feature-off restore synchronously", async () => {
    const rows = source()
    const staged: any = rows.find((row) => row.message.id === mid("stage"))!.message
    staged.content[0].name = "compress"; staged.content[0].state.input = { content: { summary: product } }
    const f = await fixture(false, false, false, rows)
    const installed = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" },
        records: [{ id: "carrier", kind: "carrier", anchor: mid("body"), text: product + "\n<icm-id>b1</icm-id>",
            meta: { v: 1, kind: "exact-compress", blockId: 1, authored: { seq: 3, callId: "call_STAGE123" }, range: { startSeq: 2, endSeq: 2 },
                effects: [{ callId: "call_body123", parentSeq: 2, disposition: "subsumed-by-parent-removal" }] } },
        { id: "omit", kind: "omit", intervals: [{ lo: 2, hi: 2 }], unit: "carrier", meta: { v: 1, kind: "floor" } }] })
    assert.ok(installed.ok, JSON.stringify(installed))
    await f.quiesce()
    assert.equal((await f.shownInput()).content.summary, appliedSummaryPlaceholder(1))
    f.core.drive.append(row(5, "hide_stage", "assistant", { content: [tool("call_HIDE", "prune")] }))
    f.core.drive.append(row(6, "hide_execute", "assistant", { content: [tool("call_EXEC2", "execute-management")] }))
    assert.equal((await f.core.domain.commit(SESSION, { base: (await f.view()).revision,
        author: { kind: "tool-call", messageID: mid("hide_execute"), callID: "call_EXEC2" }, records: [{ id: "hide", kind: "hideCarrier", carrier: "carrier",
            meta: { v: 1, kind: "block-removal", blockId: 2, authored: { seq: 5, callId: "call_HIDE" } } }] })).ok, true)
    f.driver.invalidate(SESSION); await f.quiesce()
    assert.equal((await f.shownInput()).content.summary, appliedSummaryPlaceholder(1))
    const view = await f.view(), raw = await f.core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, raw as unknown as StoredRow[], view.rows), history = readRecordGraph(view, mapped)
    assert.deepEqual(readAppliedCallEvidence(view, mapped, new Map()), deriveAppliedCallIndex(history.graph, history.regions, () => true))
    const shown = await f.core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
    assert.equal(shown.some((row) => row.id === "ctx_carrier"), false)
    f.setSuppressed(new Set([1])); f.driver.invalidate(SESSION); await f.pre()
    assert.equal((await f.shownInput()).content.summary, product)
    f.setSuppressed(new Set()); f.driver.invalidate(SESSION); await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false; f.restart(); await f.pre()
    assert.equal((await f.shownInput()).content.summary, product, "the first feature-off request restores hidden-product call text")
})

test("T-077 native callback without childID: compiler freezes its proven body span; projection equals the full reader", async () => {
    const child = "ses_native_without_child"
    const envelope = (body: string) => `<subagent sessionID="${child}" state="completed" description="work">\n${body}\n</subagent>`
    const launch: any = tool("call_NATIVE", "subagent")
    launch.state.metadata = { status: "running", sessionID: child, notificationID: mid("callback") }
    const rows = [row(1, "user", "user", { text: "goal" }), row(2, "launch", "assistant", { content: [launch] }),
        row(3, "callback", "synthetic", { text: envelope("raw callback"), description: "work", metadata: { source: "subagent", state: "completed" } }),
        row(5, "stage", "assistant", { content: [tool("call_STAGE123", "extract-distill", input)] }),
        row(8, "execute", "assistant", { content: [tool("call_EXECUTE", "execute-management")] })]
    const f = await fixture(false, false, false, rows)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const classified = classifyAsyncCallbacks(basis.mapped.messages).get(mid("callback"))!
    assert.equal(classified.kind, "classified")
    if (classified.kind !== "classified") assert.fail("native callback must classify from its unique launch")
    const callback = basis.mapped.bySeq.get(3)!
    const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: callback.info.id, partId: callback.parts[0].id, region: "task_result" })
    const finished: FinishedGraph = { graph: basis.policyGraph.graph, state: f.entry.ownerState,
        regions: { [key]: [{ source: "extract-distill", representation: { kind: "extract-distill", text: product },
            authoredKey: authoredAt(basis.mapped, 5, "call_STAGE123"),
            commit: { kind: "tool-call", messageId: mid("execute"), partId: mid("execute") + "#0", callId: "call_EXECUTE" } }] } }
    const compiled = await commitFinishedGraph(f.domain, SESSION, f.entry, basis, finished,
        { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" }, { revalue: async () => { throw new Error("unexpected normalization") } })
    assert.equal(compiled.result.ok, true)
    const frozen: any = compiled.compiled.records[0]
    assert.equal(frozen.meta.bodyStart, classified.value.bodyStart)
    assert.equal(frozen.meta.bodyEnd, classified.value.bodyEnd)
    await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    const v = await f.view(), raw = await f.core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, raw as unknown as StoredRow[], v.rows), full = readRecordGraph(v, mapped)
    const text = new Map([[mid("callback"), envelope("raw callback")]])
    assert.deepEqual(readAppliedCallEvidence(v, mapped, text), deriveAppliedCallIndex(full.graph, full.regions, () => true))
    const malformed = structuredClone(v) as any
    malformed.records.find((entry: any) => entry.id === frozen.id).meta.bodyStart++
    assert.throws(() => readRecordGraph(malformed, mapped), (error: any) => /region span/.test(error.detail))
    assert.throws(() => readAppliedCallEvidence(malformed, mapped, text), (error: any) => /source envelope/.test(error.detail))
})

test("T-077 the real bridge supplies actual before/after inputs, excludes deferred relief, and notifies only accepted applications", async () => {
    for (const same of [false, true]) {
        const f = await fixture(same, false, false)
        const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
        const graph = readRecordGraph({ ...basis.view, records: [{ id: "product", kind: "replace", targets: [mid("body")],
            authorSeq: 4, authorMessageID: mid("execute"), createdSeq: basis.revision + 1, supersedes: [], masked: false,
            meta: productRecord(same).meta, record: productRecord(same) }] } as any, basis.mapped).graph
        const projected = { ...f.entry.policy!, outputAuthority: graph }
        const commit = { sessionID: SESSION, basis, projected, authorMessageID: mid("execute"), callID: "call_EXECUTE",
            effects: { totalDelta: 10, preAnchorDelta: 10, postAnchorDelta: 0 } as any }
        const base = (await f.view()).revision
        const absent = recordsToolBridge(f.domain, () => f.entry, f.cfg, logger, { revalue: async () => { throw new Error("not normalized") } })
        if (!same) {
            await assert.rejects(absent.commitPolicyGraph(commit), (error: any) => /whole-view accounting kernel/.test(error.detail))
            assert.equal((await f.view()).revision, base)
        }
        let valued = 0, notified = 0
        const delta = { wholeViewsPricedByKernel: true }
        const bridge = recordsToolBridge(f.domain, () => f.entry, f.cfg, logger, {
            revalue: async () => { throw new Error("not normalized") }, counter: () => counter("kernel-A"),
            valueApplication: async ({ beforeInputs, afterInputs, counter: selected, finished }) => {
                valued++; assert.equal(selected.kind, "kernel-A"); assert.equal(beforeInputs.length, 0)
                assert.equal(afterInputs.length, same ? 0 : 1)
                assert.ok(finished.graph.outputs.revisions.call_body123)
                return delta
            },
            applied: (id, plan, revision, restoration) => { notified++; assert.equal(f.entry.latestViewRevision, revision)
                f.driver.applied(id, plan, revision, restoration) },
        })
        await bridge.commitPolicyGraph(commit)
        assert.equal(valued, 1); assert.equal(notified, 1)
        assert.deepEqual(f.batches.at(-1)?.delta, delta)
        assert.equal((await f.live()).length, same ? 0 : 1)
        if (same) { f.setCounter(counter("kernel-A")); await f.pre(); assert.equal((await f.live()).length, 1) }
    }
})
