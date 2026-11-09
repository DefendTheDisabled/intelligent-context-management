import type { Context } from "@opencode-v2/plugin"
import type { ToolContext as NativeToolContext } from "@opencode/plugin/promise/tool"
import type { Registration } from "@opencode/plugin/promise/registration"
import type { Permission } from "@opencode/schema/permission"
import { z } from "zod"
import type { ToolContext } from "../tool"

export type ToolEffect = "allow" | "ask" | "deny"
export interface CoreTool {
    description: string
    args: z.ZodRawShape
    execute(args: any, context: ToolContext): Promise<string>
}
// The installed stock build SDK predates K-13. Describe only its verified public
// extension (fe23 plugin/promise/permission.ts); absence is an error, not a fallback.
type ToolHost = Pick<Context, "tool" | "location" | "permission"> & {
    permission: { defaults?: (rules: Permission.Ruleset) => Promise<Registration> }
}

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
    const enabled = Object.entries(definitions).filter(([, { effect }]) => registeredEffect(effect))
    let defaults: Registration | undefined
    let registration: Awaited<ReturnType<ToolHost["tool"]["transform"]>> | undefined
    let closing: Promise<void> | undefined
    const dispose = () =>
        (closing ??= (async () => {
            const errors: unknown[] = []
            for (const resource of [registration, defaults]) {
                try {
                    await resource?.dispose()
                } catch (error) {
                    errors.push(error)
                }
            }
            if (errors.length) throw errors[0]
        })())
    try {
        if (!active()) throw new Error("ICM activation is closed")
        if (!enabled.length) return { dispose }
        if (typeof host.permission.defaults !== "function")
            throw new Error("ICM management tools require Core permission defaults")
        // CP-ctx-075 V-1: config deny is absent; legacy ask means allow, never an
        // ICM-originated prompt. Core owns literal/global/agent/session precedence.
        defaults = await host.permission.defaults(
            enabled.map(([name, { effect }]) => ({
                action: name,
                resource: "*",
                effect: effect === "ask" ? "allow" : effect,
            })),
        )
        if (!active()) throw new Error("ICM activation is closed")
        registration = await host.tool.transform((editor) => {
            for (const [name, { tool }] of enabled) {
                editor.add({
                    name,
                    description: tool.description,
                    // ICM's zod supplies the Standard JSON Schema itself, rendered from its own registry. Core prefers
                    // it to its own converter (tool/runtime.ts standardJsonSchema), so every argument description
                    // reaches the model whatever zod Core carries (host-v2-tool-input; activation A7-04).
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
        if (!active()) throw new Error("ICM activation is closed")
        return { dispose }
    } catch (error) {
        try {
            await dispose()
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                "ICM tool registration failed during cleanup",
            )
        }
        throw error
    }
}
