import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, fixtureRows, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { ContextDomain, StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createIcmV2Owner, type IcmV2OwnerSession } from "../lib/host/v2/owner"
import { createIcmV2State, encodeIcmV2State, decodeIcmV2State } from "../lib/host/v2/state"
import { IcmV2CommitRejected } from "../lib/host/v2/lifecycle"
import type { StagedOperation } from "../lib/state/types"

const sid = (id: string) => id as Session.ID
const id = (id: string) => id as SessionMessage.ID
const native = () => fixtureRows().filter((row) => row.seq <= 7)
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
                operationSurvives: async () => true,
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
            warn: () => {},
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
        "unreleased pre-marker state defaults to unprocessed/unknown",
    )
    for (const compactionProcessedSeq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => encodeIcmV2State({ ...state, compactionProcessedSeq }))
    }
    assert.throws(() => encodeIcmV2State({ ...state, writerSessionID: "" }))
})

test("R-46: rejected compaction commit preserves warm state; reconcile repairs once before local reset", async () => {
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
    h.core.drive.append(compaction(20))
    reject = true
    await assert.rejects(
        h.owner.registration.hooks.lifecycle({
            type: "compaction",
            sessionID: SESSION,
            boundary: 900,
        }),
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
    assertReset(entry, 20)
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
    core.drive.append(compaction(20))
    const callback = core.drive.lifecycle({ type: "compaction", sessionID: SESSION, boundary: 20 })
    await started
    await callback
    assert.equal(core.drive.status(), "failing")
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    unblock()
    await new Promise((resolve) => setImmediate(resolve))
    lose = false
    await core.drive.preRender(facts())
    assertReset(entry, 20)
    assert.equal(core.drive.status(), "active")
})

test("R-46: cold restart repairs an unprocessed compaction before publishing state; failed first load retries", async () => {
    const source = await enroll()
    await save(source, policyHistory())
    source.core.drive.append(compaction(20))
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
    assertReset(entry, 20)
    assertHistory(entry)
    await start(h)
    assert.equal(writes, 3, "two rejections (attempt and its one rebase), one acceptance; no loop")
})

test("R-46: same-session equal marker writes nothing, and an older/vanished compaction never regresses it", async () => {
    let writes = 0
    const h = await enroll(
        fixture(undefined, SESSION, (domain) => ({
            ...domain,
            commit: async (session, input) => {
                if (input.state) writes++
                return domain.commit(session, input)
            },
        })),
    )
    h.core.drive.append(compaction(20))
    h.core.drive.append(compaction(100))
    const state = policyHistory()
    state.compactionProcessedSeq = 100
    await save(h, state)
    const entry = await start(h)
    warm(entry)
    await h.owner.registration.hooks.lifecycle({
        type: "compaction",
        sessionID: SESSION,
        boundary: 100,
    })
    assert.equal(writes, 0)
    assert.equal(entry.ownerState.accumulationAnchor, 4321, "a processed compaction clears nothing")
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    await h.core.drive.revert(100)
    assert.equal((await stored(h)).compactionProcessedSeq, 100)
    assert.equal(entry.ownerState.compactionProcessedSeq, 100)
    assert.equal(entry.ownerState.initManagementUsedThisEpoch, true)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    await h.core.drive.revert(20)
    assert.equal(entry.ownerState.compactionProcessedSeq, 100)
    assert.equal(writes, 0)
})

async function root(earlier = false) {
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
    state.compactionProcessedSeq = 100
    await save(h, state)
    return h
}
async function fork(parent: Fixture, childID: Session.ID, through: number, append?: number) {
    const copied = parent.core.drive.fork({
        sessionID: childID,
        eventID: `evt_${childID}`,
        through,
    })
    const core = createFake([], { sessionID: childID, snapshot: copied.snapshot })
    if (append !== undefined) core.drive.append(compaction(append))
    let writes = 0
    const h = fixture(core, childID, (domain) => ({
        ...domain,
        commit: async (session, input) => {
            if (input.state) writes++
            return domain.commit(session, input)
        },
    }))
    await h.owner.register()
    return { ...h, event: copied.event, writes: () => writes }
}

test("R-46: direct prefix/full forks repair missed callbacks at cold restore and reconcile", async () => {
    const parent = await root()
    for (const through of [7, 100])
        for (const path of ["cold", "reconcile"] as const) {
            const childID = sid(`ses_direct_${through}_${path}`)
            const seed = parent.core.drive.fork({
                sessionID: childID,
                eventID: `evt_${childID}`,
                through,
            })
            const seq = seed.snapshot.clock + 1
            const child = await fork(parent, childID, through, seq)
            if (path === "cold") await start(child)
            else
                await child.owner.registration.hooks.lifecycle({
                    type: "reconcile",
                    sessionID: childID,
                })
            const entry = child.owner.sessions.get(childID)!
            assertReset(entry, seq)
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
        const source = await root(world === "A")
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
        if (world === "B") parent.core.drive.append(compaction(8))
        const childID = sid(`ses_${world}_unknown_child`)
        const child = await fork(parent, childID, 8)
        const tools = (
            await child.core.domain.bodies(childID, undefined, { presented: false })
        ).find(
            (message) =>
                message.type === "assistant" &&
                message.content.some((item) => item.type === "tool" && item.id === "c1"),
        )
        assert.ok(tools, "the source control's exact invoker survives in this child")
        const entry = await start(child)
        assertReset(entry, 8)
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

test("R-46: through -1 normalizes to none without a reset; a new child compaction resets", async () => {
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
    child.core.drive.append(compaction(1))
    await child.owner.registration.hooks.lifecycle({
        type: "compaction",
        sessionID: childID,
        boundary: 1,
    })
    assertReset(entry, 1)
})

test("R-46: marker write advances template CAS; compress-deny is applied in the same first preRender", async () => {
    const source = await enroll()
    await save(source, policyHistory())
    source.core.drive.append(compaction(20))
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
    const h = await enroll()
    await save(h, policyHistory())
    h.core.drive.append(compaction(20))
    h.core.drive.append(compaction(40, false))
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
