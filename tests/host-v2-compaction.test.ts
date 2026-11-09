import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { facts, fixtureRows, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { ContextDomain, StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createIcmV2Owner, type IcmV2OwnerSession } from "../lib/host/v2/owner"
import { createIcmV2State, encodeIcmV2State, decodeIcmV2State } from "../lib/host/v2/state"
import { IcmV2CommitRejected } from "../lib/host/v2/lifecycle"
import type { StagedOperation } from "../lib/state/types"

const sid = (id: string) => id as Session.ID
const id = (id: string) => id as SessionMessage.ID
const native = () => sessionRows((row) => row.seq <= 7)
function compaction(seq: number, completed = true): StoredRow {
    const source = fixtureRows().find(
        (row) => row.message.id === (completed ? "msg_compaction" : "msg_compacting"),
    )!
    return {
        seq,
        message: decodeRow({
            ...source.message,
            id: `msg_comp_${seq}`,
            time: { ...source.message.time, created: seq },
        }),
    }
}
function fixture(
    core = createFake(native(), { sessionID: SESSION }),
    sessionID = SESSION,
    wrap?: (context: ContextDomain) => ContextDomain,
    denyLabels = false,
) {
    const context = wrap?.(core.domain) ?? core.domain
    const config = deepCloneConfig(defaultConfig)
    if (denyLabels) config.tools.compress.permission = "deny"
    let restored = 0
    const owner = createIcmV2Owner(
        { context },
        {
            config,
            enrollmentReady: () => true,
            isSubagent: async () => false,
            reader: {
                restore: async () => {
                    restored++
                },
                operationsSurvive: async (_id, ops) => ops.map(() => true),
            },
            hooks: {
                preRender: async () => {},
                project: async () => ({ figure: 0, overTrigger: false }),
                floor: async () => ({}),
                prepared: async () => {},
            },
            invalidatePlaceholders: () => {},
            queueDropped: () => {},
            log: () => {},
        },
    )
    return { core, context, owner, sessionID, restored: () => restored }
}
type Fixture = ReturnType<typeof fixture>
async function enroll(h = fixture()) {
    await h.owner.register()
    await h.core.drive.enroll(facts(0, h.sessionID))
    return h
}
async function start(h: Fixture) {
    await h.owner.registration.hooks.preRender(facts(0, h.sessionID))
    return h.owner.sessions.get(h.sessionID)!
}
async function save(h: Fixture, state: ReturnType<typeof createIcmV2State>) {
    const view = await h.core.domain.view(h.sessionID, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(h.sessionID, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                state: encodeIcmV2State(state),
            })
        ).ok,
        true,
    )
}
async function stored(h: Fixture) {
    return decodeIcmV2State((await h.core.domain.view(h.sessionID, { presented: false })).state)
}
function policyHistory(sessionID = SESSION) {
    const state = createIcmV2State()
    Object.assign(state, {
        writerSessionID: sessionID,
        activated: true,
        checkpointEpoch: 3,
        managementCycleCount: 9,
        resetCount: 4,
        blockLabelHighWater: 42,
        accumulationAnchor: 4321,
        capacityManagementOccurred: true,
        resetNoticeShown: true,
        initManagementUsedThisEpoch: true,
        initControlRecord: {
            messageID: "msg_tools",
            seq: 3,
            source: "tool",
            callID: "c1",
            epoch: 3,
            used: false,
        },
        stats: { manageTokenCounter: 17, totalManageTokens: 81 },
    })
    return state
}
function warm(entry: IcmV2OwnerSession) {
    const policy = entry.policy!
    policy.contextAwareness.managementPhaseActive = true
    policy.phaseReason = "capacity-threshold"
    policy.promotedCallIds.add("c1")
    policy.allPromoted = true
    policy.stagedOps = [
        {
            tool: "prune",
            seq: 1,
            callIDs: ["c1"],
            origins: new Map(),
            plannedDelta: 1,
            counterEpoch: "fixture",
        } satisfies StagedOperation,
    ]
}
function assertReset(entry: IcmV2OwnerSession, seq: number) {
    const state = entry.ownerState
    assert.equal(state.compactionProcessedSeq, seq)
    assert.equal(state.initControlRecord, null)
    assert.equal(state.initManagementUsedThisEpoch, false)
    assert.equal(state.capacityManagementOccurred, false)
    assert.equal(state.resetNoticeShown, false)
    assert.equal(
        state.accumulationAnchor,
        null,
        "unestablished: no figure exists to re-anchor from",
    )
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
    assert.equal(entry.policy!.promotedCallIds.size, 0)
    assert.deepEqual(entry.policy!.stagedOps, [])
}
function assertHistory(entry: IcmV2OwnerSession) {
    assert.equal(entry.ownerState.activated, true)
    assert.equal(entry.ownerState.checkpointEpoch, 3)
    assert.equal(entry.ownerState.managementCycleCount, 9)
    assert.equal(entry.ownerState.resetCount, 4)
    assert.equal(entry.ownerState.blockLabelHighWater, 42)
    assert.deepEqual(entry.ownerState.stats, { manageTokenCounter: 17, totalManageTokens: 81 })
}

test("R-46 schema: detached marker/writer roundtrip, legacy defaults and invalid values", () => {
    const state = policyHistory()
    state.compactionProcessedSeq = 0
    assert.deepEqual(decodeIcmV2State(encodeIcmV2State(state)), state)
    const { compactionProcessedSeq: _marker, writerSessionID: _writer, ...old } = createIcmV2State()
    let result: ReturnType<typeof createIcmV2State> | undefined
    try {
        result = decodeIcmV2State({ version: 1, blob: old })
    } catch {}
    assert.deepEqual(
        result,
        createIcmV2State(),
        "legacy pre-marker state defaults to unprocessed/unknown",
    )
    for (const compactionProcessedSeq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => encodeIcmV2State({ ...state, compactionProcessedSeq }))
    }
    assert.throws(() => encodeIcmV2State({ ...state, writerSessionID: "" }))
})

// Part 2 note for this suite. Native compaction is off under an accepted owner and Core emits no `compaction`, handover
// or return lifecycle event. The K-8 marker/reset machinery stays for the boundaries that can still exist: a
// checkpoint stored BEFORE enrollment (initial rows) and the marked boundary row a handover writes and the return keeps
// (owner, records and template stay, so the boundary owes K-8 a reset). Tests below that used to append a compaction row
// to an enrolled session now drive a real handover and return. Their explicit reconcile stimulus exercises
// the retained reset component; ordinary warm-return detection is covered by P2 W1's preRender regressions.
test("R-46: rejected return-boundary commit preserves warm state; reconcile repairs once before local reset", async () => {
    let reject = false
    let writes = 0
    let entry!: IcmV2OwnerSession
    const h = await enroll(
        fixture(undefined, SESSION, (core) => ({
            ...core,
            commit: async (session, input) => {
                if (input.state) {
                    writes++
                    if (reject) return { ok: false, rejected: [{ code: "stale-base" }] }
                    if (entry)
                        assert.equal(
                            entry.policy!.contextAwareness.managementPhaseActive,
                            true,
                            "local reset must follow commit",
                        )
                }
                return core.commit(session, input)
            },
        })),
    )
    await save(h, policyHistory())
    entry = await start(h)
    warm(entry)
    const graph = entry.policy!.outputAuthority
    const regionJournal = entry.policy!.manage.regionEvidence
    const before = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: before.revision,
                author: { kind: "tool-call", messageID: id("msg_tools"), callID: "c1" },
                records: [
                    {
                        kind: "replace",
                        id: "kept-effect",
                        field: "text",
                        target: { messageID: id("msg_user") },
                        value: "managed",
                    },
                ],
            })
        ).ok,
        true,
    )
    const records = (await h.core.domain.view(SESSION, { presented: false })).records
    const handed = await h.core.drive.handover({}, facts(0, SESSION))
    assert.ok(handed)
    assert.equal(await h.core.drive.returned(), true)
    reject = true
    await assert.rejects(
        Promise.resolve(h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })),
        IcmV2CommitRejected,
    )
    assert.equal(writes, 2)
    assert.equal((await stored(h)).compactionProcessedSeq, null)
    assert.equal(entry.ownerState.compactionProcessedSeq, null)
    assert.equal(entry.policy!.stagedOps.length, 1)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    assert.equal(entry.reconcilePending, true)
    reject = false
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(writes, 3)
    assertReset(entry, handed.boundary.seq)
    assertHistory(entry)
    assert.equal(entry.ownerState.writerSessionID, SESSION)
    assert.strictEqual(entry.policy!.outputAuthority, graph)
    assert.strictEqual(entry.policy!.manage.regionEvidence, regionJournal)
    assert.deepEqual((await h.core.domain.view(SESSION, { presented: false })).records, records)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(writes, 3, "the repaired marker is idempotent")
})

test("R-46: a timed-out/lost callback is repaired by Core's next preRender reconcile", async () => {
    let unblock!: () => void
    const blocked = new Promise<void>((resolve) => {
        unblock = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
        entered = resolve
    })
    let lose = true
    const core = createFake(native(), { sessionID: SESSION, budgets: { lifecycle: 5 } })
    const h = await enroll(
        fixture(core, SESSION, (domain) => ({
            ...domain,
            commit: async (session, input) => {
                if (input.state && lose) {
                    entered()
                    await blocked
                    return { ok: false, rejected: [{ code: "stale-base" }] }
                }
                return domain.commit(session, input)
            },
        })),
    )
    await save(h, policyHistory())
    const entry = await start(h)
    warm(entry)
    // Start reconciliation explicitly, then exercise Core's generic failed-hook recovery.
    // Neither the handover nor its return itself emits this callback.
    const handed = await core.drive.handover({}, facts(0, SESSION))
    assert.ok(handed)
    assert.equal(await core.drive.returned(), true)
    const callback = core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
    await started
    await callback
    assert.deepEqual(core.drive.warnings(), [{ hook: "lifecycle", budget: 5 }], "the reconcile callback really timed out")
    assert.equal(core.drive.status().status, "active", "Q-AW: one lifecycle timeout is transient")
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    // Q-AW per hook: a second consecutive lifecycle timeout stands failed.
    await core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.deepEqual(core.drive.warnings(), [{ hook: "lifecycle", budget: 5 }, { hook: "lifecycle", budget: 5 }],
        "PREMISE: the second reconcile callback also timed out")
    assert.equal(core.drive.status().status, "failing", "Q-AW: two consecutive lifecycle timeouts stand failed")
    unblock()
    await new Promise((resolve) => setImmediate(resolve))
    lose = false
    await core.drive.preRender(facts())
    assertReset(entry, handed.boundary.seq)
    assert.equal(core.drive.status().status, "active", "Q-AW: the repairing reconcile, a lifecycle success, clears it")
})

test("Q-AW per hook with a thrown reconcile (the assembly sites' lifecycle failure): one is transient, two in a row stand failed, prepared's success does not clear them, lifecycle's own does", async () => {
    let failures = 0
    const core = createFake(native(), { sessionID: SESSION })
    const h = await enroll(
        fixture(core, SESSION, (domain) => ({
            ...domain,
            commit: async (session, input) => {
                if (input.state && failures > 0) {
                    failures--
                    throw new Error("injected reconcile commit failure")
                }
                return domain.commit(session, input)
            },
        })),
    )
    await save(h, policyHistory())
    const entry = await start(h)
    warm(entry)
    const handed = await core.drive.handover({}, facts(0, SESSION))
    assert.ok(handed)
    assert.equal(await core.drive.returned(), true)
    const status = () => core.drive.status().status
    failures = 2
    await core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(failures, 1, "PREMISE: the reconcile's state commit threw")
    assert.equal(status(), "active", "Q-AW: one lifecycle failure is transient")
    await core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(failures, 0, "PREMISE: it threw again")
    assert.equal(status(), "failing", "Q-AW: two consecutive lifecycle failures stand failed")
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("msg_qaw_prepared"), attempt: 0,
        revision: core.drive.snapshot().revision, boundary: facts().model, request: { system: [], messages: [], tools: [] } as any })
    assert.deepEqual(core.drive.warnings(), [], "prepared returned within its budget")
    assert.equal(status(), "failing", "Q-AW: another hook's success does not clear lifecycle's failure")
    await core.drive.preRender(facts()) // delivers Core's scheduled reconcile, which now commits
    assertReset(entry, handed.boundary.seq)
    assert.equal(status(), "active", "Q-AW: the reconcile's own success clears it")
})

test("R-46: cold restart repairs an unprocessed return boundary before publishing state; failed first load retries", async () => {
    const source = await enroll()
    await save(source, policyHistory())
    // The unprocessed boundary is a real handover's marked row, kept by the return and not yet in K-8's marker.
    const handed = await source.core.drive.handover({}, facts(0, SESSION))
    assert.ok(handed)
    assert.equal(await source.core.drive.returned(), true)
    const core = createFake([], { sessionID: SESSION, snapshot: source.core.drive.snapshot() })
    let reject = true
    let writes = 0
    const h = fixture(core, SESSION, (domain) => ({
        ...domain,
        commit: async (session, input) => {
            if (input.state) {
                writes++
                if (reject) return { ok: false, rejected: [{ code: "stale-base" }] }
            }
            return domain.commit(session, input)
        },
    }))
    await h.owner.register()
    await assert.rejects(start(h), IcmV2CommitRejected)
    assert.equal(h.owner.sessions.size, 0)
    assert.equal(h.restored(), 0, "reader/local state is not installed before the reset commit")
    assert.equal((await stored(h)).compactionProcessedSeq, null)
    reject = false
    const entry = await start(h)
    assertReset(entry, handed.boundary.seq)
    assertHistory(entry)
    await start(h)
    assert.equal(writes, 3, "two rejections (attempt and its one rebase), one acceptance; no loop")
})

test("R-46: same-session equal marker writes nothing, and an older/vanished boundary never regresses it", async () => {
    let writes = 0
    // The older boundary (20) is a checkpoint stored before enrollment; the newer one is a real handover's marked row
    // that the return keeps. Revert can later delete either: the marker only ever moves forward.
    const h = await enroll(
        fixture(createFake([...native(), compaction(20)], { sessionID: SESSION }), SESSION, (domain) => ({
            ...domain,
            commit: async (session, input) => {
                if (input.state) writes++
                return domain.commit(session, input)
            },
        })),
    )
    const handed = await h.core.drive.handover({}, facts(0, SESSION))
    assert.ok(handed)
    assert.equal(await h.core.drive.returned(), true)
    const boundary = handed.boundary.seq
    const state = policyHistory()
    state.compactionProcessedSeq = boundary
    await save(h, state)
    const entry = await start(h)
    warm(entry)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(writes, 0)
    assert.equal(entry.ownerState.accumulationAnchor, 4321, "a processed boundary clears nothing")
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    await h.core.drive.revert(boundary)
    assert.equal((await stored(h)).compactionProcessedSeq, boundary)
    assert.equal(entry.ownerState.compactionProcessedSeq, boundary)
    assert.equal(entry.ownerState.initManagementUsedThisEpoch, true)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    await h.core.drive.revert(20)
    assert.equal(entry.ownerState.compactionProcessedSeq, boundary)
    assert.equal(writes, 0)
})

/** `marker` is another history's K-8 marker; it must stay ahead of any boundary a child later writes. */
async function root(earlier = false, marker = 100) {
    const rootID = sid("ses_marker_root")
    const h = await enroll(
        fixture(
            createFake([...native(), ...(earlier ? [compaction(8)] : []), compaction(100)], {
                sessionID: rootID,
            }),
            rootID,
        ),
    )
    const state = policyHistory(rootID)
    state.compactionProcessedSeq = marker
    await save(h, state)
    return h
}
/** `ownBoundary`: the child's own new boundary. Native compaction is off under the copied owner, so it is a real
 * handover and return in the child's history, whose marked row owes K-8 a reset. */
async function fork(parent: Fixture, childID: Session.ID, through: number, ownBoundary = false) {
    const copied = parent.core.drive.fork({
        sessionID: childID,
        eventID: `evt_${childID}`,
        through,
    })
    const core = createFake([], { sessionID: childID, snapshot: copied.snapshot })
    let boundary: number | undefined
    if (ownBoundary) {
        const handed = await core.drive.handover({}, facts(0, childID))
        assert.ok(handed)
        assert.equal(await core.drive.returned(), true)
        boundary = handed.boundary.seq
    }
    let writes = 0
    const h = fixture(core, childID, (domain) => ({
        ...domain,
        commit: async (session, input) => {
            if (input.state) writes++
            return domain.commit(session, input)
        },
    }))
    await h.owner.register()
    return { ...h, event: copied.event, writes: () => writes, boundary }
}

test("R-46: direct prefix/full forks repair missed callbacks at cold restore and reconcile", async () => {
    const parent = await root()
    for (const through of [7, 100])
        for (const path of ["cold", "reconcile"] as const) {
            const childID = sid(`ses_direct_${through}_${path}`)
            const child = await fork(parent, childID, through, true)
            if (path === "cold") await start(child)
            else
                await child.owner.registration.hooks.lifecycle({
                    type: "reconcile",
                    sessionID: childID,
                })
            const entry = child.owner.sessions.get(childID)!
            assertReset(entry, child.boundary!)
            assertHistory(entry)
            assert.equal((await stored(child)).writerSessionID, childID)
            assert.equal(child.writes(), 1)
        }
})

test("R-46: first compiler-shaped batch writes normalized memory and child writer, without a normalization-only write", async () => {
    const childID = sid("ses_compiler_first")
    const child = await fork(await root(), childID, 7)
    const entry = await start(child)
    assert.equal(child.writes(), 0)
    assert.equal(
        (await stored(child)).compactionProcessedSeq,
        100,
        "stored provenance persists until a real write",
    )
    assert.equal(entry.ownerState.compactionProcessedSeq, null)
    assert.equal(entry.ownerState.writerSessionID, childID)
    assert.equal(
        entry.ownerState.initManagementUsedThisEpoch,
        true,
        "no completed child compaction means no reset",
    )
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const { commitFinishedGraph } = await import("../lib/host/v2/records/compile")
    const normalized = entry.ownerState
    const policy = await readPolicyView(child.context, childID, entry, defaultConfig, {
        info() {},
        debug() {},
        warn() {},
        error() {},
    } as any)
    assert.strictEqual(
        entry.ownerState,
        normalized,
        "the real reader preserves the load-normalized memory rather than re-decoding inherited K-8",
    )
    const target = policy.basis.view.rows.find((row) => row.type === "user")!
    const graph = structuredClone(policy.basis.policyGraph.graph)
    graph.legacyCompressedMessageIds.push(target.id)
    const written = await commitFinishedGraph(
        child.context,
        childID,
        entry,
        policy.basis,
        {
            graph,
            regions: policy.basis.policyGraph.regions,
            state: entry.ownerState,
        },
        { kind: "operator" },
        {
            revalue: async () => {
                throw new Error("unexpected normalization")
            },
        },
    )
    assert.equal(written.result.ok, true)
    assert.ok(
        written.compiled.records.some((record) => record.kind === "omit"),
        "actual record compiler, not a compiler-shaped direct Core write",
    )
    assert.equal(child.writes(), 1)
    assert.equal((await stored(child)).compactionProcessedSeq, null)
    assert.equal((await stored(child)).writerSessionID, childID)
})

test("R-46: a delivered fork normalizes without resetting a copied, already-processed compaction", async () => {
    const childID = sid("ses_single_copied")
    const child = await fork(await root(true), childID, 8)
    await child.owner.registration.hooks.lifecycle(child.event)
    const entry = child.owner.sessions.get(childID)!
    assert.equal(entry.ownerState.compactionProcessedSeq, 8)
    assert.equal(entry.ownerState.initManagementUsedThisEpoch, true)
    assert.ok(
        entry.ownerState.initControlRecord,
        "exact single-hop provenance does not spuriously retire the control record",
    )
})

test("R-46: rewritten intermediate makes a fork-of-fork exact", async () => {
    const parentID = sid("ses_rewritten_parent")
    const parent = await fork(await root(true), parentID, 8)
    const entry = await start(parent)
    entry.ownerState.stats.manageTokenCounter++
    const view = await parent.core.domain.view(parentID, { presented: false })
    assert.equal(
        (
            await parent.context.commit(parentID, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                state: encodeIcmV2State(entry.ownerState),
            })
        ).ok,
        true,
    )
    const childID = sid("ses_rewritten_child")
    const child = await fork(parent, childID, 8)
    const current = await start(child)
    assert.equal(current.ownerState.compactionProcessedSeq, 8)
    assert.equal(current.ownerState.initManagementUsedThisEpoch, true)
    assert.ok(current.ownerState.initControlRecord)
    assert.equal(child.writes(), 0)
})

test("R-46 residual: unrewritten World A resets spuriously and World B resets, including durable control/latch", async () => {
    for (const world of ["A", "B"] as const) {
        const parentID = sid(`ses_${world}_unrewritten`)
        // World A's boundary (8) is a checkpoint stored before enrollment, inside the prefix the root already held.
        // World B's is created in the PARENT's own history after the first fork: native compaction is off under an
        // accepted owner, so that is a real handover and return in the parent, and the child forks through the whole
        // marked unit. The root's marker must stay ahead of the boundary, and a return boundary is past every root row.
        const source = await root(world === "A", world === "A" ? 100 : 100_000)
        const copied = source.core.drive.fork({
            sessionID: parentID,
            eventID: `evt_${parentID}`,
            through: world === "A" ? 8 : 7,
        })
        const parent = fixture(
            createFake([], { sessionID: parentID, snapshot: copied.snapshot }),
            parentID,
        )
        // No ICM activation/load/write in the intermediate.
        let boundary = 8
        if (world === "B") {
            const handed = await parent.core.drive.handover({}, facts(0, parentID))
            assert.ok(handed, "the copied owner is enrolled and not yet handed over")
            assert.equal(await parent.core.drive.returned(), true)
            boundary = handed.boundary.seq
        }
        const childID = sid(`ses_${world}_unknown_child`)
        const child = await fork(parent, childID, boundary)
        const tools = (
            await child.core.domain.bodies(childID, undefined, { presented: false })
        ).find(
            (message) =>
                message.type === "assistant" &&
                message.content.some((item) => item.type === "tool" && item.id === "c1"),
        )
        assert.ok(tools, "the source control's exact invoker survives in this child")
        const entry = await start(child)
        assertReset(entry, boundary)
        assertHistory(entry)
        assert.equal(entry.ownerState.writerSessionID, childID)
        assert.equal((await stored(child)).initControlRecord, null)
        assert.equal((await stored(child)).initManagementUsedThisEpoch, false)
        assert.equal(child.writes(), 1)
        await start(child)
        await child.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: childID })
        assert.equal(child.writes(), 1, "the accepted conservative residual does not repeat")
    }
})

test("R-46: through -1 normalizes to none without a reset; a new child boundary resets", async () => {
    const childID = sid("ses_empty_fork")
    const child = await fork(await root(), childID, -1)
    let entry: IcmV2OwnerSession | undefined
    let failure: unknown
    try {
        entry = await start(child)
    } catch (error) {
        failure = error
    }
    assert.equal(
        failure,
        undefined,
        "no completed compaction owes no write, even with no row to bind",
    )
    assert.ok(entry)
    assert.equal(entry.ownerState.compactionProcessedSeq, null)
    assert.equal(entry.ownerState.initManagementUsedThisEpoch, true)
    assert.equal(child.writes(), 0)
    // A new child boundary: a real handover and return in the child (the copied owner is still enrolled),
    // followed by an explicit reconciliation component stimulus, not a promised return callback.
    const handed = await child.core.drive.handover({}, facts(0, childID))
    assert.ok(handed)
    assert.equal(await child.core.drive.returned(), true)
    await child.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: childID })
    assertReset(entry, handed.boundary.seq)
})

test("R-46: marker write advances template CAS; compress-deny is applied in the same first preRender", async () => {
    // The boundary is a checkpoint stored before enrollment (initial rows): this test is about the marker/template CAS
    // order in the first preRender, not about how the boundary arose.
    const source = await enroll(fixture(createFake([...native(), compaction(20)], { sessionID: SESSION })))
    await save(source, policyHistory())
    const h = fixture(
        createFake([], { sessionID: SESSION, snapshot: source.core.drive.snapshot() }),
        SESSION,
        undefined,
        true,
    )
    await h.owner.register()
    await start(h)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).template?.emit, false)
    assertReset(h.owner.sessions.get(SESSION)!, 20)
})

test("R-46: Core's completed-compaction fact ignores a newer running raw row", async () => {
    // Both rows are stored before enrollment: a running native compaction cannot start beneath an accepted owner.
    const h = await enroll(
        fixture(createFake([...native(), compaction(20), compaction(40, false)], { sessionID: SESSION })),
    )
    await save(h, policyHistory())
    const entry = await start(h)
    assertReset(entry, 20)
    assert.equal((await stored(h)).compactionProcessedSeq, 20)
})

test("R-46: missing latest population and unavailable seq-0 evidence fail closed without a state write", async () => {
    for (const fault of ["population", "zero-body", "zero-type"] as const) {
        const core = createFake([compaction(0)], { sessionID: SESSION })
        let writes = 0
        const h = await enroll(
            fixture(core, SESSION, (domain) => ({
                ...domain,
                view: async (session, options) => {
                    const view = await domain.view(session, options)
                    if (fault !== "population") return view
                    const { population: _missing, ...rest } = view
                    return rest
                },
                bodies:
                    fault === "zero-body"
                        ? async () => []
                        : fault === "zero-type"
                          ? async () => [
                                decodeRow({
                                    ...native().find((row) => row.message.type === "user")!.message,
                                    id: "msg_comp_0",
                                    time: { created: 0 },
                                }),
                            ]
                          : domain.bodies,
                commit: async (session, input) => {
                    if (input.state) writes++
                    return domain.commit(session, input)
                },
            })),
        )
        await assert.rejects(
            start(h),
            fault === "population"
                ? /requires Core's latest population/
                : /cannot verify the seq-0 compaction/,
        )
        assert.equal(writes, 0)
        assert.equal(h.owner.sessions.size, 0)
    }
})

test("R-46: completed seq-0 is distinct from running seq-0 and no compaction", async () => {
    for (const completed of [true, false]) {
        let reads = 0
        const h = await enroll(
            fixture(
                createFake([compaction(0, completed)], { sessionID: SESSION }),
                SESSION,
                (domain) => ({
                    ...domain,
                    bodies: async (session, ids, options) => {
                        reads++
                        assert.equal(ids?.length, 1)
                        return domain.bodies(session, ids, options)
                    },
                }),
            ),
        )
        const entry = await start(h)
        assert.equal(entry.ownerState.compactionProcessedSeq, completed ? 0 : null)
        assert.equal(entry.ownerState.accumulationAnchor, null)
        assert.equal(reads, 1)
    }
})

test("R41 anchor: a cold restore rebuilds against the stored anchor; an owed reset clears it and fabricates none", async () => {
    // A stored anchor and no compaction since: the kernel derives its counter from it at the
    // first governing figure; the counter itself is never restored.
    const kept = await enroll()
    await save(kept, policyHistory())
    const entry = await start(kept)
    assert.equal(entry.ownerState.accumulationAnchor, 4321)
    assert.equal(entry.policy!.accumulationAnchor, 4321)
    assert.equal(entry.policy!.accumulationNeedsDerive, true)
    assert.equal(entry.policy!.accumulationAnchorNeedsReset, false)
    assert.equal(entry.policy!.accumulationCounter, 0)
    assert.equal((await stored(kept)).accumulationAnchor, 4321)
    // A completed compaction after the stored marker: R-50's reset owes the anchor back. Neither
    // the compaction's row position nor any earlier reading stands in for a figure.
    const reset = await enroll(
        fixture(createFake([...native(), compaction(20)], { sessionID: SESSION })),
    )
    await save(reset, policyHistory())
    const cleared = await start(reset)
    assert.equal(cleared.ownerState.compactionProcessedSeq, 20)
    assert.equal(cleared.ownerState.accumulationAnchor, null)
    assert.equal((await stored(reset)).accumulationAnchor, null)
    assert.equal(cleared.policy!.accumulationAnchor, undefined)
    assert.equal(cleared.policy!.accumulationNeedsDerive, false)
    assert.equal(cleared.policy!.accumulationAnchorNeedsReset, true, "the deferred re-anchor")
    assert.equal(cleared.policy!.accumulationCounter, 0)
})
