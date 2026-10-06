/**
 * CP-ctx-068 R1 - continue the same model across a restart (§6 T1-T7b, T15).
 *
 * The old process accepted a1 then a2 (counter 50K over anchor 100K) and saved; b1 completed
 * after that save, so the old process never accepted it. Every restore goes into a FRESH state
 * with empty in-process stores: no forward observations and no reading identity. Where a test
 * sets `modelLimitsFor`, it stands for the current request's model observation that catalog
 * hydration or the system hook writes before ordinary accounting runs.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { saveSessionState } from "../lib/state/persistence.js"
import { createSystemPromptHandler } from "../lib/hooks.js"
import { LEGACY_BODY_PROFILE_ID } from "../lib/state/ordinary-counter-epoch.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { hostSessionClient } from "./host-session-fixture.js"
import {
    A, B, accept, asEnrolled, assistantMessage, config, liveState, makeLogger, newSessionId, observe,
    promptClient, relationOf, revisionCount, runSweep, saveAndRestore, toolPart, userMessage,
} from "./cp068-fixture.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

type Kind = "modern" | "legacy"

/** The old process: accepts a1 (100K) then a2 (150K), saves; b1 (170K) completes afterwards. */
async function oldProcess(kind: Kind, options: {
    a2Record?: "agree" | "none" | "conflict"
    a2Created?: number
    hold?: boolean
    b1Model?: typeof A
    between?: boolean
} = {}) {
    const registry = kind === "modern" ? (await injectedModernRegistry()).registry : undefined
    const sid = newSessionId(`r1${kind}`)
    const logger = makeLogger()
    const state = liveState(sid, registry)
    const u1 = userMessage(sid, "u1", 10)
    const a1 = assistantMessage(sid, "a1", 100, { tokens: 100_000, tools: [toolPart("c-a1")] })
    const u2 = userMessage(sid, "u2", 150)
    const a2 = assistantMessage(sid, "a2", options.a2Created ?? 200, { tokens: 150_000 })
    await observe(state, "a1")
    accept(state, logger, [u1, a1])
    if ((options.a2Record ?? "agree") !== "none") await observe(state, "a2")
    if (options.a2Record === "conflict") await observe(state, "a2", { ...A, apiModelId: B.apiModelId })
    const saved = [u1, a1, u2, a2]
    accept(state, logger, saved)
    assert.equal(state.acceptedReadingBinding?.reading.messageId, "a2", "premise: a2 accepted and bound")
    const body = epochBodyDescriptor(state.ordinaryCounterEpoch)
    assert.ok(body, "premise: the accepted BODY is countable")
    assert.equal(body.profileId === LEGACY_BODY_PROFILE_ID, kind === "legacy",
        `premise: ${kind} BODY`)
    if ((options.a2Record ?? "agree") === "agree") {
        assert.equal(state.accumulationCounter, 50_000, "premise: 50K accumulated over anchor 100K")
    }
    if (options.hold) armPostManagementBaseline(state, saved, 120_000, 12)
    const epoch = state.ordinaryCounterEpoch
    const u3 = userMessage(sid, "u3", 250)
    const x1 = assistantMessage(sid, "x1", 260, { tokens: 160_000, model: B })
    const b1 = assistantMessage(sid, "b1", 300, { tokens: 170_000, model: options.b1Model ?? A,
        tools: [toolPart("c-b1")] })
    const resumed = [...saved, u3, ...(options.between ? [x1] : []), b1]
    return { registry, sid, logger, state, saved, resumed, epoch, u1, a1, a2, b1 }
}

/** The resumed process: restore into a fresh state, re-enrol, observe the current request model. */
async function resume(old: Awaited<ReturnType<typeof oldProcess>>, limits: SessionState["modelLimitsFor"] = { ...A },
    restoreRaw = old.resumed) {
    const fresh = asEnrolled(await saveAndRestore(old.state, old.logger, old.saved, restoreRaw))
    assert.equal(fresh.ordinaryReadingIdentity, null, "premise: nothing accepted in this process")
    assert.equal(fresh.ordinaryRequestObservations.size, 0, "premise: no forward observations")
    fresh.modelLimitsFor = limits
    return fresh
}

describe("CP-ctx-068 R1 - inferred arm (T1, T2-T6)", () => {
    for (const kind of ["modern", "legacy"] as const) {
        it(`T1/T6 (${kind}): the first resumed reading is "same", and so is the second`, async () => {
            const old = await oldProcess(kind)
            const fresh = await resume(old)
            const first = relationOf(fresh, old.resumed)
            assert.equal(first?.relation, "same")
            assert.equal(first?.identity.apiModelId, A.apiModelId, "the inferred arm takes the saved API model")
            accept(fresh, old.logger, old.resumed)
            assert.equal(fresh.ordinaryCounterEpoch, old.epoch, "the restored epoch continues")
            if (kind === "legacy") {
                assert.equal(fresh.accumulationCounter, 70_000, "count rebuilt from the saved anchor (170K - 100K)")
            }
            const u4 = userMessage(old.sid, "u4", 350)
            const c1 = assistantMessage(old.sid, "c1", 400, { tokens: 180_000 })
            await observe(fresh, "c1")
            const raw = [...old.resumed, u4, c1]
            assert.equal(relationOf(fresh, raw)?.relation, "same", "second reading: staged operations stay valid")
            accept(fresh, old.logger, raw)
            if (kind === "legacy") assert.equal(fresh.accumulationCounter, 80_000)
        })
    }

    const unestablished = async (fresh: SessionState, old: Awaited<ReturnType<typeof oldProcess>>, label: string) => {
        assert.equal(relationOf(fresh, old.resumed)?.relation, "unestablished", label)
        accept(fresh, old.logger, old.resumed)
        assert.equal(fresh.accumulationCounter, 0, `${label}: counter 0`)
    }

    it("T2 control: the current observation maps the name to a different API model", async () => {
        const old = await oldProcess("modern")
        await unestablished(await resume(old, { ...A, apiModelId: B.apiModelId }), old, "T2")
    })

    it("T3 control: no current observation; and a same-name observation with no API model", async () => {
        const old = await oldProcess("modern")
        await unestablished(await resume(old, null), old, "T3 null")
        const again = await oldProcess("modern")
        await unestablished(await resume(again, { ...A, apiModelId: null }), again, "T3 null API")
    })

    it("T4 control: a conflicted saved binding, or one with no API model, in both arms", async () => {
        for (const a2Record of ["conflict", "none"] as const) {
            const old = await oldProcess("legacy", { a2Record })
            assert.equal(old.state.acceptedReadingBinding?.identity.apiModelId, null, `premise (${a2Record})`)
            await unestablished(await resume(old), old, `T4 inferred ${a2Record}`)
            const observed = await oldProcess("legacy", { a2Record })
            const fresh = await resume(observed)
            await observe(fresh, "b1")
            await unestablished(fresh, observed, `T4 observed ${a2Record}`)
        }
    })

    it("T5 control: the new reading's configured name differs from the binding's", async () => {
        const old = await oldProcess("modern", { b1Model: { ...A, modelId: "alias-b" } })
        await unestablished(await resume(old), old, "T5")
    })

    it("T1e control: a reading of another configured model between saved and selected; an undated saved reading", async () => {
        for (const arm of ["inferred", "observed"] as const) {
            const old = await oldProcess("modern", { between: true })
            const fresh = await resume(old)
            if (arm === "observed") await observe(fresh, "b1")
            await unestablished(fresh, old, `T1e between (${arm})`)
        }
        const undated = await oldProcess("modern", { a2Created: 0 })
        assert.equal(undated.state.acceptedReadingBinding?.reading.timeCreated, 0, "premise: undated saved reading")
        await unestablished(await resume(undated), undated, "T1e undated")
    })
})

describe("CP-ctx-068 R1 - observed arm on system-hook recovery (T1b-T1d)", () => {
    function hookConfig(): any {
        const c: any = deepCloneConfig(defaultConfig)
        c.manageNotification = "off"
        c.compactionAuto = false
        c.contextAwareness.disabledAgents = []
        return c
    }
    /** No map entry: the transform returned; the system hook restores and installs; chat.params
     *  records the new request c1; c1 completes; the transform then accounts c1 first. */
    async function viaSystemHook(kind: Kind, record: typeof A | "conflict") {
        const old = await oldProcess(kind)
        assert.equal(await saveSessionState(old.state, old.logger, old.saved), true)
        const sessions = new Map<string, SessionState>()
        const u4 = userMessage(old.sid, "u4", 350)
        const c1 = assistantMessage(old.sid, "c1", 400, { tokens: 180_000 })
        const raw: WithParts[] = [...old.resumed, u4]
        await createSystemPromptHandler(sessions, old.logger, hookConfig(), hostSessionClient(raw), old.registry)(
            { sessionID: old.sid, model: { id: A.modelId, providerID: A.providerId, api: { id: A.apiModelId },
                limit: { context: 1_000_000, output: 32_000 } } } as any, { system: [] })
        const installed = sessions.get(old.sid)
        assert.ok(installed, "premise: system-hook recovery installed the restored state")
        assert.equal(installed.ordinaryReadingIdentity, null)
        if (record === "conflict") {
            await observe(installed, "c1")
            await observe(installed, "c1", { ...A, apiModelId: B.apiModelId })
        } else await observe(installed, "c1", record)
        raw.push(c1)
        return { old, installed, raw }
    }

    for (const kind of ["modern", "legacy"] as const) {
        it(`T1b (${kind}): a record naming the saved API model continues the count`, async () => {
            const { old, installed, raw } = await viaSystemHook(kind, A)
            assert.equal(relationOf(installed, raw)?.relation, "same")
            accept(installed, old.logger, raw)
            assert.equal(installed.ordinaryCounterEpoch, old.epoch)
            if (kind === "legacy") {
                assert.equal(installed.accumulationCounter, 80_000, "saved progress plus the rise (180K - 100K)")
            }
        })
    }

    it("T1c control: the record names another API model - a genuine transition", async () => {
        const { old, installed, raw } = await viaSystemHook("modern", { ...A, apiModelId: B.apiModelId })
        assert.equal(relationOf(installed, raw)?.relation, "transition")
        accept(installed, old.logger, raw)
        assert.equal(installed.accumulationCounter, 0)
    })

    it("T1d control: the record is a recorded conflict", async () => {
        const { installed, raw } = await viaSystemHook("modern", "conflict")
        assert.equal(relationOf(installed, raw)?.relation, "unestablished")
    })
})

describe("CP-ctx-068 R1 - explicit execute after a resume (T7, T7b)", () => {
    /** Resume; first reading b1; stage in c1; c1 completes (second reading); execute in d1. */
    async function stagedAfterResume(d1Record: typeof A | "none") {
        const old = await oldProcess("legacy")
        const fresh = await resume(old)
        accept(fresh, old.logger, old.resumed)
        const stagePart = { id: "p-stage-call", type: "tool", callID: "stage-call", tool: "prune",
            state: { status: "completed", input: {}, output: "staged", title: "prune", metadata: {}, time: { start: 401, end: 402 } } }
        const c1 = assistantMessage(old.sid, "c1", 400, { tokens: null, stepFinish: false, finish: null, tools: [stagePart] })
        const transcript: WithParts[] = [...old.resumed, c1]
        await observe(fresh, "c1")
        fresh.contextAwareness.managementPhaseActive = true
        fresh.toolParameters.set("c-a1", { tool: "read", parameters: {}, status: "completed", step: 0, tokenCount: 100 } as any)
        stageOperation(fresh, { tool: "prune", callIDs: ["c-a1"], plannedDelta: 10_000, origins: new Map(),
            authoredKey: { messageOrdinal: transcript.indexOf(c1), messageCreatedAt: 400, messageId: "c1",
                partIndex: 0, partId: "p-stage-call", callId: "stage-call" } } as any)
        const stagedEpoch = fresh.stagedOps[0]?.counterEpoch
        ;(c1.info as any).tokens = { input: 179_900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
        ;(c1.info as any).finish = "tool-calls"
        c1.parts.push({ id: "c1-finish", type: "step-finish" } as any)
        assert.equal(relationOf(fresh, transcript)?.relation, "same", "second reading")
        accept(fresh, old.logger, transcript)
        const executePart = { id: "p-execute-call", type: "tool", callID: "execute-call", tool: "execute-management",
            state: { status: "running", input: {}, time: { start: 451 } } }
        const d1 = assistantMessage(old.sid, "d1", 450, { tokens: null, stepFinish: false, finish: null, tools: [executePart] })
        transcript.push(d1)
        if (d1Record !== "none") await observe(fresh, "d1", d1Record)
        const client = promptClient(() => transcript)
        const tool = createExecuteTool({ config, logger: old.logger, workingDirectory: "", getState: () => fresh, client } as any)
        const run = (messageID = "d1") => tool.execute({}, { sessionID: old.sid, messageID, callID: "execute-call" } as any)
        return { fresh, run, stagedEpoch }
    }

    it("T7: the queue staged after a resume applies after the second reading", async () => {
        const { fresh, run, stagedEpoch } = await stagedAfterResume(A)
        assert.equal(fresh.stagedOps.length, 1, "premise: the staged operation survived the second reading")
        assert.equal(fresh.stagedOps[0].counterEpoch, stagedEpoch)
        await run()
        assert.equal("c-a1" in fresh.outputAuthority.outputs.revisions, true, "the queue applied")
    })

    it("T7b control: an actual owning-request mismatch, and a missing owner, are refused", async () => {
        const mismatch = await stagedAfterResume({ ...A, apiModelId: B.apiModelId })
        await assert.rejects(mismatch.run(), /different model identities/)
        assert.equal(revisionCount(mismatch.fresh), 0)
        const missing = await stagedAfterResume(A)
        await assert.rejects(missing.run("absent-owner"))
        assert.equal(revisionCount(missing.fresh), 0)
    })
})

describe("CP-ctx-068 Sweep - admission against the installed binding, and its count (T15)", () => {
    for (const hold of [true, false]) {
        it(`T15 cold sweep on a resumed reading ${hold ? "with" : "without"} a restored hold: applies and arms the hold`, async () => {
            const old = await oldProcess("legacy", { hold })
            const fresh = await resume(old)
            assert.equal(fresh.contextAwareness.lastTokenCount !== null, hold, "premise: the hold restores the count")
            const prompts = await runSweep(fresh, old.logger, old.resumed)
            assert.ok("c-b1" in fresh.outputAuthority.outputs.revisions, `sweep applied: ${prompts.join(" | ")}`)
            assert.equal(fresh.contextAwareness.postManagementBaseline?.active, true, "the post-sweep hold armed")
            assert.equal(fresh.acceptedReadingBinding?.reading.messageId, "b1")
            assert.equal(fresh.ordinaryCounterEpoch, old.epoch)
        })
    }
})

export { createSessionState }
