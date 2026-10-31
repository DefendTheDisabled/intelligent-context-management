import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ManageToolContext } from "../../../tools/types"
import type { SessionState } from "../../../state/types"
import type { PluginConfig } from "../../../config"
import type { Logger } from "../../../logger"
import { readPolicyView, type RecordsSession } from "../policy-view"
import { commitFinishedGraph } from "./compile"
import { CorePreInstallRefusal } from "./errors"
import type { CoreView, RecordCore } from "./types"
import type { IcmV2State } from "../state"
import { planApplicationAppliedCalls, type AppliedCallPlan, type AppliedCallRestore } from "../applied-calls"
import { resolveStepOverflowCounter } from "../../../messages/overflow-protection"
import type { OverflowTokenCounter } from "../../../token-utils"
import type { PolicyBasis } from "../policy-view"
import type { FinishedGraph } from "./compile"
import type { CoreRecord } from "./types"
import { deriveCurrentCompressionSnapshot } from "../../../state/current-compression"

/** The accounting kernel prices the whole G/G' views with these ACTUAL input
 * overlays, not by re-running render-time CP-077 during its hiding lag. */
export interface RecordApplicationValuation {
    readonly basis: PolicyBasis
    readonly finished: FinishedGraph
    readonly counter: OverflowTokenCounter
    readonly beforeInputs: readonly CoreRecord[]
    readonly afterInputs: readonly CoreRecord[]
}

function ownerState(slot: RecordsSession, policy: SessionState): IcmV2State {
    return {
        ...slot.ownerState,
        stats: structuredClone(policy.stats),
        blockLabelHighWater: Math.max(
            slot.ownerState.blockLabelHighWater,
            policy.outputAuthority.nextCompressBlockId - 1,
        ),
    }
}
/** C-5/M2 elects when to install these hooks; no registration, binding switch or dispatch here. */
export function recordsToolBridge(
    core: RecordCore,
    getSlot: (sessionID: string) => RecordsSession,
    config: PluginConfig,
    logger: Logger,
    options: {
        revalue: (
            sessionID: string,
            view: CoreView,
        ) => Promise<{ state: IcmV2State; delta: unknown }>
        counter?: (state: SessionState, basis: PolicyBasis) => OverflowTokenCounter
        valueApplication?: (input: RecordApplicationValuation) => Promise<unknown>
        applied?: (sessionID: Session.ID, plan: AppliedCallPlan, revision: number, restoration?: AppliedCallRestore) => void
    },
): Required<Pick<ManageToolContext, "readPolicyView" | "commitPolicyGraph">> {
    return {
        async readPolicyView(sessionID) {
            const slot = getSlot(sessionID)
            const view = await readPolicyView(core, sessionID as Session.ID, slot, config, logger)
            return {
                ...view,
                retainQueueBasis() {
                    slot.queueBasis = slot.policy!.stagedOps.length ? view.basis : null
                },
            }
        },
        async commitPolicyGraph(input) {
            const slot = getSlot(input.sessionID),
                basis = input.basis
            if (!basis)
                throw new CorePreInstallRefusal(
                    "ICM execute has no fresh invocation-local policy basis",
                )
            const author = { kind: "tool-call" as const,
                messageID: input.authorMessageID as SessionMessage.ID, callID: input.callID }
            const finished: FinishedGraph = { graph: input.projected.outputAuthority,
                regions: input.projected.manage.regionRevisions,
                state: ownerState(slot, input.projected),
                delta: { total: input.effects.totalDelta, pre: input.effects.preAnchorDelta, post: input.effects.postAnchorDelta } }
            const counter = options.counter?.(input.projected, basis) ??
                resolveStepOverflowCounter(input.projected, config, basis.mapped.messages)
            const plan = planApplicationAppliedCalls(basis, finished, config, counter, author,
                deriveCurrentCompressionSnapshot(input.projected, basis.mapped.messages, "non-certifying").suppressedBlockIds)
            const removed = new Set([...plan.retire, ...plan.supersede.flatMap((edge) => edge.ids)])
            const beforeInputs = basis.view.records.flatMap((entry) =>
                !entry.masked && !entry.retired && (entry.meta as any)?.kind === "applied-call" && entry.record ? [entry.record] : [])
            const afterInputs = [...basis.view.records.flatMap((entry) =>
                !entry.masked && !entry.retired && !removed.has(entry.id) && (entry.meta as any)?.kind === "applied-call" && entry.record ? [entry.record] : []),
                ...plan.records] // Same-row deferred records are deliberately absent from this price.
            let delta = finished.delta
            if (options.valueApplication) delta = await options.valueApplication({ basis, finished, counter, beforeInputs, afterInputs })
            else if (plan.records.length || plan.retire.length)
                throw new CorePreInstallRefusal("ICM applied-call application requires the whole-view accounting kernel")
            const { result, correction, normalizationError, notificationError } = await commitFinishedGraph(
                core,
                input.sessionID as Session.ID,
                slot,
                basis,
                { ...finished, delta }, author,
                { revalue: (view) => options.revalue(input.sessionID, view),
                    appliedCalls: { plan, accepted: (revision, restoration) =>
                        options.applied?.(input.sessionID as Session.ID, plan, revision, restoration) } },
            )
            if (!result.ok)
                throw new CorePreInstallRefusal(
                    `ICM Core refused records: ${JSON.stringify(result.rejected)}`,
                )
            if (correction && !correction.ok)
                logger.warn("ICM normalization correction rejected; initial commit is applied", {
                    rejected: correction.rejected,
                })
            if (normalizationError)
                logger.warn("ICM normalization correction failed; initial commit is applied", {
                    error: String(normalizationError),
                })
            if (notificationError)
                logger.warn("ICM application notification failed; the commit is applied", { error: String(notificationError) })
        },
    }
}
