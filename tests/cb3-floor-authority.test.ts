import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { bindCommitCandidate } from "../lib/state/bind.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    collectExactAncestryOmissions,
    CompressionGraphError,
    replayCompressionJournal,
} from "../lib/state/compress-journal.js"
import { computeOriginMigrationFingerprint } from "../lib/state/fingerprints.js"
import { restoreFromPersistence } from "../lib/state/state.js"
import {
    compileQueue,
    installStagedQueue,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    stageOperation,
    valueQueueApplication,
} from "../lib/state/staged-queue.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { runDurableMutation } from "../lib/state/mutation-lane.js"
import { saveSessionState } from "../lib/state/persistence.js"
import { composeCompressionJournal } from "../lib/state/compress-journal.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import type {
    AuthoredMutationKey,
    CommitBoundary,
    LegacyCompressRecord,
    ProviderReadingIdentity,
    SessionState,
    StagedOperationDraft,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"

const TEST_XDG = join(tmpdir(), `icm-cb3-floor-${process.pid}-${Date.now()}`)
// Persistence resolves XDG per call. Do not restore this value: a queued save may still be
// awaiting its physical write when a test hook runs, and restoring would hand it the live path.
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => rm(TEST_XDG, { recursive: true, force: true }))

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}
const COUNT = (text: string): number => Math.ceil(text.length / 4)
const NO_REGION_EVIDENCE = () => null

const config: any = {
    manageNotification: "detailed",
    manageNotificationType: "chat",
    protectedFilePatterns: [],
    protectedUserMessages: true,
    compactionAuto: false,
    contextAwareness: {
        enabled: true,
        hardFloor: { enabled: true, retentionPct: 0.5 },
        stepProtection: 0,
    },
    tools: {
        settings: { protectedTools: [] },
        distill: { permission: "allow", showDistillation: false },
        compress: { permission: "allow", showCompression: false, protectedTools: [] },
        prune: { permission: "allow" },
    },
    stepProtection: { enabled: false, steps: 0 },
    commands: { enabled: true, protectedTools: [] },
}

const noEvidence: any = {
    wasResetActive: false,
    phaseReason: null,
    preApplyThresholdPct: 0,
    managementPhaseThreshold: 0,
    applyPath: "explicit",
}

function key(suffix: string): AuthoredMutationKey {
    return {
        messageOrdinal: 3,
        messageCreatedAt: 400,
        messageId: "m3",
        partIndex: 0,
        partId: `prt_${suffix}`,
        callId: `call_${suffix}`,
    }
}

const messages = (): WithParts[] =>
    ["m0", "m1", "m2", "m3"].map(
        (id, index) =>
            ({
                info: { id, role: "assistant", time: { created: (index + 1) * 100 } },
                 parts: index === 3 ? ["a", "b"].map((suffix) => ({
                     id: `prt_${suffix}`, type: "tool", callID: `call_${suffix}`, tool: "execute-management",
                     state: { status: "completed", input: {}, output: "done", title: "execute", metadata: {}, time: { start: 1, end: 2 } },
                 })) : [],
            }) as unknown as WithParts,
    )

const currency = {
    ordinaryCounterId: "provider-usage",
    legacyCounterId: "legacy-test",
    ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
    reading: {
        messageId: "m1",
        stepFinishPartId: "sf1",
        timeCreated: 200,
    } as ProviderReadingIdentity,
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
}

function compressDraft(
    suffix: string,
    manageableMessageIds: string[],
    consumedBlockIds: number[] = [],
): StagedOperationDraft {
    return {
        tool: "compress",
        plannedDelta: 900,
        origins: new Map(),
        authoredKey: key(suffix),
        anchorMessageId: manageableMessageIds.at(-1) ?? "m2",
        expandedSummary: `SUMMARY ${suffix}`,
        consumedBlockIds,
        manageableToolIds: [],
        manageableMessageIds,
        preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        newSummaryTokens: 50,
        liveRemoved: 950,
    } as unknown as StagedOperationDraft
}

function bindAndInstallExact(
    state: SessionState,
    draft: StagedOperationDraft,
    commitBoundary: CommitBoundary,
): void {
    stageOperation(state, draft)
    const rawMessages = messages()
    const prepared = prepareStagedQueue(state, rawMessages, noopLogger)
    const compiled = compileQueue(rawMessages, new Map(), prepared.effectiveOps, currency)
    assert.equal(compiled.valid, true, "fixture must compile")
    assert.equal(compiled.empty, false)
    const bound = bindCommitCandidate({
        state,
        raw: buildRawMessageIndex(rawMessages),
        prepared,
        plan: (compiled as { plan: UnboundComposedQueuePlan }).plan,
        commitBoundary,
        reading: currency.reading,
        countSummaryTokens: COUNT,
        resolveRegionEvidence: NO_REGION_EVIDENCE,
    })
    installStagedQueue(state, prepared, bound)
}

function seedExactA(): SessionState {
    const state = createSessionState()
    bindAndInstallExact(
        state,
        compressDraft("a", ["m1"]),
        { kind: "tool-call", messageId: "m3", partId: "prt_a", callId: "call_a" },
    )
    return state
}

function prepareDegradedB(state: SessionState, consumedBlockIds = [1]) {
    stageOperation(state, compressDraft("b", ["m2"], consumedBlockIds))
    const prepared = prepareStagedQueue(state, messages(), noopLogger)
    return prepareDegradedCommitCandidate(state, prepared, null)
}

function replayWithExactAUndone(state: SessionState) {
    return replayCompressionJournal({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: state.outputAuthority.legacyCompressedMessageIds,
        raw: buildRawMessageIndex(messages()),
        commitSurvives: (commit) =>
            commit.kind !== "tool-call" || commit.partId !== "prt_a",
    })
}

describe("CP-ctx-051 §6.1.1 — nearest exact ancestry", () => {
    it("walks legacy links, stops at the nearest exact producer, and reports missing IDs", () => {
        const journal: any[] = [
            {
                kind: "exact-compress",
                createdBlockId: 1,
                omittedMessageIds: ["root"],
                consumedBlocks: [],
            },
            {
                kind: "exact-compress",
                createdBlockId: 2,
                omittedMessageIds: ["nearest", "root", "shared"],
                // If the walk continued past this exact record it would visit b1. Its complete
                // array already carries b1's authority, so stopping here is the tested rule.
                consumedBlocks: [{ blockId: 1 }],
            },
            {
                kind: "legacy-compress",
                createdBlockId: 3,
                consumedBlocks: [{ blockId: 2 }],
            },
            {
                kind: "legacy-compress",
                createdBlockId: 4,
                consumedBlocks: [{ blockId: 3 }, { blockId: 999 }],
            },
        ]

        assert.deepEqual(collectExactAncestryOmissions(journal as any, [4]), {
            ids: ["nearest", "root", "shared"],
            missingBlockIds: [999],
        })
        assert.deepEqual(
            collectExactAncestryOmissions(
                [
                    {
                        kind: "legacy-compress",
                        createdBlockId: 5,
                        consumedBlocks: [],
                    },
                ] as any,
                [5],
            ),
            { ids: [], missingBlockIds: [] },
            "a legacy predecessor contributes no record-local omission term of its own",
        )
    })
})

describe("CP-ctx-051 §6.1 — CB-3 durable floor candidate", () => {
    it("carries direct + exact-ancestry omissions through projection, live install, and restart", async () => {
        const live = seedExactA()
        assert.deepEqual(
            live.outputAuthority.legacyCompressedMessageIds,
            [],
            "CONTROL: the bound exact batch did not extend the legacy floor",
        )
        const prepared = prepareDegradedB(live)

        const projected = projectPostInstallState(
            live,
            prepared,
            null,
            1_700_000_000_000,
            noEvidence,
            config,
            messages(),
            valueQueueApplication(prepared, null),
        )
        assert.deepEqual(live.outputAuthority.legacyCompressedMessageIds, [], "projection leaves live floor untouched")
        assert.deepEqual(projected.outputAuthority.legacyCompressedMessageIds, ["m2", "m1"])

        installStagedQueue(live, prepared, null)
        assert.deepEqual(live.outputAuthority.legacyCompressedMessageIds, ["m2", "m1"])
        assert.deepEqual(
            composeCompressionJournal(live).map((record) => `${record.kind}:b${record.createdBlockId}`),
            ["exact-compress:b1", "legacy-compress:b2"],
        )
        assert.equal(
            composeCompressionJournal(live)[1].recordIntegrityFingerprint,
            composeCompressionJournal(projected)[1].recordIntegrityFingerprint,
            "projection and live install use byte-identical floor evidence",
        )

        const afterUndo = replayWithExactAUndone(live)
        assert.deepEqual([...afterUndo.activeBlocks.keys()], [2], "legacy B survives after exact A")
        assert.deepEqual(
            [...afterUndo.omittedMessageIds],
            ["m2", "m1"],
            "m1 cannot resurrect beside B when A stops surviving",
        )

        live.sessionId = "ses_cb3_ancestry_restart"
        assert.equal(await saveSessionState(live, noopLogger, messages()), true)
        const restored = createSessionState()
        restored.sessionId = live.sessionId
        assert.ok(await restoreFromPersistence(restored, live.sessionId, noopLogger, messages()))
        assert.deepEqual(restored.outputAuthority.legacyCompressedMessageIds, ["m2", "m1"])
        assert.deepEqual([...replayWithExactAUndone(restored).omittedMessageIds], ["m2", "m1"])
    })

    it("seals the degraded record against the post-union adopted floor", () => {
        const state = seedExactA()
        installStagedQueue(state, prepareDegradedB(state), null)
        const record = composeCompressionJournal(state).find(
            (entry): entry is LegacyCompressRecord =>
                entry.kind === "legacy-compress" && entry.createdBlockId === 2,
        )!
        assert.equal(record.originProof.kind, "legacy-migration")
        if (record.originProof.kind !== "legacy-migration") assert.fail("fixture grade")
        const originProof = record.originProof

        const fingerprintFor = (floor: string[]) =>
            computeOriginMigrationFingerprint({
                legacyBlockId: record.createdBlockId,
                anchorMessageId: record.anchorMessageId,
                storedSummary: record.storedSummary,
                legacyFloorEvidence: [...floor].sort(),
            })
        const validateAgainstAdoptedFloor = (fingerprint: string): void => {
            if (fingerprint !== fingerprintFor(state.outputAuthority.legacyCompressedMessageIds)) {
                throw new Error("legacy record was not sealed against the adopted floor")
            }
        }

        assert.doesNotThrow(() =>
            validateAgainstAdoptedFloor(originProof.originMigrationFingerprint),
        )
        assert.throws(
            () => validateAgainstAdoptedFloor(fingerprintFor([])),
            /not sealed against the adopted floor/,
            "the pre-union sealing order fails the adopted-floor validation",
        )
    })

    it("fails the commit before mutation when a consumed producer cannot be resolved", () => {
        const state = createSessionState()
        stageOperation(state, compressDraft("b", ["m2"], [99]))
        const before = {
            floor: [...state.outputAuthority.legacyCompressedMessageIds],
            summaries: structuredClone(state.compressSummaries),
            journal: structuredClone(state.outputAuthority.records),
        }

        assert.throws(
            () => {
                const prepared = prepareStagedQueue(state, messages(), noopLogger)
                prepareDegradedCommitCandidate(state, prepared, null)
            },
            (error: unknown) =>
                error instanceof CompressionGraphError && error.message.includes("b99"),
        )
        assert.deepEqual(state.outputAuthority.legacyCompressedMessageIds, before.floor)
        assert.deepEqual(state.compressSummaries, before.summaries)
        assert.deepEqual(state.outputAuthority.records, before.journal)
        assert.equal(state.stagedOps.length, 1, "the failed commit retains the queue")
    })

    it("a failed explicit-path persist installs neither the floor nor the record", async () => {
        const live = seedExactA()
        const prepared = prepareDegradedB(live)
        const journalBefore = structuredClone(live.outputAuthority.records)
        const boom = new Error("persist failed")

        await assert.rejects(
            () =>
                runDurableMutation("ses_cb3_fail", {
                    prepare: () => ({
                        prepared,
                        projected: projectPostInstallState(
                            live,
                            prepared,
                            null,
                            1,
                            noEvidence,
                            config,
                            messages(),
                            valueQueueApplication(prepared, null),
                        ),
                    }),
                    persist: async () => {
                        throw boom
                    },
                    install: ({ prepared: candidate }) =>
                        installStagedQueue(live, candidate, null),
                }),
            (error: unknown) => error === boom,
        )
        assert.deepEqual(live.outputAuthority.legacyCompressedMessageIds, [])
        assert.deepEqual(live.outputAuthority.records, journalBefore)
        assert.equal(live.stagedOps.length, 1)
    })

    it("retains a migrated predecessor when its successor consumes the derived summary", () => {
        const state = createSessionState()
        seedCurrentLegacyBlocks(state, [
            { blockId: 1, anchorMessageId: "m1", summary: "LEGACY SUMMARY" },
        ])

        installStagedQueue(state, prepareDegradedB(state), null)

        assert.deepEqual(
            composeCompressionJournal(state).map((record) => `${record.kind}:b${record.createdBlockId}`),
            ["legacy-compress:b1", "legacy-compress:b2"],
            "the adopted graph retains a producer for B's consumed edge",
        )
        assert.deepEqual(state.outputAuthority.legacyCompressedMessageIds, ["m2"])
    })
})
