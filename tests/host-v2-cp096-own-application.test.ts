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
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
/** The UUIDs a run minted: those inside its records' own `id` fields, a typed identity position (ICM mints
 * `icm_<uuid>_<n>`, `icm_applied_<uuid>` and the like with `randomUUID`, which a fixture cannot make deterministic). */
const minted = (records: readonly { id: string }[]) => new Set(records.flatMap((record) => record.id.match(UUID) ?? []))
/** Review r3 #2: relabel only UUIDs this run minted, by first appearance in one mapping per run, wherever they appear (a
 * record's ID, a carrier message ID Core derives from it, or content quoting one). A minted ID that changes identity
 * within a run still differs; every other byte compares exactly, including text shaped like a generated ID whose UUID
 * this run did not mint. Review r4: each label is delimited by NUL, which `JSON.stringify` always escapes, so no
 * literal text in a serialized request or record can equal a label. */
const canonical = (text: string, ids: ReadonlySet<string>, seen = new Map<string, string>()) =>
    text.replace(UUID, (uuid) => {
        if (!ids.has(uuid)) return uuid
        if (!seen.has(uuid)) seen.set(uuid, `\u0000${seen.size}\u0000`)
        return seen.get(uuid)!
    })
/** Review r5: one mapping per arm over its prepared request and then its committed records, so an ID in the request
 * can only take the label of the record it names (a carrier message ID borrowing another record's UUID differs). */
const bound = (request: string, records: string, ids: ReadonlySet<string>) => {
    const seen = new Map<string, string>()
    return { request: canonical(request, ids, seen), records: canonical(records, ids, seen) }
}
const arm = async (h: Fixture, request: unknown) => {
    const view = await h.context.view(h.sid, { presented: false, bodies: true })
    const ids = minted(view.records)
    return { ids, ...bound(JSON.stringify(request), JSON.stringify(view.records), ids) }
}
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
    let onArm: Awaited<ReturnType<typeof arm>>, onTaken: Taken[]
    try { onArm = await arm(on.h, on.step.request); onTaken = on.seen.selected } finally { await on.h.close() }
    setOwnApplicationAdvanceForTests(false)
    let off: Awaited<ReturnType<typeof applied>>
    try { off = await applied() } finally { setOwnApplicationAdvanceForTests(true) }
    try {
        assert.equal(off.own.advanced, 0)
        assert.deepEqual(off.seen.paths, FULL, "calibration: the pre-CP path derives in full after an application")
        assert.ok(off.seen.history > 0)
        assert.ok(onTaken.length > 0, "the post-execute preparation's consumer took a selection")
        assert.deepEqual(onTaken, off.seen.selected, "the selection the consumer took, with and without the advance")
        assert.ok(onArm.ids.size > 0, "calibration: the run minted record IDs")
        const offArm = await arm(off.h, off.step.request)
        assert.equal(firstDifference(offArm.request, onArm.request), undefined,
            "byte-identical prepared request (only each run's minted UUIDs relabelled, bound to its records)")
        assert.equal(offArm.records, onArm.records, "the same committed records, every field, under the same mapping")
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
// Each application with its expected outcome at installation: "advanced", or the decline reason.
// - Op 3 compresses rows holding the outputs ops 1 and 2 replaced: its omission lands on rows existing records land on.
// - Op 5 compresses a range that contains op 4's block: its omission supersedes that block's (an ordinary supersession).
// - Op 6 removes block b1: a block removal targets an existing block.
// Each of these changes the record graph beyond a disjoint addition, and the next preparation derives in full.
const SCRIPT: Op[] = [
    { name: "compress", expect: "advanced", args: (ref) => ({ topic: "early reads", content: { startId: ref("msg_e_u0"), endId: ref("msg_e_a1"), summary: filler(3000, "Early reads established the layout") } }) },
    { name: "prune", expect: "advanced", args: (ref) => ({ ids: [`${ref("msg_e_a3")}-${short("call_rd3xyz")}`] }) },
    { name: "extract-distill", expect: "advanced", args: (ref) => ({ targets: [{ id: `${ref("msg_e_a4")}-${short("call_rd4xyz")}`, distillation: "File 4 holds the parser; lines 10-40 matter." }] }) },
    { name: "compress", expect: "shared rows", args: (ref) => ({ topic: "reads 2 to 4", content: { startId: ref("msg_e_u2"), endId: ref("msg_e_a4"), summary: filler(2200, "Reads two to four located the parser") } }) },
    { name: "compress", expect: "advanced", args: (ref) => ({ topic: "middle reads", content: { startId: ref("msg_e_u5"), endId: ref("msg_e_a6"), summary: filler(2500, "Middle reads found the defect") } }) },
    { name: "compress", expect: "supersession", args: (ref) => ({ topic: "middle and late reads", content: { startId: ref("msg_e_u5"), endId: ref("msg_e_a7"), summary: `${filler(2800, "Middle and late reads found and bounded the defect")}\nThe earlier middle-reads summary: (b3)` } }) },
    { name: "prune", expect: "shared rows", args: () => ({ ids: ["b1"] }) },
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
        trace.push({ k, request: JSON.stringify({ system: last.event.system, messages: last.request.messages }), paths: seen.paths, selected: seen.selected })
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
        // Review r2 #5: a compress's applied-call pair is born in its execute commit (split rows), not in a later write.
        const commit = h.commits.find((item: any) => item.author?.kind === "tool-call" && item.author.callID === execCall)
        assert.ok(commit, `${op.name}: its execute commit`)
        if (op.name === "compress") assert.deepEqual(commit.records.filter((record: any) => record.meta?.kind === "applied-call" &&
            record.target?.callID === stageCall).map((record: any) => record.field).sort(), ["tool.input", "tool.output"], `${op.name}: the pair in the execute commit`)
        await h.complete(execRow, 10350 + index, [executed(execCall)])
        await measure(`msg_e_after${index}`); await h.complete(`msg_e_after${index}`, 10400 + index)
        await measure(`msg_e_next${index}`); await h.complete(`msg_e_next${index}`, 10500 + index)
    }
    const view = await h.context.view(h.sid, { presented: false, bodies: true })
    // One mapping of this run's minted UUIDs over every request, in order, then every field of every record.
    const ids = minted(view.records)
    assert.ok(ids.size > 0, "calibration: the run minted record IDs")
    for (const entry of trace) entry.request = canonical(entry.request, ids, uuids)
    const records = canonical(JSON.stringify(view.records), ids, uuids)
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

test("CP-096 equivalence: a seven-application split-row script takes the same selections and sends the same bytes with and without the advance", async () => {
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

test("CP-096 instrument: the comparison relabels this run's minted IDs consistently and nothing else", () => {
    const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222", c = "33333333-3333-4333-8333-333333333333",
        d = "44444444-4444-4444-8444-444444444444"
    const set = (...uuids: string[]) => new Set(uuids)
    const g = (uuid: string, n = 1) => `icm_${uuid}_${String(n).padStart(16, "0")}`
    const list = (x: string, y: string) => JSON.stringify([{ id: g(x), supersedes: [] }, { id: g(y), supersedes: [g(x)] }])
    assert.deepEqual(minted([{ id: g(a) }, { id: `icm_applied_${b}` }, { id: "cp096_foreign_input" }]), set(a, b), "minted UUIDs come from record IDs only")
    assert.equal(canonical(list(a, b), set(a, b)), canonical(list(c, a), set(c, a)), "the same structure under other minted UUIDs compares equal")
    assert.notEqual(canonical(list(a, b), set(a, b)), canonical(JSON.stringify([{ id: g(a), supersedes: [] }, { id: g(b), supersedes: [g(b)] }]), set(a, b)), "an edge to another record differs")
    assert.notEqual(canonical(list(a, b), set(a, b)), canonical(JSON.stringify([{ id: g(a), supersedes: [] }, { id: g(a), supersedes: [g(a)] }]), set(a)), "two records collapsing to one identity differs")
    // Review r2 #2 and r3 #2: content is compared exactly unless it quotes an ID this run minted.
    const request = (carrierUuid: string, literal: string) => JSON.stringify({ messages: [{ id: `ctx_${g(carrierUuid)}`, text: "[Compressed conversation section]" },
        { id: "msg_user", text: `Look up order ${literal} in the ledger.` }] })
    assert.equal(canonical(request(a, c), set(a)), canonical(request(b, c), set(b)), "a carrier message ID under another minted UUID compares equal")
    assert.notEqual(canonical(request(a, c), set(a)), canonical(request(b, d), set(b)), "a changed UUID in ordinary text differs")
    assert.notEqual(canonical(request(a, c), set(a)), canonical(request(b, a), set(b)), "even when its new value is another run's minted UUID")
    assert.notEqual(canonical(request(a, g(c)), set(a)), canonical(request(b, g(d)), set(b)), "text shaped exactly like a generated ID, not minted by the run, compares exactly")
    assert.equal(canonical(request(a, g(a)), set(a)), canonical(request(b, g(b)), set(b)), "content quoting the run's own minted ID relabels with it")
    assert.notEqual(canonical(request(a, g(a)), set(a, c)), canonical(request(b, g(d)), set(b, d)), "content quoting another minted record differs")
    // Review r4: literal text spelled like a replacement label must not match a relabelled minted ID.
    for (const label of ["uuid0", "\u00000\u0000"])
        assert.notEqual(canonical(request(a, g(a)), set(a)), canonical(request(b, g(label)), set(b)), `a literal spelled ${JSON.stringify(label)} is not a relabelled ID`)
    assert.ok(!JSON.stringify({ text: "\u00000\u0000" }).includes("\u0000"), "calibration: JSON.stringify never emits a raw NUL")
    // Review r5: a request ID must take the label of the record it names, not of any minted record.
    const recs = (carrier: string, applied: string) => JSON.stringify([{ id: g(carrier) }, { id: `icm_applied_${applied}` }])
    const req = (uuid: string) => JSON.stringify({ messages: [{ id: `ctx_${g(uuid)}` }] })
    assert.deepEqual(bound(req(a), recs(a, b), set(a, b)), bound(req(c), recs(c, d), set(c, d)), "a carrier ID bound to its own record compares equal")
    assert.notDeepEqual(bound(req(a), recs(a, b), set(a, b)), bound(req(d), recs(c, d), set(c, d)), "a carrier ID using an applied-call record's UUID differs")
    assert.equal(canonical(req(a), set(a, b)), canonical(req(d), set(c, d)), "calibration: a request-only mapping cannot tell them apart")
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
// Rows m1..m20 at seq 1..20. Existing records, as Core's view entries (kind, targets, body, meta):
//   old_carrier: an exact compression anchored at m5 that directly selected rows 2-4; old_omit its omission of 2-3,
//   so row 4 is the R81b kept row, covered only by the carrier's direct selection;
//   old_prune: a prune of an output in m6; old_ap/old_ap2: an applied-call chain on m8 (old_ap retired);
//   old_wh: a withholding replacement on m9; masker: a withholding replacement that (unlike any the floor writes)
//   supersedes old_prune, the review's constructed masking case; fake_wh: an omission tagged withholding.
const rows = Array.from({ length: 20 }, (_, i) => ({ id: `m${i + 1}`, seq: i + 1 }))
type Entry = OwnApplicationTransition["view"]["records"][number]
const entry = (id: string, createdSeq: number, kind: string, tag: string, body: object, targets: string[], extra: Partial<Entry> = {}): Entry =>
    ({ id, kind, createdSeq, meta: { kind: tag }, record: { id, kind, ...body }, targets, ...extra })
const existing: Entry[] = [
    entry("old_carrier", 4, "carrier", "exact-compress", { anchor: "m5" }, ["m5"], { meta: { kind: "exact-compress", direct: [[2, 4]] } }),
    entry("old_omit", 4, "omit", "exact-compress", { intervals: [{ lo: 2, hi: 3 }] }, ["m2", "m3"]),
    entry("old_prune", 5, "replace", "tool", { target: { messageID: "m6", callID: "c6" } }, ["m6"]),
    entry("old_ap", 6, "replace", "applied-call", { target: { messageID: "m8", callID: "c8" } }, ["m8"], { retired: { rev: 9 } }),
    entry("old_ap2", 9, "replace", "applied-call", { target: { messageID: "m8", callID: "c8" } }, ["m8"], { supersedes: ["old_ap"] }),
    entry("old_wh", 8, "replace", "withholding", { target: { messageID: "m9", callID: "c9" } }, ["m9"]),
    entry("masker", 8, "replace", "withholding", { target: { messageID: "m6", callID: "c6" } }, ["m6"], { supersedes: ["old_prune"] }),
    entry("fake_wh", 7, "omit", "withholding", { intervals: [{ lo: 7, hi: 7 }] }, ["m7"]),
]
const transition = (over: Partial<OwnApplicationTransition> = {}): OwnApplicationTransition => ({
    view: { revision: 11, rows, records: existing }, base: 11, revision: 12, normalized: false,
    records: [], supersede: [], retire: [], closure: [], suppressed: new Set(), ...over })
// New records, as the compiler writes them.
const omit = (id: string, lo: number, hi: number) => ({ id, kind: "omit", intervals: [{ lo, hi }], meta: { kind: "exact-compress" } })
const carrier = (id: string, anchor: string, direct: [number, number][]) => ({ id, kind: "carrier", anchor, meta: { kind: "exact-compress", direct } })
const replace = (id: string, messageID: string, tag = "tool") => ({ id, kind: "replace", target: { messageID, callID: `c_${id}` }, meta: { kind: tag } })
const fresh = [carrier("new_carrier", "m15", [[12, 15]]), omit("new_omit", 12, 14)]

test("CP-096 unit: a qualifying (additive, disjoint) transition advances", () => {
    assert.equal(ownApplicationDecline(proof, slot, transition()), undefined)
    assert.equal(ownApplicationDecline(proof, slot, transition({ records: fresh })), undefined, "a compression of rows no existing record lands on")
    assert.equal(ownApplicationDecline(proof, slot, transition({ records: [replace("new_prune", "m10")] })), undefined, "a prune of an output in an untouched row")
    assert.equal(ownApplicationDecline(proof, slot, transition({ records: [...fresh, replace("new_ap", "m3", "applied-call"), replace("new_wh", "m2", "withholding")] })), undefined,
        "applied-call and withholding replacements may land anywhere: the selection does not read them")
    assert.equal(ownApplicationDecline(proof, slot, transition({ retire: ["old_wh"], closure: ["old_wh", "old_ap2"] })), undefined,
        "retiring records the selection never reads, including an applied-call record that masks only another applied-call record")
    assert.equal(ownApplicationDecline(proof, slot, transition({ records: [replace("new_ap", "m8", "applied-call")],
        supersede: [{ by: "new_ap", ids: ["old_ap2"] }] })), undefined, "an applied-call record superseding an applied-call record")
    assert.equal(ownApplicationDecline(proof, slot, transition({ operator: false })), undefined)
    assert.equal(ownApplicationDecline(proof, slot, transition({ records: [{ ...replace("wh_region", "m19", "withholding"), meta: { kind: "withholding", region: { seq: 19 } } }] })),
        undefined, "control: region metadata on a record the selection never reads")
})

test("CP-096 unit: every unproved transition declines with its own reason", () => {
    const view = (records: Entry[]) => ({ revision: 11, rows, records })
    const cases: Array<[string, Parameters<typeof ownApplicationDecline>]> = [
        ["no warm proof", [undefined, slot, transition()]],
        ["no warm proof", [proof, undefined, transition()]],
        ["another application", [{ ...proof, revision: 13 }, slot, transition()]],
        ["normalized", [proof, slot, transition({ normalized: true })]],
        ["base", [proof, slot, transition({ base: 10 })]],
        ["overtaken", [proof, { ...slot, latestViewRevision: 13 }, transition()]],
        ["unobserved record change", [proof, slot, transition({ view: view([entry("late", 11, "omit", "exact-compress", { intervals: [{ lo: 1, hi: 1 }] }, ["m1"])]) })]],
        ["unobserved record change", [proof, slot, transition({ view: view([entry("late_retire", 4, "omit", "exact-compress", { intervals: [{ lo: 1, hi: 1 }] }, ["m1"], { retired: { rev: 11 } })]) })]],
        ["operator", [proof, slot, transition({ operator: true })]],
        ["retirement", [proof, slot, transition({ retire: ["old_omit"] })]],
        ["retirement", [proof, slot, transition({ closure: ["old_omit"] })]],
        ["retirement", [proof, slot, transition({ closure: ["absent"] })]],
        ["retirement", [proof, slot, transition({ retire: ["masker"] })]],
        ["retirement", [proof, slot, transition({ retire: ["fake_wh"] })]],
        ["supersession", [proof, slot, transition({ records: [omit("nested", 2, 5)], supersede: [{ by: "nested", ids: ["old_omit"] }] })]],
        ["supersession", [proof, slot, transition({ records: [replace("new_ap", "m2", "applied-call")], supersede: [{ by: "new_ap", ids: ["old_omit"] }] })]],
        ["supersession", [proof, slot, transition({ records: [{ ...omit("tagged", 16, 16), meta: { kind: "withholding" } }], supersede: [{ by: "tagged", ids: ["old_wh"] }] })]],
        ["supersession", [proof, slot, transition({ supersede: [{ by: "unknown", ids: ["old_ap"] }] })]],
        // Region records (review r3 #1): their decode re-classifies raw callbacks, so any read one declines.
        ["region records", [proof, slot, transition({ records: fresh, view: view([...existing, entry("old_region", 3, "replace", "region",
            { target: { messageID: "m18", callID: "c18" } }, ["m18"], { meta: { kind: "region", region: { seq: 18 } } })]) })]],
        ["region records", [proof, slot, transition({ records: [{ ...replace("new_region", "m19", "region"), meta: { kind: "region", region: { seq: 19 } } }] })]],
        // Shared rows: the review's R81b case first. A new omission of row 4, which the old carrier kept (its direct
        // selection, not its anchor or its omission, covers it), under a carrier anchored on an untouched row.
        ["shared rows", [proof, slot, transition({ records: [carrier("b", "m17", [[4, 4]]), omit("b_omit", 4, 4)] })]],
        ["shared rows", [proof, slot, transition({ records: [omit("over_prune", 6, 6)] })]],
        ["shared rows", [proof, slot, transition({ records: [replace("same_row", "m6")] })]],
        ["shared rows", [proof, slot, transition({ records: [carrier("anchored_inside", "m3", [[11, 11]])] })]],
        ["shared rows", [proof, slot, transition({ records: [{ id: "hide", kind: "hideCarrier", carrier: "old_carrier", meta: { kind: "block-removal" } }] })]],
        ["shared rows", [proof, slot, transition({ records: [replace("unknown_row", "absent")] })]],
        ["shared rows", [proof, slot, transition({ records: [omit("over_tagged", 7, 7)] })]],
        ["shared rows", [proof, slot, transition({ view: view([...existing, entry("opaque", 3, "omit", "exact-compress", {}, [])]) })]],
        ["unvalued", [proof, slot, transition({ suppressed: undefined })]],
        ["suppression", [proof, slot, transition({ suppressed: new Set([3]) })]],
        ["suppression", [proof, { ...slot, policy: { renderSuppressedBlockIds: new Set([2]) } }, transition()]],
        ["suppression", [proof, { ...slot, policy: null }, transition()]],
    ]
    for (const [reason, args] of cases) assert.equal(ownApplicationDecline(...args), reason, JSON.stringify(args[2] ?? null).slice(0, 200))
})

test("CP-096 unit: a record exactly at the proved revision is observed, one past it is not", () => {
    const at = (createdSeq: number, retired?: number) => transition({ view: { revision: 11, rows,
        records: [entry("edge", createdSeq, "omit", "exact-compress", { intervals: [{ lo: 1, hi: 1 }] }, ["m1"], retired === undefined ? {} : { retired: { rev: retired } })] } })
    assert.equal(ownApplicationDecline(proof, slot, at(10, 10)), undefined)
    assert.equal(ownApplicationDecline(proof, slot, at(11)), "unobserved record change")
})
