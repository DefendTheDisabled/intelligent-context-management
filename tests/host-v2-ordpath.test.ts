/** Ordinary-path cost lane (O2): the policy-event writer commits from the K-8 it last read or committed,
 * at that revision, instead of reading Core's full metadata view for every event. The reference in each
 * contrast is the full-read path itself: a writer created per event holds no basis, so it reads first,
 * exactly as the writer did before O2. Real owner/lifecycle and the C0 fake Core throughout. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { facts, fixtureRows, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import { Activation } from "../lib/host/v2/activation"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { beginIcmApplication, IcmV2ReadinessDeclined } from "../lib/host/v2/state-commit"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover"
import { commitLabelTemplate, labelTemplateHash, labelTemplateIncluded } from "../lib/host/v2/labels"
import { observeAccountingTemplate, type AccountingFacts } from "../lib/host/v2/accounting-facts"

async function fixture() {
    const core = createFake(sessionRows((row) => row.seq <= 7), { sessionID: SESSION })
    const activation = new Activation()
    const logs: string[] = []
    const logger = { forSession: () => logger,
        debug: (message: string) => logs.push(message), warn: (message: string) => logs.push(message),
        error: (message: string) => logs.push(message) } as unknown as Logger
    const owner = createIcmV2Owner({ context: core.domain }, {
        config: deepCloneConfig(defaultConfig), enrollmentReady: () => !activation.closed,
        isSubagent: async () => false,
        reader: { restore: async () => {}, operationsSurvive: async (_id, ops) => ops.map(() => true) },
        hooks: { preRender: async () => {}, project: async () => ({ figure: 0, overTrigger: false }),
            floor: async () => ({}), prepared: async () => {} },
        invalidatePlaceholders: () => {}, queueDropped: () => {}, log: () => {},
    })
    const registration = await owner.register()
    assert.equal(await core.drive.enroll(facts()), true)
    await owner.registration.hooks.preRender(facts())
    const entry = owner.sessions.get(SESSION)!
    const authority = { getSlot: (id: typeof SESSION) => owner.sessions.get(id), active: () => !activation.closed }
    const io = { reads: 0, commits: 0, refused: [] as string[][] }
    let afterRead: (() => void) | undefined
    const context: ContextDomain = { ...core.domain,
        view: async (...args) => { io.reads++; const view = await core.domain.view(...args); afterRead?.(); return view },
        commit: async (...args) => {
            io.commits++
            const result = await core.domain.commit(...args)
            if (!result.ok) io.refused.push(result.rejected.map((item) => item.code))
            return result
        },
    }
    const head = () => core.domain.view(SESSION, { presented: false })
    const durable = async () => decodeIcmV2State((await head()).state)
    const close = async () => { activation.close(); await registration.dispose(); await activation.dispose() }
    return { core, owner, entry, authority, activation, logger, logs, context, io, head, durable, close,
        setAfterRead: (hook?: () => void) => { afterRead = hook } }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

/** A writer's observable outcome: its answer, Core's K-8 and revision, and what it installed locally. */
const outcome = async (h: Fixture, out: boolean) => {
    const view = await h.head()
    return { out, revision: view.revision, durable: decodeIcmV2State(view.state),
        local: h.entry.ownerState, localRevision: h.entry.latestViewRevision,
        pending: h.entry.policy!.persistPending, epoch: h.entry.policy!.checkpointEpoch,
        cycles: h.entry.policy!.contextAwareness.managementCycleCount }
}
/** Another writer's state-only commit, unobserved by the entry: its slots must survive. */
const foreignCommit = async (h: Fixture, patch: Record<string, unknown>) => {
    const view = await h.head()
    const result = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [],
        state: encodeIcmV2State({ ...decodeIcmV2State(view.state), ...patch } as any) })
    assert.equal(result.ok, true)
    return result.ok ? result.revision : -1
}

test("O2 differential: every event writes what the full-read path writes, and only a stale or unknown basis reads", async () => {
    const [a, b] = [await fixture(), await fixture()]
    const warm = createPolicyEventWriter(a.context, a.logger, a.authority)
    const event = async (change: (h: Fixture) => void, anchor?: number | null) => {
        for (const h of [a, b]) {
            change(h)
            h.entry.policy!.persistPending = true
            h.entry.policy!.persistPendingReason = "checkpoint-fire"
        }
        const reads = a.io.reads, refused = a.io.refused.length
        const outA = await warm(SESSION, a.entry, anchor)
        // The reference: a writer with no basis, i.e. the full read before every CAS.
        const outB = await createPolicyEventWriter(b.context, b.logger, b.authority)(SESSION, b.entry, anchor)
        assert.deepEqual(await outcome(a, outA), await outcome(b, outB), "same answer, K-8, revision and local install")
        return { reads: a.io.reads - reads, refused: a.io.refused.slice(refused) }
    }
    const steps: { name: string; reads: number; refused: string[][] }[] = []
    const run = async (name: string, change: (h: Fixture) => void, anchor?: number | null) =>
        steps.push({ name, ...(await event(change, anchor)) })
    try {
        await run("first event: no basis yet", (h) => { h.entry.policy!.checkpointEpoch = 1 })
        await run("steady event", (h) => { h.entry.policy!.checkpointEpoch = 2 }, 1234)
        await run("steady counter event", (h) => { h.entry.policy!.contextAwareness.managementCycleCount = 1 })
        for (const h of [a, b]) await foreignCommit(h, { stats: { manageTokenCounter: 31, totalManageTokens: 47 }, blockLabelHighWater: 12 })
        await run("after another writer's unobserved commit", (h) => { h.entry.policy!.checkpointEpoch = 3 }, 2000)
        assert.deepEqual({ stats: (await a.durable()).stats, high: (await a.durable()).blockLabelHighWater },
            { stats: { manageTokenCounter: 31, totalManageTokens: 47 }, high: 12 }, "the concurrent writer's slots survive")
        for (const h of [a, b]) assert.equal((await h.core.domain.commit(SESSION, { base: (await h.head()).revision,
            author: { kind: "operator" }, records: [] })).ok, true)
        await run("after a revision advance that carries no K-8", (h) => { h.entry.policy!.contextAwareness.managementCycleCount = 2 })
        for (const h of [a, b]) {
            assert.equal((await h.core.domain.commit(SESSION, { base: (await h.head()).revision, author: { kind: "operator" }, records: [] })).ok, true)
            h.entry.latestViewRevision = (await h.head()).revision // another path observed the newer head
        }
        await run("after an observed newer revision", (h) => { h.entry.policy!.checkpointEpoch = 4 })
        for (const h of [a, b]) await foreignCommit(h, { writerSessionID: "ses_other", labelTemplateBase: 3, labelTemplateHash: "f00d",
            capacityManagementOccurred: true, resetNoticeShown: true })
        await run("after a foreign writer's state", (h) => { h.entry.policy!.checkpointEpoch = 5 })
        await run("binding event", (h) => {
            h.entry.policy!.acceptedReadingBinding = { sessionId: SESSION, reading: { messageId: "msg_r1", timeCreated: 5 },
                identity: { providerId: "test", modelId: "model", apiModelId: "model" } } as any
            h.entry.policy!.ordinaryCounterEpoch = "api:test/model"
        })
        await run("steady event after the binding", (h) => { h.entry.policy!.contextAwareness.managementCycleCount = 0 })
    } finally { await a.close(); await b.close() }
    assert.deepEqual(steps.map(({ name, reads, refused }) => ({ name, reads, refused })), [
        { name: "first event: no basis yet", reads: 1, refused: [] },
        { name: "steady event", reads: 0, refused: [] },
        { name: "steady counter event", reads: 0, refused: [] },
        { name: "after another writer's unobserved commit", reads: 1, refused: [["stale-base"]] },
        { name: "after a revision advance that carries no K-8", reads: 1, refused: [["stale-base"]] },
        { name: "after an observed newer revision", reads: 1, refused: [] },
        { name: "after a foreign writer's state", reads: 1, refused: [["stale-base"]] },
        { name: "binding event", reads: 0, refused: [] },
        { name: "steady event after the binding", reads: 0, refused: [] },
    ], "a basis is used only at the revision it was read or committed at")
})

test("O2 differential: a basis read but never committed (a declined write) is reused exactly, foreign writer included", async () => {
    const [a, b] = [await fixture(), await fixture()]
    const warm = createPolicyEventWriter(a.context, a.logger, a.authority)
    const change = (h: Fixture, epoch: number) => {
        h.entry.policy!.checkpointEpoch = epoch
        h.entry.policy!.persistPending = true
    }
    try {
        for (const h of [a, b]) await foreignCommit(h, { writerSessionID: "ses_other", labelTemplateBase: 3, labelTemplateHash: "f00d" })
        // An application begins between the read and the first CAS: the write is declined after the read.
        change(a, 1)
        let operation: ReturnType<typeof beginIcmApplication> | undefined
        a.setAfterRead(() => { operation ??= beginIcmApplication(a.context, SESSION, a.entry) })
        await assert.rejects(warm(SESSION, a.entry), IcmV2ReadinessDeclined)
        a.setAfterRead()
        operation!.finish()
        const reads = a.io.reads, commits = a.io.commits
        change(b, 1)
        const outA = await warm(SESSION, a.entry)
        const outB = await createPolicyEventWriter(b.context, b.logger, b.authority)(SESSION, b.entry)
        assert.deepEqual({ reads: a.io.reads - reads, commits: a.io.commits - commits }, { reads: 0, commits: 1 },
            "the read's own revision is still Core's head, so its pair is used")
        assert.deepEqual(await outcome(a, outA), await outcome(b, outB), "the foreign-writer composition is the full read's")
    } finally { await a.close(); await b.close() }
})

test("O2: a held basis never bypasses readiness; the same intent writes from it once the application settles", async () => {
    const h = await fixture()
    const writer = createPolicyEventWriter(h.context, h.logger, h.authority)
    try {
        h.entry.policy!.checkpointEpoch = 1
        assert.equal(await writer(SESSION, h.entry), true)
        h.entry.policy!.checkpointEpoch = 2
        const operation = beginIcmApplication(h.context, SESSION, h.entry)
        const commits = h.io.commits, reads = h.io.reads
        await assert.rejects(writer(SESSION, h.entry), IcmV2ReadinessDeclined)
        assert.equal(h.io.commits, commits, "no CAS is dispatched behind ICM's own pending application")
        operation.finish()
        assert.equal(await writer(SESSION, h.entry), true)
        assert.deepEqual({ reads: h.io.reads - reads, epoch: (await h.durable()).checkpointEpoch }, { reads: 0, epoch: 2 })
    } finally { await h.close() }
})

test("O2: an accepted optimistic write whose reply outlives the entry publishes nothing locally", async () => {
    const h = await fixture()
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((done) => { release = done }), inside = new Promise<void>((done) => { entered = done })
    let gated = false
    const context: ContextDomain = { ...h.context, commit: async (...args) => {
        const result = await h.context.commit(...args)
        if (gated) { entered(); await gate }
        return result
    } }
    const gatedWriter = createPolicyEventWriter(context, h.logger, h.authority)
    try {
        h.entry.policy!.checkpointEpoch = 1
        assert.equal(await gatedWriter(SESSION, h.entry), true, "warms the gated writer's basis")
        h.entry.policy!.checkpointEpoch = 2
        h.entry.policy!.persistPending = true
        const before = h.entry.ownerState, revision = h.entry.latestViewRevision, reads = h.io.reads
        gated = true
        const work = gatedWriter(SESSION, h.entry)
        await inside
        assert.equal(h.io.reads, reads, "the optimistic CAS was dispatched without a read")
        assert.equal((await h.durable()).checkpointEpoch, 2, "Core accepted before the entry was set aside")
        h.owner.setAside(SESSION, ICM_NOT_MANAGING)
        release()
        assert.equal(await work, false)
        assert.equal(h.entry.ownerState, before, "the revoked entry installs no receipt")
        assert.equal(h.entry.latestViewRevision, revision)
    } finally { release(); await h.close() }
})

/** R-70 at the policy-event writer: the label slots accounting reads raw (accounting-facts.ts
 * observeAccountingTemplate, consumed by labelTemplateIncluded at accounting.ts) as the head's view gives them. */
const labelCredit = async (h: Fixture, readingRevision?: number) => {
    const view = await h.head()
    const facts = {} as AccountingFacts
    observeAccountingTemplate(facts, view.template, view.revision, view.state)
    const reading = readingRevision ?? view.revision
    return { view, slots: facts.labelState!, credit: labelTemplateIncluded(SESSION, facts.labelState!, view.template, reading, facts.template),
        slotCredit: labelTemplateIncluded(SESSION, facts.labelState!, view.template, reading) }
}

test("R-70: a foreign writer's template slots credit no labels after this session's write; its own template commit restores credit", async () => {
    const h = await fixture()
    const writer = createPolicyEventWriter(h.context, h.logger, h.authority)
    const labels = h.owner.registration.labels!
    try {
        assert.equal(labelTemplateHash((await h.head()).template), labelTemplateHash(labels), "Core holds this owner's template")
        // The crediting direction: the foreign slots name THIS template, at a revision below every later reading.
        await foreignCommit(h, { writerSessionID: "ses_other", labelTemplateBase: 3, labelTemplateHash: labelTemplateHash(labels) })
        h.entry.policy!.checkpointEpoch = 1
        h.entry.policy!.persistPending = true
        assert.equal(await writer(SESSION, h.entry), true)
        const after = await labelCredit(h)
        assert.deepEqual(after.slots, { writerSessionID: SESSION, labelTemplateBase: null, labelTemplateHash: null },
            "the stamp carries the foreign template fact forward as unknown, as the load does")
        assert.deepEqual({ credit: after.credit, slotCredit: after.slotCredit }, { credit: false, slotCredit: false },
            "no label is counted as already included at the head's own reading")
        // This session's own template commit (the enrollment commit, owner.ts) writes exact slots.
        h.entry.labelEnrollmentPending = true
        const own = await commitLabelTemplate(h.context, SESSION, after.view, labels, h.entry)
        assert.equal(own?.ok, true)
        const committed = await labelCredit(h)
        assert.deepEqual(committed.slots, { writerSessionID: SESSION, labelTemplateBase: after.view.revision, labelTemplateHash: labelTemplateHash(labels) })
        assert.deepEqual({ credit: committed.credit, slotCredit: committed.slotCredit }, { credit: true, slotCredit: true },
            "a reading after its own CAS base is credited by the exact slots")
        // A later event (same writer now) keeps the exact slots.
        h.entry.policy!.checkpointEpoch = 2
        h.entry.policy!.persistPending = true
        assert.equal(await writer(SESSION, h.entry), true)
        assert.deepEqual((await labelCredit(h)).slots, committed.slots)
    } finally { await h.close() }
})