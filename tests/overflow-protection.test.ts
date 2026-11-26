/** R47 RETIRE_H: the v1 request writer/reapply, sidecar-clear reasons, warning/log
 * emission timing, and its queue→writer host orchestration are gone. Current Core
 * acceptance/fallback/receipt/post-floor/reset joins live in host-v2-floor,
 * host-v2-post-floor, host-v2-r47-reset-floor and host-v2-r47-stored-overflow.
 * RETAIN_M: real projection/candidacy/selection, boundary/media/currency, queue
 * binding/installation and rendering below. A selected candidate is never called
 * an applied withholding; these tests write no replacement host runtime.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { createTestSessionState, establishTestOrdinaryEpoch, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import { createSessionState as unestablished } from "../lib/state/state.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation.js"
import { installStagedQueue, prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { countBody } from "../lib/state/ordinary-accounting.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { projectOverflow, buildOverflowDirectiveText, buildOverflowReplacementNotice,
    resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { getEffectiveInputBoundary } from "../lib/shared-utils.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { DEFAULT_ANTHROPIC_TOKEN_FACTOR, resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { composeLegacyCompressionJournal } from "../lib/state/compress-journal.js"
import { computeOriginMigrationFingerprint } from "../lib/state/fingerprints.js"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { overflowSelectionFixture } from "./overflow-selection-fixture.js"

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
const big = (words: number) => "overflow output ".repeat(words)
function config(overflow: object = {}) {
    const c = deepCloneConfig(defaultConfig)
    c.compactionAuto = false
    Object.assign(c.contextAwareness.overflowProtection, { safetyMargin: 2000, operationalRoom: 4000,
        deprioritizeBelowTokens: 100, maxWithheldOutputs: 16, anthropicTokenFactor: 1, ...overflow })
    c.stepProtection.enabled = false
    return c
}
function state(count = 40000, limit = 50000) {
    const s = createTestSessionState()
    s.agentName = "test-agent"
    s.contextAwareness.activated = true
    s.modelContextLimit = s.modelInputLimit = limit
    s.contextAwareness.usableCapacity = limit
    s.contextAwareness.lastTokenCount = count
    s.contextAwareness.lastUsagePct = Math.round(count / limit * 100)
    s.resolvedMode = "optimize"
    return s
}
function user(id = "u1", providerID = "anthropic", modelID = "claude-opus-5"): any {
    return { info: { id, sessionID: "ses_overflow", role: "user", agent: "build",
        model: { providerID, modelID }, time: { created: 1 } }, parts: [{ type: "text", id: `${id}_p`, text: "user" }] }
}
function part(callID: string, name = "read", output = big(8000), extra: object = {}): any {
    return { id: `prt_${callID}`, type: "tool", tool: name, callID,
        state: { status: "completed", input: { path: "/tmp/file" }, output, ...extra } }
}
function assistant(id: string, parts: any[] = [], total?: number): any {
    return { info: { id, sessionID: "ses_overflow", role: "assistant", time: { created: 2 },
        ...(total === undefined ? {} : { tokens: { input: total - 1000, output: 1000, cache: { read: 0, write: 0 } } }) }, parts }
}
const reading = (id = "anchor", total = 48000) => assistant(id, [{ id: `prt_${id}`, type: "text", text: "reading" }], total)
const ids = (result: ReturnType<typeof overflowSelectionFixture>) => new Set(result.selected.flatMap((candidate) => candidate.kind === "tool-output" ? [candidate.callID] : []))
const messages = (parts: any[]) => [user(), assistant("a1", parts, 40000)]
function accept(s: any, raw: any[]) {
    const r = raw.findLast((m) => m.info.role === "assistant" && m.info.tokens)
    assert.ok(r)
    s.sessionId ??= r.info.sessionID
    Object.assign(r.info, { providerID: s.ordinaryReadingIdentity.providerId, modelID: s.ordinaryReadingIdentity.modelId })
    r.info.tokens.input = s.contextAwareness.lastTokenCount - r.info.tokens.output
    establishTestAcceptedReading(s, r)
    return r
}
const stage = (s: any, callID: string, plannedDelta: number) => stageOperation(s, {
    tool: "prune", callIDs: [callID], plannedDelta, origins: new Map(),
})
const image = (base64: string, filename = "image.png") => ({ type: "file", mime: "image/png", filename, url: `data:image/png;base64,${base64}` })
function withImages(parts: any[]) { const m = user("image", "openai", "gpt-5.6"); m.parts = parts; return m }
const text = (raw: any[]) => raw.flatMap((m) => m.parts ?? []).map((p) => p.text ?? p.state?.output ?? "").join("\n")
const legacyRecords = (summaries: Array<{ blockId: number; anchorMessageId: string; summary: string }>) =>
    composeLegacyCompressionJournal({ compressJournal: [], compressSummaries: summaries }).map((record) => {
        assert.equal(record.kind, "legacy-compress", "this fixture has no exact journal input")
        if (record.kind !== "legacy-compress") assert.fail("expected a legacy producer")
        return record
    })

describe("retained overflow currency and boundary kernels", () => {
    it("aliases retain o200k precedence and declared bytes fallthrough", () => {
        for (const [providerId, modelId, expected] of [
            ["anthropic", "opus-5-thinking", `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`],
            ["anthropic", "fable-5-thinking", `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`],
            ["anthropic", "sonnet-5-thinking", `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`],
            ["google-vertex-anthropic", "future-family-5-thinking", `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`],
            ["openai", "gpt-5.6-sol", "o200k"], ["openai", "gpt-5.6-terra", "o200k"],
            ["opencode-go", "kimi-k2.5", "bytelen"], ["opencode-go", "glm-4.7", "bytelen"],
            ["google", "gemini-2.0-flash", "bytelen"], ["google-vertex-anthropic", "gpt-5.6-sol", "o200k"],
        ]) assert.equal(resolveOverflowTokenCounter({ providerId, modelId }).kind, expected)
    })

    it("byte-priced growth crosses the same gate earlier than Anthropic-priced growth", () => {
        const c = config({ reachBackstopPct: 1, anthropicTokenFactor: DEFAULT_ANTHROPIC_TOKEN_FACTOR })
        const raw = (provider: string, model: string) => [user("u", provider, model), reading("anchor", 900000), assistant("post", [part("new", "read", big(1000))])]
        const a = state(900000, 1000000), b = state(900000, 1000000)
        const ar = raw("anthropic", "opus-5-thinking"), br = raw("google", "gemini-2.0-flash")
        const p = projectOverflow(a, c, ar, new Set())!, q = projectOverflow(b, c, br, new Set())!
        assert.ok(q.components.postReadingGrowth > p.components.postReadingGrowth)
        const shift = p.triggerThreshold - 1 - p.projected
        a.contextAwareness.lastTokenCount! += shift; b.contextAwareness.lastTokenCount! += shift
        assert.equal(projectOverflow(a, c, ar, new Set())!.projected, p.triggerThreshold - 1)
        assert.ok(projectOverflow(b, c, br, new Set())!.projected >= q.triggerThreshold)
    })

    it("netSaved uses one currency and selects cumulatively: two corrected candidates versus one bytes candidate", () => {
        const c = config({ reachBackstopPct: 1, anthropicTokenFactor: DEFAULT_ANTHROPIC_TOKEN_FACTOR }), output = big(2000)
        const aCounter = resolveOverflowTokenCounter({ modelId: "opus-5-thinking" })
        const bCounter = resolveOverflowTokenCounter({ modelId: "gemini-2.0-flash" })
        const saving = (counter: typeof aCounter) => {
            const tokens = counter.count(output)
            return tokens - counter.count(buildOverflowReplacementNotice("call-a", { tool: "read", tier: "rerun-safe", estimatedTokens: tokens }))
        }
        const aSaving = saving(aCounter), bSaving = saving(bCounter), need = aSaving + Math.floor(aSaving / 2)
        assert.ok(aSaving < need && 2 * aSaving >= need && bSaving >= need)
        const raw = (provider: string, model: string) => [user("u", provider, model), assistant("old", [part("call-a", "read", output)]),
            assistant("new", [part("call-b", "read", output)]), reading("anchor", 990000)]
        const a = state(990000, 1000000), ar = raw("anthropic", "opus-5-thinking")
        const probe = projectOverflow(a, c, ar, new Set())!
        a.contextAwareness.lastTokenCount! += need - (probe.projected - probe.recoveryTarget)
        const corrected = overflowSelectionFixture(a, c, ar)
        const bytes = overflowSelectionFixture(state(a.contextAwareness.lastTokenCount!, 1000000), c, raw("google", "gemini-2.0-flash"))
        assert.equal(corrected.projection.projected - corrected.projection.recoveryTarget, need)
        assert.equal(corrected.selected.length, 2)
        assert.equal(corrected.netSaved, 2 * aSaving)
        assert.equal(bytes.selected.length, 1)
        assert.ok(corrected.netSaved - aSaving < need)
    })

    it("corrected currency reaches an older R1 that byte-priced reach excludes", () => {
        const c = config({ reachBackstopPct: 0.3, anthropicTokenFactor: DEFAULT_ANTHROPIC_TOKEN_FACTOR })
        const raw = (provider: string, model: string) => [user("u", provider, model), assistant("old", [part("old-read", "read", big(400))]),
            assistant("filler", [{ type: "text", text: big(1200) }]), reading()]
        const a = overflowSelectionFixture(state(48000), c, raw("anthropic", "opus-5-thinking"))
        const b = overflowSelectionFixture(state(48000), c, raw("google", "gemini-2.0-flash"))
        assert.equal(ids(a).has("old-read"), true)
        assert.equal(ids(b).has("old-read"), false)
        assert.equal(a.selected[0].tier, "rerun-safe")
    })

    it("input boundary distinguishes explicit auto=false, fallback ceiling and absent input limit", () => {
        const s = state(240000, 400000), c = config()
        s.modelInputLimit = 258400; s.contextAwareness.usableCapacity = 238400
        assert.equal(getEffectiveInputBoundary(s, c), 258400)
        c.compactionAuto = true
        assert.equal(getEffectiveInputBoundary(s, c), 238400)
        c.compactionAuto = undefined
        assert.equal(getEffectiveInputBoundary(s, c), 238400)
        s.contextAwareness.usableCapacity = null
        assert.equal(getEffectiveInputBoundary(s, c), 258400)
        c.compactionAuto = false; s.modelInputLimit = undefined
        assert.equal(getEffectiveInputBoundary(s, c), 400000)
    })

    for (const count of [240000, 254000]) it(`projection gate uses model input, not usable capacity (${count})`, () => {
        const s = state(count, 400000)
        s.modelInputLimit = 258400; s.contextAwareness.usableCapacity = 238400
        const p = projectOverflow(s, config(), [user(), assistant("after")], new Set())!
        assert.equal(p.effectiveBoundary, 258400)
        assert.equal(p.triggerThreshold, 256400)
        assert.equal(p.projected > p.triggerThreshold, count === 254000)
    })
})

describe("retained overflow candidacy/selection — no request writer", () => {
    it("a below-capacity burst projects over trigger and selected net relief reaches recovery target", () => {
        const s = state(), raw = messages([part("read")]), before = structuredClone(raw)
        const r = overflowSelectionFixture(s, config(), raw)
        assert.ok(r.projection.projected > r.projection.triggerThreshold)
        assert.deepEqual([...ids(r)], ["read"])
        assert.ok(r.projection.projected - r.netSaved <= r.projection.recoveryTarget)
        assert.deepEqual(raw, before)
        assert.equal(s.overflowWithheldCallIds.size, 0)
    })
    it("attachments and ordinary managed forms are not candidates, unlike identical raw output", () => {
        const s = state()
        seedCurrentOutputRepresentation(s, [{ callId: "managed" }, { callId: "distilled", replacement: "replacement" }])
        const r = overflowSelectionFixture(s, config(), messages([part("raw"), part("attached", "read", big(8000), { attachments: [image("QUJD")] }), part("managed"), part("distilled")]))
        assert.deepEqual([...ids(r)], ["raw"])
    })
    it("same tier prefers cache-free post-anchor output over older output", () => {
        const r = overflowSelectionFixture(state(44000), config(), [user(), assistant("old", [part("old", "read", big(30000))]),
            reading("anchor", 45000), assistant("new", [part("new", "read", big(25000))])])
        assert.deepEqual([...ids(r)], ["new"])
    })
    it("reaches pre-anchor R1 for accumulated overflow and ranks reproducibility before recency", () => {
        for (const editWords of [1, 12000]) {
            const r = overflowSelectionFixture(state(48000), config(), [user(), assistant("old", [part("old", "read", big(20000))]),
                reading(), assistant("current", [part("edit", "edit", big(editWords))])])
            assert.equal(ids(r).has("old"), true)
            assert.equal(ids(r).has("edit"), false)
        }
    })
    it("takes a needed parallel group whole, but caps an oversized group at 16", () => {
        const burst = Array.from({ length: 4 }, (_, i) => part(`burst-${i}`, "read", big(2500)))
        const group = overflowSelectionFixture(state(48000), config(), [user(), assistant("burst", burst), assistant("lone", [part("lone", "read", big(3000))]), reading()])
        assert.deepEqual([...ids(group)].sort(), burst.map((p) => p.callID).sort())
        const capped = overflowSelectionFixture(state(30000), config(), messages(Array.from({ length: 20 }, (_, i) => part(`cap-${i}`, "read", big(1600)))))
        assert.equal(capped.selected.length, 16)
        assert.ok(capped.projection.projected - capped.netSaved <= capped.projection.effectiveBoundary)
    })
    it("newest sufficient group wins, whether smaller or larger than the older sufficient group", () => {
        const burst = () => Array.from({ length: 4 }, (_, i) => part(`burst-${i}`, "read", big(2500)))
        for (const newestBurst of [false, true]) {
            const b = assistant("burst", burst()), lone = assistant("lone", [part("lone", "read", big(3000))])
            const r = overflowSelectionFixture(state(45500), config(), [user(), ...(newestBurst ? [lone, b] : [b, lone]), reading("anchor", 45500)])
            assert.equal(ids(r).has("lone"), !newestBurst)
            assert.equal(r.selected.length, newestBurst ? 4 : 1)
        }
    })
    it("trivial groups defer while accumulating, and small individual parts still form a usable burst", () => {
        const r = overflowSelectionFixture(state(55000), config({ deprioritizeBelowTokens: 1000, maxWithheldOutputs: 1 }), [user(),
            assistant("old", [part("nontrivial", "read", big(3000))]), assistant("new", [part("trivial", "read", big(50))]), reading("anchor", 55000)])
        assert.deepEqual([...ids(r)], ["nontrivial"])
        const burst = overflowSelectionFixture(state(17000, 20000), config({ deprioritizeBelowTokens: 1000000 }), messages(Array.from({ length: 4 }, (_, i) => part(`b-${i}`, "read", big(2000)))))
        assert.equal(burst.selected.length, 4)
    })
    it("newest pre-anchor read wins within R1", () => {
        const r = overflowSelectionFixture(state(48000), config(), [user(), assistant("old", [part("old")]), assistant("new", [part("new")]), reading()])
        assert.deepEqual([...ids(r)], ["new"])
    })
    it("reach backstop and explicit tool exclusion leave positive unrecovered need", () => {
        const old = overflowSelectionFixture(state(48000), config({ reachBackstopPct: 0.2 }), [user(), assistant("old", [part("old")]),
            assistant("filler", [{ type: "text", text: big(6000) }]), reading()])
        assert.ok(old.projection.projected > old.projection.triggerThreshold)
        assert.equal(old.selected.length, 0)
        const excluded = overflowSelectionFixture(state(48000), config({ excludedTools: ["task"] }), messages([part("task", "task")]))
        assert.equal(excluded.selected.length, 0)
        assert.ok(excluded.projection.projected - excluded.netSaved > excluded.projection.recoveryTarget)
    })
    it("tiered recovery notices keep rerun-safe/caution/storage-only instructions distinct", () => {
        const r = overflowSelectionFixture(state(47000), config(), messages([part("read", "read", big(500)), part("bash", "bash", big(500)), part("task", "task")]))
        assert.deepEqual(r.selected.map((p) => p.tier), ["rerun-safe", "caution", "storage-only"])
        const notice = (call: string) => { const c = r.selected.find((p) => p.kind === "tool-output" && p.callID === call)!
            return buildOverflowReplacementNotice(call, { tool: call, tier: c.tier, estimatedTokens: c.outputTokens }) }
        assert.match(notice("read"), /file read or search returns the same result/)
        assert.match(notice("bash"), /may return a different result or change something/)
        assert.match(notice("task"), /Do not re-run this to recover it/)
        assert.match(notice("task"), /read the subagent's last message via session tools/)
    })
    it("an unestablished ordinary epoch does not remove an existing transport base", () => {
        const s = unestablished()
        s.modelContextLimit = s.modelInputLimit = 50000
        s.contextAwareness.usableCapacity = 50000; s.contextAwareness.lastTokenCount = 49000
        const r = overflowSelectionFixture(s, config(), messages([part("raw")]))
        assert.equal(s.ordinaryCounterEpoch, null)
        assert.ok(r.projection.projected > r.projection.triggerThreshold)
        assert.deepEqual([...ids(r)], ["raw"])
    })
})

describe("retained media/reasoning projection", () => {
    it("image allowance is bounded/additive and invariant to base64 transport size", () => {
        const project = (payload: string, count = 1) => projectOverflow(state(10000, 100000), config(), [user(), reading("anchor", 10000),
            withImages(Array.from({ length: count }, (_, i) => image(payload, `${i}.png`)))], new Set())!
        const small = project("QUJD"), huge = project("QUJD".repeat(125000))
        assert.equal(small.components.imageMediaTokens, 16000)
        assert.equal(huge.components.postReadingGrowth, small.components.postReadingGrowth)
        assert.equal(huge.projected, small.projected)
        assert.equal(project("QUJD", 3).components.imageMediaTokens, 48000)
    })
    it("user files and tool attachments use the same allowance and never reach the text counter", () => {
        const counted: string[] = [], huge = "QUJD".repeat(125000)
        const counter = { kind: "spy", count: (s: string) => s.length, countBatch: (values: string[]) => { counted.push(...values); return values.join(" ").length } }
        const p = projectOverflow(state(10000, 100000), config(), [user(), reading("anchor", 10000), withImages([image(huge, "user.png")]),
            assistant("tool", [part("image", "read", "Image Size: 1x1", { attachments: [image(huge, "tool.png")] })])], new Set(), counter)!
        assert.equal(p.components.imageMediaTokens, 32000)
        assert.ok(counted.length > 0)
        assert.equal(counted.some((s) => s.includes("data:image") || s.includes(huge)), false)
        for (const name of ["user.png", "tool.png"]) assert.ok(counted.includes(JSON.stringify({ type: "image", mime: "image/png", filename: name })))
    })
    it("neither transport payload nor many image heuristics spend reach-backstop depth", () => {
        for (const toolImage of [false, true]) for (const many of [false, true]) {
            const images = Array.from({ length: many ? 12 : 1 }, () => image("QUJD".repeat(125000)))
            const r = overflowSelectionFixture(state(many ? 20000 : 40000), config(), [user(), assistant("old", [part("old")]),
                reading("anchor", many ? 20000 : 40000), ...(toolImage ? [assistant("image", [part("image", "read", "Image Size: 1x1", { attachments: images })])] : [withImages(images)])])
            assert.equal(ids(r).has("old"), true)
            assert.equal(ids(r).has("image"), false)
        }
    })
    it("compacted tool contributes input and cleared-result stub, not old body or image", () => {
        const counted: string[] = [], counter = { kind: "spy", count: (s: string) => s.length,
            countBatch: (items: string[]) => { counted.push(...items); return items.join(" ").length } }
        const compacted = part("compacted", "read", big(50000), { time: { start: 1, end: 2, compacted: 3 }, attachments: [image("QUJD".repeat(100))] })
        const raw = [user(), reading("anchor", 40000), assistant("compacted", [compacted])]
        const p = projectOverflow(state(), config(), raw, new Set(), counter)!
        assert.equal(p.components.imageMediaTokens, 0)
        assert.ok(counted.includes('{"path":"/tmp/file"}'))
        assert.ok(counted.includes("[Old tool result content cleared]"))
        assert.equal(counted.some((s) => s.includes("overflow output") || s.includes("data:image")), false)
        assert.equal(overflowSelectionFixture(state(48000), config(), raw).selected.length, 0)
        assert.equal(compacted.state.output, big(50000))
    })
    it("post-anchor reasoning raises projection but creates no recoverable output", () => {
        const raw = [user(), reading("anchor", 44000), assistant("after")]
        const before = projectOverflow(state(44000), config(), raw, new Set())!
        raw[2].parts.push({ type: "reasoning", text: big(8000) })
        const after = overflowSelectionFixture(state(44000), config(), raw)
        assert.ok(after.projection.projected > before.projected)
        assert.ok(after.projection.projected > after.projection.triggerThreshold)
        assert.equal(after.selected.length, 0)
    })
})

/**
 * The v2 floor's tier-zero chain (`host/v2/floor.ts` `projectQueue`), which replaced v1's
 * `applyQueueOnOverflowPreflight` (removed from the 3.x line) as these kernels' driver: request-tail
 * boundary (absent: the floor defers and retains the queue), prepare, bind on path
 * "overflow-preflight", degraded candidate, one valuation, then either the shared live install
 * (`installStagedQueue`) or the floor's own projected install on a valuation clone
 * (`projectPostInstallState`).
 */
function tierZero(s: any, c: any, raw: any[], install: "live" | "projected" = "live") {
    const commitBoundary = resolveRequestTailBoundary(raw)
    if (!commitBoundary) return null
    const target = install === "live" ? s : cloneStateForValuation(s)
    const prepared = prepareStagedQueue(target, raw, logger, measureMessageTokensFor(target, new Set()))
    const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(target), summary),
        valueCertifiedSiblings: createCertifiedSiblingValuer(target, raw) }
    const bound = bindPreparedQueue({ state: target, messages: raw, prepared, currency: resolveQueueCurrencyIdentity(target, c, raw),
        commitBoundary, ...valuation, path: "overflow-preflight", logger })
    const ready = prepareDegradedCommitCandidate(target, prepared, bound)
    const effects = valueQueueApplication(ready, bound, valuation, logger)
    if (install === "live") return { applied: installStagedQueue(target, ready, bound, effects, logger), effects, state: target, count: undefined }
    let count: number | undefined
    const projected = projectPostInstallState(target, ready, bound, Date.now(),
        capturePreApplyEvidence(target, c.contextAwareness.thresholds.managementPhase, "overflow"), c, raw, effects, (value) => { count = value })
    return { applied: undefined, effects, state: projected, count }
}

describe("retained queue kernels, not v1 host overflow orchestration", () => {
    it("A-currency queue before request B applies and arms an A-currency HOLD", () => {
        const a = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
        const b = { providerId: "anthropic", modelId: "alias-b", apiModelId: "claude-sonnet-5" }
        const s = state(49000), c = config()
        establishTestOrdinaryEpoch(s, a); s.modelLimitsFor = b; s.contextAwareness.managementPhaseActive = true
        const raw = [user("ua"), assistant("old", [part("old", "read", big(500))]), reading("reading", 49000), user("ub", "anthropic", "alias-b")]
        raw.forEach((m, i) => { m.info.time.created = i + 1 })
        accept(s, raw); stage(s, "old", 5000)
        assert.equal(resolveQueueCurrencyIdentity(s, c, raw).model, "alias-b")
        const r = tierZero(s, c, raw, "projected")!
        assert.ok(r, "PREMISE: the request tail resolves")
        assert.equal(r.state.stagedOps.length, 0)
        assert.deepEqual(r.state.ordinaryReadingIdentity, a)
        assert.equal(r.state.contextAwareness.postManagementBaseline?.anchorMessageId, "reading")
        assert.equal(r.state.contextAwareness.postManagementBaseline?.baselineCount, 44000)
    })
    // "stale epoch retains the queue without a commit-degradation warning" RETIRED: its subject was
    // v1 tier zero's own stale-epoch gate (`hasStaleOrdinaryEpochOperation` before valuation). The
    // v2 floor has no equivalent gate (explicit execute keeps its own, `tools/execute.ts`); see the
    // removal ledger's open question rather than a port onto a gate that does not exist.
    it("growth-inclusive prepared count preserves nominal PRE/POST deltas", () => {
        const s = state(49000), c = config(); s.contextAwareness.managementPhaseActive = true
        const raw = [user(), assistant("old", [part("old", "read", big(500))]), reading("anchor", 49000), assistant("new", [part("new", "read", big(500))])]
        raw.forEach((m, i) => { m.info.time.created = i + 1 })
        const r0 = accept(s, raw)
        const growth = estimatePostAnchorGrowth(s, raw, { active: true, baselineCount: 49000, baselineUsagePct: 98,
            anchorMessageId: r0.info.id, anchorCreatedAt: r0.info.time.created, overflowReasoningCarry: 0 }, new Set(), activeOrdinaryCounter(s), true)
        assert.ok(growth > 100)
        stage(s, "old", 1000); stage(s, "new", 100)
        const r = tierZero(s, c, raw, "projected")!
        assert.ok(r, "PREMISE: the request tail resolves")
        assert.equal(r.effects.preAnchorDelta, 1000)
        assert.equal(r.effects.postAnchorDelta, 100)
        assert.equal(r.state.stagedOps.length, 0)
        // v1 tier zero then wrote 49,000 + growth - 1,100 and anchored its HOLD on the reading. The
        // v2 floor's growth-inclusive figure is its accounting kernel's, not this shared install's:
        // host-v2-floor "A2 growth-heavy actual tier zero increases residual withholding need ..."
        // and "C9 real stage/commit/install then floor install saves token anchors across growth ...".
    })
    it("unidentifiable actual tail retains queue; a tied identifiable user tail can bind", () => {
        for (const tied of [false, true]) {
            const s = state(49000); s.contextAwareness.managementPhaseActive = true
            const tail = part("new", "read", big(500)); delete tail.id
            const raw = [user(), assistant("old", [part("old", "read", big(500))]), reading("anchor", 49000), assistant("new", [tail])]
            if (tied) raw.push(user("user-tail"))
            raw.forEach((m, i) => { m.info.time.created = tied ? 1 : i + 1 })
            accept(s, raw); stage(s, "old", 1000); stage(s, "new", 2000)
            // The boundary IS the floor's gate: without one it defers (`FloorQueueDeferred`) and
            // retains the queue, with no degraded application (host-v2-floor "M2fix S1 genuine CB4 ...").
            assert.equal(resolveRequestTailBoundary(raw) !== null, tied)
            const r = tierZero(s, config(), raw)
            if (tied) assert.equal(r?.applied?.opCount, 2)
            else { assert.equal(r, null); assert.equal(s.stagedOps.length, 2) }
        }
    })
    it("post-queue candidacy excludes the managed output, not the still-raw sibling", () => {
        const s = state(49000), c = config(); s.contextAwareness.managementPhaseActive = true
        const raw = messages([part("queued"), part("raw")]); accept(s, raw); stage(s, "queued", 500)
        assert.equal(tierZero(s, c, raw)?.applied?.opCount, 1)
        applyManagement(s, logger, c, raw)
        const selected = overflowSelectionFixture(s, c, raw)
        assert.equal(buildManagementActiveView(s, raw, ["queued"]).get("queued")?.kind, "journal-prune")
        assert.equal(ids(selected).has("queued"), false)
        assert.equal(ids(selected).has("raw"), true)
    })
    it("already-injected legacy summaries are not duplicated by another kernel render", () => {
        const s = state(49000), c = config()
        s.outputAuthority.legacyCompressedMessageIds = ["anchor"]
        s.compressSummaries.push({ blockId: 1, anchorMessageId: "anchor", summary: "summary text " })
        s.outputAuthority.records = legacyRecords(s.compressSummaries)
        s.outputAuthority.nextCompressBlockId = 2
        const base = [user(), assistant("anchor", [part("a", "read", "raw")])]
        applyManagement(s, logger, c, base)
        const raw = [user(), base.find((m) => m.info.id !== "u1")!, assistant("anchor", [part("a", "read", "raw")])]
        applyManagement(s, logger, c, raw)
        assert.equal(raw.filter((m) => (m.parts ?? []).some((p: any) => p.text?.includes("summary text"))).length, 1)
        assert.equal(raw.some((m) => m.info.id === "anchor"), false)
    })
    it("consumed-block tier zero installs the legacy bridge and successor atomically", () => {
        const s = state(49000), c = config()
        const records = legacyRecords([{ blockId: 1, anchorMessageId: "old", summary: "old summary " }])
        const prior = records[0]
        prior.originProof = { kind: "legacy-migration", originMigrationFingerprint: computeOriginMigrationFingerprint({ legacyBlockId: 1, anchorMessageId: "old", storedSummary: "old summary ", legacyFloorEvidence: [] }) }
        prior.recordIntegrityFingerprint = candidateIntegrity(prior)
        s.outputAuthority.records = records
        s.outputAuthority.nextCompressBlockId = 2; s.contextAwareness.managementPhaseActive = true
        s.compressSummaries.push({ blockId: 1, anchorMessageId: "old", summary: "old summary " })
        stageOperation(s, { tool: "compress", anchorMessageId: "new", expandedSummary: "new summary with (b1)", consumedBlockIds: [1],
            manageableToolIds: ["new"], outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] }, manageableMessageIds: ["new"],
            preserveCallIds: [], guardCurrentTurn: true, newSummaryTokens: 10, liveRemoved: 5000, plannedDelta: 4990, origins: new Map() })
        const raw = [user(), assistant("old", [part("old", "read", "old")]), assistant("new", [part("new", "read", "new")]), reading("anchor", 49000)]
        accept(s, raw)
        assert.equal(tierZero(s, c, raw)?.applied?.opCount, 1)
        applyManagement(s, logger, c, raw)
        assert.deepEqual(s.outputAuthority.legacyCompressedMessageIds, ["new"])
        assert.deepEqual(s.outputAuthority.records.map((r) => "createdBlockId" in r ? `${r.kind}:b${r.createdBlockId}` : r.kind), ["legacy-compress:b1", "legacy-compress:b2"])
        // v1 tier zero's own `markPersistPending("overflow-queue-apply")` is the v2 floor's adoption
        // step now (`host/v2/floor.ts`), not part of this shared install.
        assert.match(text(raw), /new summary with \(b1\)/)
        assert.doesNotMatch(text(raw), /old summary/)
    })
})

describe("retained overflow directive/injection rendering", () => {
    const taskLine = "Task returns are not compress anchors in this configuration — a range containing one can fold its whole message into your summary; to keep it, name it in `preserve` (a callback by its message ref, `msgNNNN`)."
    it("Task-anchor disclosure is exact, once and conditional on licensed tools", () => {
        for (const protectedTask of [false, true]) for (const licensed of [false, true]) {
            const s = state(), c = config(); s.contextAwareness.managementPhaseActive = licensed
            s.lastOverflowProjection = { headroomAfter: 1000 } as any
            c.tools.compress.protectedTools = protectedTask ? ["task"] : []
            const rendered = buildOverflowDirectiveText(s, c)
            assert.equal(rendered.includes(taskLine), !protectedTask && licensed)
            if (!protectedTask && licensed) {
                assert.equal(rendered.split(taskLine).length - 1, 1)
                assert.ok(rendered.includes(`under the model input limit. ${taskLine} What to do next is your call:`))
            }
        }
    })
    for (const reason of ["overflow", "capacity-threshold"] as const) it(`${reason}: nested/repeat directive reports declared withholding without changing phase ownership`, () => {
        const s = state(), c = config(); s.contextAwareness.managementPhaseActive = true; s.phaseReason = reason
        s.overflowEventThisStep = true; s.overflowWithheldCallIds.add("read")
        s.overflowWithheldOutputs.set("read", { tool: "read", tier: "rerun-safe", estimatedTokens: 30000 })
        s.lastOverflowProjection = { projectedTokens: 42000, triggerThreshold: 48000, recoveryTarget: 44000, effectiveBoundary: 50000,
            withheldTokens: 30000, withheldCount: 1, eligibleCount: 3, withholdingCapped: true, headroomAfter: 8000, outcome: "full-success" }
        const raw = messages([part("read", "read", "placeholder")]); insertManagementContext(s, c, logger, raw)
        assert.match(text(raw), /OVERFLOW-THRESHOLD/)
        assert.match(text(raw), /· read \(call read\) ~30K/)
        assert.match(text(raw), /1 of 3 recent outputs withheld/)
        assert.match(text(raw), /very large \(~30K, over half the model input limit\)/)
        assert.equal(s.phaseReason, reason)
        assert.doesNotMatch(text(raw), /before compaction/)
    })
    it("no-withholding failure gives coherent action text, not recovery instructions for nonexistent output", () => {
        const s = state(48000), c = config(); s.contextAwareness.managementPhaseActive = true
        s.phaseReason = "overflow"; s.managementPhaseEntryThisStep = true
        s.lastOverflowProjection = { projectedTokens: 51000, triggerThreshold: 48000, recoveryTarget: 44000, effectiveBoundary: 50000,
            withheldTokens: 0, withheldCount: 0, eligibleCount: 0, withholdingCapped: false, headroomAfter: -1000, outcome: "prevention-failed" }
        const raw = messages([]); insertManagementContext(s, c, logger, raw)
        assert.match(text(raw), /No text tool output was withheld/)
        assert.match(text(raw), /Recover capacity if possible/)
        assert.match(text(raw), /~1K over the model input limit/)
        assert.doesNotMatch(text(raw), /To bring one back|What to do with the withheld output/)
    })
    it("overflow cooldown is distinct from generic management exit", () => {
        const s = state(); s.contextAwareness.managementPhaseActive = true; s.cooldownPending = true
        s.phaseReason = "overflow"; s.phaseHadManagementTool = false; s.lastExitTier = 3; s.stepsSinceManagement = 6
        const raw = messages([]); insertManagementContext(s, config(), logger, raw)
        assert.match(text(raw), /Overflow phase closed/)
        assert.doesNotMatch(text(raw), /Management phase closed — no management this cycle/)
    })
    for (const count of [1, 2]) it(`queue-applied rendering agrees with its noun (${count})`, () => {
        const s = state(); s.contextAwareness.managementPhaseActive = true; s.phaseReason = "overflow"; s.overflowEventThisStep = true
        s.overflowQueueAppliedThisStep = { opCount: count, totalDelta: 1000, completedReset: false }
        s.lastOverflowProjection = { projectedTokens: 42000, triggerThreshold: 48000, recoveryTarget: 44000, effectiveBoundary: 50000,
            withheldTokens: 0, withheldCount: 0, eligibleCount: 0, withholdingCapped: false, headroomAfter: 8000, outcome: "full-success" }
        const rendered = buildOverflowDirectiveText(s, config())
        // CP-ctx-094 C-4 (CP-ctx-085 D-11): the figure is the queue's named net change.
        assert.ok(rendered.includes(`Your queued management (${count} operation${count === 1 ? "" : "s"}, ~1K tokens net removed) was applied first`))
    })
})
