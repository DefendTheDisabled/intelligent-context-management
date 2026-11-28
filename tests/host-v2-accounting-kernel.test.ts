import assert from "node:assert/strict"
import { test } from "node:test"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { ToolDefinition } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { createIcmV2Accounting, readAccountingReading } from "../lib/host/v2/accounting"
import { canonicalCountingView, policyAnchor, transportAnchor } from "../lib/host/v2/canonical-counting"
import type { Sources } from "../lib/host/v2/canonical-counting"
import type { ContextDomain, PreRenderFacts, Reading } from "../lib/host/v2/owner-contract"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import type { RecordApplicationValuation } from "../lib/host/v2/records/tool-bridge"
import { decodeAccountingDelta, creditAfterReading, observeStateOnlyAccountingCommit, pricedAccountingCommit } from "../lib/host/v2/accounting-facts"
import { commitLabelTemplate, icmLabelTemplate } from "../lib/host/v2/labels"
import type { ApplicationCountingObservation } from "../lib/host/v2/accounting-contract"
import { shellResultSpan } from "../lib/host/v2/shell-rows"
import { extractToolContent, overflowCounterForKind } from "../lib/token-utils"
import { dropsReasoning } from "../lib/host/v2/replay"
import { renderApplicationViews, priceApplicationChange, applicationPartition } from "../lib/host/v2/application-accounting"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { applyManagement } from "../lib/messages/apply-management"
import { projectOverflow, collectCandidates } from "../lib/messages/overflow-protection"
import { updateContextUsage } from "../lib/hooks"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { armPostManagementBaseline, estimatePostAnchorGrowth } from "../lib/state/post-management-baseline"
import { effectiveAccumulationAnchor } from "../lib/state/persistence"
import { accumulationAnchorFor, decodeIcmV2State } from "../lib/host/v2/state"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { admitIcmV2Reading, enrollmentReading, loadIcmV2State } from "../lib/host/v2/loaded-state"
import { readingCount } from "../lib/host/v2/accounting-facts"
import { commitIcmV2StateRebased, markIcmHookStart } from "../lib/host/v2/state-commit"
import { commitFinishedGraph } from "../lib/host/v2/records/compile"
import { setHostToolBinding, V1_HOST_BINDING, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { createIcmV2Floor } from "../lib/host/v2/floor"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"
import { transitionKey, restorationPricer } from "../lib/host/v2/restoration-pricing"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"
import { setup, logger, id, usage, canonical, request, native } from "./instruments/icm3-accounting-fixture"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"

for (const imported of [false, true])
test(`R88 enrollment: ${imported ? "atomic v1-shaped import" : "raw session"} excludes late usage on an old row and counts the actual request`, async () => {
    const t = await setup({}, "current raw evidence ".repeat(1600), { path: "source" }, [], "read",
        imported ? { imported: true } : { beforeEnrollment: true })
    const view = await t.fake.domain.view(SESSION, { presented: false })
    assert.ok(view.enrolledSeq !== undefined && t.reading.seq <= view.enrolledSeq)
    assert.ok(t.reading.revision! >= view.enrolledSeq, "a late genuine preparation binding does not make an old ROW current")
    const sent = request([t.a, t.b, t.r], "actual system header ".repeat(1000))
    const f = { ...t.f, capacity: { ...t.f.capacity, input: 20_000, context: 30_000, ceiling: 18_000 } }
    await t.accounting.preRender(f)
    const result = await t.project([...sent.messages], t.sources, { ...f, request: sent })
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(frame.reading, undefined, "R88_OLD_READING_REUSE: source seq, never late binding revision")
    assert.equal(t.slot.accounting!.enrolledSeq, view.enrolledSeq)
    assert.equal(frame.view.anchorIndex, -1)
    assert.ok(result.figure > f.capacity.input && result.overTrigger)
    const full = cloneStateForValuation(t.slot.policy!)
    full.contextAwareness.lastTokenCount = 0; full.contextAwareness.overflowReasoningCarry = 0
    full.contextCountBasis = null; full.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0 }
    const counted = projectOverflow(full, t.config, frame.view.messages, new Set(), frame.counter,
        { actualPresentation: true, offCharge: 0, anchorIndex: -1, prefixTexts: sent.system.map((part) => part.text) })!
    assert.equal(result.figure, counted.projected, "the existing whole-request walker, not a guessed debt sum")
    const short = request([...sent.messages], "small header")
    const shortResult = await t.project([...short.messages], t.sources, { ...f, request: short })
    assert.ok(result.figure > shortResult.figure, "the full-view header is genuinely in the same joined body batch")
    const withTools = { ...sent, tools: [new ToolDefinition({ name: "actual_tool", description: "actual schema text ".repeat(1000),
        inputSchema: { type: "object", properties: { source: { type: "string" } } } })] }
    const toolsResult = await t.project([...withTools.messages], t.sources, { ...f, request: withTools })
    assert.ok(toolsResult.figure > result.figure, "the actual tool-definition body joins the same full-view batch")
    await t.project([...sent.messages], t.sources, { ...f, request: sent })
    assert.equal(await t.accounting.policyFigure(SESSION, sent), result.figure)
    assert.equal(t.slot.policy!.nextRequestEstimate!.count, result.figure)
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, null, "full count never fabricates provider usage")
    const later = { ...usage(400), output: 2 }
    t.fake.drive.reading({ assistantMessageID: t.reading.assistantMessageID, tokens: later })
    const old = (await t.fake.domain.readings(SESSION, {}))[0]
    assert.equal(old.seq, t.reading.seq)
    await t.accounting.preRender({ ...f, reading: old })
    await t.project([...sent.messages], t.sources, { ...f, reading: old, request: sent })
    assert.equal(t.accounting.getFrame(SESSION)!.reading, undefined)
    await t.accounting.reconcile(SESSION, await t.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.model }), old)
    assert.equal(t.slot.accounting!.prunedThrough, undefined, "R88_CURRENT_EXCEPTIONAL_REPAIR")
})

test("R88 fork composition: enrollment after fork point admits a fresh child row with a lower binding revision", async () => {
    const t = await setup({}, "body", { path: "a" }, [], "read", { beforeEnrollment: true })
    const parent = await t.fake.domain.view(SESSION, { presented: false })
    const forked = t.fake.drive.fork({ sessionID: "ses_r88_before_enroll" as any, eventID: "evt_r88_before", through: 1 })
    const child = createFake([], { sessionID: forked.event.sessionID, snapshot: forked.snapshot })
    await child.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    const view = await child.domain.view(forked.event.sessionID, { presented: false })
    assert.equal(view.enrolledSeq, parent.enrolledSeq)
    assert.ok(view.enrolledSeq! > view.revision)
    const name = id("r88_child_reading"), seq = child.drive.snapshot().clock + 1
    await child.drive.prepared({ sessionID: forked.event.sessionID, assistantMessageID: name, attempt: 0,
        revision: view.revision, boundary: t.f.model, request: request([]) })
    child.drive.append(native(seq, "r88_child_reading", [{ type: "text", text: "child answer" }]))
    child.drive.reading({ assistantMessageID: name, tokens: usage() })
    const reading = (await child.domain.readings(forked.event.sessionID, {}))[0]
    assert.ok(reading.seq > view.enrolledSeq! && reading.revision! < view.enrolledSeq!)
    assert.deepEqual(enrollmentReading(view, reading), reading)
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = forked.event.sessionID
    const accounting = createIcmV2Accounting({ context: child.domain, getSlot: () => slot, config: t.config, logger })
    const f = { ...t.f, sessionID: forked.event.sessionID, revision: view.revision, reading }
    await accounting.preRender(f)
    const r = canonical("assistant", name, [{ type: "text", text: "child answer" }])
    const result = await accounting.project({ ...f, assistantMessageID: id("child_next"), attempt: 0,
        request: request([r]), sources: new Map([[r, { row: name }]]) })
    assert.deepEqual(accounting.getFrame(f.sessionID)!.reading, reading)
    assert.equal(result.figure, readingCount(reading))
    assert.equal(slot.accounting!.prunedThrough, reading.revision)
    assert.ok(slot.accounting!.prunedThrough! < slot.accounting!.enrolledSeq!)
})

test("R88 fork composition: copied in-enrollment reading still crosses the one R76 unbinding cut; transfer keeps it", async () => {
    const t = await setup(), parent = await t.fake.domain.view(SESSION, { presented: false })
    assert.ok(t.reading.seq > parent.enrolledSeq!)
    const forked = t.fake.drive.fork({ sessionID: "ses_r88_inside" as any, eventID: "evt_r88_inside", through: t.reading.seq })
    const child = createFake([], { sessionID: forked.event.sessionID, snapshot: forked.snapshot })
    const view = await child.domain.view(forked.event.sessionID, { presented: false })
    const copied = (await child.domain.readings(forked.event.sessionID, {})).find((r) => r.seq === t.reading.seq)!
    assert.ok(copied.seq > view.enrolledSeq! && copied.seq <= view.fork!.through)
    const admitted = enrollmentReading(view, copied)!
    assert.equal(admitted.revision, undefined); assert.equal(admitted.attempt, undefined)
    assert.deepEqual(admitted, admitIcmV2Reading(view, copied))
    const transfer = createFake([], { sessionID: SESSION, snapshot: t.fake.drive.snapshot() })
    const transferred = await transfer.domain.view(SESSION, { presented: false })
    assert.equal(transferred.enrolledSeq, parent.enrolledSeq)
    assert.deepEqual(enrollmentReading(transferred, (await transfer.domain.readings(SESSION, {}))[0]), t.reading)
})

test("R88 full-view quote owes no retirement-restoration debt while a current reading does", async () => {
    const run = async (history: { beforeEnrollment?: true }) => {
        const t = await setup({}, "current raw evidence ".repeat(1600), { path: "source" }, [], "read", history)
        const head = (await t.fake.domain.view(SESSION, { presented: false })).revision
        const omitted = await t.fake.domain.commit(SESSION, { base: head, author: { kind: "operator" },
            records: [{ id: "r88_omit", kind: "omit", intervals: [{ lo: 1, hi: 1 }] }] })
        assert.ok(omitted.ok, JSON.stringify(omitted))
        await t.fake.drive.retire(["r88_omit"])
        const revision = (await t.fake.domain.view(SESSION, { presented: false })).revision
        const f = { ...t.f, revision }
        await t.accounting.preRender(f); await t.project([t.a, t.b, t.r], t.sources, f)
        const frame = t.accounting.getFrame(SESSION)!
        const quote = await t.accounting.quote(t.slot, frame.counter, 10_000)
        assert.ok(quote)
        const pending = pendingRestorations(t.slot.accounting!, frame.reading)
        assert.equal(pending.length, 1, "the real content-changed retirement remains unobserved by R")
        const exposed = restorationPricer({ pending, facts: t.slot.accounting!, counter: frame.counter,
            reading: frame.reading, covered: null })(quote.view.messages)
        return { frame, exposed, owed: quote.restoration(quote.view.messages) }
    }
    const fullView = await run({ beforeEnrollment: true })
    assert.equal(fullView.frame.reading, undefined)
    assert.ok(fullView.exposed > 0, "control: there is genuine restoration to charge without the full-view exception")
    assert.equal(fullView.owed, 0, "R88_FLOOR_QUOTE_HAS_NO_HISTORICAL_RESTORATION_DEBT")
    const current = await run({})
    assert.ok(current.frame.reading)
    assert.ok(current.owed > 0, "an admitted old reading still owes the exposed bytes")
})

test("R88 revert past H keeps the price as historical credit, never current debit", async () => {
    // Admission-only evidence, not a claim about the accuracy of a token estimator.
    const t = await setup(), kind = "r88-admission", relief = 4_000, reading = t.reading
    const delta = { counter: kind, total: relief, pre: relief, post: 0,
        scopes: [{ assistantMessageID: reading.assistantMessageID, revision: reading.revision, pre: relief, post: 0 }] }
    const rev = async () => (await t.fake.domain.view(SESSION, { presented: false })).revision
    const priced = await t.fake.domain.commit(SESSION, { base: await rev(), author: { kind: "operator" }, records: [], delta })
    assert.ok(priced.ok); if (!priced.ok) throw new Error("admission prerequisite refused")
    const refresh = async () => { await t.accounting.preRender({ ...t.f, revision: await rev() }); return t.slot.accounting! }
    assert.equal(creditAfterReading(await refresh(), reading, kind).pre, relief, "control: same-enrollment credit is admitted")
    const handed = await t.fake.drive.handover({}, facts())
    assert.ok(handed)
    assert.equal(await t.fake.drive.returned(), true)
    assert.equal((await refresh()).commits.has(priced.revision), false, "B2 excludes the pre-H price after return")
    const unscoped = await t.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: t.f.model })
    assert.ok(unscoped.commits.some((commit) => commit.revision === priced.revision), "Core's rare repair operand is unscoped")
    await t.accounting.reconcile(SESSION, unscoped, reading)
    assert.equal(t.slot.accounting!.commits.has(priced.revision), false, "the exceptional repair independently applies B2")
    await t.fake.drive.revert(handed.boundary.seq)
    const reverted = await refresh()
    assert.ok(reverted.enrolledSeq! > priced.revision && reverted.commits.has(priced.revision))
    assert.equal(creditAfterReading(reverted, reading, kind).pre, 0, "R88_HISTORICAL_PRICE_IS_NOT_CURRENT_DEBIT")
    assert.equal(creditAfterReading(reverted, reading, kind, undefined, undefined, undefined, "historical").pre, relief,
        "R88_HISTORICAL_VALUATION_REMAINS_AVAILABLE")
})

test("T-ACC kernel: D includes all headers; only the actual suffix grows, with v1 framing", async () => {
    const t = await setup()
    const before = canonical("user", "co-tenant-before", [{ type: "text", text: "before".repeat(200) }])
    const after = canonical("user", "co-tenant-after", [{ type: "text", text: "growth" }])
    const { figure } = await t.project([before, t.a, t.b, t.r, after])
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(frame.counter.kind, "bytelen", "M6: the test/model route selects the declared byte fallback")
    const oracle = await pinnedV1(["lib/token-utils.ts"])
    assert.equal(figure, 10000 + oracle.overflowCounterForKind("bytelen").countBatch(["growth"]) + 4)
    assert.equal(frame.view.anchorIndex, 2)
    assert.equal(frame.canWithhold(`${id("body")}#0`), true)
    const largeHeader = await t.project([before, t.a, t.b, t.r, after], t.sources, { request: request([before, t.a, t.b, t.r, after], "changed system".repeat(10000)) })
    assert.equal(largeHeader.figure, figure)
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, 10000)
    assert.equal(t.slot.policy!.nextRequestEstimate!.count, figure)
})

test("T-ACC kernel: actual paired tool input/result costs one tool and one message, no future stand-ins", async () => {
    const t = await setup()
    const call = canonical("assistant", "new-row", [{ type: "tool-call", id: "call_new", name: "read", input: { path: "b" } }])
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call_new", name: "read", result: { type: "text", value: "output" } }])
    const sources = new Map(t.sources); sources.set(call, { row: "new-row" as any, item: 0 }); sources.set(result, { row: "new-row" as any, item: 0 })
    const value = await t.project([t.a, t.b, t.r, call, result], sources)
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(frame.counter.kind, "bytelen", "M6: counter admission is pinned before calculating the independent expected price")
    const oracle = await pinnedV1(["lib/token-utils.ts"])
    assert.equal(value.figure, 10000 + oracle.overflowCounterForKind("bytelen").countBatch(['{"path":"b"}', "output"]) + 4 + 65)
    assert.equal(frame.projection!.components.futureIcmInjection, 0)
    assert.equal(frame.projection!.components.messageIdTags, 0)
    assert.equal(frame.projection!.triggerThreshold, frame.projection!.effectiveBoundary - t.config.contextAwareness.overflowProtection.safetyMargin)
})

test("T-ACC kernel: missing source anchor counts the request whole; unbound reading earns no credit", async () => {
    const t = await setup()
    const ordinary = await t.project([t.a, t.b, t.r])
    const missing = await t.project([t.a, t.b, t.r], new Map())
    assert.equal(t.accounting.getFrame(SESSION)!.view.anchorIndex, -1)
    // Anchor-absent (agent/icm3-anchorfix): a request whose reading anchor cannot be found is counted whole, as R-88
    // counts one with no admitted reading, never the reading's base plus the whole view (this test's former
    // `missing > ordinary` was that double count).
    const o = await setup({}, "body", { path: "a" }, [], "read", { beforeEnrollment: true })
    assert.equal(missing.figure, (await o.project([t.a, t.b, t.r], new Map())).figure)
    assert.ok(missing.figure > 0 && missing.figure < ordinary.figure)
    await t.accounting.preRender({ ...t.f, reading: { ...t.reading, revision: undefined } })
    const inherited = await t.project([t.a, t.b, t.r], t.sources, { reading: { ...t.reading, revision: undefined } })
    assert.equal(inherited.figure, ordinary.figure)
    assert.ok(t.accounting.getFrame(SESSION)!.view.anchorIndex >= 0)
})

test("T-ACC no-base: before first reading AND after native compaction, not an empty estimate", async () => {
    const t = await setup()
    await t.accounting.preRender({ ...t.f, reading: undefined })
    const bootstrap = await t.project([t.a, t.b, t.r], t.sources, { reading: undefined })
    assert.ok(bootstrap.figure > 0, "R88 uses the actual full view before a current-enrollment reading")
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, null)
    assert.equal(await t.accounting.policyFigure(SESSION, request([t.a, t.b, t.r])), bootstrap.figure)
    const empty = { ...t.reading, tokens: { ...usage(0), output: 0 } }
    await t.accounting.preRender({ ...t.f, reading: empty })
    assert.deepEqual(await t.project([t.a, t.b, t.r], t.sources, { reading: empty }), { figure: 0, overTrigger: false })
    assert.equal(t.slot.policy!.nextRequestEstimate, null)
    assert.equal(await t.accounting.policyFigure(SESSION, request([t.a, t.b, t.r])), null)
    const seq = t.fake.drive.snapshot().clock + 1
    t.fake.drive.append({ seq, message: decodeRow({ id: id("checkpoint"), type: "compaction", status: "completed",
        reason: "manual", summary: "native checkpoint", time: { created: 300 } }) })
    const population = await t.fake.domain.view(SESSION, { presented: true, boundary: t.f.model })
    assert.equal(population.population!.boundary, seq)
    const cold = createIcmV2SessionState() as RecordsSession
    cold.policy = createSessionState(); cold.policy.sessionId = SESSION
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => cold, config: t.config, logger })
    await accounting.preRender(t.f)
    const checkpoint = canonical("user", id("checkpoint"), [{ type: "text", text: "native checkpoint" }])
    assert.deepEqual(await accounting.project({ ...t.f, assistantMessageID: id("after_cut"), attempt: 0,
        request: request([checkpoint]), sources: new Map([[checkpoint, { row: id("checkpoint") }]]) }), { figure: 0, overTrigger: false })
    assert.equal(cold.policy!.nextRequestEstimate, null)
})

test("A2 actual serving population rejects a latest raw pre-compaction reading, but not another model's fallback", async () => {
    const t = await setup()
    const seq = t.fake.drive.snapshot().clock + 1
    t.fake.drive.append({ seq, message: decodeRow({ id: id("native_cut"), type: "compaction", status: "completed", reason: "manual",
        summary: "fallback summary", model: t.f.model, native: { messages: [{ role: "user", content: [{ type: "text", text: "native current window" }] }] }, time: { created: 300 } }) })
    const population = await t.fake.domain.view(SESSION, { presented: false, boundary: t.f.model })
    assert.equal(population.population!.boundary, seq)
    const other = { providerID: "other", id: "fallback" } as typeof t.f.model
    assert.equal((await t.fake.domain.view(SESSION, { presented: false, boundary: other })).population!.boundary, 0)
    const cold = createIcmV2SessionState() as RecordsSession
    cold.policy = createSessionState(); cold.policy.sessionId = SESSION
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => cold, config: t.config, logger })
    const nativeWindow = canonical("user", id("native_cut"), [{ type: "text", text: "native current window" }])
    const input = { ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([nativeWindow]), sources: new Map([[nativeWindow, { row: id("native_cut") }]]) }
    await accounting.preRender(t.f) // The actual raw producer still supplies R before the boundary.
    assert.deepEqual(await accounting.project(input), { figure: 0, overTrigger: false })
    assert.equal(accounting.getFrame(SESSION)!.reading, undefined)
    assert.equal(cold.policy.contextAwareness.lastTokenCount, null)
    await accounting.preRender({ ...t.f, model: other })
    const fallback = await accounting.project({ ...input, model: other, request: request([t.a, t.b, t.r]), sources: t.sources })
    assert.equal(fallback.figure, 10000, "an incompatible latest native window does not invalidate a surviving model-specific base")
    assert.equal(t.f.reading!.revision, t.reading.revision, "local usability never edits the stored reading binding")
})

test("T-ACC source binding: timestamps come from raw row, not seq; reasoning drops row-wide", async () => {
    const t = await setup()
    const selected = await readAccountingReading(t.fake.domain, SESSION, t.reading)
    assert.equal(selected!.info.time!.created, 200)
    assert.notEqual(selected!.info.time!.created, t.reading.seq)
    assert.equal(dropsReasoning({ id: "x", type: "assistant", error: {} }), true)
    assert.equal(dropsReasoning({ id: "x", type: "assistant", content: [{ type: "reasoning", text: "bad", time: { created: 0 } }] }), true)
    assert.equal(dropsReasoning({ id: "x", type: "assistant", content: [{ type: "reasoning", text: "readable" }] }), false)
})

test("T-ACC late template overrun prices the already-loaded anchor label even when latest emission is off", async () => {
    const t = await setup(), template = icmLabelTemplate(t.config)
    const initial = await t.fake.domain.view(SESSION, { presented: false, boundary: "latest" })
    t.slot.ownerState = (await loadIcmV2State(t.fake.domain, SESSION, initial)).state
    let batch!: Parameters<ContextDomain["commit"]>[1]
    const context: ContextDomain = { ...t.fake.domain, commit: async (session, input) => {
        batch = input
        return t.fake.domain.commit(session, input)
    } }
    const write = async (emit: boolean) => {
        const view = await t.fake.domain.view(SESSION, { presented: false, boundary: "latest" })
        const result = await commitLabelTemplate(context, SESSION, view, { ...template, emit }, t.slot)
        assert.ok(result?.ok)
        if (!result?.ok) throw new Error("fixture template write")
        t.accounting.observeCommit(SESSION, batch, result, 2)
        return result.revision
    }
    const onRevision = await write(true)
    const suffix = (ordinal: number) => template.separator + template.open + template.prefix +
        String(ordinal).padStart(template.minDigits, "0") + template.close
    ;(t.b.content[0] as any).result.value += suffix(1)
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: onRevision, boundary: t.f.model, request: request([t.a, t.b]) })
    t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: usage() })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((value) => value.assistantMessageID === id("reading"))!
    const f = { ...t.f, revision: onRevision, reading }
    ;(t.r.content[0] as any).text += suffix(2)
    await t.accounting.preRender(f)
    const snapshot = [t.a, t.b, t.r]
    const before = await t.project(snapshot, t.sources, f)
    assert.equal(before.figure, 10_000 + t.accounting.getFrame(SESSION)!.counter.count(suffix(2)))
    // The request was loaded with emission ON. A late state/template commit must
    // not reinterpret those already-present bytes as if it had loaded them OFF.
    const offRevision = await write(false)
    const late = { ...f, revision: offRevision }
    await t.accounting.preRender(late)
    const after = await t.project(snapshot, t.sources, late)
    assert.equal(after.figure, before.figure)
})

test("T-ACC R54: idless snapshot recovery is a transport anchor, not a policy anchor", () => {
    const reading: Reading = { assistantMessageID: id("reading"), seq: 1, revision: 1, tokens: usage() }
    const a = canonical("assistant", id("reading"), [{ type: "tool-call", id: "c", name: "read", input: {} }])
    const b = canonical("tool", undefined, [{ type: "tool-result", id: "c", name: "read", result: { type: "text", value: "result" } }])
    const recovery = canonical("user", undefined, [{ type: "text", text: "snapshot recovery" }])
    const sources: Sources = new Map([[a, { row: id("reading"), item: 0 }], [b, { row: id("reading"), item: 0 }], [recovery, { row: id("reading") }]])
    assert.equal(policyAnchor([a, b, recovery], reading), 1)
    assert.equal(transportAnchor(sources)([a, b, recovery], reading), 2)
})

test("A2 genuine R tool plus idless snapshot recovery never loses the generated tool growth", async () => {
    const text = "large generated R result ".repeat(2000), args = { path: "actual-R" }
    const t = await setup({ content: [{ type: "tool", id: "call_R", name: "read", time: { created: 200, completed: 201 },
        state: { status: "completed", input: args, content: [{ type: "text", text }] } }] })
    const r = canonical("assistant", id("reading"), [{ type: "tool-call", id: "call_R", name: "read", input: args }])
    const output = canonical("tool", undefined, [{ type: "tool-result", id: "call_R", name: "read", result: { type: "text", value: text } }])
    const recovery = canonical("user", undefined, [{ type: "text", text: "snapshot recovery warning" }])
    const sources = new Map(t.sources); sources.delete(t.r); sources.set(r, { row: id("reading") }); sources.set(output, { row: id("reading"), item: 0 })
    const base = await t.project([t.a, t.b, r, output], sources)
    assert.ok(base.figure > 10000 + text.length / 2)
    sources.set(recovery, { row: id("reading") })
    const added = await t.project([t.a, t.b, r, output, recovery], sources)
    assert.ok(added.figure >= base.figure, `${base.figure} -> ${added.figure}: adding recovery cannot erase R's tool output`)
    const frame = t.accounting.getFrame(SESSION)!, anchor = frame.view.messages.findIndex((message) => message.info.id === id("reading"))
    assert.equal(frame.view.anchorIndex, anchor)
    const reference = cloneStateForValuation(t.slot.policy!)
    // CP-ctx-094 C-1: the kernel passes the reading's output as the call-input coverage bound on this undebited base;
    // the reference passes the same bound (the counting view's copy of the reading row carries that usage).
    const expected = projectOverflow(reference, t.config, frame.view.messages, new Set(), frame.counter,
        { actualPresentation: true, offCharge: 0, anchorIndex: anchor,
            anchorOutputInBase: (frame.view.messages[anchor].info as any).tokens?.output })!
    assert.equal(added.figure, expected.projected)
    assert.equal(frame.view.addresses.get(`${id("reading")}#0`)!.canonical, output)
    assert.equal(frame.view.canonicalIndices.get(id("reading"))!.at(-1), 3)
    const mid = await t.project([t.a, t.b, r, recovery, output], sources)
    assert.equal(mid.figure, added.figure, "an auxiliary insertion inside the call/result pair remains post-R")
    const middle = t.accounting.getFrame(SESSION)!
    assert.deepEqual(middle.view.canonicalIndices.get(id("reading")), [2, 4])
    assert.equal(middle.view.addresses.get(`${id("reading")}#0`)!.canonical, output)
    // The same genuine raw R exists, but no canonical assistant R survives this conversion.
    await t.project([t.a, t.b, recovery], sources)
    assert.equal(t.accounting.getFrame(SESSION)!.view.anchorIndex, -1)
    assert.equal(t.accounting.getFrame(SESSION)!.view.messages.some((message) => message.info.id === id("reading")), false)
    assert.equal(recovery.id, undefined, "the canonical idless message was never rewritten")
})

for (const content of [[], [{ type: "reasoning", text: "private" }], [{ type: "text", text: "" }]])
test(`A2 recovery sourced R does not forge an absent/empty/reasoning-only assistant anchor (${JSON.stringify(content)})`, async () => {
    const t = await setup({ content }), r = canonical("assistant", id("reading"), content)
    const recovery = canonical("user", undefined, [{ type: "text", text: "recovered snapshot" }])
    const sources = new Map(t.sources); sources.set(r, { row: id("reading") }); sources.set(recovery, { row: id("reading") })
    await t.project([t.a, t.b, r, recovery], sources)
    assert.equal(t.accounting.getFrame(SESSION)!.view.anchorIndex, -1)
})

test("T-ACC adapter: row+call identity, nearest unsourced, raw IDs and nonlocal exclusions", () => {
    const call = (row: string) => canonical("assistant", row, [{ type: "tool-call", id: "same", name: "read", input: { row } }])
    const result = (text: string) => canonical("tool", undefined, [{ type: "tool-result", id: "same", name: "read", result: { type: "text", value: text } }])
    const a = call("row-a"), b = call("row-b"), ra = result("A"), rb = result("B")
    const user = canonical("user", "callback", [{ type: "text", text: "callback body" }])
    const sources: Sources = new Map([[a, { row: "row-a" as any, item: 2 }], [b, { row: "row-b" as any, item: 5 }], [ra, { row: "row-a" as any, item: 2 }], [rb, { row: "row-b" as any, item: 5 }], [user, { row: "callback" as any }]])
    const view = canonicalCountingView(request([a, b, ra, rb, user]), undefined, policyAnchor, sources)
    assert.equal((view.messages.find((m) => m.info.id === "row-a")!.parts[0] as any).state.output, "A")
    assert.equal((view.messages.find((m) => m.info.id === "row-b")!.parts[0] as any).state.output, "B")
    assert.equal(view.messages.at(-1)!.info.id, "callback")
    assert.equal(view.messages.at(-1)!.parts[0].id, "callback#0")
    assert.equal(view.addresses.get("callback#0")!.addressable, true)
    assert.equal(view.addresses.get("row-a#2")!.addressable, true)
    const unsourced = canonicalCountingView(request([a, b, rb]), undefined, policyAnchor)
    assert.equal((unsourced.messages.find((m) => m.info.id === "row-b")!.parts[0] as any).state.output, "B")
    const orphan = canonicalCountingView(request([ra]), undefined, policyAnchor, new Map([[ra, { row: "row-a" as any, item: 2 }]]))
    assert.equal([...orphan.addresses.values()].some((a) => a.addressable), false)
    const embedded = canonical("assistant", "native-inner-id", a.content as any[])
    const nonlocal = canonicalCountingView(request([embedded, ra]), undefined, policyAnchor,
        new Map([[embedded, { row: "compaction" as any, item: 2 }], [ra, { row: "compaction" as any, item: 2 }]]))
    assert.equal([...nonlocal.addresses.values()].some((a) => a.addressable), false)
})

test("T-FLOOR direct address proof rejects attachments, either hosted half, and a call missing its source", () => {
    const make = (callHosted = false, resultHosted = false, attached = false, callSource = true) => {
        const call = canonical("assistant", "local-row", [{ type: "tool-call", id: "local-call", name: "read", input: {}, providerExecuted: callHosted }])
        const result = canonical("tool", undefined, [{ type: "tool-result", id: "local-call", name: "read", providerExecuted: resultHosted,
            result: attached ? { type: "content", value: [{ type: "text", text: "recoverable text" },
                { type: "file", mime: "image/png", name: "fixture.png", uri: "https://fixture.invalid/image.png" }] } :
                { type: "text", value: "recoverable text" } }])
        const sources: Sources = new Map([[result, { row: "local-row" as any, item: 0 }]])
        if (callSource) (sources as Map<Message, any>).set(call, { row: "local-row" })
        return canonicalCountingView(request([call, result]), undefined, policyAnchor, sources)
    }
    assert.equal(make().addresses.get("local-row#0")!.addressable, true, "the otherwise identical completed local pair is addressable")
    const attached = make(false, false, true), part = attached.messages[0].parts.find((part) => part.type === "tool")!
    assert.ok(part.type === "tool" && part.state.status === "completed" && part.state.attachments?.length === 1)
    assert.equal(attached.addresses.get("local-row#0")!.addressable, false)
    // Final hook representations may retain the hosted flag on only one half.
    // These are adapter contract fixtures, not claims of a native converter run.
    for (const [callHosted, resultHosted] of [[true, true], [true, false], [false, true]])
        assert.equal(make(callHosted, resultHosted).addresses.get("local-row#0")!.addressable, false)
    assert.equal(make(false, false, false, false).addresses.get("local-row#0")!.addressable, false,
        "a surviving result source cannot authorize a co-tenant-cloned call without its own identity witness")
})

test("T-ACC adapter: shell counted form, pure notice and actual Core label exactly once", () => {
    const text = 'The following shell command was executed by the user:\n<shell id="sh1" state="completed" command="echo hi">\nRAW\n</shell>'
    const row = { id: "shell-result", type: "synthetic", text, metadata: { source: "shell", shellID: "sh1", state: "completed" } }
    const span = shellResultSpan(row, [row])!
    const template = { emit: true, separator: "\n", open: "<icm-id>", close: "</icm-id>", prefix: "msg", blockPrefix: "b", minDigits: 4 }
    const suffix = "\n<icm-id>msg0007</icm-id>"
    const shell = canonical("user", row.id, [{ type: "text", text: text + suffix }])
    const view = canonicalCountingView(request([shell]), undefined, policyAnchor,
        new Map([[shell, { row: row.id as any }]]), { template, shells: new Map([[row.id, span]]) })
    const part = view.messages[0].parts[0] as any
    assert.equal(part.id, "shell-result#shell")
    assert.equal(view.addresses.get(part.id)!.addressable, true)
    assert.equal(part.state.input.command, "echo hi")
    part.state.output = "NOTICE"
    const counted = extractToolContent(part).join(" ")
    assert.equal(counted, span.head + "NOTICE" + span.tail + suffix)
    assert.equal(counted.split(suffix).length - 1, 1)
    const ordinary: any = { type: "tool", state: { status: "completed", input: {}, output: "NOTICE", metadata: { icmFloorSuffix: suffix } } }
    assert.deepEqual(extractToolContent(ordinary), ["{}", "NOTICE" + suffix])
    assert.equal(ordinary.state.metadata.icmCounted, undefined)
})

const effects: RecordApplicationValuation["effects"] = { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0,
    postAnchorDelta: 0, credit: 0, perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() }
async function application(t: Awaited<ReturnType<typeof setup>>, replacement: string) {
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const graph = structuredClone(t.slot.policy!.outputAuthority)
    graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
        representation: { kind: "extract-distill", text: replacement }, commit: { kind: "legacy-unanchored" } }] }
    return { basis: current.basis, finished: { graph, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        effects, counter: t.accounting.getFrame(SESSION)!.counter, beforeInputs: [], afterInputs: [] } satisfies RecordApplicationValuation
}

test("T-FLOOR actual application valuer: real renderer, observer addresses, same pricer on modified clones", async () => {
    const t = await setup({}, "source ".repeat(100))
    await t.project([t.a, t.b, t.r])
    let observation: ApplicationCountingObservation | undefined
    const valued = await t.accounting.valueFloorApplication(await application(t, "small replacement"), (after) => { observation = after })
    assert.ok(observation)
    const delta = decodeAccountingDelta(valued.delta, t.accounting.getFrame(SESSION)!.counter.kind)!
    const part = observation.view.messages.find((message) => message.info.id === id("body"))!.parts[0] as any
    assert.equal(part.state.output, "small replacement")
    assert.equal(observation.view.addresses.get(part.id)!.canonical, t.b)
    assert.deepEqual(observation.view.canonicalIndices.get(id("body")), [0, 1])
    assert.equal(observation.restoration(observation.view.messages), delta.restoration!.after)
    assert.equal(delta.total, valued.effects.totalDelta)
    assert.ok(delta.total > 0)
    // A later same-request valuation really re-values the discarded plan/overlays.
    const second = await t.accounting.valueFloorApplication(await application(t, "a much longer successor ".repeat(500)))
    assert.ok(decodeAccountingDelta(second.delta)!.total < 0)
})

test("T-RET actual application: retirement -> new management composes; projection and observer agree", async () => {
    const t = await setup({}, "raw source ".repeat(4000))
    const initial = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [{
        id: "product", kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_body" },
        value: "managed", meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "extract-distill", form: "extract-distill" },
    }] })
    assert.ok(initial.ok)
    const f = { ...t.f, revision: initial.revision, reading: { ...t.reading, revision: initial.revision } }
    await t.accounting.preRender(f)
    ;(t.b.content[0] as any).result.value = "managed"
    await t.project([t.a, t.b, t.r], t.sources, f)
    await t.fake.drive.retire(["product"])
    const input = await application(t, "small")
    let observation: ApplicationCountingObservation | undefined
    const valued = await t.accounting.valueFloorApplication(input, (after) => { observation = after })
    const delta = decodeAccountingDelta(valued.delta, input.counter.kind)!
    assert.equal(delta.pre, 0)
    assert.ok(delta.raw!.pre > 1000)
    assert.equal(observation!.restoration(observation!.view.messages), delta.restoration!.after)
    assert.equal(delta.restoration!.after, input.counter.count("small"))
    const changed = structuredClone(observation!.view.messages)
    const part = changed.find((message) => message.info.id === id("body"))!.parts[0] as any
    part.state.output = "even smaller"
    assert.equal(observation!.restoration(changed), input.counter.count("even smaller"))
    const batch = { base: input.basis.revision, author: { kind: "operator" as const }, records: [{ id: "new-product",
        kind: "replace" as const, field: "tool.output" as const, target: { messageID: id("body"), callID: "call_body" },
        value: "small", meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "extract-distill", form: "extract-distill" } }], delta: valued.delta }
    const committed = await t.fake.domain.commit(SESSION, batch)
    assert.ok(committed.ok)
    t.accounting.observeCommit(SESSION, batch, committed, 2)
    await t.accounting.preRender({ ...f, revision: committed.revision })
    ;(t.b.content[0] as any).result.value = "small"
    const projected = await t.project([t.a, t.b, t.r], t.sources, { ...f, revision: committed.revision })
    assert.equal(projected.figure, 10000 + input.counter.count("small"))
})

test("T-RET accepted ordinary HOLD absorbs its own restoration once, not later retirements", async () => {
    const full = "unrelated restored material ".repeat(4000)
    const t = await setup({}, "remove other material ".repeat(100), {}, [{ type: "tool", id: "call_restore", name: "read",
        state: { status: "completed", input: {}, content: [{ type: "text", text: full }] }, time: { created: 101, completed: 102 } }])
    const short = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [{
        id: "restore-head", kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_restore" },
        value: "short", meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "extract-distill", form: "extract-distill" },
    }] })
    assert.ok(short.ok); if (!short.ok) return
    const reading = { ...t.reading, revision: short.revision }
    const f = { ...t.f, revision: short.revision, reading }
    ;(t.a.content as any[]).push({ type: "tool-call", id: "call_restore", name: "read", input: {} })
    const restored = canonical("tool", undefined, [{ type: "tool-result", id: "call_restore", name: "read", result: { type: "text", value: "short" } }])
    const sources = new Map(t.sources); sources.set(restored, { row: id("body"), item: 1 })
    await t.accounting.preRender(f)
    await t.project([t.a, t.b, restored, t.r], sources, f)
    await t.fake.drive.retire(["restore-head"])
    const revision = (await t.fake.domain.view(SESSION, { presented: false })).revision
    const fresh = { ...f, revision }
    ;(restored.content[0] as any).result.value = full
    await t.accounting.preRender(fresh)
    await t.project([t.a, t.b, restored, t.r], sources, fresh)
    const input = await application(t, "small"), counter = t.accounting.select(SESSION,
        { kind: "application", projected: t.slot.policy!, basis: input.basis }).counter
    let after!: ApplicationCountingObservation
    const valued = await t.accounting.valueApplication({ ...input, counter }, (view) => { if (view.delta.counter === counter.kind) after = view })
    assert.ok(after.restoration(after.view.messages) > 1000)
    let batch!: Parameters<ContextDomain["commit"]>[1]
    const result = await commitFinishedGraph({ ...t.fake.domain, commit: (session, value) => { batch = value; return t.fake.domain.commit(session, value) } },
        SESSION, t.slot, input.basis, { ...input.finished, state: valued.state, delta: valued.delta }, { kind: "operator" },
        { revalue: (view, revision) => t.accounting.revalue(SESSION, view, revision) })
    assert.ok(result.result.ok); if (!result.result.ok) return
    t.accounting.observeCommit(SESSION, batch, result.result, 2)
    t.accounting.applied(SESSION, undefined, result.result.revision)
    const adjustment = valued.effects.removalGuard!
    armPostManagementBaseline(t.slot.policy!, after.view.messages, adjustment.count, 0, adjustment)
    ;(t.b.content[0] as any).result.value = "small"
    const next = { ...fresh, revision: result.result.revision }
    await t.accounting.preRender(next)
    const actual = await t.project([t.a, t.b, restored, t.r], sources, next)
    assert.equal(actual.figure, adjustment.count, "the accepted HOLD already includes the unrelated restoration")
    // The full-view, absent-anchor EXTRA charge remains the explicit v1 fallback.
    const absent = await t.project([t.a, t.b, restored], new Map(), next)
    assert.ok(absent.figure > actual.figure)
    const absorbed = after.restoration(after.view.messages)
    await t.fake.drive.retire(batch.records.filter((record) => record.kind === "replace" && record.field === "tool.output" && record.target.callID === "call_body").map((record) => record.id))
    const laterRevision = (await t.fake.domain.view(SESSION, { presented: false })).revision
    ;(t.b.content[0] as any).result.value = "remove other material ".repeat(100)
    await t.accounting.preRender({ ...next, revision: laterRevision })
    const later = await t.project([t.a, t.b, restored, t.r], sources, { ...next, revision: laterRevision })
    const frame = t.accounting.getFrame(SESSION)!, debt = frame.restoration(frame.view.messages) - absorbed
    assert.ok(debt > 0, "a later retirement still contributes new same-counter restoration")
    assert.equal(later.figure, adjustment.count + debt)
})

test("T-ACC labels: actual pre-anchor first-enrollment bytes; shorter/off never subtract from D", async () => {
    const t = await setup(), template = icmLabelTemplate(t.config)
    const batch = { base: t.f.revision, author: { kind: "preparation" as const }, records: [], labels: template }
    const accepted = await t.fake.domain.commit(SESSION, batch)
    assert.ok(accepted.ok)
    t.accounting.observeCommit(SESSION, batch, accepted, 2)
    await t.accounting.preRender({ ...t.f, revision: accepted.revision })
    const suffix1 = "\n<icm-id>msg0001</icm-id>", suffix2 = "\n<icm-id>msg0002</icm-id>"
    ;(t.b.content[0] as any).result.value = "body" + suffix1
    ;(t.r.content[0] as any).text = "answer" + suffix2
    const changed = await t.project([t.a, t.b, t.r], t.sources, { revision: accepted.revision })
    const counter = t.accounting.getFrame(SESSION)!.counter
    assert.equal(changed.figure, 10000 + counter.count(suffix1) + counter.count(suffix2))
    const covered = { ...t.reading, revision: accepted.revision }
    const offBatch = { ...batch, base: accepted.revision, labels: { ...template, emit: false } }
    const off = await t.fake.domain.commit(SESSION, offBatch)
    assert.ok(off.ok)
    t.accounting.observeCommit(SESSION, offBatch, off, 2)
    await t.accounting.preRender({ ...t.f, revision: off.revision, reading: covered })
    ;(t.b.content[0] as any).result.value = "body"
    ;(t.r.content[0] as any).text = "answer"
    assert.equal((await t.project([t.a, t.b, t.r], t.sources, { revision: off.revision, reading: covered })).figure, 10000)
})

test("CP-ctx-099 recordChangeRevision: a refresh takes the last record change, not the head; labels leave it; a record commit raises it", async () => {
    const t = await setup(), meta = { v: ICM_RECORD_META_VERSION, kind: "applied-call" }
    const born = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [{ id: "cp099-r", kind: "replace",
        field: "tool.input", target: { messageID: id("body"), callID: "call_body" }, value: { text: "PH" }, meta }] })
    assert.ok(born.ok)
    const stateOnly = await t.fake.domain.commit(SESSION, { base: born.revision, author: { kind: "preparation" }, records: [] })
    assert.ok(stateOnly.ok)
    await t.accounting.preRender({ ...t.f, revision: stateOnly.revision })
    assert.equal(t.slot.accounting!.recordRevision, stateOnly.revision, "PREMISE: the refresh's recordRevision is the head")
    assert.equal(t.slot.accounting!.recordChangeRevision, born.revision, "the last record change, not the state-only head")
    const labels = { base: stateOnly.revision, author: { kind: "preparation" as const }, records: [], labels: icmLabelTemplate(t.config) }
    const labelled = await t.fake.domain.commit(SESSION, labels)
    assert.ok(labelled.ok); t.accounting.observeCommit(SESSION, labels, labelled, 2)
    assert.equal(t.slot.accounting!.recordChangeRevision, born.revision, "a label-only commit")
    const retire = { base: labelled.revision, author: { kind: "operator" as const }, records: [], retire: ["cp099-r"] }
    const retired = await t.fake.domain.commit(SESSION, retire)
    assert.ok(retired.ok); t.accounting.observeCommit(SESSION, retire, retired, 2)
    assert.equal(t.slot.accounting!.recordChangeRevision, retired.revision, "an observed retirement")
})

test("T-ACC prepared cut: usage arriving after application receives its own bound scope", async () => {
    const t = await setup({}, "a large source ".repeat(300))
    await t.project([t.a, t.b, t.r])
    const executeSeq = t.fake.drive.snapshot().clock + 1 // the operator commit below is authored by this row
    t.fake.drive.append(native(executeSeq, "execute", [{ type: "text", text: "finish" }]))
    const prepared = await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("execute"), attempt: 0,
        revision: t.f.revision, boundary: t.f.model, request: request([t.a, t.b, t.r]) })
    await t.accounting.prepared(prepared!)
    const input = await application(t, "small")
    const valued = await t.accounting.valueApplication(input)
    const delta = decodeAccountingDelta(valued.delta, input.counter.kind)!
    assert.deepEqual(delta.scopes!.map((scope) => scope.assistantMessageID), [id("reading"), id("execute")])
    const batch = { base: input.basis.revision, author: { kind: "operator" as const }, records: [{ id: "product", kind: "replace" as const,
        field: "tool.output" as const, target: { messageID: id("body"), callID: "call_body" }, value: "small",
        meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "extract-distill", form: "extract-distill" } }], delta: valued.delta }
    const committed = await t.fake.domain.commit(SESSION, batch)
    assert.ok(committed.ok)
    t.accounting.observeCommit(SESSION, batch, committed, executeSeq)
    t.fake.drive.reading({ assistantMessageID: id("execute"), tokens: usage(49999) })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("execute"))!
    assert.equal(reading.revision, t.f.revision)
    await t.accounting.preRender({ ...t.f, revision: committed.revision, reading })
    const credit = creditAfterReading(t.slot.accounting!, reading, input.counter.kind)
    assert.ok(credit.pre > 0)
    ;(t.b.content[0] as any).result.value = "small"
    const answer = canonical("assistant", id("execute"), [{ type: "text", text: "finish" }])
    const sources = new Map(t.sources); sources.set(answer, { row: id("execute") })
    const actual = await t.project([t.a, t.b, t.r, answer], sources, { revision: committed.revision, reading })
    assert.equal(actual.figure, 50000 - credit.pre)
})

test("T-ACC media/reasoning adapter keeps assets out of text counters and numeric usage in v1 metadata", () => {
    const payload = "ciphertext must not tokenize ".repeat(100)
    const encrypted = canonical("assistant", "reasoning", [{ type: "reasoning", text: "", providerMetadata: { openai: { reasoningEncryptedContent: payload } } }])
    const image = canonical("user", "image", [{ type: "media", filename: "photo", media: { source: { type: "base64", data: "NEVER_TOKENIZE", mediaType: "image/png" } } }])
    const view = canonicalCountingView(request([encrypted, image]), undefined, policyAnchor, undefined, {
        reasoning: new Map([["reasoning", 123]]), model: { providerID: "openai", modelID: "gpt" },
    })
    assert.equal((view.messages[0].parts[0] as any).metadata.openai.reasoningEncryptedContent, payload)
    assert.equal((view.messages[0].parts.at(-1) as any).tokens.reasoning, 123)
    assert.equal((view.messages[1].parts[0] as any).mime, "image/png")
    assert.equal(JSON.stringify(view.messages[1]).includes("NEVER_TOKENIZE"), false)
})

test("T-ACC error-result adapter separates native error text from attached media", () => {
    const call = canonical("assistant", "error-row", [{ type: "tool-call", id: "call", name: "read", input: {} }])
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call", name: "read", result: { type: "error", value: {
        error: { type: "tool.failed", message: "failed" }, content: [{ type: "text", text: "details" },
            { type: "file", mime: "image/png", uri: "data:image/png;base64,ENCODED_MEDIA" }],
    } } }])
    const view = canonicalCountingView(request([call, result]), undefined, policyAnchor,
        new Map([[call, { row: "error-row" as any }], [result, { row: "error-row" as any, item: 3 }]]))
    const part = view.messages[0].parts[0] as any
    assert.equal(part.id, "error-row#3")
    assert.equal(part.state.error, "failed")
    assert.equal(part.state.metadata.icmErrorAttachments.length, 1)
    assert.equal(extractToolContent(part).join(" ").includes("ENCODED_MEDIA"), false)
    assert.equal(view.addresses.get(part.id)!.addressable, false)
})

test("T-ACC lifecycle repair replaces authority and drops in-flight frames without replacing policy", async () => {
    const t = await setup(), original = t.slot.policy
    await t.project([t.a, t.b, t.r])
    assert.ok(t.accounting.getFrame(SESSION))
    const view = await t.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: t.f.model })
    await t.accounting.reconcile(SESSION, view, t.reading)
    assert.equal(t.accounting.getFrame(SESSION), undefined)
    assert.equal(t.slot.policy, original)
    assert.equal(t.slot.accounting!.expectedRevision, view.revision)
    await t.accounting.preRender(t.f)
    assert.equal((await t.project([t.a, t.b, t.r])).figure, 10000)
})

test("T-FLOOR no-base application refuses an unvalued zero and publishes no observation", async () => {
    const t = await setup()
    await t.accounting.preRender({ ...t.f, reading: undefined })
    await t.project([t.a, t.b, t.r], t.sources, { reading: undefined })
    let observed = false
    const input = await application(t, "small")
    await assert.rejects(t.accounting.valueFloorApplication(input, () => { observed = true }), /retain the queue/)
    assert.equal(observed, false)
    assert.equal((await t.fake.domain.view(SESSION, { presented: false })).revision, t.f.revision)
})

test("AM6 real valuation settles obsolete withholding locally, never through borrowed policy containers", async () => {
    const t = await setup(), current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const state = t.slot.policy!
    state.overflowWithheldCallIds.add("obsolete-call")
    state.overflowWithheldOutputs.set("obsolete-call", {} as any)
    state.overflowWithheldRegionKeys.add("obsolete-region")
    state.overflowWithheldRegions.set("obsolete-region", {} as any)
    const containers = () => structuredClone([state.overflowWithheldCallIds, state.overflowWithheldOutputs,
        state.overflowWithheldRegionKeys, state.overflowWithheldRegions])
    const before = containers(), local = cloneStateForValuation(state)
    applyManagement(local, logger, t.config, structuredClone(current.basis.mapped.messages))
    assert.equal(local.overflowWithheldCallIds.size, 0)
    assert.equal(local.overflowWithheldOutputs.size, 0)
    assert.deepEqual(containers(), before)
    // R47 retires the v1 request reapply and its legacy region-payload Map cleanup.
    // Clone isolation remains owed here; native KEY SET settlement is exercised by
    // "AM6 native accepted withholding rebuilds key sets from Core, then retires them" below.
    assert.notEqual(local.overflowWithheldRegionKeys, state.overflowWithheldRegionKeys)
    assert.notEqual(local.overflowWithheldRegions, state.overflowWithheldRegions)
    assert.equal(local.ordinaryCounters, state.ordinaryCounters)
    assert.deepEqual(containers(), before)
    const rendered = renderApplicationViews({ basis: current.basis,
        finished: { graph: state.outputAuthority, regions: state.manage.regionRevisions, state: t.slot.ownerState },
        counter: { kind: "bytes", count: (s) => s.length, countBatch: (s) => s.join(" ").length }, effects,
        beforeInputs: [], afterInputs: [] }, state, t.config, logger)
    assert.ok(JSON.stringify(rendered.after).includes("body"))
    assert.deepEqual(containers(), before)
})

test("AM6 native accepted withholding rebuilds key sets from Core, then retires them", async () => {
    const t = await setup({}, "recoverable evidence ".repeat(3000))
    const f = { ...t.f, capacity: { ...t.f.capacity, input: 13000, ceiling: 13000 } }
    await t.accounting.preRender(f)
    const projected = await t.project([t.a, t.b, t.r], t.sources, f)
    assert.equal(projected.overTrigger, true)
    const floor = createIcmV2Floor({ ...t.accounting, context: t.fake.domain,
        getSlot: () => t.slot, config: t.config, logger })
    const offered = await floor.floor({ sessionID: SESSION, revision: f.revision,
        projected: projected.figure, tailSeq: 2, mode: "prepare" })
    assert.ok(offered.commit?.records.length, "real floor must offer withholding")
    const accepted = await t.fake.domain.commit(SESSION, { ...offered.commit!, author: { kind: "preparation" } })
    assert.equal(accepted.ok, true, JSON.stringify(accepted))
    if (!accepted.ok) throw new Error("Core rejected the floor fixture")
    const state = t.slot.policy!
    state.overflowWithheldCallIds.add("obsolete-call")
    state.overflowWithheldRegionKeys.add("obsolete-region")
    await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    assert.deepEqual([...state.overflowWithheldCallIds], ["call_body"])
    assert.deepEqual([...state.overflowWithheldRegionKeys], [])
    const records = offered.commit!.records.filter((record) => record.kind === "replace")
    assert.ok(records.length)
    await t.fake.drive.retire(records.map((record) => record.id))
    await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    assert.deepEqual([...state.overflowWithheldCallIds], [])
    assert.deepEqual([...state.overflowWithheldRegionKeys], [])
})

test("AM6 real valuation reports suppression locally; warned Set and pending ARRAY never alias", async () => {
    const t = await setup(), current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const state = t.slot.policy!
    seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "missing-anchor", summary: "MUST_NOT_RENDER" }])
    state.unrenderableBlocksWarned.add(77); state.pendingUnrenderableBlockIds.push(77)
    const before = structuredClone([state.unrenderableBlocksWarned, state.pendingUnrenderableBlockIds])
    const local = cloneStateForValuation(state), messages = structuredClone(current.basis.mapped.messages)
    applyManagement(local, logger, t.config, messages)
    assert.ok(local.unrenderableBlocksWarned.has(1))
    assert.deepEqual(local.pendingUnrenderableBlockIds, [77, 1])
    assert.equal(JSON.stringify(messages).includes("MUST_NOT_RENDER"), false)
    assert.deepEqual([state.unrenderableBlocksWarned, state.pendingUnrenderableBlockIds], before)
    const rendered = renderApplicationViews({ basis: current.basis,
        finished: { graph: state.outputAuthority, regions: state.manage.regionRevisions, state: t.slot.ownerState },
        counter: { kind: "bytes", count: (s) => s.length, countBatch: (s) => s.join(" ").length }, effects,
        beforeInputs: [], afterInputs: [] }, state, t.config, logger)
    assert.equal(JSON.stringify(rendered.after).includes("MUST_NOT_RENDER"), false)
    assert.ok(JSON.stringify(rendered.after).includes("body"))
    assert.deepEqual([state.unrenderableBlocksWarned, state.pendingUnrenderableBlockIds], before)
})

for (const form of ["prune", "extract-distill"] as const) test(`T-ACC fresh-R ${form} has zero PRE credit and v1 ordinary post-growth`, async () => {
    const output = "fresh result ".repeat(1_000)
    const t = await setup({ content: [{ type: "tool", id: "call_fresh", name: "read",
        state: { status: "completed", input: {}, content: [{ type: "text", text: output }] },
        time: { created: 200, completed: 201 } }] })
    const call = canonical("assistant", id("reading"), [{ type: "tool-call", id: "call_fresh", name: "read", input: {} }])
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call_fresh", name: "read", result: { type: "text", value: output } }])
    const sources = new Map(t.sources); sources.set(call, { row: id("reading") }); sources.set(result, { row: id("reading"), item: 0 })
    await t.project([t.a, t.b, call, result], sources)
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const graph = structuredClone(t.slot.policy!.outputAuthority)
    graph.outputs.revisions.call_fresh = { renderFrom: 0, revisions: [{ source: form,
        representation: form === "prune" ? { kind: "prune" } : { kind: "extract-distill", text: "tiny" }, commit: { kind: "legacy-unanchored" } }] }
    const counter = t.accounting.select(SESSION, { kind: "application", projected: t.slot.policy!, basis: current.basis }).counter
    const observations = new Map<string, ApplicationCountingObservation>()
    const valued = await t.accounting.valueFloorApplication({ basis: current.basis,
        finished: { graph, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        counter, effects, beforeInputs: [], afterInputs: [] }, (after) => { observations.set(after.delta.counter, after) })
    const delta = decodeAccountingDelta(valued.delta)!
    assert.equal(delta.pre, 0); assert.equal(delta.raw!.pre, 0)
    assert.ok(delta.raw!.post > 1_000)
    const after = observations.get(counter.kind)!
    const expectedGrowth = estimatePostAnchorGrowth(t.slot.policy!, after.view.messages, {
        active: true, anchorMessageId: id("reading"), anchorCreatedAt: 200, baselineCount: 0, baselineUsagePct: 0, overflowReasoningCarry: 0,
    }, new Set(), activeOrdinaryCounter(t.slot.policy!), true, after.view.anchorIndex)
    assert.equal(valued.effects.removalGuard!.count, 10_000 + expectedGrowth)
})

test("T-ACC missing-anchor fallback after an application counts the request whole, never the reading's base plus the view", async () => {
    const t = await setup({}, "old body ".repeat(400))
    await t.project([t.a, t.b, t.r])
    const input = await application(t, "small"), valued = await t.accounting.valueApplication(input)
    const batch = { base: input.basis.revision, author: { kind: "operator" as const }, records: [{
        id: "fallback-product", kind: "replace" as const, field: "tool.output" as const, target: { messageID: id("body"), callID: "call_body" },
        value: "small", meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "extract-distill", form: "extract-distill" },
    }], delta: valued.delta }
    const accepted = await t.fake.domain.commit(SESSION, batch)
    assert.ok(accepted.ok); t.accounting.observeCommit(SESSION, batch, accepted, 2)
    ;(t.b.content[0] as any).result.value = "small"
    await t.accounting.preRender({ ...t.f, revision: accepted.revision })
    const actual = await t.project([t.a, t.b, t.r], new Map(), { revision: accepted.revision })
    const frame = t.accounting.getFrame(SESSION)!, reference = cloneStateForValuation(t.slot.policy!)
    // The retired v1 fallback, as this test pinned it before the anchor-absent fix: the reading's whole base kept
    // (no pre-anchor debit) and every message walked again on top of it.
    const former = projectOverflow(reference, t.config, frame.view.messages, new Set(), frame.counter,
        { actualPresentation: true, offCharge: 0, anchorIndex: -1 })!
    assert.ok(creditAfterReading(t.slot.accounting!, t.reading, frame.counter.kind).pre > 0)
    assert.equal(frame.view.anchorIndex, -1)
    // Now: the request counted whole, exactly as R-88 counts the same (post-application) request.
    const o = await setup({}, "old body ".repeat(400), { path: "a" }, [], "read", { beforeEnrollment: true })
    assert.equal(actual.figure, (await o.project([t.a, t.b, t.r], new Map())).figure)
    assert.ok(actual.figure < former.projected, `${actual.figure} is below the former base-plus-view ${former.projected}`)
})

test("T-CB4 management read is admitted BEFORE I/O from its last measured duration", async () => {
    const t = await setup(), reads: string[] = []
    const context: ContextDomain = { ...t.fake.domain,
        bodies: async (...args) => { reads.push("bodies"); return t.fake.domain.bodies(...args) },
        view: async (...args) => { reads.push("view"); return t.fake.domain.view(...args) } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    assert.equal(await accounting.readBasis(t.slot, 1_000), null)
    t.slot.lastPolicyReadMs = 50
    assert.equal(await accounting.readBasis(t.slot, 49), null)
    assert.equal(reads.length, 0)
    await readPolicyView(context, SESSION, t.slot, t.config, logger)
    assert.ok(t.slot.lastPolicyReadMs! >= 0)
    reads.length = 0
    assert.ok(await accounting.readBasis(t.slot, t.slot.lastPolicyReadMs! + 10_000))
    assert.ok(reads.includes("bodies") && reads.includes("view"))
})

test("T-LATE throwing project retains real request/source proof and same-valuation token observations, never a fabricated figure", async () => {
    const t = await setup({}, "managed source ".repeat(300)), shellID = id("late_shell")
    const text = 'The following shell command was executed by the user:\n<shell id="late" state="completed" command="echo hi">\nRAW\n</shell>'
    t.fake.drive.append({ seq: t.fake.drive.snapshot().clock + 1, message: decodeRow({ id: shellID, type: "synthetic", text, metadata: { source: "shell", shellID: "late", state: "completed" }, time: { created: 300 } }) })
    t.fake.drive.append(native(t.fake.drive.snapshot().clock + 1, "late_request"))
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        if (args[1]?.includes(shellID)) throw new Error("synthetic evidence failed")
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const shell = canonical("user", shellID, [{ type: "text", text }]), sources = new Map(t.sources)
    sources.set(shell, { row: shellID })
    const sent = request([t.a, t.b, t.r, shell])
    await assert.rejects(Promise.resolve(accounting.project({ ...t.f, assistantMessageID: id("late_request"), attempt: 0, request: sent, sources })), /synthetic evidence failed/)
    const data = accounting.request(t.slot)!
    assert.equal(data.request, sent); assert.equal(data.sources, sources)
    assert.equal(data.figure, undefined); assert.equal(accounting.getFrame(SESSION), undefined)
    assert.equal(t.slot.policy!.nextRequestEstimate, null)
    assert.equal(data.view!.addresses.get(`${id("body")}#0`)!.canonical, t.b)
    assert.equal(data.canWithhold(`${id("body")}#0`), true)
    assert.equal(data.counter!.kind, "bytelen")
    const quote = await accounting.tokenQuote(t.slot, 10_000)
    assert.ok(quote); assert.equal(quote.counter.kind, "claude2"); assert.equal(quote.view, data.view)
    const current = await readPolicyView(context, SESSION, t.slot, t.config, logger), graph = structuredClone(t.slot.policy!.outputAuthority)
    graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill", representation: { kind: "extract-distill", text: "small" }, commit: { kind: "legacy-unanchored" } }] }
    const e = accounting.select(SESSION, { kind: "application", projected: t.slot.policy!, basis: current.basis }).counter
    const observations = new Map<string, ApplicationCountingObservation>()
    const valued = await quote.valueApplication({ basis: current.basis, finished: { graph, regions: t.slot.policy!.manage.regionRevisions,
        state: t.slot.ownerState }, counter: e, effects, beforeInputs: [], afterInputs: [] }, (after) => { observations.set(after.delta.counter, after) })
    assert.deepEqual([...observations.keys()], [e.kind, "bytelen", "claude2"])
    assert.equal(decodeAccountingDelta(valued.delta)!.counter, e.kind)
    assert.equal(valued.effects.credit, Math.max(0, decodeAccountingDelta(valued.delta, e.kind)!.raw!.total))
    for (const kind of observations.keys()) {
        const after = observations.get(kind)!, delta = decodeAccountingDelta(valued.delta, kind)!
        assert.equal(after.restoration(after.view.messages), delta.restoration!.after)
        assert.equal(after.view.addresses.get(`${id("body")}#0`)!.canonical, t.b)
    }
    assert.notEqual(decodeAccountingDelta(valued.delta, "claude2")!.raw!.total, decodeAccountingDelta(valued.delta, "bytelen")!.raw!.total)
})

for (const newRow of [false, true]) test(`T-LATE held project cannot publish over ${newRow ? "a newer logical row" : "the second project on its own row"}`, async () => {
    const t = await setup(), shellID = id("held_shell")
    const text = 'The following shell command was executed by the user:\n<shell id="held" state="completed" command="echo hi">\nRAW\n</shell>'
    t.fake.drive.append({ seq: t.fake.drive.snapshot().clock + 1, message: decodeRow({ id: shellID, type: "synthetic", text, metadata: { source: "shell", shellID: "held", state: "completed" }, time: { created: 300 } }) })
    t.fake.drive.append(native(t.fake.drive.snapshot().clock + 1, "first_request"))
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve }), started = new Promise<void>((resolve) => { entered = resolve })
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        if (args[1]?.includes(shellID)) { entered(); await gate }
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const shell = canonical("user", shellID, [{ type: "text", text }]), sources = new Map(t.sources); sources.set(shell, { row: shellID })
    const held = { ...t.f, assistantMessageID: id("first_request"), attempt: 0, request: request([t.a, t.b, t.r, shell]), sources }
    // fix4 review B3: keep project's waiting share open, so the held projection is overtaken, not timed out.
    markIcmHookStart(held, performance.now() + 60_000)
    const old = Promise.resolve(accounting.project(held))
    // fix4: superseded, it is answered whole as sent and publishes nothing, rather than throwing into Core.
    const rejected = old.then((late) => assert.ok(late.figure > 0, "the held request is counted whole, never 0 or a throw"))
    await started
    assert.equal(accounting.request(t.slot)!.figure, undefined)
    if (newRow) { t.fake.drive.append(native(t.fake.drive.snapshot().clock + 1, "second_request")); await accounting.preRender(t.f); assert.equal(accounting.request(t.slot), undefined) }
    const tail = canonical("user", undefined, [{ type: "text", text: "current hook suffix" }]), sent = request([t.a, t.b, t.r, tail])
    const answer = await accounting.project({ ...t.f, assistantMessageID: id(newRow ? "second_request" : "first_request"), attempt: 0, request: sent, sources: t.sources })
    const current = accounting.getFrame(SESSION)!
    release(); await rejected
    assert.equal(accounting.getFrame(SESSION), current); assert.equal(accounting.request(t.slot)!.request, sent)
    assert.equal(t.slot.policy!.nextRequestEstimate!.count, answer.figure)
    assert.equal(t.slot.shellResultSpans.has(shellID), false, "late synthetic evidence must not update the newer slot")
})

test("T-LATE P0 + native token counts never spend governing bytelen as tokens", async () => {
    const t = await setup({}, "Unicode 🧪 repeated material ".repeat(500)), f = { ...t.f, reading: undefined }
    await t.accounting.preRender(f)
    assert.ok((await t.project([t.a, t.b, t.r], t.sources, f)).figure > 0, "R88 full-view P is a body count, never native token usage")
    const frame = t.accounting.getFrame(SESSION)!, initialStats = structuredClone(t.slot.policy!.stats)
    assert.equal(frame.counter.kind, "bytelen")
    const quote = await t.accounting.tokenQuote(t.slot, 10_000)
    assert.ok(quote); assert.equal(quote.basis, "generic-token-estimate"); assert.equal(quote.counter.kind, "claude2")
    assert.equal(quote.view, frame.view)
    const changed = structuredClone(quote.view.messages), part = changed.find((message) => message.info.id === id("body"))!.parts[0] as any
    part.state.output = "WITHHELD"
    const partition = applicationPartition(frame.view.messages)
    const token = priceApplicationChange(t.slot.policy!, quote.view.messages, changed, quote.counter, partition, quote.restoration, null)
    const bytes = priceApplicationChange(t.slot.policy!, quote.view.messages, changed, frame.counter, partition, frame.restoration, null)
    const expected = overflowCounterForKind("claude2")!
    const before = quote.view.messages.find((message) => message.info.id === id("body"))!.parts[0] as any
    assert.equal(token.delta.raw!.total, expected.countBatch(extractToolContent(before)) - expected.countBatch(extractToolContent(part)))
    assert.ok(bytes.delta.raw!.total > token.delta.raw!.total)
    const counts = { input: token.delta.raw!.total + 201, limit: 200 }, need = counts.input - counts.limit
    assert.ok(token.delta.raw!.total < need && bytes.delta.raw!.total >= need, "bytes would falsely claim that this one notice meets the native TOKEN need")
    assert.equal(frame.counter.kind, "bytelen"); assert.deepEqual(t.slot.policy!.stats, initialStats)
    await t.accounting.preRender(f)
    assert.equal(t.accounting.request(t.slot), undefined)
    assert.throws(() => quote.restoration(quote.view.messages), /superseded/)
})

test("T-LATE extra token quote reprices AP operands after admitted activity, with no byte degradation or ordinary re-pull", async () => {
    const full = { text: "large restored input ".repeat(400) }, ph = { text: "PH" }, t = await setup({}, "body", full)
    const born = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [{ id: "quote-ph", kind: "replace",
        field: "tool.input", target: { messageID: id("body"), callID: "call_body" }, value: ph, meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } }] })
    assert.ok(born.ok)
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0, revision: born.revision, boundary: t.f.model, request: request([t.a, t.b]) })
    t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: usage() })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === id("reading"))!
    await t.fake.drive.retire(["quote-ph"])
    const revision = (await t.fake.domain.view(SESSION, { presented: false })).revision, reads: (readonly string[] | undefined)[] = []
    let clock = 0, slow = false, budget = 0
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        reads.push(args[1]); if (args[1]?.includes(id("body"))) clock += slow ? budget + 1 : 5
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger, now: () => clock }), f = { ...t.f, revision, reading }
    await accounting.preRender(f)
    await accounting.project({ ...f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources })
    const frame = accounting.getFrame(SESSION)!; reads.length = 0
    assert.equal(await accounting.tokenQuote(t.slot, 4), null, "the actual five-ms AP measurement refuses a smaller budget BEFORE I/O")
    assert.deepEqual(reads, [])
    assert.equal(t.slot.lastPolicyReadMs, null, "a token quote does not require an unrelated whole-history policy read")
    budget = 6; slow = true
    assert.equal(await accounting.tokenQuote(t.slot, budget), null)
    assert.deepEqual(reads, [[id("body")]], "a started slow pull cannot publish or memoize the overbudget quote")
    slow = false; clock = 0; reads.length = 0
    const quote = await accounting.tokenQuote(t.slot, 10_000)
    assert.ok(quote); assert.deepEqual(reads, [[id("body")]])
    const tokenGrowth = quote.counter.count(JSON.stringify(full)) - quote.counter.count(JSON.stringify(ph))
    assert.equal(quote.restoration(quote.view.messages), tokenGrowth)
    assert.notEqual(tokenGrowth, frame.restoration(frame.view.messages))
    const changed = structuredClone(quote.view.messages), part = changed.find((message) => message.info.id === id("body"))!.parts[0] as any
    part.state.input = ph; assert.equal(quote.restoration(changed), 0)
    reads.length = 0; assert.ok(await accounting.tokenQuote(t.slot, 10_000)); assert.deepEqual(reads, [])
    const counter = quote.counter as { count: (text: string) => number }, saved = counter.count
    counter.count = () => { throw new Error("token counter unavailable") }
    assert.throws(() => quote.restoration(quote.view.messages), /token quote.*unavailable/)
    counter.count = saved; assert.equal(quote.restoration(quote.view.messages), tokenGrowth)
})

test("T-ACC AP admission retains numeric operands, not raw heads across ordinary/state-only/unrelated revisions", async () => {
    const full = { text: "large raw input ".repeat(1_000) }, t = await setup({}, "body", full)
    const born = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [{
        id: "ap-cost", kind: "replace", field: "tool.input", target: { messageID: id("body"), callID: "call_body" },
        value: { text: "PH" }, meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" },
    }] })
    assert.ok(born.ok)
    const calls: { ids?: readonly string[]; recordBodies?: boolean }[] = []
    const context: ContextDomain = { ...t.fake.domain,
        bodies: async (...args) => { calls.push({ ids: args[1] }); return t.fake.domain.bodies(...args) },
        view: async (...args) => { calls.push({ recordBodies: args[1]?.bodies }); return t.fake.domain.view(...args) } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    const f = { ...t.f, revision: born.revision }
    ;(t.a.content[0] as any).input = { text: "PH" }
    const step = async (revision: number) => {
        await accounting.preRender({ ...f, revision })
        return accounting.project({ ...f, revision, assistantMessageID: id("next"), attempt: 0,
            request: request([t.a, t.b, t.r]), sources: t.sources })
    }
    await step(born.revision)
    assert.ok(calls.some((call) => call.ids?.includes(id("body"))))
    calls.length = 0
    await step(born.revision)
    const stateOnly = await context.commit(SESSION, { base: born.revision, author: { kind: "preparation" }, records: [] })
    assert.ok(stateOnly.ok); observeStateOnlyAccountingCommit(t.slot, born.revision, stateOnly)
    await step(stateOnly.revision)
    const counter = accounting.getFrame(SESSION)!.counter
    const batch = { base: stateOnly.revision, author: { kind: "operator" as const }, records: [],
        delta: { counter: counter.kind, total: 0, pre: 0, post: 0 } }
    const unrelated = await context.commit(SESSION, batch)
    assert.ok(unrelated.ok); accounting.observeCommit(SESSION, batch, unrelated, 2)
    await step(unrelated.revision)
    assert.deepEqual(calls, [{ ids: [id("reading")] }, { ids: [id("reading")] }, { ids: [id("reading")] }])
})

for (const oldCounter of [false, true]) test(`T-077 priced restoration after a background basis supersession debits once (${oldCounter ? "counter repair" : "same counter"})`, async () => {
    const full = { text: "large input ".repeat(1_000) }, ph = { text: "PH" }, t = await setup({}, "body", full)
    const head = (name: string) => ({ id: name, kind: "replace" as const, field: "tool.input" as const,
        target: { messageID: id("body"), callID: "call_body" }, value: ph, meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } })
    const first = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [head("ap-first")] })
    assert.ok(first.ok)
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: first.revision, boundary: t.f.model, request: request([t.a, t.b]) })
    t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: usage() })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("reading"))!
    const second = await t.fake.domain.commit(SESSION, { base: first.revision, author: { kind: "preparation" },
        records: [head("ap-basis")], supersede: [{ by: "ap-basis", ids: ["ap-first"] }] })
    assert.ok(second.ok)
    const f = { ...t.f, revision: second.revision, reading }
    ;(t.a.content[0] as any).input = ph
    await t.accounting.preRender(f); await t.project([t.a, t.b, t.r], t.sources, f)
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const counter = t.accounting.getFrame(SESSION)!.counter
    let after!: ApplicationCountingObservation
    const valued = await t.accounting.valueApplication({ basis: current.basis,
        finished: { graph: t.slot.policy!.outputAuthority, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        beforeInputs: [head("ap-basis")], afterInputs: [], counter, effects }, (view) => { after = view })
    const growth = counter.count(JSON.stringify(full)) - counter.count(JSON.stringify(ph))
    const delta = decodeAccountingDelta(valued.delta, counter.kind)!
    assert.equal(delta.pre, -growth)
    assert.equal(delta.restoration!.after, 0)
    assert.equal(after.restoration(after.view.messages), 0)
    const changed = structuredClone(after.view.messages)
    const part = changed.find((message) => message.info.id === id("body"))!.parts.find((part) => part.type === "tool")! as any
    part.state.input = { text: full.text + "extra" }
    assert.equal(after.restoration(changed), counter.count(JSON.stringify(part.state.input)) - counter.count(JSON.stringify(full)))
    const batch = { base: second.revision, author: { kind: "operator" as const }, records: [],
        retire: ["ap-first", "ap-basis"], delta: oldCounter ? { ...delta, counter: "retired-counter", currencies: [] } : valued.delta }
    const accepted = await t.fake.domain.commit(SESSION, batch)
    assert.ok(accepted.ok); t.accounting.observeCommit(SESSION, batch, accepted, reading.seq)
    ;(t.a.content[0] as any).input = full
    const reads: string[][] = []
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        reads.push(args[1] ? [...args[1]] : ["<all>"]); return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    const project = async (revision: number) => {
        await accounting.preRender({ ...f, revision })
        return accounting.project({ ...f, revision, assistantMessageID: id("next"), attempt: 0,
            request: request([t.a, t.b, t.r]), sources: t.sources })
    }
    assert.equal((await project(accepted.revision)).figure, 10_000 + growth)
    assert.equal(reads.some((ids) => ids.includes("<all>")), oldCounter)
    reads.length = 0
    const unrelated = await t.fake.domain.commit(SESSION, { base: accepted.revision, author: { kind: "preparation" }, records: [] })
    assert.ok(unrelated.ok)
    assert.equal((await project(unrelated.revision)).figure, 10_000 + growth)
    assert.deepEqual(reads, [[id("reading")]], "an unrelated revision preserves same-source numeric prices, not a raw/head cache")
})

/** T-077's session after its operator batch: an accepted post-reading delta, in a retired counter when `oldCounter`
 * (so the next projection repairs its prices through a policy read), else in the current one. */
async function acceptedAppliedCallBatch(oldCounter: boolean) {
    const full = { text: "large input ".repeat(1_000) }, ph = { text: "PH" }, t = await setup({}, "body", full)
    const head = (name: string) => ({ id: name, kind: "replace" as const, field: "tool.input" as const,
        target: { messageID: id("body"), callID: "call_body" }, value: ph, meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } })
    const first = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [head("ap-first")] })
    assert.ok(first.ok)
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: first.revision, boundary: t.f.model, request: request([t.a, t.b]) })
    t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: usage() })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("reading"))!
    const second = await t.fake.domain.commit(SESSION, { base: first.revision, author: { kind: "preparation" },
        records: [head("ap-basis")], supersede: [{ by: "ap-basis", ids: ["ap-first"] }] })
    assert.ok(second.ok)
    const f = { ...t.f, revision: second.revision, reading }
    ;(t.a.content[0] as any).input = ph
    await t.accounting.preRender(f); await t.project([t.a, t.b, t.r], t.sources, f)
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const counter = t.accounting.getFrame(SESSION)!.counter
    const valued = await t.accounting.valueApplication({ basis: current.basis,
        finished: { graph: t.slot.policy!.outputAuthority, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        beforeInputs: [head("ap-basis")], afterInputs: [], counter, effects }, () => {})
    const delta = decodeAccountingDelta(valued.delta, counter.kind)!
    const batch = { base: second.revision, author: { kind: "operator" as const }, records: [],
        retire: ["ap-first", "ap-basis"], delta: oldCounter ? { ...delta, counter: "retired-counter", currencies: [] } : valued.delta }
    const accepted = await t.fake.domain.commit(SESSION, batch)
    assert.ok(accepted.ok); t.accounting.observeCommit(SESSION, batch, accepted, reading.seq)
    ;(t.a.content[0] as any).input = full
    return { t, f: { ...f, revision: accepted.revision } }
}

// fix4 review B1: a refusal for authority that moved while a read was in flight is ICM's own timing, typed at its
// source (policy-view, applied-call reader), so project counts the request whole instead of failing Core's owner.
test("fix4 B1: a counter repair whose preparation is replaced during its policy read is answered whole, publishing nothing over the newer one", async () => {
    const { t, f } = await acceptedAppliedCallBatch(true)
    let armed = false, release!: () => void, entered!: () => void, held = false
    const gate = new Promise<void>((resolve) => { release = resolve }), inside = new Promise<void>((resolve) => { entered = resolve })
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        if (armed && args[1] === undefined) { armed = false; held = true; entered(); await gate }
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(f)
    armed = true
    const input = { ...f, assistantMessageID: id("old"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    // Keep project's waiting share open, so only the supersession can decide this answer.
    markIcmHookStart(input, performance.now() + 60_000)
    const old = Promise.resolve(accounting.project(input))
    await Promise.race([inside, old.then(() => {}, () => {})])
    assert.ok(held, "premise: the projection repairs its counter through a full policy read")
    await accounting.preRender(f)
    release()
    const answer = await old
    assert.ok(answer.figure > 0, "the overtaken projection is counted whole, not thrown")
    assert.equal(accounting.getFrame(SESSION), undefined, "and publishes no frame over the newer preparation")
})

// fix4 review R2-B1: a repair's policy read can be overtaken after it captured its view: a newer context change that a
// second genuine policy read has seen. policy-view refuses it (CorePolicyReadOvertaken, still a pre-install refusal for
// actions); project counts the request whole instead of failing Core's owner.
test("fix4 R2-B1: a counter repair whose policy read a newer context change overtakes is answered whole, never thrown", async () => {
    const { t, f } = await acceptedAppliedCallBatch(true)
    let armed = false, release!: () => void, entered!: () => void, held = false
    const gate = new Promise<void>((resolve) => { release = resolve }), inside = new Promise<void>((resolve) => { entered = resolve })
    // The repair's policy read takes its view (the only view read naming a boundary, policy-view readOnce), then is
    // held: that captured view is what a newer context change overtakes.
    const context: ContextDomain = { ...t.fake.domain, view: async (...args) => {
        const view = await t.fake.domain.view(...args)
        if (armed && args[1]?.boundary !== undefined && args[1]?.bodies === true) { armed = false; held = true; entered(); await gate }
        return view
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(f)
    armed = true
    const input = { ...f, assistantMessageID: id("overtaken"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    markIcmHookStart(input, performance.now() + 60_000)
    const projecting = Promise.resolve(accounting.project(input))
    await Promise.race([inside, projecting.then(() => {}, () => {})])
    assert.ok(held, "premise: the repair's policy read is held after capturing its view")
    const newer = await t.fake.domain.commit(SESSION, { base: f.revision, author: { kind: "preparation" }, records: [] })
    assert.ok(newer.ok)
    await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    assert.ok((t.slot.latestViewRevision ?? -1) > f.revision, "premise: a second genuine policy read has seen the newer revision")
    release()
    const answer = await projecting
    assert.ok(answer.figure > 0, "the overtaken projection is counted whole, not thrown")
    assert.equal(accounting.getFrame(SESSION)?.queueQualified, false)
})

for (const at of ["metadata", "bodies"] as const) test(`fix4 B1: an own state-only commit that moves the applied-call view at its ${at} read during pricing is answered whole, never thrown`, async () => {
    const { t, f } = await acceptedAppliedCallBatch(false)
    let armed = false, moved: number | undefined
    const context: ContextDomain = { ...t.fake.domain, view: async (...args) => {
        if (armed && (at === "metadata" || args[1]?.bodies === true)) {
            armed = false
            const commit = await t.fake.domain.commit(SESSION, { base: f.revision, author: { kind: "preparation" }, records: [] })
            assert.ok(commit.ok); moved = commit.revision
        }
        return t.fake.domain.view(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(f)
    armed = true
    const input = { ...f, assistantMessageID: id("moved"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    markIcmHookStart(input, performance.now() + 60_000)
    const answer = await accounting.project(input)
    assert.ok(moved !== undefined && moved > f.revision, "premise: a commit moved the view during this projection's read")
    assert.ok(answer.figure > 0, "counted whole, not thrown")
    assert.equal(accounting.getFrame(SESSION)?.queueQualified, false, "a whole figure admits no queue")
})

test("F2 genuine E-priced AP restoration remains owed in an unpriced generic quote currency", async (ctx) => {
    const full = { text: "Preserve naïve café analysis 🧪 漢字 123456789\n".repeat(300) }, ph = { text: "PH" }
    const t = await setup({ model: { providerID: "anthropic", id: "claude-opus-5" } }, "body", full)
    t.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const head = (name: string) => ({ id: name, kind: "replace" as const, field: "tool.input" as const,
        target: { messageID: id("body"), callID: "call_body" }, value: ph, meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } })
    const first = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [head("quote-ap-first")] })
    assert.ok(first.ok)
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: first.revision, boundary: t.f.model, request: request([t.a, t.b]) })
    t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: usage() })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === id("reading"))!
    const second = await t.fake.domain.commit(SESSION, { base: first.revision, author: { kind: "preparation" },
        records: [head("quote-ap-basis")], supersede: [{ by: "quote-ap-basis", ids: ["quote-ap-first"] }] })
    assert.ok(second.ok)
    const f = { ...t.f, revision: second.revision, reading }
    ;(t.a.content[0] as any).input = ph
    await t.accounting.preRender(f); await t.project([t.a, t.b, t.r], t.sources, f)
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const real = activeOrdinaryCounter(t.slot.policy!), e = t.accounting.select(SESSION, { kind: "application", projected: t.slot.policy!, basis: current.basis }).counter
    const p = t.accounting.getFrame(SESSION)!.counter
    assert.notEqual(e.kind, LEGACY_BODY_COUNTER.profileId)
    assert.notEqual(e.kind, p.kind)
    assert.ok(overflowCounterForKind(p.kind), "the incumbent P is not a second qualified token-quote candidate")
    const before = current.basis.view.records.find((entry) => entry.id === "quote-ap-basis")!.record!
    const valued = await t.accounting.valueApplication({ basis: current.basis,
        finished: { graph: t.slot.policy!.outputAuthority, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        beforeInputs: [before], afterInputs: [], counter: e, effects })
    const batch = { base: second.revision, author: { kind: "operator" as const }, records: [],
        retire: ["quote-ap-first", "quote-ap-basis"], delta: valued.delta }
    const accepted = await t.fake.domain.commit(SESSION, batch)
    assert.ok(accepted.ok)
    assert.equal(accepted.normalized?.length ?? 0, 0, "this is an original non-stale valuation, not an inadmissible correction")
    t.accounting.observeCommit(SESSION, batch, accepted, 2)
    ;(t.a.content[0] as any).input = full
    const latest = { ...f, revision: accepted.revision }
    await t.accounting.preRender(latest); await t.project([t.a, t.b, t.r], t.sources, latest)
    const view = await t.fake.domain.view(SESSION, { presented: false, bodies: true })
    const timeline = await readAppliedCallAccounting(t.fake.domain, { sessionID: SESSION, revision: view.revision }, { afterRevision: reading.revision!, view })
    const transition = timeline.calls.find((call) => call.callID === "call_body")!.transitions.find((item) => item.revision === accepted.revision)!
    assert.equal(transition.before?.recordID, "quote-ap-basis"); assert.equal(transition.after, null)
    assert.ok(transition.before)
    const key = transitionKey(id("body"), "call_body", transition.before.recordID, null)
    const primary = pricedAccountingCommit(t.slot.accounting!, accepted.revision, e.kind)!
    assert.ok(primary.inputTransitions?.includes(key))
    assert.deepEqual(primary.body, { profileId: real.profileId, algorithmRevision: real.algorithmRevision, assetId: real.assetId })
    assert.equal(t.slot.accounting!.commits.get(accepted.revision)!.deltaStale, false)
    const registry = t.slot.policy!.ordinaryCounters
    // The existing operational fallback, not a renamed counter or a substituted amount.
    const failed = Object.freeze({ ...real, count() { throw new Error("injected profile failure") }, countBatch() { throw new Error("injected profile failure") } })
    t.slot.policy!.ordinaryCounters = { ...registry, resolveDescriptor: (descriptor) => descriptor.profileId === real.profileId ? failed : registry.resolveDescriptor(descriptor) }
    try {
        const quote = await t.accounting.tokenQuote(t.slot, 10_000)
        assert.ok(quote); assert.equal(quote.basis, "generic-token-estimate"); assert.equal(quote.counter.kind, "claude2")
        assert.equal(pricedAccountingCommit(t.slot.accounting!, accepted.revision, quote.counter.kind), null)
        const growth = quote.counter.count(JSON.stringify(full)) - quote.counter.count(JSON.stringify(ph))
        const ordinaryGrowth = e.count(JSON.stringify(full)) - e.count(JSON.stringify(ph))
        assert.ok(growth > 0); assert.notEqual(growth, ordinaryGrowth, "the two executable arithmetics really discriminate this input")
        assert.equal(quote.restoration(quote.view.messages), growth, "E's complete head proof cannot spend the unpriced quote currency")
        assert.equal(creditAfterReading(t.slot.accounting!, reading, quote.counter.kind).pre, 0)
        ctx.diagnostic(JSON.stringify({ e: e.kind, p: p.kind, quote: quote.counter.kind, revision: accepted.revision, key, ordinaryGrowth, growth }))
    } finally { t.slot.policy!.ordinaryCounters = registry }
})

test("T-FLOOR E!=P emits complete per-counter observations; withholding composes only in that counter, never in stats", async () => {
    const spare = "withhold me ".repeat(300)
    const t = await setup({ model: { providerID: "anthropic", id: "claude-opus-5" } }, "managed mass ".repeat(100), { path: "a" }, [
        { type: "tool", id: "call_spare", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: spare }] }, time: { created: 100, completed: 101 } },
    ])
    ;(t.a.content as any[]).push({ type: "tool-call", id: "call_spare", name: "read", input: {} })
    t.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    await t.accounting.preRender(t.f)
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call_spare", name: "read", result: { type: "text", value: spare } }])
    const sources = new Map(t.sources); sources.set(result, { row: id("body"), item: 1 })
    await t.project([t.a, t.b, result, t.r], sources)
    const frame = t.accounting.getFrame(SESSION)!, preliminary = await application(t, "small")
    const e = t.accounting.select(SESSION, { kind: "application", projected: t.slot.policy!, basis: preliminary.basis }).counter
    const p = frame.counter
    assert.notEqual(e.kind, p.kind)
    const quote = await t.accounting.tokenQuote(t.slot, 10_000)
    assert.ok(quote); assert.equal(quote.basis, "profile"); assert.equal(quote.counter.kind, e.kind)
    assert.equal(quote.counter.count(spare), e.count(spare))
    const registry = t.slot.policy!.ordinaryCounters, real = activeOrdinaryCounter(t.slot.policy!)
    // Operational failure injection, not a substituted numerical oracle or a mutated WASM artifact.
    const failed = Object.freeze({ ...real, count() { throw new Error("injected profile failure") }, countBatch() { throw new Error("injected profile failure") } })
    t.slot.policy!.ordinaryCounters = { ...registry, resolveDescriptor: (descriptor) => descriptor.profileId === real.profileId ? failed : registry.resolveDescriptor(descriptor) }
    try { const fallback = await t.accounting.tokenQuote(t.slot, 10_000)
        assert.ok(fallback); assert.equal(fallback.basis, "generic-token-estimate"); assert.equal(fallback.counter.kind, "claude2")
        assert.equal(fallback.counter.count(spare), overflowCounterForKind("claude2")!.count(spare))
    } finally { t.slot.policy!.ordinaryCounters = registry }
    const observations = new Map<string, ApplicationCountingObservation>(), initialStats = t.slot.ownerState.stats.manageTokenCounter
    const input = { ...preliminary, counter: e }
    const valued = await t.accounting.valueFloorApplication(input, (after) => { observations.set(after.delta.counter, after) })
    assert.deepEqual([...observations.keys()], [e.kind, p.kind])
    const primary = decodeAccountingDelta(valued.delta, e.kind)!, alternate = decodeAccountingDelta(valued.delta, p.kind)!
    assert.deepEqual(primary.management, { total: primary.raw!.total, epoch: valued.state.stats.counterEpoch ?? null })
    assert.equal(alternate.management, undefined, "P is not the management statistics basis")
    assert.notEqual(primary.total, alternate.total)
    assert.equal(decodeAccountingDelta(valued.delta)!.counter, e.kind)
    for (const counter of [e, p]) {
        const after = observations.get(counter.kind)!, t0 = decodeAccountingDelta(valued.delta, counter.kind)!
        assert.equal(after.restoration(after.view.messages), t0.restoration!.after)
        const final = structuredClone(after.view.messages)
        const part = final.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_spare")! as any
        assert.equal(part.state.output, spare)
        part.state.output = "NOTICE"
        const w = priceApplicationChange(t.slot.policy!, after.view.messages, final, counter,
            applicationPartition(after.view.messages, t.reading), after.restoration, 10_000 - t0.pre).delta
        const whole = priceApplicationChange(t.slot.policy!, frame.view.messages, final, counter,
            applicationPartition(frame.view.messages, t.reading), after.restoration, 10_000,
            { restorationBefore: t0.restoration!.before }).delta
        assert.equal(t0.total + w.total, whole.total)
        assert.equal(t0.pre + w.pre, whole.pre)
        assert.equal(t0.post + w.post, whole.post)
        assert.ok(w.total > 0)
        assert.ok(after.view.addresses.has(id("body") + "#1"))
    }
    assert.equal(valued.effects.credit, Math.max(0, primary.raw!.total))
    // N-5. The kernel's statistics are v1's install arithmetic with the kernel's credit k in place of the
    // caller's estimate e. v1's install credits e to the counter and folds it into the total, leaving the
    // counter 0 (V `lib/state/staged-queue.ts:1617,2686-2687`), so a caller's projected state carries e in
    // its total. Here e is deliberately short of k, so a counter correction cannot hide in max(0, k - e).
    const k = valued.effects.credit, estimate = Math.max(0, k - 37), source = input.finished.state.stats
    assert.ok(k > estimate)
    const folded = await t.accounting.valueFloorApplication({ ...input, effects: { ...input.effects, credit: estimate },
        finished: { ...input.finished, state: { ...input.finished.state, stats: { ...source, manageTokenCounter: 0,
            totalManageTokens: source.totalManageTokens + source.manageTokenCounter + estimate } } } })
    assert.equal(folded.effects.credit, k, "the same application earns the same kernel credit")
    assert.deepEqual({ counter: folded.state.stats.manageTokenCounter, total: folded.state.stats.totalManageTokens },
        { counter: 0, total: source.totalManageTokens + initialStats + k }, "v1's folded form, with the kernel's credit")
    // A later P failure cannot publish the already-computed primary E observation.
    let emitted = 0
    ;(frame as any).counter = { ...p, countBatch: () => { throw new Error("P unavailable") } }
    try { await assert.rejects(t.accounting.valueFloorApplication(input, () => { emitted++ })) }
    finally { (frame as any).counter = p }
    assert.equal(emitted, 0)
})

test("T-ACC ordinary synthetic reads are bounded; native task correlation is a lazy floor read", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const t = await setup(), child = "ses_lazy_child", callbackID = id("lazy_callback")
        const input = { description: "work" }, receipt = "started"
        t.fake.drive.append(native(t.fake.drive.snapshot().clock + 1, "lazy_launch", [{ type: "tool", id: "call_lazy", name: "subagent", time: { created: 300, completed: 301 },
            state: { status: "completed", input, content: [{ type: "text", text: receipt }], metadata: { status: "running", sessionID: child, notificationID: callbackID } } }]))
        const text = `<subagent sessionID="${child}" state="completed" description="work">\n${"result ".repeat(500)}\n</subagent>`
        t.fake.drive.append({ seq: t.fake.drive.snapshot().clock + 1, message: decodeRow({ id: callbackID, type: "synthetic", text, description: "work",
            metadata: { source: "subagent", childID: child, state: "completed" }, time: { created: 400 } }) })
        const launch = canonical("assistant", id("lazy_launch"), [{ type: "tool-call", id: "call_lazy", name: "subagent", input }])
        const done = canonical("tool", undefined, [{ type: "tool-result", id: "call_lazy", name: "subagent", result: { type: "text", value: receipt } }])
        const callback = canonical("user", callbackID, [{ type: "text", text }])
        const oldShell = canonical("user", "old-shell", [{ type: "text", text: "The following shell command was executed by the user:\nold history" }])
        const sources = new Map(t.sources); sources.set(launch, { row: id("lazy_launch") }); sources.set(done, { row: id("lazy_launch"), item: 0 }); sources.set(callback, { row: callbackID })
        const reads: string[][] = []
        const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
            reads.push([...(args[1] ?? [])]); return t.fake.domain.bodies(...args)
        } }
        const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
        await accounting.preRender(t.f); reads.length = 0
        await accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0,
            request: request([oldShell, t.a, t.b, t.r, launch, done, callback]), sources })
        assert.deepEqual(reads, [])
        const classified = await accounting.getFrame(SESSION)!.classify()
        assert.equal(classified.get(callbackID)?.kind, "classified")
        assert.equal((classified.get(callbackID) as any).witness.parentSessionId, SESSION)
        assert.deepEqual(reads, [[]], "floor-only correlation includes omitted launches and already-consumed callbacks; ordinary projection did no history read")
        const frame = accounting.getFrame(SESSION)!, candidates = () => collectCandidates(t.slot.policy!, t.config, frame.view.messages,
            new Set(), frame.resolveActive, () => classified, frame.counter)
        assert.equal(candidates().find((candidate) => candidate.kind === "async-region")?.tier, "storage-only")
        for (const name of ["task", "subagent"]) {
            t.config.contextAwareness.overflowProtection.excludedTools = [name]
            assert.equal(candidates().some((candidate) => candidate.kind === "async-region"), false)
        }
    } finally { restore() }
})

test("T-ACC semantic recovery separates stored tools, configured aliases and v2 confusables", async () => {
    for (const [binding, stored, configured, tier] of [
        [V1_HOST_BINDING, "task", "task", "storage-only"], [V2_HOST_BINDING, "subagent", "task", "storage-only"],
        [V2_HOST_BINDING, "task", "task", "caution"], [V1_HOST_BINDING, "bash", "bash", "rerun-safe"],
        [V2_HOST_BINDING, "shell", "bash", "rerun-safe"], [V2_HOST_BINDING, "bash", "bash", "caution"],
        [V2_HOST_BINDING, "patch", "apply_patch", "storage-only"],
    ] as const) {
        const restore = setHostToolBinding(binding)
        try {
            const t = await setup({}, "recoverable output ".repeat(400), {}, [], stored)
            t.config.contextAwareness.overflowProtection.reRunSafeTools = [configured]
            await t.project([t.a, t.b, t.r])
            const frame = t.accounting.getFrame(SESSION)!, candidates = () => collectCandidates(t.slot.policy!, t.config,
                frame.view.messages, new Set(), frame.resolveActive, () => new Map(), frame.counter)
            assert.equal(candidates().find((candidate) => candidate.kind === "tool-output")?.tier, tier, `${binding.host} stored ${stored}`)
            t.config.contextAwareness.overflowProtection.excludedTools = [configured]
            assert.equal(candidates().some((candidate) => candidate.kind === "tool-output"), tier === "caution")
        } finally { restore() }
    }
})

test("T-ACC P=E HOLD uses the real full-context v1 count; retries cannot consume growth twice", async () => {
    const t = await setup({ model: { providerID: "anthropic", id: "claude-opus-5" } })
    await t.project([t.a, t.b, t.r])
    armPostManagementBaseline(t.slot.policy!, t.accounting.getFrame(SESSION)!.view.messages, 4_000, 0)
    const f: PreRenderFacts = { ...t.f, model: { providerID: "openai", id: "gpt-5.6" } as PreRenderFacts["model"], apiModelID: "gpt-5.6" }
    await t.accounting.preRender(f)
    const reference = cloneStateForValuation(t.slot.policy!), selected = await readAccountingReading(t.fake.domain, SESSION, f.reading)
    const tail = canonical("user", id("hold_tail"), [{ type: "text", text: "new held growth" }])
    const actual = await t.project([t.a, t.b, t.r, tail], t.sources, f)
    const frame = t.accounting.getFrame(SESSION)!, messages = structuredClone(frame.view.messages)
    messages.at(-1)!.info.time.created = 300
    const anchor = messages.find((message) => message.info.id === id("reading"))!
    updateContextUsage(reference, t.config, logger, messages, new Set(), false, {
        selected: { ...selected!, message: anchor }, deferPhasePolicy: true,
        journalReconciliation: () => ({ changes: [], postReadingOutputGrowth: 0, postReadingRegionGrowth: 0, compressionUndoGrowth: 0, restoredOutputGrowth: 0 }),
    })
    assert.equal(t.slot.policy!.overflowBoundEffects.transaction!.currency.identity, activeOrdinaryCounter(t.slot.policy!).profileId)
    const expected = projectOverflow(reference, t.config, messages, new Set(), frame.counter,
        { actualPresentation: true, offCharge: 0, anchorIndex: frame.view.anchorIndex })!
    assert.equal(actual.figure, expected.projected)
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, reference.contextAwareness.lastTokenCount)
    assert.ok(reference.contextAwareness.lastTokenCount! > 4_000 && reference.contextAwareness.lastTokenCount! < 10_000)
    const progress = t.slot.policy!.accumulationCounter
    await t.accounting.preRender(f)
    assert.equal((await t.project([t.a, t.b, t.r, tail], t.sources, f)).figure, actual.figure)
    assert.equal(t.slot.policy!.accumulationCounter, progress)
})

test("T-C9 zero -> grow -> accepted removal -> grow -> restart saves v1's effective TOKEN anchor atomically", async () => {
    const t = await setup({}, "remove me ".repeat(700)), policy = t.slot.policy!
    const initial = await t.fake.domain.view(SESSION, { presented: false, boundary: "latest" })
    const state = (await loadIcmV2State(t.fake.domain, SESSION, initial)).state
    state.accumulationAnchor = accumulationAnchorFor(policy, policy.contextAwareness.lastTokenCount)
    const zero = await commitIcmV2StateRebased(t.fake.domain, SESSION, { base: initial.revision,
        author: { kind: "preparation" }, state, rebase: ({ state: fresh }) => ({ ...fresh, accumulationAnchor: state.accumulationAnchor }) })
    assert.equal(zero.status, "committed"); if (zero.status !== "committed") return
    t.slot.ownerState = zero.state; observeStateOnlyAccountingCommit(t.slot, initial.revision, { ok: true, revision: zero.revision })
    const advance = async (name: string, count: number, revision: number, shown: Message[], sources: Sources) => {
        const seq = t.fake.drive.snapshot().clock + 1 // later commits name this row as their author
        t.fake.drive.append(native(seq, name, [{ type: "text", text: name }]))
        await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0,
            revision, boundary: t.f.model, request: request(shown) })
        t.fake.drive.reading({ assistantMessageID: id(name), tokens: usage(count - 1) })
        const reading = (await t.fake.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id(name))!
        const answer = canonical("assistant", id(name), [{ type: "text", text: name }])
        const map = new Map(sources); map.set(answer, { row: id(name) })
        const f = { ...t.f, revision, reading }
        await t.accounting.preRender(f); await t.project([...shown, answer], map, f)
        return { f, answer, sources: map, shown: [...shown, answer], seq }
    }
    const grown = await advance("growth_one", 13_000, zero.revision, [t.a, t.b, t.r], t.sources)
    assert.equal(policy.accumulationCounter, 3_000)
    const preliminary = await application(t, "small"), counter = t.accounting.select(SESSION,
        { kind: "application", projected: policy, basis: preliminary.basis }).counter
    let after!: ApplicationCountingObservation
    const input = { ...preliminary, counter }, valued = await t.accounting.valueApplication(input, (view) => { after = view })
    const adjustment = valued.effects.removalGuard!, before = policy.contextAwareness.lastTokenCount!
    assert.ok(adjustment.count < before)
    const v1 = cloneStateForValuation(policy)
    armPostManagementBaseline(v1, after.view.messages, adjustment.count, 0, adjustment)
    assert.equal(v1.accumulationCounter, 3_000)
    assert.equal(valued.state.accumulationAnchor, effectiveAccumulationAnchor(v1))
    let batch!: Parameters<ContextDomain["commit"]>[1], writes = 0
    const core: ContextDomain = { ...t.fake.domain, commit: async (session, input) => { batch = input; writes++; return t.fake.domain.commit(session, input) } }
    const committed = await commitFinishedGraph(core, SESSION, t.slot, input.basis,
        { ...input.finished, state: valued.state, delta: valued.delta }, { kind: "operator" },
        { revalue: (view, revision) => t.accounting.revalue(SESSION, view, revision) })
    assert.ok(committed.result.ok); if (!committed.result.ok) return
    assert.equal(writes, 1, "the application's K8 is atomic; no companion/no-op state write")
    assert.equal(decodeIcmV2State(batch.state).accumulationAnchor, effectiveAccumulationAnchor(v1))
    t.accounting.observeCommit(SESSION, batch, committed.result, grown.seq) // the operator commit is authored by growth_one
    t.accounting.applied(SESSION, undefined, committed.result.revision)
    armPostManagementBaseline(policy, after.view.messages, adjustment.count, 0, adjustment)
    assert.equal(policy.accumulationCounter, v1.accumulationCounter)
    ;(t.b.content[0] as any).result.value = "small"
    const final = await advance("growth_two", adjustment.count + 2_000, committed.result.revision, grown.shown, grown.sources)
    assert.equal(policy.accumulationCounter, 5_000)
    const raw = await t.fake.domain.view(SESSION, { presented: false, boundary: "latest" })
    const loaded = await loadIcmV2State(t.fake.domain, SESSION, raw)
    const cold = createIcmV2SessionState() as RecordsSession
    cold.ownerState = loaded.state; cold.policy = restorePolicyHistory(loaded.state, SESSION)
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => cold, config: t.config, logger })
    await accounting.preRender(final.f)
    await accounting.project({ ...final.f, assistantMessageID: id("restart"), attempt: 0, request: request(final.shown), sources: final.sources })
    assert.equal(cold.policy.accumulationCounter, policy.accumulationCounter)
    assert.equal(cold.policy.accumulationCounter, 5_000)
    assert.ok(loaded.state.accumulationAnchor! < 10_000)
})

for (const model of [{ providerID: "anthropic", id: "claude-opus-5" }, { providerID: "openai", id: "gpt-5.6" }]) {
    test(`R76 ${model.providerID}: copied high-clock readings stay unbound through two forks; own reading credits a real application`, async () => {
        const body = "measured source ".repeat(100), t = await setup({ model }, body)
        t.fake.drive.append(native(50, "fork_clock_hole"))
        await t.fake.drive.revert(50)
        const parentView = await t.fake.domain.view(SESSION, { presented: false })
        await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
            revision: parentView.revision, boundary: model as PreRenderFacts["model"], request: request([t.a, t.b]) })
        t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: usage() })
        const fork = async (parent: typeof t.fake, name: string) => {
            const sessionID = `ses_${name}_${model.providerID}` as typeof SESSION
            const snapshot = parent.drive.fork({ sessionID, eventID: `evt_${name}`, through: t.reading.seq }).snapshot
            const core = createFake([], { sessionID, snapshot })
            const view = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
            const rawReading = (await core.domain.readings(sessionID, {})).find((reading) => reading.seq === t.reading.seq)!
            assert.ok(rawReading.revision! > Math.max(0, ...view.commits.map((commit) => commit.revision)))
            const slot = createIcmV2SessionState() as RecordsSession
            slot.ownerState = (await loadIcmV2State(core.domain, sessionID, view)).state
            slot.policy = restorePolicyHistory(slot.ownerState, sessionID)
            const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config: t.config, logger })
            const bodyID = view.rows.find((row) => row.seq === 1)!.id, readingID = rawReading.assistantMessageID
            const call = canonical("assistant", bodyID, [{ type: "tool-call", id: "call_body", name: "read", input: { path: "a" } }])
            const result = canonical("tool", undefined, [{ type: "tool-result", id: "call_body", name: "read", result: { type: "text", value: body } }])
            const answer = canonical("assistant", readingID, [{ type: "text", text: "answer" }])
            const sources: Sources = new Map([[call, { row: bodyID, item: 0 }], [result, { row: bodyID, item: 0 }], [answer, { row: readingID }]])
            const f: PreRenderFacts = { ...t.f, sessionID, revision: view.revision, reading: rawReading, model: model as PreRenderFacts["model"] }
            await accounting.preRender(f)
            await accounting.project({ ...f, assistantMessageID: id("next"), attempt: 0, request: request([call, result, answer]), sources })
            assert.equal(accounting.getFrame(sessionID)!.reading!.revision, undefined)
            assert.equal(admitIcmV2Reading(view, rawReading)!.revision, undefined)
            return { core, accounting, slot, f, sources, shown: [call, result, answer], sessionID }
        }
        const child = await fork(t.fake, "origin_child"), grand = await fork(child.core, "origin_grandchild")
        const ownSeq = grand.core.drive.snapshot().clock + 1
        grand.core.drive.append(native(ownSeq, "own_reading", [{ type: "text", text: "own answer" }], { model }))
        await grand.core.drive.prepared({ sessionID: grand.sessionID, assistantMessageID: id("own_reading"), attempt: 0,
            revision: grand.f.revision, boundary: grand.f.model, request: request(grand.shown) })
        grand.core.drive.reading({ assistantMessageID: id("own_reading"), tokens: usage() })
        const reading = (await grand.core.domain.readings(grand.sessionID, {})).find((reading) => reading.seq === ownSeq)!
        const answer = canonical("assistant", id("own_reading"), [{ type: "text", text: "own answer" }])
        const sources = new Map(grand.sources); sources.set(answer, { row: id("own_reading") })
        const f = { ...grand.f, reading }
        await grand.accounting.preRender(f)
        await grand.accounting.project({ ...f, assistantMessageID: id("next"), attempt: 0, request: request([...grand.shown, answer]), sources })
        const frame = grand.accounting.getFrame(grand.sessionID)!
        assert.equal(frame.reading!.revision, grand.f.revision)
        const current = await readPolicyView(grand.core.domain, grand.sessionID, grand.slot, t.config, logger)
        const graph = structuredClone(grand.slot.policy!.outputAuthority)
        graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
            representation: { kind: "extract-distill", text: "x" }, commit: { kind: "legacy-unanchored" } }] }
        const input: RecordApplicationValuation = { basis: current.basis, finished: { graph,
            regions: grand.slot.policy!.manage.regionRevisions, state: grand.slot.ownerState }, effects, counter: frame.counter,
            beforeInputs: [], afterInputs: [] }
        const valued = await grand.accounting.valueApplication(input)
        const committed = await commitFinishedGraph(grand.core.domain, grand.sessionID, grand.slot, input.basis,
            { ...input.finished, state: valued.state, delta: valued.delta }, { kind: "operator" },
            { revalue: (view, revision) => grand.accounting.revalue(grand.sessionID, view, revision) })
        assert.ok(committed.result.ok); if (!committed.result.ok) return
        const fresh = await grand.core.domain.view(grand.sessionID, { presented: false, bodies: true, boundary: grand.f.model })
        await grand.accounting.reconcile(grand.sessionID, fresh, reading)
        assert.ok(creditAfterReading(grand.slot.accounting!, reading, frame.counter.kind).pre > 0)
    })
}
