import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { restoreFromPersistence } from "../lib/state/state"
import {
    createTestSessionState as createSessionState,
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture.js"
import { snapshotPersistedSessionState, saveCandidateSessionState, savePersistedSessionState, loadAllSessionStats } from "../lib/state/persistence"
import { remapCurrentForkedState } from "../lib/fork"
import { handleSweepCommand } from "../lib/commands/sweep"
import { applyOverflowProtection } from "../lib/messages/overflow-protection"
import { applyManagement } from "../lib/messages/apply-management"
import { buildManagementActiveView } from "../lib/messages/target-classification"
import { defaultConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import type { WithParts } from "../lib/state/types"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const logger = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return logger } } as unknown as Logger

test("live v7 snapshot and restore have no flat authority, including an empty graph", async () => {
    const state = createSessionState()
    state.sessionId = `lane6-${randomUUID()}`
    const envelope = snapshotPersistedSessionState(state)
    assert.equal(envelope.persistedVersion, 7)
    assert.equal(envelope.outputRepresentationAuthority, "journal")
    assert.deepEqual(Object.keys(envelope.session.manage as object).sort(), ["regionEvidence", "regionRevisions"])
    for (const name of ["compressJournal", "compressSummaries", "extractDistillReplacements", "legacyCompressedMessageIds"]) {
        assert.equal(Object.hasOwn(envelope.session, name), false, name)
    }
    assert.equal(await saveCandidateSessionState(state.sessionId, envelope, logger, []), true)
    const restored = createSessionState()
    const loaded = await restoreFromPersistence(restored, state.sessionId, logger, [])
    assert.equal(loaded?.persistedVersion, 7)
    assert.deepEqual(restored.outputAuthority, state.outputAuthority)
    assert.equal(restored.persistedStateUnreadable, null)
    assert.equal(Object.hasOwn(restored.manage, "toolIds"), false)
})

test("live model and body views select the journal revision and recover raw on boundary death", () => {
    const state = createSessionState()
    const raw = [{
        info: { id: "target", role: "assistant", time: { created: 1 } },
        parts: [{ id: "part", type: "tool", callID: "call", tool: "read", state: {
            status: "completed", input: {}, output: "RAW", title: "read", metadata: {}, time: { start: 1, end: 2 },
        } }],
    }, { info: { id: "author", role: "assistant", time: { created: 2 } }, parts: [] }] as unknown as WithParts[]
    state.outputAuthority.outputs.revisions.call = {
        renderFrom: 0,
        revisions: [{ source: "extract-distill", representation: { kind: "extract-distill", text: "DISTILLED" },
            commit: { kind: "legacy-message", messageId: "author" } }],
    }
    const before = structuredClone(raw)
    const rendered = structuredClone(raw)
    applyManagement(state, logger, defaultConfig, rendered)
    const part = rendered[0].parts[0]
    assert.equal(part.type === "tool" && part.state.status === "completed" && part.state.output, "DISTILLED")
    assert.equal(buildManagementActiveView(state, raw, ["call"]).get("call")?.kind, "journal-body")
    const afterDeath = structuredClone(raw.slice(0, 1))
    applyManagement(state, logger, defaultConfig, afterDeath)
    const restored = afterDeath[0].parts[0]
    assert.equal(restored.type === "tool" && restored.state.status === "completed" && restored.state.output, "RAW")
    assert.equal(buildManagementActiveView(state, raw.slice(0, 1), ["call"]).get("call")?.kind, "raw-terminal")
    assert.deepEqual(raw, before)
})

for (const priorDistill of [false, true]) for (const exact of [true, false]) for (const retainedParent of [false, true]) test(`real compress/execute ${exact ? "exact death" : "degraded control"}: ${retainedParent ? "protected co-part surviving parent" : "ordinary removable-parent control"}; predecessor ${priorDistill ? "distillation" : "raw"}`, async () => {
    const state = createSessionState()
    state.sessionId = `lane6-exact-${randomUUID()}`
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.usableCapacity = 1000
    state.modelContextLimit = 1000
    state.modelInputLimit = 1000
    state.managementEntryTokenCount = 800
    if (priorDistill) {
        state.outputAuthority.outputs.revisions["call-read"] = { renderFrom: 0, revisions: [{ source: "extract-distill", representation: { kind: "extract-distill", text: "PRIOR DISTILLATION" }, commit: { kind: "legacy-unanchored" } }] }
        state.promotedCallIds.add("call-read")
    }
    const part = (id: string, callID: string, tool: string, output: string) => ({
        id, type: "tool", callID, tool,
        state: { status: "completed", input: {}, output, title: tool, metadata: {}, time: { start: 1, end: 2 } },
    })
    const raw = [
        { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ id: "u-part", type: "text", text: "task" }] },
        { info: { id: "target", role: "assistant", time: { created: 2 } }, parts: [part("body", "call-read", "read", "RAW BODY ".repeat(50))] },
        { info: { id: "author", role: "assistant", time: { created: 3 } }, parts: [part("compress-part", "call-compress", "compress", "")] },
        { info: { id: "execute-author", role: "assistant", providerID: "test", modelID: "test",
            time: { created: 4 }, tokens: { input: 800, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
            parts: [part("execute-part", "call-execute", "execute-management", "")] },
    ] as unknown as WithParts[]
    establishExactAcceptedReading(state, raw[3])
    await establishExactOwningCurrency(state, ["author", "execute-author"])
    if (retainedParent) raw[1].parts.push(part("anchor", "call-task", "task", "ANCHOR") as unknown as WithParts["parts"][number])
    const config = withLegacyProtection(structuredClone(defaultConfig))
    config.stepProtection.enabled = false
    config.contextAwareness.stepProtection = 0
    config.manageNotification = "off"
    const ctx = {
        client: { session: { messages: async () => ({ data: raw }), prompt: async () => {} }, tui: { showToast: async () => {} } },
        config, logger, workingDirectory: "", getState: () => state,
    } as unknown as ManageToolContext
    const compress = createCompressTool(ctx)
    await compress.execute({ topic: "control", content: { startId: "msg0001", endId: "msg0001", summary: "SUMMARY" } }, {
        sessionID: state.sessionId, messageID: "author", callID: "call-compress", ask: async () => {},
        agent: "test", directory: "", worktree: "", abort: new AbortController().signal, metadata() {},
    } as Parameters<typeof compress.execute>[1])
    assert.equal(state.stagedOps.length, 1)
    const execute = createExecuteTool(ctx)
    await execute.execute({}, {
        sessionID: state.sessionId, messageID: "execute-author",
        callID: exact ? "call-execute" : "unresolved-execute-call",
        agent: "test", directory: "", worktree: "", abort: new AbortController().signal, metadata() {}, ask: async () => {},
    } as Parameters<typeof execute.execute>[1])
    assert.equal(state.stagedOps.length, 0)
    assert.equal(state.outputAuthority.records[0]?.kind, exact ? "exact-compress" : "legacy-compress")
    const managed = structuredClone(raw)
    applyManagement(state, logger, config, managed)
    assert.equal(JSON.stringify(managed).includes("RAW BODY"), false)
    assert.equal(buildManagementActiveView(state, raw, ["call-read"]).get("call-read")?.kind, retainedParent ? "journal-prune" : "external-bodyless")
    const childRaw = structuredClone(raw)
    const messageIDMap: Record<string, string> = {}
    const partIDMap: Record<string, string> = {}
    for (const message of childRaw) {
        messageIDMap[message.info.id] = `child-${message.info.id}`
        message.info.id = messageIDMap[message.info.id]
        for (const part of message.parts) {
            partIDMap[part.id] = `child-${part.id}`
            part.id = partIDMap[part.id]
        }
    }
    const childId = `${state.sessionId}-child`
    const childEnvelope = remapCurrentForkedState(snapshotPersistedSessionState(state), raw, {
        sourceSessionID: state.sessionId, targetSessionID: childId, messageIDMap, partIDMap,
        copiedCallIDs: raw.flatMap((message) => message.parts.flatMap((part) => part.type === "tool" ? [part.callID] : [])),
    }, childRaw)
    assert.equal(await savePersistedSessionState(childId, childEnvelope, logger, { raw: childRaw, backupExisting: true }), true)
    const child = createSessionState()
    await restoreFromPersistence(child, childId, logger, childRaw)
    const childModel = structuredClone(childRaw)
    applyManagement(child, logger, config, childModel)
    assert.equal(JSON.stringify(childModel).includes("RAW BODY"), false)
    const childDead = childRaw.filter((message) => message.info.id !== "child-execute-author")
    const childRestored = structuredClone(childDead)
    applyManagement(child, logger, config, childRestored)
    assert.equal(JSON.stringify(childRestored).includes(priorDistill ? "PRIOR DISTILLATION" : "RAW BODY"), exact)
    const dead = raw.filter((message) => message.info.id !== "execute-author")
    const restored = structuredClone(dead)
    applyManagement(state, logger, config, restored)
    assert.equal(JSON.stringify(restored).includes(priorDistill ? "PRIOR DISTILLATION" : "RAW BODY"), exact)
    assert.equal(buildManagementActiveView(state, dead, ["call-read"]).get("call-read")?.kind,
        exact ? priorDistill ? "journal-body" : "raw-terminal" : retainedParent ? "journal-prune" : "external-bodyless")
})

for (const validTail of [true, false]) test(`real sweep ${validTail ? "captures fresh after-part and retracts on part death" : "refuses an unavailable boundary before mutation"}`, async () => {
    const state = createSessionState()
    state.sessionId = `lane6-sweep-${randomUUID()}`
    const raw = [
        { info: { id: "instruction", role: "user", agent: "test", model: { providerID: "test", modelID: "test" }, time: { created: 1 } },
            parts: [{ id: "user-part", type: "text", text: "task" }] },
        { info: { id: "body", role: "assistant", providerID: "test", modelID: "test", time: { created: 2 },
            tokens: { input: 500, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [{
            id: "read-part", type: "tool", callID: "call-read", tool: "read",
            state: { status: "completed", input: {}, output: "SWEEP RAW ".repeat(50), title: "read", metadata: {}, time: { start: 1, end: 2 } },
        }] },
        { info: { id: "tail", role: "assistant", time: { created: 3 } },
            parts: validTail ? [{ id: "tail-part", type: "text", text: "finished" }] : [] },
    ] as unknown as WithParts[]
    establishExactAcceptedReading(state, raw[1])
    await establishExactOwningCurrency(state, ["tail"])
    const config = withLegacyProtection(structuredClone(defaultConfig))
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    state.toolParameters.set("call-read", { tool: "read", parameters: {}, status: "completed", step: 0, tokenCount: 500 })
    let reads = 0
    const ctx = {
        state, config, logger, sessionId: state.sessionId, messages: raw, args: ["10"], workingDirectory: "",
        client: { session: { messages: async () => { reads++; return { data: raw } }, prompt: async () => {} } },
    }
    const before = structuredClone(state.outputAuthority)
    if (!validTail) {
        await assert.rejects(handleSweepCommand(ctx), /Sweep refused/)
        assert.deepEqual(state.outputAuthority, before)
        return
    }
    await handleSweepCommand(ctx)
    assert.equal(reads, 1)
    assert.deepEqual(state.outputAuthority.outputs.revisions["call-read"].revisions[0].commit,
        { kind: "after-part", messageId: "tail", partId: "tail-part" })
    assert.equal(buildManagementActiveView(state, raw, ["call-read"]).get("call-read")?.kind, "journal-prune")
    const dead = structuredClone(raw)
    dead[2].parts = []
    assert.equal(buildManagementActiveView(state, dead, ["call-read"]).get("call-read")?.kind, "raw-terminal")
})

test("aggregate statistics replay current streams and do not count dead revisions as active", async () => {
    const state = createSessionState()
    state.sessionId = `lane6-stats-${randomUUID()}`
    const raw = [{ info: { id: "body", role: "assistant", time: { created: 1 } }, parts: [{ id: "part", type: "tool", callID: "call", tool: "read", state: { status: "completed", input: {}, output: "RAW", metadata: {}, title: "read", time: { start: 1, end: 2 } } }] }, { info: { id: "author", role: "assistant", time: { created: 2 } }, parts: [] }] as unknown as WithParts[]
    state.outputAuthority.outputs.revisions.call = { renderFrom: 0, revisions: [{ source: "extract-distill", representation: { kind: "extract-distill", text: "SMALL" }, commit: { kind: "legacy-message", messageId: "author" } }] }
    assert.equal(await saveCandidateSessionState(state.sessionId, snapshotPersistedSessionState(state), logger, raw), true)
    let current = raw
    const readRaw = async (id: string) => { if (id !== state.sessionId) throw new Error("outside this test's raw evidence"); return current }
    const live = await loadAllSessionStats(logger, readRaw)
    assert.equal(live.sessionCount, 1)
    assert.equal(live.totalTools, 1)
    current = raw.slice(0, 1)
    const dead = await loadAllSessionStats(logger, readRaw)
    assert.equal(dead.sessionCount, 1)
    assert.equal(dead.totalTools, 0)
})

test("overflow recovery follows active form: a live revision excludes its raw body, death makes raw recoverable", () => {
    const state = createSessionState()
    state.agentName = "test"
    state.modelContextLimit = 2000
    state.modelInputLimit = 2000
    state.contextAwareness.usableCapacity = 2000
    state.contextAwareness.lastTokenCount = 1900
    state.overflowBoundEffects.fullProjectionRequired = true
    const config = withLegacyProtection(structuredClone(defaultConfig))
    config.compactionAuto = false
    config.contextAwareness.overflowProtection.safetyMargin = 100
    config.contextAwareness.overflowProtection.operationalRoom = 100
    const raw = [{ info: { id: "target", role: "assistant", time: { created: 1 } }, parts: [{
        id: "part", type: "tool", callID: "call-read", tool: "read", state: {
            status: "completed", input: {}, output: "RAW RECOVERY BODY ".repeat(5000), title: "read", metadata: {}, time: { start: 1, end: 2 },
        },
    }] }, { info: { id: "author", role: "assistant", time: { created: 2 } }, parts: [] }] as unknown as WithParts[]
    state.outputAuthority.outputs.revisions["call-read"] = { renderFrom: 0, revisions: [{
        source: "extract-distill", representation: { kind: "extract-distill", text: "SHORT" }, commit: { kind: "legacy-message", messageId: "author" },
    }] }
    const live = structuredClone(raw)
    const liveView = applyManagement(state, logger, config, live)
    applyOverflowProtection(state, logger, config, live, liveView.view.omittedMessageIds)
    assert.equal(state.overflowWithheldCallIds.has("call-read"), false)
    const dead = structuredClone(raw.slice(0, 1))
    const deadView = applyManagement(state, logger, config, dead)
    const result = applyOverflowProtection(state, logger, config, dead, deadView.view.omittedMessageIds)
    assert.equal(result.triggered, true)
    assert.equal(state.overflowWithheldCallIds.has("call-read"), true)
    assert.equal(JSON.stringify(raw).includes("RAW RECOVERY BODY"), true)
})
