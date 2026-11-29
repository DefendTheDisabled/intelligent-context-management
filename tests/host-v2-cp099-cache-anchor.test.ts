/** CP-ctx-099 §8 item 6: the real v2 owner over Core's C0 fake. The anchor rides on the project answer while a compress
 * is staged and on the first request after its application, and nowhere else; without Core's feature every answer is
 * byte-equal to today's. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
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
                // A carrier ID embeds a UUID minted per run; it is the only part that differs between two identical runs.
                whole: JSON.stringify(s.projection), request: JSON.stringify(s.request.messages).replace(/ctx_icm_[0-9a-f-]{36}_/g, "ctx_icm_<run>_") })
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
        ["msg_next", null],
    ])
    assert.deepEqual(on.answers.map(({ governed }) => governed), on.answers.map(({ anchor }) => anchor),
        "Core's readback shows each answer's anchor governing its attempt")
    const messages = on.logs.map((entry) => entry.message)
    assert.ok(messages.includes("ICM cache anchor dispatched"), "the staged anchor went out on a prepared request")
    assert.ok(messages.includes("ICM cache anchor armed"), JSON.stringify(on.logs.filter((entry) => entry.message.startsWith("ICM cache anchor"))))
    assert.ok(messages.includes("ICM cache anchor cleared"))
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
// project answer, Core's prepared readback and the prepared request equal those of a host without the feature.
test("CP-ctx-099 switch: cacheAnchor false declares no anchor; answers and requests equal the no-feature host's", async () => {
    const older = await run(true)
    const off = await run(false, true)
    const on = await run()
    assert.ok(on.answers.some((answer) => answer.anchor !== null), "PREMISE: with the switch on, the same run declares an anchor")
    assert.ok(off.answers.every((answer) => answer.anchor === null && answer.governed === null))
    assert.deepEqual(off.answers.map(({ id, whole, request }) => ({ id, whole, request })),
        older.answers.map(({ id, whole, request }) => ({ id, whole, request })))
    assert.ok(!off.logs.some((entry) => entry.message.startsWith("ICM cache anchor")), "no anchor work with the switch off")
    // The anchor itself changes no request content: with it on, each prepared request equals the switch-off one.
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
