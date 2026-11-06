/** Fresh review F1, F2, F4, F5 (Associate-GPT ses_e4e9ac1eaffe7rgUZaLKz2DYVv, at b38778f5). ICM's own application can
 * begin across any await of a hook or a row capture, not only before it (rulings 3-4). Each case runs the actual
 * assembly, services and kernel on Core's fake, with a control that differs only in that interleaving. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { beginIcmApplication } from "../lib/host/v2/state-commit"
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
// round after an unknown projection, passing the provider's counts (d0532f32 acf/context/prepare.ts:59-88), and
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
            assert.deepEqual({ figure: step.projection.figure, overTrigger: step.projection.overTrigger }, { figure: 0, overTrigger: false },
                "PREMISE: the projection was declined, neutrally")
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

/** A3 capacity entry at the row (18200 of 20000, management at 90%), as the own-application-wait tests. */
const entryFixture = () => createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
    model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
    change(config) {
        config.contextAwareness.thresholds.managementPhase = 90
        config.contextAwareness.overflowProtection.safetyMargin = 2000
        config.contextAwareness.overflowProtection.operationalRoom = 1000
    } })

// F2: Core marks an owner that throws failing (d0532f32 acf/context/invoke.ts:22-33). A hook's readiness is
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
