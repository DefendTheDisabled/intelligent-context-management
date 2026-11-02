import assert from "node:assert/strict"
import test from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { authoredAt } from "../lib/host/v2/records/read"
import { compileRecordChange } from "../lib/host/v2/records/compile"
import { renderApplicationViews } from "../lib/host/v2/application-accounting"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection"
import type { CoreAuthor, CoreRecord, CoreView } from "../lib/host/v2/records/types"
import type { WithParts } from "../lib/state/types"
import { setup, id, native, logger } from "./instruments/icm3-accounting-fixture"

const tool = (call: string, name: string, input: object = {}) => ({ type: "tool", id: call, name,
    state: { status: "completed", input, content: [{ type: "text", text: "completed" }] },
    time: { created: 100, completed: 101 } })
const stage = { seq: 5, callId: "call_stage" }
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

async function fixture(kind: "distill" | "withholding" | "drop" | "region") {
    const t = await setup({}, kind === "drop" ? "Edit applied successfully." : "raw output",
        kind === "drop" ? { filePath: "a", oldString: "x", newString: "y" } : { path: "a" }, [], kind === "drop" ? "edit" : "read")
    t.config.tools.settings.appliedCallPlaceholders = false
    t.config.contextAwareness.stepProtection = 0
    t.slot.policy!.contextAwareness.managementPhaseActive = true
    const body = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("body"))!.message as any
    body.content.unshift({ type: "text", text: "lead" })
    if (kind === "region") {
        const launch = tool("call_native", "subagent")
        ;(launch.state as any).metadata = { status: "running", sessionID: "ses_a7_native_child", notificationID: id("callback") }
        t.fake.drive.append(native(3, "launch", [launch]))
        t.fake.drive.append({ seq: 4, message: decodeRow({ id: id("callback"), type: "synthetic",
            time: { created: 400 }, text: envelope("native body"), description: "native work",
            metadata: { source: "subagent", childID: "ses_a7_native_child", state: "completed" } }) })
    }
    t.fake.drive.append(native(5, "stage", [tool("call_stage", kind === "drop" ? "prune" : "extract-distill",
        kind === "drop" ? { ids: ["msg0000"] } : { targets: [{ id: "msg0000", distillation: "distilled" }] })]))
    t.fake.drive.append(native(8, "execute", [tool("call_execute", "execute-management")]))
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
                : [{ id: "hidden-start", kind: "omit", intervals: [{ lo: 3, hi: 3 }], meta: { v: 2, kind: "floor" } },
                    { id: "z_old", kind: "replace", target: { messageID: id("callback") }, field: "text", value: envelope("reduced callback"),
                        meta: { v: 2, kind: "region", source: "extract-distill", form: "extract-distill", authored: stage,
                            executor: "call_execute", region: { seq: 4, tag: "task_result" } } }]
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
    core.drive.append(native(11, "stage2", [tool("call_stage2", "extract-distill", { targets: [{ id: "msg0000", distillation: "next" }] })]))
    core.drive.append(native(12, "execute2", [tool("call_execute2", "execute-management")]))
    const policy = await readPolicyView(core.domain, SESSION, t.slot, t.config, logger, "latest")
    const graph = structuredClone(policy.basis.policyGraph.graph)
    ;(graph.outputs.revisions.call_body ??= { renderFrom: 0, revisions: [] }).revisions.push({ representation: { kind: "extract-distill", text: "next" },
        source: "extract-distill", authoredKey: authoredAt(policy.basis.mapped, 11, "call_stage2"),
        commit: { kind: "tool-call", messageId: id("execute2"), partId: `${id("execute2")}#0`, callId: "call_execute2" } })
    const by: CoreAuthor = { kind: "tool-call", messageID: id("execute2"), callID: "call_execute2" }
    const compiled = compileRecordChange(policy.basis, { graph, regions: policy.basis.policyGraph.regions, state: t.slot.ownerState!, delta: {} }, by)
    const body = compiled.records.find((record) => record.kind === "replace" && record.field === "tool.output")!
    assert.deepEqual(new Set(compiled.supersede.find((edge) => edge.by === body.id)?.ids), new Set(["d", "w"]))
    await commit(core, compiled.records, compiled.retire, by, SESSION, { supersede: compiled.supersede, units: compiled.units })
    const actual = await compare(core, t, "all predecessors superseded")
    assert.ok(actual.policy.messages.some((message) => message.parts.some((part) => part.type === "tool" &&
        part.callID === "call_body" && part.state.status === "completed" && part.state.output === "next")))
})
