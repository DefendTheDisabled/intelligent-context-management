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
    const state = createSessionState()
    state.sessionId = "ses_historical_test"
    state.contextAwareness.managementPhaseActive = true
    if (shape === "compound") state.manageableIdMap.set("msg0000-keep00", "keep00")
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
            ...(shape === "compound" ? { preserve: ["msg0000-keep00"] } : {}),
        },
        {
            sessionID: state.sessionId,
            messageID: "m2",
            callID: "compress-call",
            ask: async () => {},
        },
    )
    assert.equal(state.stagedOps.length, 1)
    // Bind-contract witness ONLY: Finding A removes this parent before the public producer
    // reaches bind. Supply the consistent selected topology that bind's v6 contract accepts.
    // This does NOT demonstrate a successful current public compound-preserve operation.
    if (shape === "compound" && consistentBindTopology) {
        const staged = state.stagedOps[0]
        if (staged.tool !== "compress") throw new Error("expected staged compress")
        staged.manageableMessageIds.unshift("m0")
    }
    const prepared = prepareStagedQueue(state, messages, logger)
    const reading = { messageId: "m1", stepFinishPartId: "sf1", timeCreated: 200 }
    const compiled = compileQueue(
        messages,
        buildManagementActiveView(
            state,
            messages,
            buildRawMessageIndex(messages).orderedToolCallIds,
        ),
        prepared.ops,
        {
            ordinaryCounterId: "provider-usage",
            reading,
            overflowCounterId: "overflow-o200k",
            provider: "openai",
            model: "gpt-5.5",
            tokenizer: "o200k",
        },
    )
    assert.equal(compiled.valid, true, "actual staged producer must compile exactly")
    if (!compiled.valid || compiled.empty)
        throw new Error("fixture did not compile a nonempty plan")
    const bound = bindCommitCandidate({
        state,
        raw: buildRawMessageIndex(messages),
        prepared,
        plan: compiled.plan as UnboundComposedQueuePlan,
        commitBoundary: requestTail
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
    it("the codec has only closed inert importers and no evolving digest dependency", () => {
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
    it("Finding A: current public compound-preserve producer is rejected, not an operational witness", async () => {
        await assert.rejects(produced("compound", false), /preserve evidence.*not retained/)
    })
    for (const shape of ["removed", "held", "message-preserved", "compound"] as const) {
        it(`${shape === "compound" ? "compound BIND-CONTRACT" : `${shape} public producer`}: serializer/migration/graph preserves immediate and record-death latent view`, async () => {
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
                    journal: state.compressJournal,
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
                applyManagement(state, logger, deepCloneConfig(defaultConfig), oldRendered)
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
                r.outputEffects = []
                r.recordIntegrityFingerprint = recomputeRecordIntegrity(r)
            }
            if (defect === "new-version") serialized.persistedVersion = 7
            if (defect === "missing-pair") delete serialized.manage.revisions.ordinary
            if (defect === "wrong-owner")
                serialized.manage.revisions.ordinary[0].authoredKey.callId = "wrong"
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
        const degraded = {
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
        it(`${shape === "compound" ? "bind-contract compound" : `public ${shape}`}: migration/full fork/reload/render and multihop`, async () => {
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
