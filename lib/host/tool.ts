// The v1 plugin helper is an identity function plus zod. Keep that contract
// locally so importing ICM's core tools never imports either host's runtime.
import { z } from "zod"

export type ToolContext = {
    sessionID: string
    messageID: string
    agent: string
    directory: string
    worktree: string
    abort: AbortSignal
    metadata(input: { title?: string; metadata?: Record<string, any> }): void
    ask(input: {
        permission: string
        patterns: string[]
        always: string[]
        metadata: Record<string, any>
    }): Promise<void>
}

export function tool<Args extends z.ZodRawShape>(input: {
    description: string
    args: Args
    execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<string>
}) {
    return input
}
tool.schema = z
