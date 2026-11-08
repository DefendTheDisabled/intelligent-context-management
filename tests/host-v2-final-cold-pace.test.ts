/**
 * Final cold scope (outer ffa9102 section 4): a cold derivation gives the event loop a turn between its long stages once
 * it has run a slice without one, so other work (another session's steps) is not held behind the whole derivation.
 * Heavy stages are planted at the pace points; a concurrent setImmediate ticker stands in for other sessions' steps
 * and records the longest time it was held. Restored state must be the same with and without the turns.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { COLD_SLICE_MS, plantColdStageForTests, setColdPaceForTests, takeColdPaceTurnsForTests } from "../lib/host/v2/cold-pace"
import { harness, type ServicesFixture } from "./host-v2-services-fixture"
import { compressed, rows } from "./host-v2-costfix-s2-scene"

const STAGE_MS = COLD_SLICE_MS + 10

/** Ticks once per event-loop pass until stopped; reports the longest gap between ticks. */
function ticker() {
    let last = performance.now(), longest = 0, stopped = false, ticks = 0
    const tick = () => {
        if (stopped) return
        const now = performance.now()
        longest = Math.max(longest, now - last)
        last = now
        ticks++
        setImmediate(tick)
    }
    setImmediate(tick)
    // The time since the last tick counts too: work that never let the ticker run held it the whole time.
    return { stop: () => { if (!stopped) longest = Math.max(longest, performance.now() - last); stopped = true; return { longest, ticks } } }
}

/** A session with records, its owner entry dropped: the next preparation is a cold restoration. */
async function coldSession() {
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true },
        { rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true })
    const sid = await compressed(h)
    h.services.forget(sid as never)
    h.owner.sessions.clear()
    h.clearCalls()
    return { h, sid }
}
const restored = (h: ServicesFixture, sid: string) => {
    const state = h.services.getState(sid), entry = h.owner.sessions.get(sid as never)
    return structuredClone({ graph: state.outputAuthority, regions: state.manage.regionRevisions, evidence: state.manage.regionEvidence,
        latest: entry?.latestViewRevision, tools: [...state.toolParameters.values()].map((tool: any) => tool.parameters?.path).filter(Boolean).sort() })
}
async function arm(paced: boolean) {
    const { h, sid } = await coldSession()
    setColdPaceForTests(paced)
    plantColdStageForTests(STAGE_MS)
    takeColdPaceTurnsForTests()
    const other = ticker()
    try {
        await h.prepare()
        const held = other.stop()
        const turns = takeColdPaceTurnsForTests()
        plantColdStageForTests(undefined)
        // Warm paths never pace: a warm restore selection that derives again (its proof dropped) runs its record
        // branch on the warm slot with the plant active, and takes no turn.
        plantColdStageForTests(STAGE_MS)
        h.services.invalidateSelection(sid as never)
        h.clearCalls()
        await h.prepare()
        const warmDerived = h.calls.allBodies
        const warmTurns = takeColdPaceTurnsForTests()
        return { held, turns, warmTurns, warmDerived, state: restored(h, sid) }
    } finally {
        other.stop()
        plantColdStageForTests(undefined)
        setColdPaceForTests(true)
        await h.close()
        setHostToolBinding(V1_HOST_BINDING)
    }
}

test("final cold scope: a long cold derivation gives other work a turn between its stages; the restored state is unchanged", async () => {
    const paced = await arm(true)
    const control = await arm(false)
    // Calibration: without turns the other work is held across several planted stages in a row.
    assert.ok(control.held.longest >= 3 * STAGE_MS, `control held other work ${control.held.longest.toFixed(0)} ms`)
    assert.equal(control.turns, 0)
    // Paced: never held much longer than one planted stage.
    // One turn at each of the six points (four in the cold restore selection, two in the cold lifecycle read).
    assert.equal(paced.turns, 6)
    assert.ok(paced.held.longest < 2 * STAGE_MS, `paced held other work ${paced.held.longest.toFixed(0)} ms (stage ${STAGE_MS})`)
    // Warm preparations never pace.
    assert.equal(paced.warmTurns, 0)
    assert.equal(control.warmTurns, 0)
    // Exactness: the turns change nothing the restoration produces, and add no read.
    assert.deepEqual(paced.state, control.state)
    assert.ok(paced.warmDerived > 0, "test premise: the warm selection derived again (a full read)")
})

test("final cold scope: a short cold derivation never reaches the slice and takes no turn", async () => {
    const { h } = await coldSession()
    try {
        takeColdPaceTurnsForTests()
        await h.prepare()
        assert.equal(takeColdPaceTurnsForTests(), 0, "a fixture-sized restoration runs well under the slice")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
