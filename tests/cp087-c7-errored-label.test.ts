// CP-ctx-087 T-7c preflight, at Node level: SEEDED ERROR ROW -> PREPARED REQUEST. A real all-failed
// extract-distill call throws; the test then SEEDS the error row in the form Core stores a thrown tool error
// (to-session-error.ts), and checks that the next prepared request carries the diagnostic, with a seeded echo
// stripped and exactly one row label, its own. It does not prove that Core catches, converts and persists the
// actual throw: the fixture's `complete` writes the row. Core here is the A3 fixture: C0's fake Core
// (c0-pin.json) plans the labels, and the real request assembly at A3_HOST_PIN (07c901eb81, the minimum Core
// for errored labels) places them; no native runner, database or provider serializer runs. CP-ctx-087 §7's
// T-7c itself, on Core's fake provider at the combined cut's own Core pin, and its old-Core arm (no newly
// generated label, so C7 must not ship there) remain owed with the combined tip's A6.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"
import { A3_HOST_PIN } from "./host-v2-a3-v1"
import { formatMessageRef } from "../lib/ref-grammar"
import { icmLabelTemplate } from "../lib/host/v2/labels"
import { createDistillTool } from "../lib/tools/distill"
import { defaultConfig } from "../lib/config"

const template = icmLabelTemplate(defaultConfig)
/** A label-shaped echo that is not the row's own label (Core strips the tag; C13's ECHO). */
const ECHO = template.open + template.prefix + "9999" + template.close
const now = (h: Awaited<ReturnType<typeof createA3Fixture>>) => (h.core.drive.snapshot().clock + 1) * 100
/** Core stores a thrown tool error as `{ type: "tool.execution", message }` (session/to-session-error.ts). */
const errored = (id: string, message: string, name: string, input: object) => ({ type: "tool", id, name,
    state: { status: "error", input, error: { type: "tool.execution", message } }, time: { created: 200, completed: 201 } })
const resultPart = (step: any, callID: string) => step.request.messages.flatMap((message: any) => message.content)
    .find((part: any) => part.type === "tool-result" && part.id === callID)

test("T-7c preflight: an all-failed extract-distill throws, and its seeded error row's next request carries one row label after the echo is stripped", async () => {
    assert.equal(A3_HOST_PIN, "07c901eb815620740f5316ce21cf87d51d9a69a6", "PREMISE: the request assembly is the errored-label minimum Core")
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40 })
    try {
        h.window(20000)
        // The completed control, a row whose last local tool completed.
        h.append({ id: "msg_ok", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [tool("call_ok", "control output")], time: { created: now(h), completed: now(h) + 1 } })
        await h.prepare("msg_stage")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: capacity management entered")
        const view = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
        const okRef = formatMessageRef(view.rows.find((row) => row.id === "msg_ok")!.ordinal!)
        // The call names a fragment that matches no output of msg_ok, so its only target fails.
        const args = { targets: [{ id: `${okRef}-nomatch`, distillation: "a distillation" }] }
        await h.complete("msg_stage", undefined, [tool("call_ed", "staging", "extract-distill", args)])
        await h.runtime.driver.beforeTool(h.sid)
        let thrown = ""
        await assert.rejects(createDistillTool(h.toolContext).execute(args, h.invocation("msg_stage", "call_ed")), (error: any) => {
            thrown = String(error?.message)
            return true
        })
        assert.equal(thrown, `Extract-distill failed for all targets:\nFailed: ${okRef}-nomatch: no matching tool output.`)
        assert.equal(h.state().stagedOps.length, 0, "nothing staged")

        // What the host stores for the throw, its diagnostic ending in a seeded echo of another label.
        await h.complete("msg_stage", undefined, [errored("call_ed", thrown + ECHO, "extract-distill", args)])
        const stored = () => h.core.drive.snapshot().rows.find((row) => row.message.id === "msg_stage")!.message as any
        const storedBefore = JSON.stringify(stored())
        const step = await h.prepare("msg_probe")

        // Stored: status error, input and diagnostic intact, the echo kept, no label written.
        const part = stored().content.find((p: any) => p.type === "tool" && p.id === "call_ed")
        assert.equal(part.state.status, "error")
        assert.deepEqual(part.state.input, args)
        assert.equal(part.state.error.message, thrown + ECHO)
        assert.equal(JSON.stringify(stored()), storedBefore, "preparing the request stores nothing on the row")

        // Next prepared request: the error result carries the diagnostic, the echo stripped, and exactly one label.
        const label = step.labels.find((entry: any) => entry.messageID === "msg_stage") as any
        assert.deepEqual([label?.kind, label?.format, label?.callID], ["tool", "error", "call_ed"], "PREMISE: Core plans the errored row's label")
        const errPart = resultPart(step, "call_ed")
        assert.equal(errPart?.result?.type, "error", "the model receives the call as an error result")
        const message = errPart.result.value.error.message as string
        assert.equal(message, thrown + label.text, "the diagnostic, then the row's own label")
        assert.ok(!message.includes(ECHO), "the seeded echo is stripped")
        assert.equal(message.split(template.open).length - 1, 1, "exactly one label-shaped tag")

        // Control: the completed row carries its label on its output, as before.
        const okLabel = step.labels.find((entry: any) => entry.messageID === "msg_ok") as any
        const okPart = resultPart(step, "call_ok")
        assert.equal(okPart?.result?.type, "text")
        assert.ok(String(okPart.result.value).endsWith(okLabel.text), "the completed control's label is on its output")
    } finally { await h.close() }
})

test("T-7c preflight control: the same call stored as completed (the pre-C7 record) carries its label on its output", async () => {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40 })
    try {
        h.window(20000)
        await h.prepare("msg_stage")
        const text = "Extract-distill failed for all targets:\nFailed: msg0001-nomatch: no matching tool output."
        const args = { targets: [{ id: "msg0001-nomatch", distillation: "a distillation" }] }
        await h.complete("msg_stage", undefined, [tool("call_ed", text + ECHO, "extract-distill", args)])
        const step = await h.prepare("msg_probe")
        const label = step.labels.find((entry: any) => entry.messageID === "msg_stage") as any
        assert.deepEqual([label?.kind, label?.callID], ["tool", "call_ed"])
        assert.notEqual(label?.format, "error", "a completed row's label is not error-format")
        const part = resultPart(step, "call_ed")
        assert.equal(part?.result?.type, "text", "the model receives a completed result")
        assert.equal(String(part.result.value), text + label.text, "the same diagnostic, echo stripped, then the row's label")
    } finally { await h.close() }
})
