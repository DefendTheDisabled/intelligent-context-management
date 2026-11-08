/**
 * Cost fix S2 (D1 design checkpoint section 11, reviews 75ab9f6f and 56aef12e) and its seeding form (after
 * the C1 re-measure): the stored-row index's own contract, on a minimal store with Core's multi-cursor S14
 * semantics (`icm3-s14-log`).
 *   - entries: skeletons keep every field but the content leaves, record presence, and throw
 *     `IcmV2UnloadedBody` on an unloaded leaf;
 *   - seeding captures S14 first: an action with no index captures and declines, its full read (rows, then
 *     view) seeds the entries, and the delta since the capture is merged by ID. A row inserted in any gap
 *     (capture/read, read/view, view/final pull) and an old row updated after the read all reach the index;
 *     a removal discards the seed, never published; the seed reads no history of its own;
 *   - retention: finishing seeds count against the budget, the per-index limit holds before retaining,
 *     idle indexes are evicted first, and repeated eviction holds a session;
 *   - demand: section 11.4's D from metadata alone.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import {
    attemptMissed, createMissLedger, createRowIndex, createRowIndexPool, demand, IcmV2UnloadedBody, processRowIndexPool, ROW_INDEX_DEFAULTS, rowIndexEntry, unloadedLeaves,
    type RowIndexHydrateInput, type RowIndexPool, type RowIndexSeedTicket, type RowSource,
} from "../lib/host/v2/row-index"
import { createS14Log } from "./instruments/icm3-s14-log"
import type { View } from "../lib/host/v2/owner-contract"

/** The store's full read, as `readPolicyView`'s full path makes it: every stored row, decoded. */
type Seeding = RowIndexHydrateInput & { readonly full: () => Promise<readonly unknown[]> }
/** Seeding, in production order: the action with no published index captures S14 and declines (it gets
 * a ticket); its full read reads every row, then its view; those seed the index; this awaits the seed's
 * delta merge and reports whether it published. */
async function built(source: RowSource, input: Seeding): Promise<boolean> {
    let ticket: RowIndexSeedTicket | undefined
    assert.equal(await source.hydrate({ ...input, onSeedTicket: (value) => { ticket = value } }), undefined,
        "an action with no published index declines to the full read")
    if (!ticket) return false
    const raw = await input.full()
    source.seed(input.sessionID, raw, await input.view("latest"), ticket)
    await source.pending(input.sessionID)
    return source.published(input.sessionID)
}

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
    const hooks: { capture?: () => void; full?: () => void; view?: () => void; bodies?: (call: number) => void; final?: () => void } = {}
    let call = 0
    const source = createRowIndex({
        changes: async (input) => { if (input.after !== undefined) hooks.final?.(); return log.changes(input) as any },
        changesRevision: async (input) => { calls.captures++; const result = await log.changesRevision(input); hooks.capture?.(); return result },
        bodies: async (_session, ids) => {
            calls.bodies++; calls.ids += ids.length; hooks.bodies?.(call++)
            return ids.flatMap((id) => rows.has(id) ? [structuredClone(rows.get(id)!)] : [])
        },
        logger: { forSession: () => ({ debug() {}, warn() {}, info() {}, error() {} }) } as any,
    })
    const input = (sessionID = "ses_s2_unit"): Seeding => ({
        sessionID: sessionID as any,
        view: async () => { const value = view(); hooks.view?.(); return value },
        select: () => "latest", demand: {}, check: () => {},
        full: async () => { const all = ordered().map((row) => structuredClone(row)); hooks.full?.(); return all },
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
    // Cost fix D4 trim: one shared getter per leaf name (no per-entry closure), still naming the
    // exact row and leaf that was missed.
    const twin = rowIndexEntry(structuredClone(assistant("a9", 9)), 9).row as any
    assert.equal(Object.getOwnPropertyDescriptor(skeleton.content[0], "text")!.get, Object.getOwnPropertyDescriptor(twin.content[0], "text")!.get)
    assert.equal(Object.getOwnPropertyDescriptor(skeleton.content[2].state, "input")!.get, Object.getOwnPropertyDescriptor(twin.content[2].state, "input")!.get)
    assert.throws(() => twin.content[2].state.metadata, (error: any) => error instanceof IcmV2UnloadedBody && /a9/.test(error.message) && /content\.2\.state\.metadata/.test(error.message))
    assert.equal(unloadedLeaves(skeleton.content[0]), unloadedLeaves(twin.content[0]), "one shared leaf list per leaf set")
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


for (const gap of ["capture-read", "read-view", "view-final"] as const)
    test(`S2 seeding: a row inserted between ${gap} reaches the published index`, async () => {
        const s = store(history(150), { omitThrough: 140 })
        const late = assistant("late", 500)
        if (gap === "capture-read") s.hooks.capture = () => { s.insert(late); s.hooks.capture = undefined }
        if (gap === "read-view") s.hooks.full = () => { s.insert(late); s.hooks.full = undefined }
        if (gap === "view-final") s.hooks.final = () => { s.insert(late); s.hooks.final = undefined }
        assert.ok(await built(s.source, s.input()), "the seed publishes")
        assert.ok(s.source.entries("ses_s2_unit")!.has("late"), "complete index: no permanently missed row")
        assert.equal(s.source.stats().builds, 1)
        const before = s.calls.ids
        const next = await s.source.hydrate(s.input())
        assert.ok(next)
        assert.ok(next.rows.some((row) => row.id === "late"))
        assert.equal(s.source.stats().builds, 1, "the next action is incremental")
        assert.ok(s.calls.ids - before < 150, "the next action reads only its demand, not every row")
    })

test("S2 seeding: an old row updated after the full read is merged at its stored seq with its new content", async () => {
    const s = store(history(300))
    // a0 was read by the full read; it now gains a native task launch.
    s.hooks.full = () => { s.rows.set("a0", { ...assistant("a0", 2, "subagent"), seq: 2 }); s.hooks.full = undefined }
    assert.ok(await built(s.source, s.input()))
    const entry = s.source.entries("ses_s2_unit")!.get("a0")!
    assert.equal(entry.seq, 2)
    assert.equal(entry.toolDemand, true, "the final pull's re-read replaced the stale entry")
})

test("S2 seeding: a removal discards the seed; nothing partial is published and the next action seeds again", async () => {
    for (const when of ["read-view", "view-final"] as const) {
        const s = store(history(200))
        // read-view: the row was read but is gone from the view; view-final: S14 resets the final pull.
        if (when === "read-view") s.hooks.full = () => { s.rows.delete("a5"); s.hooks.full = undefined }
        else s.hooks.view = () => { s.rows.delete("a5"); s.hooks.view = undefined }
        assert.equal(await built(s.source, s.input()), false, `${when}: the seed is discarded; actions keep the full read`)
        assert.equal(s.source.entries("ses_s2_unit"), undefined, `${when}: a partial index is never published`)
        assert.equal(s.source.stats().retainedBytes, 0, `${when}: no reservation survives`)
        if (when === "view-final") assert.equal(s.source.stats().resets, 1)
        assert.ok(await built(s.source, s.input()), `${when}: the next action seeds again, capture first`)
        assert.equal(s.source.stats().builds, 1)
        // A removal after publication resets the refresh: the index drops and that action reads in full.
        s.rows.delete("a6")
        assert.equal(await s.source.hydrate(s.input()), undefined)
        assert.equal(s.source.entries("ses_s2_unit"), undefined)
    }
})

test("S2 seeding reads no history of its own: only the delta since its capture", async () => {
    const s = store(history(2000))
    assert.ok(await built(s.source, s.input()))
    assert.equal(s.calls.bodies, 0, "an unchanged session: the seed read no body at all")
    assert.equal(s.source.entries("ses_s2_unit")!.size, 2001)
    // With one row changed after the read, the seed reads exactly that row.
    const t = store(history(2000))
    t.hooks.full = () => { t.insert(assistant("late", 5000)); t.hooks.full = undefined }
    assert.ok(await built(t.source, t.input()))
    assert.deepEqual([t.calls.bodies, t.calls.ids], [1, 1], "one delta re-read of the one changed row")
})

test("S2 seeding: a ticket seeds only the index and lifetime that issued it", async () => {
    const s = store(history(40))
    let ticket: RowIndexSeedTicket | undefined
    await s.source.hydrate({ ...s.input(), onSeedTicket: (value) => { ticket = value } })
    assert.ok(ticket)
    const raw = await s.input().full(), view = await s.input().view("latest")
    // A lifecycle drop after the capture: the ticket's lifetime ended, so its read seeds nothing.
    s.source.drop("ses_s2_unit", "lifecycle")
    s.source.seed("ses_s2_unit", raw, view, ticket!)
    assert.equal(s.source.pending("ses_s2_unit"), undefined)
    assert.equal(s.source.published("ses_s2_unit"), false)
    // A ticket the index never issued (or one already used) seeds nothing either.
    let fresh: RowIndexSeedTicket | undefined
    await s.source.hydrate({ ...s.input(), onSeedTicket: (value) => { fresh = value } })
    s.source.seed("ses_s2_unit", raw, view, { ...fresh! })
    assert.equal(s.source.pending("ses_s2_unit"), undefined, "a copy is not the issued ticket")
    // A second action that finds the ticket reuses it (its read starts after that capture): one capture.
    const captures = s.calls.captures
    let again: RowIndexSeedTicket | undefined
    await s.source.hydrate({ ...s.input(), onSeedTicket: (value) => { again = value } })
    assert.equal(again, fresh, "the existing capture is reused, never replaced")
    assert.equal(s.calls.captures, captures)
    s.source.seed("ses_s2_unit", await s.input().full(), await s.input().view("latest"), again!)
    await s.source.pending("ses_s2_unit")
    assert.ok(s.source.published("ses_s2_unit"))
})

test("S2 retention: finishing seeds count against the budget; the per-index limit holds before retaining", async () => {
    const s = store(history(120))
    const bytes = rowIndexEntry(assistant("a0", 2), 2).bytes * 121
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    const manager = (budgetBytes: number, gated = false) => createRowIndex({
        changes: async (input) => { if (gated && input.after !== undefined) await gate; return s.source.changes(input) },
        changesRevision: async () => ({ revision: await s.source.capture("ses_log" as any) }),
        bodies: async (_s, ids) => ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : []),
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any, budgetBytes,
    })
    // Room for four indexes of this size (the per-index limit is a quarter of the budget).
    const shared = manager(Math.ceil(bytes * 1.2 * 4), true)
    const sessions = ["s1", "s2", "s3", "s4", "s5", "s6"]
    // Six actions at once each seed; their delta pulls are held, so all six are finishing together.
    const tickets = new Map<string, RowIndexSeedTicket>()
    for (const id of sessions) await shared.hydrate({ ...s.input(id), onSeedTicket: (value) => { tickets.set(id, value) } })
    for (const id of sessions) shared.seed(id, await s.input(id).full(), await s.input(id).view("latest"), tickets.get(id)!)
    assert.ok(shared.stats().seeds <= 4, `concurrent seeds cannot all reserve the same free budget (${shared.stats().seeds} started)`)
    assert.ok(shared.stats().buildDeclines >= 2)
    open()
    await Promise.all(sessions.map((id) => shared.pending(id)))
    const retained = sessions.filter((id) => shared.entries(id)).length
    assert.ok(retained <= 4, `retained ${retained}`)
    assert.ok(shared.stats().retainedBytes <= Math.ceil(bytes * 1.2 * 4), "the budget declines rather than overshoots")
    // Idle eviction: a declined session seeds later by evicting the least-recently-used idle index.
    const evictions = shared.stats().evictions
    const absent = sessions.find((id) => !shared.entries(id))!
    assert.ok(await built(shared, s.input(absent)))
    assert.ok(shared.entries(absent))
    assert.ok(shared.stats().evictions > evictions, "room came from an idle index, never by overshooting")
    // A per-index limit below one session's size declines before retaining it.
    const small = manager(Math.floor(bytes / 2))
    assert.equal(await built(small, s.input("ses_small")), false)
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
        assert.ok(await built(manager, s.input("ses_hot")))
        for (let k = 0; k < 4; k++) {
            clock += 1000
            assert.ok(await built(manager, s.input(`ses_other_${round}_${k}`)))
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
    assert.ok(await built(manager, s.input("ses_disabled")))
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
        assert.ok(await built(manager, s.input(sid)))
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

test("S2 seeding (F4): one producer per session; actions during a finishing seed decline; a reset seed publishes nothing and a disable supersedes one", async () => {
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
    let ticket: RowIndexSeedTicket | undefined
    assert.equal(await manager.hydrate({ ...s.input("ses_one"), onSeedTicket: (value) => { ticket = value } }), undefined)
    manager.seed("ses_one", await s.input("ses_one").full(), await s.input("ses_one").view("latest"), ticket!)
    assert.ok(manager.pending("ses_one"), "the seed is finishing (its delta pull is held)")
    const offered: unknown[] = []
    const waiting = [1, 2, 3].map(() => manager.hydrate({ ...s.input("ses_one"), onSeedTicket: (value) => { offered.push(value) } }))
    assert.deepEqual(await Promise.all(waiting), [undefined, undefined, undefined], "no action waits: each takes the full read")
    assert.equal(offered.length, 0, "one producer: actions during a finishing seed get no ticket")
    release()
    await manager.pending("ses_one")
    assert.equal(manager.published("ses_one"), false, "the reset seed produced nothing")
    assert.equal(captures, 1, "one producer, one capture")
    assert.equal(manager.stats().retainedBytes, 0, "no reservation survives")
    assert.ok(await built(manager, s.input("ses_one")), "a later action seeds once more")
    assert.equal(captures, 2)
    // A disable while a seed is finishing supersedes it.
    let gate!: () => void
    const blocked = new Promise<void>((resolve) => { gate = resolve })
    const other = createRowIndex({
        changes: async (input) => { if (input.after !== undefined) await blocked; return s.source.changes(input) },
        changesRevision: async () => ({ revision: await s.source.capture("ses_log" as any) }),
        bodies: async (_s, ids) => ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : []),
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any,
    })
    let second: RowIndexSeedTicket | undefined
    await other.hydrate({ ...s.input("ses_two"), onSeedTicket: (value) => { second = value } })
    other.seed("ses_two", await s.input("ses_two").full(), await s.input("ses_two").view("latest"), second!)
    other.disable("ses_two", "test")
    gate()
    await other.pending("ses_two")
    assert.equal(other.entries("ses_two"), undefined, "the superseded seed publishes nothing")
    assert.equal(other.stats().retainedBytes, 0)
})

/** Recheck SH2 helpers: managers over one store, with optional per-session body and delta-pull gates. */
function managers(s: ReturnType<typeof store>) {
    const gates = new Map<string, Promise<void>>(), reached = new Map<string, number>(), finals = new Map<string, Promise<void>>()
    const make = (pool?: RowIndexPool, budgetBytes?: number) => createRowIndex({
        changes: async (input) => { if (input.after !== undefined) await finals.get(input.sessionID); return s.source.changes(input) },
        changesRevision: async () => ({ revision: await s.source.capture("ses_log" as any) }),
        bodies: async (sid, ids) => {
            reached.set(sid, (reached.get(sid) ?? 0) + 1)
            await gates.get(sid)
            return ids.flatMap((id) => s.rows.has(id) ? [structuredClone(s.rows.get(id)!)] : [])
        },
        logger: { forSession: () => ({ debug() {}, warn() {} }) } as any, pool, budgetBytes,
    })
    return { make, gates, reached, finals }
}
const until = async (ready: () => boolean) => {
    for (let n = 0; n < 2000 && !ready(); n++) await new Promise<void>((resolve) => setImmediate(resolve))
    assert.ok(ready(), "test premise: the interleaving point was reached")
}
async function indexBytes(s: ReturnType<typeof store>) {
    const probe = managers(s).make(undefined, 1 << 30)
    assert.ok(await built(probe, s.input("ses_probe")))
    const bytes = probe.stats().retainedBytes
    probe.dispose()
    return bytes
}

test("S2 recheck SH2: activations in one process share one budget; a builder evicts another activation's idle index", async () => {
    const s = store(history(120)), { make } = managers(s), bytes = await indexBytes(s)
    // Room for four indexes; the per-index limit (a quarter) is 1.1 of one.
    const budget = Math.ceil(bytes * 1.1 * 4)
    const pool = createRowIndexPool(budget), a = make(pool), b = make(pool)
    for (const id of ["a1", "a2", "a3", "a4"]) assert.ok(await built(a, s.input(id)))
    assert.ok(await built(b, s.input("b1")), "activation B builds")
    assert.equal(a.stats().evictions, 1, "by evicting activation A's least-recently-used idle index")
    assert.equal(a.entries("a1"), undefined)
    assert.ok(a.stats().retainedBytes + b.stats().retainedBytes <= budget, "the process total stays within one budget")
    // Control: the old per-activation budgets keep everything, past one budget in total.
    const c = make(createRowIndexPool(budget)), d = make(createRowIndexPool(budget))
    for (const id of ["c1", "c2", "c3", "c4"]) assert.ok(await built(c, s.input(id)))
    assert.ok(await built(d, s.input("d1")))
    assert.equal(c.stats().evictions, 0)
    assert.ok(c.stats().retainedBytes + d.stats().retainedBytes > budget, "control: separate budgets overshoot the process total")
    // Production: activations created with neither a pool nor a budget join the one process pool.
    const before = processRowIndexPool().members.size
    const e = make(), f = make()
    assert.equal(processRowIndexPool().members.size, before + 2)
    assert.equal(processRowIndexPool(), processRowIndexPool(), "one pool, held by the process coordination holder")
    e.dispose(); f.dispose()
    assert.equal(processRowIndexPool().members.size, before, "a disposed activation leaves the pool")
    for (const m of [a, b, c, d]) m.dispose()
})


test("S2 recheck SH2: a finishing seed holds its reservation until it publishes", async () => {
    const s = store(history(120)), { make, gates, reached, finals } = managers(s), bytes = await indexBytes(s)
    const budget = Math.ceil(bytes * 1.1 * 4), pool = createRowIndexPool(budget), m = make(pool)
    for (const id of ["p1", "p2", "p3"]) assert.ok(await built(m, s.input(id)))
    // Pin them: an action in flight on each (blocked in its demand read) makes them non-evictable.
    let open!: () => void
    const pin = new Promise<void>((resolve) => { open = resolve })
    const pinned = ["p1", "p2", "p3"].map((id) => { gates.set(id, pin); reached.set(id, 0); return m.hydrate(s.input(id)) })
    await until(() => ["p1", "p2", "p3"].every((id) => (reached.get(id) ?? 0) > 0))
    // X seeds and waits in its delta pull, before publication.
    let release!: () => void
    finals.set("ses_x", new Promise<void>((resolve) => { release = resolve }))
    let ticket: RowIndexSeedTicket | undefined
    assert.equal(await m.hydrate({ ...s.input("ses_x"), onSeedTicket: (value) => { ticket = value } }), undefined)
    m.seed("ses_x", await s.input("ses_x").full(), await s.input("ses_x").view("latest"), ticket!)
    assert.ok(m.pending("ses_x"), "X is finishing")
    // Y's seed comes while X waits: X's admitted room is still reserved.
    assert.equal(await built(m, s.input("ses_y")), false, "Y declines: X's room is reserved")
    release()
    await m.pending("ses_x")
    assert.ok(m.published("ses_x"), "X publishes")
    open()
    await Promise.all(pinned)
    assert.ok(m.stats().retainedBytes <= budget, `the budget holds (${m.stats().retainedBytes} of ${budget})`)
    m.dispose()
})

test("cold fix: published() is false until a seed publishes; pending() is the finishing seed; a lifecycle drop supersedes it", async () => {
    const s = store(history(60)), { make, finals } = managers(s)
    const m = make(createRowIndexPool(1 << 30))
    assert.equal(m.published("first"), false)
    let release!: () => void
    finals.set("first", new Promise<void>((resolve) => { release = resolve }))
    let ticket: RowIndexSeedTicket | undefined
    assert.equal(await m.hydrate({ ...s.input("first"), onSeedTicket: (value) => { ticket = value } }), undefined)
    m.seed("first", await s.input("first").full(), await s.input("first").view("latest"), ticket!)
    assert.ok(m.pending("first"), "the seed is finishing")
    assert.equal(m.published("first"), false, "not yet published")
    m.drop("first", "lifecycle")
    release()
    await until(() => m.stats().unbuilt === 1)
    assert.equal(m.published("first"), false, "a seed that a lifecycle drop superseded publishes nothing")
    assert.ok(await built(m, s.input("first")), "the next action seeds afresh")
    m.dispose()
})

test("D3 budget recalibration: the pool charges the first index's fixed overhead once while any index is held", async () => {
    const s = store(history(120)), { make } = managers(s), bytes = await indexBytes(s)
    // Room for four indexes (the per-index limit, a quarter, is 1.1 of one); with the overhead, for three.
    const budget = Math.ceil(bytes * 4.4), overhead = Math.ceil(bytes * 0.9)
    const plain = make(createRowIndexPool(budget))
    for (const id of ["p1", "p2", "p3", "p4"]) assert.ok(await built(plain, s.input(id)), "control: without overhead four indexes fit")
    assert.equal(plain.stats().evictions, 0)
    const charged = make(createRowIndexPool(budget, overhead))
    for (const id of ["c1", "c2", "c3", "c4"]) assert.ok(await built(charged, s.input(id)))
    assert.equal(charged.stats().evictions, 1, "the overhead is charged: the fourth evicts an idle index")
    assert.equal(processRowIndexPool().overheadBytes, ROW_INDEX_DEFAULTS.firstIndexOverheadBytes, "the process pool charges the measured overhead")
    plain.dispose(); charged.dispose()
})
/** Gap Phase 2 G5: a cold seed, as the cold restore makes one: the index's own ticket first, then the full read
 * (rows, then view), then `seed` with the no-eviction option; returns whether it published. */
async function coldSeeded(source: RowSource, input: Seeding, options: { evict?: boolean } = { evict: false }, between?: () => void) {
    const ticket = await source.ticket(input.sessionID)
    if (!ticket) return false
    const raw = await input.full()
    between?.()
    source.seed(input.sessionID, raw, await input.view("latest"), ticket, options)
    await source.pending(input.sessionID)
    return source.published(input.sessionID)
}

test("G5: ticket() captures before the read; a row stored after the read reaches the seed; releaseTicket forgets an unused ticket", async () => {
    const s = store(history(40)), { make } = managers(s), m = make(createRowIndexPool(1 << 30))
    // Physically between the cold read and its view (the gap a capture-after-read ordering would lose).
    assert.ok(await coldSeeded(m, s.input("g5"), { evict: false }, () => s.insert(assistant("late", 500))))
    assert.ok(m.entries("g5")?.has("late"), "the catch-up since the capture delivered the later row")
    // An unused ticket is released by identity: a later action captures afresh instead of reusing it.
    const t1 = await m.ticket("g5b" as any)
    assert.ok(t1)
    assert.equal(await m.ticket("g5b" as any), t1, "a minted ticket is reused while unused")
    m.releaseTicket("g5b", t1!)
    const t2 = await m.ticket("g5b" as any)
    assert.ok(t2 && t2 !== t1, "after release a new capture is minted")
    assert.equal(await m.ticket("g5" as any), undefined, "no ticket for a published index")
    m.dispose()
})

test("G5: a cold seed never evicts another index: with no room it declines at the estimate, at measured growth and at the catch-up", async () => {
    // Initial estimate.
    {
        const s = store(history(120)), { make } = managers(s), bytes = await indexBytes(s)
        const pool = createRowIndexPool(Math.ceil(bytes * 1.1 * 4)), m = make(pool)
        for (const id of ["a1", "a2", "a3", "a4"]) assert.ok(await built(m, s.input(id)))
        assert.equal(await coldSeeded(m, s.input("cold")), false, "no room: the cold seed declines")
        assert.equal(m.stats().evictions, 0, "and evicts nothing")
        for (const id of ["a1", "a2", "a3", "a4"]) assert.ok(m.entries(id), `${id} survives`)
        assert.equal(await coldSeeded(m, s.input("ordinary"), {}), true, "control: an ordinary seed evicts to make room")
        assert.equal(m.stats().evictions, 1)
        m.dispose()
    }
    // Catch-up: a small seed fits, then rows stored before its catch-up need more room than is left (but stay
    // within the per-index limit, a quarter of the budget). Four 120-row indexes hold the pool nearly full.
    {
        const s = store(history(120)), { make } = managers(s), bytes = await indexBytes(s)
        for (const evict of [false, true]) {
            const pool = createRowIndexPool(Math.ceil(bytes * 1.1 * 4)), m = make(pool)
            for (const id of ["b1", "b2", "b3", "b4"]) assert.ok(await built(m, s.input(id)))
            const small = store(history(10)), late = managers(small)
            const n = late.make(pool)
            let release!: () => void
            late.finals.set("late", new Promise<void>((resolve) => { release = resolve }))
            const pending = coldSeeded(n, small.input("late"), { evict })
            await until(() => !!n.pending("late"))
            for (let k = 0; k < 60; k++) small.insert(assistant(`grow_${k}`, 1000 + k))
            release()
            const published = await pending
            const evictions = m.stats().evictions + n.stats().evictions
            if (!evict) {
                assert.equal(published, false, "the grown catch-up declines without eviction")
                assert.equal(evictions, 0)
                for (const id of ["b1", "b2", "b3", "b4"]) assert.ok(m.entries(id), `${id} survives`)
            } else {
                assert.equal(published, true, `control: an evicting seed publishes (${JSON.stringify(n.stats())})`)
                assert.ok(evictions >= 1, "control: by evicting at its catch-up")
            }
            m.dispose(); n.dispose()
        }
    }})

test("G5 review c747e685 S2: a cold seed whose constructed size outgrows the remaining room declines without eviction (the measured-growth check)", async () => {
    // Four 120-row indexes nearly fill the pool. The cold seed is ten large user rows: its per-row estimate fits the
    // remaining room, its constructed size does not, and both are under the per-index cap (a quarter of the budget).
    const s = store(history(120)), { make } = managers(s), bytes = await indexBytes(s)
    // A large kept (non-content) field: the index keeps it, so it counts toward the constructed size.
    const bigRows = [user("u0", 1), ...Array.from({ length: 9 }, (_, n) => ({ ...assistant(`big${n}`, n + 2), note: "x".repeat(4000) }))]
    const big = store(bigRows), bigManagers = managers(big)
    const probe = bigManagers.make(undefined, 1 << 30)
    assert.ok(await built(probe, big.input("probe")))
    const constructed = probe.stats().retainedBytes
    probe.dispose()
    const estimate = bigRows.length * ROW_INDEX_DEFAULTS.perRowEstimate
    const remaining = Math.round((estimate + constructed) / 2), budget = 4 * bytes + remaining
    assert.ok(estimate < remaining && remaining < constructed && constructed < budget / 4,
        `test premise: estimate ${estimate} < remaining ${remaining} < constructed ${constructed} < cap ${budget / 4}`)
    for (const evict of [false, true]) {
        const pool = createRowIndexPool(budget), m = make(pool)
        for (const id of ["c1", "c2", "c3", "c4"]) assert.ok(await built(m, s.input(id)))
        const n = bigManagers.make(pool)
        const published = await coldSeeded(n, big.input("grown"), { evict })
        const evictions = m.stats().evictions + n.stats().evictions
        if (!evict) {
            assert.equal(published, false, "declines at the measured-growth check")
            assert.equal(evictions, 0, "with no eviction")
            assert.equal(n.stats().retainedBytes, 0, "and no reservation left")
            for (const id of ["c1", "c2", "c3", "c4"]) assert.ok(m.entries(id), `${id} survives`)
        } else {
            assert.equal(published, true, "control: the evicting seed publishes")
            assert.equal(evictions, 1, "by evicting one idle index")
        }
        m.dispose(); n.dispose()
    }
})
