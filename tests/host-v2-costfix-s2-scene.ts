/**
 * Cost fix S2 test scene (shared by the S2 indexed and review-fix tests): a compressed 40-row session
 * through the real driver services and the C0 fake Core, with the stored-row index on or off.
 */
import assert from "node:assert/strict"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { formatMessageRef } from "../lib/ref-grammar"
import { plantDemandGapForTests, plantLateReadForTests, plantSeedFaultForTests } from "../lib/host/v2/row-index"
import type { ManageToolContext } from "../lib/tools/types"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { harness, id, initialRows, row, usage, type ServicesFixture } from "./host-v2-services-fixture"
export const WORK = 40
/** goal, body, WORK ordinary assistant rows with read outputs, then the reading. */
export function rows() {
    const [goal, body] = initialRows()
    const work = Array.from({ length: WORK }, (_, k) => row(3 + k, `s2_${k}`, "assistant", { content: [
        { type: "text", text: `work ${k}` },
        { type: "tool", id: `call_s2_${k}`, name: "read", time: { created: (3 + k) * 100, completed: (3 + k) * 100 + 1 },
            state: { status: "completed", input: { path: `f${k}.ts` }, content: [{ type: "text", text: `output ${k} `.repeat(80) }] } },
    ] }))
    const reading = row(3 + WORK, "reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() })
    return [goal, body, ...work, reading]
}
type HarnessInputs = NonNullable<Parameters<typeof harness>[1]>
export type Wrap = { bodies?: (next: ContextDomain["bodies"]) => ContextDomain["bodies"]; view?: (next: ContextDomain["view"]) => ContextDomain["view"]
    changes?: HarnessInputs["wrapChanges"]; changesRevision?: HarnessInputs["wrapChangesRevision"] }
export async function fixture(rowIndex: boolean, wrap: Wrap = {}) {
    setHostToolBinding(V2_HOST_BINDING)
    return harness((config) => { config.tools.settings.appliedCallPlaceholders = false }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex, wrapBodies: wrap.bodies, wrapView: wrap.view,
        wrapChanges: wrap.changes, wrapChangesRevision: wrap.changesRevision,
    })
}
export function tools(h: ServicesFixture) {
    const bridge = recordsToolBridge(h.context, (sid) => h.owner.sessions.get(sid as never)!, h.config, h.logger,
        { select: h.services.select, revalue: h.services.accounting.revalue, applied: h.services.accounting.applied,
            valueApplication: h.services.accounting.valueApplication })
    const context: ManageToolContext = { config: h.config, logger: h.logger, workingDirectory: "", getState: h.services.getState,
        client: { session: { messages: async () => { assert.fail("v1 SDK history is not the source") } }, tui: { showToast: async () => {} } } as any,
        readPolicyView: bridge.readPolicyView, commitPolicyGraph: bridge.commitPolicyGraph }
    return context
}
export const invocation = (h: ServicesFixture, messageID: string, callID: string) => ({ sessionID: [...h.owner.sessions.keys()][0],
    messageID, callID, agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
export async function refOf(h: ServicesFixture, name: string) {
    const sid = [...h.owner.sessions.keys()][0]
    const meta = (await h.context.view(sid, { presented: false })).rows.find((item) => item.id === id(name))!
    return formatMessageRef(meta.ordinal!)
}
export async function stage(h: ServicesFixture, suffix: string, from: string, to: string) {
    const sid = [...h.owner.sessions.keys()][0], clock = () => h.core.drive.snapshot().clock + 1
    const args = { topic: `s2 ${suffix}`, content: { startId: await refOf(h, from), endId: await refOf(h, to), summary: "The work established the evidence." } }
    h.core.drive.append(row(clock(), `stage_${suffix}`, "assistant", { content: [{ type: "tool", id: `call_stage_${suffix}`, name: "compress",
        state: { status: "completed", input: args, content: [{ type: "text", text: "staged" }] }, time: { created: 1, completed: 2 } }] }))
    await h.prepare()
    const state = h.services.getState(sid)
    state.contextAwareness.managementPhaseActive = true
    const result = await createCompressTool(tools(h)).execute(args, invocation(h, id(`stage_${suffix}`), `call_stage_${suffix}`))
    return { state, result }
}
export async function execute(h: ServicesFixture, suffix: string) {
    const clock = () => h.core.drive.snapshot().clock + 1
    h.core.drive.append(row(clock(), `execute_${suffix}`, "assistant", { content: [{ type: "tool", id: `call_execute_${suffix}`,
        name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 1 } }] }))
    await h.prepare()
    return createExecuteTool(tools(h)).execute({}, invocation(h, id(`execute_${suffix}`), `call_execute_${suffix}`))
}
/** A compressed session: most work rows omitted under one real omit record. */
export async function compressed(h: ServicesFixture) {
    await h.prepare()
    await stage(h, "a", "s2_0", `s2_${WORK - 6}`)
    await execute(h, "a")
    const sid = [...h.owner.sessions.keys()][0]
    const view = await h.context.view(sid, { presented: false, bodies: true })
    assert.ok(view.records.some((entry) => entry.record?.kind === "omit"), "the fixture holds a real omission")
    return sid
}
export async function managementRender(h: ServicesFixture, name: string) {
    const f = await h.prepare(), entry = h.owner.sessions.get(f.sessionID)!, e = h.event(name)
    entry.policy!.contextAwareness.managementPhaseActive = true
    observeManagementTools(e, entry.policy!, h.config)
    const rendered = await h.services.reconcile(e, f, entry, { isNewTurn: false })
    // Cost fix C2: a management render with no index seeds it from its own full read; wait for the seed's
    // short finish (its S14 delta and publication), so the scene's next action deterministically finds it.
    await h.services.rowIndex?.pending(f.sessionID)
    return { f, entry, e, rendered }
}
export const close = async (h: ServicesFixture) => { plantDemandGapForTests(undefined); plantLateReadForTests(undefined); plantSeedFaultForTests(undefined); await h.close(); setHostToolBinding(V1_HOST_BINDING) }
