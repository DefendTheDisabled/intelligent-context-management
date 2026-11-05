import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessionState } from "../lib/state/state"
import type { StagedOperation } from "../lib/state/types"
import { defaultConfig } from "../lib/config"
import { buildOverflowDirectiveText } from "../lib/messages/overflow-protection"

function stateWithRemainder(count: number) {
    const state = createSessionState()
    state.overflowQueueAppliedThisStep = { opCount: 2, totalDelta: 2300, completedReset: false }
    // Formatter-only fixtures: membership count is observed; these operations never execute.
    state.stagedOps = Array.from({ length: count }, () => ({} as StagedOperation))
    return state
}

test("Phase B queue truth: a proved snapshot never declares surviving operations absent", () => {
    for (const delivery of ["allow", "refuse"] as const) {
        for (const count of [1, 2]) {
            const text = buildOverflowDirectiveText(stateWithRemainder(count), defaultConfig, delivery)
            assert.ok(text.includes("Your queued management (2 operations"))
            assert.ok(text.includes(delivery === "refuse"
                ? `leaving ${count} operation${count === 1 ? "" : "s"} staged.`
                : `${count} operation${count === 1 ? " remains" : "s remain"} staged.`))
            assert.ok(!text.includes("nothing remains staged"))
            assert.ok(!text.includes("leaving nothing staged"))
        }
    }
})

test("Phase B queue truth: empty and no-application directives preserve their distinct claims", () => {
    assert.ok(buildOverflowDirectiveText(stateWithRemainder(0), defaultConfig, "allow")
        .includes("was applied first; nothing remains staged."))
    assert.ok(buildOverflowDirectiveText(stateWithRemainder(0), defaultConfig, "refuse")
        .includes("was applied first, leaving nothing staged."))
    const state = stateWithRemainder(2)
    state.overflowQueueAppliedThisStep = undefined
    assert.ok(!buildOverflowDirectiveText(state, defaultConfig).includes("Your queued management"))
})
