import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { harness } from "./host-v2-services-fixture"
import type { SessionState } from "../lib/state/types"

/** R47 replacement map: cp047-closing-transform-topology.test.ts's five cases below.
 * Actual services phase policy -> notice capture -> actual driver ALLOW tail, not an
 * assembly-only or A1 label witness. Only phase preconditions and usage are fixtures.
 * This is composed C0 component evidence, not server/native/provider acceptance. */
const TOPOLOGY = /<context-topology>[\s\S]*?<\/context-topology>/
async function run(seed?: (state: SessionState) => void) {
    const h = await harness()
    try {
        await h.prepare()
        // Observe the existing terminal/turn while inactive, before either minimal-pair arm.
        await h.driver.context(h.event("prior_observation"))
        const state = h.services.getState(SESSION)
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        state.stepsSinceManagement = 0
        seed?.(state)
        const event = h.event("topology_pair")
        await h.driver.context(event)
        const text = event.tail!.flatMap((m) => m.content.flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n")
        return { state, text }
    } finally { await h.close() }
}
function agrees(text: string) {
    assert.ok(!(TOPOLOGY.test(text) && /WORK PHASE/.test(text)), "no topology beside a WORK PHASE indicator")
}
describe("R47 CP047 closing topology through actual v2 services and driver", () => {
    it("CONTROL: a non-closing transform emits a real topology grid under an active phase", async () => {
        const { state, text } = await run()
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        const block = text.match(TOPOLOGY)?.[0]
        assert.ok(block, "the positive arm must construct and deliver topology")
        assert.ok(!block.startsWith("<context-topology>unavailable ("))
        assert.match(block, /^\d \(\d+-\d+%\)/m)
        assert.doesNotMatch(text, /WORK PHASE/)
    })
    it("CLOSING (tier 0, execute-management): no topology, and the indicator says WORK PHASE", async () => {
        const { state, text } = await run((s) => { s.executeCompletedPendingExit = true })
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.match(text, /WORK PHASE/)
        assert.doesNotMatch(text, TOPOLOGY)
        agrees(text)
    })
    it("CLOSING with management tools used (normal complete notice) also suppresses topology", async () => {
        const { state, text } = await run((s) => { s.executeCompletedPendingExit = true; s.phaseHadManagementTool = true })
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.match(text, /WORK PHASE/)
        assert.doesNotMatch(text, TOPOLOGY)
        agrees(text)
    })
    it("the closing transform still announces the close - suppression is not silence", async () => {
        const { text } = await run((s) => { s.executeCompletedPendingExit = true })
        assert.match(text, /Management (complete|phase closed)/)
    })
    it("the phase/topology invariant holds across both arms", async () => {
        const control = await run(), closing = await run((s) => { s.executeCompletedPendingExit = true })
        agrees(control.text); agrees(closing.text)
        assert.ok(TOPOLOGY.test(control.text))
        assert.ok(!TOPOLOGY.test(closing.text))
    })
})
