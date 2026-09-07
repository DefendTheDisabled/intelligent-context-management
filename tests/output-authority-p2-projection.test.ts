import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    activeManagedCallIds,
    candidateOverflowRecoverable,
    copyCandidateMessageForWrite,
    materializeCandidateActiveTable,
    projectCandidateModelView,
    projectCandidateRequest,
} from "../lib/state/output-authority-candidate-render.js"
import { buildRawMessageIndex, commitSurvives, getCanonicalBody } from "../lib/messages/active-representation.js"
import { computeOrderedPartIdsFingerprint as fingerprint } from "../lib/state/fingerprints.js"
import type { ActiveRepresentationTable, CommitBoundary, OutputRepresentationState, ToolRevision, WithParts } from "../lib/state/types.js"

function message(id: string, callId = id, tool = "read"): WithParts {
    return { info: { id, role: "assistant", time: { created: 1 } }, parts: [{
        id: `part-${callId}`, type: "tool", tool, callID: callId,
        state: { status: "completed", input: { nested: { original: true } }, output: `raw-${callId}` },
    }] } as unknown as WithParts
}

function state(): OutputRepresentationState {
    return { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] }
}

function views() {
    return {
        compressionView: { omittedMessageIds: new Set<string>(), compressedParentCallIds: new Set<string>(), activeBlocks: new Map() },
        withholdingView: { withheldCallIds: new Set<string>(), storageOnlyCallIds: new Set<string>() },
        nativeCompactionView: { compactedCallIds: new Set<string>() },
    }
}

function revision(commit: CommitBoundary = { kind: "legacy-unanchored" }, text?: string): ToolRevision {
    return { source: text === undefined ? "prune" : "extract-distill", commit,
        representation: text === undefined ? { kind: "prune" } : { kind: "extract-distill", text } }
}

/** Deliberately slow, test-only oracle. No call to the production projector/disposition helper.
 * Uses a full independent clone, then applies the table's canonical algebra directly.
 */
function cloneOracle(messages: WithParts[], table: ActiveRepresentationTable): WithParts[] {
    return structuredClone(messages).flatMap((msg) => {
        let omitted = false
        let removed = false
        msg.parts = msg.parts.flatMap<WithParts["parts"][number]>((part) => {
            if (part.type !== "tool") return [part]
            const active = table.get(part.callID)
            if (!active) return [part]
            if (active.kind === "external-bodyless") {
                if (active.reason === "compressed-parent") omitted = true
                return [part]
            }
            if (active.kind === "journal-part-removed") { removed = true; return [] }
            if (active.kind === "journal-body" || active.kind === "journal-prune" ||
                active.kind === "legacy-opaque-edit-write" || active.kind === "legacy-opaque-question") {
                return [structuredClone(active.canonicalPart) as typeof part]
            }
            return [part]
        })
        return omitted || (removed && !msg.parts.length) ? [] : [msg]
    })
}

describe("CP054 P2 request projection and overflow", () => {
    it("honors replay omission of text-only parents even without a tool-table entry", () => {
        const textOnly = { info: { id: "text", role: "assistant" }, parts: [{ id: "text-part", type: "text", text: "omitted" }] } as unknown as WithParts
        const v = views()
        v.compressionView.omittedMessageIds.add("text")
        const result = projectCandidateRequest({ messages: [textOnly, message("keep")], state: state(), ...v }, fingerprint)
        assert.deepEqual(result.messages.map((msg) => msg.info.id), ["keep"])
        assert.equal(result.raw.messagesById.has("text"), true, "raw evidence is not presentation-filtered")
    })
    it("one candidate request matches the clone oracle across raw, prune, body, dead, floor, withheld, omitted and quarantine", () => {
        const messages = ["raw", "prune", "body", "dead", "floor", "withheld", "omitted", "quarantine"].map((id) => message(id))
        const candidate = state()
        candidate.revisions.prune = { renderFrom: 0, revisions: [revision()] }
        candidate.revisions.body = { renderFrom: 0, revisions: [revision(undefined, "refined")] }
        candidate.revisions.dead = { renderFrom: 0, revisions: [revision({ kind: "legacy-message", messageId: "gone" })] }
        candidate.revisions.floor = { renderFrom: 1, revisions: [revision(), {
            source: "migration-barrier", representation: { kind: "raw-baseline" }, commit: { kind: "legacy-unanchored" },
        }, revision({ kind: "legacy-message", messageId: "gone" })] }
        candidate.unresolvedLegacyOutputBaselines = [{ callId: "quarantine", marked: true, replacement: "NOT LIVE", revisions: [revision()] }]
        const v = views()
        v.withholdingView.withheldCallIds.add("withheld")
        v.compressionView.omittedMessageIds.add("omitted")
        v.compressionView.compressedParentCallIds.add("omitted")
        const before = structuredClone({ messages, candidate })
        const result = projectCandidateRequest({ messages, state: candidate, ...v }, fingerprint)
        assert.deepEqual(result.messages, cloneOracle(messages, result.table))
        assert.deepEqual({ messages, candidate }, before)
        for (const id of ["raw", "dead", "floor", "quarantine"]) {
            assert.equal(result.table.get(id)!.kind, "raw-terminal")
            assert.equal(candidateOverflowRecoverable(result.table.get(id)!), true, `${id} is raw and recoverable`)
            assert.equal(getCanonicalBody(result.table.get(id)!), `raw-${id}`)
        }
        for (const id of ["prune", "body", "withheld", "omitted"]) {
            assert.equal(candidateOverflowRecoverable(result.table.get(id)!), false, `${id} is excluded`)
        }
        assert.deepEqual([...activeManagedCallIds(result.table)], ["prune", "body"])
        assert.equal(result.messages.some((msg) => msg.info.id === "omitted"), false)
        // Withholding is deliberately request-presentation-owned, not a canonical body grant.
        assert.equal(getCanonicalBody(result.table.get("withheld")!), null)
    })

    it("post-floor revision death restores the previous body, not raw, and remains overflow-excluded", () => {
        const candidate = state()
        candidate.revisions.c = { renderFrom: 0, revisions: [revision(undefined, "prior"), revision({ kind: "legacy-message", messageId: "commit" })] }
        const input = { messages: [message("c"), message("commit")], state: candidate, ...views() }
        const first = projectCandidateRequest(input, fingerprint)
        assert.equal(first.table.get("c")!.kind, "journal-prune")
        const second = projectCandidateRequest({ ...input, messages: [input.messages[0]] }, fingerprint)
        assert.equal(getCanonicalBody(second.table.get("c")!), "prior")
        assert.equal(candidateOverflowRecoverable(second.table.get("c")!), false)
        assert.deepEqual(second.messages, cloneOracle([input.messages[0]], second.table))
    })

    it("copy-on-write ownership detaches addressed parts and explicitly owns borrowed-message edits", () => {
        const messages = [message("raw"), message("body"), message("borrowed")]
        const candidate = state()
        candidate.revisions.body = { renderFrom: 0, revisions: [revision(undefined, "refined")] }
        const result = projectCandidateRequest({ messages, targetCallIds: ["raw", "body"], state: candidate, ...views() }, fingerprint)
        const sibling = projectCandidateModelView(messages, result.table)
        assert.equal(result.messages[2], messages[2], "unaddressed message is borrowed, not deep-cloned")
        assert.equal(result.messages[0].info, messages[0].info, "metadata is borrowed read-only")
        const borrowedWrite = copyCandidateMessageForWrite(result.messages[2])
        ;(borrowedWrite.parts[0] as any).state.input.nested.original = false
        ;(borrowedWrite.info as any).time.created = 99
        // Deliberately cross the readonly type boundary to stress detached addressed ownership.
        ;(result.messages[0].parts[0] as any).state.input.nested.original = false
        ;(result.messages[1].parts[0] as any).state.output = "changed"
        assert.equal((messages[0].parts[0] as any).state.input.nested.original, true)
        assert.equal((messages[2].parts[0] as any).state.input.nested.original, true)
        assert.equal(messages[2].info.time.created, 1)
        assert.equal((sibling[0].parts[0] as any).state.input.nested.original, true)
        assert.equal((sibling[1].parts[0] as any).state.output, "refined")
        assert.equal(getCanonicalBody(result.table.get("body")!), "refined")
        assert.deepEqual(candidate.revisions.body.revisions[0].representation, { kind: "extract-distill", text: "refined" })
        if (false) {
            // @ts-expect-error Borrowed output is not a mutable message array.
            result.messages[2].parts = []
            // @ts-expect-error Borrowed metadata cannot be mutated without owning a copy.
            result.messages[2].info.time.created = 7
        }
    })

    it("part/rank index matches incumbent survival for every boundary kind and confusable negatives", () => {
        const messages = [message("target"), message("boundary", "bc")]
        const raw = buildRawMessageIndex(messages)
        const boundaries: CommitBoundary[] = [
            { kind: "legacy-unanchored" }, { kind: "legacy-message", messageId: "gone" },
            { kind: "legacy-message", messageId: "boundary" },
            { kind: "after-part", messageId: "boundary", partId: "part-bc" },
            { kind: "after-part", messageId: "boundary", partId: "gone" },
            { kind: "tool-call", messageId: "boundary", partId: "part-bc", callId: "bc" },
            { kind: "tool-call", messageId: "boundary", partId: "part-bc", callId: "wrong" },
            { kind: "request-tail", messageId: "boundary", messageCreatedAt: 1, tailPartIndex: 0, tailPartId: "part-bc", orderedPartIdsFingerprint: fingerprint(["part-bc"]) },
            { kind: "request-tail", messageId: "boundary", messageCreatedAt: 1, tailPartIndex: 0, tailPartId: "part-bc", orderedPartIdsFingerprint: "wrong" },
        ]
        for (const commit of boundaries) {
            const candidate = state()
            candidate.revisions.target = { renderFrom: 0, revisions: [revision(commit)] }
            const table = materializeCandidateActiveTable({ raw, targetCallIds: ["target"], state: candidate, ...views() }, fingerprint)
            assert.equal(table.get("target")!.kind === "journal-prune", commitSurvives(commit, raw, fingerprint))
        }
        assert.equal(raw.toolRankByCallId.get("bc"), 1)
        assert.equal(raw.messageIndexById.get("boundary"), 1)
    })

    it("many targets and dead revisions sharing a large boundary hash once per build, never across builds", () => {
        const count = 80
        const partCount = 2000
        const boundary = { info: { id: "boundary", role: "assistant" }, parts: Array.from({ length: partCount }, (_, i) => ({ id: `p${i}`, type: "text", text: "x" })) } as unknown as WithParts
        const messages = [...Array.from({ length: count }, (_, i) => message(`c${i}`)), boundary]
        let partReads = 0
        boundary.parts = new Proxy(boundary.parts, { get(target, key, receiver) {
            if (typeof key === "string" && /^\d+$/.test(key)) partReads++
            return Reflect.get(target, key, receiver)
        } })
        const raw = buildRawMessageIndex(messages)
        assert.equal(partReads, partCount, "index visits boundary parts once")
        const candidate = state()
        const commit: CommitBoundary = { kind: "request-tail", messageId: "boundary", messageCreatedAt: 1, tailPartIndex: partCount - 1,
            tailPartId: `p${partCount - 1}`, orderedPartIdsFingerprint: "deliberately-not-the-real-hash" }
        for (let i = 0; i < count; i++) candidate.revisions[`c${i}`] = { renderFrom: 0, revisions: Array.from({ length: 30 }, () => revision({ ...commit })) }
        let hashes = 0
        let hashedIds = 0
        const fp = (ids: readonly string[]) => { hashes++; hashedIds += ids.length; return fingerprint(ids) }
        const snapshot = { raw, state: candidate, targetCallIds: [...raw.orderedToolCallIds, ...raw.orderedToolCallIds], ...views() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.size, count, "duplicate requests select/materialize each target once")
        assert.equal(hashes, 1)
        assert.equal(hashedIds, partCount)
        assert.equal(partReads, partCount, "no revisions-times-parts rescans after indexing")
        assert.ok([...table.values()].every((active) => active.kind === "raw-terminal"))
        // One projection traversal, never one transcript traversal per target.
        let messageReads = 0
        const counted = new Proxy(messages, { get(target, key, receiver) {
            if (typeof key === "string" && /^\d+$/.test(key)) messageReads++
            return Reflect.get(target, key, receiver)
        } })
        projectCandidateModelView(counted, table)
        assert.equal(messageReads, messages.length)
        assert.equal(partReads, partCount * 2, "projection visits the borrowed boundary once")
        materializeCandidateActiveTable(snapshot, fp)
        assert.equal(hashes, 2, "even the same snapshot starts a fresh local cache next call")
        ;(boundary.parts[0] as any).id = "changed"
        const fresh = projectCandidateRequest({ messages, state: candidate, ...views() }, fp)
        assert.equal(hashes, 3)
        assert.equal(fresh.raw.partsByMessageId.get("boundary")!.orderedIds[0], "changed")
    })

    it("one actual prefix hash distinguishes two expected fingerprints within the same build", () => {
        const messages = [message("yes"), message("no"), message("boundary")]
        const candidate = state()
        const boundary: CommitBoundary = { kind: "request-tail", messageId: "boundary", messageCreatedAt: 1,
            tailPartIndex: 0, tailPartId: "part-boundary", orderedPartIdsFingerprint: fingerprint(["part-boundary"]) }
        candidate.revisions.yes = { renderFrom: 0, revisions: [revision(boundary)] }
        candidate.revisions.no = { renderFrom: 0, revisions: [revision({ ...boundary, orderedPartIdsFingerprint: "wrong" })] }
        let hashes = 0
        const result = projectCandidateRequest({ messages, state: candidate, ...views() }, (ids) => { hashes++; return fingerprint(ids) })
        assert.equal(hashes, 1)
        assert.equal(result.table.get("yes")!.kind, "journal-prune")
        assert.equal(result.table.get("no")!.kind, "raw-terminal")
    })
})
