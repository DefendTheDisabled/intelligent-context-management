/**
 * CP-ctx-094 C-2 (Sean's DD-1) — the status an applying execute made stale is withdrawn before Core shows it.
 *
 * Under stored delivery ICM stores its status while preparing request k; Core holds it waiting and first shows it after
 * response k. When response k's own execute-management applies a queue, that status describes the context before the
 * application. With Core's `session.withdrawNotice` (CP-ocp-124) execute-management withdraws it, by the exact receipt
 * Core returned and its key, while it still waits; without the seam nothing changes. Only the bare figure is withdrawn:
 * a notice with anything else in it is kept whole. Real C0 inbox (the C0 pin: 0c14d3e5d4 when written, 21e32117e2 since CP-ctx-103) through the A3 fixture's opt-in
 * `noticeInbox`, bound to ICM's writer identity, with Core's own dedupe, ownership, promotion and durability.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, ICM_WRITER, model as CLAUDE, tool } from "./host-v2-a3-phaseb-fixture"
import { createExecuteTool } from "../lib/tools/execute.js"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors.js"
import { createNoticeWithdraw, isBareContextStatus, preparationNoticeRow } from "../lib/host/v2/stale-status.js"
import { formatTopologyTokens } from "../lib/messages/topology-surface.js"
import { formatContextFigure } from "../lib/messages/inject.js"
import { productionFixture, message } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { createDistillTool, createExecuteTool as kernelExecuteTool } from "./kernel-tool-context.js"
import { callbackEnvelopePrefix, callbackEnvelopeSuffix } from "../lib/messages/async-task-return.js"
import { rearmStoredNoticeKeys } from "../lib/state/notice-delivery.js"
import { beginIcmApplication } from "../lib/host/v2/state-commit.js"
import { ICM_NOT_MANAGING } from "../lib/host/v2/handover.js"

const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)
const PEER = { pluginID: "peer-plugin", source: "peer-install" }
type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
type Options = NonNullable<Parameters<typeof createA3Fixture>[0]>
/** Wraps Core's real withdrawal; receives the scene's own fixture. */
type Withdraw = (input: any, real: (input: any) => Promise<any>, h: Fixture) => Promise<unknown>

const keyOf = (item: any) => item?.metadata?.stored_notice?.key ?? item?.payload?.metadata?.stored_notice?.key
const noticeRows = (h: Fixture) => h.core.drive.snapshot().rows.filter((row: any) => row.message.type === "synthetic" && keyOf(row.message))
const rowFor = (h: Fixture, key: string) => noticeRows(h).find((row: any) => keyOf(row.message) === key)
const waiting = (h: Fixture) => h.core.drive.pendingSynthetics().map((item: any) => ({ id: item.id, key: keyOf(item), text: item.payload.text }))
const written = (h: Fixture, key: string) => h.writes.filter((write) => write.key === key)
const figure = (text: string) => {
    const match = /\[context: ~?([0-9.]+)(K?)\//.exec(text)
    assert.ok(match, `a status figure in ${JSON.stringify(text)}`)
    return Number(match[1]) * (match[2] ? 1000 : 1)
}
const stale = (h: Fixture) => h.logs.filter((log) => /stale status/i.test(log.message))
const MIXED = "ICM · MANAGEMENT PHASE · cycle 1\nICM · [context: ~44.0K/958.0K tokens (~5%)]"
const BARE = "ICM · [context: ~44.0K/958.0K tokens (~5%) | ~914.0K before model input limit, ICM-derived estimate]"
/** A copy admitted under the executing row's key through ICM's own writer identity, as an earlier write of it would be. */
const admit = (h: Fixture, text: string) => h.core.asPlugin(ICM_WRITER).synthetic({ sessionID: h.sid, text,
    metadata: { stored_notice: { producer: "icm", key: "prep:msg_execute", kind: "event" } } } as any)
/** The executing row's own step-boundary promotion first, then a same-key copy admitted, so it waits through ICM's write
 * of its draft (Core's dedupe returns the copy) and through the execute. */
const executeWithCopy = (text: string, ready?: (h: Fixture) => unknown) => async (h: Fixture) => {
    h.promote()
    await admit(h, text)
    await ready?.(h)
    await h.prepare("msg_execute", 0, { promote: false })
    assert.ok(waiting(h).some((item) => item.key === "prep:msg_execute" && item.text === text), "the admitted copy waits")
    h.append({ id: "msg_execute", type: "assistant", agent: "build", model: CLAUDE,
        content: [{ type: "tool", id: "call_execute", name: "execute-management", state: { status: "running", input: {}, metadata: {} },
            time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
    return String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
}
/** A threshold sentence inside the figure's bracket: mixed text that binds no lifetime or cadence slot. */
const advisoryConfig: Options["change"] = (config) => { config.contextAwareness.thresholds = { advisory: 2, managementPhase: 80, critical: 0 } }
const advisoryDue = (h: Fixture) => { h.state().contextAwareness.advisoryShown = false }

/**
 * warm → management → a staged compress → a user turn (so the executing response's preparation stores a status) →
 * execute-management in `msg_execute`. `withdraw`: false = no seam (C0 inbox only); a function wraps Core's real call.
 */
async function applyScene(options: { withdraw?: Withdraw | false; carrier?: "refuse" | "allow"; turn?: boolean
    change?: Options["change"]; receipt?: (receipt: any) => any; captureWaitMs?: number
    reconcileGate?: Options["reconcileGate"]; acknowledge?: NonNullable<Options["noticeInbox"]>["acknowledge"]
    admit?: NonNullable<Options["noticeInbox"]>["admit"]
    before?: (h: Fixture) => unknown; execute?: (h: Fixture) => Promise<string> } = {}) {
    const calls: Array<{ input: any; waiting: ReturnType<typeof waiting> }> = []
    const h = await createA3Fixture({ carrier: options.carrier ?? "refuse", change: options.change,
        ...(options.captureWaitMs === undefined ? {} : { captureWaitMs: options.captureWaitMs }),
        ...(options.reconcileGate ? { reconcileGate: options.reconcileGate } : {}),
        noticeInbox: { ...(options.receipt ? { receipt: options.receipt } : {}),
            ...(options.acknowledge ? { acknowledge: options.acknowledge } : {}),
            ...(options.admit ? { admit: options.admit } : {}),
            ...(options.withdraw === false ? {} : { withdraw: async (input: any, real: (input: any) => Promise<any>) => {
                calls.push({ input, waiting: waiting(h) })
                return options.withdraw ? options.withdraw(input, real, h) : real(input)
            } }) } })
    h.state().contextAwareness.activated = true
    await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
    h.state().contextAwareness.managementPhaseActive = true
    const staged = await h.stage(SUMMARY)
    await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", staged.args)])
    if (options.turn !== false) h.append({ id: "msg_turn", type: "user", text: "continue" })
    await options.before?.(h)
    const result = options.execute ? await options.execute(h) : String(await h.execute())
    return { h, calls, result }
}
/** What execute-management does, outside it: bind now (before any application this call is to follow), then decide. */
async function withdrawNow(h: Fixture, row: string) {
    await h.toolContext.bindStaleStatus!(h.sid, h.state(), row)?.()
}
/** The executing response's row, with its running execute-management call. */
const executeRow = (h: Fixture) => h.append({ id: "msg_execute", type: "assistant", agent: "build", model: CLAUDE,
    content: [{ type: "tool", id: "call_execute", name: "execute-management", state: { status: "running", input: {}, metadata: {} },
        time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
/** Prepare the executing response while ICM's own application runs, so its capture is deferred to a management tool. */
async function deferCapture(h: Fixture) {
    const active = beginIcmApplication(h.context, h.sid, h.entry())
    try { await h.prepare("msg_execute") } finally { active.finish() }
    assert.deepEqual(written(h, "prep:msg_execute"), [], "deferred: nothing captured while the application runs")
    executeRow(h)
}
/** A promise the test settles, and whether anything waited on it. */
function latch() {
    let open!: () => void
    const state = { reached: false, promise: new Promise<void>((done) => { open = done }), open: () => open() }
    return state
}
/** Yield to the event loop until `test` holds (bounded). */
async function until(test: () => boolean, label: string) {
    for (let turn = 0; turn < 200 && !test(); turn++) await new Promise((done) => setImmediate(done))
    assert.ok(test(), `reached ${label}`)
}
/** As in COMPOSED AFTER: reach the bare form after the application (the applied trigger already consumed, the figure
 * carried by a threshold-band change alone, the reset offer already shown), so the decision turns on timing, not on
 * mixed text. */
const consumeAppliedTrigger = (h: Fixture) => {
    h.state().managementAppliedSinceNotice = false
    h.state().noticeDelivery.thresholdBand = null
    h.state().resetNoticeShown = true
}
const KEPT_CHANGED = "ICM stale status kept: its notice changed after the execute began"
const KEPT_LIFETIME = "ICM stale status kept: a notice lifetime depends on it"
const WAITS = "ICM notice store waits for its key's withdrawal"
const logged = (h: Fixture, message: string) => h.logs.some((log) => log.message === message)
/** LIFETIME's set-up: ICM's next draft for the row is a management restatement, so its stored callback binds the
 * management lifetime to the row's key, and the receipt Core returns is that lifetime's first-sight evidence. */
const restateManagement = (h: Fixture) => {
    h.state().noticeDelivery.phaseLine = null
    h.window(48_000)
    h.state().phaseReason = "capacity-threshold"
    const key = h.state().noticeDelivery.successfulKeys.management?.key
    assert.ok(key, "the entry notice's key is remembered")
    rearmStoredNoticeKeys(h.state(), new Set([key]))
    assert.equal(h.state().noticeDelivery.managementRestatement, true)
}
/** Whether the session's management phase closes once the response to the request after the execute is terminal. */
async function closesAfterSight(h: Fixture) {
    h.window(1_000_000)
    await h.complete("msg_after", 40_600, [{ type: "text", text: "continuing" }], { finish: "stop" })
    await h.prepare("msg_after_sight")
    return h.state().contextAwareness.managementPhaseActive === false
}
/** The next request after the executing response (its own preparation first promotes what waits). */
async function next(h: Fixture, result: string, id = "msg_after") {
    await h.complete("msg_execute", 40500, [tool("call_execute", result, "execute-management", {})])
    return h.prepare(id)
}

describe("CP-ctx-094 C-2 — the bare status an applying execute made stale is withdrawn before Core shows it", () => {
    it("POSITIVE: withdrawn by its exact receipt and key while waiting; never stored; k+1 carries no pre-application figure and k+2 the current one", async () => {
        const { h, calls, result } = await applyScene()
        try {
            assert.match(result, /^Executed: 1 op, /)
            const [draft] = written(h, "prep:msg_execute")
            assert.ok(draft && isBareContextStatus(draft.text), `the executing response's preparation stored the bare figure: ${draft?.text}`)
            assert.equal(calls.length, 1)
            const [call] = calls
            assert.equal(call.input.key, "prep:msg_execute")
            assert.equal(call.input.sessionID, h.sid)
            assert.deepEqual(call.waiting.filter((item) => item.id === call.input.noticeID).map((item) => item.key), ["prep:msg_execute"],
                "the call names the waiting receipt Core minted for that key")
            assert.equal(waiting(h).some((item) => item.key === "prep:msg_execute"), false, "withdrawn: no longer waiting")
            // Request k is msg_execute's; k+1 is msg_after's; k+2 is msg_next's. Stored notices are first shown at the
            // next model call: the withdrawn one would have reached k+1, and the one k+1 composes reaches k+2.
            const k1 = await next(h, result)
            assert.equal(rowFor(h, "prep:msg_execute"), undefined, "Core's next step boundary stores nothing for it")
            assert.equal(JSON.stringify(k1.request.messages).includes(JSON.stringify(draft.text).slice(1, -1)), false,
                "k+1 carries no pre-application figure")
            const fresh = waiting(h).find((item) => item.key === "prep:msg_after")
            assert.ok(fresh, "the next preparation composes and stores its own notice (here the phase close, with its figure)")
            assert.ok(figure(fresh.text) < figure(draft.text), `current ${fresh.text} below the withdrawn pre-application ${draft.text}`)
            assert.equal(JSON.stringify(k1.request.messages).includes(JSON.stringify(fresh.text).slice(1, -1)), false,
                "and not one request early: k+1 does not carry it")
            await h.complete("msg_after", 40600, [{ type: "text", text: "continuing" }])
            const k2 = await h.prepare("msg_next")
            assert.ok(JSON.stringify(k2.request.messages).includes(JSON.stringify(fresh.text).slice(1, -1)), "k+2 carries the current figure")
            assert.deepEqual(stale(h).map((log) => [log.level, log.message, log.data.outcome]), [["info", "ICM stale status withdrawn", "withdrawn"]])
        } finally { await h.close() }
    })

    it("NO SEAM: as before C-2 — nothing withdrawn, the stale figure is stored after the execute, same writes and result", async () => {
        const seam = await applyScene()
        const none = await applyScene({ withdraw: false })
        try {
            assert.equal(none.h.toolContext.bindStaleStatus, undefined, "no seam, no withdrawal path")
            assert.equal(none.calls.length, 0)
            assert.equal(none.result, seam.result, "the agent's execute result is the same text with or without the seam")
            assert.deepEqual(none.h.writes.map((write) => [write.key, write.text]), seam.h.writes.map((write) => [write.key, write.text]),
                "the same notices composed and written; only the withdrawal differs")
            await next(none.h, none.result)
            const row = rowFor(none.h, "prep:msg_execute")
            assert.ok(row, "the pre-application status is shown")
            const execute = none.h.core.drive.snapshot().rows.find((item: any) => item.message.id === "msg_execute")!
            assert.ok(row.seq > execute.seq, "after the execute's own row")
            assert.deepEqual(stale(none.h), [])
        } finally { await seam.h.close(); await none.h.close() }
    })

    it("PREFIX: the withdrawal changes nothing before its own position, and Core's cache-anchor declarations are unchanged", async () => {
        const seam = await applyScene(), none = await applyScene({ withdraw: false })
        try {
            const after = { seam: await next(seam.h, seam.result), none: await next(none.h, none.result) }
            // Core mints notice IDs and ICM block-carrier IDs per run; name each stored notice by its key, and each carrier
            // by its ordinal, so the two arms compare.
            const normalize = (h: Fixture, value: unknown) => {
                const ids = new Map(noticeRows(h).map((row: any) => [row.message.id as string, `notice:${keyOf(row.message)}`]))
                return JSON.stringify(value, (_key, item) => typeof item === "string" && ids.has(item) ? ids.get(item) : item)
                    .replace(/ctx_icm_[0-9a-f-]{36}_/g, "ctx_icm_RUN_")
            }
            const seamMessages = after.seam.request.messages, noneMessages = after.none.request.messages
            assert.equal(noneMessages.length, seamMessages.length + 1, "the control request has exactly one more message")
            assert.match(JSON.stringify(noneMessages.at(-1)), /\[context: /, "the extra message is the stale status, last")
            assert.equal(normalize(seam.h, seamMessages), normalize(none.h, noneMessages.slice(0, -1)),
                "every message before it is byte-identical")
            assert.equal(normalize(seam.h, (after.seam.projection as any).cacheAnchor ?? null),
                normalize(none.h, (after.none.projection as any).cacheAnchor ?? null), "the applying request's successor declares the same anchor")
            // R14: the anchor is held one request more, on the successor's own reading.
            for (const h of [seam.h, none.h]) await h.complete("msg_after", 40600, [{ type: "text", text: "continuing" }])
            const held = { seam: await seam.h.prepare("msg_next"), none: await none.h.prepare("msg_next") }
            assert.equal(normalize(seam.h, (held.seam.projection as any).cacheAnchor ?? null),
                normalize(none.h, (held.none.projection as any).cacheAnchor ?? null), "and the held request after it")
        } finally { await seam.h.close(); await none.h.close() }
    })

    it("MIXED: a notice with anything beside the bare figure is kept whole (restated phase line; threshold sentence)", async () => {
        const phase = await applyScene({ before: (h) => { h.state().noticeDelivery.phaseLine = null } })
        const advisory = await applyScene({
            change: (config) => { config.contextAwareness.thresholds = { advisory: 2, managementPhase: 80, critical: 0 } },
            before: (h) => { h.state().contextAwareness.advisoryShown = false } })
        try {
            const [restated] = written(phase.h, "prep:msg_execute")
            assert.match(restated.text, /^ICM · MANAGEMENT PHASE[^\n]*\nICM · \[context: /, `phase line restated: ${restated.text}`)
            const [sentence] = written(advisory.h, "prep:msg_execute")
            assert.ok(/^ICM · \[context: /.test(sentence.text) && !isBareContextStatus(sentence.text) && sentence.text.includes(" — "),
                `threshold sentence inside the bracket: ${sentence.text}`)
            for (const scene of [phase, advisory]) {
                assert.match(scene.result, /^Executed: 1 op, /)
                assert.equal(scene.calls.length, 0, "never withdrawn")
                await next(scene.h, scene.result)
                assert.ok(rowFor(scene.h, "prep:msg_execute"), "shown as composed")
            }
        } finally { await phase.h.close(); await advisory.h.close() }
    })

    it("CONFUSABLE: no applying execute, no withdrawal — no execute, empty queue, Core refusal, phase gate, another row's notice", async () => {
        const quiet = await applyScene({ execute: async (h) => { await h.prepare("msg_execute"); return "" } })
        const empty = await applyScene({ before: (h) => { h.state().stagedOps.length = 0 } })
        const refused = await applyScene({ execute: async (h) => {
            await h.prepare("msg_execute")
            h.append({ id: "msg_execute", type: "assistant", agent: "build", model: CLAUDE,
                content: [{ type: "tool", id: "call_execute", name: "execute-management", state: { status: "running", input: {}, metadata: {} },
                    time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
            const tool = createExecuteTool({ ...h.toolContext, commitPolicyGraph: async () => { throw new CorePreInstallRefusal("physical write failed") } })
            await assert.rejects(tool.execute({} as any, h.invocation("msg_execute", "call_execute")), CorePreInstallRefusal)
            assert.equal(h.state().stagedOps.length, 1, "nothing applied: the queue is retained")
            return ""
        } })
        const gate = await applyScene({ execute: async (h) => {
            await h.prepare("msg_execute")
            h.state().contextAwareness.managementPhaseActive = false
            await assert.rejects(createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
            return ""
        } })
        // The latest stored row's bare status belongs to an earlier response; the executing one stored none.
        const other = await applyScene({ turn: false, before: async (h) => {
            h.append({ id: "msg_turn_mid", type: "user", text: "continue" })
            await h.prepare("msg_mid")
            await h.complete("msg_mid", 40450, [{ type: "text", text: "thinking" }])
        } })
        try {
            assert.match(empty.result, /^Queue is empty/)
            assert.ok(isBareContextStatus(written(other.h, "prep:msg_mid")[0]?.text), "an earlier response's bare status was stored")
            assert.deepEqual(written(other.h, "prep:msg_execute"), [], "the executing response's preparation stored none")
            assert.match(other.result, /^Executed: 1 op, /)
            for (const [name, scene] of Object.entries({ quiet, empty, refused, gate, other }))
                assert.equal(scene.calls.length, 0, `${name}: no withdrawal`)
            for (const scene of [quiet, empty, refused, gate]) {
                await scene.h.prepare("msg_after")
                assert.ok(rowFor(scene.h, "prep:msg_execute"), "shown as before")
            }
        } finally { for (const scene of [quiet, empty, refused, gate, other]) await scene.h.close() }
    })

    it("RETURNED TEXT DECIDES: Core's admitted copy is judged, not ICM's draft; no returned text, no withdrawal", async () => {
        // A same-key write returns the copy already admitted (CP-ocp-124 dedupe). Each copy is admitted after the new row's
        // step-boundary promotion, so it is still waiting when ICM's draft is written and when the execute withdraws.
        const mixedCopy = await applyScene({ execute: executeWithCopy(MIXED) })
        // The reverse: a bare copy waiting while ICM's own draft is mixed (a threshold sentence, which no lifetime binds).
        const bareCopy = await applyScene({ change: advisoryConfig, execute: executeWithCopy(BARE, advisoryDue) })
        // An older host's receipt: no payload.
        const noText = await applyScene({ receipt: (receipt) => ({ id: receipt.id }) })
        try {
            assert.ok(isBareContextStatus(written(mixedCopy.h, "prep:msg_execute")[0].text), "ICM's own draft was bare")
            assert.equal(mixedCopy.calls.length, 0, "the admitted mixed copy is kept")
            assert.deepEqual(waiting(mixedCopy.h).filter((item) => item.key === "prep:msg_execute").map((item) => item.text), [MIXED],
                "still waiting, as admitted")
            const [draft] = written(bareCopy.h, "prep:msg_execute")
            assert.ok(!isBareContextStatus(draft.text) && draft.text.includes(" — "), `ICM's own draft was mixed: ${draft.text}`)
            assert.equal(bareCopy.calls.length, 1, "the admitted bare copy is withdrawn")
            assert.deepEqual(bareCopy.calls[0].waiting.filter((item) => item.id === bareCopy.calls[0].input.noticeID).map((item) => item.text),
                [BARE], "the call names the waiting bare copy")
            assert.deepEqual(stale(bareCopy.h).map((log) => [log.message, log.data.outcome]), [["ICM stale status withdrawn", "withdrawn"]])
            await next(bareCopy.h, bareCopy.result)
            assert.equal(rowFor(bareCopy.h, "prep:msg_execute"), undefined, "never stored")
            assert.equal(noText.calls.length, 0, "no returned text, no withdrawal")
            assert.deepEqual(stale(noText.h).map((log) => log.message), ["ICM stale status kept: Core returned no notice text"])
        } finally { for (const scene of [mixedCopy, bareCopy, noText]) await scene.h.close() }
    })

    it("LIFETIME: a bare copy a management lifetime still names is kept; it records first sight, and the phase closes after the response to that request is terminal, as without the seam", async () => {
        // Review r12 B1. A bare copy waits under the row's key; ICM's draft is a management restatement, so its stored
        // callback binds the management lifetime to that key, and the copy's receipt is the lifetime's first-sight evidence.
        const arms = { seam: await applyScene({ execute: executeWithCopy(BARE, restateManagement) }),
            none: await applyScene({ withdraw: false, execute: executeWithCopy(BARE, restateManagement) }) }
        try {
            for (const [name, arm] of Object.entries(arms)) {
                const [draft] = written(arm.h, "prep:msg_execute")
                assert.ok(/MANAGEMENT PHASE · cycle/.test(draft.text) && !isBareContextStatus(draft.text), `${name}: a restatement draft`)
                assert.match(arm.result, /^Executed: 1 op, /, name)
                assert.equal(arm.h.state().noticeDelivery.management?.key, "prep:msg_execute", `${name}: the lifetime names the key`)
                await next(arm.h, arm.result)
                assert.ok(rowFor(arm.h, "prep:msg_execute"), `${name}: the copy is shown`)
                assert.equal(arm.h.state().noticeDelivery.management?.firstResponseID, "msg_after", `${name}: first sight recorded`)
                assert.equal(await closesAfterSight(arm.h), true, `${name}: the phase closes`)
            }
            assert.equal(arms.seam.calls.length, 0, "no withdrawal attempted")
            assert.deepEqual(stale(arms.seam.h).map((log) => [log.level, log.message]), [["debug", KEPT_LIFETIME]])
        } finally { await arms.seam.h.close(); await arms.none.h.close() }
    })

    it("CARRIER: the notice's actual carrier decides, not the route — a capture deferred on an allowing route is stored, then withdrawn", async () => {
        // Review r12 S2. A capture deferred behind ICM's own running application is taken when the management tool starts
        // (`beforeTool`), on the stored carrier, even though the request was prepared on an allowing (request-only) route.
        let request: Awaited<ReturnType<Fixture["prepare"]>> | undefined
        const { h, calls, result } = await applyScene({ captureWaitMs: 2, execute: async (h) => {
            h.carrier("allow")
            const active = beginIcmApplication(h.context, h.sid, h.entry())
            try { request = await h.prepare("msg_execute") } finally { active.finish() }
            assert.deepEqual(written(h, "prep:msg_execute"), [], "deferred: nothing captured while the application runs")
            h.append({ id: "msg_execute", type: "assistant", agent: "build", model: CLAUDE,
                content: [{ type: "tool", id: "call_execute", name: "execute-management", state: { status: "running", input: {}, metadata: {} },
                    time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
            await h.runtime.driver.beforeTool(h.sid)
            return String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
        } })
        try {
            assert.equal(request!.event.notices?.requestOnly, "allow", "the request's route allows request-only")
            assert.deepEqual(request!.tail, [], "no request-only tail was added for the deferred capture")
            const [draft] = written(h, "prep:msg_execute")
            assert.ok(draft && isBareContextStatus(draft.text), `stored by the tool's deferred capture: ${draft?.text}`)
            assert.match(result, /^Executed: 1 op, /)
            assert.equal(calls.length, 1)
            assert.deepEqual(stale(h).map((log) => [log.message, log.data.outcome]), [["ICM stale status withdrawn", "withdrawn"]])
            await next(h, result)
            assert.equal(rowFor(h, "prep:msg_execute"), undefined, "never stored")
        } finally { await h.close() }
    })

    it("COMPOSED AFTER: the row's capture composed after its application is current and stored, never withheld", async () => {
        // DeepSeek F3. A capture deferred behind ICM's own application that the execute did not run first (the tool
        // proceeds, F11) is taken by a later management tool's `beforeTool` in the same response, after the application.
        // Its figure is the post-application one: the store's hold-back must not withhold it.
        const control = await applyScene()
        const { h, calls, result } = await applyScene({ captureWaitMs: 2, execute: async (h) => {
            // Above the capacity threshold, so management stays open after the application and the capture's status is
            // the bare figure (below it the phase closes and the capture is the mixed phase-close notice).
            h.window(48_000)
            const active = beginIcmApplication(h.context, h.sid, h.entry())
            try { await h.prepare("msg_execute") } finally { active.finish() }
            assert.deepEqual(written(h, "prep:msg_execute"), [], "deferred: nothing captured before the application")
            h.append({ id: "msg_execute", type: "assistant", agent: "build", model: CLAUDE,
                content: [{ type: "tool", id: "call_execute", name: "execute-management", state: { status: "running", input: {}, metadata: {} },
                    time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
            const applied = String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
            assert.deepEqual(written(h, "prep:msg_execute"), [], "still deferred when the application ends")
            // Ordinarily the applied-transformation trigger brings the topology with the figure (management continuing)
            // or the phase close brings its indicator, so a post-application capture is mixed and the hold-back cannot
            // reach it. Reach the bare form: the trigger already consumed (by a capture of the row taken in between, a
            // floor suffix on a retry say) and the status carried by a threshold-band change alone.
            h.state().managementAppliedSinceNotice = false
            h.state().noticeDelivery.thresholdBand = null
            await h.runtime.driver.beforeTool(h.sid)
            return applied
        } })
        try {
            assert.match(result, /^Executed: 1 op, /)
            assert.equal(calls.length, 0, "nothing was stored for the row when the execute withdrew")
            const [after] = written(h, "prep:msg_execute")
            assert.ok(after && isBareContextStatus(after.text), `the deferred capture's own figure: ${after?.text}`)
            const [before] = written(control.h, "prep:msg_execute")
            assert.ok(figure(after.text) < figure(before.text), `post-application ${after.text} below the pre-application ${before.text}`)
            assert.deepEqual(stale(h), [], "stored after the execute bound: never a candidate")
            assert.ok(waiting(h).some((item) => item.key === "prep:msg_execute" && item.text === after.text), "stored, waiting")
            await next(h, result)
            assert.ok(rowFor(h, "prep:msg_execute"), "shown")
        } finally { await h.close(); await control.h.close() }
    })

    it("OVERLAP: a deferred capture that began before the application but read its figure after it is stored, never withheld", async () => {
        // Review r14 B1. A sibling management tool's beforeTool takes the row's deferred capture; its render is held before
        // it reads the figure while the execute (already past its own beforeTool) applies its queue. The capture began
        // before the application, but its figure is read after it: it is the current figure and must reach the next request.
        const control = await applyScene()
        const gate = latch()
        let holding = false
        const { h, calls, result } = await applyScene({ captureWaitMs: 2,
            reconcileGate: () => holding ? (gate.reached = true, gate.promise) : undefined,
            execute: async (h) => {
                h.window(48_000)
                await deferCapture(h)
                holding = true
                const sibling = h.runtime.driver.beforeTool(h.sid)
                await until(() => gate.reached, "the capture's held render")
                const applied = String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
                assert.deepEqual(written(h, "prep:msg_execute"), [], "the capture is still held when the execute returns")
                consumeAppliedTrigger(h)
                holding = false
                gate.open()
                await sibling
                return applied
            } })
        try {
            assert.match(result, /^Executed: 1 op, /)
            const [after] = written(h, "prep:msg_execute")
            assert.ok(after && isBareContextStatus(after.text), `the capture's own figure: ${after?.text}`)
            const [before] = written(control.h, "prep:msg_execute")
            assert.ok(figure(after.text) < figure(before.text), `post-application ${after.text} below the pre-application ${before.text}`)
            assert.equal(calls.length, 0, "never withdrawn")
            assert.deepEqual(stale(h), [], "stored after the execute bound: never a candidate")
            assert.ok(waiting(h).some((item) => item.key === "prep:msg_execute" && item.text === after.text), "stored, waiting")
            await next(h, result)
            assert.ok(rowFor(h, "prep:msg_execute"), "shown")
        } finally { await h.close(); await control.h.close() }
    })

    it("IN MAP: a figure read after the application and stored before the pass is kept by the pass", async () => {
        // Review r14 B1 (the pass's own check). The same held capture, released after the install and before the execute's
        // withdrawal pass: it reads and stores the current figure, so the pass meets its receipt already recorded.
        const control = await applyScene()
        const gate = latch()
        let holding = false
        const { h, calls, result } = await applyScene({ captureWaitMs: 2,
            reconcileGate: () => holding ? (gate.reached = true, gate.promise) : undefined,
            execute: async (h) => {
                h.window(48_000)
                await deferCapture(h)
                holding = true
                const sibling = h.runtime.driver.beforeTool(h.sid)
                await until(() => gate.reached, "the capture's held render")
                const bind = h.toolContext.bindStaleStatus!
                const tool = createExecuteTool({ ...h.toolContext, bindStaleStatus: (sessionID, policy, row) => {
                    const pass = bind(sessionID, policy, row)
                    return pass && (async () => {
                        consumeAppliedTrigger(h)
                        holding = false
                        gate.open()
                        await sibling
                        assert.equal(written(h, "prep:msg_execute").length, 1, "the capture stored its figure before the pass")
                        return pass()
                    })
                } })
                return String(await tool.execute({} as any, h.invocation("msg_execute", "call_execute")))
            } })
        try {
            assert.match(result, /^Executed: 1 op, /)
            const [after] = written(h, "prep:msg_execute")
            assert.ok(after && isBareContextStatus(after.text), `the capture's own figure: ${after?.text}`)
            const [before] = written(control.h, "prep:msg_execute")
            assert.ok(figure(after.text) < figure(before.text), `post-application ${after.text} below the pre-application ${before.text}`)
            assert.equal(calls.length, 0, "the pass makes no call")
            assert.deepEqual(stale(h), [], "stored after the execute bound: never a candidate")
            await next(h, result)
            assert.ok(rowFor(h, "prep:msg_execute"), "shown")
        } finally { await h.close(); await control.h.close() }
    })

    it("LATE ACKNOWLEDGEMENT: a write Core admitted but has not acknowledged when execute binds is kept; acknowledged before, it is withdrawn", async () => {
        // Review r14 S1, under the simple-case rule (Revision 18). The row's deferred capture reads its figure before the
        // application and writes it; Core admits it, but ICM's receipt arrives only after the execute bound. Its store has
        // not completed, so it is not a candidate: kept, shown once. Control: the identical write acknowledged before the
        // execute is settled, a candidate, and withdrawn.
        const scene = (hold: boolean) => {
            const ack = latch()
            return applyScene({ captureWaitMs: 2,
                acknowledge: (key) => hold && key === "prep:msg_execute" ? (ack.reached = true, ack.promise) : undefined,
                execute: async (h) => {
                    await deferCapture(h)
                    const sibling = h.runtime.driver.beforeTool(h.sid)
                    if (hold) await until(() => ack.reached, "the held acknowledgement")
                    else await sibling
                    assert.ok(waiting(h).some((item) => item.key === "prep:msg_execute"), "Core admitted the write")
                    const applied = String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
                    ack.open()
                    await sibling
                    return applied
                } })
        }
        const late = await scene(true), control = await scene(false)
        try {
            for (const [name, { h, calls, result }] of Object.entries({ late, control })) {
                assert.match(result, /^Executed: 1 op, /, name)
                const [draft] = written(h, "prep:msg_execute")
                assert.ok(draft && isBareContextStatus(draft.text), `${name}: the deferred capture's pre-application figure`)
                const k1 = await next(h, result)
                const carried = JSON.stringify(k1.request.messages).includes(JSON.stringify(draft.text).slice(1, -1))
                if (name === "late") {
                    assert.equal(calls.length, 0, "late: not settled when execute bound, so kept")
                    assert.deepEqual(stale(h), [], "late: never a candidate")
                    assert.ok(rowFor(h, "prep:msg_execute") && carried, "late: shown once at k+1 (the accepted residual)")
                } else {
                    assert.deepEqual(calls.map((call) => call.input.key), ["prep:msg_execute"], "control: withdrawn once")
                    assert.deepEqual(stale(h).map((log) => [log.message, log.data.outcome]), [["ICM stale status withdrawn", "withdrawn"]])
                    assert.ok(rowFor(h, "prep:msg_execute") === undefined && !carried, "control: never stored, absent at k+1")
                }
            }
        } finally { await late.h.close(); await control.h.close() }
    })

    it("UNSETTLED: a store still running when execute binds is never a candidate; a lifetime it binds records first sight and the phase closes", async () => {
        // Review r15 blocking, under the simple-case rule (Revision 18). The row's write is held after Core admits it, then
        // released; execute's binding is taken 0 to 8 microtask hops later, so it falls before the receipt is recorded,
        // between the recording and the draft's shown callbacks, and after the store completed. A notice is withdrawn only
        // when its store had completed before the binding. LIFETIME arm (a waiting bare copy, ICM's draft a restatement
        // that binds the management lifetime): never withdrawn; first sight recorded and the phase closes. PLAIN arm: a
        // bare draft; withdrawn only where its store had already completed when the binding was taken.
        let plainKept = 0, plainWithdrawn = 0
        for (let hops = 0; hops <= 8; hops++) for (const lifetime of [true, false]) {
            const ack = latch()
            let completedAtBind = false
            const { h, calls } = await applyScene({ captureWaitMs: 2,
                acknowledge: (key) => key === "prep:msg_execute" && !ack.reached ? (ack.reached = true, ack.promise) : undefined,
                execute: async (h) => {
                    if (lifetime) { h.promote(); await admit(h, BARE); restateManagement(h) }
                    const active = beginIcmApplication(h.context, h.sid, h.entry())
                    try { await h.prepare("msg_execute", 0, { promote: false }) } finally { active.finish() }
                    executeRow(h)
                    const sibling = h.runtime.driver.beforeTool(h.sid)
                    await until(() => ack.reached, "the held acknowledgement")
                    ack.open()
                    for (let hop = 0; hop < hops; hop++) await Promise.resolve()
                    // The store logs this once its shown callbacks have run: a withdrawal needs it logged before binding.
                    completedAtBind = h.logs.some((log) => log.message === "ICM notice stored" && log.data?.key === "prep:msg_execute")
                    const pass = h.toolContext.bindStaleStatus!(h.sid, h.state(), "msg_execute")
                    await sibling
                    await pass?.()
                    return ""
                } })
            try {
                const at = `${lifetime ? "lifetime" : "plain"}, ${hops} hop(s)`
                const [draft] = written(h, "prep:msg_execute")
                assert.ok(draft, `${at}: the row's write`)
                if (lifetime) {
                    assert.equal(calls.length, 0, `${at}: never withdrawn`)
                    assert.equal(h.state().noticeDelivery.management?.key, "prep:msg_execute", `${at}: the lifetime names the key`)
                    await h.complete("msg_execute", 40_500, [{ type: "text", text: "continuing" }], { finish: "stop" })
                    await h.prepare("msg_after")
                    assert.ok(rowFor(h, "prep:msg_execute"), `${at}: the copy is shown`)
                    assert.equal(h.state().noticeDelivery.management?.firstResponseID, "msg_after", `${at}: first sight recorded`)
                    assert.equal(await closesAfterSight(h), true, `${at}: the phase closes`)
                } else {
                    assert.ok(isBareContextStatus(draft.text), `${at}: a bare draft`)
                    if (calls.length) {
                        assert.ok(completedAtBind, `${at}: withdrawn only when its store had completed before the binding`)
                        plainWithdrawn++
                    } else plainKept++
                    assert.ok(calls.length <= 1, `${at}: at most once`)
                }
            } finally { await h.close() }
        }
        assert.ok(plainKept > 0 && plainWithdrawn > 0, `the sweep reaches both sides: kept ${plainKept}, withdrawn ${plainWithdrawn}`)
    })

    it("TWO STORES: two writes of one key whose figures straddle the application share Core's copy, which is kept whichever acknowledgement comes last", async () => {
        // Review r16 B1. The row's deferred capture, taken by a sibling tool, reads its figure before the application; its
        // write is held before Core admits it. After the application a second capture of the same row (prepared again
        // after another row) reads the current figure; Core admits it first, then returns that copy to the held write too.
        // Both receipts name one copy. Only the acknowledgement order differs between the arms. Before Revision 17 the last
        // acknowledgement dated the copy, so the pre-application write acknowledged last withdrew the current figure.
        for (const last of ["old", "new"] as const) {
            const admitOld = latch(), ackNew = latch(), ackOld = latch()
            let admissions = 0, acknowledgements = 0
            let k1: Awaited<ReturnType<typeof next>> | undefined
            const { h, calls, result } = await applyScene({ captureWaitMs: 2,
                admit: (key) => key === "prep:msg_execute" && ++admissions === 1 ? (admitOld.reached = true, admitOld.promise) : undefined,
                acknowledge: (key) => {
                    if (key !== "prep:msg_execute") return undefined
                    const held = ++acknowledgements === 1 ? ackNew : ackOld
                    held.reached = true
                    return held.promise
                },
                execute: async (h) => {
                    h.window(48_000)
                    await deferCapture(h)
                    const old = h.runtime.driver.beforeTool(h.sid)
                    await until(() => admitOld.reached, "the held pre-application write")
                    const applied = String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation("msg_execute", "call_execute")))
                    consumeAppliedTrigger(h)
                    await h.prepare("msg_between", 0, { promote: false })
                    consumeAppliedTrigger(h)
                    const fresh = h.prepare("msg_execute", 0, { promote: false })
                    await until(() => ackNew.reached, "the current figure's write, admitted first")
                    admitOld.open()
                    await until(() => ackOld.reached, "the pre-application write, given the same copy")
                    const [first, second] = last === "old" ? [ackNew, ackOld] : [ackOld, ackNew]
                    first.open()
                    await new Promise((done) => setImmediate(done))
                    second.open()
                    await old; await fresh
                    return applied
                } })
            try {
                const at = `${last} acknowledged last`
                assert.match(result, /^Executed: 1 op, /, at)
                const drafts = written(h, "prep:msg_execute")
                assert.equal(drafts.length, 2, `${at}: two writes of the key`)
                const [pre, post] = drafts
                assert.ok(isBareContextStatus(pre.text) && isBareContextStatus(post.text), `${at}: both bare`)
                assert.ok(figure(post.text) < figure(pre.text), `${at}: ${post.text} after the application, ${pre.text} before it`)
                const copies = waiting(h).filter((item) => item.key === "prep:msg_execute")
                assert.deepEqual(copies.map((item) => item.text), [post.text], `${at}: Core holds one copy, the current figure`)
                assert.equal(calls.length, 0, `${at}: the current figure is never withdrawn`)
                assert.deepEqual(stale(h), [], `${at}: neither write was settled when execute bound`)
                k1 = await next(h, result)
                assert.ok(rowFor(h, "prep:msg_execute"), `${at}: the current figure is shown`)
                assert.ok(JSON.stringify(k1.request.messages).includes(JSON.stringify(post.text).slice(1, -1)), `${at}: k+1 carries it`)
            } finally { await h.close() }
        }
    })

    it("TRIM: one store's receipt trim keeps a key another store is still writing; first sight is recorded and the phase closes", async () => {
        // Review r16 S1 (present without the seam too). Two overlapping writes of the row's key: the row's own bare status,
        // taken by a sibling tool's deferred capture, then a management restatement of the same row (prepared again after
        // another row), whose shown callback binds the
        // management lifetime to the key. Core returns the first copy to both. The restatement's acknowledgement is
        // released 0 to 3 microtask hops after the bare one, so the bare store's trim of the receipt map can run between
        // the restatement's recording and its callback. Before Revision 17 that trim dropped the receipt the lifetime then
        // named, and first sight was never recorded.
        for (const seam of [true, false]) for (let hops = 0; hops <= 3; hops++) {
            const ackBare = latch(), ackRestated = latch()
            let acknowledgements = 0
            const { h, calls } = await applyScene({ captureWaitMs: 2, ...(seam ? {} : { withdraw: false as const }),
                acknowledge: (key) => {
                    if (key !== "prep:msg_execute") return undefined
                    const held = ++acknowledgements === 1 ? ackBare : ackRestated
                    held.reached = true
                    return held.promise
                },
                execute: async (h) => {
                    await deferCapture(h)
                    const bare = h.runtime.driver.beforeTool(h.sid)
                    await until(() => ackBare.reached, "the bare write's acknowledgement")
                    await h.prepare("msg_between", 0, { promote: false })
                    restateManagement(h)
                    const restated = h.prepare("msg_execute", 0, { promote: false })
                    await until(() => ackRestated.reached, "the restatement's acknowledgement")
                    ackBare.open()
                    let hop = 0
                    await new Promise<void>((done) => {
                        const release = () => { if (hop++ < hops) queueMicrotask(release); else { ackRestated.open(); done() } }
                        release()
                    })
                    await bare; await restated
                    return ""
                } })
            try {
                const at = `${seam ? "seam" : "no seam"}, ${hops} hop(s)`
                const [first, second] = written(h, "prep:msg_execute")
                assert.ok(first && isBareContextStatus(first.text), `${at}: the bare status first`)
                assert.ok(second && /MANAGEMENT PHASE · cycle/.test(second.text), `${at}: then a restatement`)
                assert.equal(calls.length, 0, `${at}: nothing withdrawn`)
                assert.equal(h.state().noticeDelivery.management?.key, "prep:msg_execute", `${at}: the lifetime names the key`)
                const receipt = h.runtime.driver.receipts(h.sid)
                assert.ok(receipt.length > 0 && waiting(h).some((item) => item.key === "prep:msg_execute" && receipt.some((r) => r.id === item.id)),
                    `${at}: the receipt is kept`)
                await h.complete("msg_execute", 40_500, [{ type: "text", text: "continuing" }], { finish: "stop" })
                await h.prepare("msg_after")
                assert.ok(rowFor(h, "prep:msg_execute"), `${at}: the copy is shown`)
                assert.equal(h.state().noticeDelivery.management?.firstResponseID, "msg_after", `${at}: first sight recorded`)
                assert.equal(await closesAfterSight(h), true, `${at}: the phase closes`)
            } finally { await h.close() }
        }
    })

    it("SHARED: a key written twice, or written again after execute bound, is kept; written once and settled, it is withdrawn", async () => {
        // The simple-case rule (Revision 18; review r17). TWICE BEFORE: the row's bare status, then a second write of the same
        // key (the row prepared again after another row), both settled before the binding: never a candidate. AGAIN AFTER:
        // the second write begins after the binding: kept (its key's writes changed). FAILED AFTER: a second write that
        // begins after the binding and is refused without a receipt: kept all the same. REPLACED AFTER: the record replaced
        // after the binding by a write outside a store (no write begun): kept. CONTROL: one settled write, withdrawn.
        type Arm = "control" | "twiceBefore" | "againAfter" | "failedAfter" | "replacedAfter"
        const arm = (kind: Arm) => {
            let refuse = false
            return applyScene({ ...(kind === "failedAfter" ? { receipt: (receipt: any) => refuse ? { id: "" } : receipt } : {}),
                execute: async (h) => {
                    await h.prepare("msg_execute")
                    const [draft] = written(h, "prep:msg_execute")
                    assert.ok(draft && isBareContextStatus(draft.text))
                    const again = async () => {
                        await h.prepare("msg_between", 0, { promote: false })
                        consumeAppliedTrigger(h)
                        await h.prepare("msg_execute", 0, { promote: false })
                    }
                    if (kind === "twiceBefore") await again()
                    const pass = h.toolContext.bindStaleStatus!(h.sid, h.state(), "msg_execute")!
                    if (kind === "againAfter") await again()
                    if (kind === "failedAfter") { refuse = true; await again(); refuse = false }
                    if (kind === "replacedAfter")
                        assert.notEqual(await h.state().requestContext.store!({ producer: "icm", key: "prep:msg_execute", text: draft.text, kind: "event" }), "refused")
                    await pass()
                    return ""
                } })
        }
        const arms: Record<string, Awaited<ReturnType<typeof arm>>> = {}
        for (const kind of ["control", "twiceBefore", "againAfter", "failedAfter", "replacedAfter"] as Arm[]) arms[kind] = await arm(kind)
        try {
            assert.deepEqual(arms.control.calls.map((call: any) => call.input.key), ["prep:msg_execute"], "CONTROL: one settled write, withdrawn")
            for (const kind of ["twiceBefore", "againAfter", "failedAfter", "replacedAfter"] as const) {
                assert.equal(arms[kind].calls.length, 0, `${kind}: kept`)
                assert.ok(waiting(arms[kind].h).some((item) => item.key === "prep:msg_execute"), `${kind}: the copy still waits`)
            }
            assert.deepEqual(stale(arms.twiceBefore.h), [], "twice before: never a candidate")
            for (const kind of ["againAfter", "failedAfter", "replacedAfter"] as const)
                assert.deepEqual(stale(arms[kind].h).map((log) => log.message), [KEPT_CHANGED], `${kind}: decided, kept`)
        } finally { for (const scene of Object.values(arms)) await scene.h.close() }
    })

    it("ORDER: a write of a key being withdrawn waits for the withdrawal, so Core admits it as a new copy and it is shown", async () => {
        // Review r17. While the settled bare status is being withdrawn, a second capture of the same row writes its key.
        // Were that write to reach Core first, Core would return the copy being withdrawn, and the write's text would be lost
        // with it. The store waits for the withdrawal; Core then admits the write anew (CP-ocp-124 P-9).
        let second: Promise<unknown> | undefined
        const { h, calls } = await applyScene({
            withdraw: async (input, real, h) => {
                second = (async () => {
                    await Promise.resolve()
                    await h.prepare("msg_between", 0, { promote: false })
                    consumeAppliedTrigger(h)
                    await h.prepare("msg_execute", 0, { promote: false })
                })()
                // Review r18 M1: pinned on the wait itself, not on event-loop turns.
                await until(() => logged(h, WAITS) || written(h, "prep:msg_execute").length >= 2, "the second store waits or reaches Core")
                assert.equal(written(h, "prep:msg_execute").length, 1, "the second store waits; it has not reached Core")
                return real(input)
            },
            execute: async (h) => {
                await h.prepare("msg_execute")
                await withdrawNow(h, "msg_execute")
                await second
                return ""
            } })
        try {
            assert.deepEqual(calls.map((call) => call.input.key), ["prep:msg_execute"], "the settled bare status is withdrawn")
            const drafts = written(h, "prep:msg_execute")
            assert.equal(drafts.length, 2, "the second write was made")
            const copies = waiting(h).filter((item) => item.key === "prep:msg_execute")
            assert.deepEqual(copies.map((item) => item.text), [drafts[1].text], "Core holds the second write's own copy")
            assert.notEqual(copies[0].id, calls[0].input.noticeID, "a new copy, not the withdrawn one")
        } finally { await h.close() }
    })

    it("WAITING STORE: a store that waited for a withdrawal keeps its draft's policy; replaced meanwhile, the draft is dropped", async () => {
        // Review r18 (related authority check). Fixture-only ordering (CP section 8.13: native Core never stores a key twice
        // while its execute runs); this pins the cheap guard. A second write of the row's key waits for the withdrawal; the
        // entry's policy object is replaced while it waits. Before Revision 19 the store took the replacement on waking and
        // wrote the old draft under it. CONTROL: no replacement; the write is admitted anew after the withdrawal.
        for (const replace of [false, true]) {
            const hold = latch()
            let second: Promise<unknown> | undefined
            const { h, calls } = await applyScene({
                withdraw: async (input, real) => { hold.reached = true; await hold.promise; return real(input) },
                execute: async (h) => {
                    await h.prepare("msg_execute")
                    const pass = withdrawNow(h, "msg_execute")
                    await until(() => hold.reached, "the withdrawal in flight")
                    await h.prepare("msg_between", 0, { promote: false })
                    consumeAppliedTrigger(h)
                    second = h.prepare("msg_execute", 0, { promote: false }).catch(() => undefined)
                    await until(() => logged(h, WAITS), "the second store waits")
                    if (replace) { const entry = h.entry(); entry.policy = { ...entry.policy! } }
                    hold.open()
                    await pass; await second
                    return ""
                } })
            try {
                const at = replace ? "replaced" : "control"
                assert.equal(calls.length, 1, `${at}: the settled bare status is withdrawn`)
                const drafts = written(h, "prep:msg_execute")
                const copies = waiting(h).filter((item) => item.key === "prep:msg_execute")
                if (replace) {
                    assert.equal(drafts.length, 1, "replaced: the waiting draft is dropped, never written under the replacement")
                    assert.deepEqual(copies, [], "replaced: nothing waits under the key")
                } else {
                    assert.equal(drafts.length, 2, "control: the second write is made")
                    assert.deepEqual(copies.map((item) => item.text), [drafts[1].text], "control: Core holds its own new copy")
                    assert.notEqual(copies[0].id, calls[0].input.noticeID)
                }
            } finally { await h.close() }
        }
    })

    it("BOUND: the policy is bound before the application; replaced while it installs, the pass withdraws nothing", async () => {
        // Review r14 S2. The entry's policy is replaced in a microtask queued by the real install's completion callback, so
        // between the application and the pass. Control: the identical microtask without the replacement.
        for (const replace of [false, true]) {
            const { h, calls, result } = await applyScene({ execute: async (h) => {
                await h.prepare("msg_execute")
                executeRow(h)
                const commit = h.toolContext.commitPolicyGraph
                const tool = createExecuteTool({ ...h.toolContext, commitPolicyGraph: async (input: any) => {
                    const committed: any = await commit(input)
                    const installed = committed?.installed
                    if (committed) committed.installed = (applied: any) => {
                        installed?.call(committed, applied)
                        queueMicrotask(() => { if (replace) { const entry = h.entry(); entry.policy = { ...entry.policy! } } })
                    }
                    return committed
                } })
                return String(await tool.execute({} as any, h.invocation("msg_execute", "call_execute")))
            } })
            try {
                assert.match(result, /^Executed: 1 op, /)
                assert.equal(calls.length, replace ? 0 : 1, replace ? "no withdrawal under a replaced policy" : "control: withdrawn")
                assert.equal(waiting(h).some((item) => item.key === "prep:msg_execute"), replace, "the notice is left as it was")
                assert.equal(stale(h).some((log) => log.message === "ICM stale status withdrawal stopped: the session's entry changed"), replace)
            } finally { await h.close() }
        }
    })

    it("BIND: only the entry's own policy binds; another policy object, or no entry, binds nothing", async () => {
        const { h } = await applyScene({ execute: async (h) => { await h.prepare("msg_execute"); return "" } })
        try {
            assert.equal(typeof h.toolContext.bindStaleStatus!(h.sid, h.state(), "msg_execute"), "function", "the entry's own policy binds")
            assert.equal(h.toolContext.bindStaleStatus!(h.sid, { ...h.state() } as any, "msg_execute"), undefined, "another policy object binds nothing")
            assert.equal(h.toolContext.bindStaleStatus!("ses_absent" as any, h.state(), "msg_execute"), undefined, "no entry binds nothing")
        } finally { await h.close() }
    })

    it("ENTRY: each dispatch rechecks the session's entry; a set-aside, a replaced entry or a replaced policy between two stops the loop", async () => {
        // Astra item 6. Two bare notices of the row: the row's own and a planted floor-suffix copy, dispatched in turn.
        const changes: Record<string, ((h: Fixture) => void) | undefined> = {
            control: undefined,
            setAside: (h) => h.runtime.owner.setAside(h.sid, "test: set aside between dispatches"),
            entryReplaced: (h) => { h.runtime.owner.sessions.set(h.sid, { ...h.entry() }) },
            policyReplaced: (h) => { const entry = h.entry(); entry.policy = { ...entry.policy! } },
        }
        for (const [name, change] of Object.entries(changes)) {
            let dispatched = 0
            const { h, calls } = await applyScene({
                withdraw: async (input, real, h) => { const outcome = await real(input); if (++dispatched === 1) change?.(h); return outcome },
                execute: async (h) => {
                    await h.prepare("msg_execute")
                    const [draft] = written(h, "prep:msg_execute")
                    assert.ok(draft && isBareContextStatus(draft.text))
                    assert.equal(await h.state().requestContext.store!({ producer: "icm", key: "prep:msg_execute:floor", text: draft.text, kind: "event" }), "stored")
                    await withdrawNow(h, "msg_execute")
                    return ""
                } })
            try {
                assert.deepEqual(calls.map((call) => call.input.key), change ? ["prep:msg_execute"] : ["prep:msg_execute", "prep:msg_execute:floor"], name)
                assert.equal(waiting(h).some((item) => item.key === "prep:msg_execute:floor"), !!change, `${name}: the second notice is left as it was`)
                assert.equal(stale(h).some((log) => log.message === "ICM stale status withdrawal stopped: the session's entry changed"), !!change, name)
            } finally { await h.close() }
        }
    })

    it("OUTCOMES: delivered, not-owner, failure and an unrecognized answer leave the notice as it was and never fail the execute", async () => {
        const scenes = {
            delivered: await applyScene({ withdraw: async (input, real, h) => { h.core.drive.deliverStepBoundary(); return real(input) } }),
            notOwner: await applyScene({ withdraw: async (input, _real, h) => h.core.asPlugin(PEER).withdrawNotice(input) }),
            thrown: await applyScene({ withdraw: async () => { throw new Error("injected withdrawal failure") } }),
            unrecognized: await applyScene({ withdraw: async () => ({ status: "maybe" }) }),
        }
        try {
            for (const [name, scene] of Object.entries(scenes)) {
                assert.match(scene.result, /^Executed: 1 op, /, `${name}: the execute succeeds`)
                assert.equal(scene.calls.length, 1, name)
                if (name !== "delivered") assert.ok(waiting(scene.h).some((item) => item.key === "prep:msg_execute"), `${name}: still waiting`)
                await next(scene.h, scene.result)
                assert.ok(rowFor(scene.h, "prep:msg_execute"), `${name}: shown as before (the inherited stale line)`)
            }
            const outcome = (scene: { h: Fixture }) => {
                // No answer, or an error: not confirmed either way (CP-ocp-124 P-8; review r18 M1).
                const log = stale(scene.h).find((item) => item.message === "ICM stale status not withdrawn"
                    || item.message === "ICM stale status withdrawal not confirmed")
                assert.ok(log, "the outcome is logged")
                return log
            }
            assert.deepEqual([outcome(scenes.delivered).level, outcome(scenes.delivered).data.outcome], ["debug", "delivered"])
            assert.deepEqual([outcome(scenes.notOwner).level, outcome(scenes.notOwner).data.outcome], ["warn", "not-owner"])
            assert.deepEqual([outcome(scenes.thrown).level, outcome(scenes.thrown).data.outcome], ["warn", "failed"])
            assert.deepEqual([outcome(scenes.unrecognized).level, outcome(scenes.unrecognized).data.outcome], ["warn", "failed"])
            assert.deepEqual([outcome(scenes.delivered), outcome(scenes.notOwner), outcome(scenes.thrown), outcome(scenes.unrecognized)]
                .map((log) => log.message), ["ICM stale status not withdrawn", "ICM stale status not withdrawn",
                "ICM stale status withdrawal not confirmed", "ICM stale status withdrawal not confirmed"], "a definite answer is 'not withdrawn'; none is 'not confirmed'")
        } finally { for (const scene of Object.values(scenes)) await scene.h.close() }
    })

    it("RE-STORE: after the withdrawal an ordinary retry writes nothing; a later write of the key is admitted anew and kept", async () => {
        // Core admits a withdrawn key anew (CP-ocp-124 P-9). Revision 18 drops the hold-back that withheld it: a second write
        // of the key after the execute is an overlap, and the simple-case rule keeps it (shown once at most).
        const seam = await applyScene()
        try {
            assert.equal(seam.calls.length, 1, "withdrawn")
            const [draft] = written(seam.h, "prep:msg_execute")
            assert.equal(await seam.h.state().requestContext.store!({ producer: "icm", key: "prep:msg_execute", text: draft.text, kind: "event" }),
                "stored", "a later write is admitted anew")
            assert.ok(waiting(seam.h).some((item) => item.key === "prep:msg_execute"), "and waits: kept, no second withdrawal")
            assert.equal(seam.calls.length, 1)
            // The ordinary retry: a refusing route already stored the row's draft, so a retry writes nothing.
            await seam.h.prepare("msg_execute", 1)
            assert.equal(written(seam.h, "prep:msg_execute").length, 2, "an ordinary retry writes nothing more")
            // A request-only draft carries the phase indicator during management, so a carrier change that stores it late
            // stores a notice C-2 keeps whole (Sean's rule withdraws only the bare figure).
            const flip = await applyScene({ carrier: "allow" })
            try {
                flip.h.carrier("refuse")
                await flip.h.prepare("msg_execute", 1)
                const [late] = written(flip.h, "prep:msg_execute")
                assert.ok(late && /^\n?ICM · MANAGEMENT PHASE/.test(late.text) && !isBareContextStatus(late.text), `mixed: ${late?.text.slice(0, 80)}`)
            } finally { await flip.h.close() }
        } finally { await seam.h.close() }
    })

    it("ONCE: each notice is decided once; a second call for the row makes no second withdrawal", async () => {
        const { h, calls } = await applyScene()
        try {
            await withdrawNow(h, "msg_execute")
            assert.equal(calls.length, 1)
        } finally { await h.close() }
    })

    it("PARKED (CP-ctx-103): an entry set aside for another owner's takeover makes no withdrawal call", async () => {
        for (const parked of [false, true]) {
            const { h, calls } = await applyScene({ execute: async (h) => {
                await h.prepare("msg_execute")
                assert.ok(written(h, "prep:msg_execute").some((write) => isBareContextStatus(write.text)), "the row's bare status is stored")
                // Bound as execute-management binds it, before its application; then parked during it.
                const withdraw = h.toolContext.bindStaleStatus!(h.sid, h.state(), "msg_execute")
                assert.ok(withdraw, "bound while the entry is owned")
                // CP-ctx-103 M5: the same park a refused read, write or context hook performs.
                if (parked) h.runtime.owner.setAside(h.sid, ICM_NOT_MANAGING)
                await withdraw()
                return ""
            } })
            try {
                assert.equal(calls.length, parked ? 0 : 1, parked ? "no call for a parked entry" : "control: the owned entry withdraws")
                assert.equal(waiting(h).some((item) => item.key === "prep:msg_execute"), parked, "a parked entry leaves the notice as it was")
            } finally { await h.close() }
        }
    })

    it("PENDING TRACKING: a bare status's receipt is not among ICM's retained receipts, so its withdrawal leaves no pending dependency", async () => {
        let receipts: readonly { id: string }[] = []
        const { h, calls } = await applyScene({ withdraw: async (input, real, h) => { receipts = h.runtime.driver.receipts(h.sid); return real(input) } })
        try {
            assert.equal(calls.length, 1)
            assert.equal(receipts.some((receipt) => receipt.id === calls[0].input.noticeID), false)
        } finally { await h.close() }
    })

    it("RESTART: an acknowledged withdrawal survives a restart; a process that never held the receipt withdraws nothing", async () => {
        const done = await applyScene()
        const snapshot = done.h.core.drive.snapshot()
        await done.h.close()
        const restored = await createA3Fixture({ carrier: "refuse", snapshot, noticeInbox: { withdraw: true } })
        try {
            restored.core.drive.deliverStepBoundary()
            assert.equal(rowFor(restored, "prep:msg_execute"), undefined, "never stored after the restart")
        } finally { await restored.close() }
        // Stored by one process, applied after a restart: the new process holds no receipt (the residual: shown once).
        const before = await applyScene({ execute: async (h) => { await h.prepare("msg_execute"); return "" } })
        const waitingSnapshot = before.h.core.drive.snapshot()
        await before.h.close()
        const calls: any[] = []
        const fresh = await createA3Fixture({ carrier: "refuse", snapshot: waitingSnapshot,
            noticeInbox: { withdraw: async (input, real) => { calls.push(input); return real(input) } } })
        try {
            assert.ok(waiting(fresh).some((item) => item.key === "prep:msg_execute"))
            assert.equal(fresh.toolContext.bindStaleStatus!(fresh.sid, {} as any, "msg_execute"), undefined, "no entry here: nothing to bind")
            assert.equal(calls.length, 0)
            fresh.core.drive.deliverStepBoundary()
            assert.ok(rowFor(fresh, "prep:msg_execute"))
        } finally { await fresh.close() }
    })

    it("OVERFLOW FLOOR: a queue the floor applies makes no withdrawal; the floor's own notice carries the figure after it", async () => {
        const { h, calls } = await applyScene({ execute: async (h) => {
            h.append({ id: "msg_big", type: "assistant", agent: "build", model: CLAUDE, finish: "tool-calls",
                time: { created: (h.core.drive.snapshot().clock + 1) * 100, completed: (h.core.drive.snapshot().clock + 1) * 100 + 1 },
                content: [tool("call_big", "overflow output ".repeat(8000))] })
            h.window(50_000)
            const before = await h.prepare("msg_floor", 0, { finish: false })
            assert.equal(before.projection.overTrigger, true, "the request crosses the transport trigger")
            const outcome = await h.floor(before)
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome).slice(0, 300))
            await h.prepare("msg_floor", 0, { promote: false })
            return ""
        } })
        try {
            assert.equal(h.state().stagedOps.length, 0, "the floor applied the staged queue")
            const [floor] = written(h, "prep:msg_floor:floor")
            assert.ok(floor && /queued management/.test(floor.text) && /\[context: /.test(floor.text), `the floor notice: ${floor?.text.slice(0, 120)}`)
            assert.equal(calls.length, 0, "no execute, no withdrawal")
            h.core.drive.deliverStepBoundary()
            assert.ok(rowFor(h, "prep:msg_floor:floor"), "shown")
        } finally { await h.close() }
    })

    it("CONTAINMENT: a rejecting withdrawal never fails the execute or its application", async () => {
        const { h, result, calls } = await applyScene({ execute: async (h) => {
            await h.prepare("msg_execute")
            h.append({ id: "msg_execute", type: "assistant", agent: "build", model: CLAUDE,
                content: [{ type: "tool", id: "call_execute", name: "execute-management", state: { status: "running", input: {}, metadata: {} },
                    time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
            return createExecuteTool({ ...h.toolContext, bindStaleStatus: () => async () => { throw new Error("rejected") } })
                .execute({} as any, h.invocation("msg_execute", "call_execute"))
                .then(String, (error) => assert.fail(`execute-management threw: ${error}`))
        } })
        try {
            assert.match(result, /^Executed: 1 op, /)
            assert.equal(h.state().stagedOps.length, 0, "applied")
            assert.equal(calls.length, 0)
            assert.ok(h.logs.some((log) => log.level === "warn" && log.message === "ICM stale status withdrawal failed; the applied queue is unaffected"))
        } finally { await h.close() }
    })
})

describe("CP-ctx-094 C-2 — an application whose every operation was dropped makes no call", () => {
    const CHILD = "ses_child00000000000000000000000000"
    const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
    async function region() {
        const { registry } = await injectedModernRegistry()
        const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
        setContextCount(f.state, { count: 19_999, usagePct: 100, provenance: "measured", basis: { kind: "establish" } })
        const start: any = { id: "p-startCC", type: "tool", callID: "startCC", tool: "task", state: { status: "completed", input: {},
            output: `<task id="${CHILD}" state="running">\n<summary>Async task started</summary>\n<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
            title: "task", metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: f.state.sessionId }, time: { start: 1, end: 2 } } }
        f.raw.find((m: any) => m.info.id === "R1")!.parts.push(start)
        const cb: any = message("callback", 3, [{ id: "prt_callback", type: "text", synthetic: true,
            text: callbackEnvelopePrefix(CHILD, "completed") + "RAW REGION BODY ".repeat(2000) + callbackEnvelopeSuffix("completed") }], "user")
        Object.assign(cb.info, { sessionID: f.state.sessionId, providerID: IDENTITY.providerId, modelID: IDENTITY.modelId,
            model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId } })
        f.raw.splice(3, 0, cb)
        f.ready()
        f.state.messageRefs.byRef.set("msg9000", "callback")
        f.state.messageRefs.byRawId.set("callback", "msg9000")
        await f.own("body-author")
        await createDistillTool(f.context).execute({ targets: [{ id: "msg9000-task_result", distillation: "SMALL REGION" }] },
            f.callContext("body-author", "distill-call"))
        assert.equal(f.state.stagedOps.length, 1, "fixture: a region distill is staged")
        return f
    }
    for (const route of ["exact", "degraded"] as const)
        it(`OPCOUNT ${route} route: ${route === "exact" ? "CONTROL: an applied operation withdraws" : "zero applied operations, no withdrawal"}`, async () => {
            const f = await region()
            const calls: Array<[string, string]> = []
            await f.own("execute-author")
            const result = String(await kernelExecuteTool({ ...f.context,
                bindStaleStatus: (sessionID: string, _policy: unknown, row: string) => async () => { calls.push([sessionID, row]) } })
                .execute({} as any, f.callContext("execute-author", route === "exact" ? "execute-call" : "absent-execute-call")))
            assert.match(result, route === "exact" ? /^Executed: 1 op,/ : /^Executed: 0 ops,/)
            assert.deepEqual(calls, route === "exact" ? [[f.state.sessionId, "execute-author"]] : [])
        })
})

describe("CP-ctx-094 C-2 — the bare-figure test, the key parser and the seam adapter", () => {
    it("BARE: every form formatContextFigure emits is bare; a threshold sentence, a second line or other text is not", async () => {
        const h = await createA3Fixture({ carrier: "refuse" })
        try {
            await h.prepare("msg_figure")
            const live = formatContextFigure(h.state(), h.config)
            assert.ok(live && isBareContextStatus(live), `the formatter's own output: ${live}`)
        } finally { await h.close() }
        const tokens = [0, 7, 999, 1000, 44_049, 958_000, 1_234_567]
        for (const used of tokens) for (const approx of ["~", ""]) for (const suffix of ["", ` | ~${formatTopologyTokens(914_000)} before model input limit`,
            ` | ~${formatTopologyTokens(512)} before model input limit, ICM-derived estimate`]) {
            const text = `ICM · [context: ${approx}${formatTopologyTokens(used)}/${formatTopologyTokens(958_000)} tokens (${approx}5%)${suffix}]`
            assert.equal(isBareContextStatus(text), true, text)
            assert.equal(isBareContextStatus(`  ${text}\n`), true, "surrounding whitespace only")
            const body = text.slice(0, -1)
            for (const other of [`${body} — approaching the model input limit. Consider whether any completed work can be optimized now. Otherwise, continue with your task.]`,
                `ICM · MANAGEMENT PHASE · cycle 2\n${text}`, `${text}\n<context-topology>`, `${text} extra`, `ICM · WORK PHASE\n${text}`])
                assert.equal(isBareContextStatus(other), false, other)
        }
        for (const value of [undefined, null, 3, "", "ICM · [context: ]"]) assert.equal(isBareContextStatus(value), false, String(value))
    })

    it("KEY: only a preparation key names a row", () => {
        assert.equal(preparationNoticeRow("prep:msg_abc"), "msg_abc")
        assert.equal(preparationNoticeRow("prep:msg_abc:floor"), "msg_abc")
        for (const key of ["reset", "prep:", "prep:msg_abc:other", "xprep:msg_abc", "prep:msg_abc:floor:floor"])
            assert.equal(preparationNoticeRow(key), undefined, key)
    })

    it("SEAM: detected by function only; total; Core's four answers pass, anything else is failed", async () => {
        const logs: any[] = []
        const logger: any = { forSession: () => logger, warn: (message: string, data: any) => logs.push({ message, data }) }
        assert.equal(createNoticeWithdraw(undefined, logger), undefined)
        assert.equal(createNoticeWithdraw({}, logger), undefined)
        assert.equal(createNoticeWithdraw({ withdrawNotice: undefined }, logger), undefined, "the Promise adapter's undefined property")
        assert.equal(createNoticeWithdraw({ withdrawNotice: {} }, logger), undefined)
        const input = { sessionID: "ses_x", noticeID: "msg_n", key: "prep:msg_r" }
        for (const status of ["withdrawn", "delivered", "absent", "not-owner"] as const) {
            let seen: unknown
            const withdraw = createNoticeWithdraw({ withdrawNotice: async (value: unknown) => { seen = value; return { status } } }, logger)!
            assert.equal(await withdraw(input), status)
            assert.deepEqual(seen, input)
        }
        const total = (seam: () => Promise<unknown>) => createNoticeWithdraw({ withdrawNotice: seam }, logger)!(input)
            .catch((error) => assert.fail(`the adapter threw: ${error}`))
        assert.equal(await total(async () => ({ status: "maybe" })), "failed")
        assert.equal(await total(async () => undefined), "failed")
        assert.equal(await total(async () => { throw new Error("boom") }), "failed")
        assert.deepEqual(logs.map((log) => log.message), ["ICM notice withdrawal returned an unrecognized result",
            "ICM notice withdrawal returned an unrecognized result", "ICM notice withdrawal failed; the notice is left as it was"])
    })
})
