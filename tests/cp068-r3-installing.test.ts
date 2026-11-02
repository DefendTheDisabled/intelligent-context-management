/**
 * CP-ctx-068 R3 — installing callers, sweep and fork (§6 T13–T14c).
 *
 * Restores go into FRESH states with empty in-process stores; the live-state cases are named.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { checkSession, createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { getSessionFilePath, saveSessionState } from "../lib/state/persistence.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { createChatMessageEnrollmentHandler } from "../lib/enrollment.js"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../lib/hooks.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { establishExactAcceptedReading } from "./ordinary-epoch-fixture.js"
import { hostSessionClient } from "./host-session-fixture.js"
import {
    A, T, addRevision, assistantMessage, compactedTranscript, config, liveState, makeLogger, newSessionId,
    observe, revisionCount, timedPruneRevision, userMessage,
} from "./cp068-fixture.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

const RESET = "Detected compaction - reset stale state"
const resets = (logger: any): number => logger.events.filter((e: any) => e.message === RESET).length
const IN_PROGRESS = "Nothing swept: a compaction is in progress; run /icm sweep again when it finishes."

function fullConfig(): any {
    const c: any = deepCloneConfig(defaultConfig)
    c.manageNotification = "off"
    c.compactionAuto = false
    c.contextAwareness.disabledAgents = []
    return c
}

function promptClient(raw: () => WithParts[]) {
    const prompts: string[] = []
    const client: any = {
        prompts,
        session: {
            messages: async () => ({ data: raw() }),
            prompt: async (request: any) => { prompts.push(request?.body?.parts?.[0]?.text ?? "") },
            get: async () => ({ data: {} }),
        },
        tui: { showToast: async () => {} },
    }
    return client
}

function sweep(state: SessionState, logger: any, raw: WithParts[], args: string[] = []) {
    const client = promptClient(() => raw)
    return handleSweepCommand({ client, state, config, logger, sessionId: state.sessionId!, messages: raw, args,
        workingDirectory: "" }).then(() => client.prompts as string[])
}

async function restoreFresh(sid: string, logger: any, raw: WithParts[]) {
    const fresh = createSessionState()
    fresh.sessionId = sid
    assert.ok(await restoreFromPersistence(fresh, sid, logger, raw), "premise: a sidecar exists")
    assert.equal(fresh.persistedStateUnreadable, null)
    await checkSession(fresh, logger, raw)
    return fresh
}

/** OpenCode's fork copy (`session.ts:985-1020`): fresh IDs, remapped parentID and tail_start_id. */
function forkCopy(raw: readonly WithParts[], throughId?: string) {
    const end = throughId ? raw.findIndex((m) => m.info.id === throughId) + 1 : raw.length
    const copied = structuredClone(raw.slice(0, end)) as WithParts[]
    const messageIDMap: Record<string, string> = {}
    const partIDMap: Record<string, string> = {}
    for (const m of copied) messageIDMap[m.info.id] = `child-${m.info.id}`
    for (const m of copied) {
        m.info.id = messageIDMap[m.info.id]
        const info = m.info as any
        if (info.parentID && messageIDMap[info.parentID]) info.parentID = messageIDMap[info.parentID]
        for (const p of m.parts as any[]) {
            partIDMap[p.id] = `child-${p.id}`
            p.id = partIDMap[p.id]
            if (p.type === "compaction" && p.tail_start_id) p.tail_start_id = messageIDMap[p.tail_start_id]
        }
    }
    const copiedCallIDs = copied.flatMap((m) => m.parts.flatMap((p: any) => (p.type === "tool" ? [p.callID] : [])))
    return { childRaw: copied, messageIDMap, partIDMap, copiedCallIDs }
}

async function fork(source: SessionState, sourceRaw: WithParts[], logger: any, throughId?: string, live = true) {
    // R47 removed v1 custody. Defer only this unresolved legacy producer, not
    // the independent real sweep/restart/compaction kernel tests below. No fallback
    // runtime is loaded and these fork cases remain ordinary failing tests.
    const { createSessionForkedHandler } = await import("../lib/fork.js")
    const targetSessionID = `${source.sessionId}-child`
    const copy = forkCopy(sourceRaw, throughId)
    const sessions = new Map<string, SessionState>(live ? [[source.sessionId!, source]] : [])
    const client: any = { session: { messages: async ({ path }: any) => ({ data: path.id === targetSessionID ? copy.childRaw : sourceRaw }) } }
    await createSessionForkedHandler(client, sessions, logger)({ sourceSessionID: source.sessionId!, targetSessionID,
        messageIDMap: copy.messageIDMap, partIDMap: copy.partIDMap, copiedCallIDs: copy.copiedCallIDs })
    const before = resets(logger)
    const child = await restoreFresh(targetSessionID, logger, copy.childRaw)
    return { child, reset: resets(logger) > before }
}

describe("CP-ctx-068 R3 — fork (T13, T13b, T13c)", () => {
    it("T13 control: a fork of a live source that has not processed the compaction resets in the child", async () => {
        const sid = newSessionId("t13")
        const t = compactedTranscript(sid)
        const logger = makeLogger()
        const source = liveState(sid)
        establishExactAcceptedReading(source, t.a3, A)
        addRevision(source, "c-old", timedPruneRevision(t.a1, t.storage))
        const { child, reset } = await fork(source, t.storage, logger)
        assert.equal(reset, true)
        assert.equal(revisionCount(child), 0)
    })

    it("T13b: a full fork of a processed source keeps its post-summary entry", async () => {
        const sid = newSessionId("t13b")
        const t = compactedTranscript(sid)
        const logger = makeLogger()
        const source = liveState(sid)
        establishExactAcceptedReading(source, t.a3, A)
        source.lastCompaction = T
        addRevision(source, "c-new", timedPruneRevision(t.a3, t.storage))
        const { child, reset } = await fork(source, t.storage, logger)
        assert.equal(reset, false)
        assert.equal(revisionCount(child), 1)
    })

    it("T13b: a prefix fork that drops the bound reading still keeps the post-summary entry it carries", async () => {
        const sid = newSessionId("t13bp")
        const t = compactedTranscript(sid)
        const u4 = userMessage(sid, "u4", 300)
        const a4 = assistantMessage(sid, "a4", 310, { tokens: 35_000 })
        const storage = [...t.storage, u4, a4]
        const logger = makeLogger()
        const source = liveState(sid)
        establishExactAcceptedReading(source, a4, A)
        source.lastCompaction = T
        addRevision(source, "c-new", timedPruneRevision(t.a3, storage))
        const { child, reset } = await fork(source, storage, logger, "a3")
        assert.equal(child.acceptedReadingBinding, null, "premise: the prefix dropped the bound reading")
        assert.equal(reset, false)
        assert.equal(revisionCount(child), 1)
    })

    it("T13c (residual d): a prefix fork of a processed source with no entries resets; only latches change", async () => {
        const sid = newSessionId("t13c")
        const t = compactedTranscript(sid)
        const u4 = userMessage(sid, "u4", 300)
        const a4 = assistantMessage(sid, "a4", 310, { tokens: 35_000 })
        const storage = [...t.storage, u4, a4]
        const logger = makeLogger()
        const source = liveState(sid)
        establishExactAcceptedReading(source, a4, A)
        source.lastCompaction = T
        source.checkpointEpoch = 2
        source.initManagementUsedThisEpoch = true
        const { child, reset } = await fork(source, storage, logger, "a3")
        assert.equal(reset, true)
        assert.equal(child.initManagementUsedThisEpoch, false)
        assert.equal(revisionCount(child), 0)
    })
})

describe("CP-ctx-068 R3 — sweep processes a compaction first (T14)", () => {
    const cases = [
        { label: "with eligible outputs", bind: "a3", extra: "none", args: [] as string[], swept: true },
        { label: "with none", bind: "a2", extra: "pre-only", args: [] as string[], swept: false },
        { label: "refused", bind: "a3", extra: "user-after", args: ["5"], swept: false },
    ] as const
    for (const c of cases) {
        it(`T14 ${c.label}: the given state processes the compaction; a restore does not resurrect it`, async () => {
            const sid = newSessionId("t14")
            const t = compactedTranscript(sid, { post: c.extra !== "pre-only" })
            const raw = c.extra === "user-after" ? [...t.storage, userMessage(sid, "u4", 300)] : t.storage
            const logger = makeLogger()
            const state = liveState(sid)
            establishExactAcceptedReading(state, c.bind === "a3" ? t.a3 : t.a2, A)
            await observe(state, c.bind)
            addRevision(state, "c-old", timedPruneRevision(t.a1, t.storage))
            assert.equal(await saveSessionState(state, logger, raw), true, "premise: a pre-compaction sidecar")
            assert.equal(state.lastCompaction, 0, "premise: unprocessed")
            const prompts = await sweep(state, logger, raw, [...c.args])
            assert.equal(state.lastCompaction, T, "processed on the state sweep was given")
            assert.equal("c-old" in state.outputAuthority.outputs.revisions, false)
            assert.equal("c-new" in state.outputAuthority.outputs.revisions, c.swept, prompts.join(" | "))
            const fresh = await restoreFresh(sid, logger, raw)
            assert.equal("c-old" in fresh.outputAuthority.outputs.revisions, false, "no resurrection")
            assert.equal("c-new" in fresh.outputAuthority.outputs.revisions, c.swept, "the sweep's own marks survive")
        })
    }
})

describe("CP-ctx-068 R3 — installing callers process before install (T14b)", () => {
    /** Unprocessed sidecar: a no-time floor entry naming the retained tail; binding before the summary. */
    async function unprocessedSidecar(tag: string) {
        const sid = newSessionId(tag)
        const t = compactedTranscript(sid, { post: false })
        const bash = { id: "p-bash-call", type: "tool", callID: "bash-call", tool: "bash",
            state: { status: "running", input: {}, time: { start: 211 } } }
        const u3 = userMessage(sid, "u3", 200)
        const a3 = assistantMessage(sid, "a3", 210, { tools: [bash], tokens: null, finish: null, stepFinish: false })
        const raw = [...t.storage, u3, a3]
        const logger = makeLogger()
        const state = liveState(sid)
        establishExactAcceptedReading(state, t.a2, A)
        state.outputAuthority.legacyCompressedMessageIds = ["a2"]
        state.contextAwareness.activated = true
        state.checkpointEpoch = 4
        assert.equal(await saveSessionState(state, logger, raw), true)
        return { sid, raw, logger }
    }
    const model = { id: A.modelId, providerID: A.providerId, api: { id: A.apiModelId },
        limit: { context: 1_000_000, output: 32_000 } }

    it("T14b: system-hook recovery resets and saves before install; init-management then dates a clean state", async () => {
        const { sid, raw, logger } = await unprocessedSidecar("t14b")
        const sessions = new Map<string, SessionState>()
        const cfg = fullConfig()
        await createSystemPromptHandler(sessions, logger, cfg, hostSessionClient(raw))({ sessionID: sid, model } as any, { system: [] })
        const installed = sessions.get(sid)
        assert.ok(installed, "premise: system-hook recovery installed the session")
        assert.equal(installed.lastCompaction, T, "processed before install")
        assert.deepEqual(installed.outputAuthority.legacyCompressedMessageIds, [], "stale entry reset")
        const result = await handleInitManagement({ client: promptClient(() => raw), state: installed, config: cfg, logger,
            sessionId: sid, messages: raw, invoker: { kind: "tool-call", messageId: "a3", partId: "p-bash-call", callId: "bash-call" } })
        assert.equal(result.success, true, result.message)
        // Live restore into the active state, as mutation-lane recovery does.
        assert.ok(await restoreFromPersistence(installed, sid, logger, raw))
        const before = resets(logger)
        await checkSession(installed, logger, raw)
        assert.equal(resets(logger), before, "the invoker record votes post over a clean state")
        assert.deepEqual(installed.outputAuthority.legacyCompressedMessageIds, [])
        assert.equal(installed.initManagementUsedThisEpoch, true, "the command's latch is kept")
    })

    it("T14b control: enrollment processes the same sidecar before install and saves the reset", async () => {
        const { sid, raw, logger } = await unprocessedSidecar("t14be")
        const sessions = new Map<string, SessionState>()
        await createChatMessageEnrollmentHandler(hostSessionClient(raw), sessions, logger, fullConfig().contextAwareness, [])(
            { sessionID: sid, agent: "test-agent", model: { modelID: A.modelId } } as any,
            { message: { agent: "test-agent", model: { modelID: A.modelId } } } as any)
        const installed = sessions.get(sid)!
        assert.equal(installed.lastCompaction, T)
        assert.deepEqual(installed.outputAuthority.legacyCompressedMessageIds, [])
        const reread = createSessionState()
        reread.sessionId = sid
        assert.ok(await restoreFromPersistence(reread, sid, logger, raw))
        assert.deepEqual(reread.outputAuthority.legacyCompressedMessageIds, [], "the reset was saved")
    })

    it("T14b control: /icm temporary state processes the same sidecar before the command", async () => {
        const { sid, raw, logger } = await unprocessedSidecar("t14bc")
        const handler = createCommandExecuteHandler(promptClient(() => raw), new Map(), logger, fullConfig(), "")
        await assert.rejects(handler({ command: "icm", sessionID: sid, arguments: "context" }, { parts: [] }), /__ICM_CONTEXT_HANDLED__/)
        const reread = createSessionState()
        reread.sessionId = sid
        assert.ok(await restoreFromPersistence(reread, sid, logger, raw))
        assert.deepEqual(reread.outputAuthority.legacyCompressedMessageIds, [], "the reset was saved before the command")
    })

    it("T14b control: a restore that finds no sidecar writes none", async () => {
        const sid = newSessionId("t14bn")
        const t = compactedTranscript(sid)
        const logger = makeLogger()
        const sessions = new Map<string, SessionState>()
        await createChatMessageEnrollmentHandler(hostSessionClient(t.storage), sessions, logger, fullConfig().contextAwareness, [])(
            { sessionID: sid, agent: "test-agent", model: { modelID: A.modelId } } as any,
            { message: { agent: "test-agent", model: { modelID: A.modelId } } } as any)
        assert.ok(sessions.get(sid), "premise: enrolled")
        assert.equal(existsSync(getSessionFilePath(sid)), false)
    })
})

describe("CP-ctx-068 sweep refuses during an unfinished compaction (T14c)", () => {
    /** U stored, S stored but unfinished (step-start only), S's request observed naming A. */
    async function running(tag: string, s: { finish?: string | null; error?: unknown; observeS?: boolean; ignoredAfter?: boolean }) {
        const sid = newSessionId(tag)
        const t = compactedTranscript(sid, { post: false })
        const S = assistantMessage(sid, "S", 150, { summary: true, parentID: "U", tokens: null, stepFinish: false,
            finish: s.finish ?? null, ...(s.error !== undefined ? { error: s.error } : {}),
            tools: [{ id: "S-start", type: "step-start" }] })
        const raw: WithParts[] = [...t.storage.filter((m) => m.info.id !== "S"), S]
        if (s.ignoredAfter) {
            raw.push(userMessage(sid, "ign", 160, [{ id: "ign-text", type: "text", text: "Nothing swept", ignored: true }]))
        }
        const logger = makeLogger()
        const state = liveState(sid)
        establishExactAcceptedReading(state, t.a2, A)
        state.outputAuthority.legacyCompressedMessageIds = ["a2"]
        if (s.observeS !== false) await observe(state, "S")
        assert.equal(await saveSessionState(state, logger, raw), true)
        return { sid, raw, logger, state, S }
    }
    const savedFloor = async (sid: string, logger: any, raw: WithParts[]) => {
        const s = createSessionState()
        s.sessionId = sid
        assert.ok(await restoreFromPersistence(s, sid, logger, raw))
        return s
    }

    it("T14c: sweep refuses and saves nothing; after S finishes, a restart resets", async () => {
        const { sid, raw, logger, state, S } = await running("t14c", {})
        const prompts = await sweep(state, logger, raw, ["9"])
        assert.deepEqual(prompts, [IN_PROGRESS])
        assert.equal(revisionCount(state), 0)
        assert.equal(revisionCount(await savedFloor(sid, logger, raw)), 0, "nothing saved")
        ;(S.info as any).finish = "stop"
        const before = resets(logger)
        const fresh = await restoreFresh(sid, logger, raw)
        assert.equal(resets(logger), before + 1, "no post vote exists, so the restore resets")
        assert.deepEqual(fresh.outputAuthority.legacyCompressedMessageIds, [])
    })

    it("T14c control: an ignored line already after S is refused by the owner test", async () => {
        const { raw, logger, state } = await running("t14ci", { ignoredAfter: true })
        assert.deepEqual(await sweep(state, logger, raw, ["9"]), [IN_PROGRESS])
        assert.equal(revisionCount(state), 0)
    })

    it("T14c control: S failed (error) is no compaction - swept, no reset", async () => {
        const { sid, raw, logger, state } = await running("t14cf", { error: { name: "MessageAbortedError" } })
        const prompts = await sweep(state, logger, raw, ["9"])
        assert.notDeepEqual(prompts, [IN_PROGRESS])
        assert.ok(revisionCount(state) > 0, prompts.join(" | "))
        const fresh = await restoreFresh(sid, logger, raw)
        assert.ok(revisionCount(fresh) > 0)
    })

    it("T14c control: owner record missing - the existing refusal", async () => {
        const { raw, logger, state } = await running("t14cm", { observeS: false })
        const prompts = await sweep(state, logger, raw, ["9"])
        assert.match(prompts[0] ?? "", /no accepted provider reading/)
    })

    it("T14c control: S finished before the sweep - processed first, never refused as in progress", async () => {
        const { raw, logger, state } = await running("t14cd", { finish: "stop" })
        const prompts = await sweep(state, logger, raw, ["9"])
        assert.notDeepEqual(prompts, [IN_PROGRESS])
        assert.equal(state.lastCompaction, T)
        assert.deepEqual(state.outputAuthority.legacyCompressedMessageIds, [])
    })
})
