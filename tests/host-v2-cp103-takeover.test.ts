// CP-ctx-103: ICM consumer hardening for Core's owner takeover (CP-ocp-097 §17.54).
// S4 (tenure fence), M5 (a warm entry meets a session another owner took over) and the block-ID
// ceiling. The rewind-with-a-surviving-earlier-mark case is composed from view facts (the fake cannot
// write an earlier same-owner mark beside a later takeover cheaply); every takeover below the unit
// tests runs on the C0 fake's own takeover driver (pin 47bfc70046).
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type { View, ContextDomain } from "../lib/host/v2/owner-contract"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2State } from "../lib/host/v2/state"
import {
    censusBlockId, loadIcmV2State, observeBlockHighWater, pendingIcmV2Normalizations,
} from "../lib/host/v2/loaded-state"
import { ICM_NOT_MANAGING, observeHandoverContext, scopeToHandover, tenureStartOf } from "../lib/host/v2/handover"
import { ensureAccountingFacts, refreshAccountingFacts } from "../lib/host/v2/accounting-facts"
import { commitIcmV2StateRebased } from "../lib/host/v2/state-commit"
import { createIcmV2Lifecycle } from "../lib/host/v2/lifecycle"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { createShellEnvironment, shellMayReceiveIpc } from "../lib/host/v2/shell"
import { createIcmIpcServer } from "../lib/ipc-server"
import { harness, id, initialRows, row as storedRow } from "./host-v2-services-fixture"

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
    await assert.rejects(loadIcmV2State(bodies, SESSION, { ...view, owner: "fixture-z", state: { version: 5, blob: {} } } as View),
        /not managing this session now/, "another owner's state is never decoded as ICM's (review F2)")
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

test("CP-103 block numbers: the census counts every safe-integer blockId, foreign ones included (review F4)", () => {
    const census = (...ids: unknown[]) => {
        const state = createIcmV2State()
        observeBlockHighWater(state, { records: ids.map((blockId, i) => ({ id: `r${i}`, meta: { blockId } })) } as any)
        return state.blockLabelHighWater
    }
    assert.equal(census(7, 2 ** 31, "9", 1.5), 2 ** 31, "no ceiling: ICM cannot tell its own numbers from another owner's")
    assert.equal(census(7, Number.MAX_SAFE_INTEGER + 2), 7, "an unsafe integer is not a block number")
    assert.equal(censusBlockId(null), undefined)
    assert.equal(censusBlockId({ kind: "foreign" }), undefined)
    assert.equal(censusBlockId({ blockId: 12 }), 12)
})

// --- On the C0 fake's own takeover driver (pin 47bfc70046). ---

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
    await tenure(core, "fixture-z", [block("z-block", 5), { kind: "carrier", id: "z-other", anchor: id("goal"), text: "z-other", meta: { note: "z" } }])
    const before = ordinals(await raw(core))
    const h = await harness(undefined, { core }) // ICM registers; the next load takes the session over
    try {
        const taken = await raw(core)
        assert.equal(taken.owner, "icm")
        assert.equal(typeof taken.tenureStart, "number")
        assert.equal(taken.enrolledSeq, taken.tenureStart)
        assert.deepEqual(taken.records.map((record) => [record.id, record.retired?.reason]),
            [["z-block", "released"], ["z-other", "released"]])
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        assert.ok(entry.policy, "ICM prepared the session it took over")
        assert.equal(entry.ownerState.blockLabelHighWater, 5, "the other owner's block number counts")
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

// --- Review findings (GPT-6.2 Sol and GLM-5.3 reviews, Dec 4), adapted from the reviewers' probes. ---

test("CP-103 takeover: ICM never reuses its own block number above 2^31 after ICM -> Z -> ICM (review F4)", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await tenure(core, "fixture-z", [block("z-high", 2 ** 31 - 1)])
    await tenure(core, "icm", [block("icm-high", 2 ** 31)]) // the number ICM issues next after that census
    await tenure(core, "fixture-y", [])
    const h = await harness(undefined, { core })
    try {
        await h.prepare()
        assert.equal(h.owner.sessions.get(SESSION)!.policy!.outputAuthority.nextCompressBlockId, 2 ** 31 + 1)
    } finally { await h.close() }
})

const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    return { promise, resolve }
}
/** A preparation's state event write, held just before its first Core write, as a slow write can be. */
async function heldWriter() {
    const entered = deferred(), resume = deferred()
    let hold = false
    const h = await harness(undefined, { wrapCommit: (commit) => async (sessionID, batch) => {
        if (hold) { hold = false; entered.resolve(); await resume.promise }
        return commit(sessionID, batch)
    } })
    await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.checkpointEpoch += 1
    const current = (sessionID: typeof SESSION) => h.owner.sessions.get(sessionID)
    const wrapped = observeHandoverContext(h.context, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING),
        (sessionID) => current(sessionID)?.policy ?? undefined)
    const write = createPolicyEventWriter(wrapped, h.logger, { active: () => true, getSlot: current })
    const start = (held = true) => {
        hold = held
        return write(SESSION, entry).then((accepted) => ({ accepted }), (error) => ({ error: String(error).slice(0, 200) }))
    }
    return { h, entry, start, entered, resume }
}

test("CP-103 review F2: a held write meeting another owner's takeover is refused undecoded and its entry set aside", async () => {
    for (const arm of ["same owner", "taken over"] as const) {
        const w = await heldWriter()
        let z: Awaited<ReturnType<typeof otherOwner>> | undefined
        try {
            const outcome = w.start()
            await w.entered.promise
            if (arm === "same owner") {
                const moved = await w.h.core.domain.commit(SESSION, { base: (await raw(w.h.core)).revision,
                    author: { kind: "operator" }, records: [] })
                assert.ok(moved.ok)
                w.resume.resolve()
                assert.deepEqual(await outcome, { accepted: true }, "control: a same-owner stale base still rebases")
                continue
            }
            assert.ok(await w.h.core.drive.handover())
            await w.h.releaseOwnerPlace()
            z = await otherOwner(w.h.core, "fixture-z")
            assert.equal(await w.h.core.drive.enroll(facts()), true)
            const foreign = { version: 5, blob: { foreign: true } }
            assert.ok((await w.h.core.asOwner("fixture-z").commit(SESSION, { base: (await raw(w.h.core)).revision,
                author: { kind: "operator" }, records: [], state: foreign } as any)).ok)
            w.resume.resolve()
            assert.deepEqual(await outcome, { accepted: false }, "no codec error from the other owner's state")
            assert.deepEqual((await raw(w.h.core)).state, foreign, "the other owner's state is untouched")
            assert.equal(w.h.owner.sessions.has(SESSION), false, "the earlier lifetime is set aside")
        } finally { w.resume.resolve(); await z?.dispose(); await w.h.close() }
    }
})

test("CP-103 review F2: a held write cannot land in ICM's new tenure after ICM -> Z -> ICM", async () => {
    const w = await heldWriter()
    let z: Awaited<ReturnType<typeof otherOwner>> | undefined, retake: Awaited<ReturnType<typeof otherOwner>> | undefined
    try {
        const oldEnrollment = (await raw(w.h.core)).enrolledSeq!
        const outcome = w.start()
        await w.entered.promise
        assert.ok(await w.h.core.drive.handover())
        await w.h.releaseOwnerPlace()
        z = await otherOwner(w.h.core, "fixture-z")
        assert.equal(await w.h.core.drive.enroll(facts()), true)
        const mark = await w.h.core.drive.handover()
        assert.ok(mark)
        await z.dispose(); z = undefined
        retake = await otherOwner(w.h.core, "icm") // ICM's new tenure, elsewhere
        assert.equal(await w.h.core.drive.enroll(facts()), true)
        const view = await raw(w.h.core)
        assert.ok(view.tenureStart! > oldEnrollment)
        const fresh = await w.h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [],
            state: encodeIcmV2State({ ...createIcmV2State(), writerSessionID: SESSION, compactionProcessedSeq: mark!.boundary.seq }) })
        assert.ok(fresh.ok)
        w.resume.resolve()
        assert.deepEqual(await outcome, { accepted: false })
        const now = await raw(w.h.core)
        assert.deepEqual({ checkpoint: decodeIcmV2State(now.state).checkpointEpoch, revision: now.revision },
            { checkpoint: 0, revision: (fresh as { revision: number }).revision }, "nothing written into the new tenure")
        assert.equal(w.h.owner.sessions.has(SESSION), false)
    } finally { w.resume.resolve(); await retake?.dispose(); await z?.dispose(); await w.h.close() }
})

/** The command services over an observed context, as activation wires them. */
const commandsFor = (h: Awaited<ReturnType<typeof harness>>) => {
    const getSlot = (sessionID: typeof SESSION) => h.owner.sessions.get(sessionID)
    const context = observeHandoverContext(h.context, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING),
        (sessionID) => getSlot(sessionID)?.policy ?? undefined)
    return createIcmV2CommandServices({ context, getSlot, config: h.config, logger: h.logger, activation: { closed: false } })
}
/** ICM hands over and leaves this place; Z takes over; optionally Z hands over and ICM takes it back elsewhere. */
async function moveAway(h: Awaited<ReturnType<typeof harness>>, retakeElsewhere: boolean) {
    assert.ok(await h.core.drive.handover())
    await h.releaseOwnerPlace()
    const z = await otherOwner(h.core, "fixture-z")
    assert.equal(await h.core.drive.enroll(facts()), true)
    if (!retakeElsewhere) return [z]
    assert.ok(await h.core.drive.handover())
    await z.dispose()
    const icm = await otherOwner(h.core, "icm")
    assert.equal(await h.core.drive.enroll(facts()), true)
    return [icm]
}

test("CP-103 review F2: a command's policy read after ICM took the session back elsewhere sets the old entry aside", async () => {
    const h = await harness()
    let handles: { dispose(): Promise<void> }[] = []
    try {
        await h.prepare()
        const commands = commandsFor(h), old = h.owner.sessions.get(SESSION)!
        assert.ok((await commands.readMessages(SESSION)).length, "control: the same tenure reads")
        old.policy!.contextAwareness.managementPhaseActive = true
        handles = await moveAway(h, true)
        assert.equal((await raw(h.core)).owner, "icm")
        await assert.rejects(commands.readMessages(SESSION), /superseded|authorization is no longer current/)
        assert.equal(h.owner.sessions.has(SESSION), false, "the earlier tenure's entry, open phase included, is set aside")
    } finally { for (const handle of handles) await handle.dispose(); await h.close() }
})

test("CP-103 review r3 R-B: a command authorized in an earlier lifetime writes nothing into a later tenure, marks undone or not", async () => {
    // The third arm: an in-flight preparation step (the floor's second projection, a fork retirement) refreshed the
    // earlier lifetime's accounting from the new tenure's view before the command persisted (review r4 F1). R6: the
    // entry's lifetime is its enrollment, which no refresh moves.
    for (const arm of ["owned", "retaken, marks undone", "retaken, marks undone, facts refreshed"] as const) {
        const h = await harness()
        let handles: { dispose(): Promise<void> }[] = []
        try {
            const call = "call_cp103_rb"
            h.core.drive.append(storedRow(h.core.drive.snapshot().clock + 1, "cp103_rb", "assistant", { content: [{
                type: "tool", id: call, name: "shell", state: { status: "running", input: { command: "icm-cmd init-management" }, metadata: {} },
                time: { created: 1000, ran: 1000 } }] }))
            await h.prepare()
            const commands = commandsFor(h)
            await commands.readMessages(SESSION)
            const authority = await commands.authorize({ command: "init-management", args: [], sessionId: SESSION,
                shellSource: "tool", messageID: id("cp103_rb"), invokerCallId: call })
            if (arm !== "owned") {
                const first = await h.core.drive.handover()
                assert.ok(first)
                await h.releaseOwnerPlace()
                const z = await otherOwner(h.core, "fixture-z")
                assert.equal(await h.core.drive.enroll(facts()), true)
                assert.ok(await h.core.drive.handover())
                await z.dispose()
                handles = [await otherOwner(h.core, "icm")] // ICM's new tenure, elsewhere
                assert.equal(await h.core.drive.enroll(facts()), true)
                await h.core.drive.revert(first!.boundary.seq) // the undo removes both marks; the tenure stays
                const view = await raw(h.core)
                assert.equal(view.rows.some((item) => item.type === "compaction"), false, "no mark survives")
                assert.equal(view.owner, "icm")
                if (arm === "retaken, marks undone, facts refreshed") {
                    const entry = h.owner.sessions.get(SESSION)!, lifetime = entry.enrollment
                    assert.ok(typeof lifetime === "number" && lifetime < view.enrolledSeq!, "the entry belongs to its first enrollment")
                    refreshAccountingFacts(entry, view)
                    assert.equal(entry.enrollment, lifetime, "a refresh never moves the entry's enrollment")
                    assert.equal(entry.accounting!.enrolledSeq, view.enrolledSeq, "accounting follows Core's current enrollment")
                }
            }
            const before = (await raw(h.core)).state
            const persisted = await authority.persistCandidate("init-management", { session: { contextAwareness: { activated: true } } } as any)
                .then((value) => value, (error) => String(error))
            if (arm === "owned") assert.equal(persisted, true, "control: the same lifetime's command lands")
            else {
                // R6: the fresh read's arrival ended the earlier lifetime; the command's own check refuses it.
                assert.ok(persisted === false || /authorization is no longer current/.test(String(persisted)),
                    `the earlier lifetime's command is refused: ${persisted}`)
                assert.deepEqual((await raw(h.core)).state, before, "nothing written into the new tenure")
                assert.equal(h.owner.sessions.has(SESSION), false, "the earlier lifetime is set aside")
            }
        } finally { for (const handle of handles) await handle.dispose(); await h.close() }
    }
})

test("CP-103 review F3: a read-only command answers only while Core shows this lifetime managing the session", async () => {
    for (const arm of ["owned", "taken over", "retaken elsewhere"] as const) {
        const h = await harness()
        let handles: { dispose(): Promise<void> }[] = []
        try {
            await h.prepare()
            const commands = commandsFor(h)
            if (arm !== "owned") handles = await moveAway(h, arm === "retaken elsewhere")
            assert.equal(await commands.current!(SESSION), arm === "owned", arm)
            assert.equal(h.owner.sessions.has(SESSION), arm === "owned", `${arm}: entry kept only while current`)
        } finally { for (const handle of handles) await handle.dispose(); await h.close() }
    }
})

test("CP-103 review F3: a shell's icm-cmd context-status gives no earlier tenure's readout after a takeover", async () => {
    for (const takeover of [false, true]) {
        const h = await harness()
        let handles: { dispose(): Promise<void> }[] = []
        try {
            await h.prepare()
            const native = commandsFor(h)
            if (takeover) handles = await moveAway(h, false)
            let fetch!: (request: Request) => Promise<Response>
            const previous = (globalThis as any).Bun
            let server: ReturnType<typeof createIcmIpcServer>
            try {
                ;(globalThis as any).Bun = { serve(input: { fetch: typeof fetch }) {
                    fetch = input.fetch
                    return { port: 9999, stop() {}, unref() {} }
                } }
                server = createIcmIpcServer({ native, config: h.config, logger: h.logger, client: {} })
            } finally { (globalThis as any).Bun = previous }
            try {
                const shell = { source: { type: "session" as const, sessionID: SESSION, messageID: id("user_shell") },
                    env: {} as Record<string, string> }
                createShellEnvironment({ url: server.url, mint: server.mint, runtime: "rt", cli: "cli", shim: "shim" },
                    (event) => shellMayReceiveIpc(event, (sessionID) => !!h.owner.sessions.get(sessionID as typeof SESSION)?.policy),
                    "win32", {})(shell)
                const response = await fetch(new Request(`${server.url}/command`, { method: "POST",
                    headers: { authorization: `Bearer ${shell.env.ICM_IPC_TOKEN}` },
                    body: JSON.stringify({ command: "context-status", args: [], sessionId: SESSION }) }))
                const body = await response.json() as { success: boolean; message: string }
                if (!takeover) assert.equal(body.success, true, "control: the owner's own status answers")
                else {
                    assert.equal(body.success, false, `no earlier-tenure readout: ${body.message}`)
                    assert.equal(h.owner.sessions.has(SESSION), false)
                }
            } finally { server.stop() }
        } finally { for (const handle of handles) await handle.dispose(); await h.close() }
    }
})

test("CP-103 review F2: an entry's next state write after a takeover is refused undecoded and the entry set aside", async () => {
    for (const arm of ["taken over", "retaken elsewhere"] as const) {
        const w = await heldWriter()
        let handles: { dispose(): Promise<void> }[] = []
        try {
            assert.deepEqual(await w.start(false), { accepted: true }, "control: the entry's own write lands")
            handles = await moveAway(w.h, arm === "retaken elsewhere")
            const before = (await raw(w.h.core)).state
            w.entry.policy!.checkpointEpoch += 1
            assert.deepEqual(await w.start(false), { accepted: false }, arm)
            assert.deepEqual((await raw(w.h.core)).state, before, `${arm}: nothing written`)
            assert.equal(w.h.owner.sessions.has(SESSION), false, `${arm}: the earlier lifetime is set aside`)
        } finally { for (const handle of handles) await handle.dispose(); await w.h.close() }
    }
})

// --- Review r4 (GPT-6.2 Astra and DeepSeek, Dec 5), folded in Revision 5: one lifetime identity, the tenure. ---

const parkRecorder = (core: ContextDomain, current: () => object | undefined) => {
    const parked: string[] = []
    return { parked, context: observeHandoverContext(core, (sessionID) => { parked.push(sessionID) }, () => current()) }
}

test("CP-103 R5 (review r4 item 1): a fork child of a taken-over session rebases a lost write; it is not an earlier lifetime", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await tenure(core, "fixture-z", [])
    const h = await harness(undefined, { core }) // ICM takes the session over: a tenure
    try {
        await h.prepare()
        const parent = await raw(core)
        assert.equal(typeof parent.tenureStart, "number")
        const childID = "ses_cp103_r5_fork_child" as typeof SESSION
        // Through an early row: the child copies no later commit, so its revisions (its CAS base) restart below the tenure.
        const fork = core.drive.fork({ sessionID: childID, eventID: "evt_cp103_r5_fork", through: parent.rows[0].seq })
        const child = createFake([], { sessionID: childID, snapshot: fork.snapshot })
        const view = await child.domain.view(childID, { presented: false })
        assert.equal(view.tenureStart, parent.tenureStart, "the child inherits the tenure")
        assert.ok(view.revision < view.tenureStart!, "its revisions restart below the tenure")
        const moved = await child.domain.commit(childID, { base: view.revision, author: { kind: "operator" }, records: [],
            state: encodeIcmV2State({ ...createIcmV2State(), writerSessionID: childID }) } as any)
        assert.ok(moved.ok, "a competing write moves the child's head")
        const policy = {}, { parked, context } = parkRecorder(child.domain, () => policy)
        const out = await commitIcmV2StateRebased(context as any, childID, {
            base: view.revision, tenure: tenureStartOf(view), author: { kind: "preparation" },
            state: { ...createIcmV2State(), writerSessionID: childID, checkpointEpoch: 1 },
            rebase: ({ state }) => ({ ...state, checkpointEpoch: 1 }),
        })
        assert.equal(out.status, "committed", "the lost compare-and-set rebases in the child's own tenure")
        assert.equal(out.rebased, true)
        assert.deepEqual(parked, [], "nothing set aside")
        assert.equal(decodeIcmV2State((await child.domain.view(childID, { presented: false })).state).checkpointEpoch, 1)
    } finally { await h.close() }
})

test("CP-103 R5 (review r4 item 2): a writer superseded by another tenure sets aside only its own lifetime, never a successor", async () => {
    for (const arm of ["its own lifetime still current", "a successor installed during the read"] as const) {
        const h = await harness()
        let handles: { dispose(): Promise<void> }[] = []
        try {
            await h.prepare()
            const composed = await raw(h.core)
            handles = await moveAway(h, true) // ICM -> Z -> ICM elsewhere: another tenure
            const own = {}, successor = {}
            let current: object = own, swap = arm === "a successor installed during the read"
            const domain: ContextDomain = { ...h.core.domain, view: async (...args: Parameters<ContextDomain["view"]>) => {
                const view = await h.core.domain.view(...args)
                if (swap) { current = successor; swap = false }
                return view
            } }
            const { parked, context } = parkRecorder(domain, () => current)
            const before = await raw(h.core)
            const out = await commitIcmV2StateRebased(context as any, SESSION, {
                base: composed.revision, tenure: tenureStartOf(composed), author: { kind: "preparation" },
                state: { ...createIcmV2State(), writerSessionID: SESSION, checkpointEpoch: 7 },
                rebase: ({ state }) => ({ ...state, checkpointEpoch: 7 }),
            })
            assert.deepEqual(out, { status: "superseded", rebased: true }, `${arm}: no revision is offered to pair with`)
            assert.deepEqual(parked, arm === "its own lifetime still current" ? [SESSION] : [], arm)
            const after = await raw(h.core)
            assert.deepEqual([after.revision, after.state], [before.revision, before.state], `${arm}: nothing written`)
        } finally { for (const handle of handles) await handle.dispose(); await h.close() }
    }
})

/** Core hands the session back to native compaction and returns it to ICM, still registered here: a same-owner
 * return, with a new enrollment and no tenure (CP-ctx-103 R6). */
async function returnToIcm(h: Awaited<ReturnType<typeof harness>>) {
    const before = await raw(h.core)
    const mark = await h.core.drive.handover()
    assert.ok(mark, "ICM handed the session over")
    assert.equal(await h.core.drive.enroll(facts()), true, "and Core returned it to ICM")
    const after = await raw(h.core)
    assert.equal(after.owner, "icm")
    assert.ok(after.enrolledSeq! > before.enrolledSeq!, "a new enrollment")
    assert.equal(after.tenureStart, before.tenureStart, "no new tenure: the same owner returned")
    return Object.assign(after, { markSeq: mark!.boundary.seq })
}

test("CP-103 R6 (review r4 items 1, 3; r5 finding 1): accounting is never refreshed or decoded from a view that ended its entry's lifetime", async () => {
    for (const arm of ["same enrollment", "same-owner return: refuse", "same-owner return: report", "ICM's retake elsewhere: refuse"] as const) {
        const h = await harness()
        let handles: { dispose(): Promise<void> }[] = []
        try {
            await h.prepare()
            const entry = h.owner.sessions.get(SESSION)!, before = entry.accounting!
            assert.equal(entry.enrollment, (await raw(h.core)).enrolledSeq, "the entry belongs to its enrollment")
            if (arm === "same enrollment") assert.ok((await h.core.domain.commit(SESSION, { base: (await raw(h.core)).revision,
                author: { kind: "operator" }, records: [] })).ok)
            else if (arm === "ICM's retake elsewhere: refuse") handles = await moveAway(h, true)
            else await returnToIcm(h)
            const head = await raw(h.core)
            // h.context is the observed context, as in production: the view this reads ends the entry where it arrives.
            const run = ensureAccountingFacts(h.context, entry, facts(head.revision), () => {}, undefined,
                arm === "same-owner return: report" ? "report" : "refuse")
            if (arm === "same enrollment") {
                await run
                assert.notEqual(entry.accounting, before, "control: the lifetime's own head refreshes")
                assert.equal(entry.accounting!.expectedRevision, head.revision)
                assert.equal(h.owner.sessions.get(SESSION), entry, "control: the entry stays")
                continue
            }
            if (arm === "same-owner return: report")
                assert.equal((await run)?.enrolledSeq, head.enrolledSeq, "the owner's warm preparation gets the view back")
            else await assert.rejects(run, /superseded/)
            assert.equal(entry.accounting, before, `${arm}: nothing refreshed, no label fields or enrollment installed`)
            assert.equal(h.owner.sessions.has(SESSION), false, `${arm}: the entry was set aside where the view arrived`)
            assert.equal(entry.policy, null, `${arm}: its phase, queue and grants go with it`)
        } finally { for (const handle of handles) await handle.dispose(); await h.close() }
    }
})

test("CP-103 R5 (review r4 item 5): a read-only command answers only while its lifetime manages the session and is current", async () => {
    for (const arm of ["owned", "handed back to native compaction", "restored during the read"] as const) {
        const h = await harness()
        try {
            await h.prepare()
            const getSlot = (sessionID: typeof SESSION) => h.owner.sessions.get(sessionID)
            let swap = arm === "restored during the read"
            const domain: ContextDomain = { ...h.context, view: async (...args: Parameters<ContextDomain["view"]>) => {
                const view = await h.context.view(...args)
                if (swap) {
                    swap = false
                    const entry = getSlot(SESSION)!
                    h.owner.sessions.set(SESSION, { ...entry, policy: { ...entry.policy! } } as any)
                }
                return view
            } }
            const context = observeHandoverContext(domain, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING),
                (sessionID) => getSlot(sessionID)?.policy ?? undefined)
            const commands = createIcmV2CommandServices({ context, getSlot, config: h.config, logger: h.logger, activation: { closed: false } })
            if (arm === "handed back to native compaction") assert.ok(await h.core.drive.handover())
            assert.equal(await commands.current!(SESSION), arm === "owned", arm)
            if (arm === "handed back to native compaction") assert.equal(h.owner.sessions.has(SESSION), false, "set aside")
            if (arm === "restored during the read") assert.ok(h.owner.sessions.has(SESSION), "the successor is not set aside")
        } finally { await h.close() }
    }
})


// --- Review r5 (GPT-6.2 Astra, Dec 5), folded in Revision 6: an entry belongs to one enrollment. A view showing a newer
// enrollment or another owner ends it where the view arrives (observeHandoverContext). ---

test("CP-103 R6 (review r5 finding 1; r6 finding 7): a same-owner return ends the entry; ICM's records stay in raw history, its block numbers continue, and the phase, queue and grants are dropped", async () => {
    for (const arm of ["control: same enrollment", "return, accounting projection first", "return, preparation first"] as const) {
        const h = await harness()
        try {
            await h.prepare()
            // A real ICM record before the return (a compress carrier, b4): the next block is b5.
            const saved = await raw(h.core)
            assert.ok((await h.core.domain.commit(SESSION, { base: saved.revision, author: { kind: "operator" }, records: [{
                id: "r6_block", kind: "carrier", anchor: id("goal"), text: "earlier synthesis", meta: { v: 2, kind: "legacy-compress", blockId: 4 },
            }], state: encodeIcmV2State({ ...decodeIcmV2State(saved.state), blockLabelHighWater: 4 }) } as any)).ok)
            await h.prepare()
            const first = h.owner.sessions.get(SESSION)!
            const records = (await readPolicyView(h.context, SESSION, first, h.config, h.logger)).basis.view.records.map((r) => r.id)
            assert.deepEqual(records, ["r6_block"], "the record is in the active segment before the return")
            assert.equal(first.policy!.outputAuthority.nextCompressBlockId, 5)
            first.policy!.contextAwareness.managementPhaseActive = true
            first.policy!.promotedCallIds.add("call_r6_grant")
            if (arm === "control: same enrollment") {
                assert.ok((await h.core.domain.commit(SESSION, { base: (await raw(h.core)).revision, author: { kind: "operator" }, records: [] })).ok)
            } else {
                first.policy!.stagedOps.push({ seq: 99 } as any) // never read: the entry ends before anything plans with it
                await returnToIcm(h)
            }
            const head = await raw(h.core)
            if (arm === "return, accounting projection first")
                await assert.rejects(ensureAccountingFacts(h.context, first, facts(head.revision), () => {}), /superseded/)
            await h.prepare()
            const now = h.owner.sessions.get(SESSION)!
            if (arm === "control: same enrollment") {
                assert.equal(now, first, "control: the same enrollment keeps its entry")
                assert.equal(now.policy!.contextAwareness.managementPhaseActive, true)
                continue
            }
            assert.notEqual(now, first, `${arm}: a fresh entry`)
            assert.equal(first.policy, null, `${arm}: the earlier enrollment's entry was set aside`)
            assert.equal(now.enrollment, head.enrolledSeq)
            // Drops: the earlier enrollment's in-memory phase, queue and grants (a phase close discards a queue as well).
            assert.equal(now.policy!.contextAwareness.managementPhaseActive, false, `${arm}: no phase carried`)
            assert.deepEqual(now.policy!.stagedOps, [], `${arm}: no queue carried`)
            assert.equal(now.policy!.promotedCallIds.size, 0, `${arm}: no grant carried`)
            // Keeps: ICM's own durable record in raw history (not retired), outside the active segment the handover mark
            // starts; and its block numbering, with no reuse.
            const kept = (await raw(h.core)).records.find((entry) => entry.id === "r6_block")
            assert.ok(kept && !kept.retired, `${arm}: the record stays in raw history, not retired`)
            assert.deepEqual((await readPolicyView(h.context, SESSION, now, h.config, h.logger)).basis.view.records.map((r) => r.id), [],
                `${arm}: and is outside the active segment after the mark`)
            assert.equal(now.policy!.outputAuthority.nextCompressBlockId, 5, `${arm}: block numbers continue`)
        } finally { await h.close() }
    }
})

test("CP-103 R6 (review r5 finding 2): a warm preparation never sets aside a successor installed after the view that ended its entry", async () => {
    for (const arm of ["no successor", "a successor installed meanwhile"] as const) {
        const h = await harness()
        try {
            await h.prepare()
            const first = h.owner.sessions.get(SESSION)!
            await returnToIcm(h)
            let successor: typeof first | undefined, laterSetAsides = 0
            if (arm === "a successor installed meanwhile") {
                // A fully restored successor for the new enrollment, from another lifecycle controller.
                const firstPolicy = first.policy
                const lifecycle = createIcmV2Lifecycle({ context: h.core.domain, sessions: new Map(), reader: h.services.reader,
                    invalidatePlaceholders() {}, queueDropped() {}, log() {} })
                successor = (await lifecycle.restore(SESSION, await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })))!
                assert.ok(successor.policy)
                // Its restore read the session through this activation's reader, whose view of the new enrollment ended
                // `first`, as R6 intends. Put the earlier lifetime back as the current entry, so the next preparation meets
                // it as the review's case does: still current until its refresh read arrives.
                assert.equal(first.policy, null)
                first.policy = firstPolicy
                h.owner.sessions.set(SESSION, first)
                // It is published right after the view that ends the first entry arrives, before the preparation resumes.
                const setAside = h.owner.setAside
                let installed = false
                h.owner.setAside = ((sessionID: typeof SESSION, reason?: string) => {
                    if (installed) laterSetAsides++
                    setAside(sessionID, reason)
                    if (sessionID === SESSION && successor && !installed) { installed = true; h.owner.sessions.set(SESSION, successor) }
                }) as typeof setAside
            }
            await h.prepare()
            if (arm === "no successor") {
                assert.notEqual(h.owner.sessions.get(SESSION), first, "control: the ended entry is replaced by a fresh one")
                continue
            }
            // Finding 2's failure was a set-aside of whatever entry was current when the preparation resumed, which
            // nulled the successor's policy. A later warm restore may still replace it; that revokes nothing.
            assert.equal(laterSetAsides, 0, "nothing is set aside after the successor is published")
            assert.ok(successor!.policy, "the successor's policy is intact")
            assert.equal(h.owner.sessions.get(SESSION)?.enrollment, successor!.enrollment, "the current entry is the new enrollment's")
        } finally { await h.close() }
    }
})

test("CP-103 R6 (review r5 finding 3): a reconciliation after a return restores afresh even when another controller stored the reset", async () => {
    for (const arm of ["control: same enrollment", "return, reset already stored"] as const) {
        const h = await harness()
        try {
            await h.prepare()
            const first = h.owner.sessions.get(SESSION)!
            first.policy!.contextAwareness.managementPhaseActive = true
            if (arm === "return, reset already stored") {
                const returned = await returnToIcm(h)
                const state = decodeIcmV2State(returned.state)
                assert.ok((await h.core.domain.commit(SESSION, { base: returned.revision, author: { kind: "preparation" }, records: [],
                    state: encodeIcmV2State({ ...state, compactionProcessedSeq: returned.markSeq }) } as any)).ok,
                    "another ICM controller stored the reset")
            }
            await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION } as any)
            const now = h.owner.sessions.get(SESSION)
            if (arm === "control: same enrollment") {
                assert.equal(now, first, "control: the same enrollment keeps its entry")
                assert.equal(now!.policy!.contextAwareness.managementPhaseActive, true)
                continue
            }
            assert.equal(first.policy, null, "the earlier enrollment's entry was set aside")
            assert.ok(now && now !== first, "the reconciliation restored a fresh entry")
            assert.equal(now!.policy!.contextAwareness.managementPhaseActive, false, "no phase of the earlier enrollment")
        } finally { await h.close() }
    }
})
