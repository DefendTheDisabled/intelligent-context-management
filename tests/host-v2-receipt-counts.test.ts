// Author: Partner-Opus 2026-11-21T12:40-06:00 — ICM 3.0.1: the compress receipt counts what the operation takes out of
// the model's view, plus the earlier blocks it consolidates; the agent-facing result keeps its span counts.
// Edited by: Partner-Opus 2026-11-21T13:40-06:00 — review: oracle reads tool parts from Core's presented rows; a kept
// message with a dropped part; a range over an earlier compress's omission with no block; block-mode Items wording.
// Edited by: Partner-Opus 2026-11-26T15:48-06:00 - CP-ctx-092: the agent-facing result reports the same counts, and
// its block clause says which earlier blocks are carried and which replaced (Sean's DD-1 review; T-92j).
/**
 * Sean's case (README screenshots): a compress whose range holds earlier blocks reported every raw message and tool
 * call in its span, the ones those blocks had already folded included, beside a token figure that counts only what is
 * in context. The receipt now reports the messages and tool calls in the model's view that the operation removes, and
 * separately the blocks it consolidates. Expected values are Core's: its presentation of the session on the C0 fake
 * (rows and their rendered parts), never ICM's own counting. The control is a range holding nothing an earlier
 * compress removed, where the receipt and the agent-facing result count the same thing and the text has no block part.
 *
 * CP-ctx-092 (T-92a-f, T-92j): the agent-facing tool result now reports the receipt's counts, then the earlier blocks by
 * what the call does to each, in the compress tool's words (`; N earlier block(s) carried, M replaced`, either part alone
 * when the other is zero), and counts only preserved outputs in view. The staged operation keeps its raw removal lists,
 * which application reads; each test pins both. The control's result is byte-identical to the old formula's.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { formatMessageRef, mintCallIdFragment } from "../lib/ref-grammar"
import { createCompressTool } from "../lib/tools/compress"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { receiptNoteBody, receiptTitle, sendCompressNotification } from "../lib/ui/notification"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"

type Note = { id: string; title: string; body: string }
type Fixture = Awaited<ReturnType<typeof createA3Fixture>>

/** The A3 fixture (msg_goal, msg_body, msg_spare, msg_reading), then `extra` rows, each a text and one tool call
 * unless it names its own content. Receipts are written as Core's notes. */
async function fixture(extra: Array<{ name: string; content?: unknown[] }> = [{ name: "more" }, { name: "extra" }]) {
    const h = await createA3Fixture({ change: (config) => { config.manageNotification = "detailed" } })
    const notes: Note[] = []
    // ICM's own notification path writes each receipt; this stands in for Core's ctx.session.note.
    ;(h.toolContext.client as any).session.note = async (input: { sessionID: string; title: string; body: string }) => {
        const id = `msg_receipt_${notes.length}`
        h.append({ id, type: "synthetic", description: input.title, text: input.body, metadata: { acf: { userOnly: true } } })
        notes.push({ id, title: input.title, body: input.body })
        return { id }
    }
    for (const { name, content } of extra) {
        const created = (h.core.drive.snapshot().clock + 1) * 100
        h.append({ id: `msg_${name}`, type: "assistant", agent: "build", model, finish: "tool-calls",
            content: content ?? [{ type: "text", text: `${name} reading` }, tool(`call_${name}`, `${name} recoverable evidence `.repeat(200))],
            time: { created, completed: created + 1 } })
    }
    return { h, notes }
}

/** Core's label for a stored row. */
async function ref(h: Fixture, id: string) {
    const view = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
    return formatMessageRef(view.rows.find((row) => row.id === id)!.ordinal!)
}

/** One compress through ICM's real tool, invoked from its own assistant row, in a management phase. */
async function compress(h: Fixture, suffix: string, startId: string, endId: string, summary: string, preserve?: string[], replace?: string[]) {
    h.window(1500, 1_000_000) // capacity phase opens; the input limit keeps overflow out of this test
    const id = `msg_stage${suffix}`, call = `call_stage${suffix}`
    const args = { topic: `receipt ${suffix}`, content: { startId, endId, summary }, ...(preserve ? { preserve } : {}), ...(replace ? { replace } : {}) }
    await h.prepare(id)
    assert.equal(h.state().contextAwareness.managementPhaseActive, true, "premise: a management phase")
    const at = (h.core.drive.snapshot().clock + 1) * 100
    h.append({ id, type: "assistant", agent: "build", model, finish: "tool-calls",
        content: [tool(call, "staged", "compress", args)], time: { created: at, completed: at + 1 } })
    const result = String(await createCompressTool(h.toolContext).execute(args, h.invocation(id, call)))
    assert.equal(h.state().stagedOps.length, 1, result)
    return result
}

/** Core's model view of the stored rows from `from` to `to`: the presented messages there and the tool parts Core
 * renders in them, read from Core's presented bodies (not the raw rows). */
async function inViewBetween(h: Fixture, from: string, to: string) {
    const stored = h.core.drive.snapshot().rows.map((row) => row.message as any)
    const first = stored.findIndex((message) => message.id === from), last = stored.findIndex((message) => message.id === to)
    assert.ok(first >= 0 && last >= first, `premise: ${from} precedes ${to}`)
    const span = new Set(stored.slice(first, last + 1).filter((message) => message.type !== "synthetic").map((message) => message.id))
    const view = await h.core.domain.view(h.sid, { presented: true, boundary: "latest" })
    const bodies = await h.core.domain.bodies(h.sid, undefined, { presented: true, boundary: "latest" })
    const presented = mapRows(h.sid, bodies as unknown as StoredRow[], view.rows).messages.filter((message) => span.has(message.info.id))
    return {
        messages: presented.map((message) => message.info.id),
        tools: presented.flatMap((message) => message.parts.flatMap((part: any) => part.type === "tool" ? [part.callID] : [])),
        spanMessages: span.size,
    }
}

/** The agent-facing result's block clause: `; N earlier block(s) carried, M replaced`, either part alone, or none. */
const CLAUSE = /: (\d+) message\(s\) \((\d+) tool call\(s\)\) planned for summary replacement(?:; (\d+) earlier block\(s\) (carried|replaced)(?:, (\d+) replaced)?)?\./
const dispositions = (result: string) => {
    const match = CLAUSE.exec(result)
    assert.ok(match, result)
    const first = match[3] === undefined ? 0 : Number(match[3])
    return match[4] === "replaced"
        ? { carried: 0, replaced: first }
        : { carried: first, replaced: match[5] === undefined ? 0 : Number(match[5]) }
}
/** The agent-facing result's counts. `blocks` is the clause's carried plus replaced, 0 when there is no clause. */
const counts = (result: string) => {
    const match = CLAUSE.exec(result)
    assert.ok(match, result)
    const { carried, replaced } = dispositions(result)
    return { messages: Number(match[1]), tools: Number(match[2]), blocks: carried + replaced }
}
/** The staged compress operation's raw removal lists, which application reads and CP-ctx-092 leaves unchanged. */
const raw = (h: Fixture) => {
    const op: any = h.state().stagedOps.at(-1)
    assert.equal(op?.tool, "compress")
    return { messages: op.manageableMessageIds.length, tools: op.manageableToolIds.length }
}
/** The same lists' IDs, sorted, where a test pins which rows and calls the staged operation removes. */
const rawIds = (h: Fixture) => {
    const op: any = h.state().stagedOps.at(-1)
    return { messages: [...op.manageableMessageIds].sort(), tools: [...op.manageableToolIds].sort() }
}
const itemsLine = (note: Note) => note.body.split("\n").find((line) => line.startsWith("→ Items: ")) ?? ""
const headline = (note: Note) => note.title.replace(/, ~\S+ tokens planned\)$/, ")")
const print = (label: string, note: Note) => {
    if (process.env.ICM_RECEIPT_PRINT === "1") console.log(JSON.stringify({ label, title: note.title, body: note.body }))
}
async function firstBlock(h: Fixture) {
    const blocks = await h.core.domain.view(h.sid, { presented: true, boundary: "latest" })
    const block = h.state().compressSummaries.at(-1)?.blockId
    assert.ok(block !== undefined && blocks.rows.some((row) => String(row.id).startsWith("ctx_")), "premise: the first compress applied as a block")
    return block
}

test("Sean's case: a compress over an earlier block counts the messages and tools in view, and the block, not the folded span", async () => {
    const { h, notes } = await fixture()
    try {
        // The earlier block: msg_body and msg_spare, each with a tool call.
        await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_spare"), "The primary evidence establishes the needed facts.")
        await h.execute("1")
        const block = await firstBlock(h)
        const before = notes.length
        // The consolidation: from that block to msg_extra, carrying it.
        const endId = await ref(h, "msg_extra")
        const oracle = await inViewBetween(h, "msg_body", "msg_extra")
        assert.deepEqual(oracle.messages, ["msg_reading", "msg_more", "msg_extra"], "premise: Core shows three of the five rows in the range")
        assert.deepEqual(oracle.tools, ["call_more", "call_extra"], "premise: and two of their four tool calls")
        const result = await compress(h, "2", `b${block}`, endId, `Earlier evidence:\n(b${block})\nThe later readings agree with it.`)
        const note = notes[before]
        print("blocks", note)
        assert.ok(note && notes.length === before + 1, "one receipt for the stage")
        assert.equal(headline(note), "ICM · Queued compress (3 messages, 1 block)", note.title)
        assert.equal(itemsLine(note), "→ Items: 3 messages and 2 tools queued; 1 earlier block consolidated", note.body)
        assert.ok(!note.body.includes("▣ ICM | Queued compress"), "the body does not repeat the title's headline")
        // T-92a: the agent-facing result counts what the receipt counts, and names the block.
        assert.deepEqual(counts(result), { messages: oracle.messages.length, tools: oracle.tools.length, blocks: 1 }, result)
        assert.ok(result.startsWith(`Queued compress for message range b${block} to ${endId}: 3 message(s) (2 tool call(s)) planned for summary replacement; 1 earlier block(s) carried.`), result)
        // What the call stages is unchanged: the raw removal lists still hold the span, folded rows included (5 and 4).
        assert.deepEqual(raw(h), { messages: oracle.spanMessages, tools: 4 }, "the staged operation keeps its raw lists")
        assert.deepEqual(rawIds(h), {
            messages: ["msg_body", "msg_extra", "msg_more", "msg_reading", "msg_spare"],
            tools: ["call_body", "call_extra", "call_more", "call_spare"],
        }, "the same rows and calls as before CP-ctx-092, the folded ones included")
    } finally { await h.close() }
})

test("a message an earlier compress kept but whose other part it dropped counts only the part Core still shows", async () => {
    // msg_pair holds a read (kept by a compound preserve) and an edit (whose removal drops the whole part).
    const pair = [tool("call_keep", "kept read evidence ".repeat(200)),
        tool("call_edit", "edit applied", "edit", { filePath: "evidence.ts", oldString: "old", newString: "new" })]
    const { h, notes } = await fixture([{ name: "pair", content: pair }, { name: "more" }, { name: "extra" }])
    try {
        const keep = `${await ref(h, "msg_pair")}-${mintCallIdFragment("call_keep", ["call_keep", "call_edit"])}`
        await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_pair"), "The primary evidence establishes the needed facts.", [keep])
        await h.execute("1")
        const block = await firstBlock(h)
        const oracle = await inViewBetween(h, "msg_body", "msg_extra")
        assert.deepEqual(oracle.messages, ["msg_pair", "msg_more", "msg_extra"], "premise: the kept message is presented")
        assert.deepEqual(oracle.tools, ["call_keep", "call_more", "call_extra"], "premise: Core no longer renders the dropped edit")
        const before = notes.length
        const result = await compress(h, "2", `b${block}`, await ref(h, "msg_extra"), `Earlier evidence:\n(b${block})\nThe later readings agree with it.`)
        const note = notes[before]
        print("kept-parent", note)
        assert.equal(headline(note), "ICM · Queued compress (3 messages, 1 block)", note.title)
        assert.equal(itemsLine(note), "→ Items: 3 messages and 3 tools queued; 1 earlier block consolidated", note.body)
        // T-92b: the result counts what Core shows (the dropped edit not counted), and the block.
        assert.deepEqual(counts(result), { messages: 3, tools: 3, blocks: 1 }, result)
        // The staged span: msg_body, msg_spare, msg_reading folded, msg_pair, msg_more, msg_extra; six tool calls, call_edit among them.
        assert.deepEqual(raw(h), { messages: 6, tools: 6 })
        assert.deepEqual(rawIds(h), {
            messages: ["msg_body", "msg_extra", "msg_more", "msg_pair", "msg_reading", "msg_spare"],
            tools: ["call_body", "call_edit", "call_extra", "call_keep", "call_more", "call_spare"],
        }, "the staged operation still lists the dropped edit")
    } finally { await h.close() }
})

test("a range over an earlier compress's omission that consumes no block counts only what is in view", async () => {
    // Compress msg_body..msg_more keeping msg_spare and msg_more: the block anchors at msg_body and folds msg_reading.
    const { h, notes } = await fixture()
    try {
        const [spare, more] = [await ref(h, "msg_spare"), await ref(h, "msg_more")]
        await compress(h, "1", await ref(h, "msg_body"), more, "The primary evidence establishes the needed facts.", [spare, more])
        await h.execute("1")
        await firstBlock(h)
        const oracle = await inViewBetween(h, "msg_spare", "msg_more")
        assert.deepEqual(oracle.messages, ["msg_spare", "msg_more"], "premise: msg_reading between them is folded")
        assert.deepEqual(oracle.tools, ["call_spare", "call_more"])
        const before = notes.length
        // The range's interior row belongs to a block anchored before it, so this compress consumes no block.
        const result = await compress(h, "2", spare, more, "The secondary evidence agrees.")
        const note = notes[before]
        print("no-block-overlap", note)
        assert.equal(headline(note), "ICM · Queued compress (2 messages)", note.title)
        assert.equal(itemsLine(note), "→ Items: 2 messages and 2 tools queued", note.body)
        // T-92c: no block clause, and the folded msg_reading is no longer counted.
        assert.deepEqual(counts(result), { messages: 2, tools: 2, blocks: 0 }, result)
        assert.ok(!/earlier block/.test(result), result)
        assert.deepEqual(raw(h), { messages: 3, tools: 2 }, "the staged operation still lists msg_reading")
    } finally { await h.close() }
})

test("control: a compress over nothing an earlier compress removed reports the agent-facing result's counts, with no block part", async () => {
    const { h, notes } = await fixture()
    try {
        const oracle = await inViewBetween(h, "msg_body", "msg_extra")
        assert.deepEqual(oracle.messages, ["msg_body", "msg_spare", "msg_reading", "msg_more", "msg_extra"], "premise: every row in range is in view")
        assert.deepEqual(oracle.tools, ["call_body", "call_spare", "call_more", "call_extra"])
        const result = await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_extra"), "The evidence establishes the needed facts.")
        const note = notes.at(-1)!
        print("control", note)
        const agent = counts(result)
        assert.deepEqual(agent, { messages: oracle.messages.length, tools: oracle.tools.length, blocks: 0 }, result)
        // T-92d: old and new agree here: the raw lists are the in-view ones, and the first sentence is
        // exactly what the pre-CP-ctx-092 formula printed from them.
        assert.deepEqual(raw(h), { messages: agent.messages, tools: agent.tools })
        const [start, end] = [await ref(h, "msg_body"), await ref(h, "msg_extra")]
        assert.equal(result.split("\n")[0],
            `Queued compress for message range ${start} to ${end}: ${raw(h).messages} message(s) (${raw(h).tools} tool call(s)) planned for summary replacement.`)
        assert.equal(headline(note), `ICM · Queued compress (${agent.messages} messages)`, note.title)
        assert.equal(itemsLine(note), `→ Items: ${agent.messages} messages and ${agent.tools} tools queued`, note.body)
        assert.ok(!/block/.test(note.title + note.body), "no block part when nothing is consolidated")
    } finally { await h.close() }
})

test("T-92e: a range of two earlier blocks alone reports no messages, no tool calls and the two blocks", async () => {
    const { h, notes } = await fixture()
    try {
        await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_spare"), "The primary evidence establishes the needed facts.")
        await h.execute("1")
        const first = await firstBlock(h)
        await compress(h, "2", await ref(h, "msg_reading"), await ref(h, "msg_extra"), "The later readings agree with it.")
        await h.execute("2")
        const second = h.state().compressSummaries.at(-1)!.blockId
        assert.notEqual(second, first, "premise: a second block")
        const before = notes.length
        const result = await compress(h, "3", `b${first}`, `b${second}`, `Both earlier ranges:\n(b${first})\n(b${second})`)
        const note = notes[before]
        print("block-only", note)
        assert.equal(itemsLine(note), "→ Items: 2 earlier blocks consolidated", note.body)
        assert.equal(result.split("\n")[0],
            `Queued compress for message range b${first} to b${second}: 0 message(s) (0 tool call(s)) planned for summary replacement; 2 earlier block(s) carried.`)
        const span = raw(h)
        assert.ok(span.messages > 0 && span.tools > 0, `premise: the raw lists hold the folded span (${JSON.stringify(span)})`)
    } finally { await h.close() }
})

/** Two adjacent earlier blocks, msg_body..msg_spare and msg_reading..msg_extra, applied; returns their IDs. */
async function twoBlocks(h: Fixture) {
    await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_spare"), "The primary evidence establishes the needed facts.")
    await h.execute("1")
    const first = await firstBlock(h)
    await compress(h, "2", await ref(h, "msg_reading"), await ref(h, "msg_extra"), "The later readings agree with it.")
    await h.execute("2")
    const second = h.state().compressSummaries.at(-1)!.blockId
    assert.notEqual(second, first, "premise: a second block")
    return { first, second }
}

test("T-92j: the block clause says which earlier blocks the call carries and which it replaces", async (t) => {
    await t.test("mixed: one carried by its line-final marker, one named in replace", async () => {
        const { h, notes } = await fixture()
        try {
            const { first, second } = await twoBlocks(h)
            const before = notes.length
            const result = await compress(h, "3", `b${first}`, `b${second}`,
                `Earlier evidence:\n(b${first})\nA fresh account of the later readings, which agree with it.`, undefined, [`b${second}`])
            assert.equal(result.split("\n")[0],
                `Queued compress for message range b${first} to b${second}: 0 message(s) (0 tool call(s)) planned for summary replacement; 1 earlier block(s) carried, 1 replaced.`)
            assert.deepEqual(dispositions(result), { carried: 1, replaced: 1 })
            // The receipt keeps its one consolidated count, which the two dispositions sum to.
            assert.equal(itemsLine(notes[before]), "→ Items: 2 earlier blocks consolidated", notes[before]?.body)
            const op: any = h.state().stagedOps.at(-1)
            assert.deepEqual(op.consumedBlockIds, [first, second], "the staged operation consumes both, as before")
        } finally { await h.close() }
    })
    await t.test("replaced only: both blocks named in replace", async () => {
        const { h, notes } = await fixture()
        try {
            const { first, second } = await twoBlocks(h)
            const before = notes.length
            const result = await compress(h, "3", `b${first}`, `b${second}`,
                "One fresh synthesis of the primary evidence and the later readings.", undefined, [`b${first}`, `b${second}`])
            assert.equal(result.split("\n")[0],
                `Queued compress for message range b${first} to b${second}: 0 message(s) (0 tool call(s)) planned for summary replacement; 2 earlier block(s) replaced.`)
            assert.deepEqual(dispositions(result), { carried: 0, replaced: 2 })
            assert.equal(itemsLine(notes[before]), "→ Items: 2 earlier blocks consolidated", notes[before]?.body)
        } finally { await h.close() }
    })
})

test("T-92f: `preserved within range` counts only preserved outputs in view", async () => {
    // msg_more's call is a grep; the configured `read` hold, set after the first compress, matches the two reads
    // that compress folded into its block and msg_extra's read, which is in view.
    const { h, notes } = await fixture([{ name: "more", content: [{ type: "text", text: "more reading" },
        tool("call_more", "more recoverable evidence ".repeat(200), "grep", { pattern: "x" })] }, { name: "extra" }])
    try {
        await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_spare"), "The primary evidence establishes the needed facts.")
        await h.execute("1")
        const block = await firstBlock(h)
        h.config.tools.compress.protectedTools = ["read"]
        const before = notes.length
        const result = await compress(h, "2", `b${block}`, await ref(h, "msg_extra"), `Earlier evidence:\n(b${block})\nThe later readings agree with it.`)
        const op: any = h.state().stagedOps.at(-1)
        assert.ok(!op.manageableToolIds.includes("call_extra") && op.manageableToolIds.includes("call_more"),
            "premise: the hold keeps msg_extra's read out of the removal set")
        assert.ok(result.includes(" 1 tool output(s) preserved within range."), result)
        assert.ok(!/ [2-9] tool output\(s\) preserved/.test(result), "the folded reads are not counted as preserved")
        assert.equal(counts(result).blocks, 1, result)
        // The receipt counts the same preserved output.
        assert.ok(itemsLine(notes[before]).endsWith("; 1 tool preserved"), notes[before]?.body)
    } finally { await h.close() }
})

test("T-92f zero: a hold that matches only folded outputs leaves no `preserved within range` sentence", async () => {
    // The `read` hold matches only the two reads the first compress folded: msg_more's and msg_extra's calls are greps.
    const grep = (name: string) => ({ name, content: [{ type: "text", text: `${name} reading` },
        tool(`call_${name}`, `${name} recoverable evidence `.repeat(200), "grep", { pattern: "x" })] })
    const { h, notes } = await fixture([grep("more"), grep("extra")])
    try {
        await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_spare"), "The primary evidence establishes the needed facts.")
        await h.execute("1")
        const block = await firstBlock(h)
        h.config.tools.compress.protectedTools = ["read"]
        const before = notes.length
        const result = await compress(h, "2", `b${block}`, await ref(h, "msg_extra"), `Earlier evidence:\n(b${block})\nThe later readings agree with it.`)
        const op: any = h.state().stagedOps.at(-1)
        assert.ok(["call_body", "call_spare"].every((id) => !op.manageableToolIds.includes(id)),
            "premise: the hold matches the folded reads, which the raw count used to report as preserved")
        assert.equal(result.includes("preserved within range"), false, result)
        assert.equal(itemsLine(notes[before]).includes("preserved"), false, notes[before]?.body)
    } finally { await h.close() }
})

const silent: any = { debug() {}, info() {}, warn() {}, error() {} }
/** The receipt a producer call writes, on the note, chat and toast channels. */
async function receipt(mode: "detailed" | "minimal", tools: number, messages: number, blocks: number) {
    const config = deepCloneConfig(defaultConfig)
    config.manageNotification = mode
    const args = (client: any) => sendCompressNotification(client, silent, config, createSessionState(), "ses",
        Array.from({ length: tools }, (_, i) => `t${i}`), Array.from({ length: messages }, (_, i) => `m${i}`),
        "Topic", "summary", { messageIndex: 2 }, { messageIndex: 9 }, 12, 40, 0, 2400, {}, blocks)
    const notes: any[] = [], chat: string[] = [], toasts: any[] = []
    await args({ session: { note: async (input: any) => { notes.push(input); return { id: "n" } } } })
    await args({ session: { prompt: async ({ body }: any) => { chat.push(body.parts[0].text) } } })
    config.manageNotificationType = "toast"
    await args({ tui: { showToast: async ({ body }: any) => { toasts.push(body) } } })
    return { note: notes[0], chat: chat[0], toast: toasts[0].message as string }
}
const items = (text: string) => itemsLine({ id: "", title: "", body: text })

test("receipt wording: a consolidation names only its nonzero parts, in their own number; with no block the text is as before", async () => {
    const blockOnly = await receipt("detailed", 0, 0, 2)
    assert.equal(blockOnly.note.title, "ICM · Queued compress (2 blocks, ~2.4K tokens planned)")
    assert.equal(items(blockOnly.chat), "→ Items: 2 earlier blocks consolidated")
    const one = await receipt("detailed", 1, 1, 1)
    assert.equal(one.note.title, "ICM · Queued compress (1 message, 1 block, ~2.4K tokens planned)")
    assert.equal(items(one.chat), "→ Items: 1 message and 1 tool queued; 1 earlier block consolidated")
    const toolsOnly = await receipt("detailed", 2, 0, 3)
    assert.equal(toolsOnly.note.title, "ICM · Queued compress (3 blocks, ~2.4K tokens planned)")
    assert.equal(items(toolsOnly.chat), "→ Items: 2 tools queued; 3 earlier blocks consolidated")
    const messagesOnly = await receipt("detailed", 0, 4, 1)
    assert.equal(items(messagesOnly.chat), "→ Items: 4 messages queued; 1 earlier block consolidated")
    // No block: the text of the earlier formatter, plural nouns and a zero message count included.
    const plain = await receipt("detailed", 0, 0, 0)
    assert.equal(plain.note.title, "ICM · Queued compress (0 messages, ~2.4K tokens planned)")
    assert.equal(items(plain.chat), "→ Items: 0 messages queued")
    const plainOne = await receipt("detailed", 1, 1, 0)
    assert.equal(plainOne.note.title, "ICM · Queued compress (1 message, ~2.4K tokens planned)")
    assert.equal(items(plainOne.chat), "→ Items: 1 messages and 1 tools queued")
    for (const [name, r] of [["block-only", blockOnly], ["one", one], ["plain", plain]] as const) {
        assert.ok(r.chat.startsWith(`▣ ICM | ${r.note.title.slice("ICM · ".length)}\n\n`), `${name}: the chat text keeps its headline`)
        assert.equal(r.toast, r.chat, `${name}: the toast carries the chat text`)
        assert.equal(r.note.body, r.chat.split("\n").slice(2).join("\n"), `${name}: the note body is the chat text after its headline`)
    }
    const minimal = await receipt("minimal", 3, 4, 1)
    assert.equal(minimal.chat, "▣ ICM | Queued compress (4 messages, 1 block, ~2.4K tokens planned)")
    assert.equal(minimal.note.title, "ICM · Queued compress (4 messages, 1 block, ~2.4K tokens planned)")
    assert.equal(minimal.note.body, "", "a minimal receipt is its title alone")
})

test("note body: only a headline its title states in full is left out", () => {
    const framed = "╭─ ICM ─╮\nICM · Context analysis\n╰───────╯"
    assert.equal(receiptNoteBody(framed), framed, "a frame-led report keeps its whole text")
    const twoSentences = "compress is a CLI command for agents. Instruct the agent if you want management initiated."
    assert.equal(receiptTitle(twoSentences), "ICM · compress is a CLI command for agents.", "premise: the title is the first sentence")
    assert.equal(receiptNoteBody(twoSentences), twoSentences, "a headline holding more than the title keeps its whole text")
    assert.equal(receiptNoteBody("▣ ICM | Queued prune (1 output, ~2.1K planned)\n\n\n▣ Queued prune (1 output)\n→ read"), "▣ Queued prune (1 output)\n→ read")
    const ownTitle = "ICM is not managing this session now; no runtime state is available."
    assert.equal(receiptTitle(ownTitle), ownTitle, "premise: a sentence naming ICM is its own title")
    assert.equal(receiptNoteBody(ownTitle), ownTitle, "a text that is its own title keeps its text (one row, nothing to expand)")
    assert.equal(receiptNoteBody("\n▣ ICM | X"), "\n▣ ICM | X", "a text that does not open on its headline keeps its whole text")
})
