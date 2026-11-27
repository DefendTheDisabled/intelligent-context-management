/**
 * CP-ctx-088 reconciler lifecycle (Revision 8; cross-family code review M1 and S2).
 *
 * T-12: a head written while token counting failed (`basis: "character"`) keeps its written form while counting
 * keeps failing. When the same counter kind recovers, the promotion keeps that form, so the reconciler must
 * re-plan the call under the serving form without waiting for an unrelated event. A head already in the
 * serving form gets its basis promotion and nothing more.
 *
 * T-3b: one lifecycle holds a truly qualifying call and a token-only candidate (fewer tokens, more serialized
 * characters). The candidate is never installed, and an unrelated suppression change or product retirement
 * neither retires nor re-hides the qualifying head.
 *
 * Driven on the C0 fake Core with the real reconciler; adapted from the reviewer's probe
 * (ses_e06caa592ffe, reconcile-probe.mts).
 *
 * CP-ctx-090: the serving form is now a pair, the call's input `{}` and its result note, installed and
 * promoted together. The products are committed by the execute call, a deliberate author, so their
 * blocks are admitted. CP-ctx-088's own form (C1) is now an earlier form that converts like CP-ctx-083's.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { appliedSummaryPlaceholder } from "../lib/messages/active-representation"
import { appliedCompressNote } from "../lib/messages/applied-call-note"
import { defaultConfig } from "../lib/config"

const mid = (name: string) => `msg_${name}`
const tool = (id: string, name: string, input: object) => ({
    type: "tool", id, name, state: { status: "completed", input, content: [{ type: "text", text: "ok" }] },
    time: { created: 1, completed: 2 },
})
const row = (seq: number, name: string, type: string, extras: object) => ({ seq, message: decodeRow({
    id: mid(name), type, time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
    ...(type === "assistant" ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] } : {}),
    ...extras,
}) })
const product = (id: string, block: number, callId: string, seq: number, span: number) => ({
    carrier: { id, kind: "carrier", anchor: mid(`body${block}`), text: `product ${block}\n`,
        meta: { v: 2, kind: "exact-compress", blockId: block, authored: { seq, callId },
            range: { startSeq: span, endSeq: span }, direct: [[span, span]], effects: [] } },
    omit: { id: `${id}_omit`, kind: "omit", intervals: [{ lo: span, hi: span }], meta: { v: 2, kind: "exact-compress" } },
})
const characters = (kind = "test-characters") => ({ kind, count: (text: string) => text.length,
    countBatch: (texts: string[]) => texts.join(" ").length })

const SUMMARY = "The adapter checked both transitions against the stored source and recorded the result. ".repeat(8)
const FULL = { topic: "handover", content: { startId: "msg0002", endId: "msg0002", summary: SUMMARY }, preserve: [] }
const C1 = { topic: "handover", content: { startId: "msg0002", endId: "msg0002" }, preserve: [], applied_as: "b1" }
const CP083 = { ...FULL, content: { ...FULL.content, summary: appliedSummaryPlaceholder(1) } }
const CP077 = { ...FULL, content: { ...FULL.content, summary: "[Applied as block b1; summary text omitted]" } }
/** CP-ctx-090's serving form for call_STAGE1. */
const EMPTY = {}
const NOTE1 = appliedCompressNote(FULL, 1)!

type Setup = Awaited<ReturnType<typeof setup>>
/** One applied compress call (b1) plus an optional second (b2) and an unrelated third product (b3). `stored` seeds
 * an input head, and with `output` a result head beside it, for call_STAGE1. */
async function setup(opts: {
    stored?: { value: object; output?: string; basis: "token" | "character" }
    second?: object
    counter?: (healthy: ReturnType<typeof characters>) => ReturnType<typeof characters>
}) {
    const rows = [
        row(1, "user", "user", { text: "goal" }),
        row(2, "body1", "assistant", { content: [tool("call_BODY1", "read", {})] }),
        row(3, "stage1", "assistant", { content: [tool("call_STAGE1", "compress", FULL)] }),
        row(4, "body2", "assistant", { content: [tool("call_BODY2", "read", {})] }),
        row(5, "stage2", "assistant", { content: [tool("call_STAGE2", "compress", opts.second ?? FULL)] }),
        row(6, "body3", "assistant", { content: [tool("call_BODY3", "read", {})] }),
        row(7, "stage3", "assistant", { content: [tool("call_STAGE3", "read", {})] }),
        row(8, "execute", "assistant", { content: [tool("call_EXECUTE", "execute-management", {})] }),
    ]
    const f = createFake(rows, { sessionID: SESSION })
    await f.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    await f.drive.enroll(facts())
    const view = () => f.domain.view(SESSION, { presented: false, bodies: true })
    const p1 = product("product1", 1, "call_STAGE1", 3, 2)
    const p2 = product("product2", 2, "call_STAGE2", 5, 4)
    const p3 = product("product3", 3, "call_STAGE3", 7, 6)
    const records: any[] = [p1.carrier, p1.omit, p3.carrier, p3.omit]
    const units: any[] = [{ carrier: p1.carrier.id, records: [p1.omit.id] }, { carrier: p3.carrier.id, records: [p3.omit.id] }]
    if (opts.second) { records.push(p2.carrier, p2.omit); units.push({ carrier: p2.carrier.id, records: [p2.omit.id] }) }
    if (opts.stored) records.push({ id: "stored_head", kind: "replace", field: "tool.input",
        target: { messageID: mid("stage1"), callID: "call_STAGE1" }, value: opts.stored.value,
        meta: { v: 2, kind: "applied-call", counter: "test-characters", basis: opts.stored.basis } })
    if (opts.stored?.output !== undefined) records.push({ id: "stored_note", kind: "replace", field: "tool.output",
        target: { messageID: mid("stage1"), callID: "call_STAGE1" }, value: opts.stored.output,
        meta: { v: 2, kind: "applied-call", counter: "test-characters", basis: opts.stored.basis } })
    // The execute call applied the products: a deliberate author, so CP-ctx-090 admits their blocks.
    const installed = await f.domain.commit(SESSION, { base: (await view()).revision,
        author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" }, records, units } as any)
    assert.ok(installed.ok, JSON.stringify(installed))
    let down = opts.stored?.basis === "character"
    let budget = Infinity // healthy counts left before counting fails again (a flapping counter)
    const healthy = characters()
    const base = opts.counter?.(healthy) ?? healthy
    const counter = { ...base, count: (text: string) => {
        if (down || budget <= 0) throw new Error("synthetic count failure")
        budget--
        return base.count(text)
    } }
    const jobs: Promise<unknown>[] = [], warnings: unknown[] = [], writes: any[] = []
    const suppressed = new Set<number>()
    const d = createAppliedCallReconciler({ core: f.domain, config: structuredClone(defaultConfig),
        select: () => ({ counter, suppressed }), track: (job: Promise<unknown>) => jobs.push(job),
        log: () => {}, warn: (...args: unknown[]) => warnings.push(args),
        committed: (_id: string, _base: number, _rev: number, batch: any) => writes.push(batch),
        restored: () => {},
    } as any)
    const slot = { latestViewRevision: installed.revision } as any
    const heads = async (): Promise<any[]> => (await view()).records.filter((x: any) => !x.retired && !x.masked && x.meta?.kind === "applied-call")
    const head = async (callID = "call_STAGE1", field = "tool.input"): Promise<any> =>
        (await heads()).find((x: any) => x.record.target.callID === callID && x.record.field === field)
    const step = async () => {
        await d.preRender(facts((await view()).revision), slot)
        await Promise.all(jobs)
        assert.deepEqual(warnings, [])
    }
    return { f, d, step, head, heads, writes, suppressed, view,
        recover: () => { down = false; budget = Infinity },
        fail: () => { down = true },
        allow: (n: number) => { down = false; budget = n } }
}
const json = (value: unknown) => JSON.stringify(value)
const quiet = async (s: Setup, steps = 3) => {
    const before = s.writes.length, revision = (await s.view()).revision
    for (let n = 0; n < steps; n++) await s.step()
    assert.equal(s.writes.length, before, "no further applied-call write")
    assert.equal((await s.view()).revision, revision, "no further revision")
    assert.equal(s.d.status(SESSION).pending, false)
}

/** The call's serving pair: input `{}` and result note, each on the given basis. */
const servingPair = async (s: Setup, basis: "token" | "character") => {
    const input = await s.head(), output = await s.head("call_STAGE1", "tool.output")
    assert.equal(json(input?.record.value), json(EMPTY), "the serving input, exact bytes")
    assert.equal(output?.record.value, NOTE1, "the serving result note, exact text")
    assert.equal(input?.meta.basis, basis); assert.equal(output?.meta.basis, basis)
    return { input, output }
}

for (const [label, stored] of [["CP-ctx-083 placeholder", CP083], ["CP-ctx-077 placeholder", CP077], ["CP-ctx-088 trial", C1]] as const)
    test(`T-12 a ${label} head written while counting failed reaches the serving pair after recovery, with no other event`, async () => {
        const s = await setup({ stored: { value: stored, basis: "character" } })
        for (let n = 0; n < 3; n++) {
            await s.step()
            const kept = await s.head()
            assert.equal(kept?.id, "stored_head", "while counting fails the head keeps its written form")
            assert.equal(json(kept?.record.value), json(stored))
            assert.equal(await s.head("call_STAGE1", "tool.output"), undefined, "and no result note is installed beside it")
        }
        const failing = s.writes.length
        s.recover()
        for (let n = 0; n < 3; n++) await s.step()
        await servingPair(s, "token")
        assert.equal(s.writes.length - failing, 2, "the basis promotion, then one re-plan installing the pair")
        assert.ok(s.writes.slice(failing).at(-1).records.some((r: any) => r.field === "tool.output")
            && s.writes.slice(failing).at(-1).records.some((r: any) => r.field === "tool.input"), "the pair lands in one commit")
        await quiet(s)
    })

test("T-12 control: a character pair already in the serving form gets its promotion and nothing more", async () => {
    const s = await setup({ stored: { value: EMPTY, output: NOTE1, basis: "character" } })
    for (let n = 0; n < 3; n++) await s.step()
    const failing = s.writes.length
    s.recover()
    for (let n = 0; n < 3; n++) await s.step()
    await servingPair(s, "token")
    assert.equal(s.writes.length - failing, 1, "the basis promotion of both records in one write; the re-plan is a no-op")
    await quiet(s)
})

// T-12 flap (code review R2-S1): each recovery grants enough healthy counts for the mandatory recount's
// promotion of the serving pair (four under CP-ctx-090: stored input, raw result, `{}` and note; CP-ctx-088's
// input-only recount needed two), then counting fails again through the re-plan and its delivery. A token
// proof held for the same value and counter must survive those failed counts; only a real change of form is written.
const RECOUNT = 4
const flap = async (s: Setup, cycles: number) => {
    for (let n = 0; n < cycles; n++) {
        s.allow(RECOUNT); await s.step()
        s.fail(); await s.step()
    }
}
test("T-12 flap, same form: one promotion, then the token proof survives every failed re-plan", async () => {
    const s = await setup({ stored: { value: EMPTY, output: NOTE1, basis: "character" } })
    await s.step()
    const start = s.writes.length
    await flap(s, 3)
    assert.equal(s.writes.length - start, 1, "the one promotion; no character copy supersedes it")
    await servingPair(s, "token")
    s.recover()
    await quiet(s)
})
test("T-12 flap, CP-ctx-083 form: the change of form lands once, then the token proof survives", async () => {
    const s = await setup({ stored: { value: CP083, basis: "character" } })
    await s.step()
    const start = s.writes.length
    await flap(s, 3)
    // Promotion of the old head, the re-plan's character pair (its count failed), then that pair's promotion.
    assert.equal(s.writes.length - start, 3)
    await servingPair(s, "token")
    s.recover()
    await quiet(s)
})

// T-3b: "ZQ" costs 30 tokens under this counter, so replacing a short summary that holds it lowers the
// token count while the result note makes the call's serialized input plus result longer.
const SHORT = { topic: "handover", content: { startId: "msg0004", endId: "msg0004", summary: "ZQZQ" }, preserve: [] }
const zq = (healthy: ReturnType<typeof characters>) => ({ ...healthy,
    count: (text: string) => text.length + 30 * (text.match(/ZQ/g)?.length ?? 0) })
test("T-3b fixture: the token-only candidate really is one (fewer tokens, more characters)", () => {
    const note = appliedCompressNote(SHORT, 2)!
    const counter = zq(characters())
    const raw = json(SHORT).length + "ok".length, shaped = json(EMPTY).length + note.length
    assert.ok(shaped > raw, `${shaped} > ${raw}`)
    assert.ok(counter.count(json(EMPTY)) + counter.count(note) < counter.count(json(SHORT)) + counter.count("ok"))
})
for (const trigger of ["unrelated suppression change", "unrelated product retirement"] as const)
    test(`T-3b ${trigger}: the qualifying pair is kept and the token-only candidate never installed`, async () => {
        const s = await setup({ second: SHORT, counter: zq })
        for (let n = 0; n < 2; n++) await s.step()
        const { input: qualifying, output: note } = await servingPair(s, "token")
        assert.equal(await s.head("call_STAGE2"), undefined, "the token-only candidate stays raw")
        assert.equal(await s.head("call_STAGE2", "tool.output"), undefined)
        await quiet(s)
        const before = s.writes.length
        if (trigger === "unrelated suppression change") s.suppressed.add(53)
        else { await s.f.drive.retire(["product3"]); s.d.invalidate(SESSION, "retired") }
        for (let n = 0; n < 3; n++) await s.step()
        assert.equal(s.writes.length, before, "no retirement, supersession or new record")
        assert.equal((await s.head("call_STAGE1"))?.id, qualifying?.id, "the same input head, never retired and re-hidden")
        assert.equal((await s.head("call_STAGE1", "tool.output"))?.id, note?.id, "the same result head")
        assert.equal(await s.head("call_STAGE2"), undefined)
    })
