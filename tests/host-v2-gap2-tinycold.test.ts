/**
 * Cold-burst stall A/B (outer 53a9e3ac; director's ruling): a session whose stored history is tiny takes no D2 cold
 * admission slot and prepares at once, with its FULL preparation; a larger one still queues. The size signal is the
 * stored-row count of one metadata view, read before any history (cold-admission.ts createColdAdmitter).
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { admitCold, COLD_ADMISSION_TINY_ROWS, createColdAdmission, createColdAdmitter } from "../lib/host/v2/cold-admission"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { harness, type ServicesFixture } from "./host-v2-services-fixture"
import { compressed, rows } from "./host-v2-costfix-s2-scene"

const settledWithin = async (pending: Promise<unknown>, ms: number) =>
    Promise.race([pending.then(() => true), new Promise<false>((done) => setTimeout(() => done(false), ms))])

test("tiny cold: with both slots held, a history at or under the threshold is admitted at once; one over it waits for a slot", async () => {
    const queue = createColdAdmission(2), held = [await admitCold(queue), await admitCold(queue)]
    const counts = new Map([["tiny", 3], ["at", 16], ["over", 17], ["broken", -1]])
    const admitter = createColdAdmitter({ queue: () => queue, tinyRows: 16,
        rows: async (sid) => { const n = counts.get(sid)!; if (n < 0) throw new Error("view unavailable"); return n } })
    assert.equal(await settledWithin(admitter("tiny"), 200), true, "tiny: no slot needed")
    assert.equal(await settledWithin(admitter("at"), 200), true, "at the threshold: no slot needed")
    const over = admitter("over"), broken = admitter("broken")
    assert.equal(await settledWithin(over, 100), false, "one row over the threshold waits for a slot")
    assert.equal(await settledWithin(broken, 100), false, "an unreadable count takes a slot, never the bypass")
    assert.equal(queue.active, 2, "the bypassed sessions took no slot")
    held[0](); held[1]()
    const [releaseOver, releaseBroken] = await Promise.all([over, broken])
    releaseOver(); releaseBroken()
    assert.equal(queue.active, 0)
    assert.equal(COLD_ADMISSION_TINY_ROWS, 16)
})

/** A session with records, cold-restarted while both process slots are held by other preparations. */
async function heldSlotsRestart(tinyRows: (stored: number) => number) {
    setHostToolBinding(V2_HOST_BINDING)
    const queue = createColdAdmission(2)
    let armed = false, stored = 0
    let h!: ServicesFixture
    let threshold = 1 << 30
    h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true,
        admitCold: async (sid) => {
            if (!armed) return () => {}
            return createColdAdmitter({ queue: () => queue, tinyRows: threshold,
                rows: async (id) => (stored = (await h.core.domain.view(id as never, { presented: false })).rows.length) })(sid)
        },
    })
    const sid = await compressed(h)
    stored = (await h.core.domain.view(sid as never, { presented: false })).rows.length
    threshold = tinyRows(stored)
    const held = [await admitCold(queue), await admitCold(queue)]
    h.services.forget(sid as never)
    h.owner.sessions.clear()
    h.clearCalls()
    armed = true
    return { h, sid, held, queue, stored, threshold }
}

for (const arm of ["at", "under"] as const)
    test(`tiny cold: a session ${arm === "at" ? "exactly at" : "under"} the threshold prepares while both slots are held, with its full preparation`, async () => {
        const r = await heldSlotsRestart((stored) => arm === "at" ? stored : stored + 5)
        try {
            const pending = r.h.prepare()
            assert.equal(await settledWithin(pending, 5000), true, "the cold preparation did not wait for a slot")
            const f = await pending
            const entry = r.h.owner.sessions.get(r.sid as never)
            assert.ok(entry?.policy, "the full preparation ran: the session is restored")
            assert.ok(r.h.calls.allBodies >= 1, "including the cold history read")
            assert.doesNotThrow(() => r.h.services.select(r.sid as never, { kind: "preparation", facts: f } as never),
                "and the restore selection was prepared for this request")
            assert.equal(r.queue.active, 2, "no slot taken")
        } finally { r.held.forEach((release) => release()); await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
    })

test("tiny cold: a session one row over the threshold waits for a slot and restores once admitted", async () => {
    const r = await heldSlotsRestart((stored) => stored - 1)
    try {
        const pending = r.h.prepare()
        assert.equal(await settledWithin(pending, 200), false, "it waits for a slot")
        assert.equal(r.h.calls.allBodies, 0, "and restores nothing before admission")
        assert.equal(r.h.owner.sessions.get(r.sid as never), undefined)
        r.held[0]()
        await pending
        assert.ok(r.h.owner.sessions.get(r.sid as never)?.policy, "admitted: restored")
    } finally { r.held.forEach((release) => release()); await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("tiny cold: through the real assembly, a restarted tiny session prepares while both process slots are held", async () => {
    const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
    const { processColdAdmission } = await import("../lib/host/v2/cold-admission")
    const a = await createA3Fixture({ carrier: "allow" })
    let b: Awaited<ReturnType<typeof createA3Fixture>> | undefined
    const queue = processColdAdmission(), held: Array<() => void> = []
    try {
        await a.prepare("msg_tiny_warm"); await a.complete("msg_tiny_warm", 10100)
        const stored = (await a.core.domain.view(a.sid as never, { presented: false })).rows.length
        assert.ok(stored <= COLD_ADMISSION_TINY_ROWS, `test premise: a tiny fixture history (${stored} rows)`)
        const snapshot = a.core.drive.snapshot()
        while (queue.active < queue.slots) held.push(await admitCold(queue))
        b = await createA3Fixture({ carrier: "allow", snapshot })
        assert.equal(await settledWithin(b.prepare("msg_tiny_restart"), 5000), true, "the restarted tiny session did not wait for a slot")
        assert.ok(b.entry()?.policy, "and its full preparation ran")
    } finally { held.forEach((release) => release()); await b?.close(); await a.close() }
})

test("tiny cold (review 7d0f13d8 R3): with a slot free, a cold preparation takes it at once and reads no size", async () => {
    const queue = createColdAdmission(2)
    let views = 0
    const admitter = createColdAdmitter({ queue: () => queue, tinyRows: 16, rows: async () => { views++; return 3 } })
    const first = await admitter("a"), second = await admitter("b")
    assert.equal(views, 0, "no metadata view while a slot was free")
    assert.equal(queue.active, 2, "both took slots")
    // Contended: now the size is read, and a tiny session bypasses.
    const third = await admitter("c")
    assert.equal(views, 1, "the size is read only when every slot is held")
    assert.equal(queue.active, 2)
    first(); second(); third()
    assert.equal(queue.active, 0)
})