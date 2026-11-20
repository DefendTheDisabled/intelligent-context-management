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
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { appliedSummaryPlaceholder } from "../lib/messages/active-representation"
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

type Setup = Awaited<ReturnType<typeof setup>>
/** One applied compress call (b1) plus an optional second (b2) and an unrelated third product (b3). */
async function setup(opts: {
    stored?: { value: object; basis: "token" | "character" }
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
    const installed = await f.domain.commit(SESSION, { base: (await view()).revision, author: { kind: "preparation" }, records, units } as any)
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
    const head = async (callID = "call_STAGE1"): Promise<any> => (await heads()).find((x: any) => x.record.target.callID === callID)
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

for (const [label, stored] of [["CP-ctx-083 placeholder", CP083], ["CP-ctx-077 placeholder", CP077]] as const)
    test(`T-12 a ${label} head written while counting failed reaches C1 after recovery, with no other event`, async () => {
        const s = await setup({ stored: { value: stored, basis: "character" } })
        for (let n = 0; n < 3; n++) {
            await s.step()
            const kept = await s.head()
            assert.equal(kept?.id, "stored_head", "while counting fails the head keeps its written form")
            assert.equal(json(kept?.record.value), json(stored))
        }
        const failing = s.writes.length
        s.recover()
        for (let n = 0; n < 3; n++) await s.step()
        const now = await s.head()
        assert.equal(json(now?.record.value), json(C1), "the serving form, exact bytes and key order")
        assert.equal(now?.meta.basis, "token")
        assert.equal(s.writes.length - failing, 2, "the basis promotion, then one re-plan")
        await quiet(s)
    })

test("T-12 control: a character head already in the serving form gets its promotion and nothing more", async () => {
    const s = await setup({ stored: { value: C1, basis: "character" } })
    for (let n = 0; n < 3; n++) await s.step()
    const failing = s.writes.length
    s.recover()
    for (let n = 0; n < 3; n++) await s.step()
    const now = await s.head()
    assert.equal(json(now?.record.value), json(C1))
    assert.equal(now?.meta.basis, "token")
    assert.equal(s.writes.length - failing, 1, "the basis promotion only; the re-plan is a no-op")
    await quiet(s)
})

// T-12 flap (code review R2-S1): each recovery grants two healthy counts, enough for the mandatory recount's
// promotion, then counting fails again through the re-plan and its delivery. A token proof held for the same
// value and counter must survive those failed counts; only a real change of form is written.
const flap = async (s: Setup, cycles: number) => {
    for (let n = 0; n < cycles; n++) {
        s.allow(2); await s.step()
        s.fail(); await s.step()
    }
}
test("T-12 flap, same form: one promotion, then the token proof survives every failed re-plan", async () => {
    const s = await setup({ stored: { value: C1, basis: "character" } })
    await s.step()
    const start = s.writes.length
    await flap(s, 3)
    assert.equal(s.writes.length - start, 1, "the one promotion; no character copy supersedes it")
    const now = await s.head()
    assert.equal(json(now?.record.value), json(C1))
    assert.equal(now?.meta.basis, "token")
    s.recover()
    await quiet(s)
})
test("T-12 flap, CP-ctx-083 form: the change of form lands once, then the token proof survives", async () => {
    const s = await setup({ stored: { value: CP083, basis: "character" } })
    await s.step()
    const start = s.writes.length
    await flap(s, 3)
    // Promotion of the old head, the re-plan's character C1 (its count failed), then that head's promotion.
    assert.equal(s.writes.length - start, 3)
    const now = await s.head()
    assert.equal(json(now?.record.value), json(C1))
    assert.equal(now?.meta.basis, "token")
    s.recover()
    await quiet(s)
})

// T-3b: "ZQ" costs 30 tokens under this counter, so dropping a short summary that holds it lowers the
// token count while `"applied_as":"b2"` makes the serialized input one character longer.
const SHORT = { topic: "handover", content: { startId: "msg0004", endId: "msg0004", summary: "ZQZQ" }, preserve: [] }
const zq = (healthy: ReturnType<typeof characters>) => ({ ...healthy,
    count: (text: string) => text.length + 30 * (text.match(/ZQ/g)?.length ?? 0) })
test("T-3b fixture: the token-only candidate really is one (fewer tokens, more characters)", () => {
    const shaped = { topic: "handover", content: { startId: "msg0004", endId: "msg0004" }, preserve: [], applied_as: "b2" }
    const counter = zq(characters())
    assert.ok(json(shaped).length > json(SHORT).length)
    assert.ok(counter.count(json(shaped)) < counter.count(json(SHORT)))
})
for (const trigger of ["unrelated suppression change", "unrelated product retirement"] as const)
    test(`T-3b ${trigger}: the qualifying head is kept and the token-only candidate never installed`, async () => {
        const s = await setup({ second: SHORT, counter: zq })
        for (let n = 0; n < 2; n++) await s.step()
        const qualifying = await s.head("call_STAGE1")
        assert.equal(json(qualifying?.record.value), json(C1), "the qualifying call shows C1")
        assert.equal(await s.head("call_STAGE2"), undefined, "the token-only candidate stays raw")
        await quiet(s)
        const before = s.writes.length
        if (trigger === "unrelated suppression change") s.suppressed.add(53)
        else { await s.f.drive.retire(["product3"]); s.d.invalidate(SESSION, "retired") }
        for (let n = 0; n < 3; n++) await s.step()
        assert.equal(s.writes.length, before, "no retirement, supersession or new record")
        assert.equal((await s.head("call_STAGE1"))?.id, qualifying?.id, "the same head, never retired and re-hidden")
        assert.equal(await s.head("call_STAGE2"), undefined)
    })
