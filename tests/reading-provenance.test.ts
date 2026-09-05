import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createSessionState, resetSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { bindingMatchesMessage, createReadingProvenanceHandler, MAX_ORDINARY_REQUEST_OBSERVATIONS, observeReadingCurrency, validateAcceptedReadingBinding } from "../lib/state/reading-provenance.js"
import { createSystemPromptHandler, updateContextUsage } from "../lib/hooks.js"
import { computeReconciliation, selectProviderReading } from "../lib/messages/sync.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { saveSessionState, snapshotPersistedSessionState, savePersistedSessionState } from "../lib/state/persistence.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { createSessionDeletedHandler } from "../lib/session-delete.js"
import { remapForkedState } from "../lib/fork.js"
import type { SessionForkInfo } from "../lib/fork.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { runExclusive } from "../lib/state/mutation-lane.js"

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
    overflowProtection: { enabled: false }, reset: { enabled: false },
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
async function bound() {
    const env = setup()
    await env.request("a1")
    const reading = message(env.state)
    env.accept([reading])
    assert.equal(env.state.acceptedReadingBinding?.identity.apiModelId, A.apiModelId)
    return { ...env, reading }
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
        assert.ok(raw.compressionOmissionAuthority === "journal")
        delete raw.acceptedReadingBinding
        delete raw.ordinaryCounterEpoch
        await savePersistedSessionState(sid, raw, logger)
        Object.assign(e.state, createSessionState())
        e.state.sessionId = sid
        await restoreFromPersistence(e.state, sid, logger)
        assert.equal(e.state.ordinaryCounterEpoch, null)
        e.state.modelContextLimit = 1_000_000
        e.state.resolvedMode = "optimize"
        e.accept([old])
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    }
    const system = createSystemPromptHandler(e.sessions, logger, config)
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
    const sweep = () => handleSweepCommand({ client, state: e.state, config, logger,
        sessionId: e.state.sessionId!, messages: transcript, args: ["all"], workingDirectory: "" })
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
            const applied = e.state.manage.toolIds.has("old-call")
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
        assert.ok(e.state.manage.toolIds.has("old-call"))
        assert.ok(Object.keys(e.state.manage.revisions).length > 0, "actual bound apply, not a degraded substitute")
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
        assert.ok(e.state.manage.toolIds.has("old-call"))
    })

    it("late auxiliary metadata cannot deny the equal owned request", async () => {
        const e = await owningApplyProbe(true, A, true, B)
        await e.run()
        assert.ok(e.state.manage.toolIds.has("old-call"))
    })

    it("late auxiliary metadata cannot authorize a different owned request", async () => {
        const e = await owningApplyProbe(true, { ...A, apiModelId: B.apiModelId }, true, A)
        await assert.rejects(e.run, /different model identities/)
        assert.equal(e.state.manage.toolIds.size, 0)
        assert.equal(e.state.contextAwareness.postManagementBaseline, null)
    })

    it("a no-ID new response cannot erase an exact baseline through knowledge downgrade", async () => {
        const e = await owningApplyProbe(true, A, false)
        await assert.rejects(e.run, /different model identities/)
        e.finish()
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
        assert.equal(e.state.contextAwareness.lastTokenCount, 950_000)
        assert.equal(e.state.manage.toolIds.size, 0)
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
        assert.ok(e.state.manage.toolIds.has("old-call"), "compatibility resumes after genuine usage and restaging")
    })

    it("no-ID compatibility uses the actual owner even after a different auxiliary alias", async () => {
        const e = await owningApplyProbe(false, A, false, B)
        await e.run()
        assert.ok(e.state.manage.toolIds.has("old-call"))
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
            assert.equal(e.state.manage.toolIds.size, 0)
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
        assert.equal(e.state.manage.toolIds.size, 0)
        assert.equal(e.state.stagedOps.length, 1)
        assert.equal(e.state.contextAwareness.postManagementBaseline, null)
    })

    it("unbound in-flight sweep declines, while completed-reading old-host sweep works", async () => {
        const e = await owningApplyProbe(false, A, false)
        await e.sweep()
        assert.equal(e.state.manage.toolIds.size, 0)
        e.finish()
        await e.sweep()
        assert.ok(e.state.manage.toolIds.has("old-call"))
        assert.equal(e.state.ordinaryReadingIdentity?.apiModelId, null)
    })

    it("bound in-flight sweep refuses unknown currency but permits exact same-API currency", async () => {
        const cold = await owningApplyProbe(false, A, true)
        await cold.sweep()
        assert.equal(cold.state.manage.toolIds.size, 0)
        const equal = await owningApplyProbe(true, A, true, B)
        await equal.sweep()
        assert.ok(equal.state.manage.toolIds.has("old-call"))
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
        assert.equal(e.state.manage.toolIds.size, 0)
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
        assert.deepEqual(snapshotPersistedSessionState(e.state).acceptedReadingBinding, before.acceptedReadingBinding)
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
            assert.equal(await saveSessionState(e.state, logger), true)
            const restored = createSessionState()
            restored.sessionId = e.state.sessionId
            await restoreFromPersistence(restored, restored.sessionId!, logger)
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
        assert.equal(snapshotPersistedSessionState(e.state).acceptedReadingBinding?.identity.apiModelId, A.apiModelId)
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
        assert.equal(await saveSessionState(e.state, logger), true)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger)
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
        const e = await bound()
        e.state.manage.toolIds.add("managed-control")
        e.state.stats.totalManageTokens = 123
        e.state.accumulationAnchor = 12_000
        e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
            baselineUsagePct: 4, anchorMessageId: "tool-owner", anchorCreatedAt: 200, overflowReasoningCarry: 17 }
        assert.equal(await saveSessionState(e.state, logger), true)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger)
        assert.equal(restored.ordinaryReadingIdentity, null)
        assert.equal(restored.modelLimitsFor, null)
        assert.equal(restored.ordinaryRequestObservations.size, 0)
        const same = observeReadingCurrency(restored, [e.reading], selectProviderReading([e.reading])!)!
        assert.equal(same.identity.apiModelId, A.apiModelId)
        assert.equal(same.relation, "same")
        assert.equal(restored.accumulationAnchor, 12_000)
        assert.equal(restored.manage.toolIds.has("managed-control"), true)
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
        assert.equal(await saveSessionState(e.state, logger), true)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger)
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
            const e = await bound()
            e.state.manage.toolIds.add("retained")
            e.state.stats.totalManageTokens = 99
            e.state.accumulationAnchor = 100
            e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
                baselineUsagePct: 4, anchorMessageId: "a1", anchorCreatedAt: 100, overflowReasoningCarry: 17 }
            const raw: any = snapshotPersistedSessionState(e.state)
            if (variant === "bare" || variant === "old-modern") delete raw.acceptedReadingBinding
            if (variant === "bad-binding") raw.acceptedReadingBinding.reading.timeCreated = -1
            if (variant === "wrong-epoch") raw.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(B)
            if (variant === "old-modern") raw.ordinaryCounterEpoch = raw.ordinaryCounterEpoch.replace("legacy-claude2", "modern-profile")
            assert.equal(await savePersistedSessionState(e.state.sessionId!, raw, logger), true)
            const restored = createSessionState()
            restored.sessionId = e.state.sessionId
            await restoreFromPersistence(restored, restored.sessionId!, logger)
            assert.equal(restored.acceptedReadingBinding, null)
            assert.equal(restored.ordinaryCounterEpoch, null)
            assert.equal(restored.accumulationAnchor, undefined)
            assert.equal(restored.accumulationAnchorNeedsReset, true)
            assert.equal(restored.manage.toolIds.has("retained"), true)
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
        assert.ok(raw.compressionOmissionAuthority === "journal")
        raw.ordinaryCounterEpoch = raw.ordinaryCounterEpoch!.replace("legacy-claude2", "old-modern-profile")
        await savePersistedSessionState(e.state.sessionId!, raw, logger)
        const restored = createSessionState()
        restored.sessionId = e.state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, logger)
        assert.ok(restored.acceptedReadingBinding)
        assert.equal(restored.contextAwareness.postManagementBaseline, null)
        assert.equal(restored.contextAwareness.lastTokenCount, null)
        assert.equal(restored.accumulationAnchor, undefined)
        assert.equal(observeReadingCurrency(restored, [e.reading], selectProviderReading([e.reading])!)!.relation, "transition")
    })
})

describe("CP053 actual-map fork and lifecycle", () => {
    for (const withBinding of [true, false]) for (const completeMap of [true, false]) {
        it(`${withBinding ? "bound" : "unbound"} ${completeMap ? "full" : "partial"} fork never substitutes the baseline map`, async () => {
            const e = await bound()
            e.state.manage.toolIds.add("retained")
            e.state.accumulationAnchor = 12_000
            e.state.contextAwareness.postManagementBaseline = { active: true, baselineCount: 40_000,
                baselineUsagePct: 4, anchorMessageId: "tool-owner", anchorCreatedAt: 200, overflowReasoningCarry: 17 }
            const raw: any = snapshotPersistedSessionState(e.state)
            if (!withBinding) delete raw.acceptedReadingBinding
            const target = structuredClone(e.reading)
            target.info.sessionID = "child"
            target.info.id = "child-a1"
            target.parts[0].id = "child-finish"
            const targetOwner = message(e.state, A, "child-owner", 200, null)
            targetOwner.info.sessionID = "child"
            delete targetOwner.info.tokens
            const input: SessionForkInfo = { sourceSessionID: e.state.sessionId!, targetSessionID: "child",
                messageIDMap: { a1: "child-a1", "tool-owner": "child-owner" }, partIDMap: completeMap ? { "a1-finish": "child-finish" } : {},
                copiedCallIDs: ["retained"] }
            const mapped = remapForkedState(raw, input, [target, targetOwner])
            assert.equal(Boolean(mapped.acceptedReadingBinding), withBinding && completeMap)
            assert.equal(mapped.manage.toolIds.includes("retained"), true)
            assert.equal(mapped.accumulationAnchor, undefined, "fork keeps its existing fresh accumulation policy")
            if (mapped.acceptedReadingBinding) {
                assert.equal(mapped.acceptedReadingBinding.sessionId, "child")
                assert.equal(mapped.acceptedReadingBinding.reading.stepFinishPartId, "child-finish")
                assert.equal(mapped.contextAwareness?.postManagementBaseline?.anchorMessageId, "child-owner")
            }
            if (withBinding && !completeMap) assert.equal(mapped.contextAwareness?.postManagementBaseline, undefined)
            const wrong = structuredClone(target)
            wrong.info.modelID = "wrong"
            assert.equal(remapForkedState(raw, input, [wrong]).acceptedReadingBinding, undefined)
            assert.equal(remapForkedState(raw, { ...input, messageIDMap: {} }, [target]).acceptedReadingBinding, undefined)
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
