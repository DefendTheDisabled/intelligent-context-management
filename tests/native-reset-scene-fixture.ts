/** Real Native reset producer scene, shared by old first-presentation component tests.
 * Capacity credit, command proof/commit, reset transition and shell appender all execute.
 * A3's source-qualified host schedule is a component instrument, not Native runner acceptance. */
import assert from "node:assert/strict"
import { createA3Fixture, tool, runningTool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import type { SessionState } from "../lib/state/types"
import { createPruneTool } from "../lib/tools/prune"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { handleReset } from "../lib/commands/reset"
import { appendNativeShellReset } from "../lib/host/v2/reset"

export async function nativeResetScene(mode: "optimize" | "cyclic" | "compact", callID: string): Promise<{
    h: A3Fixture; state: SessionState; messageID: string; callID: string; stored: string
}> {
    const h = await createA3Fixture({ mode, carrier: mode === "compact" ? "refuse" : "allow", initialTotal: 18200,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { config.contextAwareness.thresholds.managementPhase = 90 } })
    try {
        h.window(20000)
        await h.prepare("msg_reset_scene_warm")
        const args = { ids: ["msg0001-body"] }
        await h.prepare("msg_reset_scene_stage")
        await h.complete("msg_reset_scene_stage", undefined, [tool("call_reset_scene_prune", "queued", "prune", args)])
        await createPruneTool(h.toolContext).execute(args, h.invocation("msg_reset_scene_stage", "call_reset_scene_prune"))
        const before = await h.prepare("msg_reset_scene_apply", 0, { finish: false })
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_reset_scene_apply", 0, { promote: false, finish: false })
        const state = h.state()
        assert.equal(state.capacityManagementOccurred, true, "actual capacity management earns eligibility")
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        const messageID = "msg_reset_scene_command"
        await h.prepare(messageID)
        // CP-ctx-086: the reset is authorized while its shell call is still running.
        await h.complete(messageID, undefined, [runningTool(callID, "shell", { command: "icm-cmd reset" })])
        const commands = createIcmV2CommandServices({ context: h.context, config: h.config,
            logger: h.toolContext.logger, activation: { closed: false },
            getSlot: (sid) => h.runtime.owner.sessions.get(sid) })
        const authority = await commands.authorize({ command: "reset", args: [], sessionId: h.sid,
            messageID, shellSource: "tool", invokerCallId: callID })
        const result = await handleReset({ client: h.toolContext.client, state, config: h.config,
            logger: h.toolContext.logger, sessionId: h.sid, messages: await commands.readMessages(h.sid, authority.check),
            invoker: authority.invoker, check: authority.beforeInstall,
            persistCandidate: (candidate) => authority.persistCandidate("reset", candidate) })
        assert.equal(result.success, true, result.message)
        const after: any = { tool: "shell", status: "completed", sessionID: h.sid, messageID, id: callID,
            result: { content: result.message, metadata: { truncated: false } } }
        assert.equal(appendNativeShellReset(after, (id) => (id === h.sid ? state : undefined), h.toolContext.logger), true)
        const stored: string = after.result.content
        await h.complete(messageID, undefined, [tool(callID, stored, "shell", { command: "icm-cmd reset" })])
        return { h, state, messageID, callID, stored }
    } catch (error) { await h.close(); throw error }
}
