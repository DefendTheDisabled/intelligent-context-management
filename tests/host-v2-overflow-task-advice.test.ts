import { test } from "node:test"
import assert from "node:assert/strict"
import { defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { buildOverflowDirectiveText } from "../lib/messages/overflow-protection"
import { TASK_FOLD_LINE } from "../lib/messages/task-fold-line"
import { setHostToolBinding, V1_HOST_BINDING, V2_HOST_BINDING } from "../lib/host/tool-binding"

test("overflow advice binding: native subagent and legacy task protection suppress the unchanged fold line", () => {
    const state = createSessionState(), config = structuredClone(defaultConfig)
    const advice = (protectedTools: string[], licensed: boolean, delivery: "allow" | "refuse") => {
        config.tools.compress.protectedTools = [...protectedTools]
        state.contextAwareness.managementPhaseActive = licensed
        const text = buildOverflowDirectiveText(state, config, delivery)
        assert.deepEqual(config.tools.compress.protectedTools, protectedTools, "configuration spelling is not rewritten")
        return text.includes(TASK_FOLD_LINE)
    }
    const restoreV2 = setHostToolBinding(V2_HOST_BINDING)
    try {
        for (const delivery of ["allow", "refuse"] as const) {
            assert.equal(advice(["subagent"], true, delivery), false, "native protection must suppress contradictory fold advice")
            assert.equal(advice(["task"], true, delivery), false, "legacy semantic configuration keeps its protection")
            assert.equal(advice(["read"], true, delivery), true, "unrelated protection does not hide the useful advice")
            assert.equal(advice([], false, delivery), false, "an inactive phase cannot offer this action")
        }
    } finally { restoreV2() }
    const restoreV1 = setHostToolBinding(V1_HOST_BINDING)
    try {
        assert.equal(advice(["task"], true, "allow"), false)
        assert.equal(advice(["subagent"], true, "allow"), true, "v1 retains literal tool-name semantics")
    } finally { restoreV1() }
})
