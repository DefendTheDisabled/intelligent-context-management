// Author: Partner-Opus (ses_e42603918fferTKxxLdkpItjV9) 2026-11-09T06:30-06:00
// Director's ruling (b), 2026-11-09, on the final-A6 stuck-owner finding: after `project` times out, Core's late round
// carries no figure (projected = target = 0), and a rejection whose wording Core cannot parse (every OpenAI context-
// length message on this pin) carries no counts, so `floorNeed` had nothing and the request failed visibly. ICM had
// already computed that request's figure. The late round now uses it - only for the SAME request (the frame whose row,
// attempt and revision Core then reported prepared), in that frame's counter - and is otherwise byte-identical.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { createIcmV2Floor, floorNeed, ownLateFigure, type FloorState } from "../lib/host/v2/floor"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import type { RecordsSession } from "../lib/host/v2/policy-view"
import type { OwnerHooks, Reading } from "../lib/host/v2/owner-contract"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { beginIcmApplication } from "../lib/host/v2/state-commit"

const id = (name: string) => `msg_latefig_${name}` as Reading["assistantMessageID"]
const message = (role: string, mid: string | undefined, content: unknown[]) => ({ role, id: mid, content }) as Message
const request = (messages: Message[]) => ({ messages, system: [], tools: [] }) as unknown as LLMRequest
const raw = (seq: number, name: string, content: unknown[]) => ({ seq, message: decodeRow({
    id: id(name), type: "assistant", agent: "build", model: facts().model, content,
    time: { created: seq * 100, completed: seq * 100 + 1 },
}) })
const tool = (call: string, body: string) => ({ type: "tool", id: call, name: "read",
    state: { status: "completed", input: {}, content: [{ type: "text", text: body }] }, time: { created: 100, completed: 101 } })
type FloorInput = Parameters<OwnerHooks["floor"]>[0]
// OpenAI's context-length wording; Core's count parser has no pattern for it on this pin, so it supplies no counts.
const GPT_REJECTION = { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 131072 tokens. Please reduce the length of the messages." }

async function setup() {
    const logs: { message: string; data: any }[] = []
    const logger: any = { info(m: string, d: any) { logs.push({ message: m, data: d }) }, debug(m: string, d: any) { logs.push({ message: m, data: d }) }, warn() {}, error() {} }
    const core = createFake([
        raw(1, "body", [tool("call_body", "source material ".repeat(4000))]),
        raw(2, "spare", [tool("call_spare", "recoverable spare ".repeat(4000))]),
        raw(3, "more", [tool("call_more", "further output ".repeat(4000))]),
    ], { sessionID: SESSION, budgets: { floor: 2000, preRender: 2000, prepared: 2000 } })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(facts())
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const c = structuredClone(defaultConfig); c.compactionAuto = false; c.contextAwareness.overflowProtection.maxWithheldOutputs = 16
    let f = { ...facts((await core.domain.view(SESSION, { presented: false })).revision), reading: undefined,
        capacity: { ...facts().capacity, context: 1_000_000, input: 1_000_000, ceiling: 900_000, auto: false } }
    const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config: c, logger, now: () => 0 })
    const floorState: { current?: FloorState } = {}
    const floor = createIcmV2Floor({ ...accounting, context: core.domain, getSlot: () => slot, config: c, logger, now: () => 0,
        state: (s: RecordsSession) => (floorState.current ??= s.floor ??= { offers: [] }) })
    const hooks: OwnerHooks = { ...FOUNDATION_OWNER.hooks, project: accounting.project, floor: floor.floor,
        preRender: async (input) => { await floor.preRender(input); await accounting.preRender(input) },
        prepared: async (input) => { await floor.prepared(input); await accounting.prepared(input) } }
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks })
    const shown = async () => {
        const rows = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: f.model })
        const messages: Message[] = [], sources: Parameters<OwnerHooks["project"]>[0]["sources"] = new Map()
        for (const row of rows) {
            if (row.type !== "assistant") continue
            const content: any[] = [], results: { item: number; part: any }[] = []
            for (const [index, part] of row.content.entries()) if (part.type === "tool") {
                content.push({ type: "tool-call", id: part.id, name: part.name, input: part.state.input, providerExecuted: false })
                results.push({ item: index, part: { type: "tool-result", id: part.id, name: part.name, providerExecuted: false,
                    result: { type: "content", value: "content" in part.state ? part.state.content : [] } } })
            }
            if (!content.length) continue
            const a = message("assistant", row.id, content); messages.push(a); (sources as Map<Message, any>).set(a, { row: row.id })
            for (const r of results) { const m = message("tool", undefined, [r.part]); messages.push(m); (sources as Map<Message, any>).set(m, { row: row.id, item: r.item }) }
        }
        return { request: request(messages), sources }
    }
    /** Core's preparation of one attempt: preRender, then project (whose answer Core may never receive). */
    const project = async (attempt: number) => {
        const view = await core.domain.view(SESSION, { presented: false }); f = { ...f, revision: view.revision }
        await hooks.preRender(f)
        const sent = await shown()
        const result = await accounting.project({ ...f, assistantMessageID: id("next"), attempt, ...sent })
        return { ...sent, result }
    }
    /** Core's `prepared` for the request it sends: its row, attempt and revision. */
    const prepared = async (attempt: number, sent: { request: LLMRequest }, revision = f.revision) =>
        core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt, revision, boundary: f.model, request: sent.request })
    /** A late round after `project` timed out: no figure from Core, and a rejection Core could not parse. */
    const lateWithoutFigure = async (): Promise<FloorInput> => ({ sessionID: SESSION, mode: "late",
        revision: (await core.domain.view(SESSION, { presented: false })).revision, projected: 0, target: 0, tailSeq: 3, rejected: GPT_REJECTION })
    return { core, slot, c, accounting, floor, floorState, project, prepared, lateWithoutFigure, logs }
}

test("ownLateFigure: only a late round with no figure and no counts, and only the prepared request's own frame", () => {
    const counter = { kind: "test-counter", count: () => 1, countBatch: (t: string[]) => t.map(() => 1) } as any
    const data = { assistantMessageID: "msg_a", attempt: 2, revision: 7, figure: 50_000, counter }
    const prepared = { assistantMessageID: "msg_a", attempt: 2, revision: 7 }
    const late = (extra: Partial<FloorInput> = {}): FloorInput => ({ sessionID: SESSION, mode: "late", revision: 7, projected: 0, target: 0,
        tailSeq: 3, rejected: GPT_REJECTION, ...extra } as FloorInput)
    const used = ownLateFigure(late(), data, prepared)
    assert.equal(used.projected, 50_000)
    assert.equal(used.mode === "late" && used.target, 50_000)
    assert.equal(used.mode === "late" && used.rejected, GPT_REJECTION, "the raw provider error is carried, unchanged")
    // Every other case returns the very same input object: the floor then behaves exactly as before.
    const unchanged: [string, FloorInput, Parameters<typeof ownLateFigure>[1], Parameters<typeof ownLateFigure>[2]][] = [
        ["Core holds a figure", late({ projected: 40_000, target: 40_000 } as any), data, prepared],
        ["the provider stated counts", late({ counts: { input: 131_072, limit: 128_000, unit: "tokens" } } as any), data, prepared],
        ["a prepare round", { sessionID: SESSION, mode: "prepare", revision: 7, projected: 0, tailSeq: 3 } as FloorInput, data, prepared],
        ["no frame", late(), undefined, prepared],
        ["the frame holds no figure", late(), { ...data, figure: 0 }, prepared],
        ["the frame's figure is not finite", late(), { ...data, figure: Number.NaN }, prepared],
        ["the frame has no counter", late(), { ...data, counter: undefined }, prepared],
        ["Core reported nothing prepared", late(), data, undefined],
        ["another attempt was prepared", late(), data, { ...prepared, attempt: 3 }],
        ["another row was prepared", late(), data, { ...prepared, assistantMessageID: "msg_b" }],
        ["another revision was prepared", late(), data, { ...prepared, revision: 8 }],
    ]
    for (const [why, input, d, p] of unchanged) assert.equal(ownLateFigure(input, d, p), input, why)
})

test("a project timeout then a count-less (GPT-worded) rejection recovers on ICM's own figure for that request", async () => {
    const t = await setup()
    const sent = await t.project(0)
    assert.ok(sent.result.figure > 0, "ICM computed this request's figure")
    // Core never received that answer (project timed out), but it sent the request and reported it prepared.
    await t.prepared(0, sent)
    assert.deepEqual(t.floorState.current?.prepared, { assistantMessageID: id("next"), attempt: 0,
        revision: (await t.core.domain.view(SESSION, { presented: false })).revision })
    const input = await t.lateWithoutFigure()
    // The arithmetic on Core's facts alone has nothing to act on: this was the visible failure.
    assert.equal(floorNeed(input, t.c, 1_000_000), null)
    const result = await t.floor.floor(input)
    assert.ok(result.commit, "the late round withholds on ICM's own figure instead of failing")
    assert.ok(result.commit.records.length > 0)
    assert.ok(input.mode === "late" && input.rejected === GPT_REJECTION && input.projected === 0 && input.target === 0, "Core's input is not mutated")
    const used = t.logs.find((l) => l.message === "ICM late floor uses its own figure for the rejected request")
    assert.ok(used, "the substitution is logged for the operator")
    assert.equal(used.data.figure, sent.result.figure)
    assert.equal(used.data.attempt, 0)
})

for (const control of ["another attempt was prepared", "nothing was prepared", "another revision was prepared"] as const)
    test(`control: when ${control}, the figure is not this request's and the late round is unchanged (no batch)`, async () => {
        const t = await setup()
        const sent = await t.project(0)
        assert.ok(sent.result.figure > 0)
        const revision = (await t.core.domain.view(SESSION, { presented: false })).revision
        if (control === "another attempt was prepared") await t.prepared(1, sent)
        if (control === "another revision was prepared") await t.prepared(0, sent, revision + 1)
        // The control reaches the binding comparison itself: the floor recorded what Core reported prepared.
        if (control === "nothing was prepared") assert.equal(t.floorState.current?.prepared, undefined)
        else assert.deepEqual(t.floorState.current?.prepared, { assistantMessageID: id("next"),
            attempt: control === "another attempt was prepared" ? 1 : 0, revision: control === "another revision was prepared" ? revision + 1 : revision })
        const result = await t.floor.floor(await t.lateWithoutFigure())
        assert.deepEqual(result, {})
        assert.equal(t.logs.some((l) => l.message === "ICM late floor uses its own figure for the rejected request"), false)
    })

test("control: a late round where Core holds the figure is the existing path, untouched by ICM's own figure", async () => {
    const t = await setup()
    const sent = await t.project(0)
    await t.prepared(0, sent)
    const input = { ...await t.lateWithoutFigure(), projected: sent.result.figure, target: sent.result.figure } as FloorInput
    const result = await t.floor.floor(input)
    assert.ok(result.commit, "Core's own figure recovers as before")
    assert.equal(t.logs.some((l) => l.message === "ICM late floor uses its own figure for the rejected request"), false)
})

// Review F1 (Associate-GPT ses_e3fc15532ffe, relay 2026-11-09T06-32_review_icm3-latefig.md): the prepared identity was recorded
// only after prepared's receipt observation, so two schedules lost it although the frame was the request's own. Both are
// adapted from the reviewer's probes; each runs a serialized arm and the interleaved arm, which now both recover.
const gate = () => {
    let enter!: () => void, release!: () => void
    return { entered: new Promise<void>((r) => { enter = r }), waiting: new Promise<void>((r) => { release = r }), enter: () => enter(), release: () => release() }
}

test("F1: a prepared deferred behind ICM's own application still records its request; the late round recovers", async () => {
    for (const blocked of [false, true]) {
        const h = await createA3Fixture({ carrier: "allow", budgets: { prepared: 25 } })
        let operation: ReturnType<typeof beginIcmApplication> | undefined
        try {
            const step = await h.prepare("msg_latefig_deferred", 0, { finish: false })
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.ok(frame.figure > 0)
            if (blocked) operation = beginIcmApplication(h.context, h.sid, h.entry())
            await h.core.drive.prepared(step.preparedInput)
            if (blocked) assert.ok(h.logs.some((line: any) => /prepared deferred behind its own application/.test(line.message)), `${blocked}: reached the readiness decline`)
            assert.deepEqual(h.entry().floor?.prepared, { assistantMessageID: step.preparedInput.assistantMessageID, attempt: 0, revision: step.preparedInput.revision },
                `${blocked}: the prepared request is recorded`)
            operation?.finish(); operation = undefined
            assert.equal(h.services.accounting.getFrame(h.sid), frame)
            const input: any = { sessionID: h.sid, mode: "late", revision: step.preparedInput.revision, projected: 0, target: 0,
                tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, rejected: GPT_REJECTION }
            assert.equal(floorNeed(input, h.config, h.state().modelInputLimit ?? undefined), null)
            assert.ok((await h.services.floor.floor(input)).commit, `${blocked ? "deferred" : "serialized"}: the late round recovers on the request's own figure`)
        } finally { operation?.finish(); await h.close() }
    }
})

test("F1: a prepared whose receipt read outlives Core's wait still records its request; the late round recovers before the read ends", async () => {
    for (const delayed of [false, true]) {
        const h = await createA3Fixture({ carrier: "allow", budgets: { prepared: 25 } })
        const paused = gate(), completed = gate()
        try {
            h.config.contextAwareness.overflowProtection.safetyMargin = 100
            h.config.contextAwareness.overflowProtection.operationalRoom = 1000
            h.window(10000)
            const first = await h.prepare("msg_latefig_receipt", 0, { finish: false })
            assert.ok(first.projection.overTrigger)
            assert.equal((await h.floor(first)).floor.accepted, "commit")
            const revision = h.core.drive.snapshot().revision
            let reads = 0, pauseNext = false
            // The existing A7-05 error-recovery ingress: the re-render's receipt observation fails, Core still projects and prepares.
            h.faults.view = async (sid: any, input: any) => {
                if (input?.since !== undefined) {
                    reads++
                    if (reads === 1) throw new Error("latefig: first receipt read failed")
                    if (pauseNext) { pauseNext = false; paused.enter(); await paused.waiting }
                }
                return h.core.domain.view(sid, input)
            }
            const f = { ...first.f, revision }
            await h.core.drive.preRender(f)
            assert.equal(reads, 1, "the real receipt path was exercised")
            const presented = h.core.drive.present({}, f.model)
            const converted = h.host.convert(presented.rows.map((r: any) => r.message), h.core.drive.snapshot().rows.map((r: any) => r.message), presented.labels, f.model)
            const final = h.host.finish(converted.messages, presented.labels, converted.sources)
            const request = { ...first.request, messages: final.messages }
            const input = { ...f, assistantMessageID: first.preparedInput.assistantMessageID, attempt: 0, request, sources: final.sources }
            const projection = await h.core.drive.project(input)
            assert.ok(projection && projection.figure > 0)
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(frame.request, request)
            const originalPrepared = h.services.floor.prepared
            ;(h.services.floor as any).prepared = async (i: any) => { try { await originalPrepared(i) } finally { completed.release() } }
            pauseNext = delayed
            const waiting = h.core.drive.prepared({ ...first.preparedInput, request, revision })
            if (delayed) await paused.entered
            await waiting
            if (delayed) assert.ok(h.core.drive.warnings().some((w: any) => w.hook === "prepared"), "Core's 25 ms prepared wait expired")
            else await completed.waiting
            assert.deepEqual(h.entry().floor?.prepared, { assistantMessageID: input.assistantMessageID, attempt: 0, revision }, `${delayed}: recorded at entry`)
            const late: any = { sessionID: h.sid, mode: "late", revision, projected: 0, target: 0, tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, rejected: GPT_REJECTION }
            assert.ok((await h.services.floor.floor(late)).commit, `${delayed ? "read still pending" : "serialized"}: the late round recovers`)
            if (delayed) { paused.release(); await completed.waiting }
        } finally { paused.release(); h.faults.view = undefined; await h.close() }
    }
})
