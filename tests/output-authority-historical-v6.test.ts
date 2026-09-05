import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCompressTool } from "../lib/tools/compress.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { createSessionState } from "../lib/state/state.js"
import { compileQueue, prepareStagedQueue, installStagedQueue } from "../lib/state/staged-queue.js"
import { bindCommitCandidate } from "../lib/state/bind.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { recomputeRecordIntegrity, migratePersistedStateToV4 } from "../lib/state/migration.js"
import { computeCandidateRecordIntegrity } from "../lib/state/fingerprints.js"
import {
    computeHistoricalV6RecordIntegrity,
    decodeHistoricalV6ExactRecord,
    decodeRecordedV6ExactWrapper,
    HistoricalV6RecordError,
    type V6ExactCompressCommitRecord,
    type RecordedV6ExactCompress,
} from "../lib/state/output-authority-historical-v6.js"
import type {
    ExactCompressCommitRecordCandidate,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"

// Static capability boundary: new complete producers cannot return a historical wrapper.
type NotNew = RecordedV6ExactCompress extends ExactCompressCommitRecordCandidate ? never : true
const notNew: NotNew = true
void notNew

function vector(): V6ExactCompressCommitRecord {
    return {
        kind: "exact-compress",
        authoredKey: {
            messageOrdinal: 2,
            messageCreatedAt: 300,
            messageId: "m2",
            partIndex: 0,
            partId: "p2",
            callId: "c2",
        },
        selectedSourceMessageIds: ["m0", "m1"],
        removableMessageIds: ["m0"],
        omittedMessageIds: ["m0"],
        retainedMessageIds: ["m1"],
        marginallyNewlyOmittedMessageIds: ["m0"],
        inducedOutputIds: ["c1"],
        createdBlockId: 1,
        anchorMessageId: "m0",
        storedSummary: "Résumé — 中文\n",
        consumedBlocks: [],
        preserveEvidence: [{ callId: "keep", parentMessageId: "m1", reason: "authored-preserve" }],
        commit: { kind: "tool-call", messageId: "m2", partId: "p2", callId: "c2" },
        originProof: { kind: "bound-candidate", originBoundFingerprint: "original-bound-proof" },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    }
}

function remappedVector(): V6ExactCompressCommitRecord {
    const r = vector()
    r.authoredKey = {
        ...r.authoredKey,
        messageId: "child-m2",
        partId: "child-p2",
        messageCreatedAt: 900,
    }
    r.commit = { kind: "tool-call", messageId: "child-m2", partId: "child-p2", callId: "c2" }
    r.selectedSourceMessageIds = ["child-m0", "child-m1"]
    r.removableMessageIds = r.omittedMessageIds = r.marginallyNewlyOmittedMessageIds = ["child-m0"]
    r.retainedMessageIds = ["child-m1"]
    r.anchorMessageId = "child-m0"
    r.preserveEvidence[0].parentMessageId = "child-m1"
    r.forkLineage = [
        {
            sourceSessionId: "source",
            targetSessionId: "child",
            sourceRecordIntegrityFingerprint: recomputeRecordIntegrity(vector()),
            sourceForkBoundary: {
                lastCopiedMessageId: "m2",
                lastCopiedPartId: "p2",
                mappingFingerprint: "mapping-proof",
            },
        },
    ]
    return r
}

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
logger.forSession = () => logger

async function produced(shape: "removed" | "held" | "message-preserved") {
    const part = (callID: string, tool = "read") => ({
        id: `p-${callID}`,
        type: "tool",
        tool,
        callID,
        state: { status: "completed", input: {}, output: "source material ".repeat(100) },
    })
    const msg = (id: string, created: number, parts: unknown[]) => ({
        info: { id, role: "assistant", time: { created } },
        parts,
    })
    const messages = [
        msg("m0", 100, [
            part("ordinary"),
            ...(shape === "held" ? [part("protected", "task")] : []),
        ]),
        msg("m1", 200, [part("second")]),
        msg("m2", 300, [
            part("compress-call", "compress"),
            part("execute-call", "execute-management"),
        ]),
    ] as unknown as WithParts[]
    const state = createSessionState()
    state.sessionId = "ses_historical_test"
    state.contextAwareness.managementPhaseActive = true
    const config = deepCloneConfig(defaultConfig)
    config.manageNotification = "off"
    config.protectedUserMessages = false
    config.protectedFilePatterns = []
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.compress.protectedTools = ["task"]
    const tool: any = createCompressTool({
        config,
        logger,
        workingDirectory: "C:/fixture",
        client: {
            session: { messages: async () => ({ data: messages }) },
            tui: { showToast: async () => {} },
        },
        getState: () => state,
    } as any)
    await tool.execute(
        {
            topic: "historic",
            content: { startId: "msg0000", endId: "msg0001", summary: "summary" },
            ...(shape === "message-preserved" ? { preserve: ["msg0000"] } : {}),
        },
        {
            sessionID: state.sessionId,
            messageID: "m2",
            callID: "compress-call",
            ask: async () => {},
        },
    )
    assert.equal(state.stagedOps.length, 1)
    const prepared = prepareStagedQueue(state, messages, logger)
    const reading = { messageId: "m1", stepFinishPartId: "sf1", timeCreated: 200 }
    const compiled = compileQueue(messages, new Map(), prepared.ops, {
        ordinaryCounterId: "provider-usage",
        reading,
        overflowCounterId: "overflow-o200k",
        provider: "openai",
        model: "gpt-5.5",
        tokenizer: "o200k",
    })
    assert.equal(compiled.valid, true, "actual staged producer must compile exactly")
    if (!compiled.valid || compiled.empty)
        throw new Error("fixture did not compile a nonempty plan")
    const bound = bindCommitCandidate({
        state,
        raw: buildRawMessageIndex(messages),
        prepared,
        plan: compiled.plan as UnboundComposedQueuePlan,
        commitBoundary: {
            kind: "tool-call",
            messageId: "m2",
            partId: "p-execute-call",
            callId: "execute-call",
        },
        reading,
        countSummaryTokens: (s) => s.length,
        resolveRegionEvidence: () => null,
    })
    installStagedQueue(state, prepared, bound)
    const serialized = JSON.parse(JSON.stringify(snapshotPersistedSessionState(state)))
    return { state, messages, serialized, record: serialized.compressJournal[0] }
}

describe("CP054 H1 historical v6 grammar and immutable digest", () => {
    it("pins the incumbent original digest before comparing the frozen function", () => {
        assert.equal(
            recomputeRecordIntegrity(vector()),
            "193a1798b4b48c7db260b972def17d7564bc6e0b68168ce1dba999040cdd0262",
        )
        assert.equal(
            computeHistoricalV6RecordIntegrity(vector()),
            "193a1798b4b48c7db260b972def17d7564bc6e0b68168ce1dba999040cdd0262",
        )
    })
    it("pins remapped inner digest and lineage without rewriting origin proof", () => {
        assert.equal(
            recomputeRecordIntegrity(remappedVector()),
            "f3ecde23004ec9d40f3f70b04f4bc4b92de8e901261f056ba2ab59e399b7b197",
        )
        assert.equal(
            computeHistoricalV6RecordIntegrity(remappedVector()),
            "f3ecde23004ec9d40f3f70b04f4bc4b92de8e901261f056ba2ab59e399b7b197",
        )
        assert.deepEqual(remappedVector().originProof, vector().originProof)
    })
    for (const shape of ["removed", "held", "message-preserved"] as const) {
        it(`actual ${shape} producer → bind/install → serialize → historical record decode`, async () => {
            const { serialized, record } = await produced(shape)
            assert.equal(serialized.persistedVersion, 6)
            assert.equal(record.kind, "exact-compress")
            assert.deepEqual(record.inducedOutputIds, [])
            assert.ok(
                serialized.manage.toolIds.includes("ordinary"),
                "old flat effect actually landed",
            )
            assert.equal(record.removableMessageIds.includes("m0"), shape === "removed")
            assert.equal(Object.hasOwn(record, "outputEffects"), false)
            const result = decodeHistoricalV6ExactRecord(record)
            assert.equal(result.installable, false)
            assert.equal(result.validation, "record-schema-and-digest-only")
            assert.deepEqual(result.historical.record, record)
            assert.deepEqual(
                decodeRecordedV6ExactWrapper(JSON.parse(JSON.stringify(result.historical))),
                result,
            )
            result.historical.record.storedSummary = "changed clone"
            assert.notEqual(record.storedSummary, "changed clone")
        })
    }
    it("accepts request-tail exact grammar and both recorded preserve reasons", () => {
        const r = vector()
        r.commit = {
            kind: "request-tail",
            messageId: "m2",
            messageCreatedAt: 300,
            tailPartId: "p2",
            tailPartIndex: 1,
            orderedPartIdsFingerprint: "tail-proof",
        }
        r.preserveEvidence[0].reason = "configured-protection"
        r.recordIntegrityFingerprint = recomputeRecordIntegrity(r)
        assert.deepEqual(decodeHistoricalV6ExactRecord(r).historical.record, r)
    })
    it("rejects changed old bytes under the incumbent proof", () => {
        const r = vector()
        r.recordIntegrityFingerprint = recomputeRecordIntegrity(r)
        r.storedSummary += "corrupt"
        assert.throws(() => decodeHistoricalV6ExactRecord(r), /integrity mismatch/)
    })
    for (const field of [
        "outputEffects",
        "outputAuthorityCandidate",
        "historical",
        "parentBases",
    ]) {
        it(`rejects laundering field ${field} even under a freshly recomputed incumbent digest`, () => {
            const r: any = { ...vector(), [field]: [] }
            r.recordIntegrityFingerprint = recomputeRecordIntegrity(r)
            assert.throws(() => decodeHistoricalV6ExactRecord(r), /unexpected field/)
        })
    }
    it("does not retry a complete-new candidate or wrapper as old schema", () => {
        const { inducedOutputIds: ignored, ...rest } = vector()
        void ignored
        const candidate: any = { ...rest, outputEffects: [] }
        candidate.recordIntegrityFingerprint = computeCandidateRecordIntegrity(candidate)
        assert.throws(() => decodeHistoricalV6ExactRecord(candidate), HistoricalV6RecordError)
        assert.throws(
            () =>
                decodeHistoricalV6ExactRecord({
                    kind: "recorded-v6-exact-compress",
                    record: vector(),
                }),
            HistoricalV6RecordError,
        )
    })
    it("rejects nested extras, inherited fields, sparse arrays, accessors and unsafe numbers", () => {
        const mutations: Array<(r: any) => void> = [
            (r) => {
                r.commit.extra = true
            },
            (r) => {
                r.authoredKey.messageOrdinal = 1.5
            },
            (r) => {
                r.authoredKey.messageCreatedAt = Infinity
            },
            (r) => {
                r.inducedOutputIds = Array(1)
            },
            (r) => {
                r.commit = Object.create(r.commit)
            },
            (r) => {
                Object.defineProperty(r.commit, "kind", {
                    get() {
                        throw new Error("getter ran")
                    },
                    enumerable: true,
                })
            },
            (r) => {
                r.forkLineage = [
                    {
                        ...remappedVector().forkLineage[0],
                        sourceForkBoundary: {
                            lastCopiedMessageId: "m2",
                            mappingFingerprint: "map",
                            lastCopiedPartId: undefined,
                        },
                    },
                ]
            },
        ]
        for (const mutate of mutations) {
            const r = vector()
            mutate(r)
            assert.throws(() => decodeHistoricalV6ExactRecord(r), HistoricalV6RecordError)
        }
    })
    it("v3 seeding creates legacy compression only, never exact records with missing pairs", () => {
        const state = createSessionState()
        state.pendingLegacyManageMessageIds = []
        state.compressSummaries = [{ blockId: 1, anchorMessageId: "m0", summary: "legacy summary" }]
        migratePersistedStateToV4(state, [], logger)
        assert.equal(state.compressJournal.length, 1)
        assert.equal(state.compressJournal[0].kind, "legacy-compress")
        assert.equal(state.compressJournal[0].commit.kind, "legacy-unanchored")
        assert.throws(
            () => decodeHistoricalV6ExactRecord(state.compressJournal[0]),
            HistoricalV6RecordError,
        )
    })
    it("the codec has no lib importer and no dependency on evolving fingerprint functions", () => {
        const root = new URL("../lib/", import.meta.url)
        const walk = (dir: string): string[] =>
            readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
                entry.isDirectory()
                    ? walk(join(dir, entry.name))
                    : entry.name.endsWith(".ts")
                      ? [join(dir, entry.name)]
                      : [],
            )
        const own = "output-authority-historical-v6.ts"
        const files = walk(fileURLToPath(root))
        assert.ok(
            files.some((path) => path.endsWith(own)),
            "selector must include the codec itself",
        )
        const importer = /from\s+["'][^"']*output-authority-historical-v6(?:\.js)?["']/
        assert.match(
            readFileSync(new URL(import.meta.url), "utf8"),
            importer,
            "the actual test import is the positive reader/matcher control",
        )
        assert.doesNotMatch('import { x } from "./output-authority-candidate-graph.js"', importer)
        for (const path of files.filter((path) => !path.endsWith(own))) {
            assert.doesNotMatch(readFileSync(path, "utf8"), importer)
        }
        const codec = readFileSync(
            new URL("../lib/state/output-authority-historical-v6.ts", import.meta.url),
            "utf8",
        )
        assert.doesNotMatch(codec, /from\s+["'][^"']*(?:fingerprints|migration|types)(?:\.js)?["']/)
    })
})
