/**
 * CP-ctx-102 section 3: the bounds of the exact proof's reset guard.
 *
 * The guard (`resetFree`) is taken from the derivation that set the warm proof, so it holds only while no compaction
 * row reaches the session after that derivation. Core does not add one to a session an owner manages (CP-ocp-097
 * 17.3). These cases pin the adjacent paths:
 *  - handover and return: the session leaves ICM, gains compaction rows, and comes back. The return re-enrolls the
 *    session, so ICM's next preparation refreshes its accounting facts, sees the new enrollment and sets the entry
 *    aside (owner.ts preRender), which drops the warm proof: the next preparation derives in full.
 *  - a native summary that lands after enrollment (the merge's accepted edge case; never on daily today): outside the
 *    contract. Characterized, not equalized: the exact proof keeps the counter the live owner uses until ICM's next
 *    state write records the checkpoint, where `derive` would have moved the selection to the legacy fallback.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, model as baseModel, tool } from "./host-v2-a3-phaseb-fixture"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { setQuietExactProofForTests, setRestoreSelectionObserverForTests } from "../lib/host/v2/cold-selection"
import type { AppliedCallSelection } from "../lib/host/v2/applied-call-policy"
import { injectedModernRegistry } from "./cp058-injected-modern-registry"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { formatMessageRef } from "../lib/ref-grammar"

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
type Path = "quiet" | "records-current" | "full"
const ALIAS = { id: "opus-alias", providerID: "anthropic" } as const

const fixture = async () => createA3Fixture({ carrier: "allow", model: ALIAS as any, apiModelID: "claude-opus-5",
    ordinaryCounters: (await injectedModernRegistry()).registry,
    change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })

const PROBE = "Reference text for the counter. ".repeat(50)
const taken = (value: AppliedCallSelection) => ({ kind: value.counter.kind, count: value.counter.count(PROBE), suppressed: [...value.suppressed].sort() })
type Entry = { k: string; request: string; paths: Path[]; selected: ReturnType<typeof taken>[] }

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const canonical = (text: string, ids: ReadonlySet<string>, seen: Map<string, string>) =>
    text.replace(UUID, (uuid) => {
        if (!ids.has(uuid)) return uuid
        if (!seen.has(uuid)) seen.set(uuid, `\u0000${seen.size}\u0000`)
        return seen.get(uuid)!
    })
const filler = (n: number, seed: string) => (seed + " ").repeat(Math.ceil(n / (seed.length + 1))).slice(0, n)

const withExactProof = async <T>(enabled: boolean, run: () => Promise<T>) => {
    setQuietExactProofForTests(enabled)
    try { return await run() } finally { setQuietExactProofForTests(true) }
}

function recorder(h: () => Fixture) {
    const trace: Entry[] = []
    const measure = async (k: string) => {
        const paths: Path[] = [], selected: ReturnType<typeof taken>[] = []
        setRestoreSelectionObserverForTests({ path: (_i, _f, path) => paths.push(path), selected: (_i, _f, value) => selected.push(taken(value)) })
        let step!: Awaited<ReturnType<Fixture["prepare"]>>
        try { step = await h().prepare(k) } finally { setRestoreSelectionObserverForTests(undefined) }
        trace.push({ k, request: JSON.stringify({ system: step.event.system, messages: step.request.messages }), paths, selected })
    }
    const turn = async (k: string, total: number) => { await measure(k); await h().complete(k, total) }
    return { trace, measure, turn }
}

/** Tool-bearing history, then one deliberate application, so applied-call records priced under the active counter exist. */
async function seedWithApplication(h: Fixture, turn: (k: string, total: number) => Promise<void>, measure: (k: string) => Promise<void>) {
    for (let i = 0; i < 3; i++) {
        h.append({ id: `msg_b_u${i}`, type: "user", text: filler(200, `User request ${i}`) })
        await h.complete(`msg_b_a${i}`, 10100 + i, [{ type: "text", text: `Reading file ${i}.` }, tool(`call_rb${i}qq`, filler(4000, `line ${i}`), "read", { path: `src/f${i}.ts` })])
    }
    for (let i = 0; i < 3; i++) await turn(`msg_b_w${i}`, 10200 + i * 10)
    await applyCompress(h, measure, "msg_b_u0", "msg_b_a1", "")
    for (let i = 0; i < 3; i++) await turn(`msg_b_mid${i}`, 10400 + i * 10)
}

/** One deliberate application: a compress of [from, to], staged in one row and executed from the next. */
async function applyCompress(h: Fixture, measure: (k: string) => Promise<void>, from: string, to: string, tag: string) {
    const rows = (await h.context.view(h.sid, { presented: false })).rows
    const ref = (id: string) => formatMessageRef((rows.find((item: any) => item.id === id) as any).ordinal)
    const args = { topic: `reads ${tag}`, content: { startId: ref(from), endId: ref(to), summary: filler(1500, `Reads ${tag} established the layout`) } }
    const stage = `msg_b_stage${tag}`, exec = `msg_b_exec${tag}`
    await measure(stage)
    h.append({ id: stage, type: "assistant", agent: "build", model: ALIAS as any, content: [tool(`call_b_stage${tag}`, "staged", "compress", args)] })
    const state = h.state()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.managementPhaseActiveLastStep = true
    state.phaseReason = "optimization-checkpoint"
    await createCompressTool(h.toolContext).execute(args as any, h.invocation(stage, `call_b_stage${tag}`))
    assert.equal(h.state().stagedOps.length, 1)
    await h.complete(stage, 10300, [tool(`call_b_stage${tag}`, "staged", "compress", args)])
    await measure(exec)
    h.append({ id: exec, type: "assistant", agent: "build", model: ALIAS as any,
        content: [{ type: "tool", id: `call_b_exec${tag}`, name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }] })
    const result = String(await createExecuteTool(h.toolContext).execute({}, h.invocation(exec, `call_b_exec${tag}`)))
    assert.match(result, /^Executed: 1 op/, result)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete(exec, 10350, [{ type: "tool", id: `call_b_exec${tag}`, name: "execute-management",
        state: { status: "completed", input: {}, content: [{ type: "text", text: "Executed: 1 op" }] }, time: { created: 900, completed: 901 } }])
}
const appliedRecords = async (h: Fixture) => (await h.context.view(h.sid, { presented: false })).records
    .filter((record: any) => record.meta?.kind === "applied-call")
const tails = (trace: Entry[], prefix: string) => trace.filter((entry) => entry.k.startsWith(prefix)).map((entry) => entry.paths.join(","))

async function handoverScript() {
    let h!: Fixture
    const { trace, measure, turn } = recorder(() => h)
    h = await fixture()
    try {
        await seedWithApplication(h, turn, measure)
        const entryBefore = h.entry()
        const handed = await h.core.drive.handover({}, { model: ALIAS } as any)
        assert.ok(handed, "calibration: the session was handed over")
        const seq = h.core.drive.snapshot().clock + 1
        h.core.drive.append({ seq, message: decodeRow({ id: "msg_b_native_cut", type: "compaction", status: "completed", reason: "manual",
            summary: "native summary while handed over", model: ALIAS, time: { created: (seq + 1) * 100 } }) })
        assert.equal(await h.core.drive.returned(), true, "calibration: ICM accepted the session again")
        await turn("msg_b_back0", 10600)
        // The return re-enrolled the session (Core: a new enrolled_seq at a new revision). ICM's preparation refreshed its
        // accounting facts, saw the new enrollment and set the entry aside: a new entry, so no warm proof from before.
        assert.notStrictEqual(h.entry(), entryBefore, "the returned session runs on a new entry")
        for (let i = 1; i < 4; i++) await turn(`msg_b_back${i}`, 10600 + i * 10)
        const view = await h.context.view(h.sid, { presented: false, bodies: true })
        const ids = new Set(view.records.flatMap((record: any) => record.id.match(UUID) ?? []) as string[]), seen = new Map<string, string>()
        for (const entry of trace) entry.request = canonical(entry.request, ids, seen)
        return trace
    } finally { await h.close() }
}

test("CP-102 bound 1: after a handover and return, the next preparation derives in full; the exact proof reuses nothing from before", async () => {
    const on = await handoverScript()
    const off = await withExactProof(false, handoverScript)
    assert.equal(on.length, off.length)
    for (const [index, entry] of on.entries()) {
        assert.deepEqual(entry.selected, off[index].selected, `${entry.k}: the same selection`)
        assert.equal(entry.request, off[index].request, `${entry.k}: byte-identical prepared request`)
    }
    assert.ok(tails(on, "msg_b_mid").slice(1).every((path) => path === "quiet"), `calibration: the alias reused before the handover: ${tails(on, "msg_b_mid")}`)
    assert.equal(tails(on, "msg_b_back")[0], "full", "the return re-enrolled the session: its entry was set aside and the selection derives in full")
    assert.ok(!tails(on, "msg_b_back").slice(0, 2).includes("quiet"), "no proof made before the handover is reused")
    assert.ok(tails(on, "msg_b_back").slice(2).every((path) => path === "quiet"), `and steady state resumes after it: ${tails(on, "msg_b_back")}`)
})

async function lateSummaryScript() {
    let h!: Fixture
    const { trace, measure, turn } = recorder(() => h)
    h = await fixture()
    try {
        await seedWithApplication(h, turn, measure)
        const before = await appliedRecords(h)
        // Outside Core's contract: a compaction row lands in the managed session (the merge's accepted edge case, a
        // native summary started before enrollment that completes after it).
        const seq = h.core.drive.snapshot().clock + 1
        h.core.drive.append({ seq, message: decodeRow({ id: "msg_b_late_cut", type: "compaction", status: "completed", reason: "manual",
            summary: "native summary that started before enrollment", model: ALIAS, time: { created: (seq + 1) * 100 } }) })
        const commitsBefore = h.commits.length
        for (let i = 0; i < 4; i++) await turn(`msg_b_late${i}`, 10600 + i * 10)
        const after = await appliedRecords(h)
        const processed = h.entry().ownerState.compactionProcessedSeq, commits = h.commits.slice(commitsBefore)
        // What ends the window: ICM's next state write (here a deliberate application) records the checkpoint.
        await applyCompress(h, measure, "msg_b_u2", "msg_b_a2", "2")
        for (let i = 0; i < 3; i++) await turn(`msg_b_end${i}`, 10800 + i * 10)
        const view = await h.context.view(h.sid, { presented: false, bodies: true })
        const ids = new Set(view.records.flatMap((record: any) => record.id.match(UUID) ?? []) as string[]), seen = new Map<string, string>()
        for (const entry of trace) entry.request = canonical(entry.request, ids, seen)
        return { trace, before, after, commits, processed, processedAfter: h.entry().ownerState.compactionProcessedSeq, seq, final: await appliedRecords(h) }
    } finally { await h.close() }
}

test("CP-102 bound 2 (outside Core's contract): a compaction row landing in a managed session; the exact proof keeps the live owner's counter until its proof is dropped", async () => {
    const on = await lateSummaryScript()
    const off = await withExactProof(false, lateSummaryScript)
    const kinds = (trace: Entry[]) => trace.filter((e) => e.k.startsWith("msg_b_late")).map((e) => e.selected.at(-1)?.kind)
    // ICM has not recorded the checkpoint during the window: its saved state still names the earlier one.
    assert.notEqual(on.processed, on.seq, "calibration: no ICM state write recorded the checkpoint in the window")
    // With the exact proof the selection stays on the counter the live owner uses and its applied-call records are priced under.
    assert.ok(kinds(on.trace).every((kind) => kind === "claudeUtokV5Opus"), `on: ${kinds(on.trace)}`)
    // Without it (f333895e), derive applies the owed reset to its read-model and moves to the legacy fallback.
    assert.ok(kinds(off.trace).slice(1).every((kind) => kind === "legacy-claude2"), `off: ${kinds(off.trace)}`)
    // The exact proof writes nothing: no commit in the window, and the applied-call records are unchanged.
    assert.equal(on.commits.length, 0, `on: no commit in the window: ${JSON.stringify(on.commits.map((c: any) => c.records?.length))}`)
    assert.deepEqual(on.after.map((r: any) => [r.id, r.retired?.rev ?? null]), on.before.map((r: any) => [r.id, r.retired?.rev ?? null]))
    // What ends the window: the next event that drops the warm proof, here ICM's own application (CP-ctx-096). From then on
    // the two arms are the same derivation (the reset is still owed, so the proof is never reset-free), until a cold
    // restore or a lifecycle reconcile records the checkpoint, as before this CP.
    assert.equal(on.processedAfter, null, "calibration: the application does not record the checkpoint")
    assert.deepEqual(tails(on.trace, "msg_b_end"), ["full", "full", "full"])
    const end = (trace: Entry[]) => trace.filter((e) => e.k.startsWith("msg_b_end"))
    for (const [index, entry] of end(on.trace).entries()) {
        assert.deepEqual(entry.selected, end(off.trace)[index].selected, `${entry.k}: the same selection once the proof is dropped`)
        assert.equal(entry.request, end(off.trace)[index].request, `${entry.k}: byte-identical prepared request once the proof is dropped`)
    }
    // In the window the prepared requests are the same bytes (the re-priced placeholders render the same), and at the end
    // both arms hold the same live applied-call heads under the same counter: F1 changes when the counter-change restore
    // runs, not what it leaves.
    const late = (trace: Entry[]) => trace.filter((e) => e.k.startsWith("msg_b_late"))
    for (const [index, entry] of late(on.trace).entries()) assert.equal(entry.request, late(off.trace)[index].request, `${entry.k}: same bytes in the window`)
    const heads = (records: any[]) => records.filter((r) => !r.retired && !r.masked).map((r) => `${r.record?.field}:${r.meta?.counter}`).sort()
    assert.deepEqual(heads(on.final), heads(off.final))
})
