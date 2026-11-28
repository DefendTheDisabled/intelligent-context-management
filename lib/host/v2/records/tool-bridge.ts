import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ManageToolContext } from "../../../tools/types"
import type { AppliedEffectsRecord, SessionState } from "../../../state/types"
import type { PluginConfig } from "../../../config"
import type { Logger } from "../../../logger"
import { readPolicyView, type RecordsSession } from "../policy-view"
import { commitFinishedGraph } from "./compile"
import { CorePreInstallRefusal } from "./errors"
import type { CoreAuthor, CoreView, RecordCore } from "./types"
import type { IcmV2State } from "../state"
import {
    applicationOwnership,
    planApplicationAppliedCalls,
    type AppliedCallPlan,
    type AppliedCallRestore,
} from "../applied-calls"
import type { SelectAppliedCalls } from "../applied-call-policy"
import type { OverflowTokenCounter } from "../../../token-utils"
import type { PolicyBasis } from "../policy-view"
import type { FinishedGraph } from "./compile"
import type { CoreRecord } from "./types"
import { beginIcmApplication, type IcmV2Application } from "../state-commit"
import { planWithholdingRecovery, type WithholdingPublicationFence } from "../withholding"
import { commitRefusalMessage } from "../handover"
import type { ExecuteRecoveryCapture, ExecuteRecoveryTransition } from "../withholding-recovery"
import type { OwnApplicationTransition } from "../cold-selection"

/** The accounting kernel prices the whole G/G' views with these ACTUAL input
 * overlays, not by re-running render-time CP-077 during its hiding lag. */
export interface RecordApplicationValuation {
    readonly basis: PolicyBasis
    readonly finished: FinishedGraph
    readonly counter: OverflowTokenCounter
    readonly beforeInputs: readonly CoreRecord[]
    readonly afterInputs: readonly CoreRecord[]
    /** What the retained execute prepared for this application; the kernel's answer replaces it. */
    readonly effects: AppliedEffectsRecord
}
/** The kernel's answer for one application. `state` is committed exactly as returned: the
 * compiler encodes this object into the K8 batch and the slot adopts its decoded form.
 * `effects` is what the retained execute installs and reports, in place of the prepared ones. */
export interface RecordApplicationValued {
    readonly delta: unknown
    readonly state: IcmV2State
    readonly effects: AppliedEffectsRecord
    /** CP-ctx-096: block suppression of the application's own after-render, which the restore selection's advance
     * compares with the live state's last render. Absent from a caller that does not render the after view. */
    readonly suppressed?: ReadonlySet<number>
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

/** Applied-call inputs now in force, keyed by record ID. A record the view served without its
 * body would price as nothing and drop out of both overlays, so it refuses before any write.
 * Masked entries are not in force, but they must still be readable: the planner reads them too. */
function activeAppliedInputs(view: CoreView): ReadonlyMap<string, CoreRecord> {
    const active = new Map<string, CoreRecord>()
    for (const entry of view.records) {
        if (
            entry.retired ||
            (entry.meta as { kind?: unknown } | undefined)?.kind !== "applied-call"
        )
            continue
        if (!entry.record)
            throw new CorePreInstallRefusal(
                `ICM applied-call record ${entry.id} lacks its body in the policy view`,
            )
        if (!entry.masked) active.set(entry.id, entry.record)
    }
    return active
}

/** Selection, planning and valuation all precede the Core write. Whatever fails there is a
 * known-no-write failure, so type it: the retained execute settles a typed refusal in full. */
async function beforeWrite<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work()
    } catch (error) {
        if (error instanceof CorePreInstallRefusal) throw error
        throw new CorePreInstallRefusal(`ICM application valuation failed: ${String(error)}`)
    }
}

/** Admission, and any failure before the Core commit is dispatched, proves Core wrote nothing. Type it,
 * so callers settle a known no-write refusal: an untyped one reads as a possibly accepted commit (D-11). */
const beforeDispatch = (error: unknown) => error instanceof CorePreInstallRefusal ? error
    : new CorePreInstallRefusal(`ICM application failed before Core dispatch: ${String(error)}`)

/** C-5/M2 elects when to install these hooks; no registration, binding switch or dispatch here. */
async function applying<T>(core: RecordCore, sessionID: string, slot: RecordsSession, work: (operation: IcmV2Application) => Promise<T>): Promise<T> {
    let operation: IcmV2Application
    try { operation = beginIcmApplication(core, sessionID, slot) }
    catch (error) { throw beforeDispatch(error) }
    try { return await work(operation) }
    catch (error) {
        const dispatched = operation.dispatched
        if (!dispatched) operation.finish()
        else { try { operation.suspend() } catch { operation.finish() } }
        throw dispatched ? error : beforeDispatch(error)
    }
}

export function recordsToolBridge(
    core: RecordCore,
    getSlot: (sessionID: string) => RecordsSession,
    config: PluginConfig,
    logger: Logger,
    options: {
        /** The activation's ONE selector, the same function its reconciler holds. No default, cache or fallback. */
        select: SelectAppliedCalls
        revalue: (
            sessionID: string,
            view: CoreView,
            revision: number,
        ) => Promise<{ state: IcmV2State; delta: unknown; effects?: AppliedEffectsRecord }>
        valueApplication?: (input: RecordApplicationValuation) => Promise<RecordApplicationValued>
        publicationFence?: WithholdingPublicationFence
        applied?: (
            sessionID: Session.ID,
            plan: AppliedCallPlan,
            revision: number,
            restoration?: AppliedCallRestore,
        ) => void
        /** CP-ctx-096: the restore selection's handoff from this accepted application to its live installation. */
        ownApplication?: (sessionID: Session.ID, transition: OwnApplicationTransition) => void
        /** CP-ctx-096: the application accepted at `revision` was abandoned before its live installation. */
        ownApplicationAbandoned?: (sessionID: Session.ID, revision: number) => void
        /** Gap Phase 2 P5-b: withholding recovery's handoff from a tool read to that application's installation. */
        recovery?: {
            capture(sessionID: Session.ID): Promise<string>
            predecessor(sessionID: Session.ID): object | null
            qualify(sessionID: Session.ID, capture: ExecuteRecoveryCapture, transition: ExecuteRecoveryTransition): void
        }
    },
): Required<Pick<ManageToolContext, "readPolicyView" | "commitPolicyGraph">> {
    // P5-b: each tool read's S14 capture, keyed by the basis it returned (only `execute` hands that basis to a commit).
    const captures = new WeakMap<PolicyBasis, ExecuteRecoveryCapture>()
    return {
        async readPolicyView(sessionID) {
            const slot = getSlot(sessionID)
            // P5-b: with live withholding, capture S14's revision (no rows) BEFORE the full read, and the
            // qualification present now, so the installation can qualify recovery from this read.
            let capture: ExecuteRecoveryCapture | undefined
            if (options.recovery && slot.accounting?.withholdingIDs?.size) {
                const predecessor = options.recovery.predecessor(sessionID as Session.ID)
                try { capture = { slot, captured: await options.recovery.capture(sessionID as Session.ID), predecessor } } catch (error) {
                    logger.forSession(sessionID).debug("ICM execute recovery capture unavailable; the next preparation reads", { error: String(error) })
                }
            }
            const view = await readPolicyView(core, sessionID as Session.ID, slot, config, logger, undefined, undefined, undefined, false, true)
            if (capture) captures.set(view.basis, capture)
            return {
                ...view,
                retainQueueBasis() {
                    slot.queueBasis = slot.policy!.stagedOps.length ? view.basis : null
                },
            }
        },
        commitPolicyGraph: (input) => applying(core, input.sessionID, getSlot(input.sessionID), async (operation) => {
            const slot = getSlot(input.sessionID),
                basis = input.basis
            if (!basis)
                throw new CorePreInstallRefusal(
                    "ICM execute has no fresh invocation-local policy basis",
                )
            const author: CoreAuthor = input.operator
                ? { kind: "operator" }
                : { kind: "tool-call", messageID: input.authorMessageID as SessionMessage.ID, callID: input.callID }
            let finished: FinishedGraph = {
                graph: input.projected.outputAuthority,
                regions: input.projected.manage.regionRevisions,
                state: ownerState(slot, input.projected),
                delta: {
                    total: input.effects.totalDelta,
                    pre: input.effects.preAnchorDelta,
                    post: input.effects.postAnchorDelta,
                },
            }
            let publication: (() => Promise<unknown>) | undefined
            const { plan, committed, effects, afterSuppressed } = await beforeWrite(async () => {
                finished = { ...finished, withholding: planWithholdingRecovery(basis, finished, slot.policy!, config, logger) }
                publication = options.publicationFence?.(input.sessionID as Session.ID, basis, finished)
                const active = activeAppliedInputs(basis.view)
                const { counter, suppressed } = options.select(input.sessionID as Session.ID, {
                    kind: "application",
                    projected: input.projected,
                    basis,
                })
                // CP-ctx-090 C5 rule 8: plan with the calls this change's ordinary records write, so valuation
                // and the commit see the same finalized plan.
                const plan = planApplicationAppliedCalls(
                    basis,
                    finished,
                    config,
                    counter,
                    author,
                    suppressed,
                    applicationOwnership(basis, finished, author),
                )
                if (!options.valueApplication) {
                    if (plan.records.length || plan.retire.length || finished.withholding!.retire.length)
                        throw new CorePreInstallRefusal(
                            "ICM applied-call application requires the whole-view accounting kernel",
                        )
                    return { plan, committed: finished, effects: input.effects, afterSuppressed: undefined }
                }
                const removed = new Set([
                    ...plan.retire,
                    ...plan.supersede.flatMap((edge) => edge.ids),
                ])
                const valued = await options.valueApplication({
                    basis,
                    finished,
                    counter,
                    effects: input.effects,
                    beforeInputs: [...active.values()],
                    // Same-row deferred hides are in plan.deferred, not plan.records: not applied, not priced.
                    afterInputs: [
                        ...[...active]
                            .filter(([id]) => !removed.has(id))
                            .map(([, record]) => record),
                        ...plan.records,
                    ],
                })
                return {
                    plan,
                    committed: { ...finished, state: valued.state, delta: valued.delta },
                    effects: valued.effects,
                    afterSuppressed: valued.suppressed,
                }
            })
            const { result, compiled, correction, correctionRevision, normalizationError, notificationError, effects: acceptedEffects } =
                await commitFinishedGraph(
                    core,
                    input.sessionID as Session.ID,
                    slot,
                    basis,
                    committed,
                    author,
                    {
                        operation,
                        beforeCommit: publication && (() => beforeWrite(publication!)),
                        revalue: (view, revision) => options.revalue(input.sessionID, view, revision),
                        appliedCalls: {
                            plan,
                            accepted: (revision, restoration) =>
                                options.applied?.(
                                    input.sessionID as Session.ID,
                                    plan,
                                    revision,
                                    restoration,
                                ),
                        },
                    },
                )
            if (!result.ok) {
                const refusal = new CorePreInstallRefusal(`Core rejected ICM management: ${JSON.stringify(result.rejected)}`)
                refusal.message = commitRefusalMessage(result, refusal.message)
                throw refusal
            }
            if (correction && !correction.ok)
                logger.warn("ICM normalization correction rejected; initial commit is applied", {
                    rejected: correction.rejected,
                })
            if (normalizationError)
                logger.warn("ICM normalization correction failed; initial commit is applied", {
                    error: String(normalizationError),
                })
            if (notificationError)
                logger.warn("ICM application notification failed; the commit is applied", {
                    error: String(notificationError),
                })
            if (result.normalized?.length && (correctionRevision === undefined || !acceptedEffects))
                throw new Error("ICM application is durable but normalization is unsettled; live installation was withheld")
            const capture = captures.get(basis)
            captures.delete(basis)
            return { beforeInstall: () => { operation.check()
                if (getSlot(input.sessionID) !== slot || Math.max(slot.latestViewRevision ?? 0, slot.accounting?.expectedRevision ?? 0) > (correctionRevision ?? result.revision)) {
                    operation.suspend()
                    throw new Error("ICM accepted application lost authority before live installation")
                }
            }, installed: (applied?: { readonly opCount: number }) => {
                operation.finish()
                // P5-b: after the live installation, synchronously, with no await between: the accepted transition is
                // this batch at the read's revision. The recovery coordinator proves the rest and never throws; a
                // decline only leaves the next preparation's ordinary read.
                if (capture && options.recovery) try {
                    options.recovery.qualify(input.sessionID as Session.ID, capture, { basis, plan: finished.withholding, compiled,
                        base: basis.revision, revision: result.revision, closure: result.closure, normalized: !!result.normalized?.length })
                } catch (error) {
                    logger.forSession(input.sessionID).debug("ICM execute recovery qualification failed; the next preparation reads", { error: String(error) })
                }
                // CP-ctx-096: the same point, synchronously after the live installation: the restore selection advances
                // its warm proof to this accepted revision, or declines and the next preparation derives. Never throws.
                if (options.ownApplication) try {
                    options.ownApplication(input.sessionID as Session.ID, { view: basis.view, base: basis.revision, revision: result.revision,
                        operator: author.kind === "operator", normalized: !!result.normalized?.length || correctionRevision !== undefined,
                        records: compiled.records, supersede: compiled.supersede,
                        retire: compiled.retire ?? [], closure: result.closure ?? [], suppressed: afterSuppressed,
                        ...(applied ? { opCount: applied.opCount } : {}) })
                } catch (error) {
                    logger.forSession(input.sessionID).debug("ICM restore selection advance failed; the next preparation derives", { error: String(error) })
                }
            },
            // F-79 on 3.x: an install that throws leaves this accepted application for the
            // settle step to restore from Core, exactly as a dispatched failure does above.
            abandon: () => {
                try { operation.suspend() } catch { operation.finish() }
                // CP-ctx-096: this application will not install, so the proof its acceptance held is dropped (its own only).
                try { options.ownApplicationAbandoned?.(input.sessionID as Session.ID, result.revision) } catch {}
            },
            effects: acceptedEffects ? { ...effects, ...acceptedEffects,
                perIntentSummaryAfter: new Map([...effects.perIntentSummaryAfter, ...acceptedEffects.perIntentSummaryAfter]),
                perIntentSiblingDelta: effects.perIntentSiblingDelta } : effects }
        }),
    }
}
