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
type ToolHost = Pick<Context, "tool" | "location" | "permission">

/**
 * C-29: config deny leaves a tool unregistered; legacy ask registers like allow.
 * Every invocation asks Core, never an ICM classifier. K-13 defaults follow global
 * wildcards, precede per-agent rules, and yield to named globals/session narrowing.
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
                    // Outside the session lock: a user prompt can outlive activation.
                    await host.permission.assert({
                        sessionID: native.sessionID,
                        agent: native.agent,
                        action: name,
                        resources: ["*"],
                        save: ["*"],
                        source: { type: "tool", messageID: native.messageID, id: native.id },
                    })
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
                        // The host assert already decided; a retained v1 petition adds no prompt.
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
