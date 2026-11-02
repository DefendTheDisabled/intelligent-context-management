import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { ResetCarrierRecord, SessionState, WithParts } from "../../state/types"
import { checkResetFirstPresentation, reconcileResetInvoker, type ResetHistoryEvidence, type ResetInvokerReconciliation } from "../../messages/reset-carrier"
import { mapSourceRow, type StoredRow } from "./evidence"
import type { ContextDomain, LifecycleEvent, View } from "./owner-contract"
import type { IcmV2ContextEvent } from "./request-driver"
import { shellResultSpan } from "./shell-rows"

/** Reset METHOD policy belongs to ICM's context view, not D30's stored-notice first-sight
 * clock. Native conversion already performed refusal suppression. It also has no raw part
 * ordinals: resolve an ephemeral part ONLY within the recorded, authorized row and call.
 * No ordinary raw read, request/final-source probe, notice producer or second reset algorithm.
 * A later co-tenant mutation is outside this observation, as it was outside v1's transform.
 */
export function createIcmV2ResetDelivery(options: {
    context: Pick<ContextDomain, "bodies">
    config: PluginConfig
    logger: Logger
}) {
    // One transient first-row fact, not an entry/body cache or a durable delivery ledger.
    // It permits the accepted floor's re-render of THAT load to check the method again.
    let firstRows = new WeakMap<SessionState, { carrier: ResetCarrierRecord; row: string }>()
    const log = (state: SessionState) => options.logger.forSession(state.sessionId!)
    return {
        beforeNotices(event: Pick<IcmV2ContextEvent, "sessionID" | "assistantMessageID">,
            state: SessionState, messages: readonly WithParts[], afterFloor = false) {
            if (state.sessionId !== event.sessionID) throw new Error("ICM reset context session mismatch")
            const carrier = state.resetCarrier
            const first = firstRows.get(state)
            const recheck = afterFloor && !!carrier && first?.carrier === carrier && first.row === event.assistantMessageID
            if (!carrier || !state.resetActive || (!carrier.presentationPending && !recheck)) {
                if (!carrier || !state.resetActive) firstRows.delete(state)
                return checkResetFirstPresentation(state, options.config, log(state), [], "prompt")
            }
            const pending = carrier?.presentationPending
            const owners = messages.filter((message) => message.info.id === carrier.invoker.messageId)
            const parts = owners.length === 1 ? owners[0].parts.filter((part) =>
                part.type === "tool" && part.callID === carrier.invoker.callId) : []
            // Ambiguous/missing logical ownership supplies NO matching call, never another
            // row with the same call ID. The existing checker owns the resulting negative.
            const view = parts.length === 1 ? owners : []
            const result = checkResetFirstPresentation(state, options.config, log(state), view, "prompt",
                undefined, undefined, { partId: parts.length === 1 ? parts[0].id : undefined, recheck })
            if (pending && result === "settled" && carrier && event.assistantMessageID)
                firstRows.set(state, { carrier, row: event.assistantMessageID })
            if (result === "ended" || result === "dropped") firstRows.delete(state)
            return result
        },

        /** Only the named warm-lifecycle callback's fresh context.view({presented:false,
         * boundary:"latest"}) is admitted: never a presented/model-projected or narrowed view.
         * Completeness: fe23ae1491 ContextView.keys selects ALL session keys; view's raw branch
         * returns describe(keys), with population computed separately. C0 fake.ts uses state.rows.
         * A genuine reconcile can therefore prove a missed revert's whole-row deletion. Revert
         * uses its typed deleted IDs; a surviving raw row earns one targeted part-level proof.
         * Missing bodies with PRESENT metadata remain uncertain, never deletion evidence. */
        async lifecycle(event: LifecycleEvent, view: View, state: SessionState): Promise<ResetInvokerReconciliation> {
            const carrier = state.resetCarrier
            if (!carrier) return "absent"
            if (!state.resetActive) {
                firstRows.delete(state)
                return reconcileResetInvoker(state, log(state), [], undefined, "compaction")
            }
            if ((event.type !== "revert" && event.type !== "reconcile") || view.released) return "no-evidence"
            if (state.sessionId !== event.sessionID) throw new Error("ICM reset lifecycle session mismatch")
            const id = carrier.invoker.messageId
            let result: ResetInvokerReconciliation
            if (!view.rows.some((row) => row.id === id)) {
                if (event.type === "revert" && !event.deletedAssistantIDs.includes(id as SessionMessage.ID)) return "no-evidence"
                // Reconcile: derived from the COMPLETE raw metadata contract above, not a
                // fabricated revert event, model population or notice re-arm instruction.
                const history: ResetHistoryEvidence = { deletedMessageIds: [id] }
                result = reconcileResetInvoker(state, log(state), [], history, undefined)
            } else {
                try {
                    const rows = await options.context.bodies(event.sessionID, [id as SessionMessage.ID], { presented: false })
                    if (state.resetCarrier !== carrier || !state.resetActive) return "no-evidence"
                    if (rows.length !== 1 || rows[0].id !== id) return "no-evidence"
                    const row = rows[0] as unknown as StoredRow
                    const raw = mapSourceRow(event.sessionID, row, shellResultSpan(row, [row]))
                    if (!raw) return "no-evidence"
                    result = reconcileResetInvoker(state, log(state), [raw], undefined, undefined)
                } catch (error) {
                    log(state).error("ICM reset lifecycle evidence failed; deletion check deferred", { error: String(error) })
                    return "no-evidence"
                }
            }
            if (result === "ended" || result === "retired") firstRows.delete(state)
            return result
        },
        forget(state: SessionState) { firstRows.delete(state) },
        dispose() { firstRows = new WeakMap() },
    }
}
