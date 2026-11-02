import assert from "node:assert/strict"
import { test } from "node:test"
import { nativeResetFloor } from "./native-reset-floor-fixture"
import { evaluateExitCondition, type ExitEvaluationInput } from "../lib/state/phase-transitions"

for (const excludeReads of [true, false]) {
    test(`autonomous publisher: accepted queue does not fabricate agent-tool success (${excludeReads ? "no candidate" : "withholding"})`, async () => {
        const { state, receipt } = await nativeResetFloor(17000, {
            reset: false, managementThreshold: 90, initialTotal: 18200, excludeReads,
        })
        assert.equal(receipt?.tier0Applied, true, "the actual Core-proved queue application must have happened")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.outputAuthority.outputs.revisions.call_read.revisions.at(-1)!.representation.kind, "prune")
        assert.equal(state.lastManagementSucceeded, false, "autonomous application is not an agent tool's successful result")
        assert.equal(state.executeCompletedPendingExit, false)

        // A consumer-level contrast, not a claim that this scene ran a failed
        // provider/tool row: a failed management attempt must hold its sunset
        // count, whereas a genuine successful agent attempt earns a reset.
        const input: ExitEvaluationInput = {
            thresholdPct: 50, managementPhaseThreshold: 90,
            noticeEvidence: true, turnBoundaryExit: false,
            turnBoundaryGeneration: null, turnBoundaryVoluntary: false,
            managementActivityGeneration: 0, lastStepHadManagementTool: true,
            lastManagementSucceeded: state.lastManagementSucceeded,
            stepsSinceManagement: 2, sunsetTurns: 6, cliManagementOccurred: false,
            executeCompleted: false, stagedOpsEmpty: true,
        }
        assert.equal(evaluateExitCondition(input).newStepsSinceManagement, 2,
            "an autonomous receipt must not turn failed agent intent into success credit")
        assert.equal(evaluateExitCondition({ ...input, lastManagementSucceeded: true }).newStepsSinceManagement, 0,
            "the confusable genuine-agent-success input still earns its counter reset")
        assert.equal(evaluateExitCondition({ ...input, lastStepHadManagementTool: false }).newStepsSinceManagement, 3,
            "absence of an agent attempt remains distinct from a failed attempt")
    })
}
