/** R47/CP073: actual queue/floor/proof, then a genuine later bound usage.
 * Counter and scheduling inputs are C0 fixtures, not provider/Native acceptance. */
import assert from "node:assert/strict"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { createPruneTool } from "../lib/tools/prune"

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
