/** fu1 F2 - awareness off (`contextAwareness.enabled: false`, overflow protection on) through the
 * floor. v1 supports this "overflow-only" configuration: no status or phase line, but the
 * transport floor still projects, withholds and opens its overflow phase.
 *
 * The oracle is the PINNED full v1 transform (`loadA3V1`, pin 92e6c4f), driven as
 * host-v2-postfloor-disposition's fresh-overflow witness drives it; the native side is the actual
 * C0 assembly/Core fixture (`createA3Fixture`). Both are given the same history, usage, window and
 * overflow settings, and no expected value is written by hand: every assertion compares native
 * with what pinned v1 produced, or each side with itself.
 *
 * Not compared: the projected FIGURE across sides. Native projects the actual final request
 * (including its own request-only tail under allow), while v1 budgets a flat future-injection
 * allowance and per-message tag budget, so the two figures differ with awareness on as well
 * (R70's disclosed approximation). Awareness must instead leave each side's own figure unchanged,
 * which is checked under refuse, where neither side's request carries request-only text.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { loadA3V1 } from "./host-v2-a3-v1"
import { createA3Fixture, initialInputs, v1Input, usage, tool } from "./host-v2-a3-phaseb-fixture"

type Carrier = "allow" | "refuse"
const MODEL = { providerID: "openai", id: "gpt-6.1-sol", api: { id: "gpt-6.1-sol" } }
const GROWTH = "new recoverable evidence ".repeat(10000)
/** The model-visible surfaces awareness governs, and the floor's own. */
const SURFACES = {
    status: /ICM · \[context:/,
    phase: /ICM · MANAGEMENT PHASE/,
    directive: /ICM · OVERFLOW-THRESHOLD/,
    topology: /<context-topology>/,
}
const surfaces = (text: string) => Object.fromEntries(Object.entries(SURFACES).map(([name, pattern]) => [name, pattern.test(text)]))

interface Run {
    floor: { reason: unknown; active: boolean; withheld: string[]; outcome: unknown; projected: unknown; text: string }
    seen: { entry: boolean; directive: boolean }
    close: { active: boolean; directive: boolean }
}

async function pinned(carrier: Carrier, enabled: boolean): Promise<Run> {
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.equal(root?.replaceAll("\\", "/").replace(/\/$/, ""),
        "C:/ai-work/DTD/context-management/intelligent-context-management", "explicit untouched oracle required")
    const oracle = await loadA3V1(root!)
    const inputs: any[] = initialInputs()
    inputs[3] = { ...inputs[3], tokens: usage(70000) }
    const encode = (input: any) => {
        const row = v1Input(input)
        if (row.info.role === "user") Object.assign(row.info, { model: { providerID: MODEL.providerID, modelID: MODEL.id } })
        else Object.assign(row.info, { providerID: MODEL.providerID, modelID: MODEL.id })
        return row
    }
    const history = inputs.map(encode), sid = history[0].info.sessionID
    const config = oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig)
    Object.assign(config, { snapshots: "off", compactionAuto: false, manageNotification: "off" })
    Object.assign(config.contextAwareness, { enabled, mode: "optimize", modelModes: {}, stepProtection: 0,
        accumulationInterval: { optimize: 3000, cyclic: 0, compact: 3000 }, assessmentStepLimit: 3,
        thresholds: { advisory: 0, managementPhase: 90, critical: 0 } })
    Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 4000, operationalRoom: 1000, excludedTools: [] })
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    config.tools.settings.protectedTools = []
    const logger: any = { forSession: () => logger, saveContextSnapshot: async () => {},
        ...Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, () => {}])) }
    const state = oracle.factory.createSessionState(await oracle.registry({ legacyCounter: oracle.legacyCounter, logger }))
    Object.assign(state, { sessionId: sid, agentName: "build", modelId: MODEL.id, modelContextLimit: 100000,
        modelInputLimit: 100000, modelLimitsFor: { providerId: MODEL.providerID, modelId: MODEL.id, apiModelId: MODEL.api.id } })
    // The small oracle has no model catalogue client: the same host capacity fact as the C0 fixture.
    state.contextAwareness.usableCapacity = 100000
    const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async () => ({}) } }
    const transform = oracle.transform(client, new Map([[sid, state]]), logger, config)
    const writes: any[] = [], waiting = new Map<string, any>()
    const prepare = async (id: string) => {
        for (const [key, notice] of waiting) if (!notice.presented) {
            notice.presented = true
            history.push(encode({ id: notice.id, type: "synthetic", text: notice.text,
                time: { created: 450 + history.length }, metadata: { stored_notice: { producer: "icm", key, kind: "event" } } }))
        }
        const output = { messages: structuredClone(history) }, before = writes.length
        await transform({ sessionID: sid, responseID: id, purpose: "prompt",
            model: { providerID: MODEL.providerID, modelID: MODEL.id }, notices: { requestOnly: carrier,
                store: async (input: any) => { writes.push(input); if (waiting.has(input.key)) return "existing"
                    waiting.set(input.key, { id: `msg_notice_${waiting.size}`, text: input.text }); return "stored" } } }, output)
        await oracle.prepared(state, id, MODEL)
        return carrier === "refuse" ? writes.slice(before).map((w) => w.text).join("\n") : output.messages
            .flatMap((message: any) => message.parts.filter((part: any) => part.type === "text").map((part: any) => part.text)).join("\n")
    }
    await oracle.prepared(state, "msg_reading", MODEL)
    history.push(encode({ id: "msg_z_overflow_growth", type: "assistant", content: [tool("call_entry_growth", GROWTH)],
        time: { created: 450, completed: 451 }, finish: "tool-calls" }))
    const floorText = await prepare("msg_z_overflow_floor")
    const floor = { reason: state.phaseReason, active: state.contextAwareness.managementPhaseActive,
        withheld: [...state.overflowWithheldOutputs.keys()].sort(), outcome: state.lastOverflowProjection?.outcome,
        projected: state.lastOverflowProjection?.projectedTokens, text: floorText }
    const seenText = await prepare("msg_z_overflow_seen")
    const seen = { entry: state.managementPhaseEntryThisStep, directive: SURFACES.directive.test(seenText) }
    history.push(encode({ id: "msg_z_overflow_seen", type: "assistant", content: [{ type: "text", text: "done" }],
        time: { created: 510, completed: 511 }, finish: "stop", tokens: usage(70000) }))
    const closeText = await prepare("msg_z_overflow_closed")
    return { floor, seen, close: { active: state.contextAwareness.managementPhaseActive, directive: SURFACES.directive.test(closeText) } }
}

async function native(carrier: Carrier, enabled: boolean): Promise<Run & { premise: { overTrigger: boolean; accepted: unknown } }> {
    const h = await createA3Fixture({ carrier, initialTotal: 70000, model: { providerID: MODEL.providerID, id: MODEL.id } as any,
        change(config) {
            config.contextAwareness.enabled = enabled
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 4000
            config.contextAwareness.overflowProtection.operationalRoom = 1000
        } })
    try {
        h.window(100000)
        // Everything this row presents: the allow tail, or every stored write for the row (draft and
        // floor suffix), which is what the model sees for it either way.
        const text = (prepared: any, row: string) => carrier === "allow" ? prepared.tail.join("\n")
            : h.writes.filter((w: any) => w.key === `prep:${row}` || w.key === `prep:${row}:floor`).map((w: any) => w.text).join("\n")
        await h.complete("msg_z_overflow_growth", undefined, [tool("call_entry_growth", GROWTH)])
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false })
        const accepted = (await h.floor(before)).floor.accepted
        const after = await h.prepare("msg_z_overflow_floor", 0, { promote: false })
        const state = h.state()
        const floor = { reason: state.phaseReason, active: state.contextAwareness.managementPhaseActive,
            withheld: [...state.overflowWithheldOutputs.keys()].sort(), outcome: state.lastOverflowProjection?.outcome,
            projected: state.lastOverflowProjection?.projectedTokens, text: text(after, "msg_z_overflow_floor") }
        const seenPrepared = await h.prepare("msg_z_overflow_seen")
        const seen = { entry: state.managementPhaseEntryThisStep, directive: SURFACES.directive.test(text(seenPrepared, "msg_z_overflow_seen")) }
        await h.complete("msg_z_overflow_seen", 70000, [{ type: "text", text: "done" }], { finish: "stop" })
        const closed = await h.prepare("msg_z_overflow_closed")
        return { floor, seen, close: { active: state.contextAwareness.managementPhaseActive,
            directive: SURFACES.directive.test(text(closed, "msg_z_overflow_closed")) },
            premise: { overTrigger: before.projection.overTrigger, accepted } }
    } finally { await h.close() }
}

/** One run per (side, carrier, awareness), shared by the cases below. */
const runs = new Map<string, Promise<any>>()
const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    if (!runs.has(key)) runs.set(key, run())
    return runs.get(key)!
}
const v1Run = (carrier: Carrier, enabled: boolean) => once(`v1:${carrier}:${enabled}`, () => pinned(carrier, enabled))
const nativeRun = (carrier: Carrier, enabled: boolean) => once(`native:${carrier}:${enabled}`, () => native(carrier, enabled))

for (const carrier of ["allow", "refuse"] as const) {
    test(`fu1 F2 awareness off (${carrier}): the native floor projects, withholds and opens its overflow phase as pinned v1 does, with no status or phase line`, async () => {
        // Sequential: the native fixture sets a process-wide host tool binding for its lifetime.
        const v1 = await v1Run(carrier, false), v2 = await nativeRun(carrier, false)
        const v1On = await v1Run(carrier, true), v2On = await nativeRun(carrier, true)
        // PREMISE: the actual final request crossed the transport trigger and Core accepted the floor.
        assert.equal(v2.premise.overTrigger, true)
        assert.equal(v2.premise.accepted, "commit")
        // The floor itself, with awareness off: same withholding, outcome and overflow phase.
        assert.deepEqual(v2.floor.withheld, v1.floor.withheld)
        assert.ok(v1.floor.withheld.length > 0, "PREMISE: pinned v1 really withheld with awareness off")
        assert.equal(v2.floor.outcome, v1.floor.outcome)
        assert.equal(v2.floor.reason, v1.floor.reason)
        assert.equal(v2.floor.active, v1.floor.active)
        // The model-visible surfaces of that row, off and (control) on.
        assert.deepEqual(surfaces(v2.floor.text), surfaces(v1.floor.text), "awareness-off surfaces match pinned v1")
        assert.deepEqual(surfaces(v2On.floor.text), surfaces(v1On.floor.text), "CONTROL: awareness-on surfaces match too")
        // DISCRIMINATION: the instrument above sees a status and phase line when there is one, so
        // its agreement with awareness off is not two blind matches.
        assert.equal(surfaces(v1On.floor.text).status && surfaces(v1On.floor.text).phase, true)
        assert.equal(surfaces(v1.floor.text).status || surfaces(v1.floor.text).phase, false)
        // Awareness off leaves the floor's figure alone on each side (refuse: no request-only text).
        if (carrier === "refuse") {
            assert.equal(v1.floor.projected, v1On.floor.projected)
            assert.equal(v2.floor.projected, v2On.floor.projected)
        }
        // With awareness off neither side's phase lifecycle closes the overflow phase on the next
        // genuine reading (v1's exit runs only in its enabled accounting); with it on, both do.
        assert.equal(v2.close.active, v1.close.active)
        assert.equal(v2On.close.active, v1On.close.active)
        assert.notEqual(v1.close.active, v1On.close.active, "PREMISE: awareness actually changes the close")
    })

    test(`fu1 F2 awareness off (${carrier}): the overflow entry directive is not repeated on later requests`, {
        todo: "DIVERGENCE (fu1-o ledger): native keeps managementPhaseEntryThisStep true after the floor row because only " +
            "reconcileIcmV2Phases (host/v2/phases.ts) recomputes it and driver-services.ts reconcile calls that only with " +
            "awareness on; pinned v1 recomputes it every transform (V lib/hooks.ts:2982-2983). Fix belongs to driver-services.ts.",
    }, async () => {
        const v1 = await v1Run(carrier, false), v2 = await nativeRun(carrier, false)
        assert.equal(v1.seen.entry, false, "PREMISE: pinned v1 retires the entry flag on the next transform")
        assert.equal(v2.seen.entry, v1.seen.entry)
        assert.equal(v2.seen.directive, v1.seen.directive)
        assert.equal(v2.close.directive, v1.close.directive)
    })
}
