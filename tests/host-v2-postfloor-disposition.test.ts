/** CP042/CP074: the oracle below calls the PINNED full v1 transform and actual prune,
 * not prepareHistory's no-floor slice or a copied transform. The native witnesses use
 * actual assembly/Core acceptance, but remain component tests, not a native runner. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { loadA3V1, A3_V1_PIN } from "./host-v2-a3-v1"
import { v1PhaseOracle, v1OracleSkip } from "./v1-phase-oracle"
import { createA3Fixture, initialInputs, v1Input, usage, tool } from "./host-v2-a3-phaseb-fixture"
import { nativeTerminalFloorScene } from "./native-autonomous-phase-fixture"
import { exitManagementPhase } from "../lib/state/phase-lifecycle"
import { createIcmV2Floor } from "../lib/host/v2/floor"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"

async function pinnedFloor(initialTotal: number, carrier: "allow" | "refuse", options: {
    fresh?: boolean; noFloor?: boolean; safetyMargin?: number; stagingTotal?: number; recoverySpare?: boolean
    outcome?: boolean; growthRepeats?: number; growthTool?: string; excluded?: string[]
    critical?: number; growthAttachments?: unknown[]
    /** N-2: no staged queue; the terminal response's usage; mode; capacity thresholds; a fixture
     * input applied to the actual state just before the floor row. */
    stage?: boolean; terminal?: { total: number; reasoning: number }; mode?: "optimize" | "compact"
    managementPhase?: number; compactThreshold?: unknown; beforeFloor?: (state: any) => void
    /** The native fixture's usable-capacity fact (h.window), which compact's exact PATH A reads. */
    usable?: number
} = {}) {
    // The configured oracle, never a literal path (canonical v1 moved past the pin); loadA3V1 proves it is
    // untouched pinned code with its own git diff. See tests/v1-phase-oracle.ts.
    const root = v1PhaseOracle()
    const oracle = await loadA3V1(root)
    const model = { providerID: "openai", id: "gpt-6.1-sol", api: { id: "gpt-6.1-sol" } }
    const inputs: any[] = initialInputs()
    inputs[3] = { ...inputs[3], tokens: usage(initialTotal) }
    const encode = (input: any) => {
        const row = v1Input(input)
        if (row.info.role === "user") Object.assign(row.info, { model: { providerID: model.providerID, modelID: model.id } })
        else Object.assign(row.info, { providerID: model.providerID, modelID: model.id })
        return row
    }
    const history = inputs.map(encode), sid = history[0].info.sessionID
    const config = oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig)
    Object.assign(config, { snapshots: "off", compactionAuto: false, manageNotification: "off" })
    Object.assign(config.contextAwareness, { mode: options.mode ?? "optimize", modelModes: {}, stepProtection: 0,
        accumulationInterval: { optimize: 3000, cyclic: 0, compact: 3000 }, assessmentStepLimit: 3,
        thresholds: { advisory: 0, managementPhase: options.managementPhase ?? 90, critical: options.critical ?? 0 } })
    if (options.compactThreshold !== undefined) config.contextAwareness.compactThreshold = options.compactThreshold
    Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: options.safetyMargin ?? 2000, operationalRoom: 1000,
        excludedTools: ["read"] })
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    config.tools.settings.protectedTools = []
    const logs: Array<{ message: string; data: any }> = [], writes: any[] = [], notifications: string[] = []
    const logger: any = { forSession: () => logger, saveContextSnapshot: async () => {},
        ...Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level,
            (message: string, data: any) => logs.push({ message, data })])) }
    const state = oracle.factory.createSessionState(await oracle.registry({ legacyCounter: oracle.legacyCounter, logger }))
    Object.assign(state, { sessionId: sid, agentName: "build", modelId: model.id,
        modelContextLimit: options.fresh ? 100000 : 20000, modelInputLimit: options.fresh ? 100000 : 20000,
        modelLimitsFor: { providerId: model.providerID, modelId: model.id, apiModelId: model.api.id } })
    // The small oracle has no model catalogue client. Supply the SAME host
    // capacity fact as the actual C0 fixture, not an output/phase override.
    if (options.fresh) state.contextAwareness.usableCapacity = 100000
    else if (options.usable !== undefined) state.contextAwareness.usableCapacity = options.usable
    const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async (input: any) => {
        assert.equal(input.body.noReply, true)
        for (const part of input.body.parts) { assert.equal(part.ignored, true); notifications.push(part.text) }
        return {}
    } } }
    const transform = oracle.transform(client, new Map([[sid, state]]), logger, config)
    const waiting = new Map<string, any>()
    const prepare = async (id: string) => {
        for (const [key, notice] of waiting) if (!notice.presented) {
            notice.presented = true
            history.push(encode({ id: notice.id, type: "synthetic", text: notice.text,
                time: { created: 450 + history.length }, metadata: { stored_notice: { producer: "icm", key, kind: "event" } } }))
        }
        const output = { messages: structuredClone(history) }
        await transform({ sessionID: sid, responseID: id, purpose: "prompt",
            model: { providerID: model.providerID, modelID: model.id }, notices: { requestOnly: carrier,
                store: async (input: any) => { writes.push(input); if (waiting.has(input.key)) return "existing"
                    waiting.set(input.key, { id: `msg_notice_${waiting.size}`, text: input.text }); return "stored" } } }, output)
        await oracle.prepared(state, id, model)
        return output
    }
    await oracle.prepared(state, "msg_reading", model)
    if (options.fresh) {
        config.contextAwareness.overflowProtection.excludedTools = options.excluded ?? []
        history.push(encode({ id: "msg_z_overflow_growth", type: "assistant", content: [
            tool("call_entry_growth", "new recoverable evidence ".repeat(options.growthRepeats ?? (options.noFloor ? 5000 : 10000)), options.growthTool)],
            time: { created: 450, completed: 451 }, finish: "tool-calls" }))
        // v1's own tool-result media field; the shared input encoder carries text only.
        if (options.growthAttachments) history.at(-1)!.parts.find((part: any) => part.type === "tool").state.attachments = options.growthAttachments
        const first = await prepare("msg_z_overflow_floor")
        if (options.outcome) return { pin: A3_V1_PIN, state, logs, writes, notifications, output: first, entered: undefined, closeText: undefined }
        const text = (output: any) => carrier === "refuse" ? writes.at(-1)?.text ?? "" : output.messages
            .flatMap((message: any) => message.parts.filter((part: any) => part.type === "text").map((part: any) => part.text)).join("\n")
        const entered = { reason: state.phaseReason, active: state.contextAwareness.managementPhaseActive,
            d: initialTotal, usable: state.contextAwareness.usableCapacity, threshold: state.enrolledContextAwareness.thresholds.managementPhase,
            text: text(first) }
        assert.ok(entered.d < entered.usable * entered.threshold / 100)
        if (options.noFloor) {
            assert.equal(state.overflowEventThisStep, false)
            assert.equal(entered.reason, "capacity-threshold", "the actual below-trigger v1 request still earns late capacity entry")
            return { pin: A3_V1_PIN, state, logs, writes, notifications, output: first, entered, closeText: undefined }
        }
        assert.equal(entered.reason, "overflow", "the actual pinned transform gives overflow first ownership")
        assert.equal(state.overflowWithheldOutputs.has("call_entry_growth"), true)
        await prepare("msg_z_overflow_seen")
        history.push(encode({ id: "msg_z_overflow_seen", type: "assistant", content: [{ type: "text", text: "done" }],
            time: { created: 510, completed: 511 }, finish: "stop", tokens: usage(initialTotal) }))
        const closed = await prepare("msg_z_overflow_closed")
        return { pin: A3_V1_PIN, state, logs, writes, notifications, output: closed, entered, closeText: text(closed) }
    }
    await prepare("msg_voluntary_warm")
    assert.equal(state.contextAwareness.managementPhaseActive, true, "real capacity entry, not a phase override")
    if (options.stage !== false) {
    const author = { id: "msg_voluntary_prune", type: "assistant", content: [{ type: "tool", id: "call_voluntary_prune",
        name: "prune", state: { status: "completed", input: {}, content: [{ type: "text", text: "staged prune" }] } }],
        // A real below-trigger reading keeps the plan queued until the terminal response.
        // Unlike the native component fixture, the full v1 transform runs its floor EVERY time.
        time: { created: 500, completed: 501 }, finish: "tool-calls", tokens: usage(options.stagingTotal ?? 14000) }
    await prepare(author.id)
    history.push(encode(author))
    const ref = [...state.manageableIdMap.entries()].find(([, target]) => target === "call_body")?.[0]
    assert.ok(ref, "actual pinned map producer admits the primary body")
    await oracle.prune({ config, logger, getState: () => state, getClient: () => client, client }).execute({ ids: [ref] },
        { sessionID: sid, messageID: author.id, callID: "call_voluntary_prune", abort: new AbortController().signal,
            metadata() {}, agent: "build", directory: "", worktree: "" })
    assert.equal(state.stagedOps.length, 1, "actual pinned tool stages an actual-priced queue")
    assert.equal(state.phaseHadManagementTool, false)
    }
    if (options.recoverySpare) history.push(encode({ id: "msg_voluntary_spare", type: "assistant",
        content: [tool("call_recovery_spare", "late recoverable spare ".repeat(500), "bash")],
        time: { created: 505, completed: 506 }, finish: "tool-calls" }))
    await prepare("msg_voluntary_terminal")
    history.push(encode({ id: "msg_voluntary_terminal", type: "assistant", content: [{ type: "text", text: "management complete" }],
        time: { created: 510, completed: 511 }, finish: "stop", tokens: usage(options.terminal?.total ?? (initialTotal === 18200 ? 16000 : 19800), options.terminal?.reasoning ?? 3000) }))
    options.beforeFloor?.(state)
    const output = await prepare("msg_voluntary_floor")
    assert.ok(logs.some(({ message, data }) => message === "Terminal assistant observed" && data.grade === "V"),
        "real finish/time/step-finish observation")
    if (options.stage === false || options.terminal)
        return { pin: A3_V1_PIN, state, logs, writes, notifications, output, entered: undefined, closeText: undefined }
    const observed = logs.findLastIndex(({ message, data }) => message === "Terminal assistant observed" && data.grade != null)
    assert.equal(logs[observed].data.queuePresent, true, "terminal observation saw the still-staged plan")
    const applied = logs.findLastIndex(({ message }) => message === "Overflow queue-execution applied")
    assert.ok(applied > observed,
        "actual floor application follows terminal observation in the real pinned transform")
    const admission = logs.findLastIndex(({ message, data }) => message === "Management cycle ended — turn-end closure" && data.exitTier === 2)
    if (initialTotal === 18200) assert.ok(admission > observed && admission < applied,
        "real provisional admission precedes the floor, with final disposition still pending")
    else assert.equal(admission, -1, "insufficient control has PATH A authority, not a fabricated admitted candidate")
    return { pin: A3_V1_PIN, state, logs, writes, notifications, output, entered: undefined, closeText: undefined }
}

test("post-floor pinned v1: actual full transform/usage/prune; R47/R70 carrier boundary is explicit", { skip: v1OracleSkip() }, async (t) => {
    for (const carrier of ["allow", "refuse"] as const) for (const initial of [18200, 19800] as const) {
        const h = await pinnedFloor(initial, carrier)
        t.diagnostic(JSON.stringify({ pin: h.pin, carrier, initial, d: h.state.contextAwareness.lastTokenCount,
            n: h.state.nextRequestEstimate, phase: h.state.contextAwareness.managementPhaseActive,
            cycles: h.state.contextAwareness.managementCycleCount, applied: h.state.overflowQueueAppliedThisStep,
            terminal: h.logs.filter(({ message }) => /Terminal|Management cycle|Overflow queue/.test(message)) }))
        assert.equal(h.state.stagedOps.length, 0, "real queue applied before final pinned injection")
        // v1 retains the preceding staging tool's success bit; Native intentionally leaves
        // autonomous application false (R47/CP073), checked by the actual native witnesses.
        assert.equal(h.state.contextAwareness.managementPhaseActive, initial !== 18200)
        assert.equal(h.state.contextAwareness.managementCycleCount, initial === 18200 ? 1 : 0)
    }
})

for (const { carrier, finish, total, reasoning } of [
    { carrier: "allow", finish: "stop", total: 16000, reasoning: 3000 },
    // Stored notice bytes are really present and priced. These additional inputs leave room
    // for that post-reading growth; they do not replace the original allow witness's numbers.
    { carrier: "refuse", finish: "stop", total: 15000, reasoning: 3500 },
    { carrier: "refuse", finish: "unknown", total: 15000, reasoning: 3500 },
] as const) test(`post-floor native ${finish}/${carrier}: retained decision, immutable draft and once-only suffix`, async (t) => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200, carrier,
        terminal: { total, reasoning, finish } })
    try {
        const clock = h.calls.reconcile, draft = structuredClone(before.tail), initial = h.writes.filter((w) => w.key === "prep:msg_voluntary_floor")
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(before.projection.overTrigger, true)
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const after = await h.prepare("msg_voluntary_floor", 0, { promote: false })
        const proof = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(proof.assistantMessageID, before.preparedInput.assistantMessageID)
        assert.equal(proof.attempt, before.preparedInput.attempt)
        assert.equal(h.calls.reconcile, clock)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.managementCycleCount, 1)
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.stagedOps.length, 0)
        assert.ok(after.projection.figure < 18000)
        const suffix = carrier === "allow" ? after.tail.slice(draft.length).join("\n") :
            h.writes.filter((w) => w.key === "prep:msg_voluntary_floor:floor").map((w) => w.text).join("\n")
        assert.match(suffix, /ICM · WORK PHASE/)
        assert.doesNotMatch(suffix, /<context-topology>/, "closed phase cannot expose a stale management topology")
        if (carrier === "allow") assert.deepEqual(after.tail.slice(0, draft.length), draft)
        else assert.deepEqual(h.writes.filter((w) => w.key === "prep:msg_voluntary_floor"), initial)
        const writes = structuredClone(h.writes), stats = structuredClone(state.stats)
        const retry = await h.prepare("msg_voluntary_floor", 1, { promote: false })
        assert.deepEqual(retry.tail, after.tail)
        assert.deepEqual(h.writes, writes)
        assert.deepEqual(state.stats, stats)
        assert.equal(state.contextAwareness.managementCycleCount, 1)
        assert.equal(h.calls.reconcile, clock)
        t.diagnostic(JSON.stringify({ carrier, finish, before: before.projection.figure, after: after.projection.figure,
            d: state.contextAwareness.lastTokenCount, n: state.nextRequestEstimate?.count, clock }))
    } finally { await h.close() }
})

test("post-floor native I fallback: actual accepted withholding retains the unapplied Q", async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 3000, finish: "unknown" }, withholding: true, floorFault: "commit" })
    try {
        const clock = h.calls.reconcile, ops = [...state.stagedOps]
        assert.equal((await h.floor(before)).floor.accepted, "fallback")
        const after = await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.ok(after.projection.figure < 18000)
        assert.equal(h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!.tier0Applied, false)
        assert.deepEqual(state.stagedOps, ops)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.equal(h.calls.reconcile, clock)
        assert.equal(h.logs.findLast((l) => l.message === "Tier-2 post-overflow disposition resolved")?.data.reason,
            "indeterminate-with-queue")
    } finally { await h.close() }
})

test("post-floor native retry: withholding does not erase a real failed action's R", async () => {
    // Same accepted-withholding path, opposite result when the genuine failed-action
    // producer is absent: preserve real R, never invent it as an unconditional default.
    for (const stage of ["failed", "none"] as const) {
        const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200, stage,
            terminal: { total: 16000, reasoning: 3000 }, withholding: true })
        try {
            const clock = h.calls.reconcile
            assert.equal((await h.floor(before)).floor.accepted, "commit")
            const after = await h.prepare("msg_voluntary_floor", 0, { promote: false })
            assert.ok(after.projection.figure < 18000)
            assert.equal(state.contextAwareness.managementPhaseActive, stage === "failed")
            assert.equal(state.contextAwareness.managementCycleCount, 0)
            assert.equal(state.turnHasUnresolvedManagementRetry, false, "the ended turn is consumed once")
            assert.equal(h.logs.findLast((l) => l.message === "Tier-2 post-overflow disposition resolved")?.data.reason,
                stage === "failed" ? "retry" : null)
            assert.equal(h.calls.reconcile, clock)
        } finally { await h.close() }
    }
})

test("post-floor captured retry: a completed final contribution cannot erase consumed retry evidence", { skip: v1OracleSkip() }, async (t) => {
    const oracle = await loadA3V1(v1PhaseOracle())
    const config = oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig)
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 0 }
    const expected = []
    const registry = await oracle.registry({ legacyCounter: oracle.legacyCounter, logger: { debug() {}, warn() {} } })
    for (const retry of [true, false]) {
        const logs: any[] = [], logger: any = { debug: (message: string, data: any) => logs.push({ message, data }), warn() {} }
        const state = oracle.factory.createSessionState(registry)
        Object.assign(state, { sessionId: "ses_captured_retry_oracle", agentName: "build", modelId: "gpt-6.1-sol",
            resolvedMode: "optimize", phaseReason: "capacity-threshold", cooldownPending: true,
            lastExitTier: 2, turnBoundaryVoluntary: true, turnHasUnresolvedManagementRetry: retry })
        Object.assign(state.contextAwareness, { usableCapacity: 20000, lastTokenCount: 11000,
            lastUsagePct: 55, managementPhaseActive: true })
        const policy = oracle.configuration.ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, () => {})
        assert.ok(policy)
        oracle.resolveDisposition(state, policy, logger)
        const decision = logs.findLast((line) => line.message === "Tier-2 post-overflow disposition resolved")!
        assert.ok(decision, "the actual resolver reached the non-PATH-A disposition, not capacity masking")
        expected.push({ keepOpen: !state.cooldownPending, retry: state.turnHasUnresolvedManagementRetry,
            reason: decision.data.reason, applied: decision.data.applied, queued: decision.data.queued })
    }
    assert.deepEqual(expected, [
        { keepOpen: true, retry: false, reason: "retry", applied: false, queued: false },
        { keepOpen: false, retry: false, reason: null, applied: false, queued: false },
    ], "actual pinned inject.ts:957–985 distinguishes preserved retry from the close control")
    const peer = "final peer growth ".repeat(2400)
    let early: { governing: number; generation: number } | undefined
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200, carrier: "allow", stage: "failed",
        terminal: { total: 11000, reasoning: 0, finish: "stop" }, withholding: true,
        finalContribution(request, live) {
            assert.equal(live.contextAwareness.managementPhaseActive, true)
            assert.equal(live.turnHasUnresolvedManagementRetry, false, "the real early disposition already consumed live R")
            assert.equal(live.stagedOps.length, 0)
            assert.equal(live.phaseHadManagementTool, false)
            assert.equal(live.contextAwareness.managementCycleCount, 0)
            assert.ok(live.lastOverflowProjection!.projectedTokens < 18000, "R91 did not defer this below-trigger context")
            early = { governing: live.lastOverflowProjection!.projectedTokens, generation: live.queueApplicationGeneration }
            request.messages.push({ role: "user", content: [{ type: "text", text: peer }] } as any)
        } })
    try {
        assert.ok(early)
        assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, "o200kBaseLiteral")
        const tokenUtils = await pinnedV1(["lib/token-utils.ts"])
        const counter = tokenUtils.overflowCounterForKind("o200k")
        assert.equal(counter.kind, "o200k")
        const price = await counter.countBatch([peer])
        assert.ok(price > 0)
        assert.ok(before.projection.overTrigger, JSON.stringify({ governing: early.governing, peer: price, final: before.projection.figure }))
        assert.equal(h.logs.findLast((line) => line.message === "Tier-2 post-overflow disposition resolved")?.data.reason, "retry")
        const clock = h.calls.reconcile, generation = state.queueApplicationGeneration
        assert.equal(generation, early.generation)
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const after = await h.prepare("msg_voluntary_floor", 0, { promote: false })
        const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(receipt.tier0Applied, false, "WH-only recovery cannot advance the captured application generation")
        assert.equal(receipt.queueApplied, undefined)
        assert.ok(receipt.census)
        assert.ok(receipt.census.selectedCount > 0)
        assert.equal(state.queueApplicationGeneration, generation)
        assert.ok(after.projection.figure < 18000, "post-WH PATH A cannot mask a lost captured retry")
        assert.equal(state.contextAwareness.managementPhaseActive, expected[0].keepOpen)
        assert.equal(state.turnHasUnresolvedManagementRetry, expected[0].retry)
        assert.equal(h.logs.findLast((line) => line.message === "Tier-2 post-overflow disposition resolved")?.data.reason, expected[0].reason)
        assert.equal(state.stepsSinceManagement, 0)
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.executeCompletedPendingExit, false)
        const dispositions = h.logs.filter((line) => line.message === "Tier-2 post-overflow disposition resolved").length
        await h.prepare("msg_voluntary_floor", 1, { promote: false })
        assert.equal(h.calls.reconcile, clock)
        assert.equal(state.queueApplicationGeneration, generation)
        assert.equal(h.logs.filter((line) => line.message === "Tier-2 post-overflow disposition resolved").length, dispositions)
        t.diagnostic(JSON.stringify({ pin: A3_V1_PIN, counter: "o200kBaseLiteral", input: 20000, trigger: 18000,
            governing: early.governing, pinnedPeerPrice: price, final: before.projection.figure,
            after: after.projection.figure, selected: receipt.census.selectedCount,
            generation, clock, liveRetryConsumed: !state.turnHasUnresolvedManagementRetry }))
    } finally { await h.close() }
})

test("M2fix R91 terminal close: pinned v1 applies the staged queue before the overflowing row can close", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(18200, "allow", { safetyMargin: 5000, stagingTotal: 5000, recoverySpare: true })
    assert.equal(oracle.state.stagedOps.length, 0)
    const applied = oracle.logs.findLast((line) => line.message === "Overflow queue-execution applied")!.data
    assert.ok(applied.opCount > 0, "the pinned apply event survives exit cleanup of the transient marker")
    assert.equal(oracle.state.outputAuthority.outputs.revisions.call_body.revisions.at(-1).representation.kind, "prune")
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 0 }, safetyMargin: 5000, stagingTotal: 5000, recoverySpare: true })
    try {
        assert.equal(state.contextAwareness.managementPhaseActive, true, "turn-end stays provisional until this row's floor")
        assert.equal(state.stagedOps.length, 1, "the draft does not discard the agent's staged decision")
        const clock = h.calls.reconcile
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.equal(state.stagedOps.length, oracle.state.stagedOps.length)
        const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(receipt.tier0Applied, true, "the actual own-ID receipt proves tier zero, not withholding alone")
        assert.equal(receipt.queueApplied?.opCount, applied.opCount)
        assert.equal(state.outputAuthority.outputs.revisions.call_body.revisions.at(-1)!.representation.kind, "prune")
        assert.equal(state.contextAwareness.managementPhaseActive, oracle.state.contextAwareness.managementPhaseActive)
        assert.equal(h.calls.reconcile, clock)
    } finally { await h.close() }
})

for (const carrier of ["allow", "refuse"] as const)
test(`M2fix R91 fresh overflow ${carrier}: production-shaped entry and the real overflow close notice match pinned v1`, { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(70000, carrier, { fresh: true, safetyMargin: 4000 })
    const h = await createA3Fixture({ carrier, initialTotal: 70000,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 4000
            config.contextAwareness.overflowProtection.operationalRoom = 1000 } })
    try {
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined, [tool("call_entry_growth", "new recoverable evidence ".repeat(10000))])
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false }), state = h.state()
        assert.ok(state.contextAwareness.lastTokenCount! < state.contextAwareness.usableCapacity! * .9)
        assert.ok(before.projection.overTrigger, "the final actual request is over the transport trigger too")
        assert.equal(state.contextAwareness.managementPhaseActive, false, "late N capacity entry waits for the floor")
        const clock = h.calls.reconcile
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const after = await h.prepare("msg_z_overflow_floor", 0, { promote: false })
        assert.equal(state.phaseReason, oracle.entered!.reason)
        assert.equal(state.contextAwareness.managementPhaseActive, oracle.entered!.active)
        const entry = carrier === "allow" ? after.tail.join("\n") : h.writes.filter((w) => w.key === "prep:msg_z_overflow_floor:floor").map((w) => w.text).join("\n")
        assert.match(oracle.entered!.text, /· overflow/)
        assert.match(entry, /· overflow/)
        assert.match(entry, /OVERFLOW-THRESHOLD/)
        assert.doesNotMatch(entry, /MANAGEMENT PHASE[^\n]* - capacity/)
        assert.equal(h.calls.reconcile, clock, "same-row acceptance spends no second ordinary policy clock")
        await h.prepare("msg_z_overflow_seen")
        await h.complete("msg_z_overflow_seen", 70000, [{ type: "text", text: "done" }], { finish: "stop" })
        const closed = await h.prepare("msg_z_overflow_closed")
        const close = carrier === "allow" ? closed.tail.join("\n") : h.writes.filter((w) => w.key === "prep:msg_z_overflow_closed").map((w) => w.text).join("\n")
        assert.equal(state.contextAwareness.managementPhaseActive, oracle.state.contextAwareness.managementPhaseActive)
        assert.match(oracle.closeText!, /Overflow phase closed/)
        assert.match(close, /Overflow phase closed/)
    } finally { await h.close() }
})

test("M2fix R91 no floor: a co-tenant shrink defers late capacity entry to the next genuine reading", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(70000, "allow", { fresh: true, noFloor: true, safetyMargin: 4000 })
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 70000,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 4000
            config.contextAwareness.overflowProtection.operationalRoom = 1000 } })
    try {
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined, [tool("call_entry_growth", "new recoverable evidence ".repeat(10000))])
        const first = await h.prepare("msg_z_overflow_floor", 0, { mutate(request) {
            for (const message of request.messages) for (const part of message.content)
                if (part.type === "tool-result" && part.id === "call_entry_growth")
                    Object.assign(part, { result: { type: "text", value: "new recoverable evidence ".repeat(5000) } })
        } })
        assert.equal(first.projection.overTrigger, false, "the actual FINAL request needs no floor")
        assert.equal(h.services.floorFacts(h.sid)?.acceptedReceipts.length ?? 0, 0)
        assert.equal(h.state().contextAwareness.managementPhaseActive, false, "only this one request defers the late entry")
        await h.complete("msg_z_overflow_floor", 93000, [{ type: "text", text: "continue" }])
        await h.prepare("msg_z_overflow_later")
        assert.equal(h.state().contextAwareness.lastTokenCount, 93000, "the actual next Core-bound usage drives the ordinary phase kernel")
        assert.equal(h.state().contextAwareness.managementPhaseActive, oracle.entered!.active)
        assert.equal(h.state().phaseReason, oracle.entered!.reason)
    } finally { await h.close() }
})

test("M2fix S2 failed tier zero: pinned catch settlement precedes the suffix and preserves the real staged decisions", { skip: v1OracleSkip() }, async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 3000 }, withholding: true })
    try {
        const oracle = await loadA3V1(v1PhaseOracle()), expected = oracle.factory.createSessionState()
        const ops = [...state.stagedOps], failure = new Error("M2fix valuation failure after the actual price")
        Object.assign(expected, { stagedOps: [...ops], cooldownPending: true, lastExitTier: 2, stepsSinceManagement: 5,
            turnBoundaryExit: true, turnBoundaryVoluntary: true, lastManagementSucceeded: true })
        expected.contextAwareness.managementPhaseActive = true
        const warnings: string[] = [], log: any = { error() {}, warn: (message: string) => warnings.push(message) }
        oracle.settleOverflowFailure(expected, log, failure)
        const faulty = createIcmV2Floor({ ...h.services.accounting, context: h.context, getSlot: () => h.entry(),
            config: h.config, logger: h.toolContext.logger, publicationFence: h.services.publicationFence,
            async valueFloorApplication(input, observe, current) {
                await h.services.accounting.valueFloorApplication(input, observe, current)
                throw failure
            } })
        // The existing production observer/facts accessor shares this actual session's
        // ONE FloorState. Only the valuation publisher is faulted, not Core acceptance.
        Object.assign(h.services.accounting, { floor: faulty.floor })
        const clock = h.calls.reconcile
        assert.equal((await h.floor(before)).floor.accepted, "commit", "actual withholding still commits")
        await h.prepare("msg_voluntary_floor", 0, { promote: false })
        const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(receipt.tier0Applied, false)
        assert.deepEqual(state.stagedOps, expected.stagedOps)
        assert.equal(state.stagedOps[0], ops[0])
        assert.equal(state.turnHasUnresolvedManagementRetry, expected.turnHasUnresolvedManagementRetry)
        assert.equal(state.lastManagementSucceeded, expected.lastManagementSucceeded)
        assert.equal(state.contextAwareness.managementPhaseActive, expected.contextAwareness.managementPhaseActive)
        assert.equal(state.cooldownPending, expected.cooldownPending)
        assert.equal(state.stepsSinceManagement, expected.stepsSinceManagement)
        assert.equal(h.calls.reconcile, clock)
        assert.equal(h.logs.filter((line) => line.level === "warn" && line.message === warnings[0]).length, 1)
        await h.prepare("msg_voluntary_floor", 1, { promote: false })
        assert.equal(h.logs.filter((line) => line.level === "warn" && line.message === warnings[0]).length, 1)
    } finally { await h.close() }
})

test("M2fix S2 budget admission: unavailable read cost retains Q without inventing failure or retry evidence", async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 3000, finish: "unknown" }, withholding: true })
    try {
        const ops = [...state.stagedOps], entry = h.entry()
        entry.queueBasis = null; entry.lastPolicyReadMs = null
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.deepEqual(state.stagedOps, ops)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(h.logs.some((line) => line.message === "Overflow queue auto-apply failed — withholding instead; queue retained"), false)
        assert.equal(h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!.tier0Applied, false)
    } finally { await h.close() }
})

test("M2fix M4 queue-only event keeps pinned v1's ordinary critical severity", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(18200, "allow", { critical: 85 })
    assert.equal(oracle.state.contextAwareness.criticalActive, false, "the actual v1 queue-only branch does not refresh from N")
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 3000 }, critical: 85 })
    try {
        assert.equal(state.contextAwareness.criticalActive, false)
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const after = await h.prepare("msg_voluntary_floor", 0, { promote: false })
        const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(receipt.tier0Applied, true)
        assert.equal(receipt.census!.selectedCount, 0)
        assert.ok(Math.round(after.projection.figure / state.contextAwareness.usableCapacity! * 100) >= 85,
            "a refresh from N would flip the actual result, not pass accidentally")
        assert.equal(state.contextAwareness.criticalActive, oracle.state.contextAwareness.criticalActive)
    } finally { await h.close() }
})

test("M2fix M4 new withholding refreshes from projectedAfter and can clear ordinary critical severity", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(97000, "refuse", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: 0, critical: 96 })
    assert.equal(oracle.state.contextAwareness.criticalActive, false)
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: 97000,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.thresholds.critical = 96
            Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 4000, operationalRoom: 1000 })
        } })
    try {
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined, [tool("call_entry_growth", "")])
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false })
        assert.equal(h.state().contextAwareness.criticalActive, true, "ordinary D genuinely began above critical")
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_z_overflow_floor", 0, { promote: false })
        assert.ok(h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!.census!.selectedCount > 0)
        assert.equal(h.state().contextAwareness.criticalActive, oracle.state.contextAwareness.criticalActive)
    } finally { await h.close() }
})

for (const scenario of [
    { name: "full", total: 70000, growth: 10000, excluded: [] as string[], tool: "read", outcome: "full-success", warnings: 0 },
    { name: "partial without candidates", total: 97000, growth: 0, excluded: ["read"], tool: "read", outcome: "partial-success", warnings: 0 },
    { name: "failed without candidates", total: 105000, growth: 0, excluded: ["read"], tool: "read", outcome: "prevention-failed", warnings: 1 },
    { name: "failed after withholding", total: 105000, growth: 2000, excluded: ["read"], tool: "bash", outcome: "prevention-failed", warnings: 1 },
]) test(`M2fix S5 ${scenario.name}: actual boundary outcome and once-per-event operator warning match pinned v1`, { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(scenario.total, "refuse", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: scenario.growth, growthTool: scenario.tool, excluded: scenario.excluded })
    const warning = (text: unknown): text is string => typeof text === "string" && text.startsWith("[ICM] Overflow protection still projects")
    const expected = oracle.notifications.filter(warning)
    assert.equal(oracle.state.lastOverflowProjection.outcome, scenario.outcome)
    assert.equal(expected.length, scenario.warnings, "the actual pinned transform emitted the operator warning")
    const warnings: string[] = []
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: scenario.total,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        toast: async (body) => { if (warning(body.message)) warnings.push(body.message) },
        change(config) { config.contextAwareness.thresholds.managementPhase = 90
            Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 4000, operationalRoom: 1000, excludedTools: scenario.excluded }) } })
    try {
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined,
            [tool("call_entry_growth", "new recoverable evidence ".repeat(scenario.growth), scenario.tool)])
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false })
        assert.equal(before.projection.overTrigger, true)
        const floor = await h.floor(before)
        if (floor.floor.accepted === "none") await h.core.drive.prepared({ ...before.preparedInput, floor: floor.floor })
        else await h.prepare("msg_z_overflow_floor", 0, { promote: false })
        assert.equal(h.state().lastOverflowProjection!.outcome, oracle.state.lastOverflowProjection.outcome)
        assert.deepEqual(warnings, expected)
        if (floor.floor.accepted !== "none") {
            await h.prepare("msg_z_overflow_floor", 1, { promote: false })
            assert.deepEqual(warnings, expected, "a same-event retry reuses the warning disposition")
        }
    } finally { await h.close() }
})

// N-3. v1's floor fires strictly ABOVE its trigger (V `lib/hooks.ts:430`; `overflow-protection.ts`
// `projectedBefore <= triggerThreshold` is not triggered). Each side's own projection N is read first and
// the trigger is then placed exactly AT N and one token below it: the equality row must decide like v1's.
for (const below of [false, true]) test(`N-3 trigger ${below ? "one token below N (CONTROL)" : "exactly at N"}: the overflow-pending decision matches pinned v1's`, { skip: v1OracleSkip() }, async () => {
    const repeats = 6000, v1 = async (margin: number) => pinnedFloor(70000, "allow",
        { fresh: true, outcome: true, safetyMargin: margin, growthRepeats: repeats })
    const measured = (await v1(4000)).logs.findLast((line) => line.message === "Overflow projection")!.data
    const oracle = await v1(measured.effectiveBoundary - measured.projected + (below ? 1 : 0))
    const projection = oracle.logs.findLast((line) => line.message === "Overflow projection")!.data
    assert.equal(projection.projected, measured.projected, "the trigger does not move the projection")
    assert.equal(projection.triggerThreshold, projection.projected - (below ? 1 : 0))
    assert.equal(oracle.state.phaseReason, below ? "overflow" : "capacity-threshold", "pinned v1 at its own boundary")
    const run = async (margin: number) => {
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 70000,
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) { config.contextAwareness.thresholds.managementPhase = 90
                config.contextAwareness.overflowProtection.safetyMargin = margin
                config.contextAwareness.overflowProtection.operationalRoom = 1000 } })
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined, [tool("call_entry_growth", "new recoverable evidence ".repeat(repeats))])
        // The final request's mutation hook runs after the ordinary draft: its estimate is this row's own N.
        let n: number | undefined
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false, mutate() { n = h.state().nextRequestEstimate?.count } })
        return { h, n: n!, before }
    }
    const first = await run(4000), n = first.n
    await first.h.close()
    assert.ok(n > 90000 && n < 100000, "N is above the phase threshold and below the boundary")
    const { h } = await run(100000 - n + (below ? 1 : 0))
    try {
        const state = h.state()
        assert.equal(state.contextAwareness.managementPhaseActive, !below,
            below ? "above the trigger the late entry waits for the floor" : "AT the trigger there is no floor round to wait for")
        if (!below) assert.equal(state.phaseReason, oracle.state.phaseReason)
    } finally { await h.close() }
})

// N-4. v1 does not treat a projection as overflow when nothing is selected, no queue applied, and the
// image heuristic alone crosses the trigger (V `lib/messages/overflow-protection.ts:1234-1262`). Both
// rows are prevention-failed by their figure; only the image-free remainder discriminates them, and the
// expected warnings are pinned v1's own over the same tool output with its image attachment.
for (const scenario of [
    { name: "image alone crosses the trigger", total: 90000, warnings: 0 },
    { name: "CONTROL: the remainder crosses it too", total: 97000, warnings: 1 },
]) test(`N-4 ${scenario.name}: the no-candidate floor warns exactly as pinned v1`, { skip: v1OracleSkip() }, async () => {
    const image = { type: "file", mime: "image/png", filename: "shot.png", url: "data:image/png;base64,AAAA" }
    const oracle = await pinnedFloor(scenario.total, "refuse", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: 1, excluded: ["read"], growthAttachments: [image] })
    const warning = (text: unknown): text is string => typeof text === "string" && text.startsWith("[ICM] Overflow protection still projects")
    const expected = oracle.notifications.filter(warning)
    const projection = oracle.logs.findLast((line) => line.message === "Overflow projection")!.data
    assert.equal(projection.imageMediaTokens, 16000, "the pinned projection priced the attachment as an image")
    assert.ok(projection.projected > projection.effectiveBoundary, "both rows are prevention-failed by their figure")
    assert.equal(projection.projected - projection.imageMediaTokens <= projection.triggerThreshold, scenario.warnings === 0)
    assert.equal(expected.length, scenario.warnings)
    assert.equal(oracle.logs.some((line) => line.message.startsWith("Overflow trigger suppressed")), scenario.warnings === 0)
    const warnings: string[] = []
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: scenario.total,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        toast: async (body) => { if (warning(body.message)) warnings.push(body.message) },
        change(config) { config.contextAwareness.thresholds.managementPhase = 90
            Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 4000, operationalRoom: 1000, excludedTools: ["read"] }) } })
    try {
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined, [{ type: "tool", id: "call_entry_growth", name: "read",
            state: { status: "completed", input: { path: "evidence.ts" }, content: [{ type: "text", text: "new recoverable evidence " },
                { type: "file", mime: image.mime, name: image.filename, uri: image.url }] }, time: { created: 200, completed: 201 } }])
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false }), state = h.state()
        assert.equal(state.nextRequestEstimate!.imageMediaTokens, 16000, "the native projection priced the same image")
        assert.ok(before.projection.figure > state.lastOverflowProjection!.effectiveBoundary)
        assert.equal(before.projection.overTrigger, true, "the floor genuinely runs")
        const floor = await h.floor(before)
        await h.core.drive.prepared({ ...before.preparedInput, floor: floor.floor })
        assert.equal(h.services.floorFacts(h.sid)?.acceptedReceipts.length ?? 0, 0, "nothing was selected or applied")
        assert.deepEqual(warnings, expected)
        assert.equal(h.logs.some((line) => line.message.startsWith("Overflow trigger suppressed")), scenario.warnings === 0)
    } finally { await h.close() }
})

for (const above of [false, true]) test(`M2fix F2 accepted floor: actual final request ${above ? "above" : "below"} boundary settles one operator warning`, { skip: v1OracleSkip() }, async () => {
    // The full pinned transform supplies the warning text and the safe limited-candidate contrast.
    // The later co-tenant input has no v1 transform position analogue: price it with pinned v1's
    // declared byte counter instead of deriving an expected answer from the port's final figure.
    const safe = await pinnedFloor(70000, "allow", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: 10000, growthTool: "bash", excluded: ["read"] })
    const warning = (text: string) => text.startsWith("[ICM] Overflow protection still projects")
    assert.equal(safe.state.lastOverflowProjection.outcome, "full-success")
    assert.deepEqual(safe.notifications.filter(warning), [])
    const failed = await pinnedFloor(105000, "refuse", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: 0, excluded: ["read"] })
    const expectedWarning = failed.notifications.filter(warning)
    assert.equal(expectedWarning.length, 1, "actual pinned v1 emits the exact existing builder text")
    const warnings: string[] = []
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 70000,
        toast: async (body) => { if (warning(body.message)) warnings.push(body.message) },
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.thresholds.critical = 100
            Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 4000, operationalRoom: 1000,
                excludedTools: ["read"], maxWithheldOutputs: 1 })
        } })
    try {
        h.window(100000)
        await h.complete("msg_f2_growth", undefined,
            [tool("call_f2_growth", "new recoverable evidence ".repeat(10000), "bash")])
        const before = await h.prepare("msg_f2_floor", 0, { finish: false })
        assert.equal(before.projection.overTrigger, true)
        assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, "bytelen",
            "pin the declared actual-side counter BEFORE independent expected arithmetic")
        const oracle = await pinnedV1(["lib/token-utils.ts"])
        const counter = oracle.overflowCounterForKind("bytelen")
        const peer = above ? "co-tenant FINAL request evidence ".repeat(10000) : "small co-tenant final input"
        const peerPrice = counter.countBatch([peer])
        assert.equal(peerPrice > 100000, above, "pinned v1 alone proves whether this added input exceeds the whole boundary")
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const clock = h.calls.reconcile
        let governing: { figure: number; critical: boolean } | undefined
        const render = h.services.renderAfterFloor
        Object.assign(h.services, { renderAfterFloor: async (...args: Parameters<typeof render>) => {
            const result = await render(...args)
            governing = { figure: h.state().lastOverflowProjection!.projectedTokens,
                critical: h.state().contextAwareness.criticalActive }
            return result
        } })
        const mutate: NonNullable<Parameters<typeof h.prepare>[2]>["mutate"] = (request) => {
            request.messages.push({ role: "user", content: [{ type: "text", text: peer }] })
        }
        const after = await h.prepare("msg_f2_floor", 0, { promote: false, mutate })
        const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(receipt.assistantMessageID, "msg_f2_floor")
        assert.equal(receipt.mode, "prepare")
        assert.equal(receipt.census!.eligibleCount, 1)
        assert.equal(receipt.census!.selectedCount, 1)
        assert.ok(governing && governing.figure < 100000, "the real accepted-floor governing request was within the INPUT boundary")
        assert.equal(governing.critical, false)
        assert.equal(after.projection.figure > 100000, above, "observe the ACTUAL completed request, including allow tail/suffix and peer input")
        assert.equal(h.state().lastOverflowProjection!.projectedTokens, after.projection.figure)
        assert.equal(h.state().contextAwareness.criticalActive, governing.critical, "M4 is not refreshed at this final bookkeeping point")
        assert.deepEqual(warnings, above ? expectedWarning : [], "F2: warning follows final request evidence, not the earlier governing prediction")
        await h.prepare("msg_f2_floor", 1, { promote: false, mutate })
        assert.deepEqual(warnings, above ? expectedWarning : [], "same own-floor event warns at most once across an actual retry")
        if (!above) {
            const larger = "later co-tenant FINAL input ".repeat(10000)
            assert.ok(counter.countBatch([larger]) > 100000)
            const later = (request: Parameters<NonNullable<typeof mutate>>[0]) => {
                request.messages.push({ role: "user", content: [{ type: "text", text: larger }] })
            }
            assert.ok((await h.prepare("msg_f2_floor", 2, { promote: false, mutate: later })).projection.figure > 100000)
            assert.deepEqual(warnings, expectedWarning, "an earlier safe final request does not spend this event's warning")
            await h.prepare("msg_f2_floor", 3, { promote: false, mutate: later })
            assert.deepEqual(warnings, expectedWarning)
        }
        assert.equal(h.calls.reconcile, clock, "neither final warning nor retry spends another ordinary clock")
    } finally { await h.close() }
})

for (const above of [false, true]) test(`M2fix F2b terminal floor: final ${above ? "above" : "below"} boundary after actual close cannot lend warning authority to the next row`, { skip: v1OracleSkip() }, async () => {
    const closed = await pinnedFloor(18200, "allow")
    assert.equal(closed.state.contextAwareness.managementPhaseActive, false)
    assert.equal(closed.state.contextAwareness.managementCycleCount, 1)
    assert.equal(closed.state.stagedOps.length, 0)
    const warning = (text: unknown): text is string => typeof text === "string" && text.startsWith("[ICM] Overflow protection still projects")
    const failed = await pinnedFloor(105000, "refuse", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: 0, excluded: ["read"] })
    const expectedWarning = failed.notifications.filter(warning)
    assert.equal(expectedWarning.length, 1, "the actual pinned full transform supplies the existing warning semantics/text")
    const warnings: string[] = []
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200, carrier: "allow", critical: 100,
        terminal: { total: 16000, reasoning: 3000, finish: "stop" },
        toast: async (body) => { if (warning(body.message)) warnings.push(body.message) } })
    try {
        assert.equal(before.projection.overTrigger, true)
        assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, "o200kBaseLiteral",
            "declare the actual GPT projection profile before independent pinned arithmetic")
        const oracle = await pinnedV1(["lib/token-utils.ts"])
        const counter = oracle.overflowCounterForKind("o200k")
        assert.equal(counter.kind, "o200k")
        const large = "unwithholdable FINAL co-tenant input ".repeat(10000), small = "small final peer input"
        assert.ok(counter.countBatch([large]) > 20000, "pinned o200k prices the added input ALONE above the declared whole INPUT boundary")
        assert.ok(counter.countBatch([small]) < 20000)
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const clock = h.calls.reconcile
        let governing: { figure: number; critical: boolean } | undefined
        const render = h.services.renderAfterFloor
        Object.assign(h.services, { renderAfterFloor: async (...args: Parameters<typeof render>) => {
            const result = await render(...args)
            governing = { figure: state.lastOverflowProjection!.projectedTokens,
                critical: state.contextAwareness.criticalActive }
            return result
        } })
        let first = true
        const peer = (text: string): NonNullable<Parameters<typeof h.prepare>[2]>["mutate"] => (request) => {
            assert.equal(state.contextAwareness.managementPhaseActive, false, "the ACTUAL accepted-terminal suffix has already closed")
            assert.equal(state.overflowEventThisStep, false, "real exit cleanup cleared the old phase-scoped overflow flag")
            assert.equal(state.stagedOps.length, 0)
            assert.equal(state.outputAuthority.outputs.revisions.call_body.revisions.at(-1)!.representation.kind, "prune")
            assert.equal(state.contextAwareness.managementCycleCount, closed.state.contextAwareness.managementCycleCount)
            assert.equal(h.calls.reconcile, clock)
            if (first) {
                first = false
                assert.equal(state.lastOverflowProjection, undefined, "exit also cleared the governing projection before this final request")
                assert.ok(governing && governing.figure < 20000)
                assert.equal(governing.critical, false)
                const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
                assert.equal(receipt.mode, "prepare")
                assert.equal(receipt.assistantMessageID, before.preparedInput.assistantMessageID)
                assert.equal(receipt.tier0Applied, true)
                assert.ok(receipt.recordIDs.length > 0 && receipt.queueApplied!.opCount > 0,
                    "own-ID/typed-author/tail/delta acceptance applied T0, not a cleared or discarded plan")
            }
            request.messages.push({ role: "user", content: [{ type: "text", text }] })
        }
        const after = await h.prepare("msg_voluntary_floor", 0, { promote: false, mutate: peer(above ? large : small) })
        assert.equal(after.projection.figure > 20000, above)
        assert.equal(state.lastOverflowProjection!.projectedTokens, after.projection.figure)
        if (above) assert.equal(state.lastOverflowProjection!.outcome, "prevention-failed")
        else assert.notEqual(state.lastOverflowProjection!.outcome, "prevention-failed")
        assert.deepEqual(warnings, above ? expectedWarning : [], "F2b: THIS row's own floor survives phase cleanup for its actual final warning")
        await h.prepare("msg_voluntary_floor", 1, { promote: false, mutate: peer(above ? large : small) })
        assert.deepEqual(warnings, above ? expectedWarning : [])
        if (!above) {
            assert.ok((await h.prepare("msg_voluntary_floor", 2, { promote: false, mutate: peer(large) })).projection.figure > 20000)
            assert.deepEqual(warnings, expectedWarning, "a safe final request did not spend the closed row's warning")
            await h.prepare("msg_voluntary_floor", 3, { promote: false, mutate: peer(large) })
            assert.deepEqual(warnings, expectedWarning)
        }
        assert.equal(state.contextAwareness.criticalActive, governing!.critical, "M4 remains at its governing point, not this final request")
        assert.equal(h.calls.reconcile, clock)
        const receipts = h.services.floorFacts(h.sid)!.acceptedReceipts.map((receipt) => receipt.revision)
        assert.ok(receipts.length > 0)
        await h.complete("msg_voluntary_floor", 10000, [{ type: "text", text: "following ordinary work" }])
        const following = await h.prepare("msg_f2b_following", 0, { promote: false, mutate: (request) => {
            assert.equal(state.overflowEventThisStep, false)
            request.messages.push({ role: "user", content: [{ type: "text", text: large }] })
        } })
        assert.equal(h.calls.reconcile, clock + 1, "the actual following ordinary row earns exactly its own clock")
        assert.ok(following.projection.figure > 20000)
        assert.deepEqual(h.services.floorFacts(h.sid)!.acceptedReceipts.map((receipt) => receipt.revision), receipts)
        assert.deepEqual(warnings, expectedWarning, "a following ordinary row cannot borrow the old consumed revision before its own possible floor")
        // No floor was run for the following row. A later legitimate floor/none-accepted warning is a separate producer.
    } finally { await h.close() }
})

// N-2 (correctness recheck 2026-11-06T00-06 §1.2). A turn-end exit unwound for its row's floor, where
// no accepted prepare batch resumes it, is decided as v1 decides it after an overflow round
// (V `lib/messages/inject.ts` resolvePostOverflowDisposition): PATH A holding at the row's final
// projection keeps the phase open on that request; otherwise the next row closes it (SD under 2458).
const staleQueue = (state: any) => { for (const op of state.stagedOps) op.counterEpoch = `${state.ordinaryCounterEpoch}#staged-under-another-epoch` }
const PATH_A = "Post-overflow disposition kept management phase open — PATH A"
const closeLines = (text: string) => text.split("\n").map((line) => line.replace(/^ICM · WORK PHASE\. /, ""))
    .filter((line) => /Management phase closed|Management complete|discarded unexecuted/.test(line))
async function n2Native(scene: Parameters<typeof nativeTerminalFloorScene>[0], floor: "prepare" | "none" | "late") {
    const { h, state, before } = await nativeTerminalFloorScene({ carrier: "refuse", ...scene })
    try {
        assert.equal(state.contextAwareness.managementPhaseActive, true, "the turn-end exit awaits this row's floor")
        assert.equal(state.cooldownPending, false)
        const offered = floor === "prepare" ? await h.floor(before) : undefined
        if (offered) assert.equal(offered.floor.accepted, "none")
        const settledBefore = h.logs.filter((line) => line.message === PATH_A).length
        await h.core.drive.prepared({ ...before.preparedInput, ...(offered ? { floor: offered.floor } : {}) })
        const atRow = { active: state.contextAwareness.managementPhaseActive, cycles: state.contextAwareness.managementCycleCount,
            retry: state.turnHasUnresolvedManagementRetry, settled: h.logs.filter((line) => line.message === PATH_A).length - settledBefore }
        let next = "msg_n2_next"
        if (floor === "late") {
            assert.equal((await h.floor(before, "late")).floor.accepted, "commit")
            next = "msg_late_new"
        } else await h.complete("msg_voluntary_floor", before.projection.figure, [{ type: "text", text: "continuing" }], { finish: "tool-calls" })
        await h.prepare(next)
        return { h, state, before, atRow, next, notice: h.writes.filter((w) => w.key === `prep:${next}`).map((w) => w.text).join("\n") }
    } catch (error) { await h.close(); throw error }
}

for (const [label, v1Options, scene] of [
    ["optimize, nothing offered", { stage: false }, { stage: "none" }],
    ["compact, nothing offered", { stage: false, mode: "compact" }, { stage: "none", mode: "compact" }],
    ["optimize, Core refuses the queue batch", { beforeFloor: staleQueue, terminal: { total: 16000, reasoning: 3000 } }, { floorFault: "both" }],
] as const)
test(`N-2 PATH A holds at the final projection (${label}): settled on that request, as pinned v1`, { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(18200, "refuse", { ...v1Options, usable: 20000 } as any)
    assert.equal(oracle.logs.filter((line) => line.message === PATH_A).length, 1)
    const { h, state, atRow, notice } = await n2Native({ initialTotal: 18200, terminal: { total: 16000, reasoning: 3000 }, ...scene } as any, "prepare")
    try {
        assert.equal(atRow.settled, 1, "decided at this row's prepared, not carried to the next row")
        assert.equal(atRow.active, oracle.state.contextAwareness.managementPhaseActive)
        assert.equal(atRow.retry, oracle.state.turnHasUnresolvedManagementRetry)
        assert.equal(state.contextAwareness.managementPhaseActive, true, "no later row re-decides the settled exit")
        assert.equal(state.contextAwareness.managementCycleCount, oracle.state.contextAwareness.managementCycleCount)
        assert.equal(state.stagedOps.length, oracle.state.stagedOps.length, "the agent's staged decision is retained, as v1 retains it")
        assert.equal(state.lastManagementSucceeded, oracle.state.lastManagementSucceeded)
        assert.deepEqual(closeLines(notice), [])
    } finally { await h.close() }
})

for (const mode of ["optimize", "compact"] as const)
for (const queue of ["none", "stale", "refused"] as const)
test(`N-2 PATH A fails at the final projection (${mode}, queue ${queue}): the close is not lost; the next row makes v1's close`, { skip: v1OracleSkip() }, async () => {
    const shared = { managementPhase: 95, mode, terminal: { total: 15200, reasoning: 3000 } }
    // v1 has no Core refusal: its counterpart of a refused tier-zero batch is a queue left unapplied.
    const oracle = await pinnedFloor(19200, "refuse", { ...shared, usable: 20000,
        ...(queue === "none" ? { stage: false } : { beforeFloor: staleQueue }) })
    const projected = oracle.logs.findLast((line) => line.message === "Overflow projection")!.data
    assert.ok(projected.projected > projected.triggerThreshold, "v1 decides after an overflow round")
    assert.equal(oracle.state.contextAwareness.managementPhaseActive, false)
    const expected = closeLines(oracle.writes.at(-1)!.text)
    assert.ok(expected.some((line) => /Management phase closed/.test(line)))
    if (queue !== "none") assert.ok(expected.some((line) => /1 queued operation\(s\) were discarded unexecuted/.test(line)))
    const { h, state, before, atRow, notice } = await n2Native({ initialTotal: 19200, ...shared,
        ...(queue === "none" ? { stage: "none" } : queue === "stale" ? { beforeFloor: staleQueue } : { floorFault: "both" }) } as any, "prepare")
    try {
        assert.equal(before.projection.overTrigger, true)
        assert.equal(atRow.settled, 0)
        assert.equal(atRow.active, true, "one request later, P-18-class (2458)")
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.managementCycleCount, oracle.state.contextAwareness.managementCycleCount)
        assert.equal(state.stagedOps.length, oracle.state.stagedOps.length)
        assert.equal(state.lastManagementSucceeded, oracle.state.lastManagementSucceeded)
        assert.deepEqual(closeLines(notice), expected)
    } finally { await h.close() }
})

test("N-2 final request needs no floor: Core runs none, and prepared decides at the final projection as v1 does", { skip: v1OracleSkip() }, async () => {
    // Component interleaving: Core decides from its own final projection whether a floor runs. This
    // fixture's figure is reading-based, so a co-tenant edit of reading-covered history cannot take
    // that projection under the trigger; the test instead omits the floor call and exercises the
    // decision point a no-floor row reaches (prepared with no floor), at a final projection where
    // PATH A fails. v1 decides the same exit at that figure (a v1 row needs no floor below its trigger).
    const shared = { managementPhase: 95, terminal: { total: 15200, reasoning: 3000 } }
    const oracle = await pinnedFloor(19200, "refuse", { ...shared, stage: false, usable: 20000 })
    assert.equal(oracle.state.contextAwareness.managementPhaseActive, false)
    const expected = closeLines(oracle.writes.at(-1)!.text)
    const { h, state, atRow, notice } = await n2Native({ initialTotal: 19200, stage: "none", ...shared }, "none")
    try {
        assert.equal(h.services.floorFacts(h.sid)?.acceptedReceipts.length ?? 0, 0)
        assert.equal(atRow.settled, 0)
        assert.equal(atRow.active, true)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.managementCycleCount, oracle.state.contextAwareness.managementCycleCount)
        assert.deepEqual(closeLines(notice), expected)
    } finally { await h.close() }
})
test("N-2 late-floor acceptance: an exit PATH A settled stays open; the new row gets an ordinary clock/carrier", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(18200, "refuse", { beforeFloor: staleQueue, terminal: { total: 15000, reasoning: 3500 }, usable: 20000 })
    assert.equal(oracle.state.contextAwareness.managementPhaseActive, true)
    const { h, state, atRow } = await n2Native({ initialTotal: 18200, terminal: { total: 15000, reasoning: 3500 } }, "late")
    try {
        assert.equal(atRow.settled, 1)
        assert.equal(state.contextAwareness.managementPhaseActive, oracle.state.contextAwareness.managementPhaseActive,
            "a settled exit cannot close a new row")
        assert.equal(state.contextAwareness.managementCycleCount, oracle.state.contextAwareness.managementCycleCount)
        assert.equal(state.lastManagementSucceeded, false)
        assert.ok(h.writes.some((w) => w.key === "prep:msg_late_new" && /OVERFLOW-THRESHOLD/.test(w.text)), JSON.stringify(h.writes))
        assert.equal(h.writes.some((w) => w.key.endsWith(":floor")), false)
    } finally { await h.close() }
})

test("N-2 late-floor acceptance: a carried exit closes on the new row after its receipt, as pinned v1 closes after tier zero", { skip: v1OracleSkip() }, async () => {
    const shared = { managementPhase: 95, terminal: { total: 15200, reasoning: 3000 } }
    const oracle = await pinnedFloor(19200, "refuse", { ...shared, usable: 20000 })
    assert.ok(oracle.logs.some((line) => line.message === "Overflow queue-execution applied"))
    assert.equal(oracle.state.contextAwareness.managementPhaseActive, false)
    const expected = closeLines(oracle.writes.at(-1)!.text)
    const { h, state, atRow, notice } = await n2Native({ initialTotal: 19200, ...shared }, "late")
    try {
        assert.equal(atRow.settled, 0)
        assert.equal(state.stagedOps.length, 0, "the late receipt applied the queue")
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.managementCycleCount, oracle.state.contextAwareness.managementCycleCount)
        assert.deepEqual(closeLines(notice), expected)
    } finally { await h.close() }
})
for (const mode of ["optimize", "compact"] as const)
test(`N-2 failed tier zero with no accepted batch (${mode}): v1's failure settlement consumes the exit; the queue stays staged`, { skip: v1OracleSkip() }, async () => {
    // Review G-1 (2026-11-06T01-55). Expected values come from pinned v1's own settlement and resolver:
    // settleFailedManagementAttempt keeps the phase open (stayOpenManagementPhase) and sets retry, so
    // the post-overflow disposition finds no cooldown left to close.
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 19200,
        mode, carrier: "refuse", managementPhase: 95, terminal: { total: 15200, reasoning: 3000 } })
    try {
        const oracle = await loadA3V1(v1PhaseOracle())
        const expected = oracle.factory.createSessionState()
        const error = new Error("tier-zero valuation fault; no withholding candidates")
        const ops = [...state.stagedOps]
        Object.assign(expected, { sessionId: h.sid, agentName: "build", modelId: "gpt-6.1-sol",
            stagedOps: [...ops], cooldownPending: true, lastExitTier: 2,
            turnBoundaryExit: true, turnBoundaryVoluntary: true, resolvedMode: mode,
            phaseReason: "capacity-threshold" })
        Object.assign(expected.contextAwareness, { managementPhaseActive: true, activated: true,
            usableCapacity: 20000, lastTokenCount: 18000, lastUsagePct: 90 })
        const log: any = { debug() {}, error() {}, warn() {} }
        oracle.settleOverflowFailure(expected, log, error)
        const policy = oracle.configuration.ensureEnrolledContextAwarenessPolicy(expected, h.config.contextAwareness, () => {})
        assert.ok(policy)
        oracle.resolveDisposition(expected, policy, log)
        assert.equal(expected.contextAwareness.managementPhaseActive, true)
        assert.equal(expected.turnHasUnresolvedManagementRetry, true)
        assert.equal(expected.stagedOps.length, 1)
        // The actual floor, with only its application valuation made to throw after valuing.
        const faulty = createIcmV2Floor({ ...h.services.accounting, context: h.context, getSlot: () => h.entry(),
            config: h.config, logger: h.toolContext.logger, publicationFence: h.services.publicationFence,
            async valueFloorApplication(input: any, observe: any, current: any) {
                await h.services.accounting.valueFloorApplication(input, observe, current)
                throw error
            } } as any)
        Object.assign(h.services.accounting, { floor: faulty.floor })
        const result = await h.floor(before)
        assert.equal(result.floor.accepted, "none")
        await h.core.drive.prepared({ ...before.preparedInput, floor: result.floor })
        assert.ok(h.logs.some((line) => /^Queue execution failed . nothing applied, queue retained whole$/.test(line.message)))
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        await h.complete("msg_voluntary_floor", before.projection.figure,
            [{ type: "text", text: "continue the interrupted work" }], { finish: "tool-calls" })
        await h.prepare("msg_after_failed_floor")
        assert.equal(state.contextAwareness.managementPhaseActive, expected.contextAwareness.managementPhaseActive)
        assert.equal(state.turnHasUnresolvedManagementRetry, expected.turnHasUnresolvedManagementRetry)
        assert.deepEqual(state.stagedOps, ops, "the agent's staged decision is not discarded")
    } finally { await h.close() }
})
test("post-floor native stale phase: actual exit cleanup before receipt adoption cannot be overwritten", async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 3000 } })
    try {
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        // Component interleaving: the real shared close runs while a committed receipt awaits
        // adoption (e.g. an operator ends the phase after a timed-out callback). Not a timing test.
        exitManagementPhase(state)
        const clock = h.calls.reconcile
        await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "overflow", "receipt recovery opened a different phase")
        assert.equal(state.contextAwareness.managementCycleCount, 0, "no old decision closes or credits the new phase")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(h.calls.reconcile, clock)
    } finally { await h.close() }
})


// Q-AT: v1 put the prevention-failed warning in chat (V `lib/hooks.ts:3108`, `:972-990`). Through the real
// assembly on a note-aware Core it is one titled note to its session with v1's text, and no toast.
test("Q-AT overflow warning: on a note-aware Core the prevention-failed warning is one chat note with pinned v1's text", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinnedFloor(105000, "refuse", { fresh: true, outcome: true, safetyMargin: 4000,
        growthRepeats: 0, growthTool: "read", excluded: ["read"] })
    const warning = (text: unknown): text is string => typeof text === "string" && text.startsWith("[ICM] Overflow protection still projects")
    const expected = oracle.notifications.filter(warning)
    assert.equal(expected.length, 1, "pinned v1 emitted the warning")
    const toasts: string[] = [], notes: Array<{ sessionID: string; title: string; body: string }> = []
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: 105000,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        toast: async (body) => { toasts.push(body.message) },
        note: async (input) => { notes.push(input); return { id: `msg_note_${notes.length}` } },
        change(config) { config.contextAwareness.thresholds.managementPhase = 90
            Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 4000, operationalRoom: 1000, excludedTools: ["read"] }) } })
    try {
        h.window(100000)
        await h.complete("msg_z_overflow_growth", undefined, [tool("call_entry_growth", "", "read")])
        const before = await h.prepare("msg_z_overflow_floor", 0, { finish: false })
        const floor = await h.floor(before)
        if (floor.floor.accepted === "none") await h.core.drive.prepared({ ...before.preparedInput, floor: floor.floor })
        else await h.prepare("msg_z_overflow_floor", 0, { promote: false })
        await new Promise((done) => setImmediate(done))
        assert.equal(h.state().lastOverflowProjection!.outcome, "prevention-failed")
        assert.deepEqual(notes.map((note) => note.body), expected, "v1's text, once")
        assert.equal(notes[0].sessionID, h.sid)
        assert.equal(notes[0].title, "ICM · Overflow protection still projects this request above the model input limit after available withholding; the next request may fail.")
        assert.deepEqual(toasts.filter(warning), [], "not a toast")
    } finally { await h.close() }
})