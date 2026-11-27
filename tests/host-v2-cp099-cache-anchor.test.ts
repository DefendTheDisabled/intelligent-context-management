/** CP-ctx-099 §8 item 6: the real v2 owner over Core's C0 fake. The anchor rides on the project answer while a compress
 * is staged and on the first request after its application, and nowhere else; without Core's feature every answer is
 * byte-equal to today's. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { CACHE_ANCHOR_FEATURE } from "../lib/host/v2/cache-anchor"

const SUMMARY = "The prior reading's findings are carried forward."

async function run(features?: readonly string[]) {
    const h = await createA3Fixture(features ? { apiFeatures: features } : {})
    try {
        h.window(12000)
        const answers: Array<{ id: string; anchor: string | null; answer: string }> = []
        let lastRows: string[] = []
        const step = async (id: string) => {
            const s = await h.prepare(id)
            const { cacheAnchor, ...rest } = s.projection as any
            answers.push({ id, anchor: cacheAnchor?.row ?? null, answer: JSON.stringify(rest) })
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
        return { answers, operation: staged.operation as any, rowsBefore, logs: h.logs }
    } finally { await h.close() }
}

test("CP-ctx-099: staged and first post-application requests carry the last row before the compress range", async () => {
    const on = await run([CACHE_ANCHOR_FEATURE])
    const anchor = on.operation.anchorMessageId as string
    const index = on.rowsBefore.indexOf(anchor)
    assert.ok(index > 0, `PREMISE: the range's anchor row ${anchor} is in the request after its first row`)
    const expected = on.rowsBefore[index - 1]
    assert.deepEqual(on.answers.map(({ id, anchor }) => [id, anchor]), [
        ["msg_base", null],
        ["msg_mid", expected],
        ["msg_execute", expected],
        ["msg_after", expected],
        ["msg_next", null],
    ])
    const messages = on.logs.map((entry) => entry.message)
    assert.ok(messages.includes("ICM cache anchor dispatched"), "the staged anchor went out on a prepared request")
    assert.ok(messages.includes("ICM cache anchor armed"), JSON.stringify(on.logs.filter((entry) => entry.message.startsWith("ICM cache anchor"))))
    assert.ok(messages.includes("ICM cache anchor cleared"))
})

test("CP-ctx-099: without Core's feature no answer carries the field, and every other answer field is unchanged", async () => {
    const off = await run()
    const on = await run([CACHE_ANCHOR_FEATURE])
    assert.ok(off.answers.every((answer) => answer.anchor === null))
    assert.deepEqual(on.answers.map((answer) => answer.answer), off.answers.map((answer) => answer.answer))
    assert.ok(!off.logs.some((entry) => entry.message.startsWith("ICM cache anchor")), "no work without the feature")
})
