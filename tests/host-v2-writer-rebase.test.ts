/**
 * CP-ctx-074 §2.13/§2.14, director ruling: a lost K-8 compare-and-set is rebased ONCE.
 *
 * Contract under test (lib/host/v2/state-commit.ts::commitIcmV2StateRebased, lifecycle.ts):
 *  - only `stale-base` earns a rebase; one fresh read through the single load path, the writer
 *    recomputes ONLY the slots it owns on that fresh state, one more attempt, never a loop;
 *  - a second refusal installs nothing and leaves the repair pending for the next row;
 *  - the accepted revision is the next CAS base, and a state-only write never invalidates
 *    presentation;
 *  - the lifecycle never lowers `latestViewRevision`, replaces newer memory or re-applies stale
 *    policy history, including on its no-write branch.
 * Everything runs on the C0 fake Core. Nothing here claims real-Core, provider or field behaviour.
 */
import assert from "node:assert/strict"
import { refreshAccountingFacts } from "../lib/host/v2/accounting-facts"
import { test } from "node:test"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { decodeRow, facts, fixtureRows, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createSessionState } from "../lib/state/state"
import { applyPolicyHistory, IcmV2CommitRejected } from "../lib/host/v2/lifecycle"
import type { CommitResult, ContextDomain, View } from "../lib/host/v2/owner-contract"
import { createIcmV2Owner, type IcmV2OwnerSession } from "../lib/host/v2/owner"
import { createIcmV2State, decodeIcmV2State, type IcmV2State } from "../lib/host/v2/state"
import type { StagedOperation } from "../lib/state/types"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { reconcileIcmV2Phases } from "../lib/host/v2/phases"
import { exitManagementPhase } from "../lib/state/phase-lifecycle"
import { handleInitManagement } from "../lib/commands/init-management"
import {
    commitIcmV2State,
    commitIcmV2StateRebased,
    encodeIcmV2StateForSession,
    type IcmV2FreshState,
    type IcmV2StateAuthor,
    type IcmV2StateWriter,
} from "../lib/host/v2/state-commit"

type Core = ReturnType<typeof createFake>
const sid = (value: string) => value as Session.ID
const mid = (value: string) => value as SessionMessage.ID
const native = () => sessionRows((row) => row.seq <= 7)
function compaction(seq: number): StoredRow {
    const source = fixtureRows().find((row) => row.message.id === "msg_compaction")!
    return {
        seq,
        message: decodeRow({
            ...source.message,
            id: `msg_comp_${seq}`,
            time: { ...source.message.time, created: seq },
        }),
    }
}
const stale = { ok: false, rejected: [{ code: "stale-base" }] } as const

async function stored(core: Core, sessionID = SESSION) {
    return decodeIcmV2State((await core.domain.view(sessionID, { presented: false })).state)
}
async function revisionOf(core: Core, sessionID = SESSION) {
    return (await core.domain.view(sessionID, { presented: false })).revision
}
/** A concurrent state writer of this session: reads fresh, changes slots, commits. */
async function write(core: Core, mutate: (state: IcmV2State) => void, sessionID = SESSION) {
    const view = await core.domain.view(sessionID, { presented: false })
    const state = view.state ? decodeIcmV2State(view.state) : createIcmV2State()
    mutate(state)
    const result = await commitIcmV2State(core.domain, sessionID, {
        base: view.revision,
        author: { kind: "operator" },
        state,
    })
    assert.equal(result.ok, true, "the concurrent writer's own commit is accepted")
    return result.ok ? result.revision : -1
}
/** An unrelated writer: the revision moves, K-8 does not. */
async function bump(core: Core, sessionID = SESSION) {
    const view = await core.domain.view(sessionID, { presented: false })
    const result = await core.domain.commit(sessionID, {
        base: view.revision,
        author: { kind: "operator" },
        records: [],
    })
    assert.equal(result.ok, true)
    return result.ok ? result.revision : -1
}

// ───────────────────────────── the helper, on its own ─────────────────────────────

async function enrolledCore(
    options: { invalidate?: () => Promise<void>; rows?: StoredRow[] } = {},
) {
    const core = createFake(options.rows ?? native(), {
        sessionID: SESSION,
        ...(options.invalidate ? { invalidate: options.invalidate } : {}),
    })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    assert.equal(await core.drive.enroll(facts()), true)
    return core
}
/** Counts and orders every commit the writer sends; `before` runs ahead of Core's answer. */
function spy(core: Core, before?: (n: number) => Promise<void> | void) {
    const calls: Array<{
        base: number
        author: unknown
        delta: unknown
        result: CommitResult
    }> = []
    const context: ContextDomain = {
        ...core.domain,
        commit: async (session, input) => {
            await before?.(calls.length + 1)
            const result = await core.domain.commit(session, input)
            calls.push({ base: input.base, author: input.author, delta: input.delta, result })
            return result
        },
    }
    return { context, calls }
}
const preparation: IcmV2StateAuthor = { kind: "preparation" }
const noRebase = () => {
    assert.fail("rebase must not be called")
}

test("W-HELPER: an accepted write returns Core's revision as the next base; the load revision is stale", async () => {
    let invalidations = 0
    const core = await enrolledCore({ invalidate: async () => void invalidations++ })
    const load = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const first = createIcmV2State()
    first.checkpointEpoch = 1
    const one = await commitIcmV2StateRebased(core.domain, SESSION, {
        base: load.revision,
        author: preparation,
        state: first,
        rebase: noRebase,
    })
    assert.equal(one.status, "committed")
    if (one.status !== "committed") return
    assert.equal(one.rebased, false)
    assert.equal(one.state, first, "the committed state is exactly the value passed")
    assert.equal(
        one.revision,
        await revisionOf(core),
        "the returned revision is Core's current one",
    )
    assert.ok(one.revision > load.revision, "R moved to R+1")
    // Chained: the accepted revision is the next base. Nothing is rebased.
    const second = createIcmV2State()
    second.checkpointEpoch = 2
    const two = await commitIcmV2StateRebased(core.domain, SESSION, {
        base: one.revision,
        author: preparation,
        state: second,
        rebase: noRebase,
    })
    assert.equal(two.status, "committed")
    if (two.status === "committed") assert.equal(two.rebased, false)
    assert.equal((await stored(core)).checkpointEpoch, 2)
    // Negative control: the revision sent at load (R) is stale once a write has been accepted.
    assert.deepEqual(
        await commitIcmV2State(core.domain, SESSION, {
            base: load.revision,
            author: preparation,
            state: second,
        }),
        stale,
    )
    assert.equal(invalidations, 0, "state-only writes never invalidate presentation")
})

test("W-HELPER: one lost CAS rebases once; the callback recomputes its slot, every other slot survives", async () => {
    const core = await enrolledCore()
    let competing = -1
    const { context, calls } = spy(core, async (n) => {
        if (n === 1)
            competing = await write(core, (state) => {
                state.stats = { manageTokenCounter: 41, totalManageTokens: 99 }
                state.blockLabelHighWater = 90
                state.compactionProcessedSeq = 7
                state.accumulationAnchor = 5000
            })
    })
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    // The first attempt was composed from the stale read: committing it blindly would revert
    // every slot the concurrent writer advanced.
    const composed = createIcmV2State()
    composed.checkpointEpoch = 3
    let seen: IcmV2FreshState | undefined
    let invoked = 0
    const out = await commitIcmV2StateRebased(context, SESSION, {
        base: view.revision,
        author: preparation,
        state: composed,
        rebase: (fresh) => {
            invoked++
            seen = fresh
            fresh.state.checkpointEpoch = 3 // the one slot this writer owns
            return fresh.state
        },
    })
    assert.equal(out.status, "committed")
    if (out.status !== "committed") return
    assert.equal(out.rebased, true)
    assert.equal(invoked, 1)
    assert.equal(seen!.view.revision, competing, "the callback saw the fresh read")
    assert.equal(seen!.resetOwed, false)
    assert.equal(seen!.state.writerSessionID, SESSION, "through the single load path")
    assert.equal(out.state, seen!.state)
    assert.equal(calls.length, 2, "one attempt, one rebased attempt, no more")
    assert.equal(calls[0].base, view.revision)
    assert.deepEqual(calls[0].result, stale)
    assert.equal(calls[1].base, competing, "the rebased attempt is based on the fresh read")
    assert.equal(out.revision, await revisionOf(core))
    assert.deepEqual(calls[1].result.ok && calls[1].result.revision, out.revision)
    const durable = await stored(core)
    assert.equal(durable.checkpointEpoch, 3)
    assert.deepEqual(durable.stats, { manageTokenCounter: 41, totalManageTokens: 99 })
    assert.equal(durable.blockLabelHighWater, 90)
    assert.equal(durable.compactionProcessedSeq, 7)
    assert.equal(durable.accumulationAnchor, 5000)
})

test("W-HELPER: a second lost CAS is final: no third attempt, nothing of the writer's is stored", async () => {
    const core = await enrolledCore()
    const { context, calls } = spy(core, async (n) => {
        if (n <= 2) await write(core, (state) => void (state.stats.manageTokenCounter += 10))
    })
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const composed = createIcmV2State()
    composed.checkpointEpoch = 9
    let invoked = 0
    const out = await commitIcmV2StateRebased(context, SESSION, {
        base: view.revision,
        author: preparation,
        state: composed,
        rebase: (fresh) => {
            invoked++
            fresh.state.checkpointEpoch = 9
            return fresh.state
        },
    })
    assert.equal(out.status, "rejected")
    if (out.status !== "rejected") return
    assert.equal(out.rebased, true)
    assert.deepEqual(out.result, stale)
    assert.equal(invoked, 1, "the callback runs at most once")
    assert.equal(calls.length, 2, "no retry loop")
    const durable = await stored(core)
    assert.equal(durable.checkpointEpoch, 0, "the dropped write left no trace")
    assert.equal(durable.stats.manageTokenCounter, 20, "both concurrent writers' work stands")
})

test("W-HELPER: only a pure stale-base is rebased; other refusals are Core's verdict", async () => {
    const core = await enrolledCore()
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    // A real Core refusal that is not a lost CAS.
    const bad: IcmV2StateAuthor = { kind: "tool-call", messageID: mid("msg_missing"), callID: "x" }
    const real = spy(core)
    const refused = await commitIcmV2StateRebased(real.context, SESSION, {
        base: view.revision,
        author: bad,
        state: createIcmV2State(),
        rebase: noRebase,
    })
    assert.deepEqual(refused, {
        status: "rejected",
        result: { ok: false, rejected: [{ code: "unknown-author" }] },
        rebased: false,
    })
    assert.equal(real.calls.length, 1)
    // Mixed or empty refusals are not a pure lost CAS either. The reads must never be touched.
    for (const rejected of [
        [{ code: "stale-base" }, { code: "handed-over" }],
        [{ code: "not-owner" }],
        [],
    ] as const) {
        let commits = 0,
            reads = 0,
            rebases = 0
        const guarded: IcmV2StateWriter = {
            commit: async () => {
                commits++
                return { ok: false, rejected }
            },
            view: async (...args) => {
                reads++
                return core.domain.view(...args)
            },
            bodies: core.domain.bodies,
        }
        const out = await commitIcmV2StateRebased(guarded, SESSION, {
            base: 1,
            author: preparation,
            state: createIcmV2State(),
            rebase: () => {
                rebases++
                return null
            },
        })
        assert.equal(out.status, "rejected")
        assert.equal(commits, 1, JSON.stringify(rejected))
        assert.equal(reads, 0)
        assert.equal(rebases, 0)
    }
})

test("W-HELPER: a callback that declines, a handover and an owed reset each write nothing", async () => {
    const core = await enrolledCore({ rows: [...native(), compaction(20)] })
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    // 1. The callback declines: the fresh state already holds the intent.
    let competing = -1
    const declined = spy(core, async (n) => {
        if (n === 1)
            competing = await write(core, (state) => {
                state.checkpointEpoch = 5
                state.accumulationAnchor = 3000 // stored, so the owed reset below has one to clear
            })
    })
    let out!: Awaited<ReturnType<typeof commitIcmV2StateRebased>>
    await assert.doesNotReject(async () => {
        out = await commitIcmV2StateRebased(declined.context, SESSION, {
            base: view.revision,
            author: preparation,
            state: createIcmV2State(),
            ownsReset: true,
            rebase: (fresh) => (fresh.state.checkpointEpoch === 5 ? null : fresh.state),
        })
    })
    assert.deepEqual(out, { status: "unchanged", revision: competing, rebased: true })
    assert.equal(declined.calls.length, 1, "declining is not a second attempt")
    // 2. A handover lands between the stale refusal and the fresh read: never write through it. Core emits no event and
    //    the View does not expose the mode, so the helper meets it as the owed reset of the new native boundary
    //    (dropped unless this writer owns resets) or as Core's own handed-over refusal of the second attempt. Each
    //    variant has its own core: a handed-over session cannot rejoin arm 3's world.
    for (const ownsReset of [false, true]) {
        const away = await enrolledCore()
        const boundary: number[] = []
        let rebases = 0
        const handedOver = spy(away, async (n) => {
            if (n !== 1) return
            const handed = await away.drive.handover({}, facts())
            assert.ok(handed, "the owner is enrolled and not yet handed over")
            boundary.push(handed.boundary.seq)
        })
        const gone = await commitIcmV2StateRebased(handedOver.context, SESSION, {
            base: await revisionOf(away),
            author: preparation,
            state: createIcmV2State(),
            ownsReset,
            rebase: ownsReset
                ? (fresh) => {
                      rebases++
                      return fresh.state
                  }
                : noRebase,
        })
        assert.deepEqual(
            gone,
            ownsReset
                ? { status: "rejected", result: { ok: false, rejected: [{ code: "handed-over" }] }, rebased: true }
                : { status: "unchanged", revision: boundary[0], rebased: true },
        )
        assert.equal(handedOver.calls.length, ownsReset ? 2 : 1)
        assert.equal(rebases, ownsReset ? 1 : 0)
        assert.equal((await away.domain.view(SESSION, { presented: false })).state, undefined, "nothing was written")
    }
    // 3. A completed compaction's reset is owed: only the compaction reaction may apply it.
    const owed = spy(core, async (n) => {
        if (n === 1) await bump(core)
    })
    const before = await revisionOf(core)
    let unownedRebases = 0
    const guarded = await commitIcmV2StateRebased(owed.context, SESSION, {
        base: before - 1,
        author: preparation,
        state: createIcmV2State(),
        rebase: () => {
            unownedRebases++
            return null
        },
    })
    assert.equal(guarded.status, "unchanged", "default: a writer that does not own resets drops")
    assert.equal(owed.calls.length, 1)
    assert.equal(unownedRebases, 0)
    const reset = spy(core)
    let resetSeen: IcmV2FreshState | undefined
    const applied = await commitIcmV2StateRebased(
        {
            ...reset.context,
            commit: async (s, i) => (reset.calls.length ? core.domain.commit(s, i) : stale),
        },
        SESSION,
        {
            base: before - 1,
            author: preparation,
            ownsReset: true,
            state: createIcmV2State(),
            rebase: (fresh) => {
                resetSeen = fresh
                return fresh.state
            },
        },
    )
    assert.equal(resetSeen?.resetOwed, true, "the owner of resets is handed the owed reset")
    assert.equal(resetSeen?.state.compactionProcessedSeq, 20)
    assert.equal(
        resetSeen?.state.accumulationAnchor,
        null,
        "the owed reset cleared the stored 3000",
    )
    assert.equal(applied.status, "rejected", "the stub never reached Core a second time")
})

test("W-HELPER: author is kept, the first attempt's delta is not carried, invalid rebased state never reaches Core", async () => {
    const core = await enrolledCore()
    const toolAuthor: IcmV2StateAuthor = {
        kind: "tool-call",
        messageID: mid("msg_tools"),
        callID: "c1",
    }
    const { context, calls } = spy(core, async (n) => {
        if (n === 1) await bump(core)
    })
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const delta = { counter: "fixture", before: 30, after: 23 }
    const out = await commitIcmV2StateRebased(context, SESSION, {
        base: view.revision,
        author: toolAuthor,
        state: createIcmV2State(),
        delta,
        rebase: ({ state }) => state,
    })
    assert.equal(out.status, "committed")
    assert.deepEqual(
        calls.map((call) => call.author),
        [toolAuthor, toolAuthor],
    )
    assert.deepEqual(calls[0].delta, delta)
    assert.equal(
        calls[1].delta,
        undefined,
        "a valuation of the first view does not describe the rebase",
    )
    // The callback's value is validated like any other: a schema failure is thrown before Core.
    const invalid = spy(core, async (n) => {
        if (n === 1) await bump(core)
    })
    await assert.rejects(
        commitIcmV2StateRebased(invalid.context, SESSION, {
            base: await revisionOf(core),
            author: preparation,
            state: createIcmV2State(),
            rebase: ({ state }) => Object.assign(state, { schema: "icm.v2.state/2" }),
        }),
    )
    assert.equal(invalid.calls.length, 1)
})

// ─────────────────────────── the lifecycle, through the real owner ───────────────────────────

interface Hooks {
    /** One-shot, after the reaction's next view read returns (its captured head), before it loads,
     * derives or commits: a concurrent writer lands here. (Necessity R12 removed the reconcile's
     * debug-only readings() await that used to host this race; the window is the same.) */
    afterView?: () => Promise<void> | void
    /** Ahead of Core's answer to the Nth K-8-bearing commit the lifecycle sends (1-based). */
    beforeCommit?: (n: number) => Promise<void> | void
    /** After Core accepted the Nth commit, before the plugin continues. */
    afterCommit?: (n: number, result: CommitResult) => void
    view?: (view: View) => View
    /** The lifecycle reader's survival probe: an await inside a reaction, after its commit. */
    operationSurvives?: (op: StagedOperation) => Promise<boolean>
    /** After the reaction's possible CAS, before its final head check. */
    observe?: (entry: IcmV2OwnerSession, view: View) => Promise<void>
    complete?: () => void
}
const op = (seq: number): StagedOperation => ({
    tool: "prune",
    seq,
    callIDs: [`call_${seq}`],
    origins: new Map(),
    plannedDelta: 4,
    counterEpoch: "test",
})
function fixture(
    core = createFake([...native(), compaction(20)], { sessionID: SESSION }),
    sessionID = SESSION,
) {
    const hooks: Hooks = {}
    const attempts: Array<{ base: number; result: CommitResult }> = []
    const restored: number[] = []
    const logs: Array<[string, unknown]> = []
    const dropped: number[] = []
    const reads: number[] = [], published: number[] = []
    const context: ContextDomain = {
        ...core.domain,
        view: async (session, options) => {
            const view = await core.domain.view(session, options)
            reads.push(view.revision)
            const after = hooks.afterView
            if (after) { hooks.afterView = undefined; await after() }
            return hooks.view ? hooks.view(view) : view
        },
        commit: async (session, input) => {
            if (!input.state) return core.domain.commit(session, input)
            const n = attempts.length + 1
            await hooks.beforeCommit?.(n)
            const result = await core.domain.commit(session, input)
            attempts.push({ base: input.base, result })
            hooks.afterCommit?.(n, result)
            return result
        },
    }
    const owner = createIcmV2Owner(
        { context },
        {
            config: deepCloneConfig(defaultConfig),
            enrollmentReady: () => true,
            isSubagent: async () => false,
            reader: {
                restore: async (_session, _entry, view) => void restored.push(view.revision),
                operationsSurvive: async (_session, ops) => {
                    const verdicts: boolean[] = []
                    for (const op of ops) verdicts.push(hooks.operationSurvives ? await hooks.operationSurvives(op) : true)
                    return verdicts
                },
            },
            observe: async (_session, entry, view) => {
                await hooks.observe?.(entry, view)
                return () => { published.push(view.revision) }
            },
            observeLifecycle: () => hooks.complete,
            hooks: {
                preRender: async () => {},
                project: async () => ({ figure: 0, overTrigger: false }),
                floor: async () => ({}),
                prepared: async () => {},
            },
            invalidatePlaceholders: () => {},
            queueDropped: (_session, count) => void dropped.push(count),
            log: (message, detail) => void logs.push([message, detail]),
        },
    )
    return { core, context, owner, hooks, attempts, restored, logs, dropped, reads, published, sessionID }
}
type Fixture = ReturnType<typeof fixture>
async function enroll(h: Fixture) {
    await h.owner.register()
    await h.core.drive.enroll(facts(0, h.sessionID))
    return h
}
async function start(h: Fixture) {
    await h.owner.registration.hooks.preRender(facts(0, h.sessionID))
    return h.owner.sessions.get(h.sessionID)!
}
const reconcile = (h: Fixture) =>
    Promise.resolve(h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: h.sessionID }))
/** Settled policy history in this session's own sequence space; the invoker record is gone. */
function settled(sessionID = SESSION): Partial<IcmV2State> {
    return {
        writerSessionID: sessionID,
        activated: true,
        checkpointEpoch: 0,
        managementCycleCount: 9,
        resetCount: 4,
        blockLabelHighWater: 42,
        initManagementUsedThisEpoch: true,
        initControlRecord: {
            messageID: "gone",
            seq: 99,
            source: "tool",
            callID: "gone",
            epoch: 0,
            used: false,
        },
        stats: { manageTokenCounter: 17, totalManageTokens: 81 },
        compactionProcessedSeq: 20,
        accumulationAnchor: 8000,
    }
}
async function warm(patch: (state: IcmV2State) => void = () => {}) {
    const h = await enroll(fixture())
    await write(h.core, (state) => {
        Object.assign(state, settled())
        patch(state)
    })
    const entry = await start(h)
    assert.equal(h.attempts.length, 0, "cold restore of settled state writes nothing")
    return { h, entry }
}
const rebasedLogs = (h: Fixture) => h.logs.filter(([m]) => m === "Lifecycle state write rebased")

test("M2fix S6: next preRender completes an accepted orphan repair after its publication race", async () => {
    const { h, entry } = await warm(), policy = entry.policy!
    const oracle = await pinnedV1(["lib/state/init-control.ts"])
    const expected = oracle.createSessionState(), record = entry.ownerState.initControlRecord!
    expected.contextAwareness.managementPhaseActive = true
    expected.phaseReason = "optimization-checkpoint"
    expected.checkpointEpoch = record.epoch
    expected.initManagementUsedThisEpoch = true
    expected.initControlRecord = { checkpointEpoch: record.epoch,
        preCommandInitManagementUsedThisEpoch: record.used,
        invoker: { messageId: record.messageID, partId: "gone-part", callId: record.callID } }
    expected.stagedOps = [op(1)]
    const quiet: any = { debug() {}, info() {}, warn() {}, error() {} }
    assert.equal(oracle.reconcileInitControlRecord(expected, [], quiet), "restored-boundary-gone")
    assert.equal(expected.contextAwareness.managementPhaseActive, false, "actual pinned v1 closes the old orphan")

    policy.contextAwareness.managementPhaseActive = true
    policy.phaseReason = "optimization-checkpoint"
    policy.stagedOps = [op(1)]
    const read = await readPolicyView(h.context, SESSION, entry, deepCloneConfig(defaultConfig), quiet)
    refreshAccountingFacts(entry, read.basis.view)
    const presentation = entry.accounting!.presentationRevision
    entry.queueBasis = read.basis
    assert.ok(entry.population)
    entry.preparedPopulation = { assistantMessageID: mid("msg_previous"), boundary: "latest",
        population: entry.population, intervals: [] }
    entry.shellResultSpans.set(mid("msg_shell"), { bodyStart: 0, bodyEnd: 3, callID: "shell-call", command: "echo old", head: "", tail: "" })
    h.published.length = 0
    let complete = 0
    h.hooks.complete = () => { complete++ }
    h.hooks.observe = async () => {
        h.hooks.observe = undefined
        assert.equal((await stored(h.core)).initControlRecord, null,
            "the REAL accepted CAS already consumed the invoker before the head race")
        assert.equal(entry.ownerState.initControlRecord, null, "its accepted history was installed synchronously")
        assert.equal(entry.accounting!.expectedRevision, await revisionOf(h.core), "the actual lifecycle receipt already advances next CAS")
        assert.equal(entry.accounting!.presentationRevision, presentation, "state-only repair does not move the loaded cut")
        await write(h.core, (state) => { state.blockLabelHighWater = 88; state.stats.totalManageTokens = 123 })
    }
    await reconcile(h)
    assert.equal(entry.reconcilePending, true)
    assert.equal(policy.contextAwareness.managementPhaseActive, true, "close/publication are still owed")
    assert.deepEqual(h.published, [], "the overtaken observation did not publish")
    assert.equal(complete, 0, "a returned-but-pending reaction must not acknowledge lifecycle completion")
    await h.owner.registration.hooks.preRender(facts(await revisionOf(h.core), h.sessionID))
    assert.equal(policy.contextAwareness.managementPhaseActive, expected.contextAwareness.managementPhaseActive)
    assert.equal(policy.stagedOps.length, expected.stagedOps.length)
    assert.equal(entry.reconcilePending, false)
    assert.equal(entry.ownerState.blockLabelHighWater, 88, "the overtaking history is retained")
    assert.equal(policy.stats.totalManageTokens, 123)
    assert.equal(entry.preparedPopulation, null)
    assert.equal(entry.population, null)
    assert.equal(entry.queueBasis, null)
    assert.equal(entry.shellResultSpans.size, 0)
    assert.deepEqual(h.published, [await revisionOf(h.core)], "only the fresh retry's observation published")
    assert.equal(complete, 1, "the ORIGINAL deferred completion ran once after actual publication")
    assert.deepEqual(h.dropped, [1])
    const reads = h.reads.length
    await h.owner.registration.hooks.preRender(facts(await revisionOf(h.core), h.sessionID))
    assert.equal(h.reads.length, reads, "the following quiet preparation adds no lifecycle IO")
    assert.equal(complete, 1)
})

test("M2fix S6: a real later checkpoint and persisted init supersede the old owed close", async () => {
    const { h, entry } = await warm(), policy = entry.policy!, old = entry.ownerState.initControlRecord!
    const config = deepCloneConfig(defaultConfig), quiet: any = { debug() {}, info() {}, warn() {}, error() {} }
    policy.contextAwareness.managementPhaseActive = true
    policy.phaseReason = "optimization-checkpoint"
    let epoch = -1
    h.hooks.observe = async () => {
        h.hooks.observe = undefined
        assert.equal((await stored(h.core)).initControlRecord, null, "old repair really committed first")
        exitManagementPhase(policy)
        policy.resolvedMode = "optimize"
        policy.modelContextLimit = 1_000_000
        policy.contextAwareness.lastTokenCount = 10_000
        policy.contextAwareness.usableCapacity = 1_000_000
        policy.nextRequestEstimate = null
        policy.accumulationCounter = policy.enrolledContextAwareness!.accumulationInterval.optimize + 1
        policy.accumulationNeedsDerive = false
        const result = reconcileIcmV2Phases(policy, config, quiet,
            { isNewTurn: false, freezeOrdinaryDecisions: false, resetsAccumulation: false })
        assert.equal(result?.checkpointFired, true, "the actual phase kernel, not an epoch assignment, opens the next checkpoint")
        epoch = policy.checkpointEpoch
        assert.ok(epoch > old.epoch)
        const opened = await handleInitManagement({ state: policy, config, logger: quiet, client: {}, sessionId: SESSION, messages: [],
            // In-process handler route, not IPC qualification. Its success is backed by
            // an ACTUAL Core write, never an accepted candidate or fabricated receipt.
            persistCandidate: async (candidate) => {
                assert.equal(typeof candidate.session.initManagementUsedThisEpoch, "boolean")
                await write(h.core, (state) => {
                    state.checkpointEpoch = policy.checkpointEpoch
                    state.initManagementUsedThisEpoch = candidate.session.initManagementUsedThisEpoch === true
                })
                return true
            } })
        assert.equal(opened.success, true)
        assert.equal(policy.contextAwareness.managementPhaseActive, true)
    }
    await reconcile(h)
    assert.equal(entry.reconcilePending, true)
    await h.owner.registration.hooks.preRender(facts(await revisionOf(h.core), h.sessionID))
    const oracle = await pinnedV1(["lib/state/init-control.ts"]), expected = oracle.createSessionState()
    expected.checkpointEpoch = epoch
    expected.contextAwareness.managementPhaseActive = true
    expected.phaseReason = "optimization-checkpoint"
    expected.initControlRecord = { checkpointEpoch: old.epoch, preCommandInitManagementUsedThisEpoch: old.used,
        invoker: { messageId: old.messageID, partId: "gone-part", callId: old.callID } }
    assert.equal(oracle.reconcileInitControlRecord(expected, [], quiet), "cleared-epoch-advance")
    assert.equal(policy.contextAwareness.managementPhaseActive, expected.contextAwareness.managementPhaseActive)
    assert.equal(policy.checkpointEpoch, epoch)
    assert.equal(policy.initManagementUsedThisEpoch, true)
    assert.equal(entry.reconcilePending, false)
})

test("M2fix S6: a no-write race retries dead-queue, population and history publication on next preRender", async () => {
    const { h, entry } = await warm((state) => { state.initControlRecord = null })
    const quiet: any = { debug() {}, info() {}, warn() {}, error() {} }, dead = op(1), kept = op(2)
    entry.policy!.stagedOps = [dead]
    const read = await readPolicyView(h.context, SESSION, entry, deepCloneConfig(defaultConfig), quiet)
    entry.queueBasis = read.basis
    entry.preparedPopulation = { assistantMessageID: mid("msg_previous"), boundary: "latest", population: entry.population!, intervals: [] }
    entry.shellResultSpans.set(mid("msg_shell"), { bodyStart: 0, bodyEnd: 3, callID: "shell-call", command: "echo old", head: "", tail: "" })
    h.hooks.operationSurvives = async (candidate) => candidate === kept
    h.published.length = 0
    let complete = 0
    h.hooks.complete = () => { complete++ }
    h.hooks.observe = async () => {
        h.hooks.observe = undefined
        entry.policy!.stagedOps.push(kept)
        await write(h.core, (state) => { state.stats.totalManageTokens = 145; state.blockLabelHighWater = 90 })
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 0, "no lifecycle write was owed")
    assert.equal(entry.reconcilePending, true)
    assert.deepEqual(entry.policy!.stagedOps, [dead, kept])
    assert.deepEqual(h.published, [])
    assert.equal(complete, 0)
    await h.owner.registration.hooks.preRender(facts(await revisionOf(h.core), h.sessionID))
    assert.deepEqual(entry.policy!.stagedOps, [kept], "fresh membership preserves independently staged surviving objects")
    assert.equal(entry.ownerState.blockLabelHighWater, 90)
    assert.equal(entry.policy!.stats.totalManageTokens, 145)
    assert.equal(entry.preparedPopulation, null)
    assert.equal(entry.population, null)
    assert.equal(entry.queueBasis, null)
    assert.equal(entry.shellResultSpans.size, 0)
    assert.deepEqual(h.published, [await revisionOf(h.core)])
    assert.deepEqual(h.dropped, [1])
    assert.equal(complete, 1)
    assert.equal(entry.reconcilePending, false)
})

test("W-LIFE: a lost CAS rebases once; the repair is recomputed on fresh K-8 and newer slots survive, in memory too", async () => {
    const { h, entry } = await warm()
    let competing = -1
    h.hooks.afterView = async () => {
        h.hooks.afterView = undefined
        competing = await write(h.core, (state) => {
            state.stats = { manageTokenCounter: 41, totalManageTokens: 99 }
            state.managementCycleCount = 14
            state.blockLabelHighWater = 90
            state.accumulationAnchor = 2500
            state.resetCount = 5
        })
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 2, "one attempt and its one rebase")
    assert.deepEqual(h.attempts[0].result, stale)
    assert.equal(h.attempts[1].base, competing)
    const durable = await stored(h.core)
    assert.equal(durable.initControlRecord, null, "the owned repair is applied")
    assert.equal(durable.initManagementUsedThisEpoch, false)
    assert.deepEqual(durable.stats, { manageTokenCounter: 41, totalManageTokens: 99 })
    assert.equal(durable.managementCycleCount, 14)
    assert.equal(durable.blockLabelHighWater, 90)
    assert.equal(durable.accumulationAnchor, 2500)
    assert.equal(durable.resetCount, 5)
    assert.equal(durable.compactionProcessedSeq, 20)
    assert.equal(durable.writerSessionID, SESSION)
    assert.strictEqual(h.owner.sessions.get(SESSION), entry)
    assert.deepEqual(entry.ownerState, durable, "memory converged on the committed state")
    assert.equal(entry.latestViewRevision, await revisionOf(h.core))
    assert.equal(entry.reconcilePending, false)
    assert.deepEqual(entry.policy!.stats, { manageTokenCounter: 41, totalManageTokens: 99 })
    assert.equal(entry.policy!.contextAwareness.managementCycleCount, 14)
    assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 91)
    assert.deepEqual(
        rebasedLogs(h).map(([, detail]) => (detail as { status: string }).status),
        ["committed"],
    )
})

test("W-LIFE: the repair is recomputed against fresh state, not copied from the first attempt", async () => {
    const { h, entry } = await warm()
    // A checkpoint landed: the init-control record now belongs to an earlier epoch. The first
    // attempt (boundary-gone) would have restored the used latch to false; against the fresh
    // epoch the record is simply stale, and the latch the checkpoint left alone stays.
    h.hooks.afterView = async () => {
        h.hooks.afterView = undefined
        await write(h.core, (state) => {
            state.checkpointEpoch = 1
            state.initManagementUsedThisEpoch = true
        })
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 2)
    const durable = await stored(h.core)
    assert.equal(durable.checkpointEpoch, 1)
    assert.equal(durable.initControlRecord, null)
    assert.equal(durable.initManagementUsedThisEpoch, true, "recomputed on the fresh epoch")
    assert.deepEqual(entry.ownerState, durable)
})

test("W-LIFE: when the concurrent writer already converged, the rebase writes nothing", async () => {
    const { h, entry } = await warm()
    h.hooks.afterView = async () => {
        h.hooks.afterView = undefined
        await write(h.core, (state) => {
            state.initControlRecord = null
            state.stats = { manageTokenCounter: 30, totalManageTokens: 90 }
        })
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 1, "only the lost first attempt; the rebase found nothing owed")
    const durable = await stored(h.core)
    assert.deepEqual(durable.stats, { manageTokenCounter: 30, totalManageTokens: 90 })
    assert.deepEqual(entry.ownerState, durable)
    assert.equal(entry.latestViewRevision, await revisionOf(h.core))
    assert.equal(entry.reconcilePending, false)
    assert.deepEqual(
        rebasedLogs(h).map(([, detail]) => (detail as { status: string }).status),
        ["unchanged"],
    )
})

test("W-LIFE: a second lost CAS installs nothing, leaves the repair pending, and the next reaction recomposes", async () => {
    const { h, entry } = await warm()
    const memory = entry.ownerState
    const memoryCopy = structuredClone(memory)
    const revision = entry.latestViewRevision
    const policyStats = structuredClone(entry.policy!.stats)
    h.hooks.beforeCommit = async (n) => {
        if (n <= 2) await write(h.core, (state) => void (state.stats.manageTokenCounter += 10))
    }
    await assert.rejects(reconcile(h), (error: unknown) => {
        assert.ok(error instanceof IcmV2CommitRejected)
        assert.deepEqual(error.result, stale)
        return true
    })
    assert.equal(h.attempts.length, 2, "no third attempt")
    assert.strictEqual(entry.ownerState, memory, "memory object untouched")
    assert.deepEqual(entry.ownerState, memoryCopy)
    assert.equal(entry.latestViewRevision, revision)
    assert.deepEqual(entry.policy!.stats, policyStats)
    assert.equal(entry.reconcilePending, true)
    const durable = await stored(h.core)
    assert.ok(durable.initControlRecord, "the dropped repair was not stored")
    assert.equal(durable.stats.manageTokenCounter, 37, "both concurrent writers' work stands")
    // Recomposed from a fresh read at the next reaction: one clean attempt.
    h.hooks.beforeCommit = undefined
    await reconcile(h)
    assert.equal(h.attempts.length, 3)
    assert.deepEqual(h.attempts[2].result.ok, true)
    const repaired = await stored(h.core)
    assert.equal(repaired.initControlRecord, null)
    assert.equal(repaired.stats.manageTokenCounter, 37)
    assert.equal(entry.reconcilePending, false)
    assert.deepEqual(entry.ownerState, repaired)
    assert.equal(entry.policy!.stats.manageTokenCounter, 37)
})

// Part 2 has no release flag to observe. Core refuses a state write on a handed-over session with `handed-over`; the
// assembly's observer (not wired in this fixture) answers that refusal with owner.setAside. The lifecycle's own duty is
// to surface the refusal, install nothing and leave the repair pending, after which the set-aside drops the entry.
test("W-LIFE: a handover landing during the rebase is refused by Core, installs nothing, and the set-aside then drops the entry", async () => {
    const { h, entry } = await warm()
    const memory = entry.ownerState
    const memoryCopy = structuredClone(memory)
    const revision = entry.latestViewRevision
    h.hooks.beforeCommit = async (n) => {
        if (n === 1) assert.ok(await h.core.drive.handover({}, facts(0, SESSION)), "enrolled, not yet handed over")
    }
    await assert.rejects(reconcile(h), (error: unknown) => {
        assert.ok(error instanceof IcmV2CommitRejected)
        assert.deepEqual(error.result, { ok: false, rejected: [{ code: "handed-over" }] })
        return true
    })
    assert.equal(h.attempts.length, 2, "the stale first attempt and its one rebase; no third")
    assert.deepEqual(h.attempts[0].result, stale)
    assert.strictEqual(entry.ownerState, memory, "memory object untouched")
    assert.deepEqual(entry.ownerState, memoryCopy)
    assert.equal(entry.latestViewRevision, revision)
    assert.equal(entry.reconcilePending, true)
    assert.ok((await stored(h.core)).initControlRecord, "the refused repair was not stored")
    assert.strictEqual(h.owner.sessions.get(SESSION), entry, "the lifecycle itself never drops the entry")
    h.owner.setAside(SESSION)
    assert.equal(h.owner.sessions.has(SESSION), false)
    assert.equal(entry.policy, null)
})

test("W-LIFE: a no-write reaction that a warm writer overtakes never lowers the revision or reverts newer memory", async () => {
    // Nothing owed: the invoker record is already absent.
    const { h, entry } = await warm((state) => void (state.initControlRecord = null))
    const startRevision = entry.latestViewRevision!
    let newer: IcmV2State | undefined
    let committed = -1
    h.hooks.afterView = async () => {
        h.hooks.afterView = undefined
        // A warm writer commits and installs what it committed in the same synchronous step.
        committed = await write(h.core, (state) => {
            state.stats = { manageTokenCounter: 41, totalManageTokens: 99 }
            state.managementCycleCount = 14
            state.checkpointEpoch = 4
            state.blockLabelHighWater = 90
        })
        newer = await stored(h.core)
        entry.ownerState = newer
        entry.latestViewRevision = committed
        const policy = entry.policy!
        policy.contextAwareness.managementCycleCount = 14
        policy.checkpointEpoch = 4
        policy.stats = structuredClone(newer.stats)
        policy.outputAuthority.nextCompressBlockId = 91
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 0, "no write was owed")
    assert.ok(committed > startRevision)
    assert.equal(entry.latestViewRevision, committed, "the revision never goes backwards")
    assert.strictEqual(entry.ownerState, newer, "newer memory is not replaced by this read")
    assert.equal(entry.ownerState.stats.manageTokenCounter, 41)
    assert.equal(entry.policy!.contextAwareness.managementCycleCount, 14)
    assert.equal(entry.policy!.checkpointEpoch, 4)
    assert.deepEqual(entry.policy!.stats, { manageTokenCounter: 41, totalManageTokens: 99 })
    assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 91)
    assert.equal(entry.reconcilePending, true, "the newer history wins, but this reaction still owes publication")
    await h.owner.registration.hooks.preRender(facts(await revisionOf(h.core), h.sessionID))
    assert.equal(entry.reconcilePending, false)
    assert.deepEqual(entry.ownerState, newer)
})

test("W-LIFE: positive control: an undisturbed no-write reaction still refreshes stale memory from K-8", async () => {
    const { h, entry } = await warm((state) => void (state.initControlRecord = null))
    // Durable moved without this process's memory following (a missed event).
    await write(h.core, (state) => {
        state.blockLabelHighWater = 80
        state.stats = { manageTokenCounter: 50, totalManageTokens: 120 }
    })
    assert.equal(entry.ownerState.blockLabelHighWater, 42)
    await reconcile(h)
    assert.equal(h.attempts.length, 0)
    assert.equal(entry.ownerState.blockLabelHighWater, 80)
    assert.equal(entry.policy!.stats.manageTokenCounter, 50)
    assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 81)
    assert.equal(entry.latestViewRevision, await revisionOf(h.core))
})

test("W-LIFE: policy history a warm writer moved but has not stored yet survives a refresh; untouched slots follow K-8", async () => {
    const { h, entry } = await warm((state) => void (state.initControlRecord = null))
    // A kernel-first writer: live policy moved and its commit is still ahead of it, so neither
    // K-8 nor memory has seen the change and no revision has advanced.
    entry.policy!.checkpointEpoch = 5
    entry.policy!.stats.manageTokenCounter = 25
    // Meanwhile K-8 moved on slots the kernel did not touch (a missed event or another writer).
    await write(h.core, (state) => {
        state.managementCycleCount = 14
        state.resetCount = 6
    })
    await reconcile(h)
    assert.equal(h.attempts.length, 0)
    assert.equal(entry.policy!.checkpointEpoch, 5, "unstored kernel change is newer than K-8")
    assert.equal(entry.policy!.stats.manageTokenCounter, 25)
    assert.equal(
        entry.policy!.contextAwareness.managementCycleCount,
        14,
        "untouched slots follow K-8",
    )
    assert.equal(entry.policy!.resetCount, 6)
    // Memory tracks what is stored, so the writer still sees its change as unstored.
    assert.equal(entry.ownerState.checkpointEpoch, 0)
    assert.equal(entry.ownerState.stats.manageTokenCounter, 17)
    assert.deepEqual(entry.ownerState, await stored(h.core))
})

test("W-LIFE: a kernel slot equal in value to memory follows K-8 whatever its key order or undefined keys", async () => {
    const { h, entry } = await warm((state) => void (state.initControlRecord = null))
    // Same value as memory's stats, built in another order and carrying an undefined key.
    entry.policy!.stats = {
        totalManageTokens: 81,
        counterEpoch: undefined,
        manageTokenCounter: 17,
    }
    await write(
        h.core,
        (state) => void (state.stats = { manageTokenCounter: 50, totalManageTokens: 120 }),
    )
    await reconcile(h)
    assert.deepEqual(entry.policy!.stats, { manageTokenCounter: 50, totalManageTokens: 120 })
})

test("W-LIFE: after an accepted write, memory a warm writer already advanced is not lowered or replaced", async () => {
    const { h, entry } = await warm()
    const newer = structuredClone(entry.ownerState)
    newer.managementCycleCount = 20
    h.hooks.afterCommit = (_n, result) => {
        // Core answered; a warm writer's synchronous install runs before this reaction continues.
        assert.ok(result.ok)
        entry.ownerState = newer
        entry.latestViewRevision = (result.ok ? result.revision : 0) + 3
        entry.policy!.contextAwareness.managementCycleCount = 20
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 1)
    assert.equal(
        (await stored(h.core)).initControlRecord,
        null,
        "the accepted repair stands durably",
    )
    assert.strictEqual(entry.ownerState, newer)
    assert.equal(entry.policy!.contextAwareness.managementCycleCount, 20)
    assert.ok(
        entry.latestViewRevision! > (await revisionOf(h.core)),
        "never lowered to the accepted revision",
    )
})

test("W-LIFE: a block-label high-water already allocated in memory is never lowered by a reaction", async () => {
    const { h, entry } = await warm((state) => void (state.initControlRecord = null))
    entry.policy!.outputAuthority.nextCompressBlockId = 120 // a warm compile allocated past K-8 (42)
    await reconcile(h)
    assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 120)
    await write(h.core, (state) => void (state.blockLabelHighWater = 200))
    await reconcile(h)
    assert.equal(
        entry.policy!.outputAuthority.nextCompressBlockId,
        201,
        "and it still rises to K-8",
    )
})

// Native compaction is off under an accepted owner, and Core emits no handover or return event. The only boundary that
// can appear after enrollment is a real handover and its return: the owner, K-8 and template are kept and the marked
// boundary row becomes the latest population boundary, so K-8's marker owes a reset. Core has no `compaction` lifecycle
// event any more; the reaction under test is the reconcile that Core owes after a missed callback.
test("W-LIFE: a return-boundary reset another writer already stored is still applied to local policy", async () => {
    const { h, entry } = await warm()
    const handed = await h.core.drive.handover({}, facts(0, SESSION))
    assert.ok(handed)
    assert.equal(await h.core.drive.returned(), true)
    const boundary = handed.boundary.seq
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.stagedOps = [op(1)]
    // The durable marker moves under the reaction (another writer applied the same reset).
    h.hooks.beforeCommit = async (n) => {
        if (n === 1)
            await write(h.core, (state) => {
                state.compactionProcessedSeq = boundary
                state.accumulationAnchor = null
                state.initControlRecord = null
                state.initManagementUsedThisEpoch = false
                state.capacityManagementOccurred = false
                state.resetNoticeShown = false
            })
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 1, "the rebase found the reset already stored")
    assert.equal(
        entry.policy!.contextAwareness.managementPhaseActive,
        false,
        "this process still resets",
    )
    assert.deepEqual(entry.policy!.stagedOps, [])
    const durable = await stored(h.core)
    assert.equal(durable.compactionProcessedSeq, boundary)
    assert.deepEqual(entry.ownerState, durable)
    assert.equal(entry.reconcilePending, false)
})

test("W-LIFE: a handover and return landing between the first read and the rebase is reset in the same write and locally", async () => {
    // The first read owes only the invoker repair; the rebase read also owes the return boundary's reset.
    const { h, entry } = await warm()
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.stagedOps = [op(1)]
    const boundary: number[] = []
    h.hooks.beforeCommit = async (n) => {
        if (n !== 1) return
        // Both steps advance Core's revision, so the first attempt loses its compare-and-set without a bump.
        const handed = await h.core.drive.handover({}, facts(0, SESSION))
        assert.ok(handed)
        assert.equal(await h.core.drive.returned(), true)
        boundary.push(handed.boundary.seq)
    }
    await reconcile(h)
    assert.equal(h.attempts.length, 2)
    const durable = await stored(h.core)
    assert.equal(durable.compactionProcessedSeq, boundary[0], "the rebased write advanced the marker")
    assert.equal(durable.accumulationAnchor, null, "and cleared the stored 8000")
    assert.equal(durable.initControlRecord, null)
    assert.equal(
        entry.policy!.contextAwareness.managementPhaseActive,
        false,
        "a stored marker is never left without the local reset that accompanies it",
    )
    assert.deepEqual(entry.policy!.stagedOps, [])
    assert.deepEqual(entry.ownerState, durable)
})

test("W-LIFE: the accepted repair reaches memory before the reaction's first later await", async () => {
    const { h, entry } = await warm()
    entry.policy!.stagedOps = [op(1)] // makes the reaction await the reader's survival probe
    let seen: { record: unknown; revision: number | null; used: boolean } | undefined
    let entered!: () => void
    const inside = new Promise<void>((resolve) => (entered = resolve))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    h.hooks.operationSurvives = async () => {
        seen = {
            record: entry.ownerState.initControlRecord,
            revision: entry.latestViewRevision,
            used: entry.ownerState.initManagementUsedThisEpoch,
        }
        entered()
        await gate
        return true
    }
    const pending = reconcile(h)
    await inside
    // Durable already holds the repair, so a writer composing from memory now must see it too.
    assert.equal(h.attempts.length, 1)
    assert.equal(seen?.record, null)
    assert.equal(seen?.used, false)
    assert.equal(seen?.revision, h.attempts[0].result.ok ? h.attempts[0].result.revision : -1)
    release()
    await pending
    assert.equal(entry.reconcilePending, false)
})

test("W-LIFE: the rebase re-derives against the fresh read's rows, not the first read's", async () => {
    // A missed fork remap: the record names an old row ID that its seq still finds.
    const { h, entry } = await warm((state) => {
        state.initControlRecord = {
            messageID: "old_id",
            seq: 3,
            source: "tool",
            callID: "c1",
            epoch: 0,
            used: false,
        }
    })
    const policy = entry.policy!, queued = op(1)
    policy.contextAwareness.managementPhaseActive = true
    policy.phaseReason = "optimization-checkpoint"
    policy.stagedOps = [queued]
    policy.promotedCallIds.add("c1")
    const quiet: any = { debug() {}, info() {}, warn() {}, error() {} }
    const read = await readPolicyView(h.context, SESSION, entry, deepCloneConfig(defaultConfig), quiet)
    entry.queueBasis = read.basis
    entry.preparedPopulation = { assistantMessageID: mid("msg_previous"), boundary: "latest",
        population: entry.population!, intervals: [] }
    entry.shellResultSpans.set(mid("msg_shell"), { bodyStart: 0, bodyEnd: 3, callID: "shell-call", command: "echo old", head: "", tail: "" })
    h.hooks.beforeCommit = async (n) => {
        if (n !== 1) return
        assert.equal(policy.contextAwareness.managementPhaseActive, true)
        assert.equal(policy.phaseReason, "optimization-checkpoint")
        assert.equal(policy.stagedOps[0], queued)
        assert.ok((await h.core.domain.view(SESSION, { presented: false })).rows.some((row) => row.seq === 3),
            "the first derivation can remap the missed-fork invoker, not close it")
        await bump(h.core)
    }
    let reads = 0
    // Fresh-row/missed-callback contract input, not an executed Native revert or scheduler claim.
    // Core's real competing CAS forces the rebase; its fresh metadata no longer contains the invoker.
    h.hooks.view = (view) =>
        ++reads < 2 ? view : { ...view, rows: view.rows.filter((row) => row.seq !== 3) }
    await reconcile(h)
    assert.equal(h.attempts.length, 2)
    assert.deepEqual(h.attempts[0].result, stale)
    assert.equal(h.attempts[1].result.ok, true)
    const durable = await stored(h.core)
    assert.equal(durable.initControlRecord, null, "boundary gone on the fresh rows")
    assert.equal(durable.initManagementUsedThisEpoch, false)
    assert.deepEqual(entry.ownerState, durable)
    const oracle = await pinnedV1(["lib/state/init-control.ts"]), expected = oracle.createSessionState()
    expected.contextAwareness.managementPhaseActive = true
    expected.phaseReason = "optimization-checkpoint"
    expected.checkpointEpoch = 0
    expected.initManagementUsedThisEpoch = true
    expected.initControlRecord = { checkpointEpoch: 0, preCommandInitManagementUsedThisEpoch: false,
        invoker: { messageId: "old_id", partId: "old-part", callId: "c1" } }
    expected.stagedOps = [queued]
    assert.equal(oracle.reconcileInitControlRecord(expected, [], quiet), "restored-boundary-gone")
    assert.equal(policy.contextAwareness.managementPhaseActive, expected.contextAwareness.managementPhaseActive,
        "F1: the SURVIVING rebase's boundary-gone result still owes the old checkpoint close")
    assert.equal(policy.stagedOps.length, expected.stagedOps.length)
    assert.equal(policy.promotedCallIds.size, expected.promotedCallIds.size)
    assert.deepEqual(h.dropped, [1])
    assert.equal(entry.population, null)
    assert.equal(entry.preparedPopulation, null)
    assert.equal(entry.queueBasis, null)
    assert.equal(entry.shellResultSpans.size, 0)
    assert.equal(entry.reconcilePending, false)
})

// ─────────────────────── the exported kernel sync an event writer reuses ───────────────────────

test("W-EXPORT: applyPolicyHistory(policy, state) syncs the irreducible history and touches no phase, grant or queue", () => {
    const policy = createSessionState()
    policy.contextAwareness.managementPhaseActive = true
    policy.phaseReason = "capacity-threshold"
    policy.promotedCallIds.add("call_1")
    policy.allPromoted = true
    policy.stagedOps = [op(1)]
    const queue = policy.stagedOps
    policy.checkpointEpoch = 3 // what an event writer intended before its rebase merged
    policy.stats.manageTokenCounter = 25
    const committed = createIcmV2State()
    Object.assign(committed, {
        activated: true,
        checkpointEpoch: 6,
        managementCycleCount: 9,
        capacityManagementOccurred: true,
        resetCount: 4,
        initManagementUsedThisEpoch: true,
        resetNoticeShown: true,
        blockLabelHighWater: 41,
        stats: { manageTokenCounter: 17, totalManageTokens: 81 },
    })
    applyPolicyHistory(policy, committed)
    // Every irreducible slot now equals the committed state, so the next row sees no difference.
    assert.equal(policy.checkpointEpoch, 6)
    assert.equal(policy.contextAwareness.activated, true)
    assert.equal(policy.contextAwareness.managementCycleCount, 9)
    assert.equal(policy.capacityManagementOccurred, true)
    assert.equal(policy.resetCount, 4)
    assert.equal(policy.initManagementUsedThisEpoch, true)
    assert.equal(policy.resetNoticeShown, true)
    assert.equal(policy.outputAuthority.nextCompressBlockId, 42)
    // Documented, not incidental: with no `held`, EVERY history slot is rewritten, stats too.
    // A caller that does not own a slot decides whether it may sync it.
    assert.deepEqual(policy.stats, { manageTokenCounter: 17, totalManageTokens: 81 })
    // Transient policy state is exactly as it was.
    assert.equal(policy.contextAwareness.managementPhaseActive, true)
    assert.equal(policy.phaseReason, "capacity-threshold")
    assert.equal(policy.promotedCallIds.has("call_1"), true)
    assert.equal(policy.allPromoted, true)
    assert.strictEqual(policy.stagedOps, queue)
    assert.deepEqual(
        policy.stagedOps.map((item) => item.seq),
        [1],
    )
    // The block-label high-water only rises.
    policy.outputAuthority.nextCompressBlockId = 90
    applyPolicyHistory(policy, committed)
    assert.equal(policy.outputAuthority.nextCompressBlockId, 90)
})

test("W-EXPORT: with `held`, a kernel slot that moved past it stays and an unmoved one follows", () => {
    const held = createIcmV2State()
    held.checkpointEpoch = 2
    held.resetCount = 4
    held.stats = { manageTokenCounter: 17, totalManageTokens: 81 }
    const policy = createSessionState()
    policy.checkpointEpoch = 3 // moved past what memory held: a warm writer's, not stored yet
    policy.resetCount = 4 // unmoved
    policy.stats = { totalManageTokens: 81, manageTokenCounter: 17 } // equal, other key order
    const durable = createIcmV2State()
    durable.checkpointEpoch = 2
    durable.resetCount = 7
    durable.stats = { manageTokenCounter: 50, totalManageTokens: 120 }
    applyPolicyHistory(policy, durable, held)
    assert.equal(policy.checkpointEpoch, 3)
    assert.equal(policy.resetCount, 7)
    assert.deepEqual(policy.stats, { manageTokenCounter: 50, totalManageTokens: 120 })
    // Every scalar relation also protects its moved side, not just checkpoint/stats.
    const moved = createSessionState()
    moved.contextAwareness.activated = true
    moved.contextAwareness.managementCycleCount = 2
    moved.capacityManagementOccurred = true
    moved.resetCount = 2
    moved.initManagementUsedThisEpoch = true
    moved.resetNoticeShown = true
    applyPolicyHistory(moved, createIcmV2State(), createIcmV2State())
    assert.equal(moved.contextAwareness.activated, true)
    assert.equal(moved.contextAwareness.managementCycleCount, 2)
    assert.equal(moved.capacityManagementOccurred, true)
    assert.equal(moved.resetCount, 2)
    assert.equal(moved.initManagementUsedThisEpoch, true)
    assert.equal(moved.resetNoticeShown, true)
})

// ─────────────────────── cold restore: the rebase, the view it adopts, the marker ───────────────────────

function assertReset(entry: IcmV2OwnerSession, seq: number) {
    const state = entry.ownerState
    assert.equal(state.compactionProcessedSeq, seq)
    assert.equal(state.initControlRecord, null)
    assert.equal(state.initManagementUsedThisEpoch, false)
    assert.equal(state.capacityManagementOccurred, false)
    assert.equal(state.resetNoticeShown, false)
    assert.equal(state.accumulationAnchor, null, "the stored 8000 is cleared, none fabricated")
}
async function coldOwingReset() {
    const source = await enroll(fixture())
    await write(source.core, (state) =>
        Object.assign(state, {
            ...settled(),
            compactionProcessedSeq: 5,
        }),
    )
    return fixture(createFake([], { sessionID: SESSION, snapshot: source.core.drive.snapshot() }))
}

test("W-COLD: a lost CAS on the owed reset rebases once and the entry restores from the adopted read", async () => {
    const h = await coldOwingReset()
    await h.owner.register()
    h.hooks.beforeCommit = async (n) => void (n === 1 && (await bump(h.core)))
    const entry = await start(h)
    assertReset(entry, 20)
    assert.equal(h.attempts.length, 2)
    assert.deepEqual(h.attempts[0].result, stale)
    assert.ok(h.attempts[1].result.ok)
    assert.deepEqual(h.restored, [h.attempts[1].base], "the reader restores from the fresher read")
    assert.notEqual(h.attempts[1].base, h.attempts[0].base)
    assert.equal(
        entry.latestViewRevision,
        h.attempts[1].result.ok ? h.attempts[1].result.revision : -1,
    )
    assert.equal((await stored(h.core)).compactionProcessedSeq, 20)
})

test("W-COLD: two lost CAS publish nothing; the next first preRender restores cleanly", async () => {
    const h = await coldOwingReset()
    await h.owner.register()
    h.hooks.beforeCommit = async (n) => void (n <= 2 && (await bump(h.core)))
    await assert.rejects(start(h), IcmV2CommitRejected)
    assert.equal(h.attempts.length, 2)
    assert.equal(h.owner.sessions.size, 0)
    assert.deepEqual(h.restored, [], "reader/local state is not installed before the reset commit")
    assert.equal((await stored(h.core)).compactionProcessedSeq, 5)
    h.hooks.beforeCommit = undefined
    const entry = await start(h)
    assertReset(entry, 20)
    assert.equal(h.attempts.length, 3)
})

// A fork of a fork can hold a marker written in another history (CP §2.13, P-11). A rebase must
// normalize through the same single load path and write exactly what an undisturbed load writes.
// World A's boundary is a pre-enrollment checkpoint inside the prefix the root already held. World B's is created in the
// PARENT's own history after the first fork: native compaction is off under an accepted owner, so that is a real
// handover and return in the parent, and the child forks through the whole marked unit (boundary row plus copies).
async function unrewritten(world: "A" | "B", conflict: boolean) {
    const rootID = sid("ses_marker_root")
    const root = await enroll(
        fixture(
            createFake([...native(), ...(world === "A" ? [compaction(8)] : []), compaction(100)], {
                sessionID: rootID,
            }),
            rootID,
        ),
    )
    await write(
        root.core,
        (state) =>
            Object.assign(state, {
                ...settled(rootID),
                checkpointEpoch: 3,
                initControlRecord: {
                    messageID: "msg_tools",
                    seq: 3,
                    source: "tool",
                    callID: "c1",
                    epoch: 3,
                    used: false,
                },
                // Another history's marker. It must stay AHEAD of this history's boundary, and World B's return
                // boundary is necessarily past every row the root held.
                compactionProcessedSeq: world === "A" ? 100 : 100_000,
            }),
        rootID,
    )
    const parentID = sid(`ses_${world}_unrewritten`)
    const copied = root.core.drive.fork({
        sessionID: parentID,
        eventID: `evt_${parentID}`,
        through: world === "A" ? 8 : 7,
    })
    const parentCore = createFake([], { sessionID: parentID, snapshot: copied.snapshot })
    let boundary = 8
    if (world === "B") {
        const handed = await parentCore.drive.handover({}, facts(0, parentID))
        assert.ok(handed, "the copied owner is enrolled and not yet handed over")
        assert.equal(await parentCore.drive.returned(), true)
        boundary = handed.boundary.seq
    }
    const childID = sid(`ses_${world}_unknown_child`)
    const seeded = parentCore.drive.fork({
        sessionID: childID,
        eventID: `evt_${childID}`,
        through: boundary,
    })
    const child = fixture(
        createFake([], { sessionID: childID, snapshot: seeded.snapshot }),
        childID,
    )
    await child.owner.register()
    if (conflict)
        child.hooks.beforeCommit = async (n) => void (n === 1 && (await bump(child.core, childID)))
    const entry = await start(child)
    return {
        attempts: child.attempts.length,
        durable: await stored(child.core, childID),
        memory: entry.ownerState,
        childID,
        entry,
        boundary,
    }
}

test("W-COLD: the rebase writes what an undisturbed load writes: inherited marker normalized, same reset effects", async () => {
    for (const world of ["A", "B"] as const) {
        const clean = await unrewritten(world, false)
        const disturbed = await unrewritten(world, true)
        assert.equal(clean.attempts, 1)
        assert.equal(disturbed.attempts, 2, `world ${world}: one lost CAS, one rebase`)
        assert.deepEqual(disturbed.durable, clean.durable, `world ${world}: identical stored K-8`)
        assert.deepEqual(disturbed.memory, clean.memory, `world ${world}: identical memory`)
        assert.equal(disturbed.durable.writerSessionID, disturbed.childID)
        assert.equal(disturbed.boundary, clean.boundary, `world ${world}: the same boundary in both runs`)
        assertReset(disturbed.entry, disturbed.boundary)
        assert.equal(disturbed.durable.activated, true, "policy history is untouched by the reset")
        assert.equal(disturbed.durable.managementCycleCount, 9)
        assert.deepEqual(disturbed.durable.stats, { manageTokenCounter: 17, totalManageTokens: 81 })
    }
})

// An instrument check, not a product claim: the freshest-state tests above only mean something
// if a stale blob WOULD have reverted a newer slot. Prove the oracle can see that.
test("W-CONTROL: committing the stale first blob would revert the newer writer's slots", async () => {
    const core = await enrolledCore()
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const staleBlob = createIcmV2State()
    await write(core, (state) => void (state.stats.manageTokenCounter = 41))
    const fresh = await core.domain.view(SESSION, { presented: false })
    const blind = await commitIcmV2State(core.domain, SESSION, {
        base: fresh.revision, // a current base on a stale value: the hazard the rebase exists to avoid
        author: preparation,
        state: staleBlob,
    })
    assert.equal(blind.ok, true)
    assert.equal(
        (await stored(core)).stats.manageTokenCounter,
        0,
        "the current base authorized a revert",
    )
    assert.ok(view.revision < fresh.revision)
    assert.equal(encodeIcmV2StateForSession(SESSION, staleBlob).blob !== undefined, true)
})
