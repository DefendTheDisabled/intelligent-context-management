// Author: Partner-Opus 2026-11-21T12:40-06:00 — ICM 3.0.1: the compress receipt counts what the operation takes out of
// the model's view, plus the earlier blocks it consolidates; the agent-facing result keeps its span counts.
/**
 * Sean's case (README screenshots): a compress whose range holds earlier blocks reported every raw message and tool
 * call in its span, the ones those blocks had already folded included, beside a token figure that counts only what is
 * in context. The receipt now reports the messages and tool calls in the model's view that the operation removes, and
 * separately the blocks it consolidates. Expected values are Core's: its presentation of the session on the C0 fake,
 * never ICM's own counting. The control is a range with no earlier block, where the receipt and the agent-facing
 * result count the same thing and the receipt's text has no block part.
 *
 * The agent-facing tool result is model-visible and keeps counting the span until the next model-visible cut: the
 * last assertions pin that it still does.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { formatMessageRef } from "../lib/ref-grammar"
import { createCompressTool } from "../lib/tools/compress"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { receiptNoteBody, receiptTitle, sendCompressNotification } from "../lib/ui/notification"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"

type Note = { id: string; title: string; body: string }
type Fixture = Awaited<ReturnType<typeof createA3Fixture>>

async function fixture() {
    const h = await createA3Fixture({ change: (config) => { config.manageNotification = "detailed" } })
    const notes: Note[] = []
    // ICM's own notification path writes each receipt; this stands in for Core's ctx.session.note.
    ;(h.toolContext.client as any).session.note = async (input: { sessionID: string; title: string; body: string }) => {
        const id = `msg_receipt_${notes.length}`
        h.append({ id, type: "synthetic", description: input.title, text: input.body, metadata: { acf: { userOnly: true } } })
        notes.push({ id, title: input.title, body: input.body })
        return { id }
    }
    // Two later rows with a tool call each, after the fixture's msg_body, msg_spare and msg_reading.
    for (const name of ["more", "extra"]) {
        const created = (h.core.drive.snapshot().clock + 1) * 100
        h.append({ id: `msg_${name}`, type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [{ type: "text", text: `${name} reading` }, tool(`call_${name}`, `${name} recoverable evidence `.repeat(200))],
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
async function compress(h: Fixture, suffix: string, startId: string, endId: string, summary: string) {
    h.window(1500, 1_000_000) // capacity phase opens; the input limit keeps overflow out of this test
    const id = `msg_stage${suffix}`, call = `call_stage${suffix}`
    const args = { topic: `receipt ${suffix}`, content: { startId, endId, summary } }
    await h.prepare(id)
    assert.equal(h.state().contextAwareness.managementPhaseActive, true, "premise: a management phase")
    const at = (h.core.drive.snapshot().clock + 1) * 100
    h.append({ id, type: "assistant", agent: "build", model, finish: "tool-calls",
        content: [tool(call, "staged", "compress", args)], time: { created: at, completed: at + 1 } })
    const result = String(await createCompressTool(h.toolContext).execute(args, h.invocation(id, call)))
    assert.equal(h.state().stagedOps.length, 1, result)
    return result
}

/** Core's model view of the rows from `from` to `to` in stored order: the messages and tool calls in view there. */
async function inViewBetween(h: Fixture, from: string, to: string) {
    const stored = h.core.drive.snapshot().rows.map((row) => row.message as any)
    const first = stored.findIndex((message) => message.id === from), last = stored.findIndex((message) => message.id === to)
    assert.ok(first >= 0 && last >= first, `premise: ${from} precedes ${to}`)
    const span = new Map(stored.slice(first, last + 1).map((message) => [message.id, message]))
    const presented = await h.core.domain.view(h.sid, { presented: true, boundary: "latest" })
    const messages = presented.rows.map((row) => String(row.id)).filter((id) => span.has(id))
    const tools = messages.flatMap((id) => (span.get(id).content ?? []).filter((part: any) => part.type === "tool").map((part: any) => part.id))
    return { messages, tools, spanMessages: [...span.values()].filter((message) => message.type !== "synthetic").length }
}

const counts = (result: string) => {
    const match = /: (\d+) message\(s\) \((\d+) tool call\(s\)\) planned for summary replacement\./.exec(result)
    assert.ok(match, result)
    return { messages: Number(match[1]), tools: Number(match[2]) }
}
const itemsLine = (note: Note) => note.body.split("\n").find((line) => line.startsWith("→ Items: ")) ?? ""
const print = (label: string, note: Note) => {
    if (process.env.ICM_RECEIPT_PRINT === "1") console.log(JSON.stringify({ label, title: note.title, body: note.body }))
}

test("Sean's case: a compress over an earlier block counts the messages and tools in view, and the block, not the folded span", async () => {
    const { h, notes } = await fixture()
    try {
        // The earlier block: msg_body and msg_spare, each with a tool call.
        await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_spare"), "The primary evidence establishes the needed facts.")
        await h.execute("1")
        const firstBlock = h.state().compressSummaries.at(-1)?.blockId
        assert.ok(firstBlock !== undefined, "premise: the first compress applied as a block")
        const before = notes.length
        // The consolidation: from that block to msg_extra, carrying it.
        const endId = await ref(h, "msg_extra")
        const oracle = await inViewBetween(h, "msg_body", "msg_extra")
        assert.deepEqual(oracle.messages, ["msg_reading", "msg_more", "msg_extra"], "premise: Core shows three of the five rows in the range")
        assert.deepEqual(oracle.tools, ["call_more", "call_extra"], "premise: and two of their four tool calls")
        const result = await compress(h, "2", `b${firstBlock}`, endId,
            `Earlier evidence:\n(b${firstBlock})\nThe later readings agree with it.`)
        const note = notes[before]
        print("blocks", note)
        assert.ok(note && notes.length === before + 1, "one receipt for the stage")
        assert.equal(note.title.replace(/, ~\S+ tokens planned\)$/, ")"), "ICM · Queued compress (3 messages, 1 block)", note.title)
        assert.equal(itemsLine(note), "→ Items: 3 messages and 2 tools queued; 1 earlier block consolidated", note.body)
        assert.ok(!note.body.includes("▣ ICM | Queued compress"), "the body does not repeat the title's headline")
        // The agent-facing result is unchanged: it still counts the span, folded rows included (5 and 4).
        assert.deepEqual(counts(result), { messages: oracle.spanMessages, tools: 4 }, result)
        assert.deepEqual(counts(result), { messages: oracle.messages.length + 2, tools: oracle.tools.length + 2 },
            "the result's counts exceed the receipt's by exactly the block's own two rows and two tool calls")
    } finally { await h.close() }
})

test("control: a compress with no earlier block in range reports the same counts as the agent-facing result, with no block part", async () => {
    const { h, notes } = await fixture()
    try {
        const oracle = await inViewBetween(h, "msg_body", "msg_extra")
        assert.deepEqual(oracle.messages, ["msg_body", "msg_spare", "msg_reading", "msg_more", "msg_extra"], "premise: every row in range is in view")
        const result = await compress(h, "1", await ref(h, "msg_body"), await ref(h, "msg_extra"), "The evidence establishes the needed facts.")
        const note = notes.at(-1)!
        print("control", note)
        const agent = counts(result)
        assert.deepEqual(agent, { messages: oracle.messages.length, tools: oracle.tools.length }, result)
        assert.equal(note.title.replace(/, ~\S+ tokens planned\)$/, ")"), `ICM · Queued compress (${agent.messages} messages)`, note.title)
        assert.equal(itemsLine(note), `→ Items: ${agent.messages} messages and ${agent.tools} tools queued`, note.body)
        assert.ok(!/block/.test(note.title + note.body), "no block part when nothing is consolidated")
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

test("receipt wording: a zero part is left out, a block-only consolidation names its blocks, the headline takes singulars", async () => {
    const blockOnly = await receipt("detailed", 0, 0, 2)
    assert.equal(blockOnly.note.title, "ICM · Queued compress (2 blocks, ~2.4K tokens planned)")
    assert.equal(itemsLine({ id: "", title: "", body: blockOnly.chat }), "→ Items: 2 earlier blocks consolidated")
    const one = await receipt("detailed", 1, 1, 1)
    assert.equal(one.note.title, "ICM · Queued compress (1 message, 1 block, ~2.4K tokens planned)")
    assert.equal(itemsLine({ id: "", title: "", body: one.chat }), "→ Items: 1 messages and 1 tools queued; 1 earlier block consolidated",
        "the Items line keeps v1's plural nouns for its counts")
    const toolsOnly = await receipt("detailed", 2, 0, 3)
    assert.equal(toolsOnly.note.title, "ICM · Queued compress (3 blocks, ~2.4K tokens planned)")
    assert.equal(itemsLine({ id: "", title: "", body: toolsOnly.chat }), "→ Items: 0 messages and 2 tools queued; 3 earlier blocks consolidated")
    const plain = await receipt("detailed", 0, 0, 0)
    assert.equal(plain.note.title, "ICM · Queued compress (0 messages, ~2.4K tokens planned)", "with no block the message count always shows, as before")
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
    assert.equal(receiptNoteBody("ICM is not managing this session now; no runtime state is available."), "")
    assert.equal(receiptNoteBody("\n▣ ICM | X"), "\n▣ ICM | X", "a text that does not open on its headline keeps its whole text")
})
