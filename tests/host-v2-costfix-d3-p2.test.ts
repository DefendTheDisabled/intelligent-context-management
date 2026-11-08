/**
 * Cost fix D3 P2 (design section 12.3; recheck 74e59741 sections 1 and 4): when the floor's own accepted
 * withholding-only commit makes the session's FIRST live withholding, recovery is qualified from the management
 * render's retained read (its S14 revision captured before that read's first source observation) instead of a
 * fresh policy read at the floor's re-preparation. Every condition is proved on durable facts; anything unproved
 * declines and the ordinary recovery path runs as before. The retained read is released at the request-prepared
 * boundary, at adoption, on lifecycle and on disposal (recheck SH2).
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import v8 from "node:v8"
import vm from "node:vm"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createWithholdingRecovery, setOwnRecoveryQualificationForTests } from "../lib/host/v2/withholding-recovery"
import { plantSettleForTests } from "../lib/host/v2/driver-services"
import { processRetentionBudget, retainedReadEstimate, setRecoveryRetainCapForTests } from "../lib/host/v2/recovery-retention"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { IcmV2UnloadedBody, plantLateReadForTests } from "../lib/host/v2/row-index"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { createSessionState } from "../lib/state/state"

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
const QUALIFIED = "ICM withholding recovery qualified from the floor's own commit"
const DECLINED = "ICM withholding recovery not qualified from the floor's own commit; the next preparation reads"

/** History reads: all bodies, or an index hydration. */
const historyReads = (h: Fixture) => h.calls.allBodies + (h.services.rowIndex?.stats().hydrations ?? 0)
const withoutCursor = (q: ReturnType<Fixture["services"]["recoveryQualification"]>) => q && { ...q, cursor: undefined }

/** A session with real management records, settled, the stored-row index seam (changesRevision) present and,
 * unless `seed` is false, its index published, so its next management render reads through the index (P2 retains
 * only an indexed read; a seeding render's full read is never held). */
async function session(fixture: Parameters<typeof createA3Fixture>[0] = {}, seed = true) {
    const h = await createA3Fixture({ carrier: "allow", rowIndex: true,
        change: (config) => { config.tools.settings.appliedCallPlaceholders = true }, ...fixture })
    if (fixture.snapshot) { await h.prepare("msg_p2_restart"); await h.complete("msg_p2_restart", 10600); if (seed) await h.primeIndex(); return h }
    await h.prepare("msg_p2_warm"); await h.complete("msg_p2_warm", 10100)
    const state = h.state()
    state.contextAwareness.managementPhaseActive = true
    await h.stage("The primary evidence establishes the needed facts, with their rationale. ".repeat(20))
    assert.match(String(await h.execute()), /^Executed: 1 op/)
    state.contextAwareness.managementPhaseActive = false
    await h.prepare("msg_p2_settle"); await h.complete("msg_p2_settle", 10300)
    if (seed) await h.primeIndex()
    return h
}

/** A management-phase request whose new large output needs the floor, with no staged queue: the floor commits
 * withholding only. Returns what the re-preparation (the request Core prepares again) read and published. */
type Step = Awaited<ReturnType<Fixture["prepare"]>>
async function floorRequest(h: Fixture, tag: string, hooks: { beforeRender?: (h: Fixture) => Promise<void> | void; beforeFloor?: (h: Fixture) => Promise<void> | void
    /** The step whose projection the floor runs on (default: the request's own preparation). */
    step?: (h: Fixture, before: Step) => Promise<Step>
    /** The preparation Core runs again after the floor (default: this request's row, attempt 0). */
    again?: { row: string; attempt: number }
    /** Whether the request's own render is a management render (default true), and its attempt (default 0). */
    phase?: boolean; attempt?: number } = {}) {
    await h.complete(`msg_${tag}_large`, undefined, [tool(`call_${tag}`, "recoverable output ".repeat(40000))])
    h.window(40000)
    h.state().contextAwareness.managementPhaseActive = hooks.phase ?? true
    const accounting = h.services.accounting as any
    // `beforeRender` runs inside the request's preparation after its accounting refresh (the restore selection's
    // step), so before the render's read.
    const selection = h.services.prepareRestoreSelection
    if (hooks.beforeRender) h.services.prepareRestoreSelection = async (...args: Parameters<typeof selection>) => {
        h.services.prepareRestoreSelection = selection; await selection(...args); await hooks.beforeRender!(h) }
    const before = await h.prepare(`msg_${tag}_floor`, hooks.attempt ?? 0, { finish: false })
    h.services.prepareRestoreSelection = selection
    assert.equal(before.projection.overTrigger, true)
    const held = h.services.heldRecoveryCandidate(h.sid)
    await hooks.beforeFloor?.(h)
    const outcome = await h.floor(hooks.step ? await hooks.step(h, before) : before)
    assert.equal(outcome.floor.accepted, "commit", `the floor committed: ${JSON.stringify(outcome)}`)
    assert.equal(h.state().stagedOps.length, 0, "no staged queue: the commit is withholding only")
    let reads = 0
    const preRender = accounting.preRender
    accounting.preRender = async (...args: any[]) => {
        const start = historyReads(h)
        try { return await preRender(...args) } finally { reads += historyReads(h) - start }
    }
    const logsBefore = h.logs.length
    try { await h.prepare(hooks.again?.row ?? `msg_${tag}_floor`, hooks.again?.attempt ?? 0, { promote: false, finish: false }) } finally { accounting.preRender = preRender }
    const logs = h.logs.slice(logsBefore)
    assert.ok(h.state().overflowWithheldCallIds.has(`call_${tag}`), "the floor withheld the large output")
    return { held, reads, qualified: logs.some((log) => log.message === QUALIFIED),
        declined: logs.find((log) => log.message === DECLINED)?.data?.reason as string | undefined,
        qualification: h.services.recoveryQualification(h.sid), heldAfter: h.services.heldRecoveryCandidate(h.sid) }
}

/** The same scenario with P2 off: the ordinary path's qualification, read at the re-preparation. */
async function ordinary(tag: string, hooks?: Parameters<typeof floorRequest>[2]) {
    setOwnRecoveryQualificationForTests(false)
    const h = await session()
    try { return await floorRequest(h, tag, hooks) } finally { setOwnRecoveryQualificationForTests(true); await h.close() }
}

/** Updates the large output's row in place (a fresh message object, as Core decodes one per read). */
function updateLarge(h: Fixture, tag: string) {
    const target = h.core.drive.snapshot().rows.find((entry) => entry.message.id === `msg_${tag}_large`)!
    const content = (target.message as any).content.map((item: any) => item.type === "tool"
        ? { ...item, state: { ...item.state, input: { ...item.state.input, path: "p2-updated.ts" } } } : item)
    ;(target as any).message = { ...target.message, content }
}

test("D3 P2: a seeding (full-read) render never retains its read; its floor takes the ordinary recovery path", async () => {
    const h = await session()
    try {
        h.services.invalidateSelection(h.sid as any) // a lifecycle drop: the next management render seeds by a full read
        assert.equal(h.services.rowIndex!.published(h.sid as any), false, "premise: no published index, so the render seeds by a full read")
        const r = await floorRequest(h, "p2")
        assert.equal(r.held, false, "a full read is never held to prepared")
        assert.equal(r.qualified, false)
        assert.ok(r.reads > 0, "recovery read for itself (the ordinary path)")
        assert.ok(r.qualification, "and still qualified the coordinator")
    } finally { await h.close() }
})

test("D3 P2: an indexed render that misses and re-reads in full retains nothing", async () => {
    const h = await session()
    let armed = true
    plantLateReadForTests((consumer) => { if (consumer === "render" && armed) { armed = false; throw new IcmV2UnloadedBody("msg_p2_planted", "text") } })
    try {
        assert.equal(h.services.rowIndex!.published(h.sid as any), true, "premise: the render starts indexed")
        const r = await floorRequest(h, "p2")
        assert.equal(armed, false, "the planted miss fired in the render")
        assert.equal(r.held, false, "the late-miss full re-read is not held")
        assert.equal(r.qualified, false)
    } finally { plantLateReadForTests(undefined); await h.close() }
})

test("D3 P2: the floor's own first withholding qualifies recovery from the render's read, equal to the ordinary path", async () => {
    const h = await session()
    try {
        const r = await floorRequest(h, "p2")
        assert.equal(r.held, true, "the management render retained its read with an earlier capture")
        assert.equal(r.qualified, true, `qualified from the floor's own commit (declined: ${r.declined})`)
        assert.equal(r.reads, 0, "recovery read no history at the re-preparation")
        assert.equal(r.heldAfter, false, "adoption consumed the retained read")
        const o = await ordinary("p2")
        assert.ok(o.reads > 0, "calibration: the ordinary path reads history to qualify")
        assert.equal(o.qualified, false)
        assert.ok(o.qualification && r.qualification)
        assert.deepEqual(withoutCursor(r.qualification), withoutCursor(o.qualification), "the same qualification as the ordinary path")
    } finally { await h.close() }
})

test("D3 P2: a dependency row updated after the capture is redelivered, so the next pull re-reads and matches the ordinary path", async () => {
    const h = await session()
    try {
        const r = await floorRequest(h, "p2", { beforeFloor: (h) => updateLarge(h, "p2") })
        assert.equal(r.qualified, true, "qualified from the render's read")
        assert.ok(r.reads > 0, "the captured cursor redelivered the update; recovery re-read instead of trusting the stamp")
        const o = await ordinary("p2", { beforeFloor: (h) => updateLarge(h, "p2") })
        assert.deepEqual(withoutCursor(r.qualification), withoutCursor(o.qualification))
    } finally { await h.close() }
})

test("D3 P2: the capture precedes the render's read: a row updated inside that read is redelivered to recovery", async () => {
    const h = await session()
    try {
        const context = h.context as any, bodies = h.context.bodies, services = h.services as any, reconcile = services.reconcile
        let armed = false, done = false
        services.reconcile = async (...args: any[]) => { armed = true; try { return await reconcile(...args) } finally { armed = false } }
        context.bodies = (async (...args: Parameters<typeof bodies>) => {
            const result = await bodies(...args)
            if (armed && !done && args[1] !== undefined) { done = true; updateLarge(h, "p2") }
            return result
        }) as typeof bodies
        const r = await floorRequest(h, "p2")
        context.bodies = bodies; services.reconcile = reconcile
        assert.equal(done, true, "the row was updated during the render's indexed read")
        assert.equal(r.qualified, true)
        assert.ok(r.reads > 0, "an update after the capture is redelivered, so recovery re-reads")
    } finally { await h.close() }
})

for (const change of ["create", "retire"] as const) test(`D3 P2: a record ${change} after the render's read declines; recovery reads as before`, async () => {
    const h = await session()
    try {
        await h.primeIndex()
        // Commit another writer's record during the render's indexed read, right after its targeted body read (its
        // last source observation), so the floor's base includes it while the retained read does not.
        const context = h.context as any, bodies = h.context.bodies, services = h.services as any, reconcile = services.reconcile
        let armed = false, done = false
        // Armed when the request driver reconciles the event (the render runs inside it), not earlier in preRender.
        services.reconcile = async (...args: any[]) => { armed = true; try { return await reconcile(...args) } finally { armed = false } }
        context.bodies = (async (...args: Parameters<typeof bodies>) => {
            const result = await bodies(...args)
            if (armed && !done && args[1] !== undefined) {
                done = true
                const view = await h.context.view(h.sid, { presented: false })
                const record = { id: "icm_p2_foreign", kind: "replace", field: "tool.input",
                    target: { messageID: "msg_p2_large", callID: "call_p2" }, value: { path: "other.ts" },
                    meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } }
                const victim = view.records.find((entry: any) => !entry.retired && (entry.meta as any)?.kind === "applied-call")
                const batch = change === "create" ? { records: [record] } : { records: [], retire: [victim!.id] }
                const committed = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, ...batch, state: view.state } as any)
                assert.ok(committed.ok, JSON.stringify(committed))
            }
            return result
        }) as typeof bodies
        const r = await floorRequest(h, "p2")
        context.bodies = bodies; services.reconcile = reconcile
        assert.equal(done, true, "the foreign record was committed during the render's read")
        assert.equal(r.held, true)
        assert.equal(r.qualified, false)
        assert.equal(r.declined, "foreign record change")
        assert.ok(r.reads > 0, "the ordinary recovery read ran")
    } finally { await h.close() }
})
test("D3 P2: an earlier live withholding declines on the durable census even when process memory misses it", async () => {
    const h = await session()
    try {
        const first = await floorRequest(h, "p2a")
        assert.equal(first.qualified, true)
        await h.complete("msg_p2a_floor", 10500)
        // A second request: the durable-derived accounting facts show a live withholding, so the render does not
        // capture (control) ...
        const control = await floorRequest(h, "p2b")
        assert.equal(control.held, false, "control: a live withholding in the accounting facts means no capture")
        assert.equal(control.qualified, false)
        await h.complete("msg_p2b_floor", 10700)
        // ... and with process memory forced to miss them (qualification forgotten, in-memory withholding IDs cleared
        // after the preparation refreshed them), the durable census itself declines.
        h.services.forget(h.sid as any)
        await h.primeIndex() // forget dropped the index too; publish it again so the render reads through it
        const third = await floorRequest(h, "p2c", { beforeRender: () => { h.entry().accounting!.withholdingIDs = new Set() } })
        assert.equal(third.held, true, "the render captured: process memory showed no withholding")
        assert.equal(third.qualified, false)
        assert.equal(third.declined, "earlier live withholding")
    } finally { await h.close() }
})
test("D3 P2: after a restart from the stored session, an earlier live withholding never qualifies a later floor", async () => {
    const a = await session()
    let b: Fixture | undefined
    try {
        assert.equal((await floorRequest(a, "p2a")).qualified, true)
        await a.complete("msg_p2a_floor", 10500)
        b = await session({ snapshot: a.core.drive.snapshot() })
        const r = await floorRequest(b, "p2b")
        assert.equal(r.held, false, "the restarted process derives the live withholding from durable facts: no capture")
        assert.equal(r.qualified, false, `no qualification from the second floor (declined: ${r.declined})`)
    } finally { await b?.close(); await a.close() }
})

test("D3 P2: the request-prepared boundary releases a read no floor used; lifecycle releases it too", async () => {
    const h = await session()
    try {
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_p2_idle", 0, { finish: false })
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "a management render holds its read")
        await h.prepare("msg_p2_idle", 0, { promote: false })
        assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "released when the request was prepared (no floor)")
        await h.prepare("msg_p2_idle2", 0, { finish: false })
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true)
        h.services.invalidateSelection(h.sid as any)
        assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "released on lifecycle invalidation")
    } finally { await h.close() }
    assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "nothing held after disposal")
})

test("D3 review S1: a request abandoned after its render (no floor, no prepared) leaves nothing held at the next preparation", async () => {
    const h = await session()
    try {
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_p2_abandoned", 0, { finish: false })
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "premise: the management render holds its read")
        // The request fails after its render: no floor and no `prepared`. The next request is an ordinary one, so its
        // render is not a management read and cannot replace the candidate; only the preparation's entry releases it.
        h.state().contextAwareness.managementPhaseActive = false
        await h.prepare("msg_p2_next", 0, { finish: false })
        assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "released at the next preparation")
        // Control: a management render in that next request holds its own, newer read (identity-guarded release).
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_p2_next2", 0, { finish: false })
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "a newer render's read is not dropped by the release")
    } finally { await h.close() }
})

test("D3 review S3: an indexed read is retained only under the per-read cap; an index with no omissions hydrates every body", async () => {
    // A published index over a session with no management records: no omission, so the read fetches every row.
    const fresh = async () => {
        const h = await createA3Fixture({ carrier: "allow", rowIndex: true, change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
        await h.prepare("msg_p2_plain"); await h.complete("msg_p2_plain", 10100)
        await h.primeIndex()
        return h
    }
    const run = async (cap?: number) => {
        const h = await fresh()
        if (cap !== undefined) setRecoveryRetainCapForTests(cap)
        try {
            const skeletons = h.services.rowIndex!.stats().skeletonRows
            const logsBefore = h.logs.length
            const r = await floorRequest(h, "p2s3")
            const retained = h.logs.slice(logsBefore).find((log) => log.message.startsWith("ICM recovery candidate"))
            return { r, skeletons: h.services.rowIndex!.stats().skeletonRows - skeletons, retained }
        } finally { setRecoveryRetainCapForTests(undefined); await h.close() }
    }
    const under = await run()
    assert.equal(under.skeletons, 0, "premise: no omission, so the indexed read hydrated every row (no skeleton)")
    assert.equal(under.retained?.message, "ICM recovery candidate retained", "calibration: under the default cap the read is held")
    assert.equal(under.r.held, true)
    assert.equal(under.r.qualified, true, `and qualifies (declined: ${under.r.declined})`)
    const { hydratedBytes, rows, estimate } = under.retained!.data as { hydratedBytes: number; rows: number; estimate: number }
    assert.ok(hydratedBytes > 0 && rows > 0, "the read's fetched bytes and rows are measured")
    assert.equal(estimate, retainedReadEstimate(hydratedBytes, rows), "the estimate counts the fetched bodies and a skeleton a row")
    const over = await run(estimate - 1)
    assert.equal(over.retained?.message, "ICM recovery candidate not retained; its read is over the per-read cap")
    assert.equal(over.r.held, false, "over the cap nothing is held")
    assert.equal(over.r.qualified, false)
    assert.ok(over.r.reads > 0, "the floor's recovery reads for itself (the ordinary path)")
    assert.ok(over.r.qualification, "and still qualifies the coordinator")
})

// fix4 item 3: with a configurable ceiling, the per-read cap is 192 MiB or the ceiling, whichever is smaller. A read
// larger than the whole ceiling could never be reserved; it is refused, and logged, as over the per-read cap.
test("fix4: a read larger than the whole retention ceiling is refused as over the per-read cap, which is then the ceiling", async () => {
    const fresh = async () => {
        const h = await createA3Fixture({ carrier: "allow", rowIndex: true, change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
        await h.prepare("msg_p2_plain"); await h.complete("msg_p2_plain", 10100)
        await h.primeIndex()
        return h
    }
    const recovery = (h: Fixture, from: number) => h.logs.slice(from).find((log) => log.message.startsWith("ICM recovery candidate"))
    let estimate!: number
    const measure = await fresh()
    try {
        const from = measure.logs.length
        await floorRequest(measure, "p2cap1")
        const held = recovery(measure, from)
        assert.equal(held?.message, "ICM recovery candidate retained", "calibration: under the default ceiling the read is held")
        estimate = (held!.data as { estimate: number }).estimate
    } finally { await measure.close() }
    assert.ok(estimate < 192 * 1024 * 1024, "premise: the read is under the fixed 192 MiB cap")
    const budget = processRetentionBudget(), ceiling = budget.ceilingBytes
    budget.ceilingBytes = estimate - 1
    const h = await fresh()
    try {
        const from = h.logs.length
        const r = await floorRequest(h, "p2cap2")
        const refused = recovery(h, from)
        assert.equal(refused?.message, "ICM recovery candidate not retained; its read is over the per-read cap")
        assert.equal((refused!.data as { cap: number }).cap, estimate - 1, "the per-read cap is the ceiling")
        assert.equal(r.held, false, "nothing is held")
        assert.equal(budget.usedBytes, 0, "and nothing was reserved")
    } finally { budget.ceilingBytes = ceiling; await h.close() }
})

test("D3 P2 ceiling: a second session's read is refused at the process retention ceiling, and every release returns its bytes", async () => {
    const budget = processRetentionBudget(), ceiling = budget.ceilingBytes
    assert.equal(budget.usedBytes, 0, "every earlier test's held reads were returned to the process budget")
    const a = await session(), b = await session()
    try {
        a.state().contextAwareness.managementPhaseActive = true
        await a.prepare("msg_p2_ceil_a", 0, { finish: false })
        assert.equal(a.services.heldRecoveryCandidate(a.sid), true, "premise: session A holds its read")
        const held = budget.usedBytes
        assert.ok(held > 0, "A's estimate is reserved in the process budget")
        // Recheck MINOR: B's own estimate, from an identical calibration session under the default ceiling, so the
        // ceiling can admit B alone and still refuse A's held read plus B's (cumulative pressure, not one oversized read).
        const c = await session()
        let estimateC: number
        try {
            const before = c.logs.length
            const calibration = await floorRequest(c, "p2ceil")
            assert.equal(calibration.held, true, "calibration: B's geometry alone is retained under the default ceiling")
            estimateC = (c.logs.slice(before).find((log) => log.message === "ICM recovery candidate retained")!.data as { estimate: number }).estimate
            await c.prepare("msg_p2ceil_floor", 0, { promote: false })
        } finally { await c.close() }
        assert.equal(budget.usedBytes, held, "the calibration session returned its bytes")
        budget.ceilingBytes = held + estimateC - 1
        const logsBefore = b.logs.length
        const r = await floorRequest(b, "p2ceil")
        assert.equal(r.held, false, "B's read is refused at the ceiling")
        const refused = b.logs.slice(logsBefore).find((log) => log.message === "ICM recovery candidate not retained; the process retention ceiling is reached")
        assert.ok(refused)
        // Recheck MINOR: the refusal is cumulative pressure, not an individually oversized read. B alone fits.
        const { estimate: estimateB } = refused.data as { estimate: number }
        assert.ok(estimateB <= budget.ceilingBytes, "premise: B's read alone fits the ceiling")
        assert.ok(held + estimateB > budget.ceilingBytes, "premise: A's held read plus B's exceeds it")
        assert.equal(r.qualified, false)
        assert.ok(r.reads > 0, "B's floor recovers by its own read (the ordinary path)")
        assert.ok(r.qualification, "and still qualifies")
        assert.equal(budget.usedBytes, held, "the refused read reserved nothing")
        await a.prepare("msg_p2_ceil_a", 0, { promote: false })
        assert.equal(budget.usedBytes, 0, "A's prepared returned its bytes")
        // Control: with the room back (same ceiling), a new management render is held again.
        await a.complete("msg_p2_ceil_a", 10500)
        await a.prepare("msg_p2_ceil_a2", 0, { finish: false })
        assert.equal(a.services.heldRecoveryCandidate(a.sid), true, "under the ceiling a read is held again")
        assert.ok(budget.usedBytes > 0)
    } finally { budget.ceilingBytes = ceiling; await b.close(); await a.close() }
    assert.equal(budget.usedBytes, 0, "disposal returned every held read's bytes")
})

test("D3 recheck R0: overlapping renders of one session never orphan a reservation", async () => {
    const budget = processRetentionBudget()
    assert.equal(budget.usedBytes, 0, "every earlier test's held reads were returned to the process budget")
    const h = await session()
    try {
        h.state().contextAwareness.managementPhaseActive = true
        // Two renders of the same session overlap, as a deferred tool capture replaying outside the context queue
        // can: both start (each drops the then-held candidate, none) before either publishes.
        const services = h.services as any, reconcile = services.reconcile
        let overlapped = false
        services.reconcile = async (...args: any[]) => {
            services.reconcile = reconcile
            overlapped = true
            const [first] = await Promise.all([reconcile(...args), reconcile(...args)])
            return first
        }
        const logsBefore = h.logs.length
        try { await h.prepare("msg_p2_r0", 0, { finish: false }) } finally { services.reconcile = reconcile }
        assert.equal(overlapped, true)
        const retained = h.logs.slice(logsBefore).filter((log) => log.message === "ICM recovery candidate retained")
        assert.equal(retained.length, 2, "premise: both overlapping renders reserved and published a read")
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true)
        assert.equal(budget.usedBytes, (retained.at(-1)!.data as { estimate: number }).estimate,
            "only the read that is held stays charged: the replaced one returned its bytes")
        h.services.invalidateSelection(h.sid)
        assert.equal(h.services.heldRecoveryCandidate(h.sid), false)
        assert.equal(budget.usedBytes, 0, "after every candidate is dropped, nothing stays charged")
    } finally { await h.close() }
    assert.equal(budget.usedBytes, 0)
})

test("D3 P2 measure: the retained-read estimate tracks the A4 heap probe within 15%", () => {
    // Held minus released heap at the floor request's management render (untimed heap probe, Core 15a754f4).
    // g5k and g20k calibrated the two terms; g1k (24.1 MB fetched over 1,080 rows) is the out-of-sample check.
    const probe = [
        { at: "g1k", hydratedBytes: 24_068_260, rows: 1_080, held: 13_518_956 },
        { at: "g5k", hydratedBytes: 77_463_978, rows: 5_164, held: 58_073_497 },
        { at: "g20k", hydratedBytes: 82_017_022, rows: 20_428, held: 142_636_982 },
    ]
    for (const point of probe) {
        const ratio = retainedReadEstimate(point.hydratedBytes, point.rows) / point.held
        assert.ok(Math.abs(ratio - 1) <= 0.15, `${point.at}: estimate/held ${ratio.toFixed(3)}`)
    }
})

test("D3 review S2: recovery that owes a retirement (the own target's parent absent from the retained read) declines", () => {
    const logs: Array<{ message: string; data: any }> = []
    const logger: any = { forSession: () => logger, debug: (message: string, data: any) => logs.push({ message, data }), info() {}, warn() {}, error() {} }
    const own = { id: "icm_wh_own", createdSeq: 9, kind: "replace", meta: { v: ICM_RECORD_META_VERSION, kind: "withholding" },
        record: { id: "icm_wh_own", kind: "replace", field: "tool.output", target: { messageID: "msg_big", callID: "call_big" },
            value: "withheld", recoverable: true, meta: { v: ICM_RECORD_META_VERSION, kind: "withholding" } } }
    const slot: any = { accounting: { expectedRevision: 9, recordRevision: 9 }, policy: createSessionState() }
    const recovery = createWithholdingRecovery({ context: {} as any, config: deepCloneConfig(defaultConfig), logger,
        getSlot: () => slot, value: (async () => { throw new Error("unused") }) as any, changed() {} })
    const earlier = { revision: 8, owner: "icm", enrolledSeq: 1, fork: null, rows: [], commits: [] }
    // The retained read maps no message: the own withholding's parent is absent, so the recovery plan retires it.
    const candidate: any = { slot, captured: "log:1", model: { providerID: "p", id: "m" }, origin: { assistantMessageID: "msg_req", attempt: 0 },
        read: { lateMiss: () => false, basis: { revision: 8, handoverBoundary: null, view: { ...earlier, records: [] },
            mapped: { messages: [], rowByID: new Map(), bySeq: new Map(), shells: new Map() }, policyGraph: { graph: slot.policy.outputAuthority, regions: slot.policy.manage.regionRevisions } } } }
    recovery.qualifyOwn("ses_p2_owed" as any, 9, { ...earlier, revision: 9, records: [own] } as any,
        { created: new Set(["icm_wh_own"]), retired: new Set(), records: [own.record as any] }, candidate, { assistantMessageID: "msg_req", attempt: 0 })
    assert.equal(logs.find((log) => log.message === DECLINED)?.data?.reason, "recovery owed")
    assert.equal(logs.some((log) => log.message === QUALIFIED), false)
    assert.equal(recovery.qualification("ses_p2_owed"), undefined, "nothing published")
})

test("D3 P2: the census declines an earlier live callback-region withholding that no mapped row or graph shows", () => {
    const logs: Array<{ message: string; data: any }> = []
    const logger: any = { forSession: () => logger, debug: (message: string, data: any) => logs.push({ message, data }), info() {}, warn() {}, error() {} }
    const live = (id: string, createdSeq: number, target: object, field: string) => ({ id, createdSeq, kind: "replace",
        meta: { v: ICM_RECORD_META_VERSION, kind: "withholding" },
        record: { id, kind: "replace", field, target, value: "withheld", recoverable: true, meta: { v: ICM_RECORD_META_VERSION, kind: "withholding" } } })
    const ownRecord = live("icm_wh_own", 9, { messageID: "msg_big", callID: "call_big" }, "tool.output")
    const callback = live("icm_wh_callback", 3, { messageID: "msg_callback", ordinal: 0 }, "text")
    const slot: any = { accounting: { expectedRevision: 9, recordRevision: 9 }, policy: {} }
    const recovery = createWithholdingRecovery({ context: {} as any, config: deepCloneConfig(defaultConfig), logger,
        getSlot: () => slot, value: (async () => { throw new Error("unused") }) as any, changed() {} })
    const earlier = { revision: 8, owner: "icm", enrolledSeq: 1, fork: null, rows: [], commits: [] }
    const candidate: any = { slot, captured: "log:1", model: { providerID: "p", id: "m" }, origin: { assistantMessageID: "msg_req", attempt: 0 },
        read: { lateMiss: () => false, basis: { revision: 8, handoverBoundary: null, view: { ...earlier, records: [] },
            mapped: { messages: [], rowByID: new Map(), bySeq: new Map(), shells: new Map() }, policyGraph: { graph: {}, regions: {} } } } }
    const reason = (records: object[]) => {
        logs.length = 0
        recovery.qualifyOwn("ses_p2_unit" as any, 9, { ...earlier, revision: 9, records } as any,
            { created: new Set(["icm_wh_own"]), retired: new Set(), records: [ownRecord.record as any] }, candidate, { assistantMessageID: "msg_req", attempt: 0 })
        return logs.find((log) => log.message === DECLINED)?.data?.reason
    }
    assert.equal(reason([callback, ownRecord]), "earlier live withholding")
    assert.notEqual(reason([ownRecord]), "earlier live withholding", "control: the own record alone passes the census")
    assert.equal(reason([{ ...callback, meta: undefined, record: { ...callback.record, meta: undefined } }, ownRecord]), "unproved record kind")
})

/** Captures the real render's arguments (the services' reconcile) for replays, and optionally replays it right after
 * the first render under another request's assistant row, as a deferred tool capture outside the context queue can. */
function captureRender(h: Fixture, replayAs?: string) {
    const services = h.services as any, reconcile = services.reconcile
    let args: any[] | undefined
    const event = (assistantMessageID: string) => ({ ...args![0], assistantMessageID })
    // A render of another request's hook: that hook begins (recheck R3.1: releasing what the session held), then renders.
    const replay = (ev: any) => { h.services.beginContext(ev); return reconcile(ev, ...args!.slice(1)) }
    services.reconcile = async (...call: any[]) => {
        const first = args === undefined
        args ??= call
        const result = await reconcile(...call)
        if (first && replayAs) await replay(event(replayAs))
        return result
    }
    return {
        event,
        /** A render of `ev` WITHOUT its hook beginning (an abandoned or late render of an earlier hook). */
        render: (ev: any) => reconcile(ev, ...args!.slice(1)),
        replay: (assistantMessageID: string) => replay(event(assistantMessageID)),
        restore: () => { services.reconcile = reconcile },
    }
}

test("D3 recheck R3: another request's retained read never qualifies this request's floor receipt (both orders)", async () => {
    const budget = processRetentionBudget()
    for (const order of ["before-project", "after-project"] as const) {
        assert.equal(budget.usedBytes, 0, `${order}: nothing charged at start`)
        const h = await session()
        // B's render (another assistant row of the same session, model and record revision) replaces A's read
        // either before A's project binds it, or after (before A's floor).
        const render = captureRender(h, order === "before-project" ? "msg_r3_other" : undefined)
        try {
            const logsBefore = h.logs.length
            const r = await floorRequest(h, "r3", { beforeFloor: order === "after-project" ? () => render.replay("msg_r3_other") : undefined })
            const retained = h.logs.slice(logsBefore).filter((log) => log.message === "ICM recovery candidate retained")
            assert.equal(retained.length, 2, `${order}: premise: both A's and B's renders retained a read`)
            assert.equal(r.held, true)
            assert.equal(r.qualified, false, `${order}: B's read with A's receipt does not qualify`)
            assert.equal(r.declined, "foreign request")
            assert.ok(r.reads > 0, `${order}: recovery reads for itself (the ordinary path)`)
            assert.ok(r.qualification, `${order}: and still qualifies the coordinator`)
            assert.equal(r.heldAfter, false, `${order}: adoption consumed (and released) the foreign read`)
        } finally { render.restore(); await h.close() }
        assert.equal(budget.usedBytes, 0, `${order}: every reservation returned`)
    }
})

test("D3 recheck R3: a held read bound to one preparation never qualifies another attempt's or a later row's floor", async () => {
    const budget = processRetentionBudget()
    const frame = (assistantMessageID: string, attempt: number) => async (h: Fixture, before: Step): Promise<Step> => {
        // Core prepares this request again (another attempt) or a later round (a new assistant row) without a new
        // render, so the held read is still the first preparation's, bound to (msg_r3a_floor, 0) at its project.
        const projection = await h.core.drive.project({ ...before.f, revision: h.core.drive.snapshot().revision,
            assistantMessageID: assistantMessageID as any, attempt, request: before.request, sources: before.sources })
        assert.ok(projection, "the other preparation projected")
        return { ...before, projection }
    }
    for (const arm of ["other-attempt", "new-row"] as const) {
        const h = await session()
        try {
            const r = await floorRequest(h, "r3a", arm === "other-attempt"
                ? { step: frame("msg_r3a_floor", 1), again: { row: "msg_r3a_floor", attempt: 1 } }
                : { step: frame("msg_r3a_next", 0), again: { row: "msg_r3a_next", attempt: 0 } })
            assert.equal(r.held, true, `${arm}: premise: the first preparation's read is held`)
            assert.equal(r.qualified, false, `${arm}: a read bound to another preparation does not qualify`)
            assert.equal(r.declined, "foreign request")
            assert.ok(r.reads > 0 && r.qualification, `${arm}: the ordinary path qualifies instead`)
            assert.equal(r.heldAfter, false)
        } finally { await h.close() }
        assert.equal(budget.usedBytes, 0, `${arm}: every reservation returned`)
    }
})
test("D3 recheck R3.1: a read A/0's render took never reaches A/1's project: every context hook releases the held read", async () => {
    const budget = processRetentionBudget()
    const h = await session()
    const render = captureRender(h)
    try {
        // One management render, to capture real render arguments (its own read is released by the next hook).
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_r31_warm", 0, { finish: false }); await h.complete("msg_r31_warm", 10700)
        const logsBefore = h.logs.length
        // The reviewer's case: A/0's hook began and rendered (an unbound read of row A) and its load ended before its
        // project. A/1 is then prepared with an ordinary render that takes no read of its own, so if A/0's read were
        // still held, A/1's project would be the first to meet it.
        const r = await floorRequest(h, "r31", { phase: false, attempt: 1, again: { row: "msg_r31_floor", attempt: 1 },
            beforeRender: async (h) => {
                h.state().contextAwareness.managementPhaseActive = true
                await render.replay("msg_r31_floor")
                h.state().contextAwareness.managementPhaseActive = false
                assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "premise: A/0's read is held when A/1's hook begins")
            } })
        const retained = h.logs.slice(logsBefore).filter((log) => log.message === "ICM recovery candidate retained")
        assert.equal(retained.length, 1, "premise: only A/0's render retained a read")
        assert.equal(r.held, false, "A/1's hook released A/0's read before A/1's project")
        assert.equal(r.qualified, false, "so A/1's floor never qualifies from A/0's read")
        assert.ok(r.reads > 0 && r.qualification, "recovery reads for itself (the ordinary path)")
    } finally { render.restore(); await h.close() }
    assert.equal(budget.usedBytes, 0)
})

test("D3 recheck R3.1: a render that finishes after a newer context hook began publishes nothing", async () => {
    const budget = processRetentionBudget()
    const h = await session()
    const render = captureRender(h)
    try {
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_r31b_warm", 0, { finish: false }); await h.complete("msg_r31b_warm", 10700)
        const old = render.event("msg_r31b_old"), newer = render.event("msg_r31b_new")
        h.services.beginContext(old)
        const pending = render.render(old) // the old hook's render, still running (an abandoned load's is not cancelled)
        h.services.beginContext(newer)     // a newer hook begins before it finishes
        await pending
        assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "the late render did not publish past the newer hook")
        // Control: the same render while its own hook is current publishes.
        await render.render(newer)
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "a render of the current hook still holds its read")
    } finally { render.restore(); await h.close() }
    assert.equal(budget.usedBytes, 0)
})
test("D3 recheck R1: settlement releases only the read it saw: a newer read published during settlement stays held; a failed settlement releases its own", async () => {
    const budget = processRetentionBudget()
    assert.equal(budget.usedBytes, 0)
    for (const arm of ["newer", "throws"] as const) {
        const h = await session()
        const render = captureRender(h)
        let entered!: () => void, resume!: () => void
        const reached = new Promise<void>((done) => { entered = done }), gate = new Promise<void>((done) => { resume = done })
        try {
            h.state().contextAwareness.managementPhaseActive = true
            const a = await h.prepare("msg_r1_a", 0, { finish: false })
            assert.equal(h.services.heldRecoveryCandidate(h.sid), true, `${arm}: premise: A's read is held`)
            const heldA = budget.usedBytes
            plantSettleForTests(async () => { entered(); if (arm === "throws") throw new Error("planted settlement failure"); await gate })
            const settling = h.services.settle!(a.f)
            await reached
            if (arm === "throws") {
                await assert.rejects(settling, /planted settlement failure/)
                assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "a failed settlement releases the read it saw")
                assert.equal(budget.usedBytes, 0)
                continue
            }
            // While settlement is suspended, a newer render of this session publishes B (releasing A).
            const logsBefore = h.logs.length
            await render.replay("msg_r1_b")
            const retainedB = h.logs.slice(logsBefore).find((log) => log.message === "ICM recovery candidate retained")
            assert.ok(retainedB, "premise: B's render retained its read")
            const estimateB = (retainedB.data as { estimate: number }).estimate
            assert.ok(heldA > 0 && budget.usedBytes === estimateB, "A's bytes were returned and B's are charged")
            resume()
            await settling
            assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "settlement did not release B, a read it never saw")
            assert.equal(budget.usedBytes, estimateB, "and B stays charged")
        } finally { plantSettleForTests(undefined); resume(); render.restore(); await h.close() }
        assert.equal(budget.usedBytes, 0, `${arm}: disposal returned every reservation`)
    }
})

/** A collectable-or-not witness: `--expose-gc` set at runtime, gc reached through a fresh context. */
function collector() {
    v8.setFlagsFromString("--expose-gc")
    return vm.runInNewContext("gc") as () => void
}
test("D3 recheck R4: the current-hook marker holds no event: a large event stays collectable; prepared ends the hook; an unowned session stores nothing", async () => {
    const gc = collector()
    // deref() keeps its target for the current job, so collect across jobs without dereferencing.
    const collect = async () => { for (let i = 0; i < 3; i++) { await new Promise((done) => setTimeout(done, 10)); gc() } }
    const h = await session()
    try {
        // A large event, referenced only by the hook marker once this function returns.
        const begin = (assistantMessageID: string, sessionID: string = h.sid) => {
            const event = { sessionID, assistantMessageID, agent: "build", model: undefined, notices: { requestOnly: "allow", source: "user" },
                tools: {}, system: [], tail: [], messages: [{ role: "user", content: [{ type: "text", text: "large preimage ".repeat(250_000) }] }] }
            h.services.beginContext(event as any)
            return new WeakRef(event)
        }
        const large = begin("msg_r4_large")
        assert.equal(typeof h.services.currentContextHook(h.sid), "number", "premise: the hook began and is current")
        await collect()
        assert.equal(large.deref(), undefined, "the current hook's event (and its messages) is not retained")
        assert.equal(typeof h.services.currentContextHook(h.sid), "number", "while the body-free marker stays current")
        // A real request: its hook begins and its `prepared` ends it.
        await h.prepare("msg_r4_open", 0, { finish: false })
        assert.equal(typeof h.services.currentContextHook(h.sid), "number", "an unprepared request's hook is current")
        await h.complete("msg_r4_open", 10800)
        await h.prepare("msg_r4_done")
        assert.equal(h.services.currentContextHook(h.sid), undefined, "prepared ended the hook")
        // A session ICM does not own keeps nothing.
        const native = begin("msg_r4_native", "ses_r4_native")
        assert.equal(h.services.currentContextHook("ses_r4_native" as typeof h.sid), undefined, "no marker for a session without an ICM entry")
        await collect()
        assert.equal(native.deref(), undefined)
    } finally { await h.close() }
})
test("D3 recheck 4 SH1: a stale render never releases the read a newer hook's render holds", async () => {
    const budget = processRetentionBudget()
    const h = await session()
    const render = captureRender(h)
    try {
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_sh1_warm", 0, { finish: false }); await h.complete("msg_sh1_warm", 10700)
        const old = render.event("msg_sh1_old"), newer = render.event("msg_sh1_new")
        h.services.beginContext(old)
        h.services.beginContext(newer)
        await render.render(newer)
        assert.equal(h.services.heldRecoveryOrigin(h.sid), "msg_sh1_new", "premise: the newer hook's render holds its read")
        const charged = budget.usedBytes, logsBefore = h.logs.length
        // The older hook's render reaches its read entry only now, after B holds its read.
        await render.render(old)
        assert.equal(h.services.heldRecoveryOrigin(h.sid), "msg_sh1_new", "the stale render left the newer read in place")
        assert.equal(budget.usedBytes, charged, "and its reservation charged")
        assert.ok(h.logs.slice(logsBefore).some((log) => log.message === "ICM recovery candidate not retained" &&
            (log.data as { reason?: string })?.reason === "stale context hook"), "the stale render published nothing, with its reason")
    } finally { render.restore(); await h.close() }
    assert.equal(budget.usedBytes, 0)
})
test("D3 recheck 4 SH2: every release and decline names its reason", async () => {
    const h = await session()
    try {
        const r = await floorRequest(h, "sh2", { beforeFloor: (h) => {
            // A newer hook of this session begins between the render and the floor's adoption.
            h.services.beginContext({ sessionID: h.sid, assistantMessageID: "msg_sh2_hook" } as any)
        } })
        assert.equal(r.held, true, "premise: the floor request's render held its read")
        const released = h.logs.filter((log) => log.message === "ICM recovery candidate released").map((log) => (log.data as { reason: string }).reason)
        assert.ok(released.includes("released-by-hook-entry"), `the hook entry's release is named: ${released}`)
        assert.equal(r.qualified, false)
        assert.equal(r.declined, "no retained read", "the floor's commit found no read, and says so")
        assert.ok(r.reads > 0 && r.qualification, "recovery took the ordinary path")
    } finally { await h.close() }
})
test("D3 recheck R4: a render whose hook never began, after the last hook ended at prepared, publishes nothing", async () => {
    const budget = processRetentionBudget()
    const h = await session()
    const render = captureRender(h)
    try {
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_r4b_warm", 0, { finish: false }); await h.complete("msg_r4b_warm", 10700)
        await h.prepare("msg_r4b_done"); await h.complete("msg_r4b_done", 10800)
        assert.equal(h.services.currentContextHook(h.sid), undefined, "premise: prepared ended the last hook")
        h.state().contextAwareness.managementPhaseActive = true
        const never = render.event("msg_r4b_never")
        await render.render(never) // no hook began for it: two missing markers are not an admitted hook
        assert.equal(h.services.heldRecoveryCandidate(h.sid), false, "a render without a current hook publishes nothing")
        h.services.beginContext(never)
        await render.render(never)
        assert.equal(h.services.heldRecoveryCandidate(h.sid), true, "control: the same render once its hook began holds its read")
    } finally { render.restore(); await h.close() }
    assert.equal(budget.usedBytes, 0)
})