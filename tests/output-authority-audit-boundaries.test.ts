import { it } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { snapshotPersistedSessionState, getSessionFilePath } from "../lib/state/persistence.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { seedCurrentLegacyBlocks, seedCurrentOutputRepresentation, historicalV6Snapshot, makePreCutoverOutputSidecar } from "./output-authority-fixtures.js"
import { candidateIntegrity, validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import { deriveExactCandidateTopology } from "../lib/state/exact-candidate-topology.js"
import { buildValidatedExactCandidateRecord } from "./exact-candidate-record-fixture.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { witnessNativeForkUnit } from "./host-v2-fork-unit-fixture.js"
import { CandidateSidecarTransaction } from "../lib/state/output-authority-transaction-candidate.js"
import { serializeCandidateV7 } from "../lib/state/output-authority-transaction-candidate.js"
import { saveSessionState } from "./v1-sidecar-save.js"

const logEvents: unknown[] = []
const logger: any = { debug() {}, info() {}, warn(...args: unknown[]) { logEvents.push(args) }, error(...args: unknown[]) { logEvents.push(args) } }
logger.forSession = () => logger
function message(id: string): any {
    return { info: { id, sessionID: "fixture", role: "user", time: { created: 1 }, agent: "build", model: { providerID: "test", modelID: "test" } }, parts: [{ id: `p_${id}`, messageID: id, sessionID: "fixture", type: "text", text: `body ${id}` }] }
}
async function put(id: string, bytes: string) {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1")
    const path = getSessionFilePath(id)
    await fs.mkdir(dirname(path), { recursive: true })
    await fs.writeFile(path, bytes)
}

it("legacy anchor loss survives warm render, actual save and cold restart without record loss", async () => {
    const state = createSessionState()
    state.sessionId = "ses_audit_anchor_lifecycle"
    seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "anchor", summary: "lost summary" }, { blockId: 2, anchorMessageId: "present", summary: "usable summary" }])
    assert.equal(await saveSessionState(state, logger, [message("present"), message("anchor")]), true)
    const records = JSON.stringify(state.outputAuthority.records)
    const raw = [message("present")]
    const warm = structuredClone(raw)
    applyManagement(state, logger, deepCloneConfig(defaultConfig), warm)
    assert.deepEqual(state.pendingUnrenderableBlockIds, [1])
    assert.match(JSON.stringify(warm), /usable summary/)
    assert.equal(await saveSessionState(state, logger, raw), true)
    const cold = createSessionState()
    cold.sessionId = state.sessionId
    await restoreFromPersistence(cold, state.sessionId, logger, raw)
    assert.equal(cold.persistedStateUnreadable, null)
    assert.equal(JSON.stringify(cold.outputAuthority.records), records)
    const view = structuredClone(raw)
    applyManagement(cold, logger, deepCloneConfig(defaultConfig), view)
    assert.match(JSON.stringify(view), /usable summary/)
    assert.doesNotMatch(JSON.stringify(view), /lost summary/)
})

// "full fork replacement backs up opaque target bytes" RETIRED with v1's fork-custody writer,
// `savePersistedSessionState` (its `backupExisting` was the only producer of the transaction's
// fork-full-replacement mode; removed from the 3.x line). The transaction class's own
// fork-full-replacement fault cases below still construct it directly.

it("actual old migration retains a missing-anchor legacy record; malformed structure still refuses", async () => {
    const id = "ses_audit_old_anchor"
    const bytes = JSON.stringify({ persistedVersion: 3, ...makePreCutoverOutputSidecar({}), compressSummaries: [{ blockId: 1, anchorMessageId: "gone", summary: "old summary" }], stats: { manageTokenCounter: 0, totalManageTokens: 1 } })
    await put(id, bytes)
    const state = createSessionState()
    assert.ok(await restoreFromPersistence(state, id, logger, [message("present")]))
    assert.equal(state.outputAuthority.records.length, 1)
    const raw = [message("present")]
    applyManagement(state, logger, deepCloneConfig(defaultConfig), raw)
    assert.deepEqual(state.pendingUnrenderableBlockIds, [1])
    const index = buildRawMessageIndex([message("present")])
    assert.throws(() => validateOutputAuthorityCandidateGraph(state.outputAuthority, index, { requireRenderableBlockIds: new Set([1]) }), /absent/)
    const invalid = snapshotPersistedSessionState(state)
    assert.equal(invalid.graph.records[0].kind, "legacy-compress")
    if (invalid.graph.records[0].kind === "legacy-compress") invalid.graph.records[0].recordIntegrityFingerprint = "broken"
    const brokenId = "ses_audit_invalid_graph"
    await put(brokenId, JSON.stringify(invalid))
    const cold = createSessionState()
    assert.equal(await restoreFromPersistence(cold, brokenId, logger, [message("present")]), null)
    assert.ok(cold.persistedStateUnreadable)
    assert.equal(cold.outputAuthority.records.length, 0)
})

// R47 retires the v1 fork publisher's opaque-sidecar replacement/stats-transfer contract.
// Native replacement: host-v2-r47-fork-units' partial-unit negative uses actual Core fork,
// lifecycle and warm/cold reads; the independent backup/transaction assertions below remain.
it("actual Core partial-unit fork carries no phantom graph and leaves source authority intact", async () => {
    await witnessNativeForkUnit(true, false)
})

for (const fault of ["backup", "publish", "source-change", "new-invalid"] as const) {
    it(`full replacement ${fault} refuses without installation or partial publication`, async () => {
        const original = Buffer.from("opaque ORIGINAL")
        let disk = Buffer.from(original)
        const handles = new Map<string, Buffer>()
        const envelope = snapshotPersistedSessionState(createSessionState())
        if (fault === "new-invalid") {
            envelope.graph.nextCompressBlockId = 0
            assert.throws(() => new CandidateSidecarTransaction(original, [], envelope, "fork-full-replacement"))
            return
        }
        const tx = new CandidateSidecarTransaction(original, [], envelope, "fork-full-replacement")
        const result = await tx.publish(`audit-${fault}`, {
            readCanonical: async () => disk,
            writeExclusive: async (kind, bytes) => {
                if (fault === "backup" && kind === "backup") throw new Error("backup failure")
                handles.set(kind, Buffer.from(bytes))
                if (fault === "source-change" && kind === "temp") disk = Buffer.from("new owner")
                return kind
            },
            read: async (key) => handles.get(key)!,
            publish: async () => { throw new Error("publish failure") },
        })
        assert.equal(result.status, "refused")
        assert.equal(tx.snapshot().memory, undefined)
        assert.deepEqual(disk, fault === "source-change" ? Buffer.from("new owner") : original)
        if (fault !== "backup") assert.deepEqual(handles.get("backup"), original)
    })
}

// The writer legs (fork-full-replacement and derived publication through v1's
// `savePersistedSessionState`) left with that writer; the destination-raw validation itself is
// the serializer's, asserted below.
it("candidate serialization validates destination raw, not the independently valid old target's parent links", async () => {
    const raw = [message("P"), message("R"), message("author"), message("execute")]
    raw[0].parts = [{ id: "part-call", type: "tool", callID: "call", tool: "read", state: { status: "completed", input: {}, output: "raw" } }]
    raw[2].parts = [{ id: "part-author", type: "tool", callID: "author-call", tool: "compress", state: { status: "completed", input: {}, output: "queued" } }]
    raw[3].parts = [{ id: "part-execute", type: "tool", callID: "execute-call", tool: "execute-management", state: { status: "completed", input: {}, output: "done" } }]
    const index = buildRawMessageIndex(raw)
    const topology = deriveExactCandidateTopology({ raw: index, removableMessageIds: ["R"], removableToolIds: [], compoundPreserveCallIds: ["call"], evidence: { messagePreserveIds: [], externalBases: [] } })
    assert.equal(topology.valid, true)
    if (!topology.valid) throw new Error("fixture topology failed")
    const record = buildValidatedExactCandidateRecord(topology.topology, {
        authoredKey: { messageId: "author", messageOrdinal: 2, messageCreatedAt: 1, partIndex: 0, partId: "part-author", callId: "author-call" },
        createdBlockId: 1, anchorMessageId: "R", storedSummary: "summary", consumedBlocks: [],
        commit: { kind: "tool-call", messageId: "execute", partId: "part-execute", callId: "execute-call" },
        integrity: { originProof: { kind: "bound-candidate", originBoundFingerprint: "fixture" }, forkLineage: [], recordIntegrityFingerprint: "pending" },
    }, index)
    record.recordIntegrityFingerprint = candidateIntegrity(record)
    const old = snapshotPersistedSessionState(createSessionState())
    old.graph.records = [record]
    old.graph.nextCompressBlockId = 2
    const missingNewAnchor = buildRawMessageIndex(raw.filter((m) => m.info.id !== "R"))
    assert.doesNotThrow(() => validateOutputAuthorityCandidateGraph(old.graph, missingNewAnchor))
    assert.throws(() => validateOutputAuthorityCandidateGraph(old.graph, missingNewAnchor, { bindingCommit: record.commit }), /absent/, "new bind still requires its published block to render")
    assert.doesNotThrow(() => serializeCandidateV7(old, raw))
    const targetRaw = structuredClone(raw)
    targetRaw[0].info.id = "different-parent"
    assert.throws(() => serializeCandidateV7(old, targetRaw), /parent/)
})

for (const form of ["raw", "body", "prune", "withheld", "unaddressed"] as const) {
    it(`mutable ${form} tool handoff cannot write through raw evidence or journal`, () => {
        const state = createSessionState()
        const raw = [message("present"), { info: { id: "tool", role: "assistant", time: { created: 2 } }, parts: [{ id: "part", type: "tool", callID: "call", tool: "read", state: { status: "completed", input: { nested: { value: "original" } }, output: "raw body", metadata: { nested: { value: "original" } }, time: { start: 1, end: 2 } } }] }] as any[]
        if (form === "body") seedCurrentOutputRepresentation(state, { callId: "call", replacement: "managed body" })
        if (form === "prune") seedCurrentOutputRepresentation(state, { callId: "call" })
        if (form === "withheld") state.overflowWithheldCallIds.add("call")
        if (form === "unaddressed") delete raw[1].parts[0].callID
        const evidence = [...raw]
        const before = JSON.stringify(evidence)
        const journal = JSON.stringify(state.outputAuthority)
        applyManagement(state, logger, deepCloneConfig(defaultConfig), raw)
        const part = raw.find((m) => m.info.id === "tool").parts[0]
        part.state.input.nested.value = "mutated"
        part.state.metadata.nested.value = "mutated"
        part.state.output = "mutated"
        assert.equal(JSON.stringify(evidence), before)
        assert.equal(JSON.stringify(state.outputAuthority), journal)
    })
}
