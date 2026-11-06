import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, initialInputs, v1Input, usage } from "./host-v2-a3-phaseb-fixture"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"

/**
 * fu2 Q9 (director ruling: follow v1). v1 with context awareness off runs only the currency metadata
 * (V lib/hooks.ts updateContextUsage -> applyCurrencyMetadataOnly): no accumulation work is counted and
 * no anchor is captured, so its sidecar saves none (V persistence.ts effectiveAccumulationAnchor). 3.x
 * binds accounting with awareness forced on for the figure; it must still count nothing while the user's
 * setting is off, and turning awareness on after a restart must not fire a checkpoint for the off period.
 * Witness found by the fu1 review (Associate-GPT ses_e4f7a9753ffenJxhQVb4vZF938), made a test here.
 */
const MODEL = { providerID: "openai", id: "gpt-6.1-sol", api: { id: "gpt-6.1-sol" } }
const FIXTURE_MODEL = { providerID: MODEL.providerID, id: MODEL.id } as any
const change = (enabled: boolean) => (config: any) => {
    config.contextAwareness.enabled = enabled
    config.contextAwareness.thresholds.managementPhase = 0
}
const fields = (s: any) => ({ counter: s.accumulationCounter, anchor: s.accumulationAnchor, checkpoint: s.assessmentCheckpointActive })

async function v1Run(enabledAfterRestart: boolean) {
    const v1 = await pinnedV1(["lib/hooks.ts", "lib/state/reading-provenance.ts", "lib/accounting/registry.ts",
        "lib/accounting/legacy-body-counter.ts", "lib/state/persistence.ts"])
    const logger: any = { forSession: () => logger, ...Object.fromEntries(["info", "warn", "debug", "error"].map((x) => [x, () => {}])) }
    const configFor = (enabled: boolean) => {
        const config = v1.deepCloneConfig(v1.defaultConfig)
        Object.assign(config, { snapshots: "off", compactionAuto: false, manageNotification: "off" })
        Object.assign(config.contextAwareness, { enabled, mode: "optimize", modelModes: {},
            accumulationInterval: { optimize: 3000, cyclic: 0, compact: 3000 } })
        config.contextAwareness.thresholds.managementPhase = 0
        return config
    }
    const encode = (input: any) => {
        const message = v1Input(input)
        if (message.info.role === "user") Object.assign(message.info, { model: { providerID: MODEL.providerID, modelID: MODEL.id } })
        else Object.assign(message.info, { providerID: MODEL.providerID, modelID: MODEL.id })
        return message
    }
    const history: any[] = initialInputs().map(encode)
    history[3].info.tokens = usage(10000)
    const sid = history[0].info.sessionID
    const fresh = async () => {
        const state = v1.createSessionState(await v1.createOrdinaryCounterRegistry({ legacyCounter: v1.LEGACY_BODY_COUNTER, logger }))
        Object.assign(state, { sessionId: sid, agentName: "build", modelId: MODEL.id, modelContextLimit: 1000000,
            modelInputLimit: 1000000, modelLimitsFor: { providerId: MODEL.providerID, modelId: MODEL.id, apiModelId: MODEL.api.id } })
        state.contextAwareness.usableCapacity = 1000000
        return state
    }
    const prepFor = (state: any, config: any) => async (id: string) => {
        const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async () => ({}) } }
        const transform = v1.createChatMessageTransformHandler(client, new Map([[sid, state]]), logger, config)
        await transform({ sessionID: sid, responseID: id, purpose: "prompt", model: { providerID: MODEL.providerID, modelID: MODEL.id },
            notices: { requestOnly: "refuse", store: async () => "stored" } }, { messages: structuredClone(history) })
        await v1.createReadingProvenanceHandler(new Map([[sid, state]]))({ sessionID: sid, assistantMessageID: id, model: MODEL })
    }
    const off = await fresh(), prep = prepFor(off, configFor(false))
    await prep("msg_reading")
    history.push(encode({ id: "msg_fu2_off_first", type: "assistant", content: [{ type: "text", text: "new work" }],
        tokens: usage(20000), time: { created: 1000, completed: 1001 }, finish: "stop" }))
    await prep("msg_fu2_off_second")
    const saved = v1.effectiveAccumulationAnchor(off, logger)
    if (!enabledAfterRestart) return { off: fields(off), saved }
    // v1's restart restores only a saved anchor (V state.ts restoreFromPersistence): none was saved.
    assert.equal(saved, undefined, "PREMISE: v1 saved no anchor while awareness was off")
    const resumed = await fresh()
    await prepFor(resumed, configFor(true))("msg_fu2_on_restart")
    return { off: fields(off), saved, resumed: fields(resumed) }
}

async function nativeRun() {
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: 10000, model: FIXTURE_MODEL, change: change(false) })
    let snapshot: ReturnType<typeof h.core.drive.snapshot>, off: ReturnType<typeof fields>, saved: number | null
    try {
        await h.prepare("msg_fu2_off_first")
        await h.complete("msg_fu2_off_first", 20000, [{ type: "text", text: "new work" }], { finish: "stop" })
        await h.prepare("msg_fu2_off_second")
        off = fields(h.state())
        saved = decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state).accumulationAnchor
        snapshot = structuredClone(h.core.drive.snapshot())
    } finally { await h.close() }
    const resumed = await createA3Fixture({ snapshot: snapshot!, carrier: "refuse", model: FIXTURE_MODEL, change: change(true) })
    try {
        await resumed.prepare("msg_fu2_on_restart")
        return { off: off!, saved: saved!, resumed: fields(resumed.state()) }
    } finally { await resumed.close() }
}

test("fu2 Q9: with awareness off, native counts no accumulation work and saves no anchor, as pinned v1", async () => {
    const [v1, native] = [await v1Run(false), await nativeRun()]
    assert.deepEqual(v1.off, { counter: 0, anchor: undefined, checkpoint: false }, "PREMISE: pinned v1's awareness-off result")
    assert.deepEqual(native.off, v1.off, "the off-period work is not counted and no anchor is captured")
    assert.equal(native.saved, null, "no anchor reaches Core's saved state (v1 saves none)")
})

test("fu2 Q9: awareness turned on after a restart fires no checkpoint for the off-period work, as pinned v1", async (t) => {
    const [v1, native] = [await v1Run(true), await nativeRun()]
    t.diagnostic(JSON.stringify({ v1: v1.resumed, native: native.resumed }))
    assert.equal(v1.resumed!.checkpoint, false, "PREMISE: pinned v1 fires no checkpoint at the first enabled step")
    assert.deepEqual(native.resumed, v1.resumed, "the first enabled step after the restart matches v1")
})
