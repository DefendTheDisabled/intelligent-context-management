/**
 * Gap Phase 2 P5-b (design c5605ef section 4.3; review 47ecc86e section 3): `execute` installs an accepted,
 * unnormalized batch that Core applied at its tool read's revision. With live withholding, recovery is qualified at
 * that installation from the tool's own full read (its S14 revision captured before that read), so the next
 * preparation's recovery takes its quick path instead of a fresh policy read and plan. The whole post-install live
 * set is covered: the batch touched no withholding record and the bridge's own plan retires and rebinds nothing.
 * Anything unproved declines; the ordinary recovery path then runs exactly as before.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createWithholdingRecovery, setExecuteRecoveryQualificationForTests } from "../lib/host/v2/withholding-recovery"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { createA3Fixture, tool, model as a3Model } from "./host-v2-a3-phaseb-fixture"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { createSessionState } from "../lib/state/state"

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
const QUALIFIED = "ICM withholding recovery qualified from execute's installation"
const DECLINED = "ICM withholding recovery not qualified from execute's installation; the next preparation reads"
const historyReads = (h: Fixture) => h.calls.allBodies + (h.services.rowIndex?.stats().hydrations ?? 0)
const withoutCursor = (q: ReturnType<Fixture["services"]["recoveryQualification"]>) => q && { ...q, cursor: undefined }

/** A settled session whose floor withheld a large output: live withholding exists and recovery is qualified. */
async function withLiveWithholding(fixture: Parameters<typeof createA3Fixture>[0] = {}) {
    const h = await createA3Fixture({ carrier: "allow", rowIndex: true,
        change: (config) => { config.tools.settings.appliedCallPlaceholders = true }, ...fixture })
    await h.prepare("msg_p5_warm"); await h.complete("msg_p5_warm", 10100)
    await h.complete("msg_p5_large", undefined, [tool("call_p5_big", "recoverable output ".repeat(40000))])
    h.window(40000)
    h.state().contextAwareness.managementPhaseActive = true
    const before = await h.prepare("msg_p5_floor", 0, { finish: false })
    assert.equal(before.projection.overTrigger, true)
    const outcome = await h.floor(before)
    assert.equal(outcome.floor.accepted, "commit", `the floor committed: ${JSON.stringify(outcome)}`)
    await h.prepare("msg_p5_floor", 0, { promote: false })
    await h.complete("msg_p5_floor", 10300)
    assert.ok(h.state().overflowWithheldCallIds.has("call_p5_big"), "premise: live withholding")
    assert.ok(h.services.recoveryQualification(h.sid), "premise: recovery is qualified")
    return h
}

/** Stage a compress and execute it; then the next preparation. Returns what that preparation's recovery read. */
async function executeThenPrepare(h: Fixture, tag: string, hooks: { beforeExecute?: (h: Fixture) => void
    afterInstall?: (h: Fixture) => Promise<void> | void } = {}) {
    h.state().contextAwareness.managementPhaseActive = true
    await h.stage("The earlier evidence establishes the needed facts, with their rationale. ".repeat(20), "msg0002", `_${tag}`)
    hooks.beforeExecute?.(h)
    const logsBefore = h.logs.length
    assert.match(String(await h.execute(`_${tag}`)), /^Executed: 1 op/)
    const installLogs = h.logs.slice(logsBefore)
    await hooks.afterInstall?.(h)
    const accounting = h.services.accounting as any, preRender = accounting.preRender
    let reads = 0
    accounting.preRender = async (...args: any[]) => {
        const start = historyReads(h)
        try { return await preRender(...args) } finally { reads += historyReads(h) - start }
    }
    try { await h.prepare(`msg_${tag}_next`) } finally { accounting.preRender = preRender }
    return { reads, qualified: installLogs.some((log) => log.message === QUALIFIED),
        declined: installLogs.find((log) => log.message === DECLINED)?.data?.reason as string | undefined,
        qualification: h.services.recoveryQualification(h.sid), withheld: [...h.state().overflowWithheldCallIds].sort() }
}

test("gap P5-b: execute's installation qualifies recovery; the next preparation reads nothing for it, equal to the ordinary path", async () => {
    const h = await withLiveWithholding()
    let r: Awaited<ReturnType<typeof executeThenPrepare>>
    try { r = await executeThenPrepare(h, "p5") } finally { await h.close() }
    assert.equal(r.qualified, true, `qualified at installation (declined: ${r.declined})`)
    assert.equal(r.reads, 0, "recovery read no history at the next preparation")
    setExecuteRecoveryQualificationForTests(false)
    const o = await withLiveWithholding()
    let ordinary: Awaited<ReturnType<typeof executeThenPrepare>>
    try { ordinary = await executeThenPrepare(o, "p5") } finally { setExecuteRecoveryQualificationForTests(true); await o.close() }
    assert.ok(ordinary.reads > 0, "calibration: the ordinary path reads history to requalify")
    assert.equal(ordinary.qualified, false)
    assert.deepEqual(withoutCursor(r.qualification), withoutCursor(ordinary.qualification), "the same qualification as the ordinary path")
    assert.deepEqual(r.withheld, ordinary.withheld, "the same withholding outcome")
})

/** Unit: qualifyExecute over a hand-built read and transition (each decline isolated against a qualifying control). */
function unit() {
    const logs: Array<{ message: string; data: any }> = []
    const logger: any = { forSession: () => logger, debug: (message: string, data: any) => logs.push({ message, data }), info() {}, warn() {}, error() {} }
    const meta = (kind: string) => ({ v: ICM_RECORD_META_VERSION, kind })
    const entry = (id: string, createdSeq: number, kind: string, record: object, extra: object = {}) =>
        ({ id, createdSeq, kind: "replace", targets: [], supersedes: [], masked: false, meta: meta(kind), record: { id, meta: meta(kind), ...record }, ...extra })
    const wh = entry("icm_wh_live", 5, "withholding", { kind: "replace", field: "tool.output", target: { messageID: "msg_big", callID: "call_big" },
        value: "withheld", recoverable: true })
    const prune = entry("icm_prune", 6, "prune", { kind: "replace", field: "tool.output", target: { messageID: "msg_other", callID: "call_other" }, value: "pruned" })
    const slot: any = { latestViewRevision: 9, policy: { ...createSessionState(), requestContext: { servingModel: { providerID: "p", modelID: "m" } } } }
    const recovery = createWithholdingRecovery({ context: {} as any, config: deepCloneConfig(defaultConfig), logger,
        getSlot: () => slot, value: (async () => { throw new Error("unused") }) as any, changed() {} })
    const view = (records: object[]) => ({ revision: 8, owner: "icm", enrolledSeq: 1, rows: [], commits: [], records })
    const basis = (records: object[]): any => ({ revision: 8, handoverBoundary: null, boundary: null, view: view(records),
        mapped: { messages: [], rowByID: new Map(), bySeq: new Map(), shells: new Map() }, policyGraph: { graph: {}, regions: {} } })
    const compress = { id: "icm_new", kind: "omit", meta: meta("compress") }
    const transition = (over: Record<string, unknown> = {}): any => ({ basis: basis([wh, prune]), plan: { retire: [], records: [] },
        compiled: { records: [compress], retire: [], supersede: [] }, base: 8, revision: 9, normalized: false, ...over })
    const capture = (over: Record<string, unknown> = {}): any => ({ slot, captured: "log:1", predecessor: null, ...over })
    const run = (c = capture(), t = transition(), id = "ses_p5_unit") => {
        logs.length = 0
        recovery.forget(id)
        const ok = recovery.qualifyExecute(id as any, c, t)
        return { ok, reason: logs.find((log) => log.message === DECLINED)?.data?.reason as string | undefined, q: recovery.qualification(id) }
    }
    return { slot, recovery, wh, prune, entry, basis, transition, capture, run }
}

test("gap P5-b unit: a qualifying transition publishes the read's capture, the installed revision and the serving model", () => {
    const u = unit(), r = u.run()
    assert.equal(r.ok, true, `qualified (declined: ${r.reason})`)
    assert.equal(r.q?.cursor, "log:1", "the cursor is the capture taken before the tool's read")
    assert.equal(r.q?.recordRevision, 9, "at the installed revision")
    assert.equal(r.q?.model, JSON.stringify(["p", "m"]))
    assert.deepEqual(r.q?.rows, ["msg_big"], "the dependencies of the whole live set")
})

test("gap P5-b unit: every unproved transition declines, and only this optimization", () => {
    const u = unit()
    const reason = (c: any, t: any) => { const r = u.run(c, t); assert.equal(r.ok, false); assert.equal(r.q, undefined, "nothing published"); return r.reason }
    assert.equal(reason(u.capture({ slot: {} }), u.transition()), "lifetime")
    assert.equal(reason(u.capture(), u.transition({ normalized: true })), "normalized")
    assert.equal(reason(u.capture(), u.transition({ base: 7 })), "base")
    u.slot.latestViewRevision = 10
    assert.equal(reason(u.capture(), u.transition()), "overtaken")
    u.slot.latestViewRevision = 9
    assert.equal(reason(u.capture({ predecessor: {} }), u.transition()), "predecessor")
    const served = u.slot.policy.requestContext
    u.slot.policy.requestContext = {}
    assert.equal(reason(u.capture(), u.transition()), "no serving model")
    u.slot.policy.requestContext = served
    const unknown = { ...u.prune, meta: undefined, record: { ...u.prune.record, meta: undefined } }
    assert.equal(reason(u.capture(), u.transition({ basis: u.basis([u.wh, unknown]) })), "unproved record kind")
    assert.equal(reason(u.capture(), u.transition({ compiled: { records: [{ id: "icm_wh_new", kind: "replace", meta: { kind: "withholding" } }], retire: [], supersede: [] } })), "new withholding")
    for (const compiled of [{ records: [], retire: ["icm_wh_live"], supersede: [] },
        { records: [], retire: [], supersede: [{ by: "icm_new", ids: ["icm_wh_live"] }] }])
        assert.equal(reason(u.capture(), u.transition({ compiled })), "withholding touched", JSON.stringify(compiled))
    assert.equal(reason(u.capture(), u.transition({ closure: ["icm_wh_live"] })), "withholding touched", "Core's closure")
    const masking = { ...u.prune, supersedes: ["icm_wh_masked"] }, masked = { ...u.wh, id: "icm_wh_masked", masked: true }
    assert.equal(reason(u.capture(), u.transition({ basis: u.basis([u.wh, masked, masking]), compiled: { records: [], retire: ["icm_prune"], supersede: [] } })),
        "withholding touched", "retiring a record that masks a withholding would unmask it")
    assert.equal(reason(u.capture(), u.transition({ compiled: { records: [], retire: ["icm_unknown"], supersede: [] } })), "withholding touched", "an unproved touched ID")
    assert.equal(reason(u.capture(), u.transition({ plan: undefined })), "no recovery plan")
    assert.equal(reason(u.capture(), u.transition({ plan: { retire: ["icm_wh_live"], records: [] } })), "recovery owed", "a pre-existing owed retirement")
    assert.equal(reason(u.capture(), u.transition({ plan: { retire: [], records: [{ id: "icm_wh_rebind" }] } })), "recovery owed", "a callback requiring rebind")
    // Held but unmapped (a dependency row the read holds without a message) is not absence.
    const held = u.basis([u.wh, u.prune]); held.mapped.rowByID.set("msg_big", { seq: 3 })
    assert.equal(reason(u.capture(), u.transition({ basis: held })), "held unmapped row")
    // Controls: retiring an unrelated record, and a prior qualification that is still the expected predecessor.
    assert.equal(u.run(u.capture(), u.transition({ compiled: { records: [], retire: ["icm_prune"], supersede: [] } })).ok, true, "unrelated retirement qualifies")
})

test("gap P5-b unit: an applied-call input write advances only a qualification exactly at its base", () => {
    const u = unit()
    assert.equal(u.run().ok, true)
    u.recovery.advanceInput("ses_p5_unit" as any, 8, 10)
    assert.equal(u.recovery.qualification("ses_p5_unit")?.recordRevision, 9, "a write from another base leaves it")
    u.recovery.advanceInput("ses_p5_unit" as any, 9, 10)
    const q = u.recovery.qualification("ses_p5_unit")
    assert.equal(q?.recordRevision, 10, "advanced from its exact base")
    assert.equal(q?.cursor, "log:1", "the raw cursor is unchanged, so every row change since the capture is still redelivered")
})

/** Runs `write` once, at the tool bridge's own full raw read (so after its S14 capture and before that read returns). */
function atToolRead(h: Fixture, write: () => void) {
    const context = h.context as any, bodies = context.bodies
    let fired = false
    context.bodies = async (...args: any[]) => {
        if (!fired && args[1] === undefined && /tool-bridge/.test(new Error().stack ?? "")) { fired = true; write() }
        return bodies(...args)
    }
    return { fired: () => fired, restore: () => { context.bodies = bodies } }
}
/** Updates a row in place (a fresh message object, as Core decodes one per read). */
function update(h: Fixture, row: string) {
    const target = h.core.drive.snapshot().rows.find((entry) => entry.message.id === row)!
    const content = (target.message as any).content.map((item: any) => item.type === "tool"
        ? { ...item, state: { ...item.state, input: { ...item.state.input, path: "p5-updated.ts" } } } : item)
    ;(target as any).message = { ...target.message, content }
}

test("gap P5-b: a dependency row changed between the capture and the tool's read requalifies; an unrelated row stays quiet", async () => {
    for (const arm of ["dependency", "unrelated"] as const) {
        const h = await withLiveWithholding()
        try {
            const deps = h.services.recoveryQualification(h.sid)!.rows
            const row = arm === "dependency" ? "msg_p5_large" : "msg_p5_warm"
            assert.equal(deps.includes(row), arm === "dependency", `premise: ${row} is ${arm === "dependency" ? "" : "not "}a dependency`)
            let hook: ReturnType<typeof atToolRead> | undefined
            let r: Awaited<ReturnType<typeof executeThenPrepare>>
            // Armed after staging (whose compress tool also reads through the bridge): this is execute's own read.
            try { r = await executeThenPrepare(h, "p5", { beforeExecute: (h) => { hook = atToolRead(h, () => update(h, row)) } }) } finally { hook?.restore() }
            assert.ok(hook)
            assert.equal(hook!.fired(), true, "the change landed between the capture and the tool's full read")
            assert.equal(r.qualified, true, "the installation qualified from that read")
            if (arm === "dependency") assert.ok(r.reads > 0, "the capture redelivers the change, so the next preparation requalifies")
            else assert.equal(r.reads, 0, "a change to a row nothing depends on keeps the quick path")
            assert.deepEqual(r.withheld, ["call_p5_big"])
        } finally { await h.close() }
    }
})

test("gap P5-b: a dependency change or a foreign record write after installation leaves the next preparation to requalify", async () => {
    for (const arm of ["row", "record"] as const) {
        const h = await withLiveWithholding()
        try {
            const r = await executeThenPrepare(h, "p5", { afterInstall: async (h) => {
                if (arm === "row") update(h, "msg_p5_large")
                else {
                    // Another writer retires a live management record (a record change this read did not see).
                    const view = await h.context.view(h.sid as any, { presented: false })
                    const victim = view.records.find((entry: any) => !entry.retired && (entry.meta as any)?.kind !== "withholding")
                    assert.ok(victim, "a management record to retire")
                    const result = await h.context.commit(h.sid as any, { base: view.revision, author: { kind: "preparation" }, records: [], retire: [victim!.id], state: view.state } as any)
                    assert.equal((result as any).ok, true, `the foreign write was accepted: ${JSON.stringify(result)}`)
                }
            } })
            assert.equal(r.qualified, true)
            assert.ok(r.reads > 0, `${arm}: the next preparation read to requalify`)
        } finally { await h.close() }
    }
})

test("gap P5-b: the next preparation's own applied-call input write keeps execute's qualification (D5's observer advances it)", async () => {
    // A same-row compress + execute defers its earlier-call placeholder; the next preparation's reconciler commits it as
    // a preparation-authored applied-call input write before recovery runs, moving the record revision.
    const run = async () => {
        const h = await withLiveWithholding()
        try {
            const args = { topic: "earlier evidence", content: { startId: "msg0002", endId: "msg0002",
                summary: "The earlier evidence establishes the needed facts, with their rationale. ".repeat(40) } }
            const running = { type: "tool", id: "call_p5_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 2900 } }
            await h.prepare("msg_p5_both")
            h.append({ id: "msg_p5_both", type: "assistant", agent: "build", model: a3Model, content: [tool("call_p5_stage", "staged", "compress", args), running] })
            h.state().contextAwareness.managementPhaseActive = true
            await createCompressTool(h.toolContext).execute(args, h.invocation("msg_p5_both", "call_p5_stage"))
            const logsBefore = h.logs.length
            assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_p5_both", "call_p5_exec"))), /^Executed: 1 op/)
            const qualified = h.logs.slice(logsBefore).some((log) => log.message === QUALIFIED)
            await h.complete("msg_p5_both", 10400, [tool("call_p5_stage", "staged", "compress", args),
                { ...running, state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] }, time: { created: 2900, completed: 2901 } }])
            const accounting = h.services.accounting as any, preRender = accounting.preRender
            const reads = { write: 0, next: 0 }
            let at: "write" | "next" = "write"
            accounting.preRender = async (...a: any[]) => { const start = historyReads(h); try { return await preRender(...a) } finally { reads[at] += historyReads(h) - start } }
            const before = h.commits.length
            try {
                // The reconciler's optional pass writes the deferred placeholder after this preparation's recovery ran.
                await h.prepare("msg_p5_write"); await h.complete("msg_p5_write", 10500)
                at = "next"
                await h.prepare("msg_p5_next")
            } finally { accounting.preRender = preRender }
            const written = h.commits.slice(before)
            return { qualified, reads, written, qualification: h.services.recoveryQualification(h.sid), withheld: [...h.state().overflowWithheldCallIds].sort() }
        } finally { await h.close() }
    }
    const r = await run()
    // CP-ctx-090: the write is the compress call's pair, its input `{}` and its result note.
    assert.ok(r.written.some((batch: any) => batch.author.kind === "preparation" && batch.records.length > 0 && batch.records.every((record: any) =>
        record.kind === "replace" && (record.field === "tool.input" || record.field === "tool.output") && record.meta?.kind === "applied-call")
        && batch.records.some((record: any) => record.field === "tool.output")), "premise: the next preparation wrote an applied-call pair")
    assert.equal(r.qualified, true)
    assert.equal(r.reads.write, 0, "the first preparation after execute took recovery's quick path")
    assert.equal(r.reads.next, 0, "the advanced qualification kept the quick path across that preparation's applied-call write")
    setExecuteRecoveryQualificationForTests(false)
    let o: Awaited<ReturnType<typeof run>>
    try { o = await run() } finally { setExecuteRecoveryQualificationForTests(true) }
    assert.ok(o.reads.write > 0, "calibration: without P5-b the first preparation after execute reads")
    assert.equal(o.reads.next, 0, "the ordinary qualification is carried across the applied-call write too")
    assert.deepEqual(withoutCursor(r.qualification), withoutCursor(o.qualification), "the same qualification as the ordinary path")
    assert.deepEqual(r.withheld, o.withheld)
})
