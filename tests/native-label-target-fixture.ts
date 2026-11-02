/** R47 P19 replacement: Core owns labels; actual supported suffix revert, not
 * v1's arbitrary-middle-delete/reindex writer. Kernel queue/grant/raw-target
 * invariants execute through the real tools and Core graph. No custody adapter. */
import assert from "node:assert/strict"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { handlePromote } from "../lib/commands/promote"
import { createPruneTool } from "../lib/tools/prune"
import { createCompressTool } from "../lib/tools/compress"
import { mintCallIdFragment } from "../lib/ref-grammar"

export async function witnessNativeLabelTargets(deletes: boolean) {
    const h = await createA3Fixture({ carrier: "allow", change(config) {
        config.tools.settings.protectedTools = ["task"]
        config.contextAwareness.sunsetSteps = 50
    } })
    const log: any = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return this } }
    try {
        // Source fixture facts: two distinct messages have confusable CallID
        // fragments; their bodies must never be interchanged by a label refresh.
        await h.complete("msg_body", undefined, [tool("call_aaaaaa111", "BODY A ".repeat(100))])
        const sync = tool("call_cccccc333", "SYNC BODY ".repeat(100), "subagent")
        ;(sync.state as any).metadata = { status: "completed", sessionID: "ses_sync_child" }
        await h.complete("msg_spare", undefined, [sync])
        await h.prepare("msg_label_warm")
        await h.complete("msg_keep", undefined, [tool("call_cccccc444", "KEEP BODY ".repeat(100))])
        const launch = tool("call_launch", "child launched", "subagent")
        ;(launch.state as any).metadata = { status: "running", sessionID: "ses_label_child", notificationID: "msg_callback" }
        await h.complete("msg_launch", undefined, [launch])
        h.append({ id: "msg_callback", type: "synthetic", description: "labels", metadata: {
            source: "subagent", childID: "ses_label_child", state: "completed" },
            text: '<subagent sessionID="ses_label_child" state="completed" description="labels">\nREGION BODY\n</subagent>' })
        await h.complete("msg_text", undefined, [{ type: "text", text: "compress this independent text" }])
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.prepare("msg_label_open")
        let view = await readPolicyView(h.context, h.sid, h.entry(), h.config, log)
        const refFor = (call: string) => {
            const ref = [...state.manageableIdMap].find(([, id]) => id === call)?.[0]
            assert.ok(ref, `actual Core policy map needs ${call}`)
            return ref
        }
        const callbackRef = state.messageRefs.byRawId.get("msg_callback")!
        const regionRef = `${callbackRef}-task_result`
        const grant = await handlePromote({ client: {}, state, config: h.config, logger: log,
            sessionId: h.sid, messages: view.rawMessages,
            args: [state.messageRefs.byRawId.get("msg_spare")!, callbackRef] } as any)
        assert.equal(grant.success, true, grant.message)
        view = await readPolicyView(h.context, h.sid, h.entry(), h.config, log)
        const bodyRef = refFor("call_aaaaaa111"), taskRef = refFor("call_cccccc333")
        const keepRef = refFor("call_cccccc444")
        assert.equal(mintCallIdFragment("call_cccccc333", ["call_cccccc333"]), "cccccc")
        assert.equal(mintCallIdFragment("call_cccccc444", ["call_cccccc444"]), "cccccc")
        assert.notEqual(taskRef, keepRef, "confusable fragments have distinct message coordinates")
        const stagePrune = async (name: string, refs: string[]) => {
            const args = { ids: refs }
            await h.prepare(`msg_${name}`)
            await h.complete(`msg_${name}`, undefined, [tool(`call_${name}`, "staging", "prune", args)])
            const result = await createPruneTool(h.toolContext).execute(args, h.invocation(`msg_${name}`, `call_${name}`))
            assert.match(result, /^Queued prune/)
        }
        await stagePrune("prune_body", [bodyRef, taskRef])
        await stagePrune("prune_region", [regionRef])
        const textRef = state.messageRefs.byRawId.get("msg_text")!
        const args = { topic: "independent text", content: { startId: textRef, endId: textRef, summary: "summary" } }
        await h.prepare("msg_cmp")
        await h.complete("msg_cmp", undefined, [tool("call_cmp", "staging", "compress", args)])
        assert.match(await createCompressTool(h.toolContext).execute(args, h.invocation("msg_cmp", "call_cmp")), /^Queued compress/)
        const staged = structuredClone(state.stagedOps), grants = [...state.promotedCallIds].sort()
        assert.deepEqual(staged.map((operation) => operation.tool).sort(), ["compress", "prune", "prune"])
        const labels = new Map(state.messageRefs.byRawId), region = state.asyncRegionListMap.get(regionRef)
        assert.ok(region, "real promotion/reader must admit the callback address")
        const unrelated = h.append({ id: "msg_unrelated", type: "user", text: "unrelated suffix" })
        if (deletes) await h.core.drive.revert(unrelated.seq)
        await h.prepare("msg_label_after")
        view = await readPolicyView(h.context, h.sid, h.entry(), h.config, log)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        for (const id of ["msg_body", "msg_spare", "msg_keep", "msg_callback", "msg_text"])
            assert.equal(state.messageRefs.byRawId.get(id), labels.get(id), "Core prefix labels stay stable")
        assert.equal(state.manageableIdMap.get(taskRef), "call_cccccc333")
        assert.equal(state.manageableIdMap.get(keepRef), "call_cccccc444")
        assert.equal(state.asyncRegionListMap.get(regionRef)?.regionKey, region.regionKey)
        assert.deepEqual(structuredClone(state.stagedOps), staged, "queue retains exact raw targets")
        assert.deepEqual([...state.promotedCallIds].sort(), grants, "grants retain raw identities")
        assert.match(await h.execute("_label"), /^Executed: 3 ops/)
        const after = await readPolicyView(h.context, h.sid, h.entry(), h.config, log)
        const outputs = after.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool") as any[]
        assert.ok(!outputs.find((part) => part.callID === "call_aaaaaa111")?.state.output.includes("BODY A"))
        assert.ok(!outputs.find((part) => part.callID === "call_cccccc333")?.state.output.includes("SYNC BODY"))
        assert.ok(outputs.find((part) => part.callID === "call_cccccc444")?.state.output.includes("KEEP BODY"))
        assert.ok(!after.messages.some((message) => message.info.id === "msg_text"))
        assert.ok(!after.messages.find((message) => message.info.id === "msg_callback")?.parts.some((part: any) => part.text?.includes("REGION BODY")))
    } finally { await h.close() }
}
