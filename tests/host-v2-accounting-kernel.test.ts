import assert from "node:assert/strict"
import { test } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { createIcmV2Accounting, readAccountingReading } from "../lib/host/v2/accounting"
import { canonicalCountingView, policyAnchor, transportAnchor } from "../lib/host/v2/canonical-counting"
import type { Sources } from "../lib/host/v2/canonical-counting"
import type { PreRenderFacts, Reading } from "../lib/host/v2/owner-contract"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import type { RecordApplicationValuation } from "../lib/host/v2/records/tool-bridge"
import { decodeAccountingDelta, creditAfterReading } from "../lib/host/v2/accounting-facts"
import { icmLabelTemplate } from "../lib/host/v2/labels"
import type { ApplicationCountingObservation } from "../lib/host/v2/accounting-contract"
import { shellResultSpan } from "../lib/host/v2/shell-rows"
import { extractToolContent } from "../lib/token-utils"
import { dropsReasoning } from "../lib/host/v2/replay"

const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
const id = (name: string) => `msg_${name}` as Reading["assistantMessageID"]
const usage = (input = 9999, reasoning = 0) => ({ input, output: 1, reasoning, cache: { read: 0, write: 0 } })
const canonical = (role: string, name: string | undefined, content: any[]): Message => ({ role, id: name, content } as Message)
const request = (messages: Message[], header = "header"): LLMRequest => ({ messages,
    system: [{ type: "text", text: header }], tools: [] } as unknown as LLMRequest)
const native = (seq: number, name: string, content: unknown[] = [], extra: object = {}) => ({ seq,
    message: decodeRow({ id: id(name), type: "assistant", agent: "build", model: { providerID: "test", id: "model" },
        content, time: { created: seq * 100, completed: seq * 100 + 1 }, ...extra }) })
async function setup(extra: object = {}, body = "body") {
    const raw = [native(1, "body", [{ type: "tool", id: "call_body", name: "read",
        state: { status: "completed", input: { path: "a" }, content: [{ type: "text", text: body }] },
        time: { created: 100, completed: 101 } }]),
        native(2, "reading", [{ type: "text", text: "answer" }], { tokens: usage(), ...extra })]
    const fake = createFake(raw, { sessionID: SESSION })
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await fake.drive.enroll(facts())
    const revision = (await fake.domain.view(SESSION, { presented: false })).revision
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const config = structuredClone(defaultConfig); config.compactionAuto = false
    const accounting = createIcmV2Accounting({ context: fake.domain, getSlot: () => slot, config, logger })
    const reading: Reading = { assistantMessageID: id("reading"), seq: 2, revision, tokens: usage() }
    const f: PreRenderFacts = { ...facts(revision), reading, capacity: { ...facts().capacity, auto: false } }
    await accounting.preRender(f)
    const a = canonical("assistant", id("body"), [{ type: "tool-call", id: "call_body", name: "read", input: { path: "a" } }])
    const b = canonical("tool", undefined, [{ type: "tool-result", id: "call_body", name: "read", result: { type: "text", value: body } }])
    const r = canonical("assistant", id("reading"), [{ type: "text", text: "answer" }])
    const sources: Sources = new Map([[a, { row: id("body"), item: 0 }], [b, { row: id("body"), item: 0 }], [r, { row: id("reading") }]])
    const project = (messages: Message[], source: Sources = sources, overrides: object = {}) => accounting.project({ ...f,
        assistantMessageID: id("next"), attempt: 0, request: request(messages), sources: source, ...overrides })
    return { accounting, fake, slot, config, f, reading, a, b, r, sources, project }
}

test("T-ACC kernel: D includes all headers; only the actual suffix grows, with v1 framing", async () => {
    const t = await setup()
    const before = canonical("user", "co-tenant-before", [{ type: "text", text: "before".repeat(200) }])
    const after = canonical("user", "co-tenant-after", [{ type: "text", text: "growth" }])
    const { figure } = await t.project([before, t.a, t.b, t.r, after])
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(figure, 10000 + frame.counter.countBatch(["growth"]) + 4)
    assert.equal(frame.view.anchorIndex, 2)
    assert.equal(frame.canWithhold(`${id("body")}#0`), true)
    const largeHeader = await t.project([before, t.a, t.b, t.r, after], t.sources, { request: request([before, t.a, t.b, t.r, after], "changed system".repeat(10000)) })
    assert.equal(largeHeader.figure, figure)
    assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, 10000)
    assert.equal(t.slot.policy!.nextRequestEstimate!.count, figure)
})

test("T-ACC kernel: actual paired tool input/result costs one tool and one message, no future stand-ins", async () => {
    const t = await setup()
    const call = canonical("assistant", "new-row", [{ type: "tool-call", id: "call_new", name: "read", input: { path: "b" } }])
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call_new", name: "read", result: { type: "text", value: "output" } }])
    const sources = new Map(t.sources); sources.set(call, { row: "new-row" as any, item: 0 }); sources.set(result, { row: "new-row" as any, item: 0 })
    const value = await t.project([t.a, t.b, t.r, call, result], sources)
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal(value.figure, 10000 + frame.counter.countBatch(['{"path":"b"}', "output"]) + 4 + 65)
    assert.equal(frame.projection!.components.futureIcmInjection, 0)
    assert.equal(frame.projection!.components.messageIdTags, 0)
    assert.equal(frame.projection!.triggerThreshold, frame.projection!.effectiveBoundary - t.config.contextAwareness.overflowProtection.safetyMargin)
})

test("T-ACC kernel: missing source anchor full-projects; unbound reading earns no credit", async () => {
    const t = await setup()
    const ordinary = await t.project([t.a, t.b, t.r])
    const missing = await t.project([t.a, t.b, t.r], new Map())
    assert.ok(missing.figure > ordinary.figure)
    assert.equal(t.accounting.getFrame(SESSION)!.view.anchorIndex, -1)
    await t.accounting.preRender({ ...t.f, reading: { ...t.reading, revision: undefined } })
    const inherited = await t.project([t.a, t.b, t.r], t.sources, { reading: { ...t.reading, revision: undefined } })
    assert.equal(inherited.figure, ordinary.figure)
    assert.ok(t.accounting.getFrame(SESSION)!.view.anchorIndex >= 0)
})

test("T-ACC no-base: before first reading AND after native compaction, not an empty estimate", async () => {
    const t = await setup()
    for (const reading of [undefined, { ...t.reading, tokens: { ...usage(0), output: 0 } }]) {
        await t.accounting.preRender({ ...t.f, reading })
        const result = await t.project([t.a, t.b, t.r], t.sources, { reading })
        assert.deepEqual(result, { figure: 0, overTrigger: false })
        assert.equal(t.slot.policy!.contextAwareness.lastTokenCount, null)
        assert.equal(t.slot.policy!.nextRequestEstimate, null)
        assert.equal(await t.accounting.policyFigure(SESSION, request([t.a, t.b, t.r])), null)
    }
    t.fake.drive.append({ seq: 3, message: decodeRow({ id: id("checkpoint"), type: "compaction", status: "completed",
        reason: "manual", summary: "native checkpoint", time: { created: 300 } }) })
    const population = await t.fake.domain.view(SESSION, { presented: true, boundary: t.f.model })
    assert.equal(population.population!.boundary, 3)
    await t.accounting.preRender({ ...t.f, reading: undefined })
    const checkpoint = canonical("user", id("checkpoint"), [{ type: "text", text: "native checkpoint" }])
    assert.deepEqual(await t.project([checkpoint], new Map([[checkpoint, { row: id("checkpoint") }]]), { reading: undefined }), { figure: 0, overTrigger: false })
    assert.equal(t.slot.policy!.nextRequestEstimate, null)
})

test("T-ACC source binding: timestamps come from raw row, not seq; reasoning drops row-wide", async () => {
    const t = await setup()
    const selected = await readAccountingReading(t.fake.domain, SESSION, t.reading)
    assert.equal(selected!.info.time!.created, 200)
    assert.notEqual(selected!.info.time!.created, t.reading.seq)
    assert.equal(dropsReasoning({ id: "x", type: "assistant", error: {} }), true)
    assert.equal(dropsReasoning({ id: "x", type: "assistant", content: [{ type: "reasoning", text: "bad", time: { created: 0 } }] }), true)
    assert.equal(dropsReasoning({ id: "x", type: "assistant", content: [{ type: "reasoning", text: "readable" }] }), false)
})

test("T-ACC R54: idless snapshot recovery is a transport anchor, not a policy anchor", () => {
    const reading: Reading = { assistantMessageID: id("reading"), seq: 1, revision: 1, tokens: usage() }
    const a = canonical("assistant", id("reading"), [{ type: "tool-call", id: "c", name: "read", input: {} }])
    const b = canonical("tool", undefined, [{ type: "tool-result", id: "c", name: "read", result: { type: "text", value: "result" } }])
    const recovery = canonical("user", undefined, [{ type: "text", text: "snapshot recovery" }])
    const sources: Sources = new Map([[a, { row: id("reading"), item: 0 }], [b, { row: id("reading"), item: 0 }], [recovery, { row: id("reading") }]])
    assert.equal(policyAnchor([a, b, recovery], reading), 1)
    assert.equal(transportAnchor(sources)([a, b, recovery], reading), 2)
})

test("T-ACC adapter: row+call identity, nearest unsourced, raw IDs and nonlocal exclusions", () => {
    const call = (row: string) => canonical("assistant", row, [{ type: "tool-call", id: "same", name: "read", input: { row } }])
    const result = (text: string) => canonical("tool", undefined, [{ type: "tool-result", id: "same", name: "read", result: { type: "text", value: text } }])
    const a = call("row-a"), b = call("row-b"), ra = result("A"), rb = result("B")
    const user = canonical("user", "callback", [{ type: "text", text: "callback body" }])
    const sources: Sources = new Map([[a, { row: "row-a" as any, item: 2 }], [b, { row: "row-b" as any, item: 5 }], [ra, { row: "row-a" as any, item: 2 }], [rb, { row: "row-b" as any, item: 5 }], [user, { row: "callback" as any }]])
    const view = canonicalCountingView(request([a, b, ra, rb, user]), undefined, policyAnchor, sources)
    assert.equal((view.messages.find((m) => m.info.id === "row-a")!.parts[0] as any).state.output, "A")
    assert.equal((view.messages.find((m) => m.info.id === "row-b")!.parts[0] as any).state.output, "B")
    assert.equal(view.messages.at(-1)!.info.id, "callback")
    assert.equal(view.messages.at(-1)!.parts[0].id, "callback#0")
    assert.equal(view.addresses.get("callback#0")!.addressable, true)
    assert.equal(view.addresses.get("row-a#2")!.addressable, true)
    const unsourced = canonicalCountingView(request([a, b, rb]), undefined, policyAnchor)
    assert.equal((unsourced.messages.find((m) => m.info.id === "row-b")!.parts[0] as any).state.output, "B")
    const orphan = canonicalCountingView(request([ra]), undefined, policyAnchor, new Map([[ra, { row: "row-a" as any, item: 2 }]]))
    assert.equal([...orphan.addresses.values()].some((a) => a.addressable), false)
    const embedded = canonical("assistant", "native-inner-id", a.content as any[])
    const nonlocal = canonicalCountingView(request([embedded, ra]), undefined, policyAnchor,
        new Map([[embedded, { row: "compaction" as any, item: 2 }], [ra, { row: "compaction" as any, item: 2 }]]))
    assert.equal([...nonlocal.addresses.values()].some((a) => a.addressable), false)
})

test("T-ACC adapter: shell counted form, pure notice and actual Core label exactly once", () => {
    const text = 'The following shell command was executed by the user:\n<shell id="sh1" state="completed" command="echo hi">\nRAW\n</shell>'
    const row = { id: "shell-result", type: "synthetic", text, metadata: { source: "shell", shellID: "sh1", state: "completed" } }
    const span = shellResultSpan(row, [row])!
    const template = { emit: true, separator: "\n", open: "<icm-id>", close: "</icm-id>", prefix: "msg", blockPrefix: "b", minDigits: 4 }
    const suffix = "\n<icm-id>msg0007</icm-id>"
    const shell = canonical("user", row.id, [{ type: "text", text: text + suffix }])
    const view = canonicalCountingView(request([shell]), undefined, policyAnchor,
        new Map([[shell, { row: row.id as any }]]), { template, shells: new Map([[row.id, span]]) })
    const part = view.messages[0].parts[0] as any
    assert.equal(part.id, "shell-result#shell")
    assert.equal(view.addresses.get(part.id)!.addressable, true)
    assert.equal(part.state.input.command, "echo hi")
    part.state.output = "NOTICE"
    const counted = extractToolContent(part).join(" ")
    assert.equal(counted, span.head + "NOTICE" + span.tail + suffix)
    assert.equal(counted.split(suffix).length - 1, 1)
    const ordinary: any = { type: "tool", state: { status: "completed", input: {}, output: "NOTICE", metadata: { icmFloorSuffix: suffix } } }
    assert.deepEqual(extractToolContent(ordinary), ["{}", "NOTICE" + suffix])
    assert.equal(ordinary.state.metadata.icmCounted, undefined)
})

const effects: RecordApplicationValuation["effects"] = { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0,
    postAnchorDelta: 0, credit: 0, perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() }
async function application(t: Awaited<ReturnType<typeof setup>>, replacement: string) {
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
    const graph = structuredClone(t.slot.policy!.outputAuthority)
    graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
        representation: { kind: "extract-distill", text: replacement }, commit: { kind: "legacy-unanchored" } }] }
    return { basis: current.basis, finished: { graph, regions: t.slot.policy!.manage.regionRevisions, state: t.slot.ownerState },
        effects, counter: t.accounting.getFrame(SESSION)!.counter, beforeInputs: [], afterInputs: [] } satisfies RecordApplicationValuation
}

test("T-FLOOR actual application valuer: real renderer, observer addresses, same pricer on modified clones", async () => {
    const t = await setup({}, "source ".repeat(100))
    await t.project([t.a, t.b, t.r])
    let observation: ApplicationCountingObservation | undefined
    const valued = await t.accounting.valueFloorApplication(await application(t, "small replacement"), (after) => { observation = after })
    assert.ok(observation)
    const delta = decodeAccountingDelta(valued.delta, t.accounting.getFrame(SESSION)!.counter.kind)!
    const part = observation.view.messages.find((message) => message.info.id === id("body"))!.parts[0] as any
    assert.equal(part.state.output, "small replacement")
    assert.equal(observation.view.addresses.get(part.id)!.canonical, t.b)
    assert.deepEqual(observation.view.canonicalIndices.get(id("body")), [0, 1])
    assert.equal(observation.restoration(observation.view.messages), delta.restoration!.after)
    assert.equal(delta.total, valued.effects.totalDelta)
    assert.ok(delta.total > 0)
    // A later same-request valuation really re-values the discarded plan/overlays.
    const second = await t.accounting.valueFloorApplication(await application(t, "a much longer successor ".repeat(500)))
    assert.ok(decodeAccountingDelta(second.delta)!.total < 0)
})

test("T-RET actual application: retirement -> new management composes; projection and observer agree", async () => {
    const t = await setup({}, "raw source ".repeat(4000))
    const initial = await t.fake.domain.commit(SESSION, { base: t.f.revision, author: { kind: "operator" }, records: [{
        id: "product", kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_body" },
        value: "managed", meta: { v: 1, kind: "tool", source: "extract-distill", form: "extract-distill" },
    }] })
    assert.ok(initial.ok)
    const f = { ...t.f, revision: initial.revision, reading: { ...t.reading, revision: initial.revision } }
    await t.accounting.preRender(f)
    ;(t.b.content[0] as any).result.value = "managed"
    await t.project([t.a, t.b, t.r], t.sources, f)
    await t.fake.drive.retire(["product"])
    const input = await application(t, "small")
    let observation: ApplicationCountingObservation | undefined
    const valued = await t.accounting.valueFloorApplication(input, (after) => { observation = after })
    const delta = decodeAccountingDelta(valued.delta, input.counter.kind)!
    assert.equal(delta.pre, 0)
    assert.ok(delta.raw!.pre > 1000)
    assert.equal(observation!.restoration(observation!.view.messages), delta.restoration!.after)
    assert.equal(delta.restoration!.after, input.counter.count("small"))
    const changed = structuredClone(observation!.view.messages)
    const part = changed.find((message) => message.info.id === id("body"))!.parts[0] as any
    part.state.output = "even smaller"
    assert.equal(observation!.restoration(changed), input.counter.count("even smaller"))
    const batch = { base: input.basis.revision, author: { kind: "operator" as const }, records: [{ id: "new-product",
        kind: "replace" as const, field: "tool.output" as const, target: { messageID: id("body"), callID: "call_body" },
        value: "small", meta: { v: 1, kind: "tool", source: "extract-distill", form: "extract-distill" } }], delta: valued.delta }
    const committed = await t.fake.domain.commit(SESSION, batch)
    assert.ok(committed.ok)
    t.accounting.observeCommit(SESSION, batch, committed, 2)
    await t.accounting.preRender({ ...f, revision: committed.revision })
    ;(t.b.content[0] as any).result.value = "small"
    const projected = await t.project([t.a, t.b, t.r], t.sources, { ...f, revision: committed.revision })
    assert.equal(projected.figure, 10000 + input.counter.count("small"))
})

test("T-ACC labels: actual pre-anchor first-enrollment bytes; shorter/off never subtract from D", async () => {
    const t = await setup(), template = icmLabelTemplate(t.config)
    const batch = { base: t.f.revision, author: { kind: "preparation" as const }, records: [], labels: template }
    const accepted = await t.fake.domain.commit(SESSION, batch)
    assert.ok(accepted.ok)
    t.accounting.observeCommit(SESSION, batch, accepted, 2)
    await t.accounting.preRender({ ...t.f, revision: accepted.revision })
    const suffix1 = "\n<icm-id>msg0001</icm-id>", suffix2 = "\n<icm-id>msg0002</icm-id>"
    ;(t.b.content[0] as any).result.value = "body" + suffix1
    ;(t.r.content[0] as any).text = "answer" + suffix2
    const changed = await t.project([t.a, t.b, t.r], t.sources, { revision: accepted.revision })
    const counter = t.accounting.getFrame(SESSION)!.counter
    assert.equal(changed.figure, 10000 + counter.count(suffix1) + counter.count(suffix2))
    const covered = { ...t.reading, revision: accepted.revision }
    const offBatch = { ...batch, base: accepted.revision, labels: { ...template, emit: false } }
    const off = await t.fake.domain.commit(SESSION, offBatch)
    assert.ok(off.ok)
    t.accounting.observeCommit(SESSION, offBatch, off, 2)
    await t.accounting.preRender({ ...t.f, revision: off.revision, reading: covered })
    ;(t.b.content[0] as any).result.value = "body"
    ;(t.r.content[0] as any).text = "answer"
    assert.equal((await t.project([t.a, t.b, t.r], t.sources, { revision: off.revision, reading: covered })).figure, 10000)
})

test("T-ACC prepared cut: usage arriving after application receives its own bound scope", async () => {
    const t = await setup({}, "a large source ".repeat(300))
    await t.project([t.a, t.b, t.r])
    t.fake.drive.append(native(3, "execute", [{ type: "text", text: "finish" }]))
    const prepared = await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("execute"), attempt: 0,
        revision: t.f.revision, boundary: t.f.model, request: request([t.a, t.b, t.r]) })
    await t.accounting.prepared(prepared!)
    const input = await application(t, "small")
    const valued = await t.accounting.valueApplication(input)
    const delta = decodeAccountingDelta(valued.delta, input.counter.kind)!
    assert.deepEqual(delta.scopes!.map((scope) => scope.assistantMessageID), [id("reading"), id("execute")])
    const batch = { base: input.basis.revision, author: { kind: "operator" as const }, records: [{ id: "product", kind: "replace" as const,
        field: "tool.output" as const, target: { messageID: id("body"), callID: "call_body" }, value: "small",
        meta: { v: 1, kind: "tool", source: "extract-distill", form: "extract-distill" } }], delta: valued.delta }
    const committed = await t.fake.domain.commit(SESSION, batch)
    assert.ok(committed.ok)
    t.accounting.observeCommit(SESSION, batch, committed, 3)
    t.fake.drive.reading({ assistantMessageID: id("execute"), tokens: usage(49999) })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("execute"))!
    assert.equal(reading.revision, t.f.revision)
    await t.accounting.preRender({ ...t.f, revision: committed.revision, reading })
    const credit = creditAfterReading(t.slot.accounting!, reading, input.counter.kind)
    assert.ok(credit.pre > 0)
    ;(t.b.content[0] as any).result.value = "small"
    const answer = canonical("assistant", id("execute"), [{ type: "text", text: "finish" }])
    const sources = new Map(t.sources); sources.set(answer, { row: id("execute") })
    const actual = await t.project([t.a, t.b, t.r, answer], sources, { revision: committed.revision, reading })
    assert.equal(actual.figure, 50000 - credit.pre)
})

test("T-ACC media/reasoning adapter keeps assets out of text counters and numeric usage in v1 metadata", () => {
    const payload = "ciphertext must not tokenize ".repeat(100)
    const encrypted = canonical("assistant", "reasoning", [{ type: "reasoning", text: "", providerMetadata: { openai: { reasoningEncryptedContent: payload } } }])
    const image = canonical("user", "image", [{ type: "media", filename: "photo", media: { source: { type: "base64", data: "NEVER_TOKENIZE", mediaType: "image/png" } } }])
    const view = canonicalCountingView(request([encrypted, image]), undefined, policyAnchor, undefined, {
        reasoning: new Map([["reasoning", 123]]), model: { providerID: "openai", modelID: "gpt" },
    })
    assert.equal((view.messages[0].parts[0] as any).metadata.openai.reasoningEncryptedContent, payload)
    assert.equal((view.messages[0].parts.at(-1) as any).tokens.reasoning, 123)
    assert.equal((view.messages[1].parts[0] as any).mime, "image/png")
    assert.equal(JSON.stringify(view.messages[1]).includes("NEVER_TOKENIZE"), false)
})

test("T-ACC error-result adapter separates native error text from attached media", () => {
    const call = canonical("assistant", "error-row", [{ type: "tool-call", id: "call", name: "read", input: {} }])
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call", name: "read", result: { type: "error", value: {
        error: { type: "tool.failed", message: "failed" }, content: [{ type: "text", text: "details" },
            { type: "file", mime: "image/png", uri: "data:image/png;base64,ENCODED_MEDIA" }],
    } } }])
    const view = canonicalCountingView(request([call, result]), undefined, policyAnchor,
        new Map([[call, { row: "error-row" as any }], [result, { row: "error-row" as any, item: 3 }]]))
    const part = view.messages[0].parts[0] as any
    assert.equal(part.id, "error-row#3")
    assert.equal(part.state.error, "failed")
    assert.equal(part.state.metadata.icmErrorAttachments.length, 1)
    assert.equal(extractToolContent(part).join(" ").includes("ENCODED_MEDIA"), false)
    assert.equal(view.addresses.get(part.id)!.addressable, false)
})

test("T-ACC lifecycle repair replaces authority and drops in-flight frames without replacing policy", async () => {
    const t = await setup(), original = t.slot.policy
    await t.project([t.a, t.b, t.r])
    assert.ok(t.accounting.getFrame(SESSION))
    const view = await t.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: t.f.model })
    await t.accounting.reconcile(SESSION, view, t.reading)
    assert.equal(t.accounting.getFrame(SESSION), undefined)
    assert.equal(t.slot.policy, original)
    assert.equal(t.slot.accounting!.expectedRevision, view.revision)
    await t.accounting.preRender(t.f)
    assert.equal((await t.project([t.a, t.b, t.r])).figure, 10000)
})

test("T-FLOOR no-base application refuses an unvalued zero and publishes no observation", async () => {
    const t = await setup()
    await t.accounting.preRender({ ...t.f, reading: undefined })
    await t.project([t.a, t.b, t.r], t.sources, { reading: undefined })
    let observed = false
    const input = await application(t, "small")
    await assert.rejects(t.accounting.valueFloorApplication(input, () => { observed = true }), /retain the queue/)
    assert.equal(observed, false)
    assert.equal((await t.fake.domain.view(SESSION, { presented: false })).revision, t.f.revision)
})
