/**
 * CP-ctx-068 R3 — installing callers, sweep and fork (§6 T13–T14c).
 *
 * Restores go into FRESH states with empty in-process stores; the live-state cases are named.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { harness, id, row, model, request, usage, type ServicesFixture } from "./host-v2-services-fixture"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { createIcmV2State, decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"

/** Same service/reader composition as host-v2-fork-unit-fixture, with a fresh owner per load. */
async function nativeForkOwner(core: ReturnType<typeof createFake>, h: ServicesFixture) {
    let owner!: ReturnType<typeof createIcmV2Owner>
    const services = createIcmV2DriverServices({ context: core.domain, config: h.config, logger: h.logger,
        ordinaryCounters: h.ordinaryCounters, getSlot: (sid) => owner.sessions.get(sid), applied() {}, queueDropped() {} })
    owner = createIcmV2Owner({ context: core.domain }, { config: h.config, reader: services.reader,
        isSubagent: async () => false, enrollmentReady: () => true,
        hooks: { preRender: services.preRender, project: services.accounting.project,
            floor: services.floor.floor, prepared: services.accounting.prepared },
        invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped, log() {} })
    const registration = await owner.register()
    return { owner, close: async () => { await registration.dispose(); services.dispose() } }
}

describe("CP-ctx-068 R3 — native fork policy and record retention (T13, T13b, T13c)", () => {
    // PORT_M: CP074 §2.13/R46/R50 separates policy reset from record lifetime.
    // T13's old journalCount===0 becomes retained-but-unshown pre-boundary records;
    // T13b keeps the post-summary product. T13c's v1 no-witness spurious reset is
    // replaced by R50's exact immediate-parent horizon, even without an entry/reading.
    // User1100 clears ONLY the child's capacity/reset-notice evidence independently.
    // Source rows/usage and the re-armed K8 latches below are fixture preconditions,
    // not a real model, compaction runner, command or management-application claim.
    //
    // CP-ocp-097 Part 2: native compaction is off under an accepted owner and Core emits no `compaction`, handover or
    // return event. The boundaries below are therefore REAL handovers kept by their returns (owner, K-8 and records
    // stay), and the "processed" step explicitly invokes the retained reconciliation component. It is not a
    // callback promised at return; P2 W1 separately covers ordinary preRender detection. Both effects are asserted:
    // a handover FREEZES the managed window as copies, so a pre-boundary summary survives as plain copied text instead
    // of disappearing from presentation; and the owner's reader is scoped at the latest marked boundary (B-2), so
    // records created before it are out of the owner's scope. Retention of the records themselves is unchanged.
    const cases = [
        { name: "T13 unprocessed compaction resets policy, not retained records", processed: false, post: false, prefix: false, empty: false },
        { name: "T13b processed full fork retains its post-summary product", processed: true, post: true, prefix: false, empty: false },
        { name: "T13b prefix drops the bound reading; immediate-parent horizon retains the product", processed: true, post: true, prefix: true, empty: false },
        { name: "T13c processed prefix with no records/late reading needs no spurious reset", processed: true, post: false, prefix: true, empty: true },
    ] as const
    for (const c of cases) it(c.name, async () => {
        const h = await harness()
        try {
            await h.prepare()
            const write = async (records: Parameters<typeof h.core.domain.commit>[1]["records"], seed?: ReturnType<typeof createIcmV2State>) => {
                const view = await h.core.domain.view(SESSION, { presented: false })
                const result = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" },
                    records, ...(seed ? { state: encodeIcmV2State(seed) } : {}) })
                assert.equal(result.ok, true, JSON.stringify(result))
            }
            const unit = (name: string, anchor: ReturnType<typeof id>, seq: number, blockId: number) => [
                { id: `${name}_summary`, kind: "carrier" as const, anchor, text: `${name} synthesis`,
                    meta: { v: 2, kind: "legacy-compress", blockId } },
                { id: `${name}_omit`, kind: "omit" as const, intervals: [{ lo: seq, hi: seq }], unit: `${name}_summary`,
                    meta: { v: 2, kind: "floor" } },
            ]
            await write(c.empty ? [] : unit("old", id("body"), 2, 1),
                { ...createIcmV2State(), writerSessionID: SESSION, activated: true })
            const first = await h.core.drive.handover({}, facts(0, SESSION))
            assert.ok(first)
            assert.equal(await h.core.drive.returned(), true)
            if (c.processed) {
                await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
                assert.equal(decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state).compactionProcessedSeq, first.boundary.seq,
                    "the explicitly invoked lifecycle component, not a manually assigned processed marker")
            }
            const postSeq = h.core.drive.snapshot().clock + 1
            h.core.drive.append(row(postSeq, "r3_post", "assistant", { content: [{ type: "text", text: "post-compaction work" }] }))
            if (c.post) await write(unit("post", id("r3_post"), postSeq, 2))
            const readingSeq = h.core.drive.snapshot().clock + 1
            h.core.drive.append(row(readingSeq, "r3_late_reading", "assistant", { content: [{ type: "text", text: "late findings" }], tokens: usage() }))
            await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("r3_late_reading"), attempt: 0,
                revision: (await h.core.domain.view(SESSION, { presented: false })).revision, boundary: model, request: request([]) })
            let laterBoundary = -1
            if (c.prefix) {
                // The parent's LATER boundary, which the prefix fork excludes but whose marker its K-8 copy carries.
                const second = await h.core.drive.handover({}, facts(0, SESSION))
                assert.ok(second)
                assert.equal(await h.core.drive.returned(), true)
                await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
                laterBoundary = second.boundary.seq
            }
            const processed = decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state)
            await write([], { ...processed, checkpointEpoch: 2, initManagementUsedThisEpoch: true,
                capacityManagementOccurred: true, resetNoticeShown: true, resetCount: 3, accumulationAnchor: 4321 })
            const parent = structuredClone(await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
            const sessionID = `ses_r3_${c.name.split(" ")[0]}_${c.prefix}_${c.empty}` as typeof SESSION
            const fork = h.core.drive.fork({ sessionID, eventID: `evt_${sessionID}`,
                through: c.prefix ? (c.empty ? first.boundary.seq : postSeq) : readingSeq })
            const copied = structuredClone(fork.snapshot)
            assert.equal(decodeIcmV2State(copied.state).compactionProcessedSeq,
                c.prefix ? laterBoundary : c.processed ? first.boundary.seq : null)
            for (const delivered of [true, false]) {
                const core = createFake([], { sessionID, snapshot: structuredClone(copied) })
                const child = await nativeForkOwner(core, h)
                try {
                    assert.equal(child.owner.sessions.size, 0, "each path starts entry-free, with fresh services")
                    if (delivered) await core.drive.lifecycle(fork.event)
                    else await core.drive.preRender(facts((await core.domain.view(sessionID, { presented: false })).revision, sessionID))
                    const entry = child.owner.sessions.get(sessionID)!
                    assert.ok(entry, "the actual lifecycle/cold load must publish the child")
                    assert.equal(core.drive.status().status, "active")
                    assert.equal(entry.ownerState.compactionProcessedSeq, first.boundary.seq, "R50 normalizes against the child's actual horizon")
                    assert.equal(entry.ownerState.initManagementUsedThisEpoch, c.processed, "only an owed compaction resets this latch")
                    assert.equal(entry.ownerState.accumulationAnchor, c.processed ? 4321 : null)
                    assert.equal(entry.ownerState.capacityManagementOccurred, false, "User1100: no parent reset authority")
                    assert.equal(entry.ownerState.resetNoticeShown, false)
                    assert.equal(entry.ownerState.checkpointEpoch, 2)
                    assert.equal(entry.ownerState.resetCount, 3, "diagnostic, not authority")
                    const view = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
                    assert.deepEqual(view.records.map((r) => r.id).sort(), c.empty ? [] : c.post
                        ? ["old_omit", "old_summary", "post_omit", "post_summary"] : ["old_omit", "old_summary"],
                        "R46 resets no Core presentation record")
                    // Core-level presentation first (independent of the owner's reader). The handover froze the managed
                    // window as copies, so the old unit's summary survives as ordinary copied text: it is shown once,
                    // not hidden. The post-boundary unit still presents its own product.
                    const shown = JSON.stringify(await core.domain.bodies(sessionID, undefined, { presented: true, boundary: model }))
                    assert.equal(shown.includes("old synthesis"), !c.empty, "frozen as plain copied text, not an active block")
                    assert.equal(shown.includes("post synthesis"), c.post)
                    assert.equal((await core.domain.readings(sessionID, {})).some((r) => r.seq === readingSeq), !c.prefix,
                        "the prefix truly drops the latest prepared reading")
                    const revision = view.revision
                    await core.drive.lifecycle({ type: "reconcile", sessionID })
                    assert.equal((await core.domain.view(sessionID, { presented: false })).revision, revision, "no repeated reset write")
                    // B-2-dependent: the owner's reader is scoped at the child's latest marked boundary (the first
                    // handover). The old unit was created before it, so it is out of the reader's scope; only the
                    // post-boundary unit is a block. Unscoped (the base), this read refuses on the repeated call IDs.
                    const policy = await readPolicyView(core.domain, sessionID, entry, h.config, h.logger)
                    assert.equal(policy.basis.history.graph.records.length, c.post ? 1 : 0,
                        "records created before the marked boundary are outside the owner's scope")
                    assert.equal(policy.snapshot.view.activeBlocks.size, c.post ? 1 : 0,
                        "only the post-boundary unit is an active block")
                    assert.equal(JSON.stringify(policy.messages).includes("post synthesis"), c.post)
                } finally { await child.close() }
            }
            assert.deepEqual(await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }), parent,
                "fork, lifecycle, cold reconstruction and child writes leave the parent untouched")
        } finally { await h.close() }
    })
})

// T14 and T14c retired (necessity N3), v1-only, canonical v1 keeps them: "sweep processes a
// compaction first" and "sweep refuses during an unfinished compaction" drove handleSweepCommand's
// own checkSession compaction processing and unfinished-summary refusal before its sidecar save.
// On v2, Core owns compaction rows and settledness: the native sweep commits through Core with an
// operator author bound to the newest settled row and leaves an unsettled row's outputs out
// (host-v2-nec-sweep "a call in the running step" and "an unfinished row before a newer user row").

// T14b retired. Its two v1 enrollment-installation controls (sidecar processed before install
// and saved; no sidecar, no write) went with v1's chat.message enrollment handler. v2 restores on
// its owner's cold path: host-v2-compaction "R-46: cold restart repairs an unprocessed return
// boundary before publishing state; failed first load retries" and "R-46: same-session equal
// marker writes nothing, and an older/vanished boundary never regresses it". Its /icm control
// (temporary sidecar restore before the command) went with v1's /icm sidecar restore: the native
// /icm reads the live owner policy (host-v2-activation "/icm: ... match pinned v1").
