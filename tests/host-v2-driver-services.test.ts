import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message, LLMRequest } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import { createIcmV2DriverServices, IcmV2RestoreSelectionRefusal } from "../lib/host/v2/driver-services"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { createIcmV2RequestDriver, type IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import { createIcmV2Observation } from "../lib/host/v2/observation"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { accumulationAnchorFor, decodeIcmV2State, encodeIcmV2State, readingBindingFor } from "../lib/host/v2/state"
import { getCapacityFigure } from "../lib/state/context-count"
import type { ContextDomain, PreRenderFacts, Reading } from "../lib/host/v2/owner-contract"
import type { AppliedEffectsRecord, StagedOperation } from "../lib/state/types"
import type { ManageToolContext } from "../lib/tools/types"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { createPruneTool } from "../lib/tools/prune"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression"
import { loadContextRuntime } from "../lib/host/v2/capability"
import { V2_HOST_BINDING, V1_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { O200K_BODY_PROFILE_ID } from "../lib/accounting/model-registrations"
import { buildOverflowDirectiveText } from "../lib/messages/overflow-protection"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover"

import { id, usage, model, body, row, initialRows, request, harness } from "./host-v2-services-fixture"
import { createA3Fixture, initialInputs, tool as a3Tool } from "./host-v2-a3-phaseb-fixture"

for (const retired of [true, false])
test(`P2 cold retirement: warm equals cold for the same reading and request (${retired ? "content-changed" : "no retirement"})`, async () => {
    let h = await harness()
    try {
        const first = await h.prepare(), core = h.core
        if (retired) {
            const view = await core.domain.view(SESSION, { presented: false })
            const result = await core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [{
                id: "cold_retirement_body", kind: "replace", field: "tool.output",
                target: { messageID: id("body"), callID: "call_read" }, value: "short observed body",
            }] })
            assert.ok(result.ok)
        }
        const measured = await core.domain.view(SESSION, { presented: false })
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: h.reading.assistantMessageID,
            attempt: 1, revision: measured.revision, boundary: first.model, request: request([]) })
        core.drive.reading({ assistantMessageID: h.reading.assistantMessageID, tokens: usage() })
        const reading = (await core.domain.readings(SESSION, {})).find((value) => value.assistantMessageID === h.reading.assistantMessageID)!
        assert.ok(reading.seq > measured.enrolledSeq!, "this is an admitted current-enrollment reading, not R88's full-view fallback")
        await h.prepare(reading)
        if (retired) await core.drive.retire(["cold_retirement_body"])
        const event = h.event("cold_retirement_next")
        // Reuse these exact canonical messages and Sources across activation; no
        // result-dependent request or fake restoration amount is supplied.
        const native = { ...request(event.messages), system: event.system }, sources = h.sources(event)
        const observe = async () => {
            const facts = await h.prepare(reading), entry = h.owner.sessions.get(SESSION)!
            const projected = await h.owner.registration.hooks.project({ ...facts,
                assistantMessageID: event.assistantMessageID!, attempt: 0, request: native, sources })
            assert.equal(h.services.accounting.getFrame(SESSION)!.counter.kind, "bytelen")
            return { projected, restorations: structuredClone(entry.accounting!.restorations),
                enrollment: entry.accounting!.enrolledSeq, revision: entry.accounting!.expectedRevision }
        }
        const warm = await observe(), durable = core.drive.snapshot()
        assert.equal(warm.restorations?.length, retired ? 1 : 0)
        if (retired) assert.ok(warm.projected.figure > 20_000, "the real warm pricer includes the exposed body")
        else assert.ok(warm.projected.figure < 11_000, "no restoration debt is manufactured")
        await h.close()
        h = await harness(undefined, { core, reading })
        const cold = await observe()
        assert.deepEqual(cold, warm, "COLD_RETIREMENT_PROJECTION_EQUAL")
        assert.deepEqual(core.drive.snapshot(), durable, "activation and projection leave the same durable state intact")
    } finally { await h.close() }
})

test("Phase B real services: C0 lifecycle entry, R58 same-view policy/transport figure, D stays the anchor currency", async () => {
    const h = await harness()
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(SESSION)!, policy = entry.policy!
        assert.equal(h.services.getState(SESSION), policy)
        assert.equal(policy.ordinaryCounters, h.ordinaryCounters)
        assert.equal(Object.keys(policy).includes("ordinaryCounters"), false)
        const e = h.event("same_view", "post-anchor growth ".repeat(200))
        const before = [...e.messages], system = e.system[0]
        const render = await h.services.reconcile(e, f, entry, { isNewTurn: false })
        const n = getCapacityFigure(policy)!
        const p = await h.services.accounting.project({ ...f, assistantMessageID: e.assistantMessageID!, attempt: 0,
            revision: entry.accounting!.expectedRevision, request: { ...request(e.messages), system: e.system }, sources: h.sources(e) })
        assert.equal(p.figure, n.count)
        assert.ok(p.figure > 10000)
        assert.equal(policy.contextAwareness.lastTokenCount, 10000, "projection N/P must not replace the kernel's D")
        assert.equal(policy.accumulationNeedsDerive, false, "this is live accumulation, not restart derivation")
        assert.notEqual(policy.accumulationAnchor, undefined, "the ordinary kernel established an actual anchor")
        assert.equal(render.accumulationAnchor, Math.max(0, 10000 - policy.accumulationCounter))
        assert.equal(render.accumulationAnchor, accumulationAnchorFor(policy, 10000))
        assert.notEqual(accumulationAnchorFor(policy, 10000), accumulationAnchorFor(policy, p.figure),
            "the helper results themselves differ; neither a saved-anchor nor a null-anchor fallback masks D/N")
        assert.notEqual(render.accumulationAnchor, accumulationAnchorFor(policy, p.figure))
        assert.equal(e.system[0], system)
        before.forEach((message, index) => assert.equal(e.messages[index], message))
        assert.equal(render.topology, undefined)
    } finally { await h.close() }
})

test("Phase B real services: no-base uses M2a's 0/null convention and does not synthesize checkpoint progress", async () => {
    const h = await harness()
    try {
        // Explicit zero-usage reading produces the no-base path without the default parameter
        // selecting the harness's valid bound reading instead.
        const none = { ...h.reading, tokens: { ...usage(), input: 0, output: 0 } }
        const f = await h.prepare(none), entry = h.owner.sessions.get(SESSION)!, e = h.event("no_base")
        const result = await h.services.reconcile(e, f, entry, { isNewTurn: false })
        assert.equal(entry.policy!.contextAwareness.lastTokenCount, null)
        assert.equal(entry.policy!.nextRequestEstimate, null)
        assert.equal(entry.policy!.accumulationCounter, 0)
        assert.equal(result.accumulationAnchor, null)
        assert.equal(await h.services.accounting.policyFigure(SESSION, request(e.messages)), null)
        assert.deepEqual(await h.services.accounting.project({ ...f, assistantMessageID: e.assistantMessageID!, attempt: 0,
            revision: entry.accounting!.expectedRevision, request: request(e.messages), sources: h.sources(e) }), { figure: 0, overTrigger: false })
    } finally { await h.close() }
})

test("Phase B real services: a qualified GPT reading uses the real activation registry, not lifecycle's legacy default", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const gpt = { providerID: "openai", id: "gpt-6.1-sol" } as typeof model
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "gpt_reading", "assistant", { model: gpt,
            content: [{ type: "text", text: "GPT findings" }], tokens: usage() }))
        const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("gpt_reading"), attempt: 0,
            revision, boundary: gpt, request: request([]) })
        h.core.drive.reading({ assistantMessageID: id("gpt_reading"), tokens: usage() })
        const reading = (await h.context.readings(SESSION, {})).find((value) => value.assistantMessageID === id("gpt_reading"))!
        const f = { ...facts(revision), model: gpt, apiModelID: gpt.id, reading,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        await h.services.preRender(f)
        const policy = h.services.getState(SESSION)
        assert.equal(activeOrdinaryCounter(policy).profileId, O200K_BODY_PROFILE_ID)
        const e = { ...h.event("gpt_next"), model: gpt }
        e.messages.push({ id: id("gpt_reading"), role: "assistant", content: [{ type: "text", text: "GPT findings" }] })
        await h.services.reconcile(e, f, h.owner.sessions.get(SESSION)!, { isNewTurn: false })
        assert.equal(activeOrdinaryCounter(policy).profileId, O200K_BODY_PROFILE_ID)
        assert.equal(policy.contextAwareness.lastTokenCount, 10000)
    } finally { await h.close() }
})

test("Phase B real services: ordinary warm reads are bounded; request driver admits one actual policy step per assistant ID", async () => {
    const h = await harness()
    try {
        await h.prepare()
        await h.prepare() // settle the initial template/K8 revision before measuring a warm path
        h.clearCalls()
        await h.prepare()
        // prepare's direct fake view is deliberately not instrumented.
        assert.equal(h.calls.view, 0)
        assert.equal(h.policyReads(), 0)
        assert.equal(h.calls.readings, 0)
        assert.equal(h.calls.targetedBodies, 1, "the real reading's timestamp/model is one targeted raw read")
        const entry = h.owner.sessions.get(SESSION)!
        const currencySerial = entry.policy!.accumulationZeroing?.serial ?? 0
        await h.driver.context(h.event("row_one"))
        const epoch = entry.policy!.checkpointEpoch, steps = entry.policy!.assessmentStepCounter
        await h.driver.context(h.event("row_one"))
        assert.equal(h.reconciles(), 1)
        assert.equal(entry.policy!.checkpointEpoch, epoch)
        assert.equal(entry.policy!.assessmentStepCounter, steps)
        assert.equal(entry.policy!.accumulationZeroing?.serial ?? 0, currencySerial, "the phase adapter must not re-emit the applier's currency zeroing")
        await h.driver.context(h.event("row_two"))
        assert.equal(h.reconciles(), 2, "unchanged usage is not a response-row clock")
    } finally { await h.close() }
})

test("Phase B real services: accounting preRender preserves the requestContext object owned by the driver", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const policy = h.services.getState(SESSION), identity = policy.requestContext
        await h.prepare()
        // Intentionally exposes the incoming M2a replacement; the parent must make the
        // small Object.assign repair, not a service wrapper that hides the invariant break.
        assert.equal(policy.requestContext, identity)
    } finally { await h.close() }
})

test("Phase B real services: every management render reads fresh once; post-floor render spends no phase clock", async () => {
    const h = await harness()
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(SESSION)!, e = h.event("management")
        entry.policy!.contextAwareness.managementPhaseActive = true // phase setup, never a supplied figure
        observeManagementTools(e, entry.policy!, h.config)
        h.clearCalls()
        await h.services.reconcile(e, f, entry, { isNewTurn: false })
        assert.equal(h.policyReads(), 1)
        assert.equal(h.calls.view, 1)
        assert.ok(entry.policy!.observationSpine)
        const steps = entry.policy!.stepsSinceManagement, counter = entry.policy!.accumulationCounter
        const epoch = entry.policy!.checkpointEpoch
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "new_evidence", "user", { text: "new storage evidence, absent from the previous render" }))
        h.clearCalls()
        const refreshed = await h.services.renderAfterFloor(e, f, entry)
        assert.equal(h.policyReads(), 1)
        assert.equal(h.calls.view, 1)
        assert.ok(refreshed.messages.some((message) => message.info.id === id("new_evidence")))
        assert.ok(refreshed.topology?.includes("context-topology"))
        assert.equal(entry.policy!.stepsSinceManagement, steps)
        assert.equal(entry.policy!.accumulationCounter, counter)
        assert.equal(entry.policy!.checkpointEpoch, epoch)
    } finally { await h.close() }
})

test("Phase B real services: checkpoint topology uses genuine reading growth, only on opening and only when configured", async () => {
    for (const enabled of [true, false]) {
        const h = await harness((config) => {
            config.contextAwareness.topologyAtCheckpoint = enabled
            config.contextAwareness.accumulationInterval.optimize = 1000
        })
        try {
            await h.prepare()
            // The first fixture usage predates an ICM policy slot. Give its genuine Core
            // preparation a forward model observation too, so the next usage is SAME currency,
            // not the legitimate null-api -> observed-api transition that zeroes accumulation.
            const firstRevision = (await h.core.domain.view(SESSION, { presented: false })).revision
            await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
                revision: firstRevision, boundary: model, request: request([]) })
            const firstReading = (await h.context.readings(SESSION, {})).find((value) => value.assistantMessageID === id("reading"))!
            const first = await h.prepare(firstReading), entry = h.owner.sessions.get(SESSION)!
            await h.services.reconcile(h.event("before_checkpoint"), first, entry, { isNewTurn: false })
            const tokens = { ...usage(), input: 11999 }
            h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "later_reading", "assistant", { content: [{ type: "text", text: "later findings" }], tokens }))
            const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
            await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("later_reading"), attempt: 0,
                revision, boundary: model, request: request([]) })
            h.core.drive.reading({ assistantMessageID: id("later_reading"), tokens })
            const reading = (await h.context.readings(SESSION, {})).find((value) => value.assistantMessageID === id("later_reading"))!
            const f = await h.prepare(reading), e = h.event("checkpoint_open")
            e.messages.push({ id: id("later_reading"), role: "assistant", content: [{ type: "text", text: "later findings" }] })
            observeManagementTools(e, entry.policy!, h.config)
            h.clearCalls()
            const opened = await h.services.reconcile(e, f, entry, { isNewTurn: false })
            assert.equal(entry.policy!.contextAwareness.lastTokenCount, 12000)
            assert.equal(entry.policy!.assessmentCheckpointActive, true, JSON.stringify({
                counter: entry.policy!.accumulationCounter, interval: entry.policy!.enrolledContextAwareness?.accumulationInterval,
                mode: entry.policy!.resolvedMode, reading: entry.policy!.ordinaryReadingIdentity,
                request: entry.policy!.modelLimitsFor,
            }))
            assert.equal(!!opened.topology, enabled)
            assert.equal(h.policyReads(), enabled ? 1 : 0)
            assert.equal(h.calls.view, enabled ? 1 : 0)
            assert.equal(entry.policy!.observationSpine, null, "checkpoint composition publishes no authority spine")
            h.clearCalls()
            const repeat = await h.services.reconcile({ ...e, assistantMessageID: id("checkpoint_following_row") }, f, entry, { isNewTurn: false })
            assert.equal(repeat.topology, undefined)
            assert.equal(h.policyReads(), 0)
            assert.equal(h.calls.view, 0)
        } finally { await h.close() }
    }
})

test("Phase B real services: floor proof precedes accounting adoption; reported outcomes alone grant nothing", async () => {
    const h = await harness()
    try {
        const first = await h.prepare(), entry = h.owner.sessions.get(SESSION)!, e = h.event("floor_row")
        const f = { ...first, revision: entry.accounting!.expectedRevision,
            capacity: { ...first.capacity, input: 13000, ceiling: 968000 } }
        await h.services.preRender(f)
        const projection = await h.services.accounting.project({ ...f, assistantMessageID: e.assistantMessageID!, attempt: 0,
            request: request(e.messages), sources: h.sources(e) })
        assert.equal(projection.overTrigger, true)
        const offered = () => h.services.accounting.floor({ sessionID: SESSION, revision: f.revision,
            projected: projection.figure, tailSeq: h.reading.seq, mode: "prepare" })
        const firstOffer = await offered()
        assert.ok(firstOffer.commit?.records.length)
        const prepared = { sessionID: SESSION, assistantMessageID: e.assistantMessageID!, attempt: 0, revision: f.revision,
            boundary: model, population: entry.population!, intervals: [{ lo: 0, hi: h.reading.seq }], request: request(e.messages) }
        await h.services.accounting.prepared({ ...prepared, floor: { mode: "prepare", accepted: "commit" } })
        assert.equal(h.services.floorFacts(SESSION), undefined, "an unproved success report is not Core acceptance")
        assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)

        const proposal = (await offered()).commit!
        const accepted = await h.context.commit(SESSION, { ...proposal, author: { kind: "preparation" } })
        assert.equal(accepted.ok, true, JSON.stringify(accepted))
        if (!accepted.ok) throw new Error("fake rejected the floor batch")
        await h.services.preRender({ ...f, revision: accepted.revision })
        assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true,
            "preRender proves/adopts the floor before rebinding accounting")
        assert.deepEqual(h.services.floorFacts(SESSION)!.recordIDs, proposal.records.map((record) => record.id))
        assert.deepEqual(h.services.floorFacts(SESSION)!.revisions, [accepted.revision])
        const source = (await h.core.domain.bodies(SESSION, [id("body")], { presented: true, boundary: model }))[0]
        assert.equal(source.type, "assistant")
        if (source.type !== "assistant") throw new Error("missing presented floor source")
        const tool = source.content.find((part) => part.type === "tool")!
        assert.equal(tool.type, "tool")
        if (tool.type !== "tool" || tool.state.status !== "completed") throw new Error("missing completed floor tool")
        const text = tool.state.content.filter((part) => part.type === "text").map((part) => part.text).join("\n\n")
        e.messages[2] = { role: "tool", content: [{ type: "tool-result", id: "call_read", name: "read", result: { type: "text", value: text } }] }
        const final = await h.services.accounting.project({ ...f, revision: accepted.revision, assistantMessageID: e.assistantMessageID!, attempt: 0,
            request: request(e.messages), sources: h.sources(e) })
        h.clearCalls()
        await h.services.accounting.prepared({ ...prepared, revision: accepted.revision, request: request(e.messages),
            floor: { mode: "prepare", accepted: "commit" } })
        const proof = h.services.floorFacts(SESSION)!
        assert.equal(proof.figure, final.figure)
        assert.equal(proof.assistantMessageID, e.assistantMessageID)
        assert.equal(proof.attempt, 0)
        assert.equal(h.calls.view, 0, "prepared reuses the already-proven own floor metadata")
        const state = entry.policy!, d = state.contextAwareness.lastTokenCount!, anchor = accumulationAnchorFor(state, d)
        const accumulated = state.accumulationCounter, epoch = state.ordinaryCounterEpoch
        const phase = { step: state.currentStep,
            checkpoint: state.assessmentStepCounter, serial: state.accumulationZeroing?.serial }
        e.messages.push({ role: "user", content: [{ type: "text", text: "new post-floor work ".repeat(150) }] })
        h.clearCalls()
        const rendered = await h.services.renderAfterFloor(e, { ...f, revision: accepted.revision }, entry)
        assert.equal(h.calls.view, 1)
        assert.equal(h.policyReads(), 1, "metadata and topology share the one actual policy read")
        assert.ok(state.nextRequestEstimate!.count > final.figure, "post-floor refresh counts the actual new request")
        assert.equal(state.lastOverflowProjection!.projectedTokens, state.nextRequestEstimate!.count)
        assert.equal(state.ordinaryCounterEpoch, epoch, "post-floor refresh keeps D's ordinary/held currency")
        assert.equal(state.accumulationCounter - accumulated, state.contextAwareness.lastTokenCount! - d,
            "genuine post-anchor growth may update held D; it is not a response/phase clock")
        assert.equal(rendered.accumulationAnchor, anchor)
        assert.equal(rendered.accumulationAnchor, accumulationAnchorFor(state, state.contextAwareness.lastTokenCount))
        assert.deepEqual({ step: state.currentStep,
            checkpoint: state.assessmentStepCounter, serial: state.accumulationZeroing?.serial }, phase)
        assert.equal(state.overflowWithheldOutputs.get("call_read")!.tool, "read")
        const meta = proposal.records.find((record) => record.kind === "replace" && record.field === "tool.output")!.meta as { withheldTokens: number; tier: string }
        assert.equal(state.overflowWithheldOutputs.get("call_read")!.estimatedTokens, meta.withheldTokens)
        assert.equal(state.overflowWithheldOutputs.get("call_read")!.tier, meta.tier)
        const directive = buildOverflowDirectiveText(state, h.config)
        assert.match(directive, /read \(call call_read\)/)
        assert.doesNotMatch(directive, /No text tool output was withheld/)
    } finally { await h.close() }
})

test("Phase B real services: actual lifecycle reader removes dead queue targets, retains live identities", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const policy = h.services.getState(SESSION)
        const operation = (seq: number, callID: string): StagedOperation => ({ tool: "prune", seq,
            callIDs: [callID], origins: new Map(), plannedDelta: 0, counterEpoch: policy.ordinaryCounterEpoch! })
        const live = operation(1, "call_read"), dead = operation(2, "not-in-Core")
        policy.stagedOps = [live, dead]
        await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
        assert.deepEqual(policy.stagedOps, [live])
        assert.equal(policy.stagedOps[0], live)
        assert.deepEqual(h.dropped, [1])
    } finally { await h.close() }
})

test("Phase B real services: raw history below a pre-enrollment checkpoint is not a surviving policy target", async () => {
    // Part 2 forbids a manual native compaction beneath an active owner, so the Core population
    // boundary here is a checkpoint stored BEFORE ICM enrolls. A real handover would not serve:
    // its copies repeat the call IDs above the new boundary, which is B-2's scoping subject.
    const cut = row(4, "native_cut", "compaction", { status: "completed", reason: "manual", summary: "checkpoint", model,
        native: { messages: [{ role: "user", content: [{ type: "text", text: "current window" }] }] } })
    const after = row(5, "after_cut", "assistant", { content: [{ type: "tool", id: "call_after", name: "read",
        state: { status: "completed", input: { path: "after.ts" }, content: [{ type: "text", text: "after the checkpoint" }] },
        time: { created: 500, completed: 501 } }] })
    const h = await harness(undefined, { rows: [...initialRows(), cut, after] })
    try {
        await h.prepare()
        const policy = h.services.getState(SESSION)
        const operation = (seq: number, callID: string): StagedOperation => ({ tool: "prune", seq,
            callIDs: [callID], origins: new Map(), plannedDelta: 0, counterEpoch: policy.ordinaryCounterEpoch! })
        const view = await h.context.view(SESSION, { presented: false, boundary: model })
        assert.equal(view.population!.boundary, cut.seq)
        const [after, below] = await h.services.reader.operationsSurvive(SESSION, [operation(1, "call_after"), operation(2, "call_read")], view)
        assert.equal(after, true, "positive control: a target inside the actual Core population survives")
        assert.equal(below, false, "raw history below the actual Core population is not a surviving policy target")
    } finally { await h.close() }
})

async function servingPopulationScene() {
    const a = { ...model, id: "population-model-A" as typeof model.id }
    const b = { ...model, id: "population-model-B" as typeof model.id }
    const serving = { ...a }
    // A valid native B window is already stored before any ICM owner enrolls.
    // Core, not the test or ICM, selects whether it bounds each model's population.
    const inputs = initialInputs().map((input) => input.type === "assistant" ? { ...input, model: a } : input)
    const cut = row(inputs.length + 1, "population_B_cut", "compaction", {
        status: "completed", reason: "manual", summary: "Model B checkpoint", model: b,
        native: { messages: [{ role: "user", content: [{ type: "text", text: "Model B window" }] }] },
    })
    const core = createFake([...inputs.map((input, index) => ({ seq: index + 1, message: decodeRow(input) })), cut],
        { sessionID: SESSION })
    const h = await createA3Fixture({ snapshot: core.drive.snapshot(), carrier: "allow", model: serving })
    try {
        h.window(100000)
        await h.prepare("msg_population_reading")
        await h.complete("msg_population_reading", 90000)
        const ready = await h.prepare("msg_population_ready")
        assert.equal(h.state().phaseReason, "capacity-threshold", "real bound usage earns management")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true)
        assert.ok(ready.rows.some((entry) => entry.message.id === "msg_body"), "A actually sees the old normal target")
        const ref = h.state().messageRefs.byRawId.get("msg_body")
        assert.ok(ref)
        const staged = await h.stage("Keep the model A evidence decision.", ref, "_population_A")
        assert.ok(staged.operation.tool === "compress")
        assert.ok(staged.operation.manageableMessageIds.includes("msg_body"))
        assert.ok(staged.operation.authoredKey, "the real management tool supplied its current author")
        const neutral = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
        const underA = await h.core.domain.view(h.sid, { presented: false, boundary: a })
        assert.equal(neutral.revision, underA.revision)
        assert.equal(neutral.population!.boundary, cut.seq)
        assert.equal(underA.population!.boundary, 0)
        assert.ok(underA.population!.skipped.includes(cut.seq))
        assert.ok(cut.seq <= neutral.enrolledSeq!, "the B checkpoint predates this enrollment")
        assert.equal(h.entry().ownerState.compactionProcessedSeq, cut.seq)
        assert.equal(decodeIcmV2State(neutral.state!).compactionProcessedSeq, cut.seq,
            "the model-neutral reset marker is already settled before the membership reaction")
        assert.ok(underA.rows.some((entry) => entry.id === staged.operation.authoredKey!.messageId && entry.seq > cut.seq))
        return { h, a, b, cut, preparedFacts: ready.f, operation: staged.operation }
    } catch (error) { await h.close(); throw error }
}

for (const switchToB of [false, true]) test(`Phase B serving population: a real staged A decision ${switchToB ? "leaves the window after an actual B preRender" : "survives a B-only native checkpoint"}`, async () => {
    const { h, a, b, cut, preparedFacts, operation } = await servingPopulationScene()
    try {
        if (switchToB) {
            // The actual owned preRender supplies B; never edit the entry's boundary. The
            // older A3 wire converter deliberately cannot decode NativeWindow, so this is
            // a preRender/membership witness, not a claim about B's final request bytes.
            await h.core.drive.preRender({ ...preparedFacts, model: b, apiModelID: b.id,
                revision: h.core.drive.snapshot().revision, reading: await h.reading() })
        }
        assert.deepEqual(h.entry().boundary, switchToB ? b : a)
        assert.equal(h.state().stagedOps[0], operation, "the original real tool decision still awaits lifecycle")
        const raw = await h.core.domain.bodies(h.sid, undefined, { presented: false })
        assert.ok(raw.some((entry) => entry.id === "msg_body"))
        assert.ok(raw.some((entry) => entry.id === operation.authoredKey!.messageId), "the actual author also survives")
        assert.equal(h.entry().ownerState.compactionProcessedSeq, cut.seq)
        assert.equal(h.state().phaseReason, "capacity-threshold", "no orphan-checkpoint end bypasses membership")
        const observations = h.logs.filter((entry) => entry.message === "Lifecycle reconcile").length
        await h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid })
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(h.entry().reconcilePending, false, "the actual reaction completed, rather than silently deferring")
        assert.equal(h.logs.filter((entry) => entry.message === "Lifecycle reconcile").length, observations + 1)
        if (switchToB) {
            assert.equal(h.state().stagedOps.includes(operation), false, "B's own native window excludes the original target")
            assert.equal(h.logs.filter((entry) => entry.message === "A3 queue dropped").at(-1)?.data.count, 1)
        } else {
            assert.equal(h.state().stagedOps[0], operation,
                "another model's completed native window must not discard the current model's queued decision")
            assert.equal(h.logs.some((entry) => entry.message === "A3 queue dropped"), false)
        }
    } finally { await h.close() }
})

test("Phase B serving population: a same-revision model change defers the old dead set until next preRender", async () => {
    const { h, a, b, cut, preparedFacts, operation } = await servingPopulationScene()
    let release!: () => void, observed!: () => void
    const blocked = new Promise<void>((done) => { release = done })
    const selected = new Promise<void>((done) => { observed = done })
    let reaction: Promise<void> | undefined, paused = false
    try {
        await h.core.drive.preRender({ ...preparedFacts, model: b, apiModelID: b.id,
            revision: h.core.drive.snapshot().revision, reading: await h.reading() })
        assert.deepEqual(h.entry().boundary, b)
        const revision = h.core.drive.snapshot().revision
        const completed = h.logs.filter((entry) => entry.message === "Lifecycle reconcile").length
        h.faults.view = async (id, input) => {
            const view = await h.core.domain.view(id, input)
            if (!paused && typeof input.boundary === "object" && input.boundary.id === b.id) {
                paused = true
                assert.equal(view.revision, revision)
                assert.equal(view.population!.boundary, cut.seq, "the held answer really excludes A's target")
                observed()
                await blocked
            }
            return view
        }
        // Await the actual registered hook directly so a failed call cannot be mistaken for
        // a successful defer by the fake Core's separate missed-callback recovery policy.
        reaction = Promise.resolve(h.runtime.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: h.sid }))
        await Promise.race([selected, reaction.then(() => assert.fail("the real B population read must be observed"))])
        assert.equal(h.entry().reconcilePending, false)
        await h.core.drive.preRender({ ...preparedFacts, model: a, apiModelID: a.id,
            revision, reading: await h.reading() })
        assert.deepEqual(h.entry().boundary, a, "the owned warm preparation, not a private field edit, supplies A")
        assert.equal(h.core.drive.snapshot().revision, revision, "a head check alone cannot detect this scope change")
        release()
        await assert.doesNotReject(reaction, "the supported model race defers publication without losing the decision")
        assert.equal(h.state().stagedOps[0], operation)
        assert.equal(h.entry().reconcilePending, true)
        assert.equal(h.logs.filter((entry) => entry.message === "Lifecycle reconcile").length, completed)
        assert.equal(h.logs.some((entry) => entry.message === "A3 queue dropped"), false)
        await h.core.drive.preRender({ ...preparedFacts, model: a, apiModelID: a.id,
            revision, reading: await h.reading() })
        assert.equal(h.entry().reconcilePending, false, "the actual NEXT preRender retries the owed reaction")
        assert.equal(h.state().stagedOps[0], operation)
        assert.equal(h.logs.filter((entry) => entry.message === "Lifecycle reconcile").length, completed + 1)
        assert.equal(h.entry().ownerState.compactionProcessedSeq, cut.seq)
        assert.equal(h.core.drive.snapshot().revision, revision)
    } finally {
        release()
        h.faults.view = undefined
        await Promise.allSettled(reaction ? [reaction] : [])
        await h.close()
    }
})

async function servingBlockPopulationScene(action: "prune" | "consume") {
    const scene = await servingPopulationScene()
    const { h, a, cut } = scene
    try {
        assert.equal(h.config.contextAwareness.stepProtection, 0)
        assert.equal(h.config.stepProtection.enabled, false, "this fixture's declared hold configuration permits the next action")
        assert.equal(h.config.protectedCompressedBlocks, false)
        const execution = await h.execute("_population_block")
        await h.complete("msg_execute_population_block", 90000,
            [a3Tool("call_execute_population_block", String(execution), "execute-management", {})])
        assert.equal(h.state().stagedOps.length, 0)
        const read = await h.services.toolBridge.readPolicyView(h.sid)
        const snapshot = deriveCurrentCompressionSnapshot({ outputAuthority: read.basis.policyGraph.graph }, read.rawMessages)
        const blocks = [...snapshot.view.activeBlocks.keys()]
        assert.equal(blocks.length, 1, `the actual execute must create one addressable block: ${String(execution)}`)
        const blockId = blocks[0]!
        assert.ok(snapshot.view.omittedMessageIds.has("msg_body"), "A's actual compression omits its old raw source")
        const underA = await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: a })
        const neutral = await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" })
        assert.equal(underA.revision, neutral.revision)
        const carrier = underA.records.find((record) => record.kind === "carrier" && !record.retired && !record.masked)
        assert.ok(carrier?.record?.kind === "carrier")
        assert.equal(carrier.record.anchor, "msg_body")
        assert.ok(carrier.anchorSeq! < cut.seq, "the real compiler anchors the carrier before B's native cut")
        assert.ok(carrier.createdSeq > cut.seq)
        const accepted = underA.commits.find((commit) => commit.revision === carrier.createdSeq)
        assert.equal(accepted?.authorKind, "tool-call")
        assert.equal(accepted?.authorMessageID, "msg_execute_population_block")
        const submitted = h.commits.find((batch) => batch.records.some((record: any) => record.id === carrier.id))
        assert.equal(submitted?.author.kind, "tool-call")
        assert.equal(submitted?.author.callID, "call_execute_population_block")
        const runtime = await loadContextRuntime()
        const applicable = (view: typeof underA) => runtime.lineage(view.records.filter((record) => !record.retired),
            { lo: view.population!.boundary, hi: Number.MAX_SAFE_INTEGER }).get(carrier.id)
        assert.equal(applicable(underA), true, "Core's actual serving population admits this installed carrier")
        assert.equal(applicable(neutral), false, "the neutral/latest projection cannot supply A's active-block policy")
        const messageID = `msg_stage_population_${action}_block`, callID = `call_stage_population_${action}_block`
        const ready = await h.prepare(messageID)
        assert.equal(h.state().contextAwareness.managementPhaseActive, true)
        const target = `b${blockId}`
        if (action === "prune") {
            const args = { ids: [target] }
            await h.complete(messageID, 90000, [a3Tool(callID, "staging", "prune", args)])
            await createPruneTool(h.toolContext).execute(args, h.invocation(messageID, callID))
        } else {
            const args = { topic: "refined model A evidence", content: { startId: target, endId: target,
                summary: "Refined model A conclusions retain the evidence and its rationale." }, replace: [target] }
            await h.complete(messageID, 90000, [a3Tool(callID, "staging", "compress", args)])
            await createCompressTool(h.toolContext).execute(args, h.invocation(messageID, callID))
        }
        assert.equal(h.state().stagedOps.length, 1)
        const operation = h.state().stagedOps[0]!
        assert.equal(operation.authoredKey?.messageId, messageID)
        assert.equal(operation.authoredKey?.callId, callID)
        if (action === "prune") {
            assert.ok(operation.tool === "prune" && "blocks" in operation)
            assert.deepEqual(operation.blocks.map((block) => block.blockId), [blockId])
        } else {
            assert.equal(operation.tool, "compress")
            assert.ok(operation.tool === "compress" && operation.consumedBlockIds.includes(blockId))
            assert.ok(operation.manageableMessageIds.every((id) => snapshot.view.omittedMessageIds.has(id) ||
                !underA.rows.some((row) => row.id === id)), "A's source rows cannot substitute for the consumed active block")
            assert.ok(operation.manageableToolIds.every((id) => {
                const target = snapshot.raw.toolsByCallId.get(id)
                return !target || snapshot.view.omittedMessageIds.has(target.parentMessageId)
            }), "the selected omission policy also governs raw call fallbacks")
        }
        assert.equal(h.entry().ownerState.compactionProcessedSeq, cut.seq)
        assert.equal(h.entry().ownerState.blockLabelHighWater, blockId)
        return { ...scene, operation, preparedFacts: ready.f, blockId, carrier }
    } catch (error) { await h.close(); throw error }
}

for (const action of ["prune", "consume"] as const) for (const switchToB of [false, true])
test(`Policy graph serving population: real ${action} block decision ${switchToB ? "leaves B's population" : "survives under A"}`, async () => {
    const { h, a, b, cut, operation, preparedFacts, blockId, carrier } = await servingBlockPopulationScene(action)
    try {
        if (switchToB) await h.core.drive.preRender({ ...preparedFacts, model: b, apiModelID: b.id,
            revision: h.core.drive.snapshot().revision, reading: await h.reading() })
        assert.deepEqual(h.entry().boundary, switchToB ? b : a)
        assert.equal(h.state().stagedOps[0], operation)
        const raw = await h.core.domain.bodies(h.sid, undefined, { presented: false })
        assert.ok(raw.some((row) => row.id === operation.authoredKey!.messageId), "the real stage author remains raw-present")
        assert.ok(raw.some((row) => row.id === "msg_body"), "the old anchor was not deleted")
        const view = await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: a })
        assert.ok(view.records.some((record) => record.id === carrier.id && !record.retired && !record.masked))
        assert.equal(decodeIcmV2State(view.state!).compactionProcessedSeq, cut.seq)
        assert.equal(h.entry().ownerState.blockLabelHighWater, blockId)
        const completed = h.logs.filter((line) => line.message === "Lifecycle reconcile").length
        await h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid })
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(h.entry().reconcilePending, false, "the complete reaction must qualify, not mask loss as a pending read")
        assert.equal(h.logs.filter((line) => line.message === "Lifecycle reconcile").length, completed + 1)
        if (switchToB) assert.equal(h.state().stagedOps.includes(operation), false)
        else assert.equal(h.state().stagedOps[0], operation,
            "a latest-only policy graph must not erase the original real block decision visible under A")
        assert.equal(h.entry().ownerState.compactionProcessedSeq, cut.seq)
        assert.equal(h.entry().ownerState.blockLabelHighWater, blockId)
    } finally { await h.close() }
})

test("Phase B real services: empty-memory lifecycle restore rebuilds the saved token anchor from D, not N/P", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        const view = await h.context.view(SESSION, { presented: false })
        // A production anchor write carries the accepted binding (R-92); v1 derives from a saved anchor only
        // with it (V state.ts:782-791). This services harness runs no policy-event writer, so save it here.
        const binding = readingBindingFor(entry.policy!)
        assert.ok(binding, "PREMISE: the session holds an accepted binding")
        assert.equal((await h.context.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [],
            state: encodeIcmV2State({ ...entry.ownerState, writerSessionID: SESSION, accumulationAnchor: 9000, readingBinding: binding }) })).ok, true)
        h.owner.sessions.clear() // empty in-memory owner/entry, not a saved counter transplanted into policy
        const f = await h.prepare(), cold = h.owner.sessions.get(SESSION)!
        assert.notEqual(cold, entry)
        assert.equal(cold.policy!.accumulationCounter, 1000)
        const result = await h.services.reconcile(h.event("resumed", "growth ".repeat(300)), f, cold, { isNewTurn: false })
        assert.equal(result.accumulationAnchor, 9000)
        assert.equal(cold.policy!.accumulationNeedsDerive, false)
    } finally { await h.close() }
})

test("Phase B R77: unprepared/foreign facts refuse; accepted cold facts do not call the slot-requiring kernel", async () => {
    const config = deepCloneConfig(defaultConfig)
    let reads = 0
    const core = createFake(initialRows(), { sessionID: SESSION })
    const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession: () => logger }
    const ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const services = createIcmV2DriverServices({ context: core.domain, config, logger, ordinaryCounters, getSlot: () => { reads++; return undefined },
        applied: () => { throw new Error("no application before cold publication") }, queueDropped: () => {} })
    assert.throws(() => services.select(SESSION, { kind: "preparation", facts: facts() }), IcmV2RestoreSelectionRefusal)
    reads = 0
    assert.doesNotThrow(() => services.restored(SESSION, { revision: 1, authorKind: "preparation", hasDelta: false,
        inputs: [{ messageID: id("body"), seq: 2, callID: "call_read", full: { summary: "full" }, previous: { summary: "short" } }] }))
    assert.equal(reads, 1, "only the nonthrowing lifecycle lookup; no accounting.getSlot or raw-fact cache")
    services.dispose()
})

test("Phase B R77: actual cold GPT selection precedes publication, writes no K8, equals the real warm same-view selector", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        await h.prepare()
        const gpt = { providerID: "openai", id: "gpt-6.1-sol" } as typeof model
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "gpt_cold_reading", "assistant", { model: gpt,
            content: [{ type: "text", text: "GPT findings" }], tokens: usage() }))
        const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("gpt_cold_reading"), attempt: 0,
            revision, boundary: gpt, request: request([]) })
        h.core.drive.reading({ assistantMessageID: id("gpt_cold_reading"), tokens: usage() })
        const reading = (await h.core.domain.readings(SESSION, {})).find((item) => item.assistantMessageID === id("gpt_cold_reading"))!
        const f = { ...facts(revision), model: gpt, apiModelID: gpt.id, reading,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        h.services.forget(SESSION)
        h.owner.sessions.clear()
        const before = h.commits.length
        h.clearCalls()
        await h.services.prepareRestoreSelection(f)
        const cold = h.services.select(SESSION, { kind: "preparation", facts: f })
        assert.equal(h.owner.sessions.has(SESSION), false, "the pure read-model never becomes an owner slot")
        assert.equal(h.commits.length, before, "selection normalizes only memory; no early K8 writer")
        assert.equal(cold.counter.kind, O200K_BODY_PROFILE_ID)
        assert.deepEqual([...cold.suppressed], [])
        assert.equal(h.policyReads(), 0, "an observed no-record census needs no full raw-history read")
        assert.throws(() => h.services.select(SESSION, { kind: "preparation", facts: { ...f } }), IcmV2RestoreSelectionRefusal,
            "structurally equal facts do not borrow another preparation's result")
        await h.owner.registration.hooks.preRender(f)
        const actualKernel = createIcmV2Accounting({ context: h.context, config: h.config,
            logger: { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } } as unknown as Logger,
            getSlot: () => h.owner.sessions.get(SESSION)! })
        const warm = actualKernel.select(SESSION, { kind: "preparation", facts: f })
        assert.equal(warm.counter.kind, cold.counter.kind)
        assert.equal(warm.counter.count(body), cold.counter.count(body))
        assert.deepEqual(warm.suppressed, cold.suppressed)
        const next = { ...f, revision: h.owner.sessions.get(SESSION)!.accounting!.expectedRevision }
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        assert.equal(h.services.select(SESSION, { kind: "preparation", facts: next }).counter.kind, O200K_BODY_PROFILE_ID)
        assert.deepEqual(h.calls, { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 },
            "the qualified GPT route also earns the quiet warm path")
    } finally { await h.close() }
})

for (const afterReturn of [false, true])
test(`R88 auxiliary CURRENT selection rejects a genuinely late-bound pre-E modern reading (${afterReturn ? "return after handover" : "raw first enrollment"})`, async () => {
    const gpt = { providerID: "openai", id: "gpt-6.1-sol" } as typeof model
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true },
        { rows: initialRows(), model: gpt, assemblyLifecycle: true })
    try {
        if (afterReturn) {
            await h.prepare()
            // Part 2 re-enrollment is a handover and return, with no Core event: the return advances E
            // past the original reading, which is therefore pre-E again, exactly as release/reenroll did.
            assert.ok(await h.core.drive.handover({}, { ...facts(), model: gpt, apiModelID: gpt.id }), "Core handed the session over")
            h.owner.setAside(SESSION, ICM_NOT_MANAGING)
            assert.equal(await h.core.drive.returned(), true)
        }
        // The existing Core fixture models a content-mismatch retirement. Its
        // genuine pending restoration predates this old row's later binding.
        const targetMessageID = afterReturn ? h.core.drive.snapshot().rows.find((row) =>
            (row.message.metadata as any)?.acf?.copyOf === id("body"))!.message.id : id("body")
        const bornAt = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: bornAt.revision, author: { kind: "operator" }, records: [{
            id: "r88-refresh-retired", kind: "replace", field: "tool.output",
            target: { messageID: targetMessageID, callID: "call_read" }, value: "temporary representation",
        }] })).ok)
        await h.core.drive.retire(["r88-refresh-retired"])
        const view = await h.context.view(SESSION, { presented: false })
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: h.reading.assistantMessageID,
            attempt: 1, revision: view.revision, boundary: gpt, request: request([]) })
        h.core.drive.reading({ assistantMessageID: h.reading.assistantMessageID, tokens: usage() })
        const reading = (await h.core.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === h.reading.assistantMessageID)!
        assert.equal(reading.seq, h.reading.seq)
        assert.ok(reading.seq < view.enrolledSeq!)
        assert.ok(reading.revision! >= view.enrolledSeq!, "real Core late binding/usage after E, not a missing selector")
        const f = await h.prepare(reading), entry = h.owner.sessions.get(SESSION)!
        const selected = h.services.select(SESSION, { kind: "preparation", facts: f })
        const current = h.services.accounting.select(SESSION, { kind: "application", projected: entry.policy!,
            basis: (await readPolicyView(h.context, SESSION, entry, h.config, h.logger)).basis })
        assert.equal(current.counter.kind, LEGACY_BODY_COUNTER.profileId, "the main kernel kept its real incumbent")
        assert.equal(selected.counter.kind, current.counter.kind, "R88_CURRENT_AUXILIARY_SELECTION")
        assert.equal(selected.counter.count(body), current.counter.count(body))
        assert.equal(entry.policy!.contextAwareness.lastTokenCount, null)
        assert.equal(entry.accounting!.prunedThrough, undefined, "R88_CURRENT_RETIREMENT_RESTORE")
        await h.prepare(reading) // settle the initial AP/template observation, as on the existing quiet-path witness
        const head = await h.core.domain.view(SESSION, { presented: false })
        const retired = head.records.find((record) => record.id === "r88-refresh-retired")!
        assert.equal(retired.retired?.reason, "content-changed")
        assert.ok(retired.retired.rev <= reading.revision!, "the old reading would incorrectly discharge this restoration")
        const saved = decodeIcmV2State(head.state)
        const moved = await h.core.domain.commit(SESSION, { base: head.revision, author: { kind: "operator" }, records: [],
            state: encodeIcmV2State({ ...saved, blockLabelHighWater: saved.blockLabelHighWater + 1 }) })
        assert.ok(moved.ok)
        if (!moved.ok) throw new Error("state-only refresh prerequisite refused")
        assert.ok(moved.revision > entry.accounting!.expectedRevision, "unexplained genuine head advance reaches the rare refresh")
        const refreshes = h.logs.filter((line) => line === "ICM accounting revision refresh").length
        await h.services.preRender({ ...f, revision: moved.revision, reading })
        assert.ok(h.logs.filter((line) => line === "ICM accounting revision refresh").length > refreshes)
        assert.equal(entry.accounting!.prunedThrough, undefined, "the refresh also rejects pre-E pruning")
        assert.deepEqual(entry.accounting!.restorations, [{ revision: retired.retired.rev,
            targets: [{ messageID: targetMessageID, callID: "call_read", field: "tool.output" }], carriers: [] }],
        "the actual refresh reconstructs rather than discharges the native content-changed restoration")
        await h.prepare(reading) // let the existing AP/selection observer consume the new record census once
        for (let repeat = 0; repeat < 2; repeat++) {
            h.clearCalls(); await h.prepare(reading)
            assert.deepEqual(h.calls, { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 },
                "equal-head no-current-reading preparations need no metadata repair or auxiliary history read")
        }
    } finally { await h.close() }
})

test("Phase B R77: enabled quiet warm preparations add no Core IO, while facts and invalidation remain qualified", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        await h.prepare()
        const revision = h.owner.sessions.get(SESSION)!.accounting!.expectedRevision
        const f = { ...facts(revision), reading: h.reading,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        h.clearCalls()
        await h.services.prepareRestoreSelection(f)
        h.services.select(SESSION, { kind: "preparation", facts: f })
        assert.deepEqual(h.calls, { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 })
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "same_model_new_reading", "assistant", {
            content: [{ type: "text", text: "new same-model reading" }], tokens: usage() }))
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("same_model_new_reading"), attempt: 0,
            revision, boundary: model, request: request([]) })
        h.core.drive.reading({ assistantMessageID: id("same_model_new_reading"), tokens: usage() })
        const next = { ...f, reading: (await h.core.domain.readings(SESSION, {})).find((item) =>
            item.assistantMessageID === id("same_model_new_reading"))! }
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        assert.equal(h.services.select(SESSION, { kind: "preparation", facts: next }).counter.kind,
            activeOrdinaryCounter(h.services.getState(SESSION)).profileId)
        assert.deepEqual(h.calls, { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 },
            "a newly bound reading does not itself force another raw/history scan")
        h.services.invalidateSelection(SESSION)
        assert.throws(() => h.services.select(SESSION, { kind: "preparation", facts: f }), IcmV2RestoreSelectionRefusal)
        await h.services.prepareRestoreSelection(f)
        assert.ok(h.calls.view > 0, "explicit invalidation must retire the warm proof")
        h.services.forget(SESSION)
        assert.throws(() => h.services.select(SESSION, { kind: "preparation", facts: f }), IcmV2RestoreSelectionRefusal)
    } finally { await h.close() }
})

test("Phase B R77: a warm counter switch derives from current facts without mutating the live kernel early", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        await h.prepare()
        const policy = h.services.getState(SESSION), epoch = policy.ordinaryCounterEpoch
        const contextObject = policy.requestContext, d = policy.contextAwareness.lastTokenCount
        const gpt = { providerID: "openai", id: "gpt-6.1-sol" } as typeof model
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "gpt_switch", "assistant", { model: gpt,
            content: [{ type: "text", text: "new GPT reading" }], tokens: usage() }))
        h.core.drive.reading({ assistantMessageID: id("gpt_switch"), tokens: usage() })
        const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
        const f = { ...facts(revision), model: gpt, apiModelID: gpt.id,
            reading: (await h.core.domain.readings(SESSION, {})).find((item) => item.assistantMessageID === id("gpt_switch"))!,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        await h.services.prepareRestoreSelection(f)
        const selected = h.services.select(SESSION, { kind: "preparation", facts: f })
        assert.equal(selected.counter.kind, O200K_BODY_PROFILE_ID, "not the last request's legacy counter")
        assert.equal(policy.ordinaryCounterEpoch, epoch)
        assert.equal(policy.contextAwareness.lastTokenCount, d)
        assert.equal(policy.requestContext, contextObject)
        assert.equal(policy.requestContext.servingModel!.providerID, model.providerID)
        await h.services.preRender(f)
        assert.equal(activeOrdinaryCounter(policy).profileId, selected.counter.kind)
    } finally { await h.close() }
})

test("Phase B R77: consumed/population graphs match the warm selector; suppression failures never become empty cold success", async () => {
    for (const scenario of ["consumed", "suppressed", "returned-population"] as const) {
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
        try {
            await h.prepare()
            const base = await h.core.domain.view(SESSION, { presented: false })
            const result = await h.core.domain.commit(SESSION, { base: base.revision, author: { kind: "operator" }, records: [
                { id: "older_carrier", kind: "carrier", anchor: id("body"), text: "Predecessor summary",
                    meta: { v: 2, kind: "legacy-compress", blockId: 1 } },
                { id: "current_carrier", kind: "carrier", anchor: id("body"), text: "Successor summary",
                    meta: { v: 2, kind: "legacy-compress", blockId: 2 } },
                ...(scenario === "suppressed" ? [{ id: "colliding_carrier", kind: "carrier" as const,
                    anchor: id("body"), text: "Independent colliding summary",
                    meta: { v: 2, kind: "legacy-compress", blockId: 3 } }] : []),
            ], supersede: [{ by: "current_carrier", ids: ["older_carrier"] }] })
            assert.equal(result.ok, true, JSON.stringify(result))
            if (scenario === "suppressed")
                await assert.rejects(h.services.toolBridge.readPolicyView(SESSION), CoreRecordReadRefusal,
                    "M1b rejects this Core-valid collision during v1 graph certification, before suppression rendering")
            if (scenario === "returned-population") {
                // Part 2 has no native compaction beneath an owner; the presented population moves only when
                // Core hands the session over and returns it, leaving the carriers behind the new boundary.
                assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
                h.owner.setAside(SESSION, ICM_NOT_MANAGING)
                assert.equal(await h.core.drive.returned(), true)
            }
            h.services.forget(SESSION)
            h.owner.sessions.clear()
            const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
            const f = { ...facts(revision), reading: h.reading,
                notices: { requestOnly: "allow" as const, source: "user" as const },
                capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
            const before = h.commits.length
            if (scenario === "suppressed") {
                await assert.rejects(h.services.prepareRestoreSelection(f), CoreRecordReadRefusal)
                assert.throws(() => h.services.select(SESSION, { kind: "preparation", facts: f }), IcmV2RestoreSelectionRefusal)
                assert.equal(h.commits.length, before)
                assert.equal(h.owner.sessions.has(SESSION), false)
                continue
            }
            await h.services.prepareRestoreSelection(f)
            const cold = h.services.select(SESSION, { kind: "preparation", facts: f })
            assert.equal(cold.suppressed.size, 0, scenario)
            assert.equal(h.commits.length, before, "even a return-boundary reset is MEMORY-ONLY during selection")
            assert.equal(h.owner.sessions.has(SESSION), false)
            await h.owner.registration.hooks.preRender(f)
            const actual = createIcmV2Accounting({ context: h.context, config: h.config,
                logger: { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } } as unknown as Logger,
                getSlot: () => h.owner.sessions.get(SESSION)! }).select(SESSION, { kind: "preparation", facts: f })
            assert.deepEqual(actual.suppressed, cold.suppressed, scenario)
            assert.equal(actual.counter.kind, cold.counter.kind, scenario)
            assert.equal(actual.counter.count(body), cold.counter.count(body), scenario)
        } finally { await h.close() }
    }
})

test("Phase B R77/R83: feature-off checks cold provenance once, not raw selection; obsolete facts never succeed", async () => {
    // Cold reads also own a settlement token. The warm twin has no such token:
    // its generation check must reject obsolete work without borrowing that protection.
    for (const warm of [false, true]) {
        const h = await harness()
        try {
            h.clearCalls()
            await h.services.prepareRestoreSelection(facts())
            assert.deepEqual(h.calls, { view: 1, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 },
                "R83 must first learn whether the cold session is a fork, even with CP077 off")
            await h.prepare()
            h.clearCalls()
            await h.services.prepareRestoreSelection({ ...facts(), revision: h.core.drive.snapshot().revision })
            assert.deepEqual(h.calls, { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 },
                "an ordinary warm non-fork still adds no selection or provenance read")
            const config = deepCloneConfig(h.config)
            config.tools.settings.appliedCallPlaceholders = true
            let unblock!: () => void, entered!: () => void, first = true
            const gate = new Promise<void>((resolve) => { unblock = resolve })
            const waiting = new Promise<void>((resolve) => { entered = resolve })
            const context: ContextDomain = { ...h.core.domain, view: async (...args) => {
                if (first) { first = false; entered(); await gate }
                return h.core.domain.view(...args)
            } }
            const logger = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } } as unknown as Logger
            const options = { context, config, logger, ordinaryCounters: h.ordinaryCounters,
                getSlot: () => warm ? h.owner.sessions.get(SESSION) : undefined, applied: () => {}, queueDropped: () => {} }
            const services = createIcmV2DriverServices(options)
            const a = facts(), b = { ...a }
            const obsolete = services.prepareRestoreSelection(a)
            const rejected = assert.rejects(obsolete, IcmV2RestoreSelectionRefusal)
            await waiting
            await services.prepareRestoreSelection(b)
            unblock()
            await rejected
            assert.throws(() => services.select(SESSION, { kind: "preparation", facts: a }), IcmV2RestoreSelectionRefusal)
            assert.doesNotThrow(() => services.select(SESSION, { kind: "preparation", facts: b }))
            services.dispose()
            assert.throws(() => services.select(SESSION, { kind: "preparation", facts: b }), IcmV2RestoreSelectionRefusal)
            const defect = new Error("unexpected producer defect")
            const broken = createIcmV2DriverServices({ ...options, context: { ...context, view: async () => { throw defect } } })
            await assert.rejects(broken.prepareRestoreSelection(a), (error) => error === defect)
            broken.dispose()
        } finally { await h.close() }
    }
})

test("Phase B R77: restoration commits before cold publication; the real reader loads a fresh post-retirement view", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        await h.prepare()
        const input = { topic: "raw authored input", content: { startId: "msg0001", endId: "msg0001", summary: body } }
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "restore_stage", "assistant", { content: [{ type: "tool", id: "call_restore", name: "compress",
            state: { status: "completed", input, content: [{ type: "text", text: "staged but not applied" }] },
            time: { created: 400, completed: 401 } }] }))
        const before = await h.core.domain.view(SESSION, { presented: false })
        const installed = await h.core.domain.commit(SESSION, { base: before.revision, author: { kind: "operator" },
            records: [{ id: "orphaned_applied_input", kind: "replace", field: "tool.input",
                target: { messageID: id("restore_stage"), callID: "call_restore" }, value: { topic: "placeholder" },
                meta: { v: 2, kind: "applied-call", counter: O200K_BODY_PROFILE_ID, basis: "token" } }] })
        assert.equal(installed.ok, true)
        h.services.forget(SESSION)
        h.owner.sessions.clear()
        const f = { ...facts((await h.core.domain.view(SESSION, { presented: false })).revision), reading: h.reading,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        const start = h.commits.length
        await h.owner.registration.hooks.preRender(f)
        const restoration = h.commits.slice(start).find((batch) => batch.retire?.includes("orphaned_applied_input"))
        assert.ok(restoration, "the actual CP-077 restore closure retired stale shortening")
        const entry = h.owner.sessions.get(SESSION)!
        assert.ok(entry.latestViewRevision! > f.revision, "cold M1b restored after the actual commit, not from selection's stale read-model")
        const presented = (await h.core.domain.bodies(SESSION, [id("restore_stage")], { presented: true, boundary: model }))[0]
        assert.equal(presented.type, "assistant")
        if (presented.type !== "assistant") throw new Error("missing restored staging row")
        const part = presented.content.find((value) => value.type === "tool")!
        assert.equal(part.type, "tool")
        if (part.type !== "tool") throw new Error("missing restored staging call")
        assert.deepEqual(part.state.input, input)
    } finally { await h.close() }
})

test("Phase B R77: real Core fork selection normalizes only memory, then agrees with the actual child owner", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    let childRegistration: Awaited<ReturnType<ReturnType<typeof createIcmV2Owner>["register"]>> | undefined
    let childServices: ReturnType<typeof createIcmV2DriverServices> | undefined
    try {
        await h.prepare()
        const childID = "ses_real_cold_child" as typeof SESSION
        const fork = h.core.drive.fork({ sessionID: childID, eventID: "evt_real_cold_fork", through: 3 })
        const child = createFake([], { sessionID: childID, snapshot: fork.snapshot })
        const logger = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } } as unknown as Logger
        const commits: unknown[] = []
        const context: ContextDomain = { ...child.domain, commit: async (...args) => {
            commits.push(args[1]); return child.domain.commit(...args)
        } }
        let owner!: ReturnType<typeof createIcmV2Owner>
        const services = childServices = createIcmV2DriverServices({ context, config: h.config, logger,
            ordinaryCounters: h.ordinaryCounters, getSlot: (sid) => owner?.sessions.get(sid),
            applied: () => {}, queueDropped: () => {} })
        owner = createIcmV2Owner({ context }, { config: h.config, reader: services.reader,
            isSubagent: async () => false, hooks: services.accounting,
            restoreAppliedCalls: (f) => services.prepareRestoreSelection(f),
            invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped,
            log: () => {}, enrollmentReady: () => true })
        childRegistration = await owner.register()
        const view = await child.domain.view(childID, { presented: false, boundary: "latest" })
        assert.equal(view.fork!.parent, SESSION)
        assert.equal(decodeIcmV2State(view.state).writerSessionID, SESSION)
        const reading = (await child.domain.readings(childID, {})).at(-1)!
        const f = { ...facts(view.revision), sessionID: childID, reading,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        await services.prepareRestoreSelection(f)
        const cold = services.select(childID, { kind: "preparation", facts: f })
        assert.equal(owner.sessions.has(childID), false)
        assert.equal(commits.length, 0)
        assert.equal(decodeIcmV2State((await child.domain.view(childID, { presented: false })).state).writerSessionID, SESSION,
            "the parent's stored writer stamp is untouched by pure selection")
        await owner.registration.hooks.preRender(f)
        const entry = owner.sessions.get(childID)!
        assert.equal(entry.ownerState.writerSessionID, childID)
        const warm = createIcmV2Accounting({ context, config: h.config, logger, getSlot: () => entry })
            .select(childID, { kind: "preparation", facts: f })
        assert.equal(warm.counter.kind, cold.counter.kind)
        assert.equal(warm.counter.count(body), cold.counter.count(body))
        assert.deepEqual(warm.suppressed, cold.suppressed)
    } finally { await childRegistration?.dispose(); childServices?.dispose(); await h.close() }
})

test("Phase B real services: retained tools commit the real valuer's delta/state/effects, without a fixture valuation", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness()
    try {
        await h.prepare()
        const args = { topic: "evidence", content: { startId: "msg0001", endId: "msg0001", summary: "The source establishes the needed evidence." } }
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "stage", "assistant", { content: [{ type: "tool", id: "call_compress", name: "compress",
            state: { status: "completed", input: args, content: [{ type: "text", text: "staged" }] }, time: { created: 400, completed: 401 } }] }))
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "execute", "assistant", { time: { created: 500 }, content: [{ type: "tool", id: "call_execute", name: "execute-management",
            state: { status: "running", input: {}, metadata: {} }, time: { created: 500 } }] }))
        await h.prepare()
        const policy = h.services.getState(SESSION)
        policy.contextAwareness.managementPhaseActive = true // deliberate phase fixture, accounting stays real
        let effects: AppliedEffectsRecord | undefined
        const ctx: ManageToolContext = { config: h.config, logger: ({
            debug() {}, info() {}, warn() {}, error() {}, forSession() { return this },
        } as unknown as Logger), workingDirectory: "", getState: h.services.getState,
            client: { session: { messages: async () => { throw new Error("v1 SDK history forbidden") } },
                tui: { showToast: async () => {} } } as any,
            readPolicyView: h.services.toolBridge.readPolicyView,
            commitPolicyGraph: async (input) => {
                const result = await h.services.toolBridge.commitPolicyGraph(input)
                assert.ok(result, "the actual records bridge must return its committed effects")
                effects = result.effects
                return result
            } }
        const invocation = (messageID: string, callID: string) => ({ sessionID: SESSION, messageID, callID,
            agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
        await assert.doesNotReject(
            () => createCompressTool(ctx).execute(args, invocation(id("stage"), "call_compress")),
            "the real application selector must permit this valid staged compression",
        )
        assert.equal(policy.stagedOps.length, 1)
        const before = h.commits.length
        await assert.doesNotReject(
            () => createExecuteTool(ctx).execute({}, invocation(id("execute"), "call_execute")),
            "the real application selector must permit this valid execution",
        )
        const batch = h.commits.slice(before).find((input) => input.records.length > 0)!
        assert.ok(batch?.delta && batch.state)
        const delta = batch.delta as { total: number; pre: number; post: number; raw?: { total: number; pre: number; post: number }; counter: string }
        assert.equal(typeof delta.counter, "string", "the actual accounting kernel supplies its denomination")
        assert.equal(effects!.totalDelta, (delta.raw ?? delta).total)
        assert.equal(effects!.preAnchorDelta, (delta.raw ?? delta).pre)
        assert.equal(effects!.postAnchorDelta, (delta.raw ?? delta).post)
        assert.deepEqual(decodeIcmV2State(batch.state), h.owner.sessions.get(SESSION)!.ownerState)
        assert.equal(policy.stagedOps.length, 0)
        assert.ok(policy.outputAuthority.records.length > 0)
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
