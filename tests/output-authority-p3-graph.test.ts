import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { buildRawMessageIndex, getCanonicalBody } from "../lib/messages/active-representation.js"
import { deriveExactCandidateTopology } from "../lib/state/exact-candidate-topology.js"
import { buildValidatedExactCandidateRecord } from "./exact-candidate-record-fixture.js"
import { candidateIntegrity, validateOutputAuthorityCandidateGraph, type OutputAuthorityCandidateGraph as MixedGraph } from "../lib/state/output-authority-candidate-graph.js"
import { buildOutputAuthorityMigrationCandidate } from "../lib/state/output-authority-migration-candidate.js"
import { projectCandidateRequest, activeManagedCallIds } from "../lib/state/output-authority-candidate-render.js"
import { computeOrderedPartIdsFingerprint, computeStoredSummaryFingerprint } from "../lib/state/fingerprints.js"
import type { AuthoredMutationKey, CommitBoundary, ExactCompressCommitRecordCandidate, ToolRevision, WithParts } from "../lib/state/types.js"

// These producer fixtures are complete-new only. Historical support has separate tests.
// CP-ctx-074 R2 removed v1's graph-fork projector: its pure fork cases are retired, and mixed
// cases keep their source-graph validation/projection assertions. ICM 3.x forks through Core's
// remap and lifecycle (host-v2-r47-fork-units, host-v2-lineage-differential).
type OutputAuthorityCandidateGraph = Omit<MixedGraph, "records"> & { records: Exclude<MixedGraph["records"][number], { kind: "recorded-v6-exact-compress" }>[] }

function message(id: string, calls: string[] = []): WithParts {
    return { info: { id, role: "assistant", time: { created: 1 } }, parts: calls.length ? calls.map((callID) => ({
        id: `part-${callID}`, type: "tool", tool: "read", callID,
        state: { status: "completed", input: {}, output: `raw-${callID}` },
    })) : [{ id: `text-${id}`, type: "text", text: `text-${id}` }] } as unknown as WithParts
}
function messages() { return [message("P", ["a", "b"]), message("R1"), message("R2"), message("A1", ["author1"]), message("A2", ["author2"]), message("E", ["execute"])] }
const commit: CommitBoundary = { kind: "tool-call", messageId: "E", partId: "part-execute", callId: "execute" }
function key(raw: WithParts[], id: number): AuthoredMutationKey {
    return { messageId: `A${id}`, messageOrdinal: raw.findIndex((msg) => msg.info.id === `A${id}`),
        messageCreatedAt: 1, partIndex: 0, partId: `part-author${id}`, callId: `author${id}` }
}

/** Actual topology + candidate record producers; revision ownership is derived from their
 * effects rather than independently hand-authoring the valid side of the bijection. */
function produce(raw: WithParts[], id: number, calls = ["b"], preserve: string[] = [], predecessor?: ExactCompressCommitRecordCandidate) {
    const result = deriveExactCandidateTopology({ raw: buildRawMessageIndex(raw), removableMessageIds: [`R${id}`],
        removableToolIds: calls, compoundPreserveCallIds: preserve,
        evidence: { messagePreserveIds: [], externalBases: [{ parentMessageId: "P", parentBases: ["configured-protection"] }] } })
    assert.equal(result.valid, true)
    if (!result.valid) throw Error("producer failed")
    if (predecessor) result.topology.omittedMessageIds.push(...predecessor.omittedMessageIds)
    const record = buildValidatedExactCandidateRecord(result.topology, {
        authoredKey: key(raw, id), createdBlockId: id, anchorMessageId: `R${id}`, storedSummary: `summary-${id}`,
        consumedBlocks: predecessor ? [{ blockId: predecessor.createdBlockId, producerKind: "exact-compress",
            anchorMessageId: predecessor.anchorMessageId, storedSummaryFingerprint: computeStoredSummaryFingerprint(predecessor.storedSummary) }] : [],
        commit, integrity: { originProof: { kind: "bound-candidate", originBoundFingerprint: `bound-${id}` }, forkLineage: [], recordIntegrityFingerprint: "pending" },
    }, buildRawMessageIndex(raw))
    record.recordIntegrityFingerprint = candidateIntegrity(record)
    return record
}
function graph(records: ExactCompressCommitRecordCandidate[]): OutputAuthorityCandidateGraph {
    const outputs: OutputAuthorityCandidateGraph["outputs"] = { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] }
    for (const record of records) for (const effect of record.outputEffects) {
        if (effect.disposition !== "surviving-revision") continue
        const stream = outputs.revisions[effect.callId] ??= { revisions: [], renderFrom: 0 }
        stream.revisions.push({ source: "compress-induced", representation: { kind: "prune" }, commit: record.commit, authoredKey: record.authoredKey })
    }
    return { records, outputs, nextCompressBlockId: 50, legacyCompressedMessageIds: [] }
}
function validate(value: OutputAuthorityCandidateGraph, raw = messages()) { return validateOutputAuthorityCandidateGraph(value, buildRawMessageIndex(raw)) }
function reseal(value: OutputAuthorityCandidateGraph) { for (const record of value.records) record.recordIntegrityFingerprint = candidateIntegrity(record) }
function project(value: OutputAuthorityCandidateGraph, raw: WithParts[]) {
    const replay = validate(value, raw)
    const index = buildRawMessageIndex(raw)
    return projectCandidateRequest({ messages: raw, state: value.outputs,
        compressionView: { omittedMessageIds: replay.omittedMessageIds, activeBlocks: replay.activeBlocks,
            compressedParentCallIds: new Set(index.orderedToolCallIds.filter((id) => replay.omittedMessageIds.has(index.toolsByCallId.get(id)!.parentMessageId))) },
        withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() }, nativeCompactionView: { compactedCallIds: new Set() },
    }, computeOrderedPartIdsFingerprint)
}

describe("CP054 P3 shared candidate graph", () => {
    function migrated(raw = messages()) {
        const value = graph([produce(raw, 1)])
        const oldRow = structuredClone(value.outputs.revisions.b.revisions[0]) as ToolRevision
        value.outputs = buildOutputAuthorityMigrationCandidate({
            revisions: { b: [oldRow] }, toolIds: new Set(), origins: new Map(),
            extractDistillReplacements: new Map(), overflowWithheldCallIds: new Set(),
        }, raw).candidate
        return value
    }
    it("actual migration preserves exact historical ownership below a raw barrier without activating it", () => {
        const raw = messages(), value = migrated(raw)
        assert.equal(value.outputs.revisions.b.renderFrom, 1)
        assert.equal(value.outputs.revisions.b.revisions[1].source, "migration-barrier")
        validate(value, raw)
        assert.equal(getCanonicalBody(project(value, raw).table.get("b")!), "raw-b", "historical prune stays invisible")
        const dead = raw.filter((msg) => msg.info.id !== "E")
        assert.equal(getCanonicalBody(project(value, dead).table.get("b")!), "raw-b")
        assert.equal(validate(value, dead).activeBlocks.size, 0)
    })
    it("post-floor death returns to migration baseline, never the structurally owned old prune", () => {
        const raw = [...messages(), message("LATER")], value = migrated(raw)
        value.outputs.revisions.b.revisions.push({ source: "extract-distill", representation: { kind: "extract-distill", text: "new body" }, commit: { kind: "legacy-message", messageId: "LATER" } })
        assert.equal(getCanonicalBody(project(value, raw).table.get("b")!), "new body")
        assert.equal(getCanonicalBody(project(value, raw.filter((msg) => msg.info.id !== "LATER")).table.get("b")!), "raw-b")
    })
    for (const defect of ["orphan", "wrong-owner", "subsumed", "duplicate", "mixed-not-proof", "quarantine-not-proof"] as const) {
        it(`actual migration does not hide dormant ${defect} ownership defects`, () => {
            const value = migrated(), record = value.records[0] as ExactCompressCommitRecordCandidate
            const row = value.outputs.revisions.b.revisions[0] as ToolRevision
            if (defect === "orphan") value.records = []
            if (defect === "wrong-owner") row.authoredKey = key(messages(), 2)
            if (defect === "mixed-not-proof") row.commit = { kind: "legacy-unanchored" }
            if (defect === "duplicate") { value.outputs.revisions.b.revisions.unshift(structuredClone(row)); value.outputs.revisions.b.renderFrom++ }
            if (defect === "quarantine-not-proof") {
                value.outputs.unresolvedLegacyOutputBaselines = [{ callId: "b", marked: false, revisions: [row] }]
                delete value.outputs.revisions.b
            }
            if (defect === "subsumed") {
                record.selectedSourceMessageIds.unshift("P"); record.removableMessageIds.unshift("P")
                record.omittedMessageIds.unshift("P"); record.marginallyNewlyOmittedMessageIds.unshift("P")
                record.outputEffects = [{ callId: "b", parentMessageId: "P", disposition: "subsumed-by-parent-removal" }]
                reseal(value)
            }
            assert.throws(() => validate(value))
        })
    }
    it("mixed/degraded pre-floor evidence can remain dormant but cannot claim an exact owner", () => {
        const raw = messages(), value = migrated(raw)
        value.records = []
        ;(value.outputs.revisions.b.revisions[0] as ToolRevision).commit = { kind: "legacy-message", messageId: "E" }
        validate(value, raw)
        assert.equal(getCanonicalBody(project(value, raw).table.get("b")!), "raw-b")
    })
    it("bind/load share one gate: fresh strict corroboration differs only on historical attrition and bind marginal evidence", () => {
        const raw = messages(), value = graph([produce(raw, 1)])
        const index = buildRawMessageIndex(raw)
        validateOutputAuthorityCandidateGraph(value, index, { rawMode: "construction", bindingCommit: commit, preCommitOmittedMessageIds: new Set() })
        assert.throws(() => validateOutputAuthorityCandidateGraph(value, index, { bindingCommit: commit, preCommitOmittedMessageIds: new Set(["R1"]) }), /marginal/)
        const missing = buildRawMessageIndex(raw.filter((msg) => msg.info.id !== "P"))
        validateOutputAuthorityCandidateGraph(value, missing)
        assert.throws(() => validateOutputAuthorityCandidateGraph(value, missing, { rawMode: "construction" }), /resolve|absent/)
    })
    it("historical output overlap across different commits remains legal", () => {
        const raw = [...messages(), message("E2", ["execute2"])], first = produce(raw, 1), second = produce(raw, 2)
        second.commit = { kind: "tool-call", messageId: "E2", partId: "part-execute2", callId: "execute2" }
        second.recordIntegrityFingerprint = candidateIntegrity(second)
        const value = graph([first, second])
        validate(value, raw)
    })
    it("same authored identity cannot split by changing ordinal metadata", () => {
        const raw = messages(), first = produce(raw, 1, ["a"]), second = produce(raw, 2, ["b"])
        second.authoredKey = { ...first.authoredKey, messageOrdinal: 99 }
        second.recordIntegrityFingerprint = candidateIntegrity(second)
        assert.throws(() => validate(graph([first, second])), /authored identity/)
    })
    it("malformed stream floor/quarantine fails the shared gate", () => {
        const raw = messages(), value = graph([produce(raw, 1)])
        const badFloor = structuredClone(value); badFloor.outputs.revisions.b.renderFrom = 1
        assert.throws(() => validate(badFloor, raw), /renderFrom/)
        const badQuarantine = structuredClone(value)
        badQuarantine.outputs.unresolvedLegacyOutputBaselines = [{ callId: "q", marked: true } as any]
        assert.throws(() => validate(badQuarantine, raw), /revisions/)
        validate(value, raw)
    })
    it("producer-created disjoint effects sharing an external-only parent validate", () => {
        const raw = messages()
        const value = graph([produce(raw, 1, ["a"]), produce(raw, 2, ["b"])])
        validate(value)
        assert.deepEqual([...activeManagedCallIds(project(value, raw).table)], ["a", "b"])
    })
    it("same-commit CallID collision is not a disjoint sibling", () => {
        const value = graph([produce(messages(), 1), produce(messages(), 2)])
        assert.throws(() => validate(value), /same-commit output ownership/)
    })
    it("parent-removal versus surviving sibling conflicts in both record orders", () => {
        const raw = messages()
        const held = produce(raw, 1)
        const remove = produce(raw, 2, [])
        remove.selectedSourceMessageIds.unshift("P")
        remove.removableMessageIds.unshift("P")
        remove.omittedMessageIds.unshift("P")
        remove.marginallyNewlyOmittedMessageIds.unshift("P")
        remove.recordIntegrityFingerprint = candidateIntegrity(remove)
        for (const records of [[held, remove], [remove, held]]) assert.throws(() => validate(graph(records)), /surviving-revision/)
    })
    for (const defect of ["missing", "extra", "wrong-owner", "wrong-commit", "wrong-form", "subsumed", "orphan"] as const) {
        it(`rejects ${defect} revision through the shared gate`, () => {
            const value = graph([produce(messages(), 1)])
            const row = value.outputs.revisions.b.revisions[0] as ToolRevision
            if (defect === "missing") delete value.outputs.revisions.b
            if (defect === "extra") value.outputs.revisions.b.revisions.push(structuredClone(row))
            if (defect === "wrong-owner") row.authoredKey = key(messages(), 2)
            if (defect === "wrong-commit") row.commit = { ...commit, partId: "another" }
            if (defect === "wrong-form") row.representation = { kind: "extract-distill", text: "wrong" }
            if (defect === "orphan") value.records = []
            if (defect === "subsumed") {
                const record = value.records[0] as ExactCompressCommitRecordCandidate
                record.selectedSourceMessageIds.unshift("P"); record.removableMessageIds.unshift("P")
                record.omittedMessageIds.unshift("P"); record.marginallyNewlyOmittedMessageIds.unshift("P")
                record.outputEffects = [{ callId: "b", parentMessageId: "P", disposition: "subsumed-by-parent-removal" }]
                reseal(value)
            }
            assert.throws(() => validate(value))
        })
    }
    for (const defect of ["fingerprint", "edge-anchor", "edge-summary", "edge-producer", "forward", "high-water", "record-id", "authored-id", "preserve-parent"] as const) {
        it(`rejects ${defect} graph corruption with a valid neighbor control`, () => {
            const raw = messages(), first = produce(raw, 1, ["b"], ["a"])
            const value = graph([first, produce(raw, 2, [], [], first)])
            validate(value)
            const second = value.records[1] as ExactCompressCommitRecordCandidate
            if (defect === "fingerprint") second.storedSummary += "changed"
            if (defect === "edge-anchor") second.consumedBlocks[0].anchorMessageId = "R2"
            if (defect === "edge-summary") second.consumedBlocks[0].storedSummaryFingerprint = "wrong"
            if (defect === "edge-producer") second.consumedBlocks[0].producerKind = "legacy-compress"
            if (defect === "forward") second.consumedBlocks[0].blockId = 3
            if (defect === "high-water") value.nextCompressBlockId = 2
            if (defect === "record-id") second.createdBlockId = 1
            if (defect === "authored-id") second.authoredKey = first.authoredKey
            if (defect === "preserve-parent") first.preserveEvidence[0].parentMessageId = "R1"
            if (defect !== "fingerprint") reseal(value)
            assert.throws(() => validate(value))
        })
    }
    it("exact record death restores prior body and summary/omissions together", () => {
        const raw = messages(), value = graph([produce(raw, 1)])
        value.outputs.revisions.b.revisions.unshift({ source: "extract-distill", representation: { kind: "extract-distill", text: "prior" }, commit: { kind: "legacy-unanchored" } })
        assert.equal(project(value, raw).table.get("b")!.kind, "journal-prune")
        const dead = raw.filter((msg) => msg.info.id !== "E")
        assert.equal(getCanonicalBody(project(value, dead).table.get("b")!), "prior")
        assert.equal(validate(value, dead).activeBlocks.size, 0)
        assert.equal(validate(value, dead).omittedMessageIds.size, 0)
    })
})
