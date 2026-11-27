/**
 * CP-ctx-096: after ICM's own deliberate application (execute-management) is accepted and installed, the next
 * preparation's restore selection skips the record branch of its derive (the full-history rebuild) instead of
 * re-deriving everything. The proof moves from the revision Core accepted, only for an additive application: every
 * record change since the proof is that batch's own, Core did not normalize it, it retires or supersedes nothing the
 * selection reads, and block suppression is empty before and after. That first preparation still runs the derive's
 * records-current arm (saved state, population, reading and currency); the ones after it are quiet. Everything else
 * derives in full, as before. The selection each consumer actually took is compared with the one the same preparation
 * took without the advance, and the whole-session script is compared byte for byte with and without it.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { ownApplicationDecline, setOwnApplicationAdvanceForTests, setRestoreSelectionObserverForTests,
    type OwnApplicationTransition } from "../lib/host/v2/cold-selection"
import { runNativeSweep } from "../lib/host/v2/sweep"
import type { AppliedCallSelection } from "../lib/host/v2/applied-call-policy"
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

type Path = "quiet" | "records-current" | "full"
type Taken = { kind: string; count: number; batch: string; suppressed: number[] }
const PROBE = "Reference text for the counter. ".repeat(50)
const taken = (value: AppliedCallSelection): Taken =>
    ({ kind: value.counter.kind, count: value.counter.count(PROBE), batch: JSON.stringify(value.counter.countBatch([PROBE, "b"])), suppressed: [...value.suppressed].sort() })
/** What the restore selection did during `run`, from its own test observer: the path each preparation took (quiet;
 * the derive's records-current arm, which skips the record branch; or the full derive), the selection each consumer
 * actually took (before the render and accounting that follow it), and the history reads made inside the selection. */
async function observeSelection(h: Fixture, run: () => Promise<unknown>) {
    const paths: Path[] = [], selected: Taken[] = []
    let history = 0
    const original = h.services.prepareRestoreSelection
    h.services.prepareRestoreSelection = async (...args: Parameters<typeof original>) => {
        const start = historyReads(h)
        try { return await original(...args) } finally { history += historyReads(h) - start }
    }
    setRestoreSelectionObserverForTests({ path: (_id, _facts, path) => paths.push(path), selected: (_id, _facts, value) => selected.push(taken(value)) })
    try { await run() } finally { h.services.prepareRestoreSelection = original; setRestoreSelectionObserverForTests(undefined) }
    return { paths, selected, history }
}
/** Core's carrier IDs embed a per-run UUID. Records compare after relabelling each UUID by its first appearance in
 * one mapping over the whole record list, so a UUID that changes identity within a run still differs. */
const canonical = (text: string, seen = new Map<string, string>()) =>
    text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (uuid) => {
        if (!seen.has(uuid)) seen.set(uuid, `uuid${seen.size}`)
        return seen.get(uuid)!
    })
/** The first difference between two serialized requests, with a short window, so a failure stays readable. */
const firstDifference = (a: string, b: string) => {
    let at = 0
    while (at < a.length && at < b.length && a[at] === b[at]) at++
    return at === a.length && at === b.length ? undefined : { at, a: a.slice(Math.max(0, at - 120), at + 160), b: b.slice(Math.max(0, at - 120), at + 160) }
}

/** A final cross-check after the measured step: the selection now published, against a full re-derivation of the same
 * facts. The equivalence oracle proper is the on/off comparison of the selection each consumer took (`observeSelection`);
 * this one runs after the render, so it is a backstop, not the oracle. */
async function reference(h: Fixture, facts: Facts) {
    const fastFacts = { ...facts }
    await h.services.prepareRestoreSelection(fastFacts)
    const fast = taken(h.services.select(h.sid, { kind: "preparation", facts: fastFacts }))
    h.services.invalidateSelection(h.sid)
    const fullFacts = { ...facts }
    const seen = await observeSelection(h, () => h.services.prepareRestoreSelection(fullFacts))
    assert.deepEqual(seen.paths, ["full"], "calibration: the reference derives in full")
    assert.deepEqual(fast, taken(h.services.select(h.sid, { kind: "preparation", facts: fullFacts })))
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
    const seen = await observeSelection(h, async () => { step = await h.prepare("msg_w_after") })
    return { h, own, seen, step }
}
const FULL: Path[] = ["full"], RECORDS_CURRENT: Path[] = ["records-current"], QUIET: Path[] = ["quiet"]

test("CP-096: execute's installation keeps the records proved; the next preparation skips the record branch, the one after is quiet", async () => {
    const c = await applied()
    try {
        assert.equal(c.own.advanced, 1, `advanced at installation (declined: ${c.own.declined})`)
        assert.deepEqual(c.seen.paths, RECORDS_CURRENT, "the first preparation runs only the derive's records-current arm")
        assert.equal(c.seen.history, 0, "and reads no history")
        await c.h.complete("msg_w_after", 10400)
        const next = await observeSelection(c.h, () => c.h.prepare("msg_w_next"))
        assert.deepEqual(next.paths, QUIET, "the plain proof it leaves is quiet")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 calibration: without the advance the same preparation derives in full, takes the same selection and sends the same bytes", async () => {
    const on = await applied()
    let onRequest: string, onTaken: Taken[]
    try { onRequest = JSON.stringify(on.step.request); onTaken = on.seen.selected } finally { await on.h.close() }
    setOwnApplicationAdvanceForTests(false)
    let off: Awaited<ReturnType<typeof applied>>
    try { off = await applied() } finally { setOwnApplicationAdvanceForTests(true) }
    try {
        assert.equal(off.own.advanced, 0)
        assert.deepEqual(off.seen.paths, FULL, "calibration: the pre-CP path derives in full after an application")
        assert.ok(off.seen.history > 0)
        assert.ok(onTaken.length > 0, "the post-execute preparation's consumer took a selection")
        assert.deepEqual(onTaken, off.seen.selected, "the selection the consumer took, with and without the advance")
        assert.equal(firstDifference(canonical(JSON.stringify(off.step.request)), canonical(onRequest)), undefined, "byte-identical prepared request (per-run carrier UUIDs relabelled)")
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
        assert.deepEqual(c.seen.paths, FULL, "the unobserved record after the advance re-derives in full")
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
        assert.deepEqual(c.seen.paths, RECORDS_CURRENT, "an observed applied-call-only write keeps the proved records current")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 negative: a record change between the proof and the execute read declines the advance", async () => {
    const c = await applied(undefined, async (h) => { await foreignCreate(h) })
    try {
        assert.equal(c.own.advanced, 0)
        assert.deepEqual(c.own.declined, ["unobserved record change"])
        assert.deepEqual(c.seen.paths, FULL, "the selection derives in full")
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
        assert.deepEqual(c.seen.paths, RECORDS_CURRENT)
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 race: a foreign record committed after the preparation's accounting refresh, before its selection, derives in full", async () => {
    const h = await fixture()
    try {
        await h.prepare("msg_x_warm"); await h.complete("msg_x_warm", 10100)
        await h.prepare("msg_x_warm2"); await h.complete("msg_x_warm2", 10200)
        assert.equal((await executeOnce(h)).advanced, 1)
        // The owner refreshes accounting first, then asks for the restore selection: the record lands in between, so the
        // accounting gate still matches the advanced proof and only the derive's own revision binding can catch it.
        const original = h.services.prepareRestoreSelection
        let injected = 0
        h.services.prepareRestoreSelection = async (...args: Parameters<typeof original>) => {
            if (!injected++) await foreignCreate(h)
            return original(...args)
        }
        let seen: Awaited<ReturnType<typeof observeSelection>>
        try { seen = await observeSelection(h, () => h.prepare("msg_x_after", 0, { finish: false })) } finally { h.services.prepareRestoreSelection = original }
        assert.ok(injected > 0, "calibration: the record landed inside the preparation")
        assert.deepEqual(seen.paths, FULL, "the records-current arm sees Core's revision moved and derives in full")
    } finally { await h.close() }
})

test("CP-096 limit: a state-only commit ICM does not observe, after the installation, costs the advance but not correctness", async () => {
    const c = await applied(async (h) => {
        const view = await h.context.view(h.sid, { presented: false })
        const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], state: view.state } as any)
        assert.ok(result.ok, JSON.stringify(result))
    })
    try {
        assert.equal(c.own.advanced, 1, "calibration: the advance happened at installation")
        assert.deepEqual(c.seen.paths, FULL, "the accounting refresh moves the record revision past the advanced proof, so the selection derives in full")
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
        assert.deepEqual(c.seen.paths, FULL, "the lifecycle event re-derives in full")
        await reference(c.h, c.step.f)
    } finally { await c.h.close() }
})

test("CP-096 negative: a lifecycle invalidation after the advance is not undone", async () => {
    const c = await applied(async (h) => { h.services.invalidateSelection(h.sid) })
    try {
        assert.equal(c.own.advanced, 1)
        assert.deepEqual(c.seen.paths, FULL)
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
        assert.deepEqual((await observeSelection(h, async () => { step = await h.prepare("msg_i_after") })).paths, FULL, "the selection derives in full")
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
        const seen = await observeSelection(h, async () => { step = await h.prepare("msg_r_after") })
        assert.deepEqual(seen.paths, FULL, "a new process has no warm proof: the selection derives in full")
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
        const seen = await observeSelection(h, async () => { step = await h.prepare("msg_t_after") })
        assert.deepEqual(seen.paths, RECORDS_CURRENT)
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
        const first = await observeSelection(h, async () => { before = await h.prepare("msg_f_floor", 0, { finish: false }) })
        assert.deepEqual(first.paths, RECORDS_CURRENT, "the floor request's own preparation is the post-execute one: records proved")
        assert.equal(before.projection.overTrigger, true)
        const seen = new Set((await h.context.view(h.sid, { presented: false })).records.map((entry: any) => entry.id))
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const born = (await h.context.view(h.sid, { presented: false })).records.filter((entry: any) => !seen.has(entry.id))
        assert.ok(born.length >= 1 && born.every((entry: any) => entry.meta?.kind === "withholding"),
            `the floor committed withholding only: ${JSON.stringify(born.map((entry: any) => [entry.meta?.kind, entry.record?.target]))}`)
        let after!: Awaited<ReturnType<Fixture["prepare"]>>
        const second = await observeSelection(h, async () => { after = await h.prepare("msg_f_floor", 0, { promote: false, finish: false }) })
        assert.deepEqual(second.paths, QUIET, "the floor's withholding-only commit advanced the proof that preparation left")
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
        const seen = await observeSelection(h, () => h.prepare("msg_q_floor", 0, { promote: false, finish: false }))
        assert.ok(h.logs.some((log) => log.message === "Overflow queue-execution applied"), "calibration: tier zero applied the queue")
        assert.equal(ownLogs(h, from).advanced, 0, "no own-application advance")
        assert.deepEqual(seen.paths, FULL, "a queue application re-derives in full")
    } finally { await h.close() }
})

// --- Whole-session equivalence: one script, run with and without the advance, compared byte for byte. ---

const short = (call: string) => call.replace(/^call_/, "").slice(0, 6)
const filler = (n: number, seed: string) => (seed + " ").repeat(Math.ceil(n / (seed.length + 1))).slice(0, n)

type Op = { name: "compress" | "prune" | "extract-distill"; args: (ref: (id: string) => string) => object; expect: string }
// Each application with its expected outcome at installation: "advanced", or the decline reason. Op 5 compresses a range
// that contains block b2's range, so its omission supersedes b2's (an ordinary supersession: the record graph changes
// beyond an addition, and the next preparation derives in full).
const SCRIPT: Op[] = [
    { name: "compress", expect: "advanced", args: (ref) => ({ topic: "early reads", content: { startId: ref("msg_e_u0"), endId: ref("msg_e_a1"), summary: filler(3000, "Early reads established the layout") } }) },
    { name: "prune", expect: "advanced", args: (ref) => ({ ids: [`${ref("msg_e_a3")}-${short("call_rd3xyz")}`] }) },
    { name: "extract-distill", expect: "advanced", args: (ref) => ({ targets: [{ id: `${ref("msg_e_a4")}-${short("call_rd4xyz")}`, distillation: "File 4 holds the parser; lines 10-40 matter." }] }) },
    { name: "compress", expect: "advanced", args: (ref) => ({ topic: "middle reads", content: { startId: ref("msg_e_u5"), endId: ref("msg_e_a6"), summary: filler(2500, "Middle reads found the defect") } }) },
    { name: "compress", expect: "supersession", args: (ref) => ({ topic: "middle and late reads", content: { startId: ref("msg_e_u5"), endId: ref("msg_e_a7"), summary: `${filler(2800, "Middle and late reads found and bounded the defect")}\nThe earlier middle-reads summary: (b2)` } }) },
    { name: "prune", expect: "advanced", args: () => ({ ids: ["b1"] }) },
]

/** The script, with staging and execution in separate responses (as CP-ctx-093 requires natively): each op is staged in
 * one row, then executed from the next row, so the execute's own batch carries CP-ctx-090's pair. Every preparation is
 * observed: its prepared request bytes, the restore selection's path and the selection its consumer took. */
async function scripted() {
    const h = await fixture()
    for (let i = 0; i < 8; i++) {
        h.append({ id: `msg_e_u${i}`, type: "user", text: filler(200, `User request ${i}`) })
        await h.complete(`msg_e_a${i}`, 10100 + i, [{ type: "text", text: `Reading file ${i}.` }, tool(`call_rd${i}xyz`, filler(6000, `line ${i} content`), "read", { path: `src/f${i}.ts` })])
    }
    const trace: Array<{ k: string; request: string; paths: Path[]; selected: Taken[] }> = []
    let last!: Awaited<ReturnType<Fixture["prepare"]>>
    // One UUID mapping for the whole run: a carrier's per-run UUID must keep one identity across every request.
    const uuids = new Map<string, string>()
    const measure = async (k: string) => {
        const seen = await observeSelection(h, async () => { last = await h.prepare(k) })
        trace.push({ k, request: canonical(JSON.stringify({ system: last.event.system, messages: last.request.messages }), uuids), paths: seen.paths, selected: seen.selected })
        return last
    }
    const outcomes: string[] = []
    await measure("msg_e_start"); await h.complete("msg_e_start", 10200)
    for (const [index, op] of SCRIPT.entries()) {
        const stageRow = `msg_e_s${index}`, execRow = `msg_e_m${index}`, stageCall = `call_e_s${index}`, execCall = `call_e_x${index}`
        await measure(stageRow)
        const rowsNow = (await h.context.view(h.sid, { presented: false })).rows
        const ref = (id: string) => { const meta = rowsNow.find((item: any) => item.id === id); if (meta?.ordinal === undefined) throw new Error(`no ordinal for ${id}`)
            return formatMessageRef(meta.ordinal) }
        const args = op.args(ref)
        h.append({ id: stageRow, type: "assistant", agent: "build", model, content: [tool(stageCall, "staged", op.name, args)] })
        openPhase(h)
        const make = op.name === "compress" ? createCompressTool : op.name === "prune" ? createPruneTool : createDistillTool
        const staged = String(await make(h.toolContext).execute(args as any, h.invocation(stageRow, stageCall)))
        assert.equal(h.state().stagedOps.length, 1, `${op.name} staged: ${staged}`)
        await h.complete(stageRow, 10300 + index, [tool(stageCall, "staged", op.name, args)])
        await measure(execRow)
        h.append({ id: execRow, type: "assistant", agent: "build", model,
            content: [{ type: "tool", id: execCall, name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }] })
        const from = h.logs.length
        const result = String(await createExecuteTool(h.toolContext).execute({}, h.invocation(execRow, execCall)))
        assert.match(result, /^Executed: 1 op/, `${op.name}: ${result}`)
        h.state().contextAwareness.managementPhaseActive = false
        const own = ownLogs(h, from)
        outcomes.push(own.advanced ? "advanced" : own.declined.join(",") || "none")
        await h.complete(execRow, 10350 + index, [executed(execCall)])
        await measure(`msg_e_after${index}`); await h.complete(`msg_e_after${index}`, 10400 + index)
        await measure(`msg_e_next${index}`); await h.complete(`msg_e_next${index}`, 10500 + index)
    }
    const view = await h.context.view(h.sid, { presented: false, bodies: true })
    // Every field of every record, with one UUID mapping over the whole list.
    const records = canonical(JSON.stringify(view.records), uuids)
    const pairs = view.records.filter((entry: any) => !entry.retired && !entry.masked && entry.meta?.kind === "applied-call" && entry.record?.field === "tool.output").length
    // The final selection against a full re-derivation (only at the end: the reference drops the proof).
    if (!ownApplicationAdvanceOff()) await reference(h, last.f)
    await h.close()
    return { trace, outcomes, records, pairs }
}
let advanceOff = false
const ownApplicationAdvanceOff = () => advanceOff
const withoutAdvance = async <T>(run: () => Promise<T>) => {
    setOwnApplicationAdvanceForTests(false); advanceOff = true
    try { return await run() } finally { setOwnApplicationAdvanceForTests(true); advanceOff = false }
}

test("CP-096 equivalence: a six-application split-row script takes the same selections and sends the same bytes with and without the advance", async () => {
    const on = await scripted()
    const off = await withoutAdvance(scripted)
    assert.deepEqual(on.outcomes, SCRIPT.map((op) => op.expect), "each application's outcome at installation")
    assert.deepEqual(off.outcomes, SCRIPT.map(() => "none"))
    assert.ok(on.pairs > 0, "calibration: the execute batches carried CP-ctx-090's applied-call result notes")
    assert.equal(on.trace.length, off.trace.length)
    for (const [index, entry] of on.trace.entries()) {
        const other = off.trace[index]
        assert.equal(entry.k, other.k)
        assert.equal(firstDifference(entry.request, other.request), undefined, `${entry.k}: byte-identical prepared request`)
        assert.ok(entry.selected.length > 0, `${entry.k}: its consumer took a selection`)
        assert.deepEqual(entry.selected, other.selected, `${entry.k}: the same selection taken, with and without the advance`)
    }
    const at = (trace: typeof on.trace, prefix: string) => trace.filter((entry) => entry.k.startsWith(prefix)).map((entry) => entry.paths)
    assert.deepEqual(at(on.trace, "msg_e_after"), SCRIPT.map((op) => op.expect === "advanced" ? RECORDS_CURRENT : FULL),
        "an advanced application's next preparation skips only the record branch; a declined one derives in full")
    assert.deepEqual(at(off.trace, "msg_e_after"), SCRIPT.map(() => FULL), "calibration: without the advance each derives in full")
    assert.deepEqual(at(on.trace, "msg_e_next"), SCRIPT.map(() => QUIET), "and the preparation after it is quiet in both")
    assert.deepEqual(at(off.trace, "msg_e_next"), SCRIPT.map(() => QUIET))
    assert.equal(on.records, off.records, "the same records, every field")
})

test("CP-096 instrument: the record comparison separates a changed identity from a consistent relabelling", () => {
    const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222", c = "33333333-3333-4333-8333-333333333333"
    const list = (x: string, y: string) => JSON.stringify([{ id: x, supersedes: [] }, { id: y, supersedes: [x] }])
    assert.equal(canonical(list(a, b)), canonical(list(c, a)), "the same structure under other per-run UUIDs compares equal")
    assert.notEqual(canonical(list(a, b)), canonical(JSON.stringify([{ id: a, supersedes: [] }, { id: b, supersedes: [b] }])), "an edge to another record differs")
    assert.notEqual(canonical(list(a, b)), canonical(JSON.stringify([{ id: a, supersedes: [] }, { id: a, supersedes: [a] }])), "two records collapsing to one identity differs")
})

test("CP-096: the operator's sweep is declined (its installer is not the explicit one), and the next preparation derives in full", async () => {
    const h = await fixture()
    try {
        await h.prepare("msg_s_warm"); await h.complete("msg_s_warm", 10100)
        await h.prepare("msg_s_read")
        await h.complete("msg_s_read", 10200, [tool("call_s_read", filler(8000, "swept read content"), "read", { path: "src/s.ts" })])
        await h.prepare("msg_s_warm2"); await h.complete("msg_s_warm2", 10300)
        const quiet = { forSession: () => quiet, debug() {}, info() {}, warn() {}, error() {} } as any
        const from = h.logs.length, commits = h.commits.length
        const report = await runNativeSweep({ sessionID: h.sid, live: h.state(), args: [], config: h.config, logger: quiet,
            workingDirectory: "C:/repo", bridge: h.services.toolBridge })
        assert.ok(h.commits.length > commits && h.commits.at(-1).author.kind === "operator", `calibration: the sweep applied: ${report}`)
        assert.deepEqual(ownLogs(h, from), { advanced: 0, declined: ["operator"] })
        const seen = await observeSelection(h, () => h.prepare("msg_s_after"))
        assert.deepEqual(seen.paths, FULL)
    } finally { await h.close() }
})

// --- Unit: the decline predicate, each guard isolated against a qualifying control. ---

const proof = { presentation: 10, revision: 12 }
const slot = { latestViewRevision: 12, policy: { renderSuppressedBlockIds: new Set<number>() } }
const record = (id: string, createdSeq: number, kind: string, retired?: number) =>
    ({ id, createdSeq, meta: { kind }, ...(retired === undefined ? {} : { retired: { rev: retired } }) })
// old_ap2 is an applied-call record that supersedes old_ap; masker is a withholding record that (unlike any the floor
// writes) supersedes an ordinary record, the review's constructed masking case.
const masker = { ...record("masker", 8, "withholding"), supersedes: ["old_omit"] }
const transition = (over: Partial<OwnApplicationTransition> = {}): OwnApplicationTransition => ({
    view: { revision: 11, records: [record("old_omit", 4, "compress"), record("old_ap", 6, "applied-call", 9), record("old_wh", 8, "withholding"),
        { ...record("old_ap2", 9, "applied-call"), supersedes: ["old_ap"] }, masker] },
    base: 11, revision: 12, normalized: false, retire: [], closure: [], suppressed: new Set(), ...over })
const created = (id: string, kind: string) => ({ id, meta: { kind } })

test("CP-096 unit: a qualifying (additive) transition advances", () => {
    assert.equal(ownApplicationDecline(proof, slot, transition()), undefined)
    assert.equal(ownApplicationDecline(proof, slot, transition({ retire: ["old_wh"], closure: ["old_wh", "old_ap2"] })), undefined,
        "retiring records the selection never reads, including an applied-call record that masks only another applied-call record")
    assert.equal(ownApplicationDecline(proof, slot, transition({ records: [created("new_ap", "applied-call"), created("new_omit", "compress")],
        supersede: [{ by: "new_ap", ids: ["old_ap2"] }] })), undefined, "an applied-call record superseding an applied-call record")
    assert.equal(ownApplicationDecline(proof, slot, transition({ operator: false })), undefined)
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
        ["operator", [proof, slot, transition({ operator: true })]],
        ["retirement", [proof, slot, transition({ retire: ["old_omit"] })]],
        ["retirement", [proof, slot, transition({ closure: ["old_omit"] })]],
        ["retirement", [proof, slot, transition({ closure: ["absent"] })]],
        ["retirement", [proof, slot, transition({ retire: ["masker"] })]],
        ["supersession", [proof, slot, transition({ records: [created("new_omit", "compress")], supersede: [{ by: "new_omit", ids: ["old_omit"] }] })]],
        ["supersession", [proof, slot, transition({ records: [created("new_ap", "applied-call")], supersede: [{ by: "new_ap", ids: ["old_omit"] }] })]],
        ["supersession", [proof, slot, transition({ records: [], supersede: [{ by: "unknown", ids: ["old_ap"] }] })]],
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
