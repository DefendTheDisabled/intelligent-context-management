/**
 * CP-ctx-102 section 3: the bounds of the exact proof's reset guard.
 *
 * The guard (`resetFree`) is taken from the derivation that set the warm proof, so it holds only while no checkpoint
 * becomes eligible for the session after that derivation. Core does not admit native compaction into a session an
 * owner manages (CP-ocp-097 17.3; a summary started while the session was unmanaged is not applied once it is managed,
 * context-management:3268). These cases pin the adjacent paths:
 *  - handover and return: the session leaves ICM, gains compaction rows, and comes back. The return re-enrolls the
 *    session, so ICM's next preparation refreshes its accounting facts, sees the new enrollment and sets the entry
 *    aside (owner.ts preRender), which drops the warm proof: the next preparation derives in full.
 *  - a checkpoint that becomes eligible while a reset-free proof is warm, with no Core revision change (no Core path is
 *    established; the A3 fake completes a running compaction row in place). Characterized, not equalized: the exact
 *    proof keeps the live owner's counter, where `derive` applies the owed reset and moves to the legacy fallback. With
 *    production counters that changes the request bytes and the applied-call records, so it is not a timing-only edge;
 *    it lasts until an event drops the proof (no bound in requests or time). Reported to the owner, not guarded.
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

test("CP-102 bound 2 (no established Core path; characterized): a checkpoint completing in place while a reset-free proof is warm", async () => {
    // Review F3, probe C: production counters, so the applied-call placeholder's shrink decision differs between them.
    const run = async (on: boolean) => {
        setQuietExactProofForTests(on)
        const model = ALIAS
        const h = await createA3Fixture({ carrier: "allow", model: model as any, apiModelID: "claude-opus-5-5",
            change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
        try {
            const cut = { id: "msg_cut", type: "compaction", reason: "manual", summary: "native checkpoint", time: { created: 800 } }
            h.append({ ...cut, status: "running" })
            for (let i = 0; i < 3; i++) {
                h.append({ id: `msg_u${i}`, type: "user", text: `question ${i}` })
                await h.complete(`msg_a${i}`, 10100 + i, [tool(`call_rd${i}`, "line ".repeat(900), "read", { path: "src/file.ts" })])
            }
            const warmTurns = async (prefix: string, n: number, total: number) => { for (let i = 0; i < n; i++) { const id = prefix + i; await h.prepare(id); await h.complete(id, total + i) } }
            await warmTurns("msg_w", 3, 10200)
            const view = await h.context.view(h.sid, { presented: false }), ref = (id: string) => formatMessageRef((view.rows.find((r: any) => r.id === id) as any).ordinal)
            const input = { topic: "format marker", content: { startId: ref("msg_u0"), endId: ref("msg_a1"), summary: "a".repeat(48) } }, raw = "staged"
            await h.prepare("msg_stage"); const call = tool("call_stage", raw, "compress", input)
            h.append({ id: "msg_stage", type: "assistant", agent: "build", model, content: [call] })
            Object.assign(h.state().contextAwareness, { activated: true, managementPhaseActive: true, managementPhaseShown: true })
            h.state().managementPhaseActiveLastStep = true; h.state().phaseReason = "optimization-checkpoint"
            const staged = String(await createCompressTool(h.toolContext).execute(input as any, h.invocation("msg_stage", "call_stage")))
            assert.equal(h.state().stagedOps.length, 1, staged); await h.complete("msg_stage", 10300, [call])
            await h.prepare("msg_exec")
            h.append({ id: "msg_exec", type: "assistant", agent: "build", model, content: [{ type: "tool", id: "call_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }] })
            assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_exec", "call_exec"))), /^Executed: 1 op/)
            h.state().contextAwareness.managementPhaseActive = false
            await h.complete("msg_exec", 10350, [tool("call_exec", "Executed: 1 op", "execute-management", {})]); await warmTurns("msg_after", 3, 10400)
            const liveHeads = async () => (await h.context.view(h.sid, { presented: false })).records
                .filter((r: any) => r.meta?.kind === "applied-call" && !r.retired && !r.masked).map((r: any) => ({ id: r.id as string, counter: r.meta.counter as string }))
            const before = await liveHeads()
            const revision = h.core.drive.snapshot().revision
            const row = h.core.drive.snapshot().rows.find((r: any) => r.message.id === cut.id)!
            assert.equal((row.message as any).status, "running")
            Object.assign(row.message, decodeRow({ ...cut, model, status: "completed" }))
            assert.equal(h.core.drive.snapshot().revision, revision, "calibration: completing the row moves no Core revision")
            const after: { paths: Path[]; kinds: string[]; shown: boolean; rawInput: boolean; records: [string, boolean][]; retiredIds: string[] }[] = []
            for (let i = 0; i < 4; i++) {
                const paths: Path[] = [], kinds: string[] = []
                setRestoreSelectionObserverForTests({ path: (_i, _f, p) => paths.push(p), selected: (_i, _f, v) => kinds.push(v.counter.kind) })
                const id = `msg_cut_after${i}`
                let prepared!: Awaited<ReturnType<Fixture["prepare"]>>
                try { prepared = await h.prepare(id) } finally { setRestoreSelectionObserverForTests(undefined) }
                const all = (await h.context.view(h.sid, { presented: false })).records.filter((r: any) => r.meta?.kind === "applied-call")
                const records = all.map((r: any) => [r.meta.counter, !!r.retired] as [string, boolean])
                const sent = JSON.stringify(prepared.request.messages)
                after.push({ paths, kinds, shown: sent.includes("This call's summary became block"), rawInput: sent.includes(`"startId":"${input.content.startId}"`), records,
                    retiredIds: all.filter((r: any) => r.retired).map((r: any) => r.id as string) })
                await h.complete(id, 10500 + i)
            }
            // The window ends when an event drops the proof; here ICM's own next application. The reset is still owed, so
            // no derivation leaves a reset-free proof and the exact proof cannot re-arm: both arms derive alike.
            await applyCompress(h, async (k) => { await h.prepare(k) }, "msg_u2", "msg_a2", "2")
            const end: { paths: Path[]; kinds: string[] }[] = []
            for (let i = 0; i < 3; i++) {
                const paths: Path[] = [], kinds: string[] = []
                setRestoreSelectionObserverForTests({ path: (_i, _f, p) => paths.push(p), selected: (_i, _f, v) => kinds.push(v.counter.kind) })
                try { await h.prepare(`msg_cut_end${i}`) } finally { setRestoreSelectionObserverForTests(undefined) }
                end.push({ paths, kinds })
                await h.complete(`msg_cut_end${i}`, 10700 + i)
            }
            return { before, after, end, processed: h.entry().ownerState.compactionProcessedSeq }
        } finally { setRestoreSelectionObserverForTests(undefined); await h.close(); setQuietExactProofForTests(true) }
    }
    const on = await run(true), off = await run(false)
    assert.equal(on.processed, null, "calibration: ICM never recorded the checkpoint in the window")
    // Re-review R3-2: before the checkpoint both arms hold the same two live applied-call heads, priced under Opus.
    for (const arm of [on, off]) {
        assert.equal(arm.before.length, 2, "calibration: the compress pair's two live heads")
        assert.ok(arm.before.every((head) => head.counter === "claudeUtokV5Opus"))
    }
    // Off: exactly those two are retired and the original call input is sent again. On: neither, and it is not.
    for (const step of off.after) {
        assert.deepEqual([...step.retiredIds].sort(), off.before.map((head) => head.id).sort()); assert.equal(step.rawInput, true)
    }
    for (const step of on.after) { assert.deepEqual(step.retiredIds, []); assert.equal(step.rawInput, false) }
    // After the proof is dropped, the two arms take the same selections and the exact proof never reuses while the
    // reset stays owed (its proofs now descend from derivations that owed it).
    assert.deepEqual(on.end.map((step) => step.kinds), off.end.map((step) => step.kinds))
    assert.ok(on.end.every((step) => !step.paths.includes("quiet")), `on: ${JSON.stringify(on.end.map((s) => s.paths))}`)
    // f333895e (exact proof off): derive owes the reset and moves to the legacy fallback, which retires the Opus-priced
    // placeholder records and sends the raw call again.
    for (const step of off.after) {
        assert.deepEqual(step.kinds, ["legacy-claude2", "legacy-claude2"]); assert.equal(step.shown, false)
        assert.ok(step.records.every(([, retired]) => retired))
    }
    // With the exact proof: the live owner's Opus counter, the placeholder kept and shown, its records live, for as long
    // as the proof stands (all four requests here).
    for (const step of on.after) {
        assert.deepEqual(step.paths, ["quiet"]); assert.deepEqual(step.kinds, ["claudeUtokV5Opus", "claudeUtokV5Opus"]); assert.equal(step.shown, true)
        assert.ok(step.records.length > 0 && step.records.every(([counter, retired]) => counter === "claudeUtokV5Opus" && !retired))
    }
})
