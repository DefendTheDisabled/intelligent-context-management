import type { PluginConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import type { SessionState, WithParts } from "../lib/state"
import { formatMessageRef } from "../lib/ref-grammar"
import { generateStableId, isVisibleHostUserMessage } from "../lib/messages/utils"

/** Kernel fixtures have no Core row loader. Seed their address map explicitly;
 * this is setup, not an in-tree v1 runtime or a label-authority oracle. */
export function assignMessageRefs(state: SessionState, messages: WithParts[]): number {
    let assigned = 0
    for (const message of messages) {
        const id = message.info.id
        if (typeof id !== "string" || !id) continue
        const existing = state.messageRefs.byRawId.get(id)
        if (existing) {
            state.messageRefs.byRef.set(existing, id)
            continue
        }
        let index = Number.isSafeInteger(state.messageRefs.nextRef)
            ? Math.max(0, state.messageRefs.nextRef)
            : 0
        while (Number.isSafeInteger(index) && state.messageRefs.byRef.has(formatMessageRef(index))) index++
        if (!Number.isSafeInteger(index)) throw new Error("Fixture message ref exceeds safe-integer range")
        const ref = formatMessageRef(index)
        state.messageRefs.nextRef = index + 1
        state.messageRefs.byRawId.set(id, ref)
        state.messageRefs.byRef.set(ref, id)
        assigned++
    }
    return assigned
}

/** Decorate a kernel counting fixture with the historical input bytes it measures.
 * Never use this as evidence that production allocates or places labels. */
export function insertMessageIdContext(
    state: SessionState,
    config: PluginConfig,
    _logger: Logger,
    messages: WithParts[],
): void {
    if (config.tools.compress.permission === "deny") return
    for (const message of messages) {
        if (message.info.role === "user" && !isVisibleHostUserMessage(message)) continue
        const ref = state.messageRefs.byRawId.get(message.info.id)
        if (!ref) continue
        const text = `\n<icm-id>${ref}</icm-id>`
        const tool = message.parts.findLast((part) => part.type === "tool")
        if (message.info.role === "assistant" && tool?.type === "tool") {
            if (typeof tool.id === "string" && tool.id.length > 0 &&
                tool.state.status === "completed" && typeof tool.state.output === "string" &&
                !tool.state.output.includes(text)) tool.state.output += text
            continue
        }
        if (message.info.role !== "user" && message.info.role !== "assistant") continue
        const id = generateStableId("prt_icm_text", `${message.info.id}:message-id:${ref}`)
        if (!message.parts.some((part) => part.id === id)) message.parts.push({
            id, sessionID: message.info.sessionID, messageID: message.info.id, type: "text", text,
        } as WithParts["parts"][number])
    }
}
