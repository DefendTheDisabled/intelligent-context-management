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
            const { result, correction, normalizationError } = await commitFinishedGraph(
                core,
                input.sessionID as Session.ID,
                slot,
                basis,
                {
                    graph: input.projected.outputAuthority,
                    regions: input.projected.manage.regionRevisions,
                    state: ownerState(slot, input.projected),
                    delta: {
                        total: input.effects.totalDelta,
                        pre: input.effects.preAnchorDelta,
                        post: input.effects.postAnchorDelta,
                    },
                },
                {
                    kind: "tool-call",
                    messageID: input.authorMessageID as SessionMessage.ID,
                    callID: input.callID,
                },
                { revalue: (view) => options.revalue(input.sessionID, view) },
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
        },
    }
}
