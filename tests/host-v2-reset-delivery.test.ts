import assert from "node:assert/strict"
import { test } from "node:test"
import { Message, ToolCallPart, ToolResultPart, type LLMRequest } from "@opencode/ai/effect"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { id, row, model, request, harness } from "./host-v2-services-fixture"
import { createIcmV2RequestDriver } from "../lib/host/v2/request-driver"
import { createIcmV2ResetDelivery } from "../lib/host/v2/reset-delivery"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import { canonicalCountingView, policyAnchor } from "../lib/host/v2/canonical-counting"
import { createSessionState } from "../lib/state/state"
import { beginNoticePreparation } from "../lib/state/notice-delivery"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { checkResetFirstPresentation, renderResetMethodBlock } from "../lib/messages/reset-carrier"
import { RESET_NOT_PRESENTED_TEXT } from "../lib/messages/inject"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import type { LifecycleEvent, OwnerHooks } from "../lib/host/v2/owner-contract"

/** R57/R58 context-policy binding, NOT D30 stored-notice first sight. The old final-probe
 * cases requiring a late negative after frozen capture were an unearned stronger contract
 * and are replaced here. Real factory + request driver + C0 transactions; native canonical
 * constructors/shape, not the native runner/converter or full-port acceptance. CP077 is off.
 * The refuse fixture directly invokes beginNoticePreparation, the same observation policy,
 * and records synthetic writes; it does not simulate inbox promotion or D30's final clock.
 */
const CALL = "call_reset_context"
const tool = (body: string) => ({ type: "tool", id: CALL, name: "shell", state: {
    status: "completed", input: { command: "icm-cmd reset" }, content: [{ type: "text", text: body }],
}, time: { created: 400, completed: 401 } })

async function resetHarness(delivery: "allow" | "refuse", suffixFailure = false, padding = "", rawError = false) {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => {
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 0 }
        config.contextAwareness.stepProtection = 100
        config.stepProtection.enabled = true
        config.tools.settings.protectedTools = ["read", "shell"]
        config.contextAwareness.overflowProtection.excludedTools = ["read"]
        config.contextAwareness.overflowProtection.safetyMargin = 2000
        config.contextAwareness.overflowProtection.operationalRoom = 4000
    })
    const rawBody = `${padding}Reset started.\n\n${renderResetMethodBlock()}`
    // The invoker's sequence comes from the durable clock: the harness's own reading already holds the
    // first sequence after enrollment, and an appended row must advance the clock.
    const invokerSeq = h.core.drive.snapshot().clock + 1
    h.core.drive.append(row(invokerSeq, "reset_invoker", "assistant", { content: [{ type: "text", text: "before call" }, tool(rawBody)],
        ...(rawError ? { error: { type: "provider.internal", message: "not a refusal" } } : {}) }))
    let f = await h.prepare()
    const entry = h.owner.sessions.get(SESSION)!, state = entry.policy!
    const authority = { getSlot: (id: typeof SESSION) => h.owner.sessions.get(id), active: () => true }
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.activated = true
    state.resetActive = state.allPromoted = true
    state.phaseReason = "in-session-reset"
    state.resetCarrier = { invoker: { kind: "tool-call", messageId: id("reset_invoker"), partId: `${id("reset_invoker")}#1`, callId: CALL },
        appended: true, presentationPending: true, retargetedPhase: { reason: "optimization-checkpoint" } }
    // Reset requires prior activation. Persist this fixture's setup through the real writer,
    // as the prior activation/command already would have done, then load its actual revision.
    // Otherwise first capture writes that missing K8 fact and our old load base is rightly stale.
    await createPolicyEventWriter(h.context, h.logger, authority)(SESSION, entry)
    f = await h.prepare()
    const writes: { text: string; key: string }[] = []
    let ordinary = 0, suffix = 0
    const driver = createIcmV2RequestDriver({ config: h.config, logger: h.logger, getSlot: () => entry,
        active: authority.active,
        accounting: h.services.accounting, floorFacts: h.services.floorFacts,
        appliedCalls: { preRender: async () => {} }, // CP077 explicitly disabled above
        reconcile: async (event, facts, owned) => {
            ordinary++
            beginNoticePreparation(state, [], false)
            return h.services.reconcile(event, facts, owned, { isNewTurn: false })
        },
        reconcileAfterFloor: async (...args) => { suffix++; return h.services.renderAfterFloor(...args) },
        synthetic: async (input) => {
            const key = input.metadata.stored_notice.key
            writes.push({ text: input.text, key })
            if (suffixFailure && key.endsWith(":floor")) throw new Error("fixture suffix write failure")
            return { id: id(`reset_notice_${writes.length}`), kind: "waiting" }
        },
        persist: createPolicyEventWriter(h.context, h.logger, authority), warn: async () => {},
    })
    const native = async (name = "reset_next") => {
        const event = { ...h.event(name), notices: { requestOnly: delivery, source: "user" as const } }
        const stored = (await h.core.domain.bodies(SESSION, [id("reset_invoker")], { presented: true, boundary: model }))[0]
        assert.ok(stored?.type === "assistant")
        const item = stored.content[1]
        assert.ok(item.type === "tool" && item.state.status === "completed")
        // One native converter case, using the real canonical constructors. No full converter copy.
        const content = item.state.content, single = content.length === 1 ? content[0] : undefined
        const call = Message.make({ id: stored.id, role: "assistant", content: [Message.text("before call"),
            ToolCallPart.make({ id: item.id, name: item.name, input: item.state.input })] })
        const result = Message.tool(ToolResultPart.make({ id: item.id, name: item.name, result: single?.type === "text"
            ? { type: "text", value: single.text } : { type: "content", value: content } }))
        event.messages.push(call, result, Message.system("peer stored system message"))
        event.system[0] = { type: "text", text: "Core instructions", metadata: {
            experimental: { instructions: [{ key: "core", text: "Core instructions" }] },
        } }
        return { event, call, result }
    }
    const prepare = async (inputLimit = 1_000_000) => {
        const facts = { ...await h.prepare(), notices: { requestOnly: delivery, source: "user" as const } }
        facts.capacity = { ...facts.capacity, input: inputLimit, ceiling: inputLimit }
        driver.observeFacts(facts)
        await driver.hooks.preRender(facts)
        return facts
    }
    driver.observeFacts({ ...f, notices: { requestOnly: delivery, source: "user" } })
    return { ...h, entry, state, driver, writes, native, prepare, authority, invokerSeq, counts: () => ({ ordinary, suffix }),
        close: async () => { driver.dispose(); await h.close(); restore() } }
}
const text = (event: Awaited<ReturnType<Awaited<ReturnType<typeof resetHarness>>["native"]>>["event"]) =>
    event.tail!.map((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")).join("\n")

for (const delivery of ["allow", "refuse"] as const) test(`reset context ${delivery}: negative precedes actual factory topology and ordinary capture`, async () => {
    const h = await resetHarness(delivery)
    try {
        const { event, result } = await h.native()
        ;(result.content as any[])[0] = ToolResultPart.make({ id: CALL, name: "shell", result: { type: "text", value: "method missing" } })
        const before = JSON.stringify(event.messages), identities = [...event.messages], system = event.system[0]
        const count = h.state.resetCount
        h.state.stagedOps.push({ tool: "prune", callIDs: ["spare"], plannedDelta: 1 } as any)
        await h.driver.context(event)
        const notice = delivery === "allow" ? text(event) : h.writes[0].text
        assert.ok(notice.includes(RESET_NOT_PRESENTED_TEXT), notice)
        assert.match(notice, /No tool outputs or Task callback regions currently eligible for extract-distill or prune/)
        assert.doesNotMatch(notice, /IN-SESSION RESET AVAILABLE/)
        assert.equal(h.state.resetActive, false)
        assert.equal(h.state.allPromoted, false)
        assert.equal(h.state.stagedOps.length, 0)
        assert.equal(h.state.resetCount, count)
        assert.equal(h.state.phaseReason, "optimization-checkpoint")
        assert.equal(h.state.resetEndThisPreparation, null, "the existing driver clears ONLY after the correct draft captured it")
        assert.equal(JSON.stringify(event.messages), before)
        event.messages.forEach((message, index) => assert.equal(message, identities[index]))
        assert.equal(event.system[0], system)
        assert.equal(system.text, (system.metadata!.experimental as any).instructions[0].text)
        assert.deepEqual(h.counts(), { ordinary: 1, suffix: 0 })
    } finally { await h.close() }
})

test("reset context positive: actual stored method settles at ICM point, no automatic raw binding or late-negative policy", async () => {
    const h = await resetHarness("allow")
    try {
        const { event, result } = await h.native()
        h.clearCalls()
        await h.driver.context(event)
        assert.ok(h.state.resetCarrier, "the present stored method retains its authorized reset carrier")
        assert.equal(h.state.resetCarrier!.presentationPending, false)
        assert.equal(h.state.resetActive, true)
        assert.equal(h.calls.targetedBodies, 0, "known row/logical call does not earn another raw read")
        const frozen = text(event)
        event.messages.splice(event.messages.indexOf(result), 1) // later co-tenant mutation, not an ICM observation
        const request = { ...requestOf(event), messages: event.messages } as LLMRequest
        const prepared = { sessionID: SESSION, assistantMessageID: event.assistantMessageID!, attempt: 0,
            revision: (await h.core.domain.view(SESSION, { presented: false })).revision,
            boundary: model, population: { boundary: 0, skipped: [] }, intervals: [{ lo: 1, hi: h.invokerSeq }], request }
        await h.driver.hooks.prepared(prepared)
        assert.equal(h.state.resetActive, true, "no unearned post-ICM failure/end is added")
        assert.equal(h.state.resetEndThisPreparation, null)
        assert.equal(text(event), frozen)
        assert.equal("project" in h.services.resetDelivery, false)
        assert.equal("prepared" in h.services.resetDelivery, false)
    } finally { await h.close() }
})
function requestOf(event: Awaited<ReturnType<Awaited<ReturnType<typeof resetHarness>>["native"]>>["event"]) {
    return { ...request(event.messages), system: event.system, tools: [] }
}

test("reset context native error row: already converted completed method is not suppressed again from raw info.error", async () => {
    const h = await resetHarness("allow", false, "", true)
    try {
        await h.driver.context((await h.native()).event)
        assert.equal(h.state.resetActive, true)
        assert.equal(h.state.resetCarrier!.presentationPending, false)
    } finally { await h.close() }
})

for (const variant of ["wrong-row", "same-call-other-row", "errored-result"] as const)
    test(`reset context ownership ${variant}: no lookup of another row by call ID`, async () => {
        const h = await resetHarness("allow")
        try {
            const { event, call, result } = await h.native()
            if (variant === "wrong-row") event.messages.splice(event.messages.indexOf(call), 1,
                Message.make({ ...call, id: id("unrelated") }))
            if (variant === "same-call-other-row") {
                event.messages.splice(event.messages.indexOf(result), 1)
                event.messages.push(Message.make({ ...call, id: id("unrelated") }), result)
            }
            if (variant === "errored-result") (result.content as any[])[0] = ToolResultPart.make({ id: CALL, name: "shell",
                resultType: "error", result: { error: { type: "tool.failed", message: "failed" }, content: [{ type: "text", text: renderResetMethodBlock() }] } })
            await h.driver.context(event)
            assert.equal(h.state.resetActive, false)
            assert.ok(text(event).includes(RESET_NOT_PRESENTED_TEXT))
        } finally { await h.close() }
    })

for (const [delivery, failure] of [["allow", false], ["refuse", false], ["refuse", true]] as const)
test(`reset floor ${delivery}${failure ? " P10 failed store" : ""}: real accepted withholding ends first-row reset in complete suffix without a clock`, async () => {
    const h = await resetHarness(delivery, failure, "reset carrier padding ".repeat(1800))
    try {
        const first = await h.native()
        await h.prepare(18000)
        h.state.resetCarrier!.retargetedPhase = null
        await h.driver.context(first.event)
        assert.equal(h.state.resetCarrier!.presentationPending, false)
        const ordinary = delivery === "allow" ? text(first.event) : h.writes[0].text
        const clock = h.state.stepsSinceManagement, epoch = h.state.checkpointEpoch
        // First capture can store the fixture's initial token-anchor fact. Reload that real
        // revision, as a fresh attempt must; never force a floor CAS onto an obsolete base.
        const f = await h.prepare(18000), loaded = await h.native()
        await h.driver.context(loaded.event)
        const sources = h.sources(loaded.event)
        sources.set(loaded.call, { row: id("reset_invoker") })
        sources.set(loaded.result, { row: id("reset_invoker"), item: 1 })
        const projection = await h.driver.hooks.project({ ...f, assistantMessageID: loaded.event.assistantMessageID!, attempt: 0,
            request: requestOf(loaded.event), sources })
        assert.equal(projection.overTrigger, true, "M2a measured this fixture's request, not a supplied figure")
        const floor = await h.core.drive.floor({ mode: "prepare", sessionID: SESSION, revision: f.revision,
            projected: projection.figure, tailSeq: h.invokerSeq })
        assert.notEqual(floor.floor.accepted, "none", JSON.stringify({ floor, logs: h.logs }))
        await h.prepare(18000) // own Core proof, then current kernel preparation
        const after = await h.native()
        await h.driver.context(after.event)
        const suffix = delivery === "allow" ? text(after.event).slice(ordinary.length) : h.writes.find((write) => write.key.endsWith(":floor"))!.text
        assert.ok(suffix.includes(RESET_NOT_PRESENTED_TEXT), suffix)
        assert.match(suffix, /OVERFLOW-THRESHOLD/)
        assert.match(suffix, /ICM · MANAGEMENT PHASE/)
        assert.match(suffix, /<context-topology>/)
        assert.equal(h.state.resetActive, false)
        assert.equal(h.state.phaseReason, "overflow")
        assert.equal(h.state.stepsSinceManagement, clock)
        assert.equal(h.state.checkpointEpoch, epoch)
        assert.deepEqual(h.counts(), { ordinary: 1, suffix: 1 })
        assert.equal(delivery === "allow" ? text(after.event).slice(0, ordinary.length) : h.writes[0].text, ordinary)
        const writes = [...h.writes], retry = await h.native()
        await h.driver.context(retry.event)
        assert.deepEqual(h.writes, writes)
        assert.equal(text(retry.event), text(after.event))
        assert.deepEqual(h.counts(), { ordinary: 1, suffix: 1 })
    } finally { await h.close() }
})

test("reset ordinary retry/P10: failed store consumes the already captured reset end once", async () => {
    const h = await resetHarness("refuse")
    try {
        const value = await h.native()
        value.event.messages.splice(value.event.messages.indexOf(value.result), 1)
        // Exercise the actual driver's P10 path without replacing its producer or state policy.
        const failing = createIcmV2RequestDriver({ config: h.config, logger: h.logger, getSlot: () => h.entry,
            active: h.authority.active,
            accounting: h.services.accounting, appliedCalls: { preRender: async () => {} },
            reconcile: (event, facts, entry) => h.services.reconcile(event, facts, entry, { isNewTurn: false }),
            synthetic: async (input) => { h.writes.push({ key: input.metadata.stored_notice.key, text: input.text }); throw new Error("P10 fixture") },
            persist: createPolicyEventWriter(h.context, h.logger, h.authority), warn: async () => {},
        })
        failing.observeFacts(await h.prepare())
        await failing.context(value.event)
        assert.equal(h.writes.length, 1)
        assert.ok(h.writes[0].text.includes(RESET_NOT_PRESENTED_TEXT))
        const retry = await h.native()
        await failing.context(retry.event)
        assert.equal(h.writes.length, 1)
        assert.equal(h.state.resetActive, false)
        failing.dispose()
    } finally { await h.close() }
})

test("reset lifecycle QF4: first context then real revert survivor/delete, partial view defers", async () => {
    const h = await resetHarness("allow")
    try {
        await h.driver.context((await h.native()).event)
        const policy = h.services.resetDelivery
        const view = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        // A revert strictly after the invoker leaves it; the delete case below reverts at the invoker itself.
        const keep: LifecycleEvent = { type: "revert", sessionID: SESSION, boundary: h.invokerSeq + 1, deletedAssistantIDs: [], droppedSyntheticIDs: [] }
        assert.equal(await policy.lifecycle(keep, view, h.state), "retained")
        assert.equal(await policy.lifecycle(keep, { ...view, rows: [] }, h.state), "no-evidence")
        // Only revert and reconcile may earn deletion evidence. Core has no compaction or handover event, so
        // the guard is pinned with a still-existing event type over the same empty view; a reconcile over that
        // view would end the reset (the missed-revert test below proves a real deletion does).
        assert.equal(await policy.lifecycle({ type: "retired", sessionID: SESSION, ids: [], reason: "content-changed" },
            { ...view, rows: [] }, h.state), "no-evidence")
        await h.core.drive.revert(h.invokerSeq)
        assert.equal(await policy.lifecycle({ ...keep, boundary: h.invokerSeq, deletedAssistantIDs: [id("reset_invoker")] },
            await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }), h.state), "ended")
        assert.equal(h.state.resetEndThisPreparation?.cause, "invoker-gone")
    } finally { await h.close() }
})

test("reset missed revert: actual C0 deletion with callback omitted is repaired by genuine raw reconcile", async () => {
    const h = await resetHarness("refuse")
    let registration: { dispose(): Promise<void> } | undefined
    try {
        await h.driver.context((await h.native()).event)
        const state = h.state, outcomes: string[] = []
        const notices = JSON.stringify(state.noticeDelivery.successfulKeys), writes = h.writes.length
        // Fault injection at the C0 callback, not a fabricated revert event or raw-row edit.
        // Core really deletes; the reset observer deliberately misses that one callback.
        registration = await h.core.domain.register({ ...h.owner.registration, hooks: {
            ...h.owner.registration.hooks,
            lifecycle: async (event) => {
                if (event.type !== "reconcile") return
                const view = await h.context.view(SESSION, { presented: false, boundary: "latest" })
                outcomes.push(await h.services.resetDelivery.lifecycle(event, view, state))
            },
        } })
        await h.core.drive.revert(h.invokerSeq)
        assert.equal(state.resetActive, true, "the omitted callback has not repaired grants")
        const raw = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        assert.ok(raw.rows.length > 0)
        assert.equal(raw.rows.some((item) => item.id === id("reset_invoker")), false)
        h.clearCalls()
        await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
        assert.deepEqual(outcomes, ["ended"])
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.resetEndThisPreparation?.cause, "invoker-gone")
        assert.equal(h.calls.targetedBodies, 0, "complete metadata already proves whole-row deletion")
        assert.equal(JSON.stringify(state.noticeDelivery.successfulKeys), notices, "reset repair does not re-arm notices")
        assert.equal(h.writes.length, writes)
    } finally { await registration?.dispose(); await h.close() }
})

test("reset raw reconcile: a Core-omitted stored invoker survives with exactly one targeted proof", async () => {
    const h = await resetHarness("allow")
    let registration: { dispose(): Promise<void> } | undefined
    try {
        await h.driver.context((await h.native()).event)
        const base = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        const accepted = await h.core.domain.commit(SESSION, { base: base.revision, author: { kind: "operator" },
            records: [{ id: "omit-reset-invoker", kind: "omit", intervals: [{ lo: h.invokerSeq, hi: h.invokerSeq }] }] })
        assert.ok(accepted.ok)
        const shown = await h.core.domain.view(SESSION, { presented: true, boundary: model })
        assert.equal(shown.rows.some((item) => item.id === id("reset_invoker")), false)
        const outcomes: string[] = []
        registration = await h.core.domain.register({ ...h.owner.registration, hooks: {
            ...h.owner.registration.hooks,
            lifecycle: async (event) => {
                const raw = await h.context.view(SESSION, { presented: false, boundary: "latest" })
                assert.ok(raw.rows.some((item) => item.id === id("reset_invoker")), "raw metadata is not the shown/model population")
                outcomes.push(await h.services.resetDelivery.lifecycle(event, raw, h.state))
            },
        } })
        h.clearCalls()
        await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
        assert.deepEqual(outcomes, ["retained"])
        assert.equal(h.state.resetActive, true)
        assert.equal(h.state.resetCarrier!.presentationPending, false)
        assert.equal(h.calls.targetedBodies, 1)
        assert.equal(h.calls.allBodies, 0)
    } finally { await registration?.dispose(); await h.close() }
})

test("reset raw reconcile: present metadata plus missing body defers; awaited old-carrier proof cannot change a new episode", async () => {
    const h = await resetHarness("allow")
    try {
        await h.driver.context((await h.native()).event)
        const raw = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        const event: LifecycleEvent = { type: "reconcile", sessionID: SESSION }
        const unavailable = createIcmV2ResetDelivery({ config: h.config, logger: h.logger, context: {
            bodies: async (_session, ids, options) => {
                assert.deepEqual(ids, [id("reset_invoker")]); assert.equal(options.presented, false)
                return []
            },
        } })
        assert.equal(await unavailable.lifecycle(event, raw, h.state), "no-evidence")
        assert.equal(h.state.resetActive, true)
        const replaced = createIcmV2ResetDelivery({ config: h.config, logger: h.logger, context: {
            bodies: async (...args) => {
                h.state.resetCarrier = { ...h.state.resetCarrier! }
                return h.core.domain.bodies(...args)
            },
        } })
        const old = h.state.resetCarrier
        assert.equal(await replaced.lifecycle(event, raw, h.state), "no-evidence")
        assert.notEqual(h.state.resetCarrier, old)
        assert.equal(h.state.resetActive, true)
        assert.equal(h.state.resetEndThisPreparation, null)
    } finally { await h.close() }
})

test("reset binding pure default/ephemeral identities: recorded authority unchanged, no bodies, accepted !shell exception", () => {
    const state = createSessionState(), config = deepCloneConfig(defaultConfig)
    config.contextAwareness.thresholds.managementPhase = 0
    state.sessionId = SESSION
    state.resetActive = state.allPromoted = true
    state.contextAwareness.managementPhaseActive = true
    state.resetCarrier = { invoker: { kind: "tool-call", messageId: id("reset_invoker"), partId: "raw-part", callId: CALL },
        appended: true, presentationPending: true, retargetedPhase: null }
    const recorded = { ...state.resetCarrier.invoker }, messages = canonicalCountingView({ messages: [
        Message.make({ id: id("reset_invoker"), role: "assistant", content: [ToolCallPart.make({ id: CALL, name: "shell", input: {} })] }),
        Message.tool(ToolResultPart.make({ id: CALL, name: "shell", result: { type: "text", value: renderResetMethodBlock() } })),
    ] }, undefined, policyAnchor).messages
    const logger: any = Object.fromEntries(["debug", "info", "warn", "error"].map((key) => [key, () => {}]))
    logger.forSession = () => logger
    const helper = createIcmV2ResetDelivery({ config, logger, context: { bodies: async () => { throw new Error("no automatic raw binding") } } })
    assert.equal(helper.beforeNotices({ sessionID: SESSION, assistantMessageID: id("row") }, state, messages), "settled")
    assert.deepEqual(state.resetCarrier!.invoker, recorded)
    assert.equal(helper.beforeNotices({ sessionID: SESSION, assistantMessageID: id("row") }, state, []), "none",
        "ordinary same-row retry has no new first-presentation policy")
    assert.equal(helper.beforeNotices({ sessionID: SESSION, assistantMessageID: id("later_row") }, state, [], true), "none",
        "a later load's floor cannot revoke an already delivered ordinary-history method")
    assert.equal(state.resetActive, true)
    // With no native binding option the old raw tuple remains the default policy.
    const original = createSessionState()
    Object.assign(original, { sessionId: SESSION, resetActive: true, resetCarrier: { ...state.resetCarrier!, presentationPending: true } })
    assert.equal(checkResetFirstPresentation(original, config, logger, messages, "prompt"), "ended")
    state.resetCarrier = null // CP074 §2.12: USER !shell intentionally has no method carrier
    assert.equal(helper.beforeNotices({ sessionID: SESSION, assistantMessageID: id("user_shell") }, state, []), "none")
    assert.equal(state.resetActive, true)
})
