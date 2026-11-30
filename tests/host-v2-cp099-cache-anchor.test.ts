/** CP-ctx-099 §8 item 6: the real v2 owner over Core's C0 fake. The anchor rides on the project answer while a compress
 * is staged, on the first request after its application and on the request after that one (R14), and nowhere else;
 * without Core's feature every answer is byte-equal to today's. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"
import { createCompressTool } from "../lib/tools/compress"
import { defaultConfig, getConfig, validateConfigTypes } from "../lib/config"

const SUMMARY = "The prior reading's findings are carried forward."

/** `older`: the C0 fake as a host that does not advertise "cache-anchor" (FakeOptions `cacheAnchor: false`).
 * `switchOff`: ICM's `tools.settings.cacheAnchor: false` on a host that advertises it. */
async function run(older = false, switchOff = false) {
    const h = await createA3Fixture({ ...(older ? { cacheAnchor: false as const } : {}),
        ...(switchOff ? { change: (config: any) => { config.tools.settings.cacheAnchor = false } } : {}) })
    try {
        h.window(12000)
        const answers: Array<{ id: string; anchor: string | null; governed: string | null; answer: string; whole: string; request: string }> = []
        let lastRows: string[] = []
        const step = async (id: string) => {
            const s = await h.prepare(id)
            const { cacheAnchor, ...rest } = s.projection as any
            // Core's readback (C0 a39968a9be): the anchor of the project answer that governed this attempt.
            answers.push({ id, anchor: cacheAnchor?.row ?? null, governed: (s.prepared as any)?.cacheAnchor?.row ?? null, answer: JSON.stringify(rest),
                // The prepared request the fixture hands Core: system, messages and tools (review r6 S02; the fixture's tool
                // list is empty, so that part shows only that ICM adds none). A carrier ID embeds a UUID minted per run; it is
                // the only part that differs between two identical runs.
                whole: JSON.stringify(s.projection), request: JSON.stringify({ system: s.request.system, messages: s.request.messages,
                    tools: (s.request as any).tools }).replace(/ctx_icm_[0-9a-f-]{36}_/g, "ctx_icm_<run>_") })
            lastRows = [...new Set(s.request.messages.flatMap((message) => { const row = s.sources.get(message)?.row; return row ? [row] : [] }))]
            return s
        }
        await step("msg_base")
        const staged = await h.stage(SUMMARY, "msg0003")
        await step("msg_mid")
        const rowsBefore = lastRows
        await step("msg_execute")
        const executed = await h.execute()
        assert.ok(h.core.drive.snapshot().entries.some((entry) => entry.record.kind === "omit"), `PREMISE: the compress applied: ${executed}`)
        await step("msg_after")
        await h.complete("msg_after", 9000)
        await step("msg_next")
        await h.complete("msg_next", 9100)
        await step("msg_next2")
        return { answers, operation: staged.operation as any, rowsBefore, logs: h.logs }
    } finally { await h.close() }
}

test("CP-ctx-099: staged and first post-application requests carry the last row before the compress range", async () => {
    const on = await run()
    const anchor = on.operation.anchorMessageId as string
    const index = on.rowsBefore.indexOf(anchor)
    assert.ok(index > 0, `PREMISE: the range's anchor row ${anchor} is in the request after its first row`)
    const expected = on.rowsBefore[index - 1]
    assert.deepEqual(on.answers.map(({ id, anchor }) => [id, anchor]), [
        ["msg_base", null],
        ["msg_mid", expected],
        ["msg_execute", expected],
        ["msg_after", expected],
        // R14: held on the request after the applying one, and on no later request.
        ["msg_next", expected],
        ["msg_next2", null],
    ])
    assert.deepEqual(on.answers.map(({ governed }) => governed), on.answers.map(({ anchor }) => anchor),
        "Core's readback shows each answer's anchor governing its attempt")
    const messages = on.logs.map((entry) => entry.message)
    assert.ok(messages.includes("ICM cache anchor dispatched"), "the staged anchor went out on a prepared request")
    assert.ok(messages.includes("ICM cache anchor armed"), JSON.stringify(on.logs.filter((entry) => entry.message.startsWith("ICM cache anchor"))))
    assert.ok(messages.includes("ICM cache anchor cleared"))
})

// One debug line per prepared request, for joining each provider cache read to what ICM declared on it: two
// consecutive requests with the same staged row give two `dispatched` lines; a request with no anchor gives `none`.
test("CP-ctx-099: every prepared request logs one dispatched or none line, by its assistant message", async () => {
    const on = await run()
    const lines = on.logs.filter((entry) => entry.message === "ICM cache anchor dispatched" || entry.message === "ICM cache anchor none")
    const expected = on.answers.find((answer) => answer.id === "msg_mid")!.anchor
    assert.ok(expected, "PREMISE: the staged request carries an anchor")
    // The fixture prepares its reading row with no project answer (unmatched); stage() and execute() prepare their own
    // invoking rows; run() prepares msg_execute once before execute() does, so that row has two prepared requests, and
    // each gets its line.
    assert.deepEqual(lines.map((entry) => [entry.message.slice("ICM cache anchor ".length), entry.data.assistantMessageID, entry.data.row ?? entry.data.reason]), [
        ["none", "msg_reading", "unmatched"],
        ["none", "msg_base", "nothing-staged"],
        ["none", "msg_stage", "nothing-staged"],
        ["dispatched", "msg_mid", expected],
        ["dispatched", "msg_execute", expected],
        ["dispatched", "msg_execute", expected],
        ["dispatched", "msg_after", expected],
        ["dispatched", "msg_next", expected],
        ["none", "msg_next2", "nothing-staged"],
    ])
    const dispatched = lines.filter((entry) => entry.message === "ICM cache anchor dispatched")
    assert.deepEqual(dispatched.map((entry) => [entry.data.source, entry.data.counted, entry.data.attempt]),
        [["staged", true, 0], ["staged", true, 0], ["staged", true, 0], ["pending", true, 0], ["held", true, 0]])
    assert.deepEqual(Object.keys(dispatched.at(-1)!.data), ["row", "attempt", "assistantMessageID", "seq", "source", "counted"],
        "the held line has the trial.1 fields")
    assert.ok(!("cleared" in lines.at(-1)!.data), "the request after the held one logs as before the hold existed")
    // The pending anchor ends on the applying request's reading and is held; the hold ends on the next request.
    assert.deepEqual(on.logs.filter((entry) => entry.message === "ICM cache anchor cleared").map((entry) => entry.data?.reason),
        ["newer-reading", "held-spent"])
    assert.ok(!on.logs.some((entry) => entry.message === "ICM cache anchor held-skipped"))
    assert.ok(lines.every((entry) => entry.level === "debug"))
})

// Review r3 S02: a real compress `replace` supersedes the earlier block's carrier and its linked omission; the compiled
// records' footprint places them, so the second application arms like the first.
test("CP-ctx-099 S02: an execute that replaces an earlier block arms the anchor before that block", async () => {
    const h = await createA3Fixture()
    try {
        h.window(12000)
        const anchorOf = (step: any) => (step.projection as any).cacheAnchor?.row ?? null
        await h.prepare("msg_base")
        const first = await h.stage(SUMMARY, "msg0003")
        const before = await h.prepare("msg_mid")
        await h.execute()
        await h.prepare("msg_after"); await h.complete("msg_after", 9000)
        const expected = anchorOf(before)
        assert.ok(expected, `PREMISE: the first compress (anchor ${(first.operation as any).anchorMessageId}) declared a row`)
        const second = await h.stage("A revised account of the same evidence and its rationale.", "b1", "2", { replace: ["b1"] })
        assert.ok((second.operation as any).consumedBlockIds?.includes(1), `PREMISE: the second compress consumes b1: ${second.result}`)
        assert.equal(anchorOf(await h.prepare("msg_mid2")), expected, "staged")
        const executed = await h.execute("2")
        const carriers = h.core.drive.snapshot().entries.filter((entry) => entry.record.kind === "carrier")
        assert.ok(carriers.length >= 2, `PREMISE: the second compress applied: ${executed}`)
        assert.equal(anchorOf(await h.prepare("msg_after2")), expected, "the first request after the replacing application")
        const armed = h.logs.filter((entry) => entry.message === "ICM cache anchor armed")
        assert.equal(armed.length, 2, JSON.stringify(h.logs.filter((entry) => entry.message.startsWith("ICM cache anchor"))))
    } finally { await h.close() }
})

// R14: a compress staged in the applying request's own response supersedes the hold on the next request, though its row
// lies after the held one; nothing is held on the requests after it.
test("CP-ctx-099 R14: a queue staged in the applying request's response supersedes the hold", async () => {
    const h = await createA3Fixture()
    try {
        h.window(12000)
        const anchorOf = (step: any) => (step.projection as any).cacheAnchor?.row ?? null
        await h.prepare("msg_base")
        await h.stage(SUMMARY, "msg0003")
        const held = anchorOf(await h.prepare("msg_mid"))
        await h.execute()
        assert.equal(anchorOf(await h.prepare("msg_after")), held, "PREMISE: the applying request carries the pending row")
        const label = h.state().messageRefs.byRawId.get("msg_stage")!
        const args = { topic: "the earlier call", content: { startId: label, endId: label, summary: SUMMARY } }
        await h.complete("msg_after", 9000, [tool("call_more", "staged", "compress", args)])
        const result = await createCompressTool(h.toolContext).execute(args, h.invocation("msg_after", "call_more"))
        assert.equal(h.state().stagedOps.length, 1, `PREMISE: staged ${label}: ${result}`)
        const step = await h.prepare("msg_next")
        const next = anchorOf(step)
        assert.ok(next && next !== held, `the new queue's row, not the held one: ${next}`)
        const rows = step.request.messages.map((message: any) => step.sources.get(message)?.row)
        assert.ok(rows.lastIndexOf(held) < rows.lastIndexOf(next), `PREMISE: the staged row lies after the held one: ${JSON.stringify(rows)}`)
        const lines = h.logs.filter((entry) => entry.message === "ICM cache anchor dispatched" && entry.data?.assistantMessageID === "msg_next")
        assert.deepEqual(lines.map((entry) => [entry.data!.source, entry.data!.row]), [["staged", next]])
        assert.deepEqual(h.logs.filter((entry) => entry.message === "ICM cache anchor held-skipped").map((entry) => [entry.data?.reason, entry.data?.row]),
            [["superseded", held]])
    } finally { await h.close() }
})

// Review r3 M04: a state-only commit accounting did not observe, between the application and the next request, makes that
// request's accounting refresh. The refresh sets recordRevision to the head, but the record watermark stays at the last
// record change, so the pending anchor still serves the request it exists for.
test("CP-ctx-099 r3 M04: an unobserved state-only commit after execute keeps the pending anchor for the next request", async () => {
    const h = await createA3Fixture()
    try {
        h.window(12000)
        const anchorOf = (step: any) => (step.projection as any).cacheAnchor?.row ?? null
        await h.prepare("msg_base")
        await h.stage(SUMMARY, "msg0003")
        const before = anchorOf(await h.prepare("msg_mid"))
        assert.ok(before, "PREMISE: the staged anchor")
        await h.execute()
        const head = h.core.drive.snapshot().revision
        const stateOnly = await h.core.domain.commit(h.sid as any, { base: head, author: { kind: "preparation" }, records: [] } as any)
        assert.ok(stateOnly.ok, "PREMISE: a state-only commit at the head")
        assert.equal(anchorOf(await h.prepare("msg_after")), before)
        assert.ok(!h.logs.some((entry) => entry.message === "ICM cache anchor cleared" && (entry.data as any)?.reason === "intervening-commit"),
            JSON.stringify(h.logs.filter((entry) => entry.message.startsWith("ICM cache anchor"))))
    } finally { await h.close() }
})

// Review r4 M01: a revert deletes the application's rows and records while the anchor row survives. The surviving-record
// watermark cannot see the deletion, so the lifecycle reset is what keeps the stale anchor from going out.
test("CP-ctx-099 r4 M01: reverting an applied execute discards its pending anchor, though the anchor row survives", async () => {
    const run = async (revert: boolean) => {
        const h = await createA3Fixture()
        try {
            h.window(12000)
            const anchorOf = (step: any) => (step.projection as any).cacheAnchor?.row ?? null
            await h.prepare("msg_base")
            await h.stage(SUMMARY, "msg0003")
            const before = anchorOf(await h.prepare("msg_mid"))
            assert.ok(before, "PREMISE: the staged anchor")
            await h.execute()
            if (revert) {
                const seq = h.core.drive.snapshot().rows.find((row: any) => (row.message?.id ?? row.id) === "msg_execute")?.seq
                assert.ok(seq !== undefined, "PREMISE: the execute row")
                await h.core.drive.revert(seq)
            }
            const after = await h.prepare("msg_after")
            const rows = new Set([...after.sources.values()].map((source: any) => source.row))
            return { before, anchor: anchorOf(after), kept: rows.has(before), logs: h.logs }
        } finally { await h.close() }
    }
    const control = await run(false)
    assert.equal(control.anchor, control.before, "control: without the revert the pending anchor goes out")
    const reverted = await run(true)
    assert.ok(reverted.kept, "PREMISE: the anchor row survives the revert")
    assert.equal(reverted.anchor, null)
    assert.ok(reverted.logs.some((entry) => entry.message === "ICM cache anchor cleared" && entry.data?.reason === "lifecycle"),
        JSON.stringify(reverted.logs.filter((entry) => entry.message.startsWith("ICM cache anchor"))))
})

// The floor path, after CP-ctx-094's "B1 FLOOR CONSISTENCY" scene: overflow protection's tier zero applies a staged
// compress that alone reaches the recovery target, with no withholding.
const BIG = Array.from({ length: 800 }, (_, i) => `line ${i} records measured evidence value ${i * 7919 % 10007}`).join("\n")
const NEW = Array.from({ length: 480 }, (_, i) => `new account item ${i} indicates datum ${i * 467 % 9689}`).join("\n")
const GPT: any = { providerID: "openai", id: "gpt-6.2-sol", variant: "max" }
const WRITE = { filePath: "a.ts", content: BIG }
const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } })

test("CP-ctx-099: a floor tier-zero application of the staged queue arms the anchor its earlier request dispatched", async () => {
    const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
    try {
        const at = () => (h.core.drive.snapshot().clock + 1) * 100
        const anchorOf = (step: any) => (step.projection as any).cacheAnchor?.row ?? null
        h.window(140_000)
        h.state().contextAwareness.activated = true
        h.append({ id: "msg_heavy", type: "assistant", agent: "build", model: GPT, content: [{ type: "text", text: BIG + "\n" + BIG }],
            finish: "stop", time: { created: at(), completed: at() + 1 } })
        await h.prepare("msg_warm"); await h.complete("msg_warm", 30_100)
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_refs")
        const staged = await h.stage(NEW, h.state().messageRefs.byRawId.get("msg_heavy")!)
        await h.complete("msg_stage", 30_400, [tool("call_stage", "staged", "compress", staged.args)])
        const dispatched = await h.prepare("msg_reading2")
        assert.equal(anchorOf(dispatched), "msg_reading", "the staged anchor: the last row before msg_heavy")
        const counter = h.services.accounting.getFrame(h.sid)!.counter
        const args = counter.count(JSON.stringify(WRITE)), heavy = counter.count(BIG + "\n" + BIG)
        await h.complete("msg_reading2", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
            { tokens: tokens(heavy - Math.floor(args / 2), args + 100) })
        h.append({ id: "msg_user2", type: "user", text: "continue please" })
        h.window(36_000)
        const first = await h.prepare("msg_floor", 0, { finish: false })
        assert.equal(anchorOf(first), "msg_reading", "the render the floor replaces still proposes it")
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        const rerender = await h.prepare("msg_floor", 0)
        assert.equal(h.state().stagedOps.length, 0, "PREMISE: the queue applied at the floor")
        assert.equal(anchorOf(rerender), "msg_reading", "the re-render, the first request after the application, carries it")
        assert.ok(h.logs.some((entry) => entry.message === "ICM cache anchor armed"), "armed by the floor's accepted products")
        // R14: the floor's accepted batch is an applying path like execute: the request after it holds the row.
        await h.complete("msg_floor", undefined, [{ type: "text", text: "processed" }], { tokens: tokens(20_000, 100) })
        assert.equal(anchorOf(await h.prepare("msg_after_floor")), "msg_reading", "held on the request after the applying re-render")
        await h.complete("msg_after_floor", undefined, [{ type: "text", text: "processed" }], { tokens: tokens(20_100, 100) })
        assert.equal(anchorOf(await h.prepare("msg_after_floor2")), null, "and on no later request")
        const sources = h.logs.filter((entry) => entry.message === "ICM cache anchor dispatched").map((entry) => [entry.data?.assistantMessageID, entry.data?.source])
        assert.deepEqual(sources.slice(-2), [["msg_floor", "pending"], ["msg_after_floor", "held"]])
    } finally { await h.close() }
})

test("CP-ctx-099: without Core's feature no answer carries the field, and every other answer field is unchanged", async () => {
    const off = await run(true)
    const on = await run()
    assert.ok(off.answers.every((answer) => answer.anchor === null && answer.governed === null))
    assert.deepEqual(on.answers.map((answer) => answer.answer), off.answers.map((answer) => answer.answer))
    assert.ok(!off.logs.some((entry) => entry.message.startsWith("ICM cache anchor")), "no work without the feature")
})

// The switch: `tools.settings.cacheAnchor: false` on a host that advertises the feature declares nothing. Each
// project answer, Core's prepared readback and the prepared request (system, messages and tools) equal those of a
// host without the feature.
test("CP-ctx-099 switch: cacheAnchor false declares no anchor; answers and requests equal the no-feature host's", async () => {
    const older = await run(true)
    const off = await run(false, true)
    const on = await run()
    assert.ok(on.answers.some((answer) => answer.anchor !== null), "PREMISE: with the switch on, the same run declares an anchor")
    assert.ok(off.answers.every((answer) => answer.anchor === null && answer.governed === null))
    assert.deepEqual(off.answers.map(({ id, whole, request }) => ({ id, whole, request })),
        older.answers.map(({ id, whole, request }) => ({ id, whole, request })))
    assert.ok(!off.logs.some((entry) => entry.message.startsWith("ICM cache anchor")), "no anchor work with the switch off")
    // The anchor itself changes no request content: with it on, each prepared request (system, messages, tools) equals the
    // switch-off one. The native lowering's marker is Core's and is checked on the wire, not here.
    assert.deepEqual(on.answers.map(({ id, request }) => ({ id, request })), off.answers.map(({ id, request }) => ({ id, request })))
})

test("CP-ctx-099 switch: default true, boolean only, and a project icm.jsonc false survives the real loader", () => {
    assert.equal(defaultConfig.tools.settings.cacheAnchor, true)
    assert.ok(validateConfigTypes({ tools: { settings: { cacheAnchor: "no" } } }).some((e) => e.key === "tools.settings.cacheAnchor"))
    assert.deepEqual(validateConfigTypes({ tools: { settings: { cacheAnchor: false } } }), [])
    const root = mkdtempSync(join(tmpdir(), "cp099-config-"))
    try {
        mkdirSync(join(root, ".opencode"))
        writeFileSync(join(root, ".opencode", "icm.jsonc"), JSON.stringify({ tools: { settings: { cacheAnchor: false } } }))
        const toasts: unknown[] = []
        const loaded = getConfig({ directory: root, defer: (run: () => void) => run(), client: { tui: { showToast: async (input: unknown) => { toasts.push(input); return {} } } } } as any)
        assert.equal(loaded.tools.settings.cacheAnchor, false)
        assert.equal(loaded.tools.settings.appliedCallPlaceholders, true, "the sibling setting keeps its default")
        assert.deepEqual(toasts, [], "no unknown-key or type warning")
    } finally { rmSync(root, { recursive: true, force: true }) }
})

// review r6 S01: a recovery `false` in a lower layer survives an invalid higher-layer value; a valid `true` above it
// still overrides it. Layers: $OPENCODE_CONFIG_DIR/icm.jsonc, then the project's .opencode/icm.jsonc.
test("CP-ctx-099 switch: an invalid higher layer keeps an inherited false; a valid true overrides it", () => {
    const root = mkdtempSync(join(tmpdir(), "cp099-layers-"))
    const saved = process.env.OPENCODE_CONFIG_DIR
    try {
        const dir = join(root, "config"), project = join(root, "project")
        mkdirSync(dir); mkdirSync(join(project, ".opencode"), { recursive: true })
        writeFileSync(join(dir, "icm.jsonc"), JSON.stringify({ tools: { settings: { cacheAnchor: false } } }))
        process.env.OPENCODE_CONFIG_DIR = dir
        const load = (value: unknown) => {
            writeFileSync(join(project, ".opencode", "icm.jsonc"), JSON.stringify({ tools: { settings: { cacheAnchor: value } } }))
            const toasts: unknown[] = []
            const loaded = getConfig({ directory: project, defer: (run: () => void) => run(),
                client: { tui: { showToast: async (input: unknown) => { toasts.push(input); return {} } } } } as any)
            return { value: loaded.tools.settings.cacheAnchor, toasts }
        }
        const invalid = load("false")
        assert.equal(invalid.value, false, "the quoted value does not re-enable the anchor")
        assert.ok(invalid.toasts.length > 0, "the invalid value is still warned about")
        assert.equal(load(true).value, true, "a valid higher-layer true overrides the inherited false")
    } finally {
        if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = saved
        rmSync(root, { recursive: true, force: true })
    }
})

/** CP-ctx-099 R13 (review r7 S01): the field shape through the real owner, compiler and C0 fake. After the fixture's
 * rows (msg0000-msg0003, msg_reading the last, ending in text): msg_R, a management call that ends in its tool result
 * (msg0004); msg_F, signed reasoning then a tool call (msg0005); msg_G, text (msg0006). `queue` stages compress ranges
 * by label, in order, then executes them. */
async function r13Run(queue: string[], labelNext = "msg_after") {
    const h = await createA3Fixture()
    try {
        h.window(12000)
        const at = () => (h.core.drive.snapshot().clock + 1) * 100
        const row = (id: string, content: any[]) => h.append({ id, type: "assistant", agent: "build", model, content,
            time: { created: at(), completed: at() + 1 }, finish: "tool-calls" })
        row("msg_R", [tool("call_R", "Queued compress", "compress", { topic: "earlier" })])
        row("msg_F", [{ type: "reasoning", text: "next step", native: { signature: "sig" }, time: { created: at(), completed: at() + 1 } },
            tool("call_F", "next output")])
        row("msg_G", [{ type: "text", text: "carry on" }])
        const lines: any[] = []
        const step = async (id: string) => {
            const s = await h.prepare(id)
            const shape = s.request.messages.map((message) => [message.role, s.sources.get(message)?.row ?? null])
            lines.push({ id, anchor: (s.projection as any).cacheAnchor?.row ?? null, governed: (s.prepared as any)?.cacheAnchor?.row ?? null, shape })
            return s
        }
        await step("msg_base")
        for (const [index, label] of queue.entries()) {
            const args = { topic: `range ${index}`, content: { startId: label, endId: label, summary: SUMMARY } }
            const id = `msg_stage${index}`, call = `call_stage${index}`
            await h.prepare(id)
            row(id, [tool(call, "staged", "compress", args)])
            const result = await createCompressTool(h.toolContext).execute(args, h.invocation(id, call))
            assert.equal(h.state().stagedOps.length, index + 1, `PREMISE: staged ${label}: ${result}`)
        }
        await step("msg_mid")
        await step("msg_execute")
        const executed = await h.execute()
        assert.ok(h.core.drive.snapshot().entries.some((entry) => entry.record.kind === "omit"), `PREMISE: applied: ${executed}`)
        await step(labelNext)
        await h.complete(labelNext, 9000)
        await step("msg_next")
        const dispatched = h.logs.filter((entry) => entry.message === "ICM cache anchor dispatched").map((entry) => entry.data)
        return { lines, dispatched, logs: h.logs }
    } finally { await h.close() }
}
const after = (shape: any[][], row: string) => shape[shape.findLastIndex(([, source]) => source === row) + 1]

test("CP-ctx-099 R13: a compress at a signed [reasoning, tool call] row after a tool-result row declares the earlier text row", async () => {
    const on = await r13Run(["msg0005"])
    const mid = on.lines.find((line) => line.id === "msg_mid")!, applying = on.lines.find((line) => line.id === "msg_after")!
    // The staged request: msg_R's tool result, then msg_F's assistant message.
    assert.deepEqual(after(mid.shape, "msg_R"), ["assistant", "msg_F"], "PREMISE: the staged follower")
    assert.equal(mid.shape[mid.shape.findLastIndex(([, source]: any) => source === "msg_R")][0], "tool", "PREMISE: msg_R ends in its tool result")
    // The compiler puts the new block, a user-role carrier, right after the tool result in the applying request.
    const next = after(applying.shape, "msg_R")
    assert.equal(next[0], "user", JSON.stringify(applying.shape))
    assert.match(next[1], /^ctx_/, "the new compressed block")
    assert.ok(!applying.shape.some(([, source]: any) => source === "msg_F"), "msg_F is inside the block")
    assert.deepEqual(on.lines.map(({ id, anchor }) => [id, anchor]), [
        ["msg_base", null], ["msg_mid", "msg_reading"], ["msg_execute", "msg_reading"], ["msg_after", "msg_reading"], ["msg_next", "msg_reading"]])
    assert.deepEqual(on.lines.map(({ governed }) => governed), on.lines.map(({ anchor }) => anchor), "Core's readback")
    assert.ok(on.dispatched.length >= 4)
    for (const line of on.dispatched) assert.deepEqual([line.row, line.walkback, line.from], ["msg_reading", "tool-result-follower", "msg_R"])
    assert.ok(on.dispatched.some((line) => line.source === "pending"), "the applying request's line carries the fields too")
    // R14: the row is held as walked back.
    assert.deepEqual(on.dispatched.filter((line) => line.source === "held").map((line) => line.assistantMessageID), ["msg_next"])
})

test("CP-ctx-099 R13 contrasts: a later start, and an earlier change in the same queue, keep the selected row and its line", async () => {
    // A compress at msg_G: msg_F's tool result is followed by msg_G's text, not the pattern.
    const later = await r13Run(["msg0006"])
    assert.deepEqual(later.lines.map(({ id, anchor }) => [id, anchor]), [
        ["msg_base", null], ["msg_mid", "msg_F"], ["msg_execute", "msg_F"], ["msg_after", "msg_F"], ["msg_next", "msg_F"]])
    assert.ok(later.dispatched.every((line) => !("walkback" in line) && !("from" in line)), JSON.stringify(later.dispatched))
    // msg_F's compress queued behind an earlier one at msg_spare: the application starts before msg_R.
    const mixed = await r13Run(["msg0002", "msg0005"])
    assert.deepEqual(mixed.lines.map(({ id, anchor }) => [id, anchor]).slice(1), [
        ["msg_mid", "msg_body"], ["msg_execute", "msg_body"], ["msg_after", "msg_body"], ["msg_next", "msg_body"]])
    assert.ok(mixed.dispatched.every((line) => !("walkback" in line)))
    assert.ok(!mixed.logs.some((entry) => entry.message === "ICM cache anchor walk-back kept"))
})
