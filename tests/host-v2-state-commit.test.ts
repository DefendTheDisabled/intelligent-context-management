import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { facts, fixtureRows, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type {
    Author,
    CommitInput,
    CommitResult,
} from "../.c0/packages/plugin/src/promise/acf-context"
import type { SessionMessage } from "@opencode/schema/session-message"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import {
    commitIcmV2State,
    commitIcmV2StateRebased,
    type IcmV2StateAuthor,
    type IcmV2StateCommitInput,
} from "../lib/host/v2/state-commit"
import {
    createIcmV2State,
    decodeIcmV2State,
    ICM_STATE_SCHEMA,
    ICM_STATE_VERSION,
} from "../lib/host/v2/state"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"

type Equal<A, B> =
    (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const sameAuthors: Equal<IcmV2StateAuthor, Exclude<Author, { kind: "import" }>> = true
const coreInput: IcmV2StateCommitInput extends CommitInput ? true : false = true
// @ts-expect-error Import is not a state-only author.
const importAuthor: IcmV2StateAuthor = { kind: "import", anchor: "msg_author" }
void [sameAuthors, coreInput, importAuthor]

const messageID = (id: string) => id as SessionMessage.ID
const toolAuthor: IcmV2StateAuthor = {
    kind: "tool-call",
    messageID: messageID("msg_author"),
    callID: "execute",
}

async function enrolled() {
    let invalidations = 0
    const core = createFake(
        sessionRows((row) => row.seq <= 25),
        { sessionID: SESSION, invalidate: async () => void invalidations++ },
    )
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    assert.equal(await core.drive.enroll(facts()), true)
    return { core, invalidations: () => invalidations }
}

test("K-8 state-only helper writes versioned state for tool-call, operator and preparation authors", async (t) => {
    for (const author of [toolAuthor, { kind: "operator" }, { kind: "preparation" }] as const) {
        await t.test(author.kind, async () => {
            const { core, invalidations } = await enrolled()
            const before = await core.domain.view(SESSION, { presented: false, bodies: true })
            const bodies = await core.domain.bodies(SESSION, undefined, { presented: false })
            const state = createIcmV2State()
            state.activated = true
            state.checkpointEpoch = 2
            state.stats.manageTokenCounter = 17
            state.stats.totalManageTokens = 31
            state.importedCompanions = [2, 4]
            const calls: IcmV2StateCommitInput[] = []
            const result = await commitIcmV2State(
                {
                    commit: (session, input) => {
                        assert.equal(session, SESSION)
                        calls.push(input)
                        return core.domain.commit(session, input)
                    },
                },
                SESSION,
                { base: before.revision, author, state },
            )
            assert.equal(result.ok, true)
            if (!result.ok) assert.fail(JSON.stringify(result))
            assert.equal(calls.length, 1)
            assert.deepEqual(Object.keys(calls[0]).sort(), ["author", "base", "records", "state"])
            assert.deepEqual(calls[0].records, [])
            assert.deepEqual(calls[0].author, author)
            assert.equal(calls[0].state.version, ICM_STATE_VERSION)
            const after = await core.domain.view(SESSION, { presented: false, bodies: true })
            assert.equal(after.revision, result.revision)
            assert.ok(after.revision > before.revision)
            assert.equal(after.commits.at(-1)?.authorKind, author.kind)
            assert.deepEqual(after.records, before.records)
            assert.deepEqual(
                await core.domain.bodies(SESSION, undefined, { presented: false }),
                bodies,
            )
            assert.deepEqual(decodeIcmV2State(after.state), { ...state, writerSessionID: SESSION })
            assert.equal(state.writerSessionID, null, "writer stamping does not mutate caller state")
            assert.equal((after.state?.blob as { schema: string }).schema, ICM_STATE_SCHEMA)
            assert.equal(invalidations(), 0, "state-only writes do not invalidate presentation")
            const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
            assert.deepEqual(
                decodeIcmV2State((await cold.domain.view(SESSION, { presented: false })).state),
                { ...state, writerSessionID: SESSION },
            )
            state.importedCompanions.push(6)
            assert.deepEqual(decodeIcmV2State(after.state).importedCompanions, [2, 4])
        })
    }
})

test("K-8 CAS conflict propagates the exact rejection once, without retry or a partial write", async () => {
    const { core } = await enrolled()
    const stale = await core.domain.view(SESSION, { presented: false })
    const first = createIcmV2State()
    first.checkpointEpoch = 3
    assert.equal(
        (
            await commitIcmV2State(core.domain, SESSION, {
                base: stale.revision,
                author: toolAuthor,
                state: first,
            })
        ).ok,
        true,
    )
    const before = core.drive.snapshot()
    let calls = 0
    let coreResult: CommitResult | undefined
    const result = await commitIcmV2State(
        {
            commit: async (session, input) => {
                calls++
                coreResult = await core.domain.commit(session, input)
                return coreResult
            },
        },
        SESSION,
        { base: stale.revision, author: toolAuthor, state: createIcmV2State() },
    )
    assert.equal(calls, 1)
    assert.equal(result, coreResult)
    assert.deepEqual(result, { ok: false, rejected: [{ code: "stale-base" }] })
    assert.deepEqual(core.drive.snapshot(), before)
    assert.deepEqual(decodeIcmV2State(before.state), { ...first, writerSessionID: SESSION })
})

test("K-8 state-only correction stores its opaque whole-view delta on the same commit", async () => {
    const { core, invalidations } = await enrolled()
    const before = await core.domain.view(SESSION, { presented: false })
    const state = createIcmV2State()
    state.stats.manageTokenCounter = 7
    const delta = { counter: "fixture", before: 30, after: 23, net: 7 }
    const result = await commitIcmV2State(core.domain, SESSION, {
        base: before.revision,
        author: { kind: "operator" },
        state,
        delta,
    })
    assert.equal(result.ok, true)
    const after = await core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal(after.commits.length, before.commits.length + 1)
    assert.deepEqual(after.commits.at(-1)?.delta, delta)
    assert.deepEqual(decodeIcmV2State(after.state), { ...state, writerSessionID: SESSION })
    assert.deepEqual(after.records, [])
    assert.equal(invalidations(), 0)
})

test("K-8 invalid tool-call authors are refused by Core, not promoted to operator", async () => {
    const { core } = await enrolled()
    const before = core.drive.snapshot()
    for (const author of [
        { ...toolAuthor, messageID: messageID("msg_missing") },
        { ...toolAuthor, callID: "wrong-call" },
        { ...toolAuthor, messageID: messageID("msg_user") },
    ]) {
        const result = await commitIcmV2State(core.domain, SESSION, {
            base: before.revision,
            author,
            state: createIcmV2State(),
        })
        assert.deepEqual(result, { ok: false, rejected: [{ code: "unknown-author" }] })
        assert.deepEqual(core.drive.snapshot(), before)
    }
})

test("K-8 schema validation fails before Core receives a write", async () => {
    let calls = 0
    const state = Object.assign(createIcmV2State(), { schema: "icm.v2.state/2" })
    await assert.rejects(
        commitIcmV2State({ commit: async () => void calls++ }, SESSION, {
            base: 0,
            author: { kind: "preparation" },
            state,
        }),
    )
    assert.equal(calls, 0)
})

async function rebasedFixture() {
    const { core } = await enrolled()
    const initial = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const loaded = await loadIcmV2State(core.domain, SESSION, initial)
    loaded.state.checkpointEpoch = 4
    loaded.state.stats.totalManageTokens = 77
    const seeded = await commitIcmV2State(core.domain, SESSION, {
        base: initial.revision, author: { kind: "preparation" }, state: loaded.state,
    })
    assert.ok(seeded.ok)
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    return { core, view, state: decodeIcmV2State(view.state) }
}

test("K-8 rebased writer successful first CAS never reads or invokes rebase", async () => {
    const t = await rebasedFixture()
    const calls: Parameters<typeof t.core.domain.commit>[1][] = []
    let reads = 0, rebases = 0
    const delta = { original: "first-attempt only" }
    const result = await commitIcmV2StateRebased({ ...t.core.domain,
        commit: (session, input) => { calls.push(input); return t.core.domain.commit(session, input) },
        view: (...args) => { reads++; return t.core.domain.view(...args) },
    }, SESSION, { base: t.view.revision, author: { kind: "preparation" }, state: t.state, delta,
        rebase: ({ state }) => { rebases++; return state } })
    assert.equal(result.status, "committed")
    assert.equal(result.rebased, false)
    assert.equal(calls.length, 1); assert.equal(reads, 0); assert.equal(rebases, 0)
    assert.deepEqual(calls[0].delta, delta)
})

test("K-8 rebased writer stale CAS recomputes on fresh normalized state and never carries first delta", async () => {
    const t = await rebasedFixture()
    const calls: Parameters<typeof t.core.domain.commit>[1][] = []
    let reads = 0, rebases = 0
    const result = await commitIcmV2StateRebased({ ...t.core.domain,
        commit: (session, input) => { calls.push(input); return t.core.domain.commit(session, input) },
        view: (...args) => { reads++; return t.core.domain.view(...args) },
    }, SESSION, { base: t.view.revision - 1, author: { kind: "preparation" }, state: { ...t.state, checkpointEpoch: 88 },
        delta: { notAValidPriceOnTheFreshBasis: true }, rebase: ({ state, view, resetOwed }) => {
            rebases++; assert.equal(state.writerSessionID, SESSION); assert.equal(resetOwed, false)
            assert.equal(state.checkpointEpoch, 4); assert.equal(view.revision, t.view.revision)
            return { ...state, checkpointEpoch: state.checkpointEpoch + 1 }
        } })
    assert.equal(result.status, "committed"); assert.equal(result.rebased, true)
    assert.equal(calls.length, 2); assert.equal(reads, 1); assert.equal(rebases, 1)
    assert.equal(calls[1].base, t.view.revision)
    assert.equal(Object.hasOwn(calls[1], "delta"), false)
    assert.deepEqual(calls[1].records, [])
    const saved = decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state)
    assert.equal(saved.checkpointEpoch, 5); assert.equal(saved.stats.totalManageTokens, 77)
})

for (const [name, rejected] of [
    ["empty", []], ["non-stale", [{ code: "not-owner" }]],
    ["mixed", [{ code: "stale-base" }, { code: "not-owner" }]],
] as const) test(`K-8 rebased writer declines ${name} refusal without a fresh read`, async () => {
    const t = await rebasedFixture()
    const refusal = { ok: false as const, rejected } as Extract<CommitResult, { ok: false }>
    let writes = 0, reads = 0, rebases = 0
    const result = await commitIcmV2StateRebased({ ...t.core.domain,
        commit: async () => { writes++; return refusal },
        view: (...args) => { reads++; return t.core.domain.view(...args) },
    }, SESSION, { base: t.view.revision, author: { kind: "preparation" }, state: t.state,
        rebase: ({ state }) => { rebases++; return state } })
    assert.deepEqual(result, { status: "rejected", result: refusal, rebased: false })
    assert.equal(writes, 1); assert.equal(reads, 0); assert.equal(rebases, 0)
})

// Part 2 has no release: Core emits no handover event and the View does not expose the mode, so the helper can only
// meet a handover as a new native boundary row (a reset owed) or as Core's own `handed-over` refusal of a state write.
for (const ownsReset of [false, true]) test(`K-8 rebased writer meets a handover between stale refusal and fresh read (${ownsReset ? "owns" : "does not own"} the reset)`, async () => {
    const t = await rebasedFixture()
    let writes = 0, rebases = 0
    const boundary: number[] = []
    const result = await commitIcmV2StateRebased({ ...t.core.domain, commit: async (session, input) => {
        writes++
        const answer = await t.core.domain.commit(session, input)
        if (writes > 1) return answer // the second attempt is Core's own verdict, observed below
        assert.deepEqual(answer, { ok: false, rejected: [{ code: "stale-base" }] })
        const handed = await t.core.drive.handover({}, facts())
        assert.ok(handed, "the owner is enrolled and not yet handed over")
        boundary.push(handed.boundary.seq)
        return answer
    } }, SESSION, { base: t.view.revision - 1, author: { kind: "preparation" }, state: t.state, ownsReset,
        rebase: ({ state, resetOwed }) => { rebases++; assert.equal(resetOwed, true)
            assert.equal(state.compactionProcessedSeq, boundary[0]); return { ...state, checkpointEpoch: 9 } } })
    assert.equal(boundary.length, 1)
    assert.deepEqual(result, ownsReset
        ? { status: "rejected", result: { ok: false, rejected: [{ code: "handed-over" }] }, rebased: true }
        : { status: "unchanged", revision: boundary[0], rebased: true })
    assert.equal(writes, ownsReset ? 2 : 1); assert.equal(rebases, ownsReset ? 1 : 0)
    // Neither path wrote: Core's saved state is still the seeded one.
    const saved = decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state)
    assert.equal(saved.checkpointEpoch, 4)
})

// Native compaction is off beneath an accepted owner, so a post-enrollment native boundary exists only as a real
// handover; the return keeps the owner and K-8, leaving the handover boundary row as the latest population boundary.
for (const ownsReset of [false, true]) test(`K-8 rebased writer ${ownsReset ? "owns" : "does not own"} the reset owed by a handover and return`, async () => {
    const t = await rebasedFixture()
    const handed = await t.core.drive.handover({}, facts())
    assert.ok(handed)
    assert.equal(await t.core.drive.returned(), true)
    let writes = 0, rebases = 0
    const result = await commitIcmV2StateRebased({ ...t.core.domain, commit: (session, input) => {
        writes++; return t.core.domain.commit(session, input)
    } }, SESSION, { base: t.view.revision - 1, author: { kind: "preparation" }, state: t.state, ownsReset,
        rebase: ({ state, resetOwed }) => { rebases++; assert.equal(resetOwed, true)
            assert.equal(state.compactionProcessedSeq, handed.boundary.seq); return { ...state, checkpointEpoch: 9 } } })
    assert.equal(result.status, ownsReset ? "committed" : "unchanged")
    assert.equal(writes, ownsReset ? 2 : 1); assert.equal(rebases, ownsReset ? 1 : 0)
    const saved = decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state)
    assert.equal(saved.checkpointEpoch, ownsReset ? 9 : 4)
})

test("K-8 rebased writer nullable recomputation declines without another write", async () => {
    const t = await rebasedFixture()
    let writes = 0, rebases = 0
    const result = await commitIcmV2StateRebased({ ...t.core.domain, commit: (session, input) => {
        writes++; return t.core.domain.commit(session, input)
    } }, SESSION, { base: t.view.revision - 1, author: { kind: "preparation" }, state: t.state,
        rebase: () => { rebases++; return null } })
    assert.deepEqual(result, { status: "unchanged", revision: t.view.revision, rebased: true })
    assert.equal(writes, 1); assert.equal(rebases, 1)
})

test("K-8 rebased writer second real stale refusal is final and preserves the competing writer", async () => {
    const t = await rebasedFixture()
    let writes = 0, reads = 0, rebases = 0
    const result = await commitIcmV2StateRebased({ ...t.core.domain,
        commit: (session, input) => { writes++; return t.core.domain.commit(session, input) },
        view: (...args) => { reads++; return t.core.domain.view(...args) },
    }, SESSION, { base: t.view.revision - 1, author: { kind: "preparation" }, state: t.state,
        rebase: async ({ state, view }) => { rebases++
            const competing = await commitIcmV2State(t.core.domain, SESSION, { base: view.revision,
                author: { kind: "preparation" }, state: { ...state, checkpointEpoch: 99 } })
            assert.ok(competing.ok)
            return { ...state, checkpointEpoch: 6 }
        } })
    assert.equal(result.status, "rejected"); assert.equal(result.rebased, true)
    assert.equal(writes, 2); assert.equal(reads, 1); assert.equal(rebases, 1)
    assert.equal(decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state).checkpointEpoch, 99)
})
