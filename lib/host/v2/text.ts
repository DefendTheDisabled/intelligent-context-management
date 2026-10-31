import type { ModelRef } from "./source"
import { stripIcmMessageIdTags } from "../../messages/utils"

/** S7 storage stripping. Core separately strips source presentation before records. */
export interface CompletedText {
    readonly sessionID: string
    readonly agent: string
    readonly model: ModelRef
    readonly assistantMessageID: string
    readonly ordinal: number
    text: string
}
export interface TextCompletionHost {
    hook(
        name: "text.completed",
        callback: (event: CompletedText) => void,
    ): Promise<{
        dispose(): Promise<void>
    }>
}
export function registerTextCompletion(
    host: TextCompletionHost,
    ownsSession: (sessionID: string) => boolean,
): Promise<{ dispose(): Promise<void> }> {
    return host.hook("text.completed", (event) => {
        if (ownsSession(event.sessionID)) event.text = stripIcmMessageIdTags(event.text)
    })
}
