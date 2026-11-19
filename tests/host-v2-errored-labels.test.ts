// CP-ctx-087 C13: ICM's accounting reads Core's row label on a LOCAL errored terminal tool
// (CP-ocp-097 17.44, C0 e025; real Core apply executed through the A3 host at A3_HOST_PIN).
// Spec: Artifacts_Agents/relay-files/2026-11-19T07-23_review_cp-ocp-097-c0-icm-delta-errored-labels.md
// (sections 5 and 8, Appendix A). Each F-site test fails on 58bb61c5.
import assert from "node:assert/strict"
import { test } from "node:test"
import * as AI from "@opencode/ai/effect"
import { createA3Fixture, model, usage, tool } from "./host-v2-a3-phaseb-fixture"
import { A3_HOST_PIN } from "./host-v2-a3-v1"
import { ordinals, plan } from "../.c0/packages/core/src/acf/context/labels"
import { commitLabelTemplate, icmLabelTemplate, labelTemplateIncluded } from "../lib/host/v2/labels"
import { canonicalCountingView, labelSuffix, policyAnchor } from "../lib/host/v2/canonical-counting"
import { applicationCountingView } from "../lib/host/v2/application-accounting"
import { cleanSources } from "../lib/host/v2/policy-view"
import { collectMessageContents } from "../lib/token-utils"
import { tryCount } from "../lib/messages/overflow-currency"
import { defaultConfig } from "../lib/config"

const template = icmLabelTemplate(defaultConfig)
const tag = (n: number) => template.separator + template.open + template.prefix + String(n).padStart(template.minDigits, "0") + template.close
const ERR = tag(4), OK = tag(5)
/** A stored echo is the bare tag: Core's strip (present.ts stripPattern) and v1's both remove the tag only. */
const ECHO = template.open + template.prefix + "9999" + template.close
const info = (id: string) => ({ id, role: "assistant", sessionID: "ses_c13", time: { created: 1 } } as any)

const errored = (id: string, message: string, name = "edit", hosted = false) => ({ type: "tool", id, name,
    ...(hosted ? { executed: true } : {}),
    state: { status: "error", input: { path: "a.ts" }, error: { type: "tool.execution", message } },
    time: { created: 200, completed: 201 } })
const now = (h: Awaited<ReturnType<typeof createA3Fixture>>) => (h.core.drive.snapshot().clock + 1) * 100

type Variant = "labelled" | "error-unlabelled" | "completed-unlabelled"
/** Rows before a reading: one whose last local tool errored, one completed control. `templateChange`
 * moves the label template after the reading, so every pre-anchor label is new growth (the walk prices it);
 * without it the reading includes the template (the accepted residual below). */
async function growth(variant: Variant, templateChange: boolean) {
    const h = await createA3Fixture()
    try {
        h.append({ id: "msg_err", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [{ type: "text", text: "try the edit" }, errored("call_err", "edit failed: oldString not found")],
            time: { created: now(h), completed: now(h) + 1 } })
        h.append({ id: "msg_ok", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [tool("call_ok", "control output")], time: { created: now(h), completed: now(h) + 1 } })
        await h.prepare("msg_r2", 0)
        await h.complete("msg_r2", 12000)
        h.core.drive.reading({ assistantMessageID: "msg_r2" as any, tokens: usage(12000) })
        await h.prepare("msg_r2b", 0)
        if (templateChange) {
            const base = icmLabelTemplate(defaultConfig), wider = { ...base, minDigits: base.minDigits + 2 }
            const view = await h.core.domain.view(h.sid, { presented: false })
            const written = await commitLabelTemplate(h.core.domain, h.sid, view, wider, h.entry() as any)
            assert.ok(written?.ok, "template change committed")
        }
        const labels = h.core.drive.present({}, model).labels as any[]
        const errLabel = labels.find((label) => label.messageID === "msg_err")
        const okLabel = labels.find((label) => label.messageID === "msg_ok")
        assert.deepEqual([errLabel?.kind, errLabel?.format, errLabel?.callID], ["tool", "error", "call_err"], "PREMISE: C0 e025 plans the errored label")
        assert.deepEqual([okLabel?.kind, okLabel?.callID], ["tool", "call_ok"], "PREMISE: completed control label")
        let placedErr = false, placedOk = false
        const step = await h.prepare("msg_probe", 0, { mutate: (request, sources) => {
            request.messages = request.messages.map((message) => {
                let changed = false
                const content = message.content.map((part: any) => {
                    if (part.type !== "tool-result") return part
                    if (part.id === "call_err" && part.result?.type === "error") {
                        // Real Core (A3_HOST_PIN) placed it at the end of error.message, as 17.44 states.
                        placedErr = part.result.value.error.message.endsWith(errLabel.text)
                        if (variant === "error-unlabelled" && placedErr) { changed = true
                            const value = part.result.value
                            return { ...part, result: { ...part.result, value: { ...value,
                                error: { ...value.error, message: value.error.message.slice(0, -errLabel.text.length) } } } } }
                    }
                    if (part.id === "call_ok" && part.result?.type === "text") {
                        placedOk = part.result.value.endsWith(okLabel.text)
                        if (variant === "completed-unlabelled" && placedOk) { changed = true
                            return { ...part, result: { ...part.result, value: part.result.value.slice(0, -okLabel.text.length) } } }
                    }
                    return part
                })
                if (!changed) return message
                const next = new AI.Message({ ...message, content } as any)
                sources.set(next, sources.get(message))
                return next
            })
        } })
        const frame = h.services.accounting.getFrame(h.sid)!
        const facts = h.entry().accounting!
        const included = labelTemplateIncluded(h.sid, facts.labelState ?? h.entry().ownerState, facts.template?.template ?? null,
            frame.reading?.revision, facts.template)
        const counted = tryCount(frame.counter as any, errLabel.text)
        return { figure: step.projection.figure, anchorIndex: frame.view.anchorIndex, reading: frame.reading?.assistantMessageID,
            included, placedErr, placedOk, label: errLabel.text, labelTokens: counted.ok ? counted.value : NaN }
    } finally { await h.close() }
}

test("C13 T1 (F1): the growth walk prices an errored tool's label exactly as a completed tool's (real Core placement)", async () => {
    assert.match(A3_HOST_PIN, /^[0-9a-f]{10,40}$/)
    const r = { labelled: await growth("labelled", true), error: await growth("error-unlabelled", true),
        completed: await growth("completed-unlabelled", true) }
    for (const value of Object.values(r)) {
        assert.equal(value.included, false, "PREMISE: template changed after the reading")
        assert.ok(value.anchorIndex >= 0 && value.reading === "msg_r2", "PREMISE: msg_r2 is the anchored reading")
        assert.ok(value.placedErr, "PREMISE: real Core placed the errored label at the end of error.message")
        assert.ok(value.placedOk, "PREMISE: real Core placed the completed control's label")
    }
    const erroredDelta = r.labelled.figure - r.error.figure, completedDelta = r.labelled.figure - r.completed.figure
    assert.ok(completedDelta > 0, "control: a completed tool's new label is priced as growth")
    assert.equal(erroredDelta, completedDelta, "the errored label is priced like the completed one")
    assert.equal(erroredDelta, r.labelled.labelTokens, "priced at exactly the label's count")
})

test("C13 accepted residual (Director, 2458): an included pre-upgrade reading does not price errored labels before its anchor", async () => {
    // Detection is by minimum Core with no template flag (CP-ocp-097 v0.87), so a reading taken by the old
    // Core still includes the template. On the first request after the update, the walk leaves each errored
    // label before that reading's anchor unpriced: an under-count of exactly its count, cleared by the next
    // reading. Bound (production census, 2026-11-19): p99 64 / max 108 such rows per session.
    const labelled = await growth("labelled", false), unlabelled = await growth("error-unlabelled", false)
    for (const value of [labelled, unlabelled]) {
        assert.equal(value.included, true, "PREMISE: the template is unchanged since the reading")
        assert.ok(value.placedErr, "PREMISE: Core placed the label in this request")
    }
    assert.equal(labelled.figure - unlabelled.figure, 0, "the errored label before an included anchor is not priced")
    assert.ok(labelled.labelTokens > 0, "so the residual is exactly the label's count, while the old reading stands")
    // The same label IS priced once the reading no longer includes the template (positive control, T1's path):
    const changed = await growth("labelled", true), changedBare = await growth("error-unlabelled", true)
    assert.equal(changed.figure - changedBare.figure, changed.labelTokens, "a non-included reading prices the label")
})

test("C13 residual clears at a fresh reading: the label is inside the reading, never charged again", async () => {
    const h = await createA3Fixture()
    try {
        h.append({ id: "msg_err", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [errored("call_err", "edit failed")], time: { created: now(h), completed: now(h) + 1 } })
        await h.prepare("msg_r3", 0)
        await h.complete("msg_r3", 13000)
        h.core.drive.reading({ assistantMessageID: "msg_r3" as any, tokens: usage(13000) })
        const strip = (mutate: boolean) => ({ mutate: (request: any, sources: Map<any, any>) => {
            if (!mutate) return
            request.messages = request.messages.map((message: any) => {
                const content = message.content.map((part: any) => part.type === "tool-result" && part.id === "call_err" &&
                    part.result?.type === "error" && labelSuffix(part.result.value.error.message, template)
                    ? { ...part, result: { ...part.result, value: { ...part.result.value, error: { ...part.result.value.error,
                        message: part.result.value.error.message.slice(0, -labelSuffix(part.result.value.error.message, template).length) } } } }
                    : part)
                if (content.every((part: any, index: number) => part === message.content[index])) return message
                const next = new AI.Message({ ...message, content }); sources.set(next, sources.get(message)); return next
            })
        } })
        const kept = await h.prepare("msg_next", 0, strip(false))
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.reading?.assistantMessageID, "msg_r3", "PREMISE: the fresh reading anchors after the errored row")
        const bare = await h.prepare("msg_next", 1, strip(true))
        assert.equal(kept.projection.figure, bare.projection.figure, "a label inside the fresh reading is not charged again")
    } finally { await h.close() }
})

// ---- F2-F4 on the counting and application views (Appendix A.2 shapes) ----
function errorView(hostedError = false) {
    const a1: any = { role: "assistant", id: "msg_err", content: [{ type: "text", text: "try" },
        { type: "tool-call", id: "call_err", name: "edit", input: { path: "a.ts" }, ...(hostedError ? { providerExecuted: true } : {}) }] }
    const t1: any = { role: "tool", content: [{ type: "tool-result", id: "call_err", name: "edit", ...(hostedError ? { providerExecuted: true } : {}),
        result: { type: "error", value: { error: { type: "tool.execution", message: "edit failed" + ERR }, content: [] } } }] }
    const a2: any = { role: "assistant", id: "msg_ok", content: [{ type: "tool-call", id: "call_ok", name: "read", input: { path: "b.ts" } }] }
    const t2: any = { role: "tool", content: [{ type: "tool-result", id: "call_ok", name: "read", result: { type: "text", value: "out" + OK } }] }
    const sources = new Map<any, any>([[a1, { row: "msg_err" }], [t1, { row: "msg_err", item: 1 }], [a2, { row: "msg_ok" }], [t2, { row: "msg_ok", item: 0 }]])
    return canonicalCountingView({ messages: [a1, t1, a2, t2] } as any, undefined, policyAnchor, sources as any, { sessionID: "ses_c13", template })
}
const partOf = (view: { messages: any[] }, call: string) => view.messages.flatMap((m: any) => m.parts).find((p: any) => p.callID === call)

test("C13 T2 (F2): a local errored result records its label suffix; errors stay non-addressable (R-35)", () => {
    const view = errorView()
    const err = partOf(view, "call_err"), ok = partOf(view, "call_ok")
    assert.equal(err.state.status, "error")
    assert.equal(err.state.metadata?.icmFloorSuffix, ERR, "the errored result's label suffix is recorded")
    assert.equal(ok.state.metadata?.icmFloorSuffix, OK, "control: completed suffix unchanged")
    assert.equal(view.addresses.get(err.id)?.addressable, false, "an error result is never a withholding candidate")
    // Hosted control: a provider-executed error is never labelled by Core, so a label-shaped tail is not a label.
    const hosted = partOf(errorView(true), "call_err")
    assert.equal(hosted.state.metadata?.icmFloorSuffix, undefined, "hosted error records no suffix")
})

test("C13 T3 (F3): a changed errored call keeps Core's label in valuation; only the input change counts", () => {
    const view = errorView(), frame: any = { view }
    const model = (scrubbed: boolean) => [
        { info: info("msg_err"), parts: [{ id: "msg_err#1", type: "tool", callID: "call_err", tool: "edit",
            state: { status: "error", input: scrubbed ? { path: "[input removed due to failed tool call]" } : { path: "a.ts" },
                error: "edit failed", metadata: { icmErrorContent: "", icmErrorAttachments: [] } } }] },
        { info: info("msg_ok"), parts: [{ id: "msg_ok#0", type: "tool", callID: "call_ok", tool: "read",
            state: { status: "completed", input: scrubbed ? { path: "[pruned]" } : { path: "b.ts" }, output: "out", title: "", attachments: [] } }] },
    ] as any[]
    const before = applicationCountingView(frame, model(false), model(false), false)
    const after = applicationCountingView(frame, model(false), model(true), false)
    assert.ok(String(partOf(before, "call_err").state.error).endsWith(ERR), "PREMISE: the before-view carries Core's label")
    assert.ok(String(partOf(after, "call_err").state.error).endsWith(ERR), "the after-view keeps Core's label on the changed errored part")
    assert.ok(String(partOf(after, "call_ok").state.output).endsWith(OK), "control: completed label kept")
    const chars = (v: any) => v.messages.reduce((n: number, m: any) => n + collectMessageContents(m).join("").length, 0)
    const inputDelta = JSON.stringify({ path: "a.ts" }).length - JSON.stringify({ path: "[input removed due to failed tool call]" }).length
        + JSON.stringify({ path: "b.ts" }).length - JSON.stringify({ path: "[pruned]" }).length
    assert.equal(chars(before) - chars(after), inputDelta, "characters removed are the input change only, never the label")
})

test("C13 T4 (F4): echo stripping mirrors Core: local error.message stripped, hosted error and output kept", () => {
    const raw: any[] = [{ info: info("msg_echo"), parts: [
        { id: "msg_echo#0", type: "tool", callID: "call_local", tool: "shell", state: { status: "error", input: {}, error: "boom" + ECHO, metadata: {} } },
        { id: "msg_echo#1", type: "tool", callID: "call_hosted", tool: "search", metadata: { providerExecuted: true },
            state: { status: "error", input: {}, error: "hosted" + ECHO, metadata: {} } },
        { id: "msg_echo#2", type: "tool", callID: "call_done", tool: "read", state: { status: "completed", input: {}, output: "done" + ECHO, title: "", attachments: [] } },
    ] }]
    const cleaned = cleanSources(raw, true)[0].parts as any[]
    assert.equal(cleaned[0].state.error, "boom", "local errored echo stripped (policy view)")
    assert.equal(cleaned[1].state.error, "hosted" + ECHO, "hosted errored echo kept (Core never strips provider results)")
    assert.equal(cleaned[2].state.output, "done", "control: completed echo stripped as before")
    assert.equal(cleanSources(raw, false)[0].parts[0], raw[0].parts[0], "disabled cleaning leaves raw rows")
})

/** A real prune of an errored call (input scrub), staged and EXECUTED through the A3 fixture in a capacity phase.
 * The stored error may hold an echoed label, which Core e025 strips before presenting; the application valuation's
 * basis must strip it too, or the changed part's counterfactual keeps an echo Core never sends. Returns the figure of
 * the first request after the application (the same reading in both arms, so only the valuation can differ). */
async function prunedFigure(storedEcho: boolean): Promise<{ figure: number; delta: number }> {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40 })
    try {
        h.window(20000)
        h.append({ id: "msg_err", type: "assistant", agent: "build", model, finish: "tool-calls",
            // A read error: prune scrubs its input and keeps the error (an edit/write prune drops the item instead).
            content: [errored("call_err", "read failed: file not found" + (storedEcho ? ECHO : ""), "read")],
            time: { created: now(h), completed: now(h) + 1 } })
        const step = await h.prepare("msg_entry")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: capacity management entered")
        const errPart = step.request.messages.flatMap((message: any) => message.content)
            .find((part: any) => part.type === "tool-result" && part.id === "call_err")
        const presented = errPart?.result?.value?.error?.message as string
        assert.ok(presented && !presented.includes(ECHO), "PREMISE: Core strips the stored echo from the local error.message")
        const label = step.labels.find((entry: any) => entry.messageID === "msg_err") as any
        assert.equal(label?.format, "error", "PREMISE: Core labels the errored call")
        assert.ok(presented.endsWith(label.text), "PREMISE: real Core placed the label at the end of error.message")
        const ref = `${label.text.trim().slice(template.open.length, -template.close.length)}-err`
        const args = { ids: [ref] }
        await h.complete("msg_entry", undefined, [tool("call_prune_err", "staging", "prune", args)])
        await h.runtime.driver.beforeTool(h.sid)
        const { createPruneTool } = await import("../lib/tools/prune")
        const staged = String(await createPruneTool(h.toolContext).execute(args, h.invocation("msg_entry", "call_prune_err")))
        assert.match(staged, /^Queued prune/, `PREMISE: the prune of the errored call was staged (${staged.split("\n")[0]})`)
        const executed = String(await h.execute())
        assert.match(executed, /^Executed/, `PREMISE: the queue applied (${executed.split("\n")[0]})`)
        const after = await h.prepare("msg_after")
        const scrubbed = after.request.messages.flatMap((message: any) => message.content)
            .find((part: any) => part.type === "tool-call" && part.id === "call_err")
        assert.match(JSON.stringify(scrubbed?.input ?? {}), /input removed due to failed tool call/, "PREMISE: the errored call's input was scrubbed")
        // The application's own valuation (CP-ctx-058 delta) of the scrub: what Core really changed in the request.
        const applied = [...(h.entry().accounting?.commits?.values() ?? [])].filter((commit: any) => commit.delta).at(-1) as any
        return { figure: after.projection.figure, delta: applied?.delta?.total as number }
    } finally { await h.close() }
}

test("C13 T4 (F4): application valuation strips a stored echo from a local error, as Core presents it", async () => {
    const plain = await prunedFigure(false), echoed = await prunedFigure(true)
    assert.ok(Number.isFinite(plain.delta) && Number.isFinite(echoed.delta), "PREMISE: the application recorded its valuation")
    assert.equal(echoed.delta, plain.delta, "a stored echo Core strips is neither charged nor credited by the application valuation")
    assert.equal(echoed.figure, plain.figure, "and the next figure is the same")
})
/** One mixed row [local completed, local error, hosted error] before a reading, then a template change. The hosted
 * error's text ends with a label-SHAPED tail (an echo of the wider template, which Core leaves on hosted results). */
async function mixed(strip: "none" | "error-label" | "hosted-tail") {
    const h = await createA3Fixture()
    try {
        const wider = { ...icmLabelTemplate(defaultConfig), minDigits: icmLabelTemplate(defaultConfig).minDigits + 2 }
        const hostedTail = wider.separator + wider.open + wider.prefix + "9".repeat(wider.minDigits) + wider.close
        h.append({ id: "msg_mix", type: "assistant", agent: "build", model, finish: "tool-calls", content: [
            tool("call_ok", "control output"),
            errored("call_err", "edit failed: oldString not found"),
            errored("call_host", "provider search failed" + hostedTail, "web_search", true),
        ], time: { created: now(h), completed: now(h) + 1 } })
        await h.prepare("msg_r2", 0)
        await h.complete("msg_r2", 12000)
        h.core.drive.reading({ assistantMessageID: "msg_r2" as any, tokens: usage(12000) })
        await h.prepare("msg_r2b", 0)
        const view = await h.core.domain.view(h.sid, { presented: false })
        assert.ok((await commitLabelTemplate(h.core.domain, h.sid, view, wider, h.entry() as any))?.ok, "template change committed")
        const label = (h.core.drive.present({}, model).labels as any[]).find((entry) => entry.messageID === "msg_mix")
        const seen: Record<string, string> = {}
        const step = await h.prepare("msg_probe", 0, { mutate: (request, sources) => {
            request.messages = request.messages.map((message) => {
                let changed = false
                const content = message.content.map((part: any) => {
                    if (part.type !== "tool-result") return part
                    const text = part.result?.type === "error" ? part.result.value.error.message : part.result?.value
                    if (typeof text === "string") seen[part.id] = text
                    const cut = (value: string, tail: string) => { changed = true; return { ...part, result: { ...part.result,
                        value: { ...part.result.value, error: { ...part.result.value.error, message: value.slice(0, -tail.length) } } } } }
                    if (strip === "error-label" && part.id === "call_err" && text?.endsWith(label.text)) return cut(text, label.text)
                    if (strip === "hosted-tail" && part.id === "call_host" && text?.endsWith(hostedTail)) return cut(text, hostedTail)
                    return part
                })
                if (!changed) return message
                const next = new AI.Message({ ...message, content } as any)
                sources.set(next, sources.get(message))
                return next
            })
        } })
        const frame = h.services.accounting.getFrame(h.sid)!
        const counted = tryCount(frame.counter as any, label.text)
        return { figure: step.projection.figure, label, seen, hostedTail, labelTokens: counted.ok ? counted.value : NaN }
    } finally { await h.close() }
}

test("C13 mixed [completed, error, hosted]: Core labels the local error; the walk prices it and never the hosted tail", async () => {
    const all = await mixed("none"), bare = await mixed("error-label"), hostless = await mixed("hosted-tail")
    assert.deepEqual([all.label?.kind, all.label?.callID, all.label?.format], ["tool", "call_err", "error"], "PREMISE: C0 targets the error")
    assert.ok(all.seen.call_err.endsWith(all.label.text), "PREMISE: real Core placed the label on the error")
    assert.ok(!all.seen.call_ok.includes(all.label.text), "the completed tool before it carries no label")
    assert.ok(all.seen.call_host.endsWith(all.hostedTail), "PREMISE: Core leaves the hosted error's text untouched")
    assert.equal(all.figure - bare.figure, all.labelTokens, "the error's label is priced once")
    assert.equal(all.figure - hostless.figure, 0, "a provider-executed error's label-shaped tail is never priced as a label")
})

test("C13 hosted and mixed: C0 never labels a provider-executed error; [completed, error, hosted] labels the error", () => {
    const row = (content: any[]) => ({ seq: 1, message: { id: "msg_mix", type: "assistant", agent: "build", model,
        finish: "tool-calls", content, time: { created: 100, completed: 101 } } } as any)
    const completed = { type: "tool", id: "c1", name: "read", state: { status: "completed", input: {}, output: "ok", title: "", metadata: {} }, time: { created: 1, completed: 2 } }
    const failed = { type: "tool", id: "c2", name: "edit", state: { status: "error", input: {}, error: { type: "tool.execution", message: "bad" } }, time: { created: 1, completed: 2 } }
    const hostedError = { type: "tool", id: "h1", name: "search", executed: true, state: { status: "error", input: {}, error: { type: "provider", message: "no" } }, time: { created: 1, completed: 2 } }
    const t = { ...template, emit: true }
    const only = row([hostedError])
    assert.ok(!plan([only], ordinals([only]), t as any).some((label: any) => label.kind === "tool"), "a hosted error is never a tool-label target")
    const mixed = row([completed, failed, hostedError])
    const labels = plan([mixed], ordinals([mixed]), t as any) as any[]
    assert.deepEqual(labels.map((label) => [label.kind, label.callID, label.format]), [["tool", "c2", "error"]],
        "the label moves from the completed tool to the later local error (the one label-move class)")
})
