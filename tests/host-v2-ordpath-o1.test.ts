/** Ordinary-path cost lane (O1): a newly observed own notice receipt records that its stored row exists,
 * not its seq, and revert decides it by reading that row after Core's deletion. The reference is the seq
 * rule itself: the same run with every present receipt's seq filled from Core's metadata view (what the
 * removed per-request view read supplied) reverts through the unchanged seq branch. Real assembly, real
 * owner and the C0 fake throughout (A3 fixture). Premise (Core b31af261 session/projector.ts
 * RevertEvent.Committed): rows leave a live session only by revert, as the suffix seq >= boundary, and the
 * owner's revert event is delivered after that deletion (acf/context/hooks.ts, from the committed stream). */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
// Core's own exported contract (C0 pin), not ICM's owner-contract mirror: the canary must see Core change.
import type { LifecycleEvent } from "../.c0/packages/plugin/src/promise/acf-context"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
const REQUESTS = 8

/** Eleven ordinary refuse-carrier requests: optimize checkpoints store notices, the next requests show
 * them. Durable prior-capacity history (as the F3 tests set it) adds the reset-availability notice, so two
 * retained stored receipts sit at different seqs: a boundary between them must keep one and re-arm one. */
async function run(variant: "presence" | "seq" | "unrecorded" = "presence") {
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: 10000 })
    // The state a failed receipt-row read leaves (no row recorded), as a failed view used to.
    if (variant === "unrecorded") h.runtime.driver.observeReceiptPresence = () => {}
    let total = 10000
    for (let i = 1; i <= 11; i++) {
        if (i === 4) {
            const view = await h.core.domain.view(h.sid, { presented: false })
            assert.equal((await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" }, records: [],
                state: encodeIcmV2State({ ...decodeIcmV2State(view.state), activated: true, capacityManagementOccurred: true }) })).ok, true)
            await h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid })
        }
        const id = `msg_ord_${i}`
        await h.prepare(id)
        total += 4000
        await h.complete(id, total, [{ type: "text", text: `work ${i}` }], { finish: "stop" })
    }
    return { h, total }
}
const receiptRows = (h: Fixture) => {
    const ids = new Set(h.runtime.driver.receipts(h.sid).map((receipt) => receipt.id))
    return h.core.drive.snapshot().rows.filter((row) => ids.has(row.message.id))
}
/** Revert at `boundary`, then one more request: what the driver keeps, the cadence state, and the notices composed next. */
async function revertOutcome(variant: "presence" | "seq" | "unrecorded", boundary: (h: Fixture) => number, fail = false) {
    const { h, total } = await run(variant)
    try {
        if (variant === "seq") h.runtime.driver.observeReceiptRows(h.sid, (await h.core.domain.view(h.sid, { presented: false })).rows)
        const before = h.runtime.driver.receipts(h.sid)
        const reads: string[][] = []
        const bodies = h.core.domain.bodies
        let failNext = fail
        Object.assign(h.core.domain, { bodies: (async (...args: Parameters<typeof bodies>) => {
            if (failNext) { failNext = false; throw new Error("receipt rows unavailable") }
            reads.push([...(args[1] ?? [])])
            return bodies(...args)
        }) as typeof bodies })
        const at = boundary(h)
        await h.core.drive.revert(at)
        Object.assign(h.core.domain, { bodies })
        assert.equal(h.core.drive.status().status, "active", "the revert hook stayed inside Core's lifecycle contract")
        const policy = h.entry().policy!
        const kept = h.runtime.driver.receipts(h.sid).map(({ id, kind }) => ({ id, kind })).sort((a, b) => a.id.localeCompare(b.id))
        const state = { kept, delivery: structuredClone(policy.noticeDelivery), resetNoticeShown: policy.resetNoticeShown,
            persistPending: policy.persistPending, persistPendingReason: policy.persistPendingReason }
        const writes = h.writes.length
        await h.prepare("msg_after")
        await h.complete("msg_after", total + 4000, [{ type: "text", text: "after" }], { finish: "stop" })
        return { state, after: h.writes.slice(writes).map(({ key, text }) => ({ key, text })), before, reads, at,
            warned: h.logs.some((log) => log.message.includes("receipt rows unavailable at revert")) }
    } finally { await h.close() }
}

test("O1: steady ordinary requests read no metadata view at the receipt or policy-event sites", async () => {
    let step = "setup"
    const sites = new Map<string, number>()
    // The view counted by caller: the first frame under lib/host/v2.
    const counted = await (async () => {
        const fixture = await createA3Fixture({ carrier: "refuse", initialTotal: 10000 })
        const view = fixture.core.domain.view
        const site = () => (new Error().stack ?? "").split("\n").slice(2).find((line) => /lib[\\/]host[\\/]v2[\\/]/.test(line))
            ?.replace(/^.*lib[\\/]host[\\/]v2[\\/]([\w-]+\.ts).*$/, "$1") ?? "other"
        Object.assign(fixture.core.domain, { view: (async (...args: Parameters<typeof view>) => {
            const key = `${step} ${site()}`
            sites.set(key, (sites.get(key) ?? 0) + 1)
            return view(...args)
        }) as typeof view })
        let total = 10000
        try {
            for (let i = 1; i <= REQUESTS; i++) {
                step = `r${i}`
                await fixture.prepare(`msg_ord_${i}`)
                total += 4000
                await fixture.complete(`msg_ord_${i}`, total, [{ type: "text", text: `work ${i}` }], { finish: "stop" })
            }
            return { writes: fixture.writes.length, receipts: fixture.runtime.driver.receipts(fixture.sid) }
        } finally { await fixture.close() }
    })()
    assert.ok(counted.writes >= 2, "checkpoints stored notices, so the receipt site had work to do")
    assert.ok(counted.receipts.some((receipt) => receipt.rowSeen && receipt.seq === undefined),
        "a stored own receipt was newly observed and recorded during the run")
    const at = (file: string) => [...sites].filter(([key]) => key.endsWith(` ${file}`)).map(([key, n]) => `${key.split(" ")[0]}:${n}`)
    assert.deepEqual(at("observation.ts"), [], "the receipt site reads no metadata view")
    assert.deepEqual(at("policy-event.ts"), ["r1:1"], "the policy-event writer reads once, for the basis it does not yet hold")
})

test("O1 differential: revert keeps and re-arms exactly what the seq rule does, at every boundary around the receipt rows", async (t) => {
    // The boundaries come from one run; every run is the same deterministic sequence.
    const { h } = await run()
    const rows = h.core.drive.snapshot().rows
    const notices = receiptRows(h)
    const recorded = h.runtime.driver.receipts(h.sid).filter((receipt) => receipt.rowSeen && receipt.seq === undefined)
    const clock = h.core.drive.snapshot().clock
    await h.close()
    assert.ok(notices.length >= 2 && recorded.length >= 2, `the run leaves two recorded stored receipts (${notices.length}, ${recorded.length})`)
    assert.notEqual(notices[0]!.seq, notices[1]!.seq)
    const boundaries = new Set<number>([clock + 1, rows[0]!.seq])
    for (const notice of notices) {
        boundaries.add(notice.seq)
        const next = rows.find((row) => row.seq > notice.seq)
        if (next) boundaries.add(next.seq)
        const previous = rows.findLast((row) => row.seq < notice.seq)
        if (previous) boundaries.add(previous.seq)
    }
    const seen = new Set<string>()
    for (const boundary of [...boundaries].sort((a, b) => a - b)) {
        const presence = await revertOutcome("presence", () => boundary)
        const seq = await revertOutcome("seq", () => boundary)
        assert.deepEqual(presence.state, seq.state, `boundary ${boundary}: same receipts, cadence and persistence`)
        assert.deepEqual(presence.after, seq.after, `boundary ${boundary}: the next request composes the same notices`)
        // Revert's read is the hook's first; the reaction's own seed reads follow in both runs.
        const decided = presence.before.filter((receipt) => receipt.rowSeen && receipt.seq === undefined).map((receipt) => receipt.id).sort()
        assert.deepEqual([...presence.reads[0]!].sort(), decided, `boundary ${boundary}: one read of exactly the recorded receipts' rows`)
        assert.deepEqual(presence.reads.slice(1), seq.reads, `boundary ${boundary}: no other read differs from the seq reference`)
        t.diagnostic(`boundary ${boundary}: rows ${notices.map((row) => `${row.message.id}@${row.seq}`).join(",")} kept ${presence.state.kept.map((item) => item.id).join(",") || "-"}`)
        for (const { id } of presence.state.kept) seen.add(`kept ${id}`)
        for (const receipt of presence.before) if (!presence.state.kept.some((kept) => kept.id === receipt.id)) seen.add(`removed ${receipt.id}`)
    }
    // Discrimination: each recorded receipt was both kept (boundary after it) and removed (boundary at it).
    for (const receipt of recorded) {
        assert.ok(seen.has(`kept ${receipt.id}`), `${receipt.id} survives a revert after its row`)
        assert.ok(seen.has(`removed ${receipt.id}`), `${receipt.id} is re-armed by a revert at its row`)
    }
})

test("O1: a failed receipt-row read at revert re-arms those receipts, as an unread seq always has", async () => {
    // A revert that deletes no row: the recorded receipts survive, so only the failed read can re-arm them.
    const failed = await revertOutcome("presence", (h) => h.core.drive.snapshot().clock + 1, true)
    const unrecorded = await revertOutcome("unrecorded", (h) => h.core.drive.snapshot().clock + 1)
    const kept = await revertOutcome("presence", (h) => h.core.drive.snapshot().clock + 1)
    assert.equal(failed.warned, true)
    assert.deepEqual(failed.state, unrecorded.state, "the failed read leaves what no recorded row leaves")
    assert.deepEqual(failed.after, unrecorded.after)
    assert.notDeepEqual(failed.state.kept, kept.state.kept, "discrimination: a successful read keeps them")
})

test("O1: the revert decision is applied before the owner's lifecycle hook returns, even when the row read is slow", async () => {
    // Otherwise Core can run the next preparation against receipts the revert already invalidated.
    const { h } = await run()
    try {
        const notice = receiptRows(h).at(-1)!
        const bodies = h.core.domain.bodies
        Object.assign(h.core.domain, { bodies: (async (...args: Parameters<typeof bodies>) => {
            if (args[1]?.includes(notice.message.id as never)) await new Promise((done) => setTimeout(done, 30))
            return bodies(...args)
        }) as typeof bodies })
        await h.core.drive.revert(notice.seq)
        assert.equal(h.runtime.driver.receipts(h.sid).some((receipt) => receipt.id === notice.message.id), false,
            "the reverted receipt is gone when Core's revert delivery completes")
    } finally { await h.close() }
})

test("O1 premise canary: in Core's contract fake rows leave only by revert, as the suffix, before the owner's revert event", async () => {
    const { h, total } = await run()
    try {
        const ids = () => h.core.drive.snapshot().rows.map((row) => `${row.seq}:${row.message.id}`)
        const expectUnchanged = async (name: string, operation: () => Promise<unknown> | unknown) => {
            const before = ids()
            await operation()
            const after = new Set(ids())
            assert.deepEqual(before.filter((id) => !after.has(id)), [], `${name} removes no stored row`)
        }
        await expectUnchanged("an ordinary request", async () => {
            await h.prepare("msg_canary")
            await h.complete("msg_canary", total + 4000, [{ type: "text", text: "canary" }], { finish: "stop" })
        })
        await expectUnchanged("a retirement", () => h.core.drive.retire([]))
        const assistant = h.core.drive.snapshot().rows.findLast((row) => row.message.type === "assistant")!
        await expectUnchanged("a reopened assistant", () => h.core.drive.reopen(assistant.message.id))
        await expectUnchanged("a fork of the session", () => h.core.drive.fork({ sessionID: "ses_canary_child" as any,
            eventID: "evt_canary", through: h.core.drive.snapshot().rows.at(-1)!.seq } as any))
        // At the owner's revert event the suffix is already gone and nothing else is.
        const notice = receiptRows(h)[0]!
        const delivered: { boundary: number; rows: string[] }[] = []
        const revert = h.runtime.driver.revert
        h.runtime.driver.revert = (event) => { delivered.push({ boundary: event.boundary, rows: ids() }); return revert(event) }
        const before = h.core.drive.snapshot().rows
        await h.core.drive.revert(notice.seq)
        h.runtime.driver.revert = revert
        assert.deepEqual(delivered.map((item) => item.boundary), [notice.seq], "one revert event, at the normalized boundary")
        assert.deepEqual(delivered[0]!.rows, before.filter((row) => row.seq < notice.seq).map((row) => `${row.seq}:${row.message.id}`),
            "the owner sees exactly the rows below the boundary")
    } finally { await h.close() }
})

/** Type canary: a new lifecycle kind from Core fails typecheck here, so O1's premise is reviewed for it. */
export function lifecycleRowEffect(event: LifecycleEvent): "deletes the suffix seq >= boundary" | "deletes no row" {
    switch (event.type) {
        case "revert": return "deletes the suffix seq >= boundary"
        case "fork": case "retired": case "import": case "reconcile": return "deletes no row"
        default: { const unreviewed: never = event; return unreviewed }
    }
}
