import { test } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { projectGraphAndCold } from "./cp054-projected-fork-fixture.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { deriveExactCandidateTopology, buildValidatedExactCandidateRecord } from "../lib/state/exact-candidate-topology.js"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph.js"
import { computeHistoricalV6RecordIntegrity } from "../lib/state/output-authority-historical-v6.js"
import { CandidateSidecarTransaction } from "../lib/state/output-authority-transaction-candidate.js"
import { historicalV6Snapshot, makePreCutoverOutputSidecar } from "./output-authority-fixtures.js"

function message(id: string, calls: string[] = []): any {
    return { info: { id, role: "assistant", time: { created: 1 } }, parts: calls.length ? calls.map((callID) => ({ id: `part-${callID}`, type: "tool", tool: "read", callID, state: { status: "completed", input: {}, output: `raw-${callID}` } })) : [{ id: `text-${id}`, type: "text", text: "plain" }] }
}

// R47 retires the custody writer's warning/toast-after-sidecar-publish assertions. Native
// whole-unit positive/negative replacement: host-v2-r47-fork-units.test.ts. These four cases
// retain the real historical conversion and graph projection/cold-loader duties; not Core copy.
for (const historical of [false, true]) for (const partial of [false, true]) test(`kernel projection ${historical ? "recorded-v6" : "current"}: ${partial ? "missing output occurrences" : "ordinary carry"}`, async () => {
    const originalRaw = [message("source-parent", ["kept", "effect", "independent"]), message("source-remove"), message("source-author", ["author"]), message("source-execute", ["execute"])]
    const rawIndex = buildRawMessageIndex(originalRaw)
    const topology = deriveExactCandidateTopology({ raw: rawIndex, removableMessageIds: ["source-remove"], removableToolIds: ["effect"], compoundPreserveCallIds: ["kept"], evidence: { messagePreserveIds: [], externalBases: [] } })
    assert.ok(topology.valid)
    if (!topology.valid) return
    const commit = { kind: "tool-call" as const, messageId: "source-execute", partId: "part-execute", callId: "execute" }
    const authoredKey = { messageId: "source-author", messageOrdinal: 2, messageCreatedAt: 1, partIndex: 0, partId: "part-author", callId: "author" }
    const record = buildValidatedExactCandidateRecord(topology.topology, { authoredKey, createdBlockId: 1, anchorMessageId: "source-remove", storedSummary: partial ? "Summary quotes source-parent" : "Plain summary", consumedBlocks: [], commit, integrity: { originProof: { kind: "bound-candidate", originBoundFingerprint: "fixture" }, forkLineage: [], recordIntegrityFingerprint: "pending" } }, rawIndex)
    record.recordIntegrityFingerprint = candidateIntegrity(record)
    const source = createSessionState()
    source.sessionId = `soft-source-${historical}-${partial}`
    source.outputAuthority.records = [record]
    source.outputAuthority.nextCompressBlockId = 2
    const row = { source: "compress-induced" as const, representation: { kind: "prune" as const }, commit, authoredKey }
    source.outputAuthority.outputs.revisions.effect = { renderFrom: 0, revisions: [row] }
    const body = partial ? "Body quotes source-parent" : "Plain body"
    source.outputAuthority.outputs.revisions.independent = { renderFrom: 0, revisions: [{ source: "extract-distill", representation: { kind: "extract-distill", text: body }, commit: { kind: "legacy-unanchored" } }] }
    if (historical) {
        const old = historicalV6Snapshot()
        const { outputEffects, ...fields } = record
        const oldRecord = { ...fields, commit, originProof: { kind: "bound-candidate" as const, originBoundFingerprint: "fixture" }, inducedOutputIds: outputEffects.map((effect) => effect.callId) }
        oldRecord.recordIntegrityFingerprint = computeHistoricalV6RecordIntegrity(oldRecord)
        old.compressJournal = [oldRecord]
        old.nextCompressBlockId = 2
        old.manage.revisions = { effect: [row] }
        old.extractDistillReplacements = makePreCutoverOutputSidecar({ extractDistillReplacements: { independent: body } }).extractDistillReplacements
        source.outputAuthority = new CandidateSidecarTransaction(Buffer.from(JSON.stringify(old)), originalRaw).snapshot().candidate.graph
    }
    // Real host cleanup may remove body occurrences while the exact record remains valid.
    const raw = structuredClone(originalRaw)
    if (partial) raw[0].parts = raw[0].parts.filter((part: any) => part.callID === "independent")
    const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession() { return this } }
    const child = await projectGraphAndCold({ state: source, config: deepCloneConfig(defaultConfig), logger }, raw)
    assert.equal(child.state.outputAuthority.records.length, 1)
    assert.equal(source.outputAuthority.records.length, 1)
})
