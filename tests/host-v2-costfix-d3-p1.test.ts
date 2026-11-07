/**
 * Cost fix D3 P1 (design section 11.4; recheck ff3edd5f section 4): after the floor's own accepted
 * withholding-only commit, the next preparation's restore selection stays on its warm proof instead of
 * re-deriving from full history. The proof is the floor's receipt match (own author/tail/delta, its records born
 * there and nothing else) and the warm proof's record stamps: every record created or retired after the proof is
 * the commit's own. A foreign change, a missing proof or a lifecycle invalidation still derives.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { floorBatchWithholdingOnly } from "../lib/host/v2/floor"

const DERIVE = "ICM restore selection reading currency" // cold-selection derive's debug line

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>

/** History reads a restore-selection derive makes: all bodies, or with a published index its hydration. */
const historyReads = (h: Fixture) => h.calls.allBodies + (h.services.rowIndex?.stats().hydrations ?? 0)

/** Full-history reads the restore selection makes during `run` (its derive reads history; the warm path none),
 * and whether derive logged its currency line (absent when the post-management baseline covers the reading). */
async function selectionReads(h: Fixture, run: () => Promise<unknown>) {
    let bodies = 0
    const original = h.services.prepareRestoreSelection
    h.services.prepareRestoreSelection = async (...args: Parameters<typeof original>) => {
        const start = historyReads(h)
        try { return await original(...args) } finally { bodies += historyReads(h) - start }
    }
    const logsBefore = h.logs.length
    try { await run() } finally { h.services.prepareRestoreSelection = original }
    return { bodies, derived: h.logs.slice(logsBefore).some((log) => log.message === DERIVE) }
}

/** A session with real management records, then a request that needs the floor and has no staged queue, so the
 * floor commits withholding only. `between` runs after the floor's commit and before its re-preparation. */
async function withholdingFloor(between?: (h: Fixture) => Promise<void>, beforeFloor?: (h: Fixture) => Promise<void>, expectCommit = true,
    inFloorPreparation?: (h: Fixture) => Promise<void>) {
    const h = await createA3Fixture({ carrier: "allow", change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
    await h.prepare("msg_p1_warm"); await h.complete("msg_p1_warm", 10100)
    const state = h.state()
    state.contextAwareness.managementPhaseActive = true
    await h.stage("The primary evidence establishes the needed facts, with their rationale. ".repeat(20))
    assert.match(String(await h.execute()), /^Executed: 1 op/)
    state.contextAwareness.managementPhaseActive = false
    await h.prepare("msg_p1_settle"); await h.complete("msg_p1_settle", 10300)
    await h.prepare("msg_p1_settle2"); await h.complete("msg_p1_settle2", 10400)
    await h.complete("msg_p1_large", undefined, [tool("call_recovery", "recoverable output ".repeat(40000))])
    h.window(40000)
    // `inFloorPreparation` runs inside the floor request's own preparation, after its restore selection was proved
    // and before its frame: a writer the proof never observed, whose change the floor's base then includes.
    const proving = h.services.prepareRestoreSelection
    if (inFloorPreparation) h.services.prepareRestoreSelection = async (...args: Parameters<typeof proving>) => {
        await proving(...args); h.services.prepareRestoreSelection = proving; await inFloorPreparation(h) }
    const before = await h.prepare("msg_p1_floor", 0, { finish: false })
    h.services.prepareRestoreSelection = proving
    assert.equal(before.projection.overTrigger, true)
    await beforeFloor?.(h)
    const outcome = await h.floor(before)
    if (expectCommit) assert.equal(outcome.floor.accepted, "commit", `the floor committed: ${JSON.stringify(outcome)}`)
    else assert.notEqual(outcome.floor.accepted, "commit", `the floor did not commit: ${JSON.stringify(outcome)}`)
    assert.equal(h.state().stagedOps.length, 0, "no staged queue: the commit is withholding only")
    await between?.(h)
    // Measure the restore selection inside the floor's re-preparation (the request Core prepares again).
    let selectionBodies = 0
    const original = h.services.prepareRestoreSelection
    h.services.prepareRestoreSelection = async (...args: Parameters<typeof original>) => {
        const start = historyReads(h)
        try { return await original(...args) } finally { selectionBodies += historyReads(h) - start }
    }
    const logsBefore = h.logs.length
    const after = await h.prepare("msg_p1_floor", 0, { promote: false, finish: false })
    const derived = h.logs.slice(logsBefore).some((log) => log.message === DERIVE)
    h.services.prepareRestoreSelection = original
    return { h, before, after, selectionBodies, derived }
}

/** The selection this preparation published, against a full re-derivation of the same facts. */
async function reference(h: Fixture, facts: Parameters<Fixture["services"]["prepareRestoreSelection"]>[0]) {
    const text = "Reference text for the counter. ".repeat(50)
    const fastFacts = { ...facts }
    await h.services.prepareRestoreSelection(fastFacts)
    const fast = h.services.select(h.sid, { kind: "preparation", facts: fastFacts })
    h.services.invalidateSelection(h.sid)
    const fullFacts = { ...facts }, start = historyReads(h)
    await h.services.prepareRestoreSelection(fullFacts)
    const full = h.services.select(h.sid, { kind: "preparation", facts: fullFacts })
    assert.ok(historyReads(h) > start, "calibration: the reference derive reads history")
    assert.equal(fast.counter.kind, full.counter.kind)
    assert.equal(fast.counter.count(text), full.counter.count(text))
    assert.equal(fast.counter.countBatch([text, "b"]), full.counter.countBatch([text, "b"]))
    assert.deepEqual([...fast.suppressed].sort(), [...full.suppressed].sort())
}

test("P1: the floor's own withholding-only commit keeps the restore selection on its warm proof (equal to a full derive)", async () => {
    const c = await withholdingFloor()
    try {
        assert.ok(c.h.state().overflowWithheldCallIds.has("call_recovery"), "the floor withheld the large output")
        assert.equal(c.derived, false, "no restore-selection derive after the floor's own commit")
        assert.equal(c.selectionBodies, 0, "the selection read no full history")
        await reference(c.h, c.after.f)
    } finally { await c.h.close() }
})

/** Another writer retires a live management record (a real output-graph change the selection depends on). */
async function foreignRetire(h: Fixture) {
    const view = await h.context.view(h.sid, { presented: false })
    const victim = view.records.find((entry: any) => !entry.retired && (entry.meta as any)?.kind !== "withholding")
    assert.ok(victim, "a management record to retire")
    const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], retire: [victim!.id], state: view.state } as any)
    assert.ok(result.ok, JSON.stringify(result))
}

test("P1 negative: a foreign change after the selection's proof and before the floor's commit leaves nothing to advance", async () => {
    // The floor builds on its own preparation's revision, where the selection's proof was taken: a foreign change
    // in between makes Core reject the floor's commit (stale base), so no own withholding commit exists to advance
    // across, and the re-preparation derives from the moved records.
    const c = await withholdingFloor(undefined, foreignRetire, false)
    try {
        assert.equal(c.derived, true, "the unobserved foreign record change re-derives")
        assert.ok(c.selectionBodies > 0)
    } finally { await c.h.close() }
})

/** Another writer creates a record (an input replacement on the large call): a record the floor did not author. */
async function foreignCreate(h: Fixture) {
    const view = await h.context.view(h.sid, { presented: false })
    const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, state: view.state, records: [{ id: "p1_foreign_input",
        kind: "replace", field: "tool.input", target: { messageID: "msg_p1_large", callID: "call_recovery" }, value: { path: "other.ts" },
        meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } }] } as any)
    assert.ok(result.ok, JSON.stringify(result))
}

test("P1 negative: a record created that the proof never observed, inside the floor's base, makes the selection derive", async () => {
    const c = await withholdingFloor(undefined, undefined, true, foreignCreate)
    try {
        assert.equal(c.derived, true, "the advance declined: a record created after the proof is not the floor's own")
        assert.ok(c.selectionBodies > 0)
    } finally { await c.h.close() }
})

test("P1 negative: a record change the proof never observed, inside the floor's base, makes the selection derive", async () => {
    // The floor commits on top of the change (its base includes it), so only the advance's own record check stops it.
    const c = await withholdingFloor(undefined, undefined, true, foreignRetire)
    try {
        assert.equal(c.derived, true, "the advance declined: a record change after the proof is not the floor's own")
        assert.ok(c.selectionBodies > 0)
        await reference(c.h, c.after.f)
    } finally { await c.h.close() }
})
test("P1 negative: a foreign change after the floor's acceptance makes the next selection derive", async () => {
    // Core's floor window rejects other writes between the floor's commit and its re-preparation, so the first
    // foreign change can land only after the advance; it must still move the selection off the advanced proof.
    const c = await withholdingFloor()
    try {
        assert.equal(c.derived, false, "calibration: the advance happened")
        await c.h.prepare("msg_p1_floor", 0, { promote: false }) // the request's prepared closes the floor window
        await c.h.complete("msg_p1_floor", 10600)
        await foreignRetire(c.h)
        const read = await selectionReads(c.h, () => c.h.prepare("msg_p1_after"))
        assert.ok(read.derived && read.bodies > 0, "the foreign change re-derives")
    } finally { await c.h.close() }
})
test("P1 negative: a queue application at the floor is not withholding only, so the selection derives", async () => {
    const h = await createA3Fixture({ carrier: "allow", change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
    try {
        await h.prepare("msg_p1q_warm"); await h.complete("msg_p1q_warm", 10100)
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.stage("The primary evidence establishes the needed facts, with their rationale. ".repeat(20))
        await h.complete("msg_p1q_large", undefined, [tool("call_recovery", "recoverable output ".repeat(40000))])
        h.window(40000)
        const before = await h.prepare("msg_p1q_floor", 0, { finish: false })
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const read = await selectionReads(h, () => h.prepare("msg_p1q_floor", 0, { promote: false, finish: false }))
        assert.ok(h.logs.some((log) => log.message === "Overflow queue-execution applied"), "calibration: tier zero applied the queue")
        assert.equal(h.state().stagedOps.length, 0, "calibration: its adoption consumed the queue")
        assert.ok(read.bodies > 0, "a queue application re-derives from full history")
    } finally { await h.close() }
})
test("P1 negative: with no warm proof the selection derives", async () => {
    const c = await withholdingFloor(async (h) => { h.services.invalidateSelection(h.sid) })
    try {
        assert.equal(c.derived, true)
        assert.ok(c.selectionBodies > 0)
    } finally { await c.h.close() }
})

test("P1 negative: a lifecycle invalidation after the advance is not undone by the floor's adoption", async () => {
    const c = await withholdingFloor()
    try {
        assert.equal(c.derived, false, "calibration: the advance happened")
        c.h.services.invalidateSelection(c.h.sid) // as a lifecycle event does
        const read = await selectionReads(c.h, () => c.h.prepare("msg_p1_next"))
        assert.ok(read.derived && read.bodies > 0, "the dropped proof is not resurrected")
    } finally { await c.h.close() }
})

test("P1 SH1: the withholding-only predicate alone decides; every other own batch shape is refused", () => {
    const wh = { meta: { kind: "withholding" } }, other = { meta: { kind: "applied-call" } }
    const view = { records: [{ id: "r_wh", meta: { kind: "withholding" } }, { id: "r_other", meta: { kind: "exact-compress" } }, { id: "r_body", record: { meta: { kind: "withholding" } } }] }
    const batch = (b: object, extra: object = {}) => ({ ...extra, batch: { records: [], ...b } }) as any
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh] }), {}, view), true, "withholding records only")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh], retire: ["r_wh", "r_body"] }), {}, view), true, "and withholding retirements (kind from meta or body)")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh, other] }), {}, view), false, "a non-withholding record")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh], retire: ["r_other"] }), {}, view), false, "a non-withholding retirement")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh], retire: ["r_absent"] }), {}, view), false, "an unproved retirement target")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh] }, { products: {} }), {}, view), false, "queue products")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh] }), { normalized: [{}] }, view), false, "Core normalization")
    assert.equal(floorBatchWithholdingOnly(batch({ records: [wh], supersede: [{}] }), {}, view), false, "supersession")
    assert.equal(floorBatchWithholdingOnly(batch({}), {}, view), false, "an empty batch")
})

test("P1 control: a harmless state-only commit inside the floor's base does not defeat the advance", async () => {
    const c = await withholdingFloor(undefined, undefined, true, async (h) => {
        const view = await h.context.view(h.sid, { presented: false })
        const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], state: view.state } as any)
        assert.ok(result.ok, JSON.stringify(result))
    })
    try {
        assert.equal(c.derived, false, "a state-only commit changes no record the selection depends on")
        assert.equal(c.selectionBodies, 0)
        await reference(c.h, c.after.f)
    } finally { await c.h.close() }
})

test("P1 negative: a record created and then retired, both unobserved by the proof, makes the selection derive", async () => {
    const c = await withholdingFloor(undefined, undefined, true, async (h) => {
        await foreignCreate(h)
        const view = await h.context.view(h.sid, { presented: false })
        const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, records: [], retire: ["p1_foreign_input"], state: view.state } as any)
        assert.ok(result.ok, JSON.stringify(result))
    })
    try {
        assert.equal(c.derived, true, "the retired record's birth stamp still precedes the floor's commit")
        assert.ok(c.selectionBodies > 0)
    } finally { await c.h.close() }
})