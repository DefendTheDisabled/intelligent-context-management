import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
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
    type IcmV2StateAuthor,
    type IcmV2StateCommitInput,
} from "../lib/host/v2/state-commit"
import {
    createIcmV2State,
    decodeIcmV2State,
    ICM_STATE_SCHEMA,
    ICM_STATE_VERSION,
} from "../lib/host/v2/state"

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
        fixtureRows().filter((row) => row.seq <= 25),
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
