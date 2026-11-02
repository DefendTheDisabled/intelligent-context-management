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
import type { WithParts } from "../lib/state/types.js"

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

/** The host copies messages/parts with new IDs and unchanged times/usage. */
function forkCopy(raw: readonly WithParts[], sid: string) {
    const messages = structuredClone(raw) as WithParts[]
    const messageIDMap = Object.fromEntries(raw.map((m) => [m.info.id, `child-${m.info.id}`]))
    const partIDMap: Record<string, string> = {}
    for (const message of messages) {
        message.info.id = messageIDMap[message.info.id]
        message.info.sessionID = sid
        const info = message.info as any
        if (messageIDMap[info.parentID]) info.parentID = messageIDMap[info.parentID]
        for (const part of message.parts as any[]) {
            partIDMap[part.id] = `child-${part.id}`
            part.id = partIDMap[part.id]
        }
    }
    return { messages, messageIDMap, partIDMap, copiedCallIDs: [] as string[] }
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

describe("CP-ctx-065 fork keeps the source arithmetic revision", () => {
    // R47 removed this live v1 custody producer. Keep its legacy HOLD/carry
    // obligations explicit rather than pretending Native R76 copies bound readings.
    // Resolve it only in these four cases so the independent real epoch/restore
    // kernel tests run. This is not a fallback, skip or historical runtime loader:
    // these cases still fail until their owning legacy-conversion disposition exists.
    for (const kind of KINDS) {
        for (const revision of REVISIONS) {
            it(`${kind} BODY / ${revision}: an active HOLD and carry survive a full fork`, async () => {
                const { createSessionForkedHandler } = await import("../lib/fork.js")
                const f = await heldState(kind, revision)
                const targetSessionID = `${f.sid}-child`
                const copy = forkCopy(f.raw, targetSessionID)
                const client: any = {
                    session: {
                        messages: async ({ path }: any) => ({
                            data: path.id === targetSessionID ? copy.messages : f.raw,
                        }),
                    },
                }
                await createSessionForkedHandler(
                    client,
                    new Map([[f.sid, f.state]]),
                    f.logger,
                )({
                    sourceSessionID: f.sid,
                    targetSessionID,
                    messageIDMap: copy.messageIDMap,
                    partIDMap: copy.partIDMap,
                    copiedCallIDs: copy.copiedCallIDs,
                })
                const child = createSessionState(f.state.ordinaryCounters)
                child.sessionId = targetSessionID
                assert.ok(
                    await restoreFromPersistence(child, targetSessionID, f.logger, copy.messages),
                )
                assert.equal(child.persistedStateUnreadable, null)
                assert.equal(child.ordinaryCounterEpoch, f.epoch)
                assert.equal(child.acceptedReadingBinding?.reading.messageId, "child-a1")
                assert.equal(child.contextAwareness.postManagementBaseline?.active, true)
                assert.equal(child.contextAwareness.postManagementBaseline?.baselineCount, 90_017)
                assert.equal(
                    child.contextAwareness.postManagementBaseline?.anchorMessageId,
                    "child-a1",
                )
                assert.equal(
                    child.contextAwareness.postManagementBaseline?.overflowReasoningCarry,
                    321,
                )
                assert.equal(child.contextAwareness.overflowReasoningCarry, 321)
                assert.equal(
                    child.accumulationAnchor,
                    undefined,
                    "a fork inherits no accumulated-work evidence",
                )
            })
        }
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
