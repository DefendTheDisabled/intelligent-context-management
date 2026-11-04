import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts, fixtureRows, tokens } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { retirementRestoration, pendingRestorations, restoreRetirementFacts, observeRetirementFacts } from "../lib/host/v2/restoration-facts"
import { ensureAccountingFacts, refreshAccountingFacts, pruneAccountingFacts, observeAccountingCommit, creditAfterReading } from "../lib/host/v2/accounting-facts"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import type { AccountingFacts } from "../lib/host/v2/accounting-facts"
import type { Reading } from "../lib/host/v2/owner-contract"

const id = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const row = (seq: number, name: string): StoredRow => ({ seq, message: decodeRow({
    id: id(name), type: "synthetic", text: `raw body ${name}`, time: { created: seq },
}) })
async function setup() {
    const core = createFake([row(1, "one"), row(2, "two"), row(20, "tail")], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    return core
}
const ledger = (): AccountingFacts => ({ expectedRevision: 0, commits: new Map(), carriers: new Map(), retired: new Set() })
const reading = (revision?: number): Reading => ({ assistantMessageID: id("reading"), seq: 30,
    tokens: tokens(100), ...(revision === undefined ? {} : { revision }) })

test("T-RET facts: only genuinely exposed omit targets survive overlapping omissions", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const committed = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "wide", kind: "omit", intervals: [{ lo: 1, hi: 2 }] },
        { id: "narrow", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(committed.ok, JSON.stringify(committed))
    await core.drive.retire(["wide"])
    const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const restored = await retirementRestoration(view, ["wide"], new Set())
    assert.deepEqual(restored?.targets, [{ messageID: id("two"), field: "row" }])
    assert.equal(restored?.revision, view.revision)
    assert.equal(JSON.stringify(restored).includes("raw body"), false)
    // A repeated/upgraded stamp on an already dead effect is not an exposure.
    assert.equal(await retirementRestoration(view, ["wide"], new Set(["wide"])), null)
})

test("T-RET facts: shared population gate excludes an inapplicable retired unit", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const committed = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "summary", kind: "carrier", anchor: id("one"), text: "own product" },
        { id: "omit", kind: "omit", intervals: [{ lo: 1, hi: 2 }], unit: "summary" },
    ] })
    assert.ok(committed.ok, JSON.stringify(committed))
    await core.drive.retire(["omit"])
    const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const ids = view.records.filter((entry) => entry.retired).map((entry) => entry.id)
    assert.ok(await retirementRestoration(view, ids, new Set()))
    await assert.rejects(retirementRestoration({ ...view, population: undefined }, ids, new Set()),
        /named Core population/)
    // This is a supplied-population control for Core's pure unit gate, not a
    // native compaction/binding witness.
    assert.equal(await retirementRestoration({ ...view, population: {
        boundary: 10, skipped: [],
    } }, ids, new Set()), null)
})

test("T-RET facts: an exposed predecessor is retained by ID, not its old creation revision", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const old = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "old", kind: "carrier", anchor: id("one"), text: "old product" },
    ] })
    assert.ok(old.ok)
    const newer = await core.domain.commit(SESSION, { base: old.revision, author: { kind: "operator" }, records: [
        { id: "new", kind: "carrier", anchor: id("one"), text: "new product" },
    ], supersede: [{ by: "new", ids: ["old"] }] })
    assert.ok(newer.ok)
    await core.drive.retire(["new"])
    const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const restored = await retirementRestoration(view, ["new"], new Set())
    assert.deepEqual(restored?.carriers, ["ctx_old"])
    assert.equal(JSON.stringify(restored).includes("old product"), false)
    const cold = ledger()
    await restoreRetirementFacts(cold, view, reading(newer.revision))
    assert.deepEqual(cold.restorations, [restored])
    assert.deepEqual(pendingRestorations(cold, reading()), [restored])
    assert.deepEqual(pendingRestorations(cold, reading(view.revision - 1)), [restored])
    assert.deepEqual(pendingRestorations(cold, reading(view.revision)), [])
    assert.deepEqual(pendingRestorations(cold, reading(newer.revision)), [restored]) // query did not prune
})

test("T-RET facts: a replaced item needs a typed selector; a metadata-only view refuses", async () => {
    const source = fixtureRows().find((row) => row.message.type === "assistant" &&
        row.message.content.some((item) => item.type === "tool" && !item.executed && item.state.status === "completed"))!
    assert.ok(source)
    assert.equal(source.message.type, "assistant")
    const tool = (source.message as Extract<typeof source.message, { type: "assistant" }>).content
        .find((item) => item.type === "tool" && !item.executed && item.state.status === "completed")!
    assert.equal(tool.type, "tool")
    if (tool.type !== "tool") throw new Error("fixture")
    const core = createFake([source, row(source.seq + 10, "tail")], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const committed = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "replacement", kind: "replace", field: "tool.output", value: "own product",
            target: { messageID: source.message.id, callID: tool.id } },
    ] })
    assert.ok(committed.ok, JSON.stringify(committed))
    await core.drive.retire(["replacement"])
    await assert.rejects(retirementRestoration(await core.domain.view(SESSION, {
        presented: false, boundary: "latest",
    }), ["replacement"], new Set()), /typed record selector/)
    const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const restored = await retirementRestoration(view, ["replacement"], new Set())
    assert.deepEqual(restored?.targets, [{ messageID: source.message.id, field: "tool.output", callID: tool.id }])
})

test("T-RET restart: an earlier content-change stamp survives and clears at its bound reading", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const old = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "a", kind: "carrier", anchor: id("one"), text: "old product" },
        { id: "a-omit", kind: "omit", intervals: [{ lo: 1, hi: 1 }], unit: "a" },
    ] })
    assert.ok(old.ok)
    const newer = await core.domain.commit(SESSION, { base: old.revision, author: { kind: "operator" }, records: [
        { id: "b", kind: "carrier", anchor: id("two"), text: "new product" },
        { id: "b-omit", kind: "omit", intervals: [{ lo: 2, hi: 2 }], unit: "b" },
    ], supersede: [{ by: "b", ids: ["a"] }] })
    assert.ok(newer.ok, JSON.stringify(newer))
    await core.drive.retire(["b-omit"])
    const first = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const alreadyRetired = new Set(first.records.filter((entry) => entry.retired).map((entry) => entry.id))
    assert.deepEqual([...alreadyRetired].sort(), ["b", "b-omit"])
    const previouslyVisible = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
    assert.equal(previouslyVisible.some((message) => message.id === id("two")), true)
    assert.equal(previouslyVisible.some((message) => message.id === id("one")), false)
    // The supplied binding represents the intervening reading. This probes data
    // sufficiency, not Core's real prepared-binding producer or provider usage.
    const between = reading(first.revision)
    await core.drive.retire(["a-omit"])
    const current = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const ids = current.records.filter((entry) => entry.retired?.rev === current.revision).map((entry) => entry.id)
    // A failed first version of this control assumed this stamp was overwritten.
    // The fake preserves a content-changed stamp; only owner/closure stamps can
    // upgrade. That retained fact makes this cold reconstruction possible.
    assert.equal(ids.includes("b-omit"), false)
    assert.equal(current.records.find((entry) => entry.id === "b-omit")!.retired!.rev, first.revision)
    assert.notEqual(current.revision, first.revision)
    const warm = await retirementRestoration(current, ids, alreadyRetired)
    assert.deepEqual(warm?.targets, [{ messageID: id("one"), field: "row" }])
    const cold = ledger()
    await restoreRetirementFacts(cold, current, between)
    assert.deepEqual(cold.restorations, [warm])
    assert.equal(current.commits.some((commit) => commit.revision === first.revision), false)
})

test("T-RET cold rewind: a later-created omit and its owner retirement are not applied at the earlier event", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const original = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "first", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(original.ok)
    const value = createIcmV2SessionState()
    refreshAccountingFacts(value, await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" }))
    await core.drive.retire(["first"])
    const atEvent = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const event = { type: "retired", sessionID: SESSION, ids: ["first"], reason: "content-changed" } as const
    await observeRetirementFacts(value, atEvent, event, reading(original.revision))
    assert.deepEqual(value.accounting!.restorations?.[0].targets, [{ messageID: id("one"), field: "row" }])
    // Repeating the event cannot append a duplicate; the wrapper diffs first.
    await observeRetirementFacts(value, atEvent, event, reading(original.revision))
    assert.equal(value.accounting!.restorations?.length, 1)
    const later = await core.domain.commit(SESSION, { base: atEvent.revision, author: { kind: "operator" }, records: [
        { id: "later", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(later.ok)
    let now = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const cold = ledger()
    await restoreRetirementFacts(cold, now, reading(original.revision))
    assert.deepEqual(cold.restorations, value.accounting!.restorations)
    const removed = await core.domain.commit(SESSION, { base: now.revision, author: { kind: "operator" }, records: [], retire: ["later"] })
    assert.ok(removed.ok)
    now = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    await restoreRetirementFacts(cold, now, reading(original.revision))
    assert.deepEqual(cold.restorations, value.accounting!.restorations)
})

test("T-RET gate repair: cold and exceptional refresh recover pending facts from the same serving-population view", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const applied = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "first", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(applied.ok)
    await core.drive.retire(["first"])
    let revision = (await core.domain.view(SESSION, { presented: false })).revision
    const value = createIcmV2SessionState(), options: unknown[] = []
    const observed = { ...core.domain, view: async (...args: Parameters<typeof core.domain.view>) => {
        options.push(args[1]); return core.domain.view(...args)
    } }
    const step = (head: number) => ({ ...facts(head), reading: reading(applied.revision) })
    await ensureAccountingFacts(observed, value, step(revision), () => {})
    const pending = [{ revision, targets: [{ messageID: id("one"), field: "row" }], carriers: [] }]
    assert.deepEqual(value.accounting!.restorations, pending)
    assert.equal(value.accounting!.prunedThrough, applied.revision)
    assert.throws(() => pendingRestorations(value.accounting!, reading(applied.revision - 1)), /lifecycle repair/)
    assert.deepEqual(options, [{ presented: false, bodies: true, boundary: facts().model }])
    const changed = await core.domain.commit(SESSION, { base: revision, author: { kind: "operator" }, records: [] })
    assert.ok(changed.ok)
    revision = changed.revision
    await ensureAccountingFacts(observed, value, step(revision), () => {})
    assert.deepEqual(value.accounting!.restorations, pending)
    assert.equal(options.length, 2)
    // Even equal-head regression needs repair after explicit destruction. The
    // equal-head ordinary case remains zero-read, as the primitive test proves.
    pruneAccountingFacts(value.accounting!, reading(revision))
    assert.deepEqual(value.accounting!.restorations, [])
    await ensureAccountingFacts(observed, value, step(revision), () => {})
    assert.deepEqual(value.accounting!.restorations, pending)
    assert.equal(options.length, 3)
})

test("T-RET warm observation: one view containing a later event cannot swallow its restoration", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const applied = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "first", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
        { id: "second", kind: "omit", intervals: [{ lo: 2, hi: 2 }] },
    ] })
    assert.ok(applied.ok)
    const value = createIcmV2SessionState()
    refreshAccountingFacts(value, await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" }))
    await core.drive.retire(["first"])
    await core.drive.retire(["second"])
    const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const event = { type: "retired", sessionID: SESSION, ids: ["first"], reason: "content-changed" } as const
    await observeRetirementFacts(value, view, event, reading(applied.revision))
    assert.deepEqual(value.accounting!.restorations?.flatMap((item) => item.targets.map((target) => target.messageID)), [id("one"), id("two")])
    await observeRetirementFacts(value, view, { ...event, ids: ["second"] }, reading(applied.revision))
    assert.equal(value.accounting!.restorations?.length, 2)
})

test("T-RET warm rewind: a later upgraded stamp never resurrects an effect already known dead", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const a = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "a", kind: "carrier", anchor: id("one"), text: "old" },
        { id: "b", kind: "carrier", anchor: id("two"), text: "second" },
    ], supersede: [{ by: "b", ids: ["a"] }] })
    assert.ok(a.ok)
    const b = await core.domain.commit(SESSION, { base: a.revision, author: { kind: "operator" }, records: [], retire: ["b"] })
    assert.ok(b.ok)
    const c = await core.domain.commit(SESSION, { base: b.revision, author: { kind: "operator" }, records: [
        { id: "c", kind: "carrier", anchor: id("tail"), text: "third" },
    ], supersede: [{ by: "c", ids: ["a"] }] })
    assert.ok(c.ok)
    const value = createIcmV2SessionState()
    refreshAccountingFacts(value, await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" }))
    await core.drive.retire(["c"])
    await core.drive.retire(["b"])
    const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    assert.equal(view.records.find((entry) => entry.id === "b")!.retired!.reason, "content-changed")
    await observeRetirementFacts(value, view, { type: "retired", sessionID: SESSION, ids: ["c"], reason: "content-changed" }, reading(c.revision))
    assert.deepEqual(value.accounting!.restorations?.flatMap((item) => item.carriers), ["ctx_a"])
})

test("T-RET stale lifecycle view never overwrites a newer observed own commit", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const applied = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "first", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(applied.ok)
    await core.drive.retire(["first"])
    const older = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const value = createIcmV2SessionState()
    const event = { type: "retired", sessionID: SESSION, ids: ["first"], reason: "content-changed" } as const
    await observeRetirementFacts(value, older, event, reading(applied.revision))
    const delta = { total: 7, pre: 7, post: 0 }
    const own = await core.domain.commit(SESSION, { base: older.revision, author: { kind: "operator" }, records: [], delta })
    assert.ok(own.ok)
    observeAccountingCommit(value, { base: older.revision, revision: own.revision, authorSeq: 20, delta, deltaStale: false })
    const current = value.accounting
    await observeRetirementFacts(value, older, event, reading(applied.revision))
    assert.equal(value.accounting, current)
    assert.equal(value.accounting!.expectedRevision, own.revision)
    assert.equal(creditAfterReading(value.accounting!, reading(applied.revision)).pre, 7)
    assert.equal(value.accounting!.restorations?.length, 1)
})

// The retained R88 rationale was that release replaced every retirement stamp, so two worlds with different true
// exposure became one cold substrate and no function of it could recover which duplicate omission was live. Part 2
// removed release. A handover copies the PRESENTED window and leaves every stamp alone, so the rationale restates as:
// return re-exposes no omitted row, the worlds stay distinguishable by their own stamps, and nothing is owed.
test("R88 handover rationale: return re-exposes no omitted row, keeps each world's own stamps and owes no restoration", async (ctx) => {
    const origin = (message: { readonly id: string; readonly metadata?: unknown }) => {
        const acf = (message.metadata as { acf?: { copyOf?: unknown } } | undefined)?.acf
        return typeof acf?.copyOf === "string" ? acf.copyOf : message.id
    }
    const world = async (dead: "one" | "two") => {
        const core = await setup()
        const born = await core.domain.commit(SESSION, {
            base: (await core.domain.view(SESSION, { presented: false })).revision,
            author: { kind: "operator" }, records: [
                { id: "one-a", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
                { id: "one-b", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
                { id: "two", kind: "omit", intervals: [{ lo: 2, hi: 2 }] },
            ],
        })
        assert.ok(born.ok, JSON.stringify(born))
        const retired = await core.domain.commit(SESSION, { base: born.revision,
            author: { kind: "operator" }, records: [], retire: dead === "one" ? ["one-a", "one-b"] : ["two"] })
        assert.ok(retired.ok, JSON.stringify(retired))
        const prefix = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
        const messages = prefix.map((message) => {
            assert.ok("text" in message)
            return { role: "user" as const, content: [{ type: "text" as const, text: message.text }] }
        })
        // Synthetic positive usage is derived from the equal-mass actual prefixes.
        // It is not a provider measurement or an expected restoration amount.
        const input = Buffer.byteLength(messages.flatMap((message) => message.content.map((part) => part.text)).join(" "))
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("release-reading"), attempt: 0,
            revision: retired.revision, boundary: "latest", request: { system: [], messages, tools: [] } as any })
        core.drive.append({ seq: 30, message: decodeRow({ id: id("release-reading"), type: "assistant",
            agent: facts().agent, model: facts().model, content: [{ type: "text", text: "R" }],
            time: { created: 30, completed: 31 } }) })
        core.drive.reading({ assistantMessageID: id("release-reading"), tokens: { ...tokens(input), output: 1 } })
        const before = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
        const bound = (await core.domain.readings(SESSION, {}))[0]
        assert.equal(bound.revision, retired.revision)
        const handed = await core.drive.handover({}, facts())
        assert.ok(handed)
        assert.equal(await core.drive.returned(), true)
        const after = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
        const visible = new Set<string>(before.map((message) => message.id))
        // The window after return is the boundary row plus copies of what was presented; map each copy to its source.
        const window = after.filter((message) => message.id !== handed.boundary.id)
        assert.equal(after.length - window.length, 1, "exactly one marked boundary row")
        const reexposed = window.map(origin).filter((source) => !visible.has(source))
        const snapshot = structuredClone(core.drive.snapshot())
        const cold = createFake([], { sessionID: SESSION, snapshot })
        await cold.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
        const view = await cold.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        // Handover copies assistant rows with zero tokens and no binding; the reading under test is the original.
        const copied = new Set<string>(handed.copies)
        const readings = (await cold.domain.readings(SESSION, {})).filter((item) => !copied.has(item.assistantMessageID))
        assert.deepEqual(readings, [bound])
        const values = ledger()
        await restoreRetirementFacts(values, view, readings[0])
        return { snapshot, view, readings, window, sources: window.map(origin), before, reexposed, derived: values.restorations }
    }
    const a = await world("one"), b = await world("two")
    // No omitted row reappears: each world's post-return window is exactly the copy of what it had presented.
    assert.deepEqual(a.reexposed, [])
    assert.deepEqual(b.reexposed, [])
    assert.deepEqual(a.sources, a.before.map((message) => message.id))
    assert.deepEqual(b.sources, b.before.map((message) => message.id))
    assert.ok(a.sources.includes(id("one")) && !a.sources.includes(id("two")), "world A still hides the live omission's row")
    assert.ok(b.sources.includes(id("two")) && !b.sources.includes(id("one")), "world B still hides the live omission's rows")
    // Release erased the difference between the worlds; a handover keeps each world's own retirement stamps.
    const stamps = (view: typeof a.view) => view.records.filter((entry) => entry.retired)
        .map((entry) => ({ id: entry.id, reason: entry.retired!.reason, rev: entry.retired!.rev }))
    assert.deepEqual(stamps(a.view).map((stamp) => stamp.id).sort(), ["one-a", "one-b"])
    assert.deepEqual(stamps(b.view).map((stamp) => stamp.id), ["two"])
    for (const stamp of [...stamps(a.view), ...stamps(b.view)]) {
        assert.equal(stamp.reason, "owner", "no stamp is replaced by a release")
        assert.equal(stamp.rev, a.readings[0].revision, "every stamp is at the bound reading's revision, not after it")
    }
    assert.notDeepEqual(a.snapshot, b.snapshot, "the cold substrate still tells the worlds apart")
    assert.deepEqual(a.derived, [], "no retirement is newer than the bound reading, so no restoration is owed")
    assert.deepEqual(b.derived, [])
    ctx.diagnostic(JSON.stringify({ sourcesA: a.sources, sourcesB: b.sources, derived: a.derived,
        bound: a.readings[0].revision, stampsA: stamps(a.view), stampsB: stamps(b.view) }))
})
