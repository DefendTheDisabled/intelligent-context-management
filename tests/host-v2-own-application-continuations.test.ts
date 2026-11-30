/** Fresh review F1, F2, F4, F5 (Associate-GPT, at b38778f5) and its re-check F6, F8, F9,
 * F10 (at 3904ecac; F7 is in host-v2-epoch-observation). ICM's own application can
 * begin across any await of a hook or a row capture, not only before it (rulings 3-4). Each case runs the actual
 * assembly, services and kernel on Core's fake, with a control that differs only in that interleaving. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { beginIcmApplication, IcmV2CaptureDeferred } from "../lib/host/v2/state-commit"
import { ICM_FLOOR_REPROJECTION_MS } from "../lib/host/v2/floor"
import { createA3Fixture, tool, usage, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { nativeTerminalFloorScene } from "./native-autonomous-phase-fixture"

/** An own application whose stop the test controls; `waited` settles when the `nth` waiter reads it. */
function ownApplication(h: A3Fixture, nth = 1) {
    const app = beginIcmApplication(h.context, h.sid, h.entry())
    let entered!: () => void, reads = 0
    const waited = new Promise<void>((done) => { entered = done })
    const stopped = Object.getOwnPropertyDescriptor(app, "stopped")!.get!
    Object.defineProperty(app, "stopped", { get() { if (++reads === nth) entered(); return stopped.call(app) } })
    return { app, waited }
}
const withheldBy = async (h: A3Fixture, outcome: { results: readonly any[] }) => {
    const revisions = new Set(outcome.results.flatMap((result) => result.ok ? [result.revision] : []))
    const view = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
    return view.records.some((record: any) => record.meta?.kind === "withholding" && revisions.has(record.createdSeq))
}
const consumed = (h: A3Fixture, from: number) => h.logs.slice(from).some((log) => log.message === "ICM row capture failed; row consumed")

// F1: a projection declined behind ICM's own application leaves the late round its request. Core keeps the late
// round after an unknown projection, passing the provider's counts (d9b96a85 acf/context/prepare.ts:59-88), and
// ruling 3 retains it; withholding needs the rejected request, which only project receives.
// A skipped preRender keeps the previous preparation, whose request data must not stand in for this request's.
for (const arm of ["its project ran (CONTROL)", "its project was declined behind ICM's own application",
    "its preRender and project were both declined behind it"] as const)
test(`F1: a late round from provider counts alone withholds after ${arm}`, { timeout: 60_000 }, async () => {
    const { h } = await nativeTerminalFloorScene({ initialTotal: 18200, stage: "none",
        terminal: { total: 16000, reasoning: 3000 }, withholding: true, captureWaitMs: 40 })
    try {
        await h.complete("msg_voluntary_floor", undefined, [tool("call_f1_read", "new recoverable output ".repeat(3000), "read",
            { filePath: "f1.txt" })])
        let own = arm === "its preRender and project were both declined behind it" ? ownApplication(h) : undefined
        const step = await h.prepare("msg_f1_next", 0, { finish: false,
            mutate: () => { if (arm === "its project was declined behind ICM's own application") own = ownApplication(h) } })
        if (own) {
            // fix4: declined behind ICM's own application, project answers the whole request as sent, never 0.
            assert.ok(step.projection.figure > 0, "PREMISE: the projection was declined and answered whole")
            assert.equal(h.services.accounting.request(h.entry())?.view, undefined, "no older attempt's request is left for this request's floor")
            own.app.finish()
        }
        const late = await h.core.drive.floor({ sessionID: h.sid, revision: h.core.drive.snapshot().revision, projected: 0,
            tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, mode: "late", target: 0,
            rejected: { message: "fixture provider rejection" }, counts: { input: 25000, limit: 20000, unit: "tokens" } } as any)
        assert.equal(late.floor.accepted, "commit", JSON.stringify(late))
        assert.ok(await withheldBy(h, late), "the late round withheld")
        assert.equal(h.core.drive.status().status, "active")
    } finally { await h.close() }
})

// fix4 review S1: a projection declined behind ICM's own application is counted whole, so Core may open its floor
// window and call a prepare floor. That request has no data, so the floor can propose nothing: it answers at once
// rather than wait, inside Core's window, for the very application whose record commits the window refuses
// (Core acf/context/commit.ts floor-window). The application's commit made at the floor's wait is accepted.
test("fix4 S1: a prepare floor on a request declined behind ICM's own application answers at once, so the application's record commit is accepted", { timeout: 60_000 }, async () => {
    const { h } = await nativeTerminalFloorScene({ initialTotal: 18200, stage: "none",
        terminal: { total: 16000, reasoning: 3000 }, withholding: true, captureWaitMs: 40 })
    try {
        await h.complete("msg_voluntary_floor", undefined, [tool("call_s1_read", "new recoverable output ".repeat(3000), "read",
            { filePath: "s1.txt" })])
        let app: ReturnType<typeof beginIcmApplication> | undefined
        const step = await h.prepare("msg_s1_next", 0, { finish: false, mutate: () => { app = beginIcmApplication(h.context, h.sid, h.entry()) } })
        assert.ok(app, "premise: the application began before the projection")
        assert.equal(step.projection.overTrigger, true, "premise: the declined request, counted whole, is over its trigger")
        assert.equal(h.services.accounting.request(h.entry())?.view, undefined, "premise: the declined request left no data")
        // The application commits a real record at its next waiter: the floor's wait, if the floor waits.
        const own = () => h.core.domain.commit(h.sid, { base: h.core.drive.snapshot().revision, author: { kind: "preparation" },
            records: [{ id: "rec_s1_own", kind: "replace", field: "tool.output",
                target: { messageID: "msg_voluntary_floor" as any, callID: "call_s1_read" }, value: "own application output" }] } as any)
        const stopped = Object.getOwnPropertyDescriptor(app!, "stopped")!.get!
        let inWindow: ReturnType<typeof own> | undefined
        Object.defineProperty(app!, "stopped", { get() {
            if (!inWindow) { inWindow = own(); setTimeout(() => app!.finish(), 5) }
            return stopped.call(app)
        } })
        const outcome = await h.floor(step)
        assert.equal(outcome.floor.accepted, "none", "the declined request's floor proposes nothing")
        assert.equal(inWindow, undefined, "the floor did not wait inside its window")
        const committed = await (inWindow ?? own())
        app!.finish()
        assert.ok(committed.ok, `the application's record commit is accepted: ${JSON.stringify(committed)}`)
        assert.equal(h.core.drive.status().status, "active")
    } finally { await h.close() }
})

/** A3 capacity entry at the row (18200 of 20000, management at 90%), as the own-application-wait tests. */
const entryFixture = () => createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
    model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
    change(config) {
        config.contextAwareness.thresholds.managementPhase = 90
        config.contextAwareness.overflowProtection.safetyMargin = 2000
        config.contextAwareness.overflowProtection.operationalRoom = 1000
    } })

// F2: Core marks an owner that throws failing (d9b96a85 acf/context/invoke.ts:22-33). A hook's readiness is
// re-checked at its later awaits too; an own application found there declines it, typed, like one found at entry.
// The application begins after the accounting kernel's entry gate: in preRender at its read of the reading's own row
// (readAccountingReading); in project inside its accounting revision refresh, which reads Core's view once after a
// Core commit has moved the revision since the hook's facts.
for (const hook of ["preRender", "project"] as const)
for (const arm of ["no application (CONTROL)", "an application begins across an await"] as const)
test(`F2: ${hook} with ${arm} never fails the owner`, { timeout: 60_000 }, async () => {
    const h = await entryFixture()
    h.window(20000)
    try {
        await h.prepare("msg_f2_warm")
        await h.complete("msg_f2_warm", undefined, [{ type: "text", text: "warm" }])
        let own: ReturnType<typeof ownApplication> | undefined
        const fault = () => { h.faults.view = async (...args) => {
            h.faults.view = undefined
            if (arm !== "no application (CONTROL)") own = ownApplication(h)
            return h.core.domain.view(...args)
        } }
        const moveRevision = async () => {
            const view = await h.core.domain.view(h.sid, { presented: false })
            assert.equal((await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" }, records: [],
                state: view.state } as any)).ok, true, "fixture: an operator commit moves Core's revision")
        }
        if (hook === "preRender") {
            const reading = (await h.reading())!.assistantMessageID
            // The fixture's context reads Core's domain at call time; its type marks the member read-only.
            const domain = h.core.domain as { bodies: typeof h.core.domain.bodies }, bodies = domain.bodies
            domain.bodies = async (...args: Parameters<typeof bodies>) => {
                if (args[1]?.length === 1 && args[1][0] === reading) {
                    domain.bodies = bodies
                    if (arm !== "no application (CONTROL)") own = ownApplication(h)
                }
                return bodies(...args)
            }
        } else {
            const project = h.core.drive.project
            h.core.drive.project = async (input: any) => {
                h.core.drive.project = project
                await moveRevision(); fault()
                return project({ ...input, revision: h.core.drive.snapshot().revision })
            }
        }
        const settled = await h.prepare(`msg_f2_${hook}`, 0, { finish: false }).then(() => "ok", (error: Error) => error.message)
        own?.app.finish()
        assert.equal(settled, "ok", "Core saw no failed hook (the fixture asserts an active owner after preRender and project)")
        if (arm !== "no application (CONTROL)") assert.ok(own, "PREMISE: the application began inside the hook")
        assert.equal(h.core.drive.status().status, "active")
    } finally { h.faults.view = undefined; await h.close() }
})

// F4: a row capture declined behind ICM's own application is never silently consumed. (a) Declined at its figure,
// before it spent any of the row's policy: deferred, so a management tool runs it (v1's tool-after-transform). (b)
// Declined at the render's read, after the row's policy was decided: the render waits and reads once more.
async function captureRow(arm: "control" | "at the figure" | "after the decision") {
    const h = await entryFixture()
    h.window(20000)
    const from = h.logs.length
    let own: ReturnType<typeof ownApplication> | undefined
    if (arm === "at the figure") {
        const reconcile = h.services.reconcile
        h.services.reconcile = async (...args) => { h.services.reconcile = reconcile; own = ownApplication(h); return reconcile(...args) }
    }
    if (arm === "after the decision") {
        // The render calls this after the row's policy was decided (reconcileIcmV2Phases), before its policy read.
        const delivery = h.services.resetDelivery, before = delivery.beforeNotices
        delivery.beforeNotices = (...args: Parameters<typeof before>) => {
            delivery.beforeNotices = before
            const done = before(...args)
            own = ownApplication(h)
            return done
        }
    }
    const preparing = h.prepare("msg_f4_entry")
    if (arm === "after the decision") {
        for (let spins = 0; !own; spins++) {
            if (spins > 10_000) throw new Error("fixture: the figure stand-in never ran")
            await new Promise((done) => setImmediate(done))
        }
        await own.waited // the render's read waits for it
        own.app.finish()
    }
    const step = await preparing
    if (arm === "at the figure") own!.app.finish()
    const atRequest = { phase: h.state().contextAwareness.managementPhaseActive, tail: step.tail.length > 0, consumed: consumed(h, from) }
    const args = { ids: ["msg0001-body"] }
    await h.complete("msg_f4_entry", undefined, [tool("call_f4_prune", "staging", "prune", args)])
    await h.runtime.driver.beforeTool(h.sid)
    const { createPruneTool } = await import("../lib/tools/prune")
    const result = await createPruneTool(h.toolContext).execute(args, h.invocation("msg_f4_entry", "call_f4_prune"))
        .then((value) => value, (error: Error) => error.message)
    const state = h.state()
    return { h, atRequest, result, policy: { phase: state.contextAwareness.managementPhaseActive, reason: state.phaseReason,
        staged: state.stagedOps.length }, reconciles: h.calls.reconcile }
}

test("F4: a row capture declined behind ICM's own application is deferred or completed, never consumed", { timeout: 60_000 }, async () => {
    const control = await captureRow("control")
    const figure = await captureRow("at the figure")
    const decided = await captureRow("after the decision")
    try {
        assert.deepEqual(control.atRequest, { phase: true, tail: true, consumed: false }, "CONTROL: the row's capture enters capacity management")
        assert.match(String(control.result), /^Queued prune/)
        assert.equal(figure.atRequest.consumed, false, "(a) declined at its figure: not consumed")
        assert.equal(figure.atRequest.phase, false, "(a) PREMISE: the request went without the row's policy")
        assert.ok(figure.h.logs.some((log) => log.message === "ICM row capture deferred behind its own application"))
        assert.match(String(figure.result), /^Queued prune/, "(a) the tool ran the deferred capture first and met the row's policy")
        assert.deepEqual(figure.policy, control.policy)
        assert.deepEqual(decided.atRequest, control.atRequest, "(b) declined at the render's read: the render read again and the row completed")
        assert.equal(decided.reconciles, control.reconciles, "(b) the row's policy was decided once")
        assert.deepEqual(decided.policy, control.policy)
        for (const arm of [control, figure, decided]) assert.equal(arm.h.core.drive.status().status, "active")
    } finally { await control.h.close(); await figure.h.close(); await decided.h.close() }
})

// F5: a capture run later observes the terminal response its row's context hook saw. This request's prepared hook
// makes its own row the latest prepared population; it must not become the deferred capture's terminal (v1 grades
// the terminal that preceded the row: V lib/hooks.ts:244-323, lib/messages/inject.ts:955-987 @7e205dda).
async function terminalRow(deferred: boolean) {
    const h = await entryFixture()
    h.window(20000)
    await h.prepare("msg_f5_entry")
    assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: capacity management")
    await h.stage("The primary evidence establishes the needed facts.", "msg0001", "_f5")
    await h.prepare("msg_f5_prior")
    await h.complete("msg_f5_prior", 10000, [{ type: "text", text: "done" }], { finish: "stop" })
    h.core.drive.reading({ assistantMessageID: "msg_f5_prior" as any, tokens: usage(10000) })
    const own = deferred ? ownApplication(h) : undefined
    const from = h.logs.length
    await h.prepare("msg_f5_next")
    if (own) {
        assert.ok(h.logs.slice(from).some((log) => log.message === "ICM row capture deferred behind its own running application"))
        h.append({ id: "msg_f5_next", type: "assistant", agent: "build", model: { providerID: "openai", id: "gpt-6.1-sol" },
            content: [{ type: "tool", id: "call_f5_prune", name: "prune", state: { status: "running", input: { ids: ["msg0001-body"] }, metadata: {} },
                time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
        own.app.finish()
        await h.runtime.driver.beforeTool(h.sid)
    }
    const state = h.state()
    return { h, observed: { terminal: state.lastObservedTerminalAssistantId, phase: state.contextAwareness.managementPhaseActive,
        staged: state.stagedOps.length } }
}

test("F5: a deferred row capture grades the terminal its row saw, as the undeferred capture does", { timeout: 60_000 }, async () => {
    const control = await terminalRow(false)
    const deferred = await terminalRow(true)
    try {
        assert.deepEqual(control.observed, { terminal: "msg_f5_prior", phase: false, staged: 0 },
            "CONTROL: the voluntary terminal closes the phase at Tier 2 and discards the unapplied queue, as v1")
        assert.deepEqual(deferred.observed, control.observed)
        assert.equal(deferred.h.core.drive.status().status, "active")
    } finally { await control.h.close(); await deferred.h.close() }
})

const lateRound = (h: A3Fixture, counts: { input: number; limit: number }) => h.core.drive.floor({ sessionID: h.sid,
    revision: h.core.drive.snapshot().revision, projected: 0, tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, mode: "late",
    target: 0, rejected: { message: "fixture provider rejection" }, counts: { ...counts, unit: "tokens" } } as any)

// F6 (re-check at 3904ecac): a late round's reprojection prices the rejected request on that attempt's own reading, model
// and capacity, which Core passes project (d9b96a85 acf/context/prepare.ts:114-122). A preRender skipped behind ICM's own
// application leaves the previous preparation (reading A, window 20000); this request carries reading B and window
// 30000. An equal presentation revision does not make the two requests' facts equal.
for (const arm of ["its preparation ran (CONTROL)", "its preparation and projection were declined behind it"] as const)
test(`F6: a late round reprojects on the rejected attempt's own facts when ${arm}`, { timeout: 60_000 }, async () => {
    const h = await entryFixture()
    try {
        h.window(20000)
        await h.prepare("msg_f6_a")
        await h.complete("msg_f6_a", 19000, [{ type: "text", text: "a" }])
        h.core.drive.reading({ assistantMessageID: "msg_f6_a" as any, tokens: usage(19000) })
        await h.prepare("msg_f6_b")
        await h.complete("msg_f6_b", 24000, [tool("call_f6_b", "new output ".repeat(6000), "read", { filePath: "f6.txt" })])
        h.core.drive.reading({ assistantMessageID: "msg_f6_b" as any, tokens: usage(24000) })
        h.window(30000)
        const own = arm === "its preparation ran (CONTROL)" ? undefined : ownApplication(h)
        const step = await h.prepare("msg_f6_c", 0, { finish: false })
        if (own) {
            // fix4: declined behind ICM's own application, project answers the whole request as sent, never 0.
            assert.ok(step.projection.figure > 0, "PREMISE: the projection was declined and answered whole")
            own.app.finish()
        }
        const late = await lateRound(h, { input: 35000, limit: 30000 })
        assert.equal(late.floor.accepted, "commit", JSON.stringify(late))
        const frame = h.services.accounting.getFrame(h.sid)
        assert.deepEqual({ reading: frame?.reading?.assistantMessageID, input: h.state().modelInputLimit }, { reading: "msg_f6_b", input: 30000 },
            "the rejected request was priced on its own reading and capacity")
        assert.equal(h.core.drive.status().status, "active")
    } finally { await h.close() }
})

// 3.1.0 review finding 6: with no mode set, `auto` chooses by the request's own window. A preRender skipped behind ICM's
// own application leaves the previous request's window (200,000, below modeAutoThreshold) bound; this request carries
// 400,000, so it must run optimize, as when its preparation ran. Model gpt-6.1-sol is outside the built-in compact choice.
for (const arm of ["its preparation ran (CONTROL)", "its preparation was declined behind it"] as const)
test(`3.1.0 F6b: an unset mode chooses by the request's own window across modeAutoThreshold when ${arm}`, { timeout: 60_000 }, async () => {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { delete (config.contextAwareness as { mode?: unknown }).mode } })
    try {
        h.contextWindow(200_000)
        await h.prepare("msg_f6b_a")
        await h.complete("msg_f6b_a", 19000, [{ type: "text", text: "a" }])
        assert.equal(h.state().resolvedMode, "cyclic", "PREMISE: below the threshold, auto runs cyclic")
        h.contextWindow(400_000)
        const own = arm === "its preparation ran (CONTROL)" ? undefined : ownApplication(h)
        await h.prepare("msg_f6b_b", 0, { finish: false })
        assert.equal(h.state().resolvedMode, "optimize", "the request's own 400,000 window chose the mode")
        own?.app.finish()
    } finally { await h.close() }
})

// Re-review of finding 6: a request whose own window is unknown (capacity 0) runs cyclic. It must not borrow the
// previous request's 400,000, which a declined preparation leaves bound.
for (const arm of ["its preparation ran (CONTROL)", "its preparation was declined behind it"] as const)
test(`3.1.0 F6c: an unset mode with the request's window unknown runs cyclic, not the previous window's choice, when ${arm}`, { timeout: 60_000 }, async () => {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { delete (config.contextAwareness as { mode?: unknown }).mode } })
    try {
        h.contextWindow(400_000)
        await h.prepare("msg_f6c_a")
        await h.complete("msg_f6c_a", 19000, [{ type: "text", text: "a" }])
        assert.equal(h.state().resolvedMode, "optimize", "PREMISE: a known 400,000 window runs optimize")
        h.contextWindow(0)
        const own = arm === "its preparation ran (CONTROL)" ? undefined : ownApplication(h)
        await h.prepare("msg_f6c_b", 0, { finish: false })
        assert.equal(h.state().resolvedMode, "cyclic", "an unknown window selects cyclic, not the earlier 400,000's optimize")
        own?.app.finish()
    } finally { await h.close() }
})

// Third and fourth reviews of finding 6: a warm request with no preRender of its own (Core can skip the owner's
// preparation, as while a handover is deferred) must not take its window from the session's latest facts, which belong
// to the earlier 400,000 request. Its own window is unknown to ICM, so it runs cyclic, prompt and phase policy alike:
// with an optimize checkpoint due, none fires and the accumulation counter is kept. With its preparation it runs cyclic
// by its own 200,000 window.
for (const arm of ["its preparation ran (CONTROL)", "it had no preparation of its own"] as const)
test(`3.1.0 F6d: an unset mode does not take an earlier request's window for a request without its own preparation, when ${arm}`, { timeout: 60_000 }, async () => {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { delete (config.contextAwareness as { mode?: unknown }).mode } })
    try {
        h.contextWindow(400_000)
        await h.prepare("msg_f6d_a")
        await h.complete("msg_f6d_a", 19000, [{ type: "text", text: "a" }])
        assert.equal(h.state().resolvedMode, "optimize", "PREMISE: a known 400,000 window runs optimize")
        assert.notEqual(h.state().assessmentCheckpointActive, true, "PREMISE: no checkpoint open yet")
        // An optimize checkpoint is due: the counter stands past optimize's interval.
        const due = 10 * 200_000
        h.state().accumulationCounter = due
        h.contextWindow(200_000)
        const prepared = arm === "its preparation ran (CONTROL)"
        const step = await h.prepare("msg_f6d_b", 0, prepared ? { finish: false } : { skipPreRender: true })
        assert.equal(h.state().resolvedMode, "cyclic",
            prepared ? "its own 200,000 window chose cyclic" : "no window of its own: cyclic, not the earlier 400,000's optimize")
        // This fixture delivers notices in the request's tail (carrier "allow"); the system text is checked too.
        const sent = JSON.stringify({ system: step.event.system, tail: step.event.tail ?? [] })
        assert.doesNotMatch(sent, /ASSESSMENT CHECKPOINT/, "no checkpoint notice in the request")
        assert.notEqual(h.state().assessmentCheckpointActive, true, "no optimize checkpoint fires")
        assert.ok(h.state().accumulationCounter >= due, `the accumulation counter is kept (${h.state().accumulationCounter})`)
    } finally { await h.close() }
})

// F8 (re-check): the late reprojection shares the floor's Core budget (100 ms, d9b96a85 plugin/src/effect/acf-context.ts
// HOOK_BUDGETS; at that pin an async floor timeout marked the owner failing, acf/context/invoke.ts:53-60; from C0
// 0c14d3e5d4, CP-ocp-097 F1, it only warns and leaves the count and status unchanged, so `active` below holds either way). Past
// ICM_FLOOR_REPROJECTION_MS the floor answers nothing, and the continuation, released later, installs no request for a
// floor that already answered. Core's fake runs that budget here. The paired control is F1's declined-projection arm:
// the same late round, reprojected within its share, withholds.
test("F8: a late reprojection held past its share answers within the floor's budget, and its continuation installs nothing", { timeout: 60_000 }, async () => {
    const { h } = await nativeTerminalFloorScene({ initialTotal: 18200, stage: "none", terminal: { total: 16000, reasoning: 3000 },
        withholding: true, captureWaitMs: 40, budgets: { floor: 100 }, floorReprojectionMs: ICM_FLOOR_REPROJECTION_MS })
    const domain = h.core.domain as { bodies: typeof h.core.domain.bodies }, bodies = domain.bodies
    try {
        await h.complete("msg_voluntary_floor", undefined, [tool("call_f8_read", "new recoverable output ".repeat(3000), "read",
            { filePath: "f8.txt" })])
        let own: ReturnType<typeof ownApplication> | undefined
        await h.prepare("msg_f8_next", 0, { finish: false, mutate: () => { own = ownApplication(h) } })
        own!.app.finish()
        // The reprojection's preparation reads its reading's own row; that read is held until the floor has answered.
        let release!: () => void, held = false
        const gate = new Promise<void>((done) => { release = done })
        domain.bodies = async (...args: Parameters<typeof bodies>) => {
            if (held || !new Error().stack?.includes("at prepare ")) return bodies(...args)
            held = true
            await gate
            return bodies(...args)
        }
        const from = h.logs.length, started = performance.now()
        const late = await lateRound(h, { input: 25000, limit: 20000 })
        const elapsed = performance.now() - started
        assert.ok(held, "PREMISE: the reprojection's read was held")
        assert.equal(h.core.drive.status().status, "active", `the floor answered inside Core's budget (${Math.round(elapsed)} ms)`)
        assert.equal(late.floor.accepted, "none", JSON.stringify(late))
        assert.ok(h.logs.slice(from).some((log) => log.message === "ICM late floor's reprojection ran past its share of the floor budget"))
        release()
        for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done))
        assert.equal(h.services.accounting.request(h.entry())?.view, undefined, "the late continuation installed no request")
    } finally { domain.bodies = bodies; await h.close() }
})

// F8's fence, without a clock: a projection that finishes after its floor answered (`alive` turned false while it ran)
// leaves that floor no request. In this scene the projection makes no Core read once its preparation refreshed the facts,
// so no timer can land inside it; production projections that read can. CONTROL: alive throughout, the request stays.
for (const arm of ["alive throughout (CONTROL)", "its floor answered while it projected"] as const)
test(`F8 fence: a reprojection whose floor ${arm === "alive throughout (CONTROL)" ? "stays alive" : "answered while it projected"} ${arm === "alive throughout (CONTROL)" ? "keeps" : "leaves no"} request`, { timeout: 60_000 }, async () => {
    const { h } = await nativeTerminalFloorScene({ initialTotal: 18200, stage: "none", terminal: { total: 16000, reasoning: 3000 },
        withholding: true, captureWaitMs: 40 })
    try {
        let own: ReturnType<typeof ownApplication> | undefined
        await h.prepare("msg_f8_fence", 0, { finish: false, mutate: () => { own = ownApplication(h) } })
        own!.app.finish()
        assert.equal(h.services.accounting.request(h.entry())?.view, undefined, "PREMISE: the projection was declined")
        let checks = 0
        await h.services.accounting.reproject(h.entry(), () => arm === "alive throughout (CONTROL)" || ++checks === 1)
        const installed = h.services.accounting.request(h.entry())?.view !== undefined
        assert.equal(installed, arm === "alive throughout (CONTROL)")
        if (arm !== "alive throughout (CONTROL)") assert.equal(checks, 2, "PREMISE: checked before and after its projection")
    } finally { await h.close() }
})

// F9 (re-check): a capture deferred twice, the second time behind an application begun at its own retry and finished at
// once, is still completed for the same management tool (ruling 3: the tool meets its row's policy).
async function deferredAgain(extra: number, fabricated = false) {
    const h = await entryFixture()
    h.window(20000)
    const own = ownApplication(h)
    const from = h.logs.length
    await h.prepare("msg_f9_entry")
    assert.ok(h.logs.slice(from).some((log) => log.message === "ICM row capture deferred behind its own running application"),
        "PREMISE: the row's capture was deferred")
    own.app.finish()
    // Each of the first `extra` capture retries meets an application begun at its reconcile and finished at once;
    // `fabricated`: every retry is declined with no application at all.
    const reconcile = h.services.reconcile
    let seen = 0
    h.services.reconcile = async (...args) => {
        if (fabricated) throw new IcmV2CaptureDeferred("fixture: a decline no application caused")
        if (++seen <= extra) {
            const again = beginIcmApplication(h.context, h.sid, h.entry())
            queueMicrotask(() => again.finish())
        }
        return reconcile(...args)
    }
    const args = { ids: ["msg0001-body"] }
    await h.complete("msg_f9_entry", undefined, [tool("call_f9_prune", "staging", "prune", args)])
    await h.runtime.driver.beforeTool(h.sid)
    const { createPruneTool } = await import("../lib/tools/prune")
    const result = await createPruneTool(h.toolContext).execute(args, h.invocation("msg_f9_entry", "call_f9_prune"))
        .then((value) => value, (error: Error) => error.message)
    const deferrals = h.logs.slice(from).filter((log) => log.message === "ICM row capture deferred behind its own application").length
    const stopped = h.logs.slice(from).some((log) => log.message === "ICM row capture deferred again with no own application begun; the tool proceeds")
    return { h, result, deferrals, stopped }
}

test("F9: a capture deferred again at its retry is completed before the management tool runs", { timeout: 60_000 }, async () => {
    const control = await deferredAgain(0), twice = await deferredAgain(1)
    try {
        assert.match(String(control.result), /^Queued prune/, "CONTROL: one deferral, completed by the tool")
        assert.equal(twice.deferrals, 1, "PREMISE: the retry was declined behind the second application")
        assert.match(String(twice.result), /^Queued prune/)
        for (const arm of [control, twice]) assert.equal(arm.h.core.drive.status().status, "active")
    } finally { await control.h.close(); await twice.h.close() }
})

// F11 (second re-check at 602e252a): an application that begins and finishes within one retry is progress, however
// many there are; only a retry declined with no application begun stops (it is not an application's decline), so the
// tool neither spins nor refuses a policy its own short applications only delayed.
for (const extra of [2, 3])
test(`F11: a capture declined at ${extra} successive retries by short applications is completed before the tool`, { timeout: 60_000 }, async () => {
    const arm = await deferredAgain(extra)
    try {
        assert.equal(arm.deferrals, extra, "PREMISE: each retry was declined behind its own short application")
        assert.equal(arm.stopped, false)
        assert.match(String(arm.result), /^Queued prune/)
        assert.equal(arm.h.core.drive.status().status, "active")
    } finally { await arm.h.close() }
})

test("F11 CONTROL: a retry declined with no application begun stops after one pass", { timeout: 60_000 }, async () => {
    const arm = await deferredAgain(0, true)
    try {
        assert.equal(arm.stopped, true, "the tool proceeds rather than replay a decline no application caused")
        assert.equal(arm.deferrals, 1)
        assert.match(String(arm.result), /respect phase boundaries/, "it meets no row policy, as without its capture")
    } finally { await arm.h.close() }
})

// F10 (re-check): a deferred capture retried after the row's observation reuses it. v1 defers a checkpoint at a turn
// boundary (V lib/messages/sync.ts:499-520 @7e205dda, `!isNewTurn`); observing the row again would find its new user turn
// already recorded and fire the checkpoint this row defers. Growth 10000 -> 15000 passes the 3000 accumulation interval.
async function newTurnRow(deferred: boolean) {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 10000, captureWaitMs: 40 })
    h.window(100000)
    await h.prepare("msg_f10_warm")
    assert.equal(h.state().assessmentCheckpointActive, false, "PREMISE: no checkpoint at the warm row")
    await h.complete("msg_f10_warm", 15000, [{ type: "text", text: "warm" }], { finish: "stop" })
    h.core.drive.reading({ assistantMessageID: "msg_f10_warm" as any, tokens: usage(15000) })
    h.append({ id: "msg_f10_user", type: "user", text: "A new question" })
    let own: ReturnType<typeof ownApplication> | undefined
    if (deferred) {
        // At the services' reconcile, which the assembly calls after the row's observation.
        const reconcile = h.services.reconcile
        h.services.reconcile = async (...args) => { h.services.reconcile = reconcile; own = ownApplication(h); return reconcile(...args) }
    }
    const from = h.logs.length
    await h.prepare("msg_f10_next")
    if (deferred) {
        assert.ok(h.logs.slice(from).some((log) => log.message === "ICM row capture deferred behind its own application"),
            "PREMISE: the capture was declined after its observation and deferred")
        own!.app.finish()
        await h.runtime.driver.beforeTool(h.sid)
    }
    const state = h.state()
    return { h, observed: { newTurn: state.isNewTurnThisStep, checkpoint: state.assessmentCheckpointActive, epoch: state.checkpointEpoch } }
}

test("F10: a capture deferred after the row's observation keeps its new-turn signal", { timeout: 60_000 }, async () => {
    const control = await newTurnRow(false), deferred = await newTurnRow(true)
    try {
        assert.deepEqual(control.observed, { newTurn: true, checkpoint: false, epoch: 0 },
            "CONTROL: the new user turn defers the checkpoint, as v1")
        assert.deepEqual(deferred.observed, control.observed)
        for (const arm of [control, deferred]) assert.equal(arm.h.core.drive.status().status, "active")
    } finally { await control.h.close(); await deferred.h.close() }
})