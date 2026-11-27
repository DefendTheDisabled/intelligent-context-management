/**
 * CP-ctx-096: after ICM's own deliberate application (execute-management) is accepted and installed, the next
 * preparation's restore selection stays on its warm proof instead of re-deriving from full history. The proof moves
 * from the revision Core accepted, only when every record change since the proof is that batch's own (no foreign or
 * unobserved writer, no Core normalization or unnamed closure retirement) and block suppression is empty before and
 * after. Everything else derives as before. Each positive is compared with a full re-derivation of the same facts, and
 * the whole-session script is compared byte for byte with the same script run without the advance.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { ownApplicationDecline, setOwnApplicationAdvanceForTests, type OwnApplicationTransition } from "../lib/host/v2/cold-selection"
import { createCompressTool } from "../lib/tools/compress"
import { createPruneTool } from "../lib/tools/prune"
import { createDistillTool } from "../lib/tools/distill"
import { createExecuteTool } from "../lib/tools/execute"
import { formatMessageRef } from "../lib/ref-grammar"

const ADVANCED = "ICM restore selection advanced from ICM's own application"
const DECLINED = "ICM restore selection not advanced from ICM's own application; the next preparation derives"
const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
type Facts = Parameters<Fixture["services"]["prepareRestoreSelection"]>[0]

/** History reads a restore-selection derive makes: all bodies, or with a published index its hydration. */
const historyReads = (h: Fixture) => h.calls.allBodies + (h.services.rowIndex?.stats().hydrations ?? 0)

/** Core reads the restore selection makes during `run`: its derive reads a view and history (or a shared cold read);
 * the warm path reads nothing. Returns the count of selection preparations that read anything. */
async function selectionReads(h: Fixture, run: () => Promise<unknown>) {
    let derived = 0
    const original = h.services.prepareRestoreSelection
    h.services.prepareRestoreSelection = async (...args: Parameters<typeof original>) => {
        const start = historyReads(h), views = h.calls.view
        try { return await original(...args) } finally { if (historyReads(h) > start || h.calls.view > views) derived++ }
    }
    try { await run() } finally { h.services.prepareRestoreSelection = original }
    return derived
}
/** Core's carrier IDs embed a per-run UUID; two runs compare after relabelling each UUID by first appearance. */
const canonical = (text: string) => {
    const seen = new Map<string, string>()
    return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (uuid) => {
        if (!seen.has(uuid)) seen.set(uuid, `uuid${seen.size}`)
        return seen.get(uuid)!
    })
}
/** The first difference between two serialized requests, with a short window, so a failure stays readable. */
const firstDifference = (a: string, b: string) => {
    a = canonical(a); b = canonical(b)
    let at = 0
    while (at < a.length && at < b.length && a[at] === b[at]) at++
    return at === a.length && at === b.length ? undefined : { at, a: a.slice(Math.max(0, at - 120), at + 160), b: b.slice(Math.max(0, at - 120), at + 160) }
}

/** The selection this preparation published, against a full re-derivation of the same facts. */
async function reference(h: Fixture, facts: Facts) {
    const text = "Reference text for the counter. ".repeat(50)
    const fastFacts = { ...facts }
    await h.services.prepareRestoreSelection(fastFacts)
    const fast = h.services.select(h.sid, { kind: "preparation", facts: fastFacts })
    h.services.invalidateSelection(h.sid)
    const fullFacts = { ...facts }, start = historyReads(h), views = h.calls.view
    await h.services.prepareRestoreSelection(fullFacts)
    const full = h.services.select(h.sid, { kind: "preparation", facts: fullFacts })
    assert.ok(historyReads(h) > start || h.calls.view > views, "calibration: the reference derives")
    assert.equal(fast.counter.kind, full.counter.kind)
    assert.equal(fast.counter.count(text), full.counter.count(text))
    assert.equal(fast.counter.countBatch([text, "b"]), full.counter.countBatch([text, "b"]))
    assert.deepEqual([...fast.suppressed].sort(), [...full.suppressed].sort())
}

const fixture = () => createA3Fixture({ carrier: "allow", change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
const openPhase = (h: Fixture) => {
    const state = h.state()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.managementPhaseActiveLastStep = true
    state.phaseReason = "optimization-checkpoint"
}
const executed = (call: string) => ({ type: "tool", id: call, name: "execute-management",
    state: { status: "completed", input: {}, content: [{ type: "text", text: "Executed: 1 op" }] }, time: { created: 900, completed: 901 } })
const ownLogs = (h: Fixture, from: number) => ({
    advanced: h.logs.slice(from).filter((log) => log.message === ADVANCED).length,
    declined: h.logs.slice(from).filter((log) => log.message === DECLINED).map((log) => log.data?.reason as string),
})

/** A session with a warm proof, one staged compress, and its execute. `beforeTool` runs between the execute row's
 * own preparation (where the proof was last taken) and the execute tool's read. */
async function executeOnce(h: Fixture, suffix = "", beforeTool?: (h: Fixture) => Promise<void>) {
    openPhase(h)
    await h.stage(SUMMARY, "msg0001", suffix)
    const id = `msg_execute${suffix}`, call = `call_execute${suffix}`
    await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model,
        content: [{ type: "tool", id: call, name: "execute-management", state: { status: "running", input: {}, metadata: {} },
            time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
    await beforeTool?.(h)
    const from = h.logs.length
    const result = String(await createExecuteTool(h.toolContext).execute({}, h.invocation(id, call)))
    assert.match(result, /^Executed: 1 op/, result)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete(id, 10300, [executed(call)])
    return ownLogs(h, from)
}

/** Warm session, execute, `between`, then the measured preparation right after the application. */
async function applied(between?: (h: Fixture) => Promise<void>, beforeTool?: (h: Fixture) => Promise<void>) {
    const h = await fixture()
    await h.prepare("msg_w_warm"); await h.complete("msg_w_warm", 10100)
    await h.prepare("msg_w_warm2"); await h.complete("msg_w_warm2", 10200)
    const own = await executeOnce(h, "", beforeTool)
    await between?.(h)
    let step!: Awaited<ReturnType<Fixture["prepare"]>>
    const bodies = await selectionReads(h, async () => { step = await h.prepare("msg_w_after") })
    return { h, own, bodies, step }
}

test("CP-096: execute's installation keeps the restore selection warm; the next preparation reads no history and equals a full derive", async () => {
    const c = await applied()
    try {
        assert.equal(c.own.advanced, 1, `advanced at installation (declined: ${c.own.declined})`)
        assert.equal(c.bodies, 0, "the post-execute selection read no history")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 calibration: without the advance the same preparation derives from full history, to the same selection and request bytes", async () => {
    const on = await applied()
    let onRequest: string
    try { onRequest = JSON.stringify(on.step.request) } finally { await on.h.close() }
    setOwnApplicationAdvanceForTests(false)
    let off: Awaited<ReturnType<typeof applied>>
    try { off = await applied() } finally { setOwnApplicationAdvanceForTests(true) }
    try {
        assert.equal(off.own.advanced, 0)
        assert.ok(off.bodies > 0, "calibration: the pre-CP path reads full history after an application")
        assert.equal(firstDifference(JSON.stringify(off.step.request), onRequest), undefined, "byte-identical prepared request")
        await reference(off.h, off.step.f)
    } finally { await off.h.close() }
})

/** Another writer creates a record the selection's proof never observed: the look-alike of ICM's own reconciler
 * write (the same applied-call kind on the same kind of target), but unobserved. */
async function foreignCreate(h: Fixture, id = "cp096_foreign_input") {
    const view = await h.context.view(h.sid, { presented: false })
    const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, state: view.state, records: [{ id,
        kind: "replace", field: "tool.input", target: { messageID: "msg_body", callID: "call_body" }, value: { path: "other.ts" },
        meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } }] } as any)
    assert.ok(result.ok, JSON.stringify(result))
    return { view, result }
}

test("CP-096 look-alike: a foreign record after the application still forces the full rebuild", async () => {
    const c = await applied(async (h) => { await foreignCreate(h) })
    try {
        assert.equal(c.own.advanced, 1, "calibration: the advance happened at installation")
        assert.ok(c.bodies > 0, "the unobserved record after the advance re-derives")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 control: the same record as ICM's own observed reconciler write keeps the advanced proof (D5 chain)", async () => {
    const c = await applied(async (h) => {
        const { view, result } = await foreignCreate(h, "cp096_own_input")
        const batch = { base: view.revision, records: [{ id: "cp096_own_input", kind: "replace", field: "tool.input",
            target: { messageID: "msg_body", callID: "call_body" }, meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } }] }
        h.services.committed!(h.sid, view.revision, (result as any).revision, batch as any, view)
    })
    try {
        assert.equal(c.own.advanced, 1)
        assert.equal(c.bodies, 0, "an observed applied-call-only write keeps the proof current")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 negative: a record change between the proof and the execute read declines the advance", async () => {
    const c = await applied(undefined, async (h) => { await foreignCreate(h) })
    try {
        assert.equal(c.own.advanced, 0)
        assert.deepEqual(c.own.declined, ["unobserved record change"])
        assert.ok(c.bodies > 0, "the selection derives")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 negative: a state-only commit between the proof and the read does not decline (no record changed)", async () => {
    const c = await applied(undefined, async (h) => {
        const view = await h.context.view(h.sid, { presented: false })
        const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], state: view.state } as any)
        assert.ok(result.ok, JSON.stringify(result))
    })
    try {
        assert.equal(c.own.advanced, 1, `advanced (declined: ${c.own.declined})`)
        assert.equal(c.bodies, 0)
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 negative: a revert after the application drops the advanced proof", async () => {
    const c = await applied(async (h) => {
        const rows = h.core.drive.snapshot().rows
        const boundary = rows.find((row: any) => row.message.id === "msg_execute")!.seq - 1
        await h.core.drive.revert(boundary)
    })
    try {
        assert.equal(c.own.advanced, 1, "calibration: the advance happened")
        assert.ok(c.bodies > 0, "the lifecycle event re-derives")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 negative: a lifecycle invalidation after the advance is not undone", async () => {
    const c = await applied(async (h) => { h.services.invalidateSelection(h.sid) })
    try {
        assert.equal(c.own.advanced, 1)
        assert.ok(c.bodies > 0)
    } finally { await c.h.close() }
})

test("CP-096 negative: a lifecycle invalidation between acceptance and installation leaves nothing to advance", async () => {
    const h = await fixture()
    try {
        await h.prepare("msg_i_warm"); await h.complete("msg_i_warm", 10100)
        await h.prepare("msg_i_warm2"); await h.complete("msg_i_warm2", 10200)
        // The fixture's `applied` callback runs inside acceptance, after the proof was held and before installation.
        const appliedCalls = h.runtime.appliedCalls as any, original = appliedCalls.applied
        appliedCalls.applied = (...args: unknown[]) => { h.services.invalidateSelection(h.sid); return original.apply(appliedCalls, args) }
        let own: Awaited<ReturnType<typeof executeOnce>>
        try { own = await executeOnce(h) } finally { appliedCalls.applied = original }
        assert.equal(own.advanced, 0)
        assert.deepEqual(own.declined, ["no warm proof"])
        let step!: Awaited<ReturnType<Fixture["prepare"]>>
        assert.ok(await selectionReads(h, async () => { step = await h.prepare("msg_i_after") }) > 0, "the selection derives")
        await reference(h, step.f)
    } finally { await h.close() }
})

test("CP-096 negative: a restart between the application and the next preparation derives in the new process", async () => {
    let h = await fixture()
    try {
        await h.prepare("msg_r_warm"); await h.complete("msg_r_warm", 10100)
        await h.prepare("msg_r_warm2"); await h.complete("msg_r_warm2", 10200)
        const own = await executeOnce(h)
        assert.equal(own.advanced, 1, "calibration: the advance happened before the restart")
        const snapshot = h.core.drive.snapshot()
        await h.close()
        h = await createA3Fixture({ carrier: "allow", snapshot, change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
        let step!: Awaited<ReturnType<Fixture["prepare"]>>
        const bodies = await selectionReads(h, async () => { step = await h.prepare("msg_r_after") })
        assert.ok(bodies > 0, "a new process has no warm proof: the selection derives")
        await reference(h, step.f)
    } finally { await h.close() }
})

test("CP-096: two applications before the next preparation chain; the next selection is warm and equal to a full derive", async () => {
    const h = await fixture()
    try {
        await h.prepare("msg_t_warm"); await h.complete("msg_t_warm", 10100)
        await h.prepare("msg_t_warm2"); await h.complete("msg_t_warm2", 10200)
        // Both applications run inside one request (one preparation): stage, execute, stage, execute in one row.
        const row = "msg_t_double", running = (id: string) => ({ type: "tool", id, name: "execute-management",
            state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } })
        const first = { topic: "primary evidence", content: { startId: "msg0001", endId: "msg0001", summary: SUMMARY } }
        const second = { topic: "secondary evidence", content: { startId: "msg0002", endId: "msg0002", summary: SUMMARY } }
        await h.prepare(row)
        h.append({ id: row, type: "assistant", agent: "build", model, content: [tool("call_t_s1", "staged", "compress", first), running("call_t_x1"),
            tool("call_t_s2", "staged", "compress", second), running("call_t_x2")] })
        const advancedEach: number[] = []
        for (const [args, stage, exec] of [[first, "call_t_s1", "call_t_x1"], [second, "call_t_s2", "call_t_x2"]] as const) {
            openPhase(h)
            const staged = String(await createCompressTool(h.toolContext).execute(args, h.invocation(row, stage)))
            assert.equal(h.state().stagedOps.length, 1, staged)
            const from = h.logs.length
            assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation(row, exec))), /^Executed: 1 op/)
            h.state().contextAwareness.managementPhaseActive = false
            const own = ownLogs(h, from)
            assert.deepEqual(own.declined, [])
            advancedEach.push(own.advanced)
        }
        assert.deepEqual(advancedEach, [1, 1], "the second application advanced from the first's advanced proof")
        await h.complete(row, 10400, [tool("call_t_s1", "staged", "compress", first), executed("call_t_x1"),
            tool("call_t_s2", "staged", "compress", second), executed("call_t_x2")])
        let step!: Awaited<ReturnType<Fixture["prepare"]>>
        const bodies = await selectionReads(h, async () => { step = await h.prepare("msg_t_after") })
        assert.equal(bodies, 0)
        await reference(h, step.f)
    } finally { await h.close() }
})

test("CP-096: the floor's own withholding commit right after an advanced application keeps the chain warm (D3 P1)", async () => {
    const h = await fixture()
    try {
        await h.prepare("msg_f_warm"); await h.complete("msg_f_warm", 10100)
        await h.prepare("msg_f_warm2"); await h.complete("msg_f_warm2", 10200)
        assert.equal((await executeOnce(h)).advanced, 1)
        await h.complete("msg_f_large", undefined, [tool("call_recovery", "recoverable output ".repeat(40000))])
        h.window(40000)
        let before!: Awaited<ReturnType<Fixture["prepare"]>>
        const first = await selectionReads(h, async () => { before = await h.prepare("msg_f_floor", 0, { finish: false }) })
        assert.equal(first, 0, "the floor request's own preparation is the post-execute one: warm")
        assert.equal(before.projection.overTrigger, true)
        const seen = new Set((await h.context.view(h.sid, { presented: false })).records.map((entry: any) => entry.id))
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const born = (await h.context.view(h.sid, { presented: false })).records.filter((entry: any) => !seen.has(entry.id))
        assert.ok(born.length >= 1 && born.every((entry: any) => entry.meta?.kind === "withholding"),
            `the floor committed withholding only: ${JSON.stringify(born.map((entry: any) => [entry.meta?.kind, entry.record?.target]))}`)
        let after!: Awaited<ReturnType<Fixture["prepare"]>>
        const second = await selectionReads(h, async () => { after = await h.prepare("msg_f_floor", 0, { promote: false, finish: false }) })
        assert.equal(second, 0, "the floor's withholding-only commit advanced the advanced proof")
        await reference(h, after.f)
    } finally { await h.close() }
})

test("CP-096 negative: the floor's tier-zero queue application is not ICM's deliberate application and derives", async () => {
    const h = await fixture()
    try {
        await h.prepare("msg_q_warm"); await h.complete("msg_q_warm", 10100)
        openPhase(h)
        await h.stage(SUMMARY)
        await h.complete("msg_q_large", undefined, [tool("call_recovery", "recoverable output ".repeat(40000))])
        h.window(40000)
        const before = await h.prepare("msg_q_floor", 0, { finish: false })
        const from = h.logs.length
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const bodies = await selectionReads(h, () => h.prepare("msg_q_floor", 0, { promote: false, finish: false }))
        assert.ok(h.logs.some((log) => log.message === "Overflow queue-execution applied"), "calibration: tier zero applied the queue")
        assert.equal(ownLogs(h, from).advanced, 0, "no own-application advance")
        assert.ok(bodies > 0, "a queue application re-derives from full history")
    } finally { await h.close() }
})

// --- Whole-session equivalence: one script, run with and without the advance, compared byte for byte. ---

const short = (call: string) => call.replace(/^call_/, "").slice(0, 6)
const filler = (n: number, seed: string) => (seed + " ").repeat(Math.ceil(n / (seed.length + 1))).slice(0, n)

type Op = { name: "compress" | "prune" | "extract-distill"; args: (ref: (id: string) => string) => object }
const SCRIPT: Op[] = [
    { name: "compress", args: (ref) => ({ topic: "early reads", content: { startId: ref("msg_e_u0"), endId: ref("msg_e_a1"), summary: filler(3000, "Early reads established the layout") } }) },
    { name: "prune", args: (ref) => ({ ids: [`${ref("msg_e_a3")}-${short("call_rd3xyz")}`] }) },
    { name: "extract-distill", args: (ref) => ({ targets: [{ id: `${ref("msg_e_a4")}-${short("call_rd4xyz")}`, distillation: "File 4 holds the parser; lines 10-40 matter." }] }) },
    { name: "compress", args: (ref) => ({ topic: "middle reads", content: { startId: ref("msg_e_u5"), endId: ref("msg_e_a6"), summary: filler(2500, "Middle reads found the defect") } }) },
    { name: "prune", args: () => ({ ids: ["b1"] }) },
]

async function scripted() {
    const h = await fixture()
    const rows: string[] = []
    for (let i = 0; i < 8; i++) {
        h.append({ id: `msg_e_u${i}`, type: "user", text: filler(200, `User request ${i}`) })
        await h.complete(`msg_e_a${i}`, 10100 + i, [{ type: "text", text: `Reading file ${i}.` }, tool(`call_rd${i}xyz`, filler(6000, `line ${i} content`), "read", { path: `src/f${i}.ts` })])
        rows.push(`msg_e_u${i}`, `msg_e_a${i}`)
    }
    const trace: Array<{ k: string; request: string; bodies: number }> = []
    let last!: Awaited<ReturnType<Fixture["prepare"]>>
    const measure = async (k: string) => {
        const bodies = await selectionReads(h, async () => { last = await h.prepare(k) })
        trace.push({ k, request: JSON.stringify({ system: last.event.system, messages: last.request.messages }), bodies })
        return last
    }
    let advanced = 0, declined: string[] = []
    await measure("msg_e_start"); await h.complete("msg_e_start", 10200)
    for (const [index, op] of SCRIPT.entries()) {
        const row = `msg_e_m${index}`, stageCall = `call_e_s${index}`, execCall = `call_e_x${index}`
        await h.prepare(row)
        const rowsNow = (await h.context.view(h.sid, { presented: false })).rows
        const ref = (id: string) => { const meta = rowsNow.find((item: any) => item.id === id); if (meta?.ordinal === undefined) throw new Error(`no ordinal for ${id}`)
            return formatMessageRef(meta.ordinal) }
        const args = op.args(ref)
        h.append({ id: row, type: "assistant", agent: "build", model,
            content: [tool(stageCall, "staged", op.name, args),
                { type: "tool", id: execCall, name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }] })
        openPhase(h)
        const make = op.name === "compress" ? createCompressTool : op.name === "prune" ? createPruneTool : createDistillTool
        const staged = String(await make(h.toolContext).execute(args as any, h.invocation(row, stageCall)))
        assert.equal(h.state().stagedOps.length, 1, `${op.name} staged: ${staged}`)
        const from = h.logs.length
        const result = String(await createExecuteTool(h.toolContext).execute({}, h.invocation(row, execCall)))
        assert.match(result, /^Executed: 1 op/, `${op.name}: ${result}`)
        h.state().contextAwareness.managementPhaseActive = false
        const own = ownLogs(h, from); advanced += own.advanced; declined = [...declined, ...own.declined]
        await h.complete(row, 10300 + index, [tool(stageCall, "staged", op.name, args), executed(execCall)])
        await measure(`msg_e_after${index}`); await h.complete(`msg_e_after${index}`, 10400 + index)
        await measure(`msg_e_next${index}`); await h.complete(`msg_e_next${index}`, 10500 + index)
    }
    const view = await h.context.view(h.sid, { presented: false })
    const records = view.records.map((entry: any) => canonical(JSON.stringify([entry.kind, (entry.meta as any)?.kind ?? null, entry.createdSeq, entry.retired?.rev ?? null,
        (entry.record as any)?.field ?? null, (entry.record as any)?.target ?? null, (entry.record as any)?.value ?? null])))
    // The final selection against a full re-derivation (only at the end: the reference drops the proof).
    if (!ownApplicationAdvanceOff()) await reference(h, last.f)
    await h.close()
    return { trace, advanced, declined, records }
}
let advanceOff = false
const ownApplicationAdvanceOff = () => advanceOff
const withoutAdvance = async <T>(run: () => Promise<T>) => {
    setOwnApplicationAdvanceForTests(false); advanceOff = true
    try { return await run() } finally { setOwnApplicationAdvanceForTests(true); advanceOff = false }
}

test("CP-096 equivalence: a five-application script (compress, prune, extract-distill, compress, prune bN) is byte-identical with and without the advance", async () => {
    const on = await scripted()
    const off = await withoutAdvance(scripted)
    assert.equal(on.advanced, SCRIPT.length, `every application advanced (declined: ${on.declined})`)
    assert.equal(off.advanced, 0)
    assert.equal(on.trace.length, off.trace.length)
    for (const [index, entry] of on.trace.entries()) {
        const other = off.trace[index]
        assert.equal(entry.k, other.k)
        assert.equal(firstDifference(entry.request, other.request), undefined, `${entry.k}: byte-identical prepared request`)
    }
    const after = (trace: typeof on.trace) => trace.filter((entry) => entry.k.startsWith("msg_e_after")).map((entry) => entry.bodies)
    assert.deepEqual(after(on.trace), SCRIPT.map(() => 0), "every post-application selection stayed warm")
    assert.ok(after(off.trace).every((bodies) => bodies > 0), "calibration: without the advance each post-application selection derives")
    assert.deepEqual(on.records, off.records, "the same live records")
})

// --- Unit: the decline predicate, each guard isolated against a qualifying control. ---

const proof = { presentation: 10, revision: 12 }
const slot = { latestViewRevision: 12, policy: { renderSuppressedBlockIds: new Set<number>() } }
const record = (id: string, createdSeq: number, kind: string, retired?: number) =>
    ({ id, createdSeq, meta: { kind }, ...(retired === undefined ? {} : { retired: { rev: retired } }) })
const transition = (over: Partial<OwnApplicationTransition> = {}): OwnApplicationTransition => ({
    view: { revision: 11, records: [record("old_omit", 4, "compress"), record("old_ap", 6, "applied-call", 9), record("old_wh", 8, "withholding")] },
    base: 11, revision: 12, normalized: false, retire: [], closure: [], suppressed: new Set(), ...over })

test("CP-096 unit: a qualifying transition advances", () => {
    assert.equal(ownApplicationDecline(proof, slot, transition()), undefined)
    assert.equal(ownApplicationDecline(proof, slot, transition({ retire: ["old_omit"], closure: ["old_omit", "old_ap", "old_wh"] })), undefined,
        "closure retirements the batch named, or of records the selection does not read")
})

test("CP-096 unit: every unproved transition declines with its own reason", () => {
    const cases: Array<[string, Parameters<typeof ownApplicationDecline>]> = [
        ["no warm proof", [undefined, slot, transition()]],
        ["no warm proof", [proof, undefined, transition()]],
        ["another application", [{ ...proof, revision: 13 }, slot, transition()]],
        ["normalized", [proof, slot, transition({ normalized: true })]],
        ["base", [proof, slot, transition({ base: 10 })]],
        ["overtaken", [proof, { ...slot, latestViewRevision: 13 }, transition()]],
        ["unobserved record change", [proof, slot, transition({ view: { revision: 11, records: [record("late", 11, "compress")] } })]],
        ["unobserved record change", [proof, slot, transition({ view: { revision: 11, records: [record("late_retire", 4, "compress", 11)] } })]],
        ["closure", [proof, slot, transition({ closure: ["old_omit"] })]],
        ["closure", [proof, slot, transition({ closure: ["absent"] })]],
        ["unvalued", [proof, slot, transition({ suppressed: undefined })]],
        ["suppression", [proof, slot, transition({ suppressed: new Set([3]) })]],
        ["suppression", [proof, { ...slot, policy: { renderSuppressedBlockIds: new Set([2]) } }, transition()]],
        ["suppression", [proof, { ...slot, policy: null }, transition()]],
    ]
    for (const [reason, args] of cases) assert.equal(ownApplicationDecline(...args), reason, JSON.stringify(args[2] ?? null).slice(0, 160))
})

test("CP-096 unit: a record exactly at the proved revision is observed, one past it is not", () => {
    assert.equal(ownApplicationDecline(proof, slot, transition({ view: { revision: 11, records: [record("edge", 10, "compress", 10)] } })), undefined)
    assert.equal(ownApplicationDecline(proof, slot, transition({ view: { revision: 11, records: [record("edge", 11, "compress")] } })), "unobserved record change")
})
