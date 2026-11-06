import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { productionFixture, cold, toolPart, message } from "./cp054-production-fixture.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { buildManagementActiveView, buildAsyncRegionContext, materializeRegionAt } from "../lib/messages/target-classification.js"
import { getCanonicalBody, buildRawMessageIndex, REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/active-representation.js"
import { classifyAsyncCallbacks, getActiveRegionPartText } from "../lib/messages/async-task-return.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import { loadAllSessionStats } from "../lib/state/persistence.js"
import { createPruneTool, createExecuteTool, createDistillTool, SYNC_INPUT_CERTIFICATIONS } from "./kernel-tool-context.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { handlePromote } from "../lib/commands/promote.js"
import { deriveAsyncRegionListEntries } from "../lib/messages/inject.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { calculateTokensSaved } from "../lib/token-utils.js"
import { saveSessionState } from "./v1-sidecar-save.js"

type Fixture = ReturnType<typeof productionFixture>
type Condition = "intact" | "missing-anchor" | "dead-executor"
async function produced(callback = false) {
    const f = productionFixture()
    const r2 = f.raw.find((m) => m.info.id === "R2")!
    if (callback) {
        const corpus = JSON.parse(readFileSync(new URL("./fixtures/opencode-task-return-envelopes.json", import.meta.url), "utf8"))
        const bytes = (name: string): string => {
            const entry = corpus.cases.find((c: { name: string }) => c.name === name)
            assert.ok(entry)
            return entry.text
        }
        const start = toolPart("task-source", "task", bytes("running.started"))
        start.state.metadata = { background: true, sessionId: corpus.childSessionId, jobId: corpus.childSessionId, parentSessionId: f.state.sessionId }
        ;(f.raw[0].info as any).role = "assistant"
        f.raw[0].parts = [start as any]
        ;(r2.info as any).role = "user"
        r2.parts = [{ id: "prt_callback000000000000000000000", type: "text", synthetic: true, text: bytes("completed.plain") } as any]
        assert.equal(classifyAsyncCallbacks(f.raw).get("R2")?.kind, "classified")
    } else r2.parts.push(toolPart("otherCC") as any)
    await f.compress([f.outputRef("keepAA")])
    await f.execute()
    assert.equal(f.state.outputAuthority.records.length, 1)
    return f
}
function changeRaw(f: Fixture, condition: Condition) {
    if (condition !== "intact") f.raw = f.raw.filter((m) => m.info.id !== "R1")
    if (condition === "dead-executor") f.raw = f.raw.filter((m) => m.info.id !== "execute-author")
}
function model(f: Fixture) {
    const presented = structuredClone(f.raw)
    const snapshot = applyManagement(f.state, f.logger, f.config, presented)
    return { presented, snapshot }
}
function graphBytes(f: Fixture) {
    return JSON.stringify({ graph: f.state.outputAuthority, regions: f.state.manage.regionRevisions })
}
async function onlySavedStats(f: Fixture) {
    let reads = 0
    const stats = await loadAllSessionStats(f.logger, async (id) => {
        if (id !== f.state.sessionId) throw new Error("Not this test's synthetic session")
        reads++
        return f.raw
    }, f.state.stats.counterEpoch)
    assert.equal(reads, 1)
    assert.equal(stats.sessionCount, 1)
    return stats
}

for (const condition of ["intact", "missing-anchor", "dead-executor"] as const) {
    test(`U-T4/U-T11: accepted ${condition} sync model/body/public prune parity, warm and cold`, async () => {
        const f = await produced()
        changeRaw(f, condition)
        const before = graphBytes(f)
        validateOutputAuthorityCandidateGraph(f.state.outputAuthority, buildRawMessageIndex(f.raw))
        assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
        for (const restart of [false, true]) {
            if (restart) Object.assign(f.state, (await cold(f)).state)
            const { presented, snapshot } = model(f)
            const active = buildManagementActiveView(f.state, f.raw, ["otherCC", "bodyBB", "keepAA"])
            const part = presented.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.callID === "otherCC")
            const visible = condition !== "intact"
            assert.equal(snapshot.view.omittedMessageIds.has("R2"), !visible)
            assert.equal(part?.type === "tool" && part.state.status === "completed" ? part.state.output : null, getCanonicalBody(active.get("otherCC")!), "the model's actual bytes and the public body's canonical bytes agree")
            assert.equal(active.get("otherCC")?.kind, visible ? "raw-terminal" : "external-bodyless")
            assert.equal(getCanonicalBody(active.get("bodyBB")!), condition === "dead-executor" ? "RAW bodyBB ".repeat(40) : REMOVED_TOOL_OUTPUT_REPLACEMENT, "suppression does not kill the retained parent's still-owned revision")
            assert.equal(analyzeTokens(f.state, f.raw).messagesOmittedNow, visible ? 0 : 2)
            assert.equal(graphBytes(f), before, "certification changes neither records nor revision bytes")
            if (visible) {
                const result = await f.body("prune", "otherCC")
                assert.match(result, /queued/i)
                assert.equal(f.state.stagedOps.length, 1)
                f.state.stagedOps = []
            } else await assert.rejects(f.body("prune", "otherCC"), /folded|compressed/i)
        }
    })
    test(`U-T15: aggregate current counts certify accepted ${condition} state`, async () => {
        const f = await produced()
        changeRaw(f, condition)
        assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
        const before = graphBytes(f)
        const { snapshot } = model(f)
        const stats = await onlySavedStats(f)
        assert.equal(stats.totalMessages, [...snapshot.view.omittedMessageIds].filter((id) => f.raw.some((m) => m.info.id === id)).length)
        assert.equal(stats.totalTools, condition === "dead-executor" ? 0 : 1)
        assert.equal(stats.totalTokens, f.state.stats.totalManageTokens, "cumulative credit is not recomputed as a current count")
        assert.equal(graphBytes(f), before)
    })
    test(`U-T4/U-T11: host-backed callback ${condition} model/body/list/public prune parity`, async () => {
        const f = await produced(true)
        changeRaw(f, condition)
        assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
        const before = graphBytes(f)
        if (condition !== "intact") f.config.tools.settings.protectedTools = ["task"]
        for (const restart of [false, true]) {
            if (restart) Object.assign(f.state, (await cold(f)).state)
            f.ready()
            assignMessageRefs(f.state, f.raw)
            const { presented } = model(f)
            const context = buildAsyncRegionContext(f.state, f.raw)
            const { active } = materializeRegionAt(context, "R2", "task_result", `${f.ref("R2")}-task_result`)
            const part = presented.find((m) => m.info.id === "R2")?.parts.find((p) => p.type === "text")
            assert.equal(part?.type === "text" ? part.text : null, getActiveRegionPartText(active))
            assert.equal(active.kind, condition === "intact" ? "bodyless" : "raw")
            assert.equal(graphBytes(f), before)
            if (condition !== "intact") {
                const promotion = await handlePromote({ ...f.context, state: f.state, sessionId: f.state.sessionId!, messages: f.raw, args: [f.ref("R2")] })
                assert.equal(promotion.success, true, promotion.message)
                deriveAsyncRegionListEntries(f.state, f.config, { context, deliverySteps: new Map() })
                assert.ok(f.state.asyncRegionListMap.has(`${f.ref("R2")}-task_result`))
                const result = await createPruneTool(f.context).execute({ ids: [`${f.ref("R2")}-task_result`] }, f.callContext("body-author", "prune-call"))
                assert.match(result, /queued/i)
                assert.equal(f.state.stagedOps.length, 1)
                f.state.stagedOps = []
            } else {
                deriveAsyncRegionListEntries(f.state, f.config, { context, deliverySteps: new Map() })
                assert.equal(f.state.asyncRegionListMap.size, 0)
                await assert.rejects(createPruneTool(f.context).execute({ ids: [`${f.ref("R2")}-task_result`] }, f.callContext("body-author", "prune-call")), /omitted|compressed|folded/i)
            }
        }
        // A request-only lookalike cannot borrow the verdict for the genuine stored callback.
        const classifications = classifyAsyncCallbacks(f.raw)
        const absent = buildAsyncRegionContext(f.state, f.raw.filter((m) => m.info.id !== "R2"), classifications)
        assert.equal(materializeRegionAt(absent, "R2", "task_result", "msg9999-task_result").active.kind, "absent")
    })
}

for (const callback of [false, true]) test(`accepted suppressed ${callback ? "callback" : "tool"} body reaches real prune/execute/cold render`, async () => {
    const f = await produced(callback)
    changeRaw(f, "missing-anchor")
    assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
    Object.assign(f.state, (await cold(f)).state)
    f.ready()
    assignMessageRefs(f.state, f.raw)
    const records = JSON.stringify(f.state.outputAuthority.records)
    const refs = callback ? [`${f.ref("R2")}-task_result`] : [f.outputRef("otherCC")]
    await createPruneTool(f.context).execute({ ids: refs }, f.callContext("body-author", "prune-call"))
    f.raw.push(message("new-body-executor", 10, [toolPart("new-body-execute", "execute-management", "")]))
    await f.own("new-body-executor")
    await createExecuteTool(f.context).execute({}, f.callContext("new-body-executor", "new-body-execute"))
    assert.equal(f.state.stagedOps.length, 0)
    for (const restart of [false, true]) {
        if (restart) Object.assign(f.state, (await cold(f)).state)
        const { presented, snapshot } = model(f)
        assert.deepEqual([...snapshot.suppressedBlockIds], [1])
        if (callback) {
            const active = materializeRegionAt(buildAsyncRegionContext(f.state, f.raw), "R2", "task_result", "msg9999-task_result").active
            assert.equal(active.kind, "journal-prune")
            const text = presented.find((m) => m.info.id === "R2")!.parts[0]
            assert.equal(text.type === "text" ? text.text : null, getActiveRegionPartText(active))
        } else assert.equal(getCanonicalBody(buildManagementActiveView(f.state, f.raw, ["otherCC"]).get("otherCC")!), REMOVED_TOOL_OUTPUT_REPLACEMENT)
        assert.equal(JSON.stringify(f.state.outputAuthority.records), records, "new body ownership does not rewrite the suppressed compression record")
    }
})

test("current sync/callback views share certification; actual queue install and different raw invalidate reuse", async () => {
    const f = productionFixture()
    const before = deriveCurrentCompressionSnapshot(f.state, f.raw)
    const regions = buildAsyncRegionContext(f.state, f.raw, undefined, before)
    assert.strictEqual(regions.raw, before.raw)
    assert.strictEqual(regions.compressionView, before.view)
    buildManagementActiveView(f.state, f.raw, ["bodyBB"], undefined, before)
    await f.compress([f.outputRef("keepAA")])
    await f.execute()
    assert.throws(() => buildManagementActiveView(f.state, f.raw, ["bodyBB"], undefined, before), /snapshot does not match/)
    assert.throws(() => buildAsyncRegionContext(f.state, f.raw, undefined, before), /snapshot does not match/)
    const current = deriveCurrentCompressionSnapshot(f.state, f.raw)
    assert.equal(buildManagementActiveView(f.state, f.raw, ["bodyBB"], undefined, current).get("bodyBB")?.kind, "journal-prune")
    assert.throws(() => buildManagementActiveView(f.state, structuredClone(f.raw), ["bodyBB"], undefined, current), /snapshot does not match/)
    const speculative = deriveCurrentCompressionSnapshot(f.state, f.raw, "non-certifying")
    assert.throws(() => buildAsyncRegionContext(f.state, f.raw, undefined, speculative), /snapshot does not match/)
})

test("prune values only requested bodies when reusing the complete current cache table", async () => {
    const f = await produced()
    changeRaw(f, "missing-anchor")
    const compression = deriveCurrentCompressionSnapshot(f.state, f.raw)
    const expected = calculateTokensSaved(f.state, f.raw, ["otherCC"], compression.view.omittedMessageIds)
    assert.ok(expected > 0)
    await f.body("prune", "otherCC")
    assert.equal(f.state.stagedOps.length, 1)
    assert.equal(f.state.stagedOps[0].plannedDelta, expected, "unrequested retained bodies contribute no credit")
})

test("public multi-target prune, distill and promotion each certify once, not per target or sibling consumer", async () => {
    const f = productionFixture()
    const calls = Array.from({ length: 20 }, (_, i) => `cost${String(i).padStart(2, "0")}`)
    f.raw.find((m) => m.info.id === "R2")!.parts = calls.map((id) => toolPart(id)) as any
    await f.compress([f.outputRef("keepAA")])
    await f.execute()
    changeRaw(f, "missing-anchor")
    f.ready()
    const refs = calls.map(f.outputRef)
    const warned = f.state.unrenderableBlocksWarned
    let certifications = 0
    const sites: string[] = []
    Object.defineProperty(f.state, "unrenderableBlocksWarned", { configurable: true, get() { certifications++; sites.push(new Error().stack ?? ""); return warned } })
    await createPruneTool(f.context).execute({ ids: refs }, f.callContext("body-author", "prune-call"))
    assert.equal(certifications, SYNC_INPUT_CERTIFICATIONS + 1, sites.join("\n"))
    assert.equal(f.state.stagedOps[0].tool, "prune")
    f.state.stagedOps = []
    certifications = 0
    await createDistillTool(f.context).execute({ targets: refs.map((id) => ({ id, distillation: "replacement" })) }, f.callContext("body-author", "distill-call"))
    assert.equal(certifications, SYNC_INPUT_CERTIFICATIONS + 1)
    assert.equal(f.state.stagedOps.length, calls.length)
    f.state.stagedOps = []
    f.config.tools.settings.protectedTools = ["read"]
    certifications = 0
    const result = await handlePromote({ ...f.context, state: f.state, sessionId: f.state.sessionId!, messages: f.raw, args: refs })
    assert.equal(result.success, true, result.message)
    assert.equal(certifications, 1)
    for (const id of calls) assert.equal(f.state.promotedCallIds.has(id), true)
})

for (const callback of [false, true]) test(`suppression does not resurrect truly absent/withheld/native-compacted ${callback ? "callback" : "sync"} bodies`, async () => {
    const f = await produced(callback)
    changeRaw(f, "missing-anchor")
    const present = f.raw
    const context = buildAsyncRegionContext(f.state, f.raw)
    const resolved = materializeRegionAt(context, "R2", "task_result", "msg9999-task_result")
    if (callback) {
        assert.equal(resolved.resolution.kind, "present")
        if (resolved.resolution.kind !== "present") return
        f.state.overflowWithheldRegionKeys.add(resolved.resolution.key)
        assert.equal(materializeRegionAt(buildAsyncRegionContext(f.state, f.raw), "R2", "task_result", "msg9999-task_result").active.kind, "bodyless")
        f.state.overflowWithheldRegionKeys.clear()
    } else {
        f.state.overflowWithheldCallIds.add("otherCC")
        const withheld = buildManagementActiveView(f.state, f.raw, ["otherCC"]).get("otherCC")!
        assert.equal(withheld.kind, "external-bodyless")
        assert.equal(getCanonicalBody(withheld), null)
        await assert.rejects(f.body("prune", "otherCC"), /withheld/i)
        f.state.overflowWithheldCallIds.clear()
    }
    f.state.lastCompaction = 5
    if (callback) assert.equal(materializeRegionAt(buildAsyncRegionContext(f.state, f.raw), "R2", "task_result", "msg9999-task_result").active.kind, "bodyless")
    else assert.equal(buildManagementActiveView(f.state, f.raw, ["otherCC"]).get("otherCC")?.kind, "external-bodyless")
    f.state.lastCompaction = 0
    f.raw = present.filter((m) => m.info.id !== "R2")
    if (callback) assert.equal(materializeRegionAt(buildAsyncRegionContext(f.state, f.raw), "R2", "task_result", "msg9999-task_result").active.kind, "absent")
    else assert.equal(buildManagementActiveView(f.state, f.raw, ["otherCC"]).get("otherCC")?.kind, "absent")
})
