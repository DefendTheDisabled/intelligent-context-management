// CP-ctx-103: ICM consumer hardening for Core's owner takeover (CP-ocp-097 §17.54).
// S4 (tenure fence), M5 (a warm entry meets a session another owner took over) and the block-ID
// ceiling. The rewind-with-a-surviving-earlier-mark case is composed from view facts (the fake cannot
// write an earlier same-owner mark beside a later takeover cheaply); every takeover below the unit
// tests runs on the C0 fake's own takeover driver (pin 21e32117e2).
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type { View, ContextDomain } from "../lib/host/v2/owner-contract"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2State } from "../lib/host/v2/state"
import {
    BLOCK_ID_CEILING, censusBlockId, loadIcmV2State, observeBlockHighWater, pendingIcmV2Normalizations,
} from "../lib/host/v2/loaded-state"
import { ICM_NOT_MANAGING, observeHandoverContext, scopeToHandover, tenureStartOf } from "../lib/host/v2/handover"
import { refreshAccountingFacts } from "../lib/host/v2/accounting-facts"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { harness, id, initialRows } from "./host-v2-services-fixture"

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

// --- On the C0 fake's own takeover driver (pin 21e32117e2). ---

type Fake = ReturnType<typeof createFake>
/** Another context-management plugin: a minimal owner that accepts every session. */
const otherOwner = (core: Fake, owner: string) =>
    core.asOwner(owner).register({ ...FOUNDATION_OWNER, owner, owns: () => true } as any)
const raw = (core: Fake) => core.domain.view(SESSION, { presented: false })
/** One owner's tenure: enroll (first enrollment or a takeover), write records, hand over, leave the owner place. */
async function tenure(core: Fake, owner: string, records: readonly unknown[]) {
    const registered = await otherOwner(core, owner)
    assert.equal(await core.drive.enroll(facts()), true, `${owner} enrolls or takes over`)
    const written = await core.asOwner(owner).commit(SESSION, { base: (await raw(core)).revision, author: { kind: "operator" },
        records, state: { version: 1, blob: { owner } } } as any)
    assert.equal(written.ok, true, `${owner} writes its records`)
    assert.ok(await core.drive.handover(), `${owner} hands over`)
    await registered.dispose()
}
const block = (recordID: string, blockId: number, anchor = id("reading")) =>
    ({ kind: "carrier", id: recordID, anchor, text: recordID, meta: { blockId } })
const ordinals = (view: View) => new Map(view.rows.map((row) => [row.id as string, row.ordinal]))

test("CP-103 takeover Z -> ICM: a fresh start; the other owner's history is released and fenced; IDs and block numbers continue", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await tenure(core, "fixture-z", [block("z-block", 5), block("z-huge", 2 ** 40, id("goal"))])
    const before = ordinals(await raw(core))
    const h = await harness(undefined, { core }) // ICM registers; the next load takes the session over
    try {
        const taken = await raw(core)
        assert.equal(taken.owner, "icm")
        assert.equal(typeof taken.tenureStart, "number")
        assert.equal(taken.enrolledSeq, taken.tenureStart)
        assert.deepEqual(taken.records.map((record) => [record.id, record.retired?.reason]),
            [["z-block", "released"], ["z-huge", "released"]])
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        assert.ok(entry.policy, "ICM prepared the session it took over")
        assert.equal(entry.ownerState.blockLabelHighWater, 5, "an in-range foreign block number counts; 2^40 does not")
        assert.equal(entry.policy.outputAuthority.nextCompressBlockId, 6)
        const read = await readPolicyView(h.context, SESSION, entry, h.config, h.logger)
        assert.deepEqual(read.basis.view.records, [], "the earlier owner's records are history, not ICM's")
        assert.deepEqual([...entry.accounting!.retired], [], "nor in ICM's accounting")
        const after = ordinals(await raw(core))
        for (const [row, ordinal] of before) assert.equal(after.get(row), ordinal, `message ID of ${row} unchanged`)
    } finally { await h.close() }
})

test("CP-103 takeover ICM -> Z -> ICM: a fresh retake never reuses ICM's earlier block numbers", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await tenure(core, "icm", [block("icm-old-block", 3)]) // ICM's earlier tenure, through the minimal ICM owner
    await tenure(core, "fixture-z", [block("z-block", 1)])
    const zTenure = (await raw(core)).tenureStart!
    const h = await harness(undefined, { core })
    try {
        const taken = await raw(core)
        assert.equal(taken.owner, "icm")
        assert.ok(taken.tenureStart! > zTenure, "the retake is a new tenure")
        assert.deepEqual(taken.records.map((record) => [record.id, record.retired?.reason, record.retired?.rev]),
            [["icm-old-block", "released", zTenure], ["z-block", "released", taken.tenureStart]])
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        assert.equal(entry.ownerState.blockLabelHighWater, 3, "ICM's own earlier b3 still counts")
        assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 4, "so ICM's next block is b4, not a reused b3")
        assert.deepEqual((await readPolicyView(h.context, SESSION, entry, h.config, h.logger)).basis.view.records, [])
    } finally { await h.close() }
})

test("CP-103 takeover then undo past the handover mark: the earlier owner's records stay fenced", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await tenure(core, "fixture-z", [block("z-block", 5)])
    const h = await harness(undefined, { core })
    try {
        await h.prepare()
        const taken = await raw(core), tenureStart = taken.tenureStart!
        const mark = taken.rows.find((row) => row.type === "compaction")!
        await core.drive.revert(mark.seq)
        const rewound = await raw(core)
        assert.equal(rewound.rows.some((row) => row.type === "compaction"), false, "the undo removed the mark")
        assert.equal(rewound.tenureStart, tenureStart, "Core never rewinds ownership")
        assert.ok(rewound.records.some((record) => record.id === "z-block" && record.createdSeq < tenureStart),
            "the earlier owner's record survives the undo")
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        assert.deepEqual((await readPolicyView(h.context, SESSION, entry, h.config, h.logger)).basis.view.records, [],
            "with no mark left, the tenure is the fence")
        assert.deepEqual([...entry.accounting!.retired], [])
    } finally { await h.close() }
})

/** ICM manages and is warm here; it hands over and leaves this project's owner place (removed where the session
 * is served next); another owner takes the session over through the fake's driver. ICM's entry here stays warm. */
async function takenOverWhileWarm(h: Awaited<ReturnType<typeof harness>>) {
    assert.ok(await h.core.drive.handover(), "ICM handed the session over")
    await h.releaseOwnerPlace()
    const z = await otherOwner(h.core, "fixture-z")
    assert.equal(await h.core.drive.enroll(facts()), true, "the other owner takes the session over")
    const view = await raw(h.core)
    assert.equal(view.owner, "fixture-z")
    assert.ok(view.enrolledSeq! > view.rows.find((row) => row.type === "compaction")!.seq, "its enrollment follows the mark")
    return z
}

test("CP-103 M5: a session-level not-owner parks the warm entry; a record-level one does not", async () => {
    const h = await harness()
    try {
        await h.prepare()
        assert.ok(h.owner.sessions.get(SESSION)?.policy)
        const current = (sessionID: typeof SESSION) => h.owner.sessions.get(sessionID)?.policy ?? undefined
        const park = (sessionID: typeof SESSION) => h.owner.setAside(sessionID, ICM_NOT_MANAGING)
        const recordLane: ContextDomain = { ...h.context,
            commit: async () => ({ ok: false, rejected: [{ code: "not-owner", record: "rec_lane" }] }) as any }
        const lane = await observeHandoverContext(recordLane, park, current)
            .commit(SESSION, { base: 0, author: { kind: "operator" }, records: [] })
        assert.equal(lane.ok, false)
        assert.ok(h.owner.sessions.has(SESSION), "a record's lane conflict is not the session's ownership")
        const z = await takenOverWhileWarm(h)
        const result = await observeHandoverContext(h.context, park, current)
            .commit(SESSION, { base: (await raw(h.core)).revision, author: { kind: "operator" }, records: [] })
        assert.deepEqual(result, { ok: false, rejected: [{ code: "not-owner" }] }, "Core refuses the session, naming no record")
        assert.equal(h.owner.sessions.has(SESSION), false, "parked")
        await z.dispose()
    } finally { await h.close() }
})

test("CP-103 M5: a policy read refuses and parks a session another owner took over past its handover mark", async () => {
    for (const arm of ["control", "taken-over"] as const) {
        const h = await harness()
        try {
            await h.prepare()
            const entry = h.owner.sessions.get(SESSION)!
            const z = arm === "taken-over" ? await takenOverWhileWarm(h) : undefined
            const wrapped = observeHandoverContext(h.context, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING),
                (sessionID) => h.owner.sessions.get(sessionID)?.policy ?? undefined)
            if (arm === "control") {
                assert.equal((await readPolicyView(wrapped, SESSION, entry, h.config, h.logger)).basis.view.owner, "icm")
                assert.ok(h.owner.sessions.has(SESSION))
            } else {
                await assert.rejects(readPolicyView(wrapped, SESSION, entry, h.config, h.logger), /not managing this session now/)
                assert.equal(h.owner.sessions.has(SESSION), false, "parked before decoding the other owner's state")
            }
            await z?.dispose()
        } finally { await h.close() }
    }
})
