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
function errorView(hostedError = false, name = "edit") {
    const a1: any = { role: "assistant", id: "msg_err", content: [{ type: "text", text: "try" },
        { type: "tool-call", id: "call_err", name, input: { path: "a.ts" }, ...(hostedError ? { providerExecuted: true } : {}) }] }
    const t1: any = { role: "tool", content: [{ type: "tool-result", id: "call_err", name, ...(hostedError ? { providerExecuted: true } : {}),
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
    // A read error: its prune scrubs the input and keeps the error (an edit/write prune drops the item; review #1 below).
    const view = errorView(false, "read"), frame: any = { view }
    const model = (scrubbed: boolean) => [
        { info: info("msg_err"), parts: [{ id: "msg_err#1", type: "tool", callID: "call_err", tool: "read",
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

test("C13 T4 (F4): echo stripping mirrors Core: local error.message stripped, hosted error kept, local output stripped", () => {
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

// ---- Code review 2026-11-19T08-23 (#1 a dropped carrier's label moves; #2 non-string diagnostics; #3 hosted output; #4 transition) ----
const viewChars = (v: any) => v.messages.reduce((n: number, m: any) => n + collectMessageContents(m).join("").length, 0)
const occurrences = (v: any, needle: string) => v.messages.flatMap((m: any) => collectMessageContents(m)).join("").split(needle).length - 1
const coreRow = (content: any[], text?: string) => ({ seq: 1, message: { id: "msg_mix", type: "assistant", agent: "build", model,
    finish: "tool-calls", content: [...(text ? [{ type: "text", text }] : []), ...content], time: { created: 100, completed: 101 } } } as any)
const coreRead = { type: "tool", id: "call_ok", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "out" }] }, time: { created: 1, completed: 2 } }
const coreEdit = { type: "tool", id: "call_err", name: "edit", state: { status: "error", input: {}, error: { type: "tool.execution", message: "edit failed" } }, time: { created: 1, completed: 2 } }
const coreSearch = { type: "tool", id: "call_host", name: "web_search", executed: true, state: { status: "error", input: {}, error: { type: "provider", message: "search failed" } }, time: { created: 1, completed: 2 } }
const carriers = (content: any[], text?: string) => {
    const row = coreRow(content, text)
    return (plan([row], ordinals([row]), { ...template, emit: true } as any) as any[]).map((label) => label.kind === "tool" ? label.callID : label.kind)
}
/** One canonical row [local completed read, local errored edit, hosted errored search], one result per tool message
 * (items 0-2). Core labels the edit: the last local terminal tool before a hosted final tool. */
function mixedView() {
    const a: any = { role: "assistant", id: "msg_mix", content: [
        { type: "tool-call", id: "call_ok", name: "read", input: { path: "b.ts" } },
        { type: "tool-call", id: "call_err", name: "edit", input: { path: "a.ts" } },
        { type: "tool-call", id: "call_host", name: "web_search", input: { q: "x" }, providerExecuted: true }] }
    const ok: any = { role: "tool", content: [{ type: "tool-result", id: "call_ok", name: "read", result: { type: "text", value: "out" } }] }
    const err: any = { role: "tool", content: [{ type: "tool-result", id: "call_err", name: "edit",
        result: { type: "error", value: { error: { type: "tool.execution", message: "edit failed" + ERR }, content: [] } } }] }
    const host: any = { role: "tool", content: [{ type: "tool-result", id: "call_host", name: "web_search", providerExecuted: true,
        result: { type: "error", value: { error: { type: "provider", message: "search failed" }, content: [] } } }] }
    const sources = new Map<any, any>([[a, { row: "msg_mix" }], [ok, { row: "msg_mix", item: 0 }], [err, { row: "msg_mix", item: 1 }], [host, { row: "msg_mix", item: 2 }]])
    return canonicalCountingView({ messages: [a, ok, err, host] } as any, undefined, policyAnchor, sources as any, { sessionID: "ses_c13", template })
}
const mixedRow = (keep: readonly string[]) => [{ info: info("msg_mix"), parts: [
    { id: "msg_mix#0", type: "tool", callID: "call_ok", tool: "read", state: { status: "completed", input: { path: "b.ts" }, output: "out", title: "", attachments: [] } },
    { id: "msg_mix#1", type: "tool", callID: "call_err", tool: "edit", state: { status: "error", input: { path: "a.ts" }, error: "edit failed",
        metadata: { icmErrorContent: "", icmErrorAttachments: [] } } },
    { id: "msg_mix#2", type: "tool", callID: "call_host", tool: "web_search", metadata: { providerExecuted: true },
        state: { status: "error", input: { q: "x" }, error: "search failed", metadata: { icmErrorContent: "", icmErrorAttachments: [] } } },
].filter((part) => keep.includes(part.callID)) }] as any[]

test("C13 review 1: a dropped label carrier's label moves to the row's successor (Core's rule) and is never credited", () => {
    // Independent render: Core's own planner on the row before and after the drop.
    assert.deepEqual(carriers([coreRead, coreEdit, coreSearch]), ["call_err"], "PREMISE: Core labels the edit before the drop")
    assert.deepEqual(carriers([coreRead, coreSearch]), ["call_ok"], "PREMISE: Core moves the label to the read after the drop")
    const frame: any = { view: mixedView() }, all = ["call_ok", "call_err", "call_host"]
    const before = applicationCountingView(frame, mixedRow(all), mixedRow(all), false)
    assert.ok(String(partOf(before, "call_err").state.error).endsWith(ERR), "PREMISE: the frame carries the label on the edit")
    const edit = viewChars({ messages: [{ info: info("msg_mix"), parts: [partOf(before, "call_err")] }] })
    for (const force of [false, true]) {
        const after = applicationCountingView(frame, mixedRow(all), mixedRow(["call_ok", "call_host"]), force)
        assert.ok(String(partOf(after, "call_ok").state.output).endsWith(ERR), `the read carries the moved label (force=${force})`)
        assert.equal(partOf(after, "call_ok").state.metadata?.icmFloorSuffix, ERR, "the receiver records the moved label as its suffix")
        assert.equal(occurrences(after, ERR), 1, "placed exactly once")
        assert.ok(!String(partOf(after, "call_host").state.error).includes(ERR), "never on the hosted error")
        assert.equal(viewChars(before) - viewChars(after), edit - ERR.length, "the edit's own content is removed; its label is not")
    }
    // Confusable control: omitting the whole row really removes its label.
    const omitted = applicationCountingView(frame, mixedRow(all), [], false)
    assert.equal(occurrences(omitted, ERR), 0, "control: a removed row takes its label with it")
})

test("C13 review 1: a row left with no tool keeps its label as trailing text (Core's no-tool rule)", () => {
    assert.deepEqual(carriers([coreEdit], "try"), ["call_err"], "PREMISE: Core labels the errored edit")
    assert.deepEqual(carriers([], "try"), ["trailing"], "PREMISE: with no tool left, Core labels the row's text")
    const frame: any = { view: errorView() }
    const ok = { info: info("msg_ok"), parts: [{ id: "msg_ok#0", type: "tool", callID: "call_ok", tool: "read",
        state: { status: "completed", input: { path: "b.ts" }, output: "out", title: "", attachments: [] } }] }
    const err = { info: info("msg_err"), parts: [{ id: "msg_err#1", type: "tool", callID: "call_err", tool: "edit",
        state: { status: "error", input: { path: "a.ts" }, error: "edit failed", metadata: { icmErrorContent: "", icmErrorAttachments: [] } } }] }
    const after = applicationCountingView(frame, [err, ok] as any, [{ ...err, parts: [] }, ok] as any, false)
    const row = after.messages.find((message: any) => message.info.id === "msg_err")!
    assert.ok(!row.parts.some((part: any) => part.type === "tool"), "PREMISE: the edit was dropped")
    assert.ok(String((row.parts.findLast((part: any) => part.type === "text") as any)?.text).endsWith(ERR), "the label stays on the row as trailing text")
    assert.equal(occurrences(after, ERR), 1, "placed exactly once")
})

/** A real prune of a failed EDIT (dropItem) through the A3 fixture: in the moving arm Core's label sits on the edit and
 * moves to the read; in the fixed arm it sits on the read throughout. The same content is removed in both. */
async function droppedEdit(order: "moving" | "fixed") {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40 })
    try {
        h.window(20000)
        const read = tool("call_ok", "control output"), edit = errored("call_err", "edit failed: oldString not found"),
            search = errored("call_host", "provider search failed", "web_search", true)
        h.append({ id: "msg_mix", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: order === "moving" ? [read, edit, search] : [edit, read, search], time: { created: now(h), completed: now(h) + 1 } })
        const step = await h.prepare("msg_entry")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: capacity management entered")
        const label = step.labels.find((entry: any) => entry.messageID === "msg_mix") as any
        assert.equal(label?.callID, order === "moving" ? "call_err" : "call_ok", "PREMISE: Core's carrier before the drop")
        const ref = `${label.text.trim().slice(template.open.length, -template.close.length)}-err`
        const args = { ids: [ref] }
        await h.complete("msg_entry", undefined, [tool("call_prune_err", "staging", "prune", args)])
        await h.runtime.driver.beforeTool(h.sid)
        const { createPruneTool } = await import("../lib/tools/prune")
        const staged = String(await createPruneTool(h.toolContext).execute(args, h.invocation("msg_entry", "call_prune_err")))
        assert.match(staged, /^Queued prune/, `PREMISE: the prune of the failed edit was staged (${staged.split("\n")[0]})`)
        const executed = String(await h.execute())
        assert.match(executed, /^Executed/, `PREMISE: the queue applied (${executed.split("\n")[0]})`)
        const after = await h.prepare("msg_after")
        const parts = after.request.messages.flatMap((message: any) => message.content)
        assert.ok(!parts.some((part: any) => part.id === "call_err"), "PREMISE: the failed edit was dropped from the request")
        const read2 = parts.find((part: any) => part.type === "tool-result" && part.id === "call_ok")
        assert.ok(String(read2?.result?.value).endsWith(label.text), "PREMISE: real Core places the row label on the read after the drop")
        const applied = [...(h.entry().accounting?.commits?.values() ?? [])].filter((commit: any) => commit.delta).at(-1) as any
        return { delta: applied?.delta?.total as number }
    } finally { await h.close() }
}

test("C13 review 1 (explicit execute): dropping a failed edit that carried the row label is valued like one that did not", async () => {
    // Tier zero values its queue through the same applicationCountingView (accounting.ts value(), floor = true).
    const moving = await droppedEdit("moving"), fixed = await droppedEdit("fixed")
    assert.ok(Number.isFinite(moving.delta) && Number.isFinite(fixed.delta), "PREMISE: both applications recorded a valuation")
    assert.equal(moving.delta, fixed.delta, "the moved label is not credited as removed")
})

/** The mixed row with the read's result in a chosen lowered shape, and Core's own rendering of the row after the edit is
 * dropped: Core appends the moved label inline to a text result and as a NEW text item to a content result (identity.ts). */
function shapedView(readResult: any, withEdit: boolean) {
    const a: any = { role: "assistant", id: "msg_mix", content: [
        { type: "tool-call", id: "call_ok", name: "read", input: { path: "b.ts" } },
        ...(withEdit ? [{ type: "tool-call", id: "call_err", name: "edit", input: { path: "a.ts" } }] : []),
        { type: "tool-call", id: "call_host", name: "web_search", input: { q: "x" }, providerExecuted: true }] }
    const ok: any = { role: "tool", content: [{ type: "tool-result", id: "call_ok", name: "read", result: readResult }] }
    const err: any = { role: "tool", content: [{ type: "tool-result", id: "call_err", name: "edit",
        result: { type: "error", value: { error: { type: "tool.execution", message: "edit failed" + ERR }, content: [] } } }] }
    const host: any = { role: "tool", content: [{ type: "tool-result", id: "call_host", name: "web_search", providerExecuted: true,
        result: { type: "error", value: { error: { type: "provider", message: "search failed" }, content: [] } } }] }
    const messages = withEdit ? [a, ok, err, host] : [a, ok, host]
    const sources = new Map<any, any>(withEdit
        ? [[a, { row: "msg_mix" }], [ok, { row: "msg_mix", item: 0 }], [err, { row: "msg_mix", item: 1 }], [host, { row: "msg_mix", item: 2 }]]
        : [[a, { row: "msg_mix" }], [ok, { row: "msg_mix", item: 0 }], [host, { row: "msg_mix", item: 1 }]])
    return canonicalCountingView({ messages } as any, undefined, policyAnchor, sources as any, { sessionID: "ses_c13", template })
}

test("C13 recheck: a moved label joins a content result as Core's new text item does; inline on a text result", () => {
    const all = ["call_ok", "call_err", "call_host"], kept = ["call_ok", "call_host"]
    const text = (value: string) => ({ type: "text", value })
    const content = (...items: string[]) => ({ type: "content", value: items.map((item) => ({ type: "text", text: item })) })
    const cases = [
        { name: "two text items", before: content("a", "b"), core: content("a", "b", ERR), expected: "a\n\nb\n\n" + ERR },
        { name: "single text (control)", before: text("out"), core: text("out" + ERR), expected: "out" + ERR },
    ]
    for (const item of cases) {
        const counterfactual = applicationCountingView({ view: shapedView(item.before, true) } as any, mixedRow(all), mixedRow(kept), false)
        const core = shapedView(item.core, false)
        assert.equal(partOf(core, "call_ok").state.output, item.expected, `PREMISE (${item.name}): Core's rendering as the canonical mapper reads it`)
        assert.equal(partOf(counterfactual, "call_ok").state.output, item.expected, `the counterfactual places the label as Core does (${item.name})`)
        assert.equal(viewChars(counterfactual), viewChars(core), `same count as Core's rendering after the drop (${item.name})`)
    }
    // A receiver whose output the same application replaced: Core presents the replacement as one text item (present.ts),
    // so with no files the label is inline, with files it is a new item after it.
    for (const files of [false, true]) {
        const before = mixedRow(all), after = mixedRow(kept)
        const read = after[0].parts.find((part: any) => part.callID === "call_ok")
        read.state = { ...read.state, output: "distilled", attachments: files ? [{ type: "file", mime: "text/plain", filename: "f.txt", url: "file:///f.txt" }] : [] }
        const view = applicationCountingView({ view: shapedView(content("a", "b"), true) } as any, before, after, false)
        assert.equal(partOf(view, "call_ok").state.output, "distilled" + (files ? "\n\n" : "") + ERR, `a replaced receiver's join follows its files (${files})`)
    }
})

/** C13 recheck MUST: tier zero applies the queued prune of a failed edit AND withholds the grep in one batch. In the moving
 * arm the edit carries the row label, which Core moves to the grep and then appends to the grep's withholding notice; in the
 * fixed arm the grep carries it throughout. The requests after the batch are identical, so both offers must be too. */
async function queueAndWithhold(order: "moving" | "fixed") {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40,
        change: (config) => { config.contextAwareness.overflowProtection.excludedTools = ["read"] } })
    try {
        h.window(20000)
        const body = Array.from({ length: 62 }, (_, i) => `src/a${String(i).padStart(2, "0")}.ts:${i + 1}: matched line for the C13 tier-zero witness`).join("\n")
        const grep = tool("call_ok", body, "grep"), edit = errored("call_err", "edit failed: oldString not found"),
            search = errored("call_host", "provider search failed", "web_search", true)
        h.append({ id: "msg_mix", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: order === "moving" ? [grep, edit, search] : [edit, grep, search], time: { created: now(h), completed: now(h) + 1 } })
        const step = await h.prepare("msg_entry")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: capacity management entered")
        const label = step.labels.find((entry: any) => entry.messageID === "msg_mix") as any
        assert.equal(label?.callID, order === "moving" ? "call_err" : "call_ok", "PREMISE: Core's carrier before the drop")
        const args = { ids: [`${label.text.trim().slice(template.open.length, -template.close.length)}-err`] }
        await h.complete("msg_entry", undefined, [tool("call_prune_err", "staging", "prune", args)])
        await h.runtime.driver.beforeTool(h.sid)
        const { createPruneTool } = await import("../lib/tools/prune")
        const staged = String(await createPruneTool(h.toolContext).execute(args, h.invocation("msg_entry", "call_prune_err")))
        assert.match(staged, /^Queued prune/, `PREMISE: the prune of the failed edit was staged (${staged.split("\n")[0]})`)
        h.window(12000)
        const first = await h.prepare("msg_floor")
        assert.equal(first.projection.overTrigger, true, "PREMISE: over the trigger with the queue staged")
        const commits = h.core.drive.snapshot().commits.length
        const known = new Set(h.core.drive.snapshot().entries.map((entry: any) => entry.record.id))
        const outcome = await h.floor(first)
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
        const added = h.core.drive.snapshot().commits.slice(commits) as any[]
        const records = h.core.drive.snapshot().entries.filter((entry: any) => !known.has(entry.record.id)).map((entry: any) => entry.record)
        const withheld = records.filter((record: any) => record.meta?.kind === "withholding")
        const again = await h.prepare("msg_floor")
        const results = again.request.messages.flatMap((message: any) => message.content).filter((part: any) => part.type === "tool-result")
        const grepResult = results.find((part: any) => part.id === "call_ok")
        return { added, records, withheld, grepResult, edit: results.some((part: any) => part.id === "call_err"), grepBytes: Buffer.byteLength(body),
            label: label.text as string, receipts: h.services.floorFacts(h.sid)?.acceptedReceipts ?? [] }
    } finally { await h.close() }
}

test("C13 recheck (tier zero): queue + withholding of the moved label's receiver price the label as the receiver's suffix", async (t) => {
    const moving = await queueAndWithhold("moving"), fixed = await queueAndWithhold("fixed")
    const show = (arm: typeof moving) => ({ records: arm.records.map((r: any) => ({ kind: r.kind, meta: r.meta })),
        deltas: arm.added.map((c: any) => [c.delta?.total, ...(c.delta?.currencies ?? []).map((x: any) => `${x.counter}:${x.total}`)]),
        grep: (() => { const v = String(arm.grepResult?.result?.value ?? ""); return { type: arm.grepResult?.result?.type, length: v.length, labelAt: v.lastIndexOf(arm.label), head: v.slice(0, 60) } })() })
    t.diagnostic(JSON.stringify({ moving: show(moving), fixed: show(fixed) }))
    for (const arm of [moving, fixed]) {
        assert.equal(arm.receipts[0]?.tier0Applied, true, "PREMISE: tier zero applied the staged queue")
        assert.equal(arm.withheld.length, 1, "PREMISE: exactly one withholding")
        assert.equal(arm.edit, false, "PREMISE: the failed edit was dropped")
        const value = String(arm.grepResult?.result?.value ?? "")
        assert.equal(arm.grepResult?.result?.type, "text", "PREMISE: the withheld grep is one text result")
        assert.ok(value.startsWith("[ICM withheld this tool output"), `PREMISE: the grep is withheld in the next request (${value.slice(0, 60)})`)
        assert.ok(value.endsWith(arm.label), "PREMISE: Core keeps the row label at the end of the withholding notice")
    }
    assert.equal(moving.withheld[0].meta.withheldTokens, fixed.withheld[0].meta.withheldTokens, "the withheld body excludes the moved label")
    assert.equal(moving.withheld[0].meta.counter, "bytelen", "PREMISE: the withheld size is in the byte currency")
    assert.equal(moving.withheld[0].meta.withheldTokens, moving.grepBytes, "the recorded body is exactly the grep's own body, without the label")
    const total = (arm: typeof moving) => arm.added.map((commit: any) => commit.delta?.total ?? 0).reduce((a: number, b: number) => a + b, 0)
    assert.equal(total(moving), total(fixed), "the offered relief does not credit the moved label")
})

test("C13 review 2: a non-string error diagnostic is counted, never read as a label carrier", () => {
    const a: any = { role: "assistant", id: "msg_num", content: [{ type: "tool-call", id: "call_num", name: "edit", input: {} },
        { type: "tool-call", id: "call_str", name: "edit", input: {} }] }
    const n: any = { role: "tool", content: [{ type: "tool-result", id: "call_num", name: "edit", result: { type: "error", value: { error: { message: 42 }, content: [] } } }] }
    const s: any = { role: "tool", content: [{ type: "tool-result", id: "call_str", name: "edit",
        result: { type: "error", value: { error: { type: "tool.execution", message: "bad" + ERR }, content: [] } } }] }
    // The generic result is hook-style: it has no source identity.
    const sources = new Map<any, any>([[a, { row: "msg_num" }], [s, { row: "msg_num", item: 1 }]])
    const view = canonicalCountingView({ messages: [a, n, s] } as any, undefined, policyAnchor, sources as any, { sessionID: "ses_c13", template })
    assert.equal(partOf(view, "call_num").state.metadata?.icmFloorSuffix, undefined, "no suffix on the generic error")
    assert.equal(partOf(view, "call_str").state.metadata?.icmFloorSuffix, ERR, "control: the string error carries its suffix")
    const total = (() => { try { return labelSuffix(42, template) } catch { return "threw" } })()
    assert.equal(total, "", "the suffix reader is total over unknown input")
})

/** Two errored rows before a reading, then a template change (T1's path, so their labels are growth); in the probe
 * request one result is replaced by a hook-style error with a numeric diagnostic and no source identity. */
async function numericDiagnostic(stripCarrier: boolean) {
    const h = await createA3Fixture()
    try {
        h.append({ id: "msg_err", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [errored("call_err", "edit failed: oldString not found")], time: { created: now(h), completed: now(h) + 1 } })
        h.append({ id: "msg_num", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [errored("call_num", "other edit failed")], time: { created: now(h), completed: now(h) + 1 } })
        await h.prepare("msg_r2", 0)
        await h.complete("msg_r2", 12000)
        h.core.drive.reading({ assistantMessageID: "msg_r2" as any, tokens: usage(12000) })
        await h.prepare("msg_r2b", 0)
        const wider = { ...icmLabelTemplate(defaultConfig), minDigits: icmLabelTemplate(defaultConfig).minDigits + 2 }
        assert.ok((await commitLabelTemplate(h.core.domain, h.sid, await h.core.domain.view(h.sid, { presented: false }), wider, h.entry() as any))?.ok, "template change committed")
        const label = (h.core.drive.present({}, model).labels as any[]).find((entry) => entry.messageID === "msg_err")
        let replaced = false, stripped = false
        const step = await h.prepare("msg_probe", 0, { mutate: (request, sources) => {
            request.messages = request.messages.map((message) => {
                let generic = false, changed = false
                const content = message.content.map((part: any) => {
                    if (part.type !== "tool-result") return part
                    if (part.id === "call_num") { generic = replaced = true
                        return { ...part, result: { type: "error", value: { error: { message: 42 }, content: [] } } } }
                    if (stripCarrier && part.id === "call_err" && part.result?.type === "error" && part.result.value.error.message.endsWith(label.text)) {
                        changed = stripped = true
                        return { ...part, result: { ...part.result, value: { ...part.result.value, error: { ...part.result.value.error,
                            message: part.result.value.error.message.slice(0, -label.text.length) } } } }
                    }
                    return part
                })
                if (!generic && !changed) return message
                const next = new AI.Message({ ...message, content } as any)
                if (!generic) sources.set(next, sources.get(message))
                return next
            })
        } })
        const counted = tryCount(h.services.accounting.getFrame(h.sid)!.counter as any, label.text)
        return { figure: step.projection?.figure, replaced, stripped, labelTokens: counted.ok ? counted.value : NaN }
    } finally { await h.close() }
}

test("C13 review 2 (A3): a numeric diagnostic keeps projection working; the real carrier is still priced", async () => {
    const all = await numericDiagnostic(false), bare = await numericDiagnostic(true)
    assert.ok(all.replaced && bare.replaced && bare.stripped, "PREMISE: the generic result was injected (and the carrier label cut in the control)")
    assert.ok(Number.isFinite(all.figure) && Number.isFinite(bare.figure), "projection stays finite")
    assert.equal(all.figure - bare.figure, all.labelTokens, "the string carrier's label is priced once")
})

test("C13 review 3: raw application valuation keeps a provider-executed result's text; a local echo is stripped", async () => {
    const { setup } = await import("./instruments/icm3-accounting-fixture")
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const { renderApplicationViews } = await import("../lib/host/v2/application-accounting")
    const { activeOrdinaryCounter } = await import("../lib/state/ordinary-accounting")
    const { SESSION } = await import("../.c0/packages/core/test/acf/context/suite")
    const silent: any = { debug() {}, info() {}, warn() {}, error() {} }
    const hosted = { type: "tool", id: "call_host", name: "web_search", executed: true,
        state: { status: "completed", input: {}, content: [{ type: "text", text: "hosted " + ECHO + " tail" }] }, time: { created: 100, completed: 101 } }
    const t = await setup({}, "local " + ECHO + " tail", { path: "a" }, [hosted])
    const read = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, silent)
    const ordinary = activeOrdinaryCounter(t.slot.policy!)
    const input: any = { basis: { ...read.basis, view: { ...read.basis.view, template } },
        finished: { graph: read.basis.policyGraph.graph, regions: read.basis.policyGraph.regions, state: t.slot.ownerState },
        counter: { kind: ordinary.profileId, count: (text: string) => ordinary.count(text), countBatch: (texts: string[]) => ordinary.countBatch(texts) },
        effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
            perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() }, beforeInputs: [], afterInputs: [] }
    const before = renderApplicationViews(input, t.slot.policy!, t.config, silent).before
    const parts = before.flatMap((message) => message.parts) as any[]
    const local = parts.find((part) => part.callID === "call_body"), remote = parts.find((part) => part.callID === "call_host")
    assert.equal(remote?.metadata?.providerExecuted, true, "PREMISE: the hosted part is mapped as provider-executed")
    assert.ok(String(remote?.state?.output).includes(ECHO), "a provider-executed result keeps its text (Core never strips it)")
    assert.ok(local && !String(local.state.output).includes(ECHO), "control: a local result's echo is stripped")
})

/** The accepted residual through the real path: the reading's request as the OLD Core rendered it (no label on the
 * errored result) or as the new one does; the reading reports ICM's own full-view count of that actual request. */
async function transition(oldBase: boolean) {
    const h = await createA3Fixture()
    try {
        h.append({ id: "msg_err", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [errored("call_err", "edit failed: oldString not found")], time: { created: now(h), completed: now(h) + 1 } })
        let stripped = false
        const r2 = await h.prepare("msg_r2", 0, { mutate: (request, sources) => {
            if (!oldBase) return
            request.messages = request.messages.map((message) => {
                const content = message.content.map((part: any) => {
                    if (part.type !== "tool-result" || part.id !== "call_err" || part.result?.type !== "error") return part
                    const suffix = labelSuffix(part.result.value.error.message, template)
                    if (!suffix) return part
                    stripped = true
                    return { ...part, result: { ...part.result, value: { ...part.result.value, error: { ...part.result.value.error,
                        message: part.result.value.error.message.slice(0, -suffix.length) } } } }
                })
                if (content.every((part: any, index: number) => part === message.content[index])) return message
                const next = new AI.Message({ ...message, content } as any); sources.set(next, sources.get(message)); return next
            })
        } })
        const count = Math.round(r2.projection.figure)
        await h.complete("msg_r2", count)
        h.core.drive.reading({ assistantMessageID: "msg_r2" as any, tokens: usage(count) })
        const next = await h.prepare("msg_next", 0)
        const frame = h.services.accounting.getFrame(h.sid)!
        const label = next.labels.find((entry: any) => entry.messageID === "msg_err") as any
        const placed = next.request.messages.flatMap((message: any) => message.content).some((part: any) => part.type === "tool-result" &&
            part.id === "call_err" && String(part.result?.value?.error?.message).endsWith(label?.text))
        const counted = tryCount(frame.counter as any, label?.text ?? "")
        return { count, figure: next.projection.figure, reading: frame.reading?.assistantMessageID, anchorIndex: frame.view.anchorIndex,
            stripped, placed, labelTokens: counted.ok ? counted.value : NaN }
    } finally { await h.close() }
}

test("C13 accepted residual, transition: an old base under-counts by exactly the label; a fresh base does not", async () => {
    const old = await transition(true), fresh = await transition(false)
    for (const arm of [old, fresh]) {
        assert.equal(arm.reading, "msg_r2", "PREMISE: msg_r2's reading anchors the next request")
        assert.ok(arm.anchorIndex >= 0, "PREMISE: anchored")
        assert.ok(arm.placed, "PREMISE: the new Core labels the errored result in the next request")
    }
    assert.ok(old.stripped, "PREMISE: the old-base reading's request had no label on the errored result")
    assert.equal(fresh.count - old.count, fresh.labelTokens, "PREMISE: the two readings' requests differ by exactly the label")
    assert.equal(fresh.figure - old.figure, fresh.labelTokens, "the old base's deficit is exactly the label (the accepted residual)")
})
