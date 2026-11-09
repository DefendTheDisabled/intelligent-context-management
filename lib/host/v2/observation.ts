import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Logger } from "../../logger"
import { observeTerminalAssistant } from "../../hooks"
import { clearTurnBoundary } from "../../state/phase-lifecycle"
import { beginNoticePreparation } from "../../state/notice-delivery"
import { getLastUserMessage } from "../../shared-utils"
import { isIcmTurnBoundaryMessage } from "../../messages/utils"
import { mapSourceRow, nativeNoticeMarker, type StoredRow } from "./evidence"
import type { ContextDomain, View } from "./owner-contract"
import type { IcmV2OwnerSession } from "./owner"
import type { IcmV2ContextEvent } from "./request-driver"
import { settleIcmReceiptDecision } from "./state-commit"

interface Observation {
    turn: string | null
    cursor: string | null
    terminal?: SessionMessage.ID
    holds: boolean
    icm: boolean
}
const management = new Set(["prune", "extract-distill", "compress", "execute-management"])

/** Only ids in THIS context event may supply new turns. Terminal evidence additionally reads
 * the exact preceding prepared assistant, which can be absent from conversion (empty/reasoning
 * only). No afterSeq feed, source-history cache or receipt-as-history shortcut. */
export function createIcmV2Observation(core: ContextDomain, logger: Logger, receipts?: {
    pending: (id: Session.ID) => readonly string[]
    observed: (id: Session.ID, rows: View["rows"]) => void
    /** O1: stored rows read by id, which carry no seq (request-driver.ts NoticeReceipt.rowSeen). */
    present: (id: Session.ID, rows: readonly StoredRow[]) => void
}) {
    let observations = new WeakMap<IcmV2OwnerSession, Observation>()
    const read = async (id: Session.ID, ids: readonly string[]) => ids.length
        ? await core.bodies(id, ids as readonly SessionMessage.ID[], { presented: false }) as unknown as readonly StoredRow[]
        : []
    const turn = (id: Session.ID, row: StoredRow) => {
        const mapped = mapSourceRow(id, row)
        return !!mapped && isIcmTurnBoundaryMessage(mapped)
    }
    /** Reuse the owner's cold/lifecycle metadata read. Only synthetic bodies are needed for
     * marker truth; chunks stop once both booleans and the latest synthetic turn are known.
     * Worst case is one synthetic-class scan per cold load/lifecycle, never per ordinary row. */
    const prepareSeed = async (id: Session.ID, entry: IcmV2OwnerSession, view: View) => {
        if (!view.population) throw new Error("ICM observation requires Core's population")
        const previous = observations.get(entry)
        const skipped = new Set(view.population.skipped)
        // Q-AT: a user-only note maps to a user message, so it would pass as a turn; it is no input.
        const rows = view.rows.filter((row) => row.seq >= view.population!.boundary && !row.keepOnly && !skipped.has(row.seq) && row.userOnly !== true)
        const base = rows.findLast((row) => ["user", "skill", "location-switched"].includes(row.type))
        const state: Observation = {
            turn: base?.id ?? null,
            cursor: base?.id ?? null,
            terminal: rows.findLast((row) => row.type === "assistant")?.id as SessionMessage.ID | undefined,
            holds: false,
            icm: false,
        }
        const synthetics = rows.filter((row) => row.type === "synthetic").reverse()
        let turnResolved = false
        try {
            for (let n = 0; n < synthetics.length; n += 16) {
                const chunk = synthetics.slice(n, n + 16)
                const bodies = new Map((await read(id, chunk.map((row) => row.id))).map((row) => [row.id, row]))
                for (const meta of chunk) {
                    const row = bodies.get(meta.id)
                    if (!row) continue // absence is never deletion/cadence evidence
                    const marker = nativeNoticeMarker(row)
                    state.holds ||= !!marker
                    state.icm ||= marker?.producer === "icm"
                    if (!turnResolved && meta.seq > (base?.seq ?? -1) && turn(id, row)) {
                        state.turn = row.id
                        state.cursor = row.id
                        turnResolved = true
                    }
                }
                if (state.icm && (turnResolved || chunk.at(-1)!.seq <= (base?.seq ?? -1))) break
            }
        } catch (error) {
            throw error // the prior complete observation remains intact
        }
        return () => {
            if (observations.get(entry) !== previous || !entry.policy) return
            receipts?.observed(id, view.rows) // includes currently omitted receipts
            observations.set(entry, state)
            entry.policy!.historyHoldsNotice = state.holds
        }
    }
    const seed = async (id: Session.ID, entry: IcmV2OwnerSession, view: View) =>
        (await prepareSeed(id, entry, view))()
    return {
        seed,
        prepareSeed,
        forget(entry: IcmV2OwnerSession) { observations.delete(entry) },
        dispose() { observations = new WeakMap() },
        /** `terminalAt`: the prepared row this row's context hook saw, for a capture run later (F5). */
        async observe(event: IcmV2ContextEvent, entry: IcmV2OwnerSession, terminalAt?: { readonly prepared: string | undefined }) {
            let observation = observations.get(entry)
            if (!observation) {
                await seed(event.sessionID, entry, await core.view(event.sessionID, { presented: false, boundary: "latest" }))
                observation = observations.get(entry)!
            }
            const policy = entry.policy!
            const ids: string[] = []
            for (let i = event.messages.length - 1; i >= 0; i--) {
                const message = event.messages[i]
                if (message.role !== "user" || !message.id || message.id.startsWith("ctx_")) continue
                if (message.id === observation.cursor) break
                ids.push(message.id)
            }
            // The event itself chooses membership/order; a concurrent append outside it cannot
            // become an early turn. Unstored plugin messages never become an identity watermark.
            const raw = new Map((await read(event.sessionID, [...new Set(ids)])).map((row) => [row.id, row]))
            const pending = new Set(receipts?.pending(event.sessionID))
            if (ids.some((id) => pending.has(id) && raw.has(id))) {
                // O1: revert needs only whether a receipt's row survives it, which a read of the row
                // answers then (NoticeReceipt.rowSeen), so no seq and no metadata view is read here.
                // As the view did, record every pending own receipt now stored, not only this event's:
                // this event's bodies are already read, the rest (at most the five retained) by id.
                const others = [...pending].filter((id) => !raw.has(id))
                try {
                    receipts!.present(event.sessionID, [...raw.values(), ...await read(event.sessionID, others)])
                } catch (error) {
                    logger.forSession(event.sessionID).warn("ICM notice receipt rows unavailable; revert will recompose conservatively", { error: String(error) })
                }
            }
            // F1-R1: a revert's receipt decision begun across these reads lands before this row's
            // notice preparation and turn, as the synchronous seq decision already had.
            const settling = settleIcmReceiptDecision(entry)
            if (settling) await settling
            const mapped = ids.flatMap((id) => {
                const row = raw.get(id)
                if (!row) return []
                const marker = nativeNoticeMarker(row)
                observation!.holds ||= !!marker
                observation!.icm ||= marker?.producer === "icm"
                const message = mapSourceRow(event.sessionID, row)
                if (!message) return []
                message.host!.request = { agent: event.agent, model: event.model }
                return [message]
            }).reverse()
            const currentTurn = getLastUserMessage(mapped)?.info.id ?? observation.turn
            observation.cursor = ids.find((id) => raw.has(id)) ?? observation.cursor
            observation.turn = currentTurn
            policy.historyHoldsNotice = observation.holds
            // This FALSE is deliberate and unconditional. Complete raw absence is not a v2
            // deletion proof either; only the driver's typed revert entry can re-arm a receipt.
            beginNoticePreparation(policy, [], false, observation.icm)
            const isNewTurn = currentTurn !== null && policy.lastUserMessageId !== null && currentTurn !== policy.lastUserMessageId
            policy.isNewTurnThisStep = isNewTurn || (currentTurn !== null && policy.lastUserMessageId === null && policy.contextAwareness.activated)
            policy.lastUserMessageId = currentTurn
            const terminal = (terminalAt ? terminalAt.prepared : entry.preparedPopulation?.assistantMessageID) ?? observation.terminal
            const latest = event.messages.findLast((message) => message.role === "assistant" && !!message.id && !message.id.startsWith("ctx_"))
            const assistant = latest?.id === terminal ? latest : undefined
            policy.lastStepHadManagementTool = !!assistant && Array.isArray(assistant.content) && assistant.content.some((part) => part.type === "tool-call" && management.has(part.name))
            if (terminal && terminal !== policy.lastObservedTerminalAssistantId) {
                if (!policy.contextAwareness.managementPhaseActive) {
                    // These are exactly the inactive branch's state effects; no terminal grade
                    // can close an inactive phase, so do not hydrate its (possibly large) body.
                    policy.lastObservedTerminalAssistantId = terminal
                    clearTurnBoundary(policy)
                } else {
                    const rows = await read(event.sessionID, [terminal])
                    // F1-R1: and before the terminal grade a re-armed management notice resets.
                    const settled = settleIcmReceiptDecision(entry)
                    if (settled) await settled
                    const row = rows.find((row) => row.id === terminal && row.type === "assistant")
                    const message = row && mapSourceRow(event.sessionID, row)
                    if (message) observeTerminalAssistant(policy, [message], logger.forSession(event.sessionID))
                }
            }
            return { isNewTurn }
        },
    }
}
