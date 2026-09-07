import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { existsSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { createHash } from "node:crypto"
import { CandidateSidecarTransaction } from "../lib/state/output-authority-transaction-candidate.js"
import { remapCurrentForkedState } from "../lib/fork.js"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import { makePreCutoverOutputSidecar, seedCurrentOutputRepresentation, seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"

const TEST_XDG = join(tmpdir(), `icm-fork-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

let createSessionState: any
let loadSessionState: any
let savePersistedSessionState: any
let PERSISTED_VERSION: number
let snapshotPersistedSessionState: any
let snapshotSourceState: any
let remapForkedState: any
let verifyRemappedState: any
let createSessionForkedHandler: any
let sealLegacyRecord: any
let recomputeRecordIntegrity: any
let projectForkedCompression: any
let projectForkedCompressionRaw: any
let convertUnmarkedFloor: any
let deriveCompressionView: any
let buildRawMessageIndex: any
let commitSurvives: any
let computeOrderedPartIdsFingerprint: any
let computeStoredSummaryFingerprint: any
let computeForkMappingFingerprint: any
let legacyOmitFloor: any
let composeLegacyCompressionJournal: any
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
    ;({ loadSessionState, savePersistedSessionState, PERSISTED_VERSION, snapshotPersistedSessionState } = await import(
        "../lib/state/persistence.js"
    ))
    const forkApi = await import("../lib/fork.js")
    snapshotSourceState = forkApi.snapshotSourceState
    verifyRemappedState = forkApi.verifyRemappedState
    createSessionForkedHandler = forkApi.createSessionForkedHandler
    projectForkedCompressionRaw = forkApi.projectForkedCompression
    ;({ sealLegacyRecord, convertUnmarkedFloor } = await import("../lib/state/compress-journal.js"))
    ;({ recomputeRecordIntegrity } = await import("../lib/state/migration.js"))
    ;({ deriveCompressionView } = await import("../lib/state/compress-journal.js"))
    ;({ buildRawMessageIndex, commitSurvives } = await import("../lib/messages/active-representation.js"))
    ;({ computeOrderedPartIdsFingerprint, computeStoredSummaryFingerprint, computeForkMappingFingerprint } =
        await import("../lib/state/fingerprints.js"))
    ;({ composeLegacyCompressionJournal } = await import("../lib/state/compress-journal.js"))
    ;({ applyManagement } = await import("../lib/messages/apply-management.js"))
    ;({ defaultConfig, deepCloneConfig } = await import("../lib/config.js"))
    ;({ restoreFromPersistence } = await import("../lib/state/state.js"))
    ;({ updateContextUsage, preflightOverflowAccounting } = await import("../lib/hooks.js"))
    ;({ requiresFullCurrentViewProjection } = await import("../lib/token-utils.js"))
    ;({ projectOverflow, applyOverflowProtection, resolveOverflowCounter } = await import(
        "../lib/messages/overflow-protection.js"
    ))

    // Production reaches projection/remap only through snapshotSourceState's DD-13 conversion.
    // Keep direct fixture calls honest by applying that same pure function; the skipped-conversion
    // negative control below calls `projectForkedCompressionRaw` explicitly.
    projectForkedCompression = (source: any, input: any, messages: any[]) =>
        projectForkedCompressionRaw(asJournalAuthority(source), input, messages)
    remapForkedState = (source: any, input: any, messages: any[], projection?: any) => {
        const converted = asJournalAuthority(source)
        return forkApi.remapForkedState(
            converted,
            input,
            messages,
            projection ?? projectForkedCompressionRaw(converted, input, messages),
        )
    }
})

function asJournalAuthority(source: any): any {
    if (source?.compressionOmissionAuthority === "journal") return source
    return convertUnmarkedFloor(source).state
}

/**
 * Render a restored fork target and return the message IDs the model would actually see.
 *
 * A carry-path assertion has to land HERE rather than on retired field names. The original
 * defect cleared journal authority while retaining a derived omission cache, so the target
 * dropped messages with no summary standing in. DD-13 removes that cache entirely; only the
 * rendered target view can prove that reduced carry actually restored the conversation.
 */
function renderTarget(restored: any, messageIds: string[]): string[] {
    const live: any = createSessionState()
    live.outputAuthority.legacyCompressedMessageIds = [...(restored.legacyCompressedMessageIds ?? [])]
    live.compressSummaries = restored.compressSummaries ?? []
    const records = composeLegacyCompressionJournal(restored)
    assert.ok(records.every((record: { kind: string }) => record.kind === "legacy-compress"), "these rendered carry controls use historical legacy blocks, not unwrapped exact records")
    live.outputAuthority.records = records
    live.outputAuthority.nextCompressBlockId = restored.nextCompressBlockId ?? 1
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

/** Replay the projection itself; target omissions are derived state, never a persisted cache. */
function projectedOmissionIds(projection: any, targetMessages: any[]): string[] {
    const raw = buildRawMessageIndex(targetMessages)
    const view = deriveCompressionView({
        journal: projection.compressJournal,
        legacyCompressedMessageIds: projection.legacyCompressedMessageIds,
        raw,
        commitSurvives: (commit: any) =>
            commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
    })
    return [...view.omittedMessageIds].sort()
}

/** Resume-side sibling of projectedOmissionIds, over the converted persisted source. */
function persistedOmissionIds(source: any, messages: any[]): string[] {
    const converted = asJournalAuthority(source)
    const raw = buildRawMessageIndex(messages)
    const view = deriveCompressionView({
        journal: composeLegacyCompressionJournal(converted),
        legacyCompressedMessageIds: converted.legacyCompressedMessageIds,
        raw,
        commitSurvives: (commit: any) =>
            commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
    })
    return [...view.omittedMessageIds].sort()
}

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

function sourceState(): any {
    return {
        sessionName: "source title",
        isSubAgent: true,
        agentName: "source-agent",
        ...makePreCutoverOutputSidecar({
            toolIds: ["call-copied", "call-dropped"],
            messageIds: ["msg-source-1", "msg-dropped"],
            origins: {
                "call-copied": { source: "extract-distill", originMessageId: "msg-source-1" },
                "call-dropped": { source: "prune", originMessageId: "msg-dropped" },
            },
            extractDistillReplacements: {
                "call-copied": "replacement mentioning msg-source-1 should not be regex rewritten",
                "call-dropped": "drop me",
            },
        }),
        compressSummaries: [
            {
                blockId: 1,
                anchorMessageId: "msg-source-1",
                summary: "keep source prose msg-source-1 verbatim",
            },
            { blockId: 2, anchorMessageId: "msg-dropped", summary: "drop me" },
        ],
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

async function writeHistoricalSidecar(id: string, state: unknown): Promise<void> {
    await fs.mkdir(ICM_DIR, { recursive: true })
    await fs.writeFile(join(ICM_DIR, `${id}.json`), JSON.stringify(state))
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
        info: { id: "msg-target-1", role: "assistant", time: { created: 222 } },
        // A real host tool part carries an `id`, and the revision remap resolves through it.
        // The bare `{type, callID}` this fixture used before could not express a commit
        // boundary at all, which is half of why F-1 was invisible to the suite.
        parts: [{ type: "tool", id: "part-target-1", callID: "call-copied", tool: "read", state: { status: "completed", input: {}, output: "original copied output" } }],
    },
]
const sourceMessages = [
    { info: { id: "msg-source-1", role: "assistant", time: { created: 111 } }, parts: [{ ...targetMessages[0].parts[0], id: "part-source-1" }] },
    { info: { id: "msg-dropped", role: "assistant", time: { created: 333 } }, parts: [{ type: "tool", id: "part-dropped", callID: "call-dropped", tool: "read", state: { status: "completed", input: {}, output: "original dropped output" } }] },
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

    it("drops a bare unbound epoch while preserving its dormant stats group and omitting transient identity", () => {
        const epoch = buildOrdinaryCounterEpoch({
            providerId: "anthropic",
            modelId: "source-alias",
            apiModelId: "claude-opus-5",
        })!
        const source: any = {
            ...sourceState(),
            ordinaryCounterEpoch: epoch,
            stats: { manageTokenCounter: 1, totalManageTokens: 2, counterEpoch: epoch },
            modelLimitsFor: {
                providerId: "anthropic",
                modelId: "request-alias",
                apiModelId: "claude-sonnet-5",
            },
            ordinaryReadingIdentity: {
                providerId: "anthropic",
                modelId: "source-alias",
                apiModelId: "claude-opus-5",
            },
        }

        const remapped: any = remapForkedState(source, payload, targetMessages)

        assert.equal(remapped.ordinaryCounterEpoch, undefined)
        assert.equal(remapped.acceptedReadingBinding, undefined)
        assert.equal(remapped.stats.counterEpoch, epoch)
        assert.equal("modelLimitsFor" in remapped, false)
        assert.equal("ordinaryReadingIdentity" in remapped, false)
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

        assert.equal("messageIds" in remapped.manage, false, "fork writes no derived flat cache")
        assert.deepEqual(remapped.legacyCompressedMessageIds, ["msg-target-1"])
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
        // Beyond the Addendum §6.5 census (a plain assignment, not an object-literal seed) but
        // the same class of non-empty legacy byte-spelling — routed through the same helper.
        disk.manage.toolIds = makePreCutoverOutputSidecar({ toolIds: ["disk-call"] }).manage!.toolIds
        await writeHistoricalSidecar("source-live", disk)

        const live = createSessionState()
        live.sessionId = "source-live"
        seedCurrentOutputRepresentation(live, { callId: "live-call" })
        seedCurrentLegacyBlocks(live, [
            {
                blockId: 1,
                anchorMessageId: "msg-source-1",
                summary: "[Compressed conversation block b1]\n\nlive legacy bridge",
            },
        ], ["msg-source-1"])
        const sessions = new Map([["source-live", live]])
        const raw = [...sourceMessages, { info: { id: "live-parent", role: "assistant", time: { created: 444 } }, parts: [{ type: "tool", id: "live-part", callID: "live-call", tool: "read", state: { status: "completed", input: {}, output: "live raw" } }] }]
        const snapshot = await snapshotSourceState("source-live", sessions, noopLogger, raw)

        assert.deepEqual(Object.keys(snapshot.graph.outputs.revisions), ["live-call"])
        assert.equal(snapshot.outputRepresentationAuthority, "journal")
        assert.equal("messageIds" in snapshot.session.manage, false)
        assert.deepEqual(
            snapshot.graph.legacyCompressedMessageIds,
            ["msg-source-1"],
            "the live unmarked non-bounded source converts to literal L",
        )
    })

    it("handler writes the target sidecar through the normal atomic persistence path", async () => {
        await writeHistoricalSidecar("source-handler", sourceState())
        const client = { session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "source-handler" ? sourceMessages : targetMessages }) } }
        const handler = createSessionForkedHandler(client, new Map(), noopLogger)

        await handler({
            ...payload,
            sourceSessionID: "source-handler",
            targetSessionID: "target-handler",
        })

        assert.equal(existsSync(join(ICM_DIR, "target-handler.json")), true)
        const restored = await loadSessionState("target-handler", noopLogger, targetMessages)
        assert.deepEqual(Object.keys(restored.graph.outputs.revisions), ["call-copied"])
        assert.equal("messageIds" in restored.session.manage, false, "restore invents no flat cache")
        assert.deepEqual(restored.graph.legacyCompressedMessageIds, ["msg-target-1"])
        assert.equal("enrolledContextAwareness" in restored.session, false)
    })

    it("DD-13 item 17: read-side conversion leaves the source sidecar byte-identical", async () => {
        const sourceId = "source-conversion-purity"
        await writeHistoricalSidecar(sourceId, sourceState())
        const sourcePath = join(ICM_DIR, `${sourceId}.json`)
        const digest = (bytes: Buffer): string =>
            createHash("sha256").update(bytes).digest("hex")
        const before = await fs.readFile(sourcePath)

        const converted = await snapshotSourceState(sourceId, new Map(), noopLogger, sourceMessages)

        const after = await fs.readFile(sourcePath)
        assert.equal(digest(after), digest(before), "fork conversion never rewrites source bytes")
        assert.equal(converted.outputRepresentationAuthority, "journal")
        assert.equal("messageIds" in converted.session.manage, false)
        assert.deepEqual(converted.graph.legacyCompressedMessageIds, [
            "msg-source-1",
            "msg-dropped",
        ])
    })

    it("DD-13 source gate removes every fork-local flat/repair authority", async () => {
        const source = await fs.readFile(join(process.cwd(), "lib", "fork.ts"), "utf8")
        for (const retired of [
            "viewRepairMessageIds",
            "manageMessageIds",
            "collectLegacyExactAncestry",
            "legacyFloorDemoted",
        ]) {
            assert.equal(source.includes(retired), false, `${retired} must stay deleted from fork.ts`)
        }
        assert.equal(
            /manage\s*\.\s*messageIds/.test(source),
            false,
            "fork.ts must never restore a live flat-field writer",
        )
        assert.equal(
            /manage\s*\?\.\s*messageIds/.test(source),
            false,
            "optional chaining must not bypass the retired flat-field gate",
        )
        assert.equal(
            /\bmessageIds\s*:/.test(source),
            false,
            "fork.ts must never restore a flat member on its persisted projection",
        )
        assert.match(source, /collectExactAncestryOmissions/)
        assert.match(source, /convertUnmarkedFloor/)
    })

    it("DD-14 target L is unique and contains only target-coordinate message IDs", () => {
        const source = sourceState()
        const projection = projectForkedCompression(source, payload, targetMessages)
        const remapped: any = remapForkedState(source, payload, targetMessages, projection)

        remapped.legacyCompressedMessageIds = ["msg-target-1", "msg-target-1"]
        let hard = verifyRemappedState(remapped, payload, targetMessages, source, projection).hard
        assert.match(hard.join(" "), /legacyCompressedMessageIds contains duplicate IDs/)

        remapped.legacyCompressedMessageIds = ["msg-source-1"]
        hard = verifyRemappedState(remapped, payload, targetMessages, source, projection).hard
        assert.match(
            hard.join(" "),
            /legacyCompressedMessageIds contains source message ID msg-source-1/,
        )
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
        await writeHistoricalSidecar("source-backup", sourceState())
        const existing = createSessionState()
        seedCurrentOutputRepresentation(existing, { callId: "call-copied" })
        existing.stats.totalManageTokens = 999
        assert.equal(await savePersistedSessionState("target-backup", snapshotPersistedSessionState(existing), noopLogger, { raw: targetMessages }), true)
        const originalTarget = await fs.readFile(join(ICM_DIR, "target-backup.json"))
        const client = { session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "source-backup" ? sourceMessages : targetMessages }) } }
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
        const backup = files.find((file) => file.startsWith("target-backup.json.") && file.endsWith(".bak"))!
        assert.deepEqual(await fs.readFile(join(ICM_DIR, backup)), originalTarget, "backup retains exact previous target bytes")
        const restored = await loadSessionState("target-backup", noopLogger, targetMessages)
        assert.deepEqual(Object.keys(restored.graph.outputs.revisions), ["call-copied"])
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
        state.manage = {
            toolIds: state.manage.toolIds,
            origins: state.manage.origins,
            revisions: sourceRevisions(),
        }
        // A marked current-era legacy floor can arise from a post-authority CB-3 commit without
        // union-demoting old flat input. It is therefore safe for the partial-fork controls below
        // and must not trigger DD-14 merely because its journal contains a legacy record.
        state.compressionOmissionAuthority = "journal"
        state.compressJournal = [legacyRecord(1, "msg-source-1")]
        // Keep the source's only block-producing record carried. The second base summary would
        // compose into an unmappable legacy record and correctly trigger DD-14 Rule S, defeating
        // the ordinary-carry controls below for a reason unrelated to what they test. The floor's
        // unmapped `msg-dropped` remains an ownerless orphan and proves that orphan L alone does
        // not trigger reduced carry when every record crosses.
        state.compressSummaries = [state.compressSummaries[0]]
        state.legacyCompressedMessageIds = [...FLOOR]
        state.nextCompressBlockId = 3
        return state
    }

    /**
     * CP-ctx-050 FT-15 — a GRAPH-VALID source holding one carried record whose identity cannot
     * be expressed in the target.
     *
     * This exists because CP-ctx-050 C-2 removed the trigger these tests used to rely on. An
     * absent `forkPoint` used to mean "no lineage hop can be authenticated" and forced reduced
     * carry; it now means "whole-session fork", which is the ordinary successful case. A genuine
     * unprojectable identity is therefore needed to reach the fallback at all.
     *
     * The record's commit and authored key BOTH remap — so it survives the copied prefix and is
     * carried rather than legitimately dropped — while its anchor names a message the fork did
     * not copy. That is precisely §5.2's distinction: a dropped record needs no anchor, a carried
     * one does, and synthesizing it would fabricate evidence.
     */
    function unprojectableExactRecord(): any {
        const record: any = {
            kind: "exact-compress",
            authoredKey: {
                messageOrdinal: 0,
                messageCreatedAt: 111,
                messageId: "msg-source-1",
                partIndex: 0,
                partId: "part-source-1",
                callId: "call-copied",
            },
            selectedSourceMessageIds: [],
            removableMessageIds: [],
            omittedMessageIds: [],
            retainedMessageIds: [],
            marginallyNewlyOmittedMessageIds: [],
            inducedOutputIds: [],
            createdBlockId: 2,
            // The one unmappable identity. Everything else about the record is expressible.
            anchorMessageId: "msg-dropped",
            storedSummary: "[Compressed conversation block b2]\n\nunprojectable",
            consumedBlocks: [],
            preserveEvidence: [],
            commit: {
                kind: "tool-call",
                messageId: "msg-source-1",
                partId: "part-source-1",
                callId: "call-copied",
            },
            originProof: { kind: "bound-candidate", originBoundFingerprint: "origin-b2" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
        }
        return { ...record, recordIntegrityFingerprint: recomputeRecordIntegrity(record) }
    }

    function unprojectableSource(): any {
        const state = v4Source()
        state.compressJournal = [...state.compressJournal, unprojectableExactRecord()]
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
        assert.equal(remapped.persistedVersion, 6, "the explicitly legacy remapper emits frozen v6, not the current writer's envelope")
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
        // EXACT equality, not `length > 0` (S-3) — and this is the PARTIAL-fork arm of that
        // check. `v4Payload` carries a `forkPoint`, yet the boundary the hop must name is the
        // last message actually COPIED, derived from the maps and target order. A
        // nonempty-string assertion would pass just as happily over the excluded marker, which
        // is the exact defect C-2 repaired.
        assert.equal(
            forked.forkLineage[0].sourceForkBoundary.mappingFingerprint,
            computeForkMappingFingerprint({
                sourceSessionId: "source",
                targetSessionId: "target",
                sourceForkBoundary: { lastCopiedMessageId: "msg-source-1" },
                messageIDMap: v4Payload.messageIDMap,
                partIDMap: v4Payload.partIDMap,
                copiedCallIDs: v4Payload.copiedCallIDs,
            }),
        )
        // Immutable across forks (§4.11) — while the CURRENT integrity legitimately moves,
        // because the anchor was remapped and a hop was appended.
        assert.deepEqual(forked.originProof, before.originProof)
        assert.notEqual(forked.recordIntegrityFingerprint, before.recordIntegrityFingerprint)
        assert.equal(forked.anchorMessageId, "msg-target-1")
        // Numeric graph and summary bytes are preserved verbatim.
        assert.equal(forked.createdBlockId, before.createdBlockId)
        assert.equal(forked.storedSummary, before.storedSummary)
    })

    it("CP-ctx-050 C-3: an exact-compress record is now PROJECTED, not refused", () => {
        // This assertion is inverted from what it was, and the inversion IS the CP. The former
        // behaviour — "source carries N record(s) this fork cannot express (exact-compress)" —
        // was the unbuilt half of §4.11 encoded as a refusal, and it fired on every ordinary
        // post-v4 source.
        const source = v4Source()
        const legacy = source.compressJournal[0]
        // A stacked compression: b2 CONSUMES the legacy b1 and takes over its anchor. Giving b2
        // the same anchor without the edge would leave two ACTIVE blocks on one anchor, which
        // CJ-4.4 correctly fails closed on — so the edge is what makes this a valid graph, and
        // it exercises consumed-anchor remapping at the same time.
        const exact: any = {
            ...unprojectableExactRecord(),
            anchorMessageId: "msg-source-1",
            storedSummary: "[Compressed conversation block b2]\n\nstacked over b1",
            consumedBlocks: [
                {
                    blockId: 1,
                    producerKind: "legacy-compress",
                    anchorMessageId: "msg-source-1",
                    storedSummaryFingerprint: computeStoredSummaryFingerprint(legacy.storedSummary),
                },
            ],
            recordIntegrityFingerprint: "",
        }
        source.compressJournal = [legacy, { ...exact, recordIntegrityFingerprint: recomputeRecordIntegrity(exact) }]

        const remapped: any = remapForkedState(source, v4Payload, targetMessages)
        const result = verifyRemappedState(remapped, v4Payload, targetMessages, source)

        assert.deepEqual(result.hard, [])
        assert.deepEqual(result.compressionCarry, [], "an exact record no longer defeats the carry")
        const kinds = remapped.compressJournal.map((record: any) => record.kind).sort()
        assert.deepEqual(
            kinds,
            ["exact-compress", "legacy-compress"],
            "both grades carry under marked durable authority",
        )
    })

    it("CP-ctx-050 C-2: a whole-session fork with no forkPoint carries its legacy view", () => {
        // The former refusal — "the fork boundary is absent, so no lineage hop can be
        // authenticated" — treated the EXCLUSIVE `forkPoint`'s legitimate absence as missing
        // evidence. A whole-session fork copies everything, so the maps and target order are the
        // controlling evidence and the boundary is derivable.
        const source = v4Source()
        const remapped: any = remapForkedState(source, payload, targetMessages)
        const result = verifyRemappedState(remapped, payload, targetMessages, source)

        assert.deepEqual(result.hard, [])
        assert.deepEqual(result.compressionCarry, [], "an absent forkPoint is a whole fork, not missing evidence")
        assert.equal(remapped.compressJournal.length, 1, "the legacy view carries")
        assert.equal(
            remapped.compressJournal[0].forkLineage.at(-1).sourceForkBoundary.lastCopiedMessageId,
            "msg-source-1",
            "the hop names the real last copied SOURCE message, derived from the maps",
        )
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
        const failures: unknown[] = []
        const diagnosticLogger = { ...noopLogger, forSession() { return this }, error: (...args: unknown[]) => failures.push(args) }
        // CP-ctx-050: the trigger changed, the behaviour under test did not. Reduced carry is
        // now reached by a genuinely unprojectable carried identity (FT-15) rather than by an
        // absent `forkPoint`, which C-2 made an ordinary whole-session fork.
        await writeHistoricalSidecar("source-carry", unprojectableSource())
        const toasts: any[] = []
        const client = {
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "source-carry" ? sourceMessages : targetMessages }) },
            tui: {
                showToast: async (args: any) => {
                    toasts.push(args)
                },
            },
        }
        const handler = createSessionForkedHandler(client, new Map(), diagnosticLogger)

        // An unprojectable carried anchor → compression cannot be expressed → reduced carry.
        await handler({ ...v4Payload, forkPoint: "msg-dropped", sourceSessionID: "source-carry", targetSessionID: "target-carry" })

        const restored: any = await loadSessionState("target-carry", noopLogger, targetMessages)
        // The regression this pins is the OLD behaviour: no sidecar at all, so the target lost
        // manage.toolIds, revisions, extract-distill replacements, withholding metadata, stats
        // and the baseline as collateral for a compression problem none of them share — while
        // the compression outcome was identical either way.
        assert.ok(restored, `a sidecar IS written now: ${JSON.stringify(failures)}`)
        assert.deepEqual(restored.graph.records, [], "compression is dropped WHOLE, never partially")
        assert.deepEqual(restored.session.compressSummaries ?? [], [])
        assert.deepEqual(restored.graph.legacyCompressedMessageIds, [])
        assert.deepEqual(Object.keys(restored.graph.outputs.revisions), ["call-copied"])
        assert.ok(restored.graph.outputs.revisions["call-copied"].revisions.some((row: { representation: { text?: string } }) => row.representation.text))
        assert.deepEqual(restored.session.overflowWithheldCallIds, ["call-copied"])
        assert.equal(restored.session.stats.manageTokenCounter, 1)
        assert.equal(toasts.length, 1, "and it is announced, not silent")
        // CP-ctx-050 C-5b — consequence-first. The title now names what the user will FEEL
        // (an expanded context) rather than the internal artefact that was not carried.
        assert.match(toasts[0].body.title, /expanded context/)
        assert.doesNotMatch(
            toasts[0].body.message,
            /§4\.11|exact-compress|block-removal/,
            "record kinds and section references stay in the log, never in the toast",
        )

        // The retired replay cache must not be reconstructed while compression is dropped.
        assert.equal("messageIds" in restored.session.manage, false, "reduced carry writes no flat cache")

        // And the claim the toast actually makes, tested as a claim: the message the source
        // compressed away is present in the target's model view. Under the defect this array
        // came back EMPTY — msg-target-1 dropped, nothing injected in its place.
        assert.deepEqual(
            renderTarget({ compressJournal: [], compressSummaries: [], legacyCompressedMessageIds: restored.graph.legacyCompressedMessageIds }, ["msg-target-1"]),
            ["msg-target-1"],
            "conversation compressed in the original session appears here in full",
        )

        // The carried count was denominated against the COMPRESSED source view. Dropping
        // compression makes strictly more content render, so reusing it would project against
        // a view that no longer exists — stale-LOW, the one direction transport cannot absorb.
        assert.equal(
            restored.session.contextAwareness?.postManagementBaseline,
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
            // CP-ctx-050: reduced carry is reached through an unprojectable carried identity
            // now that an absent `forkPoint` is an ordinary whole-session fork (C-2).
            await writeHistoricalSidecar("source-fp", unprojectableSource())
            const sourceView = [sourceMessages[0], ...targetView().slice(1), sourceMessages[1]]
            const client = {
                // The SAME conversation the projection below reads, so arming and consumption
                // describe one view rather than two.
                session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "source-fp" ? sourceView : targetView() }) },
                tui: { showToast: async () => {} },
            }
            const handler = createSessionForkedHandler(client, new Map(), noopLogger)
            // The absent `forkPoint` is NOT the cause and has not been since C-2 — it is an
            // ordinary whole-session fork. Reduced carry here comes from `unprojectableSource()`,
            // whose carried record needs an identity the copied prefix does not contain.
            await handler({ ...payload, forkPoint: "msg-dropped", messageIDMap: { ...payload.messageIDMap, "msg-restored": "msg-restored", "a-reading": "a-reading" }, partIDMap: { ...payload.partIDMap, prt_restored: "prt_restored" }, sourceSessionID: "source-fp", targetSessionID: "target-fp" })

            // The latch survives the sidecar round trip — which is the whole reason it is
            // persisted: the writer is the fork, the reader is a different session.
            const live: any = liveTarget(createSessionState())
            assert.ok(await restoreFromPersistence(live, "target-fp", noopLogger, targetView()), "the reduced-carry target must actually be durable")
            assert.equal(
                live.contextAwareness.inheritedReadingCutoff,
                200,
                "armed at the inherited reading's instant, and it survives the sidecar round trip",
            )

            const cfg = transportCfg()
            const messages = targetView()
            updateContextUsage(live, cfg, noopLogger, messages, new Set<string>(), false)

            // The property the control must see: the inherited reading remains usable as the
            // same-currency BASE, and is not usable as this projection's GROWTH ANCHOR.
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, true)

            // And the consequence that matters. Before this fix: base 1,010, projected ~4,040,
            // trigger 36,000, overflow SILENT while the restored body alone exceeds the
            // boundary (40,001 o200k tokens as this fixture landed; the figure is asserted
            // against the live counter above rather than trusted from this comment).
            const projection = projectOverflow(live, cfg, messages, new Set<string>())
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

            updateContextUsage(live, transportCfg(), noopLogger, targetView(), new Set<string>(), false)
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

            updateContextUsage(live, cfg, noopLogger, first, new Set<string>(), false)
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, true, "first: corrected")

            // Run the transport path the title claims, rather than inferring it. There is no
            // recoverable tool output in this fixture, so overflow must trigger and then fail
            // to prevent — the exact state in which the correction is still owed.
            const outcome = applyOverflowProtection(live, noopLogger, cfg, first, new Set<string>())
            assert.equal(outcome.triggered, true, "the projection crossed the trigger")
            assert.equal(outcome.outcome, "prevention-failed", "nothing recoverable to withhold")
            assert.equal(outcome.withheldCount ?? 0, 0)

            // The retry: identical messages, because that is what a request that could not be
            // made safe leaves behind.
            updateContextUsage(live, cfg, noopLogger, targetView(), new Set<string>(), false)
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

            updateContextUsage(live, cfg, noopLogger, messages, new Set<string>(), false)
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

            updateContextUsage(live, cfg, noopLogger, messages, new Set<string>(), false)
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
            updateContextUsage(live, cfg, noopLogger, earned, new Set<string>(), false)
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, false, "earned: anchored")

            // 2. Revert deletes the earned assistants, re-exposing the inherited reading.
            const reverted = targetView()
            assert.equal(
                requiresFullCurrentViewProjection(live, reverted),
                true,
                "the correction RETURNS — evidence was never destroyed to begin with",
            )

            updateContextUsage(live, cfg, noopLogger, reverted, new Set<string>(), false)
            assert.equal(live.overflowBoundEffects.fullProjectionRequired, true, "reverted: corrected")

            const projection = projectOverflow(live, cfg, reverted, new Set<string>())
            assert.ok(projection, "the reverted view projects")
            assert.ok(
                projection.projected > projection.triggerThreshold,
                `restored source is counted again (projected ${projection.projected} vs trigger ${projection.triggerThreshold})`,
            )

            // 3. And it self-heals in the other direction too, with no re-arm path.
            updateContextUsage(live, cfg, noopLogger, withNewReading(), new Set<string>(), false)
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
            updateContextUsage(
                live,
                transportCfg(),
                noopLogger,
                descendantMessages,
                new Set<string>(),
                false,
            )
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

            updateContextUsage(live, cfg, noopLogger, messages, new Set<string>(), false)
            preflightOverflowAccounting(live, cfg, noopLogger, messages)
            assert.equal(
                live.overflowBoundEffects.fullProjectionRequired,
                false,
                "precondition: the enrolled transition never ran, so nothing set the flag",
            )

            const projection = projectOverflow(live, cfg, messages, new Set<string>())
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

        assert.equal("messageIds" in remapped.manage, false, "no derived flat cache is persisted")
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
        await writeHistoricalSidecar("source-loud", sourceState())
        const toasts: any[] = []
        const client = {
            // The target lacks the copied call, so checkCallIDs fails → `hard` → total refusal.
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "source-loud" ? sourceMessages : [{ ...targetMessages[0], parts: [] }] }) },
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
        // CP-ctx-050 C-5a — consequence-first wording; the source-untouched reassurance is
        // preserved, and the joined internal reasons moved to `detail.errors`.
        assert.match(toasts[0].body.message, /The original session is untouched/)
        assert.match(toasts[0].body.title, /starts without inherited ICM state/)
        assert.doesNotMatch(
            toasts[0].body.message,
            /contains|non-target|callID/,
            "raw verification reasons stay in the structured log",
        )
    })

    it("a pre-v4 source's unjournaled summaries fork as composed legacy records", () => {
        // Positive control for the fail-closed checks above: they must not fire on the
        // ordinary pre-v4-content fork, or every legacy fork would start refusing to write.
        //
        // CP-ctx-050 DD-4 changed WHAT such a source carries. Projection composes the source
        // journal through `composeCompressionJournal`, the same view the live renderer consumes,
        // so a summary with no record of its own arrives as an explicitly legacy-grade record and
        // is carried as one. Previously the journal was left empty and only the flat
        // `compressSummaries` cache was mapped — which is the independently-mapped-cache shape
        // this CP removes.
        const source = sourceState()
        const remapped: any = remapForkedState(source, payload, targetMessages)
        assert.deepEqual(verifyRemappedState(remapped, payload, targetMessages, source).hard, [])

        assert.equal(remapped.compressJournal.length, 1, "the mappable summary is journaled")
        assert.equal(remapped.compressJournal[0].kind, "legacy-compress")
        assert.equal(remapped.compressJournal[0].anchorMessageId, "msg-target-1")
        // A bridged record arrives with an EMPTY migration origin proof, which the persisted
        // load validator rejects outright — so the projection must seal it rather than merely
        // recompute its current integrity, or the target could not load the file it was written.
        assert.ok(
            remapped.compressJournal[0].originProof.originMigrationFingerprint.length > 0,
            "the bridged record is sealed, so the target sidecar can be loaded back",
        )
        assert.ok(remapped.compressJournal[0].recordIntegrityFingerprint.length > 0)
        // The unmappable second summary is a legitimate drop, not a carry failure.
        assert.equal(remapped.compressSummaries.length, 1)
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

// ============================================================================
// CP-ctx-050 — Fork Managed-View Continuity (FT-1 … FT-27)
// ============================================================================

describe("CP-ctx-050 fork managed-view continuity", () => {
    /**
     * Eight target messages: five content messages and three commit-bearing ones. The extra
     * breadth over the older fixture is what lets records hold DISTINCT anchors — CJ-4.4 fails
     * closed on two active blocks sharing one, so a one-message fixture cannot express an
     * ordinary multi-record source at all.
     */
    function wideTarget(): any[] {
        return [
            { info: { id: "t1", sessionID: "tgt", time: { created: 10 } }, parts: [{ id: "pt1", type: "text" }] },
            {
                info: { id: "t2", sessionID: "tgt", time: { created: 20 } },
                parts: [{ id: "pt2", type: "tool", callID: "call-a" }],
            },
            {
                info: { id: "t3", sessionID: "tgt", time: { created: 30 } },
                parts: [{ id: "pt3", type: "tool", callID: "call-b" }],
            },
            { info: { id: "t4", sessionID: "tgt", time: { created: 40 } }, parts: [{ id: "pt4", type: "text" }] },
            { info: { id: "t5", sessionID: "tgt", time: { created: 50 } }, parts: [{ id: "pt5", type: "text" }] },
            {
                info: { id: "tc1", sessionID: "tgt", time: { created: 60 } },
                parts: [{ id: "ptc1", type: "tool", callID: "call-c1" }],
            },
            {
                info: { id: "tc2", sessionID: "tgt", time: { created: 70 } },
                parts: [{ id: "ptc2", type: "tool", callID: "call-c2" }],
            },
            {
                info: { id: "tc3", sessionID: "tgt", time: { created: 80 } },
                parts: [{ id: "ptc3", type: "tool", callID: "call-c3" }, { id: "ptc4", type: "tool", callID: "call-c4" }],
            },
        ].map((message) => ({
            ...message, info: { ...message.info, role: "assistant" },
            parts: message.parts.map((part) => part.type === "text"
                ? { ...part, text: "original text" }
                : { ...part, tool: "read", state: { status: "completed", input: {}, output: "original tool body" } }),
        }))
    }

    /** The same conversation in SOURCE coordinates, for the view-equality comparison (FT-24). */
    function wideSource(): any[] {
        return wideTarget().map((msg) => {
            const sourceId = String(msg.info.id).replace(/^t/, "s")
            return {
                info: { ...msg.info, id: sourceId, sessionID: "src" },
                parts: msg.parts.map((part: any) => ({ ...part, id: String(part.id).replace(/^pt/, "ps") })),
            }
        })
    }

    const MESSAGE_MAP: Record<string, string> = {
        s1: "t1",
        s2: "t2",
        s3: "t3",
        s4: "t4",
        s5: "t5",
        sc1: "tc1",
        sc2: "tc2",
        sc3: "tc3",
    }
    const PART_MAP: Record<string, string> = {
        ps1: "pt1",
        ps2: "pt2",
        ps3: "pt3",
        ps4: "pt4",
        ps5: "pt5",
        psc1: "ptc1",
        psc2: "ptc2",
        psc3: "ptc3",
        psc4: "ptc4",
    }
    const CALLS = ["call-a", "call-b", "call-c1", "call-c2", "call-c3", "call-c4"]

    /** Whole-session fork: no `forkPoint`, everything copied. */
    const widePayload: any = {
        sourceSessionID: "src",
        targetSessionID: "tgt",
        messageIDMap: { ...MESSAGE_MAP },
        partIDMap: { ...PART_MAP },
        copiedCallIDs: [...CALLS],
    }

    /** A partial fork keeps only a prefix of the maps and of target raw. */
    function partialPayload(keepMessages: string[], keepCalls: string[]): any {
        const messageIDMap: Record<string, string> = {}
        for (const id of keepMessages) messageIDMap[id] = MESSAGE_MAP[id]
        const partIDMap: Record<string, string> = {}
        for (const [sourcePart, targetPart] of Object.entries(PART_MAP)) {
            const owner = sourcePart.replace(/^ps/, "s").replace(/^sc/, "sc")
            if (keepMessages.includes(owner)) partIDMap[sourcePart] = targetPart
        }
        return {
            sourceSessionID: "src",
            targetSessionID: "tgt",
            // A partial fork's marker is EXCLUSIVE, and naming one here is what proves the
            // projection no longer authenticates it as the last copied message.
            forkPoint: "sc3",
            messageIDMap,
            partIDMap,
            copiedCallIDs: keepCalls,
        }
    }

    function partialTarget(keepMessages: string[]): any[] {
        const wanted = new Set(keepMessages.map((id) => MESSAGE_MAP[id]))
        return wideTarget().filter((msg) => wanted.has(msg.info.id))
    }

    const TOOL_COMMIT = (messageId: string, partId: string, callId: string) => ({
        kind: "tool-call",
        messageId,
        partId,
        callId,
    })

    function sealExact(record: any): any {
        return { ...record, recordIntegrityFingerprint: recomputeRecordIntegrity({ ...record, recordIntegrityFingerprint: "" }) }
    }

    function exactRec(over: any): any {
        return sealExact({
            kind: "exact-compress",
            authoredKey: {
                messageOrdinal: 5,
                messageCreatedAt: 60,
                messageId: "sc1",
                partIndex: 0,
                partId: "psc1",
                callId: "call-c1",
            },
            selectedSourceMessageIds: [],
            removableMessageIds: [],
            omittedMessageIds: [],
            retainedMessageIds: [],
            marginallyNewlyOmittedMessageIds: [],
            inducedOutputIds: [],
            createdBlockId: 1,
            anchorMessageId: "s1",
            storedSummary: `[Compressed conversation block b${over.createdBlockId ?? 1}]\n\nexact body`,
            consumedBlocks: [],
            preserveEvidence: [],
            commit: TOOL_COMMIT("sc1", "psc1", "call-c1"),
            originProof: { kind: "bound-candidate", originBoundFingerprint: `origin-b${over.createdBlockId ?? 1}` },
            forkLineage: [],
            recordIntegrityFingerprint: "",
            ...over,
        })
    }

    function legacyRec(over: any): any {
        return sealExact({
            kind: "legacy-compress",
            createdBlockId: 1,
            anchorMessageId: "s1",
            storedSummary: `[Compressed conversation block b${over.createdBlockId ?? 1}]\n\nlegacy body`,
            commit: { kind: "legacy-unanchored" },
            originProof: { kind: "legacy-migration", originMigrationFingerprint: `migration-b${over.createdBlockId ?? 1}` },
            forkLineage: [],
            recordIntegrityFingerprint: "",
            ...over,
        })
    }

    function removalRec(over: any): any {
        return sealExact({
            kind: "block-removal",
            authoredKey: {
                messageOrdinal: 6,
                messageCreatedAt: 70,
                messageId: "sc2",
                partIndex: 0,
                partId: "psc2",
                callId: "call-c2",
            },
            createdBlockId: 9,
            consumedBlocks: [],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
            originProof: { kind: "bound-candidate", originBoundFingerprint: "origin-removal" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
            ...over,
        })
    }

    function edgeTo(producer: any): any {
        return {
            blockId: producer.createdBlockId,
            producerKind: producer.kind,
            anchorMessageId: producer.anchorMessageId,
            storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
        }
    }

    /**
     * A persisted source shell carrying only what the compression projection reads.
     *
     * `manage` is MERGED rather than replaced, and the region stores are always present: they are
     * required from v6 (`persistence.ts`'s "REQUIRED, NOT OPTIONAL" contract), so a `manage`
     * override that dropped them would produce a fixture the loader refuses — a fixture defect
     * that reads as a fork failure.
     */
    function wideSourceState(over: any = {}): any {
        const { manage, ...rest } = over
        return {
            manage: {
                toolIds: [],
                messageIds: [],
                origins: {},
                regionEvidence: {},
                regionRevisions: {},
                ...(manage ?? {}),
            },
            compressSummaries: [],
            compressJournal: [],
            legacyCompressedMessageIds: [],
            nextCompressBlockId: 20,
            extractDistillReplacements: {},
            overflowWithheldCallIds: [],
            overflowWithheldOutputs: {},
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            persistedVersion: 6,
            lastUpdated: "2026-01-01T00:00:00.000Z",
            ...rest,
        }
    }

    /** Four independent exact records with distinct anchors and distinct commits. */
    function fourExactRecords(): any[] {
        return [
            exactRec({
                createdBlockId: 1,
                anchorMessageId: "s1",
                selectedSourceMessageIds: ["s2"],
                removableMessageIds: ["s2"],
                omittedMessageIds: ["s2"],
                marginallyNewlyOmittedMessageIds: ["s2"],
                commit: TOOL_COMMIT("sc1", "psc1", "call-c1"),
            }),
            exactRec({
                createdBlockId: 2,
                anchorMessageId: "s3",
                selectedSourceMessageIds: ["s4"],
                removableMessageIds: ["s4"],
                omittedMessageIds: ["s4"],
                marginallyNewlyOmittedMessageIds: ["s4"],
                commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
                authoredKey: {
                    messageOrdinal: 6,
                    messageCreatedAt: 70,
                    messageId: "sc2",
                    partIndex: 0,
                    partId: "psc2",
                    callId: "call-c2",
                },
            }),
            exactRec({
                createdBlockId: 3,
                anchorMessageId: "s5",
                commit: TOOL_COMMIT("sc3", "psc3", "call-c3"),
                authoredKey: {
                    messageOrdinal: 7,
                    messageCreatedAt: 80,
                    messageId: "sc3",
                    partIndex: 0,
                    partId: "psc3",
                    callId: "call-c3",
                },
            }),
            exactRec({
                createdBlockId: 4,
                anchorMessageId: "sc1",
                // Exact records require an exact boundary. On this single-part prefix,
                // request-tail preserves the original part-survival obligation.
                commit: { kind: "request-tail", messageId: "s5", messageCreatedAt: 50, tailPartId: "ps5", tailPartIndex: 0, orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(["ps5"]) },
                authoredKey: {
                    messageOrdinal: 7,
                    messageCreatedAt: 80,
                    messageId: "sc3",
                    partIndex: 1,
                    partId: "psc4",
                    callId: "call-c4",
                },
            }),
        ]
    }

    // ---------------------------------------------------------------- FT-1
    it("FT-1: a whole-session fork with four exact records and no forkPoint carries all of them", () => {
        const source = wideSourceState({
            compressJournal: fourExactRecords(),
            manage: { toolIds: [], messageIds: ["s2", "s4"], origins: {} },
        })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        assert.deepEqual(projection.reasons, [])
        assert.equal(projection.compressJournal.length, 4, "every record carries")
        assert.deepEqual(
            projection.compressSummaries.map((summary: any) => summary.blockId),
            [1, 2, 3, 4],
            "active blocks in stable numeric order",
        )
        assert.deepEqual(
            projection.compressSummaries.map((summary: any) => summary.anchorMessageId),
            ["t1", "t3", "t5", "tc1"],
            "every anchor is a TARGET coordinate",
        )
        assert.deepEqual(
            projectedOmissionIds(projection, wideTarget()),
            ["t2", "t4"],
            "omissions are replayed and remapped without a persisted cache",
        )
    })

    // ---------------------------------------------------------------- FT-2
    it("FT-2: a whole-session legacy-only fork derives the real copied boundary", () => {
        const source = wideSourceState({
            compressJournal: [legacyRec({ createdBlockId: 1, anchorMessageId: "s1" })],
            legacyCompressedMessageIds: ["s2"],
            manage: { toolIds: [], messageIds: ["s2"], origins: {} },
        })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        // The last copied SOURCE message, derived by inverting the map and scanning target order
        // backwards — never the excluded `forkPoint`, which a whole fork does not even carry.
        assert.equal(projection.lastCopiedSourceMessageId, "sc3")
        const hop = projection.compressJournal[0].forkLineage.at(-1)
        assert.equal(hop.sourceForkBoundary.lastCopiedMessageId, "sc3")
        // EXACT equality, not `length > 0` (S-3). A nonempty-string assertion passes for any
        // fingerprint whatever — including one computed over the wrong boundary or a partial
        // map, which is precisely the defect FMC-6 exists to prevent. Recomputing it here binds
        // the hop to THIS fork's boundary and to the COMPLETE message/part/call evidence.
        assert.equal(
            hop.sourceForkBoundary.mappingFingerprint,
            computeForkMappingFingerprint({
                sourceSessionId: "src",
                targetSessionId: "tgt",
                sourceForkBoundary: { lastCopiedMessageId: "sc3" },
                messageIDMap: widePayload.messageIDMap,
                partIDMap: widePayload.partIDMap,
                copiedCallIDs: widePayload.copiedCallIDs,
            }),
            "the hop is authenticated over the derived boundary and the whole map",
        )
        assert.deepEqual(projection.legacyCompressedMessageIds, ["t2"], "the legacy view carries")
    })

    // ------------------------------------------------------------ FT-3/FT-4
    it("FT-3/FT-4: a partial fork drops post-boundary records and keeps pre-boundary ones", () => {
        const records = [
            exactRec({
                createdBlockId: 1,
                anchorMessageId: "s1",
                selectedSourceMessageIds: ["s2"],
                removableMessageIds: ["s2"],
                omittedMessageIds: ["s2"],
                marginallyNewlyOmittedMessageIds: ["s2"],
                commit: TOOL_COMMIT("sc1", "psc1", "call-c1"),
            }),
            // Authored later: its commit message is NOT in the copied prefix below.
            exactRec({
                createdBlockId: 2,
                anchorMessageId: "s3",
                selectedSourceMessageIds: ["s4"],
                removableMessageIds: ["s4"],
                omittedMessageIds: ["s4"],
                marginallyNewlyOmittedMessageIds: ["s4"],
                commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
                authoredKey: {
                    messageOrdinal: 6,
                    messageCreatedAt: 70,
                    messageId: "sc2",
                    partIndex: 0,
                    partId: "psc2",
                    callId: "call-c2",
                },
            }),
        ]
        const source = wideSourceState({
            compressJournal: records,
            manage: { toolIds: [], messageIds: ["s2", "s4"], origins: {} },
        })

        // AFTER b1's commit but BEFORE b2's: sc1 is copied, sc2 is not.
        const keep = ["s1", "s2", "s3", "s4", "s5", "sc1"]
        const projection: any = projectForkedCompression(
            source,
            partialPayload(keep, ["call-a", "call-b", "call-c1"]),
            partialTarget(keep),
        )

        assert.equal(projection.outcome, "carried")
        assert.deepEqual(projection.reasons, [], "a post-boundary record is a legitimate drop, not a failure")
        assert.deepEqual(
            projection.compressJournal.map((record: any) => record.createdBlockId),
            [1],
            "FT-4: the pre-commit record survives; FT-3: the post-commit one drops",
        )
        const omissions = projectedOmissionIds(projection, partialTarget(keep))
        assert.deepEqual(omissions, ["t2"], "the dropped record's omission does NOT linger")
        assert.equal(
            omissions.includes("t4"),
            false,
            "the raw form returns for content the dropped record had suppressed",
        )
    })

    // ---------------------------------------------------------------- FT-5
    it("FT-5: a block removal creates no block, and skipping it restores the predecessor", () => {
        const producer = exactRec({ createdBlockId: 1, anchorMessageId: "s1" })
        const removal = removalRec({ createdBlockId: 9, consumedBlocks: [edgeTo(producer)] })
        const source = wideSourceState({ compressJournal: [producer, removal] })

        // After the removal's commit: the block stays removed.
        const after: any = projectForkedCompression(source, widePayload, wideTarget())
        assert.equal(after.outcome, "carried")
        assert.deepEqual(after.compressSummaries, [], "removal creates no block and the predecessor stays removed")
        assert.deepEqual(
            after.compressJournal.map((record: any) => record.kind).sort(),
            ["block-removal", "exact-compress"],
            "the removal record is projected, never converted to legacy or fabricated into a block",
        )
        assert.equal(
            "anchorMessageId" in after.compressJournal.find((r: any) => r.kind === "block-removal"),
            false,
            "a removal anchors nothing and none is invented",
        )

        // Before the removal's commit: the predecessor comes back.
        const keep = ["s1", "s2", "s3", "s4", "s5", "sc1"]
        const before: any = projectForkedCompression(
            source,
            partialPayload(keep, ["call-a", "call-b", "call-c1"]),
            partialTarget(keep),
        )
        assert.deepEqual(
            before.compressSummaries.map((summary: any) => summary.blockId),
            [1],
            "skipping the removal reactivates its consumed predecessor",
        )
    })

    // ---------------------------------------------------------------- FT-6
    it("FT-6: consumed-edge anchors are remapped, and no predecessor is resurrected", () => {
        const producer = legacyRec({ createdBlockId: 1, anchorMessageId: "s1" })
        const consumer = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s1",
            consumedBlocks: [edgeTo(producer)],
            commit: TOOL_COMMIT("sc1", "psc1", "call-c1"),
        })
        const source = wideSourceState({ compressJournal: [producer, consumer] })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        const carriedConsumer = projection.compressJournal.find((r: any) => r.createdBlockId === 2)
        assert.equal(
            carriedConsumer.consumedBlocks[0].anchorMessageId,
            "t1",
            "the edge anchor is a TARGET coordinate — the masked defect this repairs",
        )
        assert.equal(carriedConsumer.consumedBlocks[0].blockId, 1, "the numeric edge identity is unchanged")
        assert.deepEqual(
            projection.compressSummaries.map((summary: any) => summary.blockId),
            [2],
            "the consumed predecessor does not render beside its successor",
        )
    })

    // ---------------------------------------------------------------- FT-7
    it("FT-7: request-tail and tool-call commit variants survive against target raw", () => {
        const tailCommit = {
            kind: "request-tail",
            messageId: "sc1",
            messageCreatedAt: 60,
            tailPartId: "psc1",
            tailPartIndex: 9,
            orderedPartIdsFingerprint: "stale-source-fingerprint",
        }
        const source = wideSourceState({
            compressJournal: [
                exactRec({ createdBlockId: 1, anchorMessageId: "s1", commit: tailCommit }),
                exactRec({ createdBlockId: 2, anchorMessageId: "s3", commit: TOOL_COMMIT("sc2", "psc2", "call-c2") }),
            ],
        })

        const target = wideTarget()
        const projection: any = projectForkedCompression(source, widePayload, target)
        assert.equal(projection.outcome, "carried")

        const raw = buildRawMessageIndex(target)
        for (const record of projection.compressJournal) {
            assert.equal(
                commitSurvives(record.commit, raw, computeOrderedPartIdsFingerprint),
                true,
                `commit of b${record.createdBlockId} must survive against target raw`,
            )
        }
        const tail = projection.compressJournal.find((r: any) => r.createdBlockId === 1).commit
        assert.equal(tail.tailPartId, "ptc1")
        assert.equal(tail.tailPartIndex, 0, "recomputed from the target's own part order, not carried")
        assert.equal(tail.orderedPartIdsFingerprint, computeOrderedPartIdsFingerprint(["ptc1"]))
    })

    // ---------------------------------------------------------------- FT-8
    it("FT-8: two successive forks keep origin proof and append ordered lineage hops", () => {
        const original = exactRec({ createdBlockId: 1, anchorMessageId: "s1" })
        const source = wideSourceState({ compressJournal: [original] })

        const first: any = projectForkedCompression(source, widePayload, wideTarget())
        const firstRecord = first.compressJournal[0]

        // Fork the CHILD onwards: target coordinates become the new source coordinates.
        const secondTarget = wideTarget().map((msg) => ({
            info: { ...msg.info, id: String(msg.info.id).replace(/^t/, "u"), sessionID: "gtgt" },
            parts: msg.parts.map((part: any) => ({ ...part, id: String(part.id).replace(/^pt/, "pu") })),
        }))
        const secondPayload = {
            sourceSessionID: "tgt",
            targetSessionID: "gtgt",
            messageIDMap: Object.fromEntries(
                Object.values(MESSAGE_MAP).map((id) => [id, id.replace(/^t/, "u")]),
            ),
            partIDMap: Object.fromEntries(Object.values(PART_MAP).map((id) => [id, id.replace(/^pt/, "pu")])),
            copiedCallIDs: [...CALLS],
        }
        const child = wideSourceState({ compressJournal: first.compressJournal })
        const second: any = projectForkedCompression(child, secondPayload, secondTarget)
        const secondRecord = second.compressJournal[0]

        assert.deepEqual(secondRecord.originProof, original.originProof, "origin proof is immutable across forks")
        assert.equal(secondRecord.forkLineage.length, 2, "one hop per fork, in order")
        assert.equal(secondRecord.forkLineage[0].targetSessionId, "tgt")
        assert.equal(secondRecord.forkLineage[1].targetSessionId, "gtgt")
        assert.equal(
            secondRecord.forkLineage[0].sourceRecordIntegrityFingerprint,
            original.recordIntegrityFingerprint,
            "hop 1 names the ORIGINAL record's fingerprint",
        )
        assert.equal(
            secondRecord.forkLineage[1].sourceRecordIntegrityFingerprint,
            firstRecord.recordIntegrityFingerprint,
            "hop 2 names its own predecessor's — each hop points at the record it was forked from",
        )
        assert.equal(secondRecord.anchorMessageId, "u1")
    })

    // -------------------------------------------------------- FT-8 / S-1
    //
    // The one record that reaches a fork WITHOUT an origin: a summary no journal record covers,
    // which `composeCompressionJournal` bridges into a `legacy-compress` record carrying an empty
    // `originMigrationFingerprint` and an empty `recordIntegrityFingerprint`. It has to be sealed
    // before it can persist — and sealing it AFTER projection minted an "origin" over target
    // coordinates and the mapped target floor, while the hop, minted from the still-unsealed
    // record, authenticated nothing.
    it("FT-8/S-1: an unsealed bridge record is sealed in SOURCE coordinates, so its first hop and its origin both attest the source", async () => {
        const source = wideSourceState({
            compressJournal: [],
            compressSummaries: [
                {
                    blockId: 3,
                    anchorMessageId: "s5",
                    summary: "[Compressed conversation block b3]\n\nbridged body",
                },
            ],
            legacyCompressedMessageIds: [],
            // Unmarked compatibility input that accompanies the bridge. DD-13 conversion must
            // classify the composed bridge as non-bounded and move this value into durable L
            // before the source-coordinate seal is computed.
            manage: { toolIds: [], messageIds: ["s2"], origins: {} },
        })

        // Literal expected floor: conversion must classify a composed bridge as non-bounded and
        // move the old flat input here before the source-coordinate seal. Calling
        // legacyOmitFloor(source) would make implementation and expectation degrade together.
        const expectedFloor = ["s2"]
        const bridged = composeLegacyCompressionJournal({ compressJournal: [], compressSummaries: source.compressSummaries })
        assert.equal(bridged.length, 1, "the summary is bridged, not journaled")
        assert.equal(bridged[0].recordIntegrityFingerprint, "", "and it arrives UNSEALED")
        const expected: any = sealLegacyRecord(bridged[0], expectedFloor)
        assert.notEqual(expected.originProof.originMigrationFingerprint, "")

        const first: any = projectForkedCompression(source, widePayload, wideTarget())
        const firstRecord = first.compressJournal[0]

        assert.equal(firstRecord.anchorMessageId, "t5", "the record itself IS projected")
        assert.deepEqual(
            firstRecord.originProof,
            expected.originProof,
            "the origin binds the SOURCE anchor, source bytes and the source floor union",
        )
        assert.equal(firstRecord.forkLineage.length, 1)
        assert.notEqual(
            firstRecord.forkLineage[0].sourceRecordIntegrityFingerprint,
            "",
            "the first hop is authenticated — it was empty when the seal ran after the hop",
        )
        assert.equal(
            firstRecord.forkLineage[0].sourceRecordIntegrityFingerprint,
            expected.recordIntegrityFingerprint,
            "and it names the source-sealed record, not the projected one",
        )

        // Immutable across forks: a SECOND fork carries the same origin byte-for-byte, because
        // nothing past the source seal may mint one.
        const secondTarget = wideTarget().map((msg) => ({
            info: { ...msg.info, id: String(msg.info.id).replace(/^t/, "u"), sessionID: "gtgt" },
            parts: msg.parts.map((part: any) => ({ ...part, id: String(part.id).replace(/^pt/, "pu") })),
        }))
        const child = wideSourceState({
            compressJournal: first.compressJournal,
            legacyCompressedMessageIds: [...first.legacyCompressedMessageIds],
            manage: { toolIds: [], messageIds: [], origins: {} },
        })
        const second: any = projectForkedCompression(
            child,
            {
                sourceSessionID: "tgt",
                targetSessionID: "gtgt",
                messageIDMap: Object.fromEntries(Object.values(MESSAGE_MAP).map((id) => [id, id.replace(/^t/, "u")])),
                partIDMap: Object.fromEntries(Object.values(PART_MAP).map((id) => [id, id.replace(/^pt/, "pu")])),
                copiedCallIDs: [...CALLS],
            },
            secondTarget,
        )
        assert.deepEqual(second.compressJournal[0].originProof, expected.originProof)
        assert.equal(second.compressJournal[0].forkLineage.length, 2)

        // And the sealed record is loadable: `validateJournalRecordShape` rejects an empty
        // migration proof outright, so a target sidecar carrying an unsealed bridge would be a
        // file the target itself could not read.
        const targetState = remapForkedState(source, widePayload, wideTarget(), first)
        await writeHistoricalSidecar("s1-bridge-tgt", targetState)
        const reloaded: any = await loadSessionState("s1-bridge-tgt", noopLogger, wideTarget())
        assert.equal(reloaded?.graph.records.length, 1, "the historical target admits through the current runtime")
        assert.deepEqual(reloaded.graph.records[0].originProof, expected.originProof)
    })

    // ---------------------------------------------------------------- FT-9
    it("FT-9: numeric identity, summary bytes and the high-water are preserved", () => {
        const active = exactRec({ createdBlockId: 4, anchorMessageId: "s1" })
        const consumed = legacyRec({ createdBlockId: 2, anchorMessageId: "s3" })
        const consumer = exactRec({
            createdBlockId: 5,
            anchorMessageId: "s3",
            consumedBlocks: [edgeTo(consumed)],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
        })
        const removedProducer = legacyRec({ createdBlockId: 3, anchorMessageId: "s4" })
        const removal = removalRec({ createdBlockId: 7, consumedBlocks: [edgeTo(removedProducer)] })
        const source = wideSourceState({
            compressJournal: [consumed, removedProducer, active, consumer, removal],
            nextCompressBlockId: 12,
        })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        assert.equal(projection.nextCompressBlockId, 12, "the source high-water is copied and never lowered")
        for (const record of projection.compressJournal) {
            const original = source.compressJournal.find((r: any) => r.createdBlockId === record.createdBlockId)
            assert.equal(record.createdBlockId, original.createdBlockId, "numeric IDs are unchanged")
            if (original.kind !== "block-removal") {
                assert.equal(record.storedSummary, original.storedSummary, "summary bytes are byte-identical")
            }
        }
        // A stale counter is RAISED by a carried block rather than re-issuing its ID.
        const stale = wideSourceState({ compressJournal: [active], nextCompressBlockId: 1 })
        assert.equal(projectForkedCompression(stale, widePayload, wideTarget()).nextCompressBlockId, 5)
    })

    // --------------------------------------------------------------- FT-10
    it("FT-10: retained callIDs are byte-identical; absent induced/preserve evidence filters softly", () => {
        const record = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2", "s3"],
            removableMessageIds: ["s2"],
            retainedMessageIds: ["s3"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
            // `call-b` lives in the retained parent s3 and is copied; `call-gone` never was.
            inducedOutputIds: ["call-b", "call-gone"],
            preserveEvidence: [
                { callId: "call-b", parentMessageId: "s3", reason: "authored-preserve" },
                { callId: "call-gone", parentMessageId: "s3", reason: "configured-protection" },
            ],
        })
        const source = wideSourceState({ compressJournal: [record] })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried", "absent call evidence is attrition, never a carry failure")
        const carried = projection.compressJournal[0]
        assert.deepEqual(carried.inducedOutputIds, ["call-b"], "copied callIDs are retained VERBATIM, never mapped")
        assert.deepEqual(carried.preserveEvidence, [
            { callId: "call-b", parentMessageId: "t3", reason: "authored-preserve" },
        ])
        assert.equal(
            projection.soft.join(" ").includes("induced output"),
            true,
            "and the attrition is reported as a soft diagnostic count",
        )
    })

    // --------------------------------------------------------------- FT-11
    it("FT-11: three-way source-ID control — forbidden in topology, required in the newest hop, soft in prose", () => {
        const record = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
            // ID-shaped text inside opaque prose: tolerated, byte-identical, soft only.
            storedSummary: "[Compressed conversation block b1]\n\nprose mentioning s2 verbatim",
        })
        const source = wideSourceState({ compressJournal: [record] })
        const target = wideTarget()

        const projection: any = projectForkedCompression(source, widePayload, target)
        const state: any = remapForkedState(source, widePayload, target, projection)

        // (1) FORBIDDEN in identity-bearing current topology.
        const sourceIds = new Set(Object.keys(MESSAGE_MAP))
        const carried = state.compressJournal[0]
        for (const id of [
            carried.anchorMessageId,
            ...carried.selectedSourceMessageIds,
            ...carried.removableMessageIds,
            ...carried.omittedMessageIds,
            ...carried.marginallyNewlyOmittedMessageIds,
            carried.authoredKey.messageId,
            carried.commit.messageId,
        ]) {
            assert.equal(sourceIds.has(id), false, `source coordinate ${id} survived into target topology`)
        }
        // (2) REQUIRED in the newest lineage hop.
        assert.equal(sourceIds.has(carried.forkLineage.at(-1).sourceForkBoundary.lastCopiedMessageId), true)
        // (3) TOLERATED, byte-identical, in prose — reported softly, never as a hard failure.
        assert.equal(carried.storedSummary, record.storedSummary, "prose is byte-identical")
        const verification = verifyRemappedState(state, widePayload, target, source, projection)
        assert.deepEqual(verification.hard, [], "prose never fails the fork")

        // POSITIVE CONTROL: re-inject a source coordinate into an identity field and the sweep
        // must fire, or the assertions above prove only that the arrays were empty.
        state.compressJournal[0].omittedMessageIds = ["s2"]
        const control = verifyRemappedState(state, widePayload, target, source, projection)
        assert.equal(control.hard.length > 0, true)
        assert.match(control.hard.join(" "), /compressJournal contains source message ID s2/)
    })

    // --------------------------------------------------------------- FT-12
    it("FT-12: bounded conversion drops an undone exact record's stale flat omission", () => {
        const live = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
        })
        // Undone in the SOURCE: its commit message no longer exists, so the host never copies it
        // and it is absent from `messageIDMap`. Its stale s5 omission exists only as unmarked
        // compatibility input, which bounded conversion must drop rather than demote into L.
        const undone = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s3",
            selectedSourceMessageIds: ["s5"],
            removableMessageIds: ["s5"],
            omittedMessageIds: ["s5"],
            marginallyNewlyOmittedMessageIds: ["s5"],
            commit: TOOL_COMMIT("sc-deleted", "psc-deleted", "call-deleted"),
        })
        const source = wideSourceState({
            compressJournal: [live, undone],
            manage: { toolIds: [], messageIds: ["s2", "s5"], origins: {} },
        })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        const omissions = projectedOmissionIds(projection, wideTarget())
        assert.deepEqual(omissions, ["t2"], "no message is omitted without surviving authority")
        assert.equal(omissions.includes("t5"), false, "the bounded B1 residue returns in the child")
        // The caller-owned source object is untouched; conversion is a pure read-side value.
        assert.deepEqual(source.manage.messageIds, ["s2", "s5"])
    })

    // ------------------------------------------------------- FT-12 / B-1
    //
    // The audit blocker. FT-12 above exercises the delta with an exact-ONLY journal, where the
    // grade branch is the same whichever journal it is read from — so it could not see that the
    // branch was being chosen from the CARRIED SUBSET rather than the composed source journal.
    //
    // The discriminating source is MIXED: a migrated legacy block that always survives, plus a
    // later exact compression that was undone and therefore legitimately drops. DD-12 classifies
    // the composed SOURCE journal before fork projection: because a legacy record exists, the
    // unmarked compatibility residue is conservatively demoted into durable L. Reading only the
    // carried subset would make the classification self-referential and is forbidden by the
    // `03f78f6` autopsy.
    it("DD-12: a non-bounded mixed source conservatively demotes stale flat residue into L", () => {
        const legacy = legacyRec({ createdBlockId: 1, anchorMessageId: "s1" })
        // Undone in the source: its commit message is gone, so the host never copies it and it
        // is absent from `messageIDMap`. Only unmarked compatibility input remembers s5.
        const undoneExact = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s3",
            selectedSourceMessageIds: ["s5"],
            removableMessageIds: ["s5"],
            omittedMessageIds: ["s5"],
            marginallyNewlyOmittedMessageIds: ["s5"],
            commit: TOOL_COMMIT("sc-deleted", "psc-deleted", "call-deleted"),
        })
        const source = wideSourceState({
            compressJournal: [legacy, undoneExact],
            legacyCompressedMessageIds: [],
            manage: { toolIds: [], messageIds: ["s5"], origins: {} },
        })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        assert.deepEqual(
            projection.compressJournal.map((record: any) => [record.createdBlockId, record.kind]),
            [[1, "legacy-compress"]],
            "the legacy block carries; the undone exact record legitimately drops",
        )
        assert.deepEqual(projection.legacyCompressedMessageIds, ["t5"], "literal L carries the compatibility residue")

        // The VIEW-LEVEL assertion proves durable L is what renders; there is no target flat
        // projection whose agreement could make this check self-referential.
        const targetState: any = remapForkedState(source, widePayload, wideTarget(), projection)
        assert.equal(targetState.legacyCompressedMessageIds.includes("t5"), true)
        const targetRaw = buildRawMessageIndex(wideTarget())
        const targetView = deriveCompressionView({
            journal: targetState.compressJournal,
            legacyCompressedMessageIds: targetState.legacyCompressedMessageIds,
            raw: targetRaw,
            commitSurvives: (commit: any) => commitSurvives(commit, targetRaw, computeOrderedPartIdsFingerprint),
        })
        assert.equal(targetView.omittedMessageIds.has("t5"), true, "conservative grade demotion keeps it hidden")

        // Source untouched (FMC-10).
        assert.deepEqual(source.manage.messageIds, ["s5"])
    })

    it("B-1: a partial fork's dropped exact record does not leak its omissions backward through the flat floor", () => {
        const keep = ["s1", "s2", "s3", "s4", "s5", "sc1"]
        const legacy = legacyRec({ createdBlockId: 1, anchorMessageId: "s1" })
        // Committed on sc2, which lies AFTER the partial boundary and is not copied — FMC-2's
        // legitimate temporal drop. Its omission of s4 belongs to the source's later timeline
        // and must not reach the child.
        const laterExact = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s3",
            selectedSourceMessageIds: ["s4"],
            removableMessageIds: ["s4"],
            omittedMessageIds: ["s4"],
            marginallyNewlyOmittedMessageIds: ["s4"],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
            authoredKey: {
                messageOrdinal: 6,
                messageCreatedAt: 70,
                messageId: "sc2",
                partIndex: 0,
                partId: "psc2",
                callId: "call-c2",
            },
        })
        const source = wideSourceState({
            compressJournal: [legacy, laterExact],
            legacyCompressedMessageIds: [],
            manage: { toolIds: [], messageIds: ["s4"], origins: {} },
        })

        const projection: any = projectForkedCompression(
            source,
            partialPayload(keep, ["call-a", "call-b", "call-c1"]),
            partialTarget(keep),
        )

        assert.equal(projection.outcome, "reduced")
        assert.match(projection.reasons.join(" "), /cannot be attributed across this fork boundary/)
        assert.deepEqual(
            projection.compressJournal.map((record: any) => record.createdBlockId),
            [],
            "safe reduced carry removes the whole compression representation",
        )
        assert.deepEqual(
            projectedOmissionIds(projection, partialTarget(keep)),
            [],
            "t4 is visible in the child, as its timeline requires",
        )

        const whole: any = projectForkedCompression(source, widePayload, wideTarget())
        assert.equal(whole.outcome, "carried", "DD-14 must not over-apply to a whole fork")
        assert.deepEqual(whole.reasons, [])
        assert.deepEqual(whole.legacyCompressedMessageIds, ["t4"])
        assert.deepEqual(projectedOmissionIds(whole, wideTarget()), ["t4"])
    })

    it("DD-14/R4-4: converter classification survives while a partial fork with every record carried does not reduce", async () => {
        const exact = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
        })
        const sourceId = "dd14-r4-orphan-live"
        await fs.mkdir(ICM_DIR, { recursive: true })
        await fs.writeFile(
            join(ICM_DIR, `${sourceId}.json`),
            JSON.stringify({
                manage: { toolIds: [], messageIds: ["s2", "s4"] },
                compressSummaries: [],
                compressJournal: [exact],
                legacyCompressedMessageIds: [],
                nextCompressBlockId: 2,
                stats: { manageTokenCounter: 0, totalManageTokens: 0 },
                persistedVersion: 4,
                lastUpdated: "2026-01-01T00:00:00.000Z",
            }),
            "utf8",
        )

        assert.equal(
            composeLegacyCompressionJournal({
                compressJournal: [exact],
                compressSummaries: [],
            }).some((record: any) => record.kind === "legacy-compress"),
            false,
            "the discriminator has no legacy record: R4-4 residue alone selects conservative union",
        )

        const converted: any = await snapshotSourceState(sourceId, new Map(), noopLogger, wideSource())
        assert.equal(converted.outputRepresentationAuthority, "journal")
        assert.equal("legacyFloorDemoted" in converted, false, "Rule S needs no per-cause marker")
        assert.deepEqual(converted.graph.legacyCompressedMessageIds, ["s2", "s4"])

        const keep = ["s1", "s2", "s3", "s4", "s5", "sc1"]
        const partial = remapCurrentForkedState(
            converted,
            wideSource(),
            partialPayload(keep, ["call-a", "call-b", "call-c1"]),
            partialTarget(keep),
        )
        assert.equal(partial.graph.records.length, 1, "every block-producing record crossed the boundary")
        assert.deepEqual([...validateOutputAuthorityCandidateGraph(partial.graph, buildRawMessageIndex(partialTarget(keep))).omittedMessageIds].sort(), ["t2", "t4"])

        const whole = remapCurrentForkedState(converted, wideSource(), widePayload, wideTarget())
        assert.equal(whole.graph.records.length, 1, "whole forks carry the record")
        assert.deepEqual(whole.graph.legacyCompressedMessageIds, ["t2", "t4"])
    })

    it("DD-14 Rule S: a dropped block-removal record does not count as a non-carried block producer", () => {
        const exact = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
        })
        const removal = removalRec({
            createdBlockId: 2,
            consumedBlocks: [edgeTo(exact)],
        })
        const marked = asJournalAuthority(
            wideSourceState({
                compressJournal: [exact, removal],
                legacyCompressedMessageIds: ["s2"],
                manage: { toolIds: [], messageIds: [], origins: {} },
            }),
        )
        const keep = ["s1", "s2", "s3", "s4", "s5", "sc1"]

        const partial: any = projectForkedCompressionRaw(
            marked,
            partialPayload(keep, ["call-a", "call-b", "call-c1"]),
            partialTarget(keep),
        )

        assert.equal(partial.outcome, "carried")
        assert.deepEqual(partial.compressJournal.map((record: any) => record.createdBlockId), [1])
        assert.deepEqual(partial.legacyCompressedMessageIds, ["t2"])
        assert.deepEqual(projectedOmissionIds(partial, partialTarget(keep)), ["t2"])
    })

    it("DD-14 Rule S: marked-era exact E plus CB-3 G reduces only when both fail to cross a partial boundary", () => {
        const exactE = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
            authoredKey: {
                messageOrdinal: 6,
                messageCreatedAt: 70,
                messageId: "sc2",
                partIndex: 0,
                partId: "psc2",
                callId: "call-c2",
            },
        })
        const degradedG = legacyRec({
            createdBlockId: 2,
            anchorMessageId: "s5",
            consumedBlocks: [edgeTo(exactE)],
        })
        const marked = asJournalAuthority(
            wideSourceState({
                compressJournal: [exactE, degradedG],
                legacyCompressedMessageIds: ["s2"],
                manage: { toolIds: [], messageIds: [], origins: {} },
            }),
        )
        assert.equal(marked.compressionOmissionAuthority, "journal")
        assert.equal("legacyFloorDemoted" in marked, false)
        const keep = ["s1", "s2", "s3", "s4", "sc1"]

        const partial: any = projectForkedCompressionRaw(
            marked,
            partialPayload(keep, ["call-a", "call-b", "call-c1"]),
            partialTarget(keep),
        )
        assert.equal(partial.outcome, "reduced")
        assert.deepEqual(projectedOmissionIds(partial, partialTarget(keep)), [])
        assert.match(partial.reasons.join(" "), /cannot be attributed across this fork boundary/)

        const whole: any = projectForkedCompressionRaw(marked, widePayload, wideTarget())
        assert.equal(whole.outcome, "carried")
        assert.deepEqual(whole.legacyCompressedMessageIds, ["t2"])
        assert.deepEqual(projectedOmissionIds(whole, wideTarget()), ["t2"])
    })

    // --------------------------------------------------------------- FT-13
    it("FT-13: the source state is byte-unchanged by a fork", () => {
        const source = wideSourceState({
            compressJournal: fourExactRecords(),
            manage: { toolIds: [], messageIds: ["s2", "s4"], origins: {} },
        })
        const before = JSON.stringify(source)

        const projection = projectForkedCompression(source, widePayload, wideTarget())
        remapForkedState(source, widePayload, wideTarget(), projection)

        assert.equal(JSON.stringify(source), before, "fork is target construction, never source migration")
    })

    // --------------------------------------------------------------- FT-14
    it("FT-14: an incomplete non-compression map is a HARD refusal that writes nothing", async () => {
        const source = wideSourceState({
            // A copied callID whose tool part is absent from the target: the remap is unsound.
            ...makePreCutoverOutputSidecar({ toolIds: ["call-a"], messageIds: [], origins: {} }),
        })
        const target = wideTarget().map((msg) =>
            msg.info.id === "t2" ? { ...msg, parts: [] } : msg,
        )
        const projection = projectForkedCompression(source, widePayload, target)
        const state = remapForkedState(source, widePayload, target, projection)

        const verification = verifyRemappedState(state, widePayload, target, source, projection)
        assert.equal(verification.hard.length > 0, true, "a broken remap is HARD, not compression carry")
        assert.match(verification.hard.join(" "), /callID absent from target fork/)

        await writeHistoricalSidecar("ft14-src", source)
        const toasts: any[] = []
        const client = {
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "ft14-src" ? wideSource() : target }) },
            tui: { showToast: async (args: any) => toasts.push(args) },
        }
        await createSessionForkedHandler(client, new Map(), noopLogger)({
            ...widePayload,
            sourceSessionID: "ft14-src",
            targetSessionID: "ft14-tgt",
        })
        assert.equal(existsSync(join(ICM_DIR, "ft14-tgt.json")), false, "no target sidecar is written")
        assert.equal(toasts[0].body.variant, "error")
    })

    // ------------------------------------------------------- FT-14 / S-2
    //
    // §7's other FT-14 arm — "duplicate/colliding target mapping … hard refusal, no target
    // write" — which the first implementation did not have.
    //
    // The fixture is built to be DISCRIMINATING: the collision's only visible consequence is in
    // compression (two records whose distinct source anchors alias onto one target message, so
    // two active blocks land on one anchor and CJ-4.4 fails the graph closed). That is precisely
    // the shape that used to degrade instead of refusing — the projection returned `reduced`, the
    // compression fields were cleared, and every sweep that reads the resulting STATE then saw a
    // clean literal and reported `hard: []`. A target was written.
    //
    // The check therefore interrogates the input maps rather than the state built from them: a
    // non-injective map is untrustworthy evidence for every field, not a source ICM cannot
    // express.
    it("FT-14/S-2: a colliding target mapping is a HARD refusal, not a quiet compression downgrade", async () => {
        const source = wideSourceState({
            compressJournal: [
                exactRec({ createdBlockId: 1, anchorMessageId: "s1" }),
                exactRec({
                    createdBlockId: 2,
                    anchorMessageId: "s2",
                    commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
                    authoredKey: {
                        messageOrdinal: 6,
                        messageCreatedAt: 70,
                        messageId: "sc2",
                        partIndex: 0,
                        partId: "psc2",
                        callId: "call-c2",
                    },
                }),
            ],
        })
        // s1 and s2 both land on t1.
        const colliding = { ...widePayload, messageIDMap: { ...MESSAGE_MAP, s2: "t1" } }

        const projection: any = projectForkedCompression(source, colliding, wideTarget())
        const state = remapForkedState(source, colliding, wideTarget(), projection)
        const verification = verifyRemappedState(state, colliding, wideTarget(), source, projection)

        // The discriminator: the collision is classified by the EVIDENCE, so it survives the
        // reduced-carry clearing that used to hide it.
        assert.equal(projection.outcome, "reduced", "the graph does not validate, as before")
        assert.deepEqual(state.compressJournal ?? [], [], "and the compression fields are cleared, as before")
        assert.equal(verification.hard.length > 0, true, "but the fork now REFUSES rather than downgrading")
        assert.match(verification.hard.join(" "), /messageIDMap maps more than one source ID to target ID t1/)

        // Part maps and copied-call input are covered by the same gate.
        const partCollision = verifyRemappedState(
            state,
            { ...widePayload, partIDMap: { ...PART_MAP, ps2: "pt1" } },
            wideTarget(),
            source,
            projection,
        )
        assert.match(partCollision.hard.join(" "), /partIDMap maps more than one source ID to target ID pt1/)
        const callCollision = verifyRemappedState(
            state,
            { ...widePayload, copiedCallIDs: [...CALLS, "call-a"] },
            wideTarget(),
            source,
            projection,
        )
        assert.match(callCollision.hard.join(" "), /copiedCallIDs contains duplicate IDs/)

        // And the handler's response is refusal: no sidecar, error toast.
        await writeHistoricalSidecar("ft14b-src", source)
        const toasts: any[] = []
        const client = {
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "ft14b-src" ? wideSource() : wideTarget() }) },
            tui: { showToast: async (args: any) => toasts.push(args) },
        }
        await createSessionForkedHandler(client, new Map(), noopLogger)({
            ...colliding,
            sourceSessionID: "ft14b-src",
            targetSessionID: "ft14b-tgt",
        })
        assert.equal(existsSync(join(ICM_DIR, "ft14b-tgt.json")), false, "no target sidecar is written")
        assert.equal(toasts[0].body.variant, "error")
    })

    // --------------------------------------------------------------- FT-15
    it("FT-15: an unprojectable carried identity reduces to compression-free carry", () => {
        const record = exactRec({
            createdBlockId: 1,
            // Commit and authored key both remap, so this record IS carried — and a carried
            // producer must have a mappable anchor.
            anchorMessageId: "s-never-copied",
        })
        const source = wideSourceState({ compressJournal: [record] })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "reduced")
        assert.equal(projection.reasons.length > 0, true)
        assert.match(projection.reasons.join(" "), /anchor message was not copied/)
        assert.deepEqual(projection.compressJournal, [], "nothing partial is offered to the caller")
    })

    // --------------------------------------------------------------- FT-16
    it("FT-16: an ordinary successful fork with no repair delta is completely silent", async () => {
        const source = wideSourceState({
            compressJournal: fourExactRecords(),
            manage: { toolIds: [], messageIds: ["s2", "s4"], origins: {} },
        })
        assert.doesNotThrow(() => new CandidateSidecarTransaction(Buffer.from(JSON.stringify(source)), wideSource()), "the source is a loadable historical graph before testing fork silence")
        await writeHistoricalSidecar("ft16-src", source)

        const toasts: any[] = []
        const warnings: string[] = []
        const logger: any = {
            ...noopLogger,
            warn: (message: string) => warnings.push(message),
            error: (message: string) => warnings.push(message),
            forSession() {
                return this
            },
        }
        const client = {
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "ft16-src" ? wideSource() : wideTarget() }) },
            tui: { showToast: async (args: any) => toasts.push(args) },
        }
        await createSessionForkedHandler(client, new Map(), logger)({
            ...widePayload,
            sourceSessionID: "ft16-src",
            targetSessionID: "ft16-tgt",
        })

        assert.equal(toasts.length, 0, "no toast on the common successful path")
        assert.deepEqual(warnings, [], "and no warning or error log either")
        const restored: any = await loadSessionState("ft16-tgt", noopLogger, wideTarget())
        assert.equal(restored.graph.records.length, 4, "the managed view did carry — not silent because empty")
    })

    // --------------------------------------------------------------- FT-17
    it("FT-17: user text is consequence-first while the log keeps every diagnostic", async () => {
        const source = wideSourceState({
            compressJournal: [exactRec({ createdBlockId: 1, anchorMessageId: "s-never-copied" })],
        })
        await writeHistoricalSidecar("ft17-src", source)
        const sourceRaw = [...wideSource(), { info: { id: "s-never-copied", role: "assistant", time: { created: 90 } }, parts: [{ id: "ps-never-copied", type: "text", text: "uncopied source anchor" }] }]
        assert.doesNotThrow(() => new CandidateSidecarTransaction(Buffer.from(JSON.stringify(source)), sourceRaw), "uncopied is not absent: the source graph itself must be readable")

        const toasts: any[] = []
        const details: any[] = []
        const logger: any = {
            ...noopLogger,
            warn: (_message: string, detail: any) => details.push(detail),
            forSession() {
                return this
            },
        }
        const client = {
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "ft17-src" ? sourceRaw : wideTarget() }) },
            tui: { showToast: async (args: any) => toasts.push(args) },
        }
        await createSessionForkedHandler(client, new Map(), logger)({
            ...widePayload,
            sourceSessionID: "ft17-src",
            targetSessionID: "ft17-tgt",
            forkPoint: "s-never-copied",
        })

        assert.equal(toasts.length, 1)
        assert.match(toasts[0].body.title, /expanded context/)
        assert.doesNotMatch(
            toasts[0].body.message,
            /§4\.11|exact-compress|block-removal|anchor message was not copied/,
            "no section references, record kinds or joined internal reasons in the toast",
        )
        const carried = details.find((detail) => Array.isArray(detail?.reasons))
        assert.ok(carried, "the structured log carries the reasons array")
        assert.match(carried.reasons.join(" "), /anchor message was not copied/)
    })

    // --------------------------------------------------------------- FT-18
    it("FT-18: a target persistence failure installs nothing and announces nothing", async () => {
        const source = wideSourceState({ compressJournal: fourExactRecords() })
        await writeHistoricalSidecar("ft18-src", source)

        const toasts: any[] = []
        const client = {
            session: { messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === "ft18-src" ? wideSource() : wideTarget() }) },
            tui: { showToast: async (args: any) => toasts.push(args) },
        }
        // A session id the filesystem cannot express: the atomic writer fails, and the handler's
        // `if (!ok) return` must stop before any announcement.
        const badTarget = "ft18\u0000bad"
        await createSessionForkedHandler(client, new Map(), noopLogger)({
            ...widePayload,
            sourceSessionID: "ft18-src",
            targetSessionID: badTarget,
        })

        assert.equal(toasts.length, 0, "a failed save must not announce an outcome it did not produce")
        const files = await fs.readdir(ICM_DIR)
        assert.deepEqual(
            files.filter((file) => file.startsWith("ft18") && file !== "ft18-src.json"),
            [],
            "no target sidecar — nothing partial is installed",
        )

        // POSITIVE CONTROL. Without it this test passes for the wrong reason: a handler that
        // never wrote anything, or a projection that silently declined, would satisfy both
        // assertions above just as well as a genuinely failed save does.
        await createSessionForkedHandler(client, new Map(), noopLogger)({
            ...widePayload,
            sourceSessionID: "ft18-src",
            targetSessionID: "ft18-ok",
        })
        assert.equal(
            existsSync(join(ICM_DIR, "ft18-ok.json")),
            true,
            "the SAME handler and payload do install a target when the save can succeed",
        )

        // The source is untouched by the failure.
        const sourceStill: any = await loadSessionState("ft18-src", noopLogger, wideSource())
        assert.equal(sourceStill.graph.records.length, 4)
    })

    // --------------------------------------------------------------- FT-19
    it("FT-19: an empty copied prefix fabricates no boundary, no lineage and no warning", () => {
        const source = wideSourceState({
            compressJournal: [exactRec({ createdBlockId: 1, anchorMessageId: "s1" })],
            legacyCompressedMessageIds: ["s2"],
        })

        const projection: any = projectForkedCompression(
            source,
            { sourceSessionID: "src", targetSessionID: "tgt", messageIDMap: {}, partIDMap: {}, copiedCallIDs: [] },
            [],
        )

        assert.equal(projection.outcome, "none", "empty prefix is ordinary disposition, not a carry failure")
        assert.deepEqual(projection.reasons, [], "and emits no warning")
        assert.equal(projection.lastCopiedSourceMessageId, null, "no boundary is fabricated")
        assert.deepEqual(projection.compressJournal, [])
        assert.deepEqual(projection.legacyCompressedMessageIds, [])
    })

    // --------------------------------------------------------------- FT-20
    it("FT-20: a marker-boundary partial fork carries when every block-producing record crosses", () => {
        const source = wideSourceState({
            compressJournal: [legacyRec({ createdBlockId: 1, anchorMessageId: "s1" })],
            legacyCompressedMessageIds: ["s2"],
            manage: { toolIds: [], messageIds: ["s2"], origins: {} },
        })
        // The documented workaround: a disposable final marker, partial-forked AT it. opencode
        // excludes the marker and copies everything before it.
        const keep = ["s1", "s2", "s3", "s4", "s5", "sc1", "sc2"]
        const payloadAtMarker = partialPayload(keep, ["call-a", "call-b", "call-c1", "call-c2"])

        const projection: any = projectForkedCompression(source, payloadAtMarker, partialTarget(keep))

        assert.equal(projection.outcome, "carried", "Rule S does not reduce without a non-carried block producer")
        assert.equal(
            projection.lastCopiedSourceMessageId,
            "sc2",
            "the real last COPIED message, not the excluded marker sc3",
        )
        assert.deepEqual(projection.compressJournal.map((record: any) => record.createdBlockId), [1])
        assert.deepEqual(projection.legacyCompressedMessageIds, ["t2"])
        assert.deepEqual(projection.reasons, [])
    })

    // --------------------------------------------------------------- FT-21
    it("FT-21: a mixed CB-3 chain keeps direct residue AND inherited exact omissions after child undo", () => {
        const exactAncestor = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
        })
        const degraded = legacyRec({
            createdBlockId: 2,
            anchorMessageId: "s3",
            consumedBlocks: [edgeTo(exactAncestor)],
        })
        // legacy → legacy → exact: the chain must be walked THROUGH the legacy link.
        const degradedAgain = legacyRec({
            createdBlockId: 3,
            anchorMessageId: "s4",
            consumedBlocks: [edgeTo(degraded)],
        })
        const source = wideSourceState({
            compressJournal: [exactAncestor, degraded, degradedAgain],
            // s5 is direct legacy residue. s2 is deliberately absent from conversion input; once
            // the child loses A's commit witness, only the shared exact-ancestry term can retain it.
            manage: { toolIds: [], messageIds: ["s5"], origins: {} },
        })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        assert.equal(projection.outcome, "carried")
        assert.deepEqual(
            projection.compressSummaries.map((summary: any) => summary.blockId),
            [3],
            "only the surviving successor renders",
        )
        assert.deepEqual(
            projection.legacyCompressedMessageIds,
            ["t5", "t2"],
            "target L persists direct residue plus exact ancestry absorbed by the legacy successor",
        )
        const targetAfterExactUndo = wideTarget().filter((message) => message.info.id !== "tc1")
        assert.deepEqual(
            projectedOmissionIds(projection, targetAfterExactUndo),
            ["t2", "t5"],
            "direct residue (t5) and inherited exact omission (t2) survive fork plus exact-A undo",
        )
    })

    it("DD-13 item 16: persisted unmarked bounded and non-bounded sources match resume with literal floors", async () => {
        const undone = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s5"],
            removableMessageIds: ["s5"],
            omittedMessageIds: ["s5"],
            marginallyNewlyOmittedMessageIds: ["s5"],
            commit: TOOL_COMMIT("sc-deleted", "psc-deleted", "call-deleted"),
        })
        const bounded = wideSourceState({
            compressJournal: [undone],
            legacyCompressedMessageIds: [],
            manage: { toolIds: [], messageIds: ["s5"], origins: {} },
        })
        await writeHistoricalSidecar("dd13-bounded", bounded)
        const boundedResume = await loadSessionState("dd13-bounded", noopLogger, wideSource())
        const boundedConverted = await snapshotSourceState("dd13-bounded", new Map(), noopLogger, wideSource())
        const boundedProjection = remapCurrentForkedState(
            boundedConverted,
            wideSource(),
            widePayload,
            wideTarget(),
        )
        assert.deepEqual(boundedResume.graph.legacyCompressedMessageIds, [], "real-loader bounded literal L")
        assert.deepEqual(boundedConverted.graph.legacyCompressedMessageIds, boundedResume.graph.legacyCompressedMessageIds)
        assert.deepEqual(
            [...validateOutputAuthorityCandidateGraph(boundedConverted.graph, buildRawMessageIndex(wideSource())).omittedMessageIds],
            [],
            "resume renders the B1 residue",
        )
        assert.deepEqual(
            [...validateOutputAuthorityCandidateGraph(boundedProjection.graph, buildRawMessageIndex(wideTarget())).omittedMessageIds],
            [],
            "fork renders the same literal bounded view",
        )

        const nonBounded = wideSourceState({
            compressJournal: [legacyRec({ createdBlockId: 1, anchorMessageId: "s1" })],
            legacyCompressedMessageIds: [],
            manage: { toolIds: [], messageIds: ["s2"], origins: {} },
        })
        await writeHistoricalSidecar("dd13-non-bounded", nonBounded)
        const nonBoundedResume = await loadSessionState("dd13-non-bounded", noopLogger, wideSource())
        const nonBoundedConverted = await snapshotSourceState(
            "dd13-non-bounded",
            new Map(),
            noopLogger,
            wideSource(),
        )
        const nonBoundedProjection = remapCurrentForkedState(
            nonBoundedConverted,
            wideSource(),
            widePayload,
            wideTarget(),
        )
        assert.deepEqual(nonBoundedResume.graph.legacyCompressedMessageIds, ["s2"], "real-loader non-bounded literal L")
        assert.deepEqual(
            nonBoundedConverted.graph.legacyCompressedMessageIds,
            nonBoundedResume.graph.legacyCompressedMessageIds,
        )
        assert.deepEqual([...validateOutputAuthorityCandidateGraph(nonBoundedConverted.graph, buildRawMessageIndex(wideSource())).omittedMessageIds], ["s2"])
        assert.deepEqual([...validateOutputAuthorityCandidateGraph(nonBoundedProjection.graph, buildRawMessageIndex(wideTarget())).omittedMessageIds], ["t2"])

        // R4-3 control: bypassing conversion looks harmless for the bounded case but loses the
        // non-bounded floor. This literal opposite result is what the deleted repair delta could
        // not detect because both of its operands degraded together.
        const bypassed = projectForkedCompressionRaw(nonBounded, widePayload, wideTarget())
        assert.deepEqual(projectedOmissionIds(bypassed, wideTarget()), [])
    })

    it("DD-13 marked source keeps literal L and binds a composed bridge seal to it", () => {
        const unmarked = wideSourceState({
            compressJournal: [],
            compressSummaries: [
                {
                    blockId: 3,
                    anchorMessageId: "s5",
                    summary: "[Compressed conversation block b3]\n\nmarked bridge",
                },
            ],
            legacyCompressedMessageIds: [],
            manage: { toolIds: [], messageIds: ["s2"], origins: {} },
        })
        const marked = asJournalAuthority(unmarked)
        assert.equal(marked.compressionOmissionAuthority, "journal")
        assert.equal("messageIds" in marked.manage, false)
        assert.deepEqual(marked.legacyCompressedMessageIds, ["s2"], "marked literal L")

        const bridge = composeLegacyCompressionJournal(marked)[0]
        const expected = sealLegacyRecord(bridge, ["s2"])
        const projection = projectForkedCompressionRaw(marked, widePayload, wideTarget())
        assert.deepEqual(projection.legacyCompressedMessageIds, ["t2"])
        assert.deepEqual(projection.compressJournal[0].originProof, expected.originProof)
        assert.deepEqual(projectedOmissionIds(projection, wideTarget()), ["t2"])
    })

    // ---------------------------------------------------------- FT-22/FT-25
    //
    // FT-22's observable contract is restated for DD-13. Bounded conversion drops exactly-owned
    // compatibility input from L while replay still derives the active exact omission; a marked
    // source preserves its literal durable L beside the same exact record. The shared ancestry
    // path is discrimination-tested by FT-21 above, and the source deletion gate prevents the
    // retired grade/local-helper architecture from returning.
    it("FT-22/FT-25: bounded exact ownership drops flat input while marked L remains durable", () => {
        const record = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
        })

        // FT-22 — bounded: the one flat ID is exactly owned, so conversion drops it from L while
        // replay still derives the active exact omission.
        const exactOnly = wideSourceState({
            compressJournal: [record],
            legacyCompressedMessageIds: [],
            manage: { toolIds: [], messageIds: ["s2"], origins: {} },
        })
        const exactProjection: any = projectForkedCompression(exactOnly, widePayload, wideTarget())
        assert.deepEqual(exactProjection.legacyCompressedMessageIds, [])
        assert.deepEqual(projectedOmissionIds(exactProjection, wideTarget()), ["t2"])

        // FT-25 — the same exact record beside an already-marked literal L preserves that floor.
        const mixed = {
            ...asJournalAuthority(
                wideSourceState({
                    compressJournal: [record],
                    legacyCompressedMessageIds: [],
                    manage: { toolIds: [], messageIds: ["s2"], origins: {} },
                }),
            ),
            legacyCompressedMessageIds: ["s3"],
        }
        const mixedProjection: any = projectForkedCompression(mixed, widePayload, wideTarget())
        assert.deepEqual(mixedProjection.legacyCompressedMessageIds, ["t3"], "the migrated floor is preserved")
        assert.deepEqual(projectedOmissionIds(mixedProjection, wideTarget()), ["t2", "t3"])
    })

    // --------------------------------------------------------------- FT-24
    //
    // Widened on audit (S-3). The first version used four exact records and fed only
    // `projection.legacyCompressedMessageIds` into the target replay, which made it narrower
    // than its own claim in two ways: the population had no legacy or removal record and no
    // direct legacy residue, and the floor it derived the view from was ONE HALF of the union
    // the renderer reads. `legacyOmitFloor` unions `legacyCompressedMessageIds` with
    // `manage.messageIds` (`apply-management.ts:353,449`), so a target that hid a message
    // through the other half would have rendered differently while this test still passed.
    //
    // Both sides now derive through the converted durable floor over the CP's full
    // exact/legacy/removal population.
    it("FT-24: the target's rendered VIEW equals the mapped converted source view", () => {
        const b1 = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2"],
            removableMessageIds: ["s2"],
            omittedMessageIds: ["s2"],
            marginallyNewlyOmittedMessageIds: ["s2"],
            commit: TOOL_COMMIT("sc1", "psc1", "call-c1"),
        })
        const b2 = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s3",
            selectedSourceMessageIds: ["s4"],
            removableMessageIds: ["s4"],
            omittedMessageIds: ["s4"],
            marginallyNewlyOmittedMessageIds: ["s4"],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
            authoredKey: {
                messageOrdinal: 6,
                messageCreatedAt: 70,
                messageId: "sc2",
                partIndex: 0,
                partId: "psc2",
                callId: "call-c2",
            },
        })
        const b3 = legacyRec({ createdBlockId: 3, anchorMessageId: "s5" })
        // The removal consumes b2, so b2's block disappears while its omissions stay — CP §6.1's
        // "replay applies the removal edge, creates no block, and keeps the exact producer's
        // inherited omissions".
        const b9 = removalRec({
            createdBlockId: 9,
            consumedBlocks: [edgeTo(b2)],
            commit: TOOL_COMMIT("sc3", "psc3", "call-c3"),
            authoredKey: {
                messageOrdinal: 7,
                messageCreatedAt: 80,
                messageId: "sc3",
                partIndex: 0,
                partId: "psc3",
                callId: "call-c3",
            },
        })
        const source = asJournalAuthority(wideSourceState({
            compressJournal: [b1, b2, b3, b9],
            legacyCompressedMessageIds: [],
            // s2/s4 are exact-owned; sc1 is DIRECT LEGACY RESIDUE — an omission that lives only
            // in unmarked compatibility input and belongs to the legacy grade. Without it,
            // conversion's conservative union and the prior durable floor are the same set and
            // the widened derivation proves nothing the narrow one did not.
            manage: { toolIds: [], messageIds: ["s2", "s4", "sc1"], origins: {} },
        }))
        const sourceMessages = wideSource()
        const targetMessagesWide = wideTarget()

        const sourceRaw = buildRawMessageIndex(sourceMessages)
        const sourceView = deriveCompressionView({
            journal: source.compressJournal,
            legacyCompressedMessageIds: source.legacyCompressedMessageIds,
            raw: sourceRaw,
            commitSurvives: (commit: any) => commitSurvives(commit, sourceRaw, computeOrderedPartIdsFingerprint),
        })

        const projection: any = projectForkedCompression(source, widePayload, targetMessagesWide)
        assert.equal(projection.outcome, "carried")
        const targetState: any = remapForkedState(source, widePayload, targetMessagesWide, projection)
        const targetRaw = buildRawMessageIndex(targetMessagesWide)
        const targetView = deriveCompressionView({
            journal: targetState.compressJournal,
            legacyCompressedMessageIds: targetState.legacyCompressedMessageIds,
            raw: targetRaw,
            commitSurvives: (commit: any) => commitSurvives(commit, targetRaw, computeOrderedPartIdsFingerprint),
        })

        // The population is actually exercised, so the equality below is not vacuous.
        assert.deepEqual(
            [...sourceView.activeBlocks.keys()].sort(),
            [1, 3],
            "b2 was removed by b9 and b3 is legacy — this is not four independent exact blocks",
        )
        assert.equal(sourceView.omittedMessageIds.has("sc1"), true, "and direct legacy residue is in the source view")

        assert.deepEqual(
            [...sourceView.omittedMessageIds].map((id) => MESSAGE_MAP[id]).sort(),
            [...targetView.omittedMessageIds].sort(),
            "the omitted SET maps one-to-one, residue and exact omissions alike",
        )
        assert.deepEqual(
            [...sourceView.activeBlocks.entries()].map(([id, summary]) => [id, MESSAGE_MAP[summary.anchorMessageId]]),
            [...targetView.activeBlocks.entries()].map(([id, summary]) => [id, summary.anchorMessageId]),
            "and so does every active block's identity and anchor",
        )
    })

    // --------------------------------------------------------------- FT-26
    it("FT-26: one absent inherited ID leaves producer and consumer consistent", () => {
        // s-gone is inherited by BOTH records and copied by neither. Filtering per field with an
        // independent dropping mapper would break CJ-4.2's two-way omission equality; a single
        // global predicate removes the same element from both sides.
        const producer = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s2", "s-gone"],
            removableMessageIds: ["s2", "s-gone"],
            omittedMessageIds: ["s2", "s-gone"],
            marginallyNewlyOmittedMessageIds: ["s2", "s-gone"],
        })
        const consumer = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s1",
            selectedSourceMessageIds: ["s4", "s5"],
            removableMessageIds: ["s4"],
            // A retained parent carrying preserve evidence, filtered atomically with it.
            retainedMessageIds: ["s5"],
            omittedMessageIds: ["s4", "s2", "s-gone"],
            marginallyNewlyOmittedMessageIds: ["s4"],
            preserveEvidence: [{ callId: "call-b", parentMessageId: "s5", reason: "authored-preserve" }],
            consumedBlocks: [edgeTo(producer)],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
        })
        const source = wideSourceState({ compressJournal: [producer, consumer] })

        const projection: any = projectForkedCompression(source, widePayload, wideTarget())

        // If the equality had broken, the graph validator would have refused the projection.
        assert.equal(projection.outcome, "carried", projection.reasons.join("; "))
        const carriedProducer = projection.compressJournal.find((r: any) => r.createdBlockId === 1)
        const carriedConsumer = projection.compressJournal.find((r: any) => r.createdBlockId === 2)
        assert.deepEqual(carriedProducer.omittedMessageIds, ["t2"], "the absent element left the producer")
        assert.deepEqual(
            [...carriedConsumer.omittedMessageIds].sort(),
            ["t2", "t4"],
            "and the SAME element left the consumer, preserving the inheritance equality",
        )
        assert.deepEqual(carriedConsumer.preserveEvidence, [
            { callId: "call-b", parentMessageId: "t5", reason: "authored-preserve" },
        ])
    })

    // --------------------------------------------------------------- FT-27
    it("FT-27: an unmappable anchor fails a CARRIED producer but not a legitimately dropped record", () => {
        // (a) EDGE-ANCHOR GUARD. The consumer survives and requires its producer, whose anchor
        // cannot map — so the edge evidence itself is inexpressible.
        const producer = legacyRec({ createdBlockId: 1, anchorMessageId: "s-never-copied" })
        const consumer = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s1",
            consumedBlocks: [edgeTo(producer)],
        })
        const carriedCase = wideSourceState({ compressJournal: [producer, consumer] })

        const failed: any = projectForkedCompression(carriedCase, widePayload, wideTarget())
        assert.equal(failed.outcome, "reduced", "the edge is never removed to make validation pass")
        assert.match(failed.reasons.join(" "), /anchor evidence cannot be expressed/)
        assert.deepEqual(failed.compressJournal, [], "and nothing partial is offered")

        // (b) DEPENDENCY-CLOSURE GUARD — the second, distinct net. Here the edge anchor maps
        // perfectly; what fails is that the PRODUCER's own commit lies outside the copied prefix,
        // so it drops while its consumer carries. Silently dropping the edge would resurrect the
        // consumed block, which is exactly the failure §5.3 forbids.
        const droppedButNeeded = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s1",
            commit: TOOL_COMMIT("sc-deleted", "psc-deleted", "call-deleted"),
        })
        const needsIt = exactRec({
            createdBlockId: 2,
            anchorMessageId: "s1",
            consumedBlocks: [edgeTo(droppedButNeeded)],
            commit: TOOL_COMMIT("sc2", "psc2", "call-c2"),
        })
        const closure: any = projectForkedCompression(
            wideSourceState({ compressJournal: [droppedButNeeded, needsIt] }),
            widePayload,
            wideTarget(),
        )
        assert.equal(closure.outcome, "reduced")
        assert.match(closure.reasons.join(" "), /consumes b1, which this fork cannot express/)

        // (b) DROPPED: the same unmappable anchor on a record whose commit is outside the copied
        // prefix costs nothing — no carried dependent requires it.
        const droppedProducer = exactRec({
            createdBlockId: 1,
            anchorMessageId: "s-never-copied",
            commit: TOOL_COMMIT("sc-deleted", "psc-deleted", "call-deleted"),
        })
        const survivor = exactRec({ createdBlockId: 2, anchorMessageId: "s1" })
        const droppedCase = wideSourceState({ compressJournal: [droppedProducer, survivor] })

        const ok: any = projectForkedCompression(droppedCase, widePayload, wideTarget())
        assert.equal(ok.outcome, "carried", "a legitimately dropped record does not fail the carry")
        assert.deepEqual(
            ok.compressJournal.map((record: any) => record.createdBlockId),
            [2],
        )
    })
})
