/**
 * Kernel-level tool and command tests: the inputs the 3.x handlers require, built from the test's
 * own state and messages (CP-ctx-074 S-31, S-48; necessity recheck N1).
 *
 * WHAT CHANGED. The 3.x tool handlers (`lib/tools/{compress,distill,prune-shared,execute}.ts`)
 * read every action's raw messages through `ctx.readPolicyView` and commit through
 * `ctx.commitPolicyGraph`; both are required, because on v2 every tool is built from the records
 * bridge (`host/v2/activation-services.ts` spreads `services.toolBridge`). `handleInitManagement`
 * and `handleReset` require `persistCandidate`, which the native IPC authority always supplies
 * (`ipc-server.ts`). Their v1 sidecar branches — the `client.session.messages` fetch, the
 * tool-time `ensureSessionInitialized` restore, the tool-local `syncToolCache`, the
 * `saveSessionState` / `saveCandidateSessionState` writes and reset's `markPersistPending` — are
 * removed from the 3.x line.
 *
 * WHAT THIS GIVES. Many suites test the shared staging/validation KERNEL those handlers run,
 * against state and messages the test builds itself. The wrappers below give each handler the
 * inputs its removed branch gave the kernel, and no more:
 *   - every handler: the messages the test's mock `client.session.messages` returns, read when
 *     the handler reads its policy view;
 *   - extract-distill and prune: the tool cache synced over them first, as v1's handlers did (the
 *     records bridge's `readPolicyView` syncs for every tool);
 *   - compress: the step chronology walked over them with the journal's omissions, computed when
 *     the handler reads it, as v1's fallback did;
 *   - execute: nothing else, as v1's execute fetched only;
 *   - init-management / reset: a candidate writer that accepts.
 * Expectations are unchanged. A context that already carries a bridge member, or a command
 * context that already carries `persistCandidate`, keeps it; the wrappers never mutate the
 * caller's context, so one context can serve several handlers, and a test that later replaces
 * `ctx.client` is read at call time.
 *
 * WHAT IT IS NOT. It is not the records bridge. It reads no Core view, decodes no records,
 * rebuilds no labels and writes nothing: `commitPolicyGraph` resolves void, so an execute
 * installs the prepared effects with no durable write. A test whose subject is the bridge, Core
 * records, cold restoration or the commit uses the real bridge (`host/v2/records/tool-bridge.ts`;
 * the `host-v2-*` suites). A test whose subject was the v1 sidecar save or tool-time restore is
 * v1-only and stays in canonical v1, not here.
 */
import type { ManageToolContext } from "../lib/tools/types"
import type { PolicyBasis } from "../lib/host/v2/policy-view"
import type { WithParts } from "../lib/state"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management"
import { buildManagementActiveView } from "../lib/messages/target-classification"
import { syncToolCache } from "../lib/state/tool-cache"
import { stepChronology } from "../lib/state/utils"
import { createCompressTool as compressTool } from "../lib/tools/compress"
import { createDistillTool as distillTool } from "../lib/tools/distill"
import { createPruneTool as pruneTool } from "../lib/tools/prune"
import { createExecuteTool as executeTool } from "../lib/tools/execute"
import { executePruneOperation as pruneOperation } from "../lib/tools/prune-shared"
import {
    handleInitManagement as initManagement,
    type InitManagementContext,
} from "../lib/commands/init-management"
import { handleReset as reset, type ResetContext } from "../lib/commands/reset"

export type KernelToolContext = Omit<ManageToolContext, "readPolicyView" | "commitPolicyGraph"> &
    Partial<Pick<ManageToolContext, "readPolicyView" | "commitPolicyGraph">>

/** No Core rows or mapping: no Core-kept summary keepers, as on v1. */
const NO_CORE_BASIS = { view: { rows: [] }, mapped: { bySeq: new Map() } } as unknown as PolicyBasis

/** Which of the removed branch's inputs a handler received (see the module comment). */
type Inputs = "fetch" | "sync"

/**
 * Certifying compression derivations this helper performs before an extract-distill or prune
 * handler runs: the tool-cache sync derives once (the records bridge's policy read does the
 * same before every tool) and supplies it as the read's `snapshot`, which the handler reuses
 * (fu1 F1), as v1's handlers shared their own derivation with the sync. A suite that counts
 * certifications per handler call adds this to the handler's own count.
 */
export const SYNC_INPUT_CERTIFICATIONS = 1

function rawPolicyView(ctx: KernelToolContext, inputs: Inputs): ManageToolContext["readPolicyView"] {
    return async (sessionID: string) => {
        const response = await ctx.client.session.messages({ path: { id: sessionID } })
        const payload = response?.data || response
        const rawMessages: WithParts[] = Array.isArray(payload) ? payload : []
        const state = ctx.getState(sessionID)
        const compression = inputs === "sync" ? deriveCurrentCompressionSnapshot(state, rawMessages) : undefined
        if (compression) {
            syncToolCache(
                state,
                ctx.config,
                ctx.logger.forSession(sessionID),
                rawMessages,
                compression.view.omittedMessageIds,
                buildManagementActiveView(state, rawMessages, compression.raw.orderedToolCallIds, undefined, compression),
            )
        }
        let chronology: ReturnType<typeof stepChronology> | undefined
        return {
            rawMessages,
            ...(compression ? { snapshot: compression } : {}),
            get chronology() {
                return (chronology ??= stepChronology(
                    state,
                    rawMessages,
                    deriveCurrentCompressionSnapshot(state, rawMessages).view.omittedMessageIds,
                    { includeToolParts: true },
                ))
            },
            basis: NO_CORE_BASIS,
            retainQueueBasis() {},
        }
    }
}

/** A per-handler view of `ctx` that reads through to it, plus the inputs that handler needs. */
function kernelContext(ctx: KernelToolContext, inputs: Inputs): ManageToolContext {
    return Object.create(ctx, {
        readPolicyView: { value: ctx.readPolicyView ?? rawPolicyView(ctx, inputs) },
        commitPolicyGraph: { value: ctx.commitPolicyGraph ?? (async () => undefined) },
    })
}

export const createCompressTool = (ctx: KernelToolContext) => compressTool(kernelContext(ctx, "fetch"))
export const createDistillTool = (ctx: KernelToolContext) => distillTool(kernelContext(ctx, "sync"))
export const createPruneTool = (ctx: KernelToolContext) => pruneTool(kernelContext(ctx, "sync"))
export const createExecuteTool = (ctx: KernelToolContext) => executeTool(kernelContext(ctx, "fetch"))
export const executePruneOperation = (
    ctx: KernelToolContext,
    ...rest: Parameters<typeof pruneOperation> extends [unknown, ...infer R] ? R : never
) => pruneOperation(kernelContext(ctx, "sync"), ...rest)

/** A native authority that accepts every candidate and writes nothing. */
const acceptCandidate = async (): Promise<boolean> => true

export const handleInitManagement = (
    ctx: Omit<InitManagementContext, "persistCandidate"> & Partial<Pick<InitManagementContext, "persistCandidate">>,
) => initManagement({ ...ctx, persistCandidate: ctx.persistCandidate ?? acceptCandidate })

export const handleReset = (
    ctx: Omit<ResetContext, "persistCandidate"> & Partial<Pick<ResetContext, "persistCandidate">>,
) => reset({ ...ctx, persistCandidate: ctx.persistCandidate ?? acceptCandidate })
