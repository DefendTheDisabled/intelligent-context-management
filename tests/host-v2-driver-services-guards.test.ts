import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import * as ts from "typescript"
import { createIcmV2DriverServices, IcmV2RestoreSelectionRefusal } from "../lib/host/v2/driver-services"
import type { ContextDomain, PreRenderFacts } from "../lib/host/v2/owner-contract"
import { sameAccountingPresentation } from "../lib/host/v2/accounting-facts"
import { activeOrdinaryCounter, unwrapCounter } from "../lib/state/ordinary-accounting"
import { O200K_BODY_PROFILE_ID } from "../lib/accounting/model-registrations"
import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { buildOverflowDirectiveText } from "../lib/messages/overflow-protection"
import { recordsToolBridge, type RecordApplicationValued } from "../lib/host/v2/records/tool-bridge"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { body, harness, id, model, request, row, usage, type ServicesFixture } from "./host-v2-services-fixture"

// Source instruments are confined to this test. No loader patch, fake counter, private Core
// API or production observation hook is installed. Their confusable negatives are in-memory.
const production = (name: string) => readFileSync(new URL(`../lib/${name}`, import.meta.url), "utf8")
const parsed = (source: string) => ts.createSourceFile("guard.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const named = (node: ts.Node | undefined, value: string): boolean => !!node && ts.isIdentifier(node) && node.text === value
function declaration(root: ts.Node, name: string): ts.VariableDeclaration | undefined {
    let found: ts.VariableDeclaration | undefined
    const visit = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && named(node.name, name)) found ??= node
        ts.forEachChild(node, visit)
    }
    visit(root)
    return found
}
function property(object: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
    return object.properties.find((item) => item.name && named(item.name, name))
}
function unwrappedSelection(source: string): boolean {
    const file = parsed(source)
    const fn = file.statements.find((node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && named(node.name, "selection"))
    if (!fn?.body) return false
    const init = declaration(fn.body, "counter")?.initializer
    if (!init || !ts.isCallExpression(init) || !named(init.expression, "unwrapCounter") || init.arguments.length !== 1) return false
    const bound = init.arguments[0]
    if (!ts.isCallExpression(bound) || !named(bound.expression, "activeOrdinaryCounter") ||
        bound.arguments.length !== 1 || !named(bound.arguments[0], "state")) return false
    const result = fn.body.statements.find(ts.isReturnStatement)?.expression
    if (!result || !ts.isObjectLiteralExpression(result)) return false
    const counter = property(result, "counter")
    if (!counter || !ts.isPropertyAssignment(counter) || !ts.isObjectLiteralExpression(counter.initializer)) return false
    for (const name of ["count", "countBatch"]) {
        const method = property(counter.initializer, name)
        if (!method || !ts.isPropertyAssignment(method) || !ts.isArrowFunction(method.initializer)) return false
        const call = method.initializer.body
        if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) ||
            !named(call.expression.expression, "counter") || !named(call.expression.name, name)) return false
    }
    return true
}
function probe(h: ServicesFixture, context: ContextDomain = h.context) {
    return createIcmV2DriverServices({ context, config: h.config, logger: h.logger,
        ordinaryCounters: h.ordinaryCounters, getSlot: (sid) => h.owner.sessions.get(sid),
        applied() {}, queueDropped() {} })
}
function gatedView(context: ContextDomain) {
    let enter!: () => void, release!: () => void, first = true, calls = 0
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const gated: ContextDomain = { ...context, view: async (...args) => {
        calls++
        if (first) { first = false; enter(); await gate }
        return context.view(...args)
    } }
    return { context: gated, entered, release: () => release(), calls: () => calls }
}

test("Phase B guard: selected counters use the actual unwrapped registry engine, not a retained read-model", async () => {
    const source = production("host/v2/cold-selection.ts")
    assert.equal(unwrappedSelection(source), true, "the result's two closures capture the raw engine local")
    const original = "const counter = unwrapCounter(activeOrdinaryCounter(state))"
    assert.equal(source.split(original).length - 1, 1, "calibrate the instrument on the actual selection site")
    assert.equal(unwrappedSelection(source.replace(original, "const counter = activeOrdinaryCounter(state)")), false,
        "a real session-bound-counter expression is the confusable negative, not a fabricated wrapper")
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        const f = await h.prepare(), state = h.services.getState(f.sessionID)
        const bound = activeOrdinaryCounter(state), raw = h.ordinaryCounters.resolveDescriptor(bound)
        assert.ok(raw)
        assert.notEqual(bound, raw)
        assert.equal(unwrapCounter(bound), raw, "actual wrapper-to-registered-engine REFERENCE identity")
        const next = { ...f, revision: h.owner.sessions.get(f.sessionID)!.accounting!.expectedRevision }
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        assert.deepEqual(h.calls, { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 }, "exercise the actual warm state")
        const selection = h.services.select(f.sessionID, { kind: "preparation", facts: next })
        state.countedProfileIds.clear()
        selection.counter.count(body)
        assert.equal(state.countedProfileIds.size, 0, "the exposed raw engine must not close over the session's mark-use callback")
        bound.count(body)
        assert.equal(state.countedProfileIds.has(raw.profileId), true, "positive calibration uses the REAL bound wrapper")
    } finally { await h.close() }
})

test("Phase B guard: same-facts selection promises deduplicate in flight and after completion", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    let services: ReturnType<typeof probe> | undefined
    let gate: ReturnType<typeof gatedView> | undefined
    let jobs: Promise<unknown>[] = []
    try {
        const f = await h.prepare()
        gate = gatedView(h.context)
        services = probe(h, gate.context)
        const a = services.prepareRestoreSelection(f), b = services.prepareRestoreSelection(f)
        jobs = [a, b]
        const settled = Promise.allSettled(jobs)
        assert.equal(a === b, true, "same object must share the very same promise, not merely equivalent results")
        await gate.entered
        assert.equal(gate.calls(), 1)
        gate.release()
        await a
        const count = gate.calls()
        assert.equal(services.prepareRestoreSelection(f) === a, true, "completed same-facts selection reuses the original promise")
        assert.equal(gate.calls(), count)
        assert.doesNotThrow(() => services!.select(f.sessionID, { kind: "preparation", facts: f }))
        assert.throws(() => services!.select(f.sessionID, { kind: "preparation", facts: { ...f } }), IcmV2RestoreSelectionRefusal)
        await settled
    } finally {
        gate?.release()
        await Promise.allSettled(jobs)
        services?.dispose()
        await h.close()
    }
})

test("Phase B guard: in-flight slot replacement, invalidate, forget and dispose cannot publish stale selection", async () => {
    for (const change of ["replacement", "invalidate", "forget", "dispose"] as const) {
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
        let services: ReturnType<typeof probe> | undefined
        let gate: ReturnType<typeof gatedView> | undefined
        let job: Promise<void> | undefined
        try {
            const f = await h.prepare(), first = h.owner.sessions.get(f.sessionID)!
            gate = gatedView(h.context)
            services = probe(h, gate.context)
            job = services.prepareRestoreSelection(f)
            const rejection = assert.rejects(job, IcmV2RestoreSelectionRefusal, change)
            await gate.entered
            if (change === "replacement") {
                h.services.forget(f.sessionID)
                h.owner.sessions.clear()
                await h.owner.registration.hooks.preRender({ ...f })
                assert.notEqual(h.owner.sessions.get(f.sessionID), first, "replace with a REAL fresh same-Core lifecycle entry")
            } else if (change === "invalidate") services.invalidateSelection(f.sessionID)
            else if (change === "forget") services.forget(f.sessionID)
            else services.dispose()
            gate.release()
            await rejection
            assert.throws(() => services!.select(f.sessionID, { kind: "preparation", facts: f }), IcmV2RestoreSelectionRefusal, change)
            assert.equal(services.getState(f.sessionID), h.owner.sessions.get(f.sessionID)!.policy)
            if (change === "dispose") {
                const reads = gate.calls()
                await assert.rejects(services.prepareRestoreSelection({ ...f }), IcmV2RestoreSelectionRefusal)
                assert.equal(gate.calls(), reads, "closed activation refuses BEFORE any selection I/O")
            } else {
                const next = { ...f, revision: (await h.core.domain.view(f.sessionID, { presented: false })).revision }
                await services.prepareRestoreSelection(next)
                assert.doesNotThrow(() => services!.select(f.sessionID, { kind: "preparation", facts: next }), change)
                assert.throws(() => services!.select(f.sessionID, { kind: "preparation", facts: f }), IcmV2RestoreSelectionRefusal)
            }
        } finally {
            gate?.release()
            if (job) await Promise.allSettled([job])
            services?.dispose()
            await h.close()
        }
    }
})

test("Phase B guard: cold metadata never becomes getState authority or an early K8 publication", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    let services: ReturnType<typeof probe> | undefined
    try {
        const f = await h.prepare()
        h.services.forget(f.sessionID)
        h.owner.sessions.clear()
        services = probe(h)
        const unavailable = (error: unknown) => error instanceof Error && error.message === `ICM lifecycle policy unavailable: ${f.sessionID}`
        assert.throws(() => services!.getState(f.sessionID), unavailable)
        const commits = h.commits.length
        await services.prepareRestoreSelection(f)
        assert.doesNotThrow(() => services!.select(f.sessionID, { kind: "preparation", facts: f }))
        assert.equal(h.owner.sessions.has(f.sessionID), false)
        assert.equal(h.commits.length, commits)
        assert.throws(() => services!.getState(f.sessionID), unavailable, "a completed read-model is still not a policy getter/owner")
    } finally { services?.dispose(); await h.close() }
})

test("Phase B guard: a real Core revision change between preparation views is a typed no-selection refusal", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    let services: ReturnType<typeof probe> | undefined
    try {
        const f = await h.prepare()
        let first = true, changed = false
        services = probe(h, { ...h.context, view: async (...args) => {
            const view = await h.context.view(...args)
            if (first) {
                first = false
                const result = await h.context.commit(f.sessionID, { base: view.revision,
                    author: { kind: "operator" }, records: [], state: view.state })
                assert.equal(result.ok, true)
                changed = true
            }
            return view
        } })
        await assert.rejects(services.prepareRestoreSelection(f), IcmV2RestoreSelectionRefusal)
        assert.equal(changed, true, "the rival is actual Core state, not forged view fields")
        assert.throws(() => services!.select(f.sessionID, { kind: "preparation", facts: f }), IcmV2RestoreSelectionRefusal)
    } finally { services?.dispose(); await h.close() }
})

test("Phase B guard: a changed real accounting presentation retires an otherwise same-tuple warm proof", async () => {
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(f.sessionID)!
        const settled = { ...f, revision: entry.accounting!.expectedRevision }
        await h.services.prepareRestoreSelection(settled)
        await h.services.preRender(settled)
        const prior = entry.accounting!.presentationRevision
        const view = await h.context.view(f.sessionID, { presented: false })
        const committed = await h.context.commit(f.sessionID, { base: view.revision,
            author: { kind: "operator" }, records: [], state: view.state })
        assert.ok(committed.ok)
        const next = { ...settled, revision: committed.revision }
        const event = h.event("guard_presentation")
        await h.services.accounting.project({ ...next, assistantMessageID: event.assistantMessageID!, attempt: 0,
            request: request(event.messages), sources: h.sources(event) })
        assert.notEqual(entry.accounting!.presentationRevision, prior)
        assert.equal(sameAccountingPresentation(entry.accounting, next.revision), true,
            "isolate the saved-presentation conjunct from the ordinary accounting-range check")
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        assert.ok(h.calls.view > 0, "the actual accounting refresh did not also refresh selection's saved proof")
    } finally { await h.close() }
})

test("Phase B guard: real same-model forward API provenance changes preferred arithmetic without early live mutation", async () => {
    const alias = { providerID: "anthropic", id: "guard-configured-alias" } as typeof model
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, { model: alias })
    try {
        const f = await h.prepare(), state = h.services.getState(f.sessionID)
        const known = { ...f, apiModelID: "claude-opus-5", revision: h.owner.sessions.get(f.sessionID)!.accounting!.expectedRevision }
        await h.services.prepareRestoreSelection(known)
        await h.services.preRender(known)
        assert.equal(activeOrdinaryCounter(state).profileId, h.ordinaryCounters.legacy.profileId)
        const identity = { providerId: alias.providerID, modelId: alias.id, apiModelId: known.apiModelID }
        const profile = h.ordinaryCounters.describeIdentity(identity)
        assert.ok(profile, "the real registry admits this reported API model on the configured first-party provider")
        assert.notEqual(profile, h.ordinaryCounters.legacy.profileId)
        assert.equal(h.ordinaryCounters.describeIdentity({ ...identity, apiModelId: null }), null)
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "guard_api_reading", "assistant", { model: alias,
            content: [{ type: "text", text: "new API-bound answer" }], tokens: usage() }))
        await h.core.drive.prepared({ sessionID: f.sessionID, assistantMessageID: id("guard_api_reading"), attempt: 0,
            revision: known.revision, boundary: alias, request: request([]) })
        h.core.drive.reading({ assistantMessageID: id("guard_api_reading"), tokens: usage() })
        const reading = (await h.core.domain.readings(f.sessionID, {})).find((item) => item.assistantMessageID === id("guard_api_reading"))
        assert.ok(reading)
        const next = { ...known, reading }
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        const selected = h.services.select(f.sessionID, { kind: "preparation", facts: next })
        assert.equal(selected.counter.kind, profile)
        assert.ok(h.calls.view > 0, "real preferred-descriptor disagreement rejects quiet last-request-counter reuse")
        assert.equal(activeOrdinaryCounter(state).profileId, h.ordinaryCounters.legacy.profileId)
        await h.services.preRender(next)
        assert.equal(activeOrdinaryCounter(state).profileId, selected.counter.kind)
    } finally { await h.close() }
})

test("Phase B guard: API-only facts cannot borrow an earlier same-model warm qualification", async () => {
    const gpt = { providerID: "openai", id: "gpt-6.1-sol" } as typeof model
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, { model: gpt })
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(f.sessionID)!
        const settled = { ...f, revision: entry.accounting!.expectedRevision }
        await h.services.prepareRestoreSelection(settled)
        await h.services.preRender(settled)
        h.clearCalls()
        await h.services.prepareRestoreSelection({ ...settled })
        assert.equal(h.calls.view, 0, "positive control: same serving/API tuple earns the real GPT quiet path")
        const next = { ...settled, apiModelID: "gpt-4" }
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        const selected = h.services.select(f.sessionID, { kind: "preparation", facts: next })
        assert.ok(h.calls.view > 0, "only the public current API reference changed")
        await h.services.preRender(next)
        assert.equal(activeOrdinaryCounter(entry.policy!).profileId, selected.counter.kind,
            "the actual kernel decides whether the previous reading's accepted currency is held")
        assert.equal(selected.counter.kind, O200K_BODY_PROFILE_ID)
    } finally { await h.close() }
})

type NativeMessage = ReturnType<ServicesFixture["event"]>["messages"][number]
async function proveFloor(h: ServicesFixture, event: ReturnType<ServicesFixture["event"]>, sources = h.sources(event), tailSeq = h.reading.seq) {
    const first = await h.prepare(), entry = h.owner.sessions.get(first.sessionID)!
    const f = { ...first, revision: entry.accounting!.expectedRevision,
        capacity: { ...first.capacity, input: 13000, ceiling: 968000 } }
    await h.services.preRender(f)
    const projection = await h.services.accounting.project({ ...f, assistantMessageID: event.assistantMessageID!, attempt: 0,
        request: { ...request(event.messages), system: event.system }, sources })
    assert.equal(projection.overTrigger, true)
    const frame = h.services.accounting.getFrame(f.sessionID)
    const offered = await h.services.accounting.floor({ sessionID: f.sessionID, revision: f.revision,
        projected: projection.figure, tailSeq, mode: "prepare" })
    assert.ok(offered.commit, "a real floor, not prepared.floor, authors the offer")
    const proposal = offered.commit
    const accepted = await h.context.commit(f.sessionID, { ...proposal, author: { kind: "preparation" } })
    assert.ok(accepted.ok)
    const current = { ...f, revision: accepted.revision }
    await h.services.preRender(current)
    assert.deepEqual(h.services.floorFacts(f.sessionID)?.recordIDs, proposal.records.map((record) => record.id))
    // The refresh receives Core's actual post-floor request, including text-envelope replacements.
    const shown = await h.core.domain.bodies(f.sessionID, undefined, { presented: true, boundary: event.model })
    event.messages = event.messages.map((message) => {
        const source = sources.get(message)
        if (!source) return message
        const stored = shown.find((item) => item.id === source.row)
        assert.ok(stored)
        let next: NativeMessage = message
        if (message.role === "tool" && stored.type === "assistant") {
            next = { ...message, content: message.content.map((part) => {
                if (part.type !== "tool-result") return part
                const call = stored.content.find((item) => item.type === "tool" && item.id === part.id)
                assert.ok(call && call.type === "tool" && call.state.status === "completed")
                const text = call.state.content.filter((item) => item.type === "text").map((item) => item.text).join("\n\n")
                return { ...part, result: { type: "text" as const, value: text } }
            }) }
        } else if (stored.type === "synthetic" && message.role === "user") next = { ...message, content: [{ type: "text", text: stored.text }] }
        if (next !== message) { sources.delete(message); sources.set(next, source) }
        return next
    })
    return { facts: current, entry, proposal, frame }
}

test("Phase B guard: the actual post-floor publisher installs metadata before any dereference", async () => {
    const h = await harness()
    try {
        const event = h.event("guard_metadata"), proof = await proveFloor(h, event)
        h.clearCalls()
        await h.services.renderAfterFloor(event, proof.facts, proof.entry)
        const state = proof.entry.policy!
        assert.equal(h.calls.view, 1)
        assert.equal(h.calls.allBodies, 1)
        assert.ok(state.overflowWithheldOutputs.has("call_read"), "whole-publisher omission is ERR_ASSERTION, never get(undefined).tool")
        const metadata = state.overflowWithheldOutputs.get("call_read")
        assert.ok(metadata)
        assert.equal(metadata.tool, "read")
        assert.equal(typeof metadata.estimatedTokens, "number")
        assert.ok(metadata.estimatedTokens > 0)
        assert.match(buildOverflowDirectiveText(state, h.config), /read \(call call_read\)/)
    } finally { await h.close() }
})

test("Phase B guard: real native callback floor reconstructs its region locator and token metadata", async () => {
    const restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    const gpt = { providerID: "openai", id: "gpt-6.1-sol" } as typeof model
    const h = await harness(undefined, { model: gpt })
    try {
        const child = "ses_guard_callback_child", callbackID = id("guard_callback"), launchID = id("guard_launch")
        const text = `<subagent sessionID="${child}" state="completed" description="research">\n${"child recovered evidence ".repeat(800)}\n</subagent>`
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "guard_launch", "assistant", { model: gpt, content: [{ type: "tool", id: "call_guard_launch", name: "subagent",
            state: { status: "completed", input: { description: "research", prompt: "research" }, content: [{ type: "text", text: "Async task started" }],
                metadata: { status: "running", sessionID: child, notificationID: callbackID } }, time: { created: 400, completed: 401 } }] }))
        h.core.drive.append(row(5, "guard_callback", "synthetic", { description: "research", text,
            metadata: { source: "subagent", state: "completed", childID: child } }))
        const event = h.event("guard_callback_floor")
        const launch: NativeMessage = { id: launchID, role: "assistant", content: [{ type: "tool-call", id: "call_guard_launch", name: "subagent", input: { description: "research", prompt: "research" } }] }
        const receipt: NativeMessage = { role: "tool", content: [{ type: "tool-result", id: "call_guard_launch", name: "subagent", result: { type: "text", value: "Async task started" } }] }
        const callback: NativeMessage = { id: callbackID, role: "user", content: [{ type: "text", text }] }
        event.messages.push(launch, receipt, callback)
        const sources = h.sources(event)
        sources.set(launch, { row: launchID }); sources.set(receipt, { row: launchID, item: 0 }); sources.set(callback, { row: callbackID })
        const proof = await proveFloor(h, event, sources, 5)
        const record = proof.proposal.records.find((item) => item.kind === "replace" && item.field === "text" && item.target.messageID === callbackID)
        assert.ok(record, "the actual transport floor selected the callback; no fabricated withholding record: " + JSON.stringify({
            records: proof.proposal.records.map((item) => ({ kind: item.kind, ...(item.kind === "replace" ? { field: item.field, target: item.target } : {}), meta: item.meta })),
            regions: [...proof.entry.policy!.asyncRegionListMap.keys()],
            classification: proof.frame ? [...(await proof.frame.classify()).entries()] : null,
        }))
        const original = await h.services.toolBridge.readPolicyView(proof.facts.sessionID)
        assert.ok(original.rawMessages)
        const classified = classifyAsyncCallbacks(original.rawMessages).get(callbackID)
        assert.ok(classified?.kind === "classified")
        const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: callbackID,
            partId: classified.witness.partId, region: classified.value.regionTag })
        h.clearCalls()
        await h.services.renderAfterFloor(event, proof.facts, proof.entry)
        const metadata = proof.entry.policy!.overflowWithheldRegions
        assert.equal(h.calls.view, 1)
        assert.equal(h.calls.allBodies, 1)
        assert.ok(metadata.has(key), "whole callback-publisher omission fails an assertion before lookup")
        const value = metadata.get(key)
        assert.ok(value)
        assert.equal(value.parentSessionId, proof.facts.sessionID)
        assert.equal(value.parentMessageId, callbackID)
        assert.equal(value.partId, classified.witness.partId)
        assert.equal(value.region, classified.value.regionTag)
        assert.equal(value.childSessionId, child)
        const meta = record.meta as { withheldTokens?: unknown }
        assert.equal(typeof meta.withheldTokens, "number")
        assert.equal(value.estimatedTokens, meta.withheldTokens)
        assert.ok(value.estimatedTokens > 0)
    } finally { await h.close(); restoreBinding() }
})

function factoryForwardsValuer(source: string): boolean {
    const file = parsed(source), accounting = declaration(file, "accounting")?.initializer,
        bridge = declaration(file, "toolBridge")?.initializer
    if (!accounting || !ts.isObjectLiteralExpression(accounting) ||
        !accounting.properties.some((item) => ts.isSpreadAssignment(item) && named(item.expression, "kernel")) ||
        property(accounting, "valueApplication")) return false
    if (!bridge || !ts.isCallExpression(bridge) || !named(bridge.expression, "recordsToolBridge")) return false
    if (!["context", "getSlot", "config", "logger"].every((name, index) => named(bridge.arguments[index], name))) return false
    const options = bridge.arguments[4]
    if (!options || !ts.isObjectLiteralExpression(options)) return false
    const valuer = property(options, "valueApplication")
    return !!valuer && ts.isPropertyAssignment(valuer) && ts.isPropertyAccessExpression(valuer.initializer) &&
        named(valuer.initializer.expression, "kernel") && named(valuer.initializer.name, "valueApplication")
}

test("Phase B guard: the original real valuer tuple is committed and adopted without rewriting state or effects", async () => {
    const source = production("host/v2/driver-services.ts")
    assert.equal(factoryForwardsValuer(source), true, "factory's exposed accounting and bridge receive the SAME original kernel function reference")
    assert.equal(factoryForwardsValuer(source.replace("valueApplication: kernel.valueApplication", "valueApplication: undefined")), false)
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness()
    try {
        const f = await h.prepare()
        const args = { topic: "independent tuple", content: { startId: "msg0001", endId: "msg0001", summary: "The source establishes the evidence." } }
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "guard_stage", "assistant", { content: [{ type: "tool", id: "call_guard_compress", name: "compress",
            state: { status: "completed", input: args, content: [{ type: "text", text: "staged" }] }, time: { created: 400, completed: 401 } }] }))
        h.core.drive.append(row(5, "guard_execute", "assistant", { content: [{ type: "tool", id: "call_guard_execute", name: "execute-management",
            state: { status: "running", input: {}, metadata: {} }, time: { created: 500 } }] }))
        await h.prepare()
        const state = h.services.getState(f.sessionID)
        state.contextAwareness.managementPhaseActive = true
        let original: RecordApplicationValued | undefined, tupleCalls = 0, effects: RecordApplicationValued["effects"] | undefined
        let preparedState: RecordApplicationValued["state"] | undefined
        let preparedEffects: RecordApplicationValued["effects"] | undefined
        // Observe, do not replace, the public factory's ACTUAL kernel answer. This is the real
        // bridge constructor with that same kernel/selector/lifecycle, not a fixture valuer.
        const bridge = recordsToolBridge(h.context, (sid) => {
            const slot = h.owner.sessions.get(sid as typeof f.sessionID)
            assert.ok(slot)
            return slot
        }, h.config, h.logger, { select: h.services.select, revalue: h.services.accounting.revalue,
            applied: h.services.accounting.applied, valueApplication: async (...args) => {
                preparedState = structuredClone(args[0].finished.state)
                preparedEffects = structuredClone(args[0].effects)
                const valued = await h.services.accounting.valueApplication(...args)
                original = structuredClone(valued)
                tupleCalls++
                return valued // exact original reference; no manufactured result or expectation from a commit
            } })
        const context: ManageToolContext = { config: h.config, logger: h.logger, workingDirectory: "", getState: h.services.getState,
            client: { session: { messages: async () => { assert.fail("v1 SDK history is not the source") } },
                tui: { showToast: async () => {} } } as any,
            readPolicyView: bridge.readPolicyView, commitPolicyGraph: async (input) => {
                const result = await bridge.commitPolicyGraph(input)
                assert.ok(result)
                effects = structuredClone(result.effects)
                return result
            } }
        const invocation = (messageID: string, callID: string) => ({ sessionID: f.sessionID, messageID, callID,
            agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
        await createCompressTool(context).execute(args, invocation(id("guard_stage"), "call_guard_compress"))
        assert.equal(state.stagedOps.length, 1)
        const start = h.commits.length
        await createExecuteTool(context).execute({}, invocation(id("guard_execute"), "call_guard_execute"))
        assert.equal(tupleCalls, 1)
        assert.ok(original)
        assert.notDeepEqual(original.state, preparedState, "the actual fixture distinguishes valued state from prepared state")
        assert.notDeepEqual(original.effects, preparedEffects, "the actual fixture distinguishes valued effects from prepared effects")
        const batch = h.commits.slice(start).find((item) => item.records.length > 0 && item.delta)
        assert.ok(batch?.state)
        assert.deepEqual(batch.delta, original.delta, "compare with the PRE-WRITE original, not another view of the same commit")
        assert.deepEqual(decodeIcmV2State(batch.state), original.state)
        assert.deepEqual(h.owner.sessions.get(f.sessionID)!.ownerState, original.state)
        assert.deepEqual(effects, original.effects)
        assert.equal(state.stagedOps.length, 0)
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("Phase B guard: ordinary new rows spend one semantic step and post-floor rendering spends none", async () => {
    const h = await harness()
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(f.sessionID)!, state = entry.policy!
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        let steps = state.stepsSinceManagement
        const first = h.event("guard_semantic_row_one")
        await h.driver.context(first)
        assert.equal(state.stepsSinceManagement, steps + 1)
        steps = state.stepsSinceManagement
        await h.driver.context(h.event("guard_semantic_row_one"))
        assert.equal(state.stepsSinceManagement, steps)
        const second = h.event("guard_semantic_row_two")
        await h.driver.context(second)
        assert.equal(state.stepsSinceManagement, steps + 1)
        const notice = structuredClone(state.noticeDelivery), context = { ...state.requestContext }
        steps = state.stepsSinceManagement
        await h.services.renderAfterFloor(second, f, entry)
        assert.equal(state.stepsSinceManagement, steps)
        assert.deepEqual(state.noticeDelivery, notice)
        assert.deepEqual(state.requestContext, context)
    } finally { await h.close() }
})

test("Phase B guard: a post-floor render cannot rearm real stored-notice lifetimes from a managed view", async () => {
    const restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    let h!: ServicesFixture
    const stored: ReturnType<typeof id>[] = []
    h = await harness(undefined, { delivery: "refuse", synthetic: async (input) => {
        const view = await h.core.domain.view(input.sessionID, { presented: false })
        const seq = Math.max(0, ...view.rows.map((item) => item.seq)) + 1
        const name = `guard_stored_notice_${stored.length + 1}`
        h.core.drive.append(row(seq, name, "synthetic", { text: input.text, metadata: input.metadata }))
        stored.push(id(name))
        return { id: id(name), kind: "stored" }
    } })
    try {
        const capacity: PreRenderFacts["capacity"] = { context: 14000, input: 14000, output: 3000, auto: false, ceiling: 11000 }
        let facts = await h.prepare(undefined, capacity)
        const state = h.services.getState(facts.sessionID)
        await h.driver.context(h.event("guard_stored_first"))
        assert.ok(state.contextAwareness.activated && state.contextAwareness.managementPhaseActive)
        assert.ok(stored.length, JSON.stringify(h.logs))
        facts = await h.prepare(undefined, capacity)
        const presenting = h.event("guard_stored_presented")
        const opening = await h.core.domain.view(facts.sessionID, { presented: false })
        const responseSeq = Math.max(0, ...opening.rows.map((item) => item.seq)) + 1
        h.core.drive.append(row(responseSeq, "guard_stored_presented", "assistant", { content: [], time: { created: responseSeq * 100 } }))
        const shown = await h.core.domain.bodies(facts.sessionID, stored, { presented: true, boundary: presenting.model })
        for (const source of shown) {
            assert.equal(source.type, "synthetic")
            if (source.type !== "synthetic") assert.fail("the actual producer stored a native synthetic notice")
            presenting.messages.push({ id: source.id, role: "user", content: [{ type: "text", text: source.text }] })
        }
        await h.driver.context(presenting)
        // Context capture is NOT first presentation. The real driver earns first sight only
        // from the same source-qualified final request object reaching Core's prepared hook.
        const sent = { ...request(presenting.messages), system: presenting.system }
        const sources = h.sources(presenting)
        for (const message of presenting.messages) {
            const source = stored.find((noticeID) => noticeID === message.id)
            if (source) sources.set(message, { row: source })
        }
        const sending = await h.core.domain.view(facts.sessionID, { presented: false })
        await h.owner.registration.hooks.project({ ...facts, revision: sending.revision,
            assistantMessageID: presenting.assistantMessageID!, attempt: 0, request: sent, sources })
        await h.core.drive.prepared({ sessionID: facts.sessionID, assistantMessageID: presenting.assistantMessageID!,
            attempt: 0, revision: sending.revision, boundary: presenting.model, request: sent })
        assert.ok(state.noticeDelivery.management, "the real notice producer owns this lifetime")
        assert.ok(state.noticeDelivery.management.firstResponseID, "the real next-row presentation established first sight")
        assert.ok(state.noticeDelivery.successfulKeys.management)
        const view = await h.core.domain.view(facts.sessionID, { presented: false })
        const seqs = stored.map((noticeID) => {
            const source = view.rows.find((item) => item.id === noticeID)
            assert.ok(source)
            return source.seq
        })
        const hidden = await h.context.commit(facts.sessionID, { base: view.revision, author: { kind: "operator" }, records: seqs.map((seq) => ({
            id: `guard_notice_omit_${seq}`, kind: "omit" as const, intervals: [{ lo: seq, hi: seq }],
            meta: { v: 2, kind: "legacy-compress" },
        })) })
        assert.ok(hidden.ok)
        facts = await h.prepare(undefined, capacity)
        const event = h.event("guard_stored_after_management")
        await h.driver.context(event)
        const entry = h.owner.sessions.get(facts.sessionID)!
        assert.ok(state.noticeDelivery.management)
        assert.ok(state.noticeDelivery.successfulKeys.management)
        const before = structuredClone(state.noticeDelivery), steps = state.stepsSinceManagement
        const raw = await h.core.domain.bodies(facts.sessionID, stored, { presented: false })
        assert.equal(raw.length, stored.length, "management omitted presentation, not durable notice history")
        await h.services.renderAfterFloor(event, facts, entry)
        assert.deepEqual(state.noticeDelivery, before, "a second raw-complete notice preparation would falsely infer deletion and rearm this lifetime")
        assert.equal(state.stepsSinceManagement, steps)
    } finally { await h.close(); restoreBinding() }
})
