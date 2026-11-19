/** Epoch-queue investigation (A4 setup, run b4a5cca52cfd on common c56c2e0b): an ICM application settling
 * while Core prepared one request left that request's model unrecorded. Its reading then took the alias
 * identity, the ordinary counter epoch flapped (api -> alias -> api), and every operation staged in the
 * alias step was refused as stale by every later execute-management, for good.
 *
 * v1 records each request's model on every chat.params, whatever ICM's state (V `index.ts:187`
 * createReadingProvenanceHandler), so its epoch never moves for a same-model session. Expected values come
 * from pinned v1's own producer and identity derivation run over the same requests and readings. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, model, usage, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { beginIcmApplication } from "../lib/host/v2/state-commit"
import { STALE_EPOCH_REFUSAL } from "../lib/tools/execute"
import { execFileSync } from "node:child_process"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { handleQueueClear } from "../lib/commands/queue-clear"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { setup as accountingSetup, id, request, logger } from "./instruments/icm3-accounting-fixture"
import { decodeIcmV2State, encodeIcmV2State, type IcmV2State } from "../lib/host/v2/state"
import type { Snapshot } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { DateTime } from "effect"
import { plantDemandGapForTests } from "../lib/host/v2/row-index"
import { v1OracleSkip } from "./v1-phase-oracle"

// v1's refusal (V `lib/tools/execute.ts:132,182`), then ruling 5's way out.
const V1_STALE = "Queued management was staged under a different ordinary counter epoch; queue retained."
const STALE = STALE_EPOCH_REFUSAL

/** Pinned v1: its unconditional producer records every request; its derivation names each reading's epoch. */
async function v1Epochs(h: A3Fixture, requests: readonly string[], readings: readonly string[]) {
    const v1 = await pinnedV1(["lib/state/reading-provenance.ts", "lib/messages/sync.ts", "lib/state/ordinary-counter-epoch.ts"])
    const state = v1.createSessionState(h.state().ordinaryCounters)
    state.sessionId = h.sid
    const produce = v1.createReadingProvenanceHandler(new Map([[h.sid, state]]))
    for (const id of requests) await produce({ sessionID: h.sid, assistantMessageID: id,
        model: { providerID: model.providerID, id: model.id, api: { id: model.id } } })
    return { v1, epochs: readings.map((id, index) => {
        const message: any = { info: { id, sessionID: h.sid, role: "assistant", providerID: model.providerID, modelID: model.id,
            time: { created: 100 + index }, tokens: { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
            parts: [{ type: "step-finish", id: `${id}-finish` }] }
        const observed = v1.observeReadingCurrency(state, [message], v1.selectProviderReading([message])!)
        assert.ok(observed, `v1 derives a currency for ${id}`)
        return observed.epoch as string
    }) }
}

async function rawMessages(h: A3Fixture) {
    return (await h.services.toolBridge.readPolicyView(h.sid)).rawMessages
}

/** Pinned v1's producer over one request's own model facts: what v1's chat.params records for it. */
async function v1Observation(sessionID: string, assistantMessageID: string, f: { model: typeof model; apiModelID: string }) {
    const v1 = await pinnedV1(["lib/state/reading-provenance.ts"])
    const state = v1.createSessionState()
    state.sessionId = sessionID
    await v1.createReadingProvenanceHandler(new Map([[sessionID, state]]))({ sessionID, assistantMessageID,
        model: { providerID: f.model.providerID, id: f.model.id, api: { id: f.apiModelID } } })
    return state.ordinaryRequestObservations.get(assistantMessageID)
}

const EMPTY = { system: [], messages: [], tools: [] } as any

/** Core's order for one request (host `acf/context/prepare.ts` before/observe at d0532f32): preRender, project,
 * prepared, here with an ICM application running throughout, so each hook waits out its bound and answers
 * neutrally (ruling 3: never a failing owner). project still carries the request's own model facts.
 * `settleBeforePrepared` lets prepared pass its gate with the kernel still holding the PREVIOUS request's
 * preparation, which the skipped preRender left in place. */
async function declinedRequest(h: A3Fixture, warm: Awaited<ReturnType<A3Fixture["prepare"]>>, id: string,
    overrides: { model?: typeof model; apiModelID?: string } = {}, settleBeforePrepared = false) {
    const application = beginIcmApplication(h.context, h.sid, h.entry())
    const revision = h.core.drive.snapshot().revision
    const f = { ...warm.f, ...overrides, revision, reading: await h.reading() }
    await h.core.drive.preRender(f)
    const projected = await h.core.drive.project({ ...f, assistantMessageID: id as any, attempt: 0, request: EMPTY, sources: new Map() })
    assert.deepEqual(projected && { figure: projected.figure, overTrigger: projected.overTrigger }, { figure: 0, overTrigger: false },
        "project answers Core's no-figure, not a stale frame")
    if (settleBeforePrepared) application.finish()
    await h.core.drive.prepared({ sessionID: h.sid, assistantMessageID: id as any, attempt: 0, revision, boundary: f.model, request: EMPTY })
    application.finish()
    assert.equal(h.core.drive.status().status, "active", "behind ICM's own application no hook failed the owner (ruling 3)")
    return f
}

const SETTLING = {
    none: "with nothing settling (CONTROL)",
    prepared: "while an ICM application settles at its prepared observation",
    // A4 10:28:29: the row capture and its preparation were declined too, so the kernel kept the
    // previous request's facts.
    preparation: "while an ICM application settles through its whole preparation",
} as const
for (const settling of Object.keys(SETTLING) as (keyof typeof SETTLING)[])
test(`epoch: a request prepared ${SETTLING[settling]} keeps the epoch, and its staged work executes`, async () => {
    const h = await createA3Fixture()
    try {
        h.window(12000)
        const warm = await h.prepare("msg_epoch_warm")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "fixture: capacity management is open")
        const before = h.state().ordinaryCounterEpoch
        assert.match(String(before), /"api:/, "fixture: the session's epoch is established on the API identity")

        // R: Core prepares this request while an ICM application is still settling.
        if (settling === "preparation") await declinedRequest(h, warm, "msg_epoch_r")
        else {
            const r = await h.prepare("msg_epoch_r", 0, { finish: false })
            const application = settling === "prepared" ? beginIcmApplication(h.context, h.sid, h.entry()) : undefined
            await h.core.drive.prepared(r.preparedInput)
            application?.finish()
        }
        assert.equal(h.state().ordinaryRequestObservations.has("msg_epoch_r"), true,
            "the request's model is recorded whatever ICM's state, as v1's chat.params does")
        await h.complete("msg_epoch_r", 10100)

        // R+1 selects R's reading and stages; R+2 selects R+1's reading and executes.
        const staged = await h.stage("The primary evidence establishes the needed facts.", "msg0001", "_epoch")
        const atStage = h.state().ordinaryCounterEpoch
        h.core.drive.reading({ assistantMessageID: "msg_stage_epoch" as any, tokens: usage(10200) })
        const result = await h.execute("_epoch") // the stale refusal is a thrown tool error
        const atExecute = h.state().ordinaryCounterEpoch

        const { v1, epochs } = await v1Epochs(h, ["msg_reading", "msg_epoch_warm", "msg_epoch_r", "msg_stage_epoch"],
            ["msg_epoch_r", "msg_stage_epoch"])
        assert.equal(epochs[0], epochs[1], "v1: no epoch transition in a same-model session")
        assert.equal(v1.hasStaleOrdinaryEpochOperation({ ordinaryCounterEpoch: epochs[1], stagedOps: [{ counterEpoch: epochs[0] }] }),
            false, "v1: the staged operation is current at execute")
        assert.equal(atStage, epochs[0], "the epoch R's reading carries equals v1's")
        assert.equal(staged.operation.counterEpoch, epochs[0], "the staged operation carries v1's epoch")
        assert.equal(atExecute, epochs[1], "the epoch at execute equals v1's")
        assert.equal(atExecute, before, "no flap")
        assert.equal(h.state().stagedOps.length, 0, `the queue was applied: ${result}`)
        assert.ok(h.logs.some((log) => log.message === "Queue executed"), "the application ran")
        assert.ok(!h.logs.some((log) => log.message.startsWith("Ordinary accounting is using the declared fallback counter")),
            "no reading fell back to the alias identity")
    } finally { await h.close() }
})

// A declined preparation leaves the kernel holding the previous request's preparation. The observation must be
// the request's OWN model facts, exactly what v1's chat.params records: never the previous API identity under an
// unchanged catalog model (review B1), never nothing for a changed model, and a later prepared must not overwrite
// or conflict with it.
const DECLINED = {
    "same model (CONTROL)": {},
    "same catalog model, different API model (B1)": { apiModelID: "model-new-api" },
    "changed catalog model": { model: { ...model, id: "another-model" } as typeof model, apiModelID: "another-model" },
} as const
for (const [name, overrides] of Object.entries(DECLINED)) for (const settleBeforePrepared of [false, true])
test(`epoch: a declined preparation records the request's own model facts, as v1 does: ${name}${settleBeforePrepared ? ", settled before prepared" : ""}`, async () => {
    const h = await createA3Fixture()
    try {
        const warm = await h.prepare("msg_epoch_warm")
        const f = await declinedRequest(h, warm, "msg_epoch_declined", overrides, settleBeforePrepared)
        const expected = await v1Observation(h.sid, "msg_epoch_declined", f)
        assert.ok(expected, "v1 records the request")
        assert.deepEqual(h.state().ordinaryRequestObservations.get("msg_epoch_declined"), expected)
    } finally { await h.close() }
})

// With no successful preparation at all (a new kernel, e.g. the first request after a cold restore) the
// observation still comes from the request's own facts.
test("epoch: with no prior preparation, a declined project still records the request's model, as v1 does", async () => {
    const t = await accountingSetup()
    const fresh = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => t.slot, config: t.config, logger })
    const application = beginIcmApplication(t.fake.domain, t.f.sessionID, t.slot)
    try {
        // fix4: the declined request is answered whole as sent, never thrown into Core, and nothing is published.
        const answer = await fresh.project({ ...t.f, assistantMessageID: id("cold"), attempt: 0, request: request([]), sources: new Map() })
        assert.ok(answer.figure > 0, "fixture: the declined request is counted whole")
        assert.equal(fresh.getFrame(t.f.sessionID), undefined, "fixture: the request is declined, with no frame")
    } finally { application.finish() }
    const expected = await v1Observation(t.f.sessionID, id("cold"), t.f)
    assert.ok(expected)
    assert.deepEqual(t.slot.policy!.ordinaryRequestObservations.get(id("cold")), expected)
})

test("epoch: the stale refusal is v1's text plus the command that recovers", { skip: v1OracleSkip() }, () => {
    const v1 = execFileSync("git", ["-C", process.env.ICM_V1_PHASE_ORACLE!, "show", "7e205dda:lib/tools/execute.ts"], { encoding: "utf8" })
    assert.equal(v1.split(JSON.stringify(V1_STALE)).length - 1, 2, "canonical v1 refuses with exactly this text at both sites")
    assert.equal(STALE, `${V1_STALE} Run \`icm-cmd queue-clear\`, then stage again the operations you still want.`)
})

// The path out of a genuine epoch change is v1's: execute refuses and retains; queue-clear, then re-stage.
test("epoch: a genuinely stale queue is refused with v1's text and retained; queue-clear and re-staging execute", async () => {
    const h = await createA3Fixture()
    try {
        h.window(12000)
        await h.prepare("msg_epoch_warm")
        const staged = await h.stage("The primary evidence establishes the needed facts.", "msg0001", "_old")
        // Fixture input: the operation was staged under another epoch (a real model change).
        staged.operation.counterEpoch = `${h.state().ordinaryCounterEpoch}#staged-under-another-epoch`
        await assert.rejects(h.execute("_old"), { message: STALE }, "v1 execute.ts:132,182 refusal")
        assert.equal(h.state().stagedOps.length, 1, "the queue is retained, as v1 retains it")
        const cleared = handleQueueClear(h.state(), [], h.toolContext.logger, await rawMessages(h), h.config)
        assert.equal(cleared.success, true, cleared.message)
        assert.equal(h.state().stagedOps.length, 0)
        const again = await h.stage("The primary evidence establishes the needed facts.", "msg0001", "_new")
        assert.equal(again.operation.counterEpoch, h.state().ordinaryCounterEpoch, "re-staging stamps the current epoch")
        const result = await h.execute("_new")
        assert.equal(h.state().stagedOps.length, 0, `the re-staged queue was applied: ${result}`)
    } finally { await h.close() }
})

// R-92 restart continuity. v1 saves the accepted reading binding with its epoch (V state/persistence.ts) and
// restores both (V state.ts restore): a binding validated against its epoch and this session, the epoch kept
// only when this build's arithmetic reproduces it. Its CP-ctx-068 T7 (tests/cp068-r1-continuity.test.ts):
// a queue staged in the first step after a resume applies after the second reading.
const SUMMARY = "The primary evidence establishes the needed facts."
type SavedBinding = IcmV2State["readingBinding"]

/** The process before a crash restart: one ordinary row, then its response. `accepted`: the crash precedes that
 * response's usage, so the first reading after the restart is the saved one. `unaccepted`: its reading lands after
 * the process's last preparation, so the first reading after the restart is one the old process never accepted. */
async function processBeforeRestart(final: "accepted" | "unaccepted") {
    const first = await createA3Fixture()
    try {
        first.window(12000)
        await first.prepare("msg_before_restart")
        await first.complete("msg_before_restart", final === "accepted" ? undefined : 10100)
        const snapshot = first.core.drive.snapshot()
        return { snapshot, saved: decodeIcmV2State(snapshot.state).readingBinding, before: first.state().ordinaryCounterEpoch }
    } finally { await first.close() }
}

/** The restarted process: fresh in-process stores; stage in the first step, execute after the next reading. */
async function stagedAfterRestart(snapshot: Snapshot) {
    const h = await createA3Fixture({ snapshot })
    h.window(12000)
    const staged = await h.stage(SUMMARY, "msg0001", "_restart")
    const atStage = h.state().ordinaryCounterEpoch, boundAtStage = h.state().acceptedReadingBinding?.reading.messageId
    h.core.drive.reading({ assistantMessageID: "msg_stage_restart" as any, tokens: usage(10200) })
    let error: unknown, result: unknown
    try { result = await h.execute("_restart") } catch (caught) { error = caught }
    return { h, staged, atStage, boundAtStage, error, result }
}

/** Pinned v1 over the same saved evidence: its restore rules, then its derivation of the first reading after the
 * restart (this request's model observed, as chat.params records it) and of the next, observed reading. */
async function v1AfterRestart(sessionID: string, registry: unknown, saved: SavedBinding, first: { id: string; created: number; partId: string }) {
    const v1 = await pinnedV1(["lib/state/reading-provenance.ts", "lib/messages/sync.ts", "lib/state/ordinary-counter-epoch.ts"])
    const state = v1.createSessionState(registry)
    state.sessionId = sessionID
    // V lib/state/state.ts:548-581 @7e205dda.
    const binding = v1.validateAcceptedReadingBinding(saved?.binding, saved?.epoch, sessionID)
    const counter = binding ? v1.resolveEpochBodyCounter(state, saved!.epoch) : null
    state.acceptedReadingBinding = binding
    state.ordinaryCounterEpoch = binding && counter && v1.buildOrdinaryCounterEpoch(binding.identity, counter,
        v1.parseOrdinaryCounterEpoch(saved!.epoch)?.structureRevision) === saved!.epoch ? saved!.epoch : null
    state.modelLimitsFor = { providerId: model.providerID, modelId: model.id, apiModelId: model.id }
    const message = (id: string, created: number, partId: string): any => ({ info: { id, sessionID, role: "assistant",
        providerID: model.providerID, modelID: model.id, time: { created },
        tokens: { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [{ type: "step-finish", id: partId }] })
    const derive = (selected: any) => {
        const observed = v1.observeReadingCurrency(state, [selected], v1.selectProviderReading([selected])!)
        assert.ok(observed, `v1 derives a currency for ${selected.info.id}`)
        // V hooks.ts applyContextUsageTransition: the accepted epoch, identity and binding.
        state.ordinaryCounterEpoch = observed.epoch; state.ordinaryReadingIdentity = observed.identity
        state.acceptedReadingBinding = observed.binding
        return observed.epoch as string
    }
    const stage = derive(message(first.id, first.created, first.partId))
    await v1.createReadingProvenanceHandler(new Map([[sessionID, state]]))({ sessionID, assistantMessageID: "msg_stage_restart",
        model: { providerID: model.providerID, id: model.id, api: { id: model.id } } })
    const execute = derive(message("msg_stage_restart", first.created + 1, "msg_stage_restart#usage"))
    return { stage, execute }
}

const RESTART = {
    "the saved reading is the first reading": "accepted",
    "the old process's final reading was never accepted": "unaccepted",
} as const
for (const [name, final] of Object.entries(RESTART))
test(`epoch R-92: after a crash restart (${name}), the queue staged in the first step executes, as v1 T7`, async () => {
    const before = await processBeforeRestart(final)
    assert.ok(before.saved, "the process before the restart saved its accepted binding")
    assert.equal(before.saved.epoch, before.before, "with the epoch it was bound under")
    const after = await stagedAfterRestart(before.snapshot)
    try {
        const reading = final === "accepted" ? before.saved.binding.reading
            : { messageId: "msg_before_restart", timeCreated: before.saved.binding.reading.timeCreated + 1, stepFinishPartId: "msg_before_restart#usage" }
        const v1 = await v1AfterRestart(after.h.sid, after.h.state().ordinaryCounters, before.saved,
            { id: reading.messageId, created: reading.timeCreated, partId: reading.stepFinishPartId! })
        assert.equal(after.boundAtStage, reading.messageId, "fixture: the first step after the restart accounts this arm's reading")
        assert.equal(v1.stage, before.before, "v1: the restart continues the saved epoch")
        assert.equal(v1.execute, v1.stage, "v1: the next reading keeps it, so the queue is current (T7)")
        assert.equal(after.atStage, v1.stage, "the first step after the restart carries v1's epoch")
        assert.equal(after.staged.operation.counterEpoch, v1.stage)
        assert.equal(after.error, undefined, `execute applies: ${after.error}`)
        assert.equal(after.h.state().stagedOps.length, 0, `the queue was applied: ${after.result}`)
        assert.equal(after.h.state().ordinaryCounterEpoch, v1.execute)
    } finally { await after.h.close() }
})

// Controls: the same restart without trustworthy saved evidence, which is v1's outcome with none. A saved
// binding stripped (a write lost before the crash), and a binding bound in another session (R-50: a foreign
// writer, as a fork's copied K-8 carries).
const UNTRUSTED = {
    "no saved binding (CONTROL)": (state: IcmV2State): IcmV2State => ({ ...state, readingBinding: null }),
    "a binding written by another session (R-50)": (state: IcmV2State): IcmV2State => ({ ...state, writerSessionID: "ses_foreign",
        readingBinding: state.readingBinding && { ...state.readingBinding,
            binding: { ...state.readingBinding.binding, sessionId: "ses_foreign" } } }),
} as const
for (const [name, edit] of Object.entries(UNTRUSTED))
test(`epoch R-92: a restart with ${name} continues nothing, as v1; execute refuses and retains`, async () => {
    const before = await processBeforeRestart("accepted")
    const state = edit(decodeIcmV2State(before.snapshot.state))
    const after = await stagedAfterRestart({ ...before.snapshot, state: encodeIcmV2State(state) } as Snapshot)
    try {
        const reading = before.saved!.binding.reading
        const v1 = await v1AfterRestart(after.h.sid, after.h.state().ordinaryCounters, state.readingBinding,
            { id: reading.messageId, created: reading.timeCreated, partId: reading.stepFinishPartId! })
        assert.notEqual(v1.stage, v1.execute, "v1: without trusted evidence the first reading takes the alias, and the next moves it")
        assert.equal(after.h.entry().policy!.acceptedReadingBinding?.sessionId ?? after.h.sid, after.h.sid,
            "a binding from another session is never adopted")
        assert.equal(after.atStage, v1.stage, "the first step carries v1's epoch")
        assert.equal((after.error as Error | undefined)?.message, STALE, "execute refuses as v1's does")
        assert.equal(after.h.state().stagedOps.length, 1, "and retains the queue")
        assert.equal(after.h.state().ordinaryCounterEpoch, v1.execute)
    } finally { await after.h.close() }
})
// A fork child copies its parent's K-8, binding included. v1 refuses a binding bound in another session, so the
// child's first reading continues nothing (its first-step queue is refused, as v1's would be). The child then
// saves its own binding, and its own later restart continues its epoch.
test("epoch R-92: a fork child never trusts its parent's copied binding, as v1; its own binding survives its restart", async () => {
    const CHILD = "ses_epoch_fork_child" as any
    const parent = await processBeforeRestart("unaccepted")
    const source = await createA3Fixture({ snapshot: parent.snapshot })
    let forked: { snapshot: Snapshot }
    try { forked = source.core.drive.fork({ sessionID: CHILD, eventID: "evt_epoch_fork", through: source.core.drive.snapshot().clock }) as any }
    finally { await source.close() }
    assert.equal(decodeIcmV2State(forked.snapshot.state).readingBinding?.binding.sessionId, parent.saved!.binding.sessionId,
        "fixture: the fork copied the parent's binding")
    const child = await createA3Fixture({ sessionID: CHILD, snapshot: forked.snapshot })
    let childSnapshot: Snapshot
    try {
        child.window(12000)
        const staged = await child.stage(SUMMARY, "msg0001", "_fork")
        const atStage = child.state().ordinaryCounterEpoch, bound = child.state().acceptedReadingBinding!.reading
        child.core.drive.reading({ assistantMessageID: "msg_stage_fork" as any, tokens: usage(10200) })
        const v1 = await v1AfterRestart(CHILD, child.state().ordinaryCounters, parent.saved,
            { id: bound.messageId, created: bound.timeCreated, partId: bound.stepFinishPartId ?? `${bound.messageId}#usage` })
        assert.notEqual(v1.stage, v1.execute, "v1: the copied binding continues nothing in the child")
        assert.equal(atStage, v1.stage)
        assert.equal(staged.operation.counterEpoch, v1.stage)
        await assert.rejects(child.execute("_fork"), { message: STALE }, "the child's execute refuses as v1's does")
        assert.equal(child.state().stagedOps.length, 1)
        const own = decodeIcmV2State(child.core.drive.snapshot().state).readingBinding
        assert.equal(own?.binding.sessionId, CHILD, "the child saved its own binding, never the copy")
        assert.equal(own?.epoch, child.state().ordinaryCounterEpoch)
        childSnapshot = child.core.drive.snapshot()
    } finally { await child.close() }
    const restarted = await createA3Fixture({ sessionID: CHILD, snapshot: childSnapshot })
    try {
        restarted.window(12000)
        await restarted.prepare("msg_fork_restart_first")
        // The refused queue does not survive a restart (staged queues are transient, context-management:1971).
        assert.equal(restarted.state().stagedOps.length, 0)
        const staged = await restarted.stage(SUMMARY, "msg0001", "_fork_restart")
        assert.equal(staged.operation.counterEpoch, decodeIcmV2State(childSnapshot.state).readingBinding!.epoch,
            "the child's restart continues the child's own epoch")
        restarted.core.drive.reading({ assistantMessageID: "msg_stage_fork_restart" as any, tokens: usage(10300) })
        const result = await restarted.execute("_fork_restart")
        assert.equal(restarted.state().stagedOps.length, 0, `the child's queue staged after its restart was applied: ${result}`)
    } finally { await restarted.close() }
})
// F3 (fresh review, b38778f5): CP-ctx-068 R1 infers a restored binding's continuity only when every stored reading
// between the saved one and the selected one carries the saved model (V lib/state/reading-provenance.ts:294-340,
// 374-404 @7e205dda; v1 passes its whole transcript). The process before the restart saved its binding; two
// tokenized assistant rows completed after that save, which it never accepted: one of model A (CONTROL) or B, then
// the selected reading, of model A. Pinned v1's own guard over those stored readings is the oracle.
async function interveningRestart(intermediate: string) {
    const first = await createA3Fixture()
    let snapshot: Snapshot, saved: SavedBinding
    try {
        first.window(12000)
        await first.prepare("msg_f3_before_restart")
        snapshot = structuredClone(first.core.drive.snapshot())
        saved = decodeIcmV2State(snapshot.state).readingBinding
    } finally { await first.close() }
    assert.ok(saved, "PREMISE: the process before the restart saved its accepted binding")
    const h = await createA3Fixture({ snapshot: snapshot! })
    const row = (id: string, modelID: string, created: number) => h.append({ id, type: "assistant", agent: "build",
        model: { providerID: model.providerID, id: modelID }, content: [{ type: "text", text: "work" }], finish: "stop",
        tokens: usage(9000), time: { created, completed: created + 1 } })
    row("msg_f3_between", intermediate, 10_000)
    row("msg_f3_selected", model.id, 11_000)
    h.core.drive.reading({ assistantMessageID: "msg_f3_selected" as any, tokens: usage(9000) })
    h.window(12000)
    await h.prepare("msg_f3_after_restart")
    // Pinned v1: its restore of the same saved evidence (V state.ts:548-581), then its guard over the stored readings.
    const v1 = await pinnedV1(["lib/state/reading-provenance.ts", "lib/messages/sync.ts", "lib/state/ordinary-counter-epoch.ts"])
    const state = v1.createSessionState(h.state().ordinaryCounters)
    state.sessionId = h.sid
    const binding = v1.validateAcceptedReadingBinding(saved.binding, saved.epoch, h.sid)
    const counter = binding ? v1.resolveEpochBodyCounter(state, saved.epoch) : null
    state.acceptedReadingBinding = binding
    state.ordinaryCounterEpoch = binding && counter && v1.buildOrdinaryCounterEpoch(binding.identity, counter,
        v1.parseOrdinaryCounterEpoch(saved.epoch)?.structureRevision) === saved.epoch ? saved.epoch : null
    state.modelLimitsFor = { providerId: model.providerID, modelId: model.id, apiModelId: model.id }
    const message = (id: string, modelID: string, created: number): any => ({ info: { id, sessionID: h.sid, role: "assistant",
        providerID: model.providerID, modelID, time: { created }, tokens: { input: 8_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
        parts: [{ type: "step-finish", id: `${id}#step-finish` }] })
    const selected = message("msg_f3_selected", model.id, 11_000)
    const observed = v1.observeReadingCurrency(state, [message("msg_f3_between", intermediate, 10_000), selected],
        v1.selectProviderReading([selected])!)
    assert.ok(observed, "v1 derives a currency for the selected reading")
    return { h, v1: { apiModelId: observed.identity.apiModelId, epoch: observed.epoch } }
}

for (const [name, intermediate] of [["model A (CONTROL)", model.id], ["model B", "another-model"]] as const)
test(`epoch R-92 F3: after a restart, a stored reading of ${name} between the saved and the selected one decides continuity as v1`, async () => {
    const { h, v1 } = await interveningRestart(intermediate)
    try {
        assert.equal(h.state().acceptedReadingBinding?.reading.messageId, "msg_f3_selected", "fixture: the selected reading was accounted")
        assert.equal(v1.apiModelId, intermediate === model.id ? model.id : null,
            "PREMISE: pinned v1 continues the saved API model only when the reading between agrees")
        assert.equal(h.state().ordinaryReadingIdentity?.apiModelId ?? null, v1.apiModelId)
        assert.equal(h.state().ordinaryCounterEpoch, v1.epoch)
    } finally { await h.close() }
})

// F7 (re-check at 3904ecac): v1's guard bounds "between" by creation time, inclusively, not by stored position (V
// lib/state/reading-provenance.ts:294-340 @7e205dda: "a reading created in the same millisecond as either end must agree
// too"). The saved reading is msg_reading, created at 400. msg_spare, stored just before it, becomes a tokenized reading
// created at that same 400, of model A (CONTROL) or B; the restarted process then accounts a later reading of A.
async function sameMillisecondRestart(spareModel: string) {
    const first = await createA3Fixture()
    let snapshot: Snapshot, saved: SavedBinding
    try {
        first.window(12000)
        await first.prepare("msg_f7_before_restart")
        snapshot = structuredClone(first.core.drive.snapshot())
        saved = decodeIcmV2State(snapshot.state).readingBinding
    } finally { await first.close() }
    assert.equal(saved?.binding.reading.messageId, "msg_reading", "PREMISE: the saved binding is msg_reading's")
    assert.equal(saved?.binding.reading.timeCreated, 400, "PREMISE: created at 400")
    const spare = { id: "msg_spare", type: "assistant", agent: "build", model: { providerID: model.providerID, id: spareModel },
        content: [{ type: "text", text: "work" }], finish: "stop", tokens: usage(9000), time: { created: 400, completed: 401 } }
    const rows = snapshot!.rows.map((row) => row.message.id === "msg_spare" ? { ...row, message: decodeRow(spare as any) } : row)
    assert.ok(rows.findIndex((row) => row.message.id === "msg_spare") < rows.findIndex((row) => row.message.id === "msg_reading"),
        "PREMISE: stored before the saved reading")
    const h = await createA3Fixture({ snapshot: { ...snapshot!, rows } })
    h.append({ id: "msg_f7_selected", type: "assistant", agent: "build", model, content: [{ type: "text", text: "work" }],
        finish: "stop", tokens: usage(9000), time: { created: 11_000, completed: 11_001 } })
    h.core.drive.reading({ assistantMessageID: "msg_f7_selected" as any, tokens: usage(9000) })
    h.window(12000)
    await h.prepare("msg_f7_after_restart")
    // Pinned v1: its restore of the same saved evidence (V state.ts:548-581), then its guard over the stored readings.
    const v1 = await pinnedV1(["lib/state/reading-provenance.ts", "lib/messages/sync.ts", "lib/state/ordinary-counter-epoch.ts"])
    const state = v1.createSessionState(h.state().ordinaryCounters)
    state.sessionId = h.sid
    const binding = v1.validateAcceptedReadingBinding(saved!.binding, saved!.epoch, h.sid)
    const counter = binding ? v1.resolveEpochBodyCounter(state, saved!.epoch) : null
    state.acceptedReadingBinding = binding
    state.ordinaryCounterEpoch = binding && counter && v1.buildOrdinaryCounterEpoch(binding.identity, counter,
        v1.parseOrdinaryCounterEpoch(saved!.epoch)?.structureRevision) === saved!.epoch ? saved!.epoch : null
    state.modelLimitsFor = { providerId: model.providerID, modelId: model.id, apiModelId: model.id }
    const message = (id: string, modelID: string, created: number): any => ({ info: { id, sessionID: h.sid, role: "assistant",
        providerID: model.providerID, modelID, time: { created }, tokens: { input: 8_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
        parts: [{ type: "step-finish", id: `${id}#step-finish` }] })
    const selected = message("msg_f7_selected", model.id, 11_000)
    const observed = v1.observeReadingCurrency(state, [message("msg_spare", spareModel, 400), message("msg_reading", model.id, 400), selected],
        v1.selectProviderReading([selected])!)
    assert.ok(observed, "v1 derives a currency for the selected reading")
    return { h, v1: { apiModelId: observed.identity.apiModelId, epoch: observed.epoch } }
}

for (const [name, spareModel] of [["model A (CONTROL)", model.id], ["model B", "another-model"]] as const)
test(`epoch R-92 F7: a reading of ${name} stored before the saved one, in its millisecond, decides continuity as v1`, async () => {
    const { h, v1 } = await sameMillisecondRestart(spareModel)
    try {
        assert.equal(h.state().acceptedReadingBinding?.reading.messageId, "msg_f7_selected", "fixture: the selected reading was accounted")
        assert.equal(v1.apiModelId, spareModel === model.id ? model.id : null,
            "PREMISE: pinned v1 continues the saved API model only when that reading agrees")
        assert.equal(h.state().ordinaryReadingIdentity?.apiModelId ?? null, v1.apiModelId)
        assert.equal(h.state().ordinaryCounterEpoch, v1.epoch)
    } finally { await h.close() }
})

// S2 recheck 3 R1, delta addendum D1. Core stamps an assistant row with its request-dispatch time and can rewrite
// the selected row's creation time when reopening it, so storage order does not bound creation time: a reading
// stored AFTER the cold restore selection's earlier census can still fall inside v1's inclusive continuity window.
// The selection's domain must be the complete stored domain read after the selected reading was fixed (the fresh
// index, or one full raw read). Each arm runs two fixture lifetimes in ONE test process (a restart simulation, not
// two OS processes): the first saves its accepted binding R1 with management records; the second selects R2 cold,
// and a late reading is stored right after the selection's first metadata head. Pinned v1's guard over the final
// stored readings is the oracle.
async function lateArrival(mode: "index" | "off" | "miss", scenario: "late-A" | "late-B" | "reopen") {
    const change = (config: any) => { config.tools.settings.appliedCallPlaceholders = true }
    const first = await createA3Fixture({ rowIndex: mode !== "off", change })
    let snapshot!: Snapshot
    try {
        first.window(12000)
        await first.stage()
        await first.execute()
        await first.prepare("msg_d1_before_restart")
        snapshot = structuredClone(first.core.drive.snapshot())
    } finally { await first.close() }
    const saved = decodeIcmV2State(snapshot.state).readingBinding
    assert.ok(saved, "PREMISE: the saved binding (R1)")
    const h = await createA3Fixture({ snapshot, rowIndex: mode !== "off", change })
    const assistant = (id: string, modelID: string, created: number) => ({ id, type: "assistant", agent: "build",
        model: { providerID: model.providerID, id: modelID }, content: [{ type: "text", text: "work" }], finish: "stop",
        tokens: usage(9000), time: { created, completed: created + 1 } })
    const selected = assistant("msg_d1_selected", model.id, 11_000)
    h.append(selected)
    h.core.drive.reading({ assistantMessageID: "msg_d1_selected" as any, tokens: usage(9000) })
    h.window(12000)
    // Cold fix: restore selection never starts a build, so the index arms model a session whose index an
    // earlier management-state action of this lifetime published (a warm derive after an application).
    if (mode !== "off") await h.primeIndex()
    let armed = true, censusHadLate: boolean | undefined
    h.faults.view = async (...args) => {
        const value = await h.core.domain.view(...args)
        if (armed) {
            armed = false
            censusHadLate = value.rows.some((row) => row.id === "msg_d1_late")
            if (scenario === "late-A") h.append(assistant("msg_d1_late", model.id, 10_500))
            else if (scenario === "late-B") h.append(assistant("msg_d1_late", "another-model", 10_500))
            else {
                // Reopen: the selected row's creation time moves later, and a foreign reading dispatched between
                // its old and new time is stored after the census.
                h.append(assistant("msg_d1_late", "another-model", 11_500))
                const row = h.core.drive.snapshot().rows.find((item) => item.message.id === "msg_d1_selected")!
                Object.assign(row.message, decodeRow(assistant("msg_d1_selected", model.id, 12_000) as any))
            }
        }
        return value
    }
    // The cold record branch misses on a shown row it renders (the guard reads metadata only).
    if (mode === "miss") plantDemandGapForTests((ids) => ids.filter((value) => value !== "msg_reading"))
    try { await h.prepare("msg_d1_after_restart") } finally { plantDemandGapForTests(undefined) }
    assert.equal(censusHadLate, false, "PREMISE: the late reading was stored after the selection's census")
    const derived = h.logs.filter((entry) => entry.message === "ICM restore selection reading currency")
    // Pinned v1: its restore of the same saved evidence, then its guard over every stored assistant reading.
    const v1 = await pinnedV1(["lib/state/reading-provenance.ts", "lib/messages/sync.ts", "lib/state/ordinary-counter-epoch.ts"])
    const oracle = (excluding?: string) => {
        const state = v1.createSessionState(h.state().ordinaryCounters)
        state.sessionId = h.sid
        const binding = v1.validateAcceptedReadingBinding(saved.binding, saved.epoch, h.sid)
        const counter = binding ? v1.resolveEpochBodyCounter(state, saved.epoch) : null
        state.acceptedReadingBinding = binding
        state.ordinaryCounterEpoch = binding && counter && v1.buildOrdinaryCounterEpoch(binding.identity, counter,
            v1.parseOrdinaryCounterEpoch(saved.epoch)?.structureRevision) === saved.epoch ? saved.epoch : null
        state.modelLimitsFor = { providerId: model.providerID, modelId: model.id, apiModelId: model.id }
        const messages = h.core.drive.snapshot().rows.filter((row) => row.message.type === "assistant" && row.message.id !== excluding)
            .map((row) => { const m = row.message as any; return { info: { id: m.id, sessionID: h.sid, role: "assistant",
                providerID: m.model.providerID, modelID: m.model.id, time: { created: DateTime.toEpochMillis(m.time.created) },
                ...(m.tokens ? { tokens: m.tokens } : {}) }, parts: [{ type: "step-finish", id: `${m.id}#step-finish` }] } })
        const chosen = messages.find((m: any) => m.info.id === "msg_d1_selected")!
        const observed = v1.observeReadingCurrency(state, messages.filter((m: any) => m !== chosen).concat([chosen]), v1.selectProviderReading([chosen])!)
        assert.ok(observed, "v1 derives a currency for the selected reading")
        return { apiModelId: observed.identity.apiModelId, epoch: observed.epoch }
    }
    return { h, derived, complete: oracle(), withoutLate: oracle("msg_d1_late") }
}

for (const scenario of ["late-A", "late-B", "reopen"] as const)
for (const mode of ["index", "off", "miss"] as const)
test(`S2 recheck 3 D1: a reading stored after the restore selection's census (${scenario}), ${mode === "index" ? "index on" : mode === "off" ? "index off" : "on the miss retry"}, decides continuity as v1`, async (t) => {
    const { h, derived, complete, withoutLate } = await lateArrival(mode, scenario)
    t.diagnostic(JSON.stringify({ selectionViews: h.selectionViews, derived: derived.map((entry) => entry.data), complete, withoutLate }))
    try {
        if (scenario === "late-A") assert.deepEqual(withoutLate, complete, "CONTROL: a same-model late reading changes nothing in v1")
        else assert.notDeepEqual(withoutLate, complete, "PREMISE: the late reading changes v1's decision")
        assert.ok(derived.length >= 1, "PREMISE: the cold selection took the continuity branch")
        const last = derived.at(-1)!.data
        if (mode === "index") assert.equal(last.indexed, true, "PREMISE: served from the fresh index")
        if (mode === "off") assert.equal(last.indexed, false)
        if (mode === "miss") {
            assert.ok(derived.length >= 2 && derived[0].data.indexed === true && last.indexed === false, "PREMISE: an indexed attempt, then the full retry")
            assert.ok(h.services.rowIndex!.stats().fallbacks >= 1, "PREMISE: the record branch missed")
        }
        assert.deepEqual({ apiModelId: last.apiModelId, epoch: last.epoch }, complete, "the selection decides continuity as v1 over the complete stored domain")
    } finally { await h.close() }
})