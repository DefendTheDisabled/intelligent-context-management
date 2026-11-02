/** Input-only Native callback scene plus the actual A3/Core floor/proof chain.
 * No legacy writer, classifier, notice composer or phase decision is copied. */
import assert from "node:assert/strict"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { readPolicyView } from "../lib/host/v2/policy-view"

export async function nativeRegionFloor(excluded = false) {
    const h = await createA3Fixture({ carrier: "allow",
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 0
            config.contextAwareness.accumulationInterval.optimize = 10000000
            config.contextAwareness.overflowProtection.excludedTools = excluded ? ["read", "task"] : ["read"]
        } })
    try {
        h.window(50000)
        await h.prepare("msg_region_warm")
        const child = "ses_region_floor_child", callback = "msg_region_callback"
        const prefix = `<subagent sessionID="${child}" state="completed" description="research">\n`
        const suffix = "\n</subagent>", rawText = prefix + "async return body ".repeat(20000) + suffix
        h.append({ id: "msg_region_launch", type: "assistant", agent: "build",
            model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
            content: [{ type: "tool", id: "call_region_launch", name: "subagent",
                state: { status: "completed", input: { description: "research", prompt: "research" },
                    content: [{ type: "text", text: "Async task started" }],
                    metadata: { status: "running", sessionID: child, notificationID: callback } },
                time: { created: 1000, completed: 1001 } }] })
        h.append({ id: callback, type: "synthetic", text: rawText, description: "research",
            metadata: { source: "subagent", childID: child, state: "completed" } })
        const before = await h.prepare("msg_region_current", 0, { finish: false })
        assert.equal(before.projection.overTrigger, true, "both Native arms genuinely reach the transport floor")
        const original = await h.services.toolBridge.readPolicyView(h.sid)
        assert.equal(classifyAsyncCallbacks(original.rawMessages).get(callback)?.kind, "classified",
            "positive control: actual raw Core source supplies a corroborated Native callback")
        const frame = h.services.accounting.getFrame(h.sid)!
        const verdict = (await frame.classify()).get(callback)
        assert.equal(verdict?.kind, "classified", JSON.stringify(verdict))
        const outcome = await h.floor(before)
        await h.prepare("msg_region_current", 0, { promote: false, finish: false })
        const view = await readPolicyView(h.context, h.sid, h.entry(), h.config, h.toolContext.logger)
        const shown = view.messages.find((message) => message.info.id === callback)!.parts.find((part) => part.type === "text")!
        assert.equal(shown.type, "text")
        return { h, child, callback, prefix, suffix, rawText, outcome, view, shown: shown.text,
            entry: [...h.state().overflowWithheldRegions.values()].find((entry) => entry.parentMessageId === callback) }
    } catch (error) { await h.close(); throw error }
}
