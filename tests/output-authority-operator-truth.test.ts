import { test } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { createSessionForkedHandler } from "../lib/fork.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { deriveExactCandidateTopology, buildValidatedExactCandidateRecord } from "../lib/state/exact-candidate-topology.js"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph.js"
import { computeHistoricalV6RecordIntegrity } from "../lib/state/output-authority-historical-v6.js"
import { CandidateSidecarTransaction } from "../lib/state/output-authority-transaction-candidate.js"
import { historicalV6Snapshot, makePreCutoverOutputSidecar } from "./output-authority-fixtures.js"
import { loadSessionState, getSessionFilePath } from "../lib/state/persistence.js"
import { readFileSync } from "node:fs"

function message(id: string, calls: string[] = []): any {
    return { info: { id, role: "assistant", time: { created: 1 } }, parts: calls.length ? calls.map((callID) => ({ id: `part-${callID}`, type: "tool", tool: "read", callID, state: { status: "completed", input: {}, output: `raw-${callID}` } })) : [{ id: `text-${id}`, type: "text", text: "plain" }] }
}

for (const historical of [false, true]) for (const partial of [false, true]) test(`real fork ${historical ? "recorded-v6" : "current"}: ${partial ? "partial-carry/prose warnings" : "ordinary carry stays quiet"}`, async () => {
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
    const child = structuredClone(raw)
    const input = { sourceSessionID: source.sessionId, targetSessionID: `soft-target-${historical}-${partial}`, messageIDMap: {} as Record<string, string>, partIDMap: {} as Record<string, string>, copiedCallIDs: partial ? ["independent", "author", "execute"] : ["kept", "effect", "independent", "author", "execute"] }
    for (const msg of child) {
        const old = msg.info.id
        input.messageIDMap[old] = `child-${old}`
        msg.info.id = `child-${old}`
        for (const part of msg.parts) { input.partIDMap[part.id] = `child-${part.id}`; part.id = `child-${part.id}` }
    }
    const warnings: any[] = []
    let persistedBeforeWarning = false
    const logger: any = { info() {}, debug() {}, error() {}, warn(name: string, detail: any) { if (name === "ICM fork migration soft verification warnings") {
        persistedBeforeWarning = JSON.parse(readFileSync(getSessionFilePath(input.targetSessionID), "utf8")).persistedVersion === 7
        warnings.push(detail)
    } }, forSession() { return this } }
    const client = { session: { messages: async ({ path }: any) => ({ data: path.id === source.sessionId ? raw : child }) } }
    await createSessionForkedHandler(client, new Map([[source.sessionId, source]]), logger)(input)
    assert.equal(persistedBeforeWarning, partial)
    assert.equal(warnings.length, partial ? 1 : 0)
    if (partial) {
    assert.ok(warnings[0].warnings.includes("source message ID appears in compress summary prose"))
    assert.ok(warnings[0].warnings.includes("source message ID appears in carried output revision text"))
    assert.ok(warnings[0].warnings.includes("b1: 1 preserve-evidence entr(ies) not copied"))
    assert.ok(warnings[0].warnings.includes(historical ? "b1: 1 induced output call(s) not copied" : "b1: 1 output effect(s) not copied"))
    }
    const saved = await loadSessionState(input.targetSessionID, logger, child)
    assert.equal(saved?.graph.records.length, 1)
    assert.equal(source.outputAuthority.records.length, 1)
})
