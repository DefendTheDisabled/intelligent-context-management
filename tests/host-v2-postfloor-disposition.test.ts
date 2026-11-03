/** CP042/CP074: the oracle below calls the PINNED full v1 transform and actual prune,
 * not prepareHistory's no-floor slice or a copied transform. The native witnesses use
 * actual assembly/Core acceptance, but remain component tests, not a native runner. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { loadA3V1, A3_V1_PIN } from "./host-v2-a3-v1"
import { initialInputs, v1Input, usage } from "./host-v2-a3-phaseb-fixture"
import { nativeTerminalFloorScene } from "./native-autonomous-phase-fixture"
import { exitManagementPhase } from "../lib/state/phase-lifecycle"

async function pinnedFloor(initialTotal: 18200 | 19800, carrier: "allow" | "refuse") {
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.equal(root?.replaceAll("\\", "/").replace(/\/$/, ""),
        "C:/ai-work/DTD/context-management/intelligent-context-management", "explicit untouched oracle required")
    const oracle = await loadA3V1(root!)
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
    Object.assign(config.contextAwareness, { mode: "optimize", modelModes: {}, stepProtection: 0,
        accumulationInterval: { optimize: 3000, cyclic: 0, compact: 3000 }, assessmentStepLimit: 3,
        thresholds: { advisory: 0, managementPhase: 90, critical: 0 } })
    Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 2000, operationalRoom: 1000,
        excludedTools: ["read"] })
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    config.tools.settings.protectedTools = []
    const logs: Array<{ message: string; data: any }> = [], writes: any[] = []
    const logger: any = { forSession: () => logger, saveContextSnapshot: async () => {},
        ...Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level,
            (message: string, data: any) => logs.push({ message, data })])) }
    const state = oracle.factory.createSessionState(await oracle.registry({ legacyCounter: oracle.legacyCounter, logger }))
    Object.assign(state, { sessionId: sid, agentName: "build", modelId: model.id,
        modelContextLimit: 20000, modelInputLimit: 20000,
        modelLimitsFor: { providerId: model.providerID, modelId: model.id, apiModelId: model.api.id } })
    const client: any = { session: { messages: async () => ({ data: structuredClone(history) }), prompt: async () => ({}) } }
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
    await prepare("msg_voluntary_warm")
    assert.equal(state.contextAwareness.managementPhaseActive, true, "real capacity entry, not a phase override")
    const author = { id: "msg_voluntary_prune", type: "assistant", content: [{ type: "tool", id: "call_voluntary_prune",
        name: "prune", state: { status: "completed", input: {}, content: [{ type: "text", text: "staged prune" }] } }],
        // A real below-trigger reading keeps the plan queued until the terminal response.
        // Unlike the native component fixture, the full v1 transform runs its floor EVERY time.
        time: { created: 500, completed: 501 }, finish: "tool-calls", tokens: usage(14000) }
    await prepare(author.id)
    history.push(encode(author))
    const ref = [...state.manageableIdMap.entries()].find(([, target]) => target === "call_body")?.[0]
    assert.ok(ref, "actual pinned map producer admits the primary body")
    await oracle.prune({ config, logger, getState: () => state, getClient: () => client, client }).execute({ ids: [ref] },
        { sessionID: sid, messageID: author.id, callID: "call_voluntary_prune", abort: new AbortController().signal,
            metadata() {}, agent: "build", directory: "", worktree: "" })
    assert.equal(state.stagedOps.length, 1, "actual pinned tool stages an actual-priced queue")
    assert.equal(state.phaseHadManagementTool, false)
    await prepare("msg_voluntary_terminal")
    history.push(encode({ id: "msg_voluntary_terminal", type: "assistant", content: [{ type: "text", text: "management complete" }],
        time: { created: 510, completed: 511 }, finish: "stop", tokens: usage(initialTotal === 18200 ? 16000 : 19800, 3000) }))
    const output = await prepare("msg_voluntary_floor")
    assert.ok(logs.some(({ message, data }) => message === "Terminal assistant observed" && data.grade === "V"),
        "real finish/time/step-finish observation")
    const observed = logs.findLastIndex(({ message, data }) => message === "Terminal assistant observed" && data.grade != null)
    assert.equal(logs[observed].data.queuePresent, true, "terminal observation saw the still-staged plan")
    const applied = logs.findLastIndex(({ message }) => message === "Overflow queue-execution applied")
    assert.ok(applied > observed,
        "actual floor application follows terminal observation in the real pinned transform")
    const admission = logs.findLastIndex(({ message, data }) => message === "Management cycle ended — turn-end closure" && data.exitTier === 2)
    if (initialTotal === 18200) assert.ok(admission > observed && admission < applied,
        "real provisional admission precedes the floor, with final disposition still pending")
    else assert.equal(admission, -1, "insufficient control has PATH A authority, not a fabricated admitted candidate")
    return { pin: A3_V1_PIN, state, logs, writes, output }
}

test("post-floor pinned v1: actual full transform/usage/prune; R47/R70 carrier boundary is explicit", async (t) => {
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

test("post-floor native materialized close: a later accepted floor owns its new overflow phase", async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 0 }, withholding: true, safetyMargin: 5000 })
    try {
        assert.equal(state.contextAwareness.managementPhaseActive, false, "ordinary V already closed and discarded Q")
        assert.equal(state.stagedOps.length, 0)
        const clock = h.calls.reconcile
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.equal(state.contextAwareness.managementPhaseActive, true, "old materialized close is never replayed")
        assert.equal(state.phaseReason, "overflow")
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.equal(h.calls.reconcile, clock)
    } finally { await h.close() }
})

test("post-floor native late twin: new row gets an ordinary clock/carrier, never the old candidate", async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200, carrier: "refuse",
        terminal: { total: 15000, reasoning: 3500 } })
    try {
        const clock = h.calls.reconcile
        assert.equal((await h.floor(before, "late")).floor.accepted, "commit")
        await h.prepare("msg_late_new")
        assert.equal(h.calls.reconcile, clock + 1)
        assert.equal(state.contextAwareness.managementPhaseActive, true, "old admitted evidence cannot close a new row")
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.equal(state.lastManagementSucceeded, false)
        assert.ok(h.writes.some((w) => w.key === "prep:msg_late_new" && /OVERFLOW-THRESHOLD/.test(w.text)),
            JSON.stringify(h.writes))
        assert.equal(h.writes.some((w) => w.key.endsWith(":floor")), false)
    } finally { await h.close() }
})

test("post-floor native no acceptance: an unwound V never gains disposition authority from a proposal", async () => {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal: 18200,
        terminal: { total: 16000, reasoning: 3000 }, floorFault: "both" })
    try {
        const clock = h.calls.reconcile, ops = [...state.stagedOps]
        assert.equal((await h.floor(before)).floor.accepted, "none")
        await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.deepEqual(state.stagedOps, ops)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.equal(h.calls.afterFloor, 0)
        assert.equal(h.calls.reconcile, clock)
        assert.equal(h.services.floorFacts(h.sid)?.acceptedReceipts.length ?? 0, 0)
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
