/** R47/CP073: actual queue/floor/proof, then a genuine later bound usage.
 * Counter and scheduling inputs are C0 fixtures, not provider/Native acceptance. */
import assert from "node:assert/strict"
import type { Message } from "@opencode/ai/effect"
import { createA3Fixture, tool, phaseTrace, usage } from "./host-v2-a3-phaseb-fixture"
import { createPruneTool } from "../lib/tools/prune"
import type { SessionState } from "../lib/state/types"

export async function nativeAutonomousPhase() {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 2000
            config.contextAwareness.overflowProtection.operationalRoom = 1000
        } })
    try {
        h.window(20000)
        await h.prepare("msg_autonomous_warm")
        const state = h.state()
        assert.equal(state.phaseReason, "capacity-threshold", "actual accounting entered capacity")
        const args = { ids: ["msg0001-body"] }
        await h.prepare("msg_autonomous_prune")
        await h.complete("msg_autonomous_prune", undefined, [tool("call_autonomous_prune", "staging", "prune", args)])
        assert.match(await createPruneTool(h.toolContext).execute(args,
            h.invocation("msg_autonomous_prune", "call_autonomous_prune")), /^Queued prune/)
        const before = await h.prepare("msg_autonomous_floor", 0, { finish: false })
        assert.equal(before.projection.overTrigger, true)
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_autonomous_floor", 0, { promote: false })
        assert.equal(state.stagedOps.length, 0, "actual acceptance/proof consumed the operation")
        assert.equal(state.outputAuthority.outputs.revisions.call_body.revisions.at(-1)!.representation.kind, "prune")
        assert.ok(state.stats.totalManageTokens > 0, "real relief, not a guessed 120K fixture delta")
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.cooldownPending, false)
        await h.complete("msg_autonomous_floor", 10000, [{ type: "text", text: "more work remains" }], { finish: "tool-calls" })
        await h.prepare("msg_autonomous_later")
        assert.equal(state.contextAwareness.lastTokenCount, 10000, "the actual later bound usage reconciled")
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.contextAwareness.managementPhaseActive, true, "autonomous apply never armed explicit completion")
        assert.equal(state.lastExitTier, null)
        assert.equal(state.cooldownPending, false)
        assert.equal(state.contextAwareness.managementCycleCount, 0, "credit awaits a qualified close")
    } finally { await h.close() }
}

/** One real producer for the terminal/floor witnesses; no count or terminal flag overrides.
 * Callers own close(). C0 scheduling/budgets remain component-only, not runner/perf evidence. */
export async function nativeTerminalFloorScene(options: {
    initialTotal: number
    terminal: { total: number; reasoning: number; finish?: "stop" | "unknown" }
    carrier?: "allow" | "refuse"
    stage?: "valid" | "failed" | "none"
    withholding?: boolean
    safetyMargin?: number
    stagingTotal?: number
    recoverySpare?: boolean
    critical?: number
    floorFault?: "both" | "commit"
    toast?: NonNullable<Parameters<typeof createA3Fixture>[0]>["toast"]
    finalContribution?: (request: { messages: Message[] }, state: SessionState) => void
    /** N-2: mode, capacity thresholds and a fixture input applied just before the floor row. */
    mode?: "optimize" | "compact"; managementPhase?: number; compactThreshold?: unknown
    beforeFloor?: (state: SessionState, h: Awaited<ReturnType<typeof createA3Fixture>>) => void
    captureWaitMs?: number
    budgets?: NonNullable<Parameters<typeof createA3Fixture>[0]>["budgets"]
    floorReprojectionMs?: number
}) {
    const { initialTotal, terminal } = options
    const h = await createA3Fixture({ carrier: options.carrier ?? "allow", initialTotal, floorFault: options.floorFault, toast: options.toast,
        mode: options.mode, captureWaitMs: options.captureWaitMs, budgets: options.budgets, floorReprojectionMs: options.floorReprojectionMs,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = options.managementPhase ?? 90
            if (options.compactThreshold !== undefined) (config.contextAwareness as any).compactThreshold = options.compactThreshold
            config.contextAwareness.thresholds.critical = options.critical ?? 0
            config.contextAwareness.overflowProtection.safetyMargin = options.safetyMargin ?? 2000
            config.contextAwareness.overflowProtection.operationalRoom = 1000
            // Match the original queue-only witness: A3's independent spare cannot silently
            // turn its insufficient-queue branch into sufficient withholding recovery.
            config.contextAwareness.overflowProtection.excludedTools = options.withholding ? [] : ["read"]
        } })
    try {
        h.window(20000)
        await h.prepare("msg_voluntary_warm")
        const state = h.state()
        assert.equal(state.phaseReason, "capacity-threshold")
        if (options.stage !== "none") {
            const args = { ids: [options.stage === "failed" ? "msg9999-absent" : "msg0001-body"] }
            await h.prepare("msg_voluntary_prune")
            await h.complete("msg_voluntary_prune", options.stagingTotal, [tool("call_voluntary_prune", "queued", "prune", args)])
            const invoke = () => createPruneTool(h.toolContext).execute(args,
                h.invocation("msg_voluntary_prune", "call_voluntary_prune"))
            if (options.stage === "failed") {
                await assert.rejects(invoke)
                assert.equal(state.turnHasUnresolvedManagementRetry, true, "real failed management action supplies R")
            } else assert.match(await invoke(), /^Queued prune/)
        }
        if (options.recoverySpare) await h.complete("msg_voluntary_spare", undefined,
            [tool("call_recovery_spare", "late recoverable spare ".repeat(500), "bash")])
        await h.prepare("msg_voluntary_terminal")
        await h.complete("msg_voluntary_terminal", undefined, [{ type: "text", text: "work complete" }],
            { finish: terminal.finish ?? "stop", tokens: usage(terminal.total, terminal.reasoning) })
        options.beforeFloor?.(state, h)
        const before = await h.prepare("msg_voluntary_floor", 0, { finish: false,
            mutate: options.finalContribution ? (request) => options.finalContribution!(request, state) : undefined })
        const observed = h.logs.findLast((line) => line.message === "Terminal assistant observed" &&
            line.data?.assistantId === "msg_voluntary_terminal")
        assert.ok(observed)
        assert.equal(observed.data.grade, terminal.finish === "unknown" ? "I" : "V",
            "the grade comes from the actual stored response, not a fixture flag")
        assert.equal(observed.data.phaseActive, true)
        assert.equal(observed.data.queuePresent, options.stage === undefined || options.stage === "valid")
        return { h, state, before }
    } catch (error) { await h.close(); throw error }
}

/** An actual terminal V, staged tool and accepted floor, not the retired transform's
 * guessed 120K delta. The second usage is bound by the real prepared/reading path. */
export async function nativeVoluntaryFloor(initialTotal: number, laterTotal?: number,
    terminal: { total: number; reasoning: number } = { total: initialTotal, reasoning: 0 }) {
    const { h, state, before } = await nativeTerminalFloorScene({ initialTotal, terminal })
    try {
        assert.equal(state.stagedOps.length, 1)
        assert.equal(before.projection.overTrigger, true)
        const clock = h.calls.reconcile
        const outcome = await h.floor(before)
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
        const after = await h.prepare("msg_voluntary_floor", 0, { promote: false })
        assert.equal(h.calls.reconcile, clock, "same-row floor refresh spends no second policy clock")
        const receipt = h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!
        assert.equal(receipt.tier0Applied, true)
        assert.ok(receipt.recordIDs.length > 0, "the actual own-ID/author/whole-delta proof admitted this receipt")
        assert.equal(state.stagedOps.length, 0, "own-ID/author/delta receipt adoption settled the real queue")
        assert.equal(state.outputAuthority.outputs.revisions.call_body.revisions.at(-1)!.representation.kind, "prune")
        assert.ok(state.stats.totalManageTokens > 0)
        assert.equal(state.lastManagementSucceeded, false, "autonomous application never grants agent success")
        const atFloor = { ...phaseTrace(state), capacityEvidence: state.capacityManagementOccurred,
            resetNoticeShown: state.resetNoticeShown, cooldown: state.cooldownPending,
            D: state.contextAwareness.lastTokenCount, capacity: state.contextAwareness.usableCapacity,
            relief: state.stats.totalManageTokens, Pbefore: before.projection.figure, Pafter: after.projection.figure,
            voluntary: state.turnBoundaryVoluntary, threshold: state.enrolledContextAwareness?.thresholds,
            N: state.nextRequestEstimate?.count, receipt: { revision: receipt.revision, recordIDs: receipt.recordIDs },
            preFloorDisposition: h.logs.findLast((line) => line.message === "Post-overflow disposition kept management phase open — PATH A")?.data }
        if (laterTotal !== undefined) {
            await h.complete("msg_voluntary_floor", laterTotal, [{ type: "text", text: "more work remains" }])
            await h.prepare("msg_voluntary_reentry")
            assert.equal(state.contextAwareness.lastTokenCount, laterTotal, "later Core-bound usage is the actual ordinary basis")
        }
        return { state, atFloor, text: [...before.tail, ...after.tail].join("\n"),
            after: { ...phaseTrace(state), capacityEvidence: state.capacityManagementOccurred,
                resetNoticeShown: state.resetNoticeShown, anchor: state.accumulationAnchor } }
    } finally { await h.close() }
}
