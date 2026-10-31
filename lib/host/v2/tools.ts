import type { Context } from "@opencode-v2/plugin"
import type { ToolContext as NativeToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { ToolContext } from "../tool"

export type ToolEffect = "allow" | "ask" | "deny"
export interface CoreTool {
    description: string
    args: z.ZodRawShape
    execute(args: any, context: ToolContext): Promise<string>
}
type ToolHost = Pick<Context, "tool" | "location">

/**
 * CP-ctx-074 §2.5 "Permission policy" (Revision 5, registration only): ICM `deny` means the
 * tool is not registered; ICM `ask` behaves as `allow` (CP-ctx-075). ICM writes no agent rules
 * and asserts no per-invocation permission: per-agent effects are the host's, through its
 * tool snapshot, which drops a tool whose last matching rule is a wildcard deny.
 */
export function registeredEffect(effect: ToolEffect): boolean {
    return effect !== "deny"
}

export async function registerManagementTools(
    host: ToolHost,
    definitions: Record<string, { effect: ToolEffect; tool: CoreTool }>,
    active: () => boolean = () => true,
    run?: <T>(sessionID: string, work: () => Promise<T>) => Promise<T>,
) {
    const registration = await host.tool.transform((editor) => {
        for (const [name, { effect, tool }] of Object.entries(definitions)) {
            if (!registeredEffect(effect)) continue
            editor.add({
                name,
                description: tool.description,
                input: z.object(tool.args),
                options: { codemode: false },
                execute: async (args: unknown, native: NativeToolContext) => {
                    if (!active()) throw new Error("ICM activation is closed")
                    const context = {
                        sessionID: native.sessionID,
                        messageID: native.messageID,
                        callID: native.id,
                        agent: native.agent,
                        directory: host.location.directory,
                        worktree: host.location.directory,
                        abort: native.signal,
                        metadata: (input: Parameters<ToolContext["metadata"]>[0]) => {
                            // v1 ignores the returned Promise; register progress without an
                            // unhandled rejection. Core tool output remains the final content.
                            void native.progress(input.metadata ?? {}).catch(() => {})
                        },
                        // Registration is the whole policy: a core consent petition is granted.
                        ask: async () => {},
                    }
                    const execute = () => tool.execute(args, context)
                    return { content: await (run ? run(native.sessionID, execute) : execute()) }
                },
            })
        }
    })
    return { dispose: () => registration.dispose() }
}
