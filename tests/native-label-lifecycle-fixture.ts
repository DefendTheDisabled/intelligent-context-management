import assert from "node:assert/strict"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { handleEnumerate } from "../lib/commands/enumerate"
import { handlePromote } from "../lib/commands/promote"
import { createPruneTool } from "../lib/tools/prune"
import { createDistillTool } from "../lib/tools/distill"

/** Core label authority + actual owner/reader reconstruction; no ICM allocator.
 * C0 uses supported suffix revert, not v1's arbitrary-middle deletion route. */
export async function nativeLabelLifecycle() {
    const h = await createA3Fixture({ carrier: "allow" })
    try {
        const read = () => readPolicyView(h.context, h.sid, h.entry(), h.config,
            { info() {}, debug() {}, warn() {}, error() {} } as any)
        await h.prepare("msg_labels_warm")
        const suffix = h.append({ id: "msg_labels_old_user", type: "user", text: "old suffix" })
        await h.complete("msg_labels_old_assistant")
        await h.prepare("msg_labels_before_revert")
        await read() // Work-phase rendering need not browse; this is the actual label reader.
        const original = new Map(h.state().messageRefs.byRawId)
        assert.ok(original.has("msg_labels_old_user"), "the reverted label existed")
        await h.core.drive.revert(suffix.seq)
        h.append({ id: "msg_labels_new_user", type: "user", text: "continued work" })
        await h.complete("msg_labels_new_assistant")
        await h.prepare("msg_labels_after_revert")
        await read()
        const warm = new Map(h.state().messageRefs.byRawId)
        assert.equal(warm.has("msg_labels_old_user"), false)
        assert.equal(warm.has("msg_labels_old_assistant"), false)
        for (const [id, ref] of original) if (!id.startsWith("msg_labels_old_"))
            assert.equal(warm.get(id), ref, "unchanged Core prefix keeps its labels")
        assert.equal(warm.get("msg_labels_new_user"), original.get("msg_labels_old_user"), "Core reuses the deleted suffix coordinate")
        h.runtime.owner.sessions.clear()
        await h.runtime.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: h.sid })
        await h.prepare("msg_labels_cold")
        await read()
        assert.deepEqual(new Map(h.state().messageRefs.byRawId), warm, "empty-memory reader reconstructs Core's exact labels")
    } finally { await h.close() }
}

/** The map is append-grown address history, not a live eligibility set (inject.ts).
 * Removal must withdraw enumeration and operation authority, not necessarily its address. */
export async function nativeCallRemoval() {
    const h = await createA3Fixture({ carrier: "allow" })
    try {
        await h.prepare("msg_items_warm")
        await h.complete("msg_items_parent", undefined, [tool("call_kept00001", "kept ".repeat(100)), tool("call_gone00002", "gone ".repeat(100))])
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.prepare("msg_items_before")
        const refFor = (call: string) => {
            const ref = [...state.manageableIdMap].find(([, id]) => id === call)?.[0]
            assert.ok(ref, `${call} was genuinely admitted before removal`)
            return ref
        }
        const goneRef = refFor("call_gone00002"), keptRef = refFor("call_kept00001")
        const browse = () => handleEnumerate({ state, config: h.config, logger: h.toolContext.logger, args: ["tools"] })
        const before = browse()
        assert.equal(before.success, true)
        assert.ok(before.message.includes(goneRef), "positive control: the actual management spine exposed the call")
        const spine = state.observationSpine, reads = h.calls.view
        await h.complete("msg_items_parent", undefined, [tool("call_kept00001", "kept ".repeat(100))])
        await h.prepare("msg_items_after")
        assert.ok(h.calls.view > reads, "the new management render took a fresh Core view")
        assert.notEqual(state.observationSpine, spine)
        const actual = await readPolicyView(h.context, h.sid, h.entry(), h.config, h.toolContext.logger)
        const parent = actual.rawMessages.find((message) => message.info.id === "msg_items_parent")!
        assert.deepEqual(parent.parts.filter((part) => part.type === "tool").map((part: any) => part.callID),
            ["call_kept00001"], "the actual Core source has removed the call; this is not an ineffective input mutation")
        assert.ok([...state.manageableIdMap.values()].includes("call_kept00001"))
        assert.ok(state.messageRefs.byRawId.has("msg_items_parent"), "its parent row survives")
        const after = browse()
        assert.equal(after.success, true)
        assert.ok(after.message.includes(keptRef), "the fresh spine still exposes the live sibling")
        assert.ok(!after.message.includes(goneRef), "address history cannot advertise an absent call")
        const queue = structuredClone(state.stagedOps), graph = structuredClone(state.outputAuthority)
        const grants = [...state.promotedCallIds], allPromoted = state.allPromoted
        const unchanged = () => {
            assert.deepEqual(state.stagedOps, queue, "a stale ref stages nothing")
            assert.deepEqual(state.outputAuthority, graph, "a stale ref changes no authority graph")
            assert.deepEqual([...state.promotedCallIds], grants, "a stale ref grants nothing")
            assert.equal(state.allPromoted, allPromoted)
        }
        const prune = createPruneTool(h.toolContext), distill = createDistillTool(h.toolContext)
        await assert.rejects(prune.execute({ ids: [goneRef] }, h.invocation("msg_items_after", "call_stale_prune")), /no matching tool output/)
        unchanged()
        // CP-ctx-087 C7: the all-target failure throws, as prune's does.
        await assert.rejects(distill.execute({ targets: [{ id: goneRef, distillation: "absent source" }] },
            h.invocation("msg_items_after", "call_stale_distill")), (error: any) => {
            assert.equal(String(error?.message), `Extract-distill failed for all targets:\nFailed: ${goneRef}: no matching tool output.`)
            return true
        })
        unchanged()
        const promoted = await handlePromote({ client: {}, state, config: h.config, logger: h.toolContext.logger,
            sessionId: h.sid, messages: actual.rawMessages, args: [goneRef] } as any)
        assert.equal(promoted.success, false)
        assert.match(promoted.message, /no matching tool part/)
        unchanged()
        const args = { ids: [keptRef] }
        await h.complete("msg_items_after", undefined, [tool("call_live_prune", "staging", "prune", args)])
        assert.match(await prune.execute(args, h.invocation("msg_items_after", "call_live_prune")), /^Queued prune/)
        assert.equal(state.stagedOps.length, queue.length + 1, "the same real tool admits the surviving sibling")
    } finally { await h.close() }
}
