import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createSessionState, resetSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { bindingMatchesMessage, createReadingProvenanceHandler, MAX_ORDINARY_REQUEST_OBSERVATIONS, observeReadingCurrency, owningRequestMatchesReading, validateAcceptedReadingBinding } from "../lib/state/reading-provenance.js"
import { createChatMessageTransformHandler, createSystemPromptHandler, updateContextUsage } from "../lib/hooks.js"
import { computeReconciliation, selectProviderReading } from "../lib/messages/sync.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { loadSessionState, saveSessionState, snapshotPersistedSessionState, savePersistedSessionState } from "../lib/state/persistence.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { createSessionDeletedHandler } from "../lib/session-delete.js"
import { remapCurrentForkedState } from "../lib/fork.js"
import type { SessionForkInfo } from "../lib/fork.js"
import { buildOrdinaryCounterEpoch, GUARDED_STRUCTURE_REVISION, LEGACY_STRUCTURE_REVISION, parseOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { LEGACY_BODY_COUNTER, LEGACY_BODY_PROFILE_ID } from "../lib/accounting/legacy-body-counter.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { runExclusive } from "../lib/state/mutation-lane.js"
import { armPostManagementBaseline, estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { hostSessionClient } from "./host-session-fixture.js"

// v7 access paths (CP-ctx-054), narrowed in ONE place so every assertion below keeps its
// original meaning with only its access path changed:
//  - non-output metadata moved off the persisted root onto the envelope's opaque `session`
//    record (production narrows the same way: `state.ts:417`, `persistence.ts:1192`);
//  - the retired flat `manage.toolIds` mark is now the per-output revision stream, so
//    "was this output managed?" is "does it have a stream?" and "was a revision actually
//    recorded?" is that stream's length.
const meta = (envelope: any): any => envelope?.session
const isApplied = (s: any, callID: string): boolean => callID in s.outputAuthority.outputs.revisions
const appliedCount = (s: any): number => Object.keys(s.outputAuthority.outputs.revisions).length
const revisionCount = (s: any, callID: string): number =>
    s.outputAuthority.outputs.revisions[callID]?.revisions.length ?? 0

// Fresh test-owned storage, retained for inspection; no cleanup or production config reads.
const ROOT = mkdtempSync(join(tmpdir(), "cp053-reading-provenance-"))
process.env.XDG_DATA_HOME = ROOT
const A = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
const B = { ...A, modelId: "alias-b", apiModelId: "claude-sonnet-5" }
const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this }, saveContext() {} }
const config: any = {
    manageNotification: "off", manageNotificationType: "chat", protectedFilePatterns: [],
    protectedUserMessages: true, compactionAuto: false,
    hostPermissions: { agentToolPermissions: new Map() },
    commands: { enabled: true, protectedTools: [] },
    stepProtection: { enabled: false, steps: 0 },
    tools: { settings: { protectedTools: [] }, prune: { permission: "allow" },
        distill: { permission: "allow" }, compress: { permission: "allow", protectedTools: [] } },
    contextAwareness: {
    enabled: true, mode: "optimize", modeAutoThreshold: 400_000, disabledAgents: [],
    thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
    accumulationInterval: { cyclic: 0, optimize: 150_000 }, assessmentStepLimit: 3,
    hardFloor: { enabled: false, retentionPct: 0.5 }, sunsetSteps: 6,
    overflowProtection: { enabled: false }, reset: { enabled: false }, promotion: { enabled: true },
} }
let sequence = 0
function setup() {
    const state = createSessionState()
    state.sessionId = `ses_provenance_${++sequence}`
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.resolvedMode = "optimize"
    ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, () => {})
    const sessions = new Map([[state.sessionId, state]])
    const params = createReadingProvenanceHandler(sessions)
    const request = (messageId: string | undefined, model = A) => params({
        sessionID: state.sessionId!, assistantMessageID: messageId,
        model: { providerID: model.providerId, id: model.modelId, api: { id: model.apiModelId } },
    }, {})
    const accept = (messages: any[]) => updateContextUsage(state, config, logger, messages, new Set(), false)
    return { state, sessions, params, request, accept }
}
function message(s: ReturnType<typeof setup>["state"], model = A, id = "a1", created = 100, part: string | null = `${id}-finish`): any {
    return { info: { id, sessionID: s.sessionId, role: "assistant", providerID: model.providerId,
        modelID: model.modelId, time: { created }, tokens: { input: 79_900, output: 100,
            reasoning: 17, cache: { read: 0, write: 0 } } },
        parts: part ? [{ type: "step-finish", id: part }] : [] }
}
async function bound(historicalV1 = false) {
    const env = setup()
    await env.request("a1")
    const reading = message(env.state)
    env.accept([reading])
    assert.equal(env.state.acceptedReadingBinding?.identity.apiModelId, A.apiModelId)
    if (historicalV1) establishHistoricalV1(env.state)
    return { ...env, reading }
}

/** The CP053 historical populations predate the v3 arithmetic, even on this legacy BODY. */
function establishHistoricalV1(state: ReturnType<typeof setup>["state"]): void {
    const body = epochBodyDescriptor(state.ordinaryCounterEpoch)
    assert.ok(body)
    assert.equal(body.profileId, LEGACY_BODY_PROFILE_ID, "premise: incumbent legacy BODY")
    const epoch = buildOrdinaryCounterEpoch(state.ordinaryReadingIdentity!, body, LEGACY_STRUCTURE_REVISION)
    assert.ok(epoch)
    state.ordinaryCounterEpoch = epoch
}

async function owningApplyProbe(exactReading: boolean, owned: typeof A, withID: boolean, auxiliary?: typeof A) {
    const e = setup()
    if (exactReading) await e.request("a1")
    const old = message(e.state)
    old.info.tokens.input = 899_900
    old.parts.push({ id: "old-tool-part", type: "tool", callID: "old-call", tool: "read",
        state: { status: "completed", input: { filePath: "test-only.txt" }, output: "old body ".repeat(100), time: { start: 1, end: 2 } } })
    e.accept([old])
    if (!exactReading) {
        // Real pre-binding v6 cold resume, not a current catalog dressed as history.
        const sid = e.state.sessionId!
        const raw = snapshotPersistedSessionState(e.state)
        assert.ok(raw.outputRepresentationAuthority === "journal")
        delete meta(raw).acceptedReadingBinding
        delete meta(raw).ordinaryCounterEpoch
        await savePersistedSessionState(sid, raw, logger, { raw: [old] })
        Object.assign(e.state, createSessionState())
        e.state.sessionId = sid
        await restoreFromPersistence(e.state, sid, logger, [old])
        assert.equal(e.state.ordinaryCounterEpoch, null)
        e.state.modelContextLimit = 1_000_000
        e.state.resolvedMode = "optimize"
        e.accept([old])
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    }
    const system = createSystemPromptHandler(e.sessions, logger, config, hostSessionClient([old]))
    const observeSystem = (model: typeof A) => system({ sessionID: e.state.sessionId!, model: {
        providerID: model.providerId, id: model.modelId, api: { id: model.apiModelId },
        limit: { context: 1_000_000, output: 32_000 },
    } }, { system: ["Return a concise project name."] })
    await observeSystem(owned)
    await e.request(withID ? "owner" : undefined, owned)
    if (auxiliary) {
        await observeSystem(auxiliary)
        await e.request(undefined, auxiliary)
        assert.equal(e.state.modelLimitsFor?.apiModelId, auxiliary.apiModelId, "auxiliary metadata actually interleaved")
    }
    const owner = message(e.state, owned, "owner", 200, null)
    delete owner.info.tokens
    owner.parts.push(
        { id: "stage-part", type: "tool", callID: "stage-call", tool: "prune", state: { status: "completed", input: {}, output: "staged", time: { start: 201, end: 202 } } },
        { id: "execute-part", type: "tool", callID: "execute-call", tool: "execute-management", state: { status: "running", input: {}, time: { start: 203 } } },
    )
    const transcript = [{ info: { id: "u0", sessionID: e.state.sessionId, role: "user", time: { created: 1 },
        model: { providerID: owned.providerId, modelID: owned.modelId }, agent: "test-agent" },
        parts: [{ id: "user-part", type: "text", text: "manage" }] }, old, owner]
    e.state.contextAwareness.managementPhaseActive = true
    e.state.toolParameters.set("old-call", { tool: "read", parameters: {}, status: "completed", step: 0, tokenCount: 100 })
    stageOperation(e.state, { tool: "prune", callIDs: ["old-call"], plannedDelta: 10_000, origins: new Map(),
        authoredKey: { messageOrdinal: 2, messageCreatedAt: 200, messageId: "owner", partIndex: 0, partId: "stage-part", callId: "stage-call" } })
    const client: any = { session: { messages: async () => ({ data: transcript }), prompt: async () => {}, get: async () => ({ data: {} }) },
        tui: { showToast: async () => {} } }
    const execute = createExecuteTool({ config, logger, workingDirectory: "", getState: () => e.state, client } as any)
    const run = (messageID = "owner", callID = "execute-call") => execute.execute({}, { sessionID: e.state.sessionId!, messageID, callID } as any)
    const finish = () => {
        owner.info.tokens = { input: 949_900, output: 100, reasoning: 17, cache: { read: 0, write: 0 } }
        owner.parts.push({ id: "owner-finish", type: "step-finish" })
        e.accept(transcript)
    }
    const sweep = () => {
        assert.ok(e.state.ordinaryCounters?.legacy, "sweep fixture retains its process counter registry")
        return handleSweepCommand({ client, state: e.state, config, logger,
            sessionId: e.state.sessionId!, messages: transcript, args: ["all"], workingDirectory: "" })
    }
    return { ...e, old, owner, transcript, client, run, finish, sweep }
}

describe("CP053 owner-bound cold-resume application seam", () => {
    for (const apiModelId of [A.apiModelId, B.apiModelId]) {
        it(`cold same-alias ${apiModelId}: no in-response apply before exact first usage`, async () => {
            const e = await owningApplyProbe(false, { ...A, apiModelId }, true)
            let refused = false
            try { await e.run() } catch (error) {
                assert.match(String(error), /different model identities/)
                refused = true
            }
            const applied = isApplied(e.state, "old-call")
            const armed = e.state.contextAwareness.postManagementBaseline !== null
            e.finish()
            assert.deepEqual({ refused, applied, armed }, { refused: true, applied: false, armed: false })
            assert.equal(e.state.contextAwareness.lastTokenCount, 950_000)
            assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, apiModelId)
            assert.equal(e.state.stats.totalManageTokens, 0)
            assert.equal(e.state.stagedOps.length, 1)
            assert.notEqual(e.state.stagedOps[0].counterEpoch, e.state.ordinaryCounterEpoch)
        })
    }

    it("exact same-API request applies and same-message usage keeps its post-apply baseline", async () => {
        const e = await owningApplyProbe(true, { ...A, modelId: "second-alias" }, true)
        await e.run()
        const held = e.state.contextAwareness.lastTokenCount
        assert.ok(isApplied(e.state, "old-call"))
        assert.ok(revisionCount(e.state, "old-call") > 0, "actual bound apply, not a degraded substitute")
        assert.ok(held !== null && held < 900_000)
        e.finish()
        assert.equal(e.state.contextAwareness.lastTokenCount, held)
        assert.equal(e.state.contextAwareness.postManagementBaseline?.anchorMessageId, "owner")
    })

    it("old-host no-ID fallback stays alias-scoped despite exact system metadata", async () => {
        const e = await owningApplyProbe(false, { ...A, apiModelId: B.apiModelId }, false)
        await e.run()
        const held = e.state.contextAwareness.lastTokenCount
        e.finish()
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.contextAwareness.lastTokenCount, held)
        assert.ok(isApplied(e.state, "old-call"))
    })

    it("late auxiliary metadata cannot deny the equal owned request", async () => {
        const e = await owningApplyProbe(true, A, true, B)
        await e.run()
        assert.ok(isApplied(e.state, "old-call"))
    })

    it("late auxiliary metadata cannot authorize a different owned request", async () => {
        const e = await owningApplyProbe(true, { ...A, apiModelId: B.apiModelId }, true, A)
        await assert.rejects(e.run, /different model identities/)
        assert.equal(appliedCount(e.state), 0)
        assert.equal(e.state.contextAwareness.postManagementBaseline, null)
    })

    it("a no-ID new response cannot erase an exact baseline through knowledge downgrade", async () => {
        const e = await owningApplyProbe(true, A, false)
        await assert.rejects(e.run, /different model identities/)
        e.finish()
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.contextAwareness.lastTokenCount, 950_000)
        assert.equal(appliedCount(e.state), 0)
        const next = message(e.state, A, "next-owner", 300, null)
        delete next.info.tokens
        next.parts.push(
            { id: "next-stage", type: "tool", callID: "next-stage-call", tool: "prune", state: { status: "completed", input: {}, output: "staged", time: { start: 301, end: 302 } } },
            { id: "next-execute", type: "tool", callID: "next-execute-call", tool: "execute-management", state: { status: "running", input: {}, time: { start: 303 } } },
        )
        e.transcript.push(next)
        stageOperation(e.state, { tool: "prune", callIDs: ["old-call"], plannedDelta: 10_000, origins: new Map(),
            authoredKey: { messageOrdinal: 3, messageCreatedAt: 300, messageId: "next-owner", partIndex: 0, partId: "next-stage", callId: "next-stage-call" } })
        await e.run("next-owner", "next-execute-call")
        assert.ok(isApplied(e.state, "old-call"), "compatibility resumes after genuine usage and restaging")
    })

    it("no-ID compatibility uses the actual owner even after a different auxiliary alias", async () => {
        const e = await owningApplyProbe(false, A, false, B)
        await e.run()
        assert.ok(isApplied(e.state, "old-call"))
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    })

    for (const defect of ["session", "provider", "alias", "missing-owner", "conflict"] as const) {
        it(`owned execute refuses ${defect} without installing an application`, async () => {
            const e = await owningApplyProbe(true, A, true)
            if (defect === "session") e.owner.info.sessionID = "another-session"
            if (defect === "provider") e.owner.info.providerID = "another-provider"
            if (defect === "alias") e.owner.info.modelID = "another-alias"
            if (defect === "missing-owner") e.transcript.pop()
            if (defect === "conflict") await e.request("owner", B)
            await assert.rejects(() => e.run(), /different model identities/)
            assert.equal(appliedCount(e.state), 0)
            assert.equal(e.state.contextAwareness.postManagementBaseline, null)
            assert.equal(e.state.stats.totalManageTokens, 0)
        })
    }

    it("rechecks owning evidence after waiting for the mutation lane", { timeout: 5_000 }, async () => {
        const e = await owningApplyProbe(true, A, true)
        let release!: () => void
        let entered!: () => void
        const held = new Promise<void>((resolve) => { release = resolve })
        const ready = new Promise<void>((resolve) => { entered = resolve })
        const blocker = runExclusive(e.state.sessionId!, async () => { entered(); await held })
        await ready
        let fetched!: () => void
        const fetchedPromise = new Promise<void>((resolve) => { fetched = resolve })
        e.client.session.messages = async () => { fetched(); return { data: e.transcript } }
        const attempt = e.run()
        const refused = assert.rejects(attempt, /different model identities/)
        try {
            await fetchedPromise
            // Let execute complete its post-fetch check and join the held lane, then change proof.
            await new Promise<void>((resolve) => setImmediate(resolve))
            await e.request("owner", B)
        } finally {
            release()
        }
        await blocker
        await refused
        assert.equal(appliedCount(e.state), 0)
        assert.equal(e.state.stagedOps.length, 1)
        assert.equal(e.state.contextAwareness.postManagementBaseline, null)
    })

    it("unbound in-flight sweep declines, while completed-reading old-host sweep works", async () => {
        const e = await owningApplyProbe(false, A, false)
        await e.sweep()
        assert.equal(appliedCount(e.state), 0)
        e.finish()
        await e.sweep()
        assert.ok(isApplied(e.state, "old-call"))
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    })

    it("bound in-flight sweep refuses unknown currency but permits exact same-API currency", async () => {
        const cold = await owningApplyProbe(false, A, true)
        await cold.sweep()
        assert.equal(appliedCount(cold.state), 0)
        const equal = await owningApplyProbe(true, A, true, B)
        await equal.sweep()
        assert.ok(isApplied(equal.state, "old-call"))
        const held = equal.state.contextAwareness.lastTokenCount
        equal.finish()
        assert.equal(equal.state.contextAwareness.lastTokenCount, held)
    })

    it("a newer admitted user request is not authorized by the older assistant observation", async () => {
        const e = await owningApplyProbe(true, A, true)
        e.transcript.push({ info: { id: "u-next", sessionID: e.state.sessionId, role: "user", time: { created: 300 },
            model: { providerID: A.providerId, modelID: A.modelId }, agent: "test-agent" },
            parts: [{ id: "next-user", type: "text", text: "continue" }] })
        await e.sweep()
        assert.equal(appliedCount(e.state), 0)
    })
})

describe("CP053 forward hook-to-reading evidence", () => {
    it("observes an explicit ID without changing request limits or ordinary accounting", async () => {
        const e = setup()
        e.state.modelLimitsFor = B
        await e.request("a1")
        assert.equal(e.state.ordinaryCounterEpoch, null)
        assert.equal(e.state.acceptedReadingBinding, null)
        assert.deepEqual(e.state.modelLimitsFor, B)
        assert.equal(e.state.ordinaryRequestObservations.size, 1)
        e.accept([message(e.state)])
        assert.deepEqual(e.state.ordinaryReadingIdentity, A)
    })
    it("old-host and auxiliary no-ID shapes stay unresolved and allocate no history", async () => {
        const e = setup()
        await e.request(undefined)
        e.state.modelLimitsFor = A
        e.accept([message(e.state)])
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.ordinaryRequestObservations.size, 0)
        await e.params({ sessionID: "not-enrolled", assistantMessageID: "x", model: { providerID: "anthropic", id: A.modelId, api: { id: A.apiModelId } } })
        assert.equal(e.sessions.size, 1)
        e.sessions.clear() // disabled sessions, too, have no enrolled map entry
        await e.request("x")
        assert.equal(e.sessions.size, 0)
    })
    it("tolerates a token-only reading without inventing any reusable binding", () => {
        const e = setup()
        e.accept([{ info: { role: "assistant", tokens: { input: 99, output: 1 } }, parts: [] }])
        assert.equal(e.state.contextAwareness.lastTokenCount, 100)
        assert.equal(e.state.acceptedReadingBinding, null)
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    })
    it("rejects invalid ID and model metadata, including missing API ID", async () => {
        const e = setup()
        for (const input of [
            { assistantMessageID: "", model: { providerID: "anthropic", id: A.modelId, api: { id: A.apiModelId } } },
            { assistantMessageID: "a1", model: { providerID: "anthropic", id: A.modelId } },
            { assistantMessageID: "a1", model: { providerID: "", id: A.modelId, api: { id: A.apiModelId } } },
        ]) await e.params({ sessionID: e.state.sessionId!, ...input })
        assert.equal(e.state.ordinaryRequestObservations.size, 0)
    })
    it("retries idempotently, copies immutable metadata, and preserves exactness on metadata loss", async () => {
        const e = await bound()
        const before = snapshotPersistedSessionState(e.state)
        await e.request("a1")
        await e.params({ sessionID: e.state.sessionId!, assistantMessageID: "a1", model: { providerID: "anthropic", id: A.modelId } })
        e.state.modelLimitsFor = { ...A, apiModelId: null }
        e.accept([e.reading])
        assert.deepEqual(meta(snapshotPersistedSessionState(e.state)).acceptedReadingBinding, meta(before).acceptedReadingBinding)
        assert.ok(Object.isFrozen(e.state.ordinaryRequestObservations.get("a1")))
    })
    it("conflict invalidates exactness before and after acceptance, including after restart", async () => {
        for (const acceptFirst of [true, false]) {
            const e = setup()
            await e.request("a1")
            const reading = message(e.state)
            if (acceptFirst) e.accept([reading])
            await e.request("a1", { ...A, apiModelId: B.apiModelId })
            e.accept([reading])
            assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
            assert.equal(e.state.acceptedReadingBinding?.conflicted, true)
            assert.equal(await saveSessionState(e.state, logger, [reading]), true)
            const restored = createSessionState()
            restored.sessionId = e.state.sessionId
            await restoreFromPersistence(restored, restored.sessionId!, logger, [reading])
            const params = createReadingProvenanceHandler(new Map([[restored.sessionId!, restored]]))
            await params({ sessionID: restored.sessionId!, assistantMessageID: "a1", model: { providerID: "anthropic", id: A.modelId, api: { id: A.apiModelId } } })
            const observed = observeReadingCurrency(restored, [reading], selectProviderReading([reading])!)!
            assert.equal(observed.identity.apiModelId, null)
            assert.equal(observed.binding?.conflicted, true)
        }
    })
    it("does not bind an untokenized response; tools-only completed responses need no text.complete", async () => {
        const e = setup()
        await e.request("a1")
        const m = message(e.state)
        m.parts.unshift({ type: "tool", id: "toolpart", callID: "c1", tool: "read", state: { status: "completed", input: {}, output: "body" } })
        m.info.tokens.output = 0
        m.info.tokens.reasoning = 0
        e.accept([m])
        assert.equal(e.state.acceptedReadingBinding, null)
        assert.equal(e.state.ordinaryCounterEpoch, null, "preparation is not dispatch or usage acknowledgement")
        m.info.tokens.reasoning = 17
        e.accept([m])
        assert.equal(meta(snapshotPersistedSessionState(e.state)).acceptedReadingBinding?.identity.apiModelId, A.apiModelId)
    })
    it("updates and persists the binding for a new reading in the same exact epoch", async () => {
        const e = await bound()
        const epoch = e.state.ordinaryCounterEpoch
        const alias = { ...A, modelId: "other-alias" }
        await e.request("a2", alias)
        e.state.persistPending = false
        const next = message(e.state, alias, "a2", 200)
        e.accept([e.reading, next])
        assert.equal(e.state.ordinaryCounterEpoch, epoch)
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "a2")
        assert.equal(e.state.persistPending, true)
        assert.equal(await saveSessionState(e.state, logger, [e.reading, next]), true)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger, [e.reading, next])
        assert.equal(restored.acceptedReadingBinding?.reading.messageId, "a2")
    })
    it("tracks the actual retry step-finish while cost remains outside context-token authority", async () => {
        const e = await bound()
        const epoch = e.state.ordinaryCounterEpoch
        await e.request("a1")
        const retry = message(e.state, A, "a1", 100, "retry-finish")
        retry.info.cost = 999_999
        retry.info.tokens.input = 49_900
        e.state.persistPending = false
        e.accept([retry])
        assert.equal(e.state.ordinaryRequestObservations.size, 1)
        assert.equal(e.state.ordinaryCounterEpoch, epoch)
        assert.equal(e.state.acceptedReadingBinding?.reading.stepFinishPartId, "retry-finish")
        assert.equal(e.state.contextAwareness.lastTokenCount, 50_000)
        assert.equal(e.state.persistPending, true)
    })
    it("requires SAME reading for alias-to-API refinement; reverse knowledge is a transition", async () => {
        const e = setup()
        const first = message(e.state)
        e.accept([first])
        await e.request("a1")
        const refinement = observeReadingCurrency(e.state, [first], selectProviderReading([first])!)!
        assert.equal(refinement.relation, "refinement")
        const next = message(e.state, A, "a2", 200)
        await e.request("a2")
        const different = observeReadingCurrency(e.state, [first, next], selectProviderReading([first, next])!)!
        assert.equal(different.relation, "transition")
        e.accept([first])
        const unbound = message(e.state, A, "a3", 300)
        const lost = observeReadingCurrency(e.state, [unbound], selectProviderReading([unbound])!)!
        assert.equal(lost.identity.apiModelId, null)
        assert.equal(lost.relation, "transition")
    })
    it("bounds transient observations; evicted historical readings are unresolved", async () => {
        const e = setup()
        for (let i = 0; i <= MAX_ORDINARY_REQUEST_OBSERVATIONS; i++) await e.request(`m${i}`)
        assert.equal(e.state.ordinaryRequestObservations.size, MAX_ORDINARY_REQUEST_OBSERVATIONS)
        assert.equal(e.state.ordinaryRequestObservations.has("m0"), false)
        const m = message(e.state, A, "m0")
        e.accept([m])
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    })
})

async function restartBaselineProbe(options: {
    resume?: boolean
    enabled?: boolean
    changeSnapshot?: (snapshot: any) => void
    /**
     * The API model the provider catalog maps A's configured name to. CP-ctx-068 R1's inferred
     * arm continues the saved currency on a resumed, unrecorded first reading only when this
     * equals the saved API model. `null` withholds it, so R1 cannot hold and the resumed process
     * takes the CP-053 legacy-admission route these restart tests were written to pin.
     */
    catalogApiModelId?: string | null
} = {}) {
    const e = setup()
    const cfg = {
        ...config,
        snapshots: "off",
        contextAwareness: {
            ...config.contextAwareness,
            enabled: options.enabled ?? true,
            promotion: { enabled: true },
            overflowProtection: {
                enabled: true, safetyMargin: 2_000, operationalRoom: 4_000,
                maxWithheldOutputs: 16, reRunSafeTools: ["read"], excludedTools: [],
            },
        },
    }
    const entries: { message: string; details?: any }[] = []
    const capture = (message: string, details?: any) => { entries.push({ message, details }) }
    const log = { ...logger, debug: capture, info: capture, warn: capture, error: capture }
    const catalogApi = options.catalogApiModelId === undefined ? A.apiModelId : options.catalogApiModelId
    const client: any = { config: { providers: async () => ({ data: {
        providers: [{ id: A.providerId, models: { [A.modelId]: {
            id: A.modelId, providerID: A.providerId, ...(catalogApi === null ? {} : { api: { id: catalogApi } }),
            limit: { context: 2_000_000, output: 32_000 },
        } } }], default: { [A.providerId]: A.modelId },
    } }) } }
    const handler = createChatMessageTransformHandler(client, e.sessions, log, cfg)
    const old = message(e.state)
    old.info.tokens.input = 899_900
    old.parts.unshift({ id: "retained-part", type: "tool", callID: "retained-control", tool: "read",
        state: { status: "completed", input: {}, output: "fixture body", time: { start: 1, end: 2 } } })
    const user: any = { info: { id: "u0", sessionID: e.state.sessionId, role: "user",
        time: { created: 1 }, agent: "test-agent", model: { providerID: A.providerId, modelID: A.modelId } },
        parts: [{ id: "u0-part", type: "text", text: "continue" }] }
    const transcript = [user, old]
    const run = async () => {
        await handler({}, { messages: structuredClone(transcript) })
        assert.equal(e.state.modelContextLimit, 2_000_000, "actual transform hydrated the mock catalog limits")
    }
    await e.request("a1")
    await run()
    assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "a1", "real enrolled transform accepted A")
    assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, A.apiModelId)
    assert.equal(e.state.contextAwareness.lastTokenCount, 900_000)
    establishHistoricalV1(e.state)
    const epoch = e.state.ordinaryCounterEpoch
    const owner = message(e.state, A, "b1", 200, null)
    delete owner.info.tokens
    transcript.push(owner)
    await e.request("b1")
    assert.equal(owningRequestMatchesReading(e.state, "b1", owner), true)
    // Exercise the actual armer with a controlled post-management estimate. B has no usage yet;
    // the accepted source remains A, independently of the baseline's B anchor.
    armPostManagementBaseline(e.state, transcript, 400_000, 20)
    seedCurrentOutputRepresentation(e.state, { callId: "retained-control" })
    e.state.stats = { counterEpoch: epoch!, manageTokenCounter: 44, totalManageTokens: 88 }
    e.state.accumulationAnchor = 100_000
    e.state.accumulationCounter = 149_999
    // This ordered save drains the first transform's queued write before any snapshot variant.
    assert.equal(await saveSessionState(e.state, log, transcript), true)
    const persisted = await loadSessionState(e.state.sessionId!, log, transcript)
    assert.ok(persisted)
    assert.ok(persisted.outputRepresentationAuthority === "journal")
    assert.equal(meta(persisted).acceptedReadingBinding?.reading.messageId, "a1")
    assert.equal(meta(persisted).contextAwareness?.postManagementBaseline?.anchorMessageId, "b1")
    if (options.changeSnapshot) {
        options.changeSnapshot(persisted)
        assert.equal(await savePersistedSessionState(e.state.sessionId!, persisted, log, { raw: transcript }), true)
    }
    if (options.resume !== false) {
        const sid = e.state.sessionId!
        Object.assign(e.state, createSessionState())
        e.state.sessionId = sid
        await restoreFromPersistence(e.state, sid, log, transcript)
        assert.equal(e.state.agentName, "test-agent", "restore retained actual enrollment metadata")
        assert.equal(e.state.ordinaryReadingIdentity, null, "actual restart precondition, not a warm-state substitute")
        assert.equal(e.state.ordinaryRequestObservations.size, 0)
    }
    const finish = () => {
        owner.info.tokens = { input: 899_900, output: 100, reasoning: 23, cache: { read: 0, write: 0 } }
        owner.parts.push({ type: "step-finish", id: "b1-finish" })
    }
    return { ...e, cfg, entries, log, transcript, old, owner, epoch, persisted, run, finish }
}

describe("CP053 legacy baseline admission across actual restart", () => {
    it("in-process B usage holds the A-valued baseline anchored on B", async () => {
        const e = await restartBaselineProbe({ resume: false })
        e.finish()
        await e.run()
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "b1")
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, A.apiModelId)
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
        assert.equal(e.state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.ok(e.entries.some((entry) => entry.message === "Post-management baseline" && entry.details.held))
    })

    it("snapshot A plus baseline B still HOLDs when B becomes the selected unbound reading", async () => {
        // CP-ctx-068 R1 withheld (no catalog API): pins the CP-053 route R1 leaves in force.
        const e = await restartBaselineProbe({ catalogApiModelId: null })
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "a1")
        assert.equal(e.state.contextAwareness.postManagementBaseline?.baselineCount, 400_000)
        e.finish()
        await e.run()
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
        assert.equal(e.state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.equal(e.state.contextAwareness.postManagementBaseline?.anchorMessageId, "b1")
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "b1")
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null, "HOLD admission never labels B with A's API")
        assert.notEqual(e.state.ordinaryCounterEpoch, e.epoch)
        assert.equal(e.state.accumulationCounter, 0)
        assert.equal(e.state.accumulationAnchor, undefined)
        assert.equal(e.state.accumulationAnchorNeedsReset, true)
        assert.equal(e.state.assessmentCheckpointActive, false)
        assert.equal(e.state.contextAwareness.managementPhaseActive, false)
        assert.deepEqual(e.state.stats, { counterEpoch: e.epoch, manageTokenCounter: 44, totalManageTokens: 88 })
        assert.ok(isApplied(e.state, "retained-control"))
    })

    it("a still-untokenized B keeps the corroborated A reading and HOLD after restart", async () => {
        const e = await restartBaselineProbe()
        await e.run()
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "a1")
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, A.apiModelId)
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
        assert.equal(e.state.contextAwareness.postManagementBaseline?.anchorMessageId, "b1")
    })

    it("a different current request freezes decisions without relabelling B or undoing held-baseline sanitation", async () => {
        const e = await restartBaselineProbe()
        e.finish()
        await createSystemPromptHandler(e.sessions, e.log, e.cfg, hostSessionClient(e.transcript))({
            sessionID: e.state.sessionId!,
            model: { providerID: B.providerId, id: B.modelId, api: { id: B.apiModelId },
                limit: { context: 2_000_000, output: 32_000 } },
        }, { system: ["You are a test agent."] })
        e.transcript.push({ info: { id: "u-next", sessionID: e.state.sessionId, role: "user",
            time: { created: 250 }, agent: "test-agent", model: { providerID: B.providerId, modelID: B.modelId } },
            parts: [{ id: "u-next-part", type: "text", text: "continue" }] })
        const growth = estimatePostAnchorGrowth(e.state, e.transcript,
            e.state.contextAwareness.postManagementBaseline!, new Set())
        e.state.accumulationCounter = 149_999
        await e.run()
        assert.equal(e.state.modelLimitsFor?.apiModelId, B.apiModelId, "the different request was actually observed")
        assert.equal(e.state.ordinaryReadingIdentity?.modelId, A.modelId)
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000 + growth)
        assert.equal(e.state.accumulationCounter, 0)
        assert.equal(e.state.accumulationAnchor, undefined)
        assert.equal(e.state.accumulationAnchorNeedsReset, true)
        assert.equal(e.state.assessmentCheckpointActive, false)
        assert.deepEqual(e.state.stats, { counterEpoch: e.epoch, manageTokenCounter: 44, totalManageTokens: 88 })
        assert.ok(e.entries.some((entry) => entry.message === "Ordinary counter epoch observed" && entry.details.requestMismatch))
    })

    for (const [id, created, expected] of [
        ["z-earlier", 150, 400_000],
        ["a-same-millisecond", 200, 400_000],
        ["z-same-millisecond", 200, 900_000],
        ["a-later", 201, 900_000],
    ] as const) {
        it(`restart admission follows the shared freshness classifier for ${id}`, async () => {
            // CP-ctx-068 R1 withheld (no catalog API): pins the CP-053 route R1 leaves in force.
            const e = await restartBaselineProbe({ catalogApiModelId: null })
            const selected = message(e.state, A, id, created)
            selected.info.tokens.input = 899_900
            e.transcript.splice(2, 0, selected) // B remains untokenized; select this actual reading.
            await e.run()
            assert.equal(e.state.acceptedReadingBinding?.reading.messageId, id)
            assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
            assert.equal(e.state.contextAwareness.lastTokenCount, expected)
            assert.equal(e.state.contextAwareness.postManagementBaseline !== null, expected === 400_000)
        })
    }

    for (const count of [250_000, 650_000]) {
        it(`a genuine C reading releases the resumed HOLD to ${count} without a directional bound`, async () => {
            // CP-ctx-068 R1 withheld (no catalog API): pins the CP-053 route R1 leaves in force.
            const e = await restartBaselineProbe({ catalogApiModelId: null })
            e.finish()
            await e.run()
            assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
            const afterHold = e.entries.length
            const next = message(e.state, A, "c1", 300)
            next.info.tokens.input = count - 100
            e.transcript.push(next)
            await e.run()
            assert.equal(e.state.contextAwareness.lastTokenCount, count)
            assert.equal(e.state.contextAwareness.lastTokenCountProvenance, "measured")
            assert.equal(e.state.contextAwareness.postManagementBaseline, null)
            assert.equal(e.state.accumulationAnchor, count)
            assert.equal(e.state.accumulationAnchorNeedsReset, false)
            assert.equal(parseOrdinaryCounterEpoch(e.state.ordinaryCounterEpoch)?.structureRevision, GUARDED_STRUCTURE_REVISION)
            // A genuine reading adopts v3, so sync retires the old HOLD at its currency gate,
            // before the same-epoch baseline discriminator emits an ordinary "released" event.
            assert.ok(e.entries.slice(afterHold).some((entry) => entry.message === "Ordinary counter epoch observed" && entry.details.relation === "transition"))
        })
    }

    for (const change of ["api", "provider", "alias", "session", "conflict"] as const) {
        it(`${change} contradiction cannot reuse the restored legacy baseline`, async () => {
            const e = await restartBaselineProbe()
            e.finish()
            if (change === "api") await e.request("b1", { ...A, apiModelId: B.apiModelId })
            if (change === "provider") {
                e.owner.info.providerID = "another-provider"
                await e.request("b1", { ...A, providerId: "another-provider" })
            }
            if (change === "alias") e.owner.info.modelID = "another-alias"
            if (change === "session") e.owner.info.sessionID = "another-session"
            if (change === "conflict") {
                await e.request("b1")
                await e.request("b1", { ...A, apiModelId: B.apiModelId })
            }
            await e.run()
            assert.equal(e.state.contextAwareness.lastTokenCount, 900_000)
            assert.equal(e.state.contextAwareness.lastTokenCountProvenance, "measured")
            assert.equal(e.state.contextAwareness.postManagementBaseline, null)
            assert.equal(e.state.accumulationCounter, 0)
            assert.equal(e.state.accumulationAnchor, 900_000)
            assert.equal(e.state.stats.totalManageTokens, 88)
        })
    }

    it("new exact B evidence cannot turn a saved unresolved A into equivalent currency", async () => {
        const e = await restartBaselineProbe({ changeSnapshot(raw) {
            meta(raw).acceptedReadingBinding.identity.apiModelId = null
            meta(raw).ordinaryCounterEpoch = buildOrdinaryCounterEpoch({ ...A, apiModelId: null }, LEGACY_BODY_COUNTER, LEGACY_STRUCTURE_REVISION)
        } })
        assert.ok(e.state.contextAwareness.postManagementBaseline)
        e.finish()
        await e.request("b1")
        await e.run()
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, A.apiModelId)
        assert.equal(e.state.contextAwareness.lastTokenCount, 900_000)
        assert.equal(e.state.contextAwareness.postManagementBaseline, null)
    })

    it("available exact B evidence equal to A admits HOLD even across two aliases", async () => {
        const e = await restartBaselineProbe()
        e.finish()
        const alias = { ...A, modelId: "second-alias" }
        e.owner.info.modelID = alias.modelId
        await e.request("b1", alias)
        await e.run()
        assert.equal(e.state.ordinaryCounterEpoch, e.epoch)
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "b1")
        assert.equal(e.state.ordinaryReadingIdentity?.modelId, alias.modelId)
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
    })

    it("a saved unresolved source remains only alias-scoped, including recorded loss of exactness", async () => {
        const e = await restartBaselineProbe({ changeSnapshot(raw) {
            meta(raw).acceptedReadingBinding.identity.apiModelId = null
            meta(raw).acceptedReadingBinding.conflicted = true
            meta(raw).ordinaryCounterEpoch = buildOrdinaryCounterEpoch({ ...A, apiModelId: null }, LEGACY_BODY_COUNTER, LEGACY_STRUCTURE_REVISION)
        } })
        e.finish()
        await e.run()
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.ordinaryCounterEpoch, meta(e.persisted).ordinaryCounterEpoch)
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
        assert.equal(e.state.accumulationAnchor, undefined)
    })

    for (const change of ["malformed-binding", "body", "algorithm", "asset", "structure", "bridge"] as const) {
        it(`${change} evidence cannot seed the restored baseline`, async () => {
            const e = await restartBaselineProbe({ changeSnapshot(raw) {
                if (change === "malformed-binding") meta(raw).acceptedReadingBinding.reading.timeCreated = -1
                else {
                    const parts = JSON.parse(meta(raw).ordinaryCounterEpoch.slice("ordinary-delta:v1:".length))
                    const index = { body: 2, algorithm: 3, asset: 4, structure: 5, bridge: 6 }[change]
                    parts[index] = "other-arithmetic"
                    meta(raw).ordinaryCounterEpoch = "ordinary-delta:v1:" + JSON.stringify(parts)
                }
            } })
            assert.equal(e.state.contextAwareness.postManagementBaseline, null)
            assert.equal(e.state.contextAwareness.lastTokenCount, null)
            e.finish()
            await e.run()
            assert.equal(e.state.contextAwareness.lastTokenCount, 900_000)
            assert.equal(e.state.contextAwareness.postManagementBaseline, null)
            assert.equal(e.state.stats.totalManageTokens, 88)
            assert.ok(isApplied(e.state, "retained-control"))
        })
    }

    for (const change of ["absent-anchor", "absent-source", "changed-source-part"] as const) {
        it(`${change} cannot corroborate the restored HOLD`, async () => {
            // CP-ctx-068 R1 withheld (no catalog API): pins the CP-053 route R1 leaves in force.
            const e = await restartBaselineProbe({ catalogApiModelId: null })
            e.finish()
            if (change === "absent-anchor") e.transcript.pop()
            if (change === "absent-source") e.transcript.splice(1, 1)
            if (change === "changed-source-part") e.old.parts.push({ type: "step-finish", id: "different-a-finish" })
            await e.run()
            assert.equal(e.state.contextAwareness.lastTokenCount, 900_000)
            assert.equal(e.state.contextAwareness.postManagementBaseline, null)
        })
    }

    for (const bareEpoch of [false, true]) {
        it(`pre-binding legacy ${bareEpoch ? "bare-epoch" : "no-epoch"} migration remains usable`, async () => {
            const e = await restartBaselineProbe({ changeSnapshot(raw) {
                delete meta(raw).acceptedReadingBinding
                if (!bareEpoch) delete meta(raw).ordinaryCounterEpoch
            } })
            assert.equal(e.state.acceptedReadingBinding, null)
            assert.ok(e.state.contextAwareness.postManagementBaseline)
            e.finish()
            await e.run()
            assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
            assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
            assert.equal(e.state.accumulationAnchor, undefined)
            assert.equal(e.state.accumulationAnchorNeedsReset, true)
        })
    }

    it("an unresolved B binding persists with HOLD but grants no exact owning-request application", async () => {
        // CP-ctx-068 R1 withheld (no catalog API): pins the CP-053 route R1 leaves in force.
        const e = await restartBaselineProbe({ catalogApiModelId: null })
        e.finish()
        await e.run()
        assert.equal(await saveSessionState(e.state, e.log, e.transcript), true)
        const saved = await loadSessionState(e.state.sessionId!, e.log, e.transcript)
        assert.equal(meta(saved)?.acceptedReadingBinding?.reading.messageId, "b1")
        assert.equal(meta(saved)?.acceptedReadingBinding?.identity.apiModelId, null)
        assert.equal(meta(saved)?.ordinaryCounterEpoch, e.state.ordinaryCounterEpoch)
        assert.equal(meta(saved)?.contextAwareness?.postManagementBaseline?.baselineCount, 400_000)
        await e.request("c1")
        const nextOwner = message(e.state, A, "c1", 300, null)
        delete nextOwner.info.tokens
        assert.equal(owningRequestMatchesReading(e.state, "c1", nextOwner), false)
        assert.equal(e.state.contextAwareness.lastTokenCount, 400_000)
        assert.equal(e.state.stats.totalManageTokens, 88)
    })

    it("awareness-disabled restart preserves eligible baseline metadata and sanitation, not ordinary HOLD accounting", async () => {
        // CP-ctx-068 R1 withheld (no catalog API): pins the CP-053 route R1 leaves in force.
        const e = await restartBaselineProbe({ enabled: false, catalogApiModelId: null })
        e.finish()
        await e.run()
        assert.equal(e.state.acceptedReadingBinding?.reading.messageId, "b1")
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.contextAwareness.postManagementBaseline?.baselineCount, 400_000)
        assert.equal(e.state.contextAwareness.lastTokenCount, 900_000, "incumbent overflow-only path uses the raw reading")
        assert.equal(e.state.contextAwareness.lastTokenCountProvenance, "measured")
        assert.equal(e.state.contextAwareness.overflowReasoningCarry, 23)
        assert.equal(e.state.accumulationCounter, 0)
        assert.equal(e.state.accumulationAnchor, undefined)
        assert.equal(e.state.accumulationAnchorNeedsReset, true)
        assert.equal(e.state.contextAwareness.managementPhaseActive, false)
        assert.equal(e.state.assessmentCheckpointActive, false)
        assert.equal(e.state.stats.totalManageTokens, 88)
    })

    it("awareness-disabled restart still retires a known different API baseline", async () => {
        const e = await restartBaselineProbe({ enabled: false })
        e.finish()
        await e.request("b1", { ...A, apiModelId: B.apiModelId })
        await e.run()
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, B.apiModelId)
        assert.equal(e.state.contextAwareness.postManagementBaseline, null)
        assert.equal(e.state.contextAwareness.lastTokenCount, 900_000)
        assert.equal(e.state.accumulationCounter, 0)
        assert.equal(e.state.accumulationAnchor, undefined)
        assert.equal(e.state.accumulationAnchorNeedsReset, true)
        assert.equal(e.state.contextAwareness.managementPhaseActive, false)
        assert.equal(e.state.assessmentCheckpointActive, false)
    })
})

describe("CP053 accepted binding persistence and corroboration", () => {
    for (const [kind, id] of [
        ["missing", undefined],
        ["empty", ""],
        ["blank", " "],
        ["oversized", "p".repeat(513)],
    ] as const) {
        it(`a new last step-finish with ${kind} ID never borrows the prior valid part`, async () => {
            const e = await bound()
            e.state.ordinaryRequestObservations.clear()
            const changed = structuredClone(e.reading)
            changed.parts.push({ type: "step-finish", ...(id === undefined ? {} : { id }) })

            assert.equal(bindingMatchesMessage(e.state.acceptedReadingBinding!, changed), false)
            const selected = selectProviderReading([changed])!
            const currency = observeReadingCurrency(e.state, [changed], selected)!
            assert.equal(currency.identity.apiModelId, null)
            assert.deepEqual(currency.binding?.reading, { messageId: "a1", timeCreated: 100 })
            const outcome = computeReconciliation({
                state: e.state,
                config,
                policy: e.state.enrolledContextAwareness!,
                messages: [changed],
                compressionOmittedMessageIds: new Set<string>(),
                isNewTurn: false,
                selectedReading: selected,
                ordinaryCurrency: currency,
            })
            assert.ok(outcome.readingUsable)
            assert.equal(outcome.transition.providerReading?.identity.stepFinishPartId, "")
            assert.deepEqual(outcome.transition.providerReading?.semanticRequestCutoff, {
                messageId: "a1",
                partId: "",
            })
        })
    }

    it("a valid new last step-finish moves both binding and provider identity to that actual part", async () => {
        const e = await bound()
        const changed = structuredClone(e.reading)
        changed.parts.push({ type: "step-finish", id: "p2-finish" })
        changed.info.tokens.input = 89_900
        assert.equal(bindingMatchesMessage(e.state.acceptedReadingBinding!, changed), false)
        await e.request("a1")
        e.accept([changed])
        assert.equal(e.state.acceptedReadingBinding?.reading.stepFinishPartId, "p2-finish")
        assert.equal(e.state.overflowBoundEffects?.reading?.stepFinishPartId, "p2-finish")
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, A.apiModelId)
        assert.equal(e.state.contextAwareness.lastTokenCount, 90_000)
    })

    it("an unidentified last step-finish without time cannot reuse an older part as corroboration", async () => {
        const e = await bound()
        e.state.ordinaryRequestObservations.clear()
        const changed = structuredClone(e.reading)
        changed.parts.push({ type: "step-finish" })
        delete changed.info.time
        const currency = observeReadingCurrency(e.state, [changed], selectProviderReading([changed])!)!
        assert.equal(currency.binding, null)
        assert.equal(currency.identity.apiModelId, null)
    })

    it("roundtrips binding with epoch/managed state, independent of the newer untokenized baseline anchor", async () => {
        const e = await bound(true)
        seedCurrentOutputRepresentation(e.state, { callId: "managed-control" })
        e.state.stats.totalManageTokens = 123
        e.state.accumulationAnchor = 12_000
        // CP-ctx-068 R2 saves the EFFECTIVE anchor (lastTokenCount - accumulationCounter), so the
        // fixture's counter is made coherent with its 80K count: 80K - 68K = the 12K pinned below.
        e.state.accumulationCounter = 68_000
        e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
            baselineUsagePct: 4, anchorMessageId: "tool-owner", anchorCreatedAt: 200, overflowReasoningCarry: 17 }
        assert.equal(await saveSessionState(e.state, logger, [e.reading]), true)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger, [e.reading])
        assert.equal(restored.ordinaryReadingIdentity, null)
        assert.equal(restored.modelLimitsFor, null)
        assert.equal(restored.ordinaryRequestObservations.size, 0)
        const same = observeReadingCurrency(restored, [e.reading], selectProviderReading([e.reading])!)!
        assert.equal(same.identity.apiModelId, A.apiModelId)
        assert.equal(same.relation, "same")
        assert.equal(restored.accumulationAnchor, 12_000)
        assert.equal(isApplied(restored, "managed-control"), true)
        assert.equal(restored.stats.totalManageTokens, 123)
        const different = message(restored, A, "unbound-new", 300)
        const unbound = observeReadingCurrency(restored, [different], selectProviderReading([different])!)!
        assert.equal(unbound.identity.apiModelId, null)
        assert.equal(unbound.preserveLegacyBaseline, false)
    })
    for (const field of ["session", "message", "part", "time", "provider", "alias"] as const) {
        it(`rejects ${field} mismatch against saved accepted binding`, async () => {
            const e = await bound()
            e.state.ordinaryRequestObservations.clear()
            const m = structuredClone(e.reading)
            if (field === "session") m.info.sessionID = "other"
            if (field === "message") m.info.id = "other"
            if (field === "part") m.parts[0].id = "other"
            if (field === "time") m.info.time.created++
            if (field === "provider") m.info.providerID = "other"
            if (field === "alias") m.info.modelID = "other"
            const observed = observeReadingCurrency(e.state, [m], selectProviderReading([m])!)!
            assert.equal(observed.identity.apiModelId, null)
            if (field === "session") assert.equal(observed.binding, null)
        })
    }
    it("uses actual optional part evidence, never invents an ID or reuses uncorroborated readings", async () => {
        const e = setup()
        await e.request("a1")
        const noPart = message(e.state, A, "a1", 100, null)
        e.accept([noPart])
        assert.equal(e.state.acceptedReadingBinding?.identity.apiModelId, A.apiModelId)
        assert.equal("stepFinishPartId" in e.state.acceptedReadingBinding!.reading, false)
        assert.equal(await saveSessionState(e.state, logger, [noPart]), true)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger, [noPart])
        assert.equal(observeReadingCurrency(restored, [noPart], selectProviderReading([noPart])!)!.identity.apiModelId, A.apiModelId)
        e.state.ordinaryRequestObservations.clear()
        assert.equal(observeReadingCurrency(e.state, [noPart], selectProviderReading([noPart])!)!.identity.apiModelId, A.apiModelId)
        const uncorroborated = message(e.state, A, "a2", 0, null)
        await e.request("a2")
        e.accept([uncorroborated])
        assert.equal(e.state.acceptedReadingBinding, null)
        const bad = { sessionId: e.state.sessionId, reading: { messageId: "a2", timeCreated: 0 }, identity: A }
        assert.equal(validateAcceptedReadingBinding(bad, buildOrdinaryCounterEpoch(A)), null)
    })
    for (const variant of ["bare", "bad-binding", "wrong-epoch", "old-modern"] as const) {
        it(`${variant} sidecar keeps representations/stats, not invented numeric continuity`, async () => {
            const e = await bound(true)
            seedCurrentOutputRepresentation(e.state, { callId: "retained" })
            e.state.stats.totalManageTokens = 99
            e.state.accumulationAnchor = 100
            e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
                baselineUsagePct: 4, anchorMessageId: "a1", anchorCreatedAt: 100, overflowReasoningCarry: 17 }
            const raw: any = snapshotPersistedSessionState(e.state)
            if (variant === "bare" || variant === "old-modern") delete meta(raw).acceptedReadingBinding
            if (variant === "bad-binding") meta(raw).acceptedReadingBinding.reading.timeCreated = -1
            if (variant === "wrong-epoch") meta(raw).ordinaryCounterEpoch = buildOrdinaryCounterEpoch(B, LEGACY_BODY_COUNTER, LEGACY_STRUCTURE_REVISION)
            if (variant === "old-modern") meta(raw).ordinaryCounterEpoch = meta(raw).ordinaryCounterEpoch.replace("legacy-claude2", "modern-profile")
            assert.equal(await savePersistedSessionState(e.state.sessionId!, raw, logger, { raw: [e.reading] }), true)
            const restored = createSessionState()
            restored.sessionId = e.state.sessionId
            await restoreFromPersistence(restored, restored.sessionId!, logger, [e.reading])
            assert.equal(restored.acceptedReadingBinding, null)
            assert.equal(restored.ordinaryCounterEpoch, null)
            assert.equal(restored.accumulationAnchor, undefined)
            assert.equal(restored.accumulationAnchorNeedsReset, true)
            assert.equal(isApplied(restored, "retained"), true)
            assert.equal(restored.stats.totalManageTokens, 99)
            if (variant !== "bare") assert.equal(restored.contextAwareness.postManagementBaseline, null)
        })
    }
    it("a valid binding with old arithmetic cannot seed a baseline or accumulation before transition", async () => {
        const e = await bound()
        e.state.accumulationAnchor = 100
        e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
            baselineUsagePct: 4, anchorMessageId: "a1", anchorCreatedAt: 100, overflowReasoningCarry: 17 }
        const raw = snapshotPersistedSessionState(e.state)
        assert.ok(raw.outputRepresentationAuthority === "journal")
        meta(raw).ordinaryCounterEpoch = meta(raw).ordinaryCounterEpoch!.replace("legacy-claude2", "old-modern-profile")
        await savePersistedSessionState(e.state.sessionId!, raw, logger, { raw: [e.reading] })
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger, [e.reading])
        assert.ok(restored.acceptedReadingBinding)
        assert.equal(restored.contextAwareness.postManagementBaseline, null)
        assert.equal(restored.contextAwareness.lastTokenCount, null)
        assert.equal(restored.accumulationAnchor, undefined)
        assert.equal(observeReadingCurrency(restored, [e.reading], selectProviderReading([e.reading])!)!.relation, "unestablished")
    })
})

describe("CP053 actual-map fork and lifecycle", () => {
    for (const withBinding of [true, false]) for (const completeMap of [true, false]) {
        it(`${withBinding ? "bound" : "unbound"} ${completeMap ? "full" : "partial"} fork never substitutes the baseline map`, async () => {
            const e = await bound()
            seedCurrentOutputRepresentation(e.state, { callId: "retained" })
            e.state.accumulationAnchor = 12_000
            e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
                baselineUsagePct: 4, anchorMessageId: "tool-owner", anchorCreatedAt: 200, overflowReasoningCarry: 17 }
            const raw: any = snapshotPersistedSessionState(e.state)
            if (!withBinding) delete meta(raw).acceptedReadingBinding
            const target = structuredClone(e.reading)
            target.info.sessionID = "child"
            target.info.id = "child-a1"
            target.parts[0].id = "child-finish"
            const sourceOwner = message(e.state, A, "tool-owner", 200, null)
            delete sourceOwner.info.tokens
            sourceOwner.parts.push({ id: "retained-part", type: "tool", callID: "retained", tool: "read",
                state: { status: "completed", input: {}, output: "retained body", time: { start: 201, end: 202 } } })
            const targetOwner = structuredClone(sourceOwner)
            targetOwner.info.sessionID = "child"
            targetOwner.info.id = "child-owner"
            targetOwner.parts[0].id = "child-retained-part"
            const sourceTranscript = [e.reading, sourceOwner]
            const input: SessionForkInfo = { sourceSessionID: e.state.sessionId!, targetSessionID: "child",
                messageIDMap: { a1: "child-a1", "tool-owner": "child-owner" }, partIDMap: completeMap ? { "a1-finish": "child-finish" } : {},
                copiedCallIDs: ["retained"] }
            const mapped = remapCurrentForkedState(raw, sourceTranscript, input, [target, targetOwner])
            assert.equal(Boolean(meta(mapped).acceptedReadingBinding), withBinding && completeMap)
            assert.equal("retained" in mapped.graph.outputs.revisions, true)
            // REGRESSION GUARD, not a discriminator, and labelled so it is not mistaken for one:
            // the absence is OVER-DETERMINED. `fork.ts` and `persistence.ts` hold zero references
            // to `ordinaryCounterpart`, so nothing in the fork path could copy it even if the
            // mapper below were wrong. This pins the property against a future writer that adds
            // one; it does not demonstrate that the current mapper excludes the field.
            assert.equal(
                "ordinaryCounterpart" in mapped.session,
                false,
                "the process-only counterpart never crosses a fork",
            )
            assert.equal(meta(mapped).accumulationAnchor, undefined, "fork keeps its existing fresh accumulation policy")
            if (meta(mapped).acceptedReadingBinding) {
                assert.equal(meta(mapped).acceptedReadingBinding.sessionId, "child")
                assert.equal(meta(mapped).acceptedReadingBinding.reading.stepFinishPartId, "child-finish")
                assert.equal(meta(mapped).contextAwareness?.postManagementBaseline?.anchorMessageId, "child-owner")
            }
            if (withBinding && !completeMap) assert.equal(meta(mapped).contextAwareness?.postManagementBaseline, undefined)
            const wrong = structuredClone(target)
            wrong.info.modelID = "wrong"
            assert.equal(meta(remapCurrentForkedState(raw, sourceTranscript, input, [wrong, targetOwner])).acceptedReadingBinding, undefined)
            assert.equal(meta(remapCurrentForkedState(raw, sourceTranscript, {
                ...input, messageIDMap: { "tool-owner": "child-owner" }, partIDMap: {},
            }, [targetOwner])).acceptedReadingBinding, undefined)
        })
    }
    it("compaction clears observations but retains accepted count identity; whole reset clears both", async () => {
        const e = await bound()
        const accepted = e.state.acceptedReadingBinding
        resetOnCompaction(e.state)
        assert.equal(e.state.ordinaryRequestObservations.size, 0)
        assert.deepEqual(e.state.acceptedReadingBinding, accepted)
        resetSessionState(e.state)
        assert.equal(e.state.acceptedReadingBinding, null)
        assert.equal(e.state.ordinaryCounterEpoch, null)
    })
    it("session disposal releases the map and late params cannot recreate it", async () => {
        const e = await bound()
        await createSessionDeletedHandler(e.sessions, logger)({ event: { type: "session.deleted", properties: { info: { id: e.state.sessionId! } } } })
        assert.equal(e.sessions.size, 0)
        assert.equal(e.state.ordinaryRequestObservations.size, 0)
        await e.request("late")
        assert.equal(e.sessions.size, 0)
        assert.equal(e.state.ordinaryRequestObservations.size, 0)
    })
})
