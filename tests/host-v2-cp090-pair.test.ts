/**
 * CP-ctx-090 on the real assembly and Core's C0 fake: the pair an execute application installs (T-2),
 * one owner per call when an agent later prunes the note's result (T-7, C5 rule 5), and the floor never
 * withholding a compress call's result (T-8's withholding half; D4's overflow-application half is in
 * host-v2-floor's R81 composition test and in cp090-applied-call-note's admission tests).
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { createPruneTool } from "../lib/tools/prune"
import { appliedCompressNote } from "../lib/messages/applied-call-note"
import { createA3Fixture, model as a3Model, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { nativeTerminalFloorScene } from "./native-autonomous-phase-fixture"

const change = (config: any) => { config.tools.settings.appliedCallPlaceholders = true }
const ARGS = { topic: "primary evidence", content: { startId: "msg0001", endId: "msg0001",
    summary: "The primary evidence establishes the needed facts, with their rationale. ".repeat(40) } }
const NOTE = appliedCompressNote(ARGS, 1)!
const running = (id: string) => ({ type: "tool", id, name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } })
const done = (id: string) => ({ ...running(id), state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] }, time: { created: 900, completed: 901 } })

const settle = async (h: A3Fixture) => {
    for (let n = 0; n < 200 && h.runtime.appliedCalls.status(h.sid).running; n++) await new Promise((r) => setTimeout(r, 1))
}
const view = (h: A3Fixture) => h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" })
const applied = async (h: A3Fixture, callID: string) => (await view(h)).records.filter((entry: any) =>
    entry.meta?.kind === "applied-call" && entry.record?.target?.callID === callID)
const live = (entries: any[]) => entries.filter((entry) => !entry.retired && !entry.masked)
const call = async (h: A3Fixture, messageID: string, callID: string, presented: boolean) => {
    const rows = await h.core.domain.bodies(h.sid, undefined, { presented, boundary: "latest" } as any)
    const part = (rows.find((row: any) => row.id === messageID) as any)?.content.find((item: any) => item.id === callID)
    return { input: part.state.input, output: part.state.content.map((item: any) => item.text ?? "").join("\n\n") }
}

/** A real compress staged and executed in one row; the reconciler's deferred write lands at the next preparation. */
async function seeded() {
    const h = await createA3Fixture({ change })
    await h.prepare("msg_t2_warm"); await h.complete("msg_t2_warm", 10100)
    await h.prepare("msg_t2_both")
    h.append({ id: "msg_t2_both", type: "assistant", agent: "build", model: a3Model, content: [tool("call_t2_stage", "staged", "compress", ARGS), running("call_t2_exec")] })
    h.state().contextAwareness.managementPhaseActive = true
    await createCompressTool(h.toolContext).execute(ARGS, h.invocation("msg_t2_both", "call_t2_stage"))
    assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_t2_both", "call_t2_exec"))), /^Executed: 1 op/)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete("msg_t2_both", 10200, [tool("call_t2_stage", "staged", "compress", ARGS), done("call_t2_exec")])
    await h.prepare("msg_t2_write"); await settle(h); await h.complete("msg_t2_write", 10300)
    return h
}

test("T-2 an execute application installs the pair in one commit; stored bodies, IDs and the row are unchanged", { timeout: 60_000 }, async () => {
    const h = await seeded()
    try {
        const records = live(await applied(h, "call_t2_stage"))
        assert.deepEqual(records.map((entry: any) => entry.record.field).sort(), ["tool.input", "tool.output"])
        assert.deepEqual(records.find((entry: any) => entry.record.field === "tool.input").record.value, {})
        assert.equal(records.find((entry: any) => entry.record.field === "tool.output").record.value, NOTE)
        assert.equal(new Set(records.map((entry: any) => entry.createdSeq)).size, 1, "both records land in one commit")
        assert.deepEqual(await call(h, "msg_t2_both", "call_t2_stage", false), { input: ARGS, output: "staged" }, "stored input and result untouched")
        assert.deepEqual(await call(h, "msg_t2_both", "call_t2_stage", true), { input: {}, output: NOTE }, "Core presents {} and the note")
        const ids = async (presented: boolean) => (await h.core.domain.bodies(h.sid, undefined, { presented, boundary: "latest" } as any))
            .filter((row: any) => row.id === "msg_t2_both").map((row: any) => row.content.map((item: any) => `${item.type}:${item.id ?? ""}`))
        assert.deepEqual(await ids(true), await ids(false), "the row, its parts and call IDs are the same")
    } finally { await h.close() }
})

test("T-7 a later prune of the note's result takes the whole call back: its applied-call records retire in that commit and stay retired", { timeout: 60_000 }, async () => {
    const h = await seeded()
    try {
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.prepare("msg_t7_prune")
        // The call's compound ref: its message's number and the first six characters of its CallID after `call_`.
        const ref = `${state.messageRefs.byRawId.get("msg_t2_both")}-t2_sta`
        const args = { ids: [ref] }
        h.append({ id: "msg_t7_prune", type: "assistant", agent: "build", model: a3Model,
            content: [tool("call_t7_prune", "staged", "prune", args), running("call_t7_exec")] })
        state.contextAwareness.managementPhaseActive = true
        // PREMISE: the applied compress call's result is a manageable output, so the path this test guards exists.
        assert.match(String(await createPruneTool(h.toolContext).execute(args, h.invocation("msg_t7_prune", "call_t7_prune"))), /^Queued prune/)
        const before = h.commits.length
        assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_t7_prune", "call_t7_exec"))), /^Executed: 1 op/)
        state.contextAwareness.managementPhaseActive = false
        const ap = await applied(h, "call_t2_stage")
        assert.equal(live(ap).length, 0, "no applied-call record of the call remains live")
        const pruneCommit = h.commits.slice(before).find((batch: any) => batch.records.some((record: any) =>
            record.meta?.kind !== "applied-call" && record.target?.callID === "call_t2_stage"))
        assert.ok(pruneCommit, "the application wrote an ordinary record on the call")
        for (const entry of ap) assert.ok(pruneCommit.retire?.includes(entry.id), `${entry.id} retired in the prune's commit`)
        const ordinary = (await view(h)).records.find((entry: any) => !entry.retired && entry.meta?.kind !== "applied-call" &&
            entry.record?.target?.callID === "call_t2_stage")!
        assert.ok(ordinary, "the prune record is live")
        assert.deepEqual(ordinary.supersedes.filter((id: string) => ap.some((entry: any) => entry.id === id)), [], "it supersedes nothing of ICM's")
        const shown = await call(h, "msg_t2_both", "call_t2_stage", true)
        assert.deepEqual(shown.input, ARGS, "the call shows its real arguments beside its new result")
        assert.notEqual(shown.output, NOTE)
        await h.complete("msg_t7_prune", 10400, [tool("call_t7_prune", "staged", "prune", args), done("call_t7_exec")])
        await h.prepare("msg_t7_after"); await settle(h); await h.complete("msg_t7_after", 10500)
        assert.equal(live(await applied(h, "call_t2_stage")).length, 0, "the held call gets nothing new from later plans")
        // Feature-off retires applied-call records; the agent's prune survives it.
        const snapshot = structuredClone(h.core.drive.snapshot())
        await h.close()
        const g = await createA3Fixture({ snapshot })
        try {
            await g.prepare("msg_t7_off"); await settle(g)
            const prune = (await view(g)).records.find((entry: any) => entry.id === ordinary.id)
            assert.ok(prune && !prune.retired, "the prune is still live after feature-off")
            assert.deepEqual((await call(g, "msg_t2_both", "call_t2_stage", true)).output, shown.output)
        } finally { await g.close() }
    } catch (error) { await h.close().catch(() => {}); throw error }
})

test("T-8 the floor never withholds a compress call's result; a confusable read result is withheld", { timeout: 60_000 }, async () => {
    const { h } = await nativeTerminalFloorScene({ initialTotal: 18200, stage: "none", terminal: { total: 16000, reasoning: 3000 },
        withholding: true, captureWaitMs: 40 })
    try {
        // The read result alone cannot cover the need, so the floor reaches the compress result's later tier unless
        // the exclusion holds (mutation-checked: without it, this test fails).
        await h.complete("msg_t8_calls", undefined, [
            tool("call_t8_read", "new recoverable output ".repeat(300), "read", { filePath: "t8.txt" }),
            tool("call_t8_compress", "new recoverable output ".repeat(3000), "compress", ARGS),
        ])
        await h.prepare("msg_t8_next", 0, { finish: false })
        const late = await h.core.drive.floor({ sessionID: h.sid, revision: h.core.drive.snapshot().revision, projected: 0,
            tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, mode: "late", target: 0,
            rejected: { message: "fixture provider rejection" }, counts: { input: 25000, limit: 20000, unit: "tokens" } } as any)
        assert.equal(late.floor.accepted, "commit", JSON.stringify(late))
        const withheld = (await view(h)).records.filter((entry: any) => entry.meta?.kind === "withholding").map((entry: any) => entry.record?.target?.callID)
        assert.ok(withheld.includes("call_t8_read"), `the read result is withheld: ${JSON.stringify(withheld)}`)
        assert.equal(withheld.includes("call_t8_compress"), false, "the compress result is not")
        assert.equal(h.core.drive.status().status, "active")
    } finally { await h.close() }
})
