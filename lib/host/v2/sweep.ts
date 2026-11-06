import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { SessionState, ToolParameterEntry, WithParts } from "../../state/types"
import type { ManageToolContext } from "../../tools/types"
import {
    creditSweepCandidate,
    detachSweepState,
    formatSweepMessage,
    selectSweepTargets,
    type SweepSelection,
} from "../../commands/sweep"
import { buildRawMessageIndex } from "../../messages/active-representation"
import { selectProviderReading } from "../../messages/sync"
import { prepareOrdinaryDependencies } from "../../state/ordinary-accounting"
import { prepareStatsForPositiveCredit } from "../../state/ordinary-counter-epoch"
import { armPostManagementBaseline } from "../../state/post-management-baseline"
import { runDurableMutation } from "../../state/mutation-lane"
import { getDisplayCeiling } from "../../shared-utils"
import { CorePreInstallRefusal } from "./records/errors"
import { operatorBoundSeq } from "./records/compile"

/** A session loaded for a command (a restart) has its history but no accounting yet: the kernel
 * credits an application only against a reading this process prepared, which the session's next
 * request supplies. Said plainly, with what to do, rather than v1's no-reading text. */
export const SWEEP_BEFORE_PREPARATION =
    "Nothing swept: ICM has not prepared a request in this session since OpenCode started. Send a message in it, then run /icm sweep again."
/** v1's decline text when no reading can value the application. */
const NO_READING =
    "Nothing swept: the current request has no accepted provider reading in the same ordinary counter epoch."

type Bridge = Required<Pick<ManageToolContext, "readPolicyView" | "commitPolicyGraph">>
type Accepted = Exclude<Awaited<ReturnType<Bridge["commitPolicyGraph"]>>, void>
type Candidate =
    | { kind: "report"; message: string }
    | {
          kind: "sweep"
          state: SessionState
          messages: WithParts[]
          basis: NonNullable<Parameters<Bridge["commitPolicyGraph"]>[0]["basis"]>
          selection: Extract<SweepSelection, { kind: "selected" }>
          tokensSaved: number
          toolMetadata: Map<string, ToolParameterEntry>
          accepted?: Accepted
      }

/**
 * `/icm sweep` on v2 (CP-ctx-074 C-33): v1's selection, protection, valuation and after-part
 * revisions on a detached candidate, committed through the execute bridge with an `operator`
 * author, then installed in place. v1's sidecar save, reading-currency re-binding and compaction
 * processing are host duties Core and the accounting kernel own here; the kernel values the
 * accepted application, so its credit, not the prepared estimate, is reported and installed.
 */
export async function runNativeSweep(input: {
    sessionID: string
    live: SessionState
    args: string[]
    config: PluginConfig
    logger: Logger
    workingDirectory: string
    bridge: Bridge
}): Promise<string> {
    const { sessionID, live, args, config, logger, bridge } = input
    let result: Candidate
    try {
        result = await runDurableMutation<Candidate, Candidate>(sessionID, {
            prepare: async () => {
                let view: Awaited<ReturnType<Bridge["readPolicyView"]>>
                try {
                    view = await bridge.readPolicyView(sessionID)
                } catch (error) {
                    if (error instanceof CorePreInstallRefusal) throw error
                    throw new CorePreInstallRefusal(`ICM policy read failed before sweep: ${String(error)}`)
                }
                const messages = view.rawMessages
                const state = detachSweepState(live)
                await prepareOrdinaryDependencies(state, selectProviderReading(messages))
                const raw = buildRawMessageIndex(messages)
                const bound = operatorBoundSeq(view.basis, raw.messagesById)
                // Core accepts a target only in a settled assistant row (completed, every tool item
                // terminal), and only at or before the operator's bound (R-40). An unfinished row
                // can sit before a newer non-assistant row, so the bound alone does not exclude it.
                const inFlight = (callID: string) => {
                    const parent = raw.toolsByCallId.get(callID)?.parentMessageId
                    if (parent === undefined) return false
                    const row = view.basis.mapped.rowByID.get(parent)
                    if (row !== undefined && row.seq > bound) return true
                    const message = raw.messagesById.get(parent)
                    return message?.info.role === "assistant" && (message.info.time.completed === undefined ||
                        message.parts.some((part: any) => part.type === "tool" &&
                            part.state?.status !== "completed" && part.state?.status !== "error"))
                }
                const selection = selectSweepTargets(state, config, logger, messages, args, inFlight)
                if (selection.kind === "report") return { kind: "report", message: selection.message }
                // v1 declines when no accepted reading establishes an ordinary epoch to credit in.
                if (state.ordinaryCounterEpoch === null) return { kind: "report", message: NO_READING }
                const { tokensSaved, toolMetadata } = creditSweepCandidate(state, messages, selection, logger)
                return { kind: "sweep", state, messages, basis: view.basis, selection, tokensSaved, toolMetadata }
            },
            persist: async (candidate) => {
                if (candidate.kind !== "sweep") return
                const accepted = await bridge.commitPolicyGraph({
                    sessionID,
                    operator: true,
                    projected: candidate.state,
                    basis: candidate.basis,
                    effects: {
                        representation: "bound-real",
                        totalDelta: candidate.tokensSaved,
                        preAnchorDelta: 0,
                        postAnchorDelta: candidate.tokensSaved,
                        credit: candidate.tokensSaved,
                        perIntentSummaryAfter: new Map(),
                        perIntentSiblingDelta: new Map(),
                    },
                })
                if (accepted) candidate.accepted = accepted
            },
            abandon: (candidate) => { if (candidate.kind === "sweep") candidate.accepted?.abandon?.() },
            install: (candidate) => {
                if (candidate.kind !== "sweep") return candidate
                const accepted = candidate.accepted
                accepted?.beforeInstall?.()
                const effects = accepted?.effects
                const credit = effects?.credit ?? candidate.tokensSaved
                // In place, never a stale whole-state assignment: the driver owns the rest.
                live.outputAuthority = effects?.acceptedProducts?.outputAuthority ?? candidate.state.outputAuthority
                if (effects?.acceptedProducts) {
                    live.manage = effects.acceptedProducts.manage
                    live.accumulationAnchor = effects.acceptedProducts.accumulationAnchor
                }
                // v1's credit sequence (`creditSweepCandidate`), with the kernel's accepted credit.
                prepareStatsForPositiveCredit(live, credit, effects?.acceptedStatsEpoch)
                live.stats.manageTokenCounter += credit
                live.stats.totalManageTokens += live.stats.manageTokenCounter
                live.stats.manageTokenCounter = 0
                // v1's sticky baseline; the kernel's guarded occupancy when it supplies one.
                const lastTokens = live.contextAwareness.lastTokenCount
                const ceiling = getDisplayCeiling(live)
                if (lastTokens !== null && ceiling > 0) {
                    const approx = effects?.removalGuard?.count ?? Math.max(0, lastTokens - credit)
                    armPostManagementBaseline(
                        live,
                        candidate.messages,
                        approx,
                        Math.round((approx / ceiling) * 100),
                        effects?.removalGuard,
                    )
                }
                accepted?.installed?.()
                candidate.tokensSaved = credit
                return candidate
            },
        })
    } catch (error) {
        if (!(error instanceof CorePreInstallRefusal)) throw error
        // The refusal's message is execute's queue wording; its detail names the cause.
        const message = /no usable reading\/prepared scope/.test(error.detail)
            ? NO_READING
            : `Nothing swept: ${error.detail}`
        logger.info("Sweep command declined before any Core write", { reason: error.detail })
        return message
    }
    if (result.kind === "report") return result.message
    const { newToolIds, mode, skipped } = result.selection
    logger.info("Sweep command completed", {
        toolsSwept: newToolIds.length,
        tokensSaved: result.tokensSaved,
        skipped,
        mode,
        tools: Array.from(result.toolMetadata.entries()).map(([id, entry]) => ({ id, tool: entry.tool })),
    })
    return formatSweepMessage(
        newToolIds.length,
        result.tokensSaved,
        mode,
        newToolIds,
        result.toolMetadata,
        input.workingDirectory,
        skipped,
    )
}
