import assert from "node:assert/strict"
import { test } from "node:test"
import { nativeResetFloor } from "./native-reset-floor-fixture"

test("R47 reset floor: actual accepted queue and post-floor directive stay closed below trigger", async () => {
    const result = await nativeResetFloor(12000)
    assert.equal(result.receipt?.queueApplied?.completedReset, true, JSON.stringify(result))
    assert.equal(result.state.contextAwareness.managementPhaseActive, false)
    assert.equal(result.state.overflowEventThisStep, true)
    assert.match(result.text, /OVERFLOW-THRESHOLD/)
    assert.match(result.text, /no management phase is open/i) // CP-ctx-094 C-4: the closed-phase line now opens with it
    assert.doesNotMatch(result.text, /Management tools are licensed/)
})
test("R47 reset floor: actual residual withholding reopens after a completed reset", async () => {
    const result = await nativeResetFloor(9500)
    assert.equal(result.receipt?.queueApplied?.completedReset, true, JSON.stringify(result))
    assert.ok(result.records.some((record) => (record.meta as any)?.kind === "withholding"), JSON.stringify({
        projection: result.projection, latest: result.state.lastOverflowProjection, receipt: result.receipt,
        records: result.records, phase: result.state.phaseReason, active: result.state.contextAwareness.managementPhaseActive,
    }))
    assert.equal(result.state.contextAwareness.managementPhaseActive, true)
    assert.match(result.text, /Management tools are licensed/)
})
