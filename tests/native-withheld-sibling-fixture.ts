import assert from "node:assert/strict"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { createPruneTool } from "../lib/tools/prune"
import { createCompressTool } from "../lib/tools/compress"
import { readPolicyView } from "../lib/host/v2/policy-view"
import type { SessionState, WithParts } from "../lib/state/types"

/** Real accepted withholding and real public staging, not a seeded legacy registry.
 * The source-qualified A3/C0 fixture is component evidence, not a native/provider run. */
export async function nativeWithheldSibling(body: string): Promise<{
    state: SessionState; raw: WithParts[]; op: any; close(): Promise<void>
}> {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 31000,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { config.contextAwareness.sunsetSteps = 50 } })
    try {
        await h.prepare("msg_sibling_warm")
        const state = h.state()
        // Declared open-phase preconditions; actual phase, floor and notice producers execute.
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        const cleanup = { ids: ["msg0001-body", "msg0002-spare"] }
        await h.prepare("msg_sibling_cleanup")
        await h.complete("msg_sibling_cleanup", undefined, [tool("call_cleanup", "staging", "prune", cleanup)])
        assert.match(await createPruneTool(h.toolContext).execute(cleanup, h.invocation("msg_sibling_cleanup", "call_cleanup")), /^Queued prune/)
        assert.match(await h.execute("_sibling_cleanup"), /^Executed: 1 op/)
        await h.prepare("msg_sibling_cleanup_closed")
        await h.complete("msg_sibling_parent", undefined, [tool("keepAA", "small kept body"), tool("bodyBB", body)])
        h.window(40000)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        const before = await h.prepare("msg_sibling_floor", 0, { finish: false })
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_sibling_floor", 0, { promote: false, finish: false })
        assert.equal(state.overflowWithheldCallIds.has("bodyBB"), true, "Core actually withheld the large sibling")
        assert.equal(state.overflowWithheldCallIds.has("keepAA"), false, "the confusable kept sibling stays live")

        await h.prepare("msg_sibling_compress")
        const parent = state.messageRefs.byRawId.get("msg_sibling_parent")!
        const kept = [...state.manageableIdMap].find(([, call]) => call === "keepAA")?.[0]
        assert.ok(parent && kept, "actual Core labels/map expose the parent and live preserved output")
        const args = { topic: "sibling closure", content: { startId: parent, endId: parent, summary: "P" }, preserve: [kept] }
        await h.complete("msg_sibling_compress", undefined, [tool("call_compress", "staging", "compress", args)])
        assert.match(await createCompressTool(h.toolContext).execute(args, h.invocation("msg_sibling_compress", "call_compress")), /^Queued compress/)
        const view = await readPolicyView(h.context, h.sid, h.entry(), h.config,
            { info() {}, debug() {}, warn() {}, error() {} } as any)
        const notice: any = view.messages.flatMap((message) => message.parts).find((part: any) => part.callID === "bodyBB")
        assert.ok(notice.state.output.startsWith("[ICM withheld"), "actual reader presents the accepted notice")
        return { state, raw: view.rawMessages, op: state.stagedOps.at(-1), close: h.close }
    } catch (error) { await h.close(); throw error }
}
