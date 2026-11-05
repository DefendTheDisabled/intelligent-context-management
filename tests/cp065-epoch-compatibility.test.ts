import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    assertValidOrdinaryEpochTotals,
    buildOrdinaryCounterEpoch,
    GUARDED_STRUCTURE_REVISION,
    hasLegacyOrdinaryArithmetic,
    LEGACY_BODY_PROFILE_ID,
    LEGACY_STRUCTURE_REVISION,
    ORDINARY_EPOCH_PREFIX,
    parseOrdinaryCounterEpoch,
} from "../lib/state/ordinary-counter-epoch.js"
import {
    activeOrdinaryCounter,
    epochBodyDescriptor,
    resolveEpochBodyCounter,
} from "../lib/state/ordinary-accounting.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import {
    type CurrentSessionMetadata,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { harness, model, type ServicesFixture } from "./host-v2-services-fixture"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { admitIcmV2Reading } from "../lib/host/v2/loaded-state"
import { encodeIcmV2State, decodeIcmV2State } from "../lib/host/v2/state"
import {
    A,
    B,
    accept,
    asEnrolled,
    assistantMessage,
    liveState,
    makeLogger,
    newSessionId,
    observe,
    relationOf,
    userMessage,
} from "./cp068-fixture.js"

const KINDS = ["legacy", "modern"] as const
const REVISIONS = [LEGACY_STRUCTURE_REVISION, GUARDED_STRUCTURE_REVISION] as const
type Kind = (typeof KINDS)[number]

/** Historical v1 and current v3 populations share a BODY but never an amount identity. */
async function heldState(kind: Kind, revision: string) {
    const registry = kind === "modern" ? (await injectedModernRegistry()).registry : undefined
    const sid = newSessionId(`cp065-${kind}-${revision}`)
    const logger = makeLogger()
    const state = liveState(sid, registry)
    const raw = [userMessage(sid, "u1", 100), assistantMessage(sid, "a1", 150, { tokens: 100_003 })]
    await observe(state, "a1")
    accept(state, logger, raw)
    const counter = activeOrdinaryCounter(state)
    const epoch = buildOrdinaryCounterEpoch(A, counter, revision)!
    assert.ok(epoch)
    // This explicitly establishes the chosen historical fixture, not a product rekey/migration.
    state.ordinaryCounterEpoch = epoch
    state.stats = { counterEpoch: epoch, manageTokenCounter: 37, totalManageTokens: 83 }
    state.contextAwareness.overflowReasoningCarry = 321
    armPostManagementBaseline(state, raw, 90_017, 9)
    state.accumulationCounter = 41
    assert.equal(parseOrdinaryCounterEpoch(epoch)?.structureRevision, revision)
    assert.equal(
        epochBodyDescriptor(epoch)?.profileId === LEGACY_BODY_PROFILE_ID,
        kind === "legacy",
    )
    return { sid, logger, state, raw, epoch, counter }
}

/** Fresh native lifecycle/reader/accounting composition, not v1 fork custody. */
async function nativeEpochOwner(core: ReturnType<typeof createFake>, h: ServicesFixture) {
    let owner!: ReturnType<typeof createIcmV2Owner>
    const services = createIcmV2DriverServices({ context: core.domain, config: h.config, logger: h.logger,
        ordinaryCounters: h.ordinaryCounters, getSlot: (sid) => owner.sessions.get(sid), applied() {}, queueDropped() {} })
    owner = createIcmV2Owner({ context: core.domain }, { config: h.config, reader: services.reader,
        isSubagent: async () => false, enrollmentReady: () => true,
        hooks: { preRender: services.preRender, project: services.accounting.project,
            floor: services.floor.floor, prepared: services.accounting.prepared },
        invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped, log() {}, warn() {} })
    const registration = await owner.register()
    return { owner, services, close: async () => { await registration.dispose(); services.dispose() } }
}

describe("CP-ctx-065 epoch compatibility: BODY family is not the arithmetic era", () => {
    for (const kind of KINDS) {
        for (const revision of REVISIONS) {
            it(`${kind} BODY / ${revision}: only the historical legacy-v1 combination is untagged`, async () => {
                const f = await heldState(kind, revision)
                assert.equal(
                    hasLegacyOrdinaryArithmetic(f.epoch),
                    kind === "legacy" && revision === LEGACY_STRUCTURE_REVISION,
                )
                assert.deepEqual(epochBodyDescriptor(f.epoch), {
                    profileId: f.counter.profileId,
                    algorithmRevision: f.counter.algorithmRevision,
                    assetId: f.counter.assetId,
                })
                assert.equal(
                    resolveEpochBodyCounter(f.state, f.epoch)?.count("same body"),
                    f.counter.count("same body"),
                )
            })
        }
    }

    it("v3 legacy BODY saves/restores its tagged 37/83 without relabelling v1 amounts", async () => {
        const f = await heldState("legacy", GUARDED_STRUCTURE_REVISION)
        const snapshot = snapshotPersistedSessionState(f.state)
        const metadata = snapshot.session as CurrentSessionMetadata
        assert.equal(metadata.stats.manageTokenCounter, 0)
        assert.equal(metadata.stats.totalManageTokens, 0)
        assert.deepEqual(metadata.stats.epochTotals?.[f.epoch], {
            manageTokenCounter: 37,
            totalManageTokens: 83,
        })
        assert.doesNotThrow(
            () =>
                assertValidOrdinaryEpochTotals({
                    [f.epoch]: { manageTokenCounter: 0, totalManageTokens: 0 },
                }),
            "the known old-save zero pair is readable; this does not claim preservation through that save",
        )
        assert.equal(
            await savePersistedSessionState(f.sid, snapshot, f.logger, { raw: f.raw }),
            true,
        )
        const restored = createSessionState(f.state.ordinaryCounters)
        restored.sessionId = f.sid
        assert.ok(await restoreFromPersistence(restored, f.sid, f.logger, f.raw))
        assert.equal(restored.persistedStateUnreadable, null)
        assert.equal(restored.ordinaryCounterEpoch, f.epoch)
        assert.equal(restored.stats.manageTokenCounter, 37)
        assert.equal(restored.stats.totalManageTokens, 83)
    })

    it("v1 legacy tagged keys and malformed/fractional/negative pairs remain refused", async () => {
        const old = await heldState("legacy", LEGACY_STRUCTURE_REVISION)
        const current = await heldState("legacy", GUARDED_STRUCTURE_REVISION)
        assert.throws(
            () =>
                assertValidOrdinaryEpochTotals({
                    [old.epoch]: { manageTokenCounter: 37, totalManageTokens: 83 },
                }),
            /canonical modern epoch/,
        )
        assert.throws(
            () =>
                assertValidOrdinaryEpochTotals({
                    "not-an-epoch": { manageTokenCounter: 37, totalManageTokens: 83 },
                }),
            /canonical modern epoch/,
        )
        for (const bad of [
            null,
            [],
            { manageTokenCounter: 1 },
            { manageTokenCounter: -1, totalManageTokens: 83 },
            { manageTokenCounter: 37, totalManageTokens: -1 },
            { manageTokenCounter: 0.5, totalManageTokens: 83 },
            { manageTokenCounter: 37, totalManageTokens: 0.5 },
            { manageTokenCounter: Number.MAX_SAFE_INTEGER + 1, totalManageTokens: 83 },
        ]) {
            assert.throws(
                () => assertValidOrdinaryEpochTotals({ [current.epoch]: bad }),
                /nonnegative integer pair/,
            )
        }
    })

    it("canonical unknown-era statistics still parse, but unknown-era counting stays unavailable", async () => {
        const f = await heldState("legacy", GUARDED_STRUCTURE_REVISION)
        const members = JSON.parse(f.epoch.slice(ORDINARY_EPOCH_PREFIX.length))
        members[5] = "structure-unknown"
        const unknown = ORDINARY_EPOCH_PREFIX + JSON.stringify(members)
        assert.ok(parseOrdinaryCounterEpoch(unknown))
        assert.doesNotThrow(() =>
            assertValidOrdinaryEpochTotals({
                [unknown]: { manageTokenCounter: 37, totalManageTokens: 83 },
            }),
        )
        assert.equal(epochBodyDescriptor(unknown), null)
        assert.equal(resolveEpochBodyCounter(f.state, unknown), null)
        assert.equal(buildOrdinaryCounterEpoch(A, f.counter, "structure-unknown"), null)
    })
})

describe("CP-ctx-065 native fork: current epoch statistics, non-crediting copied usage", () => {
    // RETIRE_H: the old four kind × structure-revision cases exercised live v1
    // custody's BOUND HOLD/carry copy, not a current native obligation. CP074 §2.8
    // and R76 explicitly unbind copied readings. The two native cases below retain
    // the SAME current-epoch/statistics duty, not preservation of historic arithmetic.
    // M3 §2.15 recomputes readings and the sticky baseline, explicitly losing HOLD;
    // historical input conversion/reporting stays there. The pure historical epoch,
    // statistics, persistence and pre-binding HOLD kernels in this file remain.
    for (const kind of KINDS) {
        it(`${kind} BODY: actual fork and cold load retain tagged statistics without transferring live HOLD`, async () => {
            const boundary = kind === "modern" ? { providerID: "openai", id: "gpt-6.1-sol" } as typeof model : model
            const h = await harness(undefined, { model: boundary })
            try {
                await h.prepare()
                const parent = h.owner.sessions.get(SESSION)!, policy = parent.policy!
                const epoch = policy.ordinaryCounterEpoch!
                assert.equal(parseOrdinaryCounterEpoch(epoch)?.structureRevision, GUARDED_STRUCTURE_REVISION,
                    "the actual native counter establishes CURRENT arithmetic; no historical epoch is injected")
                assert.equal(epochBodyDescriptor(epoch)?.profileId === LEGACY_BODY_PROFILE_ID, kind === "legacy")
                const raw = await readPolicyView(h.core.domain, SESSION, parent, h.config, h.logger)
                // Explicit fixture preconditions: an already-active parent HOLD/carry
                // and tagged 37/83 history, not a claimed management/tally producer.
                policy.contextAwareness.overflowReasoningCarry = 321
                armPostManagementBaseline(policy, raw.rawMessages, 9_017, 9)
                assert.equal(policy.contextAwareness.postManagementBaseline?.active, true)
                assert.equal(policy.contextAwareness.postManagementBaseline?.overflowReasoningCarry, 321)
                const stats = { counterEpoch: epoch, manageTokenCounter: 37, totalManageTokens: 83 }
                const view = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
                const result = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [],
                    state: encodeIcmV2State({ ...parent.ownerState, writerSessionID: SESSION, stats }) })
                assert.equal(result.ok, true, JSON.stringify(result))
                const before = structuredClone(await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
                const sessionID = `ses_cp065_epoch_${kind}` as typeof SESSION
                const fork = h.core.drive.fork({ sessionID, eventID: `evt_${sessionID}`, through: h.reading.seq })
                const snapshot = structuredClone(fork.snapshot)
                assert.deepEqual(decodeIcmV2State(snapshot.state).stats, stats, "Core actually copied the tagged epoch/totals")
                for (const delivered of [true, false]) {
                    const core = createFake([], { sessionID, snapshot: structuredClone(snapshot) })
                    const child = await nativeEpochOwner(core, h)
                    try {
                        assert.equal(child.owner.sessions.size, 0, "fresh owner, reader and accounting stores for each path")
                        if (delivered) await core.drive.lifecycle(fork.event)
                        const copied = (await core.domain.readings(sessionID, {})).find((reading) => reading.seq === h.reading.seq)!
                        assert.ok(copied, "non-crediting is not a missing-reading result")
                        assert.equal(copied.revision, h.reading.revision, "the C0 fake retains the actual parent binding")
                        assert.equal(copied.attempt, 0)
                        const current = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
                        const unbound = admitIcmV2Reading(current, copied)!
                        assert.equal(unbound.revision, undefined, "R76: the parent clock cannot earn native removal credit")
                        assert.equal(unbound.attempt, undefined)
                        await core.drive.preRender({ ...facts(current.revision, sessionID), model: boundary,
                            apiModelID: boundary.id, reading: copied, capacity: { context: 1_000_000, input: 1_000_000,
                                output: 32000, auto: false, ceiling: 968000 } })
                        const restored = child.owner.sessions.get(sessionID)!.policy!
                        assert.equal(core.drive.status().status, "active", "the real accounting callback must complete")
                        assert.deepEqual(child.owner.sessions.get(sessionID)!.ownerState.stats, stats)
                        assert.equal(restored.ordinaryCounterEpoch, epoch, "the same native currency is re-derived, not inherited as a bound v1 reading")
                        assert.equal(parseOrdinaryCounterEpoch(restored.ordinaryCounterEpoch)?.structureRevision, GUARDED_STRUCTURE_REVISION)
                        assert.equal(epochBodyDescriptor(restored.ordinaryCounterEpoch)?.profileId === LEGACY_BODY_PROFILE_ID, kind === "legacy")
                        assert.deepEqual(restored.stats, stats, "37/83 stays attached to that exact current epoch")
                        assert.equal(restored.contextAwareness.postManagementBaseline, null, "K8 restores no live v1 HOLD")
                        assert.equal(restored.contextAwareness.lastTokenCount, 10_000, "usage re-derived from the copied Core reading, not the parent's 9,017 HOLD")
                        assert.equal(restored.contextAwareness.overflowReasoningCarry, 0, "the copied reading's fixture usage has no reasoning; no held 321 is imported")
                    } finally { await child.close() }
                }
                assert.deepEqual(await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }), before,
                    "child reconstruction cannot alter parent authority")
                assert.equal(policy.contextAwareness.postManagementBaseline?.active, true, "the parent's live HOLD stays its own")
            } finally { await h.close() }
        })
    }
})

describe("CP-ctx-065 pre-binding historical HOLD admission", () => {
    for (const sourceEpoch of ["absent", "explicit-v1"] as const) {
        it(`${sourceEpoch}: keep stale legacy HOLD as v1, then genuinely transition to v3 once`, async () => {
            const f = await heldState("legacy", LEGACY_STRUCTURE_REVISION)
            f.state.acceptedReadingBinding = null
            f.state.ordinaryReadingIdentity = null
            f.state.ordinaryRequestObservations.clear()
            if (sourceEpoch === "absent") f.state.ordinaryCounterEpoch = null
            const snapshot = snapshotPersistedSessionState(f.state)
            assert.equal(snapshot.session.acceptedReadingBinding, undefined)
            assert.equal(
                snapshot.session.ordinaryCounterEpoch,
                sourceEpoch === "absent" ? undefined : f.epoch,
            )
            assert.equal(
                await savePersistedSessionState(f.sid, snapshot, f.logger, { raw: f.raw }),
                true,
            )
            const restored = createSessionState(f.state.ordinaryCounters)
            restored.sessionId = f.sid
            assert.ok(await restoreFromPersistence(restored, f.sid, f.logger, f.raw))
            asEnrolled(restored)
            assert.equal(
                restored.ordinaryCounterEpoch,
                null,
                "no binding proves an epoch on restore",
            )
            assert.equal(restored.contextAwareness.lastTokenCount, 90_017)
            assert.equal(restored.contextAwareness.postManagementBaseline?.active, true)
            const observed = relationOf(restored, f.raw)!
            assert.equal(observed.preserveLegacyBaseline, true)
            assert.equal(
                parseOrdinaryCounterEpoch(observed.epoch)?.structureRevision,
                LEGACY_STRUCTURE_REVISION,
            )
            assert.equal(epochBodyDescriptor(observed.epoch)?.profileId, LEGACY_BODY_PROFILE_ID)
            accept(restored, f.logger, f.raw)
            assert.equal(
                restored.contextAwareness.lastTokenCount,
                90_017,
                "not the stale 100,003 raw reading",
            )
            assert.equal(restored.contextAwareness.postManagementBaseline?.active, true)
            assert.equal(
                parseOrdinaryCounterEpoch(restored.ordinaryCounterEpoch)?.structureRevision,
                LEGACY_STRUCTURE_REVISION,
            )
            restored.accumulationCounter = 41
            f.raw.push(
                userMessage(f.sid, "u2", 200),
                assistantMessage(f.sid, "a2", 250, { tokens: 95_023 }),
            )
            await observe(restored, "a2")
            const fresh = relationOf(restored, f.raw)!
            assert.equal(fresh.relation, "transition")
            assert.equal(fresh.preserveLegacyBaseline, false)
            assert.equal(
                parseOrdinaryCounterEpoch(fresh.epoch)?.structureRevision,
                GUARDED_STRUCTURE_REVISION,
            )
            accept(restored, f.logger, f.raw)
            assert.equal(restored.contextAwareness.postManagementBaseline?.active === true, false)
            assert.equal(restored.contextAwareness.lastTokenCount, 95_023)
            assert.equal(restored.accumulationCounter, 0, "the accepted old-epoch adoption cost")
            restored.accumulationCounter = 41
            accept(restored, f.logger, f.raw)
            assert.equal(
                restored.accumulationCounter,
                41,
                "the same v3 reading does not reset again",
            )
        })

        it(`${sourceEpoch}: an older reading with a confusable but different anchor model cannot preserve HOLD`, async () => {
            const f = await heldState("legacy", LEGACY_STRUCTURE_REVISION)
            f.state.acceptedReadingBinding = null
            f.state.ordinaryReadingIdentity = null
            f.state.ordinaryRequestObservations.clear()
            if (sourceEpoch === "absent") f.state.ordinaryCounterEpoch = null
            const snapshot = snapshotPersistedSessionState(f.state)
            assert.equal(
                await savePersistedSessionState(f.sid, snapshot, f.logger, { raw: f.raw }),
                true,
            )
            const restored = createSessionState(f.state.ordinaryCounters)
            restored.sessionId = f.sid
            assert.ok(await restoreFromPersistence(restored, f.sid, f.logger, f.raw))
            asEnrolled(restored)
            const mismatched = [
                userMessage(f.sid, "u-old", 50),
                assistantMessage(f.sid, "older", 100, { tokens: 100_003, model: B }),
                assistantMessage(f.sid, "a1", 150, { tokens: null }),
            ]
            assert.equal(relationOf(restored, mismatched)?.preserveLegacyBaseline, false)
            accept(restored, f.logger, mismatched)
            assert.equal(restored.contextAwareness.lastTokenCount, 100_003)
            assert.equal(restored.contextAwareness.postManagementBaseline?.active === true, false)
        })
    }
})
