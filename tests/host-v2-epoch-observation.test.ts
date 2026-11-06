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
import { beginIcmApplication, IcmV2ReadinessDeclined } from "../lib/host/v2/state-commit"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { handleQueueClear } from "../lib/commands/queue-clear"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { setup as accountingSetup, id, request, logger } from "./instruments/icm3-accounting-fixture"

const STALE = "Queued management was staged under a different ordinary counter epoch; queue retained."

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
 * prepared, here with an ICM application settling, so preRender and project decline (the owner shows failing).
 * project still carries the request's own model facts. `settleBeforePrepared` lets prepared pass its gate with
 * the kernel still holding the PREVIOUS request's preparation. */
async function declinedRequest(h: A3Fixture, warm: Awaited<ReturnType<A3Fixture["prepare"]>>, id: string,
    overrides: { model?: typeof model; apiModelID?: string } = {}, settleBeforePrepared = false) {
    const application = beginIcmApplication(h.context, h.sid, h.entry())
    const revision = h.core.drive.snapshot().revision
    const f = { ...warm.f, ...overrides, revision, reading: await h.reading() }
    await h.core.drive.preRender(f)
    assert.equal(h.core.drive.status().status, "failing", "fixture: the preparation itself was declined")
    await h.core.drive.project({ ...f, assistantMessageID: id as any, attempt: 0, request: EMPTY, sources: new Map() })
    if (settleBeforePrepared) application.finish()
    await h.core.drive.prepared({ sessionID: h.sid, assistantMessageID: id as any, attempt: 0, revision, boundary: f.model, request: EMPTY })
    application.finish()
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
        await assert.rejects(fresh.project({ ...t.f, assistantMessageID: id("cold"), attempt: 0, request: request([]), sources: new Map() }),
            IcmV2ReadinessDeclined, "fixture: the request is declined")
    } finally { application.finish() }
    const expected = await v1Observation(t.f.sessionID, id("cold"), t.f)
    assert.ok(expected)
    assert.deepEqual(t.slot.policy!.ordinaryRequestObservations.get(id("cold")), expected)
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
