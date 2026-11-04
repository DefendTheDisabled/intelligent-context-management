import assert from "node:assert/strict"
import { test } from "node:test"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { getCapacityFigure } from "../lib/state/context-count"
import { projectOverflow } from "../lib/messages/overflow-protection"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { mapRow } from "../lib/host/v2/evidence"
import type { RecordsSession } from "../lib/host/v2/policy-view"
import type { Reading, ContextDomain } from "../lib/host/v2/owner-contract"
import { icmLabelTemplate, commitLabelTemplate } from "../lib/host/v2/labels"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"

const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
const rowID = "msg_m2a_anchor" as Reading["assistantMessageID"]
const tokens = { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const request = (messages: Message[]) => ({ messages, system: [], tools: [] }) as unknown as LLMRequest
const message = (role: string, id: string | undefined, content: unknown[]) => ({ role, id, content }) as Message

async function sample(anchorHasTool: boolean, earlierOutput?: string) {
    const output = "fresh tool result ".repeat(3_000)
    const raw = decodeRow({ id: rowID, type: "assistant", agent: "build",
        model: { providerID: "test", id: "model" }, time: { created: 100, completed: 200 }, tokens,
        content: [{ type: "text", text: "answer" }, ...(anchorHasTool ? [{ type: "tool", id: "call_anchor", name: "read",
            state: { status: "completed", input: { path: "source.txt" }, content: [{ type: "text", text: output }] },
            time: { created: 101, completed: 199 } }] : [])] })
    const sourceID = "msg_m2a_source" as Reading["assistantMessageID"]
    const earlier = earlierOutput === undefined ? [] : [{ seq: 1, message: decodeRow({ id: sourceID,
        type: "assistant", agent: "build", model: { providerID: "test", id: "model" },
        time: { created: 10, completed: 20 }, content: [{ type: "tool", id: "call_source", name: "read",
            state: { status: "completed", input: {}, content: [{ type: "text", text: earlierOutput }] },
            time: { created: 11, completed: 19 } }] }) }]
    const core = createFake(earlier, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const revision = (await core.domain.view(SESSION, { presented: false })).revision
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: rowID, attempt: 0,
        revision, boundary: facts().model, request: request([]) })
    core.drive.append({ seq: core.drive.snapshot().clock + 1, message: raw })
    core.drive.reading({ assistantMessageID: rowID, tokens })
    const reading = (await core.domain.readings(SESSION, {})).find((value) => value.assistantMessageID === rowID)!
    const f = { ...facts(revision), reading, capacity: { ...facts().capacity,
        context: 200_000, input: 200_000, ceiling: 180_000, auto: false } }
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const config = structuredClone(defaultConfig); config.compactionAuto = false
    const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config, logger })
    await accounting.preRender(f)
    const anchor = message("assistant", rowID, [{ type: "text", text: "answer" }, ...(anchorHasTool ? [
        { type: "tool-call", id: "call_anchor", name: "read", input: { path: "source.txt" } },
    ] : [])])
    const result = message("tool", undefined, [{ type: "tool-result", id: "call_anchor", name: "read",
        result: { type: "text", value: output } }])
    const sources = new Map<Message, { row: Reading["assistantMessageID"]; item?: number }>(
        [[anchor, { row: rowID }], [result, { row: rowID, item: 1 }]],
    )
    const sourceCall = message("assistant", sourceID, [{ type: "tool-call", id: "call_source", name: "read", input: {} }])
    const sourceResult = message("tool", undefined, [{ type: "tool-result", id: "call_source", name: "read",
        result: { type: "text", value: earlierOutput ?? "" } }])
    sources.set(sourceCall, { row: sourceID }); sources.set(sourceResult, { row: sourceID, item: 0 })
    const project = (messages: Message[]) => accounting.project({ ...f, assistantMessageID: "msg_m2a_next" as any,
        attempt: 0, request: request(messages), sources })
    return { core, raw, slot, config, accounting, anchor, result, sources, project, f,
        sourceID, sourceCall, sourceResult }
}

test("A2 independent oracle: the bound reading's own tool result is unmeasured growth", async () => {
    const t = await sample(true)
    const actual = await t.project([t.anchor, t.result])
    const frame = t.accounting.getFrame(SESSION)!
    const mapped = mapRow(SESSION, t.raw)!
    const finish = mapped.parts.find((part) => part.type === "step-finish")
    assert.ok(finish, "the authoritative v1 oracle is bound to an actual mapped finish")
    const v1 = createSessionState()
    v1.modelContextLimit = v1.modelInputLimit = 200_000
    v1.contextAwareness.lastTokenCount = 10_000
    v1.contextAwareness.lastTokenCountProvenance = "measured"
    v1.overflowBoundEffects.reading = { messageId: rowID, timeCreated: 100, stepFinishPartId: finish.id }
    const expected = projectOverflow(v1, t.config, [mapped], new Set(), frame.counter,
        { actualPresentation: true, offCharge: 0 })
    assert.ok(expected)
    assert.ok(expected.components.postReadingGrowth > 1_000, "positive v1 anchor-tool growth witness")
    assert.equal(actual.figure, expected.projected,
        "Core's source row does not put a newly produced tool result into the provider usage D")
})

test("A2 independent oracle: ordinary post-anchor text uses the same bound v1 arithmetic", async () => {
    const t = await sample(false)
    const later = message("user", "msg_later", [{ type: "text", text: "new material" }])
    const actual = await t.project([t.anchor, later])
    const frame = t.accounting.getFrame(SESSION)!
    const mapped = mapRow(SESSION, t.raw)!
    const v1 = createSessionState()
    v1.modelContextLimit = v1.modelInputLimit = 200_000
    v1.contextAwareness.lastTokenCount = 10_000
    v1.contextAwareness.lastTokenCountProvenance = "measured"
    v1.overflowBoundEffects.reading = { messageId: rowID, timeCreated: 100,
        stepFinishPartId: mapped.parts.find((part) => part.type === "step-finish")!.id }
    const next: any = { info: { id: "msg_later", role: "user", time: { created: 300 } },
        parts: [{ id: "msg_later#0", type: "text", text: "new material" }] }
    const expected = projectOverflow(v1, t.config, [mapped, next], new Set(), frame.counter,
        { actualPresentation: true, offCharge: 0 })!
    assert.equal(actual.figure, expected.projected)
})

test("A2 repeated project: same-row final figure replaces the provisional one", async () => {
    const t = await sample(false)
    const first = message("user", "msg_later", [{ type: "text", text: "large ".repeat(5_000) }])
    const second = message("user", "msg_later", [{ type: "text", text: "small" }])
    const provisional = await t.project([t.anchor, first])
    const final = await t.project([t.anchor, second])
    assert.ok(provisional.figure > final.figure)
    assert.equal(final.figure, 10_000 + t.accounting.getFrame(SESSION)!.counter.countBatch(["small"]) + 4)
    assert.equal(getCapacityFigure(t.slot.policy!)!.count, final.figure)
    assert.equal(t.accounting.getFrame(SESSION)!.request.messages[1], second)
})

test("A2 counter mismatch: an own retire-restoration never loses its positive growth", async () => {
    const full = "restored pre-anchor body ".repeat(2_000), short = "small"
    const t = await sample(false, full)
    const old = await t.core.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [
        { id: "old-head", kind: "replace", field: "tool.output", target: { messageID: t.sourceID, callID: "call_source" },
            value: short, meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "extract-distill", form: "extract-distill" } },
    ] })
    assert.ok(old.ok)
    const reading = { ...t.f.reading, revision: old.revision }
    const observed = { ...t.f, revision: old.revision, reading }
    await t.accounting.preRender(observed)
    ;(t.sourceResult.content[0] as any).result.value = short
    const shown = [t.sourceCall, t.sourceResult, t.anchor]
    await t.accounting.project({ ...observed, assistantMessageID: "msg_m2a_next" as any,
        attempt: 0, request: request(shown), sources: t.sources })
    const counter = t.accounting.getFrame(SESSION)!.counter
    const batch = { base: old.revision, author: { kind: "operator" as const }, records: [], retire: ["old-head"],
        delta: { total: -40_000, pre: -40_000, post: 0, counter: "an-unavailable-prior-counter" } }
    const accepted = await t.core.domain.commit(SESSION, batch)
    assert.ok(accepted.ok)
    t.accounting.observeCommit(SESSION, batch, accepted, reading.seq)
    await t.accounting.preRender({ ...observed, revision: accepted.revision })
    ;(t.sourceResult.content[0] as any).result.value = full
    const actual = await t.accounting.project({ ...observed, revision: accepted.revision,
        assistantMessageID: "msg_m2a_next" as any, attempt: 0, request: request(shown), sources: t.sources })
    const restoredGrowth = counter.count(full) - counter.count(short)
    assert.ok(restoredGrowth > 1_000)
    assert.ok(actual.figure >= 10_000 + restoredGrowth,
        "missing old-currency removal proof cannot also erase a currently restored body")
})

test("A2 unbound reading: known anchor remains usable without inventing removal credit", async () => {
    const t = await sample(false, "already measured source ".repeat(2_000))
    const reading = { ...t.f.reading, revision: undefined }
    await t.accounting.preRender({ ...t.f, reading })
    const actual = await t.accounting.project({ ...t.f, reading, assistantMessageID: "msg_m2a_next" as any,
        attempt: 0, request: request([t.sourceCall, t.sourceResult, t.anchor]), sources: t.sources })
    assert.equal(actual.figure, 10_000,
        "unbound forbids removal credit; it does not make every already measured raw row new growth")
    assert.ok(t.accounting.getFrame(SESSION)!.view.anchorIndex >= 0)
})

test("A2 restart: an unchanged template already covered by the reading is not a new change", async () => {
    const t = await sample(false, "an earlier measured result")
    const template = icmLabelTemplate(t.config)
    const before = await t.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    t.slot.ownerState = (await loadIcmV2State(t.core.domain, SESSION, before)).state
    let batch!: Parameters<ContextDomain["commit"]>[1]
    const labelled = await commitLabelTemplate({ commit: (sessionID, input) => {
        batch = input
        return t.core.domain.commit(sessionID, input)
    } }, SESSION, before, template, t.slot)
    assert.ok(labelled?.ok)
    t.accounting.observeCommit(SESSION, batch, labelled, t.f.reading.seq)
    const suffix = (ordinal: number) => template.separator + template.open + template.prefix +
        String(ordinal).padStart(template.minDigits, "0") + template.close
    ;(t.sourceResult.content[0] as any).result.value = "an earlier measured result" + suffix(1)
    ;(t.anchor.content[0] as any).text = "answer" + suffix(2)
    // R's input has the earlier row's label, not R's own newly generated label.
    // This is a fake binding witness, not a native provider run.
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: rowID, attempt: 0,
        revision: labelled.revision, boundary: t.f.model, request: request([t.sourceCall, t.sourceResult]) })
    t.core.drive.reading({ assistantMessageID: rowID, tokens })
    const reading = (await t.core.domain.readings(SESSION, {})).find((entry) => entry.assistantMessageID === rowID)!
    assert.equal(reading.revision, labelled.revision)
    const later = await t.core.domain.commit(SESSION, { base: labelled.revision, author: { kind: "operator" }, records: [] })
    assert.ok(later.ok)
    const shown = request([t.sourceCall, t.sourceResult, t.anchor])
    await t.accounting.preRender({ ...t.f, revision: later.revision, reading })
    const warm = await t.accounting.project({ ...t.f, revision: later.revision, reading,
        assistantMessageID: "msg_m2a_next" as any, attempt: 0, request: shown, sources: t.sources })
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    slot.ownerState = (await loadIcmV2State(t.core.domain, SESSION,
        await t.core.domain.view(SESSION, { presented: false, boundary: "latest" }))).state
    const cold = createIcmV2Accounting({ context: t.core.domain, getSlot: () => slot, config: t.config, logger })
    await cold.preRender({ ...t.f, revision: later.revision, reading })
    const actual = await cold.project({ ...t.f, revision: later.revision, reading,
        assistantMessageID: "msg_m2a_next" as any, attempt: 0, request: shown, sources: t.sources })
    assert.equal(actual.figure, warm.figure,
        "restart cannot move an already covered earlier-row template change past the reading")
    assert.equal(warm.figure, 10_000 + t.accounting.getFrame(SESSION)!.counter.count(suffix(2)),
        "R's new label is actual new presentation, separate from earlier rows' covered labels")
})
