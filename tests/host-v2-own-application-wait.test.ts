/** Rulings 3-4 (epochq): ICM's own application is transient, never a failed owner. A hook arriving while one
 * still runs (left by a late hook Core stopped waiting for) waits within its share of Core's budget, then does
 * its normal work; past the bound it answers neutrally. A suspended one admits readers (D3); a management tool
 * waits without bound and first runs a capture its row deferred (v1's tool-after-lane, tool-after-transform). */
import assert from "node:assert/strict"
import { test } from "node:test"
import { beginIcmApplication } from "../lib/host/v2/state-commit"
import { COMMIT_DEGRADED_USER_WARNING } from "../lib/state/bind"
import { createPruneTool } from "../lib/tools/prune"
import { createExecuteTool } from "../lib/tools/execute"
import { createA3Fixture, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { handleEnumerate, NO_OBSERVATION_GUIDANCE } from "../lib/commands/enumerate"
import { nativeTerminalFloorScene } from "./native-autonomous-phase-fixture"

/** An own application whose stop the test controls. `waited` settles when the `nth` hook starts waiting behind
 * it, so stopping it then is inside that hook's bound: no wall clock decides the outcome. */
function ownApplication(h: A3Fixture, nth = 1) {
    const app = beginIcmApplication(h.context, h.sid, h.entry())
    let entered!: () => void, reads = 0
    const waited = new Promise<void>((done) => { entered = done })
    const stopped = Object.getOwnPropertyDescriptor(app, "stopped")!.get!
    Object.defineProperty(app, "stopped", { get() { if (++reads === nth) entered(); return stopped.call(app) } })
    return { app, waited }
}
/** Core accepted a withholding in this floor outcome's own commit. */
const withheldBy = async (h: A3Fixture, outcome: { results: readonly any[] }) => {
    const revisions = new Set(outcome.results.flatMap((result) => result.ok ? [result.revision] : []))
    const view = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
    return view.records.some((record: any) => record.meta?.kind === "withholding" && revisions.has(record.createdSeq))
}
/** Run a hook behind an own application that stops once the hook waits for it. A hook that does not wait
 * meets the running application and must answer neutrally, which the callers' assertions then refuse. */
const behind = async <T>(h: A3Fixture, run: () => Promise<T>) => {
    const own = ownApplication(h)
    const pending = run()
    await Promise.race([own.waited, pending.then(() => {}, () => {})])
    own.app.finish()
    return pending
}
const deferredLogs = (h: A3Fixture, from: number) => h.logs.slice(from).filter((log) =>
    /behind its own (running )?application/.test(log.message))
const projectInput = (h: A3Fixture, step: Awaited<ReturnType<A3Fixture["prepare"]>>) => ({ ...step.f,
    revision: h.core.drive.snapshot().revision, assistantMessageID: step.preparedInput.assistantMessageID, attempt: 0,
    request: step.request, sources: step.sources })
const scene = (toast?: (body: any) => Promise<void>) => nativeTerminalFloorScene({ initialTotal: 18200, stage: "none",
    terminal: { total: 16000, reasoning: 3000 }, withholding: true, toast, captureWaitMs: 40 })

test("own application settling inside the bound: project, floor, preRender, capture, prepared and lifecycle do their normal work; the floor withholds on the same request", { timeout: 60_000 }, async () => {
    const { h, before } = await scene()
    try {
        const from = h.logs.length
        const projected = await behind(h, () => h.core.drive.project(projectInput(h, before)))
        assert.equal(projected?.figure, before.projection.figure, "project computed this request's figure")
        assert.equal(projected?.overTrigger, true)
        const outcome = await behind(h, () => h.floor(before))
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
        assert.ok(await withheldBy(h, outcome), "the floor withheld on the same request")
        await h.prepare("msg_voluntary_floor", 0, { promote: false }) // Core's re-render after acceptance

        const facts = { ...before.f, revision: h.core.drive.snapshot().revision, reading: await h.reading() }
        await behind(h, () => h.core.drive.preRender(facts))
        // The capture: an application that begins after this row's preRender, before its context hook.
        const preRender = h.core.drive.preRender
        let own: ReturnType<typeof ownApplication> | undefined
        h.core.drive.preRender = async (f: any) => { const done = await preRender(f); own = ownApplication(h); return done }
        const reconciled = h.calls.reconcile
        const step = h.prepare("msg_wait_capture", 0, { finish: false })
        try {
            while (!own) await new Promise((done) => setImmediate(done))
            await own.waited
            own.app.finish()
        } finally { h.core.drive.preRender = preRender }
        const captured = await step
        assert.equal(h.calls.reconcile, reconciled + 1, "the row's capture ran in its own context hook")
        await behind(h, () => h.core.drive.prepared(captured.preparedInput))
        h.entry().reconcilePending = true
        await behind(h, () => h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid } as any))
        assert.equal(h.entry().reconcilePending, false, "the reaction ran once the application stopped")
        assert.deepEqual(deferredLogs(h, from), [], "no hook was deferred")
        assert.equal(h.core.drive.status().status, "active")
    } finally { await h.close() }
})

test("own application still running at the bound: neutral answers, never a failing owner; drains still owed; the late round withholds once it stops", { timeout: 60_000 }, async () => {
    const toasts: string[] = []
    const { h, before } = await scene(async (body) => { toasts.push(body.message) })
    try {
        const from = h.logs.length
        const own = ownApplication(h)
        // The prepare-mode floor waits half its budget, then proposes nothing.
        const outcome = await h.floor(before)
        assert.equal(outcome.floor.accepted, "none")
        assert.equal(h.core.drive.status().status, "active", "the floor's decline is not a failed owner")
        // prepared: floor observation and PATH A wait for the next preparation; F-6 still drains now.
        h.state().pendingDegradeWarnings = 2
        await h.core.drive.prepared({ ...before.preparedInput, floor: outcome.floor })
        assert.equal(h.state().pendingDegradeWarnings, 0, "the owed drain ran")
        assert.deepEqual(toasts.filter((text) => text === COMMIT_DEGRADED_USER_WARNING).length, 1)
        assert.ok(h.logs.some((log) => log.message === "ICM prepared deferred behind its own application"))
        assert.equal(h.core.drive.status().status, "active")
        // The provider rejects the request; the application has stopped by the late round, which withholds.
        own.app.finish()
        const late = await h.floor(before, "late")
        assert.equal(late.floor.accepted, "commit", JSON.stringify(late))
        assert.ok(await withheldBy(h, late), "the late round withheld")

        // The next request, with another application running throughout.
        const next = ownApplication(h)
        try {
            const facts = { ...before.f, revision: h.core.drive.snapshot().revision, reading: await h.reading() }
            await h.core.drive.preRender(facts)
            assert.ok(h.logs.some((log) => log.message === "ICM preparation skipped behind its own running application"))
            const projected = await h.core.drive.project({ ...facts, assistantMessageID: "msg_wait_next" as any, attempt: 0,
                request: before.request, sources: before.sources })
            // fix4: declined behind ICM's own application, project answers the whole request as sent, never 0.
            assert.ok(projected && projected.figure > 0, "project answers the whole request, never 0 with a known window")
            assert.equal(h.services.accounting.getFrame(h.sid), undefined, "and leaves no older frame for this request's floor")
            await h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid } as any)
            assert.equal(h.entry().reconcilePending, true, "D4: the declined reaction is owed")
            assert.equal(h.core.drive.status().status, "active", "no hook failed the owner, so Core shows no inactive notice")
        } finally { next.app.finish() }
        await h.prepare("msg_wait_after")
        assert.equal(h.entry().reconcilePending, false, "the owed reaction ran at the next preparation")
        assert.ok(deferredLogs(h, from).length >= 4, "each neutral answer is logged for the operator")
    } finally { await h.close() }
})

/** Capacity entry at the row (18200 of a 20000 window, management at 90%), as nativeAutonomousPhase. The own
 * application runs from before the row: its preRender skips. It stops while the capture waits ("capture"), or
 * only once a management tool waits ("tool"), the capture having been deferred. */
async function entryRow(mode: "none" | "capture" | "tool" | "late", viaBeforeTool = true) {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 2000
            config.contextAwareness.overflowProtection.operationalRoom = 1000
        } })
    h.window(20000)
    let own = mode === "none" || mode === "late" ? undefined : ownApplication(h, mode === "capture" ? 2 : 3)
    if (mode === "late") {
        // It begins inside the preparation, after the wait: an inner gate declines the rest of it.
        const accounting = h.services.accounting as { preRender?: (facts: any) => Promise<void> }
        const original = accounting.preRender!
        accounting.preRender = async (facts: any) => {
            accounting.preRender = original
            own = ownApplication(h)
            return original(facts)
        }
    }
    const from = h.logs.length
    const preparing = h.prepare("msg_wait_entry")
    if (mode === "capture" || mode === "late") {
        while (!own) await new Promise((done) => setImmediate(done))
        await own.waited
        own.app.finish()
    }
    await preparing
    const deferred = h.logs.slice(from).some((log) => log.message === "ICM row capture deferred behind its own running application")
    const phaseAtRequest = h.state().contextAwareness.managementPhaseActive
    const args = { ids: ["msg0001-body"] }
    await h.complete("msg_wait_entry", undefined, [tool("call_wait_prune", "staging", "prune", args)])
    const call = (async () => {
        if (viaBeforeTool) await h.runtime.driver.beforeTool(h.sid)
        return createPruneTool(h.toolContext).execute(args, h.invocation("msg_wait_entry", "call_wait_prune"))
    })()
    if (own && mode === "tool") {
        // Its waiters: the skipped preRender, the deferred capture, then the tool.
        if (viaBeforeTool) await own.waited
        else await call.catch(() => {})
        own.app.finish()
    }
    const result = await call.then((value) => value, (error: Error) => error)
    const state = h.state()
    return { h, deferred, phaseAtRequest, result,
        policy: { phase: state.contextAwareness.managementPhaseActive, reason: state.phaseReason, staged: state.stagedOps.length } }
}

test("a management tool during a running own application waits, runs its row's deferred capture, and succeeds where the undeferred row does", { timeout: 60_000 }, async () => {
    const control = await entryRow("none")
    const waited = await entryRow("capture")
    const late = await entryRow("late")
    const deferred = await entryRow("tool")
    try {
        assert.equal(late.deferred, false)
        assert.equal(late.phaseAtRequest, true, "a preparation declined from inside reran at the capture, once the application stopped")
        assert.deepEqual(late.policy, control.policy)
        assert.equal(waited.deferred, false, "the capture waited the application out")
        assert.equal(waited.phaseAtRequest, true, "it decided on this request's own preparation, run once the application stopped")
        assert.match(String(waited.result), /^Queued prune/)
        assert.deepEqual(waited.policy, control.policy)
        assert.equal(control.deferred, false)
        assert.equal(control.phaseAtRequest, true, "CONTROL: the row's own capture enters capacity management")
        assert.match(String(control.result), /^Queued prune/)
        assert.equal(deferred.deferred, true, "the capture waited out its bound and was deferred")
        assert.equal(deferred.phaseAtRequest, false, "the request went without the row's policy")
        assert.match(String(deferred.result), /^Queued prune/, "the tool met the row's policy")
        assert.deepEqual(deferred.policy, control.policy, "the deferred capture made the undeferred row's decision")
        assert.ok(deferred.h.writes.some((write) => write.key === "prep:msg_wait_entry"), "its notice took the stored carrier")
        assert.equal(deferred.h.core.drive.status().status, "active")
    } finally { await control.h.close(); await waited.h.close(); await late.h.close(); await deferred.h.close() }
})

test("CP-ctx-087 T-3d: while a row's capture is deferred, enumerate gives C3's text; a management tool's beforeTool records the view, and an icm-cmd command does not", { timeout: 60_000 }, async () => {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 2000
            config.contextAwareness.overflowProtection.operationalRoom = 1000
        } })
    try {
        h.window(20000)
        const browse = () => handleEnumerate({ state: h.state(), config: h.config, logger: h.toolContext.logger, args: ["tools"] })
        // CONTROL row: its own capture enters capacity management and records the view.
        await h.prepare("msg_t3d_open")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: the phase is open before the deferred row")
        assert.doesNotMatch(browse().message, /enumerate unavailable/, "CONTROL: a captured row leaves a recorded view")
        await h.complete("msg_t3d_open")
        // The next row prepares behind ICM's own running application, so its capture defers past its bound.
        const own = ownApplication(h, 3)
        const from = h.logs.length
        await h.prepare("msg_t3d_row")
        assert.ok(h.logs.slice(from).some((log) => log.message === "ICM row capture deferred behind its own running application"),
            "PREMISE: the row's capture was deferred")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: the phase is still open")
        // Arm 1: enumerate alone (an icm-cmd command runs no beforeTool) finds nothing recorded for this row.
        const first = browse()
        assert.equal(first.success, true)
        assert.equal(first.message, `enumerate unavailable (no observation captured yet): ${NO_OBSERVATION_GUIDANCE}`)
        assert.equal(browse().message, first.message, "a second command in the same batch meets the same text")
        // Arm 2: a management tool's beforeTool runs the deferred capture; enumerate then reads the recorded view.
        const tooling = h.runtime.driver.beforeTool(h.sid)
        await own.waited
        own.app.finish()
        await tooling
        assert.equal(h.state().observationSpine?.kind, "available", "the deferred capture recorded the view")
        assert.doesNotMatch(browse().message, /enumerate unavailable/)
    } finally { await h.close() }
})

test("CONTROL: a management tool that does not wait first meets the deferred row's absent policy", { timeout: 60_000 }, async () => {
    const { h, deferred, result } = await entryRow("tool", false)
    try {
        assert.equal(deferred, true)
        assert.match(String(result), /respect phase boundaries/)
    } finally { await h.close() }
})

test("a suspended own application (D3): the row capture and staging proceed, execute is refused and retains; Core's lifecycle does not fail the owner", { timeout: 60_000 }, async () => {
    const { h } = await entryRow("none")
    try {
        // A failed write awaiting settle, after this row's preRender (settle would otherwise resume it).
        const preRender = h.core.drive.preRender
        let application: ReturnType<typeof beginIcmApplication> | undefined
        h.core.drive.preRender = async (f: any) => { const done = await preRender(f)
            application = beginIcmApplication(h.context, h.sid, h.entry()); application.suspend(); return done }
        const reconciled = h.calls.reconcile, from = h.logs.length
        try { await h.prepare("msg_susp_stage") } finally { h.core.drive.preRender = preRender }
        assert.equal(h.calls.reconcile, reconciled + 1, "the capture read past the suspended application")
        assert.ok(!h.logs.slice(from).some((log) => log.message === "ICM row capture failed; row consumed"))
        const args = { ids: ["msg0001-body"] }
        await h.complete("msg_susp_stage", undefined, [tool("call_susp_prune", "staging", "prune", args)])
        await h.runtime.driver.beforeTool(h.sid)
        assert.match(await createPruneTool(h.toolContext).execute(args, h.invocation("msg_susp_stage", "call_susp_prune")),
            /Queued prune/, "staging proceeds past a suspended application")
        const queued = h.state().stagedOps.length
        h.append({ id: "msg_susp_execute", type: "assistant", agent: "build", model: { providerID: "openai", id: "gpt-6.1-sol" },
            content: [{ type: "tool", id: "call_susp_execute", name: "execute-management",
                state: { status: "running", input: {}, metadata: {} }, time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
        const executed = await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_susp_execute", "call_susp_execute"))
            .then((value) => value, (error: Error) => error)
        assert.equal(h.state().stagedOps.length, queued, `execute is refused and retains the queue: ${executed}`)
        assert.ok(!h.logs.slice(from).some((log) => log.message === "Queue executed"))
        h.entry().reconcilePending = false
        await h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid } as any)
        assert.equal(h.entry().reconcilePending, true, "D4: declined for readiness and owed")
        assert.equal(h.core.drive.status().status, "active", "Core never saw a failed owner")
        await h.prepare("msg_susp_settle") // settle resumes and finishes the write, then retries the reaction
        assert.equal(h.entry().reconcilePending, false)
        assert.ok(application)
    } finally { await h.close() }
})
