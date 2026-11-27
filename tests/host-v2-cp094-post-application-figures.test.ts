/**
 * CP-ctx-094 — context figures right after an application.
 *
 * C-1  the projection's post-reading growth walk charged a tool call's INPUT on the reading's own row a second time
 *      (the reading's visible output already priced the call the model generated). It now leaves it out only as far
 *      as that output can hold it, and only while the base is the reading itself, undebited. Load-bearing
 *      invariants: the same request projects the same whether its reading reports the call as output or not; after
 *      any application or credited removal since the reading the input keeps its earlier charge, whatever summary
 *      was added (r2/r3 review B1); the post-application HOLD is unchanged.
 * C-2  under stored delivery the figure a preparation stores is first read after that request's response; when the
 *      response applied a queue it describes the context before the application (SAMS context-management:3117). That
 *      status-only notice is now withheld by a Core omission at the next preparation, before Core loads the history.
 * C-4  (CP-ctx-085 D-11) the overflow directive states what the applied queue recovered, as ICM credits it, or that it
 *      recovered none, and nothing where that is unknown (host-v2-floor.test.ts R81; host-v2-reasoning-credit.test.ts).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, model as CLAUDE, tool } from "./host-v2-a3-phaseb-fixture"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { buildOverflowDirectiveText, outputInBase, projectOverflow } from "../lib/messages/overflow-protection.js"
import { createPostApplicationStatus, isStatusOnlyNotice, preparationKeyRow } from "../lib/host/v2/post-application-status.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { acceptedQueueRecovered } from "../lib/host/v2/floor.js"
import { defaultConfig, deepCloneConfig, resolveEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"

const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)
/** Varied text, so no tokenizer collapses it: about 40K characters. */
const BIG = Array.from({ length: 800 }, (_, i) => `line ${i} records measured evidence value ${i * 7919 % 10007}`).join("\n")
const GPT: any = { providerID: "openai", id: "gpt-6.2-sol", variant: "max" }
const tokens = (input: number, output: number, reasoning = 0) => ({ input, output, reasoning, cache: { read: 0, write: 0 } })
const textOf = (message: any) => JSON.stringify(message.content ?? message)
const at = (h: Fixture) => (h.core.drive.snapshot().clock + 1) * 100
type Fixture = Awaited<ReturnType<typeof createA3Fixture>>

// ================================================================
// C-2 — the status figure an application made stale is withheld
// ================================================================

const STATUS = "ICM · [context: "
const WITHHELD = "Post-application status withheld"
/** Whether any request message carries this exact text (its JSON form, newlines included). */
const carries = (messages: any[], text: string) => messages.some((m) => textOf(m).includes(JSON.stringify(text).slice(1, -1)))
const postApplicationLogs = (h: Fixture, from = 0) => h.logs.slice(from).filter((l) => /^Post-application status/.test(l.message))

/** A staged queue, then a new turn: the next preparation stores a status figure (3117's trigger). */
async function stagedTurn(carrier: "allow" | "refuse", stage = true) {
    const h = await createA3Fixture({ carrier })
    h.state().contextAwareness.activated = true
    await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
    h.state().contextAwareness.managementPhaseActive = true
    if (stage) {
        const staged = await h.stage(SUMMARY)
        await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", staged.args)])
    }
    h.append({ id: "msg_user2", type: "user", text: "continue please" })
    return h
}

async function executeAt(h: Fixture, model: any = CLAUDE, id = "msg_execute", call = "call_execute") {
    h.append({ id, type: "assistant", agent: "build", model,
        content: [{ type: "tool", id: call, name: "execute-management", state: { status: "running", input: {}, metadata: {} },
            time: { created: at(h) } }] })
    return createExecuteTool(h.toolContext).execute({} as any, h.invocation(id, call))
        .then(String, (error) => assert.fail(`execute-management threw: ${error}`))
}

/** The request after `msg_execute`: whether the figure stored at `msg_execute`'s preparation is in it. */
async function afterResponse(h: Fixture, step: Awaited<ReturnType<Fixture["prepare"]>>, content: any[]) {
    await h.complete("msg_execute", undefined, content, { tokens: tokens(step.projection.figure, 100) })
    const prep = h.writes.find((w) => w.key === "prep:msg_execute")
    assert.ok(prep && prep.text.startsWith(STATUS), `premise: a status-only figure was stored at the executing request: ${prep?.text}`)
    const from = h.logs.length
    const next = await h.prepare("msg_after")
    const messages = next.request.messages as any[]
    return { prep, next, messages, shown: carries(messages, prep!.text), from }
}

describe("CP-ctx-094 C-2 — a status figure stored before an application that its own response applied is withheld", () => {
    it("POSITIVE (3117's shape): the figure is kept out of the next request by a Core omission; the next figure follows one request later; nothing already sent changes", async () => {
        const h = await stagedTurn("refuse")
        try {
            const step = await h.prepare("msg_execute")
            const result = await executeAt(h)
            assert.match(result, /^Executed: 1 op, /)
            const { prep, next, messages, shown, from } = await afterResponse(h, step, [tool("call_execute", result, "execute-management", {})])
            assert.ok(messages.some((m) => textOf(m).includes("Executed: 1 op")), "the execute result is in view")
            assert.equal(shown, false, `the pre-application figure is withheld: ${prep!.text}`)
            const logs = postApplicationLogs(h, from)
            assert.deepEqual(logs.map((l) => l.message), [WITHHELD], JSON.stringify(logs))
            const omission = h.commits.find((c: any) => c.records?.some((r: any) => r.kind === "omit" && r.meta?.kind === "floor")) as any
            assert.equal(omission.author.kind, "preparation")
            assert.deepEqual(omission.records.map((r: any) => [r.kind, r.meta]), [["omit", { v: 2, kind: "floor" }]],
                "the carrier-less omission every ICM build reads, not a new record kind")
            assert.ok(step.projection.figure > next.projection.figure, "premise: it described the request before the application")
            // The next preparation's own figure is stored now and first read one request later (1964), plain.
            const after = h.writes.find((w) => w.key === "prep:msg_after")
            assert.ok(after && after.text.includes(STATUS), `the next figure is stored as usual: ${after?.text}`)
            await h.complete("msg_after", next.projection.figure + 50)
            const later = await h.prepare("msg_later")
            const laterMessages = later.request.messages as any[]
            assert.ok(carries(laterMessages, after!.text), "the fresh figure arrives at the following request")
            assert.ok(!carries(laterMessages, prep!.text), "the omission is durable")
            // Nothing presented before changes: the earlier request is a prefix of the later one.
            for (const [index, message] of messages.entries())
                assert.equal(textOf(laterMessages[index]), textOf(message), `message ${index} of the request after the execute is unchanged`)
        } finally { await h.close() }
    })

    it("ROBUST: the withheld row stays numbered but unseen, and a later compress whose range spans it stages and applies", async () => {
        const h = await stagedTurn("refuse")
        try {
            const step = await h.prepare("msg_execute")
            const result = await executeAt(h)
            const { prep, next } = await afterResponse(h, step, [tool("call_execute", result, "execute-management", {})])
            await h.complete("msg_after", next.projection.figure + 50)
            h.append({ id: "msg_user3", type: "user", text: "now compress" })
            const view = await h.core.domain.view(h.sid as any, { presented: false })
            const hidden = view.rows.find((row: any) => h.inbox.get("prep:msg_execute")?.id === row.id)
            assert.ok(hidden && hidden.ordinal !== undefined, `premise: the withheld row keeps its ordinal: ${prep!.text}`)
            const ref = (id: string) => `msg${String(view.rows.find((row: any) => row.id === id)!.ordinal).padStart(4, "0")}`
            h.state().contextAwareness.managementPhaseActive = true
            const args = { topic: "span", content: { startId: ref("msg_warm"), endId: ref("msg_after"), summary: SUMMARY } }
            await h.prepare("msg_span")
            h.append({ id: "msg_span", type: "assistant", agent: "build", model: CLAUDE, content: [tool("call_span", "staged", "compress", args)],
                finish: "tool-calls" })
            const staged = String(await createCompressTool(h.toolContext).execute(args as any, h.invocation("msg_span", "call_span")))
            assert.match(staged, /^Queued compress for message range/, staged)
            await h.complete("msg_span", 50_000, [tool("call_span", staged, "compress", args)])
            const s2 = await h.prepare("msg_x2")
            const applied = await executeAt(h, CLAUDE, "msg_x2", "call_x2")
            assert.match(applied, /^Executed: 1 op, /, applied)
            await h.complete("msg_x2", undefined, [tool("call_x2", applied, "execute-management", {})], { tokens: tokens(s2.projection.figure, 100) })
            const last = await h.prepare("msg_y")
            assert.ok(!last.rows.some((row: any) => row.message.id === hidden!.id), "still unseen")
            assert.ok(last.rows.some((row: any) => row.message.id === "msg_user2"), "the protected user message the range spans is kept")
        } finally { await h.close() }
    })

    it("CONTROL (staging only): a figure stored while a queue stands, read after a response that did not apply, is shown and costs no read", async () => {
        const h = await stagedTurn("refuse")
        try {
            const step = await h.prepare("msg_execute")
            const { shown, from } = await afterResponse(h, step, [tool("call_read", "evidence text", "read", { path: "a.ts" })])
            assert.equal(shown, true, "the figure is true: nothing applied")
            assert.equal(h.state().stagedOps.length, 1, "premise: the queue still stands")
            assert.deepEqual(postApplicationLogs(h, from), [], "no application, so the withholding step does not run")
        } finally { await h.close() }
    })

    it("CONTROL (empty queue): an execute with nothing staged applies nothing; the figure is shown", async () => {
        const h = await stagedTurn("refuse")
        try {
            const step = await h.prepare("msg_execute")
            h.state().stagedOps.length = 0 // the queue is gone by the time the response executes
            const result = await executeAt(h)
            assert.doesNotMatch(result, /^Executed: /, `premise: nothing applied: ${result}`)
            const { shown, from } = await afterResponse(h, step, [tool("call_execute", result, "execute-management", {})])
            assert.equal(shown, true)
            assert.deepEqual(postApplicationLogs(h, from), [])
        } finally { await h.close() }
    })

    it("CONTROL (no application by the row, however flagged): only a Core commit by the response's own call counts", async () => {
        const h = await stagedTurn("refuse")
        try {
            const step = await h.prepare("msg_execute")
            h.state().stagedOps.length = 0
            const result = await executeAt(h)
            h.state().managementAppliedSinceNotice = true // the in-memory hint alone
            const { shown, from } = await afterResponse(h, step, [tool("call_execute", result, "execute-management", {})])
            assert.equal(shown, true)
            assert.deepEqual(postApplicationLogs(h, from).map((l) => [l.message, l.data?.reason]),
                [["Post-application status kept", "no application by its row"]])
        } finally { await h.close() }
    })

    it("CONTROL (notice with more than a figure): a notice carrying anything besides status lines is kept whole", async () => {
        const h = await stagedTurn("refuse")
        try {
            h.state().noticeDelivery.phaseLine = "an earlier phase line" // the phase line is restated beside the figure
            const step = await h.prepare("msg_execute")
            const result = await executeAt(h)
            assert.match(result, /^Executed: 1 op, /)
            await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})],
                { tokens: tokens(step.projection.figure, 100) })
            const prep = h.writes.find((w) => w.key === "prep:msg_execute")
            assert.ok(prep && /MANAGEMENT PHASE/.test(prep.text) && prep.text.includes(STATUS), `premise: phase line and figure: ${prep?.text}`)
            const from = h.logs.length
            const next = await h.prepare("msg_after")
            assert.ok(carries(next.request.messages as any[], prep!.text), "kept whole")
            assert.deepEqual(postApplicationLogs(h, from), [])
        } finally { await h.close() }
    })

    it("CONTROL (already read): a reply generated after the notice means it was presented; it is never removed then", async () => {
        const h = await stagedTurn("refuse")
        try {
            const step = await h.prepare("msg_execute")
            const result = await executeAt(h)
            await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})],
                { tokens: tokens(step.projection.figure, 100) })
            h.promote()
            h.append({ id: "msg_reply", type: "assistant", agent: "build", model: CLAUDE, content: [{ type: "text", text: "noted" }],
                time: { created: at(h), completed: at(h) + 1 }, finish: "stop" })
            const prep = h.writes.find((w) => w.key === "prep:msg_execute")!
            const from = h.logs.length
            const next = await h.prepare("msg_after")
            assert.ok(carries(next.request.messages as any[], prep.text))
            assert.deepEqual(postApplicationLogs(h, from).map((l) => [l.message, l.data?.reason]),
                [["Post-application status kept", "already read"]])
        } finally { await h.close() }
    })

    it("CONTROL: under request-only (allow) delivery nothing is stored, so nothing is withheld", async () => {
        const h = await stagedTurn("allow")
        try {
            const step = await h.prepare("msg_execute")
            assert.ok(JSON.stringify(step.tail).includes(STATUS))
            const result = await executeAt(h)
            await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})],
                { tokens: tokens(step.projection.figure, 100) })
            const from = h.logs.length
            await h.prepare("msg_after")
            assert.ok(!h.writes.some((w) => w.key === "prep:msg_execute"), "nothing stored under allow")
            assert.deepEqual(postApplicationLogs(h, from), [])
        } finally { await h.close() }
    })

    it("UNIT: status-only notices and preparation keys", () => {
        const plain = "ICM · [context: ~42.4K/958.0K tokens (~4%) | ~915.6K before model input limit, ICM-derived estimate]"
        const advisory = "ICM · [context: ~800K/1.0M tokens (~80%) — context approaching the advisory threshold. Consider whether your current context allocation serves your goals.]"
        assert.equal(isStatusOnlyNotice(plain), true)
        assert.equal(isStatusOnlyNotice(`${advisory}\n`), true)
        for (const mixed of [`ICM · MANAGEMENT PHASE · cycle 1\n${plain}`, `${plain}\n<context-topology>`, "", "ICM · WORK PHASE"])
            assert.equal(isStatusOnlyNotice(mixed), false, mixed)
        assert.equal(preparationKeyRow("prep:msg_a"), "msg_a")
        assert.equal(preparationKeyRow("prep:msg_a:floor"), "msg_a")
        for (const other of ["reset:msg_a", "prep:", "prep:msg_a:other"]) assert.equal(preparationKeyRow(other), undefined, other)
    })
})

describe("CP-ctx-094 C-2 — Core loading a request before the omission lands", () => {
    /** A Core stand-in: one notice row after its row, one application by its call. */
    function fakeCore() {
        let revision = 10
        const records: any[] = [{ id: "app", kind: "replace", targets: [], createdSeq: 10, supersedes: [], masked: false }]
        const commits: any[] = []
        const view = async () => ({ revision, rows: [
            { seq: 1, id: "msg_a", type: "assistant", keepOnly: false },
            { seq: 2, id: "msg_note", type: "synthetic", keepOnly: false },
        ], records: records.map((r) => ({ ...r })), commits: [{ revision: 10, authorKind: "tool-call", authorMessageID: "msg_a", authorSeq: 1, deltaStale: false }],
        template: null }) as any
        const commit = async (_id: unknown, batch: any) => {
            commits.push(batch)
            revision++
            for (const record of batch.records) records.push({ ...record, targets: ["msg_note"], createdSeq: revision, supersedes: [], masked: false })
            for (const id of batch.retire ?? []) records.find((r) => r.id === id).retired = { reason: "owner", rev: revision }
            return { ok: true, revision } as any
        }
        return { core: { view, commit }, commits, records, revision: () => revision }
    }
    const SID = "ses_fake" as any
    const setup = () => {
        const fake = fakeCore(), entry = {}, logs: string[] = []
        const status = createPostApplicationStatus({ core: fake.core as any, log: (_id, message) => logs.push(message) })
        status.noticeStored(entry, "prep:msg_a", "ICM · [context: ~1K/2K tokens (~50%)]", "msg_note")
        return { fake, entry, logs, status }
    }

    it("POSITIVE: loaded after the omission, nothing is restored", async () => {
        const { fake, entry, status } = setup()
        const mark = status.mark(entry)
        assert.equal(await status.withhold(SID, entry, true, mark), "withheld")
        status.presented(entry, fake.revision())
        assert.equal(await status.restoreLate(SID, entry), undefined)
        assert.equal(fake.commits.length, 1)
    })

    it("LATE: a request loaded from an earlier revision read the row; the next preparation retires the omission", async () => {
        const { fake, entry, status } = setup()
        assert.equal(await status.withhold(SID, entry, true, status.mark(entry)), "withheld")
        status.presented(entry, fake.revision() - 1)
        assert.equal(await status.restoreLate(SID, entry), "restored")
        assert.deepEqual(fake.commits.at(-1).retire, [fake.commits[0].records[0].id])
        assert.equal(await status.restoreLate(SID, entry), undefined, "once")
    })

    it("LOADED: Core projected this request before the step ran; the row is kept", async () => {
        const { fake, entry, status } = setup()
        const mark = status.mark(entry)
        status.presented(entry, fake.revision())
        assert.equal(await status.withhold(SID, entry, true, mark), "kept")
        assert.equal(fake.commits.length, 0)
    })

    it("NOT APPLIED: without the application hint the step does nothing", async () => {
        const { fake, entry, status } = setup()
        assert.equal(await status.withhold(SID, entry, false, status.mark(entry)), undefined)
        assert.equal(fake.commits.length, 0)
    })
})


// ================================================================
// C-1 — the reading's own tool-call input is growth only as far as its output, on an undebited base, cannot hold it
// ================================================================

const WRITE = { filePath: "a.ts", content: BIG }
/** A second varied text for a long compress summary (about 22K characters). */
const NEW = Array.from({ length: 480 }, (_, i) => `new account item ${i} indicates datum ${i * 467 % 9689}`).join("\n")

/** The reading row carries `content`; its reading reports `output` visible output tokens. */
async function projectedAfter(content: any[], output: number, trailing?: any[]) {
    const h = await createA3Fixture({ carrier: "refuse" })
    try {
        await h.prepare("msg_anchor")
        await h.complete("msg_anchor", undefined, content, { tokens: tokens(40_000, output) })
        if (trailing) h.append({ id: "msg_trailing", type: "assistant", agent: "build", model: CLAUDE, content: trailing,
            time: { created: at(h), completed: at(h) + 1 }, finish: "tool-calls" })
        const next = await h.prepare("msg_next")
        const frame = h.services.accounting.getFrame(h.sid)!
        return { figure: next.projection.figure, base: frame.projection!.components.baseTokens,
            growth: frame.projection!.components.postReadingGrowth, args: frame.counter.count(JSON.stringify(WRITE)) }
    } finally { await h.close() }
}

/**
 * B1 (r2 and r3 reviews): after an application since the reading, the base is a net figure. One GPT/compact scene: a
 * real compress removes a heavy earlier row (priced 19K) and inserts a short or a long summary; the reading row
 * after it carries a 9.5K-token write argument, and its reading reports that argument as output, with an input side
 * either below the removed row's price (the debit spends output) or above it. The argument and the shown summary both
 * survive into the next request, which stands on the same reading. `inputLimit` narrows the window for the trigger arm.
 */
async function applicationScene(summary: string, inputFits: boolean, inputLimit?: number) {
    const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
    try {
        h.window(140_000)
        h.state().contextAwareness.activated = true
        h.append({ id: "msg_heavy", type: "assistant", agent: "build", model: GPT, content: [{ type: "text", text: BIG + "\n" + BIG }],
            finish: "stop", time: { created: at(h), completed: at(h) + 1 } })
        await h.prepare("msg_warm"); await h.complete("msg_warm", 30_100)
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_refs")
        const target = h.state().messageRefs.byRawId.get("msg_heavy")
        assert.ok(target)
        const staged = await h.stage(summary, target)
        await h.complete("msg_stage", 30_400, [tool("call_stage", "staged", "compress", staged.args)])
        await h.prepare("msg_reading2")
        const counter = h.services.accounting.getFrame(h.sid)!.counter
        const args = counter.count(JSON.stringify(WRITE)), heavy = counter.count(BIG + "\n" + BIG)
        await h.complete("msg_reading2", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
            { tokens: tokens(inputFits ? heavy + 10_000 : heavy - Math.floor(args / 2), args + 100) })
        h.append({ id: "msg_user2", type: "user", text: "continue please" })
        await h.prepare("msg_execute")
        const result = await executeAt(h, GPT)
        assert.match(result, /^Executed: 1 op, /)
        const hold = h.state().contextAwareness.lastTokenCount!
        // No usage for the execute response: the next request stands on the same reading and the accepted edit.
        await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})], {})
        if (inputLimit) h.window(inputLimit)
        const next = await h.prepare("msg_after")
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.view.messages[frame.view.anchorIndex]?.info.id, "msg_reading2", "anchored on the same reading")
        const shown = next.request.messages as any[]
        assert.ok(!shown.some((m) => m.id === "msg_heavy"), "the heavy row is gone")
        const summaryText = shown.flatMap((m) => m.content).find((p: any) => p.type === "text" && p.text.includes(summary.trim()))?.text
        assert.ok(summaryText, "the accepted summary is sent")
        const sent = shown.find((m) => m.id === "msg_reading2")?.content.find((p: any) => p.type === "tool-call" && p.id === "call_write")?.input
        assert.deepEqual(sent, WRITE, "the write argument is still sent")
        return { args, hold, figure: next.projection.figure, overTrigger: next.projection.overTrigger,
            trigger: frame.projection!.triggerThreshold, growth: frame.projection!.components.postReadingGrowth,
            retained: counter.countBatch([JSON.stringify(sent), summaryText]) }
    } finally { await h.close() }
}

describe("CP-ctx-094 C-1 — the projection leaves the reading row's call input out only where an undebited reading's output holds it", () => {
    it("INVARIANT: the same request projects the same whether its reading reports the call as output or not", async () => {
        const write = [{ type: "text", text: "writing" }, tool("call_w", "Wrote file successfully.", "write", WRITE)]
        const probe = await projectedAfter(write, 1)
        const covered = await projectedAfter(write, probe.args + 100)
        const uncovered = await projectedAfter(write, 0)
        const half = await projectedAfter(write, Math.round(probe.args / 2))
        assert.equal(covered.base, 40_000 + probe.args + 100, "the covered reading's base holds the call")
        assert.ok(covered.growth < 1_000, `covered: the input is not growth again (${covered.growth})`)
        assert.ok(uncovered.growth >= probe.args, `input-only reading: the input stays growth (${uncovered.growth} vs ${probe.args})`)
        assert.ok(Math.abs(covered.figure - uncovered.figure) <= 300,
            `the same request either way: covered ${covered.figure} vs input-only ${uncovered.figure}`)
        assert.ok(Math.abs(half.figure - uncovered.figure) <= 300, `partly metered: ${half.figure} vs ${uncovered.figure}`)
    })

    it("CONFUSABLE CONTROLS: an output-heavy call on the reading row and an input-heavy call on a later row are growth", async () => {
        const output = await projectedAfter([{ type: "text", text: "reading" }, tool("call_r", BIG, "read", { filePath: "a.ts" })], 200)
        const later = await projectedAfter([{ type: "text", text: "noted" }], 200,
            [tool("call_w2", "Wrote file successfully.", "write", WRITE)])
        assert.ok(output.growth > 5_000, `the reading row's RESULT is growth (${output.growth})`)
        assert.ok(later.growth > 5_000, `a later row's INPUT is growth (${later.growth})`)
    })

    it("B1 NET BASE: after an application since the reading the argument keeps its charge, short or long summary, input side spent or not; the projection and the HOLD cover the retained argument and summary", async () => {
        const arms = [["short summary, debit past input", SUMMARY, false], ["long summary, debit past input", NEW, false],
            ["long summary, input absorbs the debit", NEW, true]] as const
        for (const [name, summary, inputFits] of arms) {
            const scene = await applicationScene(summary, inputFits)
            assert.ok(scene.growth >= scene.args - 300, `${name}: the argument stays growth (${scene.growth} vs ${scene.args})`)
            assert.ok(scene.figure >= scene.retained - 300, `${name}: next projection ${scene.figure} vs retained argument + summary ${scene.retained}`)
            assert.ok(scene.hold >= scene.retained - 300, `${name}: HOLD ${scene.hold} vs retained argument + summary ${scene.retained}`)
        }
    })

    it("B1 TRIGGER: with the window narrowed so the retained argument and summary cross the trigger, the next request is over it", async () => {
        const scene = await applicationScene(NEW, false, 15_000)
        assert.ok(scene.retained > scene.trigger, `premise: retained ${scene.retained} over trigger ${scene.trigger}`)
        assert.equal(scene.overTrigger, true, `projected ${scene.figure} against trigger ${scene.trigger}`)
    })

    it("B1 FLOOR: an application's own valuation does not cover on the base it debits, so the floor withholds past a queue that alone leaves the request above its recovery target", async () => {
        const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
        try {
            h.window(140_000)
            h.state().contextAwareness.activated = true
            h.append({ id: "msg_heavy", type: "assistant", agent: "build", model: GPT, content: [{ type: "text", text: BIG + "\n" + BIG }],
                finish: "stop", time: { created: at(h), completed: at(h) + 1 } })
            await h.prepare("msg_warm"); await h.complete("msg_warm", 30_100)
            h.state().contextAwareness.managementPhaseActive = true
            await h.prepare("msg_refs")
            const target = h.state().messageRefs.byRawId.get("msg_heavy")
            assert.ok(target)
            const staged = await h.stage(NEW, target)
            await h.complete("msg_stage", 30_400, [tool("call_stage", "staged", "compress", staged.args)])
            await h.prepare("msg_reading2")
            const counter = h.services.accounting.getFrame(h.sid)!.counter
            const args = counter.count(JSON.stringify(WRITE)), heavy = counter.count(BIG + "\n" + BIG)
            await h.complete("msg_reading2", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
                { tokens: tokens(heavy - Math.floor(args / 2), args + 100) })
            h.append({ id: "msg_user2", type: "user", text: "continue please" })
            // Recovery target 14,000: the queue alone leaves about 18.5K (the retained argument and summary are ~13.9K).
            h.window(30_000)
            const first = await h.prepare("msg_floor", 0, { finish: false })
            assert.equal((await h.floor(first)).floor.accepted, "commit")
            await h.prepare("msg_floor", 0)
            assert.equal(h.state().stagedOps.length, 0, "the queue applied first")
            assert.ok(h.state().overflowWithheldOutputs.size >= 1,
                "valuing its own application without the reading row's coverage, the floor withholds beyond the queue")
        } finally { await h.close() }
    })

    it("B1 FLOOR CONSISTENCY: a queue that alone reaches the recovery target is applied with no withholding (need and relief are both undiscounted)", async () => {
        const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
        try {
            h.window(140_000)
            h.state().contextAwareness.activated = true
            h.append({ id: "msg_heavy", type: "assistant", agent: "build", model: GPT, content: [{ type: "text", text: BIG + "\n" + BIG }],
                finish: "stop", time: { created: at(h), completed: at(h) + 1 } })
            await h.prepare("msg_warm"); await h.complete("msg_warm", 30_100)
            h.state().contextAwareness.managementPhaseActive = true
            await h.prepare("msg_refs")
            const target = h.state().messageRefs.byRawId.get("msg_heavy")
            assert.ok(target)
            const staged = await h.stage(NEW, target)
            await h.complete("msg_stage", 30_400, [tool("call_stage", "staged", "compress", staged.args)])
            await h.prepare("msg_reading2")
            const counter = h.services.accounting.getFrame(h.sid)!.counter
            const args = counter.count(JSON.stringify(WRITE)), heavy = counter.count(BIG + "\n" + BIG)
            await h.complete("msg_reading2", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
                { tokens: tokens(heavy - Math.floor(args / 2), args + 100) })
            h.append({ id: "msg_user2", type: "user", text: "continue please" })
            // Recovery target 20,000: the queue alone leaves about 18.5K.
            h.window(36_000)
            const first = await h.prepare("msg_floor", 0, { finish: false })
            const covered = h.services.accounting.getFrame(h.sid)!.projection!.anchorInputCovered ?? 0
            assert.ok(covered > args / 2, `premise: the initial projection covers the reading row's argument (${covered})`)
            assert.equal((await h.floor(first)).floor.accepted, "commit")
            await h.prepare("msg_floor", 0)
            assert.equal(h.state().stagedOps.length, 0, "the queue applied first")
            assert.equal(h.state().overflowWithheldOutputs.size, 0, "nothing withheld beyond the sufficient queue")
        } finally { await h.close() }
    })

    for (const preReading of [true, false]) it(`B1 WITHHOLDING ONLY (no queue): ${preReading ? "a large output before the reading would meet the discounted need but spends the output the discount relied on; the later output is withheld too and the request fits" : "CONTROL, no planted large output before the reading (the seed's two small reads remain candidates): the request fits"}`, async () => {
        const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
        try {
            h.window(250_000)
            const oldText = BIG.repeat(4)
            const retained = { filePath: "a.ts", content: BIG.repeat(3) }
            if (preReading) h.append({ id: "msg_old_read", type: "assistant", agent: "build", model: GPT, content: [tool("call_old_read", oldText)],
                finish: "tool-calls", time: { created: at(h), completed: at(h) + 1 } })
            await h.prepare("msg_measured")
            const counter = h.services.accounting.getFrame(h.sid)!.counter
            const oldPrice = counter.count(oldText), arg = counter.count(JSON.stringify(retained)), postPrice = counter.count(BIG)
            // The reading's input side is below the earlier output's price: withholding it spends output.
            const input = preReading ? oldPrice - 18_300 : 20_000
            await h.complete("msg_measured", undefined, [tool("call_write", "Wrote file", "write", retained)], { tokens: tokens(input, arg + 100) })
            h.append({ id: "msg_later_read", type: "assistant", agent: "build", model: GPT, content: [tool("call_later_read", BIG)],
                finish: "tool-calls", time: { created: at(h), completed: at(h) + 1 } })
            h.append({ id: "msg_user2", type: "user", text: "continue please" })
            const limit = arg + postPrice - 900
            h.window(limit)
            const before = await h.prepare("msg_floor", 0, { finish: false })
            assert.equal(before.projection.overTrigger, true, "premise: over the trigger")
            assert.equal(h.state().stagedOps.length, 0, "premise: no queue")
            assert.equal((await h.floor(before)).floor.accepted, "commit")
            const after = await h.prepare("msg_floor", 0)
            const sent = JSON.stringify(after.request.messages)
            const anchoredCounter = h.services.accounting.getFrame(h.sid)!.counter.kind
            // The accepted bytes, counted whole by the same local counter (no reading).
            const whole = await h.prepare("msg_floor", 0, { reading: null, promote: false })
            assert.equal(JSON.stringify(whole.request.messages), sent, "the whole count sees the same message bytes")
            assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, anchoredCounter, "the same local counter")
            assert.ok(whole.projection.figure <= limit, `accepted request ${whole.projection.figure} against the input limit ${limit}`)
            const laterKept = after.request.messages.flatMap((m: any) => m.content)
                .some((p: any) => p.type === "tool-result" && p.id === "call_later_read" && JSON.stringify(p.result).includes("line 799 records"))
            assert.equal(laterKept, false, "the later output is withheld: the retained argument and it together exceed the limit")
        } finally { await h.close() }
    })

    it("S1 COMMIT WITHOUT A HOLD (cold re-entry without the saved anchor): the commit since the reading alone declines coverage; the no-application arm keeps it", async () => {
        const run = async (apply: boolean) => {
            const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
            let snapshot: any
            try {
                h.window(140_000)
                h.state().contextAwareness.activated = true
                h.append({ id: "msg_heavy", type: "assistant", agent: "build", model: GPT, content: [{ type: "text", text: BIG + "\n" + BIG }],
                    finish: "stop", time: { created: at(h), completed: at(h) + 1 } })
                await h.prepare("msg_warm"); await h.complete("msg_warm", 30_100)
                h.state().contextAwareness.managementPhaseActive = true
                await h.prepare("msg_refs")
                const target = h.state().messageRefs.byRawId.get("msg_heavy")
                assert.ok(target)
                const staged = await h.stage(NEW, target)
                await h.complete("msg_stage", 30_400, [tool("call_stage", "staged", "compress", staged.args)])
                await h.prepare("msg_reading2")
                const counter = h.services.accounting.getFrame(h.sid)!.counter
                const args = counter.count(JSON.stringify(WRITE)), heavy = counter.count(BIG + "\n" + BIG)
                await h.complete("msg_reading2", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
                    { tokens: tokens(heavy - Math.floor(args / 2), args + 100) })
                h.append({ id: "msg_user2", type: "user", text: "continue please" })
                await h.prepare("msg_execute")
                if (apply) {
                    const result = await executeAt(h, GPT)
                    await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})], {})
                }
                snapshot = (await h.accountingWitness()).public.snapshot
            } finally { await h.close() }
            // Valid null metadata: the saved accumulation anchor only; rows, the reading and the commit are kept.
            snapshot = { ...snapshot, state: { ...snapshot.state, blob: { ...snapshot.state.blob, accumulationAnchor: null } } }
            const cold = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT, snapshot })
            try {
                cold.window(15_000)
                const next = await cold.prepare("msg_after")
                const w: any = await cold.accountingWitness(), frame = cold.services.accounting.getFrame(cold.sid)!
                assert.equal(w.policy.provenance, "measured", "premise: no HOLD was rebuilt")
                assert.equal(w.accounting.commits.some((c: any) => c.revision > w.frame.reading.revision), apply, "premise: a commit since the reading only when applied")
                const args = frame.counter.count(JSON.stringify(WRITE))
                return { growth: frame.projection!.components.postReadingGrowth, args, overTrigger: next.projection.overTrigger }
            } finally { await cold.close() }
        }
        const applied = await run(true), plain = await run(false)
        assert.ok(applied.growth >= applied.args - 300, `applied: the argument keeps its charge (${applied.growth} vs ${applied.args})`)
        assert.equal(applied.overTrigger, true, "applied: the retained argument and summary cross the 11,000 trigger")
        assert.ok(plain.growth < plain.args / 2, `no application: the ordinary correction stands (${plain.growth})`)
    })

    it("S1 HOLD WITHOUT A LATER COMMIT (a reading covering the commit, stamped before the HOLD): the held count alone declines coverage", async () => {
        const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
        try {
            h.window(140_000)
            h.state().contextAwareness.activated = true
            await h.prepare("msg_warm"); await h.complete("msg_warm", 40_100)
            h.state().contextAwareness.managementPhaseActive = true
            const staged = await h.stage(SUMMARY)
            await h.complete("msg_stage", 40_400, [tool("call_stage", "staged", "compress", staged.args)])
            const result = String(await h.execute())
            assert.match(result, /^Executed: 1 op, /)
            await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})], {})
            const baseline = h.state().contextAwareness.postManagementBaseline
            assert.ok(baseline?.active)
            await h.prepare("msg_earlier")
            const args = h.services.accounting.getFrame(h.sid)!.counter.count(JSON.stringify(WRITE))
            // A clock-order contrast: the reading's revision includes the commit, its timestamp precedes the HOLD.
            const earlier = baseline!.anchorCreatedAt - 1
            await h.complete("msg_earlier", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
                { time: { created: earlier, completed: earlier + 1 }, tokens: tokens(40_400, args + 100) })
            await h.prepare("msg_after")
            const frame = h.services.accounting.getFrame(h.sid)!, w: any = await h.accountingWitness()
            assert.equal(frame.reading?.assistantMessageID, "msg_earlier")
            assert.equal(w.policy.provenance, "derived", "premise: the HOLD stands")
            assert.ok(w.accounting.commits.every((c: any) => c.revision <= (frame.reading as any).revision), "premise: no commit since the reading")
            assert.ok(frame.projection!.components.postReadingGrowth >= args, `the argument keeps its charge (${frame.projection!.components.postReadingGrowth} vs ${args})`)
        } finally { await h.close() }
    })

    it("UNIT: outputInBase bounds the output by the base; no output or no base holds none", () => {
        assert.equal(outputInBase(9_630, 23_906), 9_630)
        assert.equal(outputInBase(9_630, 5_007), 5_007)
        assert.equal(outputInBase(9_630, -10), 0)
        assert.equal(outputInBase(0, 10_000), 0)
        assert.equal(outputInBase(undefined, 10_000), 0)
        assert.equal(outputInBase(9_630, null), 0)
    })
})

describe("CP-ctx-094 C-1 — the growth walk takes coverage only from its caller (v1-shaped messages)", () => {
    const writeCall = (callID: string) => ({ id: `prt_${callID}`, type: "tool", tool: "write", callID,
        state: { status: "completed", input: WRITE, output: "Wrote file successfully." } })
    const assistantRow = (id: string, parts: any[], output?: number): any => ({ info: { id, sessionID: "ses_cp094", role: "assistant",
        time: { created: 2 }, ...(output === undefined ? {} : { tokens: { input: 39_000, output, cache: { read: 0, write: 0 } } }) }, parts })
    const userRow = (): any => ({ info: { id: "u1", sessionID: "ses_cp094", role: "user", agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" }, time: { created: 1 } }, parts: [{ type: "text", id: "u1_p", text: "user" }] })
    /** `bound` is the caller's coverage (`appliedCalls.anchorOutputInBase`); the row's own usage is 20,000 output. */
    const growth = (rows: any[], bound?: number) => {
        const c: any = deepCloneConfig(defaultConfig)
        c.compactionAuto = false
        const s: any = createTestSessionState()
        s.agentName = "test-agent"; s.contextAwareness.activated = true
        s.modelContextLimit = s.modelInputLimit = s.contextAwareness.usableCapacity = 1_000_000
        s.contextAwareness.lastTokenCount = 40_000; s.contextAwareness.lastUsagePct = 4
        const projection = projectOverflow(s, c, [userRow(), ...rows], new Set(), undefined,
            bound === undefined ? {} : { anchorOutputInBase: bound })
        assert.ok(projection, "a projection")
        return projection!.components.postReadingGrowth
    }
    const step = { type: "step-start", id: "a1_s" }
    const anchor = (parts: any[]) => [assistantRow("a1", parts, 20_000)]

    it("covered vs no bound vs zero vs partial vs no step evidence vs a later row", () => {
        const covered = growth(anchor([step, writeCall("w1")]), 20_000)
        const unbound = growth(anchor([step, writeCall("w1")]))
        const zero = growth(anchor([step, writeCall("w1")]), 0)
        const partial = growth(anchor([step, writeCall("w1")]), 4_000)
        const noEvidence = growth(anchor([writeCall("w1")]), 20_000)
        const after = growth([assistantRow("a1", [step, { type: "text", id: "a1_t", text: "noted" }], 20_000), assistantRow("a2", [writeCall("w2")])], 20_000)
        assert.ok(covered < 500, `covered (${covered})`)
        assert.ok(unbound > 5_000, `no bound from the caller: the row's own usage is not authority (${unbound})`)
        assert.ok(Math.abs(zero - unbound) <= 1, `a zero bound declines (${zero} vs ${unbound})`)
        assert.ok(Math.abs(partial - (unbound - 4_000)) <= 300, `a partial bound charges back what it cannot hold (${partial} vs ${unbound} - 4,000)`)
        assert.ok(noEvidence > 5_000, `no step evidence keeps the charge (${noEvidence})`)
        assert.ok(after > 5_000, `a later row's input is growth (${after})`)
    })
})

describe("CP-ctx-094 C-1 — the post-application HOLD is unchanged", () => {
    it("the installation passes no coverage: reporting the call as output raises the HOLD by that output, never lowers it", async () => {
        const held = async (output: (args: number) => number) => {
            const h = await createA3Fixture({ carrier: "refuse" })
            try {
                h.state().contextAwareness.activated = true
                await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
                h.state().contextAwareness.managementPhaseActive = true
                const staged = await h.stage(SUMMARY)
                await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", staged.args)])
                // The reading row the application's HOLD stands on carries the call: msg_w is the row before execute.
                await h.prepare("msg_w")
                const args = countBody(activeOrdinaryCounter(h.state()), [JSON.stringify(WRITE)])
                await h.complete("msg_w", undefined, [{ type: "text", text: "writing" },
                    tool("call_w", "Wrote file successfully.", "write", WRITE)], { tokens: tokens(40_500, output(args)) })
                const result = String(await h.execute())
                assert.match(result, /^Executed: 1 op, /)
                return { hold: h.state().contextAwareness.lastTokenCount!, args }
            } finally { await h.close() }
        }
        const covered = await held((args) => args + 100), uncovered = await held(() => 0)
        assert.ok(covered.hold - uncovered.hold >= covered.args,
            `HOLD with the call reported as output ${covered.hold} vs input-only ${uncovered.hold} (args ${covered.args}): the input is still charged`)
    })
})

// ================================================================
// C-4 — the directive's queue figure names a signed net change, with its unit
// ================================================================

function directiveState(totalDelta: number | null) {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.contextAwareness.thresholds = { ...config.contextAwareness.thresholds, managementPhase: 90 }
    config.compactionAuto = false
    const state: any = createTestSessionState()
    state.agentName = "test-agent"
    state.modelContextLimit = 50_000
    state.modelInputLimit = 50_000
    state.contextAwareness.usableCapacity = 50_000
    state.contextAwareness.managementPhaseActive = true
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(config.contextAwareness, "test-agent")
    state.overflowQueueAppliedThisStep = { opCount: 2, totalDelta, completedReset: false }
    state.lastOverflowProjection = { projectedTokens: 44_000, triggerThreshold: 48_000, recoveryTarget: 44_000,
        effectiveBoundary: 50_000, withheldTokens: 0, withheldCount: 0, eligibleCount: 0, withholdingCapped: false,
        headroomAfter: 6_000, outcome: "full-success" }
    return { state, config }
}

describe("CP-ctx-094 C-4 (CP-ctx-085 D-11) - the applied queue's figure is the capacity it recovered", () => {
    for (const delivery of ["allow", "refuse"] as const) {
        it(`${delivery}: recovered, none (growth or unchanged) and unknown each render their phrase; no bare or negative count`, () => {
            const cases: [number | null, string][] = [[12_000, "(2 operations, ~12K tokens recovered) was applied first"],
                [-5_000, "(2 operations, no capacity recovered) was applied first"], [0, "(2 operations, no capacity recovered) was applied first"],
                [null, "(2 operations) was applied first"]]
            for (const [delta, phrase] of cases) {
                const { state, config } = directiveState(delta)
                const text = buildOverflowDirectiveText(state, config, delivery)
                assert.ok(text.includes(phrase), `${delta}: ${text}`)
                assert.ok(!/~-/.test(text), "no negative count")
                assert.ok(!/\bnet (removed|added|change)\b/.test(text), "no net phrase")
                if (delta !== null && delta <= 0) assert.ok(!/~\S+ tokens recovered/.test(text), "growth or no change states no count")
            }
        })
    }
    it("a normalized commit's accepted figure is the queue's own credited change, or unknown", () => {
        assert.equal(acceptedQueueRecovered(-30), -30)
        assert.equal(acceptedQueueRecovered(0), 0)
        assert.equal(acceptedQueueRecovered(2_375), 2_375)
        assert.equal(acceptedQueueRecovered(undefined), null)
        assert.equal(acceptedQueueRecovered(Number.NaN), null)
    })
})
