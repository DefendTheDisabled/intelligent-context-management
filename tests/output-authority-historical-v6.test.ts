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
import { historicalV6Snapshot, legacyV3MigrationState } from "./output-authority-fixtures.js"
import { validatePersistedV4 } from "../lib/state/migration.js"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/active-representation.js"
import type { ToolRevisionJournal, ToolRevision } from "../lib/state/types.js"
import {
    getSessionFilePath,
    loadSessionState,
    saveSessionState,
    savePersistedSessionState,
    PERSISTED_VERSION,
} from "../lib/state/persistence.js"
import {
    CandidateSidecarTransaction,
    normalizeCandidateV6Bytes,
    decodeCandidateV7,
    serializeCandidateV7,
    type CandidateSidecarStorage,
} from "../lib/state/output-authority-transaction-candidate.js"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { recomputeRecordIntegrity, migratePersistedStateToV4 } from "../lib/state/migration.js"
import { computeCandidateRecordIntegrity } from "../lib/state/fingerprints.js"
import {
    computeOrderedPartIdsFingerprint,
    computeStoredSummaryFingerprint,
} from "../lib/state/fingerprints.js"
import {
    deriveExactCandidateTopology,
    buildValidatedExactCandidateRecord,
} from "../lib/state/exact-candidate-topology.js"
import { buildHistoricalV6AuthorityMigrationCandidate } from "../lib/state/output-authority-historical-migration-candidate.js"
import {
    validateOutputAuthorityCandidateGraph,
    type OutputAuthorityCandidateGraph,
} from "../lib/state/output-authority-candidate-graph.js"
import { projectCandidateRequest } from "../lib/state/output-authority-candidate-render.js"
import { replayCompressionJournal } from "../lib/state/compress-journal.js"
import { candidateCommitSurvival } from "../lib/state/output-authority-candidate-render.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { projectForkedOutputAuthorityCandidateGraph } from "../lib/state/output-authority-graph-fork.js"
import { makePreCutoverOutputSidecar } from "./output-authority-fixtures.js"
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

/** Frozen old-reader boundary: pin the old version ceiling before the retained sparse-v6
 * normalizer. This deliberately does not call the live v7 loader and expect v6 behavior. */
async function loadHistoricalV6(id: string) {
    const path = getSessionFilePath(id)
    const bytes = await fs.readFile(path)
    validatePersistedV4(JSON.parse(bytes.toString()), 6, id, path)
    return normalizeCandidateV6Bytes(bytes)
}

async function produced(
    shape: "removed" | "held" | "message-preserved" | "compound",
    consistentBindTopology = true,
    requestTail = false,
) {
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
            ...(shape === "compound" ? [part("keep00")] : []),
        ]),
        msg("m1", 200, [part("second")]),
        msg("m2", 300, [
            part("compress-call", "compress"),
            part("execute-call", "execute-management"),
        ]),
    ] as unknown as WithParts[]
    // Frozen v6 contract fixture. The old producer is no longer the current producer; calling
    // v7 then relabelling its bytes v6 would erase precisely the compatibility distinction
    // these tests owe. These are schema/bind-contract witnesses, not live operational evidence.
    const selected = shape === "removed" || (shape === "compound" && consistentBindTopology) ? ["m0", "m1"] : ["m1"]
    const record: V6ExactCompressCommitRecord = {
        kind: "exact-compress", createdBlockId: 1,
        authoredKey: { messageOrdinal: 2, messageCreatedAt: 300, messageId: "m2", partIndex: 0, partId: "p-compress-call", callId: "compress-call" },
        selectedSourceMessageIds: selected,
        removableMessageIds: shape === "removed" ? ["m0", "m1"] : ["m1"],
        omittedMessageIds: shape === "removed" ? ["m0", "m1"] : ["m1"],
        retainedMessageIds: shape === "compound" && consistentBindTopology ? ["m0"] : [],
        marginallyNewlyOmittedMessageIds: shape === "removed" ? ["m0", "m1"] : ["m1"],
        inducedOutputIds: shape === "compound" ? ["ordinary"] : [],
        preserveEvidence: shape === "compound" ? [{ callId: "keep00", parentMessageId: "m0", reason: "authored-preserve" }] : [],
        anchorMessageId: shape === "removed" || shape === "compound" ? "m0" : "m1", storedSummary: "summary",
        consumedBlocks: [], forkLineage: [],
        originProof: { kind: "bound-candidate", originBoundFingerprint: "frozen-v6-bind-contract-fixture" },
        recordIntegrityFingerprint: "",
        commit: requestTail
            ? {
                  kind: "request-tail",
                  messageId: "m2",
                  messageCreatedAt: 300,
                  tailPartId: "p-execute-call",
                  tailPartIndex: 1,
                  orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint([
                      "p-compress-call",
                      "p-execute-call",
                  ]),
              }
            : {
                  kind: "tool-call",
                  messageId: "m2",
                  partId: "p-execute-call",
                  callId: "execute-call",
              },
    }
    record.recordIntegrityFingerprint = computeHistoricalV6RecordIntegrity(record)
    decodeHistoricalV6ExactRecord(record)
    const base = historicalV6Snapshot()
    const revisions: ToolRevisionJournal = shape === "compound" ? { ordinary: [{ source: "compress-induced", representation: { kind: "prune" }, commit: record.commit, authoredKey: record.authoredKey }] } : {}
    const serialized = { ...base,
        manage: { ...base.manage, ...makePreCutoverOutputSidecar({ toolIds: ["ordinary", "second"] }).manage, revisions },
        compressJournal: [record],
        compressSummaries: [{ blockId: 1, anchorMessageId: record.anchorMessageId, summary: record.storedSummary }],
        nextCompressBlockId: 2, legacyCompressedMessageIds: [] as string[],
    }
    return { state: serialized, messages, serialized, record }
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
        it(`frozen ${shape} v6 serializer shape → historical record decode`, async () => {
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
        const state = legacyV3MigrationState()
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
    it("the codec has only named version-owned importers and no evolving digest dependency", () => {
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
            if (
                path.endsWith("output-authority-candidate-graph.ts") ||
                path.endsWith("/compression-projection.ts") || path.endsWith("\\compression-projection.ts") ||
                path.endsWith("output-authority-historical-migration-candidate.ts") ||
                path.endsWith("output-authority-graph-fork.ts")
            )
                continue
            assert.doesNotMatch(readFileSync(path, "utf8"), importer)
        }
        const codec = readFileSync(
            new URL("../lib/state/output-authority-historical-v6.ts", import.meta.url),
            "utf8",
        )
        assert.doesNotMatch(codec, /from\s+["'][^"']*(?:fingerprints|migration|types)(?:\.js)?["']/)
    })
})

let transactionId = 0
function memoryStorage(original: Uint8Array, failure = "") {
    let canonical = Buffer.from(original)
    const files = new Map<string, Buffer>()
    const events: string[] = []
    const storage: CandidateSidecarStorage = {
        async writeExclusive(kind, bytes) {
            events.push(`${kind}-write`)
            if (failure === `${kind}-write`) throw new Error("injected write failure")
            const handle = `${kind}-${files.size}`
            files.set(handle, Buffer.from(bytes))
            return handle
        },
        async read(handle) {
            const kind = handle.startsWith("backup") ? "backup" : "temp"
            events.push(`${kind}-verify`)
            if (failure === `${kind}-read`) throw new Error("injected read failure")
            return failure === `${kind}-mismatch`
                ? Buffer.from("bad")
                : Buffer.from(files.get(handle)!)
        },
        async readCanonical() {
            events.push("source-read")
            if (
                failure === "source-read" ||
                (failure === "indeterminate" && events.includes("publish"))
            )
                throw new Error("injected source read failure")
            if (failure === "changed") canonical = Buffer.from("external new bytes")
            return Buffer.from(canonical)
        },
        async publish(temp) {
            events.push("publish")
            if (failure === "rename") throw new Error("injected rename failure")
            canonical = Buffer.from(files.get(temp)!)
            if (failure === "after-rename" || failure === "indeterminate")
                throw new Error("adapter error after commit")
        },
    }
    return { storage, events, files, disk: () => Buffer.from(canonical) }
}

describe("CP054 P4 candidate sidecar transaction", () => {
    for (const shape of ["removed", "held", "message-preserved", "compound"] as const) {
        it(`${shape}: frozen v6 serializer shape through transaction/reload preserves immediate and latent view`, async () => {
            const { state, messages } = await produced(shape)
            const bytes = Buffer.from(JSON.stringify(historicalV6Snapshot(state), null, 2))
            const tx = new CandidateSidecarTransaction(bytes, messages)
            const io = memoryStorage(bytes)
            const originalPublish = io.storage.publish
            io.storage.publish = async (temp) => {
                assert.equal(
                    tx.snapshot().memory,
                    undefined,
                    "no install before durable publication",
                )
                await originalPublish(temp)
                assert.equal(
                    tx.snapshot().memory,
                    undefined,
                    "no user callback installs during publication",
                )
            }
            const result = await tx.publish(`ses_p4_${++transactionId}`, io.storage)
            assert.equal(result.status, "published")
            assert.equal(result.installable, false)
            assert.deepEqual(io.events, [
                "backup-write",
                "backup-verify",
                "temp-write",
                "temp-verify",
                "source-read",
                "publish",
            ])
            assert.deepEqual(io.files.get("backup-0"), bytes)
            assert.equal(PERSISTED_VERSION, 7, "the cutover writer is current; the input remains frozen v6")
            const loaded = decodeCandidateV7(io.disk(), messages)
            assert.deepEqual(tx.snapshot().memory?.envelope, loaded)
            assert.equal(tx.snapshot().memory?.persistencePending, false)
            for (const current of [messages, messages.filter((m) => m.info.id !== "m2")]) {
                const { replay, projection } = projectHistorical(loaded.graph, current)
                const old = structuredClone(current)
                for (const message of old) for (const part of message.parts) {
                    if (part.type === "tool" && part.state.status === "completed" && state.manage.toolIds.includes(part.callID)) part.state.output = REMOVED_TOOL_OUTPUT_REPLACEMENT
                }
                assert.deepEqual(
                    projection.messages,
                    old.filter((m) => !replay.omittedMessageIds.has(m.info.id)),
                )
            }
            const again = new CandidateSidecarTransaction(io.disk(), messages)
            assert.equal(
                again.snapshot().old,
                undefined,
                "v7 goes directly to graph validation, not migration",
            )
            assert.deepEqual(again.snapshot().candidate, loaded)
        })
    }
    it("owns immutable source bytes, normalized tree, raw evidence and install data", async () => {
        const { messages, serialized } = await produced("held")
        const bytes = Buffer.from(JSON.stringify(serialized))
        const expected = Buffer.from(bytes)
        const raw = structuredClone(messages)
        const tx = new CandidateSidecarTransaction(bytes, raw)
        bytes.fill(0)
        raw.length = 0
        const snapshot = tx.snapshot()
        snapshot.original.fill(0)
        snapshot.old!.compressJournal!.length = 0
        snapshot.candidate.graph.records.length = 0
        snapshot.raw.length = 0
        assert.deepEqual(tx.snapshot().original, expected)
        assert.equal(tx.snapshot().old!.compressJournal!.length, 1)
        assert.equal(tx.snapshot().candidate.graph.records.length, 1)
        const io = memoryStorage(expected)
        assert.equal(
            (await tx.publish(`ses_p4_${++transactionId}`, io.storage)).status,
            "published",
        )
        assert.equal(tx.snapshot().memory!.envelope.graph.records.length, 1)
    })
    for (const failure of [
        "backup-write",
        "backup-read",
        "backup-mismatch",
        "temp-write",
        "temp-read",
        "temp-mismatch",
        "source-read",
        "changed",
        "rename",
    ]) {
        it(`${failure}: no install, no candidate canonical bytes, no retry laundering`, async () => {
            const bytes = Buffer.from(
                JSON.stringify(historicalV6Snapshot()),
            )
            const tx = new CandidateSidecarTransaction(bytes, [])
            const io = memoryStorage(bytes, failure)
            const result = await tx.publish(`ses_p4_${++transactionId}`, io.storage)
            assert.equal(result.status, "refused")
            assert.equal(tx.snapshot().memory, undefined)
            assert.deepEqual(
                io.disk(),
                failure === "changed" ? Buffer.from("external new bytes") : bytes,
            )
            if (failure !== "rename") assert.ok(!io.events.includes("publish"))
            if (failure.startsWith("backup")) assert.ok(!io.events.includes("temp-write"))
            assert.equal(
                (await tx.publish(`ses_p4_${++transactionId}`, io.storage)).status,
                "refused",
            )
        })
    }
    for (const failure of ["after-rename", "indeterminate"]) {
        it(`${failure}: disk commit is not falsely called rollback`, async () => {
            const bytes = Buffer.from(
                JSON.stringify(historicalV6Snapshot()),
            )
            const tx = new CandidateSidecarTransaction(bytes, [])
            const io = memoryStorage(bytes, failure)
            const result = await tx.publish(`ses_p4_${++transactionId}`, io.storage)
            assert.equal(
                result.status,
                failure === "after-rename" ? "published-after-error" : "publication-indeterminate",
            )
            assert.equal(tx.snapshot().memory !== undefined, failure === "after-rename")
            assert.deepEqual(io.files.get("backup-0"), bytes)
            assert.equal(decodeCandidateV7(io.disk(), []).persistedVersion, 7)
        })
    }
    it("serial candidate races reject stale source; same-lane queued/current v6 writers cannot overwrite", async () => {
        const state = createSessionState()
        state.sessionId = `ses_p4_${++transactionId}`
        const old = historicalV6Snapshot()
        const bytes = Buffer.from(JSON.stringify(old))
        const io = memoryStorage(bytes)
        const a = new CandidateSidecarTransaction(bytes, [])
        const b = new CandidateSidecarTransaction(bytes, [])
        const results = await Promise.all([
            a.publish(state.sessionId, io.storage),
            b.publish(state.sessionId, io.storage),
            saveSessionState(state, logger, []),
            savePersistedSessionState(state.sessionId, old as any, logger, {
                backupExisting: true,
                raw: [],
            }),
        ])
        assert.equal(results[0].status, "published")
        assert.deepEqual(results[1], {
            status: "refused",
            stage: "source-check",
            backup: "backup-2",
            installable: false,
        })
        assert.deepEqual(results.slice(2), [false, false])
        assert.equal(await saveSessionState(state, logger, []), false)
        assert.equal(b.snapshot().memory, undefined)
        assert.equal(decodeCandidateV7(io.disk(), []).persistedVersion, 7)
    })
    it("sparse incumbent-loadable v6 defaults; present malformed fields never become defaults", () => {
        const sparse: any = historicalV6Snapshot()
        for (const key of [
            "compressJournal",
            "compressSummaries",
            "nextCompressBlockId",
            "legacyCompressedMessageIds",
            "compressionOmissionAuthority",
            "extractDistillReplacements",
            "contextAwareness",
        ])
            delete sparse[key]
        delete sparse.manage.revisions
        delete sparse.manage.origins
        const normalized = normalizeCandidateV6Bytes(Buffer.from(JSON.stringify(sparse)))
        assert.deepEqual(normalized.compressJournal, [])
        assert.deepEqual(normalized.legacyCompressedMessageIds, [])
        assert.equal(normalized.nextCompressBlockId, 1)
        assert.equal(
            new CandidateSidecarTransaction(Buffer.from(JSON.stringify(sparse)), []).snapshot()
                .candidate.graph.records.length,
            0,
        )
        for (const [key, value] of [
            ["compressJournal", null],
            ["compressSummaries", {}],
            ["nextCompressBlockId", 0],
            ["legacyCompressedMessageIds", null],
            ["contextAwareness", false],
            ["resetCount", "0"],
            ["extractDistillReplacements", []],
            ["extractDistillReplacements", null],
            ["stats", []],
        ]) {
            assert.throws(
                () =>
                    new CandidateSidecarTransaction(
                        Buffer.from(JSON.stringify({ ...sparse, [key as string]: value })),
                        [],
                    ),
                String(key),
            )
        }
        for (const key of ["origins", "revisions", "regionRevisions", "regionEvidence"]) {
            assert.throws(
                () =>
                    new CandidateSidecarTransaction(
                        Buffer.from(
                            JSON.stringify({
                                ...sparse,
                                manage: { ...sparse.manage, [key]: null },
                            }),
                        ),
                        [],
                    ),
            )
        }
    })
    it("candidate validation and mixed-authority rejection happen before publication or memory preparation", async () => {
        const { messages, serialized } = await produced("held")
        const bytes = Buffer.from(JSON.stringify(serialized))
        const valid = new CandidateSidecarTransaction(bytes, messages).snapshot().candidate
        const bad = structuredClone(valid)
        Object.assign(bad.graph.records[0], { recordIntegrityFingerprint: "bad" }) // closed wrapper cannot accept new fields
        assert.throws(() => new CandidateSidecarTransaction(bytes, messages, bad))
        for (const mix of [
            { ...valid, extractDistillReplacements: {} },
            { ...valid, manage: {} },
            {
                ...valid,
                session: {
                    ...valid.session,
                    manage: { ...(valid.session.manage as object), toolIds: [] },
                },
            },
            { ...valid, session: { ...valid.session, compressJournal: [] } },
            { ...serialized, outputRepresentationAuthority: "journal" },
        ])
            assert.throws(
                () => new CandidateSidecarTransaction(Buffer.from(JSON.stringify(mix)), messages),
            )
    })
    it("sync overflow is a prepared local swap plus pending, never first-v7 migration or disk I/O", () => {
        const bytes = Buffer.from(
            JSON.stringify(historicalV6Snapshot()),
        )
        const migrate = new CandidateSidecarTransaction(bytes, [])
        assert.throws(() => migrate.installOverflowCandidate(), /already-published/)
        assert.equal(migrate.snapshot().memory, undefined)
        const v7 = serializeCandidateV7(migrate.snapshot().candidate, [])
        const changed = decodeCandidateV7(v7, [])
        const prepared = structuredClone(changed)
        prepared.session.stats = { manageTokenCounter: 10, totalManageTokens: 20 }
        const tx = new CandidateSidecarTransaction(v7, [], prepared)
        assert.equal(tx.installOverflowCandidate(), undefined)
        assert.equal(tx.snapshot().memory?.persistencePending, true)
        assert.deepEqual(tx.snapshot().memory?.envelope, prepared)
        assert.notDeepEqual(
            tx.snapshot().memory?.envelope,
            changed,
            "the atomic swap actually changed the prepared state",
        )
        assert.throws(() => tx.installOverflowCandidate())
    })
    it("minimal isolated file transaction, actual old-reader refusal and paired byte rollback", async () => {
        assert.equal(
            process.env.ICM_TEST_XDG_ISOLATED,
            "1",
            "must run via isolated npm test lifecycle",
        )
        const { state, messages } = await produced("held")
        const id = `ses_p4_roundtrip_${++transactionId}`
        const path = getSessionFilePath(id)
        const bytes = Buffer.from(JSON.stringify(historicalV6Snapshot(state)))
        await fs.mkdir(dirname(path), { recursive: true })
        await fs.writeFile(path, bytes, { flag: "wx" })
        const old = await loadHistoricalV6(id)
        assert.ok(old)
        const tx = new CandidateSidecarTransaction(bytes, messages)
        const storage: CandidateSidecarStorage = {
            readCanonical: () => fs.readFile(path),
            async writeExclusive(kind, contents) {
                const handle = `${path}.${kind}`
                await fs.writeFile(handle, contents, { flag: "wx" })
                return handle
            },
            read: (handle) => fs.readFile(handle),
            publish: (temp) => fs.rename(temp, path),
        }
        assert.equal((await tx.publish(id, storage)).status, "published")
        await assert.rejects(loadHistoricalV6(id), /newer ICM/)
        const backup = await fs.readFile(`${path}.backup`)
        assert.deepEqual(backup, bytes)
        // Rollback deliberately uses old code + exact backup, not a downgrade converter.
        await fs.writeFile(`${path}.rollback`, backup, { flag: "wx" })
        await fs.rename(`${path}.rollback`, path)
        assert.deepEqual(await fs.readFile(path), bytes)
        assert.deepEqual(await loadHistoricalV6(id), old)
        // Actual sparse old-reader admission is a separate positive control.
        const sparse: any = historicalV6Snapshot()
        for (const key of [
            "compressJournal",
            "compressSummaries",
            "nextCompressBlockId",
            "compressionOmissionAuthority",
            "legacyCompressedMessageIds",
        ])
            delete sparse[key]
        await fs.writeFile(path, JSON.stringify(sparse))
        assert.ok(await loadHistoricalV6(id))
        assert.equal(
            normalizeCandidateV6Bytes(Buffer.from(JSON.stringify(sparse))).nextCompressBlockId,
            1,
        )
        // Nonempty sparse state exercises the actual incumbent summary bridge, not an empty
        // fixture that would hide lost blocks. Absent IDs are assigned; malformed ones refuse.
        sparse.compressSummaries = [{ anchorMessageId: "m0", summary: "legacy summary" }]
        await fs.writeFile(path, JSON.stringify(sparse))
        const sparseOld = await loadHistoricalV6(id)
        assert.equal(sparseOld!.compressSummaries[0].blockId, 1)
        const bridged = new CandidateSidecarTransaction(
            Buffer.from(JSON.stringify(sparse)),
            messages,
        ).snapshot().candidate
        assert.equal(bridged.graph.records[0].kind, "legacy-compress")
        assert.equal(bridged.graph.nextCompressBlockId, 2)
        assert.deepEqual(
            [...projectHistorical(bridged.graph, messages).replay.activeBlocks.keys()],
            [1],
        )
        sparse.compressSummaries[0].blockId = 0
        assert.throws(
            () => new CandidateSidecarTransaction(Buffer.from(JSON.stringify(sparse)), messages),
            /Malformed summaries/,
        )
    })
})

function projectHistorical(graph: OutputAuthorityCandidateGraph, messages: WithParts[]) {
    const raw = buildRawMessageIndex(messages)
    const replay = validateOutputAuthorityCandidateGraph(graph, raw)
    return {
        replay,
        projection: projectCandidateRequest(
            {
                messages,
                state: graph.outputs,
                compressionView: {
                    omittedMessageIds: replay.omittedMessageIds,
                    activeBlocks: replay.activeBlocks,
                    compressedParentCallIds: new Set(
                        raw.orderedToolCallIds.filter((id) =>
                            replay.omittedMessageIds.has(
                                raw.toolsByCallId.get(id)!.parentMessageId,
                            ),
                        ),
                    ),
                },
                withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() },
                nativeCompactionView: { compactedCallIds: new Set() },
            },
            computeOrderedPartIdsFingerprint,
        ),
    }
}

describe("CP054 H2 actual v6 migration and mixed graph", () => {
    it("historical inconsistent compound topology is rejected by migration, not relabelled as current producer evidence", async () => {
        const { serialized, messages } = await produced("compound", false)
        assert.throws(() => buildHistoricalV6AuthorityMigrationCandidate(serialized, messages), /preserve|retained|selected|induced/i)
    })
    for (const shape of ["removed", "held", "message-preserved", "compound"] as const) {
        it(`frozen ${shape} v6 bind-contract: migration/graph preserves immediate and record-death latent view`, async () => {
            const { state, messages, serialized, record } = await produced(shape)
            const before = structuredClone(serialized)
            const result = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
            assert.equal(result.installable, false)
            assert.deepEqual(serialized, before)
            assert.equal(result.graph.records[0].kind, "recorded-v6-exact-compress")
            if (shape === "compound") assert.deepEqual(record.inducedOutputIds, ["ordinary"])
            else assert.deepEqual(record.inducedOutputIds, [])
            for (const current of [messages, messages.filter((m) => m.info.id !== "m2")]) {
                const { replay, projection } = projectHistorical(result.graph, current)
                const oldReplay = replayCompressionJournal({
                    journal: state.compressJournal!,
                    legacyCompressedMessageIds: state.legacyCompressedMessageIds,
                    commitSurvives: candidateCommitSurvival(
                        buildRawMessageIndex(current),
                        computeOrderedPartIdsFingerprint,
                    ),
                })
                assert.deepEqual(
                    replay,
                    oldReplay,
                    "same exact message/block algebra, including record death",
                )
                const oldRendered = structuredClone(current)
                // Frozen ordinary-tool v6 renderer for this closed fixture class. Summary
                // insertion is excluded below and independently covered by exact replay.
                for (const message of oldRendered) for (const part of message.parts) {
                    if (part.type === "tool" && part.state.status === "completed" && state.manage.toolIds.includes(part.callID)) {
                        part.state.output = REMOVED_TOOL_OUTPUT_REPLACEMENT
                    }
                }
                assert.deepEqual(
                    projection.messages,
                    oldRendered.filter((m) => !oldReplay.omittedMessageIds.has(m.info.id)),
                    "actual v6 flat output bytes/structure, summary insertion separately covered by exact replay",
                )
            }
            validateOutputAuthorityCandidateGraph(
                JSON.parse(JSON.stringify(result.graph)),
                buildRawMessageIndex(messages),
            )
        })
    }
    for (const missingRaw of [false, true]) {
        it(`known induced pair corroboration ${missingRaw ? "in inactive quarantine" : "below barrier"}`, async () => {
            const { serialized, messages } = await produced("compound")
            const raw = missingRaw
                ? messages.map((m) => ({
                      ...m,
                      parts: m.parts.filter((p) => p.type !== "tool" || p.callID !== "ordinary"),
                  }))
                : messages
            const result = buildHistoricalV6AuthorityMigrationCandidate(serialized, raw)
            if (missingRaw) {
                assert.equal(result.graph.outputs.revisions.ordinary, undefined)
                assert.equal(
                    result.graph.outputs.unresolvedLegacyOutputBaselines[0].callId,
                    "ordinary",
                )
                const reappeared = projectHistorical(result.graph, messages).projection.table.get(
                    "ordinary",
                )
                assert.equal(
                    reappeared?.kind,
                    "raw-terminal",
                    "quarantine never activates when raw returns",
                )
            } else assert.equal(result.graph.outputs.revisions.ordinary.renderFrom, 1)
            const broken = structuredClone(serialized)
            delete broken.manage.revisions.ordinary
            assert.throws(
                () => buildHistoricalV6AuthorityMigrationCandidate(broken, raw),
                (error: Error) =>
                    !error.message.includes("ordinary") && /bijection/.test(error.message),
            )
        })
    }
    it("resolvable wrong parent cannot use historical cleanup tolerance", async () => {
        const { serialized, messages } = await produced("compound")
        const ordinary = messages[0].parts.shift()!
        messages[1].parts.push(ordinary)
        assert.throws(
            () => buildHistoricalV6AuthorityMigrationCandidate(serialized, messages),
            /induced|retained/,
        )
    })
    it("reduced-fork orphan requires explicit frozen inactive evidence, never just a floor", async () => {
        const { serialized, messages } = await produced("compound")
        serialized.compressJournal = []
        const result = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        validateOutputAuthorityCandidateGraph(result.graph, buildRawMessageIndex(messages))
        delete result.graph.historicalOutputPrefix
        assert.throws(
            () =>
                validateOutputAuthorityCandidateGraph(result.graph, buildRawMessageIndex(messages)),
            /orphan/,
        )
    })
    it("new live mutation dies to the barrier, not the pre-floor exact prune", async () => {
        const { serialized, messages } = await produced("compound")
        serialized.manage = {
            ...serialized.manage,
            ...makePreCutoverOutputSidecar({
                toolIds: serialized.manage.toolIds.filter((id: string) => id !== "ordinary"),
            }).manage,
        }
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const baseline = projectHistorical(graph, messages).projection.messages
        graph.outputs.revisions.ordinary.revisions.push({
            source: "extract-distill",
            representation: { kind: "extract-distill", text: "new body" },
            commit: { kind: "legacy-message", messageId: "later" },
        })
        const later = {
            info: { id: "later", role: "assistant", time: { created: 400 } },
            parts: [{ id: "later-text", type: "text", text: "later" }],
        } as unknown as WithParts
        assert.notDeepEqual(
            projectHistorical(graph, [...messages, later]).projection.messages.slice(0, -1),
            baseline,
        )
        assert.deepEqual(projectHistorical(graph, messages).projection.messages, baseline)
    })
    it("historical grade cannot exempt new live orphans or malformed conserved row grammar", async () => {
        const { serialized, messages } = await produced("compound")
        serialized.compressJournal = []
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const bad = structuredClone(graph)
        ;(bad.outputs.revisions.ordinary.revisions[0] as any).newField = true
        assert.throws(
            () => validateOutputAuthorityCandidateGraph(bad, buildRawMessageIndex(messages)),
            /unexpected field/,
        )
        const live = structuredClone(graph)
        const row = live.outputs.revisions.ordinary.revisions.shift()!
        live.outputs.revisions.ordinary.renderFrom = 0
        live.outputs.revisions.ordinary.revisions.push(row)
        assert.throws(
            () => validateOutputAuthorityCandidateGraph(live, buildRawMessageIndex(messages)),
            /orphan/,
        )
    })
    it("old→new block consumption and independent death use the single exact replay", async () => {
        const { serialized, messages } = await produced("compound")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const old = serialized.compressJournal[0]
        const source = {
            info: { id: "new-source", role: "assistant", time: { created: 400 } },
            parts: [{ id: "new-text", type: "text", text: "source" }],
        } as unknown as WithParts
        const author = {
            info: { id: "new-author", role: "assistant", time: { created: 500 } },
            parts: [
                {
                    id: "new-part",
                    type: "tool",
                    tool: "compress",
                    callID: "new-call",
                    state: { status: "completed", input: {}, output: "ok" },
                },
            ],
        } as unknown as WithParts
        const raw = [...messages, source, author]
        const topology = deriveExactCandidateTopology({
            raw: buildRawMessageIndex(raw),
            removableMessageIds: ["new-source"],
            removableToolIds: [],
            compoundPreserveCallIds: [],
            evidence: { messagePreserveIds: [], externalBases: [] },
        })
        assert.ok(topology.valid)
        if (!topology.valid) throw Error("complete producer failed")
        topology.topology.omittedMessageIds.push(...old.omittedMessageIds)
        const next = buildValidatedExactCandidateRecord(
            topology.topology,
            {
                authoredKey: {
                    messageOrdinal: 4,
                    messageCreatedAt: 500,
                    messageId: "new-author",
                    partIndex: 0,
                    partId: "new-part",
                    callId: "new-call",
                },
                createdBlockId: 2,
                anchorMessageId: "new-source",
                storedSummary: "new summary",
                consumedBlocks: [
                    {
                        blockId: 1,
                        producerKind: "exact-compress",
                        anchorMessageId: old.anchorMessageId,
                        storedSummaryFingerprint: computeStoredSummaryFingerprint(
                            old.storedSummary,
                        ),
                    },
                ],
                commit: {
                    kind: "tool-call",
                    messageId: "new-author",
                    partId: "new-part",
                    callId: "new-call",
                },
                integrity: {
                    originProof: {
                        kind: "bound-candidate",
                        originBoundFingerprint: "new-contract",
                    },
                    forkLineage: [],
                    recordIntegrityFingerprint: "pending",
                },
            },
            buildRawMessageIndex(raw),
        )
        next.recordIntegrityFingerprint = computeCandidateRecordIntegrity(next)
        graph.records.push(next)
        graph.nextCompressBlockId = 3
        // P4 new complete producer + historical graph pass the SAME transaction serializer.
        const originalBytes = Buffer.from(JSON.stringify(serialized))
        const originalTx = new CandidateSidecarTransaction(originalBytes, raw)
        const envelope = originalTx.snapshot().candidate
        envelope.graph = graph
        const tx = new CandidateSidecarTransaction(originalBytes, raw, envelope)
        const io = memoryStorage(originalBytes)
        assert.equal(
            (await tx.publish(`ses_p4_${++transactionId}`, io.storage)).status,
            "published",
        )
        assert.deepEqual(decodeCandidateV7(io.disk(), raw).graph, graph)
        const malformedNew = structuredClone(envelope)
        Object.assign(malformedNew, { manage: undefined })
        assert.throws(
            () => new CandidateSidecarTransaction(originalBytes, raw, malformedNew),
            /Non-JSON/,
        )
        const fullFork = forkFixture(raw)
        const forked = projectForkedOutputAuthorityCandidateGraph(
            graph,
            raw,
            fullFork.input,
            fullFork.target,
        )
        assert.deepEqual([...forked.replay.activeBlocks.keys()], [2])
        const childConsumer = forked.graph.records[1] as ExactCompressCommitRecordCandidate
        assert.equal(childConsumer.consumedBlocks[0].producerKind, "exact-compress")
        assert.equal(childConsumer.consumedBlocks[0].anchorMessageId, "child-m0")
        assert.deepEqual(
            [
                ...projectHistorical(
                    forked.graph,
                    fullFork.target.filter((m) => m.info.id !== "child-new-author"),
                ).replay.activeBlocks.keys(),
            ],
            [1],
        )
        const prefixFork = forkFixture(raw.filter((m) => m.info.id !== "new-author"))
        assert.deepEqual(
            projectForkedOutputAuthorityCandidateGraph(
                graph,
                raw,
                prefixFork.input,
                prefixFork.target,
            ).graph.records.map((r) => r.kind),
            ["recorded-v6-exact-compress"],
        )
        assert.deepEqual([...projectHistorical(graph, raw).replay.activeBlocks.keys()], [2])
        assert.deepEqual(
            [
                ...projectHistorical(
                    graph,
                    raw.filter((m) => m.info.id !== "new-author"),
                ).replay.activeBlocks.keys(),
            ],
            [1],
        )
        assert.deepEqual(
            [
                ...projectHistorical(
                    graph,
                    raw.filter((m) => m.info.id !== "m2"),
                ).replay.activeBlocks.keys(),
            ],
            [2],
        )
        // Synthetic stored-combination controls: same commit does not license conflicting
        // known ownership, even when the two arms could not be emitted together today.
        const collision = structuredClone(next)
        collision.consumedBlocks = []
        collision.omittedMessageIds = ["new-source"]
        collision.marginallyNewlyOmittedMessageIds = ["new-source"]
        collision.commit = old.commit
        collision.outputEffects = [
            {
                callId: "ordinary",
                parentMessageId: "m0",
                disposition: "surviving-revision",
                parentBases: ["configured-protection"],
            },
        ]
        collision.recordIntegrityFingerprint = computeCandidateRecordIntegrity(collision)
        const historical = graph.records[0]
        for (const records of [
            [historical, collision],
            [collision, historical],
        ]) {
            assert.throws(
                () =>
                    validateOutputAuthorityCandidateGraph(
                        { ...graph, records },
                        buildRawMessageIndex(raw),
                    ),
                /same-commit output ownership/,
            )
        }
        const removal = structuredClone(collision)
        removal.outputEffects = []
        removal.selectedSourceMessageIds.unshift("m0")
        removal.removableMessageIds.unshift("m0")
        removal.omittedMessageIds.unshift("m0")
        removal.marginallyNewlyOmittedMessageIds.unshift("m0")
        removal.recordIntegrityFingerprint = computeCandidateRecordIntegrity(removal)
        for (const records of [
            [historical, removal],
            [removal, historical],
        ]) {
            assert.throws(
                () =>
                    validateOutputAuthorityCandidateGraph(
                        { ...graph, records },
                        buildRawMessageIndex(raw),
                    ),
                /surviving parent/,
            )
        }
        const orphan = structuredClone(collision)
        orphan.authoredKey = old.authoredKey
        orphan.outputEffects = []
        orphan.recordIntegrityFingerprint = computeCandidateRecordIntegrity(orphan)
        assert.throws(
            () =>
                validateOutputAuthorityCandidateGraph(
                    { ...graph, records: [orphan] },
                    buildRawMessageIndex(raw),
                ),
            /orphan/,
        )
    })
    for (const defect of [
        "fingerprint",
        "new-field",
        "new-version",
        "missing-pair",
        "wrong-owner",
        "wrong-form",
        "high-water",
    ] as const) {
        it(`whole candidate refuses ${defect} without changing source`, async () => {
            const { serialized, messages } = await produced("compound")
            const r = serialized.compressJournal[0]
            if (defect === "fingerprint") r.storedSummary += "bad"
            if (defect === "new-field") {
                Object.assign(r, { outputEffects: [] })
                r.recordIntegrityFingerprint = recomputeRecordIntegrity(r)
            }
            if (defect === "new-version") serialized.persistedVersion = 7
            if (defect === "missing-pair") delete serialized.manage.revisions.ordinary
            if (defect === "wrong-owner") {
                const key = serialized.manage.revisions.ordinary[0].authoredKey
                assert.ok(key)
                key.callId = "wrong"
            }
            if (defect === "wrong-form")
                serialized.manage.revisions.ordinary[0].representation = {
                    kind: "extract-distill",
                    text: "wrong",
                }
            if (defect === "high-water") serialized.nextCompressBlockId = 1
            const before = structuredClone(serialized)
            assert.throws(() => buildHistoricalV6AuthorityMigrationCandidate(serialized, messages))
            assert.deepEqual(serialized, before)
        })
    }
    it("H3 empty copied prefix yields an empty inert graph; source is unchanged", async () => {
        const { serialized, messages } = await produced("removed")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const before = structuredClone(graph)
        const result = projectForkedOutputAuthorityCandidateGraph(
            graph,
            messages,
            {
                sourceSessionID: "source",
                targetSessionID: "child",
                messageIDMap: {},
                partIDMap: {},
                copiedCallIDs: [],
            },
            [],
        )
        assert.equal(result.installable, false)
        assert.deepEqual(result.graph.records, [])
        assert.deepEqual(result.graph.outputs.revisions, {})
        assert.deepEqual(graph, before)
    })
    it("shared graph dispatch revalidates wrapped old grammar/digest, never trusts a historical tag", async () => {
        const { serialized, messages } = await produced("removed")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        for (const defect of ["digest", "new-field", "grade", "inherited-grade"] as const) {
            const bad = structuredClone(graph)
            const wrapped = bad.records[0] as RecordedV6ExactCompress
            if (defect === "digest") wrapped.record.storedSummary += "changed"
            if (defect === "new-field") {
                ;(wrapped.record as any).outputEffects = []
                wrapped.record.recordIntegrityFingerprint = recomputeRecordIntegrity(wrapped.record)
            }
            if (defect === "grade") (bad as any).historicalOutputPrefix = "trust-me"
            if (defect === "inherited-grade") {
                delete bad.historicalOutputPrefix
                Object.setPrototypeOf(bad, { historicalOutputPrefix: "recorded-v6" })
            }
            assert.throws(() =>
                validateOutputAuthorityCandidateGraph(bad, buildRawMessageIndex(messages)),
            )
        }
    })
    it("bind-contract exact ownership coexists with degraded history and absent-call flat quarantine", async () => {
        const { serialized, messages } = await produced("compound")
        const degraded: ToolRevision = {
            source: "compress-induced",
            representation: { kind: "prune" },
            commit: { kind: "legacy-unanchored" },
        }
        serialized.manage.revisions.second = [degraded]
        serialized.manage = {
            ...serialized.manage,
            ...makePreCutoverOutputSidecar({
                toolIds: [...serialized.manage.toolIds, "absent-call"],
                origins: { "absent-call": { source: "prune", originMessageId: "absent-origin" } },
            }).manage,
        }
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        assert.deepEqual(graph.outputs.revisions.second.revisions[0], degraded)
        assert.equal(graph.outputs.revisions.second.renderFrom, 1)
        assert.equal(graph.outputs.unresolvedLegacyOutputBaselines[0].callId, "absent-call")
        assert.equal(graph.outputs.revisions["absent-call"], undefined)
        assert.deepEqual((graph.records[0] as RecordedV6ExactCompress).record.inducedOutputIds, [
            "ordinary",
        ])
        const corrupt = structuredClone(graph)
        ;(corrupt.outputs.unresolvedLegacyOutputBaselines[0] as any).revisions = "bad"
        assert.throws(
            () => validateOutputAuthorityCandidateGraph(corrupt, buildRawMessageIndex(messages)),
            (error: Error) =>
                /quarantine/.test(error.message) && !error.message.includes("absent-call"),
        )
    })
})

function forkFixture(messages: readonly WithParts[]) {
    const target = structuredClone(messages) as WithParts[]
    const input = {
        sourceSessionID: "source",
        targetSessionID: "child",
        messageIDMap: {} as Record<string, string>,
        partIDMap: {} as Record<string, string>,
        copiedCallIDs: [] as string[],
    }
    for (const message of target) {
        input.messageIDMap[message.info.id] = `child-${message.info.id}`
        message.info.id = `child-${message.info.id}`
        for (const part of message.parts) {
            input.partIDMap[part.id] = `child-${part.id}`
            part.id = `child-${part.id}`
            if (part.type === "tool") input.copiedCallIDs.push(part.callID)
        }
    }
    return { input, target }
}

describe("CP054 H3 historical fork closure", () => {
    it("request-tail bind-contract reseals child prefix; post-floor death restores carried barrier", async () => {
        const { serialized, messages } = await produced("compound", true, true)
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const later = {
            info: { id: "later", role: "assistant", time: { created: 500 } },
            parts: [{ id: "later-text", type: "text", text: "later" }],
        } as unknown as WithParts
        const raw = [...messages, later]
        graph.outputs.revisions.ordinary.revisions.push({
            source: "extract-distill",
            representation: { kind: "extract-distill", text: "new body" },
            commit: { kind: "legacy-message", messageId: "later" },
        })
        const { input, target } = forkFixture(raw)
        const child = projectForkedOutputAuthorityCandidateGraph(graph, raw, input, target)
        const record = (child.graph.records[0] as RecordedV6ExactCompress).record
        assert.equal(record.commit.kind, "request-tail")
        assert.equal(
            record.commit.kind === "request-tail" && record.commit.orderedPartIdsFingerprint,
            computeOrderedPartIdsFingerprint(["child-p-compress-call", "child-p-execute-call"]),
        )
        const restored = projectHistorical(
            child.graph,
            target.filter((m) => m.info.id !== "child-later"),
        )
        const baseline = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        assert.deepEqual(
            restored.projection.messages,
            forkFixture(
                projectHistorical(baseline.graph, messages).projection.messages as WithParts[],
            ).target,
        )
        const next = forkFixture(target)
        next.input.sourceSessionID = "child"
        next.input.targetSessionID = "grandchild"
        projectForkedOutputAuthorityCandidateGraph(child.graph, target, next.input, next.target)
    })
    it("reduced-fork dormant orphans preserve source grade without gaining a record owner", async () => {
        const { serialized, messages } = await produced("compound")
        serialized.compressJournal = []
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const { input, target } = forkFixture(messages)
        const child = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
        assert.deepEqual(child.graph.records, [])
        assert.equal(child.graph.historicalOutputPrefix, "recorded-v6")
        assert.equal(child.graph.outputs.revisions.ordinary.renderFrom, 1)
        delete child.graph.historicalOutputPrefix
        assert.throws(
            () => validateOutputAuthorityCandidateGraph(child.graph, buildRawMessageIndex(target)),
            /orphan/,
        )
    })
    for (const shape of ["removed", "held", "message-preserved", "compound"] as const) {
        it(`frozen ${shape} v6 bind-contract: migration/full fork/reload/render and multihop`, async () => {
            const { serialized, messages } = await produced(shape)
            const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
            const before = structuredClone(graph),
                { input, target } = forkFixture(messages)
            const child = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
            const source = graph.records[0] as RecordedV6ExactCompress
            const current = child.graph.records[0] as RecordedV6ExactCompress
            assert.equal(current.kind, "recorded-v6-exact-compress")
            assert.equal(
                current.record.recordIntegrityFingerprint,
                computeHistoricalV6RecordIntegrity(current.record),
            )
            assert.notEqual(
                current.record.recordIntegrityFingerprint,
                source.record.recordIntegrityFingerprint,
            )
            assert.deepEqual(current.record.originProof, source.record.originProof)
            assert.equal(
                current.record.forkLineage[0].sourceRecordIntegrityFingerprint,
                source.record.recordIntegrityFingerprint,
            )
            const reloaded = JSON.parse(JSON.stringify(child.graph))
            assert.deepEqual(
                validateOutputAuthorityCandidateGraph(reloaded, buildRawMessageIndex(target)),
                child.replay,
            )
            const expected = forkFixture(
                projectHistorical(graph, messages).projection.messages as WithParts[],
            ).target
            assert.deepEqual(projectHistorical(reloaded, target).projection.messages, expected)
            assert.deepEqual(graph, before)
            const next = forkFixture(target)
            next.input.sourceSessionID = "child"
            next.input.targetSessionID = "grandchild"
            const grandchild = projectForkedOutputAuthorityCandidateGraph(
                child.graph,
                target,
                next.input,
                next.target,
            )
            const twice = grandchild.graph.records[0] as RecordedV6ExactCompress
            assert.equal(
                twice.record.forkLineage[1].sourceRecordIntegrityFingerprint,
                current.record.recordIntegrityFingerprint,
            )
            assert.deepEqual(twice.record.originProof, source.record.originProof)
            twice.record.storedSummary = "mutated return"
            assert.notEqual(current.record.storedSummary, "mutated return")
            assert.deepEqual(graph, before)
        })
    }
    it("prefix before commit drops record and exact row but retains the migration barrier", async () => {
        const { serialized, messages } = await produced("compound")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const { input, target } = forkFixture(messages.slice(0, 2))
        const child = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
        assert.deepEqual(child.graph.records, [])
        assert.equal(child.graph.outputs.revisions.ordinary.renderFrom, 0)
        assert.equal(
            child.graph.outputs.revisions.ordinary.revisions[0].source,
            "migration-barrier",
        )
    })
    it("dead source boundary is not revived by a copied CallID under another part", async () => {
        const { serialized, messages } = await produced("compound")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        messages[2].parts[1].id = "replacement-execute"
        const { input, target } = forkFixture(messages)
        const child = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
        assert.deepEqual(child.graph.records, [])
        assert.equal(child.graph.outputs.revisions.ordinary.renderFrom, 0)
    })
    it("uncopied induced membership and stream drop together; contradictory copied mapping refuses", async () => {
        const { serialized, messages } = await produced("compound")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const { input, target } = forkFixture(messages)
        input.copiedCallIDs = input.copiedCallIDs.filter((id) => id !== "ordinary")
        const child = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
        assert.deepEqual(
            (child.graph.records[0] as RecordedV6ExactCompress).record.inducedOutputIds,
            [],
        )
        assert.equal(child.graph.outputs.revisions.ordinary, undefined)
        const bad = forkFixture(messages)
        const moved = bad.target[0].parts.shift()!
        bad.target[1].parts.push(moved)
        assert.throws(
            () =>
                projectForkedOutputAuthorityCandidateGraph(graph, messages, bad.input, bad.target),
            /mapping|parent/,
        )
    })
    it("copied quarantine remaps only existing pair identities, never activates; uncopied evidence drops", async () => {
        const { serialized, messages } = await produced("compound")
        const absent = messages.map((m) => ({
            ...m,
            parts: m.parts.filter((p) => p.type !== "tool" || p.callID !== "ordinary"),
        }))
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, absent)
        const unresolved = forkFixture(absent)
        unresolved.input.copiedCallIDs.push("ordinary")
        assert.throws(
            () =>
                projectForkedOutputAuthorityCandidateGraph(
                    graph,
                    absent,
                    unresolved.input,
                    unresolved.target,
                ),
            /missing parent/,
        )
        // Raw reappearance permits mapping, not rendering/activation of quarantine.
        const { input, target } = forkFixture(messages)
        const child = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
        assert.equal(child.graph.outputs.revisions.ordinary, undefined)
        assert.equal(
            projectHistorical(child.graph, target).projection.table.get("ordinary")?.kind,
            "raw-terminal",
        )
        assert.deepEqual(
            child.graph.outputs.unresolvedLegacyOutputBaselines[0].revisions[0].commit,
            (child.graph.records[0] as RecordedV6ExactCompress).record.commit,
        )
        input.copiedCallIDs = input.copiedCallIDs.filter((id) => id !== "ordinary")
        const dropped = projectForkedOutputAuthorityCandidateGraph(graph, messages, input, target)
        assert.deepEqual(dropped.graph.outputs.unresolvedLegacyOutputBaselines, [])
        assert.deepEqual(
            (dropped.graph.records[0] as RecordedV6ExactCompress).record.inducedOutputIds,
            [],
        )
    })
    it("dropping a barrier cannot drop an owned row while retaining its historical owner", async () => {
        const { serialized, messages } = await produced("compound")
        const { graph } = buildHistoricalV6AuthorityMigrationCandidate(serialized, messages)
        const barrier = graph.outputs.revisions.ordinary.revisions[1]
        barrier.commit = { kind: "legacy-message", messageId: "barrier-origin" }
        const source = [
            ...messages,
            {
                info: { id: "barrier-origin", role: "assistant", time: { created: 400 } },
                parts: [{ id: "barrier-text", type: "text", text: "origin" }],
            } as unknown as WithParts,
        ]
        const { input, target } = forkFixture(messages)
        assert.throws(
            () => projectForkedOutputAuthorityCandidateGraph(graph, source, input, target),
            /bijection/,
        )
        const all = forkFixture(source)
        const carried = projectForkedOutputAuthorityCandidateGraph(
            graph,
            source,
            all.input,
            all.target,
        )
        assert.equal(carried.graph.outputs.revisions.ordinary.renderFrom, 1)
    })
})
