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
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { harness, id, row, model, request, usage, type ServicesFixture } from "./host-v2-services-fixture"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { createIcmV2State, decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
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

/** Same service/reader composition as host-v2-fork-unit-fixture, with a fresh owner per load. */
async function nativeForkOwner(core: ReturnType<typeof createFake>, h: ServicesFixture) {
    let owner!: ReturnType<typeof createIcmV2Owner>
    const services = createIcmV2DriverServices({ context: core.domain, config: h.config, logger: h.logger,
        ordinaryCounters: h.ordinaryCounters, getSlot: (sid) => owner.sessions.get(sid), applied() {}, queueDropped() {} })
    owner = createIcmV2Owner({ context: core.domain }, { config: h.config, reader: services.reader,
        isSubagent: async () => false, enrollmentReady: () => true,
        hooks: { preRender: services.preRender, project: services.accounting.project,
            floor: services.floor.floor, prepared: services.accounting.prepared },
        invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped, log() {}, warn() {} })
    const registration = await owner.register()
    return { owner, close: async () => { await registration.dispose(); services.dispose() } }
}

describe("CP-ctx-068 R3 — native fork policy and record retention (T13, T13b, T13c)", () => {
    // PORT_M: CP074 §2.13/R46/R50 separates policy reset from record lifetime.
    // T13's old journalCount===0 becomes retained-but-unshown pre-boundary records;
    // T13b keeps the post-summary product. T13c's v1 no-witness spurious reset is
    // replaced by R50's exact immediate-parent horizon, even without an entry/reading.
    // User1100 clears ONLY the child's capacity/reset-notice evidence independently.
    // Source rows/usage and the re-armed K8 latches below are fixture preconditions,
    // not a real model, compaction runner, command or management-application claim.
    //
    // CP-ocp-097 Part 2: native compaction is off under an accepted owner and Core emits no `compaction`, handover or
    // return event. The boundaries below are therefore REAL handovers kept by their returns (owner, K-8 and records
    // stay), and the "processed" step explicitly invokes the retained reconciliation component. It is not a
    // callback promised at return; P2 W1 separately covers ordinary preRender detection. Both effects are asserted:
    // a handover FREEZES the managed window as copies, so a pre-boundary summary survives as plain copied text instead
    // of disappearing from presentation; and the owner's reader is scoped at the latest marked boundary (B-2), so
    // records created before it are out of the owner's scope. Retention of the records themselves is unchanged.
    const cases = [
        { name: "T13 unprocessed compaction resets policy, not retained records", processed: false, post: false, prefix: false, empty: false },
        { name: "T13b processed full fork retains its post-summary product", processed: true, post: true, prefix: false, empty: false },
        { name: "T13b prefix drops the bound reading; immediate-parent horizon retains the product", processed: true, post: true, prefix: true, empty: false },
        { name: "T13c processed prefix with no records/late reading needs no spurious reset", processed: true, post: false, prefix: true, empty: true },
    ] as const
    for (const c of cases) it(c.name, async () => {
        const h = await harness()
        try {
            await h.prepare()
            const write = async (records: Parameters<typeof h.core.domain.commit>[1]["records"], seed?: ReturnType<typeof createIcmV2State>) => {
                const view = await h.core.domain.view(SESSION, { presented: false })
                const result = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" },
                    records, ...(seed ? { state: encodeIcmV2State(seed) } : {}) })
                assert.equal(result.ok, true, JSON.stringify(result))
            }
            const unit = (name: string, anchor: ReturnType<typeof id>, seq: number, blockId: number) => [
                { id: `${name}_summary`, kind: "carrier" as const, anchor, text: `${name} synthesis`,
                    meta: { v: 2, kind: "legacy-compress", blockId } },
                { id: `${name}_omit`, kind: "omit" as const, intervals: [{ lo: seq, hi: seq }], unit: `${name}_summary`,
                    meta: { v: 2, kind: "floor" } },
            ]
            await write(c.empty ? [] : unit("old", id("body"), 2, 1),
                { ...createIcmV2State(), writerSessionID: SESSION, activated: true })
            const first = await h.core.drive.handover({}, facts(0, SESSION))
            assert.ok(first)
            assert.equal(await h.core.drive.returned(), true)
            if (c.processed) {
                await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
                assert.equal(decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state).compactionProcessedSeq, first.boundary.seq,
                    "the explicitly invoked lifecycle component, not a manually assigned processed marker")
            }
            const postSeq = h.core.drive.snapshot().clock + 1
            h.core.drive.append(row(postSeq, "r3_post", "assistant", { content: [{ type: "text", text: "post-compaction work" }] }))
            if (c.post) await write(unit("post", id("r3_post"), postSeq, 2))
            const readingSeq = h.core.drive.snapshot().clock + 1
            h.core.drive.append(row(readingSeq, "r3_late_reading", "assistant", { content: [{ type: "text", text: "late findings" }], tokens: usage() }))
            await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("r3_late_reading"), attempt: 0,
                revision: (await h.core.domain.view(SESSION, { presented: false })).revision, boundary: model, request: request([]) })
            let laterBoundary = -1
            if (c.prefix) {
                // The parent's LATER boundary, which the prefix fork excludes but whose marker its K-8 copy carries.
                const second = await h.core.drive.handover({}, facts(0, SESSION))
                assert.ok(second)
                assert.equal(await h.core.drive.returned(), true)
                await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
                laterBoundary = second.boundary.seq
            }
            const processed = decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state)
            await write([], { ...processed, checkpointEpoch: 2, initManagementUsedThisEpoch: true,
                capacityManagementOccurred: true, resetNoticeShown: true, resetCount: 3, accumulationAnchor: 4321 })
            const parent = structuredClone(await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
            const sessionID = `ses_r3_${c.name.split(" ")[0]}_${c.prefix}_${c.empty}` as typeof SESSION
            const fork = h.core.drive.fork({ sessionID, eventID: `evt_${sessionID}`,
                through: c.prefix ? (c.empty ? first.boundary.seq : postSeq) : readingSeq })
            const copied = structuredClone(fork.snapshot)
            assert.equal(decodeIcmV2State(copied.state).compactionProcessedSeq,
                c.prefix ? laterBoundary : c.processed ? first.boundary.seq : null)
            for (const delivered of [true, false]) {
                const core = createFake([], { sessionID, snapshot: structuredClone(copied) })
                const child = await nativeForkOwner(core, h)
                try {
                    assert.equal(child.owner.sessions.size, 0, "each path starts entry-free, with fresh services")
                    if (delivered) await core.drive.lifecycle(fork.event)
                    else await core.drive.preRender(facts((await core.domain.view(sessionID, { presented: false })).revision, sessionID))
                    const entry = child.owner.sessions.get(sessionID)!
                    assert.ok(entry, "the actual lifecycle/cold load must publish the child")
                    assert.equal(core.drive.status().status, "active")
                    assert.equal(entry.ownerState.compactionProcessedSeq, first.boundary.seq, "R50 normalizes against the child's actual horizon")
                    assert.equal(entry.ownerState.initManagementUsedThisEpoch, c.processed, "only an owed compaction resets this latch")
                    assert.equal(entry.ownerState.accumulationAnchor, c.processed ? 4321 : null)
                    assert.equal(entry.ownerState.capacityManagementOccurred, false, "User1100: no parent reset authority")
                    assert.equal(entry.ownerState.resetNoticeShown, false)
                    assert.equal(entry.ownerState.checkpointEpoch, 2)
                    assert.equal(entry.ownerState.resetCount, 3, "diagnostic, not authority")
                    const view = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
                    assert.deepEqual(view.records.map((r) => r.id).sort(), c.empty ? [] : c.post
                        ? ["old_omit", "old_summary", "post_omit", "post_summary"] : ["old_omit", "old_summary"],
                        "R46 resets no Core presentation record")
                    // Core-level presentation first (independent of the owner's reader). The handover froze the managed
                    // window as copies, so the old unit's summary survives as ordinary copied text: it is shown once,
                    // not hidden. The post-boundary unit still presents its own product.
                    const shown = JSON.stringify(await core.domain.bodies(sessionID, undefined, { presented: true, boundary: model }))
                    assert.equal(shown.includes("old synthesis"), !c.empty, "frozen as plain copied text, not an active block")
                    assert.equal(shown.includes("post synthesis"), c.post)
                    assert.equal((await core.domain.readings(sessionID, {})).some((r) => r.seq === readingSeq), !c.prefix,
                        "the prefix truly drops the latest prepared reading")
                    const revision = view.revision
                    await core.drive.lifecycle({ type: "reconcile", sessionID })
                    assert.equal((await core.domain.view(sessionID, { presented: false })).revision, revision, "no repeated reset write")
                    // B-2-dependent: the owner's reader is scoped at the child's latest marked boundary (the first
                    // handover). The old unit was created before it, so it is out of the reader's scope; only the
                    // post-boundary unit is a block. Unscoped (the base), this read refuses on the repeated call IDs.
                    const policy = await readPolicyView(core.domain, sessionID, entry, h.config, h.logger)
                    assert.equal(policy.basis.history.graph.records.length, c.post ? 1 : 0,
                        "records created before the marked boundary are outside the owner's scope")
                    assert.equal(policy.snapshot.view.activeBlocks.size, c.post ? 1 : 0,
                        "only the post-boundary unit is an active block")
                    assert.equal(JSON.stringify(policy.messages).includes("post synthesis"), c.post)
                } finally { await child.close() }
            }
            assert.deepEqual(await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }), parent,
                "fork, lifecycle, cold reconstruction and child writes leave the parent untouched")
        } finally { await h.close() }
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
