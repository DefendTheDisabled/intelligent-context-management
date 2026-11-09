/** C9 lifetime contrasts on the actual owner/lifecycle and C0 fake Core. The
 * record reader is a no-op: these tests concern K-8 intent, not graph recovery.
 * Gates delay replies, never invent Core acceptance or cancel a dispatched RPC. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { facts, fixtureRows, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import { Activation } from "../lib/host/v2/activation"
import { ensureAccountingFacts } from "../lib/host/v2/accounting-facts"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import { createIcmV2State, decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { harness as serviceHarness, restoreLifetime } from "./host-v2-services-fixture"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { beginIcmApplication, icmApplication, IcmV2ReadinessDeclined } from "../lib/host/v2/state-commit"

function gate() {
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const waiting = new Promise<void>((resolve) => { release = resolve })
    return { enter, release, entered, waiting }
}

async function fixture() {
    const core = createFake(sessionRows((row) => row.seq <= 7), { sessionID: SESSION })
    const activation = new Activation()
    const logs: string[] = []
    const logger = { forSession: () => logger,
        debug: (message: string) => logs.push(message), warn: (message: string) => logs.push(message),
        error: (message: string) => logs.push(message) } as unknown as Logger
    const context: ContextDomain = core.domain
    const owner = createIcmV2Owner({ context }, {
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
    const durable = async () => decodeIcmV2State((await core.domain.view(SESSION, { presented: false })).state)
    /** The successor lifetime after Core hands the session over and returns it; Core emits no event for either.
     * Observed: the host set A aside between the two, as a refused write or a preparation would have.
     * Unobserved: nothing told the host, so A stays a current-looking map entry. A's accounting is then
     * seeded through the real first-load path, which is what lets the next preparation's W-1 refresh see
     * the advanced enrolledSeq and replace A by identity. */
    const successor = async (unobserved = false) => {
        if (unobserved) {
            const head = await core.domain.view(SESSION, { presented: false })
            await ensureAccountingFacts(core.domain, entry, facts(head.revision), () => {}, () => true)
            assert.ok(entry.accounting, "A carries real accounting facts for the refresh to compare")
        }
        const handed = await core.drive.handover({}, facts())
        assert.ok(handed, "Core handed the session over")
        assert.equal(core.drive.status().mode, "native")
        if (unobserved) assert.equal(owner.sessions.get(SESSION), entry, "nothing has told the host about the handover")
        else {
            owner.setAside(SESSION, ICM_NOT_MANAGING)
            assert.equal(entry.policy, null, "the observed handover set the old lifetime aside")
        }
        assert.equal(await core.drive.returned(), true)
        assert.equal(core.drive.status().mode, "managed")
        const view = await core.domain.view(SESSION, { presented: false })
        const state = { ...createIcmV2State(), writerSessionID: SESSION,
            // This successor K-8 already acknowledged the return boundary, so restoring it owes no
            // reset and its control record survives as the discriminating value.
            compactionProcessedSeq: handed.boundary.seq,
            initManagementUsedThisEpoch: true,
            initControlRecord: { messageID: "msg_tools", seq: 3, source: "tool" as const,
                callID: "c1", epoch: 0, used: false } }
        assert.equal((await core.domain.commit(SESSION, { base: view.revision,
            author: { kind: "operator" }, records: [], state: encodeIcmV2State(state) })).ok, true)
        await owner.registration.hooks.preRender(facts((await core.domain.view(SESSION, { presented: false })).revision))
        const next = owner.sessions.get(SESSION)!
        assert.notEqual(next, entry)
        assert.ok(next.policy)
        assert.equal(entry.policy, null, "the old lifetime is gone by set-aside or the W-1 replacement, never a delivered flag")
        assert.equal(next.ownerState.checkpointEpoch, 0)
        assert.deepEqual(next.ownerState.initControlRecord, state.initControlRecord,
            "the successor control has an actual surviving native call at epoch zero")
        return next
    }
    /** Returns the policy object the captured intent lives on; a set-aside entry no longer references it. */
    const change = () => {
        const policy = entry.policy!
        policy.checkpointEpoch = 1
        policy.persistPending = true
        policy.persistPendingReason = "checkpoint-fire"
        return policy
    }
    const close = async () => { activation.close(); await registration.dispose(); await activation.dispose() }
    return { core, context, owner, entry, authority, activation, logger, logs, durable, successor, change, close }
}

test("F1 C9: a successor head cannot revive intent captured before handover", async () => {
    const h = await fixture(), g = gate()
    let commits = 0
    const context: ContextDomain = { ...h.context,
        view: async (...args) => { g.enter(); await g.waiting; return h.context.view(...args) },
        commit: async (...args) => { commits++; return h.context.commit(...args) },
    }
    const policy = h.change()
    const before = h.entry.ownerState, revision = h.entry.latestViewRevision
    const work = createPolicyEventWriter(context, h.logger, h.authority)(SESSION, h.entry)
    try {
        await g.entered
        const next = await h.successor()
        g.release()
        const out = await work
        const stored = await h.durable()
        assert.deepEqual({ epoch: stored.checkpointEpoch, control: stored.initControlRecord },
            { epoch: 0, control: next.ownerState.initControlRecord },
            "revoked C9 intent must neither advance the successor epoch nor erase its control")
        assert.equal(commits, 0, "no old CAS may be dispatched from the successor's fresh head")
        assert.equal(out, false)
        assert.equal(h.entry.ownerState, before)
        assert.equal(h.entry.latestViewRevision, revision)
        assert.equal(policy.persistPending, true, "the revoked intent keeps its dirtiness on its own policy object")
        assert.ok(!h.logs.includes("Commit accepted"))
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 C9: lost first CAS cannot rebase revoked intent onto the successor", async () => {
    const h = await fixture(), g = gate()
    let commits = 0
    const context: ContextDomain = { ...h.context, commit: async (...args) => {
        commits++
        if (commits === 1) { g.enter(); await g.waiting }
        return h.context.commit(...args)
    } }
    h.change()
    const before = h.entry.ownerState
    const work = createPolicyEventWriter(context, h.logger, h.authority)(SESSION, h.entry)
    try {
        await g.entered
        const next = await h.successor()
        g.release()
        const out = await work
        const stored = await h.durable()
        assert.deepEqual({ epoch: stored.checkpointEpoch, control: stored.initControlRecord },
            { epoch: 0, control: next.ownerState.initControlRecord })
        assert.equal(commits, 1, "the first RPC was dispatched before revocation; no second CAS is authorized")
        assert.equal(out, false)
        assert.equal(h.entry.ownerState, before)
        assert.ok(!h.logs.includes("Commit accepted"))
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 C9: an accepted old write with a late reply publishes no revoked local receipt", async () => {
    const h = await fixture(), g = gate()
    let commits = 0
    const context: ContextDomain = { ...h.context, commit: async (...args) => {
        commits++
        const result = await h.context.commit(...args)
        assert.equal(result.ok, true)
        g.enter(); await g.waiting
        return result
    } }
    const policy = h.change()
    const before = h.entry.ownerState, revision = h.entry.latestViewRevision
    const work = createPolicyEventWriter(context, h.logger, h.authority)(SESSION, h.entry)
    try {
        await g.entered
        assert.equal((await h.durable()).checkpointEpoch, 1, "acceptance preceded the handover, so cannot be cancelled")
        const next = await h.successor()
        g.release()
        const out = await work
        assert.equal(h.entry.ownerState, before, "the revoked local owner state must not install that delayed receipt")
        assert.equal(h.entry.latestViewRevision, revision)
        assert.equal(policy.persistPending, true, "the revoked intent keeps its dirtiness on its own policy object")
        assert.deepEqual((await h.durable()).initControlRecord, next.ownerState.initControlRecord)
        assert.equal(commits, 1)
        assert.equal(out, false)
        assert.ok(!h.logs.includes("Commit accepted"))
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 C9: an unobserved handover and return still loses the live slot at the next preparation", async () => {
    const h = await fixture(), g = gate()
    const captured = h.entry.policy!
    let commits = 0
    const context: ContextDomain = { ...h.context,
        view: async (...args) => { g.enter(); await g.waiting; return h.context.view(...args) },
        commit: async (...args) => { commits++; return h.context.commit(...args) },
    }
    h.change()
    const work = createPolicyEventWriter(context, h.logger, h.authority)(SESSION, h.entry)
    try {
        await g.entered
        const next = await h.successor(true)
        assert.notEqual(h.owner.sessions.get(SESSION), h.entry)
        // Contract input, not a lifecycle producer: give A back the policy the refresh dropped, so the only
        // thing left to fence the old writer is map identity, not the set-aside policy.
        h.entry.policy = captured
        g.release()
        assert.equal(await work, false)
        assert.equal(commits, 0)
        assert.deepEqual((await h.durable()).initControlRecord, next.ownerState.initControlRecord)
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 C9: the same current entry still rebases once and preserves unrelated slots", async () => {
    const h = await fixture()
    let commits = 0
    const context: ContextDomain = { ...h.context, commit: async (...args) => {
        commits++
        if (commits === 1) {
            const view = await h.context.view(SESSION, { presented: false })
            const state = { ...decodeIcmV2State(view.state), stats: { manageTokenCounter: 31, totalManageTokens: 47 }, blockLabelHighWater: 12 }
            assert.equal((await h.context.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [], state: encodeIcmV2State(state) })).ok, true)
        }
        return h.context.commit(...args)
    } }
    try {
        h.change()
        assert.equal(await createPolicyEventWriter(context, h.logger, h.authority)(SESSION, h.entry), true)
        assert.equal(commits, 2)
        assert.equal(h.owner.sessions.get(SESSION), h.entry)
        assert.equal(h.entry.ownerState.checkpointEpoch, 1)
        assert.deepEqual(h.entry.ownerState.stats, { manageTokenCounter: 31, totalManageTokens: 47 })
        assert.equal(h.entry.ownerState.blockLabelHighWater, 12)
        assert.equal(h.entry.policy!.persistPending, false)
    } finally { await h.close() }
})

test("F1 C9: the common writer checks lifetime again between rebase and retry CAS", async () => {
    const h = await fixture()
    let reads = 0, commits = 0, rebaseRead = false
    const context: ContextDomain = { ...h.context,
        view: async (...args) => {
            const view = await h.context.view(...args)
            if (++reads === 2) rebaseRead = true
            return view
        },
        commit: async (...args) => {
            if (++commits === 1) {
                const view = await h.context.view(SESSION, { presented: false })
                assert.equal((await h.context.commit(SESSION, { base: view.revision,
                    author: { kind: "operator" }, records: [] })).ok, true)
            }
            return h.context.commit(...args)
        },
    }
    const authority = { active: h.authority.active, getSlot: (id: typeof SESSION) => {
        // Observe the post-read rebase check, then close on the common writer's
        // actual await of that callback. No timer, fake CAS or new authority token.
        if (rebaseRead) { rebaseRead = false; queueMicrotask(() => h.activation.close()) }
        return h.authority.getSlot(id)
    } }
    try {
        h.change()
        assert.equal(await createPolicyEventWriter(context, h.logger, authority)(SESSION, h.entry), false)
        assert.equal(reads, 2)
        assert.equal(commits, 1, "the second attempt's existing write.check must stop dispatch")
        assert.equal((await h.durable()).checkpointEpoch, 0)
        assert.equal(h.entry.ownerState.checkpointEpoch, 0)
    } finally { await h.close() }
})

test("F1 C9: a replacement policy object is not the captured intent even on the same slot", async () => {
    // Narrow mutable-entry contract input, not a claimed hot lifecycle producer:
    // current production restore allocates a new entry. Use its actual rehydrator.
    const h = await fixture(), g = gate()
    let commits = 0
    const context: ContextDomain = { ...h.context,
        view: async (...args) => { g.enter(); await g.waiting; return h.context.view(...args) },
        commit: async (...args) => { commits++; return h.context.commit(...args) },
    }
    h.change()
    const captured = h.entry.policy!
    const work = createPolicyEventWriter(context, h.logger, h.authority)(SESSION, h.entry)
    try {
        await g.entered
        const replacement = restorePolicyHistory(h.entry.ownerState, SESSION)
        h.entry.policy = replacement
        assert.equal(h.owner.sessions.get(SESSION), h.entry)
        g.release()
        assert.equal(await work, false)
        assert.equal(commits, 0)
        assert.equal(replacement.checkpointEpoch, 0)
        assert.equal(captured.persistPending, true)
        assert.equal((await h.durable()).checkpointEpoch, 0)
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 C9: current entry authority does not replace pending-application readiness", async () => {
    const h = await fixture()
    h.change()
    const operation = beginIcmApplication(h.context, SESSION, h.entry)
    const writer = createPolicyEventWriter(h.context, h.logger, h.authority)
    try {
        await assert.rejects(writer(SESSION, h.entry), IcmV2ReadinessDeclined)
        assert.equal(icmApplication(h.entry), operation, "C9 neither replaces nor finishes the existing application token")
        assert.equal((await h.durable()).checkpointEpoch, 0)
        assert.equal(h.entry.ownerState.checkpointEpoch, 0)
        operation.finish()
        assert.equal(await writer(SESSION, h.entry), true, "the same intent writes normally after settlement")
    } finally { operation.finish(); await h.close() }
})

test("F1 C9: unchanged current rows do no IO but a closed activation grants no unchanged success", async () => {
    const h = await fixture()
    let reads = 0, commits = 0
    const context: ContextDomain = { ...h.context,
        view: async (...args) => { reads++; return h.context.view(...args) },
        commit: async (...args) => { commits++; return h.context.commit(...args) },
    }
    const writer = createPolicyEventWriter(context, h.logger, h.authority)
    try {
        assert.equal(await writer(SESSION, h.entry), true)
        h.activation.close() // actual first step of disposal; the owned map is still present
        assert.equal(h.owner.sessions.get(SESSION), h.entry)
        assert.equal(await writer(SESSION, h.entry), false)
        assert.equal(reads, 0)
        assert.equal(commits, 0)
    } finally { await h.close() }
})

test("F1 C9: a handed-over current-looking slot's event write is refused and publishes nothing locally", async () => {
    const h = await fixture()
    let reads = 0
    const refusals: string[][] = []
    const context: ContextDomain = { ...h.context,
        view: async (...args) => { reads++; return h.context.view(...args) },
        commit: async (...args) => {
            const result = await h.context.commit(...args)
            if (!result.ok) refusals.push(result.rejected.map((item) => item.code))
            return result
        },
    }
    const writer = createPolicyEventWriter(context, h.logger, h.authority)
    try {
        assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
        assert.equal(h.owner.sessions.get(SESSION), h.entry, "the host has not observed the handover")
        const state = h.entry.ownerState, revision = h.entry.latestViewRevision
        assert.equal(await writer(SESSION, h.entry, 1000), false, "the anchor event must reach Core and be refused")
        assert.equal(reads, 1)
        assert.deepEqual(refusals, [["handed-over"]])
        assert.ok(h.logs.includes("Commit rejected"))
        assert.ok(!h.logs.includes("Commit accepted"))
        assert.equal(h.entry.ownerState, state, "a refused write publishes no local receipt")
        assert.equal(h.entry.latestViewRevision, revision)
        // The old released-lifetime rule (an unchanged policy is no success because release erased K-8) has no
        // Part 2 analogue: Core keeps the owner state across a handover, so a policy with nothing to write
        // stays durable and needs no read. Current production behavior, pinned here and flagged to review.
        assert.equal(await writer(SESSION, h.entry), true)
        assert.equal(reads, 1)
    } finally { await h.close() }
})

test("F1 driver: a current stored-notice reply still publishes its receipt and system contribution", async () => {
    const sent: string[] = []
    const h = await serviceHarness((config) => {
        // A real capacity event at the fixture's actual 10K reading, not an
        // assumed first-row notice or a fabricated usage assignment.
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0.5, critical: 0 }
    }, { delivery: "refuse", synthetic: async (input) => {
        sent.push(input.metadata.stored_notice.key)
        return { id: "msg_current_notice", kind: "stored" }
    } })
    try {
        await h.prepare()
        const event = h.event("f1_current")
        const system = [...event.system]
        await h.driver.context(event)
        assert.equal(sent.length, 1, "the actual notice composer produced a stored notice")
        assert.equal(h.driver.receipts(SESSION)[0]?.id, "msg_current_notice")
        assert.equal(event.system.length, system.length + 1)
        system.forEach((part, index) => assert.equal(event.system[index], part))
        assert.equal(event.tail!.length, 0)
        assert.ok(h.logs.includes("ICM notice stored"))
    } finally { await h.close() }
})

test("F1 driver: a notice await spanning handover and return fences remaining old contributions", async () => {
    const g = gate(), sent: string[] = []
    const h = await serviceHarness((config) => {
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0.5, critical: 0 }
    }, { delivery: "refuse", synthetic: async (input) => {
        sent.push(input.metadata.stored_notice.key)
        g.enter(); await g.waiting
        return { id: "msg_revoked_notice", kind: "stored" }
    } })
    await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!, state = entry.policy!
    const event = h.event("f1_revoked")
    const system = [...event.system]
    const work = h.driver.context(event)
    try {
        await Promise.race([g.entered, work.then(() => { throw new Error("the notice producer never dispatched") })])
        const keys = structuredClone(state.noticeDelivery.successfulKeys)
        assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
        h.owner.setAside(SESSION, ICM_NOT_MANAGING)
        assert.equal(entry.policy, null, "the real set-aside invalidated the old entry")
        assert.equal(await h.core.drive.returned(), true)
        await h.prepare()
        const next = h.owner.sessions.get(SESSION)!
        assert.notEqual(next, entry)
        assert.ok(next.policy)
        const revision = (await h.context.view(SESSION, { presented: false })).revision
        g.release()
        await work
        assert.deepEqual(event.system, system, "a revoked callback cannot append the old system contribution")
        assert.equal(event.tail!.length, 0)
        assert.equal(sent.length, 1, "the dispatched RPC is not cancelled or retried")
        assert.deepEqual(state.noticeDelivery.successfulKeys, keys, "the late reply cannot run old shown closures")
        assert.ok(!h.logs.includes("ICM notice stored"), "no old local notice receipt is published")
        assert.deepEqual(h.driver.receipts(SESSION), [], "the successor inherits no old receipt")
        assert.equal((await h.context.view(SESSION, { presented: false })).revision, revision,
            "remaining old persistence is fenced, not rebased onto the successor")
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 driver: lifecycle restore fences a notice await even while the old policy remains nonnull", async () => {
    const g = gate(), sent: string[] = []
    const h = await serviceHarness((config) => {
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0.5, critical: 0 }
    }, { delivery: "refuse", synthetic: async (input) => {
        sent.push(input.metadata.stored_notice.key)
        g.enter(); await g.waiting
        return { id: "msg_superseded_slot_notice", kind: "stored" }
    } })
    await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!, state = entry.policy!
    const event = h.event("f1_restored_slot"), system = [...event.system]
    const work = h.driver.context(event)
    try {
        await Promise.race([g.entered, work.then(() => { throw new Error("the notice producer never dispatched") })])
        const keys = structuredClone(state.noticeDelivery.successfulKeys)
        const next = await restoreLifetime(h)
        assert.equal(entry.policy, state, "only the current map slot changed, not the captured policy")
        const revision = (await h.context.view(SESSION, { presented: false })).revision
        g.release(); await work
        assert.deepEqual(event.system, system)
        assert.equal(event.tail!.length, 0)
        assert.equal(sent.length, 1)
        assert.deepEqual(state.noticeDelivery.successfulKeys, keys)
        assert.ok(!h.logs.includes("ICM notice stored"))
        assert.deepEqual(h.driver.receipts(SESSION), [])
        assert.equal(h.owner.sessions.get(SESSION), next)
        assert.equal((await h.context.view(SESSION, { presented: false })).revision, revision)
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})

test("F1 driver: a different policy on the same entry cannot adopt the awaited notice", async () => {
    // The matching narrow mutable-entry contract control; not a new phase policy
    // or a claim that normal warm reconciliation replaces its policy object.
    const g = gate()
    const h = await serviceHarness((config) => {
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0.5, critical: 0 }
    }, { delivery: "refuse", synthetic: async () => {
        g.enter(); await g.waiting
        return { id: "msg_superseded_policy_notice", kind: "stored" }
    } })
    await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!, captured = entry.policy!
    const event = h.event("f1_policy"), system = [...event.system]
    const work = h.driver.context(event)
    try {
        await Promise.race([g.entered, work.then(() => { throw new Error("the notice producer never dispatched") })])
        const keys = structuredClone(captured.noticeDelivery.successfulKeys)
        entry.policy = restorePolicyHistory(entry.ownerState, SESSION)
        assert.equal(h.owner.sessions.get(SESSION), entry)
        g.release()
        await work
        assert.deepEqual(event.system, system)
        assert.deepEqual(captured.noticeDelivery.successfulKeys, keys)
        assert.deepEqual(h.driver.receipts(SESSION), [])
        assert.ok(!h.logs.includes("ICM notice stored"))
    } finally { g.release(); await work.catch(() => {}); await h.close() }
})
