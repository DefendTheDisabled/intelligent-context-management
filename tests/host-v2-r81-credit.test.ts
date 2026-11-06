import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { correctedManagementState, type AccountingDelta } from "../lib/host/v2/accounting-facts"
import { createIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { commitIcmV2State } from "../lib/host/v2/state-commit"
import type { View } from "../lib/host/v2/owner-contract"

const original: AccountingDelta = { counter: "E", total: 1500, pre: 1500, post: 0,
    raw: { total: 1500, pre: 1500, post: 0 }, management: { total: 1000, epoch: null } }
const actual = (total: number, counter = "E", management = total - 500, epoch: string | null = null): AccountingDelta =>
    ({ counter, total, pre: total, post: 0, management: { total: management, epoch } })
const state = () => ({ ...createIcmV2State(), stats: { manageTokenCounter: 0, totalManageTokens: 11000 } })

test("R81 credit: mixed T0+WH debits management only, keeps prior lifetime credit, repeated adoption is inert", () => {
    // The whole transaction retains 500 E of WH relief and adds 30 E of management mass.
    const fixed = correctedManagementState(state(), original, actual(470), 9, true, [])
    assert.equal(fixed.stats.totalManageTokens, 10000)
    assert.equal(fixed.stats.manageTokenCounter, 0)
    assert.equal(fixed.normalizationsAdoptedThrough, 9)
    assert.equal(correctedManagementState(fixed, original, actual(470), 9, true, []), fixed)
    assert.equal(correctedManagementState(fixed, original, actual(470), 9, false, []), fixed)
    assert.equal(state().stats.totalManageTokens, 11000, "the source is not mutated")
})

// N-5. The corrected revision's credit already sits in the total; v1's install leaves the counter 0
// (V `lib/state/staged-queue.ts:2686-2687`). A warm RAISE is the discriminating case: corrected into the
// counter as well, it would reach the total a second time at the next fold.
test("R81 credit N-5: a warm raise corrects the total only, leaving v1's folded counter at 0", () => {
    const fixed = correctedManagementState(state(), original, actual(2000, "E", 1500), 9, false, [])
    assert.deepEqual(fixed.stats, { manageTokenCounter: 0, totalManageTokens: 11500 })
    const owed = { ...state(), stats: { manageTokenCounter: 17, totalManageTokens: 11000 } }
    assert.equal(correctedManagementState(owed, original, actual(470), 9, true, []).stats.manageTokenCounter, 17,
        "a cold lowering leaves an unrelated pending counter untouched")
})

test("R81 credit: cold never raises, P cannot buy E credit, absent prices do not earn credit", () => {
    assert.equal(correctedManagementState(state(), original, actual(3000), 9, true, []).stats.totalManageTokens, 11000)
    assert.equal(correctedManagementState(state(), original, actual(470, "P"), 9, true, []).stats.totalManageTokens, 10000)
    assert.equal(correctedManagementState(state(), original, null, 9, true, []).stats.totalManageTokens, 10000)
    assert.equal(correctedManagementState(state(), original, actual(NaN), 9, true, []).stats.totalManageTokens, 10000)
    const growth = { ...original, total: 470, raw: undefined, management: { total: -30, epoch: null } }
    assert.equal(correctedManagementState(state(), growth, actual(3000), 9, true, []).stats.totalManageTokens, 11000)
})

test("R81 credit: correction changes its own statistics epoch, not today's totals or another epoch", () => {
    const source = { ...state(), stats: { counterEpoch: "current", manageTokenCounter: 123, totalManageTokens: 777,
        epochTotals: { old: { manageTokenCounter: 0, totalManageTokens: 11000 }, other: { manageTokenCounter: 30, totalManageTokens: 444 } } } }
    const fixed = correctedManagementState(source, { ...original, management: { total: 1000, epoch: "old" } }, actual(470, "E", -30, "old"), 9, true, [])
    assert.deepEqual(fixed.stats, { ...source.stats, epochTotals: { ...source.stats.epochTotals,
        old: { manageTokenCounter: 0, totalManageTokens: 10000 } } })
    assert.equal(source.stats.epochTotals.old.totalManageTokens, 11000)
})

test("R81 credit: a lower unresolved credited normalization prevents advancing the adoption prefix", () => {
    const commits: View["commits"] = [{ revision: 5, authorKind: "preparation", authorMessageID: "msg_author" as View["commits"][number]["authorMessageID"], authorSeq: 4,
        delta: original, deltaStale: true, normalized: [{ record: "old_omit", kept: ["msg_goal" as View["commits"][number]["authorMessageID"]] }] }]
    assert.throws(() => correctedManagementState(state(), original, actual(470), 9, true, commits), /earlier credited revisions first/)
    const first = correctedManagementState(state(), original, actual(470), 5, true, commits)
    assert.equal(correctedManagementState(first, original, actual(470), 9, true, commits).normalizationsAdoptedThrough, 9)
})

test("R81 C0 fork: r survives Y's author; copied adjusted K8 clamps A>C before stamping, transfer retains its clock", async () => {
    // This exercises Core's snapshot/author rules and the normalized loader, not
    // the still-unwired accounting repair. The real compiler drift is in floor.test.
    const goal = "msg_goal" as View["commits"][number]["authorMessageID"]
    const core = createFake([
        { seq: 2, message: decodeRow({ id: goal, type: "user", text: "goal", metadata: { source: "goal", goalID: "g" }, time: { created: 2 } }) },
        { seq: 4, message: decodeRow({ id: "msg_tail", type: "assistant", agent: "build", model: facts().model,
            content: [{ type: "text", text: "answer" }], time: { created: 4, completed: 5 } }) },
    ], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(facts())
    const start = await core.domain.view(SESSION, { presented: false })
    const r = await core.domain.commit(SESSION, { base: start.revision, author: { kind: "preparation" },
        records: [{ id: "r", kind: "omit", intervals: [{ lo: 2, hi: 2 }], keep: [] }], delta: original,
        state: encodeIcmV2State({ ...state(), writerSessionID: SESSION }) })
    assert.ok(r.ok && r.normalized?.length); if (!r.ok) return
    const selected = fixtureRows().find((row) => row.message.type === "agent-switched")!.message
    core.drive.append({ seq: 100, message: { ...selected, id: "msg_selection" as typeof goal } })
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const fixed = correctedManagementState({ ...state(), writerSessionID: SESSION }, original, actual(470), r.revision, false, view.commits)
    const y = await commitIcmV2State(core.domain, SESSION, { base: view.revision, author: { kind: "preparation" },
        state: fixed, delta: { correctsRevision: r.revision, value: actual(470) } })
    assert.ok(y.ok); if (!y.ok) return
    const second = await core.domain.commit(SESSION, { base: y.revision, author: { kind: "preparation" },
        records: [{ id: "r2", kind: "omit", intervals: [{ lo: 2, hi: 2 }], keep: [] }],
        delta: { ...original, management: { total: 0, epoch: null } }, state: encodeIcmV2State(fixed) })
    assert.ok(second.ok); if (!second.ok) return
    const secondView = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const fixed2 = correctedManagementState(fixed, { ...original, management: { total: 0, epoch: null } }, actual(1500), second.revision, true, secondView.commits)
    const y2 = await commitIcmV2State(core.domain, SESSION, { base: second.revision, author: { kind: "preparation" },
        state: fixed2, delta: { correctsRevision: second.revision, value: actual(1500) } })
    assert.ok(y2.ok)
    const childID = "ses_R81_child" as typeof SESSION
    const forked = core.drive.fork({ sessionID: childID, eventID: "evt_R81_fork", through: 4 })
    const child = createFake([], { sessionID: childID, snapshot: forked.snapshot })
    const childView = await child.domain.view(childID, { presented: false, boundary: "latest" })
    assert.ok(childView.commits.some((c) => c.revision === r.revision))
    assert.equal(childView.commits.some((c) => (c.delta as any)?.correctsRevision === r.revision), false)
    assert.ok(fixed2.normalizationsAdoptedThrough > childView.revision)
    const loaded = await loadIcmV2State(child.domain, childID, childView)
    assert.equal(loaded.state.writerSessionID, childID)
    assert.equal(loaded.state.normalizationsAdoptedThrough, childView.revision)
    assert.equal(loaded.state.stats.totalManageTokens, 10000)
    assert.equal(correctedManagementState(loaded.state, original, actual(470), r.revision, true, childView.commits), loaded.state)
    const own = await commitIcmV2State(child.domain, childID, { base: childView.revision, author: { kind: "preparation" }, state: loaded.state })
    assert.ok(own.ok && own.revision > loaded.state.normalizationsAdoptedThrough)
    const transferID = "ses_R81_transfer" as typeof SESSION
    const transfer = createFake([], { sessionID: transferID, snapshot: core.drive.snapshot() })
    const transferView = await transfer.domain.view(transferID, { presented: false, boundary: "latest" })
    assert.equal(transferView.fork, undefined)
    const transferred = await loadIcmV2State(transfer.domain, transferID, transferView)
    assert.equal(transferred.state.normalizationsAdoptedThrough, fixed2.normalizationsAdoptedThrough)
    assert.equal(transferred.state.stats.totalManageTokens, 10000)
})
