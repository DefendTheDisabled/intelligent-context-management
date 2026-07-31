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
        const remapped = remapForkedState(sourceState(), payload, targetMessages)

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
        assert.deepEqual(verifyRemappedState(remapped, payload, targetMessages).hard, [])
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
