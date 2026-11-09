/**
 * F-3 (CP-ctx-074 Rev 45, option a): a request ICM 3.x counts WHOLE (R-88's full view before the first in-epoch
 * reading, and survival's count of a request whose preparation has not finished) is denominated in the serving
 * route's QUALIFIED counter when the registry qualifies one, and in that route's declared incumbent otherwise.
 *
 * Before this change the full view fell to `resolveStepOverflowCounter`'s tier 3 fresh scan, which never consults
 * the registry: on Claude 5 it counted in `claude2x1.35`, under the qualified `claudeUtokV5Opus` count by 22.0% at
 * 5K of content and 10.4% at 200K (Partner-Opus's F-3 instrument, agent/icm3-a6r `testing/icm3-a6r/f3`). This file
 * carries that measurement as a regression, with an independent reference: the qualified counter applied to the
 * request's own texts (system parts, tool-definition JSON, message texts), never ICM's projection function.
 *
 * Parity reference: pinned canonical v1's whole transform on the same rows with no provider reading. It computes no
 * figure at all on such a step (no ordinary count, no projection, no status figure), so the 3.x figure is never
 * below it; the test records that and would compare against any figure v1 did compute.
 *
 * Author: Associate-Opus (ses_e4053463affeDRXrIqiHftlXB1) 2026-11-09T04:03-06:00
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { ToolDefinition } from "@opencode/ai/effect"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { createA3Fixture, tool, v1Input } from "./host-v2-a3-phaseb-fixture"
import { loadA3V1 } from "./host-v2-a3-v1"
import { setup, logger, id, usage, request } from "./instruments/icm3-accounting-fixture"
import { loadClaudeUtokV5OpusCounter, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER, LEGACY_BODY_PROFILE_ID } from "../lib/accounting/legacy-body-counter"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch"
import { buildOverflowProjectionTransaction } from "../lib/messages/overflow-currency"
import { markIcmHookStart } from "../lib/host/v2/state-commit"
import { readPolicyView } from "../lib/host/v2/policy-view"
import type { ContextDomain } from "../lib/host/v2/owner-contract"

const ROOT = join(import.meta.dirname, "..")
const CLAUDE = { providerID: "anthropic", id: "claude-opus-5" } as any
const QUALIFIED = CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId
const SIZES = (process.env.F3_SIZES ?? "5000,20000,80000,200000").split(",").map(Number)
/** ICM counts the full view as ONE joined batch (`texts.join(" ")`) plus 4 per counted message; the reference sums
 * per-text counts. The join seam is unmeasured in general (grounding §7.7); measured here it stays well inside this. */
const SEAM_TOLERANCE = 0.005

/** Repository code and prose, cut into tool-result-sized chunks: never conversation data. */
function corpus(): string[] {
    const files = ["lib/host/v2/accounting.ts", "README.md", "lib/messages/overflow-protection.ts", "lib/prompts/system.md",
        "lib/host/v2/floor.ts", "CHANGELOG.md", "lib/state/staged-queue.ts"].map((file) => join(ROOT, file)).filter(existsSync)
    const chunks: string[] = []
    for (const file of files) {
        const text = readFileSync(file, "utf8")
        for (let i = 0; i + 6000 <= text.length; i += 6000) chunks.push(text.slice(i, i + 6000))
    }
    return chunks
}
/** A fixed, realistic request prefix from this repository's own prompts: two system parts and four tool definitions. */
const SYSTEM = ["system.md", "mode-optimize.md"].map((name) => readFileSync(join(ROOT, "lib/prompts", name), "utf8"))
const TOOLS = ["compress", "prune", "extract-distill", "execute-management"].map((name) => new ToolDefinition({ name,
    description: readFileSync(join(ROOT, "lib/prompts", `${name}.md`), "utf8"),
    inputSchema: { type: "object", properties: { targets: { type: "array", items: { type: "string" } }, summary: { type: "string" } } } }))

/** String leaves of a structured value, without its type tags: the text a provider tokenizes. */
const leaves = (value: unknown, key = ""): string[] => typeof value === "string" ? (key === "type" ? [] : [value])
    : Array.isArray(value) ? value.flatMap((item) => leaves(item))
    : value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => leaves(v, k)) : []
const messageTexts = (request: any): string[] => request.messages.flatMap((message: any) => message.content.flatMap((part: any) =>
    part.type === "text" ? [part.text] : part.type === "tool-call" ? [JSON.stringify(part.input ?? {})] :
        part.type === "tool-result" ? leaves(part.result) : []))

function contentRows(size: number, count: { count(text: string): number }) {
    const chunks = corpus(), rows: any[] = []
    let tokens = 0, n = 0
    while (tokens < size) {
        const text = chunks[n % chunks.length] + (n >= chunks.length ? ` [repeat ${n}]` : "")
        rows.push({ id: `msg_f3_${n}`, type: "assistant", agent: "build", model: CLAUDE,
            content: [{ type: "text", text: `Reading part ${n}.` }, tool(`call_f3_${n}`, text, "read", { path: `part-${n}.ts` })],
            time: { created: 1000 + n * 10, completed: 1001 + n * 10 }, finish: "tool-calls" })
        tokens += count.count(text)
        n++
    }
    return rows
}

/** Pinned canonical v1 (ICM_V1_PHASE_ORACLE), its own whole transform, on the same rows with NO provider reading
 * (or, as the instrument's positive control, with one `reading`-token reading on the last row). */
async function v1NoReading(rows: any[], reading?: number) {
    if (reading !== undefined) rows = [...rows.slice(0, -1), { ...rows.at(-1), tokens: usage(reading) }]
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.ok(root, "ICM_V1_PHASE_ORACLE must name canonical v1")
    const oracle = await loadA3V1(root)
    const capacity = await import(pathToFileURL(`${root}/lib/state/context-count.ts`).href)
    const encode = (input: any) => {
        const row = v1Input(input)
        if (row.info.role === "user") Object.assign(row.info, { model: { providerID: CLAUDE.providerID, modelID: CLAUDE.id } })
        else Object.assign(row.info, { providerID: CLAUDE.providerID, modelID: CLAUDE.id })
        return row
    }
    const history = [
        { id: "msg_goal", type: "user", text: "Investigate the evidence", time: { created: 100 } },
        ...rows,
    ].map(encode), sid = history[0].info.sessionID
    // The independent encoder's default step-finish usage is zero: no tokenized reading exists.
    if (reading === undefined) assert.ok(history.every((row: any) => row.info.role !== "assistant" ||
        row.parts.every((part: any) => part.type !== "step-finish" || (!part.tokens.output && !part.tokens.reasoning))))
    const config = oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig)
    Object.assign(config, { snapshots: "off", compactionAuto: false, manageNotification: "off" })
    config.contextAwareness.modelModes = {}
    const quiet: any = { forSession: () => quiet, saveContextSnapshot: async () => {},
        ...Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, () => {}])) }
    const state = oracle.factory.createSessionState(await oracle.registry({ legacyCounter: oracle.legacyCounter, logger: quiet }))
    Object.assign(state, { sessionId: sid, agentName: "build", modelId: CLAUDE.id, modelContextLimit: 1_000_000,
        modelInputLimit: 1_000_000, modelLimitsFor: { providerId: CLAUDE.providerID, modelId: CLAUDE.id, apiModelId: CLAUDE.id } })
    state.contextAwareness.usableCapacity = 1_000_000
    const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async () => ({}) } }
    const transform = oracle.transform(client, new Map([[sid, state]]), quiet, config)
    const writes: any[] = []
    const output = { messages: structuredClone(history) }
    await transform({ sessionID: sid, responseID: "msg_f3_full", purpose: "prompt",
        model: { providerID: CLAUDE.providerID, modelID: CLAUDE.id },
        notices: { requestOnly: "refuse", store: async (input: any) => { writes.push(input); return "stored" } } }, output)
    const figure = capacity.getCapacityFigure(state)
    const inject = await import(pathToFileURL(`${root}/lib/messages/inject.ts`).href)
    return {
        ordinary: state.contextAwareness.lastTokenCount as number | null,
        estimate: state.nextRequestEstimate?.count ?? null as number | null,
        projection: state.lastOverflowProjection?.projectedTokens ?? null as number | null,
        capacity: figure?.count ?? null as number | null,
        // v1's own status-line figure (`ICM · [context: …]`), from the selector its status text uses; "" when none.
        status: inject.formatContextFigure(state, config) as string,
        currency: figure?.currency ?? null,
        notices: writes.length,
    }
}

const measured: any[] = []
for (const size of SIZES)
test(`F-3: an R-88 full view on Claude 5 counts in ${QUALIFIED}, within the join seam of an independent count, never below v1 (${size} tokens of content)`, async (t) => {
    const utok = await loadClaudeUtokV5OpusCounter()
    const rows = contentRows(size, utok)
    const h = await createA3Fixture({ model: CLAUDE })
    let v2: any
    try {
        for (const input of rows) h.append({ ...input, time: { created: (h.core.drive.snapshot().clock + 1) * 100,
            completed: (h.core.drive.snapshot().clock + 1) * 100 + 1 } })
        const mutate = (system: readonly string[], tools: readonly ToolDefinition[]) => (request: any) => {
            request.system = system.map((text) => ({ type: "text", text }))
            request.tools = [...tools]
        }
        const step = await h.prepare("msg_f3_full", 0, { reading: null, mutate: mutate(SYSTEM, TOOLS) })
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.view.anchorIndex, -1, "PREMISE: R-88 counts the whole request, with no reading")
        assert.equal(frame.reading, undefined)
        const policy = h.state()
        // THE CURRENCY: the serving route's qualified profile, not the static incumbent.
        assert.equal(frame.counter.kind, QUALIFIED, "the full view is denominated in the route's qualified counter")
        // INDEPENDENT REFERENCE: the qualified counter over the request's own texts.
        const request: any = step.request
        const toolsJson = JSON.stringify(request.tools)
        const sum = (texts: readonly string[]) => texts.reduce((total, text) => total + utok.count(text), 0)
        const parts = { system: sum(SYSTEM), tools: utok.count(toolsJson), messages: sum(messageTexts(request)) }
        const reference = parts.system + parts.tools + parts.messages
        const components = frame.projection!.components
        const figure = step.projection.figure
        const counted = components.postReadingGrowth - 4 * request.messages.length
        v2 = { counter: frame.counter.kind, figure, reference, parts, components, messages: request.messages.length,
            seam: (counted - reference) / reference }
        assert.ok(figure >= reference, `never below the qualified count of the request (${figure} < ${reference})`)
        assert.ok(Math.abs(counted - reference) <= reference * SEAM_TOLERANCE,
            `counted body ${counted} within ${SEAM_TOLERANCE * 100}% of the independent qualified count ${reference}`)
        assert.equal(components.baseTokens, 0, "a whole count has no base: nothing in it came out of E's arithmetic")
        // THE ESTIMATE carries the figure's own currency and gate.
        assert.equal(policy.nextRequestEstimate?.count, figure)
        assert.equal(policy.nextRequestEstimate?.currency, QUALIFIED)
        assert.equal(activeOrdinaryCounter(policy).profileId, QUALIFIED, "PREMISE: this fixture's retained epoch E is the same profile")
        assert.equal(policy.nextRequestEstimate?.requiresPValuation, false, "P = E here, so the queue gate stays open")
        // DISCRIMINATING PREFIX CHECK, first size only: the system and tool definitions are in the SAME currency,
        // each worth its own qualified count, not dropped and not counted in a second arithmetic.
        if (size === SIZES[0]) {
            const noTools = await h.prepare("msg_f3_full", 1, { reading: null, mutate: mutate(SYSTEM, []) })
            const noSystem = await h.prepare("msg_f3_full", 2, { reading: null, mutate: mutate([], TOOLS) })
            const toolDrop = figure - noTools.projection.figure, systemDrop = figure - noSystem.projection.figure
            v2.drops = { tools: toolDrop, system: systemDrop }
            const near = (actual: number, expected: number, what: string) =>
                assert.ok(Math.abs(actual - expected) <= Math.max(8, expected * 0.01), `${what}: ${actual} vs qualified ${expected}`)
            // `[]` serializes to nothing in the batch; the tool-definition JSON is the whole tool term.
            near(toolDrop, parts.tools, "tool definitions are in the full view in the qualified currency")
            near(systemDrop, parts.system, "system text is in the full view in the qualified currency")
        }
    } finally { await h.close() }
    // PARITY: today's ICM (pinned canonical v1) on the same rows, no reading.
    const v1 = await v1NoReading(rows)
    const v1Figure = v1.capacity ?? v1.estimate ?? v1.projection ?? v1.ordinary
    assert.ok(v2.figure >= (v1Figure ?? 0), `never below v1's no-reading figure (${v2.figure} < ${v1Figure})`)
    const { notices: _notices, ...figures } = v1
    assert.deepEqual(figures, { ordinary: null, estimate: null, projection: null, capacity: null, status: "", currency: null },
        "PREMISE (recorded): v1 computes no figure on a step with no provider reading")
    let control: any
    if (size === SIZES[0]) {
        // POSITIVE CONTROL: the same driver and readers see v1's figures when v1 has a reading to compute them from.
        control = await v1NoReading(rows, 40_000)
        assert.equal(control.ordinary, 40_001, "the instrument reads v1's ordinary figure when one exists")
        assert.ok(control.capacity !== null && control.capacity >= 40_001, "and its capacity figure")
        assert.match(control.status, /^ICM · \[context: ~?[\d.]+K\//, "and its status-line figure")
    }
    measured.push({ size, v2, v1 })
    t.diagnostic("F3QUAL " + JSON.stringify({ size, v2, v1, control }))
})

for (const mode of ["prepare", "late"] as const)
test(`F-3 floor (${mode}): on an R-88 full view the floor needs, values and withholds in the same qualified currency, and recovers`, async () => {
    const utok = await loadClaudeUtokV5OpusCounter()
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        for (const input of contentRows(20_000, utok)) h.append({ ...input, time: { created: (h.core.drive.snapshot().clock + 1) * 100,
            completed: (h.core.drive.snapshot().clock + 1) * 100 + 1 } })
        h.window(36_000)
        const mutate = (request: any) => { request.system = SYSTEM.map((text) => ({ type: "text", text })); request.tools = [...TOOLS] }
        const before = await h.prepare("msg_f3_floor", 0, { reading: null, finish: false, mutate })
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.view.anchorIndex, -1)
        assert.equal(frame.counter.kind, QUALIFIED)
        assert.equal(before.projection.overTrigger, true, `PREMISE: the full view is over the trigger (${before.projection.figure})`)
        const offered = await h.floor(before, mode)
        assert.equal(offered.floor.accepted, "commit", `the floor committed: ${JSON.stringify(offered.floor)}`)
        const view = await h.core.domain.view(h.sid, { presented: false })
        const withheld = view.records.filter((entry: any) => !entry.retired && entry.meta?.kind === "withholding")
        assert.ok(withheld.length > 0, `the floor withheld: ${JSON.stringify(offered.floor).slice(0, 400)}`)
        for (const record of withheld) assert.equal((record.meta as any).counter, QUALIFIED, "each withholding is valued in the figure's currency")
        const after = await h.prepare("msg_f3_floor", 1, { reading: null, promote: false, mutate })
        assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, QUALIFIED)
        // Late-mode adoption of the withholding map follows its own path; the presented view is what is counted here.
        if (mode === "prepare") assert.ok(h.state().overflowWithheldOutputs.size > 0, "the withholding is adopted")
        const trigger = after.projection.figure && h.services.accounting.getFrame(h.sid)!.projection!.triggerThreshold
        assert.ok(after.projection.figure <= trigger, `recovered below the trigger in the same currency (${after.projection.figure} > ${trigger})`)
    } finally { await h.close() }
})

/** A reading read held inside preRender, as when Core has stopped waiting for that preparation. */
function hold() {
    let armed = false, release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const inside = new Promise<void>((resolve) => { entered = resolve })
    return { arm: () => { armed = true }, release: () => release(), inside,
        async pass(matches: boolean) { if (armed && matches) { armed = false; entered(); await gate } } }
}

test("F-3 survival: an unfinished preparation's whole count uses this request's qualified counter, without touching the live policy", async () => {
    const BIG = 60_000
    const t = await setup({ tokens: usage(BIG) }, "survival evidence row ".repeat(BIG / 4))
    t.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const h = hold()
    // Held at the population read for the new model's boundary: before this preparation binds the new request's
    // model, so the live policy still names the previous request's (survival F1's discriminating position).
    const context: ContextDomain = { ...t.fake.domain, view: async (...args) => {
        await h.pass(typeof args[1].boundary === "object" && (args[1].boundary as any)?.id === CLAUDE.id)
        return t.fake.domain.view(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    // The session so far ran on an unqualified route: its retained epoch E is legacy arithmetic.
    assert.equal(activeOrdinaryCounter(t.slot.policy!).profileId, LEGACY_BODY_PROFILE_ID, "PREMISE: E is legacy")
    const claude = { ...t.f, model: CLAUDE, apiModelID: CLAUDE.id }
    h.arm()
    const preparing = accounting.preRender(claude)
    await h.inside
    const input = { ...claude, assistantMessageID: id("switch"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    markIcmHookStart(input, performance.now() - 60) // past project's waiting share: counted whole (survival)
    const raced = await accounting.project(input), frame = accounting.getFrame(SESSION)!
    const estimate = t.slot.policy!.nextRequestEstimate
    assert.ok(!t.slot.policy!.countedProjectionBasisIds.has(QUALIFIED), "survival's valuation writes no live ledger")
    assert.equal(t.slot.policy!.modelLimitsFor?.modelId, t.f.model.id, "PREMISE: the live policy still names the previous request's model")
    h.release(); await preparing
    assert.equal(frame.counter.kind, QUALIFIED, "survival counts in this request's own qualified counter")
    assert.equal(estimate?.currency, QUALIFIED)
    // The same request once its preparation has settled with no reading: R-88's path, the same currency and figure.
    await accounting.preRender({ ...claude, reading: undefined })
    const settled = await accounting.project({ ...input, reading: undefined })
    assert.equal(accounting.getFrame(SESSION)!.counter.kind, QUALIFIED)
    assert.deepEqual(raced, settled, "survival and the settled no-reading count agree in currency and figure")
    const utok = await loadClaudeUtokV5OpusCounter()
    const header = request([]).system.map((part: any) => part.text)
    const reference = [...header, ...messageTexts(request([t.a, t.b, t.r]))].reduce((total, text) => total + utok.count(text), 0)
    assert.ok(raced.figure >= reference, `survival never below the qualified count (${raced.figure} < ${reference})`)
})

test("F-3 application: an explicit application priced on an R-88 frame records its qualified currency with its descriptor", async () => {
    const t = await setup({ tokens: usage(400) }, "application evidence ".repeat(300))
    t.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const claude = { ...t.f, model: CLAUDE, apiModelID: CLAUDE.id, reading: undefined }
    await t.accounting.preRender(claude)
    const sent = request([t.a, t.b, t.r])
    await t.accounting.project({ ...claude, assistantMessageID: id("next"), attempt: 0, request: sent, sources: t.sources })
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(frame.counter.kind, QUALIFIED)
    // The request's prepared cut is the application's scope (no reading exists).
    await t.accounting.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: t.f.revision,
        boundary: CLAUDE, request: sent } as any)
    const ordinary = activeOrdinaryCounter(t.slot.policy!)
    assert.equal(ordinary.profileId, LEGACY_BODY_PROFILE_ID, "PREMISE: E is legacy, so P is a second currency")
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const graph = structuredClone(t.slot.policy!.outputAuthority)
    graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
        representation: { kind: "extract-distill", text: "distilled" }, commit: { kind: "legacy-unanchored" } }] } as any
    const valued = await t.accounting.valueApplication({ basis: current.basis,
        finished: { graph, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
            perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() },
        counter: { kind: ordinary.profileId, count: (text) => ordinary.count(text), countBatch: (texts) => ordinary.countBatch(texts) },
        beforeInputs: [], afterInputs: [] })
    const currencies = (valued.delta as any).currencies as any[]
    const p = currencies.find((delta) => delta.counter === QUALIFIED)
    assert.ok(p, "the R-88 frame's qualified currency is priced beside E")
    assert.deepEqual(p.body, { profileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        algorithmRevision: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.algorithmRevision, assetId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId },
        "and carries the descriptor a later revaluation resolves it by")
})

test("F-3 control: an unqualified route keeps its declared incumbent for the whole count, as before", async () => {
    const t = await setup({ tokens: usage(400) }, "unqualified evidence ".repeat(200))
    t.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    await t.accounting.preRender({ ...t.f, reading: undefined })
    await t.project([t.a, t.b, t.r], t.sources, { reading: undefined })
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(frame.view.anchorIndex, -1)
    assert.equal(frame.counter.kind, "bytelen", "an unknown non-Claude route's incumbent")
    assert.equal(t.slot.policy!.nextRequestEstimate?.currency, "bytelen")
})

test("F-3 control: the reading path keeps its bound P; under a legacy HOLD it is not the whole-request currency", async () => {
    const t = await setup({ tokens: usage(4000) }, "held evidence ".repeat(800))
    t.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    await t.accounting.preRender(t.f)
    await t.project([t.a, t.b, t.r])
    // A management estimate held over the reading: the base is E-derived (§5.2 row 4), so P = legacy, not Q.
    armPostManagementBaseline(t.slot.policy!, [{ info: { id: id("reading"), role: "assistant", time: { created: 200 } }, parts: [] } as any], 3000, 0)
    await t.accounting.preRender(t.f)
    await t.project([t.a, t.b, t.r])
    const frame = t.accounting.getFrame(SESSION)!, transaction = t.slot.policy!.overflowBoundEffects.transaction!
    assert.ok(frame.reading, "PREMISE: the reading path")
    assert.equal(transaction.origin, "legacy-hold", "PREMISE: a HOLD whose P is E's legacy arithmetic")
    assert.equal(frame.counter.kind, transaction.currency.identity, "the reading path counts in its bound transaction's P")
    assert.notEqual(frame.counter.kind, "bytelen", "the route's whole-request currency is not used on the reading path")
})

test("F-3 builder: a whole-request transaction takes Q from an empty base, recorded as its own origin, gated against E", () => {
    const identity = { providerId: CLAUDE.providerID, modelId: CLAUDE.id, anthropicTokenFactor: 1.35 }
    const outgoing = { providerId: CLAUDE.providerID, modelId: CLAUDE.id, apiModelId: CLAUDE.id, inputLimit: 1_000_000, contextLimit: 1_000_000 }
    const q = { profileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, algorithmRevision: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.algorithmRevision,
        assetId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId }
    const reading = { providerId: CLAUDE.providerID, modelId: CLAUDE.id, apiModelId: CLAUDE.id }
    const legacyEpoch = buildOrdinaryCounterEpoch(reading), qualifiedEpoch = buildOrdinaryCounterEpoch(reading, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
    const whole = (epoch: string | null, profile = q as typeof q | null) => buildOverflowProjectionTransaction({ identity, epoch,
        ordinaryEpoch: epoch, heldLegacy: false, wholeRequest: true, outgoingProfile: profile, base: 0, outgoing })
    const legacy = whole(legacyEpoch)
    assert.deepEqual(legacy.currency.profile, q, "P = Q")
    assert.equal(legacy.origin, "whole-request")
    assert.equal(legacy.requiresPValuation, true, "E legacy != P")
    assert.equal(whole(qualifiedEpoch).requiresPValuation, false, "E == P")
    const incumbent = whole(qualifiedEpoch, null)
    assert.equal(incumbent.currency.profile, null)
    assert.equal(incumbent.currency.incumbentKind, "claude2x1.35", "no qualified Q: the route's declared incumbent, never E")
    // CONTROL: without the flag the same inputs keep §5.2 rows 2-3 (P = E).
    const derived = buildOverflowProjectionTransaction({ identity, epoch: qualifiedEpoch, ordinaryEpoch: qualifiedEpoch,
        heldLegacy: false, outgoingProfile: null, base: 0, outgoing })
    assert.equal(derived.origin, "ordinary-epoch")
    assert.deepEqual(derived.currency.profile, q, "P = E for an ordinary-derived base")
})
