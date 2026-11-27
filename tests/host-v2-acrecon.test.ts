/**
 * CP-077/CP-083 applied-call reconciliation under ICM's own concurrent commits (director 2026-11-09, acrecon).
 *
 * A session whose stored applied-call input still holds an earlier form must be brought to the current
 * form once. The background job plans that at the revision it read; ICM's own state-only K-8 commits then
 * move the revision before the plan is used. These tests drive the real assembly on the C0 fake Core.
 *
 * CP-ctx-088: the current compress form leaves out `content.summary` and adds `applied_as`; the earlier
 * form these tests upgrade from is CP-ctx-083's stub, the state of every kept database at that cut.
 *
 * CP-ctx-090: the current compress form is a pair, the call's input `{}` and its result replaced by a note
 * naming the block, written in one commit. Sessions upgrade to it from CP-ctx-083's stub and from
 * CP-ctx-088's trial form (an input record alone in both).
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { appliedSummaryPlaceholder } from "../lib/messages/active-representation"
import { createA3Fixture, model as a3Model, tool as a3Tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { accepted, fixture, importSource } from "./v1-import-lifetime-helpers"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts as coreFacts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { defaultConfig } from "../lib/config"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"

const change = (config: any) => { config.tools.settings.appliedCallPlaceholders = true }
/** CP-ctx-077's form, which no current build writes. */
const OLD_077 = "[Applied as block b1; summary text omitted]"
/** CP-ctx-083's stub: the earlier form CP-ctx-088 supersedes. */
const OLD = appliedSummaryPlaceholder(1)
/** CP-ctx-088's form, as it appears in a serialized record value. */
const C1 = `"applied_as":"b1"`
/** CP-ctx-090's result note for this session's one block (its fixed start). */
const NOTE = "ICM · This call's summary became block b1, after which ICM pruned this call's arguments"
const RACE = "ICM applied-call CAS race"
const FAILED = "ICM applied-call preparation failed; peer work continues"
const SEED_ARGS = { topic: "primary evidence", content: { startId: "msg0001", endId: "msg0001",
    summary: "The primary evidence establishes the needed facts, with their rationale. ".repeat(40) } }

/** A real compress + same-row execute; the reconciler's deferred write lands the current pair. */
async function seeded() {
    const h = await createA3Fixture({ change })
    await h.prepare("msg_ac_warm"); await h.complete("msg_ac_warm", 10100)
    const args = SEED_ARGS
    const running = { type: "tool", id: "call_ac_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }
    await h.prepare("msg_ac_both")
    h.append({ id: "msg_ac_both", type: "assistant", agent: "build", model: a3Model, content: [a3Tool("call_ac_stage", "staged", "compress", args), running] })
    h.state().contextAwareness.managementPhaseActive = true
    await createCompressTool(h.toolContext).execute(args, h.invocation("msg_ac_both", "call_ac_stage"))
    assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_ac_both", "call_ac_exec"))), /^Executed: 1 op/)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete("msg_ac_both", 10200, [a3Tool("call_ac_stage", "staged", "compress", args),
        { ...running, state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] }, time: { created: 900, completed: 901 } }])
    await h.prepare("msg_ac_write"); await h.complete("msg_ac_write", 10300)
    await settle(h)
    return h
}
const live = async (h: A3Fixture): Promise<any[]> => (await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }))
    .records.filter((entry: any) => !entry.retired && !entry.masked && entry.meta?.kind === "applied-call")
const shown = async (h: A3Fixture) => JSON.stringify((await live(h)).map((entry: any) => entry.record.value))
const field = async (h: A3Fixture, name: string) => (await live(h)).filter((entry: any) => entry.record.field === name)
const settle = async (h: A3Fixture) => {
    for (let n = 0; n < 200 && h.runtime.appliedCalls.status(h.sid).running; n++) await new Promise((done) => setTimeout(done, 1))
}
/** ICM's own state-only K-8 write, as the policy writer makes it: moves the revision, changes no record. */
const stateOnly = async (h: A3Fixture, commit = h.core.domain.commit.bind(h.core.domain)) => {
    const view = await h.core.domain.view(h.sid, { presented: false })
    const result = await commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], state: view.state } as any)
    assert.ok(result.ok, "state-only write accepted")
}

/** seeded() up to the application; `beforeWrite` runs before the preparation that writes the deferred placeholder. */
async function applied(beforeWrite?: (h: A3Fixture) => Promise<void>) {
    const h = await createA3Fixture({ change })
    await h.prepare("msg_ac_warm"); await h.complete("msg_ac_warm", 10100)
    const args = SEED_ARGS
    const running = { type: "tool", id: "call_ac_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }
    await h.prepare("msg_ac_both")
    h.append({ id: "msg_ac_both", type: "assistant", agent: "build", model: a3Model, content: [a3Tool("call_ac_stage", "staged", "compress", args), running] })
    h.state().contextAwareness.managementPhaseActive = true
    await createCompressTool(h.toolContext).execute(args, h.invocation("msg_ac_both", "call_ac_stage"))
    assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_ac_both", "call_ac_exec"))), /^Executed: 1 op/)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete("msg_ac_both", 10200, [a3Tool("call_ac_stage", "staged", "compress", args),
        { ...running, state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] }, time: { created: 900, completed: 901 } }])
    await beforeWrite?.(h)
    const io = { bodyViews: 0, unbounded: 0 }
    h.faults.view = async (...view: any[]) => {
        if (view[1]?.bodies) { io.bodyViews++; if (view[1].boundary === undefined) io.unbounded++ }
        return (h.core.domain.view as any)(...view)
    }
    const commits = h.commits.length
    await h.prepare("msg_ac_write"); await settle(h); await h.complete("msg_ac_write", 10300)
    return { h, io, commits }
}

/** The seeded session, rewritten to an earlier form and restarted cold (the kept databases' state): CP-ctx-083's
 * stub by default, or CP-ctx-088's trial form (`from: "088"`, the daily trial packet's sessions). Both earlier forms
 * are one input record; neither build wrote a result record. */
async function upgrade(from: "083" | "088" = "083") {
    const h = await seeded()
    const [input] = await field(h, "tool.input"), [output] = await field(h, "tool.output")
    assert.ok(input && output, "the seed wrote the input and result records")
    assert.ok(await current(h), "the seed holds the current form")
    const view = await h.core.domain.view(h.sid, { presented: false })
    // The stored keys in order: CP-ctx-083 put its stub in `content.summary`; CP-ctx-088 left the summary out and
    // appended `applied_as`.
    const { summary: _summary, ...range } = SEED_ARGS.content
    const value = from === "083"
        ? { topic: SEED_ARGS.topic, content: { ...range, summary: OLD } }
        : { topic: SEED_ARGS.topic, content: range, applied_as: "b1" }
    const rewritten = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "preparation" },
        records: [{ ...input.record, id: "icm_applied_old_form", value }], supersede: [{ by: "icm_applied_old_form", ids: [input.id] }],
        retire: [output.id] } as any)
    assert.ok(rewritten.ok, JSON.stringify(rewritten))
    const old = from === "083" ? OLD : C1
    assert.ok((await shown(h)).includes(old) && !(await shown(h)).includes(NOTE) && (await live(h)).length === 1,
        "the session now holds the earlier form only")
    const snapshot = structuredClone(h.core.drive.snapshot())
    await h.close()
    const toasts: any[] = []
    const g = await createA3Fixture({ change, snapshot, toast: async (input: any) => { toasts.push(input) } })
    // Full reads by reader: the reconciler's job, re-plan and detector read whole views without a boundary; the
    // restore selection's derive reads at a boundary.
    const io = { bodyViews: 0, unbounded: 0 }
    g.faults.view = async (...args: any[]) => {
        if (args[1]?.bodies) { io.bodyViews++; if (args[1].boundary === undefined) io.unbounded++ }
        return (g.core.domain.view as any)(...args)
    }
    return { g, io, toasts }
}

const races = (h: A3Fixture) => h.logs.filter((l) => l.message === RACE).length
const failed = (h: A3Fixture) => h.logs.filter((l) => l.message === FAILED).length
const appliedCommits = (h: A3Fixture, from = 0) =>
    h.commits.slice(from).filter((c: any) => (c.records ?? []).some((r: any) => r.meta?.kind === "applied-call")).length
/** CP-ctx-090's form: one live input `{}` and one live result note for the call, and no earlier form. */
const current = async (h: A3Fixture) => {
    const inputs = await field(h, "tool.input"), outputs = await field(h, "tool.output")
    return inputs.length === 1 && outputs.length === 1 && JSON.stringify(inputs[0].record.value) === "{}"
        && String(outputs[0].record.value).startsWith(NOTE) && !(await shown(h)).includes(OLD) && !(await shown(h)).includes(C1)
}

/** Steps the restarted session through `steps` preparations; `between(k)` runs after each one's background pass. */
async function walk(g: A3Fixture, io: { bodyViews: number; unbounded: number }, steps: number, between?: (k: number) => Promise<void>) {
    const out: { k: number; bodyViews: number; unbounded: number; allBodies: number }[] = []
    let converged: number | undefined
    for (let k = 0; k < steps; k++) {
        const before = { views: io.bodyViews, unbounded: io.unbounded, all: g.calls.allBodies }
        await g.prepare(`msg_up_${k}`)
        await settle(g)
        await between?.(k)
        await g.complete(`msg_up_${k}`, 10400 + k * 100)
        if (converged === undefined && await current(g)) converged = k
        out.push({ k, bodyViews: io.bodyViews - before.views, unbounded: io.unbounded - before.unbounded, allBodies: g.calls.allBodies - before.all })
    }
    return { steps: out, converged }
}
const after = (steps: { k: number; unbounded: number }[], from: number) => steps.filter((s) => s.k >= from).reduce((n, s) => n + s.unbounded, 0)

// AC-1. Before the fix a plan refused by an intervening state-only write was dropped and its job re-read the
// whole session (3/6/9 whole-session reads after the cold step for 0/1/2 writes; 1/2/3 races; landing k = 1/2/3).
for (const from of ["083", "088"] as const) for (const injected of [0, 1, 2]) test(`AC-1 a CP-ctx-${from}-form session converges at its first preparation under ${injected} own state-only writes`, async () => {
    const { g, io, toasts } = await upgrade(from)
    try {
        const commitsAtCold = g.commits.length
        const { steps, converged } = await walk(g, io, 6, async (k) => { if (k < injected) await stateOnly(g) })
        assert.equal(races(g), 0, "no CAS race: the plan was rebased past the state-only writes")
        assert.equal(converged, 1, "the current stub lands at the first warm preparation")
        assert.equal(appliedCommits(g, commitsAtCold), 1, "one applied-call commit")
        assert.equal(failed(g), 0)
        assert.deepEqual(toasts, [])
        // The one whole-session read after the cold step is accounting's single pricing pull for the inputs the
        // commit created (accounting.ts readAppliedCallAccounting): no reconciler re-read, no new job.
        assert.equal(after(steps, 1), 1, JSON.stringify(steps))
        // Once the last injected write is absorbed, nothing is read again (no post-acceptance restore derive).
        assert.ok(steps.filter((s) => s.k >= Math.max(2, injected + 1)).every((s) => s.bodyViews === 0 && s.allBodies === 0), JSON.stringify(steps))
    } finally { await g.close() }
})

// AC-2. Core stopped waiting for preparation N; N+1 replaced its restore selection. N's continuation must not run
// the applied-call pass on stale facts (it refused, logged a failure and toasted the operator), and N+1's pass lands.
test("AC-2 a preparation overtaken by the next one runs no applied-call pass and warns nobody", async () => {
    const { g, toasts } = await upgrade()
    try {
        const accounting = g.services.accounting as any, original = accounting.preRender
        let last: any
        accounting.preRender = async (facts: any) => { last = facts; return original(facts) }
        await g.prepare("msg_sp_0"); await settle(g); await g.complete("msg_sp_0", 10400)
        const first = { ...last }, second = { ...last }
        let release!: () => void, reached!: () => void
        const held = new Promise<void>((done) => { release = done }), atHold = new Promise<void>((done) => { reached = done })
        accounting.preRender = async (facts: any) => { if (facts === first) { reached(); await held } return original(facts) }
        const hooks = g.runtime.owner.registration.hooks
        const overtaken = hooks.preRender(first)
        await atHold
        await hooks.preRender(second) // Core moved on past its budget; the next request's preparation runs
        release()
        await overtaken
        await settle(g)
        accounting.preRender = original
        assert.equal(failed(g), 0, JSON.stringify(g.logs.filter((l) => l.message === FAILED).map((l) => l.data)))
        assert.deepEqual(toasts, [])
        await g.prepare("msg_sp_1"); await settle(g); await g.complete("msg_sp_1", 10500)
        assert.ok(await current(g), "the current stub landed")
    } finally { await g.close() }
})

// AC-3. A state-only write lands between the reconciler's read and Core's check, so the rebased plan is refused once:
// the plan is kept for the next preparation, rebased again, and no new job re-reads the session.
test("AC-3 a plan refused by a state-only write after its rebase is kept and lands next, with no re-read", async () => {
    const { g, io, toasts } = await upgrade()
    try {
        const commit = g.core.domain.commit.bind(g.core.domain)
        let fired = 0
        ;(g.core.domain as any).commit = async (sid: any, input: any) => {
            if (!fired && (input.records ?? []).some((r: any) => r.meta?.kind === "applied-call")) { fired++; await stateOnly(g, commit) }
            return commit(sid, input)
        }
        const { steps, converged } = await walk(g, io, 5)
        assert.equal(fired, 1)
        assert.equal(races(g), 1, "Core refused the rebased plan once")
        assert.equal(converged, 2, "the kept plan lands at the next preparation")
        assert.equal(failed(g), 0); assert.deepEqual(toasts, [])
        assert.equal(after(steps, 1), 1, `kept, not re-planned: only accounting's pricing pull ${JSON.stringify(steps)}`)
    } finally { await g.close() }
})

// AC-4 (control for AC-3's predicate). A RECORD change between the plan's read and Core's check means the plan is
// no longer the current one: it must not be rebased or kept; a new job plans again from the current records.
test("AC-4 a plan refused by a record change is planned again, never rebased", async () => {
    const { g, io, toasts } = await upgrade()
    try {
        const commit = g.core.domain.commit.bind(g.core.domain)
        let fired = 0
        ;(g.core.domain as any).commit = async (sid: any, input: any) => {
            if (!fired && (input.records ?? []).some((r: any) => r.meta?.kind === "applied-call")) {
                fired++
                const [head] = await live(g)
                const view = await g.core.domain.view(g.sid, { presented: false })
                const moved = await commit(g.sid, { base: view.revision, author: { kind: "preparation" },
                    records: [{ ...head.record, id: "icm_applied_old_form_2" }], supersede: [{ by: "icm_applied_old_form_2", ids: [head.id] }] } as any)
                assert.ok(moved.ok, JSON.stringify(moved))
            }
            return commit(sid, input)
        }
        const { steps, converged } = await walk(g, io, 6)
        assert.equal(fired, 1)
        assert.equal(races(g), 1)
        assert.equal(converged, 2, "planned again at once and landed at the next preparation")
        assert.equal((await live(g)).length, 2, "one live input and one live result for the call")
        assert.ok(after(steps, 1) >= 2, `a new job re-read the session ${JSON.stringify(steps)}`)
        assert.equal(failed(g), 0); assert.deepEqual(toasts, [])
    } finally { await g.close() }
})

// AC-5. A session that already holds the current stub: the fix changes nothing (reads and commits match the pre-fix
// tree, which this test was also run against: body views 4/0/0/0, whole-session reads 1/0/0/0, no commit).
test("AC-5 a converged session reads and writes exactly as before", async () => {
    const h = await seeded()
    const snapshot = structuredClone(h.core.drive.snapshot())
    await h.close()
    const g = await createA3Fixture({ change, snapshot })
    const io = { bodyViews: 0, unbounded: 0 }
    g.faults.view = async (...args: any[]) => {
        if (args[1]?.bodies) { io.bodyViews++; if (args[1].boundary === undefined) io.unbounded++ }
        return (g.core.domain.view as any)(...args)
    }
    try {
        const commitsAtCold = g.commits.length
        const { steps } = await walk(g, io, 4)
        // The cold step's whole-history reads depend on the row index (3 without it, 1 with it); the reconciler's do not.
        assert.deepEqual(steps.map((s) => [s.bodyViews, s.unbounded]), EMPTY_CASE)
        assert.ok(steps.slice(1).every((s) => s.allBodies === 0), JSON.stringify(steps))
        assert.equal(appliedCommits(g, commitsAtCold), 0)
        assert.equal(races(g), 0); assert.equal(failed(g), 0)
        assert.ok(await current(g))
    } finally { await g.close() }
})
// AC-6. /icm import compiles no applied-call input (lib/host/v2/import.ts compiles the operator batch with no
// applied-call plan; v1 stored none, it rendered placeholders at transform), so an imported session holds no stub
// of either form and has nothing to rewrite. Any placeholder it gets is added by the ordinary reconciler, the same
// path AC-1 covers; on this fixture it adds one (CP-ctx-088, below).
test("AC-6 an imported v1 session holds no applied-call input and reconciles without a race", async () => {
    const { source, rows } = fixture("two-applications.92e6c4f4")
    const tools = ((source.rows as any).part as any[]).map((row: any) => JSON.parse(row.data))
        .filter((part: any) => part.type === "tool" && part.state?.status === "completed").map((part: any) => part.tool)
    assert.ok(["compress", "extract-distill", "execute-management"].every((name) => tools.includes(name)), "the v1 session applied a compress and a distillation")
    const r = await importSource(source, rows)
    accepted(r.report)
    const records: any[] = r.batch.records ?? []
    assert.ok(records.length > 0, "the import wrote its records")
    assert.equal(records.filter((record) => record.meta?.kind === "applied-call").length, 0, "the importer compiles no applied-call input")
    assert.ok(![OLD_077, OLD, C1, "ICM · This call's summary became block", "[Applied to this target; distillation text omitted]"].some((form) => JSON.stringify(records).includes(form)),
        "no stored applied-call form of any generation")
    const g = await createA3Fixture({ sessionID: source.session.id as any, snapshot: structuredClone(r.fake.drive.snapshot()), change })
    const io = { bodyViews: 0, unbounded: 0 }
    g.faults.view = async (...args: any[]) => {
        if (args[1]?.bodies) { io.bodyViews++; if (args[1].boundary === undefined) io.unbounded++ }
        return (g.core.domain.view as any)(...args)
    }
    try {
        const commitsAtCold = g.commits.length
        const { steps } = await walk(g, io, 4)
        assert.equal(races(g), 0); assert.equal(failed(g), 0)
        for (const entry of await live(g)) assert.ok(!JSON.stringify(entry.record.value).includes(OLD))
        assert.ok(g.commits.slice(commitsAtCold).every((c: any) => (c.records ?? []).every((record: any) => record.meta?.kind === "applied-call")),
            "after import, ICM writes only state and, where they qualify, placeholder inputs")
        // CP-ctx-088: this fixture's compress summary is shorter than CP-ctx-083's stub, so the old qualifier
        // found no saving; leaving the summary out does save. CP-ctx-090: the import commit is a deliberate
        // author, so its block is admitted, and the ordinary reconciler adds exactly one pair (input `{}` and
        // result note) in one commit, landing by the third step, and then reads nothing more.
        assert.equal(appliedCommits(g, commitsAtCold), 1, "one ordinary applied-call commit")
        const inputs = (await field(g, "tool.input")).map((entry: any) => entry.record.value)
        const outputs = (await field(g, "tool.output")).map((entry: any) => entry.record.value)
        assert.deepEqual(inputs, [{}])
        assert.equal(outputs.length, 1)
        const named = /^ICM · This call's summary became block (b\d+), after which ICM pruned /.exec(outputs[0])?.[1]
        // The note names a block the session actually holds (code review S1: the value, not only its slot).
        const blocks = (await g.core.domain.view(g.sid, { presented: false, boundary: "latest" })).records
            .filter((entry: any) => entry.kind === "carrier" && !entry.retired).map((entry: any) => `b${entry.meta.blockId}`)
        assert.ok(named && blocks.includes(named), JSON.stringify({ shown: outputs[0], blocks }))
        assert.ok(steps.filter((s) => s.k >= 3).every((s) => s.bodyViews === 0 && s.allBodies === 0), JSON.stringify(steps))
    } finally { await g.close() }
})

const EMPTY_CASE: number[][] = [[4, 1], [0, 0], [0, 0], [0, 0]]
// AC-7. The application's own deferred placeholder write (same row) is based on the application's revision. A
// state-only write before the next preparation made it race and miss that preparation (the placeholder appeared one
// preparation late, after a re-plan); rebased, it lands on time and reads exactly what the race-free case reads.
for (const injected of [false, true]) test(`AC-7 the deferred placeholder lands at the next preparation ${injected ? "after" : "without"} a state-only write`, async () => {
    const { h, io } = await applied(injected ? (x) => stateOnly(x) : undefined)
    try {
        assert.equal(races(h), 0)
        assert.equal(failed(h), 0)
        assert.ok(await current(h), "the current stub is in place after the writing preparation")
        assert.equal((await live(h)).length, 2)
        // CP-ctx-096: in the race-free case the writing preparation's restore selection now takes the derive's
        // records-current arm (the application advanced its proof), which reads the same two record views as the full
        // derive and skips only the history read and record decode. These counts are record views, so they are
        // unchanged; with the unobserved state-only write the selection derives in full, as before.
        assert.deepEqual([io.bodyViews, io.unbounded], [6, 2], "the same reads as the race-free case")
    } finally { await h.close() }
})

/** Lands a state-only write just before each of the first `times` applied-call commits Core receives. */
const interceptAppliedCommits = (h: A3Fixture, times: number) => {
    const commit = h.core.domain.commit.bind(h.core.domain)
    let fired = 0
    ;(h.core.domain as any).commit = async (sid: any, input: any) => {
        if (fired < times && (input.records ?? []).some((r: any) => r.meta?.kind === "applied-call")) { fired++; await stateOnly(h, commit) }
        return commit(sid, input)
    }
    return () => fired
}

// AC-8. The deferred write refused by a write landing after its rebase (between its read and Core's check): once,
// one rebased retry lands it in the same preparation; twice, it is kept and lands at the next. Neither re-reads.
for (const times of [1, 2]) test(`AC-8 the deferred write refused ${times} time(s) after its rebase lands without a re-read`, async () => {
    let fired = () => 0
    const { h, io } = await applied(async (x) => { fired = interceptAppliedCommits(x, times) })
    try {
        assert.equal(fired(), times)
        assert.equal(races(h), times)
        assert.equal(failed(h), 0)
        if (times === 1) {
            assert.ok(await current(h), "the one rebased retry landed it in the same preparation")
            assert.deepEqual([io.bodyViews, io.unbounded], [6, 2], "the race-free case's reads (AC-7)")
        } else {
            assert.ok(!(await current(h)), "refused twice: kept for the next preparation")
            assert.equal(io.unbounded, 0, "kept, not re-planned")
        }
        await h.prepare("msg_ac_next"); await settle(h); await h.complete("msg_ac_next", 10400)
        assert.ok(await current(h)); assert.equal((await live(h)).length, 2)
        assert.equal(io.unbounded, 2, "the race-free case's whole-session reads, no more")
    } finally { await h.close() }
})

// AC-9 (review F1). An undo deletes rows, and by author cascade the commits and records they authored, and still moves
// the revision: absence of a newer record stamp is no proof that only state-only commits intervened. A placeholder plan
// must never land over a staging input whose application an undo removed: (a) with the undo's lifecycle invalidation
// delivered while the plan reads its head, (b) delivered only after the plan's write (the evidence check alone must
// refuse the rebase), and (c) an invalidation that changes nothing in Core (the generation fence alone must hold it).
const AP_SUMMARY = "Independently retained findings and rationale. ".repeat(80)
async function undoScene() {
    const h = await createA3Fixture()
    await h.prepare("msg_review_warm"); await h.complete("msg_review_warm", 10100)
    h.state().contextAwareness.managementPhaseActive = true
    await h.stage(AP_SUMMARY)
    assert.match(String(await h.execute()), /^Executed: 1 op/)
    await h.complete("msg_execute", 10200, [a3Tool("call_execute", "done", "execute-management", {})])
    const snapshot = structuredClone(h.core.drive.snapshot())
    const executeSeq = snapshot.rows.find((row: any) => row.message.id === "msg_execute")!.seq
    assert.ok(snapshot.entries.some((entry: any) => entry.record.kind === "carrier"), "the application's product")
    assert.ok(!snapshot.entries.some((entry: any) => entry.record.meta?.kind === "applied-call"), "applied with placeholders off")
    await h.close()
    const g = await createA3Fixture({ snapshot, change })
    const cold = await g.prepare("msg_review_cold")
    await settle(g)
    await g.complete("msg_review_cold", 10300)
    assert.ok(g.runtime.appliedCalls.status(g.sid).ready, "a placeholder plan is ready")
    // Hold the ready plan's metadata head read (the second unbounded metadata view of the next preparation).
    let entered!: () => void, release: () => void = () => {}, reads = 0
    const atRead = new Promise<void>((done) => { entered = done }), held = new Promise<void>((done) => { release = done })
    g.faults.view = async (...args: any[]) => {
        if (!args[1].bodies && args[1].boundary === undefined && ++reads === 2) { entered(); await held }
        return (g.core.domain.view as any)(...args)
    }
    const facts = { ...cold.f, revision: g.core.drive.snapshot().revision, reading: await g.reading() }
    const pending = Promise.resolve(g.runtime.owner.registration.hooks.preRender(facts))
    await Promise.race([atRead, pending.then(() => { throw new Error(`never reached the ready head read (${reads})`) })])
    const heads = async () => (await g.core.domain.view(g.sid, { presented: false, bodies: true })).records
        .filter((entry: any) => !entry.retired && !entry.masked && entry.meta?.kind === "applied-call")
    const stage = async () => JSON.stringify((await g.core.domain.bodies(g.sid, undefined, { presented: true, boundary: cold.f.model }))
        .find((row: any) => row.id === "msg_stage"))
    return { g, executeSeq, pending, release: () => release(), heads, stage }
}
const rawStage = async (s: Awaited<ReturnType<typeof undoScene>>) => {
    const shown = await s.stage()
    assert.ok(shown.includes(AP_SUMMARY.trim().slice(0, 60)), "the staging input is presented raw")
    assert.ok(!shown.includes("placeholder stub") && !shown.includes(`"applied_as"`) && !shown.includes("ICM · This call's summary became block"),
        "no placeholder or note over an undone application")
}

test("AC-9a an undo delivered while the plan reads its head leaves the staging input raw", async () => {
    const s = await undoScene()
    try {
        // The optional branch already took the ready plan into a local, so `status().ready` cannot show delivery: spy on it.
        const reconciler = s.g.runtime.appliedCalls as any, invalidate = reconciler.invalidate, seen: string[] = []
        reconciler.invalidate = (...args: any[]) => { seen.push(args[1]); return invalidate.apply(reconciler, args) }
        try { await s.g.core.drive.revert(s.executeSeq) } finally { reconciler.invalidate = invalidate }
        assert.ok(seen.includes("revert"), "the undo's lifecycle event was delivered during the read")
        s.release(); await s.pending; await settle(s.g)
        assert.equal((await s.heads()).length, 0)
        await rawStage(s)
        await s.g.prepare("msg_review_after"); await settle(s.g); await s.g.complete("msg_review_after", 10400)
        assert.equal((await s.heads()).length, 0); await rawStage(s)
        assert.equal(failed(s.g), 0)
    } finally { s.release(); await s.g.close() }
})

test("AC-9b an undo whose lifecycle event arrives after the plan's write still lands no placeholder", async () => {
    const s = await undoScene()
    const reconciler = s.g.runtime.appliedCalls as any, invalidate = reconciler.invalidate, late: any[][] = []
    try {
        reconciler.invalidate = (...args: any[]) => { late.push(args) }
        await s.g.core.drive.revert(s.executeSeq)
        assert.ok(late.some((args) => args[1] === "revert"), "the undo's event is held back, so the plan's generation is unchanged")
        s.release(); await s.pending; await settle(s.g)
        assert.equal((await s.heads()).length, 0, "the deleted commit refuses the rebase; Core refuses the old base")
        reconciler.invalidate = invalidate
        for (const args of late) invalidate.apply(reconciler, args)
        await s.g.prepare("msg_review_after"); await settle(s.g); await s.g.complete("msg_review_after", 10400)
        assert.equal((await s.heads()).length, 0); await rawStage(s)
    } finally { reconciler.invalidate = invalidate; s.release(); await s.g.close() }
})

test("AC-9c a plan invalidated while it reads its head is not written; the next plan lands", async () => {
    const s = await undoScene()
    try {
        s.g.runtime.appliedCalls.invalidate(s.g.sid, "reconcile") // changes nothing in Core
        s.release(); await s.pending; await settle(s.g)
        assert.equal((await s.heads()).length, 0, "the invalidated plan was not written")
        await s.g.prepare("msg_review_after"); await settle(s.g); await s.g.complete("msg_review_after", 10400)
        const after = await s.heads()
        assert.equal(after.length, 2, "planned again and landed, the input and result together")
        assert.deepEqual(after.map((entry: any) => entry.record.field).sort(), ["tool.input", "tool.output"])
        assert.ok(after.some((entry: any) => /^ICM · This call's summary became block b\d+, after which ICM pruned /.test(String(entry.record.value))))
        assert.equal(races(s.g), 0); assert.equal(failed(s.g), 0)
    } finally { s.release(); await s.g.close() }
})

// AC-10 (review round 2, from Associate-GPT's probe). Authorship does not follow revision order: the
// application is authored by its own row (4), and a later state-only commit by the newest settled row (3, after Core
// reopened row 4). An undo of row 4 deletes the application's commit while the plan's base commit survives, so only
// the count of commits at or before the base shows it; a latest-commit-survives proof would rebase and land a stub.
test("AC-10 a ready plan whose earlier application an undo deleted is not rebased, though its base commit survives", async () => {
    const product = "Applied evidence must remain supported by its own surviving application. ".repeat(80)
    const input = { targets: [{ id: "msg0001-body12", distillation: product }] }
    const call = (id: string, name: string, args = {}) => ({ type: "tool", id, name,
        state: { status: "completed", input: args, content: [{ type: "text", text: "done" }] }, time: { created: 1, completed: 2 } })
    const row = (seq: number, id: string, type: string, extra: any = {}) => ({ seq, message: decodeRow({ id, type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model: coreFacts().model, content: [] } : {}), ...extra } as any) })
    const core: any = createFake([
        row(1, "msg_user", "user", { text: "goal" }),
        row(2, "msg_body", "assistant", { content: [call("call_body", "read")] }),
        row(3, "msg_stage", "assistant", { content: [call("call_stage", "extract-distill", input)] }),
        row(4, "msg_execute", "assistant", { content: [call("call_execute", "execute-management")] }),
    ] as any, { sessionID: SESSION } as any)
    const delayed: any[] = []
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: () => true,
        hooks: { ...FOUNDATION_OWNER.hooks, lifecycle: async (event: any) => { delayed.push(event) } } })
    await core.drive.enroll(coreFacts())
    const initial = await core.domain.view(SESSION, { presented: false })
    const applied = await core.domain.commit(SESSION, { base: initial.revision,
        author: { kind: "tool-call", messageID: "msg_execute", callID: "call_execute" }, records: [{
            id: "acrecon_product", kind: "replace", field: "tool.output", target: { messageID: "msg_body", callID: "call_body" }, value: product,
            meta: { v: 2, kind: "tool", source: "extract-distill", form: "extract-distill", authored: { seq: 3, callId: "call_stage" } },
        }] })
    assert.ok(applied.ok)
    core.drive.reopen("msg_execute") // Step.Started's abandoned-row behaviour: the newest settled row is now msg_stage.
    const stateWrite = await core.domain.commit(SESSION, { base: applied.revision, author: { kind: "preparation" }, records: [], state: { version: 1, blob: {} } })
    assert.ok(stateWrite.ok)
    const planned = await core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal(planned.commits.find((c: any) => c.revision === applied.revision).authorSeq, 4)
    assert.equal(planned.commits.find((c: any) => c.revision === stateWrite.revision).authorSeq, 3)
    const jobs: Promise<void>[] = [], attempts: any[] = []
    const domain = { ...core.domain, commit: async (sid: any, batch: any) => { const result = await core.domain.commit(sid, batch); attempts.push({ batch, result }); return result } }
    const slot: any = createIcmV2SessionState(); slot.policy = createSessionState(); slot.policy.sessionId = SESSION
    const driver = createAppliedCallReconciler({ core: domain, config: structuredClone(defaultConfig),
        select: () => ({ counter: { kind: "acrecon-characters", count: (s: string) => s.length, countBatch: (ss: string[]) => ss.join(" ").length }, suppressed: new Set<number>() }),
        track: (job: Promise<void>) => jobs.push(job), restored() {}, log() {}, warn() {} } as any)
    const drain = async () => { for (let i = 0; i < jobs.length; i++) await jobs[i] }
    try {
        await driver.preRender(coreFacts(planned.revision), slot); await drain()
        assert.ok(driver.status(SESSION).ready, "a placeholder plan is ready")
        await core.drive.revert(4)
        assert.ok(delayed.some((event) => event.type === "revert"), "the undo's event is not given to the reconciler")
        const reverted = await core.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(reverted.commits.some((c: any) => c.revision === planned.revision), "the plan's base commit survives")
        assert.equal(reverted.commits.filter((c: any) => c.revision <= planned.revision).length, planned.commits.length - 1)
        assert.equal(reverted.records.length, 0, "the earlier application is gone and leaves no record stamp")
        await driver.preRender(coreFacts(reverted.revision), slot); await drain()
        const final = await core.domain.view(SESSION, { presented: false, bodies: true })
        assert.equal(final.records.filter((r: any) => !r.retired && !r.masked && r.meta?.kind === "applied-call").length, 0)
        assert.equal(attempts.filter((a) => a.result.ok && a.batch.records.some((r: any) => r.meta?.kind === "applied-call")).length, 0)
        const presented = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: coreFacts().model })
        assert.ok(JSON.stringify(presented.find((r: any) => r.id === "msg_stage")).includes(product), "the staging input is presented raw")
    } finally { driver.dispose() }
})
