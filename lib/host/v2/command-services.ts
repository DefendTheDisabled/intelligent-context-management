import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type {
    IcmIpcServerOptions,
    IpcPayload,
    IcmNativeCommandAuthority,
    IcmNativeCommandInvocation,
} from "../../ipc-server"
import type { SessionState, ToolCallBoundary } from "../../state/types"
import type { CommandInstallation } from "../../commands/types"
import { v2ToolRow } from "../tool-binding"
import type { Activation } from "./activation"
import type { ContextDomain, View } from "./owner-contract"
import type { IcmV2OwnerSession } from "./owner"
import { readPolicyView } from "./policy-view"
import { loadIcmV2State } from "./loaded-state"
import { commitIcmV2StateRebased } from "./state-commit"
import { lifetimeTenureOf, observeStateOnlyAccountingCommit } from "./accounting-facts"
import type { IcmV2State } from "./state"
import { MISSING_INVOKER_MESSAGE } from "./shell"
import { readHandoverBoundary, rejectHandedOver, scopeToHandover, commitRefusalMessage, captureHandoverRefusal, isHandedOver, refuseLifetime, tenureChanged, tenureStartOf } from "./handover"

type Proof = {
    source: "tool" | "session"
    messageID: string
    seq: number
    callID?: string
    invoker?: ToolCallBoundary
}
const unresolved =
    "ICM could not authorize this command: the invoking shell tool call could not be resolved in this session."
/** CP-ctx-086 §2.4.2: only for terminal evidence (a terminal status or a completion time). */
export const FINISHED_INVOKER_MESSAGE =
    "ICM could not authorize this command: the shell call that ran it has already finished. Authority commands must run inside a live shell call."

/** C-15's existing IPC adapter, not another command grammar or raw-history ledger. */
export function createIcmV2CommandServices(options: {
    context: ContextDomain
    getSlot(sessionID: Session.ID): IcmV2OwnerSession | undefined
    config: PluginConfig
    logger: Logger
    activation: Pick<Activation, "closed">
    /** Bounded session-shell arrival check; injected only to avoid wall-clock tests. */
    now?: () => number
    sleep?: (milliseconds: number) => Promise<void>
}): NonNullable<IcmIpcServerOptions["native"]> {
    const { context, config, logger, activation } = options
    const now = options.now ?? Date.now
    const sleep = options.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)))
    const slotFor = (id: string) => {
        if (activation.closed) throw new Error("ICM activation is closed")
        const slot = options.getSlot(id as Session.ID)
        if (!slot?.policy)
            throw new Error("ICM is not managing this session now; no runtime state is available.")
        return slot
    }
    const prove = async (payload: IpcPayload, check: () => void, expected?: Proof, view?: View): Promise<Proof> => {
        const id = payload.sessionId as Session.ID
        const refuse = captureHandoverRefusal(context, id)
        if (!payload.messageID || !payload.shellSource) throw new Error(unresolved)
        if (payload.shellSource === "tool" && !payload.invokerCallId)
            throw new Error(MISSING_INVOKER_MESSAGE)
        if (payload.shellSource === "session" && payload.invokerCallId) throw new Error(unresolved)
        const deadline = now() + (payload.shellSource === "session" && !expected ? 2000 : 0)
        let rows
        do {
            check()
            rows = await context.bodies(id, [payload.messageID as SessionMessage.ID], {
                presented: false,
            })
            check()
            if (rows.length || now() >= deadline) break
            await sleep(50)
        } while (true)
        if (rows.length !== 1 || rows[0].id !== payload.messageID) throw new Error(unresolved)
        view ??= await context.view(id, { presented: false, boundary: "latest" })
        check()
        const handover = await readHandoverBoundary(context, id, view, true)
        rejectHandedOver(view, handover, refuse)
        view = scopeToHandover(view, handover)
        check()
        if (view.owner !== "icm") throw new Error(unresolved)
        const metadata = view.rows.find((item) => item.id === payload.messageID)
        if (!metadata || (expected && metadata.seq !== expected.seq)) throw new Error(unresolved)
        // CP-ctx-086 §2.4.1: identity and liveness are judged on a fresh read of the invoking row,
        // taken after the view and handover awaits, never on the arrival snapshot. Liveness is
        // Core's stored state (`running`, no completion time), not the OS process.
        const fresh = await context.bodies(id, [payload.messageID as SessionMessage.ID], { presented: false })
        check()
        if (fresh.length !== 1 || fresh[0].id !== payload.messageID) throw new Error(unresolved)
        const row = fresh[0]
        if (payload.shellSource === "session") {
            if (row.type !== "shell" || metadata.type !== "shell") throw new Error(unresolved)
            if (row.status !== "running" || row.time.completed !== undefined) throw new Error(FINISHED_INVOKER_MESSAGE)
            return { source: "session", messageID: row.id, seq: metadata.seq }
        }
        if (row.type !== "assistant") throw new Error(unresolved)
        const matches = row.content.flatMap((item, ordinal) =>
            item.type === "tool" && item.id === payload.invokerCallId ? [{ item, ordinal }] : [],
        )
        // `executed` is Core's provider-executed marker (a hosted call), not completion: no local
        // shell can run icm-cmd from a hosted call, whatever its state.
        if (
            matches.length !== 1 ||
            v2ToolRow(matches[0].item.name).kind !== "shell" ||
            matches[0].item.executed
        )
            throw new Error(unresolved)
        const call = matches[0].item
        if (call.state.status === "streaming") throw new Error(unresolved)
        if (call.state.status !== "running" || call.time.completed !== undefined)
            throw new Error(FINISHED_INVOKER_MESSAGE)
        const invoker: ToolCallBoundary = {
            kind: "tool-call",
            messageId: row.id,
            partId: `${row.id}#${matches[0].ordinal}`,
            callId: payload.invokerCallId!,
        }
        return {
            source: "tool",
            messageID: row.id,
            seq: metadata.seq,
            callID: payload.invokerCallId,
            invoker,
        }
    }
    const capture = (id: string, expected?: SessionState): IcmNativeCommandInvocation => {
        const entry = slotFor(id), policy = expected ?? entry.policy!
        let acceptedRevision: number | undefined
        const owned = () => !activation.closed && options.getSlot(id as Session.ID) === entry && entry.policy === policy
        const check = () => {
            if (!owned())
                throw new Error(acceptedRevision === undefined
                    ? "ICM command authorization is no longer current. Check the current phase before retrying."
                    : "Core accepted this command's durable write, but its authorization is no longer current. Check the current phase before retrying.")
        }
        check()
        return {
            check,
            async authorize(payload): Promise<IcmNativeCommandAuthority> {
                if (payload.sessionId !== id) throw new Error(unresolved)
                check()
                const proof = await prove(payload, check)
                check()
                let installation: (() => CommandInstallation) | undefined
                return {
                    check,
                    beforeInstall() { check(); return installation?.() },
                    async confirmLive() {
                        check()
                        await prove(payload, check, proof)
                        check()
                    },
                    invoker: proof.invoker,
                    async persistCandidate(command, candidate) {
                        check()
                        installation = undefined
                        const sessionID = id as Session.ID
                        const epoch = policy.checkpointEpoch
                        const used = policy.initManagementUsedThisEpoch
                        const cycles = policy.contextAwareness.managementCycleCount
                        const phase = policy.contextAwareness.managementPhaseActive
                        const applied = policy.phaseHadManagementTool
                        const reason = policy.phaseReason
                        const cooldown = policy.cooldownPending
                        const compact = policy.resolvedMode === "compact"
                        let acceptedState: IcmV2State | undefined
                        const awareness = candidate.session.contextAwareness as
                            | { activated?: boolean; managementCycleCount?: number }
                            | undefined
                        if (!awareness || typeof awareness.activated !== "boolean") return false
                        const delta = command === "reset" && phase && applied ? 1 : 0
                        const current = () => {
                            check()
                            return policy.checkpointEpoch === epoch &&
                                policy.initManagementUsedThisEpoch === used &&
                                policy.contextAwareness.managementCycleCount === cycles &&
                                policy.contextAwareness.managementPhaseActive === phase &&
                                policy.phaseHadManagementTool === applied
                        }
                        // The composition snapshot remains exact before either CAS. Once Core
                        // accepts, a real history read may adopt OUR latch/cycle total. That is
                        // not a new checkpoint or a different phase's earned credit.
                        const checkCommand = () => {
                            check()
                            const samePhase = policy.checkpointEpoch === epoch &&
                                policy.contextAwareness.managementPhaseActive === phase &&
                                policy.phaseReason === reason && policy.cooldownPending === cooldown
                            const sameIntent = command === "init-management"
                                ? (policy.resolvedMode === "compact") === compact &&
                                    (policy.initManagementUsedThisEpoch === used ||
                                        policy.initManagementUsedThisEpoch === acceptedState?.initManagementUsedThisEpoch)
                                : policy.phaseHadManagementTool === applied &&
                                    (policy.contextAwareness.managementCycleCount === cycles ||
                                        policy.contextAwareness.managementCycleCount === acceptedState?.managementCycleCount)
                            if (!samePhase || !sameIntent || (!acceptedState && !current()))
                                throw new Error(acceptedRevision === undefined
                                    ? "ICM command eligibility changed while the command was pending. Check the current phase before retrying."
                                    : "Core accepted this command's durable write, but command eligibility changed before installation. Check the current phase before retrying.")
                        }
                        const compose = async (view: View, state: IcmV2State) => {
                            if (!current() || state.checkpointEpoch !== epoch) return null
                            await prove(payload, check, proof, view)
                            if (!current()) return null
                            // Preserve fresh stats, anchor, template facts, import provenance and marker.
                            // The command owns ONLY these history slots; live phase/grants stay transient.
                            return command === "init-management"
                                ? {
                                      ...state,
                                      activated: state.activated || awareness.activated!,
                                      initManagementUsedThisEpoch: true,
                                      initControlRecord: {
                                          source: proof.source,
                                          messageID: proof.messageID,
                                          seq: proof.seq,
                                          ...(proof.callID ? { callID: proof.callID } : {}),
                                          epoch,
                                          used,
                                          // A7-02: written with the record, as v1's candidate saves its
                                          // phase diagnostic before the live install (R4's evidence).
                                          phaseOpen: true as const,
                                      },
                                  }
                                : {
                                      ...state,
                                      managementCycleCount: state.managementCycleCount + delta,
                                      initControlRecord: null,
                                  }
                        }
                        const view = await context.view(sessionID, { presented: false, boundary: "latest" })
                        check()
                        if (view.owner !== "icm") return false
                        // CP-ctx-103 review r3 R-B: as the event writer (C11), an earlier lifetime's command composes
                        // nothing into a later tenure; the invoker proof alone cannot tell once an undo removed the marks.
                        if (tenureChanged(view, lifetimeTenureOf(entry.accounting))) { refuseLifetime(context, sessionID, entry.policy); return false }
                        const loaded = await loadIcmV2State(context, sessionID, view)
                        check()
                        if (loaded.resetOwed || loaded.normalizations.length) return false // lifecycle/settlement owns the owed repair
                        const state = await compose(view, loaded.state)
                        if (!state) return false
                        const result = await commitIcmV2StateRebased(context, sessionID, {
                            base: view.revision,
                            tenure: tenureStartOf(view),
                            author:
                                proof.source === "tool"
                                    ? {
                                          kind: "tool-call",
                                          messageID: proof.messageID as SessionMessage.ID,
                                          callID: proof.callID!,
                                      }
                                    : { kind: "operator" },
                            state,
                            check: checkCommand,
                            accepted: (receipt, _state, _delta, base) => {
                                acceptedRevision = receipt.revision
                                if (owned()) observeStateOnlyAccountingCommit(entry, base, receipt)
                            },
                            rebase: ({ view, state }) => compose(view, state),
                        })
                        if (result.status === "rejected") {
                            const message = commitRefusalMessage(result.result, "")
                            if (message) throw new Error(message)
                        }
                        if (result.status === "committed") acceptedState = result.state
                        checkCommand()
                        if (result.status !== "committed") return false
                        if ((entry.latestViewRevision ?? -1) <= result.revision) {
                            entry.ownerState = result.state
                            entry.latestViewRevision = result.revision
                        }
                        logger.forSession(id).debug("Commit accepted", {
                            revision: result.revision,
                            authorKind: proof.source === "tool" ? "tool-call" : "operator",
                            records: 0,
                        })
                        const outcome = { managementCycleCount: result.state.managementCycleCount }
                        installation = () => {
                            checkCommand()
                            // Only the handler's no-await installation uses this gate.
                            // Later reads/lane/reply checks keep their lifetime-only predicate.
                            return outcome
                        }
                        return true
                    },
                }
            },
        }
    }
    return {
        getState(id) {
            if (activation.closed) return undefined
            const entry = options.getSlot(id as Session.ID)
            return entry?.policy ?? undefined
        },
        // CP-ctx-103 review F3: one metadata read since the entry's last known revision, no transcript. A slot that
        // another owner's takeover (or ICM's own retake elsewhere) left behind is set aside instead of answering.
        async current(id) {
            if (activation.closed) return false
            const entry = options.getSlot(id as Session.ID), policy = entry?.policy
            if (!entry || !policy) return false
            const since = entry.latestViewRevision ?? entry.accounting?.expectedRevision
            const view = await context.view(id as Session.ID, since === undefined || since === null
                ? { presented: false, boundary: "latest" } : { presented: false, since })
            // R5 (review r4 item 5): another owner, another tenure, or handed back to native compaction. The mark is
            // read only when the view holds a compaction row, as at every other handover check.
            if (view.owner !== "icm" || tenureChanged(view, lifetimeTenureOf(entry.accounting)) ||
                isHandedOver(view, await readHandoverBoundary(context, id as Session.ID, view, true))) {
                refuseLifetime(context, id as Session.ID, policy)
                return false
            }
            // The answer is this entry's only while it is still the current one; a restore during the reads is not.
            return !activation.closed && options.getSlot(id as Session.ID) === entry && entry.policy === policy
        },
        capture,
        async readMessages(id, check) {
            check?.()
            const entry = slotFor(id)
            // CP-ctx-074 §2.6: an operator/command policy read uses the session's last serving model
            // or, before any preparation in this process, the newest assistant row's model. That is
            // readPolicyView's own selector when no explicit boundary is passed. An explicit boundary
            // would also be published as the session's, so the next tool read would inherit it (A7-01).
            // Neutral `latest` stays with normalization and author proof, which need it.
            const view = await readPolicyView(
                context,
                id as Session.ID,
                entry,
                config,
                logger.forSession(id),
                undefined,
                check ? () => { check(); return true } : undefined,
            )
            check?.()
            if (slotFor(id) !== entry) throw new Error("ICM policy entry was replaced")
            return view.rawMessages
        },
        async authorize(payload, invocation) {
            return (invocation ?? capture(payload.sessionId)).authorize(payload)
        },
    }
}
