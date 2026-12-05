import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { stageOperation } from "../lib/state/staged-queue"
import { authoredAt, readRecordHistory } from "../lib/host/v2/records/read"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { createIcmV2Floor, floorNeed, floorPricingHitsForTests, floorPricingStatsForTests, plantFloorCountForTests, setFloorLocalPricingForTests } from "../lib/host/v2/floor"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import type { OwnerHooks, Reading, ContextDomain, PreRenderFacts } from "../lib/host/v2/owner-contract"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { decodeAccountingDelta, creditAfterReading, readingCount, accountingPriceIndex, refreshAccountingFacts, type AccountingSlot, type AccountingDelta } from "../lib/host/v2/accounting-facts"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { buildOverflowDirectiveText, buildOverflowReplacementNotice, presentedPartContribution, projectOverflow } from "../lib/messages/overflow-protection"
import { REMOVAL_GUARD_QUALIFIER, guardRemovalApplication } from "../lib/accounting/removal-guard"
import { overflowCounterForKind, type OverflowTokenCounter } from "../lib/token-utils"
import { prepareStagedQueue, prepareDegradedCommitCandidate, valueQueueApplication, installStagedQueue } from "../lib/state/staged-queue"
import { bindPreparedQueue, toolCallBoundaryFromKey } from "../lib/state/bind"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { createExecuteTool, projectPostInstallState } from "../lib/tools/execute"
import { createCompressTool, measureMessageTokensFor } from "../lib/tools/compress"
import { addCompressedBlockHeader, formatCompressedBlockFooter } from "../lib/tools/compress-utils"
import { createDistillTool } from "../lib/tools/distill"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility"
import { commitFinishedGraph } from "../lib/host/v2/records/compile"
import { armPostManagementBaseline, estimatePostAnchorGrowth } from "../lib/state/post-management-baseline"
import { effectiveAccumulationAnchor } from "../lib/state/persistence"
import { loadIcmV2State, pendingIcmV2Normalizations } from "../lib/host/v2/loaded-state"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { commitIcmV2State, commitIcmV2StateRebased, settleIcmV2Normalization, beginIcmApplication } from "../lib/host/v2/state-commit"
import { commitLabelTemplate, icmLabelTemplate } from "../lib/host/v2/labels"
import { observeStateOnlyAccountingCommit } from "../lib/host/v2/accounting-facts"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover"
import { applicationPrice, applicationPartition, priceApplicationChange, renderApplicationViews } from "../lib/host/v2/application-accounting"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation"
import { recordsToolBridge, type RecordApplicationValued } from "../lib/host/v2/records/tool-bridge"
import { ownApplicationDecline, type OwnApplicationTransition } from "../lib/host/v2/cold-selection"
import type { ManageToolContext } from "../lib/tools/types"
import type { SessionState } from "../lib/state/types"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture"
import { evaluateExitCondition } from "../lib/state/phase-transitions"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import type { ApplicationCountingObservation } from "../lib/host/v2/accounting-contract"
import { harness as servicesHarness } from "./host-v2-services-fixture"
import type { CoreRecord } from "../lib/host/v2/records/types"
import { loadA3HostConversion } from "./host-v2-a3-phaseb-host"
import { formatTokenCount } from "../lib/ui/utils"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"
import { priceAppliedInputs, restorationPricer, transitionKey } from "../lib/host/v2/restoration-pricing"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { createWithholdingRecovery, plantPublicationFenceForTests } from "../lib/host/v2/withholding-recovery"
import { createS14Fixture } from "./instruments/icm3-s14-fixture"
import { createS14Log, primeRowIndex } from "./instruments/icm3-s14-log"
import { createRowIndex, IcmV2UnloadedBody, plantLateReadForTests } from "../lib/host/v2/row-index"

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

async function setup(options: { body?: string; spare?: string; extra?: unknown[]; now?: () => number; accountingNow?: () => number; noReading?: boolean; noNext?: boolean;
    rows?: Parameters<typeof createFake>[0]; produceReadingAfterEnrollment?: true;
    model?: ReturnType<typeof facts>["model"]; actualLabels?: boolean
    /** CP-ctx-099: the floor's accepted-queue callback. */
    queueApplied?: Parameters<typeof createIcmV2Floor>[0]["queueApplied"] } = {}) {
    const logs: { message: string; data: any }[] = [], logger: any = { info(message: string, data: any) { logs.push({ message, data }) },
        debug(message: string, data: any) { logs.push({ message, data }) }, warn() {}, error() {} }
    const body = options.body ?? "source material ".repeat(500), spare = options.spare ?? "recoverable spare ".repeat(700)
    const input = { targets: [{ id: "old", distillation: "large staging text ".repeat(400) }] }
    const createdReading = options.produceReadingAfterEnrollment ? options.rows?.find((row) => row.message.id === id("reading")) : undefined
    const core = createFake(options.rows?.filter((row) => !createdReading || row !== createdReading) ?? [raw(1, "body", [tool("call_body", body)]), raw(2, "spare", [tool("call_spare", spare), ...options.extra ?? []]),
        raw(3, "stage", [tool("call_stage", "queued", "extract-distill", { state: { status: "completed", input, content: [{ type: "text", text: "queued" }] } })])],
        { sessionID: SESSION, budgets: { floor: 2000, preRender: 2000, prepared: 2000 } })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(facts())
    if (!options.rows || createdReading) {
        const loaded = await core.domain.view(SESSION, { presented: false })
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
            revision: loaded.revision, boundary: createdReading && options.model || facts().model, request: request([]) })
        core.drive.append(createdReading ? { seq: core.drive.snapshot().clock + 1, message: createdReading.message } :
            raw(core.drive.snapshot().clock + 1, "reading", [{ type: "text", text: "answer" }], { tokens: usage() }))
        core.drive.reading({ assistantMessageID: id("reading"), tokens: createdReading ? (createdReading.message as any).tokens : usage() })
        // Native preparation precedes creation of its assistant response row.
        // Callers that explicitly need a pre-created, unfinished row can opt in.
        if (options.noNext === false) core.drive.append(raw(core.drive.snapshot().clock + 1, "next", [], { time: { created: 500 } }))
    }
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    if (options.rows || options.model) slot.policy.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const c = config(), revision = (await core.domain.view(SESSION, { presented: false })).revision
    const reading: Reading | undefined = options.noReading ? undefined :
        (await core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("reading"))
    let f = { ...facts(revision), reading, capacity: { ...facts().capacity, context: 1_000_000, input: 1_000_000, ceiling: 900_000, auto: false } }
    if (options.model) f = { ...f, model: options.model, apiModelID: options.model.id }
    const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config: c, logger, now: options.accountingNow })
    let reads = 0
    const context: ContextDomain = { ...core.domain, view: async (...args) => { reads++; return core.domain.view(...args) } }
    const floor = createIcmV2Floor({ ...accounting, context, getSlot: () => slot, config: c, logger, now: options.now, queueApplied: options.queueApplied })
    const hooks: OwnerHooks = { ...FOUNDATION_OWNER.hooks, project: accounting.project, floor: floor.floor,
        preRender: async (input) => { await floor.preRender(input); await accounting.preRender(input) },
        prepared: async (input) => { await floor.prepared(input); await accounting.prepared(input) } }
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks })
    const shown = async (): Promise<{ request: LLMRequest; sources: Parameters<OwnerHooks["project"]>[0]["sources"] }> => {
        if (options.actualLabels) {
            const presented = core.drive.present({}, f.model), host = loadA3HostConversion()
            const converted = host.convert(presented.rows.map((row) => row.message), core.drive.snapshot().rows.map((row) => row.message), presented.labels, f.model)
            const final = host.finish(converted.messages, presented.labels, converted.sources)
            return { request: request(final.messages), sources: final.sources }
        }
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
    if (options.actualLabels) {
        const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
        slot.ownerState = (await loadIcmV2State(core.domain, SESSION, view)).state
        assert.ok((await commitLabelTemplate(core.domain, SESSION, view, icmLabelTemplate(c), slot))?.ok)
    }
    await project()
    const stage = async (replacement = "short", callID = "call_body", keyless = false) => {
        slot.policy!.contextAwareness.managementPhaseActive = true
        const current = await readPolicyView(core.domain, SESSION, slot, c, logger), counter = activeOrdinaryCounter(slot.policy!)
        const original = callID === "call_body" ? body : spare
        const op = stageOperation(slot.policy!, { tool: "extract-distill", callID, replacementText: replacement,
            originalTokens: counter.count(original), replacementTokens: counter.count(replacement), plannedDelta: counter.count(original) - counter.count(replacement),
            origins: new Map(), authoredKey: keyless ? undefined : authoredAt(current.basis.mapped, 3, "call_stage") }).operation
        slot.queueBasis = current.basis
        return op
    }
    const inputFor = async (mode: "prepare" | "late" = "late", projected = 10000, counts?: { input: number; limit: number; unit: "tokens" }): Promise<FloorInput> => ({
        sessionID: SESSION, revision: (await core.domain.view(SESSION, { presented: false })).revision, projected, tailSeq: reading?.seq ?? 4,
        ...(mode === "late" ? { mode, target: projected, rejected: { message: "raw overflow" }, counts } : { mode }),
    })
    const settle = async (outcome: Awaited<ReturnType<typeof core.drive.floor>>, name = "next", attempt = 0) => {
        const sent = await project(name, attempt)
        const prepared = await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt, revision: f.revision,
            boundary: f.model, request: sent.request, floor: outcome.floor })
        return { ...sent, prepared }
    }
    return { core, context, slot, c, accounting, floor, hooks, project, shown, stage, inputFor, settle, logs, f: () => f, reads: () => reads }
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
    const generation = t.slot.policy!.queueApplicationGeneration
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
    assert.equal(t.slot.policy!.stagedOps[0], op)
    const sent = await t.project()
    const facts = t.floor.facts(SESSION)!
    assert.ok(facts.recordIDs.length >= 2)
    assert.equal(t.slot.policy!.stagedOps.length, 0, "own-ID proof adopts the accepted objects before context composition")
    // CP-ctx-047 4.3 (ported from cp047-restart-signal's v1 overflow case): an autonomous
    // tier-zero application restarts a retained enumerate scope, so adoption advances the
    // application signal exactly once. Its conjugate is "T0 refusal falls back ..." below.
    assert.equal(t.slot.policy!.queueApplicationGeneration, generation + 1)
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

// Ported from cp065-accounting's v1 overflow case "overflow applies the guard ... and discloses it
// only for this event": an actual tier-zero removal larger than its reading basis withholds its
// credit, and the overflow directive discloses that for this event only. The coherent twin is the
// confusable control: same queue shape, a body the reading can contain, no qualifier.
for (const impossible of [true, false]) test(`removal guard: ${impossible ? "an impossible" : "CONTROL: a coherent"} tier-zero removal ${impossible ? "withholds credit and the directive discloses it once" : "carries no qualifier"}`, async () => {
    const t = await setup(impossible ? { body: "source material ".repeat(8000) } : {}), live = t.slot.policy!
    await t.stage()
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
    await t.project() // own-ID proof publishes the accepted offer into live policy
    assert.equal(live.stagedOps.length, 0)
    assert.equal(live.overflowQueueAppliedThisStep?.opCount, 1)
    assert.equal(live.overflowQueueAppliedThisStep!.guardedRemoval, impossible)
    assert.equal(buildOverflowDirectiveText(live, t.c).includes(REMOVAL_GUARD_QUALIFIER), impossible)
    live.overflowQueueAppliedThisStep = undefined
    assert.equal(buildOverflowDirectiveText(live, t.c).includes(REMOVAL_GUARD_QUALIFIER), false)
})

for (const withWithholding of [false, true]) test(`R47 autonomous accepted queue is not successful agent use (${withWithholding ? "with WH" : "queue only"})`, async () => {
    const t = await setup(withWithholding ? {} : { spare: "" }), op = await t.stage(), live = t.slot.policy!
    // Per-step tool detection/history is a C5 consumer precondition. The queue,
    // valuation, Core acceptance and publication below are actual implementations.
    live.lastStepHadManagementTool = true; live.lastManagementSucceeded = true
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
    const stored = await t.core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal(stored.records.some((entry) => (entry.meta as any)?.kind === "withholding"), withWithholding)
    assert.equal(live.lastManagementSucceeded, true, "planning and Core acceptance do not publish into live policy")
    await t.project()
    assert.ok(t.floor.facts(SESSION)!.revisions.length)
    assert.equal(live.stagedOps.includes(op), false, "own-ID/author/delta proof consumes the accepted operation before notice composition")
    assert.equal(live.lastManagementSucceeded, false, "autonomous publication must not invent successful agent tool use")
    assert.equal(live.lastStepHadManagementTool, true, "the publisher does not rewrite per-step detection")
    const input = { thresholdPct: 1, managementPhaseThreshold: 85, turnBoundaryExit: false,
        turnBoundaryGeneration: null, turnBoundaryVoluntary: false, managementActivityGeneration: 0,
        lastStepHadManagementTool: true, lastManagementSucceeded: live.lastManagementSucceeded,
        stepsSinceManagement: 5, sunsetTurns: 6, cliManagementOccurred: false, executeCompleted: false, stagedOpsEmpty: false }
    assert.equal(evaluateExitCondition(input).newStepsSinceManagement, 5)
    assert.equal(evaluateExitCondition({ ...input, lastManagementSucceeded: true }).newStepsSinceManagement, 0,
        "genuine successful agent use remains a distinct reset control")
    assert.equal(evaluateExitCondition({ ...input, lastStepHadManagementTool: false }).exitTier, 3)
})

test("A2 growth-heavy actual tier zero increases residual withholding need instead of clamping away growth", async (ctx) => {
    const spare = "recoverable spare ".repeat(70)
    const t = await setup({ body: "source ".repeat(200), spare })
    t.c.tools.settings.appliedCallPlaceholders = false
    t.c.contextAwareness.overflowProtection.safetyMargin = 0
    t.c.contextAwareness.overflowProtection.operationalRoom = 500
    t.core.drive.append(raw(6, "second_spare", [tool("call_second_spare", spare)]))
    await t.project("growth_request")
    const before = t.accounting.getFrame(SESSION)!, op = await t.stage("GROWTH ".repeat(330))
    const quotes = new Map<string, AccountingDelta>()
    const floor = createIcmV2Floor({ ...t.accounting, valueFloorApplication: (input, observe, current) =>
        t.accounting.valueFloorApplication(input, (after) => {
            if (after.delta.counter) quotes.set(after.delta.counter, after.delta)
            observe?.(after)
        }, current), context: t.core.domain, getSlot: () => t.slot, config: t.c,
        logger: { debug() {}, info() {} } as any })
    const input = { ...await t.inputFor("late", before.figure), tailSeq: 6 }
    const need = floorNeed(input, t.c, t.f().capacity.input)!
    assert.equal(need, 500)
    const offered = await floor.floor(input)
    assert.ok(offered.commit, JSON.stringify(t.logs))
    const queue = quotes.get(before.counter.kind)
    assert.ok(queue?.raw && queue.raw.total < -500, "the actual v1-bound queue grows in the recovery currency")
    const required = need - queue.raw.total
    const withheld = offered.commit.records.filter((record) => (record.meta as any)?.kind === "withholding")
    assert.equal(withheld.length, 2, "one candidate covers the unadjusted need, but not need plus actual queue growth")
    assert.deepEqual(new Set(withheld.map((record) => record.kind === "replace" && record.target.callID)),
        new Set(["call_spare", "call_second_spare"]))
    for (const record of withheld) {
        assert.ok(record.kind === "replace" && record.field === "tool.output")
        const part = before.view.messages.flatMap((message) => message.parts)
            .find((part) => part.type === "tool" && part.callID === record.target.callID)
        assert.ok(part?.type === "tool" && part.state.status === "completed")
        const suffix = (part.state.metadata as any)?.icmFloorSuffix ?? ""
        const saved = before.counter.count(part.state.output) - before.counter.count(record.value + suffix)
        assert.ok(saved >= need && saved < required, "each real replacement discriminates the residual-need calculation")
    }
    const combined = decodeAccountingDelta(offered.commit.delta, before.counter.kind)!
    assert.ok(combined.raw!.total >= need)
    assert.equal(decodeIcmV2State(offered.commit.state).stats.totalManageTokens, 0, "growth and withholding earn no management credit")
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const final = await t.project("growth_after")
    const after = t.accounting.getFrame(SESSION)!
    const mass = (view: typeof before.view) => {
        const priced = applicationPrice(t.slot.policy!, view.messages, before.counter, applicationPartition(view.messages))
        return priced.pre + priced.post
    }
    const visibleRelief = mass(before.view) - mass(after.view)
    assert.equal(visibleRelief, combined.raw!.total, "actual Core readback relief agrees in the SAME recovery currency")
    assert.ok(visibleRelief >= need)
    // Measured P becomes ordinary E under the accepted v1 HOLD; unlike the
    // same-currency mass comparison above, these two figure numbers cannot be subtracted.
    assert.notEqual(after.counter.kind, before.counter.kind)
    ctx.diagnostic(`growth-heavy selection: P=${before.counter.kind}, queue=${queue.raw.total}, need=${need}, actual relief=${visibleRelief}; final HOLD counter=${after.counter.kind}, figure=${final.result.figure}; no cross-currency figure inequality`)
    assert.equal(t.slot.policy!.stagedOps.includes(op), false, "actual acceptance proof consumes this snapshot before the next composition")
})

for (const budget of [false, true]) test(`R67 actual planner ${budget ? "over" : "within"} budget: first floor request inputs`, async () => {
    let over = false
    const t = await setup({ now: () => over ? 101 : 0 }), op = await t.stage("large staging text ".repeat(400))
    const select = t.accounting.select
    const firstInputs: number[] = []
    const floor = createIcmV2Floor({ ...t.accounting, select: (session, input) => { const result = select(session, input); if (budget) over = true; return result },
        valueFloorApplication: (input, observe, current) => { firstInputs.push(input.afterInputs.length)
            return t.accounting.valueFloorApplication(input, observe, current) },
        context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any, now: () => over ? 101 : 0 })
    const start = performance.now(), batch = await floor.floor(await t.inputFor()), elapsed = performance.now() - start
    assert.ok(batch.commit, JSON.stringify(t.logs))
    const hides = batch.commit.records.filter((r) => (r.meta as any)?.kind === "applied-call")
    assert.equal(hides.length > 0, !budget)
    assert.equal(firstInputs[0] > 0, !budget, "the first valuation already uses the actual budget-retained input overlay")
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
    const generation = t.slot.policy!.queueApplicationGeneration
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
    // CP-ctx-047 4.3 NEGATIVE CONTROL (ported with the adoption case above): a refused tier
    // zero is not an application, even when its withholding fallback is accepted.
    assert.equal(t.slot.policy!.queueApplicationGeneration, generation)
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

test("prepared clearing acknowledges exact captured objects, not a same-scalar replacement", async () => {
    const t = await setup(), original = await t.stage(), outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit")
    const replacement = { ...original, origins: new Map(original.origins) }
    assert.notEqual(replacement, original)
    assert.deepEqual(replacement, original)
    // A consumer replaces its transient operation object before receipt delivery.
    // Its same sequence/target does not acknowledge the captured original object.
    t.slot.policy!.stagedOps = [replacement]
    await t.settle(outcome)
    assert.deepEqual(t.slot.policy!.stagedOps, [replacement])
    assert.equal(t.slot.policy!.stagedOps[0], replacement)
    assert.equal(t.slot.policy!.composedPlan.valid, false)
})

test("floor budget: slow or unknown fresh-read cost never performs a blind read; withholding continues", async () => {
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

test("M2fix S1 CB4 boundary contract: an empty request prefix differs from an empty native assistant", async () => {
    const t = await setup({ noNext: false }), seq = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(seq, "cb4_tail", [], { time: { created: seq * 100 } }))
    await t.stage()
    const oracle = await pinnedV1()
    const { resolveRequestTailBoundary } = await import("../lib/state/bind")
    const absent = oracle.resolveRequestTailBoundary([])
    assert.equal(absent, null)
    assert.equal(resolveRequestTailBoundary([]), absent)
    const mapped = t.slot.queueBasis!.mapped.messages, expected = oracle.resolveRequestTailBoundary(mapped)
    assert.ok(expected, "the real mapper donates step-start even for an empty native assistant")
    assert.equal(expected.tailPartId, `${id("cb4_tail")}#step-start`)
    assert.deepEqual(resolveRequestTailBoundary(mapped), expected)
})

/** The expected application is the pinned kernel, with its OWN declared legacy
 * counter. Port state/messages are fixture INPUT, never expected implementation. */
async function pinnedQueueAttempt(t: Awaited<ReturnType<typeof setup>>, stats?: SessionState["stats"],
    suppliedMessages?: Parameters<typeof prepareStagedQueue>[1]) {
    const v1 = await pinnedV1(["lib/tools/projection-queue-valuation.ts", "lib/accounting/legacy-body-counter.ts",
        "lib/state/reset-eligibility.ts"])
    const expected = v1.cloneStateForValuation({ ...t.slot.policy!, ...(stats ? { stats } : {}), ordinaryCounters: v1.LEGACY_ONLY_REGISTRY })
    const counter = v1.activeOrdinaryCounter(expected)
    assert.equal(counter.profileId, "legacy-claude2", "pin expected counter identity before any expected arithmetic")
    const messages = suppliedMessages ?? t.slot.queueBasis!.mapped.messages
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    const prepared = v1.prepareStagedQueue(expected, messages, logger, v1.measureMessageTokensFor(expected, new Set()))
    const boundary = v1.resolveRequestTailBoundary(messages)
    assert.ok(boundary, "this is a real bind outcome, not CB4 tail unavailability")
    const valuation = { countSummaryTokens: (text: string) => counter.count(text),
        valueCertifiedSiblings: v1.createCertifiedSiblingValuer(expected, messages) }
    const bound = v1.bindPreparedQueue({ state: expected, messages, prepared,
        currency: v1.resolveQueueCurrencyIdentity(expected, t.c, messages), commitBoundary: boundary,
        ...valuation, path: "overflow-preflight", logger })
    const ready = v1.prepareDegradedCommitCandidate(expected, prepared, bound)
    const effects = v1.valueQueueApplication(ready, bound, valuation, logger)
    const evidence = v1.capturePreApplyEvidence(expected, t.c.contextAwareness.thresholds.managementPhase, "overflow")
    const applied = v1.installStagedQueue(expected, ready, bound, effects, logger)
    return { v1, expected, bound, prepared, applied, evidence }
}

test("M2fix S1 genuine null bind: a keyless staged output takes pinned v1's degraded application, not universal retention", async () => {
    const t = await setup(), op = await t.stage("small genuine degraded product", "call_body", true)
    assert.equal(op.authoredKey, undefined, "admitted policy-level staging input, no forced binder return")
    const oracle = await pinnedQueueAttempt(t)
    assert.equal(oracle.bound, null)
    assert.equal(oracle.prepared.effectiveOps.length, 1)
    assert.equal(oracle.applied.opCount, 1)
    assert.equal(oracle.expected.stagedOps.length, 0)
    const applied = await t.core.drive.floor(await t.inputFor())
    assert.equal(applied.floor.accepted, "commit")
    await t.project()
    assert.equal(t.slot.policy!.stagedOps.length, oracle.expected.stagedOps.length)
    assert.equal(t.floor.facts(SESSION)!.acceptedReceipts.at(-1)!.queueApplied!.opCount, oracle.applied.opCount)
    assert.ok(JSON.stringify(await t.core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model }))
        .includes("small genuine degraded product"))
    assert.equal(t.slot.policy!.lastManagementSucceeded, false, "the separately adopted autonomous flag decision remains")
})

// FLAG C, the floor half. Pinned v1's binder notes ONE degrade for a keyless counted operation (its
// compile-invalid entrance); 3.x binds on the floor's valuation clone, so the note reaches live policy
// (and so the request driver's operator drain) only when Core accepts the batch that applied it.
for (const accepted of [true, false]) test(`FLAG C floor: a degraded tier-zero batch ${accepted ? "counts pinned v1's one degrade once Core accepts it" : "CONTROL: offered but never accepted counts none"}`, async () => {
    const t = await setup(), op = await t.stage("small genuine degraded product", "call_body", true), live = t.slot.policy!
    const before = live.pendingDegradeWarnings
    const oracle = await pinnedQueueAttempt(t)
    assert.equal(oracle.bound, null)
    const v1Noted = oracle.expected.pendingDegradeWarnings - before
    assert.equal(v1Noted, 1, "pinned v1's binder notes exactly one degrade for this queue")
    if (accepted) {
        const outcome = await t.core.drive.floor(await t.inputFor())
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
        assert.equal(live.pendingDegradeWarnings, before, "planning on the clone leaves live policy untouched")
        await t.project()
        assert.equal(live.stagedOps.includes(op), false, "the degraded application was adopted")
        assert.equal(live.pendingDegradeWarnings - before, v1Noted)
    } else {
        const offered = await t.floor.floor(await t.inputFor())
        assert.ok(offered.commit && offered.fallback, "the same degraded tier zero is offered")
        await t.project()
        assert.equal(live.stagedOps[0], op)
        assert.equal(live.pendingDegradeWarnings, before, "an unaccepted degrade never lands")
    }
})

// FLAG C wording, the undo claim. v1's warning says a degraded queue's products are "not exact-undoable":
// v1's journal replay keeps a legacy-unanchored record through a revert (V `lib/state/compress-journal.ts`
// `alwaysSurvives`). On v2 Core owns that lifetime and is grade-blind: a non-recoverable record lives
// and dies with its author row. The degraded (unauthored, legacy-grade) product and the exact (authored)
// control must therefore be undone alike by reverting the floor commit's author.
for (const degraded of [true, false]) test(`FLAG C undo: a ${degraded ? "degraded, legacy-grade" : "CONTROL exact"} tier-zero product is undone by reverting its author row`, async () => {
    const t = await setup(), product = degraded ? "small genuine degraded product" : "small exact product"
    const op = await t.stage(product, "call_body", degraded)
    assert.equal(op.authoredKey === undefined, degraded)
    assert.equal((await t.core.drive.floor(await t.inputFor())).floor.accepted, "commit", JSON.stringify(t.logs))
    await t.project()
    const view = await t.core.domain.view(SESSION, { presented: false })
    const record = view.records.find((entry) => !entry.retired && (entry.meta as any)?.kind === "tool" && (entry.meta as any)?.source === "extract-distill")!
    assert.ok(record, "the product is a Core record")
    assert.equal(!!(record.meta as any)?.authored, !degraded, degraded ? "recorded at legacy grade, with no authored key" : "the exact record carries its authored key")
    const shown = async () => JSON.stringify(await t.core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model }))
    assert.ok((await shown()).includes(product))
    const commit = view.commits.find((entry) => entry.revision === record.createdSeq)!
    const author = t.core.drive.snapshot().rows.find((row) => row.message.id === commit.authorMessageID)!
    assert.ok(author, "the floor commit names an existing author row")
    await t.core.drive.revert(author.seq)
    const after = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(after.records.some((entry) => entry.id === record.id), false, "Core removed the record with its author")
    assert.equal((await shown()).includes(product), false, "and the original output is presented again")
})

// FLAG A. v1's tier zero declines a queue staged under another ordinary counter epoch before it
// values or binds anything (V `lib/hooks.ts:420-427`): retained whole, overflow withholds, and no
// degrade is noted, because nothing applies. The expected outcome is pinned v1's own tier zero over the
// same policy state and messages; the confusable control differs only in the operation's epoch.
for (const stale of [true, false]) test(stale
    ? "FLAG A: a stale-epoch queue at the floor is retained whole and withheld, never degraded, as pinned v1's tier zero declines it"
    : "FLAG A CONTROL: the same queue in the current epoch passes the gate and tier zero applies it", async () => {
    const t = await setup(), op = await t.stage(), live = t.slot.policy!
    assert.ok(live.ordinaryCounterEpoch, "an established epoch, so staleness belongs to the operation alone")
    // Fixture input: the operation was staged under another ordinary counter epoch.
    if (stale) op.counterEpoch = `${live.ordinaryCounterEpoch}#staged-under-another-epoch`
    const v1 = await pinnedV1(["lib/hooks.ts", "lib/tools/projection-queue-valuation.ts", "lib/accounting/legacy-body-counter.ts"])
    const expected = v1.cloneStateForValuation({ ...live, ordinaryCounters: v1.LEGACY_ONLY_REGISTRY })
    const v1Warnings: { message: string; data: any }[] = []
    const v1Result = v1.applyQueueOnOverflowPreflight(expected, t.c,
        { debug() {}, info() {}, error() {}, warn(message: string, data: any) { v1Warnings.push({ message, data }) } },
        t.slot.queueBasis!.mapped.messages, new Set())
    const declines = (entries: { message: string; data: any }[]) => entries
        .filter((entry) => entry.message.includes("stale ordinary counter epoch")).map((entry) => [entry.message, entry.data])
    assert.equal(declines(v1Warnings).length, stale ? 1 : 0, JSON.stringify(v1Warnings))
    if (stale) {
        assert.equal(v1Result, null, "pinned v1 applies nothing")
        assert.equal(expected.stagedOps.length, 1, "and retains the queue")
        assert.equal(expected.pendingDegradeWarnings, live.pendingDegradeWarnings, "and notes no degrade")
    }
    const logs: { message: string; data: any }[] = []
    const capture: any = { debug() {}, error() {}, info(message: string, data: any) { logs.push({ message, data }) },
        warn(message: string, data: any) { logs.push({ message, data }) } }
    const floor = createIcmV2Floor({ ...t.accounting, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: capture })
    const offered = await floor.floor(await t.inputFor())
    assert.deepEqual(declines(logs), declines(v1Warnings), "the same decline, worded and dispositioned as pinned v1")
    assert.ok(offered.commit, JSON.stringify(logs))
    const withholdingOnly = offered.commit.records.every((record) => (record.meta as any)?.kind === "withholding")
    assert.equal(withholdingOnly, stale, stale ? "no tier-zero record" : "tier zero adds its own records")
    assert.equal(offered.fallback === undefined, stale, stale ? "nothing planned, so no separate fallback" : "the planned tier zero keeps its fallback")
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const retry = live.turnHasUnresolvedManagementRetry
    await t.project()
    assert.equal(live.stagedOps[0] === op, stale, stale ? "the queue is retained whole" : "the applied queue is consumed")
    assert.equal(live.pendingDegradeWarnings, 0, "no degrade either way: the gate refuses, and the current queue binds")
    assert.equal(live.turnHasUnresolvedManagementRetry, retry, "a decline is not a failed attempt")
})

async function excludedQueue(withholding = false, manage = 13, total = 17, options: Parameters<typeof setup>[0] = {}) {
    const t = await setup(options), live = t.slot.policy!, clock = t.core.drive.snapshot().clock
    Object.assign(t.f().capacity, { input: 20000, ceiling: 10000 })
    if (!withholding) t.c.contextAwareness.overflowProtection.excludedTools = ["read"]
    const goal = id("s1_instruction"), summary = "No empty-removal summary may be installed"
    t.core.drive.append({ seq: clock + 1, message: decodeRow({ id: goal, type: "user", text: "The authored instruction is current again.",
        time: { created: (clock + 1) * 100 } }) })
    t.core.drive.append(raw(clock + 2, "s1_stage", [tool("call_s1_stage", "staged", "compress")]))
    await t.project()
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, { debug() {}, info() {}, warn() {} } as any)
    const counter = activeOrdinaryCounter(live)
    // Apply-time form of a previously admitted instruction becoming current. The
    // actual current-user guard and binder run; this is not a Native staging claim.
    stageOperation(live, { tool: "compress", anchorMessageId: goal, expandedSummary: summary,
        consumedBlockIds: [], manageableToolIds: [], manageableMessageIds: [goal], preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] }, guardCurrentTurn: true,
        newSummaryTokens: counter.count(summary), liveRemoved: counter.count("The authored instruction is current again."),
        plannedDelta: 1, origins: new Map(), authoredKey: authoredAt(current.basis.mapped, clock + 2, "call_s1_stage") })
    t.slot.queueBasis = current.basis
    live.contextAwareness.managementPhaseActive = true; live.contextAwareness.activated = true
    live.phaseReason = "capacity-threshold"; live.resetActive = !withholding
    live.turnHasUnresolvedManagementRetry = true
    assert.ok(live.ordinaryCounterEpoch)
    live.stats.counterEpoch = live.ordinaryCounterEpoch
    live.stats.manageTokenCounter = manage; live.stats.totalManageTokens = total
    // A real stored input bucket, not dirty local state that an unknown receipt
    // could not subsequently reconcile against its held durable predecessor.
    const view = await t.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const seeded = { ...(await loadIcmV2State(t.core.domain, SESSION, view)).state, stats: structuredClone(live.stats) }
    const receipt = await commitIcmV2State(t.core.domain, SESSION, { base: view.revision, author: { kind: "operator" }, state: seeded })
    assert.ok(receipt.ok)
    if (!receipt.ok) throw new Error("zero-result fixture input did not persist")
    observeStateOnlyAccountingCommit(t.slot, view.revision, receipt)
    t.slot.ownerState = seeded; t.slot.latestViewRevision = receipt.revision
    return { t, live, clock, goal, summary, input: { ...await t.inputFor(), tailSeq: clock + 2 } }
}

// The floor's own caller edge (`projectQueue` handing `measureMessageTokensFor` to
// `prepareStagedQueue`), which the retired v1 tier-zero caller test pinned for v1's caller.
// A compress staged over removable evidence AND an instruction that has since become current:
// the floor keeps the instruction and must RESTATE the operation's value by its measured
// weight. Without a measurer the core takes the DD-5 rung (claim nothing), which this pins out.
test("necessity F4: the floor supplies the measurer; a now-current instruction is kept and its weight restated as pinned v1 does", async (context) => {
    const t = await setup(), live = t.slot.policy!, clock = t.core.drive.snapshot().clock
    Object.assign(t.f().capacity, { input: 20000, ceiling: 10000 })
    const goal = id("f4_instruction"), text = "The authored instruction is current again. ".repeat(40)
    t.core.drive.append({ seq: clock + 1, message: decodeRow({ id: goal, type: "user", text, time: { created: (clock + 1) * 100 } }) })
    t.core.drive.append(raw(clock + 2, "f4_stage", [tool("call_f4_stage", "staged", "compress")]))
    await t.project()
    const counter = activeOrdinaryCounter(live), summary = "Source material consolidated."
    const bodyText = "source material ".repeat(500)
    stageOperation(live, { tool: "compress", anchorMessageId: id("body"), expandedSummary: summary,
        consumedBlockIds: [], manageableToolIds: ["call_body"], manageableMessageIds: [id("body"), goal], preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] }, guardCurrentTurn: true,
        newSummaryTokens: counter.count(summary), liveRemoved: counter.count(bodyText) + counter.count(text),
        plannedDelta: counter.count(bodyText) + counter.count(text) - counter.count(summary), origins: new Map() })
    t.slot.queueBasis = (await readPolicyView(t.core.domain, SESSION, t.slot, t.c, { debug() {}, info() {}, warn() {} } as any)).basis
    live.contextAwareness.managementPhaseActive = true; live.contextAwareness.activated = true
    live.phaseReason = "capacity-threshold"
    const oracle = await pinnedQueueAttempt(t)
    const [expected] = oracle.prepared.effectiveOps
    assert.equal(oracle.prepared.effectiveOps.length, 1, "pinned v1 keeps the operation")
    assert.deepEqual(expected.manageableMessageIds, [id("body")], "pinned v1 withholds the now-current instruction")
    assert.ok(expected.liveRemoved !== null && expected.liveRemoved < (live.stagedOps[0] as typeof expected).liveRemoved!, "v1 restated it by a measured weight")
    const result = await t.core.drive.floor({ ...await t.inputFor(), tailSeq: clock + 2 })
    const withheld = t.logs.filter((entry) => entry.message === "Current-turn message withheld from queue application")
    context.diagnostic(JSON.stringify({ accepted: result.floor.accepted, withheld: withheld.map((entry) => entry.data),
        expected: { liveRemoved: expected.liveRemoved, plannedDelta: expected.plannedDelta } }))
    assert.ok(withheld.length > 0, "the floor's own preparation withheld the instruction")
    for (const entry of withheld) {
        assert.equal(entry.data.valued, true, "the floor supplied a measurer, not the DD-5 rung")
        assert.equal(entry.data.plannedDelta, expected.plannedDelta, "and the same restated value pinned v1 computes")
    }
    assert.equal(result.floor.accepted, "commit", JSON.stringify(result))
    await t.project()
    const receipt = t.floor.facts(SESSION)!.acceptedReceipts.at(-1)!
    assert.equal(receipt.queueApplied?.opCount, 1, "the restated operation really applied")
    assert.ok((await t.core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model }))
        .some((row) => "text" in row && row.text === text), "the now-current instruction stays in the request")
})

for (const withholding of [true, false])
test(`M2fix S1 all excluded ${withholding ? "with" : "without"} withholding: pinned zero-operation consumption earns no application credit`, async () => {
    const { t, live, summary, input } = await excludedQueue(withholding)
    const oracle = await pinnedQueueAttempt(t)
    assert.equal(oracle.prepared.effectiveOps.length, 0)
    assert.equal(oracle.bound, null)
    assert.equal(oracle.applied.opCount, 0)
    assert.equal(oracle.expected.stagedOps.length, 0)
    assert.equal(oracle.expected.phaseHadManagementTool, true)
    assert.equal(oracle.expected.turnHasUnresolvedManagementRetry, false)
    assert.equal(oracle.expected.stats.totalManageTokens, 30)
    assert.equal(oracle.v1.qualifiesForCapacityEvidence(oracle.evidence, 0), false)
    if (withholding)
        assert.equal(oracle.v1.qualifiesForCapacityEvidence(oracle.evidence, 1), true, "wrong original length would earn capacity evidence")
    else {
        assert.equal(oracle.v1.qualifiesForResetCompletion(oracle.evidence, 0, 0, 0), false)
        assert.equal(oracle.v1.qualifiesForResetCompletion(oracle.evidence, 1, 0, 0), true)
    }
    const cut = { reading: t.f().reading!.revision, loaded: t.accounting.getFrame(SESSION)!.revision,
        presentation: t.slot.accounting!.presentationRevision }
    const result = await t.core.drive.floor(input)
    assert.equal(result.floor.accepted, withholding ? "commit" : "none", JSON.stringify(result))
    if (!withholding) {
        assert.deepEqual(result.results, [], "a direct state receipt is not a fictitious accepted floor batch")
        const view = await t.core.domain.view(SESSION, { presented: false, bodies: true })
        const actual = view.commits.at(-1)!
        assert.equal(decodeIcmV2State(view.state).stats.totalManageTokens, oracle.expected.stats.totalManageTokens)
        assert.equal(actual.authorKind, "preparation")
        assert.equal(actual.delta, undefined, "no invented transport delta accompanies a zero-result state write")
        assert.equal(t.slot.accounting!.expectedRevision, actual.revision)
        assert.deepEqual({ reading: t.f().reading!.revision, loaded: t.accounting.getFrame(SESSION)!.revision,
            presentation: t.slot.accounting!.presentationRevision }, cut)
        assert.equal(decodeIcmV2State(view.state).stats.manageTokenCounter, 0)
        assert.equal(live.stagedOps.length, 0, "the actual receipt completes the captured zero-result attempt now")
    }
    await t.project()
    assert.equal(live.stagedOps.length, oracle.expected.stagedOps.length)
    assert.equal(live.queueApplicationGeneration, oracle.expected.queueApplicationGeneration)
    assert.equal(live.phaseHadManagementTool, oracle.expected.phaseHadManagementTool)
    assert.equal(live.turnHasUnresolvedManagementRetry, oracle.expected.turnHasUnresolvedManagementRetry)
    assert.equal(live.stats.totalManageTokens, oracle.expected.stats.totalManageTokens)
    assert.equal(live.stats.manageTokenCounter, oracle.expected.stats.manageTokenCounter)
    assert.deepEqual(live.stats, oracle.expected.stats, "zero-result consumption preserves the complete pinned statistics outcome")
    assert.equal(live.capacityManagementOccurred, false)
    assert.equal(live.resetActive, !withholding)
    assert.equal(live.managementAppliedSinceNotice, false)
    assert.equal(live.overflowQueueAppliedThisStep, undefined)
    assert.equal(t.floor.facts(SESSION)?.acceptedReceipts.some((receipt) => receipt.tier0Applied) ?? false, false)
    assert.equal((await t.core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model }))
        .some((row) => "text" in row && row.text === summary), false)
})

test("CP-ctx-099 r2 M04: a floor batch whose queue applied nothing, accepted for its withholding, does not report a queue application", async () => {
    const reported: number[] = []
    const { t, input } = await excludedQueue(true, 13, 17, { queueApplied: (_id, revision) => { reported.push(revision) } })
    const result = await t.core.drive.floor(input)
    assert.equal(result.floor.accepted, "commit", "PREMISE: the withholding batch is accepted")
    await t.project()
    assert.deepEqual(reported, [], "zero applied operations: no cache anchor arms on withholding alone")
})

test("M2fix S1 zero-result unchanged durable state completes locally with zero extra CAS", async () => {
    const { t, live, input } = await excludedQueue(false, 0, 17), oracle = await pinnedQueueAttempt(t)
    assert.deepEqual(oracle.expected.stats, live.stats, "the actual pinned installer proves this bucket is already stable")
    const before = await t.core.domain.view(SESSION, { presented: false, bodies: true })
    let writes = 0
    const commit = t.context.commit
    Object.assign(t.context, { commit: (...args: Parameters<ContextDomain["commit"]>) => { writes++; return commit(...args) } })
    const result = await t.core.drive.floor(input)
    assert.equal(result.floor.accepted, "none")
    assert.deepEqual(result.results, [])
    assert.equal(writes, 0, "transient queue/generation/attempt changes do not earn a durable write")
    assert.equal((await t.core.domain.view(SESSION, { presented: false })).revision, before.revision)
    assert.deepEqual(live.stats, oracle.expected.stats)
    assert.equal(live.stagedOps.length, 0)
    assert.equal(live.queueApplicationGeneration, oracle.expected.queueApplicationGeneration)
    assert.equal(live.phaseHadManagementTool, true)
    assert.equal(live.turnHasUnresolvedManagementRetry, false)
    assert.equal(t.floor.facts(SESSION), undefined)
})

test("M2fix S1 zero-result stats CAS is admitted inside the actual preparation floor window", async () => {
    const { t, live, input } = await excludedQueue(), commit = t.context.commit
    let windowRefusedPresentation = false, acceptedState = false
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        const probe = await t.core.domain.commit(SESSION, { base: args[1].base, author: { kind: "preparation" },
            records: [{ id: "icm_s1_window_probe", kind: "replace", target: { messageID: id("body"), callID: "call_body" },
                field: "tool.output", value: "valid presentation change", recoverable: true }] })
        windowRefusedPresentation = !probe.ok && probe.rejected.length > 0 && probe.rejected.every((item) => item.code === "floor-window")
        assert.equal(windowRefusedPresentation, true, "the actual Core window, not a synthetic refusal")
        assert.equal("labels" in args[1], false)
        assert.equal(args[1].records.length, 0)
        const result = await commit(...args)
        acceptedState = result.ok
        return result
    } })
    const result = await t.core.drive.floor({ mode: "prepare", sessionID: input.sessionID, revision: input.revision,
        tailSeq: input.tailSeq, projected: input.projected })
    assert.equal(windowRefusedPresentation, true)
    assert.equal(acceptedState, true)
    assert.equal(result.floor.accepted, "none")
    assert.equal(live.stagedOps.length, 0)
    assert.equal(live.stats.totalManageTokens, 30)
    const view = await t.core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal(view.records.some((record) => record.id === "icm_s1_window_probe"), false)
    assert.equal(decodeIcmV2State(view.state).stats.totalManageTokens, 30)
})

test("M2fix S1 genuine CB4: real empty Core prefix retains the captured queue without a failed attempt", async () => {
    const t = await setup(), op = await t.stage()
    // This component's foundation owner deliberately leaves the actual revert
    // callback to its separate lifecycle suite. It is not a Native missed-callback claim.
    await t.core.drive.revert(0)
    assert.equal(t.core.drive.snapshot().rows.length, 0)
    Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).at(-1) })
    assert.equal(t.f().reading, undefined, "the reverted reading is absent in Core, not a stale supplied in-epoch R")
    Object.assign(t.f().capacity, { input: 20000, ceiling: 10000 })
    const sent = await t.shown()
    Object.assign(sent.request, { system: [{ type: "text", text: "large system input ".repeat(3000) }] })
    const projected = await t.project("cb4_empty_prefix", 0, sent)
    assert.equal(projected.result.overTrigger, true, "a real full request projection, not an invented overflow figure")
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, { debug() {}, info() {}, warn() {} } as any)
    t.slot.queueBasis = current.basis
    const v1 = await pinnedV1()
    assert.equal(v1.resolveRequestTailBoundary(current.basis.mapped.messages), null)
    const result = await t.core.drive.floor({ ...await t.inputFor("prepare", projected.result.figure), tailSeq: 0 })
    assert.equal(result.floor.accepted, "none")
    assert.equal(t.slot.policy!.stagedOps[0], op)
    assert.equal(t.slot.policy!.turnHasUnresolvedManagementRetry, false)
    assert.equal(t.slot.floor?.offers.some((offer) => offer.failure) ?? false, false)
})

test("M2fix S1 zero-result stale CAS recomputes the pinned fold on fresh stats and preserves newer owned history", async () => {
    const { t, live, input } = await excludedQueue(), freshStats = { ...live.stats, manageTokenCounter: 7, totalManageTokens: 101 }
    const oracle = await pinnedQueueAttempt(t, freshStats)
    assert.equal(oracle.applied.opCount, 0)
    assert.equal(oracle.expected.stats.totalManageTokens, 108)
    const base = t.slot.accounting!.expectedRevision, cut = t.slot.accounting!.presentationRevision, reading = t.f().reading!.revision
    const commit = t.context.commit
    let writes = 0, freshRevision = -1
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        writes++
        if (writes === 1) {
            const other = await commitIcmV2State(t.core.domain, SESSION, { base, author: { kind: "operator" },
                state: { ...t.slot.ownerState, stats: freshStats, blockLabelHighWater: 88, resetNoticeShown: true } })
            assert.ok(other.ok)
            if (!other.ok) throw new Error("fresh history writer was refused")
            freshRevision = other.revision
        }
        return commit(...args)
    } })
    const result = await t.core.drive.floor(input)
    assert.equal(result.floor.accepted, "none")
    assert.equal(writes, 2, "the existing common writer has exactly its one pure-stale retry")
    const view = await t.core.domain.view(SESSION, { presented: false, bodies: true }), stored = decodeIcmV2State(view.state)
    assert.ok(view.revision > freshRevision && freshRevision > base)
    assert.equal(stored.blockLabelHighWater, 88)
    assert.equal(stored.resetNoticeShown, true)
    assert.deepEqual(stored.stats, oracle.expected.stats)
    assert.deepEqual(live.stats, oracle.expected.stats)
    assert.equal(live.stagedOps.length, 0)
    assert.equal(t.slot.accounting!.expectedRevision, view.revision)
    assert.equal(t.slot.accounting!.presentationRevision, cut)
    assert.equal(t.f().reading!.revision, reading)
})

test("M2fix S1 zero-result stale CAS re-evaluates a genuinely new current instruction instead of consuming its now-effective target", async () => {
    const { t, live, input } = await excludedQueue(), original = live.stagedOps[0], base = t.slot.accounting!.expectedRevision
    const commit = t.context.commit
    let writes = 0
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        writes++
        if (writes === 1) {
            const seq = t.core.drive.snapshot().clock + 1
            t.core.drive.append({ seq, message: decodeRow({ id: id("s1_new_instruction"), type: "user", text: "A genuinely new instruction is now current.",
                time: { created: seq * 100 } }) })
            assert.ok((await commitIcmV2State(t.core.domain, SESSION, { base, author: { kind: "operator" },
                state: { ...t.slot.ownerState, resetNoticeShown: true } })).ok)
            const view = await t.core.domain.view(SESSION, { presented: false, bodies: true })
            const rows = await t.core.domain.bodies(SESSION, undefined, { presented: false })
            const mapped = mapRows(SESSION, rows as unknown as readonly StoredRow[], view.rows)
            const oracle = await pinnedQueueAttempt(t, undefined, mapped.messages)
            assert.equal(oracle.prepared.effectiveOps.length, 1, "the actual pinned current-instruction selector refutes the old zero result")
            assert.equal(oracle.applied.opCount, 1)
        }
        return commit(...args)
    } })
    assert.equal((await t.core.drive.floor(input)).floor.accepted, "none")
    assert.equal(writes, 1, "no second CAS may store the old zero candidate")
    assert.equal(live.stagedOps[0], original)
    assert.equal(live.stats.totalManageTokens, 17)
    assert.equal(decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state).resetNoticeShown, true)
})

test("M2fix S1 zero-result accepted settlement consumes captured objects only and invalidates the surviving new preview", async () => {
    const { t, live, input } = await excludedQueue(), original = live.stagedOps[0]
    const commit = t.context.commit
    let later: typeof original | undefined
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        later = await t.stage("new independently staged decision")
        assert.ok(live.stagedOps.includes(original) && live.stagedOps.includes(later))
        return commit(...args)
    } })
    assert.equal((await t.core.drive.floor(input)).floor.accepted, "none")
    assert.deepEqual(live.stagedOps, [later])
    assert.equal(live.stagedOps[0], later)
    assert.equal(live.composedPlan?.valid, false)
    assert.equal(live.stats.totalManageTokens, 30)
    assert.equal(live.managementAppliedSinceNotice, false)
})

test("M2fix S1 zero-result valuation rechecks exact policy lifetime before dispatch", async () => {
    const { t, live, input } = await excludedQueue(), original = live.stagedOps[0], replacement = createSessionState()
    const floor = createIcmV2Floor({ ...t.accounting, context: t.context, getSlot: () => t.slot, config: t.c,
        logger: { debug() {}, info() {}, warn() {}, error() {} } as any,
        valueFloorApplication: async (...args) => {
            const result = await t.accounting.valueFloorApplication(...args)
            t.slot.policy = replacement
            return result
        } })
    let writes = 0
    const commit = t.context.commit
    Object.assign(t.context, { commit: (...args: Parameters<ContextDomain["commit"]>) => { writes++; return commit(...args) } })
    assert.deepEqual(await floor.floor(input), {})
    assert.equal(writes, 0)
    assert.equal(live.stagedOps[0], original)
    assert.equal(replacement.queueApplicationGeneration, 0)
    assert.equal(replacement.stats.totalManageTokens, 0)
})

test("M2fix S1 zero-result actual accepted receipt cannot publish into a revoked policy", async () => {
    const { t, live, input } = await excludedQueue(), original = live.stagedOps[0], replacement = createSessionState()
    const commit = t.context.commit
    let accepted = false
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        const result = await commit(...args)
        accepted = result.ok
        t.slot.policy = replacement
        return result
    } })
    assert.equal((await t.core.drive.floor(input)).floor.accepted, "none")
    assert.equal(accepted, true)
    assert.equal(decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state).stats.totalManageTokens, 30)
    assert.equal(live.stagedOps[0], original)
    assert.equal(replacement.stats.totalManageTokens, 0)
    assert.equal(replacement.queueApplicationGeneration, 0)
})

test("M2fix S1 zero-result Core refusal is neither acceptance nor cancellation of the captured queue", async () => {
    const { t, live, input } = await excludedQueue(), original = live.stagedOps[0]
    const commit = t.context.commit
    let refused = false
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => false })
        await t.core.drive.enroll(t.f())
        assert.ok(t.core.drive.snapshot().handoverID, "Core established an actual decline and marked handover")
        // Isolate the actual hard refusal from C0's earlier stale-base priority.
        // This is a rejection-input control, not a production refresh/retry path.
        const head = await t.core.domain.view(SESSION, { presented: false })
        const result = await commit(args[0], { ...args[1], base: head.revision })
        refused = !result.ok && result.rejected.some((item) => item.code === "handed-over")
        return result
    } })
    assert.equal((await t.core.drive.floor(input)).floor.accepted, "none")
    assert.equal(refused, true, "Core itself supplies the handed-over refusal")
    assert.equal(live.stagedOps[0], original)
    assert.equal(live.stats.totalManageTokens, 17)
    assert.equal(live.queueApplicationGeneration, 0)
})

test("M2fix S1 zero-result unknown receipt retains Q and existing reconciliation prevents a double fold", async () => {
    const { t, live, input } = await excludedQueue(), original = live.stagedOps[0]
    const commit = t.context.commit
    let writes = 0
    Object.assign(t.context, { async commit(...args: Parameters<ContextDomain["commit"]>) {
        writes++
        const result = await commit(...args)
        assert.ok(result.ok)
        throw new Error("the real Core acceptance returned no transport receipt")
    } })
    assert.equal((await t.core.drive.floor(input)).floor.accepted, "none")
    assert.equal(writes, 1)
    assert.equal(live.stagedOps[0], original)
    assert.equal(live.stats.totalManageTokens, 17)
    assert.equal(decodeIcmV2State((await t.core.domain.view(SESSION, { presented: false })).state).stats.totalManageTokens, 30)
    Object.assign(t.context, { commit })
    await t.project()
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, { debug() {}, info() {}, warn() {} } as any)
    t.slot.queueBasis = current.basis
    assert.equal(live.stats.totalManageTokens, 30)
    assert.equal(live.stats.manageTokenCounter, 0)
    const oracle = await pinnedQueueAttempt(t)
    let recoveryWrites = 0
    Object.assign(t.context, { commit: (...args: Parameters<ContextDomain["commit"]>) => { recoveryWrites++; return commit(...args) } })
    assert.equal((await t.core.drive.floor({ ...input, revision: current.basis.revision })).floor.accepted, "none")
    assert.equal(recoveryWrites, 0)
    assert.equal(live.stagedOps.length, oracle.expected.stagedOps.length)
    assert.deepEqual(live.stats, oracle.expected.stats)
})

test("floor stale-member valuation retains the WHOLE queue while withholding continues", async () => {
    const t = await setup(), first = await t.stage("first"), second = await t.stage("second", "call_spare")
    const spare = t.core.drive.snapshot().rows.find((row) => row.message.id === id("spare"))!.message as any
    // A changed stored tool identity invalidates only the second staged target.
    // This is the fake storage-change contract, not native mutation qualification.
    spare.content[0].id = "call_spare_replaced"
    t.slot.queueBasis = null; t.slot.lastPolicyReadMs = 1
    await t.project("partial_queue")
    const result = await t.floor.floor(await t.inputFor())
    assert.ok(result.commit)
    assert.ok(result.commit.records.length > 0)
    assert.equal(result.commit.records.every((record) => (record.meta as any)?.kind === "withholding"), true)
    assert.deepEqual(t.slot.policy!.stagedOps, [first, second])
    assert.equal(decodeIcmV2State(result.commit.state).stats.totalManageTokens, 0)
})

test("floor omitted valuation currency cannot be replaced by its before-application quote", async () => {
    const t = await setup(), op = await t.stage(), recovery = t.accounting.getFrame(SESSION)!.counter.kind
    const ordinary = activeOrdinaryCounter(t.slot.policy!).profileId
    assert.notEqual(ordinary, recovery, "the missing recovery observation is independent of the primary E observation")
    let omitted = 0, retained = 0
    const floor = createIcmV2Floor({ ...t.accounting, valueFloorApplication: (input, observe, current) =>
        t.accounting.valueFloorApplication(input, (after) => {
            if (after.delta.counter === recovery) omitted++
            else { retained++; observe?.(after) }
        }, current), context: t.core.domain, getSlot: () => t.slot, config: t.c,
        logger: { debug() {}, info() {} } as any })
    const result = await floor.floor(await t.inputFor())
    assert.ok(omitted > 0 && retained > 0)
    assert.ok(result.commit?.records.length)
    assert.equal(result.commit.records.every((record) => (record.meta as any)?.kind === "withholding"), true,
        "no tier-zero effect is offered from a partially published valuation")
    assert.equal(t.slot.policy!.stagedOps[0], op)
    assert.equal(decodeIcmV2State(result.commit.state).stats.totalManageTokens, 0)
})

test("no-base/no-counts and missing frame return no batch; counts-only uses a token quote, never bytes", async () => {
    // Currency/null-projection contracts assume floor AND token-quote admission, not wall-clock latency.
    const t = await setup({ noReading: true, now: () => 0, accountingNow: () => 0 })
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

test("counts-only token quote keeps its own declared budget through restoration", async () => {
    let quoteNow = 0
    const t = await setup({ noReading: true, now: () => 0, accountingNow: () => quoteNow })
    const quote = await t.accounting.tokenQuote(t.slot, 100, () => true)
    assert.ok(quote)
    assert.doesNotThrow(() => quote.restoration(quote.view.messages))
    quoteNow = 100
    assert.doesNotThrow(() => quote.restoration(quote.view.messages), "the actual quote guard admits its exact inclusive boundary")
    quoteNow = 101
    assert.throws(() => quote.restoration(quote.view.messages), /accounting budget expired/,
        "floor admission does not override the token quote's independent retained budget")
})

for (const long of [false, true]) test(`Core supplied ${long ? "long provider-limit" : "short effective-window"} facts are consumed without parsing raw error`, async () => {
    const t = await setup({ noReading: true, now: () => 0, accountingNow: () => 0 }), rejected = { message: long ? "prompt is too long: 210000 tokens > 200000 maximum" : "prompt is too long: 210000 tokens" }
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
    const spare = find((text) => counter.countBatch(["{}", text]) - counter.countBatch(["{}", buildOverflowReplacementNotice("call_spare", {
        tool: "read", tier: "rerun-safe", estimatedTokens: recovery.count(text) })]) === 500)
    const t = await setup({ body, spare }); await t.stage(replacement)
    const projectedCounter = t.accounting.getFrame(SESSION)!.counter.kind
    const outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit")
    const final = await t.settle(outcome)
    const actual = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(decodeAccountingDelta(actual.commits.at(-1)!.delta)!.raw!.total, 1500)
    assert.equal(decodeAccountingDelta(actual.commits.at(-1)!.delta)!.management!.total, 1000,
        "the actual T0+WH producer stores management E before composing the 500 WH")
    assert.notEqual(projectedCounter, decodeAccountingDelta(actual.commits.at(-1)!.delta)!.counter)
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

for (const race of [undefined, false, true, "fork", "fork-race"] as const)
test(`P2 async handover: copied callback stays a real floor candidate with its envelope${race === undefined ? "" : typeof race === "string" ? `; ${race} orphan retirement` : race ? "; changed current proof refuses recovery" : "; historical proof cannot veto recovery"}`, async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING)
    let h: Awaited<ReturnType<typeof servicesHarness>> | undefined
    try {
        const t = await setup(), body = "copied callback recovery ".repeat(2000), child = "ses_floor_copy_child"
        const text = `<subagent sessionID="${child}" state="completed" description="work">\n${body}\n</subagent>`
        t.core.drive.append(raw(6, "copy_launch", [tool("call_copy_launch", "started", "subagent", {
            state: { status: "completed", input: {}, content: [{ type: "text", text: "started" }],
                metadata: { status: "running", sessionID: child, notificationID: id("copy_callback") } },
        })]))
        t.core.drive.append({ seq: 7, message: decodeRow({ id: id("copy_callback"), type: "synthetic", text,
            description: "work", time: { created: 700 }, metadata: { source: "subagent", childID: child, state: "completed" } }) })
        if (typeof race === "string") {
            const head = await t.core.domain.view(SESSION, { presented: false })
            assert.ok((await t.core.domain.commit(SESSION, { base: head.revision, author: { kind: "operator" },
                records: [], state: encodeIcmV2State(t.slot.ownerState) })).ok,
            "an ordinary pre-handover ICM state commit is retained in the fork's physical history")
        }
        const handover = await t.core.drive.handover({}, { ...t.f(), revision: (await t.core.domain.view(SESSION, { presented: false })).revision })
        assert.ok(handover)
        t.core.drive.returned()
        const copy = t.core.drive.snapshot().rows.find((row) => (row.message.metadata as any)?.acf?.copyOf === id("copy_callback"))!
        assert.ok(copy && copy.message.id !== id("copy_callback"))
        const returned = await t.core.domain.view(SESSION, { presented: false })
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("copy_reading"), attempt: 0,
            revision: returned.revision, boundary: t.f().model, request: (await t.shown()).request })
        t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "copy_reading", [{ type: "text", text: "post-return reading" }]))
        t.core.drive.reading({ assistantMessageID: id("copy_reading"), tokens: usage() })
        Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("copy_reading")) })
        t.c.contextAwareness.overflowProtection.excludedTools = ["read"]
        const policy = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, { debug() {}, info() {}, warn() {} } as any)
        assert.equal(classifyAsyncCallbacks(policy.basis.mapped.messages).get(copy.message.id)?.kind, "classified")
        await t.project()
        assert.equal((await t.accounting.getFrame(SESSION)!.classify()).get(copy.message.id)?.kind, "classified",
            "the floor and policy reader must correlate the same copied callback")
        const result = await t.core.drive.floor({ ...await t.inputFor(), tailSeq: copy.seq })
        assert.equal(result.floor.accepted, "commit", JSON.stringify({ result, logs: t.logs }))
        const view = await t.core.domain.view(SESSION, { presented: false, bodies: true })
        const record = view.records.map((entry) => entry.record).find((record) => record?.kind === "replace" && record.target.messageID === copy.message.id)
        assert.ok(record && record.kind === "replace" && record.field === "text")
        assert.equal(record.recoverable, true)
        assert.ok(record.value.startsWith(text.slice(0, text.indexOf(body))))
        assert.ok(record.value.endsWith(text.slice(text.indexOf(body) + body.length)))
        assert.equal(record.value.includes(body), false)
        if (typeof race === "string") {
            const sessionID = `ses_floor_copy_${race.replace("-", "_")}` as typeof SESSION
            const fork = t.core.drive.fork({ sessionID, eventID: `evt_floor_copy_${race}`, through: t.core.drive.snapshot().clock })
            const core = createFake([], { sessionID, snapshot: fork.snapshot, budgets: { preRender: 2000 } })
            const rows = core.drive.snapshot().rows
            const launch = rows.find((row) => row.message.type === "assistant" && (row.message.metadata as any)?.acf?.copyOf &&
                row.message.content.some((part) => part.type === "tool" && part.id === "call_copy_launch"))!.message as any
            const childView = await core.domain.view(sessionID, { presented: false, bodies: true })
            const product = childView.records.find((entry) => (entry.meta as any)?.kind === "withholding" && !entry.retired)!
            assert.ok(product && (product.meta as any).region?.launchSeq === undefined,
                "the actual floor producer makes this live withholding raw-dependent")
            assert.equal(rows.filter((row) => row.message.type === "synthetic" && (row.message.metadata as any)?.source === "subagent").length, 2,
                "the fork retains both the physical original and copied callback")
            launch.content[0].state.metadata.sessionID = "ses_fork_current_invalid"
            let restored = false, resetSeen = false
            h = await servicesHarness(undefined, { sessionID, core,
                wrapChanges: (next) => async (input) => {
                    if (race === "fork-race" && !restored) { launch.content[0].state.metadata.sessionID = child; restored = true }
                    const result = await next(input); resetSeen ||= result.reset; return result
                } })
            if (race === "fork-race") {
                await assert.rejects(h.prepare(), /dependencies changed/)
                assert.equal(restored, true, "the current copied launch really changed at the publication fence")
                assert.equal(h.commits.some((batch) => batch.retire?.includes(product.id)), false)
                await assert.doesNotReject(h.prepare())
                const after = await core.domain.view(sessionID, { presented: false })
                assert.equal(h.commits.some((batch) => (batch.delta as any)?.restoration === "fork-orphan-regions"), false)
                assert.ok(after.records.some((entry) => !entry.retired && (entry.meta as any)?.kind === "withholding" && entry.targets.includes(product.targets[0]!)),
                    "valid current correlation keeps the callback withheld; normal recovery may rebind its locator to the child session")
            } else {
                await assert.doesNotReject(h.prepare(), "physical pre-handover callbacks must not veto current fork orphan retirement")
                assert.equal(h.commits.filter((batch) => batch.retire?.includes(product.id)).length, 1)
                assert.ok((await core.domain.view(sessionID, { presented: false })).records.find((entry) => entry.id === product.id)!.retired)
            }
            assert.equal(resetSeen, true, "the fresh fork publication coordinator really received an S14 reset")
        } else if (race !== undefined) {
            const product = view.records.find((entry) => entry.record === record)!
            let restored = false
            const launch = t.core.drive.snapshot().rows.find((row) => (row.message.metadata as any)?.acf?.copyOf === id("copy_launch"))!.message as any
            h = await servicesHarness(undefined, { core: t.core, reading: t.f().reading })
            await h.prepare(t.f().reading)
            const old = t.core.drive.snapshot().rows.find((row) => row.message.id === id("copy_launch"))!.message as any
            old.content[0].state.metadata.sessionID = "ses_historical_only"
            await assert.doesNotReject(h.prepare(t.f().reading), "a physical pre-H edit cannot veto current qualification")
            assert.equal(h.commits.some((batch) => batch.retire?.includes(product.id)), false)
            launch.content[0].state.metadata.sessionID = "ses_current_invalid"
            if (!race) {
                const basis = await h.services.toolBridge.readPolicyView(SESSION)
                const fresh = createWithholdingRecovery({ context: h.context, config: h.config, logger: h.logger,
                    getSlot: (sid) => h!.owner.sessions.get(sid), changes: createS14Fixture(() => t.core.drive.snapshot().rows),
                    value: h.services.accounting.valueRecovery, changed() {} })
                try {
                    await assert.doesNotReject(async () => {
                        const reset = await fresh.publication(SESSION, basis.basis, [product.id])()
                        assert.equal(reset.reset, true, "public/floor publication without an earlier qualification really reads a reset")
                        assert.ok(reset.entries.every((entry) => entry.seq >= basis.basis.handoverBoundary!), "the physical reset cursor carries only current-segment proof")
                    }, "physical originals cannot veto a fresh current-segment publication proof")
                } finally { fresh.dispose() }
            }
            // The race lands at the boundary R-89's fence protects: after the invalid-state retirement plan
            // exists, before it dispatches (in either index mode, not a counted S14 poll).
            if (race) plantPublicationFenceForTests(() => { launch.content[0].state.metadata.sessionID = child; restored = true })
            if (race) {
                await assert.rejects(h.prepare(t.f().reading), /dependencies changed/)
                assert.equal(restored, true)
                assert.equal(h.commits.some((batch) => batch.retire?.includes(product.id)), false, "changed current proof still blocks an obsolete clear")
                await assert.doesNotReject(h.prepare(t.f().reading))
                assert.ok(!(await t.core.domain.view(SESSION, { presented: false })).records.find((entry) => entry.id === product.id)!.retired)
            } else {
                await assert.doesNotReject(h.prepare(t.f().reading), "physical originals must not repeatedly reject a current recovery")
                assert.equal(h.commits.filter((batch) => batch.retire?.includes(product.id)).length, 1)
            }
        }
    } finally { plantPublicationFenceForTests(undefined); await h?.close(); binding() }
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
    const grow = async (name: string, count: number) => {
        const seq = t.core.drive.snapshot().clock + 1 // revisions share the durable sequence, so the next row is not a fixed literal
        t.core.drive.append(raw(seq, name, [{ type: "text", text: name }]))
        const revision = (await t.core.domain.view(SESSION, { presented: false })).revision
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0, revision, boundary: t.f().model, request: (await t.shown()).request })
        t.core.drive.reading({ assistantMessageID: id(name), tokens: usage(count) })
        const reading = (await t.core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id(name))!
        Object.assign(t.f(), { reading })
        await t.project(name)
        return seq
    }
    await grow("grow1", 13000)
    assert.equal(live.accumulationCounter, 3000, JSON.stringify({ anchor: live.accumulationAnchor, owner: t.slot.ownerState.accumulationAnchor, reading: t.f().reading, logs: t.logs }))
    await t.stage()
    const executeSeq = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(executeSeq, "execute", [tool("call_execute", "executed", "execute-management")]))
    await t.project("execute")
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, logger), messages = current.basis.mapped.messages
    const local = cloneStateForValuation(live), prepared = prepareStagedQueue(local, messages, logger, measureMessageTokensFor(local, new Set()))
    const counter = t.accounting.select(SESSION, { kind: "application", projected: local, basis: current.basis }).counter
    const bound = bindPreparedQueue({ state: local, messages, prepared, currency: resolveQueueCurrencyIdentity(local, t.c, messages),
        commitBoundary: toolCallBoundaryFromKey(authoredAt(current.basis.mapped, executeSeq, "call_execute")), countSummaryTokens: (text) => counter.count(text), path: "execute-management" })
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
        { kind: "tool-call", messageID: id("execute"), callID: "call_execute" }, { revalue: (view, revision) => t.accounting.revalue(SESSION, view, revision) })
    assert.ok(accepted.result.ok); if (!accepted.result.ok) return
    t.accounting.observeCommit(SESSION, batch, accepted.result, executeSeq); t.accounting.applied(SESSION, undefined, accepted.result.revision)
    installStagedQueue(live, ready, bound, valued.effects)
    armPostManagementBaseline(live, after.view.messages, valued.effects.removalGuard!.count, 0, valued.effects.removalGuard)
    assert.equal(live.stagedOps.length, 0, "the real installer, not only a manual arm, consumed the staged application")
    assert.equal(decodeIcmV2State(batch.state).accumulationAnchor, effectiveAccumulationAnchor(live))
    const grow2Seq = await grow("grow2", valued.effects.removalGuard!.count + 2000)
    assert.equal(live.accumulationCounter, 5000)
    await t.stage("tiny", "call_spare")
    const before = (await t.core.domain.view(SESSION, { presented: false })).commits.length
    const outcome = await t.core.drive.floor({ ...await t.inputFor(), tailSeq: grow2Seq })
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
    await t.settle(outcome, "floor_next")
    const own = await t.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    assert.equal(own.commits.length, before + 1, "the floor's record batch owns its token anchor, without a companion write")
    assert.equal(decodeIcmV2State(own.state).accumulationAnchor, effectiveAccumulationAnchor(live))
    await grow("grow3", live.contextAwareness.lastTokenCount! + 1000)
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
    let release: (() => void) | undefined, faulting = true
    const context: ContextDomain = { ...t.core.domain, bodies: async (...args) => {
        if (faulting && failure !== "active" && args[1]?.includes(shell)) {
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
    // fix4 review B3: a counting read held past project's waiting share no longer times Core's project out; the
    // request is counted whole within the budget and that frame is published. A genuine read failure still fails.
    assert.equal(t.core.drive.status().status, "active", "Q-AW: one project failure is transient")
    assert.equal(t.core.drive.warnings().some((warning) => warning.hook === "project"), false, "Core never timed project out")
    assert.equal(!!projected, failure !== "throw")
    if (failure === "throw") { assert.equal(accounting.getFrame(SESSION), undefined); assert.ok(accounting.request(t.slot)?.view) }
    if (failure === "timeout") {
        const frame = accounting.getFrame(SESSION)!
        assert.ok(projected!.figure > 0 && frame.figure === projected!.figure, "the held request is counted whole, never 0")
        assert.equal(frame.queueQualified, false, "no queue installs on a whole figure")
    }
    const outcome = await t.core.drive.floor({ ...await t.inputFor("late", 0), mode: "late", tailSeq: 6, target: 0,
        rejected: { raw: "provider error remains raw" }, counts: { input: 21000, limit: 20000, unit: "tokens" } })
    assert.equal(outcome.floor.accepted, "commit")
    const records = (await t.core.domain.view(SESSION, { presented: false })).records
    assert.ok(records.length > 0)
    assert.ok(records.every((record) => (record.meta as any)?.counter !== "bytelen"))
    if (release) { await accounting.preRender(t.f()); release(); await new Promise((resolve) => setImmediate(resolve))
        assert.equal(accounting.getFrame(SESSION), undefined, "a timed-out prior project cannot publish into its successor") }
    if (failure === "throw") {
        // Q-AW per hook: the late floor's success above did not clear project's standing failure, so a second
        // consecutive project failure marks the owner failing; only project's own success clears it.
        assert.equal(t.core.drive.status().status, "active", "the floor success left one transient project failure")
        const again = await t.core.drive.project({ ...t.f(), assistantMessageID: id("next_again"), attempt: 0, ...await t.shown() })
        assert.equal(again, undefined, "PREMISE: the counting read failed project again")
        assert.equal(t.core.drive.status().status, "failing", "Q-AW: two consecutive project failures stand failed")
        faulting = false
        const recovered = await t.core.drive.project({ ...t.f(), assistantMessageID: id("next_recovered"), attempt: 0, ...await t.shown() })
        assert.ok(recovered, "project succeeds once the read recovers")
        assert.equal(t.core.drive.status().status, "active", "Q-AW: project's own success clears its failure")
    }
    // Fake admitted-hook consumption, not a claim that this test owns Core's native status gate.
})

// fix4 review B2: a late floor's token quote is taken inside the floor's budget, but frame classification awaits
// before the proposal is built, and the quote's restoration rechecks that budget then. Past it the floor proposes
// nothing; it never throws ICM's own timing into Core. The control's clock stays put and the floor commits.
for (const expires of [false, true]) test(`fix4 B2: a late floor whose token quote ${expires ? "expires after it is taken proposes nothing, never a throw" : "stays in budget proposes its commit (CONTROL)"}`, async () => {
    let clock = 0
    const t = await setup({ now: () => clock, accountingNow: () => clock })
    await t.project()
    const frame = t.accounting.getFrame(SESSION)!, classify = frame.classify
    let classified = false
    ;(frame as { classify: typeof classify }).classify = async () => { classified = true; if (expires) clock = 200; return classify() }
    const result = await t.floor.floor(await t.inputFor("late", 0, { input: 21000, limit: 20000, unit: "tokens" }))
    assert.ok(classified, "premise: the floor classified this frame after taking its token quote")
    if (expires) assert.deepEqual(result, {}, "no proposal on an expired quote")
    else assert.ok(result.commit, `the in-budget floor commits: ${JSON.stringify(result)}`)
    assert.equal(t.slot.policy!.stagedOps.length, 0)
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

test("receipt proof rejects a real same-cardinality transaction with different birth IDs", async () => {
    const t = await setup(), op = await t.stage(), offered = await t.floor.floor(await t.inputFor())
    assert.ok(offered.commit?.records.length)
    const actual = { ...offered.commit, records: offered.commit.records.map((record, index) =>
        index === 0 ? { ...record, id: `${record.id}-different` } : record) }
    const accepted = await t.core.domain.commit(SESSION, { ...actual, author: { kind: "preparation" } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    const view = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(view.records.filter((r) => r.createdSeq === accepted.revision).length, offered.commit.records.length)
    await t.floor.preRender({ ...t.f(), revision: accepted.revision })
    assert.equal(t.floor.facts(SESSION), undefined)
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

test("receipt proof binds births to the accepted revision, not a later state-only delta lookalike", async () => {
    const t = await setup(), offered = await t.floor.floor(await t.inputFor())
    assert.ok(offered.commit)
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    const later = await t.core.domain.commit(SESSION, { base: accepted.revision, author: { kind: "preparation" },
        records: [], delta: offered.commit.delta })
    assert.ok(later.ok); if (!later.ok) return
    await t.floor.preRender({ ...t.f(), revision: later.revision })
    assert.deepEqual(t.floor.facts(SESSION)!.revisions, [accepted.revision])
    assert.deepEqual(new Set(t.floor.facts(SESSION)!.recordIDs), new Set(offered.commit.records.map((r) => r.id)))
})

test("receipt proof rejects an operator with matching tail, birth IDs and whole delta", async () => {
    // Core can prepare the next request before its assistant row exists.
    const t = await setup({ noNext: true }), op = await t.stage(), input = await t.inputFor()
    const offered = await t.floor.floor(input)
    assert.ok(offered.commit)
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "operator" } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    const view = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(view.commits.at(-1)!.authorSeq, input.tailSeq, "tail equality is a positive witness, not the refusal cause")
    assert.deepEqual(view.commits.at(-1)!.delta, offered.commit.delta)
    await t.floor.preRender({ ...t.f(), revision: accepted.revision })
    assert.equal(t.floor.facts(SESSION), undefined)
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

test("receipt proof rejects matching products from a different stored preparation author position", async () => {
    const t = await setup({ noNext: true }), op = await t.stage(), input = await t.inputFor()
    const offered = await t.floor.floor(input)
    assert.ok(offered.commit)
    t.core.drive.append(raw(input.tailSeq + 1, "later_floor_author", [{ type: "text", text: "a later preparation" }]))
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    const view = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(view.commits.at(-1)!.authorSeq, input.tailSeq + 1)
    assert.deepEqual(view.commits.at(-1)!.delta, offered.commit.delta)
    await t.floor.preRender({ ...t.f(), revision: accepted.revision })
    assert.equal(t.floor.facts(SESSION), undefined)
    assert.equal(t.slot.policy!.stagedOps[0], op)
})

for (const reported of ["wrong-mode", "fallback", "none", "absent"] as const)
test(`own-ID proof consumes an accepted tier-zero queue independently of a ${reported} report`, async () => {
    const t = await setup(), op = await t.stage(), outcome = await t.core.drive.floor(await t.inputFor())
    assert.equal(outcome.floor.accepted, "commit")
    const sent = await t.project()
    assert.ok(t.floor.facts(SESSION)!.recordIDs.length > 0, "actual commit was independently proved and adopted")
    assert.equal(t.slot.policy!.stagedOps.includes(op), false, "own records/author/delta, not prepared.floor, acknowledge this snapshot")
    const report = reported === "wrong-mode" ? { mode: "prepare" as const, accepted: "commit" as const } :
        reported === "absent" ? undefined : { mode: "late" as const, accepted: reported }
    if (reported === "absent") {
        // The fake fills an omitted drive argument from its cached floor outcome.
        // Strip only that carrier at the owner boundary for this consumer-contract
        // negative; this is not a claim that native Core omits its outcome.
        await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: { ...t.hooks,
            prepared: async (input) => { const { floor: _floor, ...without } = input
                await t.floor.prepared(without); await t.accounting.prepared(without) } } })
    }
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: t.f().revision,
        boundary: t.f().model, request: sent.request, floor: report })
    assert.equal(t.slot.policy!.stagedOps.includes(op), false, "a later diagnostic report cannot resurrect an already-proved operation")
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
    const offer = (base: number, freshRetire: string[]) => ({ mode: "late" as const, base, tail: t.f().reading!.seq, assistantMessageID: id("next"), attempt: 0, ops: [],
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

for (const wrong of ["reason", "revision"] as const)
test(`retire-only receipt rejects a wrong ${wrong} at an otherwise matching acceptance`, async () => {
    const t = await setup(), graph = structuredClone(t.slot.policy!.outputAuthority)
    const head = await t.core.domain.commit(SESSION, { base: t.f().revision, author: { kind: "operator" }, records: [{
        id: "stamp-root", kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_body" }, value: "own product",
    }] })
    assert.ok(head.ok); if (!head.ok) return
    const batch = { base: head.revision, records: [], retire: ["stamp-root"], delta: { counter: "stamp-proof", total: 0, pre: 0, post: 0 } }
    t.slot.floor = { offers: [{ mode: "late", base: head.revision, tail: t.f().reading!.seq, assistantMessageID: id("next"), attempt: 0, ops: [],
        batches: [{ name: "commit", batch, freshRetire: ["stamp-root"], stats: {}, products: { graph, regions: {} } }] }] }
    const accepted = await t.core.domain.commit(SESSION, { ...batch, author: { kind: "preparation" } })
    assert.ok(accepted.ok); if (!accepted.ok) return
    const actual = await t.core.domain.view(SESSION, { presented: false })
    assert.equal(actual.records[0].retired?.reason, "owner"); assert.equal(actual.records[0].retired?.rev, accepted.revision)
    // Deliberately wrong typed readback evidence; not a claim that Core produced
    // this alteration. All other transaction witnesses remain the real ones.
    const floor = createIcmV2Floor({ ...t.accounting, context: { ...t.core.domain, view: async (...args) => {
        const view = await t.core.domain.view(...args)
        return { ...view, records: view.records.map((record) => record.id === "stamp-root" ? { ...record,
            retired: { ...record.retired!, reason: wrong === "reason" ? "closure" as const : record.retired!.reason,
                rev: wrong === "revision" ? accepted.revision - 1 : record.retired!.rev } } : record) }
    } }, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    await floor.preRender({ ...t.f(), revision: accepted.revision })
    assert.equal(floor.facts(SESSION), undefined)
    assert.equal(t.slot.floor.offers[0].batches[0].accepted, undefined)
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

/** The three tests below pause the floor inside its basis read. The floor gives its quotes and that read
 * 100 ms of its own clock (floor.ts `remaining`), and the accounting checks them against its clock, so on a
 * loaded machine the floor could run out first, answer nothing and never reach the pause: the test then
 * hung until the 300 s timeout. Each test freezes both clocks, because budgets are not what it tests, and
 * fails at once if the floor finishes first. */
const frozen = () => 0
function reachesPause(paused: Promise<void>, floor: unknown): Promise<void> {
    return Promise.race([paused, Promise.resolve(floor).then((result) => {
        throw new Error(`the floor finished before its paused basis read: ${JSON.stringify(result)}`)
    })])
}

test("a superseded floor cannot publish its old offer after an admitted asynchronous basis read", async () => {
    const t = await setup({ accountingNow: frozen }); const op = await t.stage(); t.slot.queueBasis = null; t.slot.lastPolicyReadMs = 1
    let release!: () => void, entered!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve }), wait = new Promise<void>((resolve) => { release = resolve })
    const floor = createIcmV2Floor({ ...t.accounting, readBasis: async (...args) => {
        const basis = await t.accounting.readBasis(...args)
        // Review SHOULD F-1: the premise is an ADMITTED read; a null basis must fail, not pass vacuously.
        assert.ok(basis, "the paused read must admit a real basis"); entered(); await wait; return basis
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any, now: frozen })
    const pending = floor.floor(await t.inputFor())
    await reachesPause(ready, pending); await t.project("new_preparation", 1); release()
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
    // Native Core c79a12aab7 ContextPrepare.observe retains the LOAD revision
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
        if (LEGACY_BODY_COUNTER.countBatch(["{}", text]) - LEGACY_BODY_COUNTER.countBatch(["{}", notice]) === 1000) { body = text; break }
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
    t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "after_entry", [{ type: "text", text: "new measured response" }]))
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
    const floor = createIcmV2Floor({ ...t.accounting,
        quote: async (...args) => { calls++; return t.accounting.quote(...args) },
        tokenQuote: async (...args) => { calls++; return t.accounting.tokenQuote(...args) },
        readBasis: async (...args) => { calls++; return t.accounting.readBasis(...args) },
        context: { ...t.core.domain, view: async (...args) => { calls++; return t.core.domain.view(...args) } },
        getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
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
        const atX = await t.core.domain.view(SESSION, { presented: false })
        const heldAccounting = current.accounting
        await assert.rejects(() => t.accounting.reconcile(SESSION, atX, t.f().reading), /settlement is pending/)
        // The ICM writer is now barred. Retain the stale-publication adversary with
        // an actual Core write outside that gate, then observe only its accepted head.
        const newer = { ...decodeIcmV2State(offered.commit.state), checkpointEpoch: 99 }
        const written = await t.core.domain.commit(SESSION, { base: applied.revision,
            author: { kind: "preparation" }, records: [], state: encodeIcmV2State(newer) })
        assert.ok(written.ok); if (!written.ok) throw new Error("external Core control was refused")
        current.ownerState = newer; current.latestViewRevision = written.revision
        assert.equal(current.accounting, heldAccounting, "the declined ICM reconciliation published no accounting facts")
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
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.c, logger, now: frozen })
    await accounting.preRender(t.f()); await accounting.project({ ...t.f(), assistantMessageID: id("next"), attempt: 0, ...await t.shown() })
    const floor = createIcmV2Floor({ ...accounting, context, getSlot: () => t.slot, config: t.c, logger, now: frozen })
    const old = floor.floor(await t.inputFor()); await reachesPause(ready, old)
    const changed = await commitIcmV2StateRebased(t.core.domain, SESSION, { base: t.f().revision,
        author: { kind: "preparation" }, state: { ...t.slot.ownerState, checkpointEpoch: 99 },
        rebase: ({ state }) => ({ ...state, checkpointEpoch: 99 }) })
    assert.equal(changed.status, "committed"); if (changed.status !== "committed") return
    t.slot.ownerState = changed.state; t.slot.latestViewRevision = changed.revision
    observeStateOnlyAccountingCommit(t.slot, t.f().revision, { ok: true, revision: changed.revision })
    t.core.drive.append({ seq: t.core.drive.snapshot().clock + 1, message: decodeRow({ id: id("new_shell"), type: "synthetic", time: { created: 600 },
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

test("F3B a same-head superseded basis read cannot overwrite the next genuine preparation", async (ctx) => {
    const t = await setup(); await t.stage(); t.slot.queueBasis = null; t.slot.lastPolicyReadMs = 1
    let pause = false, entered!: () => void, release!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve }), wait = new Promise<void>((resolve) => { release = resolve })
    const context: ContextDomain = { ...t.core.domain, view: async (...args) => {
        const view = await t.core.domain.view(...args)
        if (pause && args[1]?.bodies) { pause = false; entered(); await wait }
        return view
    } }
    const logger = { debug() {}, info() {}, warn() {} } as any
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.c, logger, now: frozen })
    await accounting.preRender(t.f()); await accounting.project({ ...t.f(), assistantMessageID: id("next"), attempt: 0, ...await t.shown() })
    const admitted = await accounting.readBasis(t.slot, 10_000)
    assert.ok(admitted, "the unpaused reader must admit an actual basis before testing its publication fence")
    assert.equal(admitted.revision, t.f().revision)
    assert.equal(t.slot.queueBasis, admitted)
    assert.equal(t.slot.policy!.outputAuthority, admitted.policyGraph.graph)
    const head = admitted.revision, oldRequest = accounting.request(t.slot)!
    // The admitted read recorded its wall-clock cost; a loaded machine could make that exceed the floor's
    // budget and skip the read this test pauses. Its cost is not under test, as in the two tests above.
    t.slot.queueBasis = null; pause = true; t.slot.lastPolicyReadMs = 1
    const floor = createIcmV2Floor({ ...accounting, context, getSlot: () => t.slot, config: t.c, logger, now: frozen })
    const old = floor.floor(await t.inputFor()); await reachesPause(ready, old)
    t.core.drive.append({ seq: 6, message: decodeRow({ id: id("same_head_shell"), type: "synthetic", time: { created: 600 },
        text: 'The following shell command was executed by the user:\n<shell id="same-head" state="completed" command="echo hi">\nnew output\n</shell>',
        metadata: { source: "shell", shellID: "same-head", state: "completed" } }) })
    assert.equal((await t.core.domain.view(SESSION, { presented: false })).revision, head, "appending a genuine source row did not advance presentation authority")
    await accounting.preRender(t.f())
    await accounting.project({ ...t.f(), assistantMessageID: id("same_head_next"), attempt: 1, ...await t.shown() })
    const next = accounting.request(t.slot)!
    assert.notEqual(next, oldRequest); assert.equal(next.assistantMessageID, id("same_head_next")); assert.equal(next.attempt, 1)
    const fresh = await readPolicyView(context, SESSION, t.slot, t.c, logger)
    const owner = t.slot.ownerState, graph = t.slot.policy!.outputAuthority, spans = t.slot.shellResultSpans, population = t.slot.population
    assert.equal(fresh.basis.revision, head); assert.equal(t.slot.latestViewRevision, head); assert.equal(t.slot.accounting!.expectedRevision, head)
    assert.ok(spans.has(id("same_head_shell"))); assert.ok(fresh.basis.mapped.rowByID.has(id("same_head_shell")))
    assert.equal(t.slot.queueBasis, fresh.basis); assert.equal(graph, fresh.basis.policyGraph.graph)
    release(); assert.deepEqual(await old, {})
    assert.equal(t.slot.ownerState, owner); assert.equal(t.slot.policy!.outputAuthority, graph)
    assert.equal(t.slot.shellResultSpans, spans); assert.ok(t.slot.shellResultSpans.has(id("same_head_shell")))
    assert.equal(t.slot.population, population); assert.equal(t.slot.queueBasis, fresh.basis)
    assert.equal(accounting.request(t.slot), next); assert.equal(t.slot.latestViewRevision, head)
    ctx.diagnostic(JSON.stringify({ head, next: next.assistantMessageID, attempt: next.attempt, shell: id("same_head_shell") }))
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
    t.accounting.observeCommit(SESSION, packet, applied, t.f().reading!.seq); t.slot.latestViewRevision = applied.revision
    await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: { ...t.hooks, prepared: floor.prepared } })
    const callback = t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: applied.revision,
        boundary: t.f().model, request: (await t.shown()).request, floor: { mode: "late", accepted: "commit" } })
    await ready
    const successorSeq = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(successorSeq, "successor_result", [tool("call_successor", "new recoverable result ".repeat(1500))]))
    const facts = { ...t.f(), revision: applied.revision }
    await t.accounting.preRender(facts)
    await t.accounting.project({ ...facts, assistantMessageID: id("successor"), attempt: 1, ...await t.shown() })
    const next = await floor.floor({ ...await t.inputFor("prepare", 999999), tailSeq: successorSeq })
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

async function normalizedAcceptedFixture(mixedWithholding = false, qualifiedProjection = false, appliedInputs = false, actualLabels = false, modernReading = false) {
    const outgoing = { providerID: "openai", id: "gpt-6.1-sol" } as ReturnType<typeof facts>["model"]
    const t = await setup({ actualLabels, ...(qualifiedProjection || modernReading ? { model: outgoing } : {}) }), goal = id("predicate_goal")
    const summary = appliedInputs ? "Retained selected evidence. ".repeat(200) : "small selected summary A"
    t.c.tools.settings.appliedCallPlaceholders = appliedInputs
    // Isolate accepted queue normalization from A3's independently required residual withholding.
    if (!mixedWithholding) t.c.contextAwareness.overflowProtection.excludedTools = ["read"]
    if (mixedWithholding) {
        const older = await t.core.drive.floor(await t.inputFor())
        assert.equal(older.floor.accepted, "commit")
        await t.settle(older)
        // CP-ctx-090: with placeholders on, the extract-distill staged below targets call_body, the one output the older
        // floor left; a new recoverable output gives this floor something to withhold anew.
        if (appliedInputs) t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "extra", [tool("call_extra", "extra recoverable ".repeat(700))]))
    }
    // Revisions share the durable sequence (a mixed-withholding floor above already consumed some), so no literal row seqs.
    const goalSeq = t.core.drive.snapshot().clock + 1
    t.core.drive.append({ seq: goalSeq, message: decodeRow({ id: goal, type: "user", text: "important source goal ".repeat(1500), time: { created: 600 } }) })
    const stageSeq = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(stageSeq, "compress_stage", [tool("call_compress", "staged", "compress", { state: { status: "completed",
        input: { content: { startId: "msg0005", endId: "msg0005", summary } }, content: [{ type: "text", text: "staged" }] } })]))
    const readingSeq = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(readingSeq, "normalization_reading", [{ type: "text", text: "answer" }], modernReading ? { model: outgoing } : {}))
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("normalization_reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    t.core.drive.reading({ assistantMessageID: id("normalization_reading"), tokens: usage() })
    Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("normalization_reading"))! })
    if (qualifiedProjection) {
        // A genuine still-unmeasured B row is prepared BEFORE X. Its later usage
        // must price X in B, not erase the original A epoch or claim P was E.
        t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "late_qualified_reading", [], { model: outgoing }))
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("late_qualified_reading"), attempt: 0,
            revision: t.f().revision, boundary: outgoing, request: (await t.shown()).request })
    }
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
        authoredKey: authoredAt(current.basis.mapped, stageSeq, "call_compress") }).operation
    t.slot.queueBasis = current.basis
    // CP-ctx-090 D4: an overflow application never folds its compress call, so with placeholders on the floor's
    // applied-call transition comes from an extract-distill applied in the same queue (row 3's call_stage,
    // whose stored distillation is this text), which still gets CP-ctx-083's placeholder.
    if (appliedInputs) await t.stage("large staging text ".repeat(400))
    let a!: Awaited<ReturnType<typeof t.accounting.valueFloorApplication>>, b!: typeof a
    const floor = createIcmV2Floor({ ...t.accounting, valueFloorApplication: async (input, observe, guard) => {
        a = await t.accounting.valueFloorApplication(input, observe, guard)
        b = await t.accounting.valueFloorApplication({ ...input, finished: { graph: input.basis.policyGraph.graph,
            regions: input.basis.policyGraph.regions, state: t.slot.ownerState }, afterInputs: input.beforeInputs,
            effects: { ...input.effects, totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0 } }, undefined, guard)
        return a
    }, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger })
    const before = t.accounting.getFrame(SESSION)!, offered = await floor.floor({ ...await t.inputFor(), tailSeq: readingSeq })
    assert.ok(offered.commit?.records.some((record) => record.kind === "omit"), JSON.stringify(t.logs))
    assert.equal(offered.commit!.records.some((record) => (record.meta as any)?.kind === "withholding"), mixedWithholding)
    assert.notDeepEqual(a.delta, b.delta)
    assert.ok(a.state.stats.totalManageTokens > b.state.stats.totalManageTokens)
    const omit = offered.commit!.records.find((record) => record.kind === "omit")!
    assert.ok(omit.kind === "omit" && !omit.keep?.includes(goal))
    // Actual same-row keeper-predicate drift: body/identity/clock stay unchanged.
    // Core, not a forged view or altered packet, determines the new keep-only row.
    const stored = t.core.drive.snapshot().rows.find((row) => row.message.id === goal)!
    Object.assign(stored.message, { metadata: { source: "goal", goalID: "predicate-drift" } })
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit!, author: { kind: "preparation" } })
    assert.ok(accepted.ok && accepted.normalized?.length)
    if (!accepted.ok) throw new Error("normalization fixture was not accepted")
    const storedView = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const rawRows = await t.core.domain.bodies(SESSION, undefined, { presented: false }) as unknown as readonly StoredRow[]
    const mapped = mapRows(SESSION, rawRows, storedView.rows)
    return { t, goal, summary, counter, op, a, b, floor, before, offered, omit, accepted, storedView, rawRows, mapped }
}

function assertNormalizedReaderPartition(fixture: Awaited<ReturnType<typeof normalizedAcceptedFixture>>) {
    const { goal, omit, storedView, rawRows, mapped } = fixture
    const decoded = readRecordHistory(storedView, mapped).graph.records.find((record) => record.kind === "exact-compress")!
    assert.ok(decoded.kind === "exact-compress")
    if (decoded.kind !== "exact-compress") return
    assert.deepEqual(decoded.removableMessageIds, [])
    assert.deepEqual(decoded.retainedMessageIds, [goal])
    assert.deepEqual(decoded.selectedSourceMessageIds, [goal])
    assert.deepEqual(decoded.omittedMessageIds, [])
    // Reader-contract negatives, not claims that Core accepted these altered views.
    const currentKeeperOnly = { ...storedView, commits: storedView.commits.map((commit) => ({ ...commit, normalized: [] })) }
    assert.doesNotThrow(() => readRecordHistory(currentKeeperOnly, mapped), "Core's current keep-only fact also proves the mandate without a receipt")
    const withoutCurrentKeeper = { ...storedView, rows: storedView.rows.map((row) => row.id === goal ? { ...row, keepOnly: false } : row) }
    const remap = (view: typeof storedView) => mapRows(SESSION, rawRows, view.rows)
    assert.doesNotThrow(() => readRecordHistory(withoutCurrentKeeper, remap(withoutCurrentKeeper)), "the durable receipt survives goal-newness changes")
    const explicitOnly = { ...withoutCurrentKeeper, commits: storedView.commits.map((commit) => ({ ...commit, normalized: [] })) }
    const missingO = (error: any) => error?.detail?.includes("missing from omittedMessageIds") === true
    assert.throws(() => readRecordHistory(explicitOnly, remap(explicitOnly)), missingO, "explicit keep alone proves no mandate")
    const wrongRevision = { ...withoutCurrentKeeper, commits: storedView.commits.map((commit) => ({ ...commit, revision: commit.revision + 100 })) }
    assert.throws(() => readRecordHistory(wrongRevision, remap(wrongRevision)), missingO)
    const wrongRecord = { ...withoutCurrentKeeper, commits: storedView.commits.map((commit) => ({ ...commit,
        normalized: commit.normalized?.map((item) => ({ ...item, record: "another-omit" })) })) }
    assert.throws(() => readRecordHistory(wrongRecord, remap(wrongRecord)), missingO)
    const wrongUnit = { ...storedView, records: storedView.records.map((entry) => entry.id === omit.id ? { ...entry, unit: "other-unit" } : entry) }
    assert.throws(() => readRecordHistory(wrongUnit, mapped), missingO)
    const wrongCoverage = { ...storedView, records: storedView.records.map((entry) => entry.id === omit.id ?
        { ...entry, record: { ...omit, intervals: [{ lo: 1, hi: 1 }] } } : entry) }
    assert.throws(() => readRecordHistory(wrongCoverage, mapped), missingO, "a keeper outside this unit's omission coverage cannot be intersected out of D")
    const activeO = { ...storedView, records: storedView.records.map((entry) => entry.id === omit.id ? { ...entry, targets: [goal] } : entry) }
    const intersects = readRecordHistory(activeO, mapped).graph.records.find((record) => record.kind === "exact-compress")!
    assert.ok(intersects.kind === "exact-compress" && intersects.removableMessageIds.includes(goal) && !intersects.retainedMessageIds.includes(goal),
        "a Core mandate never subtracts D while active O still targets it")
    const oldO = { ...storedView.records.find((entry) => entry.id === omit.id)!, id: "prior-active-O", unit: undefined,
        targets: [goal], record: { ...omit, id: "prior-active-O", unit: undefined } }
    assert.throws(() => readRecordHistory({ ...storedView, records: [...storedView.records, oldO] }, mapped), missingO,
        "a prior active omission cannot be intersected away to make D valid")
    assert.doesNotThrow(() => readRecordHistory({ ...storedView, records: [...storedView.records, oldO] }, mapped, 0, storedView.records),
        "the historical reader uses Core's applicable population for the separate active-O check")
}

test("R81 reader Core-mandated keep safety net is narrow and preserves historical D/O refusals", async () => {
    assertNormalizedReaderPartition(await normalizedAcceptedFixture())
})

test("R81 actual management-only correction retains older WH and disables only the accepted revision's new WH", async () => {
    const { t, accepted, storedView, counter } = await normalizedAcceptedFixture(true)
    const withholding = storedView.records.filter((entry) => !entry.retired && (entry.meta as any)?.kind === "withholding")
    assert.ok(withholding.some((entry) => entry.createdSeq < accepted.revision))
    assert.ok(withholding.some((entry) => entry.createdSeq === accepted.revision))
    const before = structuredClone(storedView.records), valued = await t.accounting.revalue(SESSION, storedView, accepted.revision)
    const delta = decodeAccountingDelta(valued.delta, counter.profileId)!
    assert.ok(delta.raw!.total > 0, "actual whole-transaction relief includes real new withholding")
    assert.equal(delta.management!.total, -30, "management alone retains the goal and adds its real summary")
    assert.equal(valued.state.stats.totalManageTokens, 0, "WH relief is not management credit")
    assert.deepEqual((await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })).records, before)
})

test("CP-ctx-094 C-4: a normalized floor commit reports what the ACCEPTED queue recovered, whose sign can differ from the proposal's", async () => {
    const { t, floor, counter, offered, accepted, storedView } = await normalizedAcceptedFixture(true)
    const proposed = decodeAccountingDelta(offered.commit!.delta, counter.profileId)!
    assert.ok(proposed.management!.total > 0, "premise: the proposal removed content")
    await floor.preRender({ ...t.f(), revision: storedView.revision })
    const receipt = floor.facts(SESSION)?.acceptedReceipts.find((entry) => entry.revision === accepted.revision)
    assert.ok(receipt?.queueApplied, "the accepted floor commit applied the queue")
    // The accepted correction's queue-only change as its own guard credits it (R81 above: the queue alone adds 30), not
    // the proposal's, nor the whole revision's, which counts withholding.
    assert.equal(receipt!.queueApplied!.totalDelta, -30)
    const text = buildOverflowDirectiveText(t.slot.policy!, t.c, "refuse")
    assert.match(text, /\(1 operation, no capacity recovered\) was applied first/)
    assert.doesNotMatch(text, /tokens recovered/)
})

// CP-ctx-094 C-4 (r6 review B1, B2, S1): the r6 reviewer's scenes (scratch `ctx094-r6-de6315/verify.mjs`), kept as gates.
const cp094Model = { providerID: "openai", id: "gpt-6.1-sol" } as ReturnType<typeof facts>["model"]
const cp094Logger = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } } as any

/** R81's shape on a reasoning-crediting route: one removable goal is kept at commit time (normalized) or not (counts-
 *  only), another old row still goes. Bytes, counter and membership are fixed; only the reading's total varies. A
 *  `closed` arm adds a long summary under an active reset, so the accepted queue grows the context and completes it. */
async function cp094Normalized(total: number, mode: "normalized" | "counts-only" | "closed" = "normalized") {
    const t = await setup({ model: cp094Model, now: () => 0, produceReadingAfterEnrollment: true,
        rows: [
            { seq: 1, message: decodeRow({ id: id("review_owner"), type: "user", text: "Consider the evidence", time: { created: 100 } }) },
            { seq: 2, message: decodeRow({ id: id("review_goal"), type: "user", text: "Consider this goal before applying the review", time: { created: 200 } }) },
            raw(3, "review_body", [{ type: "text", text: "Source analysis held for verification. ".repeat(400) }], { model: cp094Model }),
            raw(4, "reading", [{ type: "text", text: "Prior answer" }], { model: cp094Model, tokens: usage(total) }),
        ] })
    const goal = id("review_goal"), body = id("review_body")
    const state = t.slot.policy!
    t.c.protectedUserMessages = false; t.c.tools.settings.appliedCallPlaceholders = false
    t.c.contextAwareness.stepProtection = 0; t.c.stepProtection.enabled = false
    t.c.contextAwareness.overflowProtection.excludedTools = ["read", "grep", "compress"]
    const stageSeq = t.core.drive.snapshot().clock + 1
    const summary = "Verified the relevant source analysis and preserved its conclusion.".repeat(mode === "closed" ? 460 : 1)
    t.core.drive.append(raw(stageSeq, "review_stage", [tool("call_review_stage", "staged", "compress", {
        state: { status: "completed", input: { topic: "Evidence", content: { startId: "msg0002", endId: "msg0003", summary } },
            content: [{ type: "text", text: "staged" }] },
    })], { model: cp094Model }))
    await t.project("review_request")
    state.contextAwareness.managementPhaseActive = true
    if (mode === "closed") { state.resetActive = true; state.phaseReason = "capacity-threshold" }
    const current = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, cp094Logger)
    assert.equal(current.basis.view.rows.find((r) => r.id === goal)!.keepOnly, false)
    const ordinary = activeOrdinaryCounter(state)
    stageOperation(state, { tool: "compress", anchorMessageId: goal, expandedSummary: summary,
        consumedBlockIds: [], manageableToolIds: [], manageableMessageIds: [goal, body], preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] }, guardCurrentTurn: false,
        newSummaryTokens: ordinary.count(summary), liveRemoved: 2000, plannedDelta: 1000, origins: new Map(),
        authoredKey: authoredAt(current.basis.mapped, stageSeq, "call_review_stage") } as any)
    t.slot.queueBasis = current.basis
    const floor = createIcmV2Floor({ ...t.accounting, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: cp094Logger, now: () => 0 })
    const before = t.accounting.getFrame(SESSION)!
    const offered = await floor.floor({ ...await t.inputFor("late", mode === "counts-only" ? 0 : before.figure,
        mode === "counts-only" ? { input: 100100, limit: 100000, unit: "tokens" } : undefined), tailSeq: stageSeq })
    assert.ok(offered.commit?.records.length, JSON.stringify(t.logs))
    assert.equal(offered.commit.records.some((record) => (record.meta as any)?.kind === "withholding"), false)
    if (mode !== "counts-only") Object.assign(t.core.drive.snapshot().rows.find((r) => r.message.id === goal)!.message,
        { metadata: { source: "goal", goalID: "review-keeper" } })
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok && !!accepted.normalized?.length === (mode !== "counts-only"), JSON.stringify(accepted))
    const view = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const corrected = mode !== "counts-only" ? await t.accounting.revalue(SESSION, view, accepted.revision) : undefined
    const delta = decodeAccountingDelta(corrected ? corrected.delta : offered.commit.delta)!
    const scope = delta.scopes!.find((v) => v.assistantMessageID === id("reading"))!
    assert.ok(scope?.removal)
    const rawTotal = delta.management!.total
    const counted = guardRemovalApplication(total + scope.restoration!.before, scope.beforePost!, scope.removal!)
    assert.equal(delta.raw!.total, rawTotal, "premise: no new withholding, so whole and queue-only raw are identical")
    assert.ok((mode === "closed" ? rawTotal <= 0 : rawTotal > 0) && scope.removal.pre.removed.reasoning === 0)
    if (mode !== "counts-only") assert.ok(view.rows.some((r) => r.id === goal && r.keepOnly), "premise: the normalized keeper survived")
    await floor.preRender({ ...t.f(), revision: view.revision })
    const receipt = floor.facts(SESSION)!.acceptedReceipts.find((r) => r.revision === accepted.revision)!
    const text = buildOverflowDirectiveText(state, t.c, "refuse")
    return { raw: rawTotal, credited: counted.preDelta + counted.postDelta, degraded: counted.degraded,
        reported: receipt.queueApplied?.totalDelta, completedReset: receipt.queueApplied?.completedReset, text }
}

test("CP-ctx-094 C-4 normalized, reasoning-crediting route: the figure is the queue's own credited change, not its raw change", async () => {
    const low = await cp094Normalized(80), high = await cp094Normalized(10_000)
    assert.equal(low.raw, high.raw, "premise: the same accepted change")
    assert.ok(low.credited < 0 && low.degraded, `premise: an 80-token reading contradicts the debit (${low.credited})`)
    assert.equal(low.reported, low.credited)
    assert.match(low.text, /\(1 operation, no capacity recovered\) was applied first/)
    assert.ok(high.credited > 0)
    assert.equal(high.reported, high.credited)
    assert.match(high.text, /\(1 operation, ~\S+ tokens recovered\) was applied first/)
})

test("CP-ctx-094 C-4 counts-only, reasoning-crediting route: the figure is the guard's credit, not the raw total the inherited selector spends", async () => {
    const low = await cp094Normalized(80, "counts-only"), high = await cp094Normalized(10_000, "counts-only")
    assert.equal(low.raw, high.raw, "premise: the same change")
    assert.ok(low.raw > 0 && low.credited < 0 && low.degraded, "premise: a positive raw change whose debit the reading contradicts")
    assert.ok(low.reported !== null && low.reported! <= 0, `nothing credited, nothing reported recovered (${low.reported})`)
    assert.match(low.text, /\(1 operation, no capacity recovered\) was applied first/)
    assert.ok(high.reported !== null && high.reported! > 0, `the uncontradicted debit is credited (${high.reported})`)
    assert.match(high.text, /\(1 operation, ~\S+ tokens recovered\) was applied first/)
})

test("CP-ctx-094 C-4 closed phase: a reset the queue completed without a gain does not say the queue recovered capacity", async () => {
    const closed = await cp094Normalized(10_000, "closed")
    assert.equal(closed.completedReset, true, "premise: the accepted queue completed the reset")
    assert.match(closed.text, /no capacity recovered/)
    assert.doesNotMatch(closed.text, /already recovered capacity/)
    assert.match(closed.text, /The management phase had closed; if recovering capacity would serve, enter management as your mode and configuration provide\./)
})

/** F3's real anchor-removing valuation: the queue removes the measured reading row and its write argument. The two
 *  arms have equal usage totals and identical bytes; only the reading's visible output (C-1's coverage) differs. */
async function cp094Anchor(withCoverage: boolean) {
    const arg = { filePath: "trial.txt", content: Array.from({ length: 800 }, (_, i) => "line " + i + " explains evidence value " + (i * 7919 % 10007)).join("\n") }
    const measured = withCoverage ? 9000 : 0, total = 10000
    const t = await setup({ model: cp094Model, now: () => 0, produceReadingAfterEnrollment: true, rows: [
        { seq: 1, message: decodeRow({ id: id("review_anchor_goal"), type: "user", text: "Consider retained evidence", time: { created: 100 } }) },
        raw(2, "review_anchor_left", [{ type: "text", text: "Earlier source analysis. ".repeat(4500) }], { model: cp094Model }),
        raw(3, "reading", [tool("call_review_write", "Wrote the file", "write", { state: { status: "completed", input: arg,
            content: [{ type: "text", text: "Wrote the file" }] } })],
            { model: cp094Model, finish: "tool-calls", tokens: { ...usage(total), input: total - measured, output: measured } }),
    ] })
    const state = t.slot.policy!
    t.c.manageNotification = "off"
    t.c.protectedUserMessages = false; t.c.tools.settings.appliedCallPlaceholders = false
    t.c.contextAwareness.stepProtection = 0; t.c.stepProtection.enabled = false
    Object.assign(t.c.contextAwareness.overflowProtection, { excludedTools: ["grep", "compress", "write"], safetyMargin: 0, operationalRoom: 2500 })
    const later = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(later, "review_anchor_spare", [tool("call_review_spare", "A later permitted piece of evidence. ".repeat(1000))], { model: cp094Model }))
    state.contextAwareness.managementPhaseActive = true
    await t.project("review_anchor_stage_request")
    const bridge = recordsToolBridge(t.core.domain, () => t.slot, t.c, cp094Logger, {
        select: t.accounting.select, valueApplication: t.accounting.valueApplication, revalue: t.accounting.revalue, applied: t.accounting.applied,
    })
    await bridge.readPolicyView(SESSION)
    const lRef = state.messageRefs.byRawId.get(id("review_anchor_left")), rRef = state.messageRefs.byRawId.get(id("reading"))
    assert.ok(lRef && rRef)
    const args = { topic: "Earlier analysis", content: { startId: lRef, endId: rRef, summary: "Retained source points; the details remain in records." } }
    const stageSeq = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(stageSeq, "review_anchor_stage", [tool("call_review_anchor_stage", "queued", "compress", {
        state: { status: "completed", input: structuredClone(args), content: [{ type: "text", text: "queued" }] },
    })], { model: cp094Model }))
    const context: ManageToolContext = { client: { session: { messages: async () => { throw new Error("unexpected SDK read") } } } as any,
        getState: () => state, logger: cp094Logger, config: t.c, workingDirectory: "", ...bridge }
    await observeTestReadingRequest(state, id("review_anchor_stage"), { providerId: cp094Model.providerID, modelId: cp094Model.id, apiModelId: cp094Model.id })
    const staged = await createCompressTool(context).execute(args, { sessionID: SESSION, messageID: id("review_anchor_stage"), callID: "call_review_anchor_stage",
        agent: "build", directory: "", worktree: "", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
    assert.match(String(staged), /Queued compress/)
    const seen = new Map<string, ApplicationCountingObservation>()
    const floor = createIcmV2Floor({ ...t.accounting, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: cp094Logger, now: () => 0,
        valueFloorApplication: (input, observe, current) => t.accounting.valueFloorApplication(input, (after) => {
            seen.set(after.delta.counter!, after); observe?.(after)
        }, current) })
    await t.project("review_anchor_floor")
    const before = t.accounting.getFrame(SESSION)!
    const covered = before.projection?.anchorInputCovered ?? 0
    assert.equal(before.reading?.tokens.output, measured)
    assert.equal(covered > 0, withCoverage, "premise: C-1 covers the argument only where the reading reports it as output")
    const offered = await floor.floor({ ...await t.inputFor("late", before.figure), tailSeq: stageSeq })
    const quoted = seen.get(before.counter.kind)!
    assert.ok(quoted && quoted.view.anchorIndex < 0, "premise: the queue removes the exact measured anchor")
    assert.ok(offered.commit?.records.length, JSON.stringify(t.logs))
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok && !accepted.normalized?.length, JSON.stringify(accepted))
    const view = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    await floor.preRender({ ...t.f(), revision: view.revision })
    const receipt = floor.facts(SESSION)!.acceptedReceipts.find((r) => r.revision === accepted.revision)!
    return { covered, reported: receipt.queueApplied?.totalDelta,
        withholds: offered.commit.records.filter((r) => (r.meta as any)?.kind === "withholding").length }
}

test("CP-ctx-094 C-1/C-4 anchor removal: C-1's add-back is not queue relief; with and without coverage the floor reports and withholds alike", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const covered = await cp094Anchor(true), plain = await cp094Anchor(false)
        assert.ok(covered.covered > 0 && plain.covered === 0)
        assert.equal(covered.reported, plain.reported, "the add-back does not change what the queue recovered")
        assert.ok(plain.reported !== null && plain.reported! <= 0, `premise: the queue alone recovers nothing here (${plain.reported})`)
        assert.ok(plain.withholds > 0, "premise: the floor still needs withholding")
        assert.equal(covered.withholds, plain.withholds, "and C-1's coverage does not let it skip that withholding")
    } finally { restore() }
})

test("R81 cold BEFORE Y must lower unsupported credited removal before publication", async () => {
    const { t, storedView } = await normalizedAcceptedFixture()
    assert.equal(decodeIcmV2State(storedView.state).stats.totalManageTokens, 4475)
    const loaded = await loadIcmV2State(t.core.domain, SESSION, storedView)
    assert.equal(loaded.state.stats.totalManageTokens, 0, "the cold-before-Y bootstrap is an outstanding requirement, not cold-after-Y proof")
    assert.equal(loaded.state.accumulationAnchor, 7030, "cold repair preserves the real 3000 work, not merely corrected statistics")
    assert.equal(10030 - loaded.state.accumulationAnchor!, 3000)
})

for (const modern of [false, true])
test(`R81 correction currency census: accepted ${modern ? "modern" : "legacy"} E uses only its own descriptor; missing modern E never falls back`, async () => {
    const { t, accepted, storedView, counter } = await normalizedAcceptedFixture(false, false, false, false, modern)
    assert.equal(counter.profileId, modern ? "o200kBaseLiteral" : "legacy-claude2")
    const state = t.slot.policy!, registry = state.ordinaryCounters
    let legacyCalls = 0, ownCalls = 0, unavailable = false
    const observed = (selected: typeof counter) => Object.freeze({ ...selected,
        count(text: string) { selected.profileId === registry.legacy.profileId ? legacyCalls++ : ownCalls++; return selected.count(text) },
        countBatch(texts: string[]) { selected.profileId === registry.legacy.profileId ? legacyCalls++ : ownCalls++; return selected.countBatch(texts) },
    })
    state.ordinaryCounters = { ...registry, legacy: observed(registry.legacy),
        resolveDescriptor: (descriptor) => {
            if (unavailable && descriptor.profileId === counter.profileId) return null
            const selected = registry.resolveDescriptor(descriptor)
            return selected ? observed(selected) : null
        } }
    try {
        const value = await t.accounting.revalue(SESSION, storedView, accepted.revision)
        assert.equal(decodeAccountingDelta(value.delta)!.counter, counter.profileId)
        if (modern) {
            assert.ok(ownCalls > 0, "real accepted-revision valuation invoked the modern counter")
            assert.equal(legacyCalls, 0, "modern correction does not add a second Claude-2 count")
            unavailable = true
            const before = t.core.drive.snapshot(), stats = structuredClone(state.stats)
            await assert.rejects(t.accounting.revalue(SESSION, storedView, accepted.revision),
                /ordinary body counter for the accepted epoch is unavailable/)
            assert.equal(legacyCalls, 0, "missing primary E cannot borrow legacy arithmetic")
            assert.deepEqual(state.stats, stats)
            assert.deepEqual(t.core.drive.snapshot(), before, "unavailable correction dispatches no write")
        } else {
            assert.ok(legacyCalls > 0, "this original E genuinely belongs to the legacy arithmetic")
            assert.equal(ownCalls, 0, "no modern ordinary currency is invented for the accepted legacy epoch")
        }
    } finally { state.ordinaryCounters = registry }
})

test("R81 original E differs from qualified P: cold settles supported E and later bound B usage reprices missing P", async () => {
    const { t, accepted, storedView, counter, before } = await normalizedAcceptedFixture(false, true)
    assert.equal(counter.profileId, "legacy-claude2")
    assert.equal(before.counter.kind, "o200kBaseLiteral", "real measured-base projection selects outgoing Q, not reading E")
    const original = decodeAccountingDelta(storedView.commits.find((c) => c.revision === accepted.revision)!.delta)!
    assert.ok(original.currencies?.find((price) => price.counter === before.counter.kind)?.body,
        "the actual producer stores the qualified counterpart's descriptor, not just its name")
    let unavailable = true
    const h = await servicesHarness((config) => Object.assign(config, t.c), {
        snapshot: t.core.drive.snapshot(), reading: t.f().reading, model: t.f().model,
        wrapCounters: (registry) => ({ ...registry, resolveDescriptor: (body) =>
            unavailable && body.profileId === before.counter.kind ? null : registry.resolveDescriptor(body) }),
    })
    try {
        await assert.doesNotReject(h.prepare(t.f().reading),
            "supported primary E must settle even when historical P is unavailable")
        const settled = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        const y = settled.commits.find((c) => (c.delta as any)?.correctsRevision === accepted.revision)!
        assert.ok(y, "unavailable historical P does not prevent primary E/statistics settlement")
        assert.equal(decodeIcmV2State(settled.state).stats.totalManageTokens, 0)
        assert.equal(decodeAccountingDelta((y.delta as any).value, before.counter.kind), null)
        assert.equal(accountingPriceIndex(h.owner.sessions.get(SESSION)!.accounting!, before.counter.kind).has(accepted.revision), false)
        unavailable = false
        h.core.drive.reading({ assistantMessageID: id("late_qualified_reading"), tokens: usage(20000) })
        const late = (await h.core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("late_qualified_reading"))!
        assert.ok(late.revision! < accepted.revision, "actual before-X binding survives late arrival of B usage")
        const f = await h.prepare(late), presented = h.core.drive.present({}, f.model), host = loadA3HostConversion()
        const converted = host.convert(presented.rows.map((r) => r.message), h.core.drive.snapshot().rows.map((r) => r.message), presented.labels, f.model)
        const final = host.finish(converted.messages, presented.labels, converted.sources)
        await h.services.accounting.project({ ...f, assistantMessageID: id("qualified_continuation"), attempt: 0,
            request: request(final.messages), sources: final.sources })
        const entry = h.owner.sessions.get(SESSION)!, indexed = accountingPriceIndex(entry.accounting!, before.counter.kind)
        assert.ok(indexed.has(accepted.revision), "the actual current-counter kernel reprices accepted r-1/r on demand")
        assert.ok(entry.accounting!.commits.get(accepted.revision)!.valuations?.some((price) => price.counter === before.counter.kind))
        assert.equal(entry.policy!.stats.totalManageTokens, 0, "occupancy repair invents no management credit")
        assert.equal(settled.commits.filter((c) => (c.delta as any)?.correctsRevision === accepted.revision).length, 1)
    } finally { await h.close() }
})

for (const fault of ["asset", "epoch", "scope", "AP"] as const)
test(`R81 producer-fault correction refuses incomplete original ${fault} proof before Y`, async () => {
    const { t, accepted, storedView } = await normalizedAcceptedFixture(false, false, true)
    const value = await t.accounting.revalue(SESSION, storedView, accepted.revision), delta: any = structuredClone(value.delta)
    assert.ok(delta.inputTransitions.length, "the actual AP planner produced a priced input transition")
    if (fault === "asset") delta.body.assetId += ":other"
    if (fault === "epoch") delta.management.epoch += ":other"
    if (fault === "scope") delta.scopes = []
    if (fault === "AP") delta.inputTransitions = []
    const operation = beginIcmApplication(t.core.domain, SESSION, t.slot), before = t.core.drive.snapshot()
    try {
        await assert.rejects(settleIcmV2Normalization(t.core.domain, SESSION, { view: storedView, revision: accepted.revision,
            author: { kind: "preparation" }, operation, revalue: async () => ({ ...value, delta }) }), /does not cover its original/)
        assert.deepEqual(t.core.drive.snapshot(), before, "a mutation of the genuine valuation result never dispatches Y")
    } finally { operation.finish() }
})

test("R81 price selection and pending admission use the SAME latest correction, not an older matching price", async () => {
    const { t, accepted, storedView } = await normalizedAcceptedFixture(false, false, true)
    const value = await t.accounting.revalue(SESSION, storedView, accepted.revision), good = value.delta as AccountingDelta
    const correction = (revision: number, delta: AccountingDelta) => ({ revision, authorKind: "preparation" as const,
        authorMessageID: storedView.commits.at(-1)!.authorMessageID, authorSeq: 8, deltaStale: false,
        delta: { correctsRevision: accepted.revision, value: delta } })
    // Reader-contract mutation, not a claim that Core produced an invalid Y.
    const commits = [...storedView.commits, correction(storedView.revision + 1, good),
        correction(storedView.revision + 2, { ...good, inputTransitions: [] })]
    assert.ok(good.inputTransitions?.length)
    assert.equal(accountingPriceIndex({ commits: new Map(commits.map((c) => [c.revision, c])) }).has(accepted.revision), false)
    const view = { ...storedView, commits }
    assert.deepEqual(pendingIcmV2Normalizations(view, { ...value.state, normalizationsAdoptedThrough: accepted.revision }).map((c) => c.revision), [accepted.revision])
})

test("R81 atomic Y stale retry recomputes state AND delta while preserving the real competing writer", async () => {
    const { t, accepted, storedView } = await normalizedAcceptedFixture(), operation = beginIcmApplication(t.core.domain, SESSION, t.slot)
    let writes = 0, revalues = 0
    const context: ContextDomain = { ...t.core.domain, commit: async (sid, batch) => {
        if (writes++ === 0) {
            const competing = decodeIcmV2State(storedView.state)
            const result = await t.core.domain.commit(sid, { base: storedView.revision, author: { kind: "operator" }, records: [],
                state: encodeIcmV2State({ ...competing, checkpointEpoch: 33 }) })
            assert.ok(result.ok)
        }
        return t.core.domain.commit(sid, batch)
    } }
    try {
        const settled = await settleIcmV2Normalization(context, SESSION, { view: storedView, revision: accepted.revision,
            author: { kind: "preparation" }, operation, revalue: async (view, revision) => { revalues++; return t.accounting.revalue(SESSION, view, revision) } })
        assert.equal(writes, 2); assert.equal(revalues, 2)
        const final = await t.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.equal(decodeIcmV2State(final.state).checkpointEpoch, 33)
        assert.deepEqual((final.commits.at(-1)!.delta as any).value, settled.value.delta)
        assert.equal(decodeIcmV2State(final.state).stats.totalManageTokens, 0)
        assert.equal(final.commits.filter((c) => (c.delta as any)?.correctsRevision === accepted.revision).length, 1)
    } finally { operation.finish() }
})

test("CP-103 R6 (review r5 finding 6): a lost receipt is recovered only in the enrollment its write was composed in", async () => {
    for (const arm of ["control: same enrollment", "a same-owner return before the reread"] as const) {
        const { t, accepted, storedView } = await normalizedAcceptedFixture(), operation = beginIcmApplication(t.core.domain, SESSION, t.slot)
        let lost = true
        const context: ContextDomain = { ...t.core.domain, commit: async (sid, batch) => {
            const result = await t.core.domain.commit(sid, batch)
            if (lost && result.ok) {
                lost = false
                if (arm !== "control: same enrollment") {
                    assert.ok(await t.core.drive.handover(), "Core handed the session over")
                    assert.equal(await t.core.drive.enroll(t.f()), true, "and returned it to ICM")
                }
                throw new Error("the acknowledgment was lost")
            }
            return result
        } }
        try {
            const settle = settleIcmV2Normalization(context, SESSION, { view: storedView, revision: accepted.revision,
                author: { kind: "preparation" }, operation, revalue: (view, revision) => t.accounting.revalue(SESSION, view, revision) })
            if (arm === "control: same enrollment") {
                const settled = await settle
                assert.ok(settled.revision > accepted.revision, "control: the landed correction is recovered")
            } else await assert.rejects(settle, /acknowledgment was lost/, "never paired with the next enrollment's head")
        } finally { operation.finish() }
    }
})

test("CP-103 A2 (review r6 finding 3): a stale-base recovery pairs a correction only with a head of the enrollment it was composed in", async () => {
    for (const arm of ["control: same enrollment", "a same-owner return after the peer's correction"] as const) {
        const { t, accepted, storedView } = await normalizedAcceptedFixture(), operation = beginIcmApplication(t.core.domain, SESSION, t.slot)
        let peer: { revision: number } | undefined
        const context: ContextDomain = { ...t.core.domain, commit: async (sid, batch) => {
            if (!peer) {
                // A peer ICM controller writes the same correction first; this writer's base is then stale.
                const result = await t.core.domain.commit(sid, batch)
                assert.ok(result.ok, "the peer's correction lands")
                peer = result
                if (arm !== "control: same enrollment") {
                    const mark = await t.core.drive.handover()
                    assert.ok(mark, "Core handed the session over")
                    assert.equal(await t.core.drive.enroll(t.f()), true, "and returned it to ICM")
                    // Another controller of the new enrollment stored the reset, so no reset is owed at the rebase.
                    const returned = await t.core.domain.view(sid, { presented: false })
                    assert.ok((await t.core.domain.commit(sid, { base: returned.revision, author: { kind: "preparation" }, records: [],
                        state: encodeIcmV2State({ ...decodeIcmV2State(returned.state), compactionProcessedSeq: mark!.boundary.seq }) } as any)).ok)
                }
                return { ok: false, rejected: [{ code: "stale-base" }] } as any
            }
            return t.core.domain.commit(sid, batch)
        } }
        try {
            const settle = settleIcmV2Normalization(context, SESSION, { view: storedView, revision: accepted.revision,
                author: { kind: "preparation" }, operation, revalue: (view, revision) => t.accounting.revalue(SESSION, view, revision) })
            if (arm === "control: same enrollment") {
                const settled = await settle
                assert.equal(settled.revision, peer!.revision, "control: the peer's correction is recovered on the stale base")
                continue
            }
            await assert.rejects(settle, /ended enrollment/, "the batch stops: no receipt from one enrollment with a base from another")
        } finally { operation.finish() }
    }
})

test("R81 lifecycle before preparation keeps effective-E work coherent through context, growth and second restart", async () => {
    const { t, accepted } = await normalizedAcceptedFixture()
    let h = await servicesHarness((config) => Object.assign(config, t.c), { snapshot: t.core.drive.snapshot(), reading: t.f().reading })
    try {
        // First settle Y through the real owner. Later instances have no current preparation.
        await h.prepare(t.f().reading)
        for (let restart = 0; restart < 2; restart++) {
            const snapshot = h.core.drive.snapshot(); await h.close()
            let heads = 0
            const origins: string[] = []
            h = await servicesHarness((config) => Object.assign(config, t.c), { snapshot, reading: t.f().reading,
                wrapView: (view) => (...args) => { if (!args[1]?.bodies) { heads++; origins.push(new Error().stack!) }; return view(...args) } })
            heads = 0; origins.length = 0
            await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
            const entry = h.owner.sessions.get(SESSION)!
            assert.ok(entry.policy!.accumulationNeedsDerive, "lifecycle has no counted preparation yet")
            const f = await h.prepare(t.f().reading), host = loadA3HostConversion(), presented = h.core.drive.present({}, f.model)
            const converted = host.convert(presented.rows.map((r) => r.message), h.core.drive.snapshot().rows.map((r) => r.message), presented.labels, f.model)
            const event = h.event(`cold_lifecycle_${restart}`); event.messages = converted.messages
            await h.driver.context(event)
            const final = host.finish(event.messages, presented.labels, converted.sources)
            await h.services.accounting.project({ ...f, revision: entry.accounting!.expectedRevision,
                assistantMessageID: event.assistantMessageID!, attempt: 0, request: request(final.messages), sources: final.sources })
            assert.equal(entry.policy!.stats.totalManageTokens, 0)
            assert.equal(entry.policy!.accumulationNeedsDerive, false)
            assert.equal(entry.policy!.contextAwareness.lastTokenCount! - entry.policy!.accumulationCounter, 7030)
            assert.equal(decodeIcmV2State(h.core.drive.snapshot().state).accumulationAnchor, 7030)
            if (restart === 0) assert.equal(entry.policy!.accumulationCounter, 3000)
            assert.ok(heads <= 2, `R87 combined lifecycle + first preparation used ${heads} metadata-head reads: ${origins.join("\n")}`)
            const before = { heads, count: entry.policy!.contextAwareness.lastTokenCount!, work: entry.policy!.accumulationCounter }
            await h.prepare(t.f().reading)
            assert.equal(heads, before.heads, "unchanged ordinary preparation adds zero metadata-head reads")
            h.core.drive.append(raw(h.core.drive.snapshot().clock + 1, `cold_growth_${restart}`, [{ type: "text", text: "subsequent positive work ".repeat(40) }]))
            await h.prepare(t.f().reading)
            const grown = h.event(`cold_growth_context_${restart}`)
            const grownView = h.core.drive.present({}, f.model)
            grown.messages = host.convert(grownView.rows.map((r) => r.message), h.core.drive.snapshot().rows.map((r) => r.message), grownView.labels, f.model).messages
            await h.driver.context(grown)
            assert.ok(entry.policy!.accumulationCounter > before.work)
            assert.equal(entry.policy!.contextAwareness.lastTokenCount! - entry.policy!.accumulationCounter, 7030)
            assert.equal(h.core.drive.snapshot().commits.filter((c) => (c.delta as any)?.correctsRevision === accepted.revision).length, 1)
        }
    } finally { await h.close() }
})

test("R81 lifecycle before pending Y publishes nothing; first real preparation settles then publishes", async () => {
    const { t, accepted } = await normalizedAcceptedFixture()
    const h = await servicesHarness((config) => Object.assign(config, t.c), { snapshot: t.core.drive.snapshot(), reading: t.f().reading })
    try {
        await assert.rejects(Promise.resolve(h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })), /normalization must settle/)
        assert.equal(h.owner.sessions.has(SESSION), false)
        assert.equal(h.core.drive.snapshot().commits.some((c) => (c.delta as any)?.correctsRevision === accepted.revision), false)
        await h.prepare(t.f().reading)
        assert.equal(h.owner.sessions.get(SESSION)!.policy!.accumulationCounter, 3000)
    } finally { await h.close() }
})

test("R81 lifecycle cold work remains owed after a real post-count AP operand failure and retries", async () => {
    const { t } = await normalizedAcceptedFixture(false, false, true)
    let h = await servicesHarness((config) => Object.assign(config, t.c), { snapshot: t.core.drive.snapshot(), reading: t.f().reading })
    try {
        await h.prepare(t.f().reading)
        const snapshot = h.core.drive.snapshot(), anchor = decodeIcmV2State(snapshot.state).accumulationAnchor
        await h.close()
        let failures = 0
        h = await servicesHarness((config) => Object.assign(config, t.c), { snapshot, reading: t.f().reading,
            wrapBodies: (bodies) => (...args) => {
                const live = h.owner.sessions.get(SESSION)?.policy
                // The AP operand is the extract-distill call's row (CP-ctx-090 D4: the compress call is not folded).
                if (failures === 0 && live?.accumulationNeedsDerive === false && args[1]?.includes(id("stage"))) {
                    failures++
                    throw new Error("post-count AP operand temporarily unavailable")
                }
                return bodies(...args)
            } })
        await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
        await assert.rejects(h.prepare(t.f().reading), /post-count AP operand/)
        assert.equal(failures, 1, "the genuine targeted AP pull ran AFTER preparation consumed the raw-count flag")
        assert.equal(h.owner.sessions.get(SESSION)!.policy!.accumulationNeedsDerive, true)
        await h.prepare(t.f().reading)
        const policy = h.owner.sessions.get(SESSION)!.policy!
        assert.equal(policy.accumulationNeedsDerive, false)
        assert.equal(policy.contextAwareness.lastTokenCount! - policy.accumulationCounter, anchor)
    } finally { await h.close() }
})

test("R81 no-scope exception is recovery-only: ordinary application and T0 pricing still refuse without a base", async () => {
    const t = await setup({ noReading: true }), logger: any = { debug() {}, info() {}, warn() {} }
    const read = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, logger), counter = activeOrdinaryCounter(t.slot.policy!)
    const input = { basis: read.basis, finished: { graph: read.basis.policyGraph.graph, regions: read.basis.policyGraph.regions,
        state: t.slot.ownerState }, counter: { kind: counter.profileId, count: (text: string) => counter.count(text), countBatch: (texts: string[]) => counter.countBatch(texts) },
        beforeInputs: [], afterInputs: [], effects: { representation: "bound-real" as const, totalDelta: 0, preAnchorDelta: 0,
            postAnchorDelta: 0, credit: 0, perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() } }
    const before = t.core.drive.snapshot()
    await assert.rejects(t.accounting.valueApplication(input), /no usable reading\/prepared scope/)
    await assert.rejects(t.accounting.valueFloorApplication(input), /no usable reading\/prepared scope/)
    assert.deepEqual(t.core.drive.snapshot(), before)
    const projected = (await t.project()).result
    assert.ok(projected.figure > 0, "R88 counts the request without inventing an application scope")
    assert.equal(t.slot.policy!.nextRequestEstimate!.count, projected.figure)
    assert.equal(await t.accounting.policyFigure(SESSION, (await t.shown()).request), projected.figure)
})

/** Real public compress stages the operation used by BOTH F2 application paths.
 * Records are Core inputs; neither a hand-built graph nor a fabricated bound is used. */
async function queuedWithholding() {
    const t = await setup({ noNext: true }), state = t.slot.policy!
    t.c.manageNotification = "off"; t.c.contextAwareness.stepProtection = 0
    t.c.stepProtection.enabled = false; t.c.tools.settings.appliedCallPlaceholders = false
    t.c.contextAwareness.overflowProtection.safetyMargin = 0
    t.c.contextAwareness.overflowProtection.operationalRoom = 100
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    await t.project()
    const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession: () => logger }
    // A second item in the same row and a separate parent must survive independently.
    const row = t.core.drive.snapshot().rows.find((row) => row.seq === 2)!.message as any
    row.content.push(tool("call_other", "other recoverable evidence ".repeat(600)))
    const wh = (name: string, parent = "body", call = "call_body"): CoreRecord => ({
        id: name, kind: "replace", field: "tool.output", target: { messageID: id(parent), callID: call },
        recoverable: true, value: buildOverflowReplacementNotice(call, { tool: "read", tier: "rerun-safe", estimatedTokens: 5000 }),
        meta: { v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: 5000, counter: "claude2" },
    })
    const seed = async (records: CoreRecord[], extra: object = {}) => {
        const view = await t.core.domain.view(SESSION, { presented: false })
        const result = await t.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records, ...extra })
        assert.ok(result.ok, JSON.stringify(result))
    }
    await seed([wh("retired"), wh("other_item", "spare", "call_other")])
    await seed([wh("masked")], { retire: ["retired"] })
    await seed([wh("w1")], { supersede: [{ by: "w1", ids: ["masked"] }] })
    const retainedTail = t.core.drive.snapshot().clock + 1
    t.core.drive.append(raw(retainedTail, "retained_tail", [{ type: "text", text: "before retirement" }]))
    t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "retiring_tail", [{ type: "text", text: "retire W1" }]))
    await seed([], { retire: ["w1"] })
    t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "withholding_tail", [{ type: "text", text: "withhold again" }]))
    await seed([wh("w2")], { supersede: [{ by: "w2", ids: ["masked"] }] })
    await t.core.drive.revert(retainedTail)
    const revived = await t.core.domain.view(SESSION, { presented: false, bodies: true })
    assert.ok(revived.records.find((r) => r.id === "w1" && !r.retired && !r.masked))
    assert.ok(revived.records.find((r) => r.id === "w2" && !r.retired && !r.masked))
    assert.ok(revived.records.find((r) => r.id === "masked")?.masked)
    const valued: Array<{ input: Parameters<typeof t.accounting.valueApplication>[0]; value: RecordApplicationValued }> = []
    const batches: Parameters<ContextDomain["commit"]>[1][] = []
    const domain: ContextDomain = { ...t.core.domain, commit: async (sid, batch) => {
        batches.push(structuredClone(batch)); return t.core.domain.commit(sid, batch)
    } }
    const bridge = recordsToolBridge(domain, () => t.slot, t.c, logger, {
        select: t.accounting.select, revalue: t.accounting.revalue,
        valueApplication: async (input) => { const value = await t.accounting.valueApplication(input); valued.push({ input, value }); return value },
        applied: t.accounting.applied,
    })
    const ctx: ManageToolContext = { config: t.c, logger, getState: () => state, workingDirectory: "", ...bridge,
        client: { session: { messages: async () => { throw new Error("F2 must not use SDK history") } }, tui: { showToast: async () => {} } } as any }
    const invoke = (name: string, callID: string) => ({ sessionID: SESSION, messageID: id(name), callID,
        agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} }) as any
    state.contextAwareness.managementPhaseActive = true
    await bridge.readPolicyView(SESSION)
    const ref = state.messageRefs.byRawId.get(id("body"))!
    assert.ok(ref)
    const args = { topic: "F2 actual queued recovery", content: { startId: ref, endId: ref, summary: "Retained F2 evidence." } }
    const stage = t.core.drive.snapshot().rows.find((row) => row.seq === 3)!.message as any
    stage.content[0].name = "compress"; stage.content[0].state.input = structuredClone(args)
    const identity = { providerId: "test", modelId: "model", apiModelId: "model" }
    await observeTestReadingRequest(state, id("stage"), identity)
    assert.match(String(await createCompressTool(ctx).execute(args, invoke("stage", "call_stage"))), /Queued compress/)
    assert.equal(state.stagedOps.length, 1)
    return { ...t, state, logger, bridge, ctx, invoke, identity, valued, batches }
}

test("F2 public compress/execute retires all eligible siblings before valuation and the original bound installs once", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const t = await queuedWithholding()
        t.core.drive.append(raw(t.core.drive.snapshot().clock + 1, "execute", [tool("call_execute", "", "execute-management", {
            state: { status: "running", input: {}, metadata: {} }, time: { created: 800 },
        })], { time: { created: 800 } }))
        const sent = await t.project("execute")
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("execute"), attempt: 0,
            revision: t.f().revision, boundary: t.f().model, request: sent.request })
        await observeTestReadingRequest(t.state, id("execute"), t.identity)
        assert.match(String(await createExecuteTool(t.ctx).execute({}, t.invoke("execute", "call_execute"))), /Executed: 1 op/)
        assert.equal(t.valued.length, 1, "one whole-view value precedes the one accepted installation")
        const { input, value } = t.valued[0]
        assert.deepEqual(new Set(input.finished.withholding?.retire), new Set(["w1", "w2"]))
        const views = renderApplicationViews(input, t.state, t.c, t.logger)
        assert.ok(JSON.stringify(views.before).includes("ICM withheld"))
        assert.equal(views.after.some((m) => m.info.id === id("body")), false)
        assert.deepEqual(new Set(t.batches[0].retire), new Set(["w1", "w2"]), "masked/retired/other-item keys are not explicit retirements")
        assert.equal(t.state.stagedOps.length, 0)
        assert.equal(t.state.lastManagementSucceeded, true)
        assert.ok(value.effects.credit > 0)
        assert.equal(t.state.stats.totalManageTokens, value.effects.credit)
        assert.equal(t.state.overflowWithheldCallIds.has("call_body"), false, "inspect the installer before another reader can repair it")
        const stored = await t.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.deepEqual(t.state.stats, decodeIcmV2State(stored.state).stats)
        assert.ok(stored.records.find((r) => r.id === "other_item" && !r.retired && !r.masked))
        // Retiring its superseders can unmask the older record in Core. The
        // original masked entry was excluded from THIS writer's retirement set.
        assert.equal(stored.records.find((r) => r.id === "masked")?.retired, undefined)
    } finally { restore() }
})

for (const reject of [false, true]) test(`F2 T0 initial retirement and independent fallback (${reject ? "rejected primary" : "accepted primary"})`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const t = await queuedWithholding(), op = t.state.stagedOps[0]
        let offered: Awaited<ReturnType<OwnerHooks["floor"]>>, valuations = 0
        const floor = createIcmV2Floor({ ...t.accounting, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger: t.logger,
            valueFloorApplication: async (input, observe, current) => {
                valuations++
                assert.deepEqual(new Set(input.finished.withholding?.retire), new Set(["w1", "w2"]), "T0 plans the complete retirement before its initial value")
                return t.accounting.valueFloorApplication(input, observe, current)
            } })
        const hooks: OwnerHooks = { ...t.hooks, floor: async (input) => {
            offered = await floor.floor(input)
            return !reject || !offered.commit ? offered : { ...offered, commit: { ...offered.commit,
                records: [...offered.commit.records, { id: "invalid_primary", kind: "replace", field: "tool.output",
                    target: { messageID: id("absent"), callID: "absent" }, value: "rejected" }] } }
        }, preRender: async (f) => { await floor.preRender(f); await t.accounting.preRender(f) },
            prepared: async (f) => { await floor.prepared(f); await t.accounting.prepared(f) } }
        await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks })
        await t.project()
        const before = t.accounting.getFrame(SESSION)!
        const result = await t.core.drive.floor(await t.inputFor())
        assert.equal(result.floor.accepted, reject ? "fallback" : "commit")
        assert.ok(valuations > 0)
        assert.deepEqual(new Set(offered!.commit!.retire), new Set(["w1", "w2"]))
        assert.equal(offered!.fallback!.retire, undefined)
        assert.equal(decodeIcmV2State(offered!.fallback!.state).stats.totalManageTokens, 0)
        const stored = await t.core.domain.view(SESSION, { presented: false, bodies: true })
        for (const name of ["w1", "w2"]) assert.equal(!!stored.records.find((r) => r.id === name)?.retired, !reject)
        await floor.preRender({ ...t.f(), revision: stored.revision })
        await t.project()
        assert.equal(t.state.stagedOps.includes(op), reject)
        assert.equal(t.state.stats.totalManageTokens, decodeIcmV2State(stored.state).stats.totalManageTokens)
        assert.equal(floor.facts(SESSION)!.acceptedReceipts[0].tier0Applied, !reject)
        if (reject) {
            assert.equal(t.state.stats.totalManageTokens, 0)
            const shown = await t.core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model })
            assert.ok(JSON.stringify(shown.find((row) => row.id === id("body"))).includes("ICM withheld"), "fallback starts from the unmodified WH basis, not the queued summary")
            const mass = (view: typeof before.view) => { const price = applicationPrice(t.state, view.messages, before.counter, applicationPartition(view.messages)); return price.pre + price.post }
            const fallback = decodeAccountingDelta(offered!.fallback!.delta, before.counter.kind)!
            assert.equal(fallback.raw!.total, mass(before.view) - mass(t.accounting.getFrame(SESSION)!.view),
                "fallback's stored relief equals its own original-to-accepted presentation, not the rejected primary's view")
        }
    } finally { restore() }
})

for (const outcome of ["accepted", "accepted-then-thrown", "rejected-then-retried"] as const)
test(`R81 actual cold owner publishes only settled K8: ${outcome}`, async () => {
    const { t, accepted } = await normalizedAcceptedFixture()
    let attempts = 0
    const h = await servicesHarness((config) => Object.assign(config, t.c), {
        snapshot: t.core.drive.snapshot(), reading: t.f().reading,
        wrapCommit: (commit) => async (...args) => {
            if ((args[1].delta as any)?.correctsRevision !== accepted.revision) return commit(...args)
            attempts++
            assert.equal(h.owner.sessions.has(SESSION), false, "Y precedes first policy publication")
            if (outcome === "rejected-then-retried" && attempts === 1)
                return { ok: false, rejected: [{ code: "not-owner" }] } // Controlled rejection; retry uses real Core.
            const result = await commit(...args)
            if (outcome === "accepted-then-thrown" && attempts === 1) throw new Error("lost Y receipt after genuine Core acceptance")
            return result
        },
    })
    try {
        if (outcome === "rejected-then-retried") {
            await assert.rejects(h.prepare(t.f().reading))
            assert.equal(h.owner.sessions.has(SESSION), false)
        }
        await h.prepare(t.f().reading)
        const entry = h.owner.sessions.get(SESSION)!
        assert.ok(entry)
        assert.equal(entry.ownerState.stats.totalManageTokens, 0)
        assert.equal(entry.ownerState.accumulationAnchor, 7030)
        assert.equal(entry.policy!.stats.totalManageTokens, 0)
        assert.equal(entry.policy!.accumulationCounter, 3000, "first cold publication retains the pre-application work")
        const durable = await h.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        assert.equal(durable.commits.filter((commit) => (commit.delta as any)?.correctsRevision === accepted.revision).length, 1)
        const before = attempts
        await h.prepare(t.f().reading)
        assert.equal(attempts, before, "repeated preparation never writes the first correction again")
    } finally { await h.close() }
})

test("R81 floor receipt read must reserve settlement before its first await, not only before Y", async () => {
    const { t, storedView } = await normalizedAcceptedFixture()
    let entered!: () => void, release!: () => void, writes = 0
    const reading = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<void>((resolve) => { release = resolve })
    const context: ContextDomain = { ...t.core.domain,
        view: async (...args) => { const view = await t.core.domain.view(...args); entered(); await held; return view },
        commit: (...args) => { writes++; return t.core.domain.commit(...args) },
    }
    const floor = createIcmV2Floor({ ...t.accounting, context, getSlot: () => t.slot, config: t.c, logger: { debug() {}, info() {} } as any })
    const normalizing = Promise.resolve(floor.preRender({ ...t.f(), revision: storedView.revision })).then(() => undefined, (error) => error)
    await reading
    const loaded = await loadIcmV2State(t.core.domain, SESSION, storedView)
    try {
        await commitIcmV2State(context, SESSION, { base: storedView.revision, author: { kind: "operator" },
            state: { ...loaded.state, checkpointEpoch: loaded.state.checkpointEpoch + 1 } })
    } catch { /* A completed settlement or a pre-Core decline are the permitted outcomes. */ }
    const beforeRelease = writes
    release()
    await normalizing
    assert.equal(beforeRelease, 0, "a real later K8 writer must not enter Core while the normalized receipt read is outstanding")
})

test("R81 accepted revalue owns writable products and leaves live policy, inputs and numeric proofs untouched", async () => {
    const { t, storedView, accepted } = await normalizedAcceptedFixture()
    const snapshot = () => structuredClone({ owner: t.slot.ownerState, facts: t.slot.accounting,
        graph: t.slot.policy!.outputAuthority, manage: t.slot.policy!.manage, stats: t.slot.policy!.stats,
        context: t.slot.policy!.contextAwareness, tools: t.slot.policy!.toolParameters,
        refs: t.slot.policy!.messageRefs, profiles: t.slot.policy!.countedProfileIds,
        projectionProfiles: t.slot.policy!.countedProjectionBasisIds,
        withheld: t.slot.policy!.overflowWithheldCallIds, regions: t.slot.policy!.overflowWithheldRegionKeys })
    const before = snapshot(), input = structuredClone(storedView)
    const value = await t.accounting.revalue(SESSION, storedView, accepted.revision)
    assert.deepEqual(Object.keys(value).sort(), ["delta", "effects", "state"])
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(storedView, input)
    assert.ok(value.effects.acceptedProducts)
    // Cost fix D4: output-authority graphs are immutable values (shared with valuations, raised by
    // replacement), so ownership is proved by identity, not by writing into the products: the
    // accepted graph shares no object with the installed one.
    const graph = value.effects.acceptedProducts.outputAuthority, live = t.slot.policy!.outputAuthority
    const objects = (root: unknown) => { const out = new Set<object>(), visit = (node: unknown) => {
        if (!node || typeof node !== "object" || out.has(node)) return
        out.add(node)
        if (node instanceof Map) for (const [key, item] of node) { visit(key); visit(item) }
        else if (node instanceof Set) for (const item of node) visit(item)
        else for (const item of Object.values(node)) visit(item)
    }; visit(root); return out }
    const installed = objects(live)
    assert.ok(graph.records.length > 0, "the accepted products carry the graph this check is about")
    assert.deepEqual([...objects(graph)].filter((node) => installed.has(node)), [], "accepted products do not alias installed authority")
    assert.deepEqual(snapshot(), before)
})

test("NORMALIZED accepted A repairs changed model-visible mass, not the distinguishable last-valued alternative B", async () => {
    const fixture = await normalizedAcceptedFixture()
    assertNormalizedReaderPartition(fixture)
    const { t, goal, summary, counter, op, floor, before, offered, accepted, storedView } = fixture
    const revalued = await t.accounting.revalue(SESSION, storedView, accepted.revision)
    assert.equal(decodeAccountingDelta(revalued.delta, counter.profileId)!.raw!.total, -30)
    assert.equal(decodeAccountingDelta(revalued.delta, before.counter.kind)!.raw!.total, -84)
    assert.equal(revalued.state.stats.totalManageTokens, 0, "revision A, not last-valued B, supplies the correction")
    const actual = await t.shown()
    assert.ok(actual.request.messages.some((message) => message.id === goal), "the newly keep-only selected row survives")
    assert.ok(JSON.stringify(actual.request.messages).includes(summary), "the carrier is still added: this is not a semantic-no-op packet")
    const repairBasis = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    await floor.preRender({ ...t.f(), revision: accepted.revision })
    const repaired = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const repairs = repaired.commits.filter((commit) => (commit.delta as any)?.correctsRevision === accepted.revision)
    assert.equal(repairs.length, 1, "R81 writes exactly one atomic state-plus-delta correction before the second projection")
    assert.equal(repaired.commits.length, repairBasis.commits.length + 1)
    assert.deepEqual(repaired.records, repairBasis.records, "normalization repair adds, retires and supersedes no presentation record")
    assert.deepEqual(repaired.template, repairBasis.template, "normalization repair does not change the label template")
    const repairedState = decodeIcmV2State(repaired.state)
    assert.equal(repairedState.stats.totalManageTokens, 0)
    assert.equal(repairedState.accumulationAnchor, 7030)
    assert.ok(repairedState.normalizationsAdoptedThrough >= accepted.revision)
    await t.accounting.preRender({ ...t.f(), revision: accepted.revision })
    await t.accounting.project({ ...t.f(), revision: accepted.revision, assistantMessageID: id("normalized_final"), attempt: 0, ...actual })
    const after = t.accounting.getFrame(SESSION)!
    const ordinary = { kind: counter.profileId, count: (text: string) => counter.count(text), countBatch: (texts: string[]) => counter.countBatch(texts) }
    const mass = (view: typeof before.view, c: typeof ordinary) => { const n = applicationPrice(t.slot.policy!, view.messages, c, applicationPartition(view.messages)); return n.pre + n.post }
    const actualE = mass(before.view, ordinary) - mass(after.view, ordinary)
    const actualP = mass(before.view, before.counter) - mass(after.view, before.counter)
    assert.ok(actualE < 0 && actualP < 0, "the normalized A grows by its real summary, rather than removing the selected goal")
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, 10030, "the ordinary E count includes the actual 30-unit growth")
    assert.equal(t.slot.policy!.accumulationAnchor, 7030)
    assert.equal(t.slot.policy!.accumulationCounter, 3000, "repair preserves work already accumulated")
    const coldLoaded = await loadIcmV2State(t.core.domain, SESSION, repaired)
    const coldBefore = restorePolicyHistory(coldLoaded.state, SESSION)
    assert.equal(coldBefore.stats.totalManageTokens, 0)
    assert.equal(coldBefore.accumulationAnchor, 7030, "a cold restart retains the corrected effective token anchor")
    await floor.preRender({ ...t.f(), revision: accepted.revision })
    await t.accounting.preRender({ ...t.f(), revision: accepted.revision })
    assert.equal((await t.core.domain.view(SESSION, { presented: false })).commits.length, repaired.commits.length,
        "repeat observation does not debit statistics again or write a duplicate correction")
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
    const nextSeq = t.core.drive.snapshot().clock + 1 // the durable clock also counts commit revisions, not just rows
    t.core.drive.append(raw(nextSeq, "normalization_cover", [{ type: "text", text: "covered corrected presentation" }]))
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("normalization_cover"), attempt: 0,
        revision: final.revision, boundary: t.f().model, request: (await t.shown()).request })
    t.core.drive.reading({ assistantMessageID: id("normalization_cover"), tokens: usage(10030) })
    const covering = (await t.core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("normalization_cover"))!
    assert.equal(covering.revision, final.revision)
    const coveredFacts = { ...t.f(), revision: final.revision, reading: covering }
    await floor.preRender(coveredFacts); await t.accounting.preRender(coveredFacts)
    await t.accounting.project({ ...coveredFacts, assistantMessageID: id("after_normalization_cover"), attempt: 0, ...await t.shown() })
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, 10030)
    assert.equal(t.slot.policy!.stats.totalManageTokens, 0)
    assert.equal((await t.core.domain.view(SESSION, { presented: false })).commits.length, final.commits.length,
        "a first covering bound reading neither recreates the old credit nor repeats its correction")
})

for (const tier0 of [false, true]) for (const restored of [false, true])
test(`3B actual floor whole-tool pricing: ${tier0 ? "T0+WH" : "WH-only"}, ${restored ? "retired output" : "no restoration"}`, async (ctx) => {
    const t = await setup({ body: tier0 ? "managed material ".repeat(40) : "tiny", spare: "probe", now: () => 0 })
    t.c.tools.settings.appliedCallPlaceholders = false
    t.c.contextAwareness.overflowProtection.safetyMargin = 0
    t.c.contextAwareness.overflowProtection.operationalRoom = 500
    // A real incumbent route selection, not a fixture character counter wearing
    // a tokenizer's kind. The accepted ordinary epoch remains legacy-claude2.
    Object.assign(t.f(), { model: { ...t.f().model, id: "claude-floor-unqualified" } })
    await t.project("whole_probe")
    const initial = t.accounting.getFrame(SESSION)!, ordinary = activeOrdinaryCounter(t.slot.policy!)
    assert.equal(ordinary.profileId, "legacy-claude2")
    assert.equal(initial.counter.kind, "claude2x1.35")
    const e: OverflowTokenCounter = { kind: ordinary.profileId, count: (text) => ordinary.count(text), countBatch: (texts) => ordinary.countBatch(texts) }
    const counters = [e, initial.counter], input = { filePath: "fixture.txt", offset: 7 }, inputText = JSON.stringify(input)
    const sparePart = (view: typeof initial.view) => view.messages.flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.callID === "call_spare") as any
    const suffix = sparePart(initial.view).state.metadata.icmFloorSuffix as string
    // setup.shown() does not lower Core's label plan. Keep its no-label boundary
    // stable rather than manufacturing an alleged native label render here.
    assert.equal(suffix, "")
    // Bounded search in the INSTALLED counters; no floor calls in the search.
    // The JSON input remains nonempty and identical on both sides of the seam.
    const prefixes = ["", " ", "\n", "  ", "source", "[", "\t"], endings = ["", " ", "\n"]
    let fixture: { body: string; notice: string; margins: { kind: string; field: number; whole: number;
        oldField: number; newField: number; oldWhole: number; newWhole: number }[] } | undefined, searched = 0
    search: for (const prefix of prefixes) for (const ending of endings) {
        const body = prefix + "recoverable output ".repeat(250) + ending
        const notice = buildOverflowReplacementNotice("call_spare", { tool: "read", tier: "rerun-safe", estimatedTokens: initial.counter.count(body) })
        const margins = counters.map((counter) => {
            const oldField = counter.count(body + suffix), newField = counter.count(notice + suffix)
            const oldWhole = counter.countBatch([inputText, body + suffix]), newWhole = counter.countBatch([inputText, notice + suffix])
            return { kind: counter.kind, field: oldField - newField, whole: oldWhole - newWhole, oldField, newField, oldWhole, newWhole }
        })
        searched++
        if (margins.some((margin) => margin.field !== margin.whole)) { fixture = { body, notice, margins }; break search }
    }
    assert.ok(fixture, `no nonadditive margin found in ${searched}/${prefixes.length * endings.length} installed-counter fixtures; not a universal identity proof`)
    // Set the actual stored producer row BEFORE capturing the canonical request;
    // neither that request nor its counting view is patched for valuation.
    const stored = t.core.drive.snapshot().rows.find((row) => row.message.id === id("spare"))!
    Object.assign(stored.message, raw(2, "spare", [tool("call_spare", fixture.body, "read", { state: { status: "completed", input,
        content: [{ type: "text", text: fixture.body }] } })]).message)
    if (restored) {
        const head = await t.core.domain.commit(SESSION, { base: t.f().revision, author: { kind: "preparation" }, records: [{
            id: "whole_priced_head", kind: "replace", field: "tool.output", target: { messageID: id("spare"), callID: "call_spare" }, value: "measured head",
        }] })
        assert.ok(head.ok); if (!head.ok) throw new Error("restoration head was not accepted")
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
            revision: head.revision, boundary: t.f().model, request: (await t.shown()).request })
        Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("reading"))! })
        await t.core.drive.retire(["whole_priced_head"])
    }
    await t.project("whole_before")
    if (tier0) await t.stage("short")
    const before = t.accounting.getFrame(SESSION)!, cut = before.reading!
    const canonical = structuredClone(before.request.messages), counted = structuredClone(before.view.messages)
    type Quote = NonNullable<Awaited<ReturnType<typeof t.accounting.quote>>>
    const quotes = new Map<string, { counter: OverflowTokenCounter; quote: Quote; base: number }>(), t0 = new Map<string, Quote>()
    const floor = createIcmV2Floor({ ...t.accounting, quote: async (slot, counter, remaining, current) => {
        const quote = await t.accounting.quote(slot, counter, remaining, current)
        if (quote) quotes.set(counter.kind, { counter, quote,
            base: readingCount(cut) - creditAfterReading(t.slot.accounting!, cut, counter.kind).pre })
        return quote
    }, valueFloorApplication: (value, observe, current) => t.accounting.valueFloorApplication(value, (after) => {
        t0.set(after.delta.counter!, after); observe?.(after)
    }, current), context: t.core.domain, getSlot: () => t.slot, config: t.c, now: () => 0,
        logger: { debug() {}, info() {} } as any })
    const floorInput = await t.inputFor("late", before.figure)
    assert.equal(floorNeed(floorInput, t.c, t.f().capacity.input), 500)
    const offered = await floor.floor(floorInput)
    assert.ok(offered.commit)
    assert.deepEqual(before.request.messages, canonical, "floor planning never mutates the canonical request")
    assert.deepEqual(before.view.messages, counted, "floor planning never mutates the retained counting view")
    const records = offered.commit.records, withholding = records.filter((record) => (record.meta as any)?.kind === "withholding")
    assert.equal(withholding.length, 1)
    assert.ok(withholding[0].kind === "replace" && withholding[0].field === "tool.output")
    assert.equal(withholding[0].target.callID, "call_spare")
    assert.equal(withholding[0].value, fixture.notice)
    assert.equal(records.some((record) => (record.meta as any)?.kind === "tool"), tier0, "actual v1 T0 compiler participation")
    assert.equal(records.some((record) => (record.meta as any)?.kind === "applied-call"), false, "PH planning is off")
    assert.equal(t0.size, tier0 ? 2 : 0)
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const view = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    assert.deepEqual(view.commits.at(-1)!.delta, offered.commit.delta, "compare the actual stored delta, not only the offered quote")
    await t.project("whole_after")
    const after = t.accounting.getFrame(SESSION)!, actual = sparePart(after.view)
    assert.deepEqual(actual.state.input, input)
    assert.equal(actual.state.output, fixture.notice + suffix, "presented Core readback retains the same actual suffix exactly once")
    const results = [...quotes.values()].map(({ counter, quote, base }) => {
        const restore = tier0 ? t0.get(counter.kind)!.restoration : quote.restoration
        const partition = applicationPartition(before.view.messages, cut, after.view.messages)
        const priced = priceApplicationChange(t.slot.policy!, before.view.messages, after.view.messages, counter, partition, restore, base)
        const delta = decodeAccountingDelta(view.commits.at(-1)!.delta, counter.kind)!
        assert.ok(delta.raw)
        assert.equal(delta.raw.total, (t0.get(counter.kind)?.delta.raw?.total ?? 0) + fixture.margins.find((margin) => margin.kind === counter.kind)!.whole,
            "stored RAW includes the independently counted complete input/output contribution, not a correlated pricer-only oracle")
        assert.equal(priced.guard.degraded, false, "the discrepancy is not an exhausted-base clamp")
        assert.deepEqual(delta.restoration, priced.delta.restoration, "identical actual restoration domain and clamps")
        if (restored) assert.ok(priced.delta.restoration!.before > priced.delta.restoration!.after && priced.delta.restoration!.after > 0,
            "the actual content-change retirement supplies nonzero R72 operands on both sides")
        else assert.deepEqual(delta.restoration, { before: 0, after: 0 }, "the no-retirement control has no restoration")
        if (tier0) {
            const management = priceApplicationChange(t.slot.policy!, before.view.messages, t0.get(counter.kind)!.view.messages,
                counter, applicationPartition(before.view.messages, cut, t0.get(counter.kind)!.view.messages), restore, base)
            assert.deepEqual(t0.get(counter.kind)!.delta.raw, management.delta.raw, "the actual T0 observation agrees with the whole-view pricer")
            if (counter.kind === e.kind) assert.equal(delta.management!.total, management.delta.raw.total, "WH adds no management credit")
        }
        return { counter: counter.kind, raw: delta.raw, wholeRaw: priced.delta.raw,
            reading: { pre: delta.pre, post: delta.post }, wholeReading: { pre: priced.delta.pre, post: priced.delta.post },
            restoration: priced.delta.restoration, before: { pre: priced.before.pre, post: priced.before.post },
            after: { pre: priced.after.pre, post: priced.after.post }, t0: t0.get(counter.kind)?.delta.raw }
    })
    assert.equal(results.length, 2, "both selected E and P counters reached the actual floor")
    ctx.diagnostic(JSON.stringify({ searched, prefix: fixture.body.slice(0, fixture.body.indexOf("recoverable")), ending: fixture.body.slice(-2),
        input, suffix, notice: fixture.notice, margins: fixture.margins, cut, results, finalCounter: after.counter.kind, finalFigure: after.figure }))
    assert.deepEqual(results.map(({ counter, raw, reading }) => ({ counter, raw, reading })),
        results.map(({ counter, wholeRaw, wholeReading }) => ({ counter, raw: wholeRaw, reading: wholeReading })),
        "actual accepted floor RAW and R72 deltas must equal shared whole-tool pricing in each SAME counter")
})

// Shared public tools/accounting/Core path. Mixed cases classify real goal rows
// at creation; only the drift case changes metadata after compilation.
type PublicCommit = Parameters<ContextDomain["commit"]>[1]
type PublicResult = Awaited<ReturnType<ContextDomain["commit"]>>
type PublicCommitObserver = (batch: PublicCommit, next: () => Promise<PublicResult>, context: ContextDomain, entry: RecordsSession) => Promise<PublicResult>

// f7c5b175's actual A3 inputs/staging, using this file's existing Core/kernel adapter.
// This does not reproduce the unmerged C5 notice driver or its host converter.
for (const route of ["unknown", "qualified-GPT"] as const)
test(`A3 component residual recovery ${route}: actual queued relief cannot strand an eligible spare`, async (ctx) => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const model = (route === "qualified-GPT" ? { providerID: "openai", id: "gpt-6.1-sol" } : facts().model) as ReturnType<typeof facts>["model"]
        const readTool = (call: string, text: string) => tool(call, text, "read", { state: { status: "completed",
            input: { path: "evidence.ts" }, content: [{ type: "text", text }] } })
        const t = await setup({ noNext: true, model, produceReadingAfterEnrollment: true, rows: [
            { seq: 1, message: decodeRow({ id: id("goal"), type: "user", text: "Investigate the evidence", time: { created: 100 } }) },
            raw(2, "body", [{ type: "text", text: "Read primary evidence" }, readTool("call_body", "primary recoverable evidence ".repeat(500))], { model, finish: "tool-calls" }),
            raw(3, "spare", [readTool("call_spare", "secondary recoverable evidence ".repeat(600))], { model, finish: "tool-calls" }),
            raw(4, "reading", [{ type: "text", text: "findings" }], { model, tokens: usage(), finish: "tool-calls" }),
        ] })
        t.c.tools.settings.appliedCallPlaceholders = false; t.c.contextAwareness.stepProtection = 0; t.c.stepProtection.enabled = false
        t.c.contextAwareness.overflowProtection.safetyMargin = 8000; t.c.contextAwareness.overflowProtection.operationalRoom = 12000
        Object.assign(t.f().capacity, { input: 12000, ceiling: 12000 })
        const log: any = { debug() {}, info() {}, warn() {}, error() {}, forSession: () => log }
        const bridge = recordsToolBridge(t.core.domain, () => t.slot, t.c, log, { select: t.accounting.select,
            valueApplication: t.accounting.valueApplication, revalue: t.accounting.revalue, applied: t.accounting.applied })
        const prepare = async (name: string) => {
            const sent = await t.project(name)
            await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0,
                revision: t.f().revision, boundary: model, request: sent.request })
            return sent
        }
        await prepare("reading"); await prepare("address_seed"); await prepare("address_stage")
        t.slot.policy!.contextAwareness.managementPhaseActive = true
        const args = { topic: "primary evidence", content: { startId: "msg0001", endId: "msg0001", summary: "The primary evidence establishes the needed facts." } }
        const stageSeq = t.core.drive.snapshot().clock + 1
        t.core.drive.append(raw(stageSeq, "address_stage", [tool("call_address_stage", "staged", "compress", { state: { status: "completed", input: args,
            content: [{ type: "text", text: "staged" }] } })], { model, finish: "tool-calls" }))
        const tools: ManageToolContext = { ...bridge, getState: () => t.slot.policy!, config: t.c, logger: log, workingDirectory: "", client: {
            session: { messages: async () => { throw new Error("component must use Core") } }, tui: { showToast: async () => {} } } }
        await createCompressTool(tools).execute(args, { sessionID: SESSION, messageID: id("address_stage"), callID: "call_address_stage",
            agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
        assert.equal(t.slot.policy!.stagedOps.length, 1)
        const first = await prepare("address_floor"), frame = t.accounting.getFrame(SESSION)!
        assert.equal(frame.canWithhold(`${id("spare")}#0`), true)
        assert.equal(frame.view.addresses.get(`${id("spare")}#0`)!.item, 0)
        assert.equal(frame.projection!.recoveryTarget, 0)
        const outcome = await t.core.drive.floor({ sessionID: SESSION, mode: "prepare", revision: t.f().revision,
            projected: first.result.figure, tailSeq: stageSeq })
        assert.equal(outcome.floor.accepted, "commit")
        const batches = t.slot.floor!.offers[0].batches, primary = batches.find((b) => b.name === "commit")!, fallback = batches.find((b) => b.name === "fallback")!
        const after = await prepare("address_floor")
        const hides = (batch: typeof primary) => batch.batch.records.filter((record) => (record.meta as any)?.kind === "withholding")
        assert.ok(hides(fallback).some((record) => record.kind === "replace" && record.target.messageID === id("spare")))
        ctx.diagnostic(JSON.stringify({ route, counter: frame.counter.kind, before: first.result.figure, after: after.result.figure,
            target: frame.projection!.recoveryTarget, primary: primary.batch, fallback: fallback.batch }))
        if (after.result.figure > frame.projection!.recoveryTarget) assert.ok(hides(primary).length > 0,
            "the independent fallback proves the spare remains eligible; the primary must use guarded recovery in P")
    } finally { restore() }
})

async function publicExecuteNormalizationFixture(drift: boolean, mixed?: "kept" | "ordinary" | "old-goal", observe?: PublicCommitObserver,
    options: { priorEpoch?: boolean; growthHeavy?: boolean; multi?: boolean; qualified?: boolean; body?: string; actualLabels?: boolean
        /** CP-ctx-094 C-5: the execute reading's total, and whether the operator receipt is captured. */
        meter?: number; receipt?: boolean
        /** CP-ctx-096: observe the installation's own-application handoff. */
        ownApplication?: (sessionID: any, transition: OwnApplicationTransition) => void } = {}) {
    // No unused empty "next" row: explicit valuation includes missing raw rows,
    // whereas shown() omits an empty row. This fixture supplies its own executor.
    const t = await setup({ noNext: true, body: options.body, actualLabels: options.actualLabels }), state = t.slot.policy!, goal = id("public_goal")
    // Row seqs are taken at append time: commit revisions share the durable sequence with rows, so no fixed layout
    // exists. The row order is unchanged: [kickoff, left,] goal [, right [, newer]], stage [, b, d], reading, execute.
    const nextSeq = () => t.core.drive.snapshot().clock + 1
    let goalSeq = 0, stageSeq = 0, readingSeq = 0, executeSeq = 0
    const goalKept = mixed === "kept", range = mixed ? [id("mixed_left"), goal, id("mixed_right")] : [goal]
    t.c.manageNotification = "off"; t.c.protectedUserMessages = false
    t.c.contextAwareness.stepProtection = 0; t.c.stepProtection.enabled = false
    t.c.tools.settings.appliedCallPlaceholders = false
    const logger: any = { info(message: string, data: any) { t.logs.push({ message, data }) },
        debug(message: string, data: any) { t.logs.push({ message, data }) },
        warn(message: string, data: any) { t.logs.push({ message, data }) }, error() {}, forSession: () => logger }
    const calls: { input: PublicCommit; result: PublicResult }[] = []
    const revalues: { revision: number; value?: Awaited<ReturnType<typeof t.accounting.revalue>>; error?: string }[] = []
    let valued: RecordApplicationValued | undefined
    const domain: ContextDomain = { ...t.core.domain, commit: async (session, batch) => {
        const carrier = batch.records.find((record) => record.kind === "carrier" && (record.meta as any)?.kind === "exact-compress")
        const omit = batch.records.find((record) => record.kind === "omit")
        if (carrier && omit?.kind === "omit") {
            assert.equal(batch.author.kind, "tool-call")
            assert.ok(omit.intervals.some(({ lo, hi }) => lo <= goalSeq && hi >= goalSeq))
            assert.equal(omit.keep?.includes(goal), goalKept, "compiler keep agrees with the actual Core classification")
            if (drift) Object.assign(t.core.drive.snapshot().rows.find((row) => row.message.id === goal)!.message,
                { metadata: { source: "goal", goalID: "predicate-drift" } })
        }
        const next = () => t.core.domain.commit(session, batch)
        const result = observe ? await observe(batch, next, domain, t.slot) : await next()
        calls.push({ input: structuredClone(batch), result: structuredClone(result) })
        return result
    } }
    const bridge = recordsToolBridge(domain, () => t.slot, t.c, logger, {
        select: t.accounting.select,
        valueApplication: async (input) => {
            const result = await t.accounting.valueApplication(input)
            valued = structuredClone(result)
            return result
        },
        revalue: async (session, view, revision) => {
            const call: typeof revalues[number] = { revision }; revalues.push(call)
            try { const result = await t.accounting.revalue(session, view, revision); call.value = structuredClone(result); return result }
            catch (error) { call.error = String(error); throw error }
        },
        applied: (session, plan, revision, restoration) => t.accounting.applied(session, plan, revision, restoration),
        ownApplication: options.ownApplication,
    })
    const notices: string[] = []
    const context: ManageToolContext = { client: { session: {
        messages: async () => { throw new Error("public normalization unexpectedly used SDK messages") }, prompt: async () => {},
    }, tui: { showToast: async (input: any) => { notices.push(input.body.message) } } } as any, getState: () => state, logger, config: t.c, workingDirectory: "", ...bridge }
    const toolContext = (name: string, callID: string) => ({ sessionID: SESSION, messageID: id(name), callID,
        agent: "build", directory: "", worktree: "", abort: new AbortController().signal, metadata() {}, ask: async () => {} }) as any
    let identity = { providerId: t.f().model.providerID, modelId: t.f().model.id, apiModelId: t.f().apiModelID }
    assert.deepEqual(identity, { providerId: "test", modelId: "model", apiModelId: "model" })
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    await t.project()
    let prior: { stats: SessionState["stats"]; epoch: string; calls: typeof calls; transition: string } | undefined
    const establishQualifiedReading = async () => {
        // A real usage-bearing B row establishes E BEFORE any new staging. Merely
        // changing the outgoing model would leave an older reading's E intact.
        const epoch = state.ordinaryCounterEpoch
        const model = { providerID: "openai", id: "gpt-6.1-sol" } as ReturnType<typeof facts>["model"]
        Object.assign(t.f(), { model, apiModelID: model.id })
        identity = { providerId: model.providerID, modelId: model.id, apiModelId: model.id }
        t.core.drive.append(raw(nextSeq(), "epoch_b_reading", [{ type: "text", text: "new model response" }], { model }))
        await t.hooks.preRender(t.f())
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("epoch_b_reading"), attempt: 0,
            revision: t.f().revision, boundary: model, request: (await t.shown()).request })
        t.core.drive.reading({ assistantMessageID: id("epoch_b_reading"), tokens: usage() })
        Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === id("epoch_b_reading"))! })
        await t.project("epoch_b_request")
        assert.notEqual(state.ordinaryCounterEpoch, epoch)
        assert.equal(activeOrdinaryCounter(state).profileId, "o200kBaseLiteral")
        return state.ordinaryCounterEpoch!
    }
    if (options.priorEpoch) {
        state.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
        // Existing row 3 is an actual extract-distill author; row 5 executes it.
        // Use public handlers and the real valuer/install, not seeded totals or effects.
        state.contextAwareness.managementPhaseActive = true
        await bridge.readPolicyView(SESSION)
        const ref = [...state.manageableIdMap].find(([, call]) => call === "call_body")?.[0]
        assert.ok(ref)
        const priorArgs = { targets: [{ id: ref, distillation: "prior epoch retained evidence" }] }
        const author = t.core.drive.snapshot().rows.find((row) => row.seq === 3)!.message as any
        author.content[0].state.input = structuredClone(priorArgs)
        await observeTestReadingRequest(state, id("stage"), identity)
        assert.match(String(await createDistillTool(context).execute(priorArgs, toolContext("stage", "call_stage"))), /Queued/)
        t.core.drive.append(raw(nextSeq(), "prior_execute", [tool("call_prior_execute", "", "execute-management", {
            state: { status: "running", input: {}, metadata: {} }, time: { created: 500 },
        })], { time: { created: 500 } }))
        const sent = await t.project("prior_execute")
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("prior_execute"), attempt: 0,
            revision: t.f().revision, boundary: t.f().model, request: sent.request })
        await observeTestReadingRequest(state, id("prior_execute"), identity)
        const priorReport = await createExecuteTool(context).execute({}, toolContext("prior_execute", "call_prior_execute"))
        assert.match(String(priorReport), /Executed: 1 op/)
        assert.ok(valued && valued.effects.credit > 0)
        assert.equal(state.stats.totalManageTokens, valued.effects.credit)
        assert.equal(state.stats.counterEpoch, state.ordinaryCounterEpoch)
        const priorStats = structuredClone(state.stats), epoch = state.ordinaryCounterEpoch!
        const priorCalls = calls.splice(0); assert.ok(priorCalls.length && priorCalls.every((call) => call.result.ok))
        valued = undefined

        const transition = await establishQualifiedReading()
        assert.deepEqual(state.stats, priorStats, "the real counter transition does not migrate old statistics before positive credit")
        prior = { stats: priorStats, epoch, calls: priorCalls, transition }
    } else if (options.qualified) {
        state.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
        await establishQualifiedReading()
    }
    const metadata = { source: "goal", goalID: "mixed-preservation" }
    if (mixed) {
        t.core.drive.append({ seq: nextSeq(), message: decodeRow({ id: id("mixed_kickoff"), type: "user", text: "goal kickoff outside range", metadata, time: { created: 500 } }) })
        t.core.drive.append(raw(nextSeq(), "mixed_left", [tool("call_mixed_left", "ordinary left source ".repeat(100))]))
    }
    goalSeq = nextSeq()
    const goalRow = decodeRow({ id: goal, type: "user", text: "important source goal ".repeat(1500), time: { created: goalSeq * 100 },
        ...(mixed && mixed !== "ordinary" ? { metadata } : {}) })
    const goalBefore = structuredClone(goalRow)
    t.core.drive.append({ seq: goalSeq, message: goalRow })
    if (mixed) t.core.drive.append(raw(nextSeq(), "mixed_right", [tool("call_mixed_right", "ordinary right source ".repeat(100))]))
    if (mixed === "old-goal") t.core.drive.append({ seq: nextSeq(), message: decodeRow({ id: id("mixed_newer"), type: "user",
        text: "newer goal outside range", metadata, time: { created: 900 } }) })
    state.contextAwareness.managementPhaseActive = true
    const current = await bridge.readPolicyView(SESSION), startRef = state.messageRefs.byRawId.get(range[0]), endRef = state.messageRefs.byRawId.get(range.at(-1)!)
    assert.ok(startRef && endRef); assert.equal(current.basis.view.rows.find((row) => row.id === goal)!.keepOnly, goalKept)
    const unpromoted = !state.allPromoted && state.promotedCallIds.size === 0
    const args = { topic: "Goal predicate normalization", content: { startId: startRef, endId: endRef,
        summary: options.growthHeavy ? "growth-heavy public summary ".repeat(1600) : "small selected public summary A" } }
    const storedArgs = structuredClone(args)
    stageSeq = nextSeq()
    const authoredStage = raw(stageSeq, "public_stage", [tool("call_public_compress", "queued", "compress", {
        state: { status: "completed", input: storedArgs, content: [{ type: "text", text: "queued" }] },
    })], { model: t.f().model }), stageBefore = structuredClone(authoredStage.message)
    t.core.drive.append(authoredStage)
    await observeTestReadingRequest(state, id("public_stage"), identity)
    const stageReport = await createCompressTool(context).execute(args, toolContext("public_stage", "call_public_compress"))
    assert.match(String(stageReport), /Queued compress/)
    assert.equal(state.stagedOps.length, 1); assert.equal(calls.length, 0)
    const op = state.stagedOps[0]
    assert.ok(op.tool === "compress"); if (op.tool !== "compress") throw new Error("public compress did not stage")
    assert.deepEqual(op.manageableMessageIds, range.filter((row) => !goalKept || row !== goal))
    assert.equal(op.authoredKey?.messageId, id("public_stage")); assert.equal(op.authoredKey?.callId, "call_public_compress")
    const staged = structuredClone(op)
    const multiOps: typeof state.stagedOps = []
    if (options.multi) {
        t.c.manageNotification = "detailed"; t.c.manageNotificationType = "toast"
        const b = state.messageRefs.byRawId.get(id("spare"))!
        const bArgs = { topic: "Unaffected evidence B", content: { startId: b, endId: b, summary: "Independent B evidence retained." } }
        t.core.drive.append(raw(nextSeq(), "public_stage_b", [tool("call_public_b", "queued", "compress", {
            state: { status: "completed", input: bArgs, content: [{ type: "text", text: "queued" }] } })], { model: t.f().model }))
        await observeTestReadingRequest(state, id("public_stage_b"), identity)
        assert.match(String(await createCompressTool(context).execute(bArgs, toolContext("public_stage_b", "call_public_b"))), /Queued compress/)
        await bridge.readPolicyView(SESSION)
        const target = [...state.manageableIdMap].find(([, call]) => call === "call_body")?.[0]
        assert.ok(target)
        const dArgs = { targets: [{ id: target, distillation: "Growth-heavy retained detailed evidence. ".repeat(700) }] }
        t.core.drive.append(raw(nextSeq(), "public_stage_d", [tool("call_public_d", "queued", "extract-distill", {
            state: { status: "completed", input: dArgs, content: [{ type: "text", text: "queued" }] } })], { model: t.f().model }))
        await observeTestReadingRequest(state, id("public_stage_d"), identity)
        assert.match(String(await createDistillTool(context).execute(dArgs, toolContext("public_stage_d", "call_public_d"))), /Queued/)
        assert.equal(state.stagedOps.length, 3)
        multiOps.push(...structuredClone(state.stagedOps))
    }
    assert.equal(state.stats.totalManageTokens, prior?.stats.totalManageTokens ?? 0)
    readingSeq = nextSeq()
    t.core.drive.append(raw(readingSeq, "public_reading", [{ type: "text", text: "answer" }], { model: t.f().model }))
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("public_reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    t.core.drive.reading({ assistantMessageID: id("public_reading"), tokens: usage(options.meter) })
    const reading = (await t.core.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === id("public_reading"))!
    assert.equal(reading.revision, t.f().revision)
    Object.assign(t.f(), { reading })
    const sent = await t.project("public_execute")
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("public_execute"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: sent.request })
    executeSeq = nextSeq()
    t.core.drive.append(raw(executeSeq, "public_execute", [tool("call_public_execute", "", "execute-management", {
        state: { status: "running", input: {}, metadata: {} }, time: { created: executeSeq * 100 },
    })], { model: t.f().model, time: { created: executeSeq * 100 } }))
    await observeTestReadingRequest(state, id("public_execute"), identity)
    await t.project("public_execute")
    const before = t.accounting.getFrame(SESSION)!, ordinary = activeOrdinaryCounter(state)
    state.contextAwareness.managementPhaseActive = true
    state.accumulationAnchor = 7000; state.accumulationCounter = 3000; state.accumulationNeedsDerive = false
    const executionEpoch = state.ordinaryCounterEpoch
    let preExecuteB: number | undefined
    if (options.qualified) {
        assert.equal(ordinary.profileId, "o200kBaseLiteral")
        assert.deepEqual(identity, { providerId: "openai", modelId: "gpt-6.1-sol", apiModelId: "gpt-6.1-sol" })
        assert.equal(t.f().reading!.assistantMessageID, id("public_reading"))
        assert.ok(multiOps.length === 3 && multiOps.every((op) => op.counterEpoch === executionEpoch))
        for (const name of ["public_stage", "public_stage_b", "public_stage_d"]) {
            const author = t.core.drive.snapshot().rows.find((row) => row.message.id === id(name))!.message
            assert.ok(author.type === "assistant"); assert.deepEqual(author.model, t.f().model)
        }
        // A genuine sealed bind is a pre-execute contrast check only. It installs
        // nothing and is never substituted for the public execute's own bound.
        const view = await bridge.readPolicyView(SESSION), messages = view.rawMessages, local = cloneStateForValuation(state)
        const prepared = prepareStagedQueue(local, messages, logger, measureMessageTokensFor(local, new Set()))
        const bound = bindPreparedQueue({ state: local, messages, prepared, currency: resolveQueueCurrencyIdentity(local, t.c, messages),
            commitBoundary: toolCallBoundaryFromKey(authoredAt(view.basis.mapped, executeSeq, "call_public_execute")),
            countSummaryTokens: (text) => ordinary.count(text), valueCertifiedSiblings: createCertifiedSiblingValuer(local, messages),
            path: "execute-management", logger })
        assert.ok(bound)
        const b = multiOps[1]
        assert.ok(b.tool === "compress"); if (b.tool !== "compress") throw new Error("qualified B did not stage")
        assert.equal(prepared.candidate.perOpSummaries.find((row) => row.seq === b.seq)!.blockId, 2)
        preExecuteB = bound.ordinaryEffects.perIntent[String(b.seq)].after
        const committedB = bound.compressRecords.find((record) => record.createdBlockId === 2)!
        assert.ok(committedB.storedSummary.endsWith(formatCompressedBlockFooter(2)))
        assert.equal(preExecuteB, ordinary.count(committedB.storedSummary))
        assert.equal(b.newSummaryTokens, ordinary.count(addCompressedBlockHeader(999999, b.expandedSummary)))
        assert.notEqual(preExecuteB, b.newSummaryTokens, "the real b2 footer must discriminate from the staged b999999 quotation BEFORE execute")
        assert.equal(state.ordinaryCounterEpoch, executionEpoch)
    }
    let report: unknown, refusal: unknown
    if (options.receipt) { t.c.manageNotification = "detailed"; t.c.manageNotificationType = "toast" }
    try { report = await createExecuteTool(context).execute({}, toolContext("public_execute", "call_public_execute")) }
    catch (error) { refusal = error }
    // No live reader, preRender or reconcile may hide what the LAST install left.
    const live = { graph: structuredClone(state.outputAuthority), stats: structuredClone(state.stats),
        count: state.contextAwareness.lastTokenCount, baseline: structuredClone(state.contextAwareness.postManagementBaseline),
        anchor: state.accumulationAnchor, effectiveAnchor: effectiveAccumulationAnchor(state), work: state.accumulationCounter,
        queued: state.stagedOps.length, succeeded: state.lastManagementSucceeded }
    const stored = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const saved = decodeIcmV2State(stored.state)
    const stageRow = t.core.drive.snapshot().rows.find((row) => row.message.id === id("public_stage"))!.message
    assert.deepEqual(stageRow, stageBefore, "public invocation body, input and identity remain exactly as stored")
    assert.ok(stageRow.type === "assistant" && stageRow.content[0].type === "tool")
    if (stageRow.type === "assistant" && stageRow.content[0].type === "tool") assert.deepEqual(stageRow.content[0].state.input, storedArgs)
    const goalAfter = structuredClone(t.core.drive.snapshot().rows.find((row) => row.message.id === goal)!.message)
    assert.deepEqual(goalAfter, { ...goalBefore, ...(drift ? { metadata: { source: "goal", goalID: "predicate-drift" } } : {}) },
        "normalization changed no source body, identity, time or authored input")
    return { t, state, goal, before, ordinary, reading, calls, revalues, valued, live, stored, saved, report, refusal,
        staged, goalBefore, goalKept, range, args, current, unpromoted, prior, multiOps, notices, preExecuteB, executionEpoch, context, toolContext,
        goalSeq, stageSeq, readingSeq, executeSeq }
}

for (const qualified of [false, true])
test(qualified ? "R81 PUBLIC qualified GPT mixed-intent normalization retains B's real-ID report price" :
    "R81 PUBLIC mixed-intent normalized report keeps unaffected compress B and growth-heavy noncompress rows", async (ctx) => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const f = await publicExecuteNormalizationFixture(true, undefined, undefined, { multi: true, qualified })
        assert.equal(f.refusal, undefined, String(f.refusal))
        const accepted = f.revalues[0].value!, initial = f.valued!, [a, b, d] = f.multiOps
        assert.ok(a.tool === "compress" && b.tool === "compress" && d.tool === "extract-distill")
        if (a.tool !== "compress" || b.tool !== "compress" || d.tool !== "extract-distill" || !("originalTokens" in d)) throw new Error("mixed public queue did not stage")
        assert.equal(accepted.effects.perIntentBefore!.get(a.seq), 0)
        assert.equal(accepted.effects.perIntentBefore!.has(b.seq), false, "only A was normalized; B keeps its original row basis")
        assert.equal(accepted.effects.perIntentSummaryAfter.has(b.seq), false, "the accepted correction is genuinely sparse for B")
        assert.ok(d.replacementTokens > d.originalTokens && d.plannedDelta < 0, "noncompress growth sign is a real control")
        const aAfter = accepted.effects.perIntentSummaryAfter.get(a.seq)!, bAfter = initial.effects.perIntentSummaryAfter.get(b.seq)!
        assert.ok(aAfter > 0 && bAfter > 0)
        if (qualified) {
            assert.equal(f.ordinary.profileId, "o200kBaseLiteral")
            assert.ok(f.multiOps.every((op) => op.counterEpoch === f.executionEpoch))
            assert.equal(f.state.ordinaryCounterEpoch, f.executionEpoch)
            assert.equal(bAfter, f.preExecuteB, "the public execute actually used the precondition's real-ID price")
            assert.notEqual(bAfter, b.newSummaryTokens)
        }
        const bBefore = b.liveRemoved! + (initial.effects.perIntentSiblingDelta.get(b.seq) ?? 0)
        const pair = (before: number, after: number) => `(~${formatTokenCount(before, false)}→~${formatTokenCount(after, false)})`
        if (qualified) assert.notEqual(pair(bBefore, aAfter + bAfter), pair(bBefore, aAfter + b.newSummaryTokens),
            "the actual compress report must expose the distinction rather than round it away")
        assert.ok(f.notices.some((text) => text.includes(`compress 2 ${pair(bBefore, aAfter + bAfter)}`)), JSON.stringify(f.notices))
        assert.ok(f.notices.some((text) => text.includes(`extract-distill 1 ${pair(d.originalTokens, d.replacementTokens)}`)), JSON.stringify(f.notices))
        assert.equal(String(f.report).split("\n")[0], `Executed: 3 ops, ~${formatTokenCount(bBefore + d.originalTokens, false)} → ~${formatTokenCount(aAfter + bAfter + d.replacementTokens, false)}.`)
        assert.equal(f.live.queued, 0)
        assert.deepEqual(f.live.stats, f.saved.stats)
        assert.equal(f.saved.stats.totalManageTokens, Math.max(0, (accepted.delta as AccountingDelta).management!.total))
        const records = f.live.graph.records.filter((record) => record.kind === "exact-compress")
        assert.equal(records.length, 2)
        assert.ok(records.some((record) => record.kind === "exact-compress" && record.retainedMessageIds.includes(f.goal)))
        assert.ok(records.some((record) => record.kind === "exact-compress" && record.removableMessageIds.includes(id("spare"))))
        const shown = await f.t.core.domain.bodies(SESSION, [id("body")], { presented: true, boundary: f.t.f().model })
        const source = shown[0]
        assert.ok(source.type === "assistant" && source.content.some((part) => part.type === "tool" && part.id === d.callID &&
            "content" in part.state && part.state.content?.some((text) => text.type === "text" && text.text.includes(d.replacementText))))
        ctx.diagnostic(JSON.stringify({ qualified, e: f.ordinary.profileId, stagedB: b.newSummaryTokens, committedB: bAfter,
            preExecuteB: f.preExecuteB, executionEpoch: f.executionEpoch, sparseB: accepted.effects.perIntentSummaryAfter.has(b.seq) }))
    } finally { restore() }
})

/** The floor's own 100 ms budget (`floor.ts`) defers applied-call hides once wall-clock time runs
 * out, and its quotes return nothing (R67 pins that branch). An edge that asserts the in-budget plan
 * holds the clock, so machine load cannot choose the branch: under a loaded run this edge planned no
 * hide H and failed intermittently. Core's own hook budgets use real timers and are unaffected. */
async function withHeldClock<T>(run: () => Promise<T>): Promise<T> {
    const held = performance.now()
    Object.defineProperty(performance, "now", { value: () => held, configurable: true, writable: true })
    try { return await run() } finally { delete (performance as { now?: unknown }).now }
}

async function releaseHeadScenario(omitAuthor: boolean, ctx: TestContext, options: { wholeFrame?: boolean; cold?: boolean } = {}) {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    type Harness = Awaited<ReturnType<typeof servicesHarness>>
    let warm: Harness | undefined, h: Harness | undefined
    let releaseFirst!: () => void, releaseFresh!: () => void
    let edge = "produce A/B"
    try {
        const f = await publicExecuteNormalizationFixture(false, undefined, undefined,
            { growthHeavy: true, body: "source material ".repeat(3000), actualLabels: true })
        assert.equal(f.refusal, undefined, String(f.refusal))
        const { t } = f, core = t.core, authorID = id("public_stage"), callID = "call_public_compress"
        const originalAuthor = core.drive.snapshot().rows.find((row) => row.message.id === authorID)!.message
        assert.ok(originalAuthor.type === "assistant")
        const originalCall = originalAuthor.content.find((part) => part.type === "tool" && part.id === callID)!
        assert.ok(originalCall.type === "tool")
        const full = structuredClone(originalCall.state.input)
        // Each appended row takes the next durable seq; commit revisions share that sequence, so max(row seq) + 1 is not it.
        let tail = Math.max(...core.drive.snapshot().rows.map((row) => row.seq))
        const advance = () => (tail = core.drive.snapshot().clock + 1)
        const change = (config: typeof t.c, enabled: boolean) => {
            Object.assign(config, structuredClone(t.c))
            config.contextAwareness.mode = "optimize"; config.contextAwareness.modelModes = {}
            config.contextAwareness.overflowProtection.safetyMargin = 0
            config.tools.settings.appliedCallPlaceholders = enabled
        }
        const tools = (service: Harness): ManageToolContext => ({ ...f.context, ...service.services.toolBridge,
            config: service.config, logger: service.logger, getState: () => service.services.getState(SESSION) })
        const render = async (service: Harness, facts: PreRenderFacts, name: string) => {
            // Core loads AFTER preRender (which can install the label template).
            // A later context-hook K8 write does not change this loaded revision.
            const loadedRevision = (await core.domain.view(SESSION, { presented: false })).revision
            const sent = await t.shown()
            assert.equal((await core.domain.view(SESSION, { presented: false })).revision, loadedRevision)
            const input = { ...facts, revision: loadedRevision, assistantMessageID: id(name), attempt: 0, ...sent }
            const projection = await service.owner.registration.hooks.project(input)
            return { sent, projection, loadedRevision, event: { ...service.event(name), assistantMessageID: id(name),
                messages: [...sent.request.messages], system: [...sent.request.system], tail: [] as Message[] } }
        }
        const prepared = async (service: Harness, facts: PreRenderFacts, name: string) => {
            const shown = await render(service, facts, name)
            const revision = shown.loadedRevision
            await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0,
                revision, boundary: facts.model, request: shown.sent.request })
            return revision
        }
        warm = await servicesHarness((config) => change(config, false), { core, reading: f.reading })
        assert.equal(warm.core, core)
        let factsNow = await warm.prepare(f.reading)
        await warm.services.toolBridge.readPolicyView(SESSION)
        const bTarget = omitAuthor ? authorID : id("spare"), bRef = warm.services.getState(SESSION).messageRefs.byRawId.get(bTarget)
        assert.ok(bRef)
        warm.services.getState(SESSION).contextAwareness.managementPhaseActive = true // deliberate tool-phase fixture only
        const bArgs = { topic: "Historical author membership", content: { startId: bRef, endId: bRef, summary: "B retained evidence." } }
        await prepared(warm, factsNow, "tuple_b_stage")
        core.drive.append(raw(advance(), "tuple_b_stage", [tool("call_tuple_b", "queued", "compress", {
            state: { status: "completed", input: bArgs, content: [{ type: "text", text: "queued" }] } })]))
        assert.match(String(await createCompressTool(tools(warm)).execute(bArgs, f.toolContext("tuple_b_stage", "call_tuple_b"))), /Queued compress/)
        core.drive.reading({ assistantMessageID: id("tuple_b_stage"), tokens: usage() })
        const bReading = (await core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("tuple_b_stage"))!
        factsNow = await warm.prepare(bReading)
        await prepared(warm, factsNow, "tuple_b_execute")
        core.drive.append(raw(advance(), "tuple_b_execute", [tool("call_tuple_b_execute", "", "execute-management", {
            state: { status: "running", input: {}, metadata: {} }, time: { created: tail * 100 },
        })], { time: { created: tail * 100 } }))
        assert.match(String(await createExecuteTool(tools(warm)).execute({}, f.toolContext("tuple_b_execute", "call_tuple_b_execute"))), /Executed: 1 op/)
        const historical = await core.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(historical.records.some((entry) => !entry.retired && (entry.meta as any)?.blockId === 1), "B must leave A's actual b1 product live")
        assert.equal((await core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model })).some((row) => row.id === authorID), !omitAuthor)
        assert.equal(historical.records.some((entry) => (entry.meta as any)?.kind === "applied-call"), false)
        factsNow = await warm.prepare(bReading)
        await prepared(warm, factsNow, "tuple_initial_reading")
        core.drive.append(raw(advance(), "tuple_initial_reading", [{ type: "text", text: "observed before enabled activation" }]))
        core.drive.reading({ assistantMessageID: id("tuple_initial_reading"), tokens: usage(80_000) })
        const initialReading = (await core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("tuple_initial_reading"))!
        await warm.close(); warm = undefined

        let firstSeen = false, freshSeen = false, holdFresh = false, lastBodyHead = -1, readyBase = -1
        let firstEntered!: () => void, freshEntered!: () => void
        const first = new Promise<void>((resolve) => { firstEntered = resolve }), fresh = new Promise<void>((resolve) => { freshEntered = resolve })
        const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve }), freshGate = new Promise<void>((resolve) => { releaseFresh = resolve })
        const writes: { input: PublicCommit; result: PublicResult }[] = []
        // acrecon: a ready plan is rebased past state-only writes, so the context-hook K8 event no longer stales it.
        // The stale attempt this scenario needs (so the floor plans H fresh) comes from a write landing between the
        // reconciler's read and Core's check: the attempt is refused and the plan kept, with no fresh read.
        let injectBeforeAP = false
        edge = "enabled activation and original ready birth"
        h = await servicesHarness((config) => change(config, true), { core, reading: initialReading, assemblyLifecycle: true,
            wrapView: (view) => async (...args) => { const result = await view(...args)
                if (args[1]?.bodies && args[1]?.boundary === undefined) lastBodyHead = result.revision
                return result },
            wrapBodies: (bodies) => async (...args) => { const result = await bodies(...args)
                if (args[1]?.includes(authorID) && h?.applied.status(SESSION).running) {
                    if (!firstSeen) { firstSeen = true; readyBase = lastBodyHead; firstEntered(); await firstGate }
                    else if (holdFresh && !freshSeen) { freshSeen = true; freshEntered(); await freshGate }
                }
                return result },
            wrapCommit: (commit) => async (session, input) => {
                if (injectBeforeAP && input.records.some((record) => record.kind === "replace" && record.field === "tool.input" && record.target.messageID === authorID)) {
                    injectBeforeAP = false
                    const current = await core.domain.view(SESSION, { presented: false })
                    assert.ok((await commit(session, { base: current.revision, author: { kind: "preparation" }, records: [], state: current.state } as PublicCommit)).ok)
                }
                const result = await commit(session, input)
                writes.push({ input: structuredClone(input), result: structuredClone(result) }); return result },
        })
        assert.equal(h.core, core)
        // Input-limited, so CP-ctx-074 R-118's reply-room ceiling (floor(0.99 x 140,000) - 32,000 = 106,600) does not
        // bind: the request stays under the 100,000 window's trigger, as this scenario's subject requires.
        const capacity = { context: 140_000, input: 100_000, output: 32_000, ceiling: 68_000, auto: false }
        factsNow = await h.prepare(initialReading, capacity)
        await Promise.race([first, h.drainAppliedJobs().then(() => assert.ok(firstSeen, "the actual background must read A's author"))])
        releaseFirst(); await h.drainAppliedJobs()
        assert.ok(h.applied.status(SESSION).ready); assert.equal(h.applied.status(SESSION).running, false)
        const readyHead = (await core.domain.view(SESSION, { presented: false })).revision
        assert.equal(readyBase, readyHead, "the first ready birth is bound to its real current read")
        assert.equal(writes.some(({ input, result }) => result.ok && input.records.some((record) =>
            record.kind === "replace" && record.field === "tool.input" && record.target.messageID === authorID)), false)
        const entry = h.owner.sessions.get(SESSION)!, ordinary = activeOrdinaryCounter(entry.policy!)
        const counter: OverflowTokenCounter = { kind: ordinary.profileId, count: (text) => ordinary.count(text), countBatch: (texts) => ordinary.countBatch(texts) }
        edge = "context-hook K8 event"
        const beforeContext = await render(h, factsNow, "tuple_q")
        assert.equal(beforeContext.projection.overTrigger, false)
        assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
        assert.equal(entry.ownerState.activated, false)
        await h.driver.context(beforeContext.event)
        const policyHead = (await core.domain.view(SESSION, { presented: false })).revision
        assert.ok(policyHead > readyBase, "a real context-hook K8 event must stale the already-ready birth")
        assert.ok(entry.policy!.contextAwareness.managementPhaseActive)
        ctx.diagnostic(JSON.stringify({ edge: "context-K8", omitAuthor, readyBase, policyHead, phase: entry.policy!.phaseReason,
            writes: writes.map(({ input, result }) => ({ base: input.base, records: input.records.length, result,
                stateActivated: input.state && decodeIcmV2State(input.state).activated })) }))
        assert.ok(writes.some(({ input, result }) => result.ok && result.revision === policyHead && input.records.length === 0 &&
            input.state && decodeIcmV2State(input.state).activated))
        assert.ok(h.applied.status(SESSION).ready)

        await h.services.toolBridge.readPolicyView(SESSION)
        const ref = [...entry.policy!.manageableIdMap].find(([, call]) => call === "call_body")?.[0]
        assert.ok(ref)
        const qArgs = { targets: [{ id: ref, distillation: "Q retained evidence" }] }
        const initialRequest = { ...beforeContext.sent.request, system: beforeContext.event.system,
            messages: [...beforeContext.event.messages, ...beforeContext.event.tail] }
        // Native ContextPrepare.observe keeps the loaded presentation revision
        // through context-hook K8 writes; bind R to that actual load, not head.
        edge = "initial final-request project"
        const initialProjection = await h.owner.registration.hooks.project({ ...factsNow, revision: beforeContext.loadedRevision,
            assistantMessageID: id("tuple_q"), attempt: 0, request: initialRequest, sources: beforeContext.sent.sources })
        assert.equal(initialProjection.overTrigger, false, "the capacity-entry request must remain sendable before Q exists")
        const initialFloor = await core.drive.floor({ sessionID: SESSION, revision: beforeContext.loadedRevision, tailSeq: tail,
            mode: "prepare", projected: initialProjection.figure })
        assert.equal(initialFloor.floor.accepted, "none")
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("tuple_q"), attempt: 0,
            revision: beforeContext.loadedRevision, boundary: factsNow.model, request: initialRequest, floor: initialFloor.floor })
        core.drive.append(raw(advance(), "tuple_q", [tool("call_tuple_q", "queued", "extract-distill", {
            state: { status: "completed", input: qArgs, content: [{ type: "text", text: "queued" }] } })]))
        assert.match(String(await createDistillTool(tools(h)).execute(qArgs, f.toolContext("tuple_q", "call_tuple_q"))), /Queued/)
        core.drive.reading({ assistantMessageID: id("tuple_q"), tokens: usage(80_000) })
        const reading = (await core.domain.readings(SESSION, {})).find((item) => item.assistantMessageID === id("tuple_q"))!
        assert.equal(reading.revision, beforeContext.loadedRevision)
        core.drive.append({ seq: advance(), message: decodeRow({ id: id("tuple_growth"), type: "user", text: "actual post-R growth ".repeat(1400), time: { created: tail * 100 } }) })
        holdFresh = true
        const attemptStart = writes.length
        edge = "next preparation stale ready attempt"
        injectBeforeAP = true
        factsNow = await h.prepare(reading, capacity)
        await h.drainAppliedJobs()
        assert.equal(injectBeforeAP, false, "the write landed before the reconciler's attempt")
        assert.equal(freshSeen, false, "the refused plan is kept, not re-read")
        const attempts = writes.slice(attemptStart).filter(({ input }) => input.records.some((record) =>
            record.kind === "replace" && record.field === "tool.input" && record.target.messageID === authorID))
        assert.equal(attempts.length, 1, "restoring ignores the birth-only ready; optional makes one stale attempt")
        assert.ok(attempts[0].input.base >= policyHead, "rebased past the context-hook K8 write")
        assert.ok(!attempts[0].result.ok && attempts[0].result.rejected.every((item) => item.code === "stale-base"))
        assert.equal((await core.domain.view(SESSION, { presented: false })).records.some((record) =>
            !record.retired && (record.meta as any)?.kind === "applied-call" && record.targets.includes(authorID)), false)

        edge = "next real project and fresh tier zero"
        const next = await render(h, factsNow, "tuple_floor")
        await h.driver.context(next.event)
        const requestFinal = { ...next.sent.request, system: next.event.system, messages: [...next.event.messages, ...next.event.tail] }
        const projection = await h.owner.registration.hooks.project({ ...factsNow, revision: next.loadedRevision, assistantMessageID: id("tuple_floor"), attempt: 0,
            request: requestFinal, sources: next.sent.sources })
        const beforeFrame = h.services.accounting.getFrame(SESSION)!
        assert.equal(beforeFrame.view.messages.some((message) => message.info.id === authorID), !omitAuthor)
        assert.ok(projection.overTrigger, "the real next request must need tier-zero recovery")
        const base = next.loadedRevision
        const outcome = await withHeldClock(() => core.drive.floor({ sessionID: SESSION, revision: base, tailSeq: tail, mode: "prepare", projected: projection.figure }))
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify({ outcome, logs: h.logs }))
        const applied = await core.domain.view(SESSION, { presented: false, bodies: true })
        const apHeads = applied.records.filter((record) => !record.retired && (record.meta as any)?.kind === "applied-call" && record.targets.includes(authorID))
        const head = apHeads.find((record) => record.record?.kind === "replace" && record.record.field === "tool.input")!
        assert.ok(head?.record?.kind === "replace" && head.record.field === "tool.input")
        // CP-ctx-090: A's compress call carries its pair, the result note beside the input `{}`, installed in the same commit.
        const noteHead = apHeads.find((record) => record.record?.kind === "replace" && record.record.field === "tool.output")!
        assert.ok(noteHead && noteHead.createdSeq === head.createdSeq && /^ICM · This call's summary became block b1, after which ICM pruned /.test(String((noteHead.record as any).value)))
        const r = head.createdSeq, original = applied.commits.find((commit) => commit.revision === r)!
        assert.ok(reading.revision! < r); assert.equal(original.deltaStale, false)
        const price = decodeAccountingDelta(original.delta, counter.kind)!
        assert.ok(price && [price.total, price.pre, price.post].every(Number.isFinite))
        assert.deepEqual(price.body, { profileId: ordinary.profileId, algorithmRevision: ordinary.algorithmRevision, assetId: ordinary.assetId })
        assert.ok(price.scopes?.some((scope) => scope.assistantMessageID === reading.assistantMessageID && scope.revision === reading.revision))
        const key = transitionKey(authorID, callID, null, head.id)
        const noteKey = transitionKey(authorID, callID, null, noteHead.id, "tool.output")
        assert.equal(price.inputTransitions?.includes(noteKey) ?? false, !omitAuthor, "the floor priced the result note with the input")
        assert.equal(price.inputTransitions?.includes(key) ?? false, !omitAuthor)
        assert.notEqual(head.id, attempts[0].input.records.find((record) => record.kind === "replace" && record.target.messageID === authorID)!.id,
            "the floor must freshly plan H, never rebase the rejected ready record")
        edge = "accepted floor publication"
        factsNow = await h.prepare(reading, capacity)
        const published = await render(h, factsNow, "tuple_floor")
        // Core closes a prepare-mode floor window only when the final request reaches its prepared hook; a window left
        // open correctly refuses every later presentation-changing write (code floor-window).
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("tuple_floor"), attempt: 0,
            revision: published.loadedRevision, boundary: factsNow.model, request: published.sent.request, floor: outcome.floor })
        const afterFrame = h.services.accounting.getFrame(SESSION)!
        assert.equal(afterFrame.view.messages.some((message) => message.info.id === authorID), !omitAuthor)
        assert.equal(entry.policy!.stagedOps.length, 0, "actual floor acceptance must publish the real queue install")
        assert.equal(h.services.floorFacts(SESSION)?.recordIDs.includes(head.id), true)
        const readingsBeforeRelease = await core.domain.readings(SESSION, {})
        const writesBeforeRelease = writes.length
        let releaseRevision: number, handed: Awaited<ReturnType<typeof core.drive.handover>>
        if (!options.wholeFrame) {
            edge = "same-enrollment real AP feature-off retirement"
            releaseFresh(); await h.close()
            h = await servicesHarness((config) => change(config, false), { core, reading, assemblyLifecycle: true,
                wrapCommit: (commit) => async (session, input) => { const result = await commit(session, input)
                    writes.push({ input: structuredClone(input), result: structuredClone(result) }); return result } })
            factsNow = await h.prepare(reading, capacity)
            const off = await core.domain.view(SESSION, { presented: false, bodies: true })
            assert.equal(off.enrolledSeq, applied.enrolledSeq)
            assert.ok(reading.seq > off.enrolledSeq!)
            const retiredHead = off.records.find((record) => record.id === head.id)!
            assert.ok(retiredHead.retired, "the actual feature-off reconciler, not a test, retires H")
            releaseRevision = retiredHead.retired.rev
            assert.equal(off.commits.find((commit) => commit.revision === releaseRevision)?.delta, undefined,
                "feature-off return is genuinely unpriced")
            assert.equal(off.records.some((record) => !record.retired && (record.meta as any)?.kind === "applied-call" && record.targets.includes(authorID)), false)
            assert.equal((await core.domain.bodies(SESSION, undefined, { presented: true, boundary: factsNow.model })).some((row) => row.id === authorID), !omitAuthor,
                "feature-off alone does not expose the omitted author")
            if (omitAuthor) {
                edge = "required Core target-content retirement contract boundary (not worker E2E)"
                const source = core.drive.snapshot().rows.find((row) => row.message.id === authorID)!.message
                assert.ok(source.type === "assistant")
                const call = source.content.find((part) => part.type === "tool" && part.id === callID)!
                assert.ok(call.type === "tool" && call.state.status === "completed")
                assert.deepEqual(call.state.input, full)
                // The existing fake exposes its mutable stored row objects. Supply
                // an OUTPUT content change, leaving F unchanged, then drive its
                // documented content-mismatch/unit-closure boundary. Native hash
                // detection is source-grounded at bd805d32c4 content.ts/lifecycle.ts;
                // this does NOT claim a current worker can generate this rewrite.
                const beforeContent = JSON.stringify(source.content), beforeResult = JSON.stringify(call.state.content)
                // CP-ctx-090: the change is a new text part, leaving the compress call's result as stored. An applied
                // call's result is now an applied-call field, priced like its input on the premise that a completed
                // call's stored fields do not change; this boundary is about the row's omit, not that premise.
                ;(source.content as any[]).push({ type: "text", text: "Core content-retirement boundary update" })
                assert.notEqual(JSON.stringify(source.content), beforeContent)
                assert.equal(JSON.stringify(call.state.content), beforeResult)
                const omit = off.records.find((record) => !record.retired && record.kind === "omit" && record.targets.includes(authorID))!
                assert.ok(omit?.unit)
                await core.drive.retire([omit.id])
                const exposed = await core.domain.view(SESSION, { presented: false, bodies: true })
                assert.equal(exposed.records.find((record) => record.id === omit.id)!.retired?.reason, "content-changed")
                assert.equal(exposed.records.find((record) => record.id === omit.unit)!.retired?.reason, "content-changed")
                assert.ok((await core.domain.bodies(SESSION, undefined, { presented: true, boundary: factsNow.model })).some((row) => row.id === authorID))
                assert.deepEqual(call.state.input, full)
            }
        } else {
            edge = "operator handover and return"
            // Part 2 has no release and no event: Core hands the session over, then returns it. Both KEEP the records,
            // owner state and template; the return advances E, which is what makes the old reading pre-E (R88).
            handed = await core.drive.handover({}, { ...facts(), model: factsNow.model, apiModelID: factsNow.apiModelID })
            assert.ok(handed, "Core handed the session over")
            assert.equal(core.drive.status().mode, "native")
            const handedView = await core.domain.view(SESSION, { presented: false, bodies: true })
            assert.ok(handedView.state && handedView.template && handedView.records.some((record) => !record.retired),
                "a handover keeps the owner state, template and live records")
            releaseRevision = handed.boundary.seq
            if (options.cold) {
                releaseFirst(); releaseFresh()
                await h.close()
                // The new activation's own enroll is the real owns-true path that returns the handed-over session.
                h = await servicesHarness((config) => change(config, true), { core, reading, assemblyLifecycle: true,
                    wrapCommit: (commit) => async (session, input) => { const result = await commit(session, input)
                        writes.push({ input: structuredClone(input), result: structuredClone(result) }); return result } })
                assert.equal(h.owner.sessions.size, 0, "a cold activation has no prior entry, retirement ledger or prepared accounting")
                assert.equal(core.drive.status().mode, "managed", "the new activation's enrollment returned the session")
            } else {
                h.owner.setAside(SESSION, ICM_NOT_MANAGING)
                assert.equal(await core.drive.returned(), true)
            }
        }
        // Copies of assistant rows are readings with zero usage and no binding; the originals must be untouched.
        const copied = new Set<string>(handed?.copies ?? [])
        const originalReadings = async () => (await core.domain.readings(SESSION, {})).filter((item) => !copied.has(item.assistantMessageID))
        factsNow = await h.prepare(reading, capacity)
        const restored = h.owner.sessions.get(SESSION)!
        assert.notEqual(restored, entry)
        const restoredProjection = await render(h, factsNow, "tuple_operator_restore")
        const view = await core.domain.view(SESSION, { presented: false, bodies: true })
        assert.equal(view.fork, undefined)
        if (!options.wholeFrame) assert.equal(view.enrolledSeq, applied.enrolledSeq, "the boundary witness never crosses an enrollment")
        assert.deepEqual(await originalReadings(), readingsBeforeRelease, "handover/return must preserve the actual bound R with no new usage")
        assert.ok((await core.domain.readings(SESSION, {})).filter((item) => copied.has(item.assistantMessageID))
            .every((item) => readingCount(item) === 0), "copied assistants carry no usage")
        assert.equal(view.commits.find((commit) => commit.revision === r)!.deltaStale, false)
        const freshPrice = accountingPriceIndex(restored.accounting!, counter.kind).get(r)
        if (options.wholeFrame) {
            assert.equal(freshPrice, undefined, "B2 does not index a pre-handover price after return")
            assert.ok([...restored.accounting!.commits.keys()].every((revision) => revision > handed!.boundary.seq))
            assert.equal(restored.accounting!.enrolledSeq, view.enrolledSeq)
            // Discriminator: Core kept the exact same old price. Only ICM's
            // current-view scope excludes it; no history or proof was deleted.
            const unscoped: AccountingSlot = { accounting: null, policy: null }
            refreshAccountingFacts(unscoped, view)
            const kept = accountingPriceIndex(unscoped.accounting!, counter.kind).get(r)!
            assert.equal(kept.revision, r); assert.deepEqual(kept.value, price)
        } else { assert.equal(freshPrice!.revision, r); assert.deepEqual(freshPrice!.value, price) }
        assert.equal(writes.slice(writesBeforeRelease).some(({ input, result }) => result.ok && input.records.some((record) =>
            record.kind === "replace" && record.field === "tool.input" && record.target.messageID === authorID)), false)
        const currentCounter = activeOrdinaryCounter(restored.policy!)
        assert.deepEqual([currentCounter.profileId, currentCounter.algorithmRevision, currentCounter.assetId],
            [ordinary.profileId, ordinary.algorithmRevision, ordinary.assetId])
        if (options.wholeFrame) {
            edge = "R88 complete materialized managed request after return"
            assert.ok(view.enrolledSeq! > reading.seq && view.enrolledSeq! > handed!.boundary.seq)
            await h.driver.context(restoredProjection.event)
            const actualRequest = { ...restoredProjection.sent.request, system: restoredProjection.event.system,
                messages: [...restoredProjection.event.messages, ...restoredProjection.event.tail] }
            const projected = await h.owner.registration.hooks.project({ ...factsNow, revision: restoredProjection.loadedRevision,
                assistantMessageID: id("tuple_operator_restore"), attempt: 0, request: actualRequest, sources: restoredProjection.sent.sources })
            const frame = h.services.accounting.getFrame(SESSION)!
            assert.equal(frame.reading, undefined)
            assert.equal(frame.view.anchorIndex, -1)
            assert.equal(frame.restoration(frame.view.messages), 0, "full-counted current bytes get no historical reconstruction debt")
            const fullQuote = await h.services.accounting.quote(restored, frame.counter, 10_000)
            assert.ok(fullQuote)
            assert.equal(fullQuote.restoration(fullQuote.view.messages), 0, "full-view floor quotes must not double-charge historical AP input")
            assert.equal(creditAfterReading(restored.accounting!, reading, frame.counter.kind).pre, 0)
            const historical = creditAfterReading(restored.accounting!, reading, frame.counter.kind,
                undefined, undefined, undefined, "historical")
            assert.equal(historical.pre, 0, "the scoped current facts contain no pre-H price, even for historical admission")
            const marks = core.drive.snapshot().rows
            const copyOf = (source: string) => marks.find((row) => (row.message.metadata as any)?.acf?.copyOf === source)?.message.id
            const bodyCopy = copyOf(id("body"))
            assert.ok(bodyCopy)
            assert.equal(copyOf(authorID), undefined, "an omitted author is neither copied nor re-exposed by handover")
            const source = frame.view.messages.find((message) => message.info.id === bodyCopy)!.parts
                .find((part) => part.type === "tool" && part.callID === "call_body")!
            assert.ok(source.type === "tool" && source.state.status === "completed")
            assert.equal(source.state.output.includes("source material ".repeat(3000)), false)
            assert.ok(source.state.output.includes("Q retained evidence"), "the copy keeps the managed output, not the hidden original")
            assert.equal(frame.view.messages.some((message) => message.info.id === authorID), false)
            const counted = cloneStateForValuation(restored.policy!)
            counted.contextAwareness.lastTokenCount = 0; counted.contextAwareness.overflowReasoningCarry = 0
            counted.contextCountBasis = null; counted.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0 }
            const actual = projectOverflow(counted, h.config, frame.view.messages, new Set(), frame.counter, {
                actualPresentation: true, offCharge: 0, anchorIndex: -1,
                prefixTexts: [...actualRequest.system.map((part) => part.text), ...(actualRequest.tools.length ? [JSON.stringify(actualRequest.tools)] : [])],
            })!
            assert.equal(projected.figure, actual.projected, "R88 counts the complete actual request with its real headers")
            assert.equal(projected.overTrigger, projected.figure > capacity.input)
            assert.equal(restored.policy!.nextRequestEstimate!.count, projected.figure)
            assert.deepEqual(await originalReadings(), readingsBeforeRelease, "no provider usage is fabricated for the full count")

            edge = "R88 first genuinely current reading resumes ordinary arithmetic and new own credit"
            const ample = { ...capacity, context: 1_000_000, input: 1_000_000, ceiling: 968_000 }
            core.drive.append(raw(core.drive.snapshot().clock + 1, "tuple_post_body", [tool("call_postbody", "post-return source ".repeat(2000))]))
            await prepared(h, factsNow, "tuple_current_reading")
            core.drive.append(raw(core.drive.snapshot().clock + 1, "tuple_current_reading", [{ type: "text", text: "current enrollment response" }]))
            core.drive.reading({ assistantMessageID: id("tuple_current_reading"), tokens: usage(80_000) })
            const currentReading = (await core.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === id("tuple_current_reading"))!
            assert.ok(currentReading.seq > view.enrolledSeq!)
            factsNow = await h.prepare(currentReading, ample)
            await render(h, factsNow, "tuple_current_stage")
            assert.deepEqual(h.services.accounting.getFrame(SESSION)!.reading, currentReading)
            const live = h.services.getState(SESSION)
            live.contextAwareness.managementPhaseActive = true
            await h.services.toolBridge.readPolicyView(SESSION)
            const target = [...live.manageableIdMap].find(([, call]) => call === "call_postbody")?.[0]
            assert.ok(target)
            const args = { targets: [{ id: target, distillation: "new enrollment retained evidence" }] }
            await prepared(h, factsNow, "tuple_current_stage")
            core.drive.append(raw(core.drive.snapshot().clock + 1, "tuple_current_stage", [tool("call_current_stage", "queued", "extract-distill", {
                state: { status: "completed", input: args, content: [{ type: "text", text: "queued" }] } })]))
            assert.match(String(await createDistillTool(tools(h)).execute(args, f.toolContext("tuple_current_stage", "call_current_stage"))), /Queued/)
            core.drive.reading({ assistantMessageID: id("tuple_current_stage"), tokens: usage(80_000) })
            const cut = (await core.domain.readings(SESSION, {})).find((row) => row.assistantMessageID === id("tuple_current_stage"))!
            factsNow = await h.prepare(cut, ample)
            await prepared(h, factsNow, "tuple_current_execute")
            core.drive.append(raw(core.drive.snapshot().clock + 1, "tuple_current_execute", [tool("call_current_execute", "", "execute-management", {
                state: { status: "running", input: {}, metadata: {} } })]))
            assert.match(String(await createExecuteTool(tools(h)).execute({}, f.toolContext("tuple_current_execute", "call_current_execute"))), /Executed: 1 op/)
            const currentView = await core.domain.view(SESSION, { presented: false, bodies: true })
            const own = currentView.commits.findLast((commit) => (commit.delta as any)?.management)
            assert.ok(own && own.revision > view.enrolledSeq!)
            const accepted = decodeAccountingDelta(own.delta)!
            assert.ok(accepted && accepted.total > 0 && accepted.scopes?.some((scope) => scope.assistantMessageID === cut.assistantMessageID))
            factsNow = await h.prepare(cut, ample)
            await render(h, factsNow, "tuple_current_after")
            const credits = creditAfterReading(h.owner.sessions.get(SESSION)!.accounting!, cut, accepted.counter)
            assert.equal(credits.total, accepted.total, "only the genuine new-enrollment application is spent")
            assert.equal(accountingPriceIndex(h.owner.sessions.get(SESSION)!.accounting!, accepted.counter).has(r), false)
            assert.deepEqual(currentView.commits.find((commit) => commit.revision === r)!.delta, original.delta,
                "historical prices/products are not rewritten to implement current admission")
            ctx.diagnostic(JSON.stringify({ r88: true, cold: !!options.cold, enrolledSeq: view.enrolledSeq,
                oldRow: reading.seq, wholeRequest: actual.projected, projected: projected.figure,
                currentRow: currentReading.seq, newCreditRevision: own.revision, newCredit: credits.total }))
            return
        }
        edge = "restored authoritative AP arithmetic"
        const timeline = await readAppliedCallAccounting(h.context, { sessionID: SESSION, revision: view.revision }, { afterRevision: reading.revision!, view })
        // CP-ctx-090: one timeline per field. A's compress call has its input timeline and its result timeline.
        const ofCall = (item: { messageID: string; callID: string }) => item.messageID === authorID && item.callID === callID
        const call = timeline.calls.find((item) => ofCall(item) && !item.field)!
        const outCall = timeline.calls.find((item) => ofCall(item) && item.field === "tool.output")!
        assert.ok(call); assert.deepEqual(call.full, full); assert.equal(call.atReading, null); assert.equal(call.current, null)
        assert.deepEqual(call.transitions.map((item) => [item.revision, item.before?.recordID ?? null, item.after?.recordID ?? null]),
            [[r, null, head.id], [releaseRevision, head.id, null]])
        assert.ok(outCall); assert.equal(typeof outCall.full, "string"); assert.equal(outCall.atReading, null); assert.equal(outCall.current, null)
        assert.deepEqual(outCall.transitions.map((item) => [item.revision, item.before?.recordID ?? null, item.after?.recordID ?? null]),
            [[r, null, noteHead.id], [releaseRevision, noteHead.id, null]])
        const rawResult = outCall.full as string, note = String((noteHead.record as any).value)
        const prices = priceAppliedInputs(restored.accounting!, timeline, reading, counter, true)
        const priced = prices.find((item) => ofCall(item) && !item.field)!, pricedOut = prices.find((item) => ofCall(item) && item.field === "tool.output")!
        const fullCost = counter.count(JSON.stringify(full)), hiddenCost = counter.count(JSON.stringify(head.record.value))
        const rawCost = counter.count(rawResult), noteCost = counter.count(note)
        // A's applied-call term is the pair's net (CP-ctx-090 C8): the input saving less the note's growth over the result.
        const delta = (fullCost - hiddenCost) + (rawCost - noteCost)
        assert.ok(delta > 0)
        assert.equal(priced.assumed, omitAuthor ? fullCost : hiddenCost)
        assert.equal(pricedOut.assumed, omitAuthor ? rawCost : noteCost)
        const frame = h.services.accounting.getFrame(SESSION)!, partition = applicationPartition(frame.view.messages, reading)
        assert.ok(frame.view.messages.some((message) => message.info.id === authorID))
        const scope = { facts: restored.accounting!, pending: pendingRestorations(restored.accounting!, reading), reading, counter,
            covered: partition.preAnchorMessageIds, anchorMessageID: partition.anchorMessageId, strict: true }
        const total = restorationPricer({ ...scope, inputs: prices })(frame.view.messages)
        const commonInputs = prices.map((item) => item === priced ? { ...item, assumed: fullCost } : item === pricedOut ? { ...item, assumed: rawCost } : item)
        const common = restorationPricer({ ...scope, inputs: commonInputs })(frame.view.messages)
        assert.equal(total - common, omitAuthor ? 0 : delta, "isolate A's actual AP term; body/carrier/label terms are not assumed zero")
        // Explicit release is excluded from generic retirement restoration. Keep
        // its ACTUAL common terms, without assuming either total=0 or common>0.
        const actual = frame.counter, actualPrice = accountingPriceIndex(restored.accounting!, actual.kind).get(r)!
        assert.ok(actualPrice); assert.equal(actualPrice.revision, r)
        assert.deepEqual(actualPrice.value, decodeAccountingDelta(original.delta, actual.kind))
        assert.equal(actualPrice.value.inputTransitions?.includes(key) ?? false, !omitAuthor)
        assert.equal(actualPrice.value.inputTransitions?.includes(noteKey) ?? false, !omitAuthor)
        assert.deepEqual(frame.reading, reading)
        assert.ok(reading.seq > view.enrolledSeq!, "the AP proof consumer is genuinely in the admitted R88 domain")
        const actualPrices = priceAppliedInputs(restored.accounting!, timeline, reading, actual, true)
        const actualInput = actualPrices.find((item) => ofCall(item) && !item.field)!, actualOutput = actualPrices.find((item) => ofCall(item) && item.field === "tool.output")!
        const actualFull = actual.count(JSON.stringify(full)), actualHidden = actual.count(JSON.stringify(head.record.value))
        const actualRaw = actual.count(rawResult), actualNote = actual.count(note)
        const actualDelta = (actualFull - actualHidden) + (actualRaw - actualNote)
        assert.ok(actualDelta > 0); assert.equal(actualInput.assumed, omitAuthor ? actualFull : actualHidden)
        assert.equal(actualOutput.assumed, omitAuthor ? actualRaw : actualNote)
        const actualScope = { ...scope, counter: actual }
        const actualTotal = restorationPricer({ ...actualScope, inputs: actualPrices })(frame.view.messages)
        assert.equal(frame.restoration(frame.view.messages), actualTotal, "the observed projection uses these same authoritative AP operands")
        const actualCommon = restorationPricer({ ...actualScope,
            inputs: actualPrices.map((item) => item === actualInput ? { ...item, assumed: actualFull } : item === actualOutput ? { ...item, assumed: actualRaw } : item) })(frame.view.messages)
        assert.equal(actualTotal - actualCommon, omitAuthor ? 0 : actualDelta)
        ctx.diagnostic(JSON.stringify({ omitAuthor, readyBase, policyHead, staleBase: attempts[0].input.base, r, releaseRevision,
            readingRevision: reading.revision, counter: counter.kind, key, hasKey: price.inputTransitions?.includes(key) ?? false,
            fullCost, hiddenCost, delta, total, common, ap: total - common,
            actualCounter: actual.kind, actualDelta, actualTotal, actualCommon, actualAP: actualTotal - actualCommon, projected: frame.figure }))
    } catch (error) {
        const slot = h?.owner.sessions.get(SESSION), data = h && slot ? h.services.accounting.request(slot) : undefined
        ctx.diagnostic(JSON.stringify({ failedEdge: edge, expected: slot?.accounting?.expectedRevision,
            presentation: slot?.accounting?.presentationRevision, latest: slot?.latestViewRevision, request: data?.revision,
            applied: slot && h ? h.applied.status(SESSION) : undefined, error: String(error) }))
        throw error
    } finally {
        releaseFirst?.(); releaseFresh?.()
        await warm?.close(); await h?.close()
        restore()
    }
}

for (const omitAuthor of [true, false])
test(omitAuthor ? "F2 native-retirement contract: omitted AP author keeps its full assumption within the same enrollment" :
    "F2 native-retirement contract: visible AP author spends its exact head proof within the same enrollment", { timeout: 30_000 },
async (ctx) => releaseHeadScenario(omitAuthor, ctx))

for (const cold of [false, true])
test(`R88 RETURN whole-frame counts the materialized managed request in full after ${cold ? "cold activation" : "warm return"}`,
    { timeout: 30_000 }, async (ctx) => releaseHeadScenario(true, ctx, { wholeFrame: true, cold }))

test("R81 actual labels + old/new WH + AP hide compose in the final source-executed request", async () => {
    const { t, accepted, storedView, floor, before, counter } = await normalizedAcceptedFixture(true, false, true, true)
    const wh = storedView.records.filter((entry) => !entry.retired && (entry.meta as any)?.kind === "withholding")
    assert.ok(wh.some((entry) => entry.createdSeq < accepted.revision))
    assert.ok(wh.some((entry) => entry.createdSeq === accepted.revision))
    const ap = storedView.records.find((entry) => entry.createdSeq === accepted.revision && (entry.meta as any)?.kind === "applied-call")
    assert.ok(ap?.record?.kind === "replace" && ap.record.field === "tool.input", "actual AP planner hide is part of X")
    assert.equal((ap.record as any).target.callID, "call_stage", "the extract-distill call's; CP-ctx-090 D4 leaves the overflow-applied compress call whole")
    assert.ok(!storedView.records.some((entry) => (entry.meta as any)?.kind === "applied-call" && (entry.record as any).target?.callID === "call_compress"))
    const real = await t.accounting.revalue(SESSION, storedView, accepted.revision)
    await floor.preRender({ ...t.f(), revision: storedView.revision })
    const final = await t.project("mixed_final"), current = await t.core.domain.view(SESSION, { presented: false, bodies: true })
    const y = current.commits.find((commit) => (commit.delta as any)?.correctsRevision === accepted.revision)!
    assert.ok(y)
    assert.deepEqual((y.delta as any).value, real.delta)
    const delta = decodeAccountingDelta(real.delta, counter.profileId)!
    assert.ok(delta.inputTransitions?.length)
    assert.ok(delta.raw!.total > delta.management!.total, "ordinary management excludes ONLY X's autonomous WH relief")
    assert.equal(delta.pre + delta.post, delta.total)
    assert.equal(delta.raw!.pre + delta.raw!.post, delta.raw!.total)
    const mass = (messages: typeof before.view.messages) => { const n = applicationPrice(t.slot.policy!, messages,
        { kind: counter.profileId, count: (text) => counter.count(text), countBatch: (texts) => counter.countBatch(texts) }, applicationPartition(messages)); return n.pre + n.post }
    assert.equal(delta.raw!.total, mass(before.view.messages) - mass(t.accounting.getFrame(SESSION)!.view.messages))
    const parts = final.request.messages.flatMap((message) => message.content)
    const call = parts.find((part) => part.type === "tool-call" && part.id === "call_compress")!
    assert.ok(call.type === "tool-call" && JSON.stringify(call.input).includes("Retained selected evidence."),
        "CP-ctx-090 D4: the overflow-applied compress call keeps its summary in the final canonical request")
    const distill = parts.find((part) => part.type === "tool-call" && part.id === "call_stage")!
    assert.ok(distill.type === "tool-call" && JSON.stringify(distill.input).length < 300, "actual final canonical call contains the AP placeholder")
    const results = final.request.messages.flatMap((message) => message.content).filter((part) => part.type === "tool-result")
    assert.ok(results.some((part) => JSON.stringify(part).includes("ICM withheld")))
    assert.ok(results.some((part) => (JSON.stringify(part).match(/<icm-id>/g) ?? []).length === 1), "the native identity producer actually lowers the Core label once")
    assert.deepEqual(t.slot.policy!.stats, decodeIcmV2State(current.state).stats)
})

const publicPartition = (graph: SessionState["outputAuthority"]) => {
    const record = graph.records.find((record) => record.kind === "exact-compress")
    assert.ok(record?.kind === "exact-compress"); if (record?.kind !== "exact-compress") throw new Error("public exact record missing")
    return { selected: record.selectedSourceMessageIds, removable: record.removableMessageIds,
        retained: record.retainedMessageIds, omitted: record.omittedMessageIds }
}

for (const meter of [10_000, 80])
test(`CP-ctx-094 C-5 (r11 review S2): a normalized explicit execute's receipt states the accepted correction's guarded credit, never its raw partition (${meter === 80 ? "contradicted 80-token reading" : "healthy reading"})`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const f = await publicExecuteNormalizationFixture(true, "ordinary", undefined, { meter, receipt: true })
        assert.equal(f.refusal, undefined, String(f.refusal)); assert.match(String(f.report), /^Executed: 1 op/)
        const accepted = f.revalues[0]?.value
        assert.ok(accepted, "premise: Core normalized the commit and ICM revalued the accepted correction")
        const rawChange = accepted.effects.totalDelta
        assert.ok(rawChange > 0 && f.valued!.effects.totalDelta > rawChange, `premise: a positive accepted removal below the proposal: ${rawChange}`)
        const installed = accepted.effects.removalGuard!
        assert.equal(installed.preDelta + installed.postDelta, rawChange, "premise: the installed adjustment partitions the raw total")
        // Independent of the producer: the removal guard over the accepted correction's recorded removal.
        const scope = (accepted.delta as AccountingDelta).scopes![0]
        const guard = guardRemovalApplication(readingCount(f.reading), scope.beforePost!, scope.removal!)
        const credit = guard.preDelta + guard.postDelta
        assert.equal(credit > 0, meter !== 80, `${meter}: a healthy credit vs a denied debit, same normalized membership and raw sign`)
        const receipt = f.notices.at(-1)!
        assert.ok(receipt.includes(meter === 80 ? " — no capacity recovered;" : ` — ~${formatTokenCount(credit)} recovered;`), receipt)
    } finally { restore() }
})

// CP-ctx-096 (review r1 #5): the real bridge hands the restore selection Core's actual R81 outcome. On the normalized
// arm (real normalized X, then correction Y) the transition is marked normalized and the advance declines; on the
// clean twin it is not, and only the warm-proof conditions this fixture does not model remain.
for (const drift of [false, true])
test(`CP-096 PUBLIC explicit execute: the installation's transition ${drift ? "reports Core's normalization, and the advance declines" : "is unnormalized on the clean twin"}`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const transitions: OwnApplicationTransition[] = []
        const f = await publicExecuteNormalizationFixture(drift, undefined, undefined, { ownApplication: (_id, transition) => { transitions.push(transition) } })
        assert.equal(f.refusal, undefined)
        const x = f.calls.find((call) => call.input.records.some((record) => record.kind === "omit"))
        assert.ok(x?.result.ok)
        assert.equal(transitions.length, 1, "one installation, one handoff")
        const [transition] = transitions
        assert.equal(transition.revision, x!.result.ok ? x!.result.revision : -1, "the revision Core accepted the batch at, not the correction's")
        assert.equal(transition.normalized, drift)
        const proof = { presentation: transition.base, revision: transition.revision }
        const slot = { latestViewRevision: transition.revision, policy: { renderSuppressedBlockIds: new Set<number>() } }
        const reason = ownApplicationDecline(proof, slot, transition)
        assert.equal(reason, drift ? "normalized" : undefined, "the twin qualifies; the normalized arm declines for its normalization")
    } finally { restore() }
})

for (const drift of [false, true])
test(`PUBLIC explicit execute ${drift ? "normalized X + successful Y survives LAST live install" : "no-drift twin installs the actual public application"}`, async (ctx) => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const f = await publicExecuteNormalizationFixture(drift), { t, goal, calls, revalues, live, stored, saved, before, reading } = f
        const trace = () => JSON.stringify({ refusal: String(f.refusal), calls, revalues, logs: t.logs })
        assert.equal(f.refusal, undefined, trace()); assert.equal(typeof f.report, "string", trace())
        assert.ok(f.valued, "the real application accounting kernel returned")
        assert.ok(f.valued.effects.credit > 0, "original selection has substantial genuine positive credit")
        const x = calls.find((call) => call.input.records.some((record) => record.kind === "omit"))
        assert.ok(x?.result.ok, trace()); if (!x?.result.ok) throw new Error("public X did not apply")
        const acceptedRevision = x.result.revision
        const omit = x.input.records.find((record) => record.kind === "omit")!
        assert.ok(omit.kind === "omit")
        const effective = stored.records.find((record) => record.id === omit.id)!
        const y = calls.find((call) => (call.input.delta as any)?.correctsRevision === acceptedRevision)
        // These gates are outside compile's post-acceptance catch. Success text
        // alone does not establish that revalue or the state-only Y succeeded.
        if (drift) {
            assert.ok(x.result.normalized?.some((item) => item.record === omit.id && item.kept.includes(goal)), trace())
            assert.equal(effective.targets.includes(goal), false)
            assert.equal(revalues.length, 1, trace()); assert.equal(revalues[0].revision, x.result.revision)
            assert.equal(revalues[0].error, undefined, trace()); assert.ok(revalues[0].value, trace())
            assert.ok(y?.result.ok, `real normalized X applied, but Y failed or was absent: ${trace()}`)
            assert.deepEqual(y.input.records, []); assert.deepEqual(stored.state, y.input.state)
            assert.equal(calls.length, 2); assert.equal(saved.stats.totalManageTokens, 0)
            assert.match(String(f.report), /Executed: 1 op, ~0 → ~31\./, "the public report uses actual retained-source and summary mass")
            assert.ok(saved.normalizationsAdoptedThrough >= x.result.revision)
        } else {
            assert.equal(x.result.normalized?.length ?? 0, 0); assert.equal(effective.targets.includes(goal), true)
            assert.equal(revalues.length, 0); assert.equal(y, undefined); assert.equal(calls.length, 1)
            assert.deepEqual(stored.state, x.input.state)
        }
        assert.equal(t.slot.latestViewRevision, stored.revision)
        assert.equal(live.queued, 0); assert.equal(live.succeeded, true)
        const actual = await t.shown(), cold = createIcmV2SessionState() as RecordsSession
        const loaded = await loadIcmV2State(t.core.domain, SESSION, stored)
        cold.ownerState = loaded.state; cold.policy = restorePolicyHistory(loaded.state, SESSION)
        const coldAnchor = cold.policy.accumulationAnchor
        const logger = { debug() {}, info() {}, warn() {} } as any
        await readPolicyView(t.core.domain, SESSION, cold, t.c, logger)
        const coldAccounting = createIcmV2Accounting({ context: t.core.domain, getSlot: () => cold, config: t.c, logger })
        const facts = { ...t.f(), revision: stored.revision }
        await coldAccounting.preRender(facts)
        await coldAccounting.project({ ...facts, assistantMessageID: id("public_cold"), attempt: 0, ...actual })
        const after = coldAccounting.getFrame(SESSION)!, e: OverflowTokenCounter = { kind: f.ordinary.profileId,
            count: (text) => f.ordinary.count(text), countBatch: (texts) => f.ordinary.countBatch(texts) }
        const masses = [e, before.counter].map((counter) => {
            const mass = (messages: typeof before.view.messages) => { const n = applicationPrice(cold.policy!, messages, counter, applicationPartition(messages)); return n.pre + n.post }
            const delta = decodeAccountingDelta(drift ? (y!.input.delta as any).value : x.input.delta, counter.kind)!
            assert.ok(delta?.raw)
            const actualDelta = mass(before.view.messages) - mass(after.view.messages)
            assert.equal(delta.raw.total, actualDelta, `actual accepted presentation, SAME ${counter.kind} counter`)
            return { counter: counter.kind, actualDelta, recorded: delta.raw.total }
        })
        const delta = decodeAccountingDelta(drift ? (y!.input.delta as any).value : x.input.delta, e.kind)!
        assert.deepEqual(delta.restoration, { before: 0, after: 0 })
        const growth = estimatePostAnchorGrowth(cold.policy!, after.view.messages, { active: true, baselineCount: 0, baselineUsagePct: 0,
            overflowReasoningCarry: 0, anchorMessageId: reading.assistantMessageID, anchorCreatedAt: 800 }, new Set(), e, true, after.view.anchorIndex)
        const count = readingCount(reading) - delta.pre + growth
        const expectedPartition = { selected: [goal], removable: drift ? [] : [goal], retained: drift ? [goal] : [], omitted: drift ? [] : [goal] }
        assert.deepEqual(publicPartition(cold.policy!.outputAuthority), expectedPartition)
        assert.equal(coldAnchor, saved.accumulationAnchor, "cold copies Y/X's anchor; this does not prove normalization repaired that anchor")
        assert.equal(actual.request.messages.some((message) => message.id === goal), drift)
        const witness = { drift, x: x.result.revision, y: y?.result.ok ? y.result.revision : null, masses,
            originalCredit: f.valued.effects.credit, savedStats: saved.stats.totalManageTokens, liveStats: live.stats.totalManageTokens,
            livePartition: publicPartition(live.graph), actualPartition: expectedPartition,
            liveCount: live.count, expectedOrdinary: count, liveBaseline: live.baseline, savedAnchor: saved.accumulationAnchor,
            coldAnchor, liveAnchor: live.anchor, effectiveAnchor: live.effectiveAnchor, work: live.work }
        ctx.diagnostic(JSON.stringify(witness))
        assert.deepEqual({ partition: publicPartition(live.graph), stats: live.stats, count: live.count,
            baselineCount: live.baseline?.baselineCount, baselineAnchor: live.baseline?.anchorMessageId },
        { partition: expectedPartition, stats: saved.stats, count, baselineCount: count, baselineAnchor: id("public_execute") },
        "successful durable X/Y must survive the LAST public execute install, including ordinary occupancy/HOLD")
    } finally { restore() }
})

for (const allUnpriceable of [false, true])
test(`3B counter failure isolation: ${allUnpriceable ? "all unpriceable returns no batch" : "skip unpriceable A and recover with B"}`, async (ctx) => {
    const aBody = "A retained output ".repeat(400), bBody = "B recoverable output ".repeat(500)
    const t = await setup({ body: aBody, spare: bBody, now: () => 0 })
    t.c.tools.settings.appliedCallPlaceholders = false
    t.c.contextAwareness.overflowProtection.safetyMargin = 0; t.c.contextAwareness.overflowProtection.operationalRoom = 500
    const aInput = { fault: "ICM_UNPRICEABLE_A_JOINT" }, bInput = { fault: "ICM_COUNTABLE_B_JOINT" }
    for (const [seq, name, call, body, input] of [[1, "body", "call_body", aBody, aInput], [2, "spare", "call_spare", bBody, bInput]] as const)
        Object.assign(t.core.drive.snapshot().rows.find((row) => row.message.id === id(name))!.message,
            raw(seq, name, [tool(call, body, "read", { state: { status: "completed", input, content: [{ type: "text", text: body }] } })]).message)
    await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: t.f().revision, boundary: t.f().model, request: (await t.shown()).request })
    t.core.drive.reading({ assistantMessageID: id("reading"), tokens: usage(100000) })
    Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("reading"))! })
    await t.project("failure_isolation")
    const before = t.accounting.getFrame(SESSION)!, source = before.counter, failedCalls: string[] = []
    assert.equal(before.reading!.revision, t.f().revision); assert.equal(t.slot.policy!.stagedOps.length, 0)
    assert.equal(before.restoration(before.view.messages), 0)
    const mass = applicationPrice(t.slot.policy!, before.view.messages, source, applicationPartition(before.view.messages))
    assert.ok(readingCount(before.reading!) > mass.pre + mass.post, "ample bound base excludes an exhausted-debit confound")
    const canonical = structuredClone(before.request.messages), counted = structuredClone(before.view.messages)
    // Typed counting-failure contract, not a claim about a native OOM producer.
    // Keep the actual selected counter and every nonfault price unchanged.
    const counter: OverflowTokenCounter = { ...source, count: (text) => source.count(text), countBatch: (texts) => {
        const call = texts.length === 2 && texts.some((text) => text.includes(aInput.fault)) && texts.includes(aBody) ? "call_body" :
            allUnpriceable && texts.length === 2 && texts.some((text) => text.includes(bInput.fault)) && texts.includes(bBody) ? "call_spare" : undefined
        if (call) { failedCalls.push(call); throw new Error(`unpriceable joint contribution: ${call}`) }
        return source.countBatch(texts)
    } }
    assert.equal(counter.count(aBody), source.count(aBody), "standalone output remains priceable")
    const notice = buildOverflowReplacementNotice("call_spare", { tool: "read", tier: "rerun-safe", estimatedTokens: source.count(bBody) })
    const bRelief = source.countBatch([JSON.stringify(bInput), bBody]) - source.countBatch([JSON.stringify(bInput), notice])
    assert.ok(bRelief > 500, "B alone is ample in the actual recovery counter")
    if (!allUnpriceable) assert.equal(counter.countBatch([JSON.stringify(bInput), bBody]), source.countBatch([JSON.stringify(bInput), bBody]))
    const data = { ...t.accounting.request(t.slot)!, counter } // stable request/source identity across current() checks
    const floor = createIcmV2Floor({ ...t.accounting, request: () => data, context: t.core.domain, getSlot: () => t.slot,
        config: t.c, now: () => 0, logger: { debug() {}, info() {} } as any })
    const input = await t.inputFor("late", before.figure)
    assert.equal(floorNeed(input, t.c, t.f().capacity.input), 500)
    let offered: Awaited<ReturnType<typeof floor.floor>> | undefined
    await assert.doesNotReject(async () => {
        try { offered = await floor.floor(input) }
        finally {
            ctx.diagnostic(JSON.stringify({ counter: source.kind, allUnpriceable, failedCalls, bRelief, need: 500, reading: before.reading,
                records: offered?.commit?.records.map((record) => record.id) }))
            assert.ok(failedCalls.length > 0, "the actual floor reached the injected joint-count failure")
            assert.deepEqual(before.request.messages, canonical, "fault handling does not mutate canonical input")
            assert.deepEqual(before.view.messages, counted, "fault handling does not mutate counting input")
        }
    }, "an unpriceable candidate must not reject recovery of another countable candidate")
    if (allUnpriceable) { assert.deepEqual(offered, {}); return }
    assert.ok(offered?.commit); assert.equal(offered.commit.records.length, 1)
    const replacement = offered.commit.records[0]
    assert.ok(replacement.kind === "replace" && replacement.field === "tool.output")
    assert.equal(replacement.target.callID, "call_spare"); assert.equal(replacement.value, notice)
    assert.equal((replacement.meta as any).kind, "withholding")
    const delta = decodeAccountingDelta(offered.commit.delta, source.kind)!
    assert.equal(delta.raw!.total, bRelief, "only countable B earns relief; unchanged A earns none")
    assert.deepEqual(delta.restoration, { before: 0, after: 0 })
    const accepted = await t.core.domain.commit(SESSION, { ...offered.commit, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const rows = await t.core.domain.bodies(SESSION, [id("body"), id("spare")], { presented: true, boundary: t.f().model })
    for (const [index, expectedInput, expectedBody] of [[0, aInput, aBody], [1, bInput, notice]] as const) {
        const row = rows[index]; assert.ok(row.type === "assistant" && row.content[0].type === "tool")
        if (row.type !== "assistant" || row.content[0].type !== "tool" || row.content[0].state.status !== "completed") throw new Error("completed readback missing")
        assert.deepEqual(row.content[0].state.input, expectedInput)
        assert.deepEqual(row.content[0].state.content, [{ type: "text", text: expectedBody }])
    }
})

for (const variant of ["equal-pre", "no-base", "infinite-base", "not-enabled", "expired-before", "expired-during", "expired-after-price", "post", "changed-body"] as const)
test(`3B retry identity/budget contract: ${variant}`, async (ctx) => {
    const aBody = "UNPRICEABLE_SHARED_PRE " + "original ".repeat(40)
    const t = await setup({ body: aBody, spare: "countable B ".repeat(100) }), frame = t.accounting.getFrame(SESSION)!
    const before = structuredClone(frame.view.messages)
    if (variant === "post") before.push(before.splice(before.findIndex((message) => message.info.id === id("body")), 1)[0])
    const after = structuredClone(before), a = after.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_body")!
    const b = after.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_spare")!
    assert.ok(a.type === "tool" && a.state.status === "completed" && b.type === "tool" && b.state.status === "completed")
    if (variant === "changed-body") a.state.output += "changed"
    b.state.output = "small counted replacement"
    let answerCounts = 0, budgetLive = true
    const snapshots = structuredClone({ before, after }), counter: OverflowTokenCounter = { ...frame.counter,
        count: (text) => {
            if (variant === "expired-after-price" && text === "answer" && ++answerCounts === 2) budgetLive = false
            return frame.counter.count(text)
        },
        countBatch: (texts) => {
            if (texts.some((text) => text.startsWith("UNPRICEABLE_SHARED_PRE "))) throw new Error("declared joint-count failure")
            if (variant === "expired-after-price" && texts.length === 1 && texts[0] === "answer" && ++answerCounts === 2) budgetLive = false
            return frame.counter.countBatch(texts)
        } }
    const partition = applicationPartition(before, frame.reading, after)
    let checks = 0
    const retry = variant === "not-enabled" ? undefined : () => {
        checks++
        return budgetLive && variant !== "expired-before" && (variant !== "expired-during" || checks < 4)
    }
    const run = () => priceApplicationChange(t.slot.policy!, before, after, counter, partition, () => 0,
        variant === "no-base" ? null : variant === "infinite-base" ? Infinity : 100000,
        { restorationBefore: 0, retryUnchanged: retry })
    if (variant === "equal-pre") {
        const actual = run(), expected = priceApplicationChange(t.slot.policy!, before, after, frame.counter, partition, () => 0, 100000)
        const originalA = before.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_body")!
        const contribution = presentedPartContribution(originalA as any)!
        const canceled = frame.counter.countBatch(contribution.texts) + contribution.mediaTokens
        assert.ok(canceled > 0)
        assert.equal(actual.before.pre, expected.before.pre - canceled, "retain countable PRE operands; only the failed contribution is residualized")
        assert.equal(actual.after.pre, expected.after.pre - canceled)
        assert.deepEqual(actual.delta, expected.delta)
        assert.deepEqual(actual.removal, expected.removal)
        assert.equal(actual.before.post, expected.before.post, "absolute post operand is never canceled")
        assert.equal(actual.guard.preDelta, expected.guard.preDelta)
    } else {
        try { assert.throws(run, (error: any) => error?.name === "ProjectionValuationError", "only identical failed PRE mass with a finite base and live budget may cancel") }
        finally { if (variant === "expired-after-price") ctx.diagnostic(JSON.stringify({ answerCounts, budgetLive })) }
    }
    if (variant === "expired-before") assert.equal(checks, 1)
    if (variant === "expired-during") assert.ok(checks >= 4)
    if (variant === "expired-after-price") assert.equal(answerCounts, 2, "POST answer is priced on both retry sides, not the PRE census; the second count expires after its mask admission")
    assert.deepEqual({ before, after }, snapshots)
})

for (const variant of ["kept", "ordinary", "old-goal"] as const)
test(`S7 PUBLIC mixed Core preservation: ${variant}`, async (ctx) => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const f = await publicExecuteNormalizationFixture(false, variant), { t, goal, staged, stored, goalKept, range } = f
        assert.equal(f.refusal, undefined, String(f.refusal)); assert.equal(typeof f.report, "string")
        assert.equal(t.c.protectedUserMessages, false); assert.equal(t.c.contextAwareness.stepProtection, 0)
        assert.equal(t.c.stepProtection.enabled, false); assert.equal(t.c.tools.settings.appliedCallPlaceholders, false)
        assert.equal(f.unpromoted, true, "Core retention does not require promotion")
        assert.equal(f.current.basis.view.rows.find((row) => row.id === goal)!.keepOnly, goalKept)
        const removed = range.filter((row) => !goalKept || row !== goal)
        assert.deepEqual(staged.manageableMessageIds, removed)
        assert.deepEqual(staged.manageableToolIds, ["call_mixed_left", "call_mixed_right"])
        const mappedGoal = f.current.basis.mapped.messages.find((message) => message.info.id === goal)!
        assert.equal(mappedGoal.parts.some((part) => part.type === "tool"), false, "a genuine Core goal row has no representable tool outputs")
        assert.deepEqual(staged.outputAuthorityEvidence, { messagePreserveIds: [], externalBases: [] })
        assert.deepEqual(staged.preserveCallIds, []); assert.deepEqual(staged.preserveRefLabels ?? [], [])
        assert.equal(Object.hasOwn(f.args, "preserve"), false)
        assert.equal(staged.authoredKey?.messageId, id("public_stage")); assert.equal(staged.authoredKey?.callId, "call_public_compress")
        const rawRows = await t.core.domain.bodies(SESSION, undefined, { presented: false }) as unknown as readonly StoredRow[]
        const mapped = mapRows(SESSION, rawRows, stored.rows), graph = readRecordHistory(stored, mapped).graph
        assert.deepEqual(staged.authoredKey, authoredAt(mapped, f.stageSeq, "call_public_compress"))
        assert.deepEqual(publicPartition(graph), { selected: removed, removable: removed, retained: [], omitted: removed })
        assert.deepEqual(publicPartition(f.live.graph), publicPartition(graph))
        const exact = graph.records.find((record) => record.kind === "exact-compress")!
        assert.ok(exact.kind === "exact-compress"); if (exact.kind !== "exact-compress") throw new Error("mixed exact record missing")
        assert.deepEqual(exact.preserveEvidence, [], "NoAuthoredContractLeak: Core retention is not authored preserve evidence")
        assert.equal(f.calls.length, 1); assert.equal(f.revalues.length, 0)
        const x = f.calls[0]
        assert.ok(x.result.ok); if (!x.result.ok) throw new Error("mixed public commit refused")
        assert.equal(x.result.normalized?.length ?? 0, 0, "the compiler already knows the Core-mandated keep")
        assert.deepEqual(x.input.author, { kind: "tool-call", messageID: id("public_execute"), callID: "call_public_execute" })
        const carrier = x.input.records.find((record) => record.kind === "carrier")!
        assert.ok(carrier.kind === "carrier")
        const seqOf = (name: string) => t.core.drive.snapshot().rows.find((row) => row.message.id === id(name))!.seq
        const left = seqOf("mixed_left"), right = seqOf("mixed_right")
        assert.deepEqual([left, f.goalSeq, right], [f.goalSeq - 1, f.goalSeq, f.goalSeq + 1], "the left, goal and right rows are adjacent")
        assert.deepEqual((carrier.meta as any).direct, goalKept ? [[left, left], [right, right]] : [[left, right]])
        assert.deepEqual((carrier.meta as any).preserve, [])
        assert.equal((carrier.meta as any).authored.seq, f.stageSeq)
        const omits = stored.records.filter((record) => record.kind === "omit")
        assert.deepEqual(omits.flatMap((record) => record.targets), removed)
        const presented = await t.core.domain.view(SESSION, { presented: true, boundary: t.f().model })
        const bodies = await t.core.domain.bodies(SESSION, undefined, { presented: true, boundary: t.f().model })
        assert.equal(presented.rows.some((row) => row.id === id("mixed_left") || row.id === id("mixed_right")), false)
        assert.ok(presented.rows.some((row) => row.id === `ctx_${carrier.id}`), "the replacement block is actually presented")
        if (goalKept) {
            assert.equal(presented.rows.find((row) => row.id === goal)!.seq, f.goalSeq)
            assert.deepEqual(bodies.find((row) => row.id === goal), f.goalBefore, "the goal remains unchanged at its original Core position")
        } else assert.equal(presented.rows.some((row) => row.id === goal), false)
        if (variant === "old-goal") {
            assert.deepEqual((f.goalBefore as any).metadata, (bodies.find((row) => row.id === id("mixed_newer")) as any).metadata)
            assert.ok(f.current.basis.view.rows.find((row) => row.id === id("mixed_newer"))!.keepOnly)
            assert.ok(f.current.basis.view.rows.find((row) => row.id === id("mixed_kickoff"))!.keepOnly)
        }
        assert.equal(f.live.queued, 0); assert.equal(f.live.succeeded, true)
        ctx.diagnostic(JSON.stringify({ variant, actualKeepOnly: goalKept, x: x.result.revision, normalized: x.result.normalized,
            stagedRemovals: removed, compiledD: (carrier.meta as any).direct, actualPartition: publicPartition(graph), NoAuthoredContractLeak: true }))
    } finally { restore() }
})

for (const writer of ["state-only", "label-template"] as const) for (const held of [false, true])
test(`R81 PUBLIC later-writer ordering: ${writer}, ${held ? "pending correction" : "completed correction control"}`, async (ctx) => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    let releaseY!: () => void, releaseOther!: () => void
    const yGate = new Promise<void>((resolve) => { releaseY = resolve }), otherGate = new Promise<void>((resolve) => { releaseOther = resolve })
    let atY!: (value: { context: ContextDomain; entry: RecordsSession; batch: PublicCommit }) => void
    const reached = new Promise<Parameters<typeof atY>[0]>((resolve) => { atY = resolve })
    let repairAccepted = false, probeActive = false
    const entries: { pending: boolean; batch: PublicCommit; result?: PublicResult }[] = []
    const events: string[] = []
    const observe: PublicCommitObserver = async (batch, next, context, entry) => {
        if (typeof (batch.delta as any)?.correctsRevision === "number") {
            events.push("Y entered after real revalue"); atY({ context, entry, batch }); await yGate
            const result = await next() // the original real correction packet/result
            repairAccepted = result.ok; events.push(result.ok ? "Y accepted" : "Y refused"); releaseOther()
            return result
        }
        if (probeActive && batch.records.length === 0) {
            const observation = { pending: !repairAccepted, batch: structuredClone(batch), result: undefined as PublicResult | undefined }
            entries.push(observation); events.push(`other Core entry: pending=${observation.pending}`)
            // Instrumentation holds AFTER entry, not an ICM ordering safeguard.
            // Let Y win the real CAS so this probe cannot hide successful repair.
            if (observation.pending) await otherGate
            observation.result = await next(); return observation.result
        }
        return next()
    }
    let run: ReturnType<typeof publicExecuteNormalizationFixture> | undefined
    let writing: Promise<{ result: PublicResult | null } | { error: string }> | undefined
    try {
        run = publicExecuteNormalizationFixture(true, undefined, observe)
        const target = await Promise.race([reached, run.then((f) => {
            assert.fail(`public pipeline ended before the real Y boundary: ${JSON.stringify({ calls: f.calls, revalues: f.revalues, refusal: String(f.refusal) })}`)
        })])
        let finished: Awaited<typeof run> | undefined
        if (!held) { releaseY(); finished = await run }
        const view = await target.context.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        const entry = target.entry // the real public pipeline's already-loaded, writer-normalized entry
        assert.equal(entry.ownerState.writerSessionID, SESSION, "real pipeline supplied normalized writer identity")
        const labels = { ...icmLabelTemplate(defaultConfig), emit: view.template?.emit !== true }
        assert.notDeepEqual(labels, view.template, "label probe cannot take the unchanged-template no-op")
        const changedState = { ...entry.ownerState, resetCount: entry.ownerState.resetCount + 1 }
        probeActive = true
        const invoke = () => writer === "state-only"
            ? commitIcmV2State(target.context, SESSION, { base: view.revision, author: { kind: "preparation" }, state: changedState })
            : commitLabelTemplate(target.context, SESSION, view, labels, entry)
        writing = invoke().then((result) => ({ result }), (error) => ({ error: String(error) }))
        await new Promise<void>((resolve) => setImmediate(resolve))
        const entriesAfterOneTurn = entries.length
        releaseY(); finished ??= await run
        const outcome = await writing
        // OUTSIDE execute's internal catch: establish X/revalue/Y success before
        // interpreting any other writer observation as an ordering failure.
        assert.equal(finished.refusal, undefined)
        const x = finished.calls.find((call) => call.input.records.some((record) => record.kind === "omit"))!
        assert.ok(x?.result.ok); if (!x?.result.ok) throw new Error("real normalized X missing")
        const revision = x.result.revision, y = finished.calls.find((call) => (call.input.delta as any)?.correctsRevision === revision)
        assert.ok(x.result.normalized?.length)
        assert.equal(finished.revalues.length, 1); assert.equal(finished.revalues[0].revision, revision)
        assert.equal(finished.revalues[0].error, undefined); assert.ok(finished.revalues[0].value)
        assert.ok(y?.result.ok); if (!y?.result.ok) throw new Error("real correction Y was not accepted")
        assert.deepEqual(y.input.records, []); assert.equal(y.result.revision, 11)
        assert.deepEqual(finished.stored.state, y.input.state)
        assert.equal(decodeIcmV2State(y.input.state).stats.totalManageTokens, 0)
        assert.equal(view.revision, held ? revision : y.result.revision)
        if (!held) {
            assert.ok(entriesAfterOneTurn > 0, "the SAME helper/observer path reaches Core within the control's event-loop turn")
            assert.ok("result" in outcome && outcome.result?.ok, JSON.stringify(outcome))
            const after = await target.context.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
            assert.ok(after.revision > y.result.revision)
            if (writer === "state-only") assert.equal(decodeIcmV2State(after.state).resetCount, changedState.resetCount)
            else assert.deepEqual(after.template, labels)
        }
        ctx.diagnostic(JSON.stringify({ writer, held, x: revision, y: y.result.revision, base: view.revision, entriesAfterOneTurn,
            events, entries: entries.map((entry) => ({ pending: entry.pending, base: entry.batch.base, result: entry.result,
                stats: decodeIcmV2State(entry.batch.state).stats.totalManageTokens,
                adoptedThrough: decodeIcmV2State(entry.batch.state).normalizationsAdoptedThrough })), outcome }))
        assert.equal(entries.some((entry) => entry.pending), false,
            "a later ICM state/template writer must complete normalization or decline BEFORE sending its Core write")
    } finally {
        releaseY(); releaseOther()
        await Promise.allSettled([run, writing].filter((pending) => pending !== undefined))
        restore()
    }
})

// anchorfix review 2: `admitted` cases remove R with margins where the change's raw relief (305) exceeds the need
// (250). Only the bound control's guard admits it; a contradicted debit (reading total 80) and an unbound reading
// (R-76: no revision or attempt) admit less, so their primary offer must withhold.
const F3_CASES = [[true, false, undefined], [false, false, undefined], [false, true, undefined],
    [false, false, "bound control"], [false, false, "contradicted debit"], [false, false, "unbound reading"],
    [false, false, "degraded before figure"]] as const
for (const [preserveR, growth, admitted] of F3_CASES)
test(`F3 composed after-figure: ${admitted ? `removed R, admitted relief: ${admitted}` : preserveR ? "preserved R excludes post-R restoration" : growth ? "removed R by a change that grows the request: no relief, withholding offered" : "removed R: the after-figure stays on the before figure's basis, no restoration debt charged again"}`, async (ctx) => {
    const restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    try {
        const model = { providerID: "openai", id: "gpt-6.1-sol" } as ReturnType<typeof facts>["model"]
        const readingTotal = admitted === "contradicted debit" ? 80 : 10000
        const t = await setup({ model, now: () => 0, produceReadingAfterEnrollment: true, rows: [
            { seq: 1, message: decodeRow({ id: id("f3_goal"), type: "user", text: "Investigate the retained evidence", time: { created: 100 } }) },
            raw(2, "f3_left", [{ type: "text", text: "Earlier source analysis. ".repeat(80) }], { model }),
            raw(4, "reading", [{ type: "text", text: "The prior answer" }], { model, tokens: usage(readingTotal) }),
        ] })
        const state = t.slot.policy!, logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } }
        t.c.manageNotification = "off"; t.c.protectedUserMessages = false
        t.c.contextAwareness.stepProtection = 0; t.c.stepProtection.enabled = false
        t.c.tools.settings.appliedCallPlaceholders = false
        // anchorfix review finding 1 (growth): T's read is withholdable, with margins small enough that a change adding
        // tokens leaves a need only withholding can meet.
        t.c.contextAwareness.overflowProtection.excludedTools = growth || admitted ? ["grep", "compress"] : ["read", "grep", "compress"]
        if (growth || admitted) Object.assign(t.c.contextAwareness.overflowProtection, { safetyMargin: 0, operationalRoom: growth ? 500 : 250 })
        // C0's actual prepared/reading producers bind R before T or its products
        // exist. This is a fake historical-binding contract, not a native run.
        await t.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
            revision: t.f().revision, boundary: model, request: (await t.shown()).request })
        t.core.drive.reading({ assistantMessageID: id("reading"), tokens: usage(readingTotal) })
        Object.assign(t.f(), { reading: (await t.core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("reading"))! })
        // R-76's unbound offer shape (a fork-copied reading): no revision or attempt. Planted facts, not a live fork.
        if (admitted === "unbound reading") { delete (t.f().reading as any).revision; delete (t.f().reading as any).attempt }
        const boundR = structuredClone(t.f().reading!)
        const targetSeq = t.core.drive.snapshot().clock + 1
        t.core.drive.append(raw(targetSeq, "f3_target", [tool("call_f3_target", "original post-R source", "read")], { model }))
        const head = await t.core.domain.commit(SESSION, { base: (await t.core.domain.view(SESSION, { presented: false })).revision,
            author: { kind: "preparation" }, records: [{ id: "f3_old_head", kind: "replace", field: "tool.output",
                target: { messageID: id("f3_target"), callID: "call_f3_target" }, value: "old summarized head" }] })
        assert.ok(head.ok)
        const restoredBody = "Changed post-reading evidence. ".repeat(300)
        const target = t.core.drive.snapshot().rows.find((row) => row.seq === targetSeq)!.message as any
        target.content[0].state.content = [{ type: "text", text: restoredBody }]
        await t.core.drive.retire(["f3_old_head"])
        const retired = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: model })
        assert.equal(retired.records.find((r) => r.id === "f3_old_head")!.retired?.reason, "content-changed")

        state.contextAwareness.managementPhaseActive = true // C5 phase-policy consumer precondition.
        await t.project("f3_stage_request")
        const bridge = recordsToolBridge(t.core.domain, () => t.slot, t.c, logger, {
            select: t.accounting.select, valueApplication: t.accounting.valueApplication,
            revalue: t.accounting.revalue, applied: t.accounting.applied,
        })
        await bridge.readPolicyView(SESSION)
        const leftRef = state.messageRefs.byRawId.get(id("f3_left")), rRef = state.messageRefs.byRawId.get(id("reading"))
        assert.ok(leftRef && rRef)
        const args = { topic: "Earlier analysis", content: { startId: leftRef, endId: rRef, summary: growth
            ? "Retained after-figure synthesis; distinguish this material from the retained evidence. ".repeat(75) : "Retained after-figure synthesis." },
            ...(preserveR ? { preserve: [rRef] } : {}) }
        const stageSeq = t.core.drive.snapshot().clock + 1 // the head commit and retirement above already consumed revisions
        t.core.drive.append(raw(stageSeq, "f3_stage", [tool("call_f3_compress", "queued", "compress", {
            state: { status: "completed", input: structuredClone(args), content: [{ type: "text", text: "queued" }] },
        })], { model }))
        const context: ManageToolContext = { client: { session: { messages: async () => { throw new Error("unexpected SDK read") } } } as any,
            getState: () => state, logger, config: t.c, workingDirectory: "", ...bridge }
        await observeTestReadingRequest(state, id("f3_stage"), { providerId: model.providerID, modelId: model.id, apiModelId: model.id })
        const staged = await createCompressTool(context).execute(args, { sessionID: SESSION, messageID: id("f3_stage"), callID: "call_f3_compress",
            agent: "build", directory: "", worktree: "", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
        assert.match(String(staged), /Queued compress/)
        assert.equal(state.stagedOps.length, 1)
        const observations = new Map<string, ApplicationCountingObservation>()
        const floor = createIcmV2Floor({ ...t.accounting, context: t.core.domain, getSlot: () => t.slot, config: t.c, logger, now: () => 0,
            valueFloorApplication: (input, observe, current) => t.accounting.valueFloorApplication(input, (after) => {
                observations.set(after.delta.counter, after); observe?.(after)
            }, current) })
        Object.assign(t.hooks, { floor: floor.floor,
            preRender: async (input: Parameters<OwnerHooks["preRender"]>[0]) => { await floor.preRender(input); await t.accounting.preRender(input) },
            prepared: async (input: Parameters<OwnerHooks["prepared"]>[0]) => { await floor.prepared(input); await t.accounting.prepared(input) } })
        await t.core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: t.hooks })
        await t.project("f3_floor_request")
        const before = t.accounting.getFrame(SESSION)!, tailSeq = Math.max(...t.core.drive.snapshot().rows.map((row) => row.seq))
        assert.equal(tailSeq, stageSeq); assert.equal(before.counter.kind, "o200kBaseLiteral")
        assert.deepEqual(before.reading, boundR)
        assert.ok(before.view.anchorIndex >= 0)
        assert.ok(t.slot.accounting!.restorations!.some((r) => r.targets.some((target) => target.messageID === id("f3_target"))))
        assert.equal(before.restoration(before.view.messages), 0, "the genuinely pending T is post-R, so anchored restoration excludes it")
        if (growth) {
            // The staged compress removes R and adds more than it removes. Its after-figure must stay on the anchored before
            // figure's basis (no relief), so the primary offer withholds. A whole recount of the after-view against the
            // anchored before figure read the change of basis as relief and offered the omit alone (77892639).
            const offer: any = await floor.floor({ sessionID: SESSION, mode: "late", revision: before.revision, projected: before.figure,
                target: before.figure, rejected: { message: "fake late overflow" }, tailSeq } as any)
            const quoted = observations.get(before.counter.kind)!
            assert.ok(quoted && quoted.figure !== undefined && quoted.view.anchorIndex < 0, "PREMISE: the valued change removes R")
            assert.ok(quoted.relief! < 0, `PREMISE: the change adds tokens (relief ${quoted.relief})`)
            assert.equal(quoted.figure, before.figure - quoted.relief!, "the after-figure is the before figure less the change's own priced relief")
            const primary: any[] = offer.commit?.records ?? []
            ctx.diagnostic(JSON.stringify({ before: before.figure, quoted: quoted.figure, relief: quoted.relief,
                primary: primary.map((r) => [r.kind, r.meta?.kind]), fallback: (offer.fallback?.records ?? []).map((r: any) => [r.kind, r.meta?.kind]) }))
            assert.ok(primary.some((r) => r.meta?.kind === "withholding"), "the primary offer withholds: the change itself recovers nothing")
            return
        }
        if (admitted === "degraded before figure") {
            // A before figure with a byte-substituted term is no basis for the after-figure (review 2 finding 2): tier zero
            // is deferred, not failed. The queue stays staged, withholding is offered alone, and no failed attempt is left
            // for observe to settle.
            Object.assign(before, { degradation: { status: "planted", terms: ["planted"], droppedCandidates: [] } })
            const offer: any = await floor.floor({ sessionID: SESSION, mode: "late", revision: before.revision, projected: before.figure,
                target: before.figure, rejected: { message: "fake late overflow" }, tailSeq } as any)
            const last = ((t.slot as any).floor?.offers ?? []).at(-1)
            const offered: any[] = [...(offer.commit?.records ?? []), ...(offer.fallback?.records ?? [])]
            ctx.diagnostic(JSON.stringify({ offered: offered.map((r) => [r.kind, r.meta?.kind]), failure: last?.failure,
                afterFigure: observations.get(before.counter.kind)?.figure }))
            assert.equal(offered.some((r) => r.kind === "omit" || r.kind === "carrier"), false, "tier zero is not offered on a degraded before figure")
            assert.ok(offered.length && offered.every((r) => r.meta?.kind === "withholding"), "withholding is offered alone")
            assert.ok(last, "PREMISE: the floor recorded its offer")
            assert.equal(last.failure, undefined, "a deferral is not a failed management attempt")
            assert.equal(state.stagedOps.length, 1, "the queue stays staged")
            return
        }
        if (admitted) {
            const need = 250
            const offer: any = await floor.floor({ sessionID: SESSION, mode: "late", revision: before.revision, projected: before.figure,
                target: before.figure, rejected: { message: "fake late overflow" }, tailSeq } as any)
            const quoted = observations.get(before.counter.kind)!
            assert.ok(quoted && quoted.figure !== undefined && quoted.view.anchorIndex < 0, "PREMISE: the valued change removes R")
            const raw = quoted.delta.raw!
            const primary: any[] = offer.commit?.records ?? [], spent = before.figure - quoted.figure!
            ctx.diagnostic(JSON.stringify({ admitted, before: before.figure, quoted: quoted.figure, spent, relief: quoted.relief, raw,
                pre: quoted.delta.pre, primary: primary.map((r) => [r.kind, r.meta?.kind]), fallback: (offer.fallback?.records ?? []).map((r: any) => [r.kind, r.meta?.kind]) }))
            assert.ok(raw.total > need, `PREMISE: the change's raw relief (${raw.total}) exceeds the need (${need})`)
            assert.ok(primary.some((r) => r.kind === "omit"), "PREMISE: tier zero ran and the primary offer applies the queue")
            if (admitted === "bound control") {
                assert.equal(spent, raw.total, "a bound reading whose guard admits the debit spends the change's relief")
                assert.equal(primary.some((r) => r.meta?.kind === "withholding"), false, "the change alone meets the need")
                return
            }
            if (admitted === "unbound reading") {
                assert.equal(quoted.delta.pre, 0, "PREMISE: the unbound valuation records no pre-reading debit")
                assert.ok(raw.pre > need, `PREMISE: the raw pre-reading relief (${raw.pre}) alone would meet the need`)
                assert.equal(spent, raw.total - raw.pre, "against an unbound reading only the post-reading change is spent")
            } else assert.ok(spent < 0, `the guard rejects the contradicted debit, so the change spends nothing and its additions count (spent ${spent})`)
            assert.ok(spent < need, "the admitted relief does not meet the need")
            assert.ok(primary.some((r) => r.meta?.kind === "withholding"), "the primary offer withholds the remainder")
            return
        }
        const outcome = await t.core.drive.floor({ sessionID: SESSION, mode: "late", revision: before.revision, projected: before.figure,
            target: before.figure, rejected: { message: "fake late overflow" }, tailSeq })
        assert.equal(outcome.floor.accepted, "commit")
        const view = await t.core.domain.view(SESSION, { presented: false, bodies: true, boundary: model })
        const accepted = view.commits.find((c) => c.revision > before.revision && view.records.some((r) => r.createdSeq === c.revision && r.kind === "omit"))!
        assert.ok(accepted)
        assert.equal(accepted.authorKind, "preparation"); assert.equal(accepted.authorSeq, tailSeq)
        assert.equal(accepted.normalized?.length ?? 0, 0)
        assert.ok(view.records.some((r) => r.createdSeq === accepted.revision && r.kind === "carrier"))
        assert.equal(view.records.some((r) => r.createdSeq === accepted.revision && (r.meta as any)?.kind === "withholding"), false)
        assert.equal(view.records.some((r) => r.createdSeq === accepted.revision && r.kind === "omit" && r.targets.includes(id("reading"))), !preserveR)
        const quoted = observations.get(before.counter.kind)!
        assert.ok(quoted && quoted.figure !== undefined, "the SAME successful T0 valuation emitted its governing-P after-figure")
        const after = await t.project("f3_floor_request"), direct = t.accounting.getFrame(SESSION)!
        assert.equal(direct.counter.kind, before.counter.kind); assert.deepEqual(direct.reading, boundR)
        assert.equal(direct.view.anchorIndex >= 0, preserveR)
        assert.equal(after.request.messages.some((m) => m.id === id("reading")), preserveR)
        assert.ok(JSON.stringify(after.request.messages).includes(restoredBody), "the actual accepted request keeps T unchanged")
        const quotedRest = quoted.restoration(quoted.view.messages), actualRest = direct.restoration(direct.view.messages)
        ctx.diagnostic(JSON.stringify({ preserveR, tailSeq, readingRevision: boundR.revision, accepted: accepted.revision,
            counter: direct.counter.kind, before: before.figure, quoted: quoted.figure, actual: direct.figure,
            quotedAnchor: quoted.view.anchorIndex, actualAnchor: direct.view.anchorIndex, quotedRest, actualRest,
            heldBase: state.overflowBoundEffects.transaction?.base, baseline: state.contextAwareness.postManagementBaseline,
            raw: decodeAccountingDelta(accepted.delta, direct.counter.kind)?.raw, components: direct.projection!.components }))
        assert.equal(quotedRest, 0)
        // Absent R, the next request is counted whole (anchor-absent): T's restored body is in its recount once, so no
        // restoration debt is charged on top of it (the former full-view fallback charged it again).
        assert.equal(actualRest, 0, "no restoration debt is charged again on a whole recount")
        if (preserveR) assert.equal(quoted.figure, direct.figure, "the current-frame T0 after-figure must use the direct after-request kernel's anchor/restoration policy")
        else {
            assert.ok(direct.figure >= before.counter.count(restoredBody), "the whole recount includes T's restored body")
            // The change removed R: its floor after-figure stays on the anchored before figure's basis, never a whole recount.
            assert.equal(quoted.figure, before.figure - quoted.relief!, "the after-figure is the before figure less the change's own priced relief")
        }
    } finally { restoreBinding() }
})

// Last while RED: the production mutation lane intentionally tombstones this
// fixture's shared session after installation fails. Run its healthy control first.
for (const growthHeavy of [false, true])
test(`PUBLIC stats epoch discriminator: ${growthHeavy ? "normalized zero credit retains A after genuine B transition" : "positive B credit folds once"}`, async (ctx) => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const f = await publicExecuteNormalizationFixture(growthHeavy, undefined, undefined, { priorEpoch: true, growthHeavy })
        const x = f.calls.find((call) => call.input.records.some((record) => record.kind === "omit"))
        const y = f.calls.find((call) => (call.input.delta as any)?.correctsRevision === (x?.result.ok ? x.result.revision : -1))
        const proposed = decodeAccountingDelta(f.valued?.delta), accepted = decodeAccountingDelta(f.revalues[0]?.value?.delta)
        ctx.diagnostic(JSON.stringify({ growthHeavy, refusal: String(f.refusal), prior: f.prior?.stats,
            activeEpoch: f.state.ordinaryCounterEpoch, proposedCredit: f.valued?.effects.credit,
            proposedRaw: proposed?.raw, acceptedCredit: f.revalues[0]?.value?.effects.credit, acceptedRaw: accepted?.raw,
            calls: f.calls.map(({ input, result }) => ({ records: input.records.length,
                corrects: (input.delta as any)?.correctsRevision, result })), live: f.live.stats, saved: f.saved.stats }))
        assert.ok(f.prior && f.prior.stats.totalManageTokens > 0)
        assert.equal(f.state.ordinaryCounterEpoch, f.prior.transition)
        assert.notEqual(f.prior.transition, f.prior.epoch)
        assert.ok(f.valued)
        // Outside execute's catch: establish actual durable acceptance before
        // claiming anything about the final live install or a refusal's cause.
        assert.ok(x?.result.ok, "the real public X must be accepted")
        if (!x?.result.ok) throw new Error("public epoch X was not accepted")
        if (growthHeavy) {
            assert.ok(x.result.normalized?.length)
            assert.equal(f.valued.effects.credit, 0, "the actual proposed growth-heavy valuation earns zero")
            assert.equal(proposed!.counter, f.ordinary.profileId)
            assert.ok(proposed!.raw!.total < 0, "zero credit comes from real proposed growth, not a zero-effect packet")
            assert.equal(f.revalues.length, 1)
            assert.ok(y?.result.ok, "the real normalized Y must be accepted")
            assert.equal(f.revalues[0].value!.effects.credit, 0, "the accepted corrected valuation also earns zero")
            assert.equal(accepted!.counter, f.ordinary.profileId)
            assert.ok(accepted!.raw!.total < 0, "the normalized accepted carrier still adds real mass")
            assert.deepEqual(f.saved.stats, f.prior.stats)
            assert.equal(f.refusal, undefined, "a legitimate old statistics epoch must not reject the final zero-credit install")
            assert.deepEqual(f.live.stats, f.prior.stats)
            assert.equal(f.live.queued, 0)
        } else {
            assert.ok(f.valued.effects.credit > 0)
            assert.equal(y, undefined)
            assert.equal(f.refusal, undefined)
            assert.equal(f.saved.stats.counterEpoch, f.prior.transition)
            assert.equal(f.saved.stats.totalManageTokens, f.valued.effects.credit)
            assert.equal(f.saved.stats.manageTokenCounter, 0)
            assert.equal(f.saved.stats.epochTotals![f.prior.epoch].totalManageTokens, f.prior.stats.totalManageTokens)
            assert.deepEqual(f.live.stats, f.saved.stats, "one real B credit is folded once, not copied then added")
        }
    } finally { restore() }
})

// fu2 Q9 review finding 1 (Associate-GPT): restoreWork rebuilt the accumulation
// counter after its accounting adoption whatever the user's awareness setting. v1 with awareness off leaves a
// pending rebuild pending until the first enabled step. Input-state plant over an established currency.
for (const enabled of [false, true])
test(`fu2 Q9: restoreWork with awareness ${enabled ? "on rebuilds the counter (control)" : "off keeps the pending rebuild pending"}`, async () => {
    const { t } = await normalizedAcceptedFixture()
    const h = await servicesHarness((config) => Object.assign(config, t.c),
        { snapshot: t.core.drive.snapshot(), reading: t.f().reading })
    try {
        const f = await h.prepare(t.f().reading)
        const slot = h.owner.sessions.get(SESSION)!, p = slot.policy!
        const read = await readPolicyView(h.context, SESSION, slot, h.config, h.logger)
        h.config.contextAwareness.enabled = enabled
        p.accumulationAnchor = 7000
        p.accumulationCounter = 0
        p.accumulationNeedsDerive = true
        await h.services.accounting.restoreWork(f, slot as any, read)
        const after = { counter: p.accumulationCounter, anchor: p.accumulationAnchor, derive: p.accumulationNeedsDerive }
        if (enabled) {
            assert.equal(after.derive, false, "PREMISE: the fixture reaches the rebuild")
            assert.ok(after.counter > 0)
        } else assert.deepEqual(after, { counter: 0, anchor: 7000, derive: true })
    } finally { await h.close() }
})

for (const mode of ["thrown-miss", "ordinary", "none"] as const)
    test(`S2 F2 floor consumer: a queue basis from an indexed read ${mode === "thrown-miss" ? "that misses is discarded and valued once more on a full read" : mode === "ordinary" ? "with an ordinary error keeps today's failure path" : "is used as is"}`, async () => {
        const t = await setup(), op = await t.stage()
        const log = createS14Log(() => t.core.drive.snapshot().rows as never)
        const index = createRowIndex({ changes: log.changes as never, changesRevision: log.changesRevision,
            bodies: (sid, ids) => t.core.domain.bodies(sid, ids, { presented: false }),
            logger: { forSession: () => ({ debug() {}, warn() {}, info() {}, error() {} }) } as never })
        // Cold fix: an earlier management-state action published the lazily built index.
        await primeRowIndex(index, SESSION, (boundary) => t.core.domain.view(SESSION, { presented: false, boundary: boundary as never, bodies: true }),
            () => t.core.domain.bodies(SESSION, undefined, { presented: false }))
        const indexed = await readPolicyView(t.core.domain, SESSION, t.slot, t.c, { debug() {}, info() {}, warn() {} } as never,
            undefined, undefined, undefined, false, false, index)
        assert.equal(indexed.indexed, true, "test premise: the retained basis came from an indexed read")
        t.slot.queueBasis = indexed.basis
        let armed = mode !== "none"
        plantLateReadForTests((consumer) => {
            if (consumer !== "floor" || !armed) return
            armed = false
            if (mode === "ordinary") throw new Error("ordinary floor failure")
            throw new IcmV2UnloadedBody("msg_planted", "content.0.text") // a strict consumer read of an unloaded leaf
        })
        try {
            const outcome = await t.core.drive.floor(await t.inputFor())
            if (mode === "ordinary") {
                assert.ok(t.logs.some((entry: any) => /tier zero retained/.test(JSON.stringify(entry))))
                assert.equal(index.stats().fallbacks, 0, "no miss: no fallback")
                assert.equal(t.slot.policy!.stagedOps[0], op, "the failed tier zero applied nothing: the queue is retained")
                return
            }
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify(t.logs))
            assert.equal(index.stats().fallbacks, mode === "thrown-miss" ? 1 : 0)
            if (mode === "thrown-miss") assert.ok(t.logs.some((entry: any) => /queue basis missed/.test(JSON.stringify(entry))),
                "the missed basis was discarded and the queue valued again on a full read")
        } finally { plantLateReadForTests(undefined) }
    })
// Cost fix D3 first build item (review af8ab6ef S1/F2): the floor reads the active view through
// the lazy per-call resolver and prices each exact counted form once per call. Differential: the
// same floor with both fixes against neither, on separate equivalent setups.
async function d3Floor(arm: "fixed" | "reference", scenario: "a2" | "t0", counted?: Map<string, number>) {
    const spare = "recoverable spare ".repeat(70)
    const t = scenario === "a2" ? await setup({ body: "source ".repeat(200), spare }) : await setup()
    if (scenario === "a2") {
        t.c.tools.settings.appliedCallPlaceholders = false
        t.c.contextAwareness.overflowProtection.safetyMargin = 0
        t.c.contextAwareness.overflowProtection.operationalRoom = 500
        t.core.drive.append(raw(6, "second_spare", [tool("call_second_spare", spare)]))
        await t.project("growth_request")
    }
    const before = t.accounting.getFrame(SESSION)!
    await t.stage(scenario === "a2" ? "GROWTH ".repeat(330) : "short")
    const spy = { eager: 0, lazy: 0 }
    const getFrame = (sessionID: string) => {
        const frame = t.accounting.getFrame(sessionID)
        return frame && { ...frame, resolveActive: () => { spy.eager++; return frame.resolveActive() },
            activeOutputs: arm === "reference" ? () => frame.resolveActive() : () => { spy.lazy++; return frame.activeOutputs() } }
    }
    // Gap study G1-A: optionally count every single-text call the floor makes on the request's own counter.
    const wrapped = new WeakMap<object, any>()
    const wrap = (c: any) => { if (!counted || !c) return c; let w = wrapped.get(c); if (!w) { w = { kind: c.kind,
        count: (text: string) => { counted.set(text, (counted.get(text) ?? 0) + 1); return c.count(text) }, countBatch: (texts: string[]) => c.countBatch(texts) }; wrapped.set(c, w) } return w }
    const request = (slot: any) => { const d = t.accounting.request(slot); return d && { ...d, counter: wrap(d.counter) } }
    const floor = createIcmV2Floor({ ...t.accounting, request, getFrame, context: t.core.domain, getSlot: () => t.slot, config: t.c,
        logger: { debug() {}, info() {}, warn() {} } as any })
    const input = scenario === "a2" ? { ...await t.inputFor("late", before.figure), tailSeq: 6 } : await t.inputFor()
    if (arm === "reference") setFloorLocalPricingForTests(false)
    floorPricingStatsForTests(true)
    try {
        const offered = await floor.floor(input)
        const hitKeys = floorPricingHitsForTests()
        const stats = floorPricingStatsForTests(true)
        const text = JSON.stringify(offered, (_key, value) => value instanceof Map ? [...value] : value instanceof Set ? [...value] : value)
            .replace(/\b1[78]\d{11}\b/g, "<time>").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
        return { offered, text, spy, stats, hitKeys }
    } finally { setFloorLocalPricingForTests(true) }
}
for (const scenario of ["a2", "t0"] as const) test(`D3 first item (${scenario}): the lazy active view and local pricing leave the floor's proposal byte-identical`, async () => {
    const reference = await d3Floor("reference", scenario), fixed = await d3Floor("fixed", scenario)
    assert.ok(reference.offered.commit, "calibration: the scenario proposes a tier-zero batch")
    assert.ok((reference.offered.commit!.records ?? []).some((record) => (record.meta as any)?.kind === "withholding"),
        "calibration: and withholds, so the candidate walk reads the active view")
    if (fixed.text !== reference.text) { let i = 0; while (fixed.text[i] === reference.text[i]) i++
        assert.fail(`proposals differ at ${i}: ${JSON.stringify(fixed.text.slice(Math.max(0, i - 80), i + 80))} vs ${JSON.stringify(reference.text.slice(Math.max(0, i - 80), i + 80))}`) }
    assert.ok(fixed.text.length > 1000, "calibration: a substantive proposal is compared")
    assert.equal(fixed.spy.eager, 0, "the floor never materializes the whole table")
    assert.ok(fixed.spy.lazy >= 1, "it reads the active view through the per-call resolver")
    assert.ok(fixed.stats.hits > 0, "repeated counted forms were answered by the memo")
    assert.equal(fixed.stats.misses, fixed.stats.distinct, "one memo per counter for the whole call: each counted form is counted once")
    assert.deepEqual(reference.stats, { hits: 0, misses: 0, distinct: 0, countForms: 0, countHits: 0 }, "calibration: the reference arm prices without the memo")
})
test("Gap study G1-A: the candidate walk and each replacement count through the floor's call-local memo", async () => {
    // The reach floor and collectCandidates count single texts (count) and replacement counts each
    // candidate's body: with G1-A those single-text forms enter the same memo composition uses.
    const counted = new Map<string, number>()
    const fixed = await d3Floor("fixed", "a2", counted)
    assert.ok(fixed.offered.commit, "calibration: a substantive floor")
    const outputs = [...counted].filter(([text]) => text.includes("recoverable spare"))
    assert.ok(outputs.length > 0, "calibration: the withheld outputs are counted as single texts")
    assert.deepEqual(outputs.map(([, calls]) => calls), outputs.map(() => 1), "each withheld output reaches the counter once in the whole floor call")
    assert.ok(fixed.stats.countForms > 0, "single-text counts (the candidate walk, replacements) are answered by the floor's memo")
    const outputHits = [...fixed.hitKeys].filter(([key]) => key.startsWith("c") && key.includes("recoverable spare"))
    assert.ok(fixed.stats.hits > 0, "and a repeated counted form is answered without recounting")
    assert.equal(fixed.stats.misses, fixed.stats.distinct, "each counted form is counted once for the whole call")
})
test("Gap study guard: every count of the floor's synchronous build runs before any microtask, so build never awaits", async () => {
    let first = true, fired = false, counts = 0, late = 0
    plantFloorCountForTests(() => {
        counts++
        if (first) { first = false; queueMicrotask(() => { fired = true }) } else if (fired) late++
    })
    try {
        const fixed = await d3Floor("fixed", "a2")
        assert.ok(fixed.offered.commit, "calibration: a substantive floor")
    } finally { plantFloorCountForTests(undefined) }
    assert.ok(counts > 1, `calibration: the build counted through the floor's pricing (${counts} counts)`)
    assert.equal(late, 0, "no count of the build ran after a microtask: nothing in build yielded to the event loop")
})