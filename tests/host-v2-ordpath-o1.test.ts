/** Ordinary-path cost lane (O1): a newly observed own notice receipt records that its stored row exists,
 * not its seq, and revert decides it by reading that row after Core's deletion. The reference is the seq
 * rule itself: the same run with every present receipt's seq filled from Core's metadata view (what the
 * removed per-request view read supplied) reverts through the unchanged seq branch. Real assembly, real
 * owner and the C0 fake throughout (A3 fixture). Premise (Core fa5d4c56 session/projector.ts
 * RevertEvent.Committed): rows leave a live session only by revert, as the suffix seq >= boundary, and the
 * owner's revert event is delivered after that deletion (acf/context/hooks.ts, from the committed stream). */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
// Core's own exported contract (C0 pin), not ICM's owner-contract mirror: the canary must see Core change.
import type { LifecycleEvent } from "../.c0/packages/plugin/src/promise/acf-context"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { handleInitManagement } from "../lib/commands/init-management"
import { assertIcmReady, awaitIcmApplication, beginIcmApplication, holdIcmReceiptDecision, icmApplicationRunning,
    settleIcmReceiptDecision } from "../lib/host/v2/state-commit"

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
    // The view counted by caller: the first frame under lib/host/v2 past the pass-through handover observation, which
    // every Core view ICM reads now crosses (CP-ctx-103 R6).
    const counted = await (async () => {
        const fixture = await createA3Fixture({ carrier: "refuse", initialTotal: 10000 })
        const view = fixture.core.domain.view
        const site = () => (new Error().stack ?? "").split("\n").slice(2).find((line) => /lib[\\/]host[\\/]v2[\\/]/.test(line) &&
            !/lib[\\/]host[\\/]v2[\\/]handover\.ts/.test(line))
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

/** Review F1 (Associate-GPT, 2026-11-06T14-22 lane review; its reproducer,
 * extended to three read schedules). Core delivers lifecycle from its own subscription and does not join an
 * in-flight callback before the next preparation (acf/context/hooks.ts:60-84, prepare.ts:96-110), so a resumed
 * preparation can overlap the warm revert's receipt read. Real producers: an earned optimize checkpoint, the
 * actual init-management command, a staged compression whose author precedes the management notice, five
 * ordinary steps toward the sunset. The seq reference decides synchronously from Core's metadata seq and holds
 * the owner at the same pre-reaction point; it is the unchanged boundary rule, not a copy of presence. */
type ReadSchedule = "held" | "during" | "fail"
async function overlappingPreparation(variant: "presence" | "seq", survives: boolean, schedule: ReadSchedule = "held") {
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: 10000, budgets: { lifecycle: 1000 } })
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>((done) => { enter = done }), wait = new Promise<void>((done) => { release = done })
    const bodies = h.core.domain.bodies, revert = h.runtime.driver.revert
    let work: Promise<void> | undefined
    try {
        await h.prepare("msg_warm")
        await h.complete("msg_warm", 16000)
        await h.prepare("msg_checkpoint")
        assert.equal(h.state().assessmentCheckpointActive, true)
        await h.complete("msg_checkpoint", 16000)
        const commandID = "msg_review_init", created = (h.core.drive.snapshot().clock + 1) * 100
        h.append({ id: commandID, type: "shell", command: "icm-cmd init-management", shellID: "sh_review123456",
            status: "running", time: { created } })
        const services = createIcmV2CommandServices({ context: h.context, config: h.config, logger: h.toolContext.logger,
            getSlot: (sid) => h.runtime.owner.sessions.get(sid), activation: h.activation })
        const authority = await services.authorize({ command: "init-management", args: [], sessionId: h.sid,
            shellSource: "session", messageID: commandID } as any)
        const messages = await services.readMessages(h.sid, authority.check)
        const result = await handleInitManagement({ client: h.toolContext.client, state: h.state(), config: h.config,
            logger: h.toolContext.logger, sessionId: h.sid, messages, invoker: authority.invoker, check: authority.beforeInstall,
            persistCandidate: (candidate: any) => authority.persistCandidate("init-management", candidate) })
        assert.equal(result.success, true, result.message)
        const native = h.core.drive.snapshot().rows.find((row) => row.message.id === commandID)!
        const size = Buffer.byteLength(result.message)
        Object.assign(native.message, decodeRow({ id: commandID, type: "shell", command: "icm-cmd init-management",
            shellID: "sh_review123456", status: "exited", exit: 0,
            output: { output: result.message, cursor: size, size, truncated: false }, time: { created, completed: created + 1 } }))
        await h.stage("Retained authored synthesis, whose author precedes the notice delivery.")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true)
        assert.equal(h.state().stagedOps.length, 1)
        for (let i = 0; h.state().stepsSinceManagement < 5; i++) {
            assert.ok(i < 10, "real sunset clock must advance")
            await h.prepare(`msg_ordinary_${i}`)
            await h.complete(`msg_ordinary_${i}`, 16000, [{ type: "text", text: "ordinary" }])
        }
        const key = h.state().noticeDelivery.management!.key!
        const id = h.inbox.get(key)!.id
        const receipt = h.runtime.driver.receipts(h.sid).find((r) => r.id === id)!
        assert.ok(receipt.rowSeen && receipt.seq === undefined)
        const noticeSeq = h.core.drive.snapshot().rows.find((row) => row.message.id === id)!.seq
        const seq = survives ? h.core.drive.snapshot().rows.at(-1)!.seq : noticeSeq
        assert.equal(seq > noticeSeq, survives)
        assert.ok(h.core.drive.snapshot().rows.find((row) => row.message.id === "msg_stage")!.seq < seq,
            "the staged operation's actual author survives this revert")
        if (variant === "seq") {
            h.runtime.driver.observeReceiptRows(h.sid, (await h.core.domain.view(h.sid, { presented: false })).rows)
            // Same pre-reaction delay; the seq verdict is already synchronous.
            h.runtime.driver.revert = (event, waitMs) => { const out = revert(event, waitMs); assert.equal(out, undefined); enter(); return wait }
            work = h.core.drive.revert(seq)
            await entered
        } else if (schedule === "fail") {
            Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof bodies>) => {
                if (args[1]?.includes(id as never)) throw new Error("planted receipt-row read failure")
                return bodies(...args)
            } })
            work = h.core.drive.revert(seq)
        } else {
            let pause = true
            Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof bodies>) => {
                const result = await bodies(...args)
                if (pause && args[1]?.includes(id as never)) { pause = false; enter(); await wait }
                return result
            } })
            work = h.core.drive.revert(seq)
            await entered
        }
        const before = { active: h.state().contextAwareness.managementPhaseActive, queued: h.state().stagedOps.length,
            steps: h.state().stepsSinceManagement }
        const started = performance.now()
        const overlap = h.prepare("msg_overlap")
        // "during": the read lands while the overlapping preparation waits (well inside every bound).
        if (variant === "presence" && schedule === "during") { await new Promise((done) => setTimeout(done, 5)); release() }
        await overlap
        const after = { active: h.state().contextAwareness.managementPhaseActive, queued: h.state().stagedOps.length,
            steps: h.state().stepsSinceManagement }
        release()
        await work
        const waitMs = performance.now() - started
        const settled = { active: h.state().contextAwareness.managementPhaseActive, queued: h.state().stagedOps.length }
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(h.core.drive.warnings().some((warning) => warning.hook === "lifecycle"), false, "inside the lifecycle budget")
        const unread = h.logs.filter((row) => row.message.includes("receipt rows unavailable at revert")).map((row) => String(row.data?.error))
        return { before, after, settled, waitMs, unread,
            phaseLogs: h.logs.filter((row) => row.message.includes("within-turn sunset") || row.message.includes("Queue discarded at phase close")).length }
    } finally { release(); await work; h.runtime.driver.revert = revert; Object.assign(h.core.domain, { bodies }); await h.close() }
}

test("O1 F1: a preparation overlapping a warm revert's receipt read keeps the phase and staged queue as the seq decision does", async (t) => {
    const seq = await overlappingPreparation("seq", false)
    assert.deepEqual(seq.settled, { active: true, queued: 1 }, "reference: the deleted opener re-arms the cadence, no sunset")
    for (const schedule of ["held", "during"] as const) {
        const presence = await overlappingPreparation("presence", false, schedule)
        t.diagnostic(JSON.stringify({ schedule, seq, presence }))
        assert.deepEqual(presence.settled, seq.settled, `${schedule}: same phase and queue`)
        assert.deepEqual(presence.after, { ...seq.after, steps: presence.after.steps }, `${schedule}: the overlap itself spent no old clock`)
        assert.equal(presence.phaseLogs, 0)
    }
})

test("O1 F1 negative: when the opener survives and its read lands inside the bound, both decisions permit the same sunset", async (t) => {
    const seq = await overlappingPreparation("seq", true)
    const presence = await overlappingPreparation("presence", true, "during")
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.deepEqual(seq.settled, { active: false, queued: 0 }, "a legitimate sunset discards the queue")
    assert.deepEqual(presence.settled, seq.settled)
    assert.deepEqual(presence.unread, [])
})

test("O1 F1: a receipt read still unread at the lifecycle hook's wait bound re-arms as a failed read does", async (t) => {
    // The bound keeps the hook inside Core's lifecycle budget; past it the decision is conservative.
    const held = await overlappingPreparation("presence", true, "held")
    const failed = await overlappingPreparation("presence", true, "fail")
    t.diagnostic(JSON.stringify({ held, failed }))
    assert.deepEqual(held.settled, failed.settled)
    assert.deepEqual(held.settled, { active: true, queued: 1 }, "conservative: re-armed cadence, no sunset")
    assert.equal(held.unread.length, 1)
    assert.match(held.unread[0]!, /unread after \d+ ms/)
    assert.match(failed.unread[0]!, /planted receipt-row read failure/)
})

test("O1 F1: a held receipt decision is waited behind like a running application, and declines no commit", async () => {
    const entry = {}, context = {}
    assert.equal(icmApplicationRunning(context, "ses_hold", entry), false)
    const release = holdIcmReceiptDecision(entry)
    assert.equal(icmApplicationRunning(context, "ses_hold", entry), true)
    assert.equal(icmApplicationRunning(context, "ses_hold", {}), false, "scoped to its own entry")
    assert.doesNotThrow(() => assertIcmReady(context, "ses_hold", entry), "commit readiness does not see it")
    assert.equal(await awaitIcmApplication(context, "ses_hold", entry, 5), false, "bounded waiters time out behind it")
    const waited = awaitIcmApplication(context, "ses_hold", entry)
    release()
    assert.equal(await waited, true)
    assert.equal(icmApplicationRunning(context, "ses_hold", entry), false)
})

/** Review F1-R1 (recheck at 8d5b7193; the reviewer's reproducer, attributed). Core has committed the revert
 * before the preparation starts; its subscriber has not yet entered the owner. The capture pauses at the
 * actual terminal-body read in observation.observe, after its entry wait and before its clock. The owner is
 * entered then, and the capture resumes while the presence decision reads (released 30 ms later, inside its
 * bound). The seq reference decides synchronously at entry. Compared beyond phase/queue: the step clock,
 * turn-boundary and cooldown signals, and the notice keys/restatement the decision re-arms. */
async function clockFixture() {
    const h = await createA3Fixture({ carrier: "refuse", initialTotal: 10000, budgets: { lifecycle: 1000 } })
    await h.prepare("msg_warm")
    await h.complete("msg_warm", 16000)
    await h.prepare("msg_checkpoint")
    assert.equal(h.state().assessmentCheckpointActive, true)
    await h.complete("msg_checkpoint", 16000)
    const commandID = "msg_review_init", created = (h.core.drive.snapshot().clock + 1) * 100
    h.append({ id: commandID, type: "shell", command: "icm-cmd init-management", shellID: "sh_review123456",
        status: "running", time: { created } })
    const services = createIcmV2CommandServices({ context: h.context, config: h.config, logger: h.toolContext.logger,
        getSlot: (sid) => h.runtime.owner.sessions.get(sid), activation: h.activation })
    const authority = await services.authorize({ command: "init-management", args: [], sessionId: h.sid,
        shellSource: "session", messageID: commandID } as any)
    const messages = await services.readMessages(h.sid, authority.check)
    const result = await handleInitManagement({ client: h.toolContext.client, state: h.state(), config: h.config,
        logger: h.toolContext.logger, sessionId: h.sid, messages, invoker: authority.invoker, check: authority.beforeInstall,
        persistCandidate: (candidate: any) => authority.persistCandidate("init-management", candidate) })
    assert.equal(result.success, true, result.message)
    const native = h.core.drive.snapshot().rows.find((row) => row.message.id === commandID)!
    const size = Buffer.byteLength(result.message)
    Object.assign(native.message, decodeRow({ id: commandID, type: "shell", command: "icm-cmd init-management",
        shellID: "sh_review123456", status: "exited", exit: 0,
        output: { output: result.message, cursor: size, size, truncated: false }, time: { created, completed: created + 1 } }))
    await h.stage("Retained authored synthesis, whose author precedes the notice delivery.")
    assert.equal(h.state().contextAwareness.managementPhaseActive, true)
    assert.equal(h.state().stagedOps.length, 1)
    for (let i = 0; h.state().stepsSinceManagement < 5; i++) {
        assert.ok(i < 10)
        await h.prepare(`msg_ordinary_${i}`)
        await h.complete(`msg_ordinary_${i}`, 16000, [{ type: "text", text: "ordinary" }])
    }
    return h
}
const cadence = (h: Fixture) => {
    const s = h.state()
    return { active: s.contextAwareness.managementPhaseActive, queued: s.stagedOps.length, steps: s.stepsSinceManagement,
        turnBoundaryExit: s.turnBoundaryExit, cooldownPending: s.cooldownPending, lastExitTier: s.lastExitTier,
        keys: Object.keys(s.noticeDelivery.successfulKeys).sort(), restatement: s.noticeDelivery.managementRestatement }
}
async function inFlightCapture(variant: "seq" | "presence", survives = false) {
    const h = await clockFixture()
    const gate = () => {
        let enter!: () => void, release!: () => void
        const entered = new Promise<void>((done) => { enter = done }), wait = new Promise<void>((done) => { release = done })
        return { enter, release, entered, wait }
    }
    const delivery = gate(), capture = gate(), decision = gate()
    const bodies = h.core.domain.bodies, revert = h.runtime.driver.revert
    const hooks = h.runtime.owner.registration.hooks, lifecycle = hooks.lifecycle
    let work: Promise<void> | undefined, preparing: Promise<unknown> | undefined
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    try {
        const key = h.state().noticeDelivery.management!.key!
        const id = h.inbox.get(key)!.id
        const receipt = h.runtime.driver.receipts(h.sid).find((row) => row.id === id)!
        assert.ok(receipt.rowSeen && receipt.seq === undefined)
        const noticeSeq = h.core.drive.snapshot().rows.find((row) => row.message.id === id)!.seq
        const boundary = survives ? h.core.drive.snapshot().rows.at(-1)!.seq : noticeSeq
        assert.equal(boundary > noticeSeq, survives)
        assert.ok(h.core.drive.snapshot().rows.find((row) => row.message.id === "msg_stage")!.seq < boundary)
        const terminal = h.entry().preparedPopulation!.assistantMessageID
        assert.ok(terminal)
        if (variant === "seq") {
            h.runtime.driver.observeReceiptRows(h.sid, (await h.core.domain.view(h.sid, { presented: false })).rows)
            h.runtime.driver.revert = (event, waitMs) => {
                const out = revert(event, waitMs)
                assert.equal(out, undefined)
                decision.enter()
                return decision.wait
            }
        }
        Object.assign(hooks, { lifecycle: async (event: Parameters<typeof lifecycle>[0]) => {
            delivery.enter()
            await delivery.wait
            return lifecycle(event)
        } })
        let captured = false, decided = false
        Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof bodies>) => {
            const stack = new Error().stack ?? ""
            const result = await bodies(...args)
            if (!captured && args[1]?.includes(terminal as never)) {
                assert.match(stack, /lib[\\/]host[\\/]v2[\\/]observation\.ts:/, "the gated call is observation.observe's read")
                captured = true
                capture.enter()
                await capture.wait
            }
            if (variant === "presence" && !decided && args[1]?.includes(id as never)) {
                decided = true
                decision.enter()
                await decision.wait
            }
            return result
        } })
        work = h.core.drive.revert(boundary)
        await delivery.entered
        assert.equal(h.core.drive.snapshot().rows.some((row) => row.message.id === id), survives, "Core's deletion precedes this preparation")
        preparing = h.prepare("msg_inflight_overlap")
        await capture.entered
        assert.equal(h.state().stepsSinceManagement, 5, "the capture has not spent its clock")
        assert.equal(icmApplicationRunning(h.context, h.sid, h.entry()), false)
        delivery.release()
        await decision.entered
        const held = icmApplicationRunning(h.context, h.sid, h.entry())
        releaseTimer = setTimeout(decision.release, 30) // inside the 500 ms bound
        capture.release()
        await preparing
        await work
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(h.core.drive.warnings().some((row) => row.hook === "lifecycle"), false)
        assert.equal(h.logs.filter((row) => row.message.includes("receipt rows unavailable at revert")).length, 0,
            "the actual read completed, not conservative timeout/failure")
        return { held, settled: cadence(h), deferredRow: h.logs.some((row) => row.message.includes("deferred one row")) }
    } finally {
        if (releaseTimer !== undefined) clearTimeout(releaseTimer)
        delivery.release(); capture.release(); decision.release()
        await Promise.allSettled([work, preparing])
        Object.assign(hooks, { lifecycle }); Object.assign(h.core.domain, { bodies }); h.runtime.driver.revert = revert
        await h.close()
    }
}

test("O1 F1-R1: a capture already past its wait when lifecycle starts settles the decision before its clock, as seq does", { timeout: 30_000 }, async (t) => {
    const seq = await inFlightCapture("seq")
    const presence = await inFlightCapture("presence")
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.equal(presence.held, true, "the decision was in flight while the capture resumed")
    assert.equal(seq.settled.active, true, "reference: the deleted opener re-arms, no sunset")
    assert.equal(seq.settled.queued, 1)
    assert.deepEqual(presence.settled, seq.settled)
    assert.equal(presence.deferredRow, false, "settled by the wait, not the phase backstop")
})

test("O1 F1-R1 negative: the same in-flight schedule sunsets as seq does when the opener survives", { timeout: 30_000 }, async (t) => {
    const seq = await inFlightCapture("seq", true)
    const presence = await inFlightCapture("presence", true)
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.equal(seq.settled.active, false, "a legitimate sunset discards the queue")
    assert.equal(seq.settled.queued, 0)
    assert.deepEqual(presence.settled, seq.settled)
})

/** Review F2 (recheck at 08c978a0; the reviewer's reproducer, attributed, its backstop assertions now equality):
 * a transparent setter on the actual policyFigure assignment of nextRequestEstimate queues one microtask that
 * releases Core's already-committed lifecycle delivery, so the owner takes its hold in the return hops between
 * the figure and driver-services' phase applier. The surviving opener's revert, optionally followed by a genuine
 * new user turn (a one-shot observation). `late` false: the decision starts before reconcile instead. */
async function lateDecisionScene(variant: "seq" | "presence", newTurn: boolean, late = true, survives = true) {
    const h = await clockFixture()
    const gate = () => {
        let enter!: () => void, release!: () => void
        const entered = new Promise<void>((done) => { enter = done }), wait = new Promise<void>((done) => { release = done })
        return { enter, release, entered, wait }
    }
    const delivery = gate(), decision = gate()
    const bodies = h.core.domain.bodies, revert = h.runtime.driver.revert
    const hooks = h.runtime.owner.registration.hooks, lifecycle = hooks.lifecycle, reconcile = h.services.reconcile
    const policy = h.state(), descriptor = Object.getOwnPropertyDescriptor(policy, "nextRequestEstimate")!
    let estimate = policy.nextRequestEstimate, armed = true, site = ""
    let work: Promise<void> | undefined, preparing: Promise<unknown> | undefined, timer: ReturnType<typeof setTimeout> | undefined
    const stateOf = () => ({ active: h.state().contextAwareness.managementPhaseActive, queued: h.state().stagedOps.length,
        steps: h.state().stepsSinceManagement, lastUser: h.state().lastUserMessageId })
    try {
        const key = policy.noticeDelivery.management!.key!, id = h.inbox.get(key)!.id
        assert.ok(h.runtime.driver.receipts(h.sid).some((r) => r.id === id && r.rowSeen && r.seq === undefined))
        const noticeSeq = h.core.drive.snapshot().rows.find((row) => row.message.id === id)!.seq
        const boundary = survives ? h.core.drive.snapshot().rows.at(-1)!.seq : noticeSeq
        assert.equal(boundary > noticeSeq, survives)
        assert.ok(h.core.drive.snapshot().rows.find((row) => row.message.id === "msg_stage")!.seq < boundary)
        if (variant === "seq") {
            h.runtime.driver.observeReceiptRows(h.sid, (await h.core.domain.view(h.sid, { presented: false })).rows)
            h.runtime.driver.revert = (event, waitMs) => {
                assert.equal(revert(event, waitMs), undefined); decision.enter(); return decision.wait
            }
        }
        Object.assign(hooks, { lifecycle: async (event: Parameters<typeof lifecycle>[0]) => {
            delivery.enter(); await delivery.wait; return lifecycle(event)
        } })
        let paused = false
        Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof bodies>) => {
            const rows = await bodies(...args)
            if (variant === "presence" && !paused && args[1]?.includes(id as never)) {
                paused = true; decision.enter(); await decision.wait
            }
            return rows
        } })
        work = h.core.drive.revert(boundary)
        await delivery.entered
        assert.equal(h.core.drive.snapshot().rows.some((row) => row.message.id === id), survives)
        if (newTurn) h.append({ id: "msg_new_turn", type: "user", text: "Continue with the retained staged synthesis." })
        Object.defineProperty(policy, "nextRequestEstimate", { configurable: true, enumerable: descriptor.enumerable,
            get: () => estimate, set(value) {
                estimate = value
                const caller = (new Error().stack ?? "").split("\n")[2] ?? ""
                if (armed && caller.includes("policyFigure")) {
                    armed = false; site = caller
                    if (late) queueMicrotask(() => {
                        delivery.release()
                        void decision.entered.then(() => { timer = setTimeout(decision.release, 30) })
                    })
                }
            } })
        if (!late) h.services.reconcile = async (...args) => {
            h.services.reconcile = reconcile
            delivery.release(); await decision.entered
            timer = setTimeout(decision.release, 30)
            return reconcile(...args)
        }
        preparing = h.prepare("msg_late_first")
        await preparing; await work
        assert.equal(armed, false, "instrument passed through the actual policyFigure assignment")
        assert.match(site, /accounting\.ts:\d+:/)
        const first = stateOf()
        await h.complete("msg_late_first", 16000, [{ type: "text", text: "ordinary continuation" }])
        await h.prepare("msg_late_next")
        const second = stateOf()
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(h.core.drive.warnings().some((row) => row.hook === "lifecycle"), false)
        assert.equal(h.logs.some((row) => row.message.includes("receipt rows unavailable at revert")), false)
        return { first, second }
    } finally {
        delivery.release(); decision.release(); if (timer !== undefined) clearTimeout(timer)
        await Promise.allSettled([work, preparing])
        Object.defineProperty(policy, "nextRequestEstimate", { ...descriptor, value: estimate })
        Object.assign(h.core.domain, { bodies }); Object.assign(hooks, { lifecycle }); h.runtime.driver.revert = revert
        h.services.reconcile = reconcile; await h.close()
    }
}

test("O1 F2: a decision begun after the figure, before the phase applier, keeps a new turn's reset and the queue, as seq does", { timeout: 30_000 }, async (t) => {
    const seq = await lateDecisionScene("seq", true), presence = await lateDecisionScene("presence", true)
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.deepEqual(seq.second, { active: true, queued: 1, steps: 2, lastUser: "msg_new_turn" })
    assert.deepEqual(presence.first, seq.first)
    assert.deepEqual(presence.second, seq.second)
})

test("O1 F2 control: the same new turn when the decision starts before reconcile", { timeout: 30_000 }, async (t) => {
    const seq = await lateDecisionScene("seq", true, false), presence = await lateDecisionScene("presence", true, false)
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.deepEqual(presence.first, seq.first)
    assert.deepEqual(presence.second, seq.second)
    assert.equal(presence.second.queued, 1)
})

test("O1 F2 control: with no new turn, the same window sunsets on the same row as seq", { timeout: 30_000 }, async (t) => {
    const seq = await lateDecisionScene("seq", false), presence = await lateDecisionScene("presence", false)
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.equal(seq.first.active, false, "the surviving opener's sixth step sunsets")
    assert.deepEqual(presence.first, seq.first)
    assert.deepEqual(presence.second, seq.second)
})

test("O1 F2: a deleted opener's decision begun after the figure re-arms before the phase applier, as seq does", { timeout: 30_000 }, async (t) => {
    const seq = await lateDecisionScene("seq", false, true, false), presence = await lateDecisionScene("presence", false, true, false)
    t.diagnostic(JSON.stringify({ seq, presence }))
    assert.equal(seq.first.active, true, "reference: re-armed cadence, no sunset")
    assert.equal(seq.first.queued, 1)
    assert.deepEqual(presence.first, seq.first)
    assert.deepEqual(presence.second, seq.second)
})

test("O1 F1-R1: settleIcmReceiptDecision is synchronous when nothing is held and waits through a successor decision", async () => {
    const entry = {}
    assert.equal(settleIcmReceiptDecision(entry), undefined, "no hold: no await, ordinary ordering")
    assert.equal(settleIcmReceiptDecision(undefined), undefined)
    const first = holdIcmReceiptDecision(entry)
    let done = false
    const settling = settleIcmReceiptDecision(entry)!.then(() => { done = true })
    first()
    const second = holdIcmReceiptDecision(entry) // a later revert's decision before the waiter resumes
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(done, false, "still waiting on the successor")
    second()
    await settling
    assert.equal(done, true)
    assert.equal(settleIcmReceiptDecision(entry), undefined)
})

test("O1 ordinary path: with no receipt decision the settle points do not yield, and none is held on ordinary requests", async () => {
    // Order: the caller's `if (settling) await settling` continues in the same synchronous run, ahead of
    // an already-queued microtask, when nothing is held, including behind a real application.
    const entry = {}, context = {}, order: string[] = []
    const site = async () => {
        queueMicrotask(() => order.push("queued microtask"))
        const settling = settleIcmReceiptDecision(entry)
        if (settling) await settling
        order.push("settle point passed")
    }
    await site()
    assert.deepEqual(order, ["settle point passed", "queued microtask"])
    const application = beginIcmApplication(context, "ses_order", entry)
    assert.equal(settleIcmReceiptDecision(entry), undefined, "a running application is not a receipt decision")
    application.finish()
    // Count: over ordinary requests every owner hook and every Core body read (observation's included)
    // see no hold, so every settle point returns undefined there.
    const { h } = await run()
    try {
        const hooks = h.runtime.owner.registration.hooks as unknown as Record<string, (...args: any[]) => any>
        let calls = 0, held = 0
        for (const name of ["preRender", "project", "prepared", "lifecycle"]) {
            const original = hooks[name]!
            hooks[name] = (...args: any[]) => {
                calls++
                if (settleIcmReceiptDecision(h.entry()) !== undefined) held++
                return original(...args)
            }
        }
        const bodies = h.core.domain.bodies
        Object.assign(h.core.domain, { bodies: (async (...args: Parameters<typeof bodies>) => {
            if (settleIcmReceiptDecision(h.entry()) !== undefined) held++
            return bodies(...args)
        }) as typeof bodies })
        for (let i = 0; i < 3; i++) {
            await h.prepare(`msg_ordinary_count_${i}`)
            await h.complete(`msg_ordinary_count_${i}`, 60000 + i * 4000, [{ type: "text", text: "ordinary" }], { finish: "stop" })
        }
        assert.ok(calls >= 9, `owner hooks were observed (${calls})`)
        assert.equal(held, 0)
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
