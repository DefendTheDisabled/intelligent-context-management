import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, initialInputs, v1Input, usage } from "./host-v2-a3-phaseb-fixture"
import { decodeIcmV2State, encodeIcmV2State, type IcmV2State } from "../lib/host/v2/state"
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

const cycleFields = (s: any) => ({ counter: s.accumulationCounter, anchor: s.accumulationAnchor,
    needsDerive: s.accumulationNeedsDerive, checkpoint: s.assessmentCheckpointActive,
    epoch: s.checkpointEpoch })

async function nativeOnOffOn() {
    const rows: any[] = []
    let h = await createA3Fixture({ carrier: "refuse", model: FIXTURE_MODEL as any, change: change(true) })
    let snapshot: any
    try {
        await h.prepare("msg_e1")
        await h.complete("msg_e1", 11000, [{ type: "text", text: "enabled work" }], { finish: "stop" })
        await h.prepare("msg_e2")
        rows.push({ stage: "on", ...cycleFields(h.state()), saved: decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state).accumulationAnchor })
        snapshot = structuredClone(h.core.drive.snapshot())
    } finally { await h.close() }
    h = await createA3Fixture({ carrier: "refuse", snapshot, model: FIXTURE_MODEL as any, change: change(false) })
    try {
        await h.prepare("msg_e3")
        rows.push({ stage: "off first", ...cycleFields(h.state()), saved: decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state).accumulationAnchor })
        await h.complete("msg_e3", 20000, [{ type: "text", text: "off work" }], { finish: "stop" })
        await h.prepare("msg_e4")
        rows.push({ stage: "off", ...cycleFields(h.state()), saved: decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state).accumulationAnchor })
        snapshot = structuredClone(h.core.drive.snapshot())
    } finally { await h.close() }
    h = await createA3Fixture({ carrier: "refuse", snapshot, model: FIXTURE_MODEL as any, change: change(true) })
    try {
        await h.prepare("msg_e5")
        rows.push({ stage: "on again", ...cycleFields(h.state()), saved: decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state).accumulationAnchor })
    } finally { await h.close() }
    return rows
}

async function v1OnOffOn() {
    const v1 = await pinnedV1(["lib/hooks.ts", "lib/state/reading-provenance.ts", "lib/accounting/registry.ts",
        "lib/accounting/legacy-body-counter.ts", "lib/state/persistence.ts"])
    const logger: any = { forSession: () => logger, ...Object.fromEntries(["info", "warn", "debug", "error"].map(x => [x, () => {}])) }
    const configFor = (enabled: boolean) => {
        const c = v1.deepCloneConfig(v1.defaultConfig)
        Object.assign(c, { snapshots: "off", compactionAuto: false, manageNotification: "off" })
        Object.assign(c.contextAwareness, { enabled, mode: "optimize", modelModes: {},
            accumulationInterval: { optimize: 3000, cyclic: 0, compact: 3000 } })
        c.contextAwareness.thresholds.managementPhase = 0
        return c
    }
    const encode = (input: any) => {
        const m = v1Input(input)
        if (m.info.role === "user") Object.assign(m.info, { model: { providerID: MODEL.providerID, modelID: MODEL.id } })
        else Object.assign(m.info, { providerID: MODEL.providerID, modelID: MODEL.id })
        return m
    }
    const history: any[] = initialInputs().map(encode)
    history[3].info.tokens = usage(10000)
    const sid = history[0].info.sessionID
    const fresh = async (restore = false) => {
        const s = v1.createSessionState(await v1.createOrdinaryCounterRegistry({ legacyCounter: v1.LEGACY_BODY_COUNTER, logger }))
        Object.assign(s, { sessionId: sid, agentName: "build", modelId: MODEL.id, modelContextLimit: 1000000,
            modelInputLimit: 1000000, modelLimitsFor: { providerId: MODEL.providerID, modelId: MODEL.id, apiModelId: MODEL.api.id } })
        s.contextAwareness.usableCapacity = 1000000
        if (restore) assert.ok(await v1.restoreFromPersistence(s, sid, logger, history), "actual v1 sidecar restore")
        return s
    }
    const prep = async (s: any, enabled: boolean, id: string) => {
        const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async () => ({}) } }
        await v1.createChatMessageTransformHandler(client, new Map([[sid, s]]), logger, configFor(enabled))({ sessionID: sid,
            responseID: id, purpose: "prompt", model: { providerID: MODEL.providerID, modelID: MODEL.id },
            notices: { requestOnly: "refuse", store: async () => "stored" } }, { messages: structuredClone(history) })
        await v1.createReadingProvenanceHandler(new Map([[sid, s]]))({ sessionID: sid, assistantMessageID: id, model: MODEL })
    }
    const add = (id: string, total: number, created: number) => history.push(encode({ id, type: "assistant",
        content: [{ type: "text", text: "work" }], tokens: usage(total), time: { created, completed: created + 1 }, finish: "stop" }))
    const rows: any[] = []
    let s = await fresh()
    await prep(s, true, "msg_reading") // same genuine initial API observation as createA3Fixture
    await prep(s, true, "msg_e1"); add("msg_e1", 11000, 1000); await prep(s, true, "msg_e2")
    rows.push({ stage: "on", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    assert.equal(await v1.saveSessionState(s, logger, history), true)
    s = await fresh(true)
    await prep(s, false, "msg_e3")
    rows.push({ stage: "off first", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    add("msg_e3", 20000, 2000); await prep(s, false, "msg_e4")
    rows.push({ stage: "off", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    assert.equal(await v1.saveSessionState(s, logger, history), true)
    s = await fresh(true)
    await prep(s, true, "msg_e5")
    rows.push({ stage: "on again", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    return rows
}

// Review finding (fresh Associate-GPT ses_e4eddb803ffe8KDt79G74aWAYc): v1 keeps a saved anchor through an
// off period (its restore re-establishes the accepted binding, so the resume is not unestablished) and
// derives against it at the first enabled step. Real v1 sidecar save/restore against two 3.x restarts.
test("fu2 Q9: awareness on, then off, then on across two restarts keeps and derives the saved anchor, as pinned v1", async (t) => {
    const v1 = await v1OnOffOn(), native = await nativeOnOffOn()
    t.diagnostic(JSON.stringify({ v1, native }))
    assert.equal(v1[3].checkpoint, true, "PREMISE: pinned v1 derives the off-period work against the saved anchor")
    assert.deepEqual(native, v1)
})

test("fu2 Q9: the first awareness-off step after a restart keeps the saved anchor pending, as pinned v1", async (t) => {
    const v1 = await v1OnOffOn(), native = await nativeOnOffOn()
    t.diagnostic(JSON.stringify({ v1: v1[1], native: native[1] }))
    assert.deepEqual(v1[1].stage, "off first")
    assert.equal(v1[1].saved, 10000, "PREMISE: pinned v1 still saves the earlier anchor")
    assert.deepEqual(native[1], v1[1], "an unestablished resume is not a currency reset while awareness is off")
})

// R-92 x fu2 (director, 7cd83e67 join): v1 derives from a saved anchor only when the saved binding, its epoch and
// the counter agree (V lib/state/state.ts:782-791 @7e205dda: boundCurrentArithmetic); otherwise it zeroes the
// counter, drops the anchor and owes a re-anchor. So an invalid or foreign binding leaves no restorable anchor,
// with awareness on or off after the restart. Native restores through restoreSavedCurrency (host/v2/lifecycle.ts).
type Evidence = "valid (CONTROL)" | "foreign (R-50)" | "absent"
const FOREIGN = "ses_foreign"

async function v1Restart(evidence: Evidence, enabledAfter: boolean) {
    const v1 = await pinnedV1(["lib/hooks.ts", "lib/state/reading-provenance.ts", "lib/accounting/registry.ts",
        "lib/accounting/legacy-body-counter.ts", "lib/state/persistence.ts"])
    const logger: any = { forSession: () => logger, ...Object.fromEntries(["info", "warn", "debug", "error"].map((x) => [x, () => {}])) }
    const configFor = (enabled: boolean) => {
        const c = v1.deepCloneConfig(v1.defaultConfig)
        Object.assign(c, { snapshots: "off", compactionAuto: false, manageNotification: "off" })
        Object.assign(c.contextAwareness, { enabled, mode: "optimize", modelModes: {},
            accumulationInterval: { optimize: 3000, cyclic: 0, compact: 3000 } })
        c.contextAwareness.thresholds.managementPhase = 0
        return c
    }
    const encode = (input: any) => {
        const m = v1Input(input)
        if (m.info.role === "user") Object.assign(m.info, { model: { providerID: MODEL.providerID, modelID: MODEL.id } })
        else Object.assign(m.info, { providerID: MODEL.providerID, modelID: MODEL.id })
        return m
    }
    const history: any[] = initialInputs().map(encode)
    history[3].info.tokens = usage(10000)
    const sid = history[0].info.sessionID
    const fresh = async (restore = false) => {
        const s = v1.createSessionState(await v1.createOrdinaryCounterRegistry({ legacyCounter: v1.LEGACY_BODY_COUNTER, logger }))
        Object.assign(s, { sessionId: sid, agentName: "build", modelId: MODEL.id, modelContextLimit: 1000000,
            modelInputLimit: 1000000, modelLimitsFor: { providerId: MODEL.providerID, modelId: MODEL.id, apiModelId: MODEL.api.id } })
        s.contextAwareness.usableCapacity = 1000000
        if (restore) assert.ok(await v1.restoreFromPersistence(s, sid, logger, history), "actual v1 sidecar restore")
        return s
    }
    const prep = async (s: any, enabled: boolean, id: string) => {
        const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async () => ({}) } }
        await v1.createChatMessageTransformHandler(client, new Map([[sid, s]]), logger, configFor(enabled))({ sessionID: sid,
            responseID: id, purpose: "prompt", model: { providerID: MODEL.providerID, modelID: MODEL.id },
            notices: { requestOnly: "refuse", store: async () => "stored" } }, { messages: structuredClone(history) })
        await v1.createReadingProvenanceHandler(new Map([[sid, s]]))({ sessionID: sid, assistantMessageID: id, model: MODEL })
    }
    const add = (id: string, total: number, created: number) => history.push(encode({ id, type: "assistant",
        content: [{ type: "text", text: "work" }], tokens: usage(total), time: { created, completed: created + 1 }, finish: "stop" }))
    const rows: any[] = []
    let s = await fresh()
    await prep(s, true, "msg_reading")
    await prep(s, true, "msg_e1"); add("msg_e1", 11000, 1000); await prep(s, true, "msg_e2")
    rows.push({ stage: "on", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    // The evidence the sidecar carries across the restart: v1's saver writes whatever binding the state holds.
    if (evidence === "foreign (R-50)") s.acceptedReadingBinding = { ...s.acceptedReadingBinding, sessionId: FOREIGN }
    if (evidence === "absent") s.acceptedReadingBinding = null
    assert.equal(await v1.saveSessionState(s, logger, history), true)
    s = await fresh(true)
    rows.push({ stage: "restored", anchor: s.accumulationAnchor, needsDerive: s.accumulationNeedsDerive,
        needsReset: s.accumulationAnchorNeedsReset, bound: s.ordinaryCounterEpoch !== null })
    await prep(s, enabledAfter, "msg_e3")
    rows.push({ stage: "after first", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    add("msg_e3", 20000, 2000); await prep(s, enabledAfter, "msg_e4")
    rows.push({ stage: "after next", ...cycleFields(s), saved: v1.effectiveAccumulationAnchor(s, logger) })
    return rows
}

async function nativeRestart(evidence: Evidence, enabledAfter: boolean) {
    const rows: any[] = []
    // K-8 writes `null` for "no anchor saved", where v1's effectiveAccumulationAnchor returns undefined.
    const savedAnchor = async (h: any) => decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state).accumulationAnchor ?? undefined
    let h = await createA3Fixture({ carrier: "refuse", model: FIXTURE_MODEL as any, change: change(true) })
    let snapshot: any
    try {
        await h.prepare("msg_e1")
        await h.complete("msg_e1", 11000, [{ type: "text", text: "enabled work" }], { finish: "stop" })
        await h.prepare("msg_e2")
        rows.push({ stage: "on", ...cycleFields(h.state()), saved: await savedAnchor(h) })
        snapshot = structuredClone(h.core.drive.snapshot())
    } finally { await h.close() }
    const state: IcmV2State = decodeIcmV2State(snapshot.state)
    assert.ok(state.readingBinding, "PREMISE: the process before the restart saved its binding")
    const edited: IcmV2State = evidence === "foreign (R-50)"
        ? { ...state, readingBinding: { ...state.readingBinding, binding: { ...state.readingBinding.binding, sessionId: FOREIGN } } }
        : evidence === "absent" ? { ...state, readingBinding: null } : state
    h = await createA3Fixture({ carrier: "refuse", snapshot: { ...snapshot, state: encodeIcmV2State(edited) },
        model: FIXTURE_MODEL as any, change: change(enabledAfter) })
    try {
        // The restored entry, observed before its first preparation consumes it (the owner's lifecycle reader).
        const restored = { anchor: undefined as any, needsDerive: undefined as any, needsReset: undefined as any, bound: undefined as any }
        const reader = h.services.reader, restore = reader.restore.bind(reader)
        reader.restore = async (id: any, entry: any, ...rest: any[]) => {
            await (restore as any)(id, entry, ...rest)
            Object.assign(restored, { anchor: entry.policy.accumulationAnchor, needsDerive: entry.policy.accumulationNeedsDerive,
                needsReset: entry.policy.accumulationAnchorNeedsReset, bound: entry.policy.ordinaryCounterEpoch !== null })
        }
        await h.prepare("msg_e3")
        rows.push({ stage: "restored", ...restored })
        rows.push({ stage: "after first", ...cycleFields(h.state()), saved: await savedAnchor(h) })
        await h.complete("msg_e3", 20000, [{ type: "text", text: "work" }], { finish: "stop" })
        await h.prepare("msg_e4")
        rows.push({ stage: "after next", ...cycleFields(h.state()), saved: await savedAnchor(h) })
    } finally { await h.close() }
    return rows
}

for (const evidence of ["valid (CONTROL)", "foreign (R-50)", "absent"] as const)
for (const enabledAfter of [true, false])
test(`fu2 x R-92: a restart whose saved binding is ${evidence}, awareness ${enabledAfter ? "on" : "off"} after it, restores v1's anchor`, async (t) => {
    const v1 = await v1Restart(evidence, enabledAfter), native = await nativeRestart(evidence, enabledAfter)
    t.diagnostic(JSON.stringify({ v1, native }))
    const trusted = evidence === "valid (CONTROL)"
    assert.deepEqual(v1[1], trusted
        ? { stage: "restored", anchor: 10000, needsDerive: true, needsReset: false, bound: true }
        : { stage: "restored", anchor: undefined, needsDerive: false, needsReset: true, bound: false },
        "PREMISE: pinned v1 keeps a saved anchor only with its trusted binding")
    assert.deepEqual(native, v1)
})