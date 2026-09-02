import { tool } from "@opencode-ai/plugin"
import type { ManageToolContext } from "./types"
import { executePruneOperation } from "./prune-shared"
import { loadPrompt } from "../prompts"
import { invocationCallId } from "../state/staged-queue"

const PRUNE_TOOL_DESCRIPTION = loadPrompt("prune-tool-spec")

export function createPruneTool(ctx: ManageToolContext): ReturnType<typeof tool> {
    return tool({
        description: PRUNE_TOOL_DESCRIPTION,
        args: {
            ids: tool.schema
                .array(tool.schema.string())
                .describe(
                    'Targets to prune: compound refs — a tool output from the <manageable-outputs> list (e.g., "msg0005-01NFqK"), or a promoted async Task callback\'s returned region (e.g., "msg0042-task_result") — which may be mixed in one call; or eligible compressed-block IDs (e.g., "b3"), which take a call of their own',
                ),
        },
        async execute(args, toolCtx) {
            const invokingCallId = invocationCallId(toolCtx)
            // M1 fix: phase gate BEFORE argument validation (§5.4)
            const state = ctx.getState(toolCtx.sessionID)
            // Session-scoped logger (DD-1/R1): arg-validation logs land in this
            // session's per-session file. executePruneOperation self-scopes too.
            const slog = ctx.logger.forSession(toolCtx.sessionID)
            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error("Invalid ICM tool use; respect phase boundaries.")
            }

            try {
                if (!args.ids || !Array.isArray(args.ids) || args.ids.length === 0) {
                    slog.debug("Prune tool called without ids: " + JSON.stringify(args))
                    throw new Error(
                        "Missing ids. You must provide at least one compound ref to prune.",
                    )
                }

                if (!args.ids.every((id) => typeof id === "string" && id.trim() !== "")) {
                    slog.debug("Prune tool called with invalid ids: " + JSON.stringify(args))
                    throw new Error(
                        'Invalid ids. All IDs must be compound ref strings (e.g., "msg0005-01NFqK") from the <manageable-outputs> list, or compressed-block IDs (e.g., "b3").',
                    )
                }

                const numericIds = args.ids
                const reason = "noise"

                return await executePruneOperation(
                    ctx,
                    toolCtx,
                    numericIds,
                    reason,
                    "Prune",
                    undefined,
                    invokingCallId,
                )
            } catch (error) {
                state.lastManagementSucceeded = false
                state.turnHasUnresolvedManagementRetry = true
                throw error
            }
        },
    })
}
