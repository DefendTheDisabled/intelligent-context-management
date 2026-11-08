/**
 * Gap Phase 2 G5 (design c5605ef section 3; review 47ecc86e section 6): a cold restore seeds the stored-row index
 * from the full read it already makes, with the index's own ticket minted BEFORE that read (one capture, shared with
 * D2's handoff, which keeps the original read), so the session's first management request after a restart hydrates.
 * Only for a session with records (G5-A); a cold seed never evicts another index; a seed never fails the restore.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { setColdSeedForTests } from "../lib/host/v2/driver-services"
import { plantSeedFaultForTests } from "../lib/host/v2/row-index"
import { processColdAdmission } from "../lib/host/v2/cold-admission"
import { harness, row, type ServicesFixture } from "./host-v2-services-fixture"
import { compressed, managementRender, rows } from "./host-v2-costfix-s2-scene"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"

type Gap = "none" | "insert-before-read" | "update-before-read" | "insert-after-read" | "reset-at-finish" | "drop-before-seed" | "fault" | "no-records" | "hold-finish"
    | "contended-after-ticket"
const readRow = (h: ServicesFixture) => h.core.drive.snapshot().rows.findLast((entry) =>
    (entry.message as any).content?.some((part: any) => part.type === "tool" && part.name === "read"))!
const updateRead = (h: ServicesFixture, path: string) => {
    const target = readRow(h)
    const content = (target.message as any).content.map((item: any) => item.type === "tool" && item.name === "read"
        ? { ...item, state: { ...item.state, input: { ...item.state.input, path } } } : item)
    ;(target as any).message = { ...target.message, content }
}
const insert = (h: ServicesFixture, id: string) => h.core.drive.append(row(h.core.drive.snapshot().clock + 1, id, "assistant", { content: [{ type: "tool",
    id: `call_${id}`, name: "read", state: { status: "completed", input: { path: `${id}.ts` }, content: [{ type: "text", text: `stored ${id}` }] },
    time: { created: 970, completed: 971 } }] }))

/** A session with records (or none), restarted cold. Returns the fixture after the cold preparation's seed settled. */
async function coldRestart(gap: Gap = "none") {
    setHostToolBinding(V2_HOST_BINDING)
    const waiter = () => {}
    assert.equal(processColdAdmission().waiting.length, 0, "test premise: no cold preparation is waiting in this process")
    let cold = false, fullReads = 0, pulls = 0, captures = 0, allCaptures = 0
    let releaseFinish!: () => void
    const finishGate = new Promise<void>((resolve) => { releaseFinish = resolve })
    let seedOptions: unknown
    const seen: Array<{ text: string; data: any }> = []
    let h!: ServicesFixture
    h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true,
        wrapChangesRevision: (next) => async (input) => {
            const result = await next(input)
            allCaptures++
            if (cold) {
                captures++
                // Option 1: another cold preparation starts waiting for a slot after this restore's ticket was minted.
                if (captures === 1 && gap === "contended-after-ticket") processColdAdmission().waiting.push(waiter)
                // Physically between the ticket's capture and the cold full read.
                if (captures === 1 && gap === "insert-before-read") insert(h, "g5_before")
                if (captures === 1 && gap === "update-before-read") updateRead(h, "g5-updated.ts")
            }
            return result
        },
        wrapBodies: (next) => async (...args) => {
            const result = await next(...args)
            // Physically between the cold full read and the restore's view (read after the rows).
            if (cold && args[1] === undefined && ++fullReads === 1 && gap === "insert-after-read") insert(h, "g5_after")
            return result
        },
        wrapView: (next) => (async (...args: any[]) => {
            if (cold && gap === "drop-before-seed" && fullReads >= 1) { cold = false; h.services.rowIndex!.drop(args[0], "test lifecycle") }
            return (next as any)(...args)
        }) as typeof next,
        wrapChanges: (next) => (async (input: any) => {
            // D2's handoff pull and the seed's catch-up both start at the ticket's capture; the second is the seed's.
            if (cold && input.after !== undefined && ++pulls === 2) {
                if (gap === "reset-at-finish") return { revision: "log:reset", reset: true, entries: [] }
                if (gap === "hold-finish") await finishGate
            }
            return next(input)
        }) as typeof next,
    })
    const sid = gap === "no-records" ? await plain(h) : await compressed(h)
    h.services.forget(sid as never)
    h.owner.sessions.clear()
    h.clearCalls()
    const debug = h.logger.debug
    h.logger.debug = (text: string, data: any) => { seen.push({ text, data }); return debug(text, data) }
    if (gap === "fault") plantSeedFaultForTests(() => { throw new Error("planted seed construction fault") })
    const index = h.services.rowIndex!, seed = index.seed
    index.seed = (...args) => { seedOptions = args[4]; return seed.apply(index, args) }
    cold = true
    try { await h.prepare() } finally {
        cold = false; plantSeedFaultForTests(undefined)
        const queue = processColdAdmission(), at = queue.waiting.indexOf(waiter)
        if (at >= 0) queue.waiting.splice(at, 1)
    }
    if (gap !== "hold-finish") await h.services.rowIndex!.pending(sid as never)
    h.logger.debug = debug
    return { h, sid, seen, captures: () => captures, allCaptures: () => allCaptures, releaseFinish, seedOptions: () => seedOptions }
}
/** A session with no ICM records: enrolled and settled, nothing managed. */
async function plain(h: ServicesFixture) {
    const f = await h.prepare()
    return f.sessionID as string
}
/** The first management render after the restart: its own full reads, and what it rendered. */
async function firstManagement(h: ServicesFixture) {
    const before = h.calls.allBodies
    const { rendered } = await managementRender(h, "g5_first")
    // Wall-clock stamps (summary parts, notice times) are normalized; everything else must be equal.
    return { fullReads: h.calls.allBodies - before, messages: JSON.parse(JSON.stringify(rendered.messages).replace(/\b1[78]\d{11}\b/g, "0")) }
}
async function control(gap: Gap = "none") {
    setColdSeedForTests(false)
    try { const c = await coldRestart(gap); try { return await firstManagement(c.h) } finally { await c.h.close() } }
    finally { setColdSeedForTests(true) }
}

test("gap G5: a cold restore seeds the index from its own full read; the first management request hydrates, rendering the same", async () => {
    const r = await coldRestart()
    try {
        assert.equal(r.h.services.rowIndex!.published(r.sid as never), true, "published at the cold restore")
        assert.deepEqual(r.seedOptions(), { evict: false }, "a cold seed never evicts another index")
        assert.equal(r.captures(), 1, "one capture served D2's handoff and the seed")
        assert.equal(r.h.calls.allBodies, 1, "the cold preparation still reads its history once")
        const first = await firstManagement(r.h)
        assert.equal(first.fullReads, 0, "the first management request read no full history")
        const c = await control()
        assert.ok(c.fullReads > 0, "calibration: without the cold seed it seeds by a full read")
        assert.deepEqual(first.messages, c.messages, "the hydrated render equals the full read's")
    } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

// (A row INSERTED between the capture and the cold read is covered at the index level, tests/host-v2-costfix-s2-row-index:
// here the restore selection reads its view before that read, so an insertion there already refuses that selection.)
for (const gap of ["update-before-read", "insert-after-read"] as const)
    test(`gap G5: a row ${gap.startsWith("update") ? "updated" : "inserted"} ${gap.endsWith("before-read") ? "between the capture and the cold read" : "between the cold read and the restore's view"} reaches the seeded index`, async () => {
        const r = await coldRestart(gap)
        try {
            assert.equal(r.h.services.rowIndex!.published(r.sid as never), true)
            if (gap.startsWith("insert")) {
                const id = gap === "insert-after-read" ? "msg_g5_after" : "msg_g5_before"
                assert.ok(r.h.services.rowIndex!.entries(r.sid as never)?.has(id), `the seed's catch-up delivered ${id}`)
            }
            const first = await firstManagement(r.h)
            assert.equal(first.fullReads, 0)
            const c = await control(gap)
            assert.deepEqual(first.messages, c.messages, "the hydrated render carries the change, as the full read does")
        } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
    })

for (const gap of ["reset-at-finish", "drop-before-seed", "fault"] as const)
    test(`gap G5: ${gap === "reset-at-finish" ? "a reset at the seed's catch-up" : gap === "fault" ? "a seed construction fault" : "a lifecycle drop before the seed"} declines the seed and never fails the restore`, async () => {
        const r = await coldRestart(gap)
        try {
            assert.ok(r.h.owner.sessions.get(r.sid as never)?.policy, "the cold restore succeeded")
            assert.equal(r.h.services.rowIndex!.published(r.sid as never), false, "nothing published")
            const first = await firstManagement(r.h)
            assert.ok(first.fullReads > 0, "the first management request seeds as before G5")
        } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
    })

test("gap G5: a session with no records is not seeded, and its unused ticket is released", async () => {
    const r = await coldRestart("no-records")
    try {
        assert.equal(r.h.services.rowIndex!.published(r.sid as never), false)
        const reason = r.seen.find((entry) => /^ICM row index not seeded at cold restore/.test(entry.text))
        assert.ok(reason || r.captures() === 0, "declined for want of records (or no cold read at all)")
        // A later action mints its own capture: the old cold one is never reused over a later read.
        const before = r.allCaptures()
        let ticket: any
        await r.h.services.rowIndex!.hydrate({ sessionID: r.sid as never, view: async () => { throw new Error("unused") }, select: () => "latest",
            demand: {}, check: () => {}, onSeedTicket: (value) => { ticket = value } })
        assert.ok(ticket)
        assert.equal(r.allCaptures(), before + 1, "a fresh capture, not the released cold ticket")
    } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("gap G5: the first management request while the cold seed is still finishing reads in full; the seed then publishes", async () => {
    const r = await coldRestart("hold-finish")
    try {
        assert.ok(r.h.services.rowIndex!.pending(r.sid as never), "the cold seed is still finishing")
        // The scene's managementRender waits for a finishing seed; this request must not.
        const before = r.h.calls.allBodies
        const f = await r.h.prepare(), entry = r.h.owner.sessions.get(f.sessionID)!, e = r.h.event("g5_first")
        entry.policy!.contextAwareness.managementPhaseActive = true
        observeManagementTools(e, entry.policy!, r.h.config)
        const rendered = await r.h.services.reconcile(e, f, entry, { isNewTurn: false })
        const first = { fullReads: r.h.calls.allBodies - before,
            messages: JSON.parse(JSON.stringify(rendered.messages).replace(/\b1[78]\d{11}\b/g, "0")) }
        assert.ok(first.fullReads > 0, "that request declines (building) and takes the full read; no second producer")
        assert.ok(r.h.services.rowIndex!.pending(r.sid as never), "the cold seed is still the one producer")
        r.releaseFinish()
        await r.h.services.rowIndex!.pending(r.sid as never)
        assert.equal(r.h.services.rowIndex!.published(r.sid as never), true, "the cold seed publishes afterwards")
        const c = await control()
        assert.deepEqual(first.messages, c.messages)
    } finally { r.releaseFinish(); await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
test("gap G5 option 1: a cold restore does not seed while another cold preparation waits for a slot; its first management request seeds as before", async () => {
    const r = await coldRestart("contended-after-ticket")
    try {
        assert.equal(r.h.services.rowIndex!.published(r.sid as never), false, "no seed under contention")
        assert.equal(r.h.services.rowIndex!.pending(r.sid as never), undefined, "and none finishing")
        const reason = r.seen.find((entry) => entry.text === "ICM row index not seeded at cold restore; cold admission is contended")
        assert.equal(reason?.data?.waiting, 1, "decided at the seed, after the ticket was minted")
        assert.equal(processColdAdmission().waiting.length, 0, "the test's waiter is gone")
        // The first management request reads in full and seeds, as without G5; its output is the control's.
        const first = await firstManagement(r.h)
        assert.ok(first.fullReads > 0, "the first management request takes the full read")
        assert.equal(r.h.services.rowIndex!.published(r.sid as never), true, "and seeds the index")
        const c = await control()
        assert.deepEqual(first.messages, c.messages)
    } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
    // Control: uncontended, the same restore seeds (the positive test above, restated with the queue checked).
    const u = await coldRestart("none")
    try {
        assert.equal(processColdAdmission().waiting.length, 0)
        assert.equal(u.h.services.rowIndex!.published(u.sid as never), true, "uncontended: the cold restore seeds")
        assert.equal(u.seen.some((entry) => /cold admission is contended/.test(entry.text)), false)
    } finally { await u.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
