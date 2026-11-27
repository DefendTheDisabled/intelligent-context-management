// 14f5f12d's additional-6/T2 data and existing pinned conversion instrument.
// Actual owned kernel/floor + C0; no unmerged C5 driver, NativeWindow or provider.
import assert from "node:assert/strict"
import { hostRepo } from "./local-checkouts"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import * as AI from "@opencode/ai/effect"
import { Option, Schema } from "effect"
import ts from "typescript"
import { encode } from "gpt-tokenizer/encoding/o200k_base"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { createIcmV2Floor } from "../lib/host/v2/floor"
import { icmLabelTemplate, commitLabelTemplate } from "../lib/host/v2/labels"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { buildOverflowReplacementNotice } from "../lib/messages/overflow-protection"
import { decodeAccountingDelta } from "../lib/host/v2/accounting-facts"
import type { RecordsSession } from "../lib/host/v2/policy-view"

function peerConversion() {
    const root = dirname(dirname(fileURLToPath(import.meta.url)))
    const gitRoot = process.env.ICM_V1_ORACLE_GIT_ROOT || root
    const source = execFileSync("git", ["show", "14f5f12d:tests/host-v2-a3-phaseb-host.ts"], { cwd: gitRoot, encoding: "utf8" })
    const tree = ts.createSourceFile("peer.ts", source, ts.ScriptTarget.Latest, true)
    const body = tree.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(tree)).join("\n")
    const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
    const allowed = new Set(["packages/core/src/session/recent-text.ts", "packages/core/src/acf/context/identity.ts",
        "packages/core/src/session/snapshot-coverage.ts", "packages/core/src/session/runner/to-llm-message.ts"])
    const hostSource = (path: string) => {
        assert.ok(allowed.has(path))
        return execFileSync("git", ["show", `fe23ae1491:${path}`], { cwd: hostRepo(), encoding: "utf8" })
    }
    const bindings = { assert, createHash, fileURLToPath, AI, Option, Schema, ts, A3_HOST_PIN: "fe23ae1491", hostSource }
    const exported: any = {}
    new Function("exports", ...Object.keys(bindings), js)(exported, ...Object.values(bindings))
    assert.equal(typeof exported.loadA3HostConversion, "function")
    return exported.loadA3HostConversion()
}
const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
const model = { providerID: "openai", id: "gpt-6.1-sol" } as ReturnType<typeof facts>["model"]
const readingID = "msg_reasoning" as typeof SESSION
const tailID = "msg_hold_tail"

async function fixture(reasoning: boolean) {
    const host = peerConversion(), config = structuredClone(defaultConfig)
    config.compactionAuto = false; config.tools.settings.appliedCallPlaceholders = false
    Object.assign(config.contextAwareness.overflowProtection, { safetyMargin: 2000, operationalRoom: 4000, excludedTools: ["read"] })
    const output = reasoning ? "overflow output ".repeat(8000) : Array.from({ length: 500 }, () => "12345 67890 11111 22222 33333").join("\n")
    const tokens = { input: (reasoning ? 40000 : 44000) - 1, output: 1, reasoning: reasoning ? 6000 : 0, cache: { read: 0, write: 0 } }
    const response = decodeRow({ id: readingID, type: "assistant", agent: "build", model, tokens, finish: "tool-calls",
            time: { created: 200, completed: 201 }, content: [
                ...(reasoning ? [{ type: "reasoning", text: "", native: { reasoningEncryptedContent: "fixture-encrypted-reasoning" } }] : []),
                { type: "tool", id: "call-read", name: "grep", state: { status: "completed", input: { path: "evidence.ts" },
                    content: [{ type: "text", text: output }] }, time: { created: 200, completed: 201 } },
            ] })
    const core = createFake([
        { seq: 1, message: decodeRow({ id: "msg_goal", type: "user", text: "Investigate the evidence", time: { created: 100 } }) },
    ], { sessionID: SESSION, budgets: { floor: 2000, preRender: 2000, prepared: 2000, project: 2000 } })
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    slot.policy.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config, logger })
    const floor = createIcmV2Floor({ ...accounting, context: core.domain, getSlot: () => slot, config, logger })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: icmLabelTemplate(config), owns: async () => true, hooks: {
        ...FOUNDATION_OWNER.hooks, project: accounting.project, floor: floor.floor,
        preRender: async (input) => { await floor.preRender(input); await accounting.preRender(input) },
        prepared: async (input) => { await floor.prepared(input); await accounting.prepared(input) },
    } })
    const base = () => ({ ...facts(core.drive.snapshot().revision), model, apiModelID: model.id,
        notices: { requestOnly: "refuse" as const, source: "user" as const },
        capacity: { context: 1000000, input: 50000, output: 0, auto: false, buffer: 0, ceiling: 50000 } })
    await core.drive.enroll(base())
    const enrolled = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    slot.ownerState = (await loadIcmV2State(core.domain, SESSION, enrolled)).state
    slot.labelEnrollmentPending = enrolled.state === undefined
    assert.ok((await commitLabelTemplate(core.domain, SESSION, enrolled, icmLabelTemplate(config), slot))?.ok)
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: readingID as any, attempt: 0,
        revision: core.drive.snapshot().revision, boundary: model, request: { system: [], messages: [], tools: [] } as any })
    const readingSeq = core.drive.snapshot().clock + 1
    core.drive.append({ seq: readingSeq, message: response })
    core.drive.reading({ assistantMessageID: readingID as any, tokens })
    const prepare = async (attempt = 0) => {
        const f = { ...base(), reading: (await core.domain.readings(SESSION, {})).at(-1)! }
        await core.drive.preRender(f)
        const presented = core.drive.present({}, model)
        const converted = host.convert(presented.rows.map((row) => row.message), core.drive.snapshot().rows.map((row) => row.message), presented.labels, model)
        const final = host.finish(converted.messages, presented.labels, converted.sources)
        const request = { system: [], messages: final.messages, tools: [] } as unknown as AI.LLMRequest
        const projection = await accounting.project({ ...f, assistantMessageID: "msg_floor_next" as any, attempt, request, sources: final.sources })
        return { f, request, projection, frame: accounting.getFrame(SESSION)!,
            tailSeq: Math.max(...core.drive.snapshot().rows.map((row) => row.seq)) }
    }
    const appendTail = () => {
        const seq = core.drive.snapshot().clock + 1
        core.drive.append({ seq, message: decodeRow({ id: tailID, type: "user",
            text: "Retain the pending qualification and answer the current question.", time: { created: 300 } }) })
        return seq
    }
    return { core, slot, accounting, floor, output, tokens, prepare, appendTail, readingSeq }
}

for (const reasoning of [true, false]) test(`actual HOLD projection: ${reasoning ? "additional-6 encrypted reasoning once" : "T2 labelled whole-tool body once"}`, async (t) => {
    const h = await fixture(reasoning), before = await h.prepare()
    assert.equal(before.frame.counter.kind, "o200kBaseLiteral")
    assert.ok(before.projection.overTrigger)
    if (reasoning) assert.ok(before.request.messages.some((message) => message.content.some((part: any) =>
        part.type === "reasoning" && part.providerMetadata?.openai?.reasoningEncryptedContent === "fixture-encrypted-reasoning")))
    const original: any = before.frame.view.messages.flatMap((message) => message.parts).find((part: any) => part.type === "tool" && part.callID === "call-read")
    const suffix = original.state.metadata.icmFloorSuffix
    assert.ok(suffix.length > 0)
    assert.equal(original.state.output, h.output + suffix)
    const input = JSON.stringify({ path: "evidence.ts" }), outputTokens = encode(h.output).length
    const notice = buildOverflowReplacementNotice("call-read", { tool: "grep", tier: "rerun-safe", estimatedTokens: outputTokens })
    const net = encode([input, h.output + suffix].join(" ")).length - encode([input, notice + suffix].join(" ")).length
    // CP-ctx-094 C-1: before the floor the base is the reading itself, and the call is on its own row, so its input is
    // inside that reading's output as far as the output holds it (1 token here); the rest is charged back. After the
    // floor's commit the base is a net figure and the whole input keeps its charge. The floor's net (above) still
    // prices the whole part on both sides.
    const uncovered = Math.max(0, encode(input).length - h.tokens.output)
    const expectedBefore = h.tokens.input + h.tokens.output + h.tokens.reasoning + encode(h.output + suffix).length + uncovered + 4 + 65
    const expectedAfter = h.tokens.input + h.tokens.output + h.tokens.reasoning + encode([input, notice + suffix].join(" ")).length + 4 + 65
    assert.equal(before.projection.figure, expectedBefore)
    if (!reasoning) assert.notEqual(net, encode(h.output + suffix).length - encode(notice + suffix).length)
    const result = await h.core.drive.floor({ sessionID: SESSION, mode: "prepare", revision: before.f.revision,
        projected: before.projection.figure, tailSeq: before.tailSeq })
    assert.equal(result.floor.accepted, "commit")
    const after = await h.prepare(), retry = await h.prepare(1)
    assert.equal(after.frame.counter.kind, before.frame.counter.kind, "the unchanged qualified request keeps its governing currency")
    const proof = h.floor.facts(SESSION)!
    assert.ok(proof.recordIDs.length)
    const commit = h.core.drive.snapshot().commits.find((c) => c.revision === proof.revisions[0])!
    assert.equal(decodeAccountingDelta(commit.delta, before.frame.counter.kind)!.raw!.total, net)
    assert.equal(h.slot.policy!.contextAwareness.postManagementBaseline!.anchorMessageId, readingID)
    t.diagnostic(JSON.stringify({ reasoning, before: before.projection.figure, after: after.projection.figure, expectedAfter, net,
        carry: after.frame.projection!.components.reasoningCarry, components: after.frame.projection!.components,
        baseline: h.slot.policy!.contextAwareness.postManagementBaseline }))
    assert.equal(after.frame.projection!.components.reasoningCarry, h.tokens.reasoning)
    assert.equal(after.projection.figure, expectedAfter)
    assert.equal(retry.projection.figure, after.projection.figure)
})

for (const timing of ["before installation", "after installation"] as const)
test(`HOLD tail discriminator: same stored user tail ${timing}`, async (t) => {
    const h = await fixture(true)
    let tailSeq = timing === "before installation" ? h.appendTail() : undefined
    const before = await h.prepare()
    assert.equal(before.frame.counter.kind, "o200kBaseLiteral")
    assert.equal(before.tailSeq, tailSeq ?? h.readingSeq)
    assert.ok(before.projection.overTrigger)
    const result = await h.core.drive.floor({ sessionID: SESSION, mode: "prepare", revision: before.f.revision,
        projected: before.projection.figure, tailSeq: before.tailSeq })
    assert.equal(result.floor.accepted, "commit")
    const installed = await h.prepare()
    assert.equal(h.slot.policy!.contextAwareness.postManagementBaseline!.anchorMessageId, readingID)
    if (timing === "after installation") tailSeq = h.appendTail()
    const after = timing === "before installation" ? installed : await h.prepare(), retry = await h.prepare(1)
    assert.equal(after.frame.counter.kind, before.frame.counter.kind)
    assert.deepEqual(after.frame.reading, before.frame.reading, "the actual incoming reading/binding did not change")
    assert.equal(after.tailSeq, tailSeq)

    // Independent literal count of the actual canonical suffix, not a guessed
    // deficit or a second converter/counting adapter. The tool pair is ONE unit.
    const suffix = after.request.messages.slice(after.request.messages.findIndex((message) => message.id === readingID))
    const parts = suffix.flatMap((message) => message.content) as any[]
    const call = parts.find((part) => part.type === "tool-call" && part.id === "call-read")
    const output = parts.find((part) => part.type === "tool-result" && part.id === "call-read")
    const tails = suffix.filter((message) => message.id === tailID)
    assert.ok(call && output)
    assert.equal(tails.length, 1)
    assert.equal(output.result.type, "text")
    assert.equal(typeof output.result.value, "string")
    const resultTexts = [output.result.value as string]
    const tailTexts = tails[0].content.map((part: any) => { assert.equal(part.type, "text"); return part.text as string })
    assert.match(resultTexts.join("\n"), /<icm-id>msg\d+<\/icm-id>$/)
    assert.match(tailTexts.join("\n"), /<icm-id>msg\d+<\/icm-id>$/)
    // CP-ctx-094 C-1 does not apply here: an application's commit stands between the reading and this projection
    // (before installation as after), so the base is a net figure and the call's input keeps its charge.
    const body = encode([JSON.stringify(call.input), resultTexts.join("\n\n"), ...tailTexts].join(" ")).length
    const expected = h.tokens.input + h.tokens.output + h.tokens.reasoning + body + 2 * 4 + 65
    const tailMass = encode(tailTexts.join(" ")).length + 4
    t.diagnostic(JSON.stringify({ timing, loadedTailSeq: after.tailSeq, before: before.projection.figure,
        after: after.projection.figure, expected, understatement: expected - after.projection.figure, tailMass,
        counter: after.frame.counter.kind, components: after.frame.projection!.components,
        baseline: h.slot.policy!.contextAwareness.postManagementBaseline }))
    assert.equal(after.frame.projection!.components.reasoningCarry, h.tokens.reasoning)
    assert.equal(retry.projection.figure, after.projection.figure)
    assert.equal(after.projection.figure, expected, "HOLD must retain the independently priced actual complete suffix")
})
