import assert from "node:assert/strict"
import { test } from "node:test"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { createSessionState } from "../lib/state/state.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation.js"
import { suppressedBlocks } from "../lib/host/v2/applied-call-policy.js"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import type { WithParts } from "../lib/state/types.js"

/**
 * fu2 (F-17's open item). CP-077 keeps a compress call's full input while its block is suppressed.
 * v1 decides that per render: applyManagement passes THIS render's `suppressedBlockIds` to the
 * placeholder pass (V lib/messages/apply-management.ts). 3.x read the process-lifetime operator-warned
 * set, so a block that rendered again kept its call's full input until restart. The selector now reads
 * the latest authoritative render's set; the reconciler raises on a changed set (host-v2-applied-calls
 * 'hidden compress carrier' pins that half), so the saving returns at the next preparation.
 */
const message = (id: string): WithParts => ({
    info: { id, sessionID: "ses_fu2", role: "user", time: { created: 1000 }, agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" } },
    parts: [{ id: `prt_${id}`, sessionID: "ses_fu2", messageID: id, type: "text", text: `body of ${id}` }],
} as any)
const logger: any = { info() {}, warn() {}, debug() {}, error() {}, forSession() { return logger } }
const session = () => {
    const state = createSessionState()
    state.sessionId = "ses_fu2"
    seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "comesback", summary: "s1" }])
    return state
}
const suppressedStep = () => [message("present")]
const returnedStep = () => [message("present"), message("comesback")]

test("fu2: CP-077 suppression follows the latest authoritative render, as pinned v1 decides it per render", async () => {
    const v1 = await pinnedV1()
    const expected = (messages: WithParts[]) =>
        [...v1.deriveCurrentCompressionSnapshot(v1Session(v1), messages).suppressedBlockIds]
    const state = session()
    applyManagement(state, logger, deepCloneConfig(defaultConfig), suppressedStep())
    assert.deepEqual(expected(suppressedStep()), [1], "PREMISE: pinned v1 suppresses the block while its anchor is absent")
    assert.deepEqual([...suppressedBlocks(state)], expected(suppressedStep()), "suppressed: the call keeps its full input")
    applyManagement(state, logger, deepCloneConfig(defaultConfig), returnedStep())
    assert.deepEqual(expected(returnedStep()), [], "PREMISE: pinned v1 renders it again once the anchor returns")
    assert.deepEqual([...suppressedBlocks(state)], expected(returnedStep()), "renders again: the call may be placeholdered again")
    assert.deepEqual([...state.unrenderableBlocksWarned], [1], "the once-per-block operator report is unchanged")
})

test("fu2: a speculative render, or a valuation clone's render, leaves the live suppression alone", () => {
    const state = session()
    applyManagement(state, logger, deepCloneConfig(defaultConfig), suppressedStep())
    applyManagement(state, logger, deepCloneConfig(defaultConfig), returnedStep(), { speculative: true, speculativeOmissionOverlay: new Set<string>() } as any)
    assert.deepEqual([...suppressedBlocks(state)], [1], "a speculative pass does not decide suppression")
    const clone = cloneStateForValuation(state)
    assert.deepEqual([...suppressedBlocks(clone)], [1], "an application's projected clone starts from the live render's set")
    applyManagement(clone, logger, deepCloneConfig(defaultConfig), returnedStep())
    assert.deepEqual([...suppressedBlocks(clone)], [], "the clone carries its own render's set")
    assert.deepEqual([...suppressedBlocks(state)], [1], "and live state keeps its own")
})

function v1Session(v1: any) {
    const state = v1.createSessionState()
    state.sessionId = "ses_fu2"
    seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "comesback", summary: "s1" }])
    return state
}
