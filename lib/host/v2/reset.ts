import type { Context } from "@opencode-v2/plugin"
import type { Logger } from "../../logger"
import type { SessionState } from "../../state"
import { renderResetMethodBlock } from "../../messages/reset-carrier"
import { isNativeShellResult } from "../tool-binding"

type After = Extract<
    Parameters<Parameters<Context["tool"]["hook"]>[1]>[0],
    { status: "completed" | "error" }
>

/** Native shell only: its metadata.truncated bypasses the later generic truncator.
 * v1 parity (`messages/reset-carrier.ts`, v1 `appendResetMethod`): the same block, once, after
 * the invoking call's own output, only while the reset episode is active. */
export function appendNativeShellReset(
    event: After,
    policyOf: (sessionID: string) => SessionState | undefined,
    logger: Logger,
): boolean {
    // CP-ctx-074 §2.7: the native shell by its result, not by name alone.
    if (event.status !== "completed" || !isNativeShellResult(event)) return false
    const state = policyOf(event.sessionID)
    const carrier = state?.resetCarrier
    // The command fence authorized one row and call; a reused call ID elsewhere is not it.
    if (!state || !carrier || carrier.appended || carrier.invoker.callId !== event.id ||
        carrier.invoker.messageId !== event.messageID)
        return false
    if (!state.resetActive) {
        logger.forSession(event.sessionID).info("Reset protocol not appended - its episode ended before the call returned", {
            callId: event.id,
        })
        return false
    }
    const content = event.result.content
    const block = renderResetMethodBlock()
    if (typeof content === "string") {
        event.result = {
            ...event.result,
            content: content + (content ? (content.endsWith("\n") ? "\n" : "\n\n") : "") + block,
        }
    } else if (Array.isArray(content)) {
        // Keep every text/media item and its order. A new text item carries the method, as the
        // native shell carries its own notice.
        event.result = { ...event.result, content: [...content, { type: "text", text: block }] }
    } else return false
    // Never mark delivery before mutating the real, model-facing result.
    carrier.appended = true
    logger
        .forSession(event.sessionID)
        .info("Reset protocol appended to its invoking shell result", {
            callId: event.id,
            methodChars: block.length,
        })
    return true
}
