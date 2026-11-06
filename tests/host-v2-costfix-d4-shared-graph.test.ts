/**
 * Cost fix D4 (A4 report §9, director 2026-11-06): the valuation clone shares the output-authority
 * graph by reference instead of `structuredClone` (54% of ordinary ICM time at 20K rows in A4).
 * Sharing is safe only while graphs are immutable values: every writer replaces the graph. These
 * tests pin the sharing, the test-mode guard that turns any in-place writer into a throw, and the
 * two production writers converted to replacement.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessionState } from "../lib/state/state"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { deepFreezeForTests, testFreezeActive } from "../lib/state/test-freeze"
import { applyPolicyHistory } from "../lib/host/v2/lifecycle"
import { createIcmV2State } from "../lib/host/v2/state"

const graphState = () => {
    const state = createSessionState()
    state.outputAuthority = {
        records: [{ kind: "exact-compress", createdBlockId: 1, removableMessageIds: ["m1"], consumedBlocks: [] } as any],
        outputs: { outputRepresentationAuthority: "journal", revisions: { call_1: { renderFrom: 0, revisions: [{ id: "r1" } as any] } },
            unresolvedLegacyOutputBaselines: [] },
        legacyCompressedMessageIds: ["m0"],
        nextCompressBlockId: 2,
    } as any
    return state
}

test("D4 guard: the suite runs with the shared-structure freeze on", () => {
    assert.equal(testFreezeActive(), true, "tests/xdg-isolate.mjs sets ICM_TEST_RAW_FREEZE=1; without it these guards are silent")
})

test("D4: the valuation clone shares the graph by identity and never structured-clones it", () => {
    const state = graphState(), graph = state.outputAuthority
    const clone = globalThis.structuredClone, cloned: unknown[] = []
    globalThis.structuredClone = ((value: any, options?: any) => { cloned.push(value); return clone(value, options) }) as typeof structuredClone
    let valuation
    try { valuation = cloneStateForValuation(state) } finally { globalThis.structuredClone = clone }
    assert.equal(valuation.outputAuthority, graph, "shared by reference")
    assert.equal(cloned.filter((value) => value === graph).length, 0, "no structuredClone of the graph")
    // The containers the valuation does write stay copied, as before.
    assert.notEqual(valuation.manageableIdMap, state.manageableIdMap)
    assert.notEqual(valuation.stagedOps, state.stagedOps)
    assert.equal(valuation.ordinaryCounters, state.ordinaryCounters, "identity-bearing registry stays by reference")
})

test("D4 mutation guard: every in-place write through a valuation's graph throws in tests", () => {
    const state = graphState(), valuation = cloneStateForValuation(state), graph = valuation.outputAuthority as any
    const writes: Array<[string, () => void]> = [
        ["high-water", () => { graph.nextCompressBlockId = 9 }],
        ["records push", () => { graph.records.push({}) }],
        ["records truncate", () => { graph.records.length = 0 }],
        ["record field", () => { graph.records[0].createdBlockId = 7 }],
        ["record list", () => { graph.records[0].removableMessageIds.push("m9") }],
        ["revision stream", () => { graph.outputs.revisions.call_2 = { renderFrom: 0, revisions: [] } }],
        ["revision append", () => { graph.outputs.revisions.call_1.revisions.push({}) }],
        ["legacy ids", () => { graph.legacyCompressedMessageIds.push("m1") }],
    ]
    for (const [name, write] of writes) assert.throws(write, TypeError, `${name} must throw`)
    // Nothing leaked into the source state.
    assert.equal(state.outputAuthority.nextCompressBlockId, 2)
    assert.equal(state.outputAuthority.records.length, 1)
    assert.deepEqual(Object.keys(state.outputAuthority.outputs.revisions), ["call_1"])
})

test("D4: replacing the valuation's graph leaves the source graph and its identity untouched", () => {
    const state = graphState(), source = state.outputAuthority, valuation = cloneStateForValuation(state)
    valuation.outputAuthority = { ...valuation.outputAuthority, records: [], nextCompressBlockId: 5 }
    assert.equal(state.outputAuthority, source)
    assert.equal(source.records.length, 1)
    assert.equal(source.nextCompressBlockId, 2)
})

test("D4 writer conversion: applyPolicyHistory raises the block high-water by replacement, and only when it moves", () => {
    const state = graphState(), shared = deepFreezeForTests(state.outputAuthority)
    const saved = { ...createIcmV2State(), blockLabelHighWater: 6 }
    applyPolicyHistory(state, saved, undefined)
    assert.notEqual(state.outputAuthority, shared, "a moved high-water replaces the graph")
    assert.equal(state.outputAuthority.nextCompressBlockId, 7)
    assert.equal(shared.nextCompressBlockId, 2, "the shared graph is unchanged")
    assert.equal(state.outputAuthority.records, shared.records, "replacement is shallow; members stay shared and frozen")
    const kept = state.outputAuthority
    applyPolicyHistory(state, { ...saved, blockLabelHighWater: 3 }, undefined)
    assert.equal(state.outputAuthority, kept, "an unmoved high-water keeps the graph's identity")
})
