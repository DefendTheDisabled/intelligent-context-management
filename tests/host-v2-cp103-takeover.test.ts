// CP-ctx-103: ICM consumer hardening for Core's owner takeover (CP-ocp-097 §17.54).
// S4 (tenure fence), M5 (a warm entry meets a session another owner took over) and the block-ID
// ceiling. Takeovers here are composed from Core view facts (owner, enrolledSeq, tenureStart) on the
// C0 fake; the fake's own takeover driver arrives with the C0 re-pin.
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type { View, ContextDomain } from "../lib/host/v2/owner-contract"
import { createIcmV2State } from "../lib/host/v2/state"
import {
    BLOCK_ID_CEILING, censusBlockId, loadIcmV2State, observeBlockHighWater, pendingIcmV2Normalizations,
} from "../lib/host/v2/loaded-state"
import { ICM_NOT_MANAGING, observeHandoverContext, scopeToHandover, tenureStartOf } from "../lib/host/v2/handover"
import { refreshAccountingFacts } from "../lib/host/v2/accounting-facts"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { harness } from "./host-v2-services-fixture"

// One session's history after ICM -> (same-owner handover at 2, return) -> ICM's commit and block at 4 ->
// ICM handover at 9 -> F takes over at 10, hands over at 11 -> ICM takes over at 12 -> a rewind removed
// rows 5..11 (the latest mark included; Core never rewinds ownership, so the tenure stays 12) -> row 13.
const TENURE = 12
const row = (seq: number, id: string, type: string) => ({ seq, id: `msg_${id}`, type, keepOnly: false })
const managementDelta = { counter: "c", total: 10, pre: 6, post: 4, management: { epoch: "e", total: 10 } }
function rewoundView(options: { tenure?: boolean; current?: boolean } = {}): View {
    const records: any[] = [
        { id: "rec_tenure1_block", kind: "omit", targets: ["msg_u3"], createdSeq: 4, meta: { blockId: 3 },
            retired: { reason: "released", rev: TENURE } },
    ]
    const commits: any[] = [
        { revision: 4, authorKind: "tool-call", authorMessageID: "msg_a4", authorSeq: 4, delta: managementDelta,
            deltaStale: false, normalized: [{ record: "rec_tenure1_block", kept: [] }] },
    ]
    if (options.current) {
        records.push({ id: "rec_current_call", kind: "replace", targets: ["msg_u13"], createdSeq: 14, meta: { kind: "applied-call" } })
        commits.push({ revision: 14, authorKind: "preparation", authorMessageID: "msg_u13", authorSeq: 13, deltaStale: false })
    }
    return {
        revision: options.current ? 14 : 13, owner: "icm", enrolledSeq: TENURE,
        ...(options.tenure === false ? {} : { tenureStart: TENURE }),
        population: { boundary: 2, skipped: [] },
        rows: [row(0, "u0", "user"), row(1, "a1", "assistant"), row(2, "h1", "compaction"), row(3, "u3", "user"),
            row(4, "a4", "assistant"), row(13, "u13", "user")],
        records, commits, template: null,
    } as unknown as View
}
// The earlier, surviving mark: ICM's own same-owner handover at 2.
const bodies = { bodies: async (_id: unknown, ids?: readonly string[]) =>
    (ids ?? ["msg_h1"]).filter((id) => id === "msg_h1").map((id) => ({ id, type: "compaction", status: "completed",
        metadata: { acf: { handover: { owner: "icm" } } } })) } as any

test("CP-103 S4: tenureStartOf reads only a positive safe-integer tenure", () => {
    assert.equal(tenureStartOf({}), null, "a Core without owner takeover sends no tenure")
    for (const value of [0, -3, 1.5, Number.NaN, "12", null]) assert.equal(tenureStartOf({ tenureStart: value }), null, String(value))
    assert.equal(tenureStartOf({ tenureStart: TENURE }), TENURE)
})

test("CP-103 S4: the scope fences records and commits to the tenure, keeps rows, and fences nothing without a tenure", () => {
    const fenced = scopeToHandover(rewoundView({ current: true }), null)
    assert.deepEqual(fenced.records.map((r) => r.id), ["rec_current_call"])
    assert.deepEqual(fenced.commits.map((c) => c.revision), [14])
    assert.equal(fenced.rows.length, 6, "the transcript is the session's: rows are not fenced")
    // Same-owner shape (and every Core before owner takeover): enrolledSeq is 12 here too, but nothing is
    // fenced, so same-owner normalization recovery still reads its earlier commits (D-S1).
    const unfenced = scopeToHandover(rewoundView({ current: true, tenure: false }), null)
    assert.deepEqual(unfenced.records.map((r) => r.id), ["rec_tenure1_block", "rec_current_call"])
    assert.deepEqual(unfenced.commits.map((c) => c.revision), [4, 14])
    // With a surviving mark the stricter of the two cuts applies; idempotent on re-scope.
    const marked = scopeToHandover(rewoundView({ current: true }), 2)
    assert.deepEqual(marked.commits.map((c) => c.revision), [14])
    assert.deepEqual(scopeToHandover(marked, 2).records, marked.records)
    const view = rewoundView()
    assert.equal(scopeToHandover({ ...view, records: [], commits: [] }, null).rows, view.rows, "nothing to fence: no copy")
})

test("CP-103 S4: a rewind that removed the latest mark does not revive the earlier tenure's normalization", async () => {
    // Control: without a tenure the earlier tenure's normalized management commit is pending work, and with
    // no accepted-revision reader the loader refuses, as it would for a same-owner recovery it cannot price.
    const control = rewoundView({ tenure: false })
    assert.equal(pendingIcmV2Normalizations(control, createIcmV2State()).length, 1)
    await assert.rejects(loadIcmV2State(bodies, SESSION, control), /requires the activation's accepted-revision accounting/)
    // The takeover: the same history with Core's tenure is another tenure's, not pending work.
    const view = rewoundView()
    assert.equal(pendingIcmV2Normalizations(view, createIcmV2State()).length, 0)
    assert.equal(pendingIcmV2Normalizations(view, createIcmV2State(), 2).length, 0, "the surviving earlier mark is not the fence")
    const loaded = await loadIcmV2State(bodies, SESSION, view)
    assert.deepEqual(loaded.normalizations, [])
    assert.equal(loaded.state.normalizationsAdoptedThrough, 0, "a fresh start adopts nothing from the earlier tenure")
    // The unscoped census still counts the earlier tenure's block: ICM's next block is b4, never a reused b3.
    assert.equal(loaded.state.blockLabelHighWater, 3)
})

test("CP-103 S4: accounting facts after a takeover hold only the current tenure", () => {
    const slot = { accounting: null, policy: null } as any
    refreshAccountingFacts(slot, scopeToHandover(rewoundView({ current: true }), null))
    assert.deepEqual([...slot.accounting.commits.keys()], [14])
    assert.deepEqual([...slot.accounting.retired], [])
    assert.deepEqual([...slot.accounting.appliedIDs], ["rec_current_call"])
    assert.equal(slot.accounting.recordChangeRevision, 14)
    const control = { accounting: null, policy: null } as any
    refreshAccountingFacts(control, scopeToHandover(rewoundView({ current: true, tenure: false }), null))
    assert.deepEqual([...control.accounting.commits.keys()], [4, 14], "control: the fence is what removes them")
    assert.deepEqual([...control.accounting.retired], ["rec_tenure1_block"])
})

test("CP-103 block-ID ceiling: a foreign blockId above it cannot move ICM's high-water", () => {
    const census = (...ids: unknown[]) => {
        const state = createIcmV2State()
        observeBlockHighWater(state, { records: ids.map((blockId, i) => ({ id: `r${i}`, meta: { blockId } })) } as any)
        return state.blockLabelHighWater
    }
    assert.equal(census(7, BLOCK_ID_CEILING + 1, 2 ** 40, Number.MAX_SAFE_INTEGER, "9", 1.5), 7)
    assert.equal(census(7, BLOCK_ID_CEILING), BLOCK_ID_CEILING, "the ceiling itself still counts")
    assert.equal(censusBlockId({ blockId: 2 ** 40 }), undefined)
    assert.equal(censusBlockId(null), undefined)
    assert.equal(censusBlockId({ kind: "foreign" }), undefined)
    assert.equal(censusBlockId({ blockId: 12 }), 12)
    // Control: the predicate before this CP counted any safe integer.
    const before = (meta: any) => typeof meta?.blockId === "number" && Number.isSafeInteger(meta.blockId) ? meta.blockId : undefined
    assert.equal(before({ blockId: Number.MAX_SAFE_INTEGER }), Number.MAX_SAFE_INTEGER)
})

test("CP-103 M5: a session-level not-owner parks the warm entry; a record-level one does not", async () => {
    const h = await harness()
    try {
        await h.prepare()
        assert.ok(h.owner.sessions.get(SESSION)?.policy)
        const current = (id: typeof SESSION) => h.owner.sessions.get(id)?.policy ?? undefined
        const park = (id: typeof SESSION) => h.owner.setAside(id, ICM_NOT_MANAGING)
        const recordLane: ContextDomain = { ...h.context,
            commit: async () => ({ ok: false, rejected: [{ code: "not-owner", record: "rec_lane" }] }) as any }
        const lane = await observeHandoverContext(recordLane, park, current)
            .commit(SESSION, { base: 0, author: { kind: "operator" }, records: [] })
        assert.equal(lane.ok, false)
        assert.ok(h.owner.sessions.has(SESSION), "a record's lane conflict is not the session's ownership")
        // The real fake: a writer that is not the session row's owner is refused for the session, naming no record.
        const view = await h.context.view(SESSION, { presented: false })
        const foreign = observeHandoverContext(h.core.asOwner("fixture-z") as unknown as ContextDomain, park, current)
        const result = await foreign.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [] })
        assert.deepEqual(result, { ok: false, rejected: [{ code: "not-owner" }] })
        assert.equal(h.owner.sessions.has(SESSION), false, "parked")
    } finally { await h.close() }
})

test("CP-103 M5: a policy read refuses and parks a session another owner took over past its handover mark", async () => {
    for (const arm of ["control", "taken-over"] as const) {
        const h = await harness()
        try {
            await h.prepare()
            const entry = h.owner.sessions.get(SESSION)!
            if (arm === "taken-over") assert.ok(await h.core.drive.handover(), "ICM handed the session over")
            const tookOver: ContextDomain = { ...h.context, view: (async (id: typeof SESSION, options: any) => {
                const view = await h.context.view(id, options)
                // Core after a takeover: Z's row, enrolled after the mark, Y's state cleared.
                return arm === "control" ? view : { ...view, owner: "fixture-z", enrolledSeq: view.revision + 1,
                    tenureStart: view.revision + 1, state: undefined }
            }) as ContextDomain["view"] }
            const wrapped = observeHandoverContext(tookOver, (id) => h.owner.setAside(id, ICM_NOT_MANAGING),
                (id) => h.owner.sessions.get(id)?.policy ?? undefined)
            if (arm === "control") {
                const read = await readPolicyView(wrapped, SESSION, entry, h.config, h.logger)
                assert.equal(read.basis.view.owner, "icm")
                assert.ok(h.owner.sessions.has(SESSION))
            } else {
                await assert.rejects(readPolicyView(wrapped, SESSION, entry, h.config, h.logger), /not managing this session now/)
                assert.equal(h.owner.sessions.has(SESSION), false, "parked")
            }
        } finally { await h.close() }
    }
})
