import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { buildRawMessageIndex, getCanonicalBody } from "../lib/messages/active-representation.js"
import { deriveExactCandidateTopology, buildValidatedExactCandidateRecord } from "../lib/state/exact-candidate-topology.js"
import { candidateIntegrity, validateOutputAuthorityCandidateGraph, type OutputAuthorityCandidateGraph as MixedGraph } from "../lib/state/output-authority-candidate-graph.js"
import { projectForkedOutputAuthorityCandidateGraph } from "../lib/state/output-authority-graph-fork.js"
import { buildOutputAuthorityMigrationCandidate } from "../lib/state/output-authority-migration-candidate.js"
import { projectCandidateRequest, activeManagedCallIds } from "../lib/state/output-authority-candidate-render.js"
import { computeOrderedPartIdsFingerprint, computeStoredSummaryFingerprint } from "../lib/state/fingerprints.js"
import type { SessionForkInfo } from "../lib/state/ref-remap.js"
import type { AuthoredMutationKey, CommitBoundary, ExactCompressCommitRecordCandidate, ToolRevision, WithParts } from "../lib/state/types.js"

// These producer/fork fixtures are complete-new only. Historical support has separate tests.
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
function copied(raw: WithParts[], omit = new Set<string>()) {
    const input: SessionForkInfo = { sourceSessionID: "source", targetSessionID: "child", messageIDMap: {}, partIDMap: {}, copiedCallIDs: [] }
    const target = structuredClone(raw.filter((msg) => !omit.has(msg.info.id)))
    for (const msg of target) {
        const id = msg.info.id
        input.messageIDMap[id] = `child-${id}`
        msg.info.id = `child-${id}`
        for (const part of msg.parts) {
            input.partIDMap[part.id] = `child-${part.id}`
            part.id = `child-${part.id}`
            if (part.type === "tool") input.copiedCallIDs.push(part.callID)
        }
    }
    return { input, target }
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

describe("CP054 P3 shared candidate graph and complete fork", () => {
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
        const { input, target } = copied(raw)
        const child = projectForkedOutputAuthorityCandidateGraph(value, raw, input, target)
        assert.equal(child.installable, false)
        assert.equal(child.graph.outputs.revisions.b.renderFrom, 1)
        assert.equal(getCanonicalBody(project(child.graph, target).table.get("b")!), "raw-b")
        validate(JSON.parse(JSON.stringify(child.graph)), target)
        const dead = target.filter((msg) => msg.info.id !== "child-E")
        assert.equal(getCanonicalBody(project(child.graph, dead).table.get("b")!), "raw-b")
        assert.equal(validate(child.graph, dead).activeBlocks.size, 0)
        const afterDeath = copied(raw.filter((msg) => msg.info.id !== "E"))
        const refork = projectForkedOutputAuthorityCandidateGraph(value, raw.filter((msg) => msg.info.id !== "E"), afterDeath.input, afterDeath.target)
        assert.equal(refork.graph.records.length, 0)
        assert.equal(refork.graph.outputs.revisions.b.renderFrom, 0)
    })
    it("post-floor death returns to migration baseline, never the structurally owned old prune", () => {
        const raw = [...messages(), message("LATER")], value = migrated(raw)
        value.outputs.revisions.b.revisions.push({ source: "extract-distill", representation: { kind: "extract-distill", text: "new body" }, commit: { kind: "legacy-message", messageId: "LATER" } })
        assert.equal(getCanonicalBody(project(value, raw).table.get("b")!), "new body")
        const { input, target } = copied(raw), child = projectForkedOutputAuthorityCandidateGraph(value, raw, input, target)
        assert.equal(getCanonicalBody(project(child.graph, target.filter((msg) => msg.info.id !== "child-LATER")).table.get("b")!), "raw-b")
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
        const { input, target } = copied(raw)
        assert.equal(getCanonicalBody(project(projectForkedOutputAuthorityCandidateGraph(value, raw, input, target).graph, target).table.get("b")!), "raw-b")
    })
    it("a dropped barrier cannot silently discard a copied surviving record's historical ownership", () => {
        const raw = [...messages(), message("BAR")], value = migrated(raw)
        value.outputs.revisions.b.revisions[1].commit = { kind: "legacy-message", messageId: "BAR" }
        const { input, target } = copied(raw, new Set(["BAR"]))
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(value, raw, input, target), /own compress-induced revision/)
    })
    it("authored and commit parts need not be in the copied managed-output set", () => {
        const raw = messages(), value = graph([produce(raw, 1)]), { input, target } = copied(raw)
        input.copiedCallIDs = ["b"]
        assert.equal(projectForkedOutputAuthorityCandidateGraph(value, raw, input, target).graph.records.length, 1)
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
        const { input, target } = copied(raw)
        assert.equal(projectForkedOutputAuthorityCandidateGraph(value, raw, input, target).graph.records.length, 2)
    })
    it("same authored identity cannot split by changing ordinal metadata", () => {
        const raw = messages(), first = produce(raw, 1, ["a"]), second = produce(raw, 2, ["b"])
        second.authoredKey = { ...first.authoredKey, messageOrdinal: 99 }
        second.recordIntegrityFingerprint = candidateIntegrity(second)
        assert.throws(() => validate(graph([first, second])), /authored identity/)
    })
    it("request-tail fork reseals the child prefix and multi-hop lineage without changing legacy origin proof", () => {
        const raw = messages(), record = produce(raw, 1)
        record.originProof = { kind: "legacy-migration", originMigrationFingerprint: "original-not-reconstructed" }
        record.commit = { kind: "request-tail", messageId: "E", messageCreatedAt: 1, tailPartId: "part-execute", tailPartIndex: 0,
            orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(["part-execute"]) }
        record.recordIntegrityFingerprint = candidateIntegrity(record)
        const value = graph([record]), firstFork = copied(raw)
        const first = projectForkedOutputAuthorityCandidateGraph(value, raw, firstFork.input, firstFork.target)
        const current = first.graph.records[0].commit
        assert.equal(current.kind === "request-tail" && current.orderedPartIdsFingerprint, computeOrderedPartIdsFingerprint(["child-part-execute"]))
        const secondFork = copied(firstFork.target)
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(first.graph, firstFork.target, secondFork.input, secondFork.target), /lineage source/)
        secondFork.input.sourceSessionID = "child"; secondFork.input.targetSessionID = "grandchild"
        const second = projectForkedOutputAuthorityCandidateGraph(first.graph, firstFork.target, secondFork.input, secondFork.target)
        assert.equal(second.graph.records[0].forkLineage.length, 2)
        assert.deepEqual(second.graph.records[0].forkLineage[0], first.graph.records[0].forkLineage[0])
        assert.deepEqual(second.graph.records[0].originProof, record.originProof)
        assert.equal(second.graph.records[0].forkLineage[1].sourceRecordIntegrityFingerprint, first.graph.records[0].recordIntegrityFingerprint)
        const forged = copied(raw); forged.input.partIDMap["part-execute"] = "child-text-R1"
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(value, raw, forged.input, forged.target), /part mapping/)
    })
    it("malformed stream floor/quarantine blocks the whole fork; empty copied prefix remains inert", () => {
        const raw = messages(), value = graph([produce(raw, 1)]), { input, target } = copied(raw)
        const badFloor = structuredClone(value); badFloor.outputs.revisions.b.renderFrom = 1
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(badFloor, raw, input, target), /renderFrom/)
        const badQuarantine = structuredClone(value)
        badQuarantine.outputs.unresolvedLegacyOutputBaselines = [{ callId: "q", marked: true } as any]
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(badQuarantine, raw, input, target), /revisions/)
        const empty = copied(raw, new Set(raw.map((msg) => msg.info.id)))
        const result = projectForkedOutputAuthorityCandidateGraph(value, raw, empty.input, empty.target)
        assert.deepEqual(result.graph.records, []); assert.deepEqual(result.graph.outputs.revisions, {})
        assert.equal(result.graph.nextCompressBlockId, value.nextCompressBlockId)
    })
    it("producer-created disjoint effects sharing an external-only parent validate and fork", () => {
        const raw = messages()
        const value = graph([produce(raw, 1, ["a"]), produce(raw, 2, ["b"])])
        validate(value)
        const { input, target } = copied(raw)
        const child = projectForkedOutputAuthorityCandidateGraph(value, raw, input, target)
        assert.equal(child.installable, false)
        assert.equal(child.graph.records.length, 2)
        assert.equal(child.graph.nextCompressBlockId, 50)
        assert.deepEqual([...activeManagedCallIds(project(child.graph, target).table)], ["a", "b"])
    })
    it("same-commit CallID collision is not a disjoint sibling; refuses before return", () => {
        const value = graph([produce(messages(), 1), produce(messages(), 2)])
        assert.throws(() => validate(value), /same-commit output ownership/)
        const { input, target } = copied(messages())
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(value, messages(), input, target))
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
    it("consumed edges, authored/commit IDs, lineage and integrity move together; origin is immutable", () => {
        const raw = messages()
        const first = produce(raw, 1)
        const second = produce(raw, 2, [], [], first)
        const value = graph([first, second])
        const before = structuredClone(value)
        const { input, target } = copied(raw)
        const child = projectForkedOutputAuthorityCandidateGraph(value, raw, input, target)
        assert.deepEqual(value, before)
        assert.deepEqual([...child.replay.activeBlocks.keys()], [2])
        for (const record of child.graph.records) {
            const parent = value.records.find((r) => r.createdBlockId === record.createdBlockId)!
            assert.deepEqual(record.originProof, parent.originProof)
            assert.notEqual(record.recordIntegrityFingerprint, parent.recordIntegrityFingerprint)
            assert.equal(record.recordIntegrityFingerprint, candidateIntegrity(record))
            assert.equal(record.forkLineage[0].sourceRecordIntegrityFingerprint, parent.recordIntegrityFingerprint)
            assert.equal(record.forkLineage[0].sourceForkBoundary.lastCopiedMessageId, "E")
            assert.equal(record.commit.kind === "tool-call" && record.commit.partId, "child-part-execute")
        }
        assert.equal(child.graph.records[1].consumedBlocks![0].anchorMessageId, "child-R1")
        assert.deepEqual(validate(JSON.parse(JSON.stringify(child.graph)), target), child.replay)
        ;(child.graph.records[0] as ExactCompressCommitRecordCandidate).outputEffects[0].parentMessageId = "mutated"
        assert.deepEqual(value, before, "returned graph owns every mutable descendant")
    })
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
    it("exact record death restores prior body and summary/omissions together before and after fork", () => {
        const raw = messages(), value = graph([produce(raw, 1)])
        value.outputs.revisions.b.revisions.unshift({ source: "extract-distill", representation: { kind: "extract-distill", text: "prior" }, commit: { kind: "legacy-unanchored" } })
        const { input, target } = copied(raw)
        const child = projectForkedOutputAuthorityCandidateGraph(value, raw, input, target)
        assert.equal(project(value, raw).table.get("b")!.kind, "journal-prune")
        for (const [state, msgs, executeId] of [[value, raw, "E"], [child.graph, target, "child-E"]] as const) {
            const dead = msgs.filter((msg) => msg.info.id !== executeId)
            const rendered = project(state, dead)
            assert.equal(getCanonicalBody(rendered.table.get("b")!), "prior")
            assert.equal(validate(state, dead).activeBlocks.size, 0)
            assert.equal(validate(state, dead).omittedMessageIds.size, 0)
        }
        const deadRaw = raw.map((msg) => msg.info.id === "E" ? { ...msg, parts: [] } : msg)
        const deadFork = copied(deadRaw)
        const result = projectForkedOutputAuthorityCandidateGraph(value, deadRaw, deadFork.input, deadFork.target)
        assert.equal(result.graph.records.length, 0)
        assert.equal(getCanonicalBody(project(result.graph, deadFork.target).table.get("b")!), "prior")
        const reusedCall = structuredClone(raw)
        reusedCall.find((msg) => msg.info.id === "E")!.parts[0].id = "different-part-same-call"
        const reusedFork = copied(reusedCall)
        const noResurrection = projectForkedOutputAuthorityCandidateGraph(value, reusedCall, reusedFork.input, reusedFork.target)
        assert.equal(noResurrection.graph.records.length, 0, "target CallID matching cannot resurrect a dead source part boundary")
        assert.equal(getCanonicalBody(project(noResurrection.graph, reusedFork.target).table.get("b")!), "prior")
    })
    for (const dropBarrier of [false, true]) it(`fork ${dropBarrier ? "drops" : "retains"} barrier with source-rank floor; quarantine remains complete/inactive`, () => {
        const raw = [...messages(), message("OLD"), message("BAR"), message("Q", ["q"])]
        const value = graph([])
        value.outputs.revisions.a = { renderFrom: 2, revisions: [
            { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "OLD" } },
            { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } },
            { source: "migration-barrier", representation: { kind: "raw-baseline" }, commit: { kind: "legacy-message", messageId: "BAR" } },
            { source: "extract-distill", representation: { kind: "extract-distill", text: "suffix" }, commit: { kind: "legacy-message", messageId: "A1" } },
        ] }
        value.outputs.unresolvedLegacyOutputBaselines = [{ callId: "q", marked: true, replacement: "never live", origin: { source: "prune", originMessageId: "OLD" }, revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }] }]
        const { input, target } = copied(raw, new Set(dropBarrier ? ["OLD", "BAR"] : ["OLD"]))
        const result = projectForkedOutputAuthorityCandidateGraph(value, raw, input, target)
        const stream = result.graph.outputs.revisions.a
        assert.equal(stream.renderFrom, dropBarrier ? 0 : 1)
        assert.equal(stream.revisions.length, dropBarrier ? 1 : 3)
        assert.deepEqual(result.graph.outputs.unresolvedLegacyOutputBaselines, value.outputs.unresolvedLegacyOutputBaselines)
        assert.equal(getCanonicalBody(project(result.graph, target).table.get("q")!), "raw-q")
        const dead = target.filter((msg) => msg.info.id !== "child-A1")
        assert.equal(getCanonicalBody(project(result.graph, dead).table.get("a")!), "raw-a")
    })
    it("uncopied call drops effect and stream together, copied wrong-parent fails", () => {
        const raw = messages(), value = graph([produce(raw, 1)])
        const cut = copied(raw, new Set(["P"]))
        const child = projectForkedOutputAuthorityCandidateGraph(value, raw, cut.input, cut.target)
        assert.deepEqual((child.graph.records[0] as ExactCompressCommitRecordCandidate).outputEffects, [])
        assert.equal(child.graph.outputs.revisions.b, undefined)
        const bad = copied(raw)
        bad.target[1].parts.push(bad.target[0].parts.pop()!)
        delete bad.input.partIDMap["part-b"] // isolate the CallID/parent guard, not the part-map guard
        assert.throws(() => projectForkedOutputAuthorityCandidateGraph(value, raw, bad.input, bad.target), /parent/)
    })
})
