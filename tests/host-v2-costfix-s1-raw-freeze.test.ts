/**
 * Cost fix S1 — the policy view shares raw mapped rows instead of deep-cloning the session.
 *
 * Whole-session `structuredClone`s were 27–59% of ICM 3.x's management-state time in A4. A write
 * trace over the focused corpus found that only `cleanSources` (and `renderApplicationViews`'s
 * counting-form edits) wrote into those clones; `applyManagement` rebuilds its array from its own
 * copies. S1 therefore shares the raw rows and copies only what is changed. That is safe only while
 * nothing writes into a raw row in place, so the test preload freezes every row `mapRows` creates
 * (`sealRawRows`) and any such writer throws in every suite. These cases keep that guard honest:
 * it must be on, it must fire, and the copy-on-write pass must leave the raw basis untouched.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mapRows, rawFreezeActive, sealRawRows, type StoredRow } from "../lib/host/v2/evidence"
import { cleanSources } from "../lib/host/v2/policy-view"
import type { CoreViewRow } from "../lib/host/v2/records/types"

const echo = `<${"icm-id"}>msg0001</${"icm-id"}>`
const SESSION = "ses_costfix_s1"
const rows: StoredRow[] = [
    { id: "msg_u", type: "user", text: `hello ${echo}`, time: { created: 1 } },
    {
        id: "msg_a", type: "assistant", agent: "build", model: { providerID: "p", id: "m" },
        time: { created: 2, completed: 3 }, finish: "stop",
        content: [
            { type: "text", text: "plain" },
            { type: "tool", id: "call_1", name: "read", time: { created: 2, completed: 3 },
                state: { status: "completed", input: { filePath: "x" }, content: [{ type: "text", text: `out ${echo}` }] } },
        ],
    },
    {
        id: "msg_b", type: "assistant", agent: "build", model: { providerID: "p", id: "m" },
        time: { created: 4, completed: 5 }, finish: "stop", content: [{ type: "text", text: "untouched" }],
    },
]
const meta = rows.map((row, i) => ({ seq: i + 1, id: row.id, type: row.type, keepOnly: false, ordinal: i })) as unknown as CoreViewRow[]
const text = (message: { parts: readonly unknown[] }, index: number) => (message.parts[index] as { text: string }).text
const output = (message: { parts: readonly unknown[] }, index: number) =>
    (message.parts[index] as { state: { output: string } }).state.output

test("the test preload enables the raw-row freeze", () => {
    assert.equal(rawFreezeActive(), true, "ICM_TEST_RAW_FREEZE must be 1 in test runs; the S1 guard is off")
})

test("an in-place write into a mapped raw row throws", () => {
    const { messages } = mapRows(SESSION, rows, meta)
    const [user, assistant] = messages
    assert.throws(() => { (user.parts[0] as { text: string }).text = "x" }, TypeError)
    assert.throws(() => { (assistant.parts[2] as { state: { output: string } }).state.output = "x" }, TypeError)
    assert.throws(() => { (assistant.parts as unknown[]).push({}) }, TypeError)
    assert.throws(() => { (assistant.info as { id: string }).id = "x" }, TypeError)
    assert.throws(() => { (assistant as { parts: unknown }).parts = [] }, TypeError)
})

test("an unsealed read stays writable until the policy view seals it", () => {
    const { messages } = mapRows(SESSION, rows, meta, [], { seal: false })
    Object.assign(messages[0].info, { agent: "build" })
    sealRawRows(messages)
    assert.throws(() => { Object.assign(messages[0].info, { agent: "plan" }) }, TypeError)
})

test("cleanSources copies only what stripping changes and leaves the raw basis untouched", () => {
    const { messages: raw } = mapRows(SESSION, rows, meta)
    const out = cleanSources(raw, true)
    assert.notEqual(out, raw)
    assert.equal(out.length, raw.length)
    // Changed: the user text and the tool output, on copies.
    assert.notEqual(out[0], raw[0])
    assert.equal(text(out[0], 0), "hello ")
    assert.equal(text(raw[0], 0), `hello ${echo}`)
    assert.notEqual(out[1], raw[1])
    assert.equal(output(out[1], 2), "out ")
    assert.equal(output(raw[1], 2), `out ${echo}`)
    // Unchanged parts and messages are the raw objects themselves.
    assert.equal(out[1].parts[1], raw[1].parts[1])
    assert.equal(out[1].parts[0], raw[1].parts[0])
    assert.equal(out[1].info, raw[1].info)
    assert.equal(out[2], raw[2])
    // Templates off: the same objects, in a new array a caller may splice.
    const off = cleanSources(raw, false)
    assert.notEqual(off, raw)
    off.forEach((message, i) => assert.equal(message, raw[i]))
})
