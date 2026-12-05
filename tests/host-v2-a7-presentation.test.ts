import assert from "node:assert/strict"
import { hostRepo } from "./local-checkouts"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import ts from "typescript"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { eligibleFloorTail } from "./host-v2-c0-sessions"
import { SESSION, decodeRow, facts } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { authoredAt } from "../lib/host/v2/records/read"
import { compileRecordChange } from "../lib/host/v2/records/compile"
import { footprint } from "../lib/host/v2/cache-anchor"
import { renderApplicationViews, applicationPrice, applicationPartition } from "../lib/host/v2/application-accounting"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection"
import type { CoreAuthor, CoreRecord, CoreView } from "../lib/host/v2/records/types"
import type { WithParts } from "../lib/state/types"
import { setup, id, native, logger } from "./instruments/icm3-accounting-fixture"
import { harness } from "./host-v2-services-fixture"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { overflowCounterForKind } from "../lib/token-utils"
import { buildOverflowReplacementNotice, buildOverflowRegionReplacementNotice, collectCandidates } from "../lib/messages/overflow-protection"
import { withholdingLocatorDigest, storedWithholdingRegion, withholdingKey, liveWithholding } from "../lib/host/v2/withholding"
import type { OverflowWithheldRegionEntry } from "../lib/state/types"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { createIcmV2Floor } from "../lib/host/v2/floor"
import { createDistillTool } from "../lib/tools/distill"
import { createExecuteTool } from "../lib/tools/execute"
import { asyncLaunchOf, asyncCallbackOf, setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import type { ManageToolContext } from "../lib/tools/types"
import { loadA3HostConversion } from "./host-v2-a3-phaseb-host"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors"
import { createWithholdingRecovery, plantPublicationFenceForTests } from "../lib/host/v2/withholding-recovery"
import { IcmV2UnloadedBody, plantLateReadForTests, unloadedLeaves } from "../lib/host/v2/row-index"
import { createS14Fixture } from "./instruments/icm3-s14-fixture"
import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { buildRawMessageIndex } from "../lib/messages/active-representation"
import { stableCanonicalJson } from "../lib/state/fingerprints"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph"
import { isSummaryCompaction } from "../lib/host/v2/source"
import { isForkRegionRestoration } from "../lib/host/v2/fork-regions"
import { holdFakeFloorWindow } from "./host-v2-floor-window-fixture"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"

const tool = (call: string, name: string, input: object = {}) => ({ type: "tool", id: call, name,
    state: { status: "completed", input, content: [{ type: "text", text: "completed" }] },
    time: { created: 100, completed: 101 } })
const stage = { seq: 6, callId: "call_stage" }
const target = { messageID: id("body"), callID: "call_body" }
const author: CoreAuthor = { kind: "tool-call", messageID: id("execute"), callID: "call_execute" }
const operator: CoreAuthor = { kind: "operator" }
const meta = { v: 2, kind: "withholding" }
const envelope = (text: string) => `<subagent sessionID="ses_a7_native_child" state="completed" description="native work">\n${text}\n</subagent>`
const withheld = (name: string, value: string, region = false): CoreRecord => region
    ? { id: name, kind: "replace", target: { messageID: id("callback") }, field: "text", value, recoverable: true, meta }
    : { id: name, kind: "replace", target, field: "tool.output", value, recoverable: true, meta }

/** Same projection of model-visible SDK fields as the existing T-PV-1 comparison. */
const canonical = (messages: readonly WithParts[]) => messages.map((message) => ({ id: message.info.id,
    role: message.info.role, parts: message.parts
        .filter((part) => part.type !== "step-start" && part.type !== "step-finish" && part.type !== "compaction")
        .map((part: any) => part.type === "tool"
            ? { type: "tool", callID: part.callID, tool: part.tool, state: { ...part.state, time: undefined } }
            : part.type === "text" || part.type === "reasoning" ? { type: part.type, text: part.text } : part) }))

async function fixture(kind: "distill" | "withholding" | "drop" | "region", content = "raw output", callbackBody = "native body", participant?: "child" | "reservation", overlap = false, sequential = false) {
    const t = await setup({}, kind === "drop" ? "Edit applied successfully." : content,
        kind === "drop" ? { filePath: "a", oldString: "x", newString: "y" } : { path: "a" }, [], kind === "drop" ? "edit" : "read")
    t.config.tools.settings.appliedCallPlaceholders = false
    t.config.contextAwareness.stepProtection = 0
    t.slot.policy!.contextAwareness.managementPhaseActive = true
    const body = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("body"))!.message as any
    body.content.unshift({ type: "text", text: "lead" })
    if (kind === "region") {
        const launch = tool("call_native", "subagent")
        ;(launch.state as any).metadata = { status: "running", sessionID: "ses_a7_native_child",
            ...(participant === "child" ? {} : { notificationID: id(sequential ? "callback_earlier" : participant === "reservation" ? "early" : "callback") }) }
        t.fake.drive.append(native(4, "launch", [launch]))
        if (sequential) {
            t.fake.drive.append({ seq: 5, message: decodeRow({ id: id("callback_earlier"), type: "synthetic",
                time: { created: 350 }, text: envelope("earlier raw"), description: "native work",
                metadata: { source: "subagent", childID: "ses_a7_native_child", state: "completed" } }) })
            const resumed = tool("call_native_resumed", "subagent")
            ;(resumed.state as any).metadata = { status: "running", sessionID: "ses_a7_native_child",
                notificationID: id("callback"), receipt: "started" }
            t.fake.drive.append(native(6, "launch_resumed", [resumed]))
        }
        if (overlap) {
            const resumed = tool("call_native_resumed", "subagent")
            ;(resumed.state as any).metadata = { status: "running", sessionID: "ses_a7_native_child",
                notificationID: id("callback_later"), receipt: "started" }
            t.fake.drive.append(native(5, "launch_resumed", [resumed]))
        }
        if (participant) t.fake.drive.append({ seq: 5, message: decodeRow({ id: id("early"), type: "synthetic",
            time: { created: 350 }, text: envelope("Reply written before your follow-up was read. The subagent is still working on the follow-up; its reply will follow.\n\nearly answer"),
            description: "native work", metadata: { source: "subagent", childID: "ses_a7_native_child", agent: "build",
                state: "completed", reply: id("early-answer") } }) })
        t.fake.drive.append({ seq: sequential ? 7 : participant || overlap ? 6 : 5, message: decodeRow({ id: id("callback"), type: "synthetic",
            time: { created: 400 }, text: envelope(callbackBody), description: "native work",
            metadata: { source: "subagent", childID: "ses_a7_native_child", state: "completed" } }) })
    }
    t.fake.drive.append(native(sequential ? 8 : participant || overlap ? 7 : stage.seq, "stage", [tool("call_stage", kind === "drop" ? "prune" : "extract-distill",
        kind === "drop" ? { ids: ["msg0000"] } : { targets: [{ id: "msg0000", distillation: "distilled" }] })]))
    t.fake.drive.append(native(sequential ? 9 : 8, "execute", [tool("call_execute", "execute-management")]))
    return t
}
type Fixture = Awaited<ReturnType<typeof fixture>>
type Fake = Fixture["fake"]
async function commit(core: Fake, records: readonly CoreRecord[] = [], retire: readonly string[] = [], by: CoreAuthor = operator,
    session = SESSION, extra: object = {}) {
    const view = await core.domain.view(session, { presented: false })
    const result = await core.domain.commit(session, { base: view.revision, author: by, records, retire, ...extra })
    assert.ok(result.ok, JSON.stringify(result))
    return result
}
function newSlot(session: string): RecordsSession {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = session
    slot.policy.contextAwareness.managementPhaseActive = true
    return slot
}
async function compare(core: Fake, t: Fixture, label: string, session = SESSION, slot = t.slot) {
    const stored = await core.domain.view(session, { presented: false, boundary: "latest", bodies: true })
    const unchanged = structuredClone(stored.records)
    const readonly = { ...core.domain, commit: async (): Promise<never> => { throw new Error("a reader must not clean up stored siblings") } }
    const policy = await readPolicyView(readonly, session, slot, t.config, logger, "latest")
    const pview = await core.domain.view(session, { presented: true, boundary: "latest" })
    const bodies = await core.domain.bodies(session, undefined, { presented: true, boundary: "latest" })
    const expected = canonical(mapRows(session, bodies as unknown as StoredRow[], pview.rows).messages)
    assert.deepEqual(canonical(policy.messages), expected, `${label}: T-PV-1 matches Core`)
    const rendered = renderApplicationViews({ basis: policy.basis,
        finished: { graph: structuredClone(policy.basis.policyGraph.graph), regions: structuredClone(policy.basis.policyGraph.regions),
            state: slot.ownerState!, delta: {} },
        effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
            perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() },
        counter: resolveStepOverflowCounter(slot.policy!, t.config, policy.rawMessages), beforeInputs: [], afterInputs: [] }, slot.policy!, t.config, logger)
    assert.deepEqual(canonical(rendered.before), expected, `${label}: valuation before matches Core`)
    assert.deepEqual(canonical(rendered.after), expected, `${label}: unchanged valuation after matches Core`)
    assert.deepEqual((await core.domain.view(session, { presented: false, boundary: "latest", bodies: true })).records, unchanged)
    return { stored, policy, bodies }
}
const later = (seq: number) => ({ seq, message: decodeRow({ id: id(`tail_${seq}`), type: "user", text: "later author", time: { created: seq * 100 } }) })
const live = (view: CoreView, name: string) => view.records.find((entry) => entry.id === name && !entry.retired && !entry.masked)

for (const kind of ["distill", "withholding", "drop", "region"] as const)
    for (const event of ["revert", "fork"] as const)
        test(`T-PV-1 A7 ${kind}: stored siblings after ${event} preserve Core presentation and valuation`, async () => {
            const t = await fixture(kind), core = t.fake
            const first: CoreRecord[] = kind === "withholding" ? [withheld("z_old", "FIRST notice")]
                : kind === "drop" ? [{ id: "z_old", kind: "dropItem", target,
                    meta: { v: 2, kind: "tool", source: "prune", form: "prune", authored: stage } }]
                : kind === "distill" ? [{ id: "z_old", kind: "replace", target, field: "tool.output", value: "distilled",
                    meta: { v: 2, kind: "tool", source: "extract-distill", form: "extract-distill", authored: stage } }]
                : [{ id: "hidden-start", kind: "omit", intervals: [{ lo: 4, hi: 4 }], meta: { v: 2, kind: "floor" } },
                    { id: "z_old", kind: "replace", target: { messageID: id("callback") }, field: "text", value: envelope("reduced callback"),
                        meta: { v: 2, kind: "region", source: "extract-distill", form: "extract-distill", authored: stage,
                            executor: "call_execute", region: { seq: 5, tag: "task_result" } } }]
            await commit(core, first, [], kind === "withholding" ? operator : author)
            await compare(core, t, `${kind} first only`)
            core.drive.append(later(10))
            await commit(core, [], ["z_old"])
            core.drive.append(later(12))
            await commit(core, [withheld("a_new", kind === "region" ? envelope("SECOND notice") : "SECOND notice", kind === "region")])
            await compare(core, t, `${kind} withholding only`)
            let child = core, session = SESSION, slot = t.slot
            if (event === "revert") await core.drive.revert(10)
            else {
                session = `ses_a7_${kind}` as typeof SESSION
                const fork = core.drive.fork({ sessionID: session, eventID: `evt_a7_${kind}`, through: 8 })
                child = createFake([], { sessionID: session, snapshot: fork.snapshot })
                await child.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
                slot = newSlot(session)
            }
            const result = await compare(child, t, `${kind} ${event}`, session, slot)
            const old = live(result.stored, "z_old"), head = live(result.stored, "a_new")
            assert.ok(old && head); assert.ok(head.createdSeq > old.createdSeq, "revision wins despite opposing record IDs")
            const calls = result.policy.messages.flatMap((message) => message.parts.filter((part) => part.type === "tool"))
            if (kind === "drop") {
                assert.equal(calls.some((part) => part.type === "tool" && part.tool === "edit"), false)
                await commit(child, [], ["z_old"], operator, session)
                const exposed = await compare(child, t, `retired drop ${event}`, session, slot)
                assert.ok(exposed.policy.messages.some((message) => message.parts.some((part) => part.type === "tool" &&
                    part.tool === "edit" && part.state.status === "completed" && part.state.output === "SECOND notice")))
            } else if (kind === "withholding") {
                // Confusable unsafe restoration: retiring only the in-force head resurrects W1.
                await commit(child, [], ["a_new"], operator, session)
                const unsafe = await compare(child, t, `only newest retired ${event}`, session, slot)
                assert.ok(unsafe.policy.messages.some((message) => message.parts.some((part) => part.type === "tool" &&
                    part.state.status === "completed" && part.state.output === "FIRST notice")))
            }
        })

test("T-COMP A7 compiler supersedes every live same-key predecessor", async () => {
    const t = await fixture("distill"), core = t.fake
    await commit(core, [{ id: "d", kind: "replace", target, field: "tool.output", value: "distilled",
        meta: { v: 2, kind: "tool", source: "extract-distill", form: "extract-distill", authored: stage } }], [], author)
    core.drive.append(later(10))
    await commit(core, [withheld("w", "withheld")], ["d"])
    await core.drive.revert(10)
    // The revert consumed a revision, so the next rows take the next durable sequences, not the deleted row's.
    const stage2Seq = core.drive.snapshot().clock + 1
    core.drive.append(native(stage2Seq, "stage2", [tool("call_stage2", "extract-distill", { targets: [{ id: "msg0000", distillation: "next" }] })]))
    core.drive.append(native(core.drive.snapshot().clock + 1, "execute2", [tool("call_execute2", "execute-management")]))
    const policy = await readPolicyView(core.domain, SESSION, t.slot, t.config, logger, "latest")
    const graph = structuredClone(policy.basis.policyGraph.graph)
    ;(graph.outputs.revisions.call_body ??= { renderFrom: 0, revisions: [] }).revisions.push({ representation: { kind: "extract-distill", text: "next" },
        source: "extract-distill", authoredKey: authoredAt(policy.basis.mapped, stage2Seq, "call_stage2"),
        commit: { kind: "tool-call", messageId: id("execute2"), partId: `${id("execute2")}#0`, callId: "call_execute2" } })
    const by: CoreAuthor = { kind: "tool-call", messageID: id("execute2"), callID: "call_execute2" }
    const compiled = compileRecordChange(policy.basis, { graph, regions: policy.basis.policyGraph.regions, state: t.slot.ownerState!, delta: {} }, by)
    const body = compiled.records.find((record) => record.kind === "replace" && record.field === "tool.output")!
    assert.deepEqual(new Set(compiled.supersede.find((edge) => edge.by === body.id)?.ids), new Set(["d", "w"]))
    // CP-ctx-099 review r3 S02: the cache anchor's footprint places this real supersession at the body's row, not unbounded.
    const bodySeq = policy.basis.view.rows.find((row) => row.id === target.messageID)!.seq
    assert.equal(footprint({ view: policy.basis.view, records: compiled.records, supersede: compiled.supersede,
        retire: compiled.retire ?? [], closure: [] }), bodySeq)
    await commit(core, compiled.records, compiled.retire, by, SESSION, { supersede: compiled.supersede, units: compiled.units })
    const actual = await compare(core, t, "all predecessors superseded")
    assert.ok(actual.policy.messages.some((message) => message.parts.some((part) => part.type === "tool" &&
        part.callID === "call_body" && part.state.status === "completed" && part.state.output === "next")))
})

for (const event of ["revert", "fork"] as const) for (const enabled of [true, false])
test(`F2 real pre-load writer retires every restored WH sibling: ${event}, overflow ${enabled ? "below trigger" : "disabled"}`, async () => {
    const body = "recoverable source evidence ".repeat(1500), t = await fixture("distill", body), core = t.fake
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: t.reading.revision!, boundary: t.f.model, request: { messages: [], system: [], tools: [] } as any })
    core.drive.reading({ assistantMessageID: id("reading"), tokens: t.reading.tokens })
    // After enrollment every appended row advances the durable clock, so "other" takes the next sequence and is the
    // last row of the surviving prefix; the revert boundary and the fork cut below derive from real sequences.
    const otherSeq = core.drive.snapshot().clock + 1
    core.drive.append(native(otherSeq, "other", [{ ...tool("call_other", "read"), state: { status: "completed", input: { path: "b" }, content: [{ type: "text", text: body }] } }]))
    ;(core.drive.snapshot().rows.find((row) => row.seq === 1)!.message as any).content.push(tool("call_same_parent", "read"))
    const counters = [activeOrdinaryCounter(t.slot.policy!), overflowCounterForKind("bytelen")!]
    const wh = (name: string, which: number, other: false | "row" | "item" = false): CoreRecord => {
        const counter = counters[which], estimatedTokens = counter.count(body), callID = other === "row" ? "call_other" : other === "item" ? "call_same_parent" : target.callID
        return { id: name, kind: "replace", target: { messageID: other === "row" ? id("other") : target.messageID, callID },
            field: "tool.output", recoverable: true,
            value: buildOverflowReplacementNotice(callID, { tool: "read", tier: "rerun-safe", estimatedTokens }),
            meta: { v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: estimatedTokens,
                counter: "profileId" in counter ? counter.profileId : counter.kind } }
    }
    await commit(core, [{ id: "managed", kind: "replace", target, field: "tool.output", value: "distilled",
        meta: { v: 2, kind: "tool", source: "extract-distill", form: "extract-distill", authored: stage } }], [], author)
    // Each commit consumes a revision from the same clock as row sequences, so every tail row is allocated at append time.
    const tails: number[] = []
    const tail = () => { const row = later(core.drive.snapshot().clock + 1); tails.push(row.seq); return row }
    core.drive.append(tail()); await commit(core, [wh("w1", 0)], ["managed"])
    core.drive.append(tail()); await commit(core, [], ["w1"])
    core.drive.append(tail()); await commit(core, [wh("w2", 1), wh("unrelated", 0, "row"), wh("same-parent", 0, "item")])
    let selected = core, session = SESSION
    if (event === "revert") await core.drive.revert(tails[0])
    else {
        session = "ses_f2_siblings" as typeof SESSION
        const copied = core.drive.fork({ sessionID: session, eventID: "evt_f2_siblings", through: otherSeq })
        selected = createFake([], { sessionID: session, snapshot: copied.snapshot })
        await selected.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    }
    const before = await selected.domain.view(session, { presented: false, boundary: "latest", bodies: true })
    assert.ok(live(before, "w1") && live(before, "w2") && live(before, "managed"))
    const retained = before.records.find((entry) => entry.id === "managed")!.record!
    assert.ok(retained.kind === "replace")
    if (event === "fork") assert.notEqual(retained.target.messageID, target.messageID, "Core really remaps the copied target")
    const reading = (await selected.domain.readings(session, {})).find((reading) => reading.seq === t.reading.seq)!
    assert.ok(reading, "the same Core fake supplies the stored/copy-remapped reading")
    const h = await harness((config) => { config.contextAwareness.overflowProtection.enabled = enabled }, {
        sessionID: session, snapshot: selected.drive.snapshot(), reading,
    })
    try {
        await h.prepare(reading)
        const repair = h.commits.filter((batch) => batch.retire?.includes("w1"))
        assert.equal(repair.length, 1, "the actual service, not a test retirement, emits one recovery batch")
        assert.deepEqual(new Set(repair[0].retire), new Set(["w1", "w2"]))
        assert.equal((repair[0].delta as any).management.total, 0)
        const stored = await h.core.domain.view(session, { presented: false, boundary: "latest", bodies: true })
        assert.ok(stored.records.find((entry) => entry.id === "w1")?.retired)
        assert.ok(stored.records.find((entry) => entry.id === "w2")?.retired)
        assert.ok(live(stored, "unrelated"), "an unrelated full key survives")
        assert.ok(live(stored, "same-parent"), "a different item in the SAME parent survives independently")
        const shown = await h.core.domain.bodies(session, undefined, { presented: true, boundary: "latest" })
        const targetRow = shown.find((row) => row.id === retained.target.messageID) as any
        assert.equal(targetRow.content.find((part: any) => part.type === "tool").state.content[0].text, "distilled")
        assert.equal(h.owner.sessions.get(session)!.policy!.stats.totalManageTokens, 0)
        assert.equal(decodeIcmV2State(stored.state).stats.totalManageTokens, 0, "retirement-only work persists no management credit")
        const writes = h.commits.length
        h.clearCalls(); await h.prepare(reading)
        assert.equal(h.commits.length, writes, "reading an unchanged surviving sibling never emits cleanup")
        assert.equal(h.policyReads(), 0, "quiet live-WH steps do not scan raw history")
        assert.equal(h.calls.changes, 1, "one awaited S14 delta qualifies the quiet path")
    } finally { await h.close() }
})

/** Extract named declarations verbatim; only module wiring/types are removed.
 * This never imports/launches a host, migration, database or provider runtime. */
function sourceFunctions(source: string, names: readonly string[], bindings: Record<string, unknown>) {
    const file = ts.createSourceFile("pinned-producer.ts", source, ts.ScriptTarget.Latest, true)
    const bodies = names.map((name) => {
        const found = file.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === name ||
            ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name))
        assert.equal(found.length, 1, `exactly one source declaration: ${name}`)
        return found[0].getText(file)
    }).join("\n")
    const js = ts.transpileModule(bodies, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
    return new Function(...Object.keys(bindings), `${js}; return { ${names.join(", ")} }`)(...Object.values(bindings)) as Record<string, any>
}

/** Run the real common compiler for its pre-launchSeq region format.
 * The immutable twin runs today's compiler over the same actual journal/rows. */
async function ordinaryRegion(t: Fixture, text: string, immutable: boolean, callbackSeq = 5, stageSeq = stage.seq, launchSeq = 4) {
    const read = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger, "latest")
    const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: id("callback"),
        partId: `${id("callback")}#0`, region: "task_result" })
    const regions = structuredClone(read.basis.policyGraph.regions)
    ;(regions[key] ??= []).push({ source: "extract-distill", representation: { kind: "extract-distill", text },
        authoredKey: authoredAt(read.basis.mapped, stageSeq, stage.callId),
        commit: { kind: "tool-call", messageId: id("execute"), partId: `${id("execute")}#0`, callId: "call_execute" } } as any)
    const gitRoot = process.env.ICM_V1_ORACLE_GIT_ROOT || fileURLToPath(new URL("../", import.meta.url))
    const compile = immutable ? compileRecordChange : sourceFunctions(execFileSync("git",
        ["show", "81fe8981:lib/host/v2/records/compile.ts"], { cwd: gitRoot, encoding: "utf8" }),
    ["identity", "authorIdentity", "linkUnit", "compileRecordChange"], {
        exports: {}, stableCanonicalJson, buildRawMessageIndex, validateOutputAuthorityCandidateGraph,
        randomUUID, isSummaryCompaction, classifyAsyncCallbacks, asyncRegionKey, ICM_RECORD_META_VERSION: 2,
    }).compileRecordChange
    const compiled = compile(read.basis, { graph: read.basis.policyGraph.graph, regions, state: t.slot.ownerState!, delta: {} }, author)
    assert.equal(compiled.records.length, 1)
    const product = compiled.records[0]
    assert.equal(product.meta.kind, "region")
    assert.deepEqual(product.meta.region, { seq: callbackSeq, tag: "task_result", ...(immutable ? { launchSeq } : {}) },
        "actual producer metadata, not an invented legacy/no-WH record")
    await commit(t.fake, compiled.records, compiled.retire, author, SESSION, { supersede: compiled.supersede, units: compiled.units })
    return product.id as string
}

// fu1 item 7 (review finding 1): Core joins only a running child generation, so a settled child can be
// relaunched before its first callback is admitted. The parent pairs that callback by its exact
// notification ID and the current compiler writes a launchSeq product; the fork re-mints row IDs, so the
// child falls back to the child ID and finds two launches. v1 drops such a region (renders raw, keeps
// managing; V async-task-return.ts corroborateRegionRecord); refusing every read left the child unmanaged.
for (const { overlap, immutable } of [{ overlap: false, immutable: true }, { overlap: true, immutable: true }, { overlap: true, immutable: false }])
test(`fu1 item 7: a ${immutable ? "current-compiler" : "pre-launchSeq"} region product in a fork child ${overlap ? "whose child was relaunched before its callback is retired raw and the child stays managed" : "with one launch stays live (control)"}`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    const t = await fixture("region", "raw output", "native body", undefined, overlap)
    let h: Awaited<ReturnType<typeof harness>> | undefined
    try {
        const productID = await ordinaryRegion(t, "current compiler product", immutable, overlap ? 6 : 5, overlap ? 7 : 6)
        const sessionID = `ses_fu1_item7_${overlap}_${immutable}` as typeof SESSION
        const fork = t.fake.drive.fork({ sessionID, eventID: `evt_fu1_item7_${overlap}_${immutable}`, through: 8 })
        h = await harness(undefined, { sessionID, snapshot: fork.snapshot })
        const failures: string[] = [], rawReads: number[] = []
        for (let i = 0; i < 3; i++) {
            try { await h.prepare() }
            catch (error) { failures.push(String(error)) }
            rawReads.push(h.calls.allBodies)
        }
        assert.deepEqual(failures, [], "the fork child stays managed on every preparation")
        assert.ok(h.owner.sessions.get(sessionID)?.policy, "and its policy is published")
        assert.equal(rawReads[2], rawReads[0], "the raw confirmation is made once, not on every step (R8)")
        const stored = await h.context.view(sessionID, { presented: false, bodies: true })
        const product = stored.records.find((r) => r.id === productID)
        assert.ok(product, "PREMISE: the product was copied into the fork child")
        const callback = h.core.drive.present({}).rows.find((row) => row.message.type === "synthetic" &&
            (JSON.stringify(row.message).includes("native body") || JSON.stringify(row.message).includes("current compiler product")))
        assert.ok(callback, "PREMISE: the callback is presented")
        if (overlap) {
            assert.equal(product!.retired?.reason, "owner", "the unpairable product is retired (v1 drops it)")
            assert.ok(JSON.stringify(callback!.message).includes("native body"), "the callback presents raw")
        } else {
            assert.equal(product!.retired, undefined, "a product whose callback still pairs stays live")
            assert.ok(JSON.stringify(callback!.message).includes("current compiler product"), "and presents")
        }
    } finally { await h?.close(); restore() }
})

// Review recheck: a confirmed launch is cached per slot; a lifecycle that changes an earlier callback can make a later
// one ambiguous. Readers holding raw reconfirm (fork-regions.ts), and the unconfirmed entry reopens the preparation census.
test("fu1 item 7: a lifecycle that makes a later callback unpairable re-establishes its cached confirmation", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    const t = await fixture("region", "raw output", "native body", undefined, false, true)
    let h: Awaited<ReturnType<typeof harness>> | undefined
    try {
        const productID = await ordinaryRegion(t, "later managed product", true, 7, 8, 6)
        const parent = await t.fake.domain.view(SESSION, { presented: false, bodies: true })
        const product = parent.records.find((r) => r.id === productID)!.record!
        const earlierID = "review_earlier_region"
        const earlier: any = { ...product, id: earlierID, target: { messageID: id("callback_earlier") },
            value: envelope("earlier managed product"), meta: { ...(product.meta as object),
                region: { seq: 5, tag: "task_result", launchSeq: 4 } } }
        await commit(t.fake, [earlier], [], author)
        const sessionID = "ses_fu1_item7_lifecycle" as typeof SESSION
        const fork = t.fake.drive.fork({ sessionID, eventID: "evt_fu1_item7_lifecycle", through: 9 })
        h = await harness(undefined, { sessionID, snapshot: fork.snapshot })
        await h.prepare()
        assert.equal(h.owner.sessions.get(sessionID)!.forkRegionLaunches.get(productID), 6,
            "the later callback has a real cached positive confirmation")
        const row = h.core.drive.snapshot().rows.find((r) => r.seq === 5)!
        assert.equal(row.message.type, "synthetic")
        ;(row.message as any).text = "a changed earlier callback no longer has a native envelope"
        // Models ContextLifecycle.update: changing this target retires its own product and emits retired;
        // the independent later product is not a content-hash target of this earlier row.
        await h.core.drive.retire([earlierID])
        const failures: string[] = []
        for (let i = 0; i < 3; i++) {
            try {
                await h.prepare()
                await h.services.toolBridge.readPolicyView(sessionID)
            } catch (error) { failures.push(String(error)) }
        }
        assert.deepEqual(failures, [], "preparations and management reads keep working after the lifecycle")
        const healed = await h.context.view(sessionID, { presented: false, bodies: true })
        assert.equal(healed.records.find((r) => r.id === productID)!.retired?.reason, "owner",
            "the now-unpairable later product is retired through the ordinary R-83 batch")
    } finally { await h?.close(); restore() }
})

// Review round 3: a launch row's content can be replaced (session.message.content.updated) without a context
// lifecycle, because Core hashes replace-record targets only. A reader holding raw therefore always reconfirms
// a region product, and an unconfirmed one reopens the preparation census (cold-selection's R8 latch).
test("fu1 item 7: an untargeted launch row's content change revokes a cached confirmation without a lifecycle", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    const t = await fixture("region", "raw output", "native body", undefined, false, true)
    let h: Awaited<ReturnType<typeof harness>> | undefined
    try {
        // Only the later callback has a product; its raw launch is not a Core record target.
        const productID = await ordinaryRegion(t, "later managed product", true, 7, 8, 6)
        const sessionID = "ses_fu1_item7_nonlifecycle" as typeof SESSION
        const fork = t.fake.drive.fork({ sessionID, eventID: "evt_fu1_item7_nonlifecycle", through: 9 })
        h = await harness(undefined, { sessionID, snapshot: fork.snapshot })
        await h.prepare()
        assert.equal(h.owner.sessions.get(sessionID)!.forkRegionLaunches.get(productID), 6, "PREMISE: a cached confirmation")
        const launch = h.core.drive.snapshot().rows.find((r) => r.seq === 6)!
        assert.equal(launch.message.type, "assistant")
        const before = await h.context.view(sessionID, { presented: false, bodies: true })
        assert.ok(before.records.every((r) => !r.targets.includes(launch.message.id)),
            "PREMISE: ContextLifecycle.update finds no content-hash target for the launch row")
        // SessionMessageUpdater's session.message.content.updated replaces an assistant's content in place.
        const content = (launch.message as any).content
        ;(launch.message as any).content = content.map((item: any) => item.type === "tool" && item.id === "call_native_resumed"
            ? { ...item, state: { ...item.state, metadata: { ...item.state.metadata, receipt: "joined-async" } } } : item)
        const raw = await h.context.bodies(sessionID, undefined, { presented: false })
        const mapped = mapRows(sessionID, raw as unknown as StoredRow[], before.rows)
        const callbackID = before.rows.find((r) => r.seq === 7)!.id
        assert.equal(classifyAsyncCallbacks(mapped.messages).get(callbackID)?.kind, "not-classified",
            "PREMISE: the same classifier really loses the later callback's launch")
        const failures: string[] = []
        for (let i = 0; i < 3; i++) {
            try { await h.prepare(); await h.services.toolBridge.readPolicyView(sessionID) }
            catch (error) { failures.push(String(error)) }
        }
        assert.deepEqual(failures, [], "management reads work without an unrelated lifecycle")
        const healed = await h.context.view(sessionID, { presented: false, bodies: true })
        assert.equal(healed.records.find((r) => r.id === productID)!.retired?.reason, "owner",
            "the unconfirmed product is retired through the ordinary R-83 batch")
    } finally { await h?.close(); restore() }
})

for (const { immutable, maskedWH } of [{ immutable: false, maskedWH: false }, { immutable: true, maskedWH: false }, { immutable: false, maskedWH: true }])
test(`R89 no-WH ordinary region fork: ${immutable ? "immutable coordinate" : "common8d legacy producer"}${maskedWH ? " with masked WH predecessor" : ""} retires the full batch without S14`, async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING), t = maskedWH ? (await regionWithholding(undefined, true)).t : await fixture("region")
    let h: Awaited<ReturnType<typeof harness>> | undefined
    try {
        const originalCallback = (t.fake.drive.snapshot().rows.find((row) => row.message.id === id("callback"))!.message as any).text
        assert.equal(typeof originalCallback, "string")
        const older = (await t.fake.domain.view(SESSION, { presented: false, bodies: true })).records.map((entry) => entry.id)
        const first = await ordinaryRegion(t, "first real product", immutable)
        const head = await ordinaryRegion(t, "second real product", immutable)
        const parent = await t.fake.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(parent.records.find((entry) => entry.id === first)?.masked, "a genuine superseded predecessor must survive into the retirement batch")
        assert.equal(parent.records.some((entry) => !entry.masked && (entry.meta as any)?.kind === "withholding"), false)
        if (maskedWH) assert.equal(parent.records.filter((entry) => entry.masked && (entry.meta as any)?.kind === "withholding").length, 1)
        t.fake.drive.reopen(id("launch"))
        const sessionID = `ses_a7_no_wh_${immutable}_${maskedWH}` as typeof SESSION
        const fork = t.fake.drive.fork({ sessionID, eventID: `evt_a7_no_wh_${immutable}_${maskedWH}`, through: 8 })
        assert.equal(fork.snapshot.rows.some((row) => row.seq === 4), false, "real fork omits the reopened/unsettled launch")
        for (const seq of [5, 6, 8]) assert.ok(fork.snapshot.rows.some((row) => row.seq === seq), "callback and both actual authors are copied")
        h = await harness(undefined, { sessionID, snapshot: fork.snapshot })
        assert.equal((await h.core.domain.view(sessionID, { presented: false, bodies: true })).records.length, 2 + older.length,
            "the orphan products really survive the native-shaped fork")
        await assert.doesNotReject(h.prepare(), "supported historical fork products must load and restore without a record-read refusal")
        const after = await h.core.domain.view(sessionID, { presented: false, bodies: true })
        assert.ok(after.records.find((entry) => entry.id === first)?.retired)
        assert.ok(after.records.find((entry) => entry.id === head)?.retired)
        const repairs = h.commits.filter((batch) => batch.retire?.includes(head))
        assert.equal(repairs.length, 1)
        assert.deepEqual(new Set(repairs[0].retire), new Set([...older, first, head]), "R83 still retires masked predecessors and the head together")
        assert.equal(h.calls.changes, 0, "the normal same-row S14 feed is available but no live WH warrants a pull")
        if (!immutable) assert.ok(h.historyReads() > 0, "legacy provenance is still reconstructed from the exceptional real raw read")
        const shown = await h.core.domain.bodies(sessionID, undefined, { presented: true, boundary: "latest" })
        assert.ok(shown.some((row: any) => row.type === "synthetic" && row.text === originalCallback),
            "restoration presents the actual original callback, not either managed predecessor")
        assert.equal(decodeIcmV2State(after.state).stats.totalManageTokens, 0)
    } finally { await h?.close(); binding() }
})

async function earlierM2Region(t: Fixture): Promise<CoreRecord> {
    const pin = "024114b6f69d6c1a1c9b1b256ed57e958417c836"
    const gitRoot = process.env.ICM_V1_ORACLE_GIT_ROOT || fileURLToPath(new URL("../", import.meta.url))
    const source = execFileSync("git", ["show", `${pin}:lib/host/v2/floor.ts`], { cwd: gitRoot, encoding: "utf8" })
    const producer = sourceFunctions(source, ["cloneView", "suffixOf", "unlabel", "replaceIn", "replacement"], {
        applicationPrice, applicationPartition, buildOverflowReplacementNotice, randomUUID, ICM_RECORD_META_VERSION: 2,
    })
    const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger, "latest")
    const ordinary = activeOrdinaryCounter(t.slot.policy!), counter = { kind: ordinary.profileId,
        count: (text: string) => ordinary.count(text), countBatch: (texts: string[]) => ordinary.countBatch(texts) }
    const candidates = collectCandidates(t.slot.policy!, t.config, current.rawMessages, new Set(), () => current.active,
        () => current.classifications, counter)
    const region = candidates.find((candidate) => candidate.kind === "async-region")
    assert.ok(region, "the actual callback collector supplies the earlier floor producer")
    const view = { messages: current.rawMessages, anchorIndex: -1, canonicalIndices: new Map(),
        addresses: new Map(current.rawMessages.flatMap((message) => message.parts.map((part) => [part.id, { row: message.info.id, addressable: true }]))) }
    const record = producer.replacement(region, view, counter, t.slot.policy!).record
    assert.equal(record.meta.withholdingLocator, undefined, "actual old producer has no new digest")
    return record
}

async function regionWithholding(change?: (entry: OverflowWithheldRegionEntry) => void, old = false, noDigest = false, participant?: "child" | "reservation") {
    const body = "callback evidence ".repeat(1200), t = await fixture("region", "launch", body, participant)
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: t.reading.revision!, boundary: t.f.model, request: { messages: [], system: [], tools: [] } as any })
    t.fake.drive.reading({ assistantMessageID: id("reading"), tokens: t.reading.tokens })
    const original: OverflowWithheldRegionEntry = { parentSessionId: SESSION, parentMessageId: id("callback"), partId: `${id("callback")}#0`,
        childSessionId: "ses_a7_native_child", region: "task_result", estimatedTokens: activeOrdinaryCounter(t.slot.policy!).count(body) }
    change?.(original)
    await commit(t.fake, [old ? await earlierM2Region(t) : { id: "region-wh", kind: "replace", target: { messageID: id("callback") }, field: "text", recoverable: true,
        value: envelope(buildOverflowRegionReplacementNotice(original)), meta: { v: 2, kind: "withholding", tier: "storage-only",
            withheldTokens: original.estimatedTokens, counter: activeOrdinaryCounter(t.slot.policy!).profileId,
            ...(noDigest ? {} : { withholdingLocator: withholdingLocatorDigest(original) }) } }])
    return { t, original }
}

test("P2 QAL R83: real window keeps the fork retirement pending until next preRender", async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING), t = await fixture("region")
    let h: Awaited<ReturnType<typeof harness>> | undefined
    let window: Awaited<ReturnType<typeof holdFakeFloorWindow>> | undefined
    const attempts: Array<{ batch: any; result: any }> = []
    try {
        const product = await ordinaryRegion(t, "actual orphan product", true)
        t.fake.drive.reopen(id("launch"))
        const sessionID = "ses_p2_window_orphan" as typeof SESSION
        const fork = t.fake.drive.fork({ sessionID, eventID: "evt_p2_window_orphan", through: 8 })
        assert.equal(fork.snapshot.rows.some((row) => row.seq === 4), false)
        h = await harness(undefined, { sessionID, snapshot: fork.snapshot,
            wrapCommit: (next) => async (sid, batch) => {
                const result = await next(sid, batch)
                if (isForkRegionRestoration(batch.delta)) attempts.push({ batch, result })
                return result
            } })
        window = await holdFakeFloorWindow(h.core, h.owner.registration, sessionID)
        await assert.doesNotReject(h.prepare(), "a temporary retirement refusal must not abort preRender or enrollment")
        assert.equal(attempts.length, 1)
        assert.deepEqual(attempts[0].result.rejected.map((item: any) => item.code), ["floor-window"])
        assert.deepEqual(attempts[0].batch.retire, [product])
        assert.ok(h.owner.sessions.get(sessionID)?.policy)
        const deferred = await h.core.domain.view(sessionID, { presented: false, bodies: true })
        assert.equal(deferred.records.find((entry) => entry.id === product)!.retired, undefined)
        assert.ok(h.logs.some((message) => /retirement refused.*retrying next preparation/.test(message)))
        await window.close()
        await assert.doesNotReject(h.prepare())
        assert.equal(attempts.length, 2)
        assert.equal(attempts[1].result.ok, true)
        const final = await h.core.domain.view(sessionID, { presented: false, bodies: true })
        assert.equal(final.records.find((entry) => entry.id === product)!.retired?.reason, "owner")
    } finally { await window?.dispose(); await h?.close(); binding() }
})

for (const race of [false, true])
test(`P2 QAL withholding: real window defers ${race ? "stale-base precedence" : "floor-window"} until next preRender`, async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING), { t } = await regionWithholding()
    let window: Awaited<ReturnType<typeof holdFakeFloorWindow>> | undefined, armed = false, competed = false
    const attempts: Array<{ batch: any; result: any }> = []
    const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading,
        wrapCommit: (next) => async (sid, batch) => {
            if (armed && batch.retire?.includes("region-wh") && race && !competed) {
                competed = true
                const conflict = await h.core.domain.commit(sid, { base: batch.base, author: { kind: "operator" }, records: [] })
                assert.ok(conflict.ok, "a genuine state-only competing commit remains allowed inside the window")
            }
            const result = await next(sid, batch)
            if (armed && batch.retire?.includes("region-wh")) attempts.push({ batch, result })
            return result
        } })
    try {
        await h.prepare(t.reading) // establish the actual valid S14 qualification first
        const launch = h.core.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
        launch.content[0].state.metadata.sessionID = "ses_p2_wrong_child"
        armed = true
        window = await holdFakeFloorWindow(h.core, h.owner.registration)
        await assert.doesNotReject(h.prepare(t.reading), "expected temporary refusal must not suspend the application or fail preRender")
        assert.equal(attempts.length, 1, "no immediate recovery retry")
        assert.deepEqual(attempts[0].result.rejected.map((item: any) => item.code), [race ? "stale-base" : "floor-window"])
        assert.equal(h.core.drive.status().status, "active")
        assert.ok(h.logs.some((message) => /withholding recovery deferred.*retrying next preparation/.test(message)))
        const deferred = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(deferred.records.find((entry) => entry.id === "region-wh" && !entry.retired))
        await window.close()
        await assert.doesNotReject(h.prepare(t.reading), "the retained dependency change must still be recognized next preparation")
        assert.equal(attempts.length, 2)
        assert.equal(attempts[1].result.ok, true)
        const final = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.equal(final.records.find((entry) => entry.id === "region-wh")!.retired?.reason, "owner")
        h.clearCalls(); await h.prepare(t.reading)
        assert.equal(h.calls.changes, 0, "successful recovery releases the now-unneeded S14 qualification")
    } finally { await window?.dispose(); await h.close(); binding() }
})

test("F2 withholding scope uses the full message/item/field key and excludes retired, masked and nonrecoverable entries", () => {
    const base = { id: "wh", kind: "replace" as const, field: "tool.output" as const, target,
        value: "notice", recoverable: true as const, meta } satisfies CoreRecord
    const key = withholdingKey(base)
    assert.notEqual(withholdingKey({ ...base, target: { ...target, messageID: id("other") } }), key)
    assert.notEqual(withholdingKey({ ...base, target: { ...target, callID: "call_other" } }), key)
    assert.notEqual(withholdingKey({ ...base, field: "tool.input", value: {}, recoverable: undefined }), key)
    const text = { ...base, field: "text" as const, target: { messageID: target.messageID } } satisfies CoreRecord
    assert.notEqual(withholdingKey(text), withholdingKey({ ...text, target: { ...text.target, ordinal: 0 } }))
    const entry = { record: base, meta } as CoreView["records"][number]
    assert.equal(liveWithholding(entry), true)
    for (const twin of [{ ...entry, masked: true }, { ...entry, retired: { rev: 1, reason: "owner" } },
        { ...entry, record: { ...base, recoverable: false } }, { ...entry, meta: { v: 2, kind: "tool" } }])
        assert.equal(liveWithholding(twin as typeof entry), false)
})

for (const unnormalized of [false, true])
test(`F2 old M2 producer no-digest fork recovery (${unnormalized ? "two forks before normalization" : "normalized generations"})`, async () => {
    const { t } = await regionWithholding(undefined, true)
    let parent = t.fake
    for (let generation = 1; generation <= 2; generation++) {
        const session = `ses_f2_old_${unnormalized}_${generation}` as typeof SESSION
        const copied = parent.drive.fork({ sessionID: session, eventID: `evt_old_${unnormalized}_${generation}`, through: 8 })
        const selected = createFake([], { sessionID: session, snapshot: copied.snapshot })
        await selected.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
        parent = selected
        if (unnormalized && generation === 1) continue
        const h = await harness(undefined, { sessionID: session, snapshot: selected.drive.snapshot() })
        try {
            await h.prepare()
            const view = await h.core.domain.view(session, { presented: false, boundary: "latest", bodies: true })
            const held = view.records.filter(liveWithholding)
            assert.equal(held.length, 1, "missing digest alone must not clear the copied accepted product")
            const locator = storedWithholdingRegion(held[0], session, view.fork)!
            assert.ok(locator)
            assert.equal(locator.original.parentSessionId, session)
            assert.equal(locator.original.parentMessageId, held[0].targets[0])
            assert.equal(locator.original.partId, `${held[0].targets[0]}#0`)
            assert.equal(locator.original.childSessionId, "ses_a7_native_child")
            assert.equal(decodeIcmV2State(view.state).stats.totalManageTokens, 0)
            assert.equal(h.owner.sessions.get(session)!.policy!.stats.totalManageTokens, 0)
            const shown = await h.core.domain.bodies(session, undefined, { presented: true, boundary: "latest" })
            assert.ok(JSON.stringify(shown).includes("ICM withheld this task return"))
            assert.equal(h.commits.filter((batch) => batch.records.some((r) => (r.meta as any)?.kind === "withholding")).length, 1)
            const writes = h.commits.length
            h.clearCalls(); await h.prepare()
            assert.equal(h.commits.length, writes)
            assert.equal(h.policyReads(), 0)
            parent = h.core
        } finally { await h.close() }
    }
})

test("F2 no-digest same-session retention and present-wrong-digest rejection remain distinct", async () => {
    for (const badDigest of [false, true]) {
        const { t } = await regionWithholding(undefined, true)
        const original = (await t.fake.domain.view(SESSION, { presented: false, bodies: true })).records.find(liveWithholding)!
        if (badDigest) {
            await commit(t.fake, [], [original.id])
            await commit(t.fake, [{ ...original.record!, id: "wrong-digest", meta: { ...(original.meta as object), withholdingLocator: "0".repeat(64) } }])
        }
        const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading })
        try {
            await h.prepare(t.reading)
            const view = await h.core.domain.view(SESSION, { presented: false, bodies: true })
            assert.equal(view.records.filter(liveWithholding).length, badDigest ? 0 : 1)
            assert.equal(decodeIcmV2State(view.state).stats.totalManageTokens, 0)
        } finally { await h.close() }
    }
})

test("F2 same-session locator disagreement is not repaired merely because a fork exists", async () => {
    for (const field of ["parentMessageId", "partId"] as const) for (const noDigest of [false, true]) {
        const { t } = await regionWithholding((entry) => { entry[field] = `wrong_${field}` }, false, noDigest)
        const view = await t.fake.domain.view(SESSION, { presented: false, bodies: true })
        const entry = view.records.find(liveWithholding)!
        assert.equal(storedWithholdingRegion(entry, SESSION, { parent: "ses_parent" as typeof SESSION, through: 8 }), undefined)
    }
})

test("F2 pre-enrollment native checkpoint model switch clears only the excluded WH parent", async () => {
    const t = await fixture("withholding", "old raw evidence ".repeat(1200))
    // The checkpoint is INITIAL history, before this Core's first registration.
    // A foreign model expands it, so ICM can manage the older body. Switching to
    // its matching model selects the native window without creating a checkpoint
    // under an owner. This is C0 composition, not a native compaction runner.
    const core = createFake([...t.fake.drive.snapshot().rows,
        { seq: 10, message: decodeRow({ id: id("native-cut"), type: "compaction", status: "completed", reason: "manual",
            model: t.f.model, summary: "native fallback summary", native: { messages: [{ role: "user", content: [{ type: "text", text: "native window" }] }] }, time: { created: 1000 } }) }],
        { sessionID: SESSION })
    const foreign = { ...t.f.model, id: `${t.f.model.id}-expanded` as typeof t.f.model.id }
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll({ ...facts(), model: foreign, apiModelID: foreign.id })
    assert.equal((await core.domain.view(SESSION, { presented: false, boundary: foreign })).population!.boundary, 0)
    assert.ok((await core.domain.bodies(SESSION, undefined, { presented: true, boundary: foreign })).some((row) => row.id === target.messageID))
    await commit(core, [{ ...withheld("old-parent", "old notice"), meta: { v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: 5000, counter: "claude2" } }])
    core.drive.append(native(core.drive.snapshot().clock + 1, "current", [tool("call_current", "read")]))
    await commit(core, [{ id: "current-parent", kind: "replace", field: "tool.output", recoverable: true,
        value: "current notice", target: { messageID: id("current"), callID: "call_current" },
        meta: { v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: 5000, counter: "claude2" } }])
    assert.equal((await core.domain.view(SESSION, { presented: false, boundary: t.f.model })).population!.boundary, 10)
    const h = await harness(undefined, { snapshot: core.drive.snapshot() })
    try {
        await assert.doesNotReject(h.prepare(),
            "existing-WH population recovery must succeed without a post-cut usage scope")
        const earliest = await h.core.domain.view(SESSION, { presented: false, boundary: t.f.model, bodies: true })
        assert.ok(earliest.records.find((r) => r.id === "old-parent")?.retired,
            "existing-v1 clear policy applies before a post-cut usage scope exists")
        assert.ok(live(earliest, "current-parent"))
        assert.equal(decodeIcmV2State(earliest.state).stats.totalManageTokens, 0)
        assert.equal(h.owner.sessions.get(SESSION)!.policy!.contextAwareness.lastTokenCount, null)
        const head = await h.core.domain.view(SESSION, { presented: false })
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("post-cut-reading"), attempt: 0,
            revision: head.revision, boundary: t.f.model, request: { system: [], messages: [], tools: [] } as any })
        h.core.drive.append(native(h.core.drive.snapshot().clock + 1, "post-cut-reading", [{ type: "text", text: "post-cut result" }], {
            tokens: { input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }))
        h.core.drive.reading({ assistantMessageID: id("post-cut-reading"), tokens: { input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
        const reading = (await h.core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("post-cut-reading"))!
        assert.ok(reading)
        await h.prepare(reading)
        const view = await h.core.domain.view(SESSION, { presented: false, boundary: t.f.model, bodies: true })
        assert.equal(view.population!.boundary, 10)
        assert.ok(view.records.find((r) => r.id === "old-parent")?.retired)
        assert.ok(live(view, "current-parent"))
        assert.equal(decodeIcmV2State(view.state).stats.totalManageTokens, 0)
    } finally { await h.close() }
})

test("F2 source-executed v1 importer and ordinary identical sentinel do not invent a native compacted flag", async () => {
    const pin = "bd805d32c492b961c696816d11647391181ca69a"
    const source = execFileSync("git", ["show", `${pin}:packages/core/src/database/v1-migration.bun.ts`],
        { cwd: hostRepo(), encoding: "utf8" })
    const { migrateTool } = sourceFunctions(source, ["migrateTool"], {})
    const part = { callID: "call_body", tool: "read", state: { status: "completed", input: {}, metadata: {},
        output: "[Old tool result content cleared]", time: { start: 100, end: 101 } } }
    const ordinary = migrateTool(part, 0), compacted = migrateTool({ ...part, state: { ...part.state,
        output: "erased source must never return", time: { ...part.state.time, compacted: 102 } } }, 0)
    assert.deepEqual(compacted, ordinary, "the actual importer discards the old per-tool compaction marker")
    for (const nativeTool of [compacted, ordinary]) {
        const t = await fixture("withholding")
        const body = t.fake.drive.snapshot().rows.find((r) => r.seq === 1)!.message as any
        body.content = [nativeTool]
        await commit(t.fake, [{ ...withheld("sentinel", "recoverable notice"), meta: {
            v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: 5000, counter: "claude2" } }])
        const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading })
        try {
            await h.prepare(t.reading)
            const view = await h.core.domain.view(SESSION, { presented: false, bodies: true })
            assert.ok(live(view, "sentinel"), "sentinel bytes alone are not a clear intent")
            const mapped = mapRows(SESSION, (await h.core.domain.bodies(SESSION, undefined, { presented: false })) as unknown as StoredRow[], view.rows)
            const mappedTool = mapped.messages.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.callID === "call_body") as any
            assert.ok(mappedTool)
            assert.equal(mappedTool.state.time.compacted, undefined)
            assert.equal(JSON.stringify(mapped.messages).includes("erased source must never return"), false)
        } finally { await h.close() }
    }
})

for (const field of ["parentSessionId", "parentMessageId", "partId", "region", "childSessionId"] as const) for (const noDigest of [false, true])
test(`F2 original region locator is independent of fresh classification: ${field}${noDigest ? " (no digest)" : ""}`, async () => {
    const { t } = await regionWithholding((entry) => { entry[field] = field === "region" ? "task_error" : `wrong_${field}` }, false, noDigest)
    const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading })
    try {
        await h.prepare(t.reading)
        assert.equal(h.commits.filter((batch) => batch.retire?.includes("region-wh")).length, 1)
        assert.equal(h.owner.sessions.get(SESSION)!.policy!.stats.totalManageTokens, 0)
    } finally { await h.close() }
})

test("F2 valid region survives cold load, unrelated S14 changes, and an unchanged record clock; changed launch invalidates it", async () => {
    const { t } = await regionWithholding()
    const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading })
    try {
        await h.prepare(t.reading)
        assert.equal(h.commits.some((batch) => batch.retire?.includes("region-wh")), false, "restart is not clear intent")
        h.clearCalls()
        h.core.drive.append(later(20))
        await h.prepare(t.reading)
        assert.equal(h.policyReads(), 0); assert.equal(h.calls.changes, 1)
        const before = await h.core.domain.view(SESSION, { presented: false })
        const launch = h.core.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
        launch.content[0].state.metadata.sessionID = "ses_other_child"
        assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, before.revision,
            "raw correlation drift does not need a Core presentation revision")
        await h.prepare(t.reading)
        assert.equal(h.commits.filter((batch) => batch.retire?.includes("region-wh")).length, 1)
    } finally { await h.close() }
})

for (const rowIndex of [false, true])
for (const at of ["fence", "pre-decision"] as const)
test(`F2 S14 dependency fence: a correlation restored ${at === "fence" ? "at the pre-retirement fence rejects the obsolete clear before Core" : "before the plan is absorbed, with no retirement"} (index ${rowIndex ? "on" : "off"})`, async () => {
    const { t } = await regionWithholding()
    const source = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
    source.content[0].state.metadata.sessionID = "ses_wrong_at_first_read"
    let restored = false, armed = at === "pre-decision"
    const restore = () => {
        const launch = h.core.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
        launch.content[0].state.metadata.sessionID = "ses_a7_native_child"
        restored = true
    }
    // Pre-decision: R-89's first observation (its capture, or the stock host's whole-history pull) has
    // happened; the correlation is restored before its read, so the plan never sees the invalid state.
    const afterFirstObservation = () => { if (armed) { armed = false; restore() } }
    const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex,
        wrapChanges: (next) => async (input) => { const value = await next(input); if (!rowIndex && input.after === undefined) afterFirstObservation(); return value },
        wrapChangesRevision: (next) => async (input) => { const value = await next(input); afterFirstObservation(); return value },
    })
    try {
        if (at === "fence") {
            // The boundary R-89's fence protects: the invalid-state retirement plan exists and is about to dispatch.
            plantPublicationFenceForTests(restore)
            await assert.rejects(h.prepare(t.reading), /dependencies changed/)
            assert.equal(restored, true)
            assert.equal(h.commits.length, 0, "the obsolete clear never reaches Core")
            assert.equal(h.owner.sessions.size, 0)
            await h.prepare(t.reading)
        } else {
            await assert.doesNotReject(h.prepare(t.reading), "a change observed before planning is absorbed, never refused")
            assert.equal(restored, true)
        }
        assert.equal(h.commits.some((batch) => batch.retire?.includes("region-wh")), false, "the region stays withheld")
        assert.ok(h.owner.sessions.get(SESSION))
    } finally { plantPublicationFenceForTests(undefined); await h.close() }
})
test("R89 dispatch boundary: final publication fence follows AP evidence with no intervening await", () => {
    const source = readFileSync(new URL("../lib/host/v2/records/compile.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    const valid = (text: string) => {
        const file = ts.createSourceFile("compile.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
        let body: ts.Block | undefined
        file.forEachChild((node) => {
            if (ts.isFunctionDeclaration(node) && node.name?.text === "writeFinishedGraph") body = node.body
        })
        assert.ok(body)
        const awaits: ts.AwaitExpression[] = []
        const visit = (node: ts.Node) => { if (ts.isAwaitExpression(node)) awaits.push(node); node.forEachChild(visit) }
        visit(body)
        const one = (name: string) => {
            const found = awaits.filter((node) => ts.isCallExpression(node.expression) && node.expression.expression.getText(file) === name)
            assert.equal(found.length, 1, name)
            return found[0].getStart(file)
        }
        const ap = one("prepareAppliedCallRestore"), fence = one("options.beforeCommit"), dispatch = one("core.commit")
        return ap < fence && fence < dispatch && !awaits.some((node) => node.getStart(file) > fence && node.getStart(file) < dispatch)
    }
    assert.equal(valid(source), true)
    const moved = source.replace("    await options.beforeCommit?.()\n", "").replace(
        "        restoredInputs = await prepareAppliedCallRestore", "        await options.beforeCommit?.()\n        restoredInputs = await prepareAppliedCallRestore")
    assert.notEqual(moved, source)
    assert.equal(valid(moved), false, "the same real function with the fence before its AP await must fail")
})

// Participant cases: native early-answer shape plus contract-mutable metadata,
// not a claim that the present native worker removes reply or rewrites history.
for (const { tier0, restoreDuringValue, field } of [
    ...[false, true].flatMap((tier0) => [false, true].map((restoreDuringValue) => ({ tier0, restoreDuringValue, field: "child" }))),
    ...["description", "status", "receipt"].flatMap((field) => [false, true].map((restoreDuringValue) => ({ tier0: false, restoreDuringValue, field }))),
    ...["participant-child", "participant-reservation"].flatMap((field) => [false, true].flatMap((tier0) => [false, true].map((restoreDuringValue) => ({ tier0, restoreDuringValue, field })))),
])
test(`R89 publication ${tier0 ? "real T0" : "public execute"}${field === "description" ? " callback description" : field === "child" ? "" : ` launch ${field}`}: ${restoreDuringValue ? "same-head correlation restoration refuses obsolete clear" : "stable invalid correlation commits"}`, async () => {
    const participant = field === "participant-child" ? "child" : field === "participant-reservation" ? "reservation" : undefined
    const binding = setHostToolBinding(V2_HOST_BINDING), { t } = await regionWithholding(undefined, false, false, participant)
    const launchSource = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
    launchSource.content.push(tool("call_r89_unrelated", "read")) // absent raw metadata maps to SDK {}, but is not a launch dependency
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    const barrier = new Promise<void>((resolve) => { release = resolve })
    let participantChanged = false, returnedParticipant = false, returnedUnrelated = false
    const h = await harness((config) => {
        config.contextAwareness.overflowProtection.safetyMargin = 0
        config.contextAwareness.overflowProtection.operationalRoom = 0
    }, { snapshot: t.fake.drive.snapshot(), reading: t.reading,
        wrapChanges: (next) => async (input) => {
            const result = await next(input)
            if (result.entries.some(({ message }) => message.id === id("stage") &&
                (message.metadata as any)?.unrelatedToWhProof === true)) returnedUnrelated = true
            if (!participantChanged) return result
            // Native S14 returns the updated CURRENT row even for A -> B -> A.
            // Extend this hash-net protocol double with that actual edit event;
            // the new witness must not depend on its empty-net-delta behavior.
            const actual = h.core.drive.snapshot().rows.find((row) => row.message.id === id("early"))!
            returnedParticipant = true; participantChanged = false
            return { ...result, entries: [...result.entries.filter((row) => row.message.id !== actual.message.id), actual] }
        } })
    let seen = false, registration: Awaited<ReturnType<typeof h.context.register>> | undefined
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(SESSION)!, state = entry.policy!
        state.contextAwareness.managementPhaseActive = true
        await observeTestReadingRequest(state, t.reading.assistantMessageID, {
            providerId: f.model.providerID, modelId: f.model.id, apiModelId: f.apiModelID })
        const currentFacts = await h.prepare(t.reading, { ...f.capacity, input: 1000, ceiling: 1000 })
        const fixedOperands = () => h.core.drive.snapshot().rows.filter((row) =>
            row.message.id === id("callback") || row.message.id === id("launch")).map((row) => row.message)
        const originalOperands = participant ? structuredClone(fixedOperands()) : undefined
        const converted = () => {
            const presented = h.core.drive.present({}, f.model)
            const value = loadA3HostConversion().convert(presented.rows.map((row) => row.message),
                h.core.drive.snapshot().rows.map((row) => row.message), presented.labels, f.model)
            return { ...value, request: { messages: value.messages, system: [], tools: [] } as unknown as Parameters<typeof h.services.accounting.project>[0]["request"] }
        }
        const initial = converted()
        const frameFacts = { ...currentFacts, revision: entry.accounting!.expectedRevision,
            assistantMessageID: id("r89_request"), attempt: 0, request: initial.request, sources: initial.sources }
        await h.services.accounting.project(frameFacts)
        const changeLaunch = (child: string) => {
            if (participant) {
                const early = h.core.drive.snapshot().rows.find((row) => row.message.id === id("early"))!.message as any
                if (child === "ses_a7_native_child") early.metadata.reply = id("early-answer")
                else {
                    delete early.metadata.reply
                    if (participant === "reservation") early.metadata.childID = "ses_other_exact_claim"
                }
                participantChanged = true
                return early
            }
            if (field === "description") {
                const callback = h.core.drive.snapshot().rows.find((row) => row.message.id === id("callback"))!.message as any
                callback.description = child === "ses_a7_native_child" ? "native work" : "wrong native description"
                return callback
            }
            const launch = h.core.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
            const metadata = launch.content[0].state.metadata
            if (field === "status") metadata.status = child === "ses_a7_native_child" ? "running" : "completed"
            else if (field === "receipt") {
                if (child === "ses_a7_native_child") delete metadata.receipt
                else metadata.receipt = "joined-async"
            } else metadata.sessionID = child
            return launch
        }
        changeLaunch("ses_invalid_before_writer")
        const pause = async (input: Parameters<typeof h.services.accounting.valueApplication>[0]) => {
            assert.ok(input.finished.withholding?.rawRetire?.includes("region-wh"), "genuine raw-dependent WH retirement candidate")
            if (participant) {
                const outcomes = classifyAsyncCallbacks(input.basis.mapped.messages)
                assert.equal(outcomes.get(id("callback"))?.kind, "not-classified")
                assert.equal(outcomes.get(id("early"))?.kind, participant === "child" ? "classified" : "not-classified",
                    "the early row consumes the child-only launch or reserves the exact claim without consuming it")
                if (participant === "reservation") assert.equal((outcomes.get(id("early")) as any)?.reason, "callback-source-mismatch")
            }
            seen = true; entered(); await barrier
        }
        const bridge = recordsToolBridge(h.context, () => entry, h.config, h.logger, {
            select: h.services.select, publicationFence: h.services.publicationFence,
            valueApplication: async (input) => { await pause(input); return h.services.accounting.valueApplication(input) },
            revalue: h.services.accounting.revalue, applied: h.services.accounting.applied,
        })
        const context: ManageToolContext = { client: { session: { messages: async () => { throw new Error("unexpected SDK history") },
            prompt: async () => {} } } as any, getState: () => state, logger: h.logger, config: h.config,
            workingDirectory: "", ...bridge }
        const toolContext = (name: string, callID: string) => ({ sessionID: SESSION, messageID: id(name), callID,
            agent: "build", directory: "", worktree: "", abort: new AbortController().signal, metadata() {}, ask: async () => {} }) as any
        await bridge.readPolicyView(SESSION)
        const ref = [...state.manageableIdMap].find(([, call]) => call === "call_body")?.[0]
        assert.ok(ref)
        const args = { targets: [{ id: ref, distillation: "retained R89 evidence" }] }
        const stageSeq = h.core.drive.snapshot().clock + 1
        h.core.drive.append(native(stageSeq, "r89_stage", [tool("call_r89_stage", "extract-distill", args)]))
        assert.match(String(await createDistillTool(context).execute(args, toolContext("r89_stage", "call_r89_stage"))), /Queued/)
        const op = state.stagedOps[0], stats = structuredClone(state.stats), graph = structuredClone(state.outputAuthority)
        const before = await h.context.view(SESSION, { presented: false, bodies: true })
        frameFacts.revision = before.revision
        const beforeExecute = h.core.drive.snapshot(), executeSeq = beforeExecute.clock + 1
        const tailSeq = eligibleFloorTail(beforeExecute.rows)
        const sent = converted()
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("r89_execute"), attempt: 0,
            revision: before.revision, boundary: f.model, request: sent.request })
        h.core.drive.append(native(executeSeq, "r89_execute", [{ ...tool("call_r89_execute", "execute-management"),
            state: { status: "running", input: {}, metadata: {} }, time: { created: executeSeq * 100 } }], { time: { created: executeSeq * 100 } }))
        const projected = await h.services.accounting.project({ ...frameFacts, assistantMessageID: id("r89_execute"),
            request: sent.request, sources: sent.sources })
        let run: Promise<unknown>
        if (tier0) {
            const floor = createIcmV2Floor({ ...h.services.accounting, context: h.context, getSlot: () => entry,
                config: h.config, logger: h.logger, now: () => 0, publicationFence: h.services.publicationFence,
                valueFloorApplication: async (input, ...rest) => { await pause(input); return h.services.accounting.valueFloorApplication(input, ...rest) } })
            registration = await h.context.register({ ...h.owner.registration, hooks: { ...h.owner.registration.hooks, floor: floor.floor } })
            assert.ok(projected.overTrigger && projected.figure > currentFacts.capacity.input)
            run = h.core.drive.floor({ sessionID: SESSION, revision: before.revision, projected: projected.figure,
                tailSeq, mode: "prepare" })
        } else run = createExecuteTool(context).execute({}, toolContext("r89_execute", "call_r89_execute"))
        await Promise.race([waiting, run.then(() => assert.fail("writer never reached the real valuer: " + h.logs.join("; ")),
            (error) => assert.fail("writer refused before the real valuer: " + String(error) + " " + error?.detail))])
        assert.equal(seen, true)
        if (restoreDuringValue) {
            changeLaunch("ses_a7_native_child")
            const actual = h.core.drive.snapshot().rows.find((row) => row.message.id === id(participant ? "early" : field === "description" ? "callback" : "launch"))!.message as any
            if (participant) {
                assert.equal(asyncCallbackOf(actual), undefined, "the previously participating row lost current recognition")
                const view = await h.context.view(SESSION, { presented: false })
                const mapped = mapRows(SESSION, h.core.drive.snapshot().rows.map((row) => row.message) as unknown as StoredRow[], view.rows)
                assert.equal(classifyAsyncCallbacks(mapped.messages).get(id("callback"))?.kind, "classified",
                    "restoring reply makes the original withheld final return valid again")
            } else {
                assert.equal(field === "description" ? actual.description : actual.content[0].state.metadata.sessionID,
                    field === "description" ? "native work" : "ses_a7_native_child", "update the actual current stored row, not a detached earlier snapshot")
                if (field !== "description") assert.equal(asyncLaunchOf(actual.content[0])?.childID, "ses_a7_native_child",
                    "the actual native receipt is again a qualified launch, including status and receipt exclusions")
            }
        } else if (participant) {
            const unrelated = h.core.drive.snapshot().rows.find((row) => row.message.id === id("stage"))!.message as any
            unrelated.metadata = { ...unrelated.metadata, unrelatedToWhProof: true }
        }
        assert.equal((await h.context.view(SESSION, { presented: false })).revision, before.revision,
            "actual raw metadata edit leaves the Core presentation revision unchanged")
        release()
        try { await run } catch (error) {
            if (!restoreDuringValue || tier0) assert.fail(String(error) + " " + (error as any)?.detail)
            assert.ok(error instanceof CorePreInstallRefusal)
            assert.match(error.detail, /dependencies changed/)
        }
        const after = await h.context.view(SESSION, { presented: false, bodies: true })
        if (participant) {
            assert.equal(returnedParticipant, true, "the fence actually received the current early row, not an empty fake delta")
            assert.deepEqual(fixedOperands(), originalOperands, "the target and launch, including raw F and their metadata, never changed")
        }
        if (restoreDuringValue) {
            assert.ok(after.records.find((entry) => entry.id === "region-wh" && !entry.retired))
            assert.equal(state.stagedOps[0], op, "same pending queue object remains usable")
            assert.deepEqual(state.stats, stats)
            assert.deepEqual(state.outputAuthority, graph)
            assert.equal(h.commits.some((batch) => batch.retire?.includes("region-wh")), false)
            if (participant) { await h.prepare(t.reading); assert.equal(state.stagedOps[0], op) }
        } else {
            if (participant) assert.equal(returnedUnrelated, true,
                "stable consumption/reservation still commits when the same fence reports an unrelated metadata edit")
            assert.ok(after.records.find((entry) => entry.id === "region-wh")?.retired)
            if (!tier0) assert.equal(state.stagedOps.length, 0)
            else {
                await h.services.preRender({ ...f, revision: after.revision })
                assert.equal(state.stagedOps.length, 0, "real own-ID/delta proof installs the accepted T0")
            }
        }
    } finally { release?.(); await registration?.dispose(); await h.close(); binding() }
})

test("R89 dedicated initial delta: a launch lost before the raw read cannot reuse the earlier valid cursor", async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING), { t } = await regionWithholding()
    const core = createFake([], { sessionID: SESSION, snapshot: t.fake.drive.snapshot() })
    const status = (value: string) => {
        const source = core.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
        source.content[0].state.metadata.status = value
    }
    let armed = false, invalidated = false, valued = false, adopted = false, polls = 0
    const h = await harness(undefined, { core, reading: t.reading,
        wrapBodies: (next) => async (...args) => {
            if (armed && !invalidated) { invalidated = true; status("completed") }
            return next(...args)
        } })
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(SESSION)!
        const before = await h.context.view(SESSION, { presented: false, bodies: true })
        const recovery = createWithholdingRecovery({ context: h.context, config: h.config, logger: h.logger,
            getSlot: () => entry, changes: createS14Fixture(() => core.drive.snapshot().rows, () => { polls++ }),
            value: async (...args) => {
                assert.ok(args[3].rawRetire?.includes("region-wh"), "actual invalid raw basis, after the valid initial S14 observation")
                valued = true; status("running")
                return h.services.accounting.valueRecovery(...args)
            }, changed: () => { adopted = true } })
        armed = true
        await assert.rejects(recovery.run(f), /dependencies changed/)
        recovery.dispose()
        assert.ok(invalidated && valued)
        assert.equal(polls, 2, "one initial delta and the same single final fence, not an extra poll")
        assert.equal(adopted, false)
        const after = await h.context.view(SESSION, { presented: false, bodies: true })
        assert.equal(after.revision, before.revision)
        assert.ok(after.records.find((record) => record.id === "region-wh" && !record.retired))
    } finally { await h.close(); binding() }
})

for (const restoreDuringFence of [false, true])
test(`R89 fork raw fallback: ${restoreDuringFence ? "same-head valid correlation refuses obsolete orphan retirement" : "stable absent correlation retires"}`, async () => {
    const { t } = await regionWithholding()
    const session = `ses_r89_fork_${restoreDuringFence}` as typeof SESSION
    const copied = t.fake.drive.fork({ sessionID: session, eventID: `evt_r89_fork_${restoreDuringFence}`, through: 8 })
    const core = createFake([], { sessionID: session, snapshot: copied.snapshot })
    const change = (child: string) => {
        const source = core.drive.snapshot().rows.find((row) => row.message.type === "assistant" &&
            row.message.content.some((part) => part.type === "tool" && part.id === "call_native"))!.message as any
        source.content.find((part: any) => part.id === "call_native").state.metadata.sessionID = child
    }
    change("ses_wrong_fork_child")
    let polls = 0
    const h = await harness(undefined, { sessionID: session, core,
        wrapChanges: (next) => (input) => {
            if (++polls === 1 && restoreDuringFence) change("ses_a7_native_child")
            return next(input)
        } })
    try {
        const before = await core.domain.view(session, { presented: false, bodies: true })
        const original = before.records.find(liveWithholding)!
        assert.ok(original && !(original.meta as any)?.region?.launchSeq, "genuine opaque legacy provenance, not an immutable launch-seq case")
        if (restoreDuringFence) {
            await assert.rejects(h.prepare(), /dependencies changed/)
            assert.equal((await core.domain.view(session, { presented: false })).revision, before.revision)
            assert.equal(h.commits.length, 0)
            await h.prepare()
            assert.equal(h.owner.sessions.size, 1, "refusal leaves the next genuine preparation usable")
        } else {
            await h.prepare()
            const after = await core.domain.view(session, { presented: false, bodies: true })
            assert.ok(after.records.find((entry) => entry.id === original.id)?.retired)
            assert.ok(polls > 0)
        }
    } finally { await h.close() }
})

test("R89 S14 reset rebuilds the live-WH metadata baseline once, then returns to one quiet delta", async () => {
    const { t } = await regionWithholding()
    let reset = false
    const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading,
        wrapChanges: (next) => (input) => next(reset ? (reset = false, { ...input, after: "expired-cursor" }) : input),
    })
    try {
        await h.prepare(t.reading)
        const head = (await h.core.domain.view(SESSION, { presented: false })).revision, writes = h.commits.length
        h.clearCalls(); reset = true
        await h.prepare(t.reading)
        assert.equal(h.calls.changes, 1, "a reset does not open a second per-preparation delta poll")
        assert.ok(h.policyReads() > 0, "the real S14 fixture's reset replaces, rather than trusts, the prior metadata baseline")
        assert.equal(h.commits.length, writes)
        assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, head)
        h.clearCalls(); await h.prepare(t.reading)
        assert.equal(h.calls.changes, 1)
        assert.equal(h.policyReads(), 0, "the rebuilt cursor/dependencies qualify the next unchanged preparation")
        assert.equal(h.commits.length, writes)
    } finally { await h.close() }
})

test("F2 real cold forks remap parent recovery coordinates, retain the subagent ID, and never return the raw callback", async () => {
    const { t } = await regionWithholding()
    let parent = t.fake
    for (let generation = 1; generation <= 2; generation++) {
        const session = `ses_f2_region_${generation}` as typeof SESSION
        const copied = parent.drive.fork({ sessionID: session, eventID: `evt_f2_region_${generation}`, through: 8 })
        const h = await harness(undefined, { sessionID: session, snapshot: copied.snapshot })
        try {
            await h.prepare()
            const view = await h.core.domain.view(session, { presented: false, bodies: true, boundary: "latest" })
            const held = view.records.filter((entry) => !entry.retired && !entry.masked && (entry.meta as any)?.kind === "withholding")
            assert.equal(held.length, 1)
            const locator = storedWithholdingRegion(held[0], session, view.fork)!
            assert.ok(locator)
            assert.equal(locator.original.parentSessionId, session, "the newly stored notice itself names the child")
            assert.equal(locator.original.childSessionId, "ses_a7_native_child")
            assert.equal(locator.original.parentMessageId, held[0].targets[0])
            assert.equal(locator.original.partId, `${held[0].targets[0]}#0`)
            const presented = await h.core.domain.bodies(session, undefined, { presented: true, boundary: "latest" })
            assert.ok((presented.find((row) => row.id === held[0].targets[0]) as any).text.includes("[ICM withheld this task return"))
            assert.equal(h.commits.filter((batch) => batch.records.some((record) => (record.meta as any)?.kind === "withholding")).length, 1)
            const writes = h.commits.length
            h.clearCalls(); await h.prepare()
            assert.equal(h.commits.length, writes); assert.equal(h.policyReads(), 0); assert.equal(h.calls.changes, 1)
            parent = h.core
        } finally { await h.close() }
    }
})

// ---- Cost fix S2: R-89's capture-first first pull (R-93 fold; recheck 2 item 5) ----
/** Counts R-89/S2 pulls: whole-history baselines (no cursor) versus cursor deltas. */
function pullCounter() {
    const seen = { full: 0, cursor: 0 }
    return { seen, wrap: (next: (input: { sessionID: any; after?: string }) => Promise<any>) => async (input: { sessionID: any; after?: string }) => {
        if (input.after === undefined) seen.full++; else seen.cursor++
        return next(input)
    } }
}
test("S2 R89 first pull: Core's capture seam replaces the whole-history baseline; a stock host keeps the full pull", async () => {
    for (const rowIndex of [true, false]) {
        const { t } = await regionWithholding()
        const pulls = pullCounter()
        const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex, wrapChanges: pulls.wrap as any })
        try {
            await h.prepare(t.reading)
            if (rowIndex) {
                assert.equal(pulls.seen.full, 0, "no pull without a cursor: the first baseline reads no history")
                assert.ok(h.s14.captures >= 1, "the capture-only revision took its place")
            } else assert.equal(pulls.seen.full, 1, "stock host (no changesRevision): the old full first pull")
            const full = pulls.seen.full
            h.clearCalls()
            await h.prepare(t.reading)
            assert.equal(h.policyReads(), 0, "the captured qualification keeps the next unchanged preparation quiet")
            assert.equal(pulls.seen.full, full)
        } finally { await h.close() }
    }
})

for (const change of ["dependency update", "affecting insert", "unrelated insert"] as const)
    test(`S2 R89 first pull: a ${change} between the capture and the dependency read is redelivered by the captured cursor`, async () => {
        const { t } = await regionWithholding()
        let captures = 0
        const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex: true,
            wrapChangesRevision: (next) => async (input) => {
                const value = await next(input)
                // The first capture is R-89's own (withholding runs before the restore selection); the
                // second is the index build inside R-89's read, before its census: so the change lands
                // between R-89's capture and its dependency read.
                if (++captures === 2) {
                    if (change === "dependency update") {
                        const callback = h.core.drive.snapshot().rows.find((row) => row.message.id === id("callback"))!.message as any
                        callback.description = "native work, revised"
                    } else h.core.drive.append({ seq: h.core.drive.snapshot().clock + 1, message: decodeRow(change === "affecting insert"
                        ? { id: id("callback_more"), type: "synthetic", time: { created: 900 }, text: envelope("more"), description: "native work",
                            metadata: { source: "subagent", childID: "ses_a7_native_child", state: "completed" } }
                        : { id: id("unrelated"), type: "user", time: { created: 900 }, text: "an unrelated prompt" }) })
                }
                return value
            } })
        try {
            // A dependency changed after the capture is in the fence's delta even though the read saw it:
            // the fence refuses (retry from fresh evidence), as the old full first pull's fence did.
            const first = await h.prepare(t.reading).then(() => "ok", (error) => String(error))
            if (change === "dependency update") assert.ok(first === "ok" || /dependencies changed/.test(first), first)
            else assert.equal(first, "ok")
            assert.equal(captures, 2, "R-89 captured its own revision")
            h.clearCalls()
            await h.prepare(t.reading)
            if (change === "unrelated insert") assert.equal(h.calls.view, 0, "an unrelated row leaves the qualification quiet")
            else assert.ok(h.calls.view > 0, "the captured cursor redelivered the change, and R-89 requalified")
            h.clearCalls()
            await h.prepare(t.reading)
            assert.equal(h.calls.view, 0, "requalified once, then quiet")
        } finally { await h.close() }
    })

test("S2 R89 first pull: a lagging index (an old omitted row gained a task launch before R-89's capture) serves R-89 the fresh row; R-89 decides as the full read does", async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING)
    const outcomes: unknown[] = []
    try {
        for (const rowIndex of [true, false]) {
            const { t, original } = await regionWithholding()
            const body = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("body"))!
            // No live withholding yet, so the index is built by an earlier management render, not by R-89.
            await commit(t.fake, [], ["region-wh"])
            // The old row is omitted, so a stale skeleton would be served unless the index catches up.
            await commit(t.fake, [{ id: "s2-old-omit", kind: "omit", intervals: [{ lo: body.seq, hi: body.seq }], meta: { v: 2, kind: "floor" } } as CoreRecord])
            const demanded: string[][] = []
            let mutated = false
            const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex,
                wrapBodies: (next) => async (...args) => { if (args[1] && mutated) demanded.push([...args[1]]); return next(...args) } })
            try {
                const f = await h.prepare(t.reading), entry = h.owner.sessions.get(f.sessionID)!
                entry.policy!.contextAwareness.managementPhaseActive = true
                const event = h.event("s2_render")
                observeManagementTools(event, entry.policy!, h.config)
                await h.services.reconcile(event, f, entry, { isNewTurn: false })
                entry.policy!.contextAwareness.managementPhaseActive = false
                // Cold fix: that render queued the lazy build; await it.
                if (rowIndex) await h.services.rowIndex!.pending(SESSION)
                if (rowIndex) assert.equal(h.services.rowIndex!.entries(SESSION)!.get(id("body"))!.toolDemand, false, "the index exists, built before the change")
                // Lagging index: the old omitted row gains a native task launch after the index's last refresh.
                const old = h.core.drive.snapshot().rows.find((row) => row.message.id === id("body"))!.message as any
                const launch = tool("call_s2_late_launch", "subagent")
                ;(launch.state as any).metadata = { status: "running", sessionID: "ses_a7_native_child" }
                old.content.push(launch)
                mutated = true
                // Withholding becomes live: the next preparation is R-89's first pull (no cursor).
                const before = h.commits.length
                await commit(h.core, [{ id: "region-wh2", kind: "replace", target: { messageID: id("callback") }, field: "text", recoverable: true,
                    value: envelope(buildOverflowRegionReplacementNotice(original)), meta: { v: 2, kind: "withholding", tier: "storage-only",
                        withheldTokens: original.estimatedTokens, counter: activeOrdinaryCounter(t.slot.policy!).profileId,
                        withholdingLocator: withholdingLocatorDigest(original) } }])
                await h.prepare(t.reading)
                if (rowIndex) {
                    assert.ok(h.s14.captures >= 2, "R-89's first pull captured instead of reading the whole history")
                    assert.ok(demanded.some((list) => list.includes(id("body"))), "the changed old row's fresh body reached R-89's read")
                    assert.equal(h.services.rowIndex!.entries(SESSION)!.get(id("body"))!.toolDemand, true, "the index caught up before serving R-89")
                    assert.equal(h.services.rowIndex!.stats().fallbacks, 0)
                }
                h.clearCalls()
                await h.prepare(t.reading)
                outcomes.push({ commits: h.commits.slice(before).map((batch) => ({ records: batch.records.map((record) => record.id), retire: batch.retire ?? [] })),
                    quietAfter: h.policyReads() })
            } finally { await h.close() }
        }
        assert.deepEqual(outcomes[0], outcomes[1], "R-89's decisions with the lagging index equal the full read's")
    } finally { binding() }
})

test("S2 R89 first pull: launch rows outside the dependencies are stamped, so the publication fence keeps its cursor", async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING)
    const { t } = await regionWithholding()
    // The region's own launch is invalid at the read, so recovery retires the region (a raw publication).
    const source = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any
    source.content[0].state.metadata.sessionID = "ses_wrong_at_first_read"
    // An unrelated live launch elsewhere: in the launch set, never in the region's dependencies.
    const reading = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("reading"))!.message as any
    const other = tool("call_other_launch", "subagent")
    ;(other.state as any).metadata = { status: "running", sessionID: "ses_other_child", notificationID: id("other_callback") }
    reading.content.push(other)
    const pulls = pullCounter()
    const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex: true, wrapChanges: pulls.wrap as any })
    try {
        await h.prepare(t.reading)
        assert.ok(h.commits.some((batch) => batch.retire?.includes("region-wh")), "the obsolete region was retired")
        assert.equal(pulls.seen.full, 0, "the fence pulled from the captured cursor: no reset for the unrelated launch")
    } finally { await h.close(); binding() }
})

for (const mode of ["thrown-miss", "ordinary", "none"] as const)
    test(`S2 F2 withholding consumer: ${mode === "thrown-miss" ? "a late miss before the no-retirement qualification discards it and re-runs once on a full read" : mode === "ordinary" ? "an ordinary error with no miss propagates" : "no miss, no retry"}`, async () => {
        const { t } = await regionWithholding()
        const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex: true })
        await h.primeIndex() // cold fix: an earlier management-state action published the index
        let armed = mode !== "none", reached = false
        plantLateReadForTests((consumer) => {
            if (consumer !== "withholding" || !armed) return
            armed = false; reached = true
            if (mode === "ordinary") throw new Error("ordinary withholding failure")
            throw new IcmV2UnloadedBody(id("callback"), "text") // a strict consumer read of an unloaded leaf
        })
        try {
            if (mode === "ordinary") {
                await assert.rejects(h.prepare(t.reading), /ordinary withholding failure/)
                assert.equal(h.services.rowIndex!.stats().fallbacks, 0, "no miss: not converted into a fallback")
                return
            }
            await assert.doesNotReject(h.prepare(t.reading))
            assert.equal(reached, mode === "thrown-miss")
            assert.equal(h.services.rowIndex!.stats().fallbacks, mode === "thrown-miss" ? 1 : 0)
            assert.equal(h.commits.some((batch) => batch.retire?.includes("region-wh")), false, "the valid region stays withheld")
            h.clearCalls()
            await h.prepare(t.reading)
            assert.equal(h.calls.view, 0, "the qualification the full-read re-run installed keeps the next preparation quiet")
        } finally { plantLateReadForTests(undefined); await h.close() }
    })
test("S2 recheck B1: F5's physical-baseline fallback takes a full policy read, so a late miss there can never reach the caller", async () => {
    // A held but unmapped dependency: a control row named by a competing launch for the region's child. The
    // classifier's operand closure connects it (async.ts callbackOperandClosure), so R-89's capture-first stamps
    // cannot prove it and the run falls back to the physical S14 baseline (RecoveryNeedsBaseline).
    const binding = setHostToolBinding(V2_HOST_BINDING)
    const outcomes = new Map<string, unknown>()
    try {
        for (const mode of ["none", "thrown-miss", "swallowed-miss", "ordinary"] as const) {
            const { t } = await regionWithholding()
            const seq = t.fake.drive.snapshot().clock + 1
            t.fake.drive.append({ seq, message: decodeRow({ id: id("sys_note"), type: "system", text: "a control row that maps to no message", time: { created: seq * 100 } }) })
            const reading = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("reading"))!.message as any
            const competing = tool("call_competing_launch", "subagent")
            ;(competing.state as any).metadata = { status: "running", sessionID: "ses_a7_native_child", notificationID: id("sys_note") }
            reading.content.push(competing)
            const pulls = pullCounter()
            let failFull = mode === "ordinary", reached = false
            const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading, rowIndex: true, wrapChanges: pulls.wrap as any,
                wrapBodies: (next) => async (...args) => {
                    if (failFull && args[1] === undefined) { failFull = false; throw new Error("ordinary full read failure") }
                    return next(...args)
                } })
            await h.primeIndex() // cold fix: an earlier management-state action published the index
            // A late consumer read on any INDEXED withholding read of this preparation.
            plantLateReadForTests((consumer, messages) => {
                if (consumer !== "withholding" || mode === "none" || mode === "ordinary") return
                reached = true
                if (mode === "thrown-miss") throw new IcmV2UnloadedBody(id("callback"), "text")
                for (const message of messages as { parts: Record<string, any>[] }[]) for (const part of message.parts) {
                    const leaf = unloadedLeaves(part.state ?? {})?.[0] ?? unloadedLeaves(part)?.[0]
                    if (!leaf) continue
                    try { void (unloadedLeaves(part.state ?? {})?.length ? part.state[leaf] : part[leaf]) } catch { /* swallowed */ }
                    return
                }
            })
            try {
                h.clearCalls()
                if (mode === "ordinary") {
                    await assert.rejects(h.prepare(t.reading), /ordinary full read failure/, "an error in the full fallback propagates unchanged")
                    assert.equal(h.services.rowIndex!.stats().fallbacks, 0, "no miss: not converted into a fallback")
                    continue
                }
                await assert.doesNotReject(h.prepare(t.reading), "no miss-caused error reaches the caller")
                assert.equal(reached, false, "the fallback has no indexed read that could miss")
                assert.ok(h.s14.captures >= 1, "test premise: R-89 first captured (the capture-first attempt ran)")
                assert.equal(pulls.seen.full, 1, "then exactly one physical S14 baseline")
                assert.equal(h.calls.allBodies, 1, "and exactly one full policy read: the fallback's")
                assert.equal(h.services.rowIndex!.stats().fallbacks, 0)
                const commits = h.commits.map((batch) => ({ records: batch.records.map((record) => record.id), retire: batch.retire ?? [] }))
                h.clearCalls()
                await h.prepare(t.reading)
                outcomes.set(mode, { commits, next: { view: h.calls.view, policyReads: h.policyReads(), full: pulls.seen.full } })
            } finally { plantLateReadForTests(undefined); await h.close() }
        }
        assert.deepEqual(outcomes.get("thrown-miss"), outcomes.get("none"), "same outcome as the same dependency with no miss")
        assert.deepEqual(outcomes.get("swallowed-miss"), outcomes.get("none"))
    } finally { binding() }
})

test("F-1 (review F1-R1): a cold withholding-recovery valuation resolves its policy without the reconstruction warning", async () => {
    const binding = setHostToolBinding(V2_HOST_BINDING), { t } = await regionWithholding()
    const core = createFake([], { sessionID: SESSION, snapshot: t.fake.drive.snapshot() })
    let cold = 0
    const h = await harness(undefined, { core, reading: t.reading })
    try {
        const f = await h.prepare(), entry = h.owner.sessions.get(SESSION)!
        const recovery = createWithholdingRecovery({ context: h.context, config: h.config, logger: h.logger,
            getSlot: () => entry, changes: createS14Fixture(() => core.drive.snapshot().rows),
            // The detached arm: no warm slot, as when recovery values a state the owner has not published.
            value: async (facts, basis, saved, plan, operation) => { cold++; return h.services.accounting.valueRecovery(facts, basis, saved, plan, operation, undefined) },
            changed: () => {} })
        // As R89's invalidation does: the launch has completed, so the withheld region's recovery retires it and is valued.
        ;(core.drive.snapshot().rows.find((row) => row.message.id === id("launch"))!.message as any).content[0].state.metadata.status = "completed"
        const before = h.logs.length
        await recovery.run(f).catch(() => {})
        recovery.dispose()
        assert.equal(cold, 1, "control: the cold valuation ran")
        assert.deepEqual(h.logs.slice(before).filter((message) => /Reconstructed missing enrolled/.test(message)), [])
    } finally { await h.close(); binding() }
})
/** A bounded wait: a gate that is never reached fails the test instead of hanging it. */
const within = <T>(promise: Promise<T>, what: string, ms = 10_000) => Promise.race([promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref())])

test("CP-103 A2 (review r6 finding 5): a recovery job its lifetime outlived never deletes its successor's recovery check", async () => {
    for (const arm of ["control: the same lifetime", "the lifetime ended while the job waited"] as const) {
        const binding = setHostToolBinding(V2_HOST_BINDING), { t } = await regionWithholding()
        let hold: Promise<void> | undefined, reached!: () => void
        const h = await harness(undefined, { snapshot: t.fake.drive.snapshot(), reading: t.reading })
        const s14 = createS14Fixture(() => h.core.drive.snapshot().rows, () => {})
        const recovery = createWithholdingRecovery({ context: h.context, config: h.config, logger: h.logger,
            getSlot: (sessionID) => h.owner.sessions.get(sessionID),
            changes: async (input) => {
                if (hold) { const gate = hold; hold = undefined; reached(); await gate }
                return s14(input)
            },
            value: (...args) => h.services.accounting.valueRecovery(...args), changed: () => {} })
        try {
            const f = await h.prepare(t.reading)
            await within(recovery.run(f), "the lifetime's recovery check")
            assert.ok(recovery.qualification(SESSION), "a recovery check exists")
            let release!: () => void
            hold = new Promise<void>((resolve) => { release = resolve })
            const arrived = new Promise<void>((resolve) => { reached = resolve })
            const late = recovery.run(f).then(() => undefined, (error: unknown) => error) // waits on its change read
            await within(arrived, "the job's change read")
            if (arm === "control: the same lifetime") {
                release(); await within(late, "the job")
                assert.ok(recovery.qualification(SESSION), "control: the job keeps its own check")
                continue
            }
            // The activation's set-aside ends the lifetime and revokes the job's application; a successor follows.
            h.owner.setAside(SESSION)
            const g = await within(h.prepare(t.reading), "the successor's preparation")
            assert.ok(h.owner.sessions.get(SESSION)?.policy, "a fresh entry")
            await within(recovery.run(g), "the successor's recovery check")
            const successor = recovery.qualification(SESSION)
            assert.ok(successor, "the successor qualified its recovery")
            release()
            assert.ok(await within(late, "the old job"), "the old job was refused")
            assert.deepEqual(recovery.qualification(SESSION), successor, "the old job deleted nothing of the successor's")
        } finally { recovery.dispose(); await h.close(); binding() }
    }
})