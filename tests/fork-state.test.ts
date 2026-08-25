import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { existsSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"

const TEST_XDG = join(tmpdir(), `icm-fork-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

let createSessionState: any
let loadSessionState: any
let savePersistedSessionState: any
let snapshotSourceState: any
let remapForkedState: any
let verifyRemappedState: any
let createSessionForkedHandler: any
let sealLegacyRecord: any

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

before(async () => {
    process.env.XDG_DATA_HOME = TEST_XDG
    ;({ createSessionState } = await import("../lib/state/state.js"))
    ;({ loadSessionState, savePersistedSessionState } = await import("../lib/state/persistence.js"))
    ;({ snapshotSourceState, remapForkedState, verifyRemappedState, createSessionForkedHandler } =
        await import("../lib/fork.js"))
    ;({ sealLegacyRecord } = await import("../lib/state/compress-journal.js"))
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

function sourceState(): any {
    return {
        sessionName: "source title",
        isSubAgent: true,
        agentName: "source-agent",
        manage: {
            toolIds: ["call-copied", "call-dropped"],
            messageIds: ["msg-source-1", "msg-dropped"],
            origins: {
                "call-copied": { source: "extract-distill", originMessageId: "msg-source-1" },
                "call-dropped": { source: "prune", originMessageId: "msg-dropped" },
            },
        },
        compressSummaries: [
            {
                blockId: 1,
                anchorMessageId: "msg-source-1",
                summary: "keep source prose msg-source-1 verbatim",
            },
            { blockId: 2, anchorMessageId: "msg-dropped", summary: "drop me" },
        ],
        extractDistillReplacements: {
            "call-copied": "replacement mentioning msg-source-1 should not be regex rewritten",
            "call-dropped": "drop me",
        },
        overflowWithheldCallIds: ["call-copied", "call-dropped"],
        overflowWithheldOutputs: {
            "call-copied": { tool: "read", tier: "rerun-safe", estimatedTokens: 10 },
            "call-dropped": { tool: "read", tier: "rerun-safe", estimatedTokens: 20 },
        },
        stats: { manageTokenCounter: 1, totalManageTokens: 2 },
        contextAwareness: {
            usableCapacity: 100,
            activated: true,
            criticalActive: true,
            managementPhaseActive: true,
            managementCycleCount: 3,
            lastManagementTimestamp: 4,
            postManagementBaseline: {
                active: true,
                baselineCount: 50,
                baselineUsagePct: 25,
                anchorMessageId: "msg-source-1",
                anchorCreatedAt: 111,
            },
        },
        checkpointEpoch: 5,
        resetCount: 6,
        accumulationAnchor: 999,
        capacityManagementOccurred: true,
        initManagementUsedThisEpoch: true,
        resetNoticeShown: true,
        persistedVersion: 2,
        lastUpdated: "2026-01-01T00:00:00.000Z",
    }
}

const payload = {
    sourceSessionID: "source",
    targetSessionID: "target",
    messageIDMap: { "msg-source-1": "msg-target-1" },
    partIDMap: { "part-source-1": "part-target-1" },
    copiedCallIDs: ["call-copied"],
}

const targetMessages: any[] = [
    {
        info: { id: "msg-target-1", time: { created: 222 } },
        parts: [{ type: "tool", callID: "call-copied" }],
    },
]

describe("ICM fork state remapping", () => {
    it("remaps message IDs, filters copied call IDs, and resets fork-shape fields", () => {
        const source = sourceState()
        const remapped = remapForkedState(source, payload, targetMessages)

        assert.deepEqual(remapped.manage.messageIds, ["msg-target-1"])
        assert.deepEqual(remapped.manage.toolIds, ["call-copied"])
        assert.deepEqual(remapped.manage.origins, {
            "call-copied": { source: "extract-distill", originMessageId: "msg-target-1" },
        })
        assert.equal(remapped.compressSummaries.length, 1)
        assert.equal(remapped.compressSummaries[0].anchorMessageId, "msg-target-1")
        assert.match(remapped.compressSummaries[0].summary, /msg-source-1/)
        assert.deepEqual(Object.keys(remapped.extractDistillReplacements), ["call-copied"])
        assert.match(remapped.extractDistillReplacements!["call-copied"], /msg-source-1/)
        assert.deepEqual(remapped.overflowWithheldCallIds, ["call-copied"])
        assert.deepEqual(Object.keys(remapped.overflowWithheldOutputs!), ["call-copied"])
        assert.equal(remapped.isSubAgent, false)
        assert.equal("agentName" in remapped, false)
        assert.equal("enrolledContextAwareness" in remapped, false)
        assert.equal("sessionName" in remapped, false)
        assert.equal("accumulationAnchor" in remapped, false)
        assert.equal(remapped.contextAwareness.managementPhaseActive, false)
        assert.equal(
            remapped.contextAwareness.postManagementBaseline.anchorMessageId,
            "msg-target-1",
        )
        assert.equal(remapped.contextAwareness.postManagementBaseline.anchorCreatedAt, 222)
        assert.deepEqual(verifyRemappedState(remapped, payload, targetMessages, source).hard, [])
    })

    it("never carries CP-042 process-local generation, boundary, retry, or observation state", () => {
        const source: any = sourceState()
        source.managementActivityGeneration = 7
        source.turnBoundaryExit = true
        source.turnBoundaryGeneration = 7
        source.turnBoundaryVoluntary = true
        source.turnHasUnresolvedManagementRetry = true
        source.lastObservedTerminalAssistantId = "a-observed"

        const remapped: any = remapForkedState(source, payload, targetMessages)

        for (const field of [
            "managementActivityGeneration",
            "turnBoundaryExit",
            "turnBoundaryGeneration",
            "turnBoundaryVoluntary",
            "turnHasUnresolvedManagementRetry",
            "lastObservedTerminalAssistantId",
        ]) {
            assert.equal(field in remapped, false, `${field} must not cross a fork`)
        }
    })

    it("prefers live source state over a stale disk sidecar", async () => {
        const disk = sourceState()
        disk.manage.toolIds = ["disk-call"]
        await savePersistedSessionState("source-live", disk, noopLogger)

        const live = createSessionState()
        live.sessionId = "source-live"
        live.manage.toolIds.add("live-call")
        const sessions = new Map([["source-live", live]])
        const snapshot = await snapshotSourceState("source-live", sessions, noopLogger)

        assert.deepEqual(snapshot.manage.toolIds, ["live-call"])
    })

    it("handler writes the target sidecar through the normal atomic persistence path", async () => {
        await savePersistedSessionState("source-handler", sourceState(), noopLogger)
        const client = { session: { messages: async () => ({ data: targetMessages }) } }
        const handler = createSessionForkedHandler(client, new Map(), noopLogger)

        await handler({
            ...payload,
            sourceSessionID: "source-handler",
            targetSessionID: "target-handler",
        })

        assert.equal(existsSync(join(ICM_DIR, "target-handler.json")), true)
        const restored = await loadSessionState("target-handler", noopLogger)
        assert.deepEqual(restored.manage.toolIds, ["call-copied"])
        assert.deepEqual(restored.manage.messageIds, ["msg-target-1"])
        assert.equal("enrolledContextAwareness" in restored, false)
    })

    it("drops post-management baseline when the anchor was not copied", () => {
        const source = sourceState()
        source.contextAwareness.postManagementBaseline.anchorMessageId = "msg-dropped"

        const remapped = remapForkedState(source, payload, targetMessages)

        assert.equal("postManagementBaseline" in remapped.contextAwareness, false)
    })

    // CP-ICM-reasoning-token-overflow-accounting §3/§5 test 15 — fork-carry survival (no fork code
    // change: the carry rides the {...baseline} spread in remapPostManagementBaseline).
    it("carries overflowReasoningCarry through the remap (post-CP source); a legacy source yields a carry-less baseline (→ target fail-safes on load)", () => {
        // Post-CP source: the baseline has the carry → it survives the {...baseline} spread.
        const withCarry = sourceState()
        withCarry.contextAwareness.postManagementBaseline.overflowReasoningCarry = 42
        const remappedWith = remapForkedState(withCarry, payload, targetMessages)
        assert.equal(
            remappedWith.contextAwareness.postManagementBaseline.overflowReasoningCarry,
            42,
            "post-CP carry survives the fork remap",
        )

        // Legacy source: no carry field → the remapped baseline also lacks it, so the TARGET's
        // restore fail-safe (C10 / §2.3) discards the stale baseline on load rather than defaulting
        // R_prev to 0.
        const remappedLegacy = remapForkedState(sourceState(), payload, targetMessages)
        assert.equal(
            "overflowReasoningCarry" in remappedLegacy.contextAwareness.postManagementBaseline,
            false,
            "legacy source produces a carry-less baseline → restore fail-safe territory",
        )
    })

    it("handler refuses to write when hard verification fails", async () => {
        await savePersistedSessionState("source-hard-fail", sourceState(), noopLogger)
        const client = {
            session: { messages: async () => ({ data: [{ ...targetMessages[0], parts: [] }] }) },
        }
        const handler = createSessionForkedHandler(client, new Map(), noopLogger)

        await handler({
            ...payload,
            sourceSessionID: "source-hard-fail",
            targetSessionID: "target-hard-fail",
        })

        assert.equal(existsSync(join(ICM_DIR, "target-hard-fail.json")), false)
    })

    it("backs up an existing target sidecar before writing fork state", async () => {
        await savePersistedSessionState("source-backup", sourceState(), noopLogger)
        const existing = sourceState()
        existing.manage.toolIds = ["preexisting"]
        await savePersistedSessionState("target-backup", existing, noopLogger)
        const client = { session: { messages: async () => ({ data: targetMessages }) } }
        const handler = createSessionForkedHandler(client, new Map(), noopLogger)

        await handler({
            ...payload,
            sourceSessionID: "source-backup",
            targetSessionID: "target-backup",
        })

        const files = await fs.readdir(ICM_DIR)
        assert.ok(
            files.some((file) => file.startsWith("target-backup.json.") && file.endsWith(".bak")),
        )
        const restored = await loadSessionState("target-backup", noopLogger)
        assert.deepEqual(restored.manage.toolIds, ["call-copied"])
    })
})

describe("ICM fork carries v4 compression state (§4.11/§4.12)", () => {
    const FLOOR = ["msg-source-1", "msg-dropped"]

    function legacyRecord(blockId: number, anchorMessageId: string): any {
        return sealLegacyRecord(
            {
                kind: "legacy-compress",
                createdBlockId: blockId,
                anchorMessageId,
                storedSummary: `[Compressed conversation block b${blockId}]\n\nbody ${blockId}`,
                commit: { kind: "legacy-unanchored" },
                originProof: { kind: "legacy-migration", originMigrationFingerprint: "" },
                forkLineage: [],
                recordIntegrityFingerprint: "",
            },
            FLOOR,
        )
    }

    function v4Source(): any {
        const state = sourceState()
        state.persistedVersion = 4
        state.manage.revisions = { "call-copied": { entries: [] }, "call-dropped": { entries: [] } }
        state.compressJournal = [legacyRecord(1, "msg-source-1")]
        state.legacyCompressedMessageIds = [...FLOOR]
        state.nextCompressBlockId = 3
        return state
    }

    const v4Payload = { ...payload, forkPoint: "msg-source-1" }

    it("carries journal, floor, high-water and revisions instead of stamping a bare v4", () => {
        const source = v4Source()
        const remapped: any = remapForkedState(source, v4Payload, targetMessages)

        // The regression this pins: the target stamped PERSISTED_VERSION while carrying NONE
        // of these, and §4.12 reads that as authoritatively empty and never remigrates — so
        // every block and the whole omit floor were lost silently and permanently.
        assert.equal(remapped.persistedVersion, 4)
        assert.equal(remapped.compressJournal.length, 1, "forked journal must not be empty")
        assert.deepEqual(remapped.legacyCompressedMessageIds, ["msg-target-1"])
        assert.equal(typeof remapped.nextCompressBlockId, "number")
        assert.deepEqual(Object.keys(remapped.manage.revisions), ["call-copied"])
        assert.deepEqual(verifyRemappedState(remapped, v4Payload, targetMessages, source).hard, [])
    })

    it("appends one authenticated lineage hop, preserves origin proof, recomputes integrity", () => {
        const source = v4Source()
        const before = source.compressJournal[0]
        const forked: any = remapForkedState(source, v4Payload, targetMessages).compressJournal[0]

        assert.equal(forked.forkLineage.length, 1, "exactly one hop per fork")
        assert.equal(forked.forkLineage[0].sourceSessionId, "source")
        assert.equal(forked.forkLineage[0].targetSessionId, "target")
        assert.equal(forked.forkLineage[0].sourceRecordIntegrityFingerprint, before.recordIntegrityFingerprint)
        assert.ok(forked.forkLineage[0].sourceForkBoundary.mappingFingerprint.length > 0)
        // Immutable across forks (§4.11) — while the CURRENT integrity legitimately moves,
        // because the anchor was remapped and a hop was appended.
        assert.deepEqual(forked.originProof, before.originProof)
        assert.notEqual(forked.recordIntegrityFingerprint, before.recordIntegrityFingerprint)
        assert.equal(forked.anchorMessageId, "msg-target-1")
        // Numeric graph and summary bytes are preserved verbatim.
        assert.equal(forked.createdBlockId, before.createdBlockId)
        assert.equal(forked.storedSummary, before.storedSummary)
    })

    it("fails the whole fork closed on an exact-compress record rather than dropping it", () => {
        const source = v4Source()
        source.compressJournal.push({
            ...legacyRecord(2, "msg-source-1"),
            kind: "exact-compress",
        })
        const remapped = remapForkedState(source, v4Payload, targetMessages)
        const hard = verifyRemappedState(remapped, v4Payload, targetMessages, source).hard

        assert.equal(hard.length > 0, true)
        assert.match(hard.join(" "), /exact-compress/)
    })

    it("fails closed when a forkable legacy record has no fork boundary", () => {
        const source = v4Source()
        // `payload` deliberately carries no forkPoint, so no hop can be authenticated.
        const remapped = remapForkedState(source, payload, targetMessages)
        const hard = verifyRemappedState(remapped, payload, targetMessages, source).hard

        assert.equal(hard.length > 0, true)
        assert.match(hard.join(" "), /fork boundary is absent/)
    })

    it("CJ-2 high-water is a floor, and BOTH terms are load-bearing", () => {
        // Term 1: a persisted counter above every active block wins.
        const high = v4Source()
        high.nextCompressBlockId = 99
        assert.equal(remapForkedState(high, v4Payload, targetMessages).nextCompressBlockId, 99)

        // Term 2: a stale counter is RAISED by a surviving block, or the fork would re-issue
        // an ID the target's own inherited summary already holds.
        const stale = v4Source()
        stale.nextCompressBlockId = 1
        stale.compressJournal = [legacyRecord(7, "msg-source-1")]
        assert.equal(remapForkedState(stale, v4Payload, targetMessages).nextCompressBlockId, 8)
    })

    it("drops only unmapped floor entries (§16 step 2)", () => {
        const source = v4Source()
        const remapped: any = remapForkedState(source, v4Payload, targetMessages)
        // "msg-source-1" maps; "msg-dropped" does not and is the only entry that may vanish.
        assert.deepEqual(remapped.legacyCompressedMessageIds, ["msg-target-1"])
    })

    it("a source with no v4 compression state still forks exactly as before", () => {
        // Positive control for the fail-closed checks above: they must not fire on the
        // ordinary pre-v4-content fork, or every legacy fork would start refusing to write.
        const source = sourceState()
        const remapped = remapForkedState(source, payload, targetMessages)
        assert.deepEqual(verifyRemappedState(remapped, payload, targetMessages, source).hard, [])
        assert.deepEqual(remapped.compressJournal, [])
    })
})
