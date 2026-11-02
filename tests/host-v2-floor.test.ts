import assert from "node:assert/strict"
import { test } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { stageOperation } from "../lib/state/staged-queue"
import { authoredAt } from "../lib/host/v2/records/read"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { createIcmV2Floor, floorNeed } from "../lib/host/v2/floor"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import type { OwnerHooks, Reading, ContextDomain } from "../lib/host/v2/owner-contract"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { decodeAccountingDelta, creditAfterReading } from "../lib/host/v2/accounting-facts"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { buildOverflowReplacementNotice } from "../lib/messages/overflow-protection"
import { overflowCounterForKind } from "../lib/token-utils"
import { prepareStagedQueue, prepareDegradedCommitCandidate, valueQueueApplication, installStagedQueue } from "../lib/state/staged-queue"
import { bindPreparedQueue, toolCallBoundaryFromKey } from "../lib/state/bind"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { projectPostInstallState } from "../lib/tools/execute"
import { measureMessageTokensFor } from "../lib/tools/compress"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility"
import { commitFinishedGraph } from "../lib/host/v2/records/compile"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline"
import { effectiveAccumulationAnchor } from "../lib/state/persistence"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { commitIcmV2StateRebased } from "../lib/host/v2/state-commit"
import { observeStateOnlyAccountingCommit } from "../lib/host/v2/accounting-facts"
import { applicationPrice, applicationPartition } from "../lib/host/v2/application-accounting"

const id = (name: string) => `msg_floor_${name}` as Reading["assistantMessageID"]
const usage = (n = 10000) => ({ input: n - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } })
const message = (role: string, id: string | undefined, content: unknown[]) => ({ role, id, content }) as Message
const request = (messages: Message[]) => ({ messages, system: [], tools: [] }) as unknown as LLMRequest
const raw = (seq: number, name: string, content: unknown[], extra: object = {}) => ({ seq, message: decodeRow({
    id: id(name), type: "assistant", agent: "build", model: facts().model, content,
    time: { created: seq * 100, completed: seq * 100 + 1 }, ...extra,
}) })
const tool = (call: string, body: string, name = "read", extra: object = {}) => ({ type: "tool", id: call, name,
    state: { status: "completed", input: {}, content: [{ type: "text", text: body }] }, time: { created: 100, completed: 101 }, ...extra })
const config = () => { const c = structuredClone(defaultConfig); c.compactionAuto = false
    c.contextAwareness.overflowProtection.maxWithheldOutputs = 16; return c }
type FloorInput = Parameters<OwnerHooks["floor"]>[0]

async function setup(options: { body?: string; spare?: string; extra?: unknown[]; now?: () => number; noReading?: boolean } = {}) {
    const logs: { message: string; data: any }[] = [], logger: any = { info(message: string, data: any) { logs.push({ message, data }) },
        debug(message: string, data: any) { logs.push({ message, data }) }, warn() {}, error() {} }
    const body = options.body ?? "source material ".repeat(500), spare = options.spare ?? "recoverable spare ".repeat(700)
    const input = { targets: [{ id: "old", distillation: "large staging text ".repeat(400) }] }
    const core = createFake([raw(1, "body", [tool("call_body", body)]), raw(2, "spare", [tool("call_spare", spare), ...options.extra ?? []]),
        raw(3, "stage", [tool("call_stage", "queued", "extract-distill", { state: { status: "completed", input, content: [{ type: "text", text: "queued" }] } })]),
        raw(4, "reading", [{ type: "text", text: "answer" }], { tokens: usage() }),
        raw(5, "next", [], { time: { created: 500 } })], { sessionID: SESSION, budgets: { floor: 2000, preRender: 2000, prepared: 2000 } })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(facts())
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const c = config(), revision = (await core.domain.view(SESSION, { presented: false })).revision
    const reading: Reading | undefined = options.noReading ? undefined : { assistantMessageID: id("reading"), seq: 4, revision, tokens: usage() }
    let f = { ...facts(revision), reading, capacity: { ...facts().capacity, context: 1_000_000, input: 1_000_000, ceiling: 900_000, auto: false } }
    const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config: c, logger })
    let reads = 0
    const context: ContextDomain = { ...core.domain, view: async (...args) => { reads++; return core.domain.view(...args) } }
    const floor = createIcmV2Floor({ ...accounting, context, getSlot: () => slot, config: c, logger, now: options.now })
    const hooks: OwnerHooks = { ...FOUNDATION_OWNER.hooks, project: accounting.project, floor: floor.floor,
        preRender: async (input) => { await floor.preRender(input); await accounting.preRender(input) },
        prepared: async (input) => { await floor.prepared(input); await accounting.prepared(input) } }
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks })
    const shown = async () => {
        const rows = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: f.model })
        const messages: Message[] = [], sources: Parameters<OwnerHooks["project"]>[0]["sources"] = new Map()
        for (const row of rows) {
            if (row.type === "assistant") {
                const content: any[] = [], results: { item: number; part: any }[] = []
                for (const [index, part] of row.content.entries()) {
                    if (part.type === "tool") { content.push({ type: "tool-call", id: part.id, name: part.name, input: part.state.input, providerExecuted: part.executed === true })
                        results.push({ item: index, part: { type: "tool-result", id: part.id, name: part.name, providerExecuted: part.executed === true,
                            result: { type: "content", value: "content" in part.state ? part.state.content : [] }, resultType: part.state.status === "error" ? "error" : undefined } })
                    } else if (part.type === "text") content.push({ type: "text", text: part.text })
                }
                if (!content.length) continue
                const a = message("assistant", row.id, content); messages.push(a); (sources as Map<Message, any>).set(a, { row: row.id })
                for (const r of results) { const m = message("tool", undefined, [r.part]); messages.push(m); (sources as Map<Message, any>).set(m, { row: row.id, item: r.item }) }
            } else if ("text" in row && typeof row.text === "string") { const m = message("user", row.id, [{ type: "text", text: row.text }]); messages.push(m); (sources as Map<Message, any>).set(m, { row: row.id }) }
        }
        return { request: request(messages), sources }
    }
    const project = async (name = "next", attempt = 0, custom?: Awaited<ReturnType<typeof shown>>) => {
        const view = await core.domain.view(SESSION, { presented: false }); f = { ...f, revision: view.revision }
        await hooks.preRender(f)
        const sent = custom ?? await shown()
        const result = await accounting.project({ ...f, assistantMessageID: id(name), attempt, ...sent })
        return { ...sent, result }
    }
    await project()
    const stage = async (replacement = "short", callID = "call_body") => {
        slot.policy!.contextAwareness.managementPhaseActive = true
        const current = await readPolicyView(core.domain, SESSION, slot, c, logger), counter = activeOrdinaryCounter(slot.policy!)
        const original = callID === "call_body" ? body : spare
        const op = stageOperation(slot.policy!, { tool: "extract-distill", callID, replacementText: replacement,
            originalTokens: counter.count(original), replacementTokens: counter.count(replacement), plannedDelta: counter.count(original) - counter.count(replacement),
            origins: new Map(), authoredKey: authoredAt(current.basis.mapped, 3, "call_stage") }).operation
        slot.queueBasis = current.basis
        return op
    }
    const inputFor = async (mode: "prepare" | "late" = "late", projected = 10000, counts?: { input: number; limit: number; unit: "tokens" }): Promise<FloorInput> => ({
        sessionID: SESSION, revision: (await core.domain.view(SESSION, { presented: false })).revision, projected, tailSeq: 4,
        ...(mode === "late" ? { mode, target: projected, rejected: { message: "raw overflow" }, counts } : { mode }),
    })
    const settle = async (outcome: Awaited<ReturnType<typeof core.drive.floor>>, name = "next", attempt = 0) => {
        const sent = await project(name, attempt)
        const prepared = await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt, revision: f.revision,
            boundary: f.model, request: sent.request, floor: outcome.floor })
        return { ...sent, prepared }
    }
    return { core, slot, c, accounting, floor, hooks, project, shown, stage, inputFor, settle, logs, f: () => f, reads: () => reads }
}

test("late arithmetic: native margin precedes ratio; provider/effective limit outranks catalog", () => {
    const c = config(), late = (p: number, i?: number, l?: number): FloorInput => ({ mode: "late", sessionID: SESSION, revision: 1, tailSeq: 4,
        projected: p, target: p, rejected: {}, ...(i !== undefined ? { counts: { input: i, limit: l!, unit: "tokens" } } : {}) })
    assert.equal(floorNeed(late(840000, 210000, 200000), c, 1000000), 104000)
    assert.equal(floorNeed(late(150000, 160000, 128000), c, 1000000), 45000)
    assert.equal(floorNeed(late(5000), c), 5000)
    assert.equal(floorNeed(late(0, 210000, 200000), c, 1000000), 26000)
    for (const p of [0, NaN, -1, Infinity]) assert.equal(floorNeed(late(p), c), null)
    assert.equal(floorNeed(late(100000, 100000, 200000), c), 16000)
})

test("real v1 T0 + withholding: proved adoption clears its queue snapshot before second projection", async () => {
    const t = await setup(), op = await t.stage(), before = t.accounting.getFrame(SESSION)!
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
    assert.equal(t.slot.policy!.stagedOps[0], op)
    const sent = await t.project()
    const facts = t.floor.facts(SESSION)!
    assert.ok(facts.recordIDs.length >= 2)
    assert.equal(t.slot.policy!.stagedOps.length, 0, "own-ID proof adopts the accepted objects before context composition")
    const view = await t.core.domain.view(SESSION, { presented: false, bodies: true })
    const delta = decodeAccountingDelta(view.commits.at(-1)!.delta, t.accounting.getFrame(SESSION)!.counter.kind)!
    assert.ok(delta.raw!.total > 1000)
    assert.equal(sent.result.figure, 10000 - delta.pre)
    assert.ok(sent.result.figure < 10000)
    assert.equal(t.slot.policy!.stats.totalManageTokens, t.slot.ownerState.stats.totalManageTokens)
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: view.revision,
        boundary: t.f().model, request: sent.request, floor: outcome.floor })
    assert.equal(t.slot.policy!.stagedOps.length, 0)
    assert.equal(t.slot.policy!.composedPlan.valid, true)
    assert.equal(t.floor.facts(SESSION)!.figure, sent.result.figure)
    assert.equal(before.request.messages.some((m) => JSON.stringify(m).includes("icm_floor_")), false)
    assert.ok(t.logs.some((entry) => entry.message === "Overflow queue-execution applied"))
})

for (const budget of [false, true]) test(`R67 actual planner ${budget ? "over" : "within"} budget: first floor request inputs`, async () => {
    let over = false
    const t = await setup({ now: () => over ? 101 : 0 }), op = await t.stage("large staging text ".repeat(400))
    const select = t.accounting.select
    const floor = createIcmV2Floor({ ...t.accounting, select: (session, input) => { const result = select(session, input); if (budget) over = true; return result },
        context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any, now: () => over ? 101 : 0 })
    const start = performance.now(), batch = await floor.floor(await t.inputFor()), elapsed = performance.now() - start
    assert.ok(batch.commit, JSON.stringify(t.logs))
    const hides = batch.commit.records.filter((r) => (r.meta as any)?.kind === "applied-call")
    assert.equal(hides.length > 0, !budget)
    const original = (await t.shown()).request.messages.find((m) => m.id === id("stage"))!
    assert.ok(JSON.stringify(original).includes("large staging text"))
    const accepted = await t.core.domain.commit(SESSION, { ...batch.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const first = (await t.shown()).request.messages.find((m) => m.id === id("stage"))!
    assert.equal(JSON.stringify(first).includes("large staging text"), budget)
    assert.equal(t.slot.policy!.stagedOps[0], op)
    console.log(`R67 ${budget ? "deferred" : "included"}: added floor cost ${elapsed.toFixed(3)}ms / 100ms; fake fixture, not native guarantee`)
})

test("T0 refusal falls back to independently priced withholding and keeps staged object", async () => {
    const t = await setup(), op = await t.stage()
    const result = await t.floor.floor(await t.inputFor())
    assert.ok(result.commit && result.fallback)
    assert.notDeepEqual(result.commit.delta, result.fallback.delta)
    const invalid = { ...result.commit, records: [...result.commit.records, { id: "invalid", kind: "replace" as const,
        field: "tool.output" as const, target: { messageID: id("missing"), callID: "none" }, value: "x" }] }
    const rejected = await t.core.domain.commit(SESSION, { ...invalid, author: { kind: "preparation" } })
    assert.equal(rejected.ok, false)
    const accepted = await t.core.domain.commit(SESSION, { ...result.fallback, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const outcome = { floor: { mode: "late" as const, accepted: "fallback" as const }, accepted: 1, results: [rejected, accepted] }
    await t.settle(outcome)
    assert.equal(t.slot.policy!.stagedOps[0], op)
    assert.equal(t.slot.queueBasis, null, "the accepted withholding changed records even though tier zero was refused")
    assert.equal(t.slot.policy!.stats.totalManageTokens, 0)
    const view = await t.core.domain.view(SESSION, { presented: false })
    assert.deepEqual(t.floor.facts(SESSION)!.recordIDs, view.records.map((r) => r.id))
})

test("no prepared / none outcome retains queue; metadata lookalikes do not prove acceptance", async () => {
    const t = await setup(), op = await t.stage(), offer = await t.floor.floor(await t.inputFor())
    assert.ok(offer.commit)
    const foreign = await t.core.domain.commit(SESSION, { ...offer.commit, author: { kind: "operator" } })
    assert.ok(foreign.ok)
    await t.project()
    assert.equal(t.floor.facts(SESSION), undefined)
    assert.equal(t.slot.policy!.stagedOps[0], op)
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: foreign.revision,
        boundary: t.f().model, request: (await t.shown()).request, floor: { mode: "late", accepted: "none" } })
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

test("post-await new staging survives the matching original operation clear", async () => {
    const t = await setup(), old = await t.stage(), outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit")
    const second = { ...old, seq: old.seq + 1, callID: "another-call" }
    t.slot.policy!.stagedOps.push(second)
    await t.settle(outcome)
    assert.deepEqual(t.slot.policy!.stagedOps, [second])
    assert.ok(t.slot.policy!.stagedPrimaryTargets.has("another-call"))
    assert.equal(t.slot.policy!.composedPlan.valid, false, "the old preview is not authority for the remaining new staging")
})

test("CB4 slow or unknown fresh-read cost never performs a blind read; withholding continues", async () => {
    for (const cost of [null, 1000]) {
        const t = await setup(), op = await t.stage(); t.slot.queueBasis = null; t.slot.lastPolicyReadMs = cost
        let reads = 0
        const readBasis = t.accounting.readBasis
        const floor = createIcmV2Floor({ ...t.accounting, readBasis: (...args) => { reads++; return readBasis(...args) }, context: t.core.domain,
            getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
        const result = await floor.floor(await t.inputFor())
        assert.equal(reads, 1, "the admission callback is used, not a body read")
        assert.ok(result.commit)
        assert.equal(result.commit.records.every((r) => (r.meta as any)?.kind === "withholding"), true)
        assert.equal(t.slot.policy!.stagedOps[0], op)
    }
})

test("no-base/no-counts and missing frame return no batch; counts-only uses a token quote, never bytes", async () => {
    const t = await setup({ noReading: true })
    const unknown = await t.inputFor("late", 0)
    assert.deepEqual(await t.floor.floor(unknown), {})
    const requested = { ...unknown, mode: "late" as const, target: 0, rejected: { raw: "unchanged" }, counts: { input: 21000, limit: 20000, unit: "tokens" as const } }
    const result = await t.floor.floor(requested)
    assert.ok(result.commit)
    assert.ok(result.commit.records.every((r) => (r.meta as any)?.counter !== "bytelen"))
    assert.equal(requested.rejected.raw, "unchanged")
    const noFrame = createIcmV2Floor({ ...t.accounting, request: () => undefined, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    assert.deepEqual(await noFrame.floor(requested), {})
})

for (const long of [false, true]) test(`Core supplied ${long ? "long provider-limit" : "short effective-window"} facts are consumed without parsing raw error`, async () => {
    const t = await setup({ noReading: true }), rejected = { message: long ? "prompt is too long: 210000 tokens > 200000 maximum" : "prompt is too long: 210000 tokens" }
    const input = { ...await t.inputFor("late", 0), mode: "late" as const, target: 0, rejected, counts: { input: 210000, limit: 200000, unit: "tokens" as const } }
    assert.equal(floorNeed(input, t.c, 1000000), 26000)
    const result = await t.floor.floor(input)
    assert.ok(result.commit)
    assert.equal(input.rejected, rejected)
    // Injected-fact consumption only: the real Core owner tests its provider parser.
})

test("attachment, error, hosted, orphan and unsourced outputs never become record targets", async () => {
    const attachments = [{ type: "file", mime: "image/png", uri: "data:image/png;base64,DO_NOT_TOKENIZE" }]
    const t = await setup({ extra: [tool("call_attachment", "largest ".repeat(10000), "read", { state: { status: "completed", input: {}, content: [{ type: "text", text: "largest ".repeat(10000) }, ...attachments] } }),
        tool("call_hosted", "hosted ".repeat(1000), "read", { executed: true }),
        tool("call_error", "", "read", { state: { status: "error", input: {}, error: { type: "unknown", message: "error ".repeat(1000) } } })] })
    const sent = await t.shown(), unsourced = message("tool", undefined, [{ type: "tool-result", id: "orphan", name: "read", result: { type: "text", value: "orphan ".repeat(10000) } }])
    ;(sent.request.messages as Message[]).push(unsourced)
    await t.project("next", 0, sent)
    const result = await t.floor.floor(await t.inputFor())
    assert.ok(result.commit)
    const targets = result.commit.records.flatMap((r) => r.kind === "replace" ? [r.target.callID] : [])
    assert.ok(targets.includes("call_body") || targets.includes("call_spare"))
    for (const forbidden of ["call_attachment", "call_hosted", "call_error", "orphan"]) assert.equal(targets.includes(forbidden), false)
})

test("actual label remains exactly once for pricing, never in the Core replacement value", async () => {
    const t = await setup({ spare: "small" }), sent = await t.shown(), suffix = "\n<icm-id>msg0000</icm-id>"
    const result = sent.request.messages.find((m) => m.role === "tool")!
    const content: any = result.content[0]; content.result.value[0].text += suffix
    const frame = await t.project("next", 0, sent)
    const data = t.accounting.getFrame(SESSION)!, part: any = data.view.messages[0].parts[0]
    part.state.metadata.icmFloorSuffix = suffix
    const batch = await t.floor.floor(await t.inputFor())
    const replacement = batch.commit!.records.find((r) => r.kind === "replace" && r.target.callID === "call_body")! as any
    assert.ok(replacement); assert.equal(replacement.value.includes(suffix), false)
    const notice = buildOverflowReplacementNotice("call_body", { tool: "read", tier: "rerun-safe", estimatedTokens: data.counter.count(part.state.output.slice(0, -suffix.length)) })
    const expected = data.counter.count(part.state.output) - data.counter.count(notice + suffix)
    const delta = decodeAccountingDelta(batch.commit!.delta, data.counter.kind)!
    assert.equal(delta.total, expected)
    assert.equal(replacement.value, notice)
    assert.equal(frame.request.messages.find((m) => m.role === "tool"), result)
})

test("409 live adoption: 10000 − actual T0 1000 − actual withholding 500 = 8500", async () => {
    const counter = LEGACY_BODY_COUNTER, replacement = "short"
    const find = (accept: (text: string) => boolean) => { for (let n = 1; n < 3000; n++) { const text = " x".repeat(n); if (accept(text)) return text } throw new Error("token fixture unavailable") }
    const body = find((text) => counter.countBatch(["{}", text]) - counter.countBatch(["{}", replacement]) === 1000)
    const recovery = overflowCounterForKind("bytelen")!
    const spare = find((text) => counter.count(text) - counter.count(buildOverflowReplacementNotice("call_spare", {
        tool: "read", tier: "rerun-safe", estimatedTokens: recovery.count(text) })) === 500)
    const t = await setup({ body, spare }); await t.stage(replacement)
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit")
    const final = await t.settle(outcome)
    const actual = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(decodeAccountingDelta(actual.commits.at(-1)!.delta)!.raw!.total, 1500)
    assert.equal(final.result.figure, 8500)
    assert.equal(t.slot.policy!.stats.totalManageTokens, 1000, "withholding adds no management lifetime credit")
    assert.equal(t.floor.facts(SESSION)!.figure, 8500)
})

test("XR5 late and subsequent prepare offers adopt their OWN commits while report stays late", async () => {
    const t = await setup(); await t.stage()
    t.c.contextAwareness.overflowProtection.safetyMargin = 0
    t.c.contextAwareness.overflowProtection.operationalRoom = 1
    const late = await t.core.drive.floor(await t.inputFor())
    assert.equal(late.floor.accepted, "commit")
    await t.project("new_row", 1)
    const first = t.floor.facts(SESSION)!.recordIDs
    assert.ok(first.length)
    t.c.contextAwareness.overflowProtection.safetyMargin = 4000
    t.c.contextAwareness.overflowProtection.operationalRoom = 12000
    await t.project("new_row", 1)
    const again = await t.core.drive.floor(await t.inputFor("prepare", 999999))
    assert.equal(again.floor.accepted, "commit")
    const sent = await t.project("new_row", 1), view = await t.core.domain.view(SESSION, { presented: false })
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("new_row"), attempt: 1, revision: view.revision,
        boundary: t.f().model, request: sent.request, floor: late.floor })
    const actual = t.floor.facts(SESSION)!
    assert.deepEqual(actual.revisions, view.commits.map((commit) => commit.revision))
    assert.deepEqual(new Set(actual.recordIDs), new Set(view.records.map((record) => record.id)))
    assert.ok(first.every((id) => actual.recordIDs.includes(id)))
    assert.equal(actual.figure, sent.result.figure)
})

for (const kind of ["shell", "subagent"] as const) test(`real ${kind} text withholding preserves the complete envelope`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const t = await setup(), body = "recoverable result ".repeat(2000), child = "ses_floor_child", target = id(kind)
        const text = kind === "shell" ? `The following shell command was executed by the user:\n<shell id="sh1" state="completed" command="echo hi">\n${body}\n</shell>` :
            `<subagent sessionID="${child}" state="completed" description="work">\n${body}\n</subagent>`
        if (kind === "subagent") t.core.drive.append(raw(6, "launch", [tool("call_launch", "started", "subagent", {
            state: { status: "completed", input: { description: "work" }, content: [{ type: "text", text: "started" }],
                metadata: { status: "running", sessionID: child, notificationID: target } },
        })]))
        const seq = kind === "shell" ? 6 : 7
        t.core.drive.append({ seq, message: decodeRow({ id: target, type: "synthetic", text, description: "work", time: { created: seq * 100 },
            metadata: kind === "shell" ? { source: "shell", shellID: "sh1", state: "completed" } : { source: "subagent", childID: child, state: "completed" } }) })
        t.c.contextAwareness.overflowProtection.excludedTools = ["read"]
        await t.project()
        const result = await t.floor.floor({ ...await t.inputFor(), tailSeq: seq })
        const record = result.commit?.records.find((record) => record.kind === "replace" && record.target.messageID === target)
        assert.ok(record && record.kind === "replace" && record.field === "text")
        assert.ok(record.value.startsWith(text.slice(0, text.indexOf(body))))
        assert.ok(record.value.endsWith(text.slice(text.indexOf(body) + body.length)))
        assert.equal(record.value.includes(body), false)
        assert.equal(record.recoverable, true)
        assert.equal((record.meta as any).tier, kind === "shell" ? "caution" : "storage-only")
    } finally { restore() }
})

test("C9 real stage/commit/install then floor install saves token anchors across growth and restart", async () => {
    const t = await setup(), live = t.slot.policy!, logger: any = { debug() {}, info() {}, warn() {} }
    // Establish the same API-model provenance on initial R and later readings;
    // changing alias-only R into an API-qualified R is a real v1 epoch reset.
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0, revision: t.f().revision,
        boundary: t.f().model, request: (await t.shown()).request })
    await t.project()
    live.accumulationAnchor = 10000; live.accumulationCounter = 0; live.accumulationNeedsDerive = false
    const initial = await t.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const zero = await commitIcmV2StateRebased(t.core.domain, SESSION, { base: initial.revision,
        author: { kind: "preparation" }, state: { ...t.slot.ownerState, accumulationAnchor: 10000 },
        rebase: ({ state }) => ({ ...state, accumulationAnchor: 10000 }) })
    assert.equal(zero.status, "committed"); if (zero.status !== "committed") return
    t.slot.ownerState = zero.state; observeStateOnlyAccountingCommit(t.slot, initial.revision, { ok: true, revision: zero.revision })
    const grow = async (seq: number, name: string, count: number) => {
        t.core.drive.append(raw(seq, name, [{ type: "text", text: name }]))
        const revision = (await t.core.domain.view(SESSION, { presented: false })).revision
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0, revision, boundary: t.f().model, request: (await t.shown()).request })
        t.core.drive.reading({ assistantMessageID: id(name), tokens: usage(count) })
        const reading = (await t.core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id(name))!
        Object.assign(t.f(), { reading })
        await t.project(name)
    }
    await grow(6, "grow1", 13000)
    assert.equal(live.accumulationCounter, 3000, JSON.stringify({ anchor: live.accumulationAnchor, owner: t.slot.ownerState.accumulationAnchor, reading: t.f().reading, logs: t.logs }))
    await t.stage()
    t.core.drive.append(raw(7, "execute", [tool("call_execute", "executed", "execute-management")]))
    await t.project("execute")
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, logger), messages = current.basis.mapped.messages
    const local = cloneStateForValuation(live), prepared = prepareStagedQueue(local, messages, logger, measureMessageTokensFor(local, new Set()))
    const counter = t.accounting.select(SESSION, { kind: "application", projected: local, basis: current.basis }).counter
    const bound = bindPreparedQueue({ state: local, messages, prepared, currency: resolveQueueCurrencyIdentity(local, t.c, messages),
        commitBoundary: toolCallBoundaryFromKey(authoredAt(current.basis.mapped, 7, "call_execute")), countSummaryTokens: (text) => counter.count(text), path: "execute-management" })
    assert.ok(bound)
    const ready = prepareDegradedCommitCandidate(local, prepared, bound), effects = valueQueueApplication(ready, bound)
    const projected = projectPostInstallState(local, ready, bound, Date.now(), capturePreApplyEvidence(local, 90, "explicit"), t.c, messages, effects)
    let after!: import("../lib/host/v2/accounting-contract").ApplicationCountingObservation
    const valued = await t.accounting.valueApplication({ basis: current.basis, counter, effects, beforeInputs: [], afterInputs: [],
        finished: { graph: projected.outputAuthority, regions: projected.manage.regionRevisions, state: { ...t.slot.ownerState, stats: projected.stats } } },
        (observation) => { if (observation.delta.counter === counter.kind) after = observation })
    let batch!: Parameters<ContextDomain["commit"]>[1]
    const core: ContextDomain = { ...t.core.domain, commit: (session, value) => { batch = value; return t.core.domain.commit(session, value) } }
    const accepted = await commitFinishedGraph(core, SESSION, t.slot, current.basis,
        { graph: projected.outputAuthority, regions: projected.manage.regionRevisions, state: valued.state, delta: valued.delta },
        { kind: "tool-call", messageID: id("execute"), callID: "call_execute" }, { revalue: (view) => t.accounting.revalue(SESSION, view) })
    assert.ok(accepted.result.ok); if (!accepted.result.ok) return
    t.accounting.observeCommit(SESSION, batch, accepted.result, 7); t.accounting.applied(SESSION, undefined, accepted.result.revision)
    installStagedQueue(live, ready, bound, valued.effects)
    armPostManagementBaseline(live, after.view.messages, valued.effects.removalGuard!.count, 0, valued.effects.removalGuard)
    assert.equal(live.stagedOps.length, 0, "the real installer, not only a manual arm, consumed the staged application")
    assert.equal(decodeIcmV2State(batch.state).accumulationAnchor, effectiveAccumulationAnchor(live))
    await grow(8, "grow2", valued.effects.removalGuard!.count + 2000)
    assert.equal(live.accumulationCounter, 5000)
    await t.stage("tiny", "call_spare")
    const before = (await t.core.domain.view(SESSION, { presented: false })).commits.length
    const outcome = await t.core.drive.floor({ ...await t.inputFor(), tailSeq: 8 })
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
    await t.settle(outcome, "floor_next")
    const own = await t.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    assert.equal(own.commits.length, before + 1, "the floor's record batch owns its token anchor, without a companion write")
    assert.equal(decodeIcmV2State(own.state).accumulationAnchor, effectiveAccumulationAnchor(live))
    await grow(9, "grow3", live.contextAwareness.lastTokenCount! + 1000)
    assert.equal(live.accumulationCounter, 6000)
    const loaded = await loadIcmV2State(t.core.domain, SESSION, await t.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
    const cold = createIcmV2SessionState() as RecordsSession
    cold.ownerState = loaded.state; cold.policy = restorePolicyHistory(loaded.state, SESSION)
    const accounting = createIcmV2Accounting({ context: t.core.domain, getSlot: () => cold, config: t.c, logger })
    await accounting.preRender(t.f())
    await accounting.project({ ...t.f(), assistantMessageID: id("restart"), attempt: 0, ...await t.shown() })
    assert.equal(cold.policy.accumulationCounter, 6000)
})

test("R67 an over-budget first valuation discards hides and revalues the full-input branch", async () => {
    const t = await setup(); await t.stage("large staging text ".repeat(400))
    let over = false
    const valued: { inputs: number; state: ReturnType<typeof decodeIcmV2State> }[] = []
    const floor = createIcmV2Floor({ ...t.accounting, valueFloorApplication: async (input, observe) => {
        const result = await t.accounting.valueFloorApplication(input, observe)
        valued.push({ inputs: input.afterInputs.length, state: result.state }); over = true; return result
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, now: () => over ? 101 : 0, logger: { debug() {}, info() {} } as any })
    const result = await floor.floor(await t.inputFor())
    assert.ok(result.commit)
    assert.deepEqual(valued.map((v) => v.inputs), [1, 0])
    assert.equal(result.commit.records.some((record) => (record.meta as any)?.kind === "applied-call"), false)
    assert.deepEqual(decodeIcmV2State(result.commit.state).stats, valued[1].state.stats)
})

for (const failure of ["active", "throw", "timeout"] as const) test(`P0 + counts with a real ${failure} project frame uses only proved sources`, async () => {
    const t = await setup(), shell = id("held_shell")
    t.core.drive.append({ seq: 6, message: decodeRow({ id: shell, type: "synthetic", time: { created: 600 },
        text: 'The following shell command was executed by the user:\n<shell id="sh" state="completed" command="echo hi">\nresult\n</shell>',
        metadata: { source: "shell", shellID: "sh", state: "completed" } }) })
    let release: (() => void) | undefined
    const context: ContextDomain = { ...t.core.domain, bodies: async (...args) => {
        if (failure !== "active" && args[1]?.includes(shell)) {
            if (failure === "throw") throw new Error("injected counting read failure")
            await new Promise<void>((resolve) => { release = resolve })
        }
        return t.core.domain.bodies(...args)
    } }
    const logger: any = { debug() {}, info() {}, warn() {} }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.c, logger })
    const floor = createIcmV2Floor({ ...accounting, context, getSlot: () => t.slot, config: t.c, logger })
    await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: { ...FOUNDATION_OWNER.hooks, project: accounting.project, floor: floor.floor } })
    await accounting.preRender(t.f())
    const sent = await t.shown()
    const projected = await t.core.drive.project({ ...t.f(), assistantMessageID: id("next"), attempt: 0, ...sent })
    assert.equal(t.core.drive.status(), failure === "active" ? "active" : "failing")
    assert.equal(!!projected, failure === "active")
    if (failure !== "active") { assert.equal(accounting.getFrame(SESSION), undefined); assert.ok(accounting.request(t.slot)?.view) }
    const outcome = await t.core.drive.floor({ ...await t.inputFor("late", 0), mode: "late", tailSeq: 6, target: 0,
        rejected: { raw: "provider error remains raw" }, counts: { input: 21000, limit: 20000, unit: "tokens" } })
    assert.equal(outcome.floor.accepted, "commit")
    const records = (await t.core.domain.view(SESSION, { presented: false })).records
    assert.ok(records.length > 0)
    assert.ok(records.every((record) => (record.meta as any)?.counter !== "bytelen"))
    if (release) { await accounting.preRender(t.f()); release(); await new Promise((resolve) => setImmediate(resolve))
        assert.equal(accounting.getFrame(SESSION), undefined, "a timed-out prior project cannot publish into its successor") }
    // Fake admitted-hook consumption, not a claim that this test owns Core's native status gate.
})

test("present final frame with no addressable candidates is distinct from no frame", async () => {
    const t = await setup(), sent = await t.shown(), sources = new Map(sent.sources)
    for (const [m] of sources) if (m.id !== id("reading")) sources.delete(m)
    await t.project("next", 0, { ...sent, sources })
    assert.ok(t.accounting.getFrame(SESSION)!.figure > 0)
    assert.deepEqual(await t.floor.floor(await t.inputFor()), {})
})

test("whole-delta receipt proof refuses same IDs and amount with altered scope split", async () => {
    const t = await setup(), op = await t.stage(), offered = await t.floor.floor(await t.inputFor())
    assert.ok(offered.commit)
    const delta = offered.commit.delta as any
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" },
        delta: { ...delta, pre: delta.pre + 1, post: delta.post - 1 } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    await t.floor.preRender({ ...t.f(), revision: accepted.revision })
    assert.equal(t.floor.facts(SESSION), undefined)
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

test("retire-only receipt uses fresh owner stamps; repeated dead roots are not a new witness", async () => {
    const t = await setup(), graph = structuredClone(t.slot.policy!.outputAuthority)
    const head = await t.core.domain.commit(SESSION, { base: t.f().revision, author: { kind: "operator" }, records: [{
        id: "retire-root", kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_body" }, value: "own product",
    }] })
    assert.ok(head.ok); if (!head.ok) return
    const delta = { counter: "receipt-unit", total: 0, pre: 0, post: 0 }
    const batch = { base: head.revision, records: [], retire: ["retire-root"], delta }
    // Independent receipt-predicate fixture over a REAL Core transaction. This
    // does not claim the v1 queue constructor emits this particular retirement.
    const offer = (base: number, freshRetire: string[]) => ({ mode: "late" as const, base, tail: 4, assistantMessageID: id("next"), attempt: 0, ops: [],
        batches: [{ name: "commit" as const, batch: { ...batch, base }, freshRetire, stats: {}, products: { graph, regions: {} } }] })
    t.slot.floor = { offers: [offer(head.revision, ["retire-root"])] }
    const accepted = await t.core.domain.commit(SESSION, { ...batch, author: { kind: "preparation" } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    await t.floor.preRender({ ...t.f(), revision: accepted.revision })
    assert.deepEqual(t.floor.facts(SESSION)!.recordIDs, [])
    assert.deepEqual(t.floor.facts(SESSION)!.retiredIDs, ["retire-root"])
    t.slot.floor = { offers: [offer(accepted.revision, [])] }
    const repeat = await t.core.domain.commit(SESSION, { ...batch, base: accepted.revision, author: { kind: "preparation" } })
    assert.ok(repeat.ok); if (!repeat.ok) return
    await t.floor.preRender({ ...t.f(), revision: repeat.revision })
    assert.equal(t.floor.facts(SESSION), undefined)
})

test("birth still proves a subsequently retired accepted record, but cannot reinstall its obsolete graph/HOLD", async () => {
    const t = await setup(); await t.stage()
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit")
    const view = await t.core.domain.view(SESSION, { presented: false })
    await t.core.drive.retire(view.records.map((r) => r.id))
    const current = await t.core.domain.view(SESSION, { presented: false })
    await t.floor.preRender({ ...t.f(), revision: current.revision })
    assert.deepEqual(new Set(t.floor.facts(SESSION)!.recordIDs), new Set(view.records.map((r) => r.id)))
    assert.equal(t.slot.policy!.outputAuthority.outputs.revisions.call_body, undefined)
    assert.equal(t.slot.policy!.contextAwareness.postManagementBaseline, null)
    assert.equal(t.slot.queueBasis, null)
})

test("a superseded floor cannot publish its old offer after an admitted asynchronous basis read", async () => {
    const t = await setup(); const op = await t.stage(); t.slot.queueBasis = null; t.slot.lastPolicyReadMs = 1
    let release!: () => void, entered!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve }), wait = new Promise<void>((resolve) => { release = resolve })
    const floor = createIcmV2Floor({ ...t.accounting, readBasis: async (...args) => {
        const basis = await t.accounting.readBasis(...args); entered(); await wait; return basis
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const pending = floor.floor(await t.inputFor())
    await ready; await t.project("new_preparation", 1); release()
    assert.deepEqual(await pending, {})
    assert.equal(t.slot.policy!.stagedOps[0], op)
    assert.equal(floor.facts(SESSION), undefined)
})

test("a proven queue basis survives state-only revision and appended rows, without fabricating a view revision", async () => {
    const t = await setup(); await t.stage(); const basis = t.slot.queueBasis!
    const batch = { base: t.f().revision, author: { kind: "preparation" as const }, records: [] }
    const changed = await t.core.domain.commit(SESSION, batch)
    assert.ok(changed.ok); if (!changed.ok) return
    t.accounting.observeCommit(SESSION, batch, changed, 4)
    assert.equal(t.slot.queueBasis, basis)
    const seq = changed.revision + 1
    t.core.drive.append({ seq, message: decodeRow({ id: id("append"), type: "synthetic", text: "appended notice", time: { created: seq * 100 } }) })
    await t.project()
    let reads = 0
    const floor = createIcmV2Floor({ ...t.accounting, readBasis: async () => { reads++; throw new Error("unexpected fresh read") },
        context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const result = await floor.floor({ ...await t.inputFor(), tailSeq: seq })
    assert.equal(reads, 0)
    assert.ok(result.commit?.records.some((record) => (record.meta as any)?.kind === "tool"))
    assert.equal(basis.view.revision, basis.revision)
    assert.ok(basis.revision < changed.revision)
    const accepted = await t.core.domain.commit(SESSION, { ...result.commit!, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
})

test("operation snapshot precedes quote awaits; newly staged objects are neither applied nor cleared", async () => {
    const t = await setup(), old = await t.stage(), fresh = { ...old, seq: old.seq + 1, callID: "call_spare" }
    let inserted = false
    const floor = createIcmV2Floor({ ...t.accounting, quote: async (...args) => {
        const value = await t.accounting.quote(...args)
        if (!inserted) { inserted = true; t.slot.policy!.stagedOps.push(fresh) }
        return value
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const offered = await floor.floor(await t.inputFor())
    assert.ok(offered.commit)
    assert.equal(offered.commit.records.some((record) => record.kind === "replace" && record.target.callID === "call_spare" && (record.meta as any)?.kind === "tool"), false)
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    await t.settle({ accepted: 1, results: [accepted], floor: { mode: "late", accepted: "commit" } })
    assert.deepEqual(t.slot.policy!.stagedOps, [fresh])
})

test("same-load context state write advances the floor CAS head, not the sent reading revision", async () => {
    const t = await setup(), op = await t.stage()
    const view = await t.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    t.slot.ownerState = (await loadIcmV2State(t.core.domain, SESSION, view)).state
    const loaded = { ...t.f(), capacity: { ...t.f().capacity, context: 16000, input: 12000, ceiling: 10000 } }
    await t.accounting.preRender(loaded)
    const sent = await t.shown()
    // Native Core 9e0d19783d ContextPrepare.observe retains the LOAD revision
    // after M2b's context hook makes this explained, zero-presentation write.
    const written = await commitIcmV2StateRebased(t.core.domain, SESSION, {
        base: loaded.revision, author: { kind: "preparation" },
        state: { ...t.slot.ownerState, activated: true },
        rebase: ({ state }) => ({ ...state, activated: true }),
    })
    assert.equal(written.status, "committed")
    if (written.status !== "committed") return
    t.slot.ownerState = written.state
    t.slot.latestViewRevision = written.revision
    assert.equal(observeStateOnlyAccountingCommit(t.slot, loaded.revision,
        { ok: true, revision: written.revision }), true)
    const projected = await t.accounting.project({ ...loaded, ...sent,
        assistantMessageID: id("next"), attempt: 0 })
    assert.equal(projected.overTrigger, true)
    const offered = await t.floor.floor({ mode: "prepare", sessionID: SESSION,
        revision: loaded.revision, projected: projected.figure, tailSeq: 4 })
    assert.ok(offered.commit, JSON.stringify(t.logs))
    assert.equal(offered.commit.base, written.revision)
    const applied = await t.core.domain.commit(SESSION,
        { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(applied.ok, JSON.stringify(applied))
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

test("floor replacement valuation changes detached output, never the retained counting view", async () => {
    const t = await setup(), frame = t.accounting.getFrame(SESSION)!
    const before = structuredClone(frame.view.messages)
    const canonical = structuredClone(frame.request.messages)
    const offered = await t.floor.floor(await t.inputFor())
    const replacement = offered.commit?.records.find((record) => record.kind === "replace" && record.field === "tool.output")
    assert.ok(replacement?.kind === "replace" && replacement.field === "tool.output")
    const original = before.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === replacement.target.callID)
    assert.ok(original?.type === "tool" && original.state.status === "completed")
    assert.notEqual(replacement.value, original.state.output)
    assert.deepEqual(frame.view.messages, before)
    assert.deepEqual(frame.request.messages, canonical)
})

for (const active of [false, true]) test(`F1 withholding entry saves the actual ${active ? "already-active" : "work/checkpoint"} accumulation history`, async () => {
    let body = ""
    for (let n = 1; n < 3000; n++) {
        const text = " x".repeat(n), notice = buildOverflowReplacementNotice("call_body", {
            tool: "read", tier: "rerun-safe", estimatedTokens: Buffer.byteLength(text) })
        if (LEGACY_BODY_COUNTER.count(text) - LEGACY_BODY_COUNTER.count(notice) === 1000) { body = text; break }
    }
    assert.ok(body)
    const t = await setup({ body, spare: "small" }), live = t.slot.policy!
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    await t.project()
    live.contextAwareness.managementPhaseActive = active
    live.contextAwareness.activated = active
    live.assessmentCheckpointActive = !active
    live.initManagementUsedThisEpoch = true
    live.accumulationCounter = 3000; live.accumulationAnchor = 7000; live.accumulationNeedsDerive = false
    const before = await t.core.domain.view(SESSION, { presented: false })
    const initialized = await commitIcmV2StateRebased(t.core.domain, SESSION, { base: before.revision, author: { kind: "preparation" },
        state: { ...t.slot.ownerState, activated: active, initManagementUsedThisEpoch: true, accumulationAnchor: 7000 },
        rebase: ({ state }) => ({ ...state, activated: active, initManagementUsedThisEpoch: true, accumulationAnchor: 7000 }) })
    assert.equal(initialized.status, "committed"); if (initialized.status !== "committed") return
    t.slot.ownerState = initialized.state; t.slot.latestViewRevision = initialized.revision
    observeStateOnlyAccountingCommit(t.slot, before.revision, { ok: true, revision: initialized.revision })
    await t.project()
    const offered = await t.floor.floor(await t.inputFor())
    assert.ok(offered.commit)
    assert.equal(live.accumulationCounter, 3000, "planning never enters the live phase")
    assert.equal(live.contextAwareness.managementPhaseActive, active)
    const encoded = decodeIcmV2State(offered.commit.state)
    assert.equal(encoded.accumulationAnchor, active ? 6000 : 9000)
    assert.equal(encoded.activated, true)
    assert.equal(encoded.initManagementUsedThisEpoch, active)
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    await t.settle({ accepted: 1, results: [accepted], floor: { mode: "late", accepted: "commit" } })
    assert.equal(live.accumulationCounter, active ? 3000 : 0)
    assert.equal(effectiveAccumulationAnchor(live), encoded.accumulationAnchor)
    assert.equal(live.assessmentCheckpointActive, false)
    t.core.drive.append(raw(6, "after_entry", [{ type: "text", text: "new measured response" }]))
    const revision = (await t.core.domain.view(SESSION, { presented: false })).revision
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("after_entry"), attempt: 0,
        revision, boundary: t.f().model, request: (await t.shown()).request })
    t.core.drive.reading({ assistantMessageID: id("after_entry"), tokens: usage() })
    const reading = (await t.core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("after_entry"))!
    const loaded = await loadIcmV2State(t.core.domain, SESSION, await t.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
    const cold = createIcmV2SessionState() as RecordsSession
    cold.ownerState = loaded.state; cold.policy = restorePolicyHistory(loaded.state, SESSION)
    const accounting = createIcmV2Accounting({ context: t.core.domain, getSlot: () => cold, config: t.c, logger: { debug() {}, info() {}, warn() {} } as any })
    const facts = { ...t.f(), revision, reading }
    await accounting.preRender(facts)
    await accounting.project({ ...facts, assistantMessageID: id("cold"), attempt: 0, ...await t.shown() })
    assert.equal(cold.policy.accumulationCounter, active ? 4000 : 1000)
})

test("F1 a genuine no-base counts-only entry preserves an unknown token anchor", async () => {
    const t = await setup({ noReading: true }), live = t.slot.policy!
    live.contextAwareness.managementPhaseActive = false; live.accumulationAnchor = undefined
    const offered = await t.floor.floor(await t.inputFor("late", 0, { input: 210000, limit: 200000, unit: "tokens" }))
    assert.ok(offered.commit)
    assert.equal(decodeIcmV2State(offered.commit.state).accumulationAnchor, null)
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    await t.settle({ accepted: 1, results: [accepted], floor: { mode: "late", accepted: "commit" } })
    assert.equal(live.accumulationAnchor, undefined, "P0 unavailable is not a known empty context")
    const loaded = await loadIcmV2State(t.core.domain, SESSION, await t.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
    const cold = restorePolicyHistory(loaded.state, SESSION)
    assert.equal(cold.accumulationAnchor, undefined)
    assert.equal(cold.accumulationCounter, 0)
})

for (const p of [10000, 0]) test(`F4 disabled overflow performs no floor work for late P=${p}`, async () => {
    const t = await setup(); const op = await t.stage()
    t.c.contextAwareness.overflowProtection.enabled = false
    let calls = 0
    const unexpected = async () => { calls++; throw new Error("disabled floor entered I/O or valuation") }
    const floor = createIcmV2Floor({ ...t.accounting, quote: unexpected, tokenQuote: unexpected, readBasis: unexpected,
        context: { ...t.core.domain, view: unexpected }, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const before = structuredClone(t.slot.ownerState), graph = t.slot.policy!.outputAuthority, history = t.slot.floor
    assert.deepEqual(await floor.floor(await t.inputFor("late", p, p ? undefined : { input: 210000, limit: 200000, unit: "tokens" })), {})
    assert.equal(calls, 0)
    assert.deepEqual(t.slot.ownerState, before)
    assert.equal(t.slot.policy!.outputAuthority, graph)
    assert.equal(t.slot.floor, history)
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

for (const replace of [false, true]) test(`F3A held receipt metadata cannot publish over a ${replace ? "replaced slot" : "newer state-only head"}`, async () => {
    const t = await setup(); await t.stage()
    let current = t.slot, entered!: () => void, release!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve }), wait = new Promise<void>((resolve) => { release = resolve })
    const context: ContextDomain = { ...t.core.domain, view: async (...args) => { const view = await t.core.domain.view(...args); entered(); await wait; return view } }
    const floor = createIcmV2Floor({ ...t.accounting, context, getSlot: () => current, config: t.c, logger: { debug() {}, info() {} } as any })
    const offered = await floor.floor(await t.inputFor())
    assert.ok(offered.commit)
    const applied = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(applied.ok); if (!applied.ok) return
    const observing = floor.preRender({ ...t.f(), revision: applied.revision })
    await ready
    if (replace) {
        current = createIcmV2SessionState() as RecordsSession
        current.policy = createSessionState(); current.policy.sessionId = SESSION
    } else {
        await t.accounting.reconcile(SESSION, await t.core.domain.view(SESSION, { presented: false }), t.f().reading)
        const written = await commitIcmV2StateRebased(t.core.domain, SESSION, { base: applied.revision,
            author: { kind: "preparation" }, state: { ...decodeIcmV2State(offered.commit.state), checkpointEpoch: 99 },
            rebase: ({ state }) => ({ ...state, checkpointEpoch: 99 }) })
        assert.equal(written.status, "committed"); if (written.status !== "committed") return
        current.ownerState = written.state; current.latestViewRevision = written.revision
        assert.equal(observeStateOnlyAccountingCommit(current, applied.revision, { ok: true, revision: written.revision }), true)
    }
    const owner = current.ownerState, oldGraph = t.slot.policy!.outputAuthority, oldStats = structuredClone(t.slot.policy!.stats)
    release(); await observing
    assert.equal(current.ownerState, owner)
    assert.equal(t.slot.policy!.outputAuthority, oldGraph)
    assert.deepEqual(t.slot.policy!.stats, oldStats)
    assert.equal(t.slot.policy!.contextAwareness.postManagementBaseline, null)
    assert.equal(t.slot.floor!.offers[0].batches.some((b) => b.accepted !== undefined), false)
})

test("F3B the underlying stale policy-view read cannot overwrite newer warm state", async () => {
    const t = await setup(); await t.stage(); t.slot.queueBasis = null; t.slot.lastPolicyReadMs = 1
    let pause = true, entered!: () => void, release!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve }), wait = new Promise<void>((resolve) => { release = resolve })
    const context: ContextDomain = { ...t.core.domain, view: async (...args) => {
        const view = await t.core.domain.view(...args)
        if (pause && args[1]?.bodies) { pause = false; entered(); await wait }
        return view
    } }
    const logger = { debug() {}, info() {}, warn() {} } as any
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.c, logger })
    await accounting.preRender(t.f()); await accounting.project({ ...t.f(), assistantMessageID: id("next"), attempt: 0, ...await t.shown() })
    const floor = createIcmV2Floor({ ...accounting, context, getSlot: () => t.slot, config: t.c, logger })
    const old = floor.floor(await t.inputFor()); await ready
    const changed = await commitIcmV2StateRebased(t.core.domain, SESSION, { base: t.f().revision,
        author: { kind: "preparation" }, state: { ...t.slot.ownerState, checkpointEpoch: 99 },
        rebase: ({ state }) => ({ ...state, checkpointEpoch: 99 }) })
    assert.equal(changed.status, "committed"); if (changed.status !== "committed") return
    t.slot.ownerState = changed.state; t.slot.latestViewRevision = changed.revision
    observeStateOnlyAccountingCommit(t.slot, t.f().revision, { ok: true, revision: changed.revision })
    t.core.drive.append({ seq: 6, message: decodeRow({ id: id("new_shell"), type: "synthetic", time: { created: 600 },
        text: 'The following shell command was executed by the user:\n<shell id="new" state="completed" command="echo hi">\nnew output\n</shell>',
        metadata: { source: "shell", shellID: "new", state: "completed" } }) })
    const facts = { ...t.f(), revision: changed.revision }
    await accounting.preRender(facts)
    await accounting.project({ ...facts, assistantMessageID: id("new"), attempt: 1, ...await t.shown() })
    const fresh = await readPolicyView(context, SESSION, t.slot, t.c, logger)
    const owner = t.slot.ownerState, graph = t.slot.policy!.outputAuthority, spans = t.slot.shellResultSpans, population = t.slot.population
    assert.ok(spans.size)
    release(); assert.deepEqual(await old, {})
    assert.equal(t.slot.ownerState, owner)
    assert.equal(t.slot.policy!.outputAuthority, graph)
    assert.equal(t.slot.shellResultSpans, spans)
    assert.equal(t.slot.population, population)
    assert.equal(t.slot.latestViewRevision, changed.revision)
    assert.equal(t.slot.queueBasis, fresh.basis)
})

test("F3B a newer accepted head during the valuer's repair cannot publish old facts or scalar observations", async () => {
    const t = await setup(); await t.stage()
    let wrote: Promise<void> | undefined, observed = 0
    const floor = createIcmV2Floor({ ...t.accounting, valueFloorApplication: async (input, observe, current) => {
        const packet = { base: input.basis.revision, author: { kind: "preparation" as const }, records: [],
            state: { version: 1, blob: { ...t.slot.ownerState, writerSessionID: SESSION, checkpointEpoch: 99 } } }
        wrote = t.core.domain.commit(SESSION, packet).then((result) => {
            assert.ok(result.ok); if (!result.ok) return
            t.slot.ownerState = decodeIcmV2State(packet.state); t.slot.latestViewRevision = result.revision
            assert.equal(observeStateOnlyAccountingCommit(t.slot, packet.base, result), true)
        })
        return t.accounting.valueFloorApplication(input, (value) => { observed++; observe?.(value) }, current)
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const result = await floor.floor(await t.inputFor()); await wrote
    const revision = (await t.core.domain.view(SESSION, { presented: false })).revision
    assert.deepEqual(result, {})
    assert.equal(observed, 0)
    assert.equal(t.slot.accounting!.expectedRevision, revision)
    assert.equal(t.slot.ownerState.checkpointEpoch, 99)
})

test("F3A held prepared receipt cannot clear a successor offer at the SAME known head", async () => {
    const t = await setup(); await t.stage()
    let entered!: () => void, release!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve }), wait = new Promise<void>((resolve) => { release = resolve })
    const floor = createIcmV2Floor({ ...t.accounting, context: { ...t.core.domain, view: async (...args) => {
        const view = await t.core.domain.view(...args); entered(); await wait; return view
    } }, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const offered = await floor.floor(await t.inputFor())
    assert.ok(offered.commit)
    const packet = { ...offered.commit, author: { kind: "preparation" as const } }
    const applied = await t.core.domain.commit(SESSION, packet)
    assert.ok(applied.ok); if (!applied.ok) return
    t.accounting.observeCommit(SESSION, packet, applied, 4); t.slot.latestViewRevision = applied.revision
    await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: { ...t.hooks, prepared: floor.prepared } })
    const callback = t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: applied.revision,
        boundary: t.f().model, request: (await t.shown()).request, floor: { mode: "late", accepted: "commit" } })
    await ready
    t.core.drive.append(raw(6, "successor_result", [tool("call_successor", "new recoverable result ".repeat(1500))]))
    const facts = { ...t.f(), revision: applied.revision }
    await t.accounting.preRender(facts)
    await t.accounting.project({ ...facts, assistantMessageID: id("successor"), attempt: 1, ...await t.shown() })
    const next = await floor.floor({ ...await t.inputFor("prepare", 999999), tailSeq: 6 })
    assert.ok(next.commit)
    const successor = t.slot.floor!.offers, owner = t.slot.ownerState, graph = t.slot.policy!.outputAuthority
    assert.ok(successor.some((offer) => offer.mode === "prepare"))
    assert.equal(Math.max(t.slot.latestViewRevision ?? 0, t.slot.accounting!.expectedRevision), applied.revision)
    release(); await callback
    assert.equal(t.slot.floor!.offers, successor, "an old prepared callback cannot discard the newer prepare offer")
    assert.equal(t.slot.ownerState, owner)
    assert.equal(t.slot.policy!.outputAuthority, graph)
    assert.equal(successor[0].batches.some((batch) => batch.accepted !== undefined), false)
})

test("NORMALIZED accepted A repairs changed model-visible mass, not the distinguishable last-valued alternative B", async () => {
    const t = await setup(), goal = id("predicate_goal"), summary = "small selected summary A"
    t.core.drive.append({ seq: 6, message: decodeRow({ id: goal, type: "user", text: "important source goal ".repeat(1500), time: { created: 600 } }) })
    t.core.drive.append(raw(7, "compress_stage", [tool("call_compress", "staged", "compress", { state: { status: "completed",
        input: { content: { startId: "msg0005", endId: "msg0005", summary } }, content: [{ type: "text", text: "staged" }] } })]))
    t.core.drive.append(raw(8, "normalization_reading", [{ type: "text", text: "answer" }]))
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("normalization_reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    t.core.drive.reading({ assistantMessageID: id("normalization_reading"), tokens: usage() })
    Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("normalization_reading"))! })
    await t.project()
    const logger = { debug() {}, info() {}, warn() {} } as any
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, logger), counter = activeOrdinaryCounter(t.slot.policy!)
    assert.equal(current.basis.view.rows.find((row) => row.id === goal)!.keepOnly, false)
    t.slot.policy!.contextAwareness.managementPhaseActive = true
    t.slot.policy!.accumulationAnchor = 7000; t.slot.policy!.accumulationCounter = 3000; t.slot.policy!.accumulationNeedsDerive = false
    const op = stageOperation(t.slot.policy!, { tool: "compress", anchorMessageId: goal, expandedSummary: summary,
        consumedBlockIds: [], manageableToolIds: [], manageableMessageIds: [goal], preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] }, guardCurrentTurn: false, newSummaryTokens: counter.count(summary),
        liveRemoved: counter.count("important source goal ".repeat(1500)), plannedDelta: 1000, origins: new Map(),
        authoredKey: authoredAt(current.basis.mapped, 7, "call_compress") }).operation
    t.slot.queueBasis = current.basis
    let a!: Awaited<ReturnType<typeof t.accounting.valueFloorApplication>>, b!: typeof a
    const floor = createIcmV2Floor({ ...t.accounting, valueFloorApplication: async (input, observe, guard) => {
        a = await t.accounting.valueFloorApplication(input, observe, guard)
        b = await t.accounting.valueFloorApplication({ ...input, finished: { graph: input.basis.policyGraph.graph,
            regions: input.basis.policyGraph.regions, state: t.slot.ownerState }, afterInputs: input.beforeInputs,
            effects: { ...input.effects, totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0 } }, undefined, guard)
        return a
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger })
    const before = t.accounting.getFrame(SESSION)!, offered = await floor.floor({ ...await t.inputFor(), tailSeq: 8 })
    assert.ok(offered.commit?.records.some((record) => record.kind === "omit"), JSON.stringify(t.logs))
    assert.notDeepEqual(a.delta, b.delta)
    assert.ok(a.state.stats.totalManageTokens > b.state.stats.totalManageTokens)
    const omit = offered.commit!.records.find((record) => record.kind === "omit")!
    assert.ok(omit.kind === "omit" && !omit.keep?.includes(goal))
    // Actual same-row keeper-predicate drift: body/identity/clock stay unchanged.
    // Core, not a forged view or altered packet, determines the new keep-only row.
    const stored = t.core.drive.snapshot().rows.find((row) => row.message.id === goal)!
    Object.assign(stored.message, { metadata: { source: "goal", goalID: "predicate-drift" } })
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit!, author: { kind: "preparation" } })
    assert.ok(accepted.ok && accepted.normalized?.length); if (!accepted.ok) return
    const actual = await t.shown()
    assert.ok(actual.request.messages.some((message) => message.id === goal), "the newly keep-only selected row survives")
    assert.ok(JSON.stringify(actual.request.messages).includes(summary), "the carrier is still added: this is not a semantic-no-op packet")
    const commits = (await t.core.domain.view(SESSION, { presented: false })).commits.length
    await floor.preRender({ ...t.f(), revision: accepted.revision })
    await t.accounting.preRender({ ...t.f(), revision: accepted.revision })
    await t.accounting.project({ ...t.f(), revision: accepted.revision, assistantMessageID: id("normalized_final"), attempt: 0, ...actual })
    const after = t.accounting.getFrame(SESSION)!
    const ordinary = { kind: counter.profileId, count: (text: string) => counter.count(text), countBatch: (texts: string[]) => counter.countBatch(texts) }
    const mass = (view: typeof before.view, c: typeof ordinary) => { const n = applicationPrice(t.slot.policy!, view.messages, c, applicationPartition(view.messages)); return n.pre + n.post }
    const actualE = mass(before.view, ordinary) - mass(after.view, ordinary)
    const actualP = mass(before.view, before.counter) - mass(after.view, before.counter)
    assert.ok(actualE < 0 && actualP < 0, "the normalized A grows by its real summary, rather than removing the selected goal")
    assert.equal((await t.core.domain.view(SESSION, { presented: false })).commits.length, commits, "the rerender never writes Core")
    const coldBefore = restorePolicyHistory(decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state), SESSION)
    await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: { ...t.hooks,
        prepared: async (input) => { await floor.prepared(input); await t.accounting.prepared(input) } } })
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("normalized_final"), attempt: 0, revision: accepted.revision,
        boundary: t.f().model, request: actual.request, floor: { mode: "late", accepted: "commit" } })
    const final = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const correction = final.commits.find((commit) => (commit.delta as any)?.correctsRevision === accepted.revision)
    console.log("NORMALIZED A witness", { revision: accepted.revision, actualE, actualP, originalE: decodeAccountingDelta(offered.commit!.delta, ordinary.kind)?.raw?.total,
        savedStats: decodeIcmV2State(final.state).stats.totalManageTokens, savedAnchor: decodeIcmV2State(final.state).accumulationAnchor,
        liveStats: t.slot.policy!.stats.totalManageTokens, coldBeforeStats: coldBefore.stats.totalManageTokens,
        correction: correction?.revision, queueCleared: !t.slot.policy!.stagedOps.includes(op) })
    assert.ok(correction, "the accepted normalized revision needs a durable state + delta correction")
    assert.equal(decodeIcmV2State(final.state).stats.totalManageTokens, 0)
    assert.equal(decodeAccountingDelta((correction.delta as any).value, ordinary.kind)!.raw!.total, actualE)
    assert.equal(decodeAccountingDelta((correction.delta as any).value, before.counter.kind)!.raw!.total, actualP)
})
