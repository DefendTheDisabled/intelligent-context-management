import type { ModelRef } from "./source"

/** TODO(C-8): wire this storage-strip helper at owner activation. No seam tracker. */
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
export function registerTextCompletion(_host: TextCompletionHost): never {
    throw new Error("TODO(C-8): bind storage stripping to the shared tag grammar")
}
