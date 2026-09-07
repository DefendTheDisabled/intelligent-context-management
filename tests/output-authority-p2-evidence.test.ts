import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { buildRawMessageIndex, getCanonicalBody } from "../lib/messages/active-representation.js"
import { deriveExactCandidateTopology, deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import type { ExactCandidateTopologyInput } from "../lib/state/exact-candidate-topology.js"
import { validateExactCompressCommitRecordCandidateTopology } from "../lib/state/output-authority-candidate-validators.js"
import { buildOutputAuthorityEvidence } from "../lib/state/output-authority-evidence.js"
import { buildOutputAuthorityMigrationCandidate, decodeLegacyOutputAuthorityInput, validateOutputRepresentationCandidate } from "../lib/state/output-authority-migration-candidate.js"
import { activeManagedCallIds, materializeCandidateActiveTable, projectCandidateModelView } from "../lib/state/output-authority-candidate-render.js"
import { validateRevisionJournalShape } from "../lib/state/migration.js"
import { makePreCutoverOutputSidecar, seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { createSessionState } from "../lib/state/state.js"
import { rawIndexFixture } from "./raw-index-fixtures.js"
import type { ManageOrigin, ToolRevision, WithParts, OutputRepresentationState, StagedCompressOperation, ExactCompressCommitRecordCandidate } from "../lib/state/types.js"

function message(id = "M", callID = "c", tool = "read"): WithParts {
    return { info: { id, role: "assistant" }, parts: [{ id: `p-${id}-${callID}`, type: "tool", callID, tool,
        state: { status: "completed", input: {}, output: "RAW", time: { start: 0, end: 1 } } }] } as unknown as WithParts
}
const historyRow: ToolRevision = {
    source: "prune", representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "origin" },
}
function migrate(options: { marked?: boolean; replacement?: string; origin?: ManageOrigin; history?: ToolRevision[]; tool?: string } = {}, messages = [message("M", "c", options.tool)]) {
    const legacy = makePreCutoverOutputSidecar({
        toolIds: options.marked === false ? [] : ["c"],
        extractDistillReplacements: options.replacement === undefined ? {} : { c: options.replacement },
        origins: options.origin ? { c: options.origin } : {},
    })
    const decoded = decodeLegacyOutputAuthorityInput({ ...legacy, manage: { ...legacy.manage,
        revisions: options.history ? { c: options.history } : {} } })
    return buildOutputAuthorityMigrationCandidate(decoded, messages)
}
function barrierCommit(options: Parameters<typeof migrate>[0]) {
    const stream = migrate(options).candidate.revisions.c
    return stream.revisions[stream.renderFrom].commit
}

describe("P2 migration evidence", () => {
    it("historical replacement remains unanchored after old origin death, unlike an ordinary prune", () => {
        // v6's mark-only cleanup is retired. Its retained replacement obligation belongs to
        // migration, not a current-state fixture pretending that the old flat stores still exist.
        const replacement = migrate({ replacement: "REPLACEMENT", origin: { source: "extract-distill", originMessageId: "origin" } }).candidate
        const prune = migrate({ origin: { source: "prune", originMessageId: "origin" } }).candidate
        const active = (state: OutputRepresentationState) => materializeCandidateActiveTable({
            raw: buildRawMessageIndex([message()]), targetCallIds: ["c"], state,
            compressionView: { omittedMessageIds: new Set(), compressedParentCallIds: new Set(), activeBlocks: new Map() },
            withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() },
            nativeCompactionView: { compactedCallIds: new Set() },
        }, () => "unused").get("c")!
        assert.equal(getCanonicalBody(active(replacement)), "REPLACEMENT")
        assert.equal(active(replacement).kind, "journal-body")
        assert.equal(active(prune).kind, "raw-terminal")
        assert.equal(getCanonicalBody(active(prune)), "RAW")
    })
    for (const source of ["prune", "sweep"] as const) {
        it(`unique ordinary ${source} mark preserves its coarse cleanup boundary`, () => {
            assert.deepEqual(barrierCommit({ origin: { source, originMessageId: "origin" } }), { kind: "legacy-message", messageId: "origin" })
        })
    }
    it("one matching legacy history row corroborates the origin", () => {
        assert.deepEqual(barrierCommit({ origin: { source: "prune", originMessageId: "origin" }, history: [historyRow] }), { kind: "legacy-message", messageId: "origin" })
    })
    const negatives: Array<[string, Parameters<typeof migrate>[0]]> = [
        ["missing origin", {}],
        ["prune origin cannot own replacement", { replacement: "NEW", origin: { source: "prune", originMessageId: "origin" } }],
        ["even matched replacement origin cannot retract v6 replacement bytes", { replacement: "NEW", origin: { source: "extract-distill", originMessageId: "origin" } }],
        ["replacement origin cannot own prune", { origin: { source: "extract-distill", originMessageId: "origin" } }],
        ["raw barrier", { marked: false, history: [historyRow], origin: { source: "prune", originMessageId: "origin" } }],
        ["mixed history", { history: [historyRow, { ...historyRow, source: "compress-induced" }], origin: { source: "prune", originMessageId: "origin" } }],
        ["ambiguous equal representations at two origins", { history: [historyRow, { ...historyRow, commit: { kind: "legacy-message", messageId: "other" } }], origin: { source: "prune", originMessageId: "origin" } }],
        ["one mismatched history row", { history: [{ ...historyRow, source: "sweep" }], origin: { source: "prune", originMessageId: "origin" } }],
        ["exact history is not retrospective origin proof", { history: [{ ...historyRow, commit: { kind: "tool-call", messageId: "origin", partId: "p", callId: "invoke" } }], origin: { source: "prune", originMessageId: "origin" } }],
        ...["edit", "write", "question"].map((tool): [string, Parameters<typeof migrate>[0]] => [tool, { tool, origin: { source: "prune", originMessageId: "origin" } }]),
    ]
    for (const [name, options] of negatives) it(`${name} stays unanchored`, () => {
        assert.deepEqual(barrierCommit(options), { kind: "legacy-unanchored" })
    })

    it("quarantine preserves serialized full history and flat bytes, without later activation", () => {
        const history: ToolRevision[] = [historyRow, { representation: { kind: "extract-distill", text: "UNIQUE OLD BODY" }, commit: { kind: "legacy-unanchored" } }]
        const origin: ManageOrigin = { source: "prune", originMessageId: "origin" }
        const result = migrate({ history, replacement: "FLAT BODY", origin }, [])
        const serialized = JSON.parse(JSON.stringify(result.candidate)) as OutputRepresentationState
        assert.deepEqual(serialized.unresolvedLegacyOutputBaselines, [{ callId: "c", marked: true, replacement: "FLAT BODY", origin, revisions: history }])
        assert.equal(result.summary.quarantinedRevisionRowCount, 2)
        assert.deepEqual(serialized.revisions, {})
        validateOutputRepresentationCandidate(serialized)
        // Later raw appearance does not transfer quarantine into the active stream domain.
        const messages = [message()]
        const table = materializeCandidateActiveTable({
            raw: buildRawMessageIndex(messages), targetCallIds: ["c"], state: serialized,
            compressionView: { omittedMessageIds: new Set(), compressedParentCallIds: new Set(), activeBlocks: new Map() },
            withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() },
            nativeCompactionView: { compactedCallIds: new Set() },
        }, () => "unused")
        const active = table.get("c")!
        assert.equal(active.kind, "raw-terminal")
        assert.equal(getCanonicalBody(active), "RAW")
        assert.equal(activeManagedCallIds(table).size, 0)
        assert.deepEqual(projectCandidateModelView(messages, table), messages)
        // Quarantine adds no grant: operation classification equals the same raw-only candidate.
        const rawOnly = materializeCandidateActiveTable({ raw: buildRawMessageIndex(messages), targetCallIds: ["c"],
            state: { ...serialized, unresolvedLegacyOutputBaselines: [] },
            compressionView: { omittedMessageIds: new Set(), compressedParentCallIds: new Set(), activeBlocks: new Map() },
            withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() },
            nativeCompactionView: { compactedCallIds: new Set() },
        }, () => "unused")
        assert.deepEqual(active, rawOnly.get("c"))
        history[1].representation = { kind: "prune" }
        origin.originMessageId = "mutated"
        assert.equal(JSON.stringify(result.candidate), JSON.stringify(serialized), "candidate owns its quarantined bytes")
    })

    it("quarantine reuses incumbent validation, preserving accepted legacy rows without upgrading them", () => {
        const state = migrate({ history: [historyRow] }, []).candidate
        for (const row of [null, { representation: { kind: "alien" }, commit: { kind: "legacy-unanchored" } }, { representation: { kind: "prune" }, commit: { kind: "alien" } }]) {
            assert.throws(() => validateRevisionJournalShape({ c: [row] }))
            const bad = structuredClone(state)
            bad.unresolvedLegacyOutputBaselines[0].revisions = [row as ToolRevision]
            assert.throws(() => validateOutputRepresentationCandidate(bad), /invalid quarantine revisions/)
        }
        for (const value of [undefined, {}, "history"]) {
            const bad = structuredClone(state) as any
            bad.unresolvedLegacyOutputBaselines[0].revisions = value
            assert.throws(() => validateOutputRepresentationCandidate(bad), /revisions/)
        }
    })
})

describe("P2 candidate identity and canonical evidence", () => {
    const input = (raw: ReturnType<typeof buildRawMessageIndex>) => ({ raw, removableMessageIds: ["M"], removableToolIds: ["c"], compoundPreserveCallIds: [], evidence: { messagePreserveIds: [], externalBases: [] } })
    it("duplicate raw CallID rejects candidate capture but unique identity passes", () => {
        const unique = buildRawMessageIndex([message()])
        const valid = deriveExactCandidateTopology(input(unique))
        assert.equal(valid.valid, true)
        if (!valid.valid) throw new Error("fixture must be valid")
        const record: ExactCompressCommitRecordCandidate = {
            ...valid.topology, kind: "exact-compress", createdBlockId: 1, anchorMessageId: "M",
            storedSummary: "summary", consumedBlocks: [], marginallyNewlyOmittedMessageIds: ["M"],
            authoredKey: { messageOrdinal: 0, messageCreatedAt: 0, messageId: "M", partIndex: 0, partId: "p-M-c", callId: "c" },
            commit: { kind: "tool-call", messageId: "M", partId: "p-M-c", callId: "c" },
            originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" }, forkLineage: [], recordIntegrityFingerprint: "fp",
        }
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(record, unique))
        const duplicate = buildRawMessageIndex([message(), message("N")])
        assert.equal(duplicate.duplicateToolCallIds.size, 1)
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record, duplicate), /ambiguous raw/)
        const result = deriveExactCandidateTopology(input(duplicate))
        assert.equal(result.valid, false)
        if (!result.valid) assert.equal(result.reason, "ambiguous-raw-identities")
        const op = { seq: 1, manageableMessageIds: ["M"], manageableToolIds: ["c"], preserveCallIds: [], outputAuthorityEvidence: input(unique).evidence } as unknown as StagedCompressOperation
        assert.equal(deriveOutputAuthorityCandidate(duplicate, op).valid, false)
        assert.throws(() => migrate({}, [message(), message("N")]), /more than one/)
    })
    it("duplicate message rank matches last-wins lookup, but candidates refuse ambiguity", () => {
        const messages = [message("M", "c"), message("M", "d")]
        const raw = buildRawMessageIndex(messages)
        assert.equal(raw.messagesById.get("M"), messages[raw.messageIndexById.get("M")!])
        assert.equal(raw.duplicateMessageIds.size, 1)
        assert.equal(deriveExactCandidateTopology(input(raw)).valid, false)
        assert.throws(() => migrate({}, messages), /duplicate message IDs/)
    })
    it("effect coverage, preserve suppression, mixed bases and canonical order are independent of input order", () => {
        const raw = rawIndexFixture([["a", "P"], ["b", "P"], ["c", "R"], ["d", "Q"]], ["P", "R", "Q"])
        const base: ExactCandidateTopologyInput = { raw, removableMessageIds: ["R"], removableToolIds: ["d", "c", "b", "a", "b"], compoundPreserveCallIds: ["a"],
            evidence: { messagePreserveIds: ["Q"], externalBases: [
                { parentMessageId: "P", parentBases: ["step-hold", "file-hold"] },
                { parentMessageId: "P", parentBases: ["configured-protection", "file-hold"] },
            ] } }
        const result = deriveExactCandidateTopology(base)
        assert.equal(result.valid, true)
        if (!result.valid) return
        assert.deepEqual(result.topology.outputEffects, [
            { callId: "b", parentMessageId: "P", disposition: "surviving-revision", parentBases: ["authored-retained", "configured-protection", "file-hold", "step-hold"] },
            { callId: "c", parentMessageId: "R", disposition: "subsumed-by-parent-removal" },
        ])
        assert.deepEqual(result.topology.selectedSourceMessageIds, ["P", "R"])
        assert.deepEqual(result.topology.preserveEvidence, [{ callId: "a", parentMessageId: "P", reason: "authored-preserve" }])
        assert.deepEqual(deriveExactCandidateTopology({ ...base, removableToolIds: [...base.removableToolIds].reverse(), evidence: { ...base.evidence, externalBases: [...base.evidence.externalBases].reverse() } }), result)
        const facts = buildOutputAuthorityEvidence(raw, { messagePreserveIds: ["Q", "P", "Q"], configuredProtectedToolIds: [], fileHeldToolIds: [], stepHeldToolIds: [], stepHeldMessageIds: [], protectedUserMessageIds: [], callbackHeldMessageIds: [] })
        assert.deepEqual(facts.messagePreserveIds, ["P", "Q"])
    })
})
