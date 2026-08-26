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
let PERSISTED_VERSION: number
let snapshotSourceState: any
let remapForkedState: any
let verifyRemappedState: any
let createSessionForkedHandler: any
let sealLegacyRecord: any
let buildRawMessageIndex: any
let commitSurvives: any
let computeOrderedPartIdsFingerprint: any
let applyManagement: any
let defaultConfig: any
let deepCloneConfig: any
let restoreFromPersistence: any
let updateContextUsage: any
let preflightOverflowAccounting: any
let projectOverflow: any
let applyOverflowProtection: any
let resolveOverflowCounter: any
let requiresFullCurrentViewProjection: any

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
    ;({ loadSessionState, savePersistedSessionState, PERSISTED_VERSION } = await import(
        "../lib/state/persistence.js"
    ))
    ;({ snapshotSourceState, remapForkedState, verifyRemappedState, createSessionForkedHandler } =
        await import("../lib/fork.js"))
    ;({ sealLegacyRecord } = await import("../lib/state/compress-journal.js"))
    ;({ buildRawMessageIndex, commitSurvives } = await import("../lib/messages/active-representation.js"))
    ;({ computeOrderedPartIdsFingerprint } = await import("../lib/state/fingerprints.js"))
    ;({ applyManagement } = await import("../lib/messages/apply-management.js"))
    ;({ defaultConfig, deepCloneConfig } = await import("../lib/config.js"))
    ;({ restoreFromPersistence } = await import("../lib/state/state.js"))
    ;({ updateContextUsage, preflightOverflowAccounting } = await import("../lib/hooks.js"))
    ;({ requiresFullCurrentViewProjection } = await import("../lib/token-utils.js"))
    ;({ projectOverflow, applyOverflowProtection, resolveOverflowCounter } = await import(
        "../lib/messages/overflow-protection.js"
    ))
})

/**
 * Render a restored fork target and return the message IDs the model would actually see.
 *
 * A carry-path assertion has to land HERE rather than on cleared field names, because the
 * defect it pins lived in the gap between the two: three compression fields were cleared while
 * `manage.messageIds` — the other half of the union `legacyOmitFloor` builds — kept every
 * source omission, so the target dropped those messages with no summary standing in.
 */
function renderTarget(restored: any, messageIds: string[]): string[] {
    const live: any = createSessionState()
    live.manage.messageIds = new Set(restored.manage.messageIds ?? [])
    live.legacyCompressedMessageIds = [...(restored.legacyCompressedMessageIds ?? [])]
    live.compressSummaries = restored.compressSummaries ?? []
    live.compressJournal = restored.compressJournal ?? []
    // A REAL text part, because `isIgnoredUserMessage` treats a partless message as ignored:
    // `filterCompressedRanges` would then find no base user message and inject no summary,
    // making the "still compresses" control below vacuously pass.
    // `agent`/`model` are FIXTURE FAITHFULNESS (CP-040 DR-1): the turn selector now asks
    // `isIcmTurnBoundaryMessage`, which requires them alongside sessionID. Without them
    // `filterCompressedRanges` finds no base user message and injects no summary — the same
    // vacuous-pass hazard the text part above was added to close.
    const messages: any[] = messageIds.map((id) => ({
        info: {
            id,
            sessionID: "target-carry",
            role: "user",
            agent: "build",
            time: { created: 1000 },
            model: { providerID: "anthropic", modelID: "claude-opus-5" },
        },
        parts: [{ id: `prt_${id}`, sessionID: "target-carry", messageID: id, type: "text", text: `body of ${id}` }],
    }))
    applyManagement(live, noopLogger, deepCloneConfig(defaultConfig), messages)
    return messages.map((m) => m.info.id)
}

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
        // A real host tool part carries an `id`, and the revision remap resolves through it.
        // The bare `{type, callID}` this fixture used before could not express a commit
        // boundary at all, which is half of why F-1 was invisible to the suite.
        parts: [{ type: "tool", id: "part-target-1", callID: "call-copied" }],
    },
]

/**
 * Real `ToolRevision[]` values (§2.3). The fixture this replaces was
 * `{ "call-copied": { entries: [] } }` — an object with an `entries` key where the type
 * declares an array — so it could not express a commit boundary, and no assertion in this
 * file could have caught F-1 however it was written.
 *
 * `call-copied`'s authored key is deliberately mismatched against the target: the target holds
 * this message at ordinal 0, created 222, part index 0. Carrying the key through unchanged
 * therefore looks different from recomputing it, which is what makes the assertion bite.
 */
function sourceRevisions(): any {
    return {
        "call-copied": [
            {
                representation: { kind: "prune" },
                source: "prune",
                commit: {
                    kind: "tool-call",
                    messageId: "msg-source-1",
                    partId: "part-source-1",
                    callId: "call-copied",
                },
                authoredKey: {
                    messageOrdinal: 7,
                    messageCreatedAt: 111,
                    messageId: "msg-source-1",
                    partIndex: 3,
                    partId: "part-source-1",
                    callId: "call-copied",
                },
            },
        ],
        "call-dropped": [
            {
                representation: { kind: "extract-distill", text: "dropped" },
                source: "extract-distill",
                commit: {
                    kind: "tool-call",
                    messageId: "msg-dropped",
                    partId: "part-dropped",
                    callId: "call-dropped",
                },
            },
        ],
    }
}

describe("ICM fork state remapping", () => {
    // CP-038 §4.12 QF-3 — persisted-literal constructor 2 of 2. The cascade lesson this
    // file already carries for the journal applies identically here: a record carried
    // byte-unchanged embeds SOURCE host identities, so QF-4 would test a boundary that
    // cannot exist in the target and restore the pre-command latch on its first transform.
    const initControlRecord = (invoker: any) => ({
        invoker,
        preCommandInitManagementUsedThisEpoch: false,
        checkpointEpoch: 1,
    })

    it("remaps the init control record when its invoker was copied", () => {
        const source: any = {
            ...sourceState(),
            initControlRecord: initControlRecord({
                kind: "tool-call",
                messageId: "msg-source-1",
                partId: "part-source-1",
                callId: "call-copied",
            }),
        }

        const remapped: any = remapForkedState(source, payload, targetMessages)

        assert.deepEqual(remapped.initControlRecord.invoker, {
            kind: "tool-call",
            messageId: "msg-target-1",
            partId: "part-target-1",
            callId: "call-copied",
        })
        assert.equal(remapped.initControlRecord.preCommandInitManagementUsedThisEpoch, false)
        assert.equal(remapped.initControlRecord.checkpointEpoch, 1)
    })

    it("DROPS the init control record when its invoker was not copied", () => {
        const source: any = {
            ...sourceState(),
            initControlRecord: initControlRecord({
                kind: "tool-call",
                messageId: "msg-dropped",
                partId: "part-dropped",
                callId: "call-dropped",
            }),
        }

        const remapped: any = remapForkedState(source, payload, targetMessages)

        assert.equal(
            remapped.initControlRecord,
            undefined,
            "a command authored past the fork point did not happen in this timeline",
        )
    })

    // The two tests below are ONE invariant asserted on both branches: the latch and the
    // record that repairs it are a pair. Asserting record absence alone — which is what this
    // file did — is satisfied by the defect, because the defect IS the unpaired half.
    it("drops the latch back to its pre-command value when the record is dropped", () => {
        const source: any = {
            ...sourceState(), // initManagementUsedThisEpoch: true
            initControlRecord: initControlRecord({
                kind: "tool-call",
                messageId: "msg-dropped",
                partId: "part-dropped",
                callId: "call-dropped",
            }),
        }

        const remapped: any = remapForkedState(source, payload, targetMessages)

        assert.equal(remapped.initControlRecord, undefined)
        // The record is the ONLY thing QF-4 can restore from. Copying `true` while dropping it
        // leaves the target remembering a command its timeline never had, with the repair
        // evidence gone — the agent's one init-management per epoch spent before it began.
        assert.equal(
            remapped.initManagementUsedThisEpoch,
            false,
            "the effect of an uncopied command does not survive the command",
        )
    })

    it("keeps the current latch when the record IS carried", () => {
        // The discriminating half: the pre-command value here is `false` while the live latch
        // is `true`, so a fix that always wrote the pre-command value would fail THIS test.
        const source: any = {
            ...sourceState(),
            initControlRecord: initControlRecord({
                kind: "tool-call",
                messageId: "msg-source-1",
                partId: "part-source-1",
                callId: "call-copied",
            }),
        }

        const remapped: any = remapForkedState(source, payload, targetMessages)

        assert.ok(remapped.initControlRecord, "the record survives")
        assert.equal(remapped.initControlRecord.preCommandInitManagementUsedThisEpoch, false)
        assert.equal(
            remapped.initManagementUsedThisEpoch,
            true,
            "the command DID happen in this timeline; QF-4 still holds its undo",
        )
    })

    it("carries the latch unchanged when the source never held a record", () => {
        // Third branch, and the reason the condition tests the SOURCE record rather than
        // merely the absence of a remapped one: with no record there is no command to un-happen.
        const remapped: any = remapForkedState(sourceState(), payload, targetMessages)
        assert.equal(remapped.initControlRecord, undefined)
        assert.equal(remapped.initManagementUsedThisEpoch, true)
    })

    // ============================================================
    // CP-036 §8.3 / change 10 — P-04
    // ============================================================
    describe("CP-036 §8.3 — a fork target inherits no reset authority", () => {
        // The §13.5 fidelity audit recorded P-04 as "A direct": `lib/fork.ts` writes both
        // fields false, but no test asserted either, so the behaviour rested on a source read.
        // §14.1 makes "fork target inherits evidence/latch" a merge blocker.

        it("forces reset evidence and the notice latch false on the target", () => {
            const remapped: any = remapForkedState(sourceState(), payload, targetMessages)

            assert.equal(
                remapped.capacityManagementOccurred,
                false,
                "§8.3: a forked session has performed no capacity-conditioned management of its own",
            )
            assert.equal(
                remapped.resetNoticeShown,
                false,
                "§8.3: the target has been shown nothing, so its presentation latch starts clear",
            )
        })

        it("CONTROL: the source genuinely held both true, so `false` is a forced value", () => {
            // Without this the assertions above would pass just as well against a source that
            // never set them — proving the fields exist rather than that the fork forces them.
            const source = sourceState()
            assert.equal(source.capacityManagementOccurred, true)
            assert.equal(source.resetNoticeShown, true)

            remapForkedState(source, payload, targetMessages)

            assert.equal(source.capacityManagementOccurred, true, "the source is not mutated")
            assert.equal(source.resetNoticeShown, true, "the source is not mutated")
        })

        it("CONTROL: `resetCount` still copies — the two false fields are a selection, not a sweep", () => {
            // §8.5 — `resetCount` is a MIXED, NON-AUTHORIZING diagnostic, so it carries across
            // a fork. This discriminates the forced-false rule from a blanket "clear everything
            // reset-shaped", which would satisfy the assertions above for the wrong reason.
            const remapped: any = remapForkedState(sourceState(), payload, targetMessages)
            assert.equal(remapped.resetCount, 6, "the diagnostic count copies verbatim")
        })

        it("a fork never carries reset-in-progress state at all", () => {
            // `resetActive`/`allPromoted` are absent from the fork literal by construction —
            // a fork is a new session, never one mid-reset. Asserted as absence rather than
            // `=== false` because the contract is that the fields are not written.
            const source: any = { ...sourceState(), resetActive: true, allPromoted: true }
            const remapped: any = remapForkedState(source, payload, targetMessages)

            assert.equal(remapped.resetActive, undefined, "no reset is in progress in a fork")
            assert.equal(remapped.allPromoted, undefined, "and no grant carries into one")
        })
    })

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
        state.manage.revisions = sourceRevisions()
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
        // Bound to the constant, not a literal: what this test pins is that the target carries
        // the journal/floor/high-water alongside whatever version it stamps. A hardcoded number
        // made it restate an increment it does not own, and go stale on every bump.
        assert.equal(remapped.persistedVersion, PERSISTED_VERSION)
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

    it("refuses to carry compression on an exact-compress record rather than dropping it silently", () => {
        const source = v4Source()
        source.compressJournal.push({
            ...legacyRecord(2, "msg-source-1"),
            kind: "exact-compress",
        })
        const remapped = remapForkedState(source, v4Payload, targetMessages)
        const result = verifyRemappedState(remapped, v4Payload, targetMessages, source)

        // The refusal is unchanged; its BUCKET moved (F-2). `compressionCarry` says "the remap
        // is sound, this history cannot be expressed" — which the handler answers by carrying
        // everything else. `hard` would have meant "the remap is broken", which it is not, and
        // which used to cost the target every unrelated field it owned.
        assert.deepEqual(result.hard, [])
        assert.equal(result.compressionCarry.length > 0, true)
        assert.match(result.compressionCarry.join(" "), /exact-compress/)
    })

    it("refuses to carry compression when a forkable legacy record has no fork boundary", () => {
        const source = v4Source()
        // `payload` deliberately carries no forkPoint, so no hop can be authenticated.
        const remapped = remapForkedState(source, payload, targetMessages)
        const result = verifyRemappedState(remapped, payload, targetMessages, source)

        assert.deepEqual(result.hard, [])
        assert.equal(result.compressionCarry.length > 0, true)
        assert.match(result.compressionCarry.join(" "), /fork boundary is absent/)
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

    it("carries everything that is not compression when compression cannot be carried (F-2)", async () => {
        await savePersistedSessionState("source-carry", v4Source(), noopLogger)
        const toasts: any[] = []
        const client = {
            session: { messages: async () => ({ data: targetMessages }) },
            tui: {
                showToast: async (args: any) => {
                    toasts.push(args)
                },
            },
        }
        const handler = createSessionForkedHandler(client, new Map(), noopLogger)

        // No forkPoint → the legacy hop cannot be authenticated → compression cannot be carried.
        await handler({ ...payload, sourceSessionID: "source-carry", targetSessionID: "target-carry" })

        const restored: any = await loadSessionState("target-carry", noopLogger)
        // The regression this pins is the OLD behaviour: no sidecar at all, so the target lost
        // manage.toolIds, revisions, extract-distill replacements, withholding metadata, stats
        // and the baseline as collateral for a compression problem none of them share — while
        // the compression outcome was identical either way.
        assert.ok(restored, "a sidecar IS written now")
        assert.deepEqual(restored.compressJournal ?? [], [], "compression is dropped WHOLE, never partially")
        assert.deepEqual(restored.compressSummaries, [])
        assert.deepEqual(restored.legacyCompressedMessageIds ?? [], [])
        assert.deepEqual(restored.manage.toolIds, ["call-copied"])
        assert.ok(restored.extractDistillReplacements["call-copied"])
        assert.deepEqual(restored.overflowWithheldCallIds, ["call-copied"])
        assert.equal(restored.stats.manageTokenCounter, 1)
        assert.equal(toasts.length, 1, "and it is announced, not silent")
        assert.match(toasts[0].body.title, /compression history/)

        // The OTHER half of the omit floor. Clearing only the three named fields left this
        // populated with the source's remapped compress omissions, so the target rendered
        // history with holes and no summary — while the toast above announced the opposite.
        assert.deepEqual(restored.manage.messageIds ?? [], [], "the flat floor is cleared too")

        // And the claim the toast actually makes, tested as a claim: the message the source
        // compressed away is present in the target's model view. Under the defect this array
        // came back EMPTY — msg-target-1 dropped, nothing injected in its place.
        assert.deepEqual(
            renderTarget(restored, ["msg-target-1"]),
            ["msg-target-1"],
            "conversation compressed in the original session appears here in full",
        )

        // The carried count was denominated against the COMPRESSED source view. Dropping
        // compression makes strictly more content render, so reusing it would project against
        // a view that no longer exists — stale-LOW, the one direction transport cannot absorb.
        assert.equal(
            restored.contextAwareness?.postManagementBaseline,
            undefined,
            "and the stale baseline goes with the compression it was measured against",
        )
    })

    // ============================================================
    // F2-FIRST-PROJECTION — the transport half of the reduced carry.
    //
    // Clearing `postManagementBaseline` was necessary and NOT sufficient. The baseline only
    // governs whether a CARRIED estimate is held; it has no say over a reading the backward
    // scan finds for itself. The copied prefix still holds a tokenized assistant measured
    // against the COMPRESSED source view, so the target's first transform adopted it as a
    // clean `measured` total, set fullProjectionRequired:false, and then rendered restored
    // source that PRECEDES that reading — where post-reading growth cannot see it.
    // ============================================================
    describe("forces a full first projection after compression is dropped", () => {
        /**
         * Mixed prose AND digit runs, deliberately. A first draft used `"a".repeat(48_001)`
         * on the assumption that one ASCII byte is one token; it is not — a long run of one
         * character is exactly what BPE merges best, and 48,001 bytes measured 6,025 tokens.
         * The fixture's own size is therefore ASSERTED below against the counter the
         * projection actually uses, rather than assumed from its length.
         */
        const RESTORED =
            "Restored conversation content a compression block had suppressed. 1234567890 9876543210 ".repeat(
                2_000,
            )

        const transportCfg = (): any => {
            const c = deepCloneConfig(defaultConfig)
            c.contextAwareness.enabled = true
            c.contextAwareness.overflowProtection = {
                ...c.contextAwareness.overflowProtection,
                enabled: true,
                safetyMargin: 4_000,
                operationalRoom: 12_000,
            }
            c.compactionAuto = false
            return c
        }

        /**
         * The audit's production shape: a restored source body PRECEDING an ordinary copied
         * 1,010-token tokenized assistant reading.
         *
         * It BUILDS ON `targetMessages` — the array the fork handler's client returns — because
         * arming and consumption must describe the SAME conversation. A first draft armed from
         * the bare `targetMessages` (which carries no tokenized assistant, so nothing armed)
         * while projecting over a separate array that did; the assertion then failed for a
         * fixture reason rather than a code one.
         */
        const targetView = (): any[] => [
            ...targetMessages,
            {
                info: { id: "msg-restored", role: "user", time: { created: 100 } },
                parts: [{ id: "prt_restored", type: "text", text: RESTORED }],
            },
            {
                info: {
                    id: "a-reading",
                    role: "assistant",
                    time: { created: 200 },
                    tokens: { input: 910, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts: [],
            },
        ]

        function liveTarget(state: any): any {
            state.modelContextLimit = 40_000
            state.modelInputLimit = 40_000
            state.contextAwareness.usableCapacity = 40_000
            state.agentName = "test-agent"
            state.resolvedMode = "optimize"
            return state
        }

        it("arms the latch, full-projects, and lets overflow SEE the restored source", async () => {
            await savePersistedSessionState("source-fp", v4Source(), noopLogger)
            const client = {
                // The SAME conversation the projection below reads, so arming and consumption
                // describe one view rather than two.
                session: { messages: async () => ({ data: targetView() }) },
                tui: { showToast: async () => {} },
            }
            const handler = createSessionForkedHandler(client, new Map(), noopLogger)
            // No forkPoint → the legacy hop cannot be authenticated → REDUCED CARRY.
            await handler({ ...payload, sourceSessionID: "source-fp", targetSessionID: "target-fp" })

            // The latch survives the sidecar round trip — which is the whole reason it is
            // persisted: the writer is the fork, the reader is a different session.
            const live: any = liveTarget(createSessionState())
            await restoreFromPersistence(live, "target-fp", noopLogger)
            assert.equal(
                live.contextAwareness.inheritedReadingCutoff,
                200,
                "armed at the inherited reading's instant, and it survives the sidecar round trip",
            )

            const cfg = transportCfg()
            const messages = targetView()
            updateContextUsage(live, cfg, noopLogger, messages, false)

            // The property the control must see: the inherited reading remains usable as the
            // same-currency BASE, and is not usable as this projection's GROWTH ANCHOR.
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, true)

            // And the consequence that matters. Before this fix: base 1,010, projected ~4,040,
            // trigger 36,000, overflow SILENT while the restored body alone exceeds the
            // boundary (40,001 o200k tokens as this fixture landed; the figure is asserted
            // against the live counter above rather than trusted from this comment).
            const projection = projectOverflow(live, cfg, messages)
            assert.ok(projection, "the fixture projects")

            // FIXTURE PRECONDITION, measured with the counter the projection itself uses
            // rather than assumed from the body's length. Without this the trigger assertion
            // below could pass or fail for reasons having nothing to do with the latch.
            const restoredTokens = resolveOverflowCounter(cfg, messages).count(RESTORED)
            assert.ok(
                restoredTokens > projection.triggerThreshold,
                `precondition: restored source alone (${restoredTokens}) must exceed the trigger (${projection.triggerThreshold})`,
            )

            // The consequence that matters. Before this fix: base 1,010, projected ~4,040,
            // trigger 36,000 — overflow SILENT while the restored body alone exceeds the
            // boundary. The full projection now counts the pre-reading body an anchored
            // projection skips.
            assert.ok(
                projection.projected > projection.triggerThreshold,
                `restored source must trigger overflow (projected ${projection.projected} vs trigger ${projection.triggerThreshold})`,
            )
            assert.ok(
                projection.projected >= restoredTokens,
                "the full projection counts the restored body, not just a stale base",
            )
        })

        it("NEGATIVE CONTROL: an ordinary carried fork does NOT arm the latch", async () => {
            // Without this, "always full-project" would pass the test above while imposing a
            // permanent projection cost on every fork — a fix worse than the defect.
            await savePersistedSessionState("source-ok", v4Source(), noopLogger)
            const client = {
                session: { messages: async () => ({ data: targetView() }) },
                tui: { showToast: async () => {} },
            }
            const handler = createSessionForkedHandler(client, new Map(), noopLogger)
            await handler({ ...v4Payload, sourceSessionID: "source-ok", targetSessionID: "target-ok" })

            const live: any = liveTarget(createSessionState())
            await restoreFromPersistence(live, "target-ok", noopLogger)
            assert.equal(
                live.contextAwareness.inheritedReadingCutoff,
                undefined,
                "an inherited-view fork has nothing stale to distrust",
            )

            updateContextUsage(live, transportCfg(), noopLogger, targetView(), false)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                false,
                "an inherited-view fork keeps its ordinary anchored projection",
            )
        })

        /** Arm directly, at the instant the fork would have recorded (`a-reading`, created 200). */
        const armed = (): any => {
            const live: any = liveTarget(createSessionState())
            live.contextAwareness.inheritedReadingCutoff = 200
            return live
        }

        /**
         * An OLDER copied reading — inherited from the same compressed ancestor, created before
         * the one the cutoff records. Nothing about it measured this session's view.
         */
        const olderInherited = () => ({
            info: {
                id: "a-older-inherited",
                role: "assistant",
                time: { created: 150 },
                tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [],
        })

        /** What host revert cleanup leaves: the recorded reading deleted, an older one exposed. */
        const revertExposedOlder = (): any[] => [
            ...targetView().filter((m) => m.info.id !== "a-reading"),
            olderInherited(),
        ]

        /** A genuinely NEW post-fork reading: a different assistant, later, with its own usage. */
        const withNewReading = (): any[] => [
            ...targetView(),
            {
                info: {
                    id: "a-new-reading",
                    role: "assistant",
                    time: { created: 900 },
                    tokens: { input: 5_000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts: [],
            },
        ]

        it("PERSISTS across a transform that withheld nothing — the retry case", () => {
            // The defect this replaces: the correction was retired on the first TRANSFORM. The
            // production-relevant shape is a first attempt that correctly reports
            // `prevention-failed` and withholds nothing, because there is no recoverable output
            // to withhold. Nothing about that transform supersedes the inherited reading, so a
            // retry sees the same one — and a transform-counted latch has already forgotten,
            // silently under-projecting exactly when the first attempt proved it must not.
            const live = armed()
            const cfg = transportCfg()
            const first = targetView()

            updateContextUsage(live, cfg, noopLogger, first, false)
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, true, "first: corrected")

            // Run the transport path the title claims, rather than inferring it. There is no
            // recoverable tool output in this fixture, so overflow must trigger and then fail
            // to prevent — the exact state in which the correction is still owed.
            const outcome = applyOverflowProtection(live, noopLogger, cfg, first)
            assert.equal(outcome.triggered, true, "the projection crossed the trigger")
            assert.equal(outcome.outcome, "prevention-failed", "nothing recoverable to withhold")
            assert.equal(outcome.withheldCount ?? 0, 0)

            // The retry: identical messages, because that is what a request that could not be
            // made safe leaves behind.
            updateContextUsage(live, cfg, noopLogger, targetView(), false)
            assert.equal(
                live.contextAwareness.inheritedReadingCutoff,
                200,
                "still armed — nothing newer was observed, so no evidence retired it",
            )
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                true,
                "retry stays corrected rather than falling back to the stale anchor",
            )
        })

        it("STAYS armed when revert cleanup exposes an OLDER inherited reading", () => {
            // Blocker F2-READING-ORDER. Host revert cleanup deletes messages newest-first, so
            // removing the recorded reading can expose an older copied one. Under the previous
            // identity key that read as "a different message" and retired the correction on a
            // BACKWARDS transition — no target request had measured the uncompressed view.
            // Order is what distinguishes them; identity cannot.
            const live = armed()
            const cfg = transportCfg()
            const messages = revertExposedOlder()

            assert.equal(
                requiresFullCurrentViewProjection(live, messages),
                true,
                "an older reading is not evidence of forward progress",
            )

            updateContextUsage(live, cfg, noopLogger, messages, false)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                true,
                "and the restored source is still counted",
            )
        })

        it("STANDS DOWN while a genuinely later reading is in view — without discarding the cutoff", () => {
            const live = armed()
            const cfg = transportCfg()
            const messages = withNewReading()

            // Three contrasts, because only the middle one proves an ORDERING relation rather
            // than mere inequality: the same reading, a DIFFERENT-BUT-OLDER one, then a
            // genuinely later one. The middle contrast is what message identity could not make.
            assert.equal(requiresFullCurrentViewProjection(live, targetView()), true, "same reading")
            assert.equal(
                requiresFullCurrentViewProjection(live, revertExposedOlder()),
                true,
                "different but OLDER: still corrected",
            )
            assert.equal(requiresFullCurrentViewProjection(live, messages), false, "genuinely later")

            // THE PERMANENCE PROPERTY. Standing down is a fact about the current view, not a
            // state transition: the cutoff is provenance and is never cleared. An earlier shape
            // deleted it here, which is exactly what the composition test below falsifies.
            assert.equal(live.contextAwareness.inheritedReadingCutoff, 200, "evidence is retained")

            updateContextUsage(live, cfg, noopLogger, messages, false)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                false,
                "the session has measured its own view; ordinary anchoring resumes",
            )
        })

        it("COMPOSITION: earn, then revert away the earned readings — the correction returns", () => {
            // Blocker F2-POST-RETIREMENT-REVERT, and the transition no earlier fixture composed.
            // Each half was already covered in isolation; the defect lived only in their ORDER.
            //
            // Deleting the cutoff on first evidence made it irreversible while host history is
            // reversible. A user can revert past every earned assistant while retaining the
            // restored source and the inherited reading — and with the evidence destroyed,
            // nothing could recognize the inherited reading again: 4,030 projected against
            // 40,001 tokens of restored source, where retaining the cutoff gives 44,035.
            const live = armed()
            const cfg = transportCfg()

            // 1. Earn a reading: the correction correctly stands down.
            const earned = withNewReading()
            updateContextUsage(live, cfg, noopLogger, earned, false)
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, false, "earned: anchored")

            // 2. Revert deletes the earned assistants, re-exposing the inherited reading.
            const reverted = targetView()
            assert.equal(
                requiresFullCurrentViewProjection(live, reverted),
                true,
                "the correction RETURNS — evidence was never destroyed to begin with",
            )

            updateContextUsage(live, cfg, noopLogger, reverted, false)
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, true, "reverted: corrected")

            const projection = projectOverflow(live, cfg, reverted)
            assert.ok(projection, "the reverted view projects")
            assert.ok(
                projection.projected > projection.triggerThreshold,
                `restored source is counted again (projected ${projection.projected} vs trigger ${projection.triggerThreshold})`,
            )

            // 3. And it self-heals in the other direction too, with no re-arm path.
            updateContextUsage(live, cfg, noopLogger, withNewReading(), false)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                false,
                "readings reappear; ordinary anchoring resumes with no lifecycle transition",
            )
        })

        it("CARRIES the cutoff into a descendant forked BEFORE the recorded reading", () => {
            // Blocker F2-DESCENDANT-FORK. The identity shape carried the marker only when the
            // recorded message ID mapped into the descendant, so a fork whose prefix ends
            // earlier dropped the correction outright — even though every reading in that
            // prefix is still inherited from the same compressed ancestor.
            //
            // Verbatim carry has no mapping question to get wrong either, and it needs no
            // re-derivation: a fork preserves `time.created`, so the ancestor's instant and the
            // descendant's timestamps are one clock.
            const source = v4Source()
            source.contextAwareness.inheritedReadingCutoff = 200

            // A descendant whose prefix ends before `a-reading`: it retains only the older
            // copied reading, and `a-reading` is not in its message-ID map.
            const descendantMessages = [...targetMessages, olderInherited()]
            const remapped: any = remapForkedState(source, payload, descendantMessages)

            assert.equal(
                remapped.contextAwareness.inheritedReadingCutoff,
                200,
                "the ancestor's instant carries unchanged — provenance is not re-derived",
            )

            // What actually matters is the ANSWER, and it is the same one the re-arming shape
            // produced: reading 150 does not postdate cutoff 200, so the prefix is still stale.
            const live = armed()
            live.contextAwareness.inheritedReadingCutoff = remapped.contextAwareness.inheritedReadingCutoff
            assert.equal(
                requiresFullCurrentViewProjection(live, descendantMessages),
                true,
                "an all-inherited prefix is still corrected",
            )
        })

        it("carries the cutoff into a descendant whose prefix holds no reading", () => {
            // The third disposition. Nothing is anchorable either way — with no tokenized
            // assistant there is no projection base at all — so carrying provenance costs
            // nothing and keeps the lineage's origin true. The target's own first reading is
            // created later than every copied instant, which stands the correction down.
            const source = v4Source()
            source.contextAwareness.inheritedReadingCutoff = 200

            const remapped: any = remapForkedState(source, payload, targetMessages)

            assert.equal(remapped.contextAwareness.inheritedReadingCutoff, 200)
        })

        it("keeps a STANDING-DOWN source's earned reading honest across an ordinary fork", () => {
            // Blocker F2-PERMANENT-PROVENANCE-FORK, and it is permanence's own consequence.
            // Re-arming read cutoff PRESENCE as "currently armed" — true only while the cutoff
            // was deleted on first evidence. A permanent cutoff outlives the correction, so a
            // source that has EARNED a reading and is correctly anchoring on it still carries
            // its 200. Re-deriving from the descendant prefix picked that honest reading itself
            // as the new cutoff, reclassifying it as inherited and full-projecting an unchanged
            // view (79,135 against an honest 44,130).
            const source = v4Source()
            source.contextAwareness.inheritedReadingCutoff = 200

            // Standing down: permanent provenance 200, plus an earned reading at 900.
            const descendantMessages = withNewReading()
            const remapped: any = remapForkedState(source, payload, descendantMessages)

            assert.equal(
                remapped.contextAwareness.inheritedReadingCutoff,
                200,
                "carried verbatim rather than re-derived to the earned reading",
            )
            assert.equal(
                source.contextAwareness.inheritedReadingCutoff,
                200,
                "PERMANENCE: forking does not mutate the source's own provenance",
            )

            const live = armed()
            live.contextAwareness.inheritedReadingCutoff = remapped.contextAwareness.inheritedReadingCutoff
            assert.equal(
                requiresFullCurrentViewProjection(live, descendantMessages),
                false,
                "reading 900 postdates cutoff 200 — an honest anchor, exactly as in the source",
            )
            updateContextUsage(live, transportCfg(), noopLogger, descendantMessages, false)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                false,
                "the descendant keeps the ordinary anchored projection its source had",
            )

            // POSITIVE CONTROL: the re-arming shape's own answer on this identical view. Without
            // it, the assertions above would pass just as well if the predicate never fired.
            const reArmed = armed()
            reArmed.contextAwareness.inheritedReadingCutoff = 900
            assert.equal(
                requiresFullCurrentViewProjection(reArmed, descendantMessages),
                true,
                "re-arming AT the earned reading is what full-projected an unchanged view",
            )
        })

        it("applies in OVERFLOW-ONLY mode, where updateContextUsage never runs", () => {
            // F2 x OVERFLOW-ONLY. The first shape read the correction only inside
            // updateContextUsage, below its `contextAwareness.enabled` guard — so the supported
            // overflow-only configuration never applied it, and C-4 supplied a correctly
            // denominated unit to a projection still anchored to the stale reading (4,030
            // projected against 40,001 tokens of restored source). The predicate now lives at
            // the projection seam both configs reach.
            const live = armed()
            const cfg = transportCfg()
            cfg.contextAwareness.enabled = false
            const messages = targetView()

            updateContextUsage(live, cfg, noopLogger, messages, false)
            preflightOverflowAccounting(live, cfg, noopLogger, messages)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                false,
                "precondition: the enrolled transition never ran, so nothing set the flag",
            )

            const projection = projectOverflow(live, cfg, messages)
            assert.ok(projection, "overflow-only still projects")
            const restoredTokens = resolveOverflowCounter(cfg, messages).count(RESTORED)
            assert.ok(
                restoredTokens > projection.triggerThreshold,
                `precondition: restored source (${restoredTokens}) exceeds the trigger`,
            )
            assert.ok(
                projection.projected > projection.triggerThreshold,
                `overflow-only must see the restored source (projected ${projection.projected} vs trigger ${projection.triggerThreshold})`,
            )
        })
    })

    it("NEGATIVE CONTROL: an ordinary carried fork keeps its floor, its omissions and its baseline", () => {
        // Without this, the assertions above are satisfied by a fork that clears these fields
        // unconditionally — which would silently disable compression for every fork.
        const remapped: any = remapForkedState(v4Source(), v4Payload, targetMessages)

        assert.deepEqual(remapped.manage.messageIds, ["msg-target-1"], "the flat floor is carried")
        assert.deepEqual(remapped.legacyCompressedMessageIds, ["msg-target-1"])
        assert.equal(remapped.compressJournal.length, 1)
        assert.equal(remapped.contextAwareness.postManagementBaseline.baselineCount, 50)

        // And it still compresses: the source message is omitted and the carried block's
        // summary stands in its place — the exact outcome the carry path cannot produce.
        const view = renderTarget(remapped, ["msg-target-1"])
        assert.equal(view.length, 1)
        assert.equal(view.includes("msg-target-1"), false, "the compressed source is omitted")
        assert.match(view[0], /^msg_icm_summary/, "and a summary is injected in its place")
    })

    it("announces a total refusal instead of leaving a state that looks like a fresh session", async () => {
        await savePersistedSessionState("source-loud", sourceState(), noopLogger)
        const toasts: any[] = []
        const client = {
            // The target lacks the copied call, so checkCallIDs fails → `hard` → total refusal.
            session: { messages: async () => ({ data: [{ ...targetMessages[0], parts: [] }] }) },
            tui: {
                showToast: async (args: any) => {
                    toasts.push(args)
                },
            },
        }
        const handler = createSessionForkedHandler(client, new Map(), noopLogger)

        await handler({ ...payload, sourceSessionID: "source-loud", targetSessionID: "target-loud" })

        assert.equal(existsSync(join(ICM_DIR, "target-loud.json")), false, "a broken remap still writes nothing")
        assert.equal(toasts.length, 1)
        assert.equal(toasts[0].body.variant, "error")
        assert.match(toasts[0].body.message, /original session's state is untouched/)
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

describe("ICM fork remaps revision identity (F-1)", () => {
    function revisionSource(): any {
        const state = sourceState()
        state.persistedVersion = 4
        state.manage.revisions = sourceRevisions()
        return state
    }

    it("a remapped commit survives against target raw, where the source-identity commit does not", () => {
        const remapped: any = remapForkedState(revisionSource(), payload, targetMessages)
        const raw = buildRawMessageIndex(targetMessages)

        const carried = remapped.manage.revisions["call-copied"][0]
        assert.equal(
            commitSurvives(carried.commit, raw, computeOrderedPartIdsFingerprint),
            true,
            "the whole point: a prune made before the fork must still be a prune in the target",
        )

        // Negative control — the SAME check against the un-remapped source boundary, which is
        // the defect exactly. `commitSurvives` resolves against TARGET raw, so every revision
        // failed, `selectSurvivingRevision` returned null, and materialization fell through to
        // `raw-terminal`: forking silently reverted every prune and extract-distill.
        const original = sourceRevisions()["call-copied"][0]
        assert.equal(commitSurvives(original.commit, raw, computeOrderedPartIdsFingerprint), false)
    })

    it("recomputes the authored key from the target raw prefix rather than carrying it", () => {
        const remapped: any = remapForkedState(revisionSource(), payload, targetMessages)

        // Every field the source held is wrong for the target: ordinal 7→0, created 111→222,
        // partIndex 3→0. Carrying the object byte-unchanged would leave all three.
        assert.deepEqual(remapped.manage.revisions["call-copied"][0].authoredKey, {
            messageOrdinal: 0,
            messageCreatedAt: 222,
            messageId: "msg-target-1",
            partIndex: 0,
            partId: "part-target-1",
            callId: "call-copied",
        })
    })

    it("verification rejects a journal still carrying source identities", () => {
        const source = revisionSource()
        const remapped: any = remapForkedState(source, payload, targetMessages)
        assert.deepEqual(verifyRemappedState(remapped, payload, targetMessages, source).hard, [])

        // Positive control: re-inject the un-remapped revision and the same check must fire —
        // otherwise this assertion proves only that the array was empty.
        remapped.manage.revisions["call-copied"] = sourceRevisions()["call-copied"]
        const hard = verifyRemappedState(remapped, payload, targetMessages, source).hard
        assert.equal(hard.length > 0, true)
        assert.match(hard.join(" "), /manage\.revisions[\s\S]*msg-source-1/)
    })

    it("drops a revision authored past the fork point, and omits a callID left with none", () => {
        const source = revisionSource()
        source.manage.revisions["call-copied"].push({
            representation: { kind: "extract-distill", text: "authored after the fork point" },
            source: "extract-distill",
            commit: {
                kind: "tool-call",
                messageId: "msg-dropped",
                partId: "part-dropped",
                callId: "call-copied",
            },
        })
        const remapped: any = remapForkedState(source, payload, targetMessages)

        // Not a loss — a correct fork boundary. That mutation did not happen in this timeline.
        assert.equal(remapped.manage.revisions["call-copied"].length, 1)
        // `call-dropped` is filtered by callID and must not survive as an empty array, which
        // would assert a revision history the target does not have.
        assert.equal("call-dropped" in remapped.manage.revisions, false)
    })

    it("drops a revision whose authored key cannot be remapped rather than stripping the key", () => {
        const source = revisionSource()
        source.manage.revisions["call-copied"][0].authoredKey.callId = "call-never-copied"
        const remapped: any = remapForkedState(source, payload, targetMessages)

        // Stripping would leave a post-v4 revision with no key, which §2.3 reads as a migrated
        // legacy baseline — forged provenance is worse than an honest drop.
        assert.equal("call-copied" in remapped.manage.revisions, false)
    })

    it("recomputes a request-tail boundary's index and fingerprint against target parts", () => {
        const tailTarget: any[] = [
            {
                info: { id: "msg-target-1", time: { created: 222 } },
                parts: [
                    { type: "text", id: "part-target-0" },
                    { type: "tool", id: "part-target-1", callID: "call-copied" },
                ],
            },
        ]
        const source = revisionSource()
        source.manage.revisions["call-copied"][0] = {
            representation: { kind: "prune" },
            source: "prune",
            commit: {
                kind: "request-tail",
                messageId: "msg-source-1",
                messageCreatedAt: 111,
                tailPartId: "part-source-1",
                tailPartIndex: 9,
                orderedPartIdsFingerprint: "stale-source-fingerprint",
            },
        }

        const remapped: any = remapForkedState(source, payload, tailTarget)
        const commit = remapped.manage.revisions["call-copied"][0].commit

        assert.equal(commit.messageId, "msg-target-1")
        assert.equal(commit.tailPartId, "part-target-1")
        assert.equal(commit.tailPartIndex, 1, "recomputed from the target's own part order, not carried")
        assert.equal(commit.messageCreatedAt, 222)
        assert.equal(
            commit.orderedPartIdsFingerprint,
            computeOrderedPartIdsFingerprint(["part-target-0", "part-target-1"]),
        )
        // CB-4's survival is the sequence check, so the recomputation is only correct if the
        // boundary it produces actually survives against the raw it was computed from.
        assert.equal(
            commitSurvives(commit, buildRawMessageIndex(tailTarget), computeOrderedPartIdsFingerprint),
            true,
        )
    })
})
