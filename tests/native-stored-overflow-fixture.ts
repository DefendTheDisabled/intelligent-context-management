/** R47 OV1 replacement: actual assembly/C0 policy, floor, store, tool and first-sight chain.
 * The inbox schedule is A3's explicit host simulation; no native runner/provider acceptance.
 * An already-open phase is a precondition, not a substitute for a phase decision under test. */
import assert from "node:assert/strict"
import { createA3Fixture, tool, texts } from "./host-v2-a3-phaseb-fixture"
import { createPruneTool } from "../lib/tools/prune"
import { createExecuteTool } from "../lib/tools/execute"

export async function witnessStoredOverflowAsOf(closes: boolean) {
    const h = await createA3Fixture({ mode: "compact", carrier: "refuse",
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 2000
            config.contextAwareness.overflowProtection.operationalRoom = 2000
        } })
    try {
        h.window(40000)
        await h.prepare("msg_warm")
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        state.phaseReason = "optimization-checkpoint"
        const args = { ids: ["msg0001-body"] }
        await h.prepare("msg_prune")
        await h.complete("msg_prune", undefined, [tool("call_prune", "staging", "prune", args)])
        const staged = await createPruneTool(h.toolContext).execute(args, h.invocation("msg_prune", "call_prune"))
        assert.match(staged, /^Queued prune/)
        assert.equal(state.stagedOps.length, 1)
        // Prepare the genuine invoker BEFORE the overflow event is written. Calling
        // h.execute() here would prepare a new row and deliver the event too early.
        await h.prepare("msg_execute")
        await h.complete("msg_execute", undefined, [tool("call_execute", "pending", "execute-management", {})])
        await h.complete("msg_large", undefined, [tool("call_large",
            "one two three four five six seven eight nine ten\n".repeat(20000))])
        const before = await h.prepare("msg_capture", 0, { finish: false })
        const outcome = await h.floor(before)
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify({ outcome, logs: h.logs.slice(-5) }))
        const captured = await h.prepare("msg_capture", 0, { promote: false, finish: false })
        const notice = [...h.inbox.values()].find((item) => item.text.includes("OVERFLOW-THRESHOLD."))
        assert.ok(notice, "actual floor/driver stored an overflow event")
        assert.equal(state.overflowWithheldCallIds.has("call_large"), true)
        assert.equal(state.stagedOps.length, 0, "actual accepted proof applied the queued prune first")
        assert.equal(state.contextAwareness.managementPhaseActive, true, "capture predates close")
        assert.ok(state.contextAwareness.lastTokenCount! < 36000, "recovery permits an empty compact close")
        assert.ok(!texts(captured.event.messages).some((text) => text.includes(notice.text)),
            "the stored event is absent from its writing request")
        if (closes) assert.equal(await createExecuteTool(h.toolContext).execute({},
            h.invocation("msg_execute", "call_execute")), "Queue is empty — management phase closed.")
        assert.equal(state.contextAwareness.managementPhaseActive, !closes)
        await h.complete("msg_capture", 10000)
        const delivered = await h.prepare("msg_delivery")
        const text = texts(delivered.event.messages).find((text) => text.includes(notice.text))
        assert.ok(text, "next preparation loads the complete stored event")
        assert.match(text, /was applied first, leaving nothing staged\./)
        assert.ok(!text.includes("nothing remains staged"), "no current queue claim")
        assert.ok(!text.includes("Management tools are licensed;"), "no current licensing claim")
        assert.match(text, /When ICM wrote this, management tools were licensed;/)
        assert.match(text, /placed the request it was then preparing/)
        const check = text.indexOf("All of this is as of that request; base what you do next on your current phase and headroom, which `icm-cmd context-status` reports.")
        const choices = text.indexOf("What to do with the withheld output(s) is your call:")
        assert.ok(check >= 0 && choices > check, "live check precedes choices")
        assert.equal(state.contextAwareness.managementPhaseActive, !closes,
            "negative control stays live; positive first delivery does not reopen")
    } finally { await h.close() }
}
