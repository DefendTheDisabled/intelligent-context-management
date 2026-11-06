/**
 * Cost fix S2 (D1 design checkpoint section 11, reviews 75ab9f6f and 56aef12e): the stored-row index's
 * own contract, on a minimal store with Core's multi-cursor S14 semantics (`icm3-s14-log`).
 *   - entries: skeletons keep every field but the content leaves, record presence, and throw
 *     `IcmV2UnloadedBody` on an unloaded leaf;
 *   - the cold build captures S14 first: a row inserted in any of the three gaps (capture/census,
 *     census/batches, batches/final pull) and an old row updated between batches all reach the index;
 *     a removal resets and the build is discarded, never published;
 *   - retention: in-progress builds count against the budget, the per-index limit holds while
 *     building, idle indexes are evicted first, and repeated eviction holds a session;
 *   - demand: section 11.4's D from metadata alone.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import {
    attemptMissed, createMissLedger, createRowIndex, demand, IcmV2UnloadedBody, rowIndexEntry, unloadedLeaves,
    type RowIndexHydrateInput,
} from "../lib/host/v2/row-index"
import { createS14Log } from "./instruments/icm3-s14-log"
import type { View } from "../lib/host/v2/owner-contract"

type Row = { id: string; type: string; seq: number; [field: string]: unknown }
const assistant = (id: string, seq: number, tool = "read", status = "completed"): Row => ({
    id, type: "assistant", seq, agent: "build", model: { providerID: "anthropic", id: "claude" }, finish: "stop",
    time: { created: seq, ...(status === "running" ? {} : { completed: seq + 1 }) },
    content: [
        { type: "text", text: `answer ${id}` },
        { type: "reasoning", text: `thinking ${id}`, native: { signature: "s" }, time: { created: seq, completed: seq } },
        { type: "tool", id: `call_${id}`, name: tool, time: { created: seq }, state: {
            status, input: { path: `${id}.ts` }, metadata: { size: 1 }, ...(status === "completed" ? { content: [{ type: "text", text: `out ${id}` }] } : {}),
        } },
    ],
})
const user = (id: string, seq: number): Row => ({ id, type: "user", seq, text: `prompt ${id}`, time: { created: seq } })

function store(initial: Row[], options: { omitThrough?: number } = {}) {
    const rows = new Map(initial.map((row) => [row.id, row]))
    const ordered = () => [...rows.values()].sort((a, b) => a.seq - b.seq)
    const log = createS14Log(() => ordered().map((row) => ({ seq: row.seq, message: row as any })))
    const calls = { bodies: 0, ids: 0, captures: 0 }
    let revision = 1
    const view = (): View => ({
        revision: revision++, owner: "icm", enrolledSeq: 0, template: null, commits: [],
        records: options.omitThrough === undefined ? [] : [{ id: "omit", kind: "omit", targets: [], createdSeq: 1, supersedes: [], masked: false,
            record: { id: "omit", kind: "omit", intervals: [{ lo: 2, hi: options.omitThrough }] } }] as any,
        population: { boundary: 0, skipped: [] },
        rows: ordered().map((row) => ({ seq: row.seq, id: row.id as any, type: row.type as any, keepOnly: false })),
    })
    const hooks: { capture?: () => void; view?: () => void; bodies?: (batch: number) => void; final?: () => void } = {}
    let batch = 0
    const source = createRowIndex({
        changes: async (input) => { if (input.after !== undefined) hooks.final?.(); return log.changes(input) as any },
        changesRevision: async (input) => { calls.captures++; const result = await log.changesRevision(input); hooks.capture?.(); return result },
        bodies: async (_session, ids) => {
            calls.bodies++; calls.ids += ids.length; hooks.bodies?.(batch++)
            return ids.flatMap((id) => rows.has(id) ? [structuredClone(rows.get(id)!)] : [])
        },
        logger: { forSession: () => ({ debug() {}, warn() {}, info() {}, error() {} }) } as any,
    })
    const input = (sessionID = "ses_s2_unit"): RowIndexHydrateInput => ({
        sessionID: sessionID as any,
        view: async () => { const value = view(); hooks.view?.(); return value },
        select: () => "latest", demand: {}, check: () => {},
    })
    return { rows, source, input, hooks, calls, insert: (row: Row) => rows.set(row.id, row) }
}
const history = (count: number) => [user("u0", 1), ...Array.from({ length: count }, (_, n) => assistant(`a${n}`, n + 2))]

test("S2 entry: an assistant skeleton keeps every other field, records leaf presence and throws on an unloaded leaf", () => {
    const row = assistant("a1", 5)
    const entry = rowIndexEntry(structuredClone(row), 5)
    assert.equal(entry.seq, 5)
    assert.equal(entry.toolDemand, false)
    assert.equal(entry.unsettled, false)
    const skeleton = entry.row as any
    assert.equal(skeleton.finish, "stop")
    assert.deepEqual(skeleton.model, row.model)
    assert.deepEqual(unloadedLeaves(skeleton.content[0]), ["text"])
    assert.deepEqual(unloadedLeaves(skeleton.content[1]), ["text", "native"])
    assert.deepEqual(unloadedLeaves(skeleton.content[2].state), ["input", "metadata", "content"])
    assert.equal(skeleton.content[1].time.completed, 5, "kept fields stay readable")
    assert.equal(skeleton.content[2].state.status, "completed")
    assert.throws(() => skeleton.content[0].text, IcmV2UnloadedBody)
    assert.throws(() => ({ ...skeleton.content[2].state }), IcmV2UnloadedBody, "even a copy of an unloaded leaf is a miss")
    // Absent leaves are not "unloaded": a running tool without content records only what it had.
    const running = rowIndexEntry(assistant("a2", 6, "read", "running"), 6)
    assert.deepEqual(unloadedLeaves((running.row as any).content[2].state), ["input", "metadata"])
    assert.equal(running.unsettled, true)
    assert.equal(rowIndexEntry(assistant("a3", 7, "subagent"), 7).toolDemand, true, "native task binding, any status")
    assert.equal(rowIndexEntry(assistant("a4", 8, "compress"), 8).toolDemand, true, "ICM management call")
    const other = rowIndexEntry(user("u1", 9), 9)
    assert.equal(other.row, undefined, "every other row type is fetched in full on each action")
    // A thrown unloaded body is a miss even with no ledger entry.
    assert.equal(attemptMissed(createMissLedger(), new IcmV2UnloadedBody("a1", "content.0.text")), true)
    assert.equal(attemptMissed(createMissLedger(), new Error("ordinary")), false)
    assert.equal(attemptMissed(createMissLedger(), Object.assign(new Error("wrapped"), { cause: new IcmV2UnloadedBody("a1", "x") })), true)
})

for (const gap of ["capture-census", "census-batches", "batches-final"] as const)
    test(`S2 cold build: a row inserted between ${gap} reaches the published index`, async () => {
        const s = store(history(150), { omitThrough: 140 })
        const late = assistant("late", 500)
        if (gap === "capture-census") s.hooks.capture = () => s.insert(late)
        if (gap === "census-batches") s.hooks.view = () => { s.insert(late); s.hooks.view = undefined }
        if (gap === "batches-final") s.hooks.final = () => { s.insert(late); s.hooks.final = undefined }
        const first = await s.source.hydrate(s.input())
        assert.ok(first, "the build publishes")
        assert.ok(s.source.entries("ses_s2_unit")!.has("late"), "complete index: no permanently missed row")
        assert.equal(s.source.stats().builds, 1)
        const before = s.calls.ids
        const next = await s.source.hydrate(s.input())
        assert.ok(next)
        assert.ok(next.rows.some((row) => row.id === "late"))
        assert.equal(s.source.stats().builds, 1, "the next action is incremental")
        assert.ok(s.calls.ids - before < 150, "the next action reads only its demand, not every row")
    })

test("S2 cold build: an old row updated between batches is merged at its stored seq with its new content", async () => {
    const s = store(history(300))
    s.hooks.bodies = (batch) => {
        if (batch !== 1) return
        // a0 was in the first batch; it now gains a native task launch.
        s.rows.set("a0", { ...assistant("a0", 2, "subagent"), seq: 2 })
    }
    assert.ok(await s.source.hydrate(s.input()))
    const entry = s.source.entries("ses_s2_unit")!.get("a0")!
    assert.equal(entry.seq, 2)
    assert.equal(entry.toolDemand, true, "the final pull's re-read replaced the stale census entry")
})

test("S2 cold build: a removal during the build resets it; nothing partial is published and the next action rebuilds", async () => {
    const s = store(history(200))
    s.hooks.bodies = (batch) => { if (batch === 1) s.rows.delete("a5") }
    assert.equal(await s.source.hydrate(s.input()), undefined, "this action takes the full read")
    assert.equal(s.source.entries("ses_s2_unit"), undefined, "a partial baseline is never published")
    assert.equal(s.source.stats().resets, 1)
    s.hooks.bodies = undefined
    assert.ok(await s.source.hydrate(s.input()), "the next action builds again, capture first")
    assert.equal(s.source.stats().builds, 1)
    // A removal after publication resets the refresh: the index drops and that action reads in full.
    s.rows.delete("a6")
    assert.equal(await s.source.hydrate(s.input()), undefined)
    assert.equal(s.source.entries("ses_s2_unit"), undefined)
})

test("S2 cold build yields between batches; batches stay within their bounds", async () => {
    const s = store(history(2000))
    let turns = 0
    const ticker = setInterval(() => { turns++ }, 0)
    try { assert.ok(await s.source.hydrate(s.input())) } finally { clearInterval(ticker) }
    const stats = s.source.stats()
    assert.ok(stats.buildBatches > 2, "the census is read in batches")
    assert.ok(turns > 0, "other work ran between batches")
})

test("S2 retention: in-progress builds count against the budget; the per-index limit holds while building", async () => {
    const s = store(history(120))
    const bytes = rowIndexEntry(assistant("a0", 2), 2).bytes * 121
    const manager = (budgetBytes: number) => createRowIndex({
        changes: s.source.changes, changesRevision: async () => ({ revision: await s.source.capture("ses_log" as any) }),
        bodies: async (_s, ids) => ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : []),
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any, budgetBytes,
    })
    // Room for four indexes of this size (the per-index limit is a quarter of the budget).
    const shared = manager(Math.ceil(bytes * 1.2 * 4))
    const sessions = ["s1", "s2", "s3", "s4", "s5", "s6"]
    const results = await Promise.all(sessions.map((id) => shared.hydrate(s.input(id))))
    assert.ok(results.every(Boolean) || shared.stats().buildDeclines > 0)
    const retained = sessions.filter((id) => shared.entries(id)).length
    assert.ok(retained <= 4, `concurrent builders cannot all keep the same free budget (retained ${retained})`)
    assert.ok(shared.stats().buildDeclines + shared.stats().evictions >= 2)
    assert.ok(shared.stats().retainedBytes <= Math.ceil(bytes * 1.2 * 4), "the budget declines rather than overshoots")
    // Idle eviction: a declined session builds later by evicting the least-recently-used idle index.
    const evictions = shared.stats().evictions
    const absent = sessions.find((id) => !shared.entries(id))!
    assert.ok(await shared.hydrate(s.input(absent)))
    assert.ok(shared.entries(absent))
    assert.ok(shared.stats().evictions > evictions, "room came from an idle index, never by overshooting")
    // A per-index limit below one session's size declines while building, before retaining it.
    const small = manager(Math.floor(bytes / 2))
    assert.equal(await small.hydrate(s.input("ses_small")), undefined)
    assert.equal(small.stats().oversized, 1)
    assert.equal(small.stats().retainedBytes, 0)
    assert.equal(small.available("ses_small"), false, "an oversized session stays on the full read")
})
test("S2 retention: a session evicted twice within the window is held on the full read", async () => {
    const s = store(history(60))
    const size = rowIndexEntry(assistant("a0", 2), 2).bytes * 61
    let clock = 0
    const manager = createRowIndex({
        changes: s.source.changes, changesRevision: async () => ({ revision: await s.source.capture("ses_log" as any) }),
        bodies: async (_s, ids) => ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : []),
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any, budgetBytes: Math.ceil(size * 1.1 * 4), now: () => clock,
    })
    for (let round = 0; round < 2; round++) {
        clock += 1000
        assert.ok(await manager.hydrate(s.input("ses_hot")))
        for (let k = 0; k < 4; k++) {
            clock += 1000
            assert.ok(await manager.hydrate(s.input(`ses_other_${round}_${k}`)))
        }
        assert.equal(manager.entries("ses_hot"), undefined, `round ${round}: the idle ses_hot was the least recently used`)
    }
    assert.ok(manager.stats().thrashHolds >= 1)
    assert.equal(manager.available("ses_hot"), false, "a session evicted twice in the window is not rebuilt")
    clock += 11 * 60_000
    assert.equal(manager.available("ses_hot"), true, "the hold expires after its window")
})
test("S2 demand: section 11.4's D from metadata alone", () => {
    const view = {
        revision: 1, template: null, commits: [], population: { boundary: 2, skipped: [9] },
        rows: [
            { seq: 1, id: "a1", type: "assistant" }, { seq: 2, id: "u2", type: "user" }, { seq: 3, id: "a3", type: "assistant" },
            { seq: 4, id: "a4", type: "assistant" }, { seq: 5, id: "a5", type: "assistant" }, { seq: 6, id: "a6", type: "assistant" },
            { seq: 7, id: "a7", type: "assistant" }, { seq: 8, id: "a8", type: "assistant" }, { seq: 9, id: "a9", type: "assistant" },
            { seq: 10, id: "a10", type: "assistant" }, { seq: 11, id: "a11", type: "assistant" },
        ],
        records: [
            { id: "omit1", kind: "omit", masked: false, meta: { blockId: 1 }, record: { id: "omit1", kind: "omit", intervals: [{ lo: 1, hi: 8 }], keep: ["a5"] } },
            { id: "omit2", kind: "omit", masked: false, meta: { blockId: 2 }, record: { id: "omit2", kind: "omit", intervals: [{ lo: 9, hi: 10 }] } },
            { id: "rep", kind: "replace", masked: false, record: { id: "rep", kind: "replace", field: "tool.output", target: { messageID: "a4", callID: "c" }, value: "x" } },
            { id: "old", kind: "omit", masked: false, retired: { reason: "owner", rev: 1 }, record: { id: "old", kind: "omit", intervals: [{ lo: 11, hi: 11 }] } },
        ],
    } as unknown as View
    const entries = new Map([3, 4, 5, 6, 7, 8, 9, 10, 11].map((seq) => [`a${seq}`, rowIndexEntry(assistant(`a${seq}`, seq, seq === 6 ? "subagent" : "read"), seq)]))
    entries.set("a1", rowIndexEntry(assistant("a1", 1), 1))
    const wanted = new Set(demand(view, entries, { prepared: [{ lo: 7, hi: 7 }], stagedBlockIds: new Set([2]) }, new Set(["a8"])))
    assert.deepEqual([...wanted].sort(), ["a1", "a10", "a11", "a4", "a5", "a6", "a7", "a8", "a9", "u2"].sort())
    // a1: outside the population; u2: not assistant; a4: a replace target; a5: kept; a6: task launch;
    // a7: last prepared interval; a8: changed; a9: skipped and staged; a10: staged block; a11: retired omission.
    assert.equal(wanted.has("a3"), false, "an omitted, settled, unchanged ordinary row stays a skeleton")
})

/** A collectable-or-not witness (review F3): `--expose-gc` set at runtime, gc reached through a fresh context. */
async function collect() {
    const v8 = await import("node:v8"), vm = await import("node:vm")
    v8.setFlagsFromString("--expose-gc")
    const gc = vm.runInNewContext("gc") as () => void
    for (let pass = 0; pass < 4; pass++) { await new Promise<void>((resolve) => setImmediate(resolve)); gc() }
}
test("S2 retention (F3): an evicted, disabled or reset index is collectable after a refresh; distinct-session churn keeps only what the budget holds", async () => {
    const s = store(history(40))
    const size = rowIndexEntry(assistant("a0", 2), 2).bytes * 41
    const manager = createRowIndex({
        changes: s.source.changes, changesRevision: async () => ({ revision: await s.source.capture("ses_log" as any) }),
        bodies: async (_s, ids) => ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : []),
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any, budgetBytes: Math.ceil(size * 1.3 * 4),
    })
    // A refreshed then disabled index: its refresh job's value must not keep the entries reachable.
    assert.ok(await manager.hydrate(s.input("ses_disabled")))
    s.insert(assistant("late", 100))
    assert.ok(await manager.fresh("ses_disabled" as any))
    const disabled = new WeakRef(manager.entries("ses_disabled")!)
    manager.disable("ses_disabled", "test")
    await collect()
    assert.equal(disabled.deref(), undefined, "a disabled index's entries are released, not held by its settled refresh")
    // Distinct-session churn past the budget: every evicted index is released.
    const refs: WeakRef<object>[] = []
    for (let k = 0; k < 12; k++) {
        const sid = `ses_churn_${k}`
        assert.ok(await manager.hydrate(s.input(sid)))
        assert.ok(await manager.fresh(sid as any))
        refs.push(new WeakRef(manager.entries(sid)!))
    }
    await collect()
    const alive = refs.filter((ref) => ref.deref() !== undefined).length
    const published = Array.from({ length: 12 }, (_, k) => manager.entries(`ses_churn_${k}`)).filter(Boolean).length
    assert.ok(manager.stats().evictions >= 6, `the churn really evicted (${manager.stats().evictions})`)
    assert.equal(alive, published, `only the indexes the budget still publishes are reachable (${alive} reachable, ${published} published)`)
    assert.ok(published <= 6, `the budget bounds what stays published (${published})`)
})
test("S2 cold build (F4): one producer per session; waiters on a failed build decline; a disable during the final boundary view supersedes it", async () => {
    const s = store(history(20))
    let captures = 0, release!: () => void, resetNext = true
    const held = new Promise<void>((resolve) => { release = resolve })
    const manager = createRowIndex({
        changes: async (input) => {
            if (input.after !== undefined && resetNext) { resetNext = false; await held; return { revision: "x", reset: true, entries: [] } }
            return s.source.changes(input)
        },
        changesRevision: async () => { captures++; return { revision: await s.source.capture("ses_log" as any) } },
        bodies: async (_s, ids) => ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : []),
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any,
    })
    const waiting = [manager.hydrate(s.input("ses_one")), manager.hydrate(s.input("ses_one")), manager.hydrate(s.input("ses_one"))]
    await new Promise<void>((resolve) => setImmediate(resolve))
    release()
    assert.deepEqual(await Promise.all(waiting), [undefined, undefined, undefined], "the failed build produced nothing for anyone")
    assert.equal(captures, 1, "one producer: the waiters consumed its outcome instead of starting builders")
    assert.equal(manager.stats().retainedBytes, 0, "no reservation survives")
    assert.ok(await manager.hydrate(s.input("ses_one")), "a later action produces once more")
    assert.equal(captures, 2)
    // A disable during the build's final boundary view (its last await) supersedes the build.
    let views = 0
    const input: RowIndexHydrateInput = { ...s.input("ses_two"),
        view: async (boundary) => {
            const value = await s.input("ses_two").view(boundary)
            if (++views === 2) manager.disable("ses_two", "test")
            return value
        },
        select: (newest) => newest ? { providerID: "anthropic", id: "claude" } as any : "latest" }
    assert.equal(await manager.hydrate(input), undefined, "the superseded build publishes nothing")
    assert.equal(views, 2, "test premise: the final boundary view ran")
    assert.equal(manager.entries("ses_two"), undefined)
})