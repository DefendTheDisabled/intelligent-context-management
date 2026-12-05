import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { LLMRequest } from "@opencode/ai/effect"
import { memoryLimitBytes, type PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { OrdinaryCounterRegistry } from "../../accounting/ordinary-body-counter"
import type { SessionState, StagedOperation } from "../../state/types"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
import { requestMatchesOrdinaryReading } from "../../state/ordinary-counter-epoch"
import { resolveManagementCapabilities } from "../../state/reset-eligibility"
import { toolStepsByPartKey } from "../../state/utils"
import { asyncRegionKey, classifyAsyncCallbacks, type ActiveAsyncRegion } from "../../messages/async-task-return"
import { buildAsyncRegionContext, materializeRegionAt } from "../../messages/target-classification"
import { buildTopologyView, callbackVerdictsFrom } from "../../messages/topology-adapter"
import { capturePresentationCoordinate } from "../../messages/utils"
import { effectiveDelivery } from "../../request-context"
import { getEffectiveInputBoundary } from "../../shared-utils"
import type { IcmV2DriverServices } from "./assembly"
import { createIcmV2Accounting, type IcmV2Accounting } from "./accounting"
import { createIcmV2Floor, type FloorSelectionCensus, type IcmV2Floor } from "./floor"
import type { SelectAppliedCalls } from "./applied-call-policy"
import { canonicalCountingView, policyAnchor } from "./canonical-counting"
import { mapRows, type StoredRow } from "./evidence"
import { loadContextRuntime } from "./capability"
import { enrollmentReading, loadIcmV2State, pendingIcmV2Normalizations } from "./loaded-state"
import type { IcmV2OwnerSession } from "./owner"
import type { ContextDomain, OwnerHooks, PreRenderFacts, Projection, View } from "./owner-contract"
import type { IcmV2Boundary } from "./session-state"
import { detachedAttempt, IcmV2LiveWriteViolation, readPolicyView, selectPolicyBoundary, type RecordsSession } from "./policy-view"
import { reconcileIcmV2Phases, refreshIcmV2CriticalOnOverflowFigure } from "./phases"
import { policyRecords, readPolicyRecordGraph } from "./records/read"
import { recordsToolBridge } from "./records/tool-bridge"
import type { IcmV2ContextEvent, IcmV2PolicyRender } from "./request-driver"
import { accumulationAnchorFor, decodeIcmV2State } from "./state"
import { settleIcmV2Normalization, beginIcmApplication, icmApplication, awaitIcmApplication, IcmV2ReadinessDeclined,
    IcmV2CaptureDeferred, ICM_CAPTURE_WAIT_MS, settleIcmReceiptDecision, type IcmV2Application } from "./state-commit"
import { createIcmV2RestoreSelection } from "./cold-selection"
import { RecordMeta } from "./records/meta"
import { CoreRecordReadRefusal } from "./records/errors"
import { createIcmV2ResetDelivery } from "./reset-delivery"
import { forkRegionCensus, retireForkRegions } from "./fork-regions"
import { refreshAccountingFacts, observeAccountingTemplate } from "./accounting-facts"
import { restoreRetirementFacts } from "./restoration-facts"
import { clearLanePoison, isLanePoisoned } from "../../state/mutation-lane"
import type { ColdDecodeOffer } from "./cold-decode"
import { createWithholdingRecovery, type ExecuteRecoveryCapture, type ExecuteRecoveryTransition, type RecoveryCandidate, type SessionChanges } from "./withholding-recovery"
import { processRetentionBudget, recoveryRetainCap, reserveRetention, retainedReadEstimate, type RetentionBudget } from "./recovery-retention"
import { processColdAdmission } from "./cold-admission"
import { createRowIndex, lateReadPoint, missedError, processRowIndexPool, type RowIndexChanges, type RowIndexSeedTicket, type RowSource, type SessionChangesRevision } from "./row-index"
import { testFreezeActive } from "../../state/test-freeze"

/** A lifecycle restore consumer read an unloaded leaf of its indexed read (S2, review F2). */
class RestoreConsumerMiss extends Error { constructor() { super("ICM lifecycle restore read an unloaded body; re-running on the full read") } }
import { storedWithholdingRegion, type WithholdingPublicationFence } from "./withholding"
import { applyPolicyHistory, enrollColdPolicy, restoreSavedCurrency } from "./lifecycle"
import { CACHE_ANCHOR_FEATURE, createCacheAnchors } from "./cache-anchor"
import { handoverBoundaryOf, readHandoverBoundary, scopeToHandover, scopeHandoverBodies } from "./handover"

export { IcmV2RestoreSelectionRefusal } from "./cold-selection"

export interface IcmV2ComposedDriverServices extends IcmV2DriverServices {
    /** Parent orders this after owner restore, before optional CP-077 application. */
    preRender: OwnerHooks["preRender"]
    accounting: IcmV2Accounting & Pick<OwnerHooks, "floor">
    floor: IcmV2Floor
    floorFacts: IcmV2Floor["facts"]
    floorFailedRow: IcmV2Floor["failedRow"]
    toolBridge: ReturnType<typeof recordsToolBridge>
    /** Same activation-owned fence used by both publication adapters. */
    publicationFence: WithholdingPublicationFence
    /** Cost fix S2: the activation's stored-row index, absent on a host without both S14 seams. */
    rowIndex?: RowSource
    /** Cost fix D2: drop a cold session's unconsumed shared read when its cold preparation ends. */
    dropColdRead(id: Session.ID): void
    /** Recheck R3.1: a context hook began for this event (the request driver calls it first, in every hook). */
    beginContext(event: IcmV2ContextEvent): void
    /** Test-only: whether D3 P2 still holds this session's render read. */
    heldRecoveryCandidate(id: string): boolean
    /** Test-only: the assistant row of the held read, and the session's current context-hook token. */
    heldRecoveryOrigin(id: string): string | undefined
    currentContextHook(id: string): number | undefined
    /** Test-only: the withholding recovery qualification, for D3 P2's oracle. */
    recoveryQualification(id: string): ReturnType<ReturnType<typeof createWithholdingRecovery>["qualification"]>
    getState(sessionID: string): NonNullable<IcmV2OwnerSession["policy"]>
    /** Context checks are installed here; parent supplies the typed lifecycle/raw-view call. */
    resetDelivery: ReturnType<typeof createIcmV2ResetDelivery>
    /** R77: await inside the already-captured restoration closure's lane, before running it. */
    prepareRestoreSelection(facts: PreRenderFacts): Promise<void>
    invalidateSelection(sessionID: Session.ID): void
    /** CP-ctx-099 review r4 M01: discard the session's cache-anchor state at a lifecycle discontinuity. */
    resetCacheAnchors(sessionID: Session.ID): void
    forget(sessionID: Session.ID): void
    dispose(): void
    /** Re-render the proven post-floor presentation, never spend another policy step. */
    renderAfterFloor(event: IcmV2ContextEvent, facts: PreRenderFacts, entry: IcmV2OwnerSession, icmSystem?: string): Promise<IcmV2PolicyRender>
}

/** Reconstruct v1's notice operands from the SAME fresh M1b read used by the render.
 * No accepted report, guessed token price, output-body cache or second proof view. */
function overflowMetadata(state: SessionState, view: Awaited<ReturnType<typeof readPolicyView>>) {
    const outputs: SessionState["overflowWithheldOutputs"] = new Map()
    const regions: SessionState["overflowWithheldRegions"] = new Map()
    for (const entry of view.basis.policyGraph.withholding) {
        if (entry.masked || entry.record?.kind !== "replace") continue
        const parsed = RecordMeta.safeParse(entry.meta)
        if (!parsed.success || parsed.data.kind !== "withholding")
            throw new CoreRecordReadRefusal(entry.id, "withholding", "withholding token metadata is unavailable")
        const record = entry.record, meta = parsed.data, estimatedTokens = meta.withheldTokens
        if (estimatedTokens === undefined)
            throw new CoreRecordReadRefusal(entry.id, "withholding", "withholding token metadata is unavailable")
        const callID = record.field === "tool.output" ? record.target.callID :
            view.basis.mapped.shells.get(record.target.messageID)?.callID
        if (callID) {
            const part = view.snapshot.raw.toolsByCallId.get(callID)
            if (!part) throw new CoreRecordReadRefusal(entry.id, "withholding", "withheld tool identity is unavailable")
            if (meta.tier !== "rerun-safe" && meta.tier !== "caution" && meta.tier !== "storage-only")
                throw new CoreRecordReadRefusal(entry.id, "withholding", "withholding recovery tier is unavailable")
            outputs.set(callID, { tool: part.tool, tier: meta.tier, estimatedTokens })
        } else if (record.field === "text") {
            const stored = storedWithholdingRegion(entry, state.sessionId!, view.basis.view.fork)
            if (!stored)
                throw new CoreRecordReadRefusal(entry.id, "withholding", "withheld callback identity is unavailable")
            const callback = stored.current
            const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: record.target.messageID,
                partId: callback.partId, region: callback.region === "task_error" ? "task_error" : "task_result" })
            regions.set(key, callback)
        }
    }
    state.overflowWithheldOutputs = outputs
    state.overflowWithheldRegions = regions
}

/** The figure is the actual kernel's N/P, never a second token estimate or a D write.
 * A census describes only its matching proved offer. Unknown suppresses the denominator
 * warning rather than guessing eligibility from committed items or walking candidates. */
function overflowProjection(state: SessionState, config: PluginConfig, facts: PreRenderFacts, figure: number | null,
    census?: FloorSelectionCensus) {
    const boundary = getEffectiveInputBoundary(state, { ...config, compactionAuto: false })
    if (figure === null || boundary === null) { state.lastOverflowProjection = undefined; return }
    const cfg = config.contextAwareness.overflowProtection
    const triggerThreshold = Math.max(0, boundary - cfg.safetyMargin)
    const recoveryTarget = Math.max(0, triggerThreshold - cfg.operationalRoom)
    const count = state.overflowWithheldOutputs.size + state.overflowWithheldRegions.size
    state.lastOverflowProjection = { projectedTokens: figure, effectiveBoundary: boundary,
        triggerThreshold, recoveryTarget, withheldCount: census?.selectedCount ?? count,
        eligibleCount: census?.eligibleCount ?? 0, withholdingCapped: census?.withholdingCapped ?? false,
        withheldTokens: [...state.overflowWithheldOutputs.values(), ...state.overflowWithheldRegions.values()]
            .reduce((total, entry) => total + entry.estimatedTokens, 0),
        headroomAfter: boundary - figure,
        outcome: figure <= recoveryTarget ? "full-success" : figure <= boundary ? "partial-success" : "prevention-failed" }
}

/** Cold/lifecycle target survival uses M1b's actual population projection and v1 replay.
 * It tests membership, not permission or bind-time validity; application still revalidates.
 * All raw material is invocation-local. A newer read cannot certify an older lifecycle view.
 * One history rebuild serves every staged operation of the reaction (necessity R9). */
async function operationsSurvive(
    context: ContextDomain,
    sessionID: Session.ID,
    operations: readonly StagedOperation[],
    original: View,
    selectedPopulation?: View["population"],
): Promise<boolean[]> {
    if (!operations.length) return []
    const unscoped = original.records.some((record) => !record.retired && !record.record)
        ? await context.view(sessionID, { presented: false, bodies: true, boundary: "latest" })
        : original
    if (unscoped.revision !== original.revision) throw new Error("ICM lifecycle target view moved; retry reconciliation")
    const loaded = await loadIcmV2State(context, sessionID, unscoped)
    const raw = await context.bodies(sessionID, undefined, { presented: false })
    const handover = handoverBoundaryOf(unscoped, raw)
    const view = scopeToHandover(unscoped, handover)
    const mapped = mapRows(sessionID, scopeHandoverBodies(unscoped, raw, handover) as unknown as readonly StoredRow[], view.rows,
        loaded.state.importedCompanions.filter((seq) => handover === null || seq >= handover))
    const foreign = forkRegionCensus(view, undefined, mapped).orphaned
    const population = selectedPopulation ?? view.population
    if (!population) throw new Error("ICM lifecycle survival requires Core's named population")
    // Keep the raw/K-8/high-water and handover census above neutral. Policy lineage,
    // active blocks and omissions all need this SAME serving population. Spread the
    // already H-scoped view so an unscoped population reply cannot restore old rows/records.
    const policyView = { ...view, population }
    const graph = readPolicyRecordGraph({ ...policyView, records: policyView.records.filter((entry) => !foreign.has(entry.id)) },
        mapped, loaded.state.blockLabelHighWater,
        policyRecords(policyView, await loadContextRuntime()).filter((entry) => !foreign.has(entry.id)))
    const snapshot = deriveCurrentCompressionSnapshot({ outputAuthority: graph.graph }, mapped.messages)
    const skipped = new Set(population.skipped)
    const rowsByID = new Map(view.rows.map((row) => [String(row.id), row]))
    // shared-utils::isNativelyCompacted's Core population rule, over the same raw IDs.
    // Raw survival alone cannot keep a queued target outside the current model's window.
    const present = (id: string) => {
        const row = rowsByID.get(id)
        return !!row && row.seq >= population.boundary && !skipped.has(row.seq) &&
            snapshot.raw.messageIndexById.has(id) && !snapshot.view.omittedMessageIds.has(id)
    }
    const call = (id: string) => {
        const target = snapshot.raw.toolsByCallId.get(id)
        return !!target && present(target.parentMessageId)
    }
    const classifications = classifyAsyncCallbacks(mapped.messages)
    const region = (target: { parentMessageId: string; partId: string; region: string }) => {
        const found = classifications.get(target.parentMessageId)
        return present(target.parentMessageId) && found?.kind === "classified" &&
            found.witness.partId === target.partId && found.value.regionTag === target.region
    }
    const survives = (operation: StagedOperation): boolean => {
        const author = operation.authoredKey
        if (author && !mapped.messages.some((message) => message.info.id === author.messageId &&
            message.parts.some((part) => part.id === author.partId && part.type === "tool" && part.callID === author.callId))) return false
        if (operation.tool === "compress") return operation.manageableMessageIds.some(present) ||
            operation.manageableToolIds.some(call) || operation.consumedBlockIds.some((id) => snapshot.view.activeBlocks.has(id))
        if ("blocks" in operation) return operation.blocks.some((block) => snapshot.view.activeBlocks.has(block.blockId))
        if ("regions" in operation) return operation.regions.some(region)
        if ("region" in operation) return region(operation.region)
        if ("callIDs" in operation) return operation.callIDs.some(call)
        return call(operation.callID)
    }
    return operations.map(survives)
}

let settlePlant: ((sessionID: string) => Promise<void> | void) | undefined
/** Test-only (recheck R3/R1): run at the start of a preparation's settlement, after it notes the read it may
 * release, so a test can suspend or fail settlement at a known point without an application held. */
export function plantSettleForTests(plant?: (sessionID: string) => Promise<void> | void): void {
    if (!testFreezeActive()) throw new Error("plantSettleForTests is test-only")
    settlePlant = plant
}
let coldSeedOff = false
/** Test-only: no cold-restore seed (gap Phase 2 G5), the control arm: the first management request seeds. */
export function setColdSeedForTests(enabled: boolean): void {
    if (!testFreezeActive()) throw new Error("setColdSeedForTests is test-only")
    coldSeedOff = !enabled
}

/** Real-service composition only. No owner registration, request cache, second accounting
 * arithmetic, policy-clock proxy, independently authored Core write or notice producer.
 *
 * Restoration selection is prepared before cold publication using an invocation-local
 * pure read-model; ordinary application selection always uses the actual warm kernel. */
export function createIcmV2DriverServices(options: {
    context: ContextDomain
    getSlot: (sessionID: Session.ID) => IcmV2OwnerSession | undefined
    config: PluginConfig
    logger: Logger
    /** Activation-owned, initialized by the server. Lifecycle's default is legacy-only;
     * leaving it there would silently downgrade every qualified modern model. */
    ordinaryCounters: OrdinaryCounterRegistry
    changes?: SessionChanges
    /** Cost fix S2: Core's capture-only S14 revision (Q-AO). With `changes` it enables the stored-row index. */
    changesRevision?: SessionChangesRevision
    /** Test seam: the row index's process budget. */
    rowIndexBudgetBytes?: number
    /** D3 P2's process-wide retention budget; tests pass a private one (default: the coordination holder's). */
    retentionBudget?: RetentionBudget
    /** Test seam: the row index's own S14 and body reads, so I/O tests can tell them from other consumers'.
     * Production leaves it unset: the index uses `changes` and Core's decoded `bodies`. */
    rowIndexIO?: { readonly changes?: RowIndexChanges; readonly bodies?: (id: Session.ID, ids: readonly SessionMessage.ID[]) => Promise<readonly unknown[]> }
    /** Forward to the activation's real reconciler, after accounting observes the application.
     * A closure may resolve that reconciler after assembly has constructed it. */
    applied: IcmV2Accounting["applied"]
    queueDropped: IcmV2DriverServices["queueDropped"]
    /** Test seam for the floor's late reprojection deadline (floor.ts ICM_FLOOR_REPROJECTION_MS). */
    floorReprojectionMs?: number
}): IcmV2ComposedDriverServices {
    const { context, config, logger } = options
    // CP-ctx-103 A2 (review r6 finding 2): one request's survival binding. A projection whose own read showed a same-owner
    // return binds its old entry (a copy, with the policy it captured) as the session's slot while no live entry exists,
    // so that request's floor and prepared still run; the next preparation, a set-aside and dispose clear it.
    const survival = new Map<Session.ID, { readonly slot: RecordsSession; readonly revision: number }>()
    const getSlot = (id: string) => {
        const slot = options.getSlot(id as Session.ID)
        if (slot?.policy) return slot
        const bound = survival.get(id as Session.ID)
        if (bound) return bound.slot
        throw new Error(`ICM is not managing this session now: ${id}`)
    }
    const getState = (id: string) => getSlot(id).policy!
    // Cost fix S2: one stored-row index per activation, only on a host with both S14 seams.
    const rows: RowSource | undefined = options.changes && options.changesRevision ? createRowIndex({
        changes: options.rowIndexIO?.changes ?? options.changes as unknown as RowIndexChanges, changesRevision: options.changesRevision,
        bodies: options.rowIndexIO?.bodies ?? ((id, ids) => context.bodies(id, ids, { presented: false })), logger, budgetBytes: options.rowIndexBudgetBytes,
        // fix4: the process pool's size, from icm.jsonc, applies when this activation is the first to create it.
        pool: options.rowIndexBudgetBytes === undefined ? processRowIndexPool(memoryLimitBytes(config.memoryLimits?.rowIndexPoolBytes)) : undefined,
    }) : undefined
    // Cost fix D2: a cold session's restore selection (cold-selection derive) and its lifecycle restore
    // (reader.restore below) each read the whole history. The derive's read is captured S14-first and
    // handed to the restore, which brings it current through S14 (delivered IDs re-read by ID, merged
    // by ID; a reset or removal reads in full). Held only until the restore takes it or the session's
    // cold preparation ends (dropColdRead, called by the owner's cold admission release).
    const coldReads = new Map<Session.ID, { readonly captured: string; readonly raw: readonly unknown[]; readonly fingerprint?: string
        readonly ticket?: RowIndexSeedTicket }>()
    // Gap Phase 2 G4-A: the cold derive's offered decode, held beside its shared read for the restore that follows.
    const coldDecodes = new Map<Session.ID, ColdDecodeOffer>()
    // Gap Phase 2 G5: the stored-row index ticket the restore's seed uses: the index's own capture, made before the
    // full read it seeds from, and (with D2's handoff) that ORIGINAL read. An unused ticket is released by identity.
    const coldSeeds = new Map<Session.ID, { readonly ticket: RowIndexSeedTicket; readonly raw?: readonly unknown[] }>()
    const releaseColdSeed = (id: Session.ID) => {
        const pending = coldSeeds.get(id), read = coldReads.get(id)
        coldSeeds.delete(id)
        if (pending) rows?.releaseTicket(id, pending.ticket)
        if (read?.ticket) rows?.releaseTicket(id, read.ticket)
    }
    const coldTicket = async (id: Session.ID) => {
        if (coldSeedOff) return undefined
        try { return await rows?.ticket(id) } catch (error) {
            logger.debug("ICM row index cold ticket unavailable; the first management request seeds", { error: String(error) })
            return undefined
        }
    }
    const coldChanges = options.rowIndexIO?.changes ?? options.changes as unknown as RowIndexChanges | undefined
    const coldBodies = options.rowIndexIO?.bodies ?? ((id: Session.ID, ids: readonly SessionMessage.ID[]) => context.bodies(id, ids, { presented: false }))
    const coldFullRead = coldChanges && options.changesRevision ? async (id: Session.ID) => {
        releaseColdSeed(id); coldReads.delete(id); coldDecodes.delete(id)
        // G5: the index's own ticket FIRST: one capture, before the read, serves D2's handoff and the restore's seed.
        const ticket = await coldTicket(id)
        let captured = ticket?.captured
        if (captured === undefined) try { captured = (await options.changesRevision!({ sessionID: id })).revision }
        catch (error) { logger.debug("ICM cold read capture failed; the restore reads in full", { error: String(error) }) }
        const raw = await context.bodies(id, undefined, { presented: false })
        // Test mode fingerprints the shared rows, so a writer into a row both restorations read fails its test.
        if (captured !== undefined) coldReads.set(id, { captured, raw, fingerprint: testFreezeActive() ? JSON.stringify(raw) : undefined,
            ...(ticket ? { ticket } : {}) })
        else if (ticket) rows?.releaseTicket(id, ticket)
        return raw
    } : undefined
    const takeColdRead = async (id: Session.ID): Promise<readonly unknown[] | undefined> => {
        const shared = coldReads.get(id)
        coldReads.delete(id)
        coldSeeds.delete(id)
        // G5: the seed's ticket travels with the ORIGINAL read; with no handoff, the restore's own full read (made
        // right after this) is seeded from a ticket minted now, before it.
        const ticket = shared?.ticket ?? (shared ? undefined : await coldTicket(id))
        if (ticket) coldSeeds.set(id, { ticket, ...(shared ? { raw: shared.raw } : {}) })
        if (!shared || !coldChanges) return undefined
        if (shared.fingerprint !== undefined && JSON.stringify(shared.raw) !== shared.fingerprint)
            throw new Error("ICM shared cold read was written before the lifecycle restore took it (test guard)")
        try {
            const delta = await coldChanges({ sessionID: id, after: shared.captured })
            if (delta.reset) return undefined
            if (!delta.entries.length) return shared.raw
            const ids = [...new Set(delta.entries.map((entry) => entry.message.id as SessionMessage.ID))]
            const fresh = await coldBodies(id, ids)
            if (fresh.length !== ids.length) return undefined
            const byID = new Map(fresh.map((row) => [(row as { id: string }).id, row]))
            const known = new Set(shared.raw.map((row) => (row as { id: string }).id))
            // An update is delivered at its row's own seq and replaces it in place; a new row always takes a
            // seq above every row that existed at the capture, so it appends in delivery order.
            const added = [...delta.entries].sort((a, b) => a.seq - b.seq).map((entry) => entry.message.id)
                .filter((rowID, index, all) => !known.has(rowID) && all.indexOf(rowID) === index).map((rowID) => byID.get(rowID)!)
            return [...shared.raw.map((row) => byID.get((row as { id: string }).id) ?? row), ...added]
        } catch (error) {
            logger.debug("ICM cold read handoff failed; the restore reads in full", { error: String(error) })
            return undefined
        }
    }
    /** Gap Phase 2 G5 (design c5605ef section 3; review 47ecc86e section 6): the cold restore seeds the stored-row
     * index from its full read, so the session's first management request after a restart hydrates. Only for a
     * session with ICM records (G5-A); never evicting another index (no room declines); never failing the restore.
     * G5 option 1 (gap Phase 2 re-measure, director 2026-11-08): only while cold admission is uncontended. With
     * another cold preparation waiting for a slot (a restart burst), this restore does not seed: in the 50-session
     * burst seeding stretched the first-request tail from 36-37 s to 52-58 s p95. That session's first management
     * request seeds as before. Decided here, at the seed, so a burst that forms during the restore still counts. */
    const coldSeed = (id: Session.ID, raw: readonly unknown[], unscoped: View) => {
        const pending = coldSeeds.get(id)
        coldSeeds.delete(id)
        if (!pending || !rows) return
        const waiting = processColdAdmission().waiting.length
        if (waiting > 0) {
            rows.releaseTicket(id, pending.ticket)
            logger.debug("ICM row index not seeded at cold restore; cold admission is contended", { waiting })
            return
        }
        if (!unscoped.records.length) {
            rows.releaseTicket(id, pending.ticket)
            logger.debug("ICM row index not seeded at cold restore; no records")
            return
        }
        rows.seed(id, pending.raw ?? raw, unscoped, pending.ticket, { evict: false })
    }
    const kernel = createIcmV2Accounting({ context, getSlot, config, logger, ordinaryCounters: options.ordinaryCounters, rows,
        survive: (id, slot, revision) => {
            survival.set(id as Session.ID, { slot, revision })
            logger.forSession(id).debug("ICM request survives on its ended lifetime; the next preparation restores the session", { revision })
        } })
    const recoveryPrepared = new WeakSet<PreRenderFacts>()
    const withholding = createWithholdingRecovery({ ...options, rows, value: kernel.valueRecovery,
        changed(id, view, value, accounting) {
            const slot = getSlot(id), state = slot.policy!, held = slot.ownerState
            const products = value.effects.acceptedProducts
            if (!products) throw new Error("ICM withholding recovery has no accepted products")
            // Cost fix D4: graphs are shared with valuations, so raise the high-water by replacement.
            const nextBlock = Math.max(products.outputAuthority.nextCompressBlockId, state.outputAuthority.nextCompressBlockId)
            const outputAuthority = nextBlock === products.outputAuthority.nextCompressBlockId
                ? products.outputAuthority : { ...products.outputAuthority, nextCompressBlockId: nextBlock }
            slot.ownerState = decodeIcmV2State(view.state)
            slot.latestViewRevision = view.revision; slot.accounting = accounting; slot.queueBasis = null
            applyPolicyHistory(state, slot.ownerState, held)
            state.outputAuthority = outputAuthority; state.manage = products.manage
            if (products.withholding) {
                state.overflowWithheldCallIds = products.withholding.calls; state.overflowWithheldOutputs = products.withholding.outputs
                state.overflowWithheldRegionKeys = products.withholding.keys; state.overflowWithheldRegions = products.withholding.regions
            }
            state.accumulationAnchor = slot.ownerState.accumulationAnchor ?? undefined
            state.accumulationNeedsDerive = slot.ownerState.accumulationAnchor === null
            kernel.adoptRecovery(id, value, view.revision)
        },
    })
    const resetDelivery = createIcmV2ResetDelivery({ context, config, logger })
    const normalizeRecords = async (facts: PreRenderFacts, view: View, current: () => void, operation: IcmV2Application) => {
        if (!view.state || !pendingIcmV2Normalizations(view, decodeIcmV2State(view.state)).length) return view
        if (!pendingIcmV2Normalizations(view, decodeIcmV2State(view.state),
            await readHandoverBoundary(context, facts.sessionID, view)).length) return view
        const loaded = await loadIcmV2State(context, facts.sessionID, view, false, operation)
        current()
        const cold = !options.getSlot(facts.sessionID)
        if (loaded.resetOwed && !cold) throw new Error("ICM compaction reconciliation must precede warm normalization")
        let base = view.revision
        for (const item of loaded.normalizations) {
            const settled = await settleIcmV2Normalization(context, facts.sessionID, {
                view, base, revision: item.revision, author: { kind: "preparation" }, operation, ownsReset: cold,
                async revalue(basis, revision) {
                    current()
                    if (basis === view) return item.value
                    const fresh = await loadIcmV2State(context, facts.sessionID, basis, false, operation)
                    current()
                    const candidate = fresh.normalizations.find((entry) => entry.revision === revision)
                    if (!candidate) throw new Error("ICM normalization basis no longer contains its pending revision")
                    return candidate.value
                },
            })
            current(); base = settled.head
        }
        // This is the rare normalization outcome, not an ordinary preRender poll.
        const currentView = await context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
        current()
        return currentView
    }
    const restoreSelection = createIcmV2RestoreSelection({ ...options, rows, coldFullRead,
        // G4-A: kept only for the read the restore will take, and only while that read is held.
        coldDecoded: (id: Session.ID, offer: ColdDecodeOffer) => { if (coldReads.get(id)?.raw === offer.raw) coldDecodes.set(id, offer) },
        async prepareRecords(facts, view, current, operation) {
            view = await normalizeRecords(facts, view, current, operation)
            current()
            if (!view.fork) {
                const prepared = (await withholding.run(facts, view, operation, current)) ?? view
                recoveryPrepared.add(facts)
                return { view: prepared, settled: true }
            }
            const slot = options.getSlot(facts.sessionID)
            const result = await retireForkRegions(context, facts, view, slot?.forkRegionLaunches ?? new Map(), logger, current, operation,
                withholding.publication)
            current()
            if (slot) slot.forkRegionLaunches = result.launches
            if (slot?.accounting && result.view.revision > slot.accounting.expectedRevision) {
                const old = slot.accounting
                const scoped = scopeToHandover(result.view, await readHandoverBoundary(context, facts.sessionID, result.view))
                refreshAccountingFacts(slot, scoped)
                slot.accounting!.reasoning = old.reasoning
                slot.accounting!.template = old.template
                observeAccountingTemplate(slot.accounting!, result.view.template, result.view.revision, result.view.state)
                await restoreRetirementFacts(slot.accounting!, scoped, enrollmentReading(result.view, facts.reading))
                current()
            }
            const prepared = (await withholding.run(facts, result.view, operation, current)) ?? result.view
            recoveryPrepared.add(facts)
            return { view: prepared, settled: result.settled }
        },
    })
    const select: SelectAppliedCalls = (id, input) => input.kind === "preparation"
        ? restoreSelection.select(id, input) : kernel.select(id, input)
    // Cost fix D3 P1: the revision of the floor's own withholding-only commit its adoption just advanced the restore
    // selection's warm proof to (floor `ownWithholding`, below); the same adoption's `applied` keeps that proof
    // instead of dropping it. Any other `applied`, or a later one, invalidates as before.
    const advancedOwn = new Map<string, number>()
    // Cost fix D3 P2: a management render's read and its earlier S14 capture, held only until this request is
    // prepared (or its floor's own first withholding commit is observed), then released (recheck SH2).
    const recoveryCandidates = new Map<string, RecoveryCandidate & { readonly release: () => void }>()
    const retention: RetentionBudget = options.retentionBudget ?? processRetentionBudget(memoryLimitBytes(config.memoryLimits?.recoveryRetentionBytes))
    /** Every release point returns the read's bytes to the process budget (director 2026-11-07). */
    /** Recheck 4 SH2: a release with a `reason` logs it, so the re-measure can count why P2 did not qualify. */
    const dropCandidate = (id: string, reason?: string) => {
        const held = recoveryCandidates.get(id)
        if (held) {
            recoveryCandidates.delete(id); held.release()
            if (reason) logger.forSession(id).debug("ICM recovery candidate released", { reason })
        }
        return held
    }
    // Recheck R3.1: the session's current context hook. Core runs each load's context hook and then, in the same
    // request preparation, its project, which carries that load's attempt (model-request.ts prepare: the hook, then
    // ContextPrepare.observe -> project). Every hook entry releases the held read, and a render publishes only while
    // its own hook is still the current one, so the read a project finds is always its own load's render.
    // Recheck R4: the current hook is a body-free token, never the event: `hookTokens` is keyed weakly by the event,
    // and `currentHook` holds only numbers. A session ICM does not own keeps no token, and `prepared` ends the hook.
    const hookTokens = new WeakMap<IcmV2ContextEvent, number>()
    const currentHook = new Map<string, number>()
    let hookCounter = 0
    const beginContext = (event: IcmV2ContextEvent) => {
        const token = hookTokens.get(event)
        if (token !== undefined && currentHook.get(event.sessionID) === token) return
        dropCandidate(event.sessionID, "released-by-hook-entry")
        // The assembly calls this before its no-entry and cold returns; the driver calls it again once the entry
        // exists (after the cold wait), which then establishes the token.
        if (!options.getSlot(event.sessionID)?.policy) { currentHook.delete(event.sessionID); return }
        const next = token ?? ++hookCounter
        hookTokens.set(event, next)
        currentHook.set(event.sessionID, next)
    }
    /** Whether `event` is its session's current hook; an event that never began (no token) never is. */
    const isCurrentHook = (event: IcmV2ContextEvent) => {
        const token = hookTokens.get(event)
        return token !== undefined && currentHook.get(event.sessionID) === token
    }
    // CP-ctx-099: the cache anchor ICM declares in `project` while a queue is staged and after an accepted application
    // of it. Observational: it reads the queue, the retained basis and the accepted commits, and changes nothing else.
    const cacheAnchors = createCacheAnchors<object>()
    // The switch `tools.settings.cacheAnchor: false` turns the whole service off, as on a host without the feature.
    const anchorFeature = () => config.tools.settings.cacheAnchor !== false && context.api?.features?.includes(CACHE_ANCHOR_FEATURE) === true
    const anchorSlot = (id: string) => { const slot = options.getSlot(id as Session.ID); return slot?.policy ? slot : undefined }
    // review r3 M04: the anchor service's record watermark. A slot with no accounting facts has none, so nothing it
    // retained is provably current: Infinity declines.
    const anchorWatermark = (slot: { accounting?: { recordChangeRevision?: number } | null }) => slot.accounting?.recordChangeRevision ?? Infinity
    // review r4 M01: a lifecycle discontinuity discards all of the session's anchor state. Never throws.
    const resetCacheAnchors = (id: string) => {
        try { const slot = options.getSlot(id as Session.ID); if (slot) cacheAnchors.reset(slot, logger.forSession(id)) } catch {}
    }

    const applied: IcmV2Accounting["applied"] = (...args) => {
        kernel.applied(...args)
        const kept = advancedOwn.get(args[0]) === args[2]
        advancedOwn.delete(args[0])
        if (!kept) restoreSelection.invalidate(args[0])
        options.applied(...args)
    }
    const floor = createIcmV2Floor({ ...kernel, context, getSlot, config, logger, select, applied,
        publicationFence: withholding.publicationFence, reprojectionMs: options.floorReprojectionMs,
        queueApplied: (id, revision, view, change) => {
            const slot = anchorFeature() ? anchorSlot(id) : undefined
            if (slot) cacheAnchors.floorApplied(slot, revision, { view, ...change }, logger.forSession(id))
        },
        ownWithholding(id, revision, view, own, offer) {
            advancedOwn.delete(id)
            if (restoreSelection.advanceOwn(id as Session.ID, revision, view, own)) advancedOwn.set(id, revision)
            // D3 P2: qualify recovery from the render's retained read; consumed here whether or not it qualifies.
            // Recheck R3: only the matched offer's own request's read qualifies (qualifyOwn compares origins).
            const candidate = dropCandidate(id)
            if (candidate) withholding.qualifyOwn(id as Session.ID, revision, view, own, candidate, offer)
            else logger.forSession(id).debug("ICM withholding recovery not qualified from the floor's own commit; the next preparation reads",
                { reason: "no retained read" })
        } })
    const floorCensusAt = (sessionID: string, revision: number, assistantMessageID?: string) => floor.facts(sessionID)?.acceptedReceipts
        .filter((receipt) => receipt.revision <= revision &&
            (receipt.mode === "late" || receipt.assistantMessageID === assistantMessageID)).at(-1)?.census
    const settle = async (facts: PreRenderFacts) => {
        // D3 review S1: `prepared` is not a finally callback, so a request that ends after its render
        // (an error, an interruption) never reaches it. This session's next preparation releases the
        // candidate an earlier render left, once the floor adoption below (its only consumer: the
        // floor request's own re-preparation) has run. Identity-guarded, so it never drops a newer one.
        // Recheck R1: the identity witness is the reservation's release function, not the candidate, so the
        // read itself is not kept reachable across the await after another release point has dropped it.
        // CP-ctx-103 A2: a new preparation ends any survival binding before a service reads the session's slot.
        survival.delete(facts.sessionID)
        const stale = recoveryCandidates.get(facts.sessionID)?.release
        try { if (settlePlant) await settlePlant(facts.sessionID); await settleOnce(facts) } finally {
            if (stale && recoveryCandidates.get(facts.sessionID)?.release === stale) dropCandidate(facts.sessionID, "released-at-next-preparation")
        }
    }
    const settleOnce = async (facts: PreRenderFacts) => {
        const slot = options.getSlot(facts.sessionID)
        if (!slot) return // The existing cold-selection read owns unpublished restoration.
        const pending = icmApplication(slot)
        // F-79: a tombstoned lane also reloads here even when its application was already released,
        // as v1's transform reloads from its sidecar (V `lib/hooks.ts:2663-2697`).
        const poisoned = isLanePoisoned(facts.sessionID)
        if ((pending && !pending.running) || (!pending && poisoned)) {
            const operation = beginIcmApplication(context, facts.sessionID, slot, true)
            const current = () => {
                operation.check()
                if (options.getSlot(facts.sessionID) !== slot) throw new Error("ICM settlement lost its lifecycle entry")
            }
            try {
                const view = await context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
                current()
                await normalizeRecords(facts, view, current, operation)
                current()
                // No captured application is installed after a failed/unknown outcome.
                // Restore current Core authority through the existing reader instead.
                await readPolicyView(context, facts.sessionID, slot, config, logger, undefined, () => {
                    current(); return true
                }, operation)
                current()
                slot.policy!.stats = structuredClone(slot.ownerState.stats)
                slot.policy!.accumulationAnchor = slot.ownerState.accumulationAnchor ?? undefined
                slot.policy!.accumulationNeedsDerive = slot.ownerState.accumulationAnchor === null
                slot.policy!.contextAwareness.postManagementBaseline = null
                slot.queueBasis = null
                operation.finish()
                if (poisoned) {
                    clearLanePoison(facts.sessionID)
                    logger.forSession(facts.sessionID).warn("Mutation lane recovered - live state reloaded from Core", { sessionID: facts.sessionID })
                }
            } catch (error) {
                if (poisoned) logger.forSession(facts.sessionID).error("Mutation lane recovery FAILED - lane remains tombstoned",
                    { sessionID: facts.sessionID, error: String(error) })
                if (options.getSlot(facts.sessionID) !== slot) operation.finish()
                else operation.suspend()
                throw error
            }
        }
        await floor.preRender(facts)
    }
    const preRender: OwnerHooks["preRender"] = async (facts) => {
        // XR-5: observe proves our OWN record IDs/author/delta before adoption. A reported
        // prepared.floor outcome alone never authorizes baseline adoption or queue removal.
        await floor.preRender(facts)
        const slot = getSlot(facts.sessionID)
        // Lifecycle may have restored history BEFORE any preparation existed. Its
        // owned metadata keeps the work obligation recognizable, not a presentation
        // cache. Finish it once from a fresh cold presentation before raw D can
        // consume the pending derive flag. Quiet ordinary preparations never read.
        const currentReading = slot.accounting && enrollmentReading(slot.accounting, facts.reading)
        if (slot.policy!.accumulationNeedsDerive && currentReading?.revision !== undefined &&
            [...slot.accounting?.commits.values() ?? []].some((commit) => commit.revision > currentReading.revision! &&
                commit.delta !== undefined)) {
            const read = await readPolicyView(context, facts.sessionID, slot, config, logger)
            await kernel.restoreWork({ ...facts, reading: currentReading }, slot, read)
        }
        await kernel.preRender(facts)
        if (!recoveryPrepared.delete(facts)) await withholding.run(facts)
        restoreSelection.observedWarm(facts)
    }
    const prepared: OwnerHooks["prepared"] = async (input) => {
        // D3 P2 (recheck SH2): the request-prepared boundary releases a render's retained read that no floor
        // used, so an idle session never keeps one. A later (late) floor then takes the ordinary recovery path.
        dropCandidate(input.sessionID, "released-at-prepared")
        // CP-ctx-099 D13: the anchor this attempt's project answer carried went out.
        if (anchorFeature()) try { const slot = anchorSlot(input.sessionID); if (slot) cacheAnchors.prepared(slot, input, logger.forSession(input.sessionID)) } catch {}
        // Recheck R4: the request is prepared, so its hook has ended; no render of it publishes after this.
        currentHook.delete(input.sessionID)
        // A7-05: bind the accounting cut to this request's preparation before the floor's receipt read,
        // which can outlive Core's wait while a newer preparation begins. The floor's own receipt and
        // normalization settlement still run unchanged.
        const publish = kernel.bindPrepared(input)
        await floor.prepared(input)
        await publish()
    }
    const project: OwnerHooks["project"] = async (input) => {
        // Recheck R3: bind the held read's attempt here, once. `project` is the first hook after the render that
        // carries Core's preparation identity (assistant row and attempt); a read taken by another request's render
        // (a different row) is never bound, and a bound one never changes, so it matches only its own floor offer.
        const held = recoveryCandidates.get(input.sessionID)
        if (held && held.origin.attempt === undefined && held.origin.assistantMessageID === input.assistantMessageID)
            recoveryCandidates.set(input.sessionID, { ...held, origin: { assistantMessageID: held.origin.assistantMessageID, attempt: input.attempt } })
        // CP-ctx-099 review r3 M01: this render's claim on the anchor state, taken before accounting awaits, so a late
        // answer from a superseded render, a replaced slot or a reloaded policy publishes nothing.
        let ticket: { readonly slot: object; readonly policy: unknown; readonly claim: ReturnType<typeof cacheAnchors.begin> } | undefined
        if (anchorFeature()) try { const slot = anchorSlot(input.sessionID); if (slot) ticket = { slot, policy: slot.policy, claim: cacheAnchors.begin(slot) } } catch {}
        const result = await kernel.project(input)
        // CP-ctx-103 A2: a projection whose lifetime ended without a survival binding (another owner) has its figure and
        // no slot; there is no frame to observe.
        const frame = options.getSlot(input.sessionID)?.policy || survival.has(input.sessionID) ? kernel.getFrame(input.sessionID) : undefined
        if (frame?.request === input.request && frame.projection) {
            const projection = frame.projection
            const policy = getState(input.sessionID)
            const census = policy.overflowEventThisStep ? floorCensusAt(input.sessionID, input.revision, input.assistantMessageID) : undefined
            overflowProjection(policy, config, input, frame.figure, census)
            logger.forSession(input.sessionID).debug("Overflow projection", {
                projectedTokens: projection.projected,
                effectiveBoundary: projection.effectiveBoundary,
                triggerThreshold: projection.triggerThreshold,
                recoveryTarget: projection.recoveryTarget,
                ...projection.components,
                nextRequestEstimate: frame.figure,
                overflowTokenizer: frame.counter.kind,
                // CP-ctx-058 §5.4: a degraded count names its status, original P and terms, never only the profile.
                ...(frame.degradation ? { overflowDegradation: frame.degradation } : {}),
            })
        }
        // CP-ctx-099 C2: added after the answer by any path, the counted-whole ones included; absent, the answer is
        // byte-equal to today's. The service is synchronous and total.
        if (!anchorFeature() || !ticket) return result
        // Any anchor fault keeps the base answer (review r2 S02).
        try {
            const slot = anchorSlot(input.sessionID)
            if (slot !== ticket.slot || slot.policy !== ticket.policy) return result
            const row = cacheAnchors.project(slot, input, slot.policy!.stagedOps, slot.queueBasis, logger.forSession(input.sessionID),
                anchorWatermark(slot), ticket.claim)
            return row ? { ...result, cacheAnchor: { row } } satisfies Projection : result
        } catch { return result }
    }
    const accounting = { ...kernel, select, applied, preRender, prepared, project, floor: floor.floor }
    // CP-ctx-096: ICM's own deliberate application (the tool bridge: execute-management and the operator's sweep) holds
    // the restore selection's warm proof aside instead of only dropping it, and its live installation advances it
    // (`ownApplication`) when the accepted commit provably changed nothing the selection derives beyond the installed
    // state. Every other application (the floor's tier zero) still drops the proof, as `applied` above does.
    const appliedOwn: IcmV2Accounting["applied"] = (...args) => {
        kernel.applied(...args)
        advancedOwn.delete(args[0])
        restoreSelection.holdForApplication(args[0], args[2])
        options.applied(...args)
    }
    const toolBridge = recordsToolBridge(context, getSlot, config, logger, {
        select, valueApplication: kernel.valueApplication, revalue: kernel.revalue, applied: appliedOwn,
        ownApplication: (id, transition) => {
            restoreSelection.advanceApplication(id, transition)
            // CP-ctx-099 D13: execute-management arms the anchor; the operator's sweep selects its own targets and does not.
            const slot = anchorFeature() ? anchorSlot(id) : undefined
            if (slot) cacheAnchors.ownApplication(slot, transition, logger.forSession(id))
        },
        ownApplicationAbandoned: (id, revision) => { restoreSelection.releaseApplication(id, revision) },
        publicationFence: withholding.publicationFence,
        // Gap Phase 2 P5-b: an `execute` read's capture, qualified at that application's live installation.
        ...(options.changes && options.changesRevision ? { recovery: {
            capture: async (id: Session.ID) => (await options.changesRevision!({ sessionID: id })).revision,
            predecessor: (id: Session.ID) => withholding.predecessor(id),
            qualify: (id: Session.ID, capture: ExecuteRecoveryCapture, transition: ExecuteRecoveryTransition) => { withholding.qualifyExecute(id, capture, transition) },
        } } : {}),
    })

    /** A row capture's figure precedes every decision it spends: declined behind ICM's own application, the
     * capture is deferred, not consumed (F4). */
    const captureFigure = async (event: IcmV2ContextEvent, icmSystem?: string) => {
        try {
            // The context event offers its tools as a name-keyed map of { description, input }; the request Core sends
            // carries them as an array of definitions (Core session/model-request.ts `tools`), the shape a whole count
            // prices. Read as a map, the definitions were never counted.
            const tools = Object.entries(event.tools ?? {}).map(([name, offered]) =>
                ({ name, description: offered.description, inputSchema: offered.input }))
            // ICM appends its own system prompt after this render; a whole count prices the request with it.
            const system = icmSystem === undefined ? event.system : [...event.system, { type: "text", text: icmSystem }]
            return await kernel.policyFigure(event.sessionID, { messages: event.messages, system,
                tools } as unknown as LLMRequest)
        } catch (error) {
            if (error instanceof IcmV2ReadinessDeclined && !(error instanceof IcmV2CaptureDeferred)) throw new IcmV2CaptureDeferred(error.message)
            throw error
        }
    }
    const render = async (event: IcmV2ContextEvent, facts: PreRenderFacts, entry: IcmV2OwnerSession,
        checkpointOpened: boolean, refreshFigure = false, currentFigure?: number | null, icmSystem?: string): Promise<IcmV2PolicyRender> => {
        if (getSlot(event.sessionID) !== entry) throw new Error("ICM render entry was replaced")
        const policy = entry.policy!, log = logger.forSession(event.sessionID)
        let renderFigure = currentFigure
        if (refreshFigure) {
            // Same post-floor kernel/operands, moved only so reset's phase decision sees the
            // current governing figure BEFORE eligibility/topology/notice operands are built.
            renderFigure = await captureFigure(event, icmSystem)
            if (getSlot(event.sessionID) !== entry) throw new Error("ICM post-floor figure was superseded")
        }
        const contextMessages = canonicalCountingView({ messages: event.messages }, facts.reading, policyAnchor, undefined,
            { sessionID: event.sessionID, model: policy.replayedRequestModel ?? undefined }).messages
        resetDelivery.beforeNotices(event, policy, contextMessages, refreshFigure)
        const management = policy.contextAwareness.managementPhaseActive
        const checkpoint = !management && checkpointOpened && config.contextAwareness.topologyAtCheckpoint
        const capabilities = resolveManagementCapabilities(policy, config)
        // The ordinary adapter is local to THIS event; no raw-history cache or authority
        // follows from it. A post-floor render already refreshed the actual kernel figure.
        let messages = contextMessages
        const result: IcmV2PolicyRender = {
            messages,
            accumulationAnchor: null, // Private until the common final publication below.
        }
        if (management || refreshFigure || (checkpoint && capabilities.anyStageTool)) {
            // Exactly one fresh M1b read per management render, also reused for regions/topology.
            // S2: through the stored-row index when available; `full` is the late-miss re-run.
            const read = (full = false) => readPolicyView(context, event.sessionID, entry, config, log, undefined, undefined, undefined, false, true,
                full ? undefined : rows)
            // D3 P2: while no withholding is live, capture S14's revision (no rows) BEFORE this read's first source
            // observation, so the floor's own first withholding commit can qualify recovery from this read. Only an
            // INDEXED read is retained: a full read (a seeding render) is the whole stored history, and holding it to
            // `prepared` would raise peak heap outside the index budget (heap probe: about 205 MB at g5k).
            // Recheck 4 SH1: only a render of the current hook replaces the session's read. A stale render (a newer
            // hook has begun) touches nothing: the newer hook already released what was held before it, and a read
            // held now is the newer hook's own.
            if (isCurrentHook(event)) dropCandidate(event.sessionID, "replaced-by-render")
            let captured: string | undefined
            // Recheck R3: the read's origin is this event's assistant row; without one it cannot be bound to a
            // floor offer, so nothing is captured or held.
            const origin = event.assistantMessageID
            const skip = refreshFigure ? "figure refresh" : origin === undefined ? "no assistant row"
                : !(options.changes && options.changesRevision) ? "no change feed" : entry.accounting?.withholdingIDs?.size ? "withholding live"
                : !rows?.published(event.sessionID) ? "index not published" : undefined
            if (skip === undefined) {
                try { captured = (await options.changesRevision!({ sessionID: event.sessionID })).revision }
                catch (error) { log.debug("ICM recovery capture unavailable; a floor in this request recovers by its own read", { error: String(error) }) }
            } else log.debug("ICM recovery candidate not retained", { reason: skip })
            let view: Awaited<ReturnType<typeof read>>
            try { view = await read() } catch (error) {
                // F4 (b): an own application that began during this read declines it after the row's policy was
                // decided. That decision is spent, so wait for the application, bounded as a capture is, and read
                // once more rather than lose the row. A replaced policy is not this case.
                if (!(error instanceof IcmV2ReadinessDeclined) || entry.policy !== policy ||
                    !await awaitIcmApplication(undefined, event.sessionID, entry, ICM_CAPTURE_WAIT_MS)) throw error
                view = await read()
            }
            if (getSlot(event.sessionID) !== entry) throw new Error("ICM policy render was superseded")
            // The read-dependent section below recomputes every value it writes from `view`, so a
            // late miss (a consumer reading an unloaded leaf) re-runs it once on a full read (S2).
            const fromRead = (view: Awaited<ReturnType<typeof read>>, state: typeof policy) => {
            if (view.indexed) lateReadPoint("render", view.rawMessages)
            overflowMetadata(state, view)
            const census = state.overflowEventThisStep ? floorCensusAt(event.sessionID,
                Math.min(facts.revision, view.basis.view.revision), event.assistantMessageID) : undefined
            if (census && census.selectedCount > 0) {
                // v1 refreshes critical severity after NEW withholding, not a queue-only event.
                refreshIcmV2CriticalOnOverflowFigure(state, config, log, renderFigure,
                    getEffectiveInputBoundary(state, { ...config, compactionAuto: false }))
            }
            if (refreshFigure) {
                // Proof/adoption already happened. This is a fresh figure, not a policy
                // reconciliation: no beginNoticePreparation, phase/step clock or grant.
                overflowProjection(state, config, facts, renderFigure ?? null, census)
            } else if (currentFigure !== undefined) overflowProjection(state, config, facts, currentFigure, census)
            messages = view.messages
            result.messages = messages
            result.active = view.active
            let regionActive: Map<string, ActiveAsyncRegion> | undefined
            const hasRegion = [...view.classifications.values()].some((value) => value.kind === "classified")
            if (capabilities.prune || capabilities.distill) {
                const regions = buildAsyncRegionContext(state, view.rawMessages, view.classifications, view.snapshot)
                result.regions = { context: regions, deliverySteps: view.chronology.stepAtMessage }
                regionActive = new Map()
                for (const [id, verdict] of view.classifications) {
                    if (verdict.kind !== "classified") continue
                    const { resolution, active } = materializeRegionAt(regions, id, verdict.value.regionTag,
                        `${id}:${verdict.value.regionTag}`)
                    if (resolution.kind !== "absent") regionActive.set(resolution.key, active)
                }
            } else if (!hasRegion) regionActive = new Map()
            if (capabilities.anyStageTool) {
                const topology = buildTopologyView({ state, presented: messages, raw: view.rawMessages,
                    activeTable: view.active, activeBlocks: view.snapshot.view.activeBlocks,
                    callbacks: callbackVerdictsFrom(view.classifications), regionActive,
                    enabled: { prune: capabilities.prune, distill: capabilities.distill },
                    protectedTools: config.tools.settings.protectedTools,
                    protectedDistilledOutputs: config.protectedDistilledOutputs,
                    protectedCompressedBlocks: config.protectedCompressedBlocks,
                    toolStepByPart: toolStepsByPartKey(view.chronology), omitBodyProtected: checkpoint,
                    noticeDelivery: effectiveDelivery(state.requestContext) })
                result.topology = topology.block
                if (topology.fixedCause !== undefined)
                    log.debug("Topology fixed tier withheld", { cause: topology.fixedCause, currentStep: state.currentStep })
                if (management) state.observationSpine = topology.spine
            }
            }
            // S2 (review F2): a consumer of an indexed read computes on a detached state and publishes it
            // only on a normal exit with no miss. Any miss, thrown or recorded, discards the attempt and
            // re-runs this section once on a full read; nothing built from a placeholder is kept.
            let missed = false
            if (view.indexed) {
                const attempt = detachedAttempt(policy)
                try { fromRead(view, attempt.working); missed = view.lateMiss() } catch (error) {
                    if (error instanceof IcmV2LiveWriteViolation) throw error
                    attempt.discard()
                    if (!view.lateMiss() && !missedError(error)) throw error
                    missed = true
                }
                if (missed) attempt.discard()
                else attempt.publish()
            } else fromRead(view, policy)
            if (missed) {
                rows?.disable(event.sessionID, "render consumer")
                result.regions = undefined; result.topology = undefined; result.active = undefined
                view = await read(true)
                if (getSlot(event.sessionID) !== entry) throw new Error("ICM policy render was superseded")
                fromRead(view, policy)
            }
            // Recheck R3.1: only while this render's hook is still the session's current one (a newer hook has released
            // whatever this session held; an abandoned or late render must not publish past it).
            const current = isCurrentHook(event)
            if (captured !== undefined && !current) log.debug("ICM recovery candidate not retained", { reason: "stale context hook" })
            else if (captured !== undefined && !view.indexed) log.debug("ICM recovery candidate not retained", { reason: "not indexed" })
            if (captured !== undefined && origin !== undefined && current && view.indexed && getSlot(event.sessionID) === entry) {
                // Review S3 and the director's ruling: an indexed read is not a partial one. Its estimated heap
                // (fetched bodies plus a mapped skeleton a row) must be under the per-read cap, and reserving it
                // must keep the process total under the shared ceiling; otherwise the floor recovers by its own read.
                const hydratedBytes = view.hydratedBytes ?? Infinity, rows = view.rawMessages.length
                // fix4: a read larger than the whole ceiling is over the per-read cap too, and is logged as such.
                const estimate = retainedReadEstimate(hydratedBytes, rows), cap = Math.min(recoveryRetainCap(), retention.ceilingBytes)
                // Recheck R0: another render of this session (a deferred tool capture replays outside the context
                // queue) may have published since this render's start. This publication replaces it, so release it
                // first; otherwise its reservation would be orphaned when the map entry is overwritten. Reached only
                // by a render of the current hook (above), so it never replaces a newer hook's read (recheck 4 SH1).
                dropCandidate(event.sessionID, "replaced-by-render")
                const release = estimate <= cap ? reserveRetention(retention, estimate) : undefined
                if (release) {
                    recoveryCandidates.set(event.sessionID, { slot: entry, captured, read: view, model: facts.model, origin: { assistantMessageID: origin }, release })
                    log.debug("ICM recovery candidate retained", { hydratedBytes, rows, estimate, processRetained: retention.usedBytes })
                } else if (estimate > cap)
                    log.debug("ICM recovery candidate not retained; its read is over the per-read cap", { hydratedBytes, rows, estimate, cap })
                else log.debug("ICM recovery candidate not retained; the process retention ceiling is reached",
                    { estimate, processRetained: retention.usedBytes, ceiling: retention.ceilingBytes })
            }
        }        capturePresentationCoordinate(policy, messages)
        // D, after every owned await, governs accumulation. N/P governs capacity only.
        result.accumulationAnchor = accumulationAnchorFor(policy, policy.contextAwareness.lastTokenCount)
        return result
    }

    return {
        accounting, floor, preRender, settle, floorFacts: floor.facts, floorFailedRow: floor.failedRow, toolBridge, getState, select, resetDelivery,
        publicationFence: withholding.publicationFence,
        prepareRestoreSelection: restoreSelection.prepare,
        invalidateSelection(id: Session.ID) {
            advancedOwn.delete(id)
            dropCandidate(id, "lifecycle")
            restoreSelection.invalidate(id)
            // S2: every lifecycle event drops the session's stored-row index (design section 11.3).
            rows?.drop(id, "lifecycle")
            // CP-ctx-099 review r4 M01: and its cache-anchor evidence.
            resetCacheAnchors(id)
        },
        resetCacheAnchors,
        beginContext,
        forget(id) {
            survival.delete(id)
            advancedOwn.delete(id)
            dropCandidate(id, "forget")
            currentHook.delete(id)
            releaseColdSeed(id); coldReads.delete(id); coldDecodes.delete(id)
            restoreSelection.forget(id)
            withholding.forget(id)
            rows?.drop(id, "forget")
            const policy = options.getSlot(id)?.policy
            if (policy) resetDelivery.forget(policy)
        },
        /** CP-ctx-103 A2: the session's next preparation began; any survival binding ends before a service reads its slot. */
        beginPreparation(facts: PreRenderFacts) { survival.delete(facts.sessionID) },
        dropColdRead(id: Session.ID) { releaseColdSeed(id); coldReads.delete(id); coldDecodes.delete(id) },
        /** Test-only views of D3 P2's retained read and the recovery qualification. */
        heldRecoveryCandidate: (id: string) => recoveryCandidates.has(id),
        heldRecoveryOrigin: (id: string) => recoveryCandidates.get(id)?.origin.assistantMessageID,
        currentContextHook: (id: string) => currentHook.get(id),
        recoveryQualification: (id: string) => withholding.qualification(id),
        dispose() { survival.clear(); coldReads.clear(); coldDecodes.clear(); coldSeeds.clear(); currentHook.clear(); for (const id of [...recoveryCandidates.keys()]) dropCandidate(id, "dispose"); restoreSelection.dispose(); withholding.dispose(); resetDelivery.dispose(); kernel.dispose(); rows?.dispose() },
        rowIndex: rows,
        reader: {
            async restore(id, entry) {
                // M1b owns reconstruction, source mapping, population, graph validation and
                // policy-history application. The entry is the REAL unpublished lifecycle entry.
                if (!entry.policy) throw new Error("ICM lifecycle reader requires its actual policy entry")
                // The existing property is writable and non-enumerable (state/state.ts).
                // Bind the process capability without persisting or cloning the registry.
                entry.policy.ordinaryCounters = options.ordinaryCounters
                // R-92: v1's restore ingress for the saved binding and epoch (V state.ts restore), so
                // the first reading after a restart continues the same model's epoch (CP-ctx-068 R1).
                await restoreSavedCurrency(entry.policy, entry.ownerState, id)
                // S2: restoration reads through the stored-row index only when one is already published; the
                // cold fix keeps it from STARTING a build, so a cold restart reads in full, as before S2.
                // Restoration re-derives from durable stores, so a late miss re-runs it on a full read.
                for (const full of [false, true]) {
                const indexed = !full && !!rows?.published(id)
                const read = await readPolicyView(context, id, entry, config, logger.forSession(id), undefined, undefined, undefined, false, false,
                    indexed ? rows : undefined, full || indexed ? undefined : () => takeColdRead(id),
                    full || indexed ? undefined : () => { const offer = coldDecodes.get(id); coldDecodes.delete(id); return offer },
                    full || indexed ? undefined : (raw, unscoped) => coldSeed(id, raw, unscoped))
                try {
                if (read.indexed) lateReadPoint("restore", read.rawMessages)
                refreshAccountingFacts(entry, read.basis.view)
                observeAccountingTemplate(entry.accounting!, read.basis.view.template, read.basis.revision, read.basis.view.state)
                const facts = restoreSelection.preparation(id)
                // The equal-revision preparation will not repair these facts again.
                // Reuse the cold reader's scoped product metadata, not another Core read.
                await restoreRetirementFacts(entry.accounting!, read.basis.view, enrollmentReading(read.basis.view, facts?.reading))
                // F2: restoration work (it can commit) is never dispatched from a read a consumer missed.
                if (read.lateMiss()) throw new RestoreConsumerMiss()
                // F-1 (review F1-R1): restoration work precedes the owner's enrollment of this new entry.
                if (facts) enrollColdPolicy(entry.policy, config.contextAwareness, facts)
                if (facts) await kernel.restoreWork({ ...facts, reading: enrollmentReading(read.basis.view, facts.reading) }, entry, read)
                if (!read.lateMiss()) break
                } catch (error) {
                    // Every exit with a miss re-runs restoration once on a full read; other errors propagate.
                    if (full || !read.indexed || error instanceof IcmV2LiveWriteViolation ||
                        !(error instanceof RestoreConsumerMiss || read.lateMiss() || missedError(error))) throw error
                }
                rows?.disable(id, "lifecycle restore consumer")
                }
            },
            async queuePopulation(id, entry, original) {
                // The neutral lifecycle snapshot still owns K-8, reset and historical evidence.
                // Select the serving population for every policy projection and membership check,
                // once per nonempty reaction, never through a cached prepared population.
                const boundary = entry.boundary
                const newest = boundary == null ? (await context.bodies(id, undefined, { presented: false }))
                    .findLast((row) => row.type === "assistant")?.model : undefined
                const selectedBoundary = selectPolicyBoundary(boundary, newest as PreRenderFacts["model"] | undefined)
                const selected = selectedBoundary === "latest" ? original : await context.view(id, {
                    presented: false, boundary: typeof selectedBoundary === "object" ? { ...selectedBoundary } : selectedBoundary,
                })
                if (selected.revision !== original.revision)
                    throw new Error("ICM lifecycle model population moved; retry reconciliation")
                if (!selected.population) throw new Error("ICM lifecycle survival requires Core's named population")
                return selected.population
            },
            operationsSurvive: (id, operations, view, population) => operationsSurvive(context, id, operations, view, population),
        },
        restored(id, fact) {
            // A restoration can commit BEFORE cold publication. Its raw operands already live
            // in Core; first ordinary accounting derives them there, never in a raw-fact cache.
            const entry = options.getSlot(id)
            if (!entry?.policy) return
            kernel.applied(id, undefined, fact.revision, fact)
        },
        committed(id, base, revision, batch, view) {
            // CP-ctx-099 review r3 M02: this write is not observed by accounting, so the record watermark may not see it
            // before the next request; a cache anchor at or after what it changes is discarded here.
            if (anchorFeature()) try {
                const slot = anchorSlot(id)
                if (slot) cacheAnchors.changed(slot, revision, { view, records: batch.records, retire: batch.retire ?? [],
                    supersede: batch.supersede ?? [], closure: [] }, logger.forSession(id))
            } catch {}
            // Cost fix D5: an accepted write made only of applied-call input replacements changes
            // nothing the restore selection derives (its counter and block suppression), so a warm
            // selection at `base` stays current at `revision` instead of re-deriving from full history
            // on the next request. Any other record, or a retired record not provably an input
            // replacement, leaves the selection to re-derive as before. "Applied-call" metadata is
            // the selection's own discriminator: the record-graph reader routes exactly those records
            // out of the graph (records/read.ts), whereas a journal-prune tool.input stays in it. CP-ctx-090: a
            // compress pair's result replacement is the same kind of record, and ICM never retires an applied-call
            // record another owner's record supersedes, so such a commit's closure reaches only applied-call records.
            const input = (record: { kind?: string; field?: string; meta?: unknown } | undefined) =>
                record?.kind === "replace" && (record.field === "tool.input" || record.field === "tool.output") &&
                (record.meta as { kind?: unknown } | undefined)?.kind === "applied-call"
            const byID = new Map(view.records.map((entry) => [entry.id, entry.record]))
            if (batch.records.every(input) && (batch.retire ?? []).every((id) => input(byID.get(id))) &&
                (batch.supersede ?? []).every((edge) => edge.ids.every((id) => input(byID.get(id))))) {
                restoreSelection.advance(id, base, revision, view)
                // Gap Phase 2 P5-b: nor does it change what withholding recovery reads (those records are routed out
                // of the product graph and are not withholding), so a qualification exactly at `base` stays current.
                withholding.advanceInput(id, base, revision)
            }
        },
        queueDropped: options.queueDropped,
        async reconcile(event, facts, entry, observation, icmSystem) {
            if (getSlot(event.sessionID) !== entry) throw new Error("ICM policy entry was replaced")
            // Driver owns new-assistant-ID admission. No reading or attempt is a response clock.
            const figure = await captureFigure(event, icmSystem)
            // O1 F2: a revert's receipt decision begun across that await lands before the phase applier, with no await between.
            const settling = settleIcmReceiptDecision(entry)
            if (settling) await settling
            const policy = entry.policy!
            const boundary = getEffectiveInputBoundary(policy, { ...config, compactionAuto: false })
            // Strictly above the trigger, as v1's floor fires (V `lib/hooks.ts:430`, `projected <= trigger`
            // declines) and as this kernel's own overTrigger reads (N-3).
            const overflowPending = config.contextAwareness.overflowProtection.enabled && figure !== null && boundary !== null &&
                figure > Math.max(0, boundary - config.contextAwareness.overflowProtection.safetyMargin)
            const freezeOrdinaryDecisions = policy.modelLimitsFor !== null && policy.ordinaryReadingIdentity !== null &&
                !requestMatchesOrdinaryReading(policy.modelLimitsFor, policy.ordinaryReadingIdentity)
            const wasCheckpoint = policy.assessmentCheckpointActive
            if (config.contextAwareness.enabled)
                reconcileIcmV2Phases(policy, config, logger.forSession(event.sessionID), {
                    ...observation, freezeOrdinaryDecisions, overflowPending,
                    // The accounting applier has already sanitized the currency and recorded
                    // its explicit process serial; forwarding it again would double the event.
                    resetsAccumulation: false,
                })
            // v1 detects phase entry on every transform, awareness on or off (V `lib/hooks.ts:2981-2982`);
            // without it an awareness-off overflow entry stays "this step" and its directive repeats.
            else policy.managementPhaseEntryThisStep =
                policy.contextAwareness.managementPhaseActive && !policy.managementPhaseActiveLastStep
            return { ...await render(event, facts, entry, !wasCheckpoint && policy.assessmentCheckpointActive, false, figure), overflowPending }
        },
        renderAfterFloor: (event, facts, entry, icmSystem) => render(event, facts, entry, false, true, undefined, icmSystem),
    }
}
