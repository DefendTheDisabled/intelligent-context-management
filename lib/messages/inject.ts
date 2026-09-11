import type { ActiveRepresentationTable, MatrixOperation } from "../state/types"
import { buildManagementActiveView } from "./target-classification"
import { classifyOperation } from "./active-representation"
import { countToolTokens } from "../token-utils"
import type {
    SessionState,
    WithParts,
    PhaseReason,
    ManagementMode,
    RequestPresentationOperation,
} from "../state"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { ensureEnrolledContextAwarenessPolicy } from "../config"
import type { EnrolledContextAwarenessPolicy } from "../state/types"
import {
    extractParameterKey,
    parseCompoundRef,
    createSyntheticUserMessage,
    formatPositionHint,
    regionGrantKey,
} from "./utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { getLastUserMessage, getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import {
    cancelUnappliedReset,
    clearTurnBoundary,
    completeAppliedReset,
    exitManagementPhase,
    stayOpenManagementPhase,
} from "../state/phase-lifecycle"
import { markPersistPending } from "../state/persistence"
import { stagedTotals, stagedRegionToolFor } from "../state/staged-queue"
import { classifyCompoundRefFragment, mintCallIdFragment } from "../ref-grammar"
import type { AsyncRegionListEntry } from "./async-task-return"
import { isClassifiedAsyncCallback } from "./async-task-return"
import type { AsyncRegionContext } from "./target-classification"
import { materializeRegionAt } from "./target-classification"
import { estimateTokensBatch } from "../token-utils"
import { isStepProtected } from "../state/utils"
import {
    evaluateResetEligibility,
    resolveManagementCapabilities,
    type ManagementCapabilities,
} from "../state/reset-eligibility"
import { buildOverflowDirectiveText } from "./overflow-protection"
import { applyRequestPresentation } from "./request-presentation"
import { TASK_FOLD_LINE } from "./task-fold-line"
import { buildStarvationFooter, type EligiblePopulation, type EnabledBodyOperations } from "./starvation-footer"

// Utility: format raw token counts for display (e.g., 168432 → "168K")
export const formatTokenCount = (tokens: number): string => {
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
    return `${tokens}`
}

// Compute thresholdPct (against usableCapacity) for internal gating decisions.
// This is separate from displayPct (against the display ceiling: limit.input || contextLimit)
// which is what the model sees.
const getThresholdPct = (state: SessionState): number => {
    if (state.contextAwareness.lastTokenCount === null) return 0
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return 0
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    return Math.round((state.contextAwareness.lastTokenCount / usable) * 100)
}

// Compute remaining tokens before the effective input boundary ICM is protecting.
export const getRemainingBeforeCompaction = (
    state: SessionState,
    config: PluginConfig,
): number | null => {
    if (state.contextAwareness.lastTokenCount === null) return null
    const boundary = getEffectiveInputBoundary(state, config)
    if (!boundary || boundary === 0) return null
    return Math.max(0, boundary - state.contextAwareness.lastTokenCount)
}

// Format the boundary-headroom suffix for context status strings.
const formatCompactionSuffix = (state: SessionState, config: PluginConfig): string => {
    const remaining = getRemainingBeforeCompaction(state, config)
    if (remaining === null) return ""
    const isEstimate = state.contextAwareness.lastTokenCountProvenance === "derived"
    const estimateNote = isEstimate ? ", ICM-derived estimate" : ""
    return ` | ~${formatTokenCount(remaining)} before model input limit${estimateNote}`
}

// Format the model-facing context figure without mutating session state. Threshold notices and
// their one-shot latches are layered on top by buildContextStatus only when status is injected.
export const formatContextFigure = (state: SessionState, config: PluginConfig): string => {
    if (!config.contextAwareness.enabled) return ""
    if (
        state.contextAwareness.lastTokenCount === null ||
        state.contextAwareness.lastUsagePct === null
    )
        return ""
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return ""

    // Approximation follows the stored count's source, not the presence of a management tool.
    const isDerived = state.contextAwareness.lastTokenCountProvenance === "derived"
    const approx = isDerived ? "~" : ""
    const displayPct = state.contextAwareness.lastUsagePct
    const used = `${approx}${formatTokenCount(state.contextAwareness.lastTokenCount)}`
    // Display ceiling (limit.input || contextLimit) so used/limit/% is coherent for input-limited
    // models (e.g. 84K/258K (33%), not 84K/400K (33%)) — CP-ICM-displaypct-input-ceiling.
    const limit = formatTokenCount(getDisplayCeiling(state))
    const compactionSuffix = formatCompactionSuffix(state, config)

    return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}]`
}

// Build context status string. Uses displayPct (display ceiling: limit.input || contextLimit)
// for model-facing text, but thresholdPct (usableCapacity) for threshold comparisons.
const buildContextStatus = (
    state: SessionState,
    config: PluginConfig,
    thresholds: EnrolledContextAwarenessPolicy["thresholds"],
    thresholdPct: number,
): string => {
    const contextFigure = formatContextFigure(state, config)
    if (!contextFigure) return ""
    const lastTokenCount = state.contextAwareness.lastTokenCount
    const modelContextLimit = state.modelContextLimit
    if (lastTokenCount === null || modelContextLimit === undefined) return ""
    const figureBody = contextFigure.slice(0, -1)
    const advisoryThreshold = thresholds.advisory

    // M2 (CP-ICM-injection-redesign): phase state is owned solely by the byte-stable phase
    // indicator (B2). The status line no longer carries a phase suffix — no dual-home, and no
    // event-gated-vs-byte-stable disagreement.
    const managementPhaseThreshold = thresholds.managementPhase
    const criticalThreshold = thresholds.critical

    // Near-limit notice (uses thresholdPct for threshold check, displayPct for model-facing text)
    // Highest priority — fires first, subsumes lower tiers
    if (criticalThreshold > 0 && thresholdPct >= criticalThreshold) {
        state.contextAwareness.advisoryShown = true
        // Only suppress managementPhaseShown if NOT in active management cycle
        if (!state.contextAwareness.managementPhaseActive) {
            state.contextAwareness.managementPhaseShown = true
        }
        if (!state.contextAwareness.criticalShown) {
            state.contextAwareness.criticalShown = true
            return `${figureBody} — approaching the model input limit (the hard ceiling past which a request cannot be sent). Consider whether any completed work can be optimized now — to keep your context serving the work ahead, and to recover capacity. Otherwise, continue with your task.]`
        }
        // Near-limit already shown this crossing — just show status
        return contextFigure
    }

    // Management-phase notice (uses thresholdPct for threshold check)
    if (
        managementPhaseThreshold > 0 &&
        thresholdPct >= managementPhaseThreshold &&
        !state.contextAwareness.managementPhaseShown
    ) {
        state.contextAwareness.managementPhaseShown = true
        state.contextAwareness.advisoryShown = true // suppress advisory if management-phase fires

        // M2/B4 (Pass 2b): the management-entry imperative moved to the standalone
        // management-entry directive (fires on managementPhaseEntryThisStep). The status stays a
        // PLAIN bracket; the latch set above still gates the status-injection event
        // (thresholdStatusDue reads managementPhaseShown) and preserves re-fire-on-settle (H1).
        return contextFigure
    }

    // Advisory notice (uses thresholdPct for threshold check)
    if (
        advisoryThreshold > 0 &&
        thresholdPct >= advisoryThreshold &&
        !state.contextAwareness.advisoryShown
    ) {
        state.contextAwareness.advisoryShown = true
        const remaining = getRemainingBeforeCompaction(state, config)
        const remainingStr =
            remaining !== null
                ? formatTokenCount(remaining)
                : formatTokenCount(modelContextLimit - lastTokenCount)
        return `${figureBody} — context approaching the advisory threshold. Remaining before the model input limit: ~${remainingStr} tokens (a hard ceiling — a request that reaches it cannot be sent). Consider whether your current context allocation serves your goals.]`
    }

    return contextFigure
}

// XML wrappers
export const wrapManageableItems = (
    content: string,
    inManagementCycle: boolean,
    phaseReason?: PhaseReason,
    _mode?: ManagementMode | string,
): string => {
    // Pass 2b: the header sits above the DURABLE base every management step (B6), so it is a
    // minimal, byte-stable LABEL only. The entry imperative (orient to purpose, plan, apply
    // Context Optimization) now lives in the standalone management-entry directive (A7) — not
    // here, so it is not duplicated and does not churn per step. Phase STATE lives in the U1
    // phase indicator (M2); the reset note is list-scope info (what is eligible), not phase state.
    let header: string
    if (inManagementCycle) {
        header =
            phaseReason === "in-session-reset"
                ? // CP-036 §7.2 — byte-stable label, corrected by CP-037 §10.1(ii)/C-7.
                  //
                  // CP-036 predicted this line would survive CP-037 unedited because it "does
                  // not enumerate what is NOT lifted". The trailing clause did exactly that:
                  // `all other eligibility rules unchanged` is a universal non-lift claim, and
                  // `allPromoted` now also lifts the compress veto on user-authored messages.
                  //
                  // The fix BOUNDS the closure claim rather than naming the new lift, because
                  // this is the header of the manageable-outputs LIST and the user-message lift
                  // adds nothing to it: a promoted or reset-reached user message is
                  // compress-only and never listed here (C-5). Naming it would send the agent
                  // looking for entries that cannot appear. The reach itself single-homes in
                  // `system.md` ("A promoted one is reachable by compress alone").
                  `Manageable outputs — in-session reset: tool-name and step protection lifted, retention floor suspended; all other rules governing this list are unchanged.`
                : `Manageable outputs — extract-distill or prune by ref; compress targets message ranges (by icm-id), not listed here.`
    } else {
        header = `The following tool outputs are in your context. No action is needed unless context management would serve your current work. If you do manage, batch for efficiency.`
    }
    return `<manageable-outputs>\n${header}\n${content}\n</manageable-outputs>`
}

// CP-ICM-injection-redesign (B3): wrap an imperative directive in the <system-reminder>
// convention with the `ICM ·` attribution prefix. The agent honors `ICM ·` directives per the
// Stage-A "Directive authority" protocol in system.md (## How ICM Communicates). Used for the
// IMPERATIVE notices only (assessment checkpoint, concluding, reset, management-entry) — never
// for the status line or the informational capacity re-arm (B4b).
export const wrapDirective = (text: string): string => {
    return `<system-reminder>\nICM · ${text}\n</system-reminder>`
}

export const wrapCooldownMessage = (_cycleCount: number): string => {
    // A7 concluding variant (a): management occurred (a real MANAGEMENT→WORK transition).
    // Phase state/cycle is owned by U1's byte-stable indicator (M2) — the notice no longer
    // restates a cycle count. Rendered as a <system-reminder> directive (B3). The cycleCount
    // arg is retained for caller logging parity.
    return wrapDirective(
        "WORK PHASE. Management complete. Return your full attention to the work — respect phase boundaries.",
    )
}

interface DiscardedQueueInfo {
    count: number
    plannedTokens: number
    hadDistill: boolean
}

function captureDiscardedQueue(state: SessionState): DiscardedQueueInfo {
    return {
        count: state.stagedOps.length,
        plannedTokens: state.stagedOps.reduce((sum, op) => sum + op.plannedDelta, 0),
        hadDistill: state.stagedOps.some((op) => op.tool === "extract-distill"),
    }
}

function appendDiscardNotice(text: string, discarded: DiscardedQueueInfo): string {
    if (discarded.count === 0) {
        return text
    }
    const line = `${discarded.count} queued operation(s) were discarded unexecuted — queued work applies only when you execute it.`
    const distillLine = discarded.hadDistill
        ? " Discarded extract-distill text remains in your transcript at its queue step if you want to re-stage it."
        : ""
    const addition = `\n${line}${distillLine}`
    const closing = "\n</system-reminder>"
    if (text.endsWith(closing)) {
        return text.slice(0, -closing.length) + addition + closing
    }
    return text + addition
}

// getCooldownMessage removed — wrapCooldownMessage now takes cycleCount directly

function getItemHint(tool: string, tokenCount?: number): string | null {
    if (tool === "bash" && (tokenCount ?? 0) < 200) return "build/command output"
    if (tool === "glob") return "file listing"
    if (tool === "grep" || tool === "mcp_grep") return "search results"
    if (tool === "read" || tool === "mcp_read") return "file content"
    if (tool === "mcp_session_read") return "session data"
    // Items created by ICM management tools:
    if (tool === "extract-distill") return "prior extract-distill"
    return null
}

/**
 * Find the message ref (msgNNNN) for a given callID by looking up the message
 * that contains the tool part with that callID.
 *
 * Returns the MESSAGE rather than its ref (D-11): the mint needs that message's other tool
 * CallIDs, so resolving the ref and collecting the siblings must come from one walk and one
 * message. Returning only the ref is what forced the retired rule to track fragment occupancy
 * separately, and occupancy is what made minting order-dependent.
 */
function findContainingMessage(callID: string, messages: WithParts[]): WithParts | null {
    for (const msg of messages) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "tool" && part.callID === callID) return msg
        }
    }
    return null
}

/**
 * Every tool-part CallID in one message — the mint's uniqueness domain (D-11, §4.2).
 *
 * THE WHOLE MESSAGE, not the admitted or promotable subset. This is what makes a ref "a pure
 * function of its message's CallIDs": admission and promotion now compute the same fragment
 * because they ask the same question of the same message, rather than each scoping uniqueness to
 * its own working set.
 */
function toolCallIDsOf(msg: WithParts): string[] {
    const ids: string[] = []
    for (const part of Array.isArray(msg.parts) ? msg.parts : []) {
        if (part.type === "tool" && part.callID) ids.push(part.callID)
    }
    return ids
}

/**
 * Build the frozen manageable-items ID map (§13.4).
 * Called ONCE at the first injection after management phase entry.
 * The map provides stable compound-ref resolution for the full phase.
 * Only promotions (via `icm-cmd promote`) modify the map after initial build.
 */
function buildManageableIdMap(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    active: ActiveRepresentationTable,
): void {
    state.toolParameters.forEach((entry, callID) => {
        // CP-ICM-capacity-list-refresh (MF5): shared eligibility predicate + ref minter, so the
        // entry build here and growManageableIdMap (capacity append) cannot drift.
        if (!isManageableEligible(state, config, callID, entry, messages, active, LIST_ADMISSION_OPS)) return
        const compoundRef = addManageableEntry(state, callID, messages)
        if (compoundRef) {
            logger.debug(
                `Manageable item mapped — Ref: ${compoundRef}, Tool: ${entry.tool}, Call ID: ${callID}`,
            )
        }
    })

    // C3: authoritative summary + membership snapshot for log-based verification.
    // Pairs with the per-item "Manageable item mapped" lines above so a verifier
    // can cross-check counts. Interpreting a mismatch: per-item lines < count ⇒ a
    // DROPPED log line (the S78 false-diagnosis failure mode); per-item lines >
    // count ⇒ a compound-ref COLLISION (a later set() overwrote an earlier entry —
    // one map slot, two log lines), NOT a drop.
    // D-11 NARROWED THE COLLISION CAUSE RATHER THAN REMOVING IT. The mint is unique among a
    // message's outputs by construction, so the retired six-then-eight overwrite cannot occur.
    // What remains is the one case no fragment rule can separate: two DIFFERENT raw CallIDs whose
    // prefix-stripped forms are identical (`toolu_abc123` beside `call_abc123` in one message).
    // Read an excess of per-item lines as that, not as the old ordering defect.
    // `count` uses the data object → renders as "| count=N". The refs list is built
    // INTO the message string (R3): formatData slices arrays to 3 elements, which
    // would silently truncate a refs data-array.
    logger.debug("Manageable map built", { count: state.manageableIdMap.size })
    logger.debug(`Manageable map refs | [${[...state.manageableIdMap.keys()].join(", ")}]`)
}

// CP-ICM-capacity-list-refresh (MF5): shared per-item eligibility predicate — the SINGLE gate used
// by both buildManageableIdMap (entry build) and growManageableIdMap (capacity append), so they
// cannot drift. Mirrors the original inline checks. (The prior debug warn for an in-cache /
// not-in-toolIdList entry is dropped — it is benign and fires normally after management/compaction.)
function isManageableEligible(
    state: SessionState,
    config: PluginConfig,
    callID: string,
    entry: { tool: string; parameters: any },
    messages: WithParts[],
    active: ActiveRepresentationTable,
    ops: readonly MatrixOperation[],
): boolean {
    if (!bodyFormEligible(state, callID, active, ops)) return false
    // Withholding removes the live body from this request; both body tools reject the resulting
    // external-bodyless form, so the eligibility map must not advertise it.
    if (state.overflowWithheldCallIds.has(callID)) return false
    // Protected tools — honor promotedCallIds and allPromoted (C1 fix)
    if (
        !state.allPromoted &&
        config.tools.settings.protectedTools.includes(entry.tool) &&
        !state.promotedCallIds.has(callID)
    )
        return false
    // Protected file paths
    const filePaths = getFilePathsFromParameters(entry.tool, entry.parameters)
    if (isProtected(filePaths, config.protectedFilePatterns)) return false
    // PRESENCE, not recency: is this callID still a live tool part in the current array?
    // `buildToolIdList` (`messages/utils.ts`) applies NO step filter — step protection is applied
    // upstream in `syncToolCache`, where `isStepProtected` skips the part before it ever enters
    // `toolParameters`, the collection this predicate iterates. The prior comment credited the
    // filtering to this line, which would send anyone hunting a recency bug to the wrong gate.
    if (!state.toolIdList.includes(callID)) return false
    // M5 fix: skip user-message tool outputs at list construction, not just execution
    if (config.protectedUserMessages) {
        const containingMessage = messages.find((msg) =>
            (Array.isArray(msg.parts) ? msg.parts : []).some(
                (part: any) => part.type === "tool" && part.callID === callID,
            ),
        )
        if (containingMessage && containingMessage.info.role === "user") return false
    }
    return true
}

// D-11: mint the compound ref for callID and add it to the map. The fragment is the shortest
// prefix of at least six characters of the prefix-stripped CallID that is unique among its
// MESSAGE's outputs (`mintCallIdFragment`).
//
// NO OCCUPANCY PARAMETER, and its absence is the repair rather than a tidy-up. The retired form
// threaded a per-message fragment map, took six characters, re-minted at eight when six was taken,
// and then OVERWROTE the earlier binding when eight collided as well. Scoping uniqueness to what a
// caller had already admitted is what made the ref depend on admission order and on which path
// minted it — admission gave the first collider six and the second eight while message-wide
// promotion gave both eight, so one output could carry two refs. Asking the message instead makes
// every surface compute the same answer, so there is nothing left for an occupancy record to do.
function addManageableEntry(
    state: SessionState,
    callID: string,
    messages: WithParts[],
): string | null {
    const containing = findContainingMessage(callID, messages)
    if (!containing) return null
    const messageRef = state.messageRefs.byRawId.get(containing.info.id) ?? null
    if (!messageRef) return null
    const fragment = mintCallIdFragment(callID, toolCallIDsOf(containing))
    const compoundRef = `${messageRef}-${fragment}`
    state.manageableIdMap.set(compoundRef, callID)
    return compoundRef
}

/** Admit a resolved callID without changing protection authority (CP-ctx-054 §4.3). */
export function admitManageableCallID(
    state: SessionState,
    callID: string,
    messages: WithParts[],
): string | null {
    for (const [ref, mappedCallID] of state.manageableIdMap) {
        if (mappedCallID === callID) return ref
    }
    return addManageableEntry(state, callID, messages)
}

// CP-ICM-capacity-list-refresh (MF5): append-only growth of the manageable map for capacity phases.
// Cache-NEUTRAL — mutates only state.manageableIdMap (no message bytes), so it is safe every step.
// Runs in insertManagementContext (toolParameters/toolIdList are fresh there — buildToolIdList runs
// before it in hooks.ts; NOT in updateContextUsage, where they are a step stale). Existing entries
// are never rewritten (stable refs preserve in-flight tool targets + the cache prefix).
//
// UNDER D-11 THAT STABILITY HOLDS BY CONSTRUCTION, not by bookkeeping. The mint reads the
// containing MESSAGE's tool CallIDs, which do not change between the initial build and a later
// capacity append, so an output admitted in either pass mints the same fragment. The retired form
// had to reconstruct fragment occupancy from the existing map on every append precisely because it
// scoped uniqueness to what had already been admitted.
function growManageableIdMap(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    active: ActiveRepresentationTable,
): void {
    const existingCallIDs = new Set(state.manageableIdMap.values())
    let appended = 0
    state.toolParameters.forEach((entry, callID) => {
        if (existingCallIDs.has(callID)) return
        if (!isManageableEligible(state, config, callID, entry, messages, active, LIST_ADMISSION_OPS)) return
        const ref = addManageableEntry(state, callID, messages)
        if (ref) appended++
    })
    if (appended > 0) {
        logger.debug("Manageable map appended (capacity refresh)", {
            appended,
            size: state.manageableIdMap.size,
        })
    }
}

// Display candidate (decoupled from ToolParameterEntry to avoid a type import).
//
// CP-040 §4.2: `description` is the RENDERED text after `extractParameterKey`, not the raw
// parameters. Two classes now feed this — tool outputs, whose description comes from their own
// parameters, and promoted async regions, whose description comes from the CORRELATED SOURCE TASK
// (a region has no parameters of its own). Resolving it at collection keeps the renderer single
// and class-blind; carrying `parameters` would force the renderer to know which class it holds.
interface ManageableDisplayCandidate {
    ref: string
    tool: string
    description: string
    tokenCount: number | undefined
    messageIdx: number
}

export interface AsyncRegionListInput {
    /** Built from host session storage, never from the request-transform array. */
    context: AsyncRegionContext
    /** Delivery chronology from the pre-management request view. */
    deliverySteps: ReadonlyMap<string, number>
}

type RegionTokenEstimator = (body: string) => number

function regionListEligible(
    state: SessionState,
    config: PluginConfig,
    grantKey: string,
    active: ReturnType<typeof materializeRegionAt>["active"],
    deliveryStep: number,
): boolean {
    if (isStepProtected(state, config, deliveryStep)) return false
    const granted = state.allPromoted || state.promotedCallIds.has(grantKey)
    switch (active.kind) {
        case "raw":
            return !config.tools.settings.protectedTools.includes("task") || granted
        case "journal-body":
            return granted
        case "journal-prune":
        case "bodyless":
        case "absent":
            return false
    }
}

/**
 * Populate the phase-local mint-once candidate cache from storage-backed evidence. The optional
 * estimator is a verification seam: production uses the shared estimator; tests count calls to
 * prove entry/delta/revalidation never re-tokenize an already-minted region.
 */
export function deriveAsyncRegionListEntries(
    state: SessionState,
    config: PluginConfig,
    input: AsyncRegionListInput,
    estimate: RegionTokenEstimator = (body) => estimateTokensBatch([body]),
): void {
    for (const [rawMessageId, outcome] of input.context.classifications) {
        if (!isClassifiedAsyncCallback(outcome)) continue
        const messageRef = state.messageRefs.byRawId.get(rawMessageId)
        if (!messageRef) continue
        const regionRef = `${messageRef}-${outcome.value.regionTag}`
        if (state.asyncRegionListMap.has(regionRef)) continue

        const materialized = materializeRegionAt(
            input.context,
            rawMessageId,
            outcome.value.regionTag,
            regionRef,
        )
        if (materialized.resolution.kind === "absent") continue
        const deliveryStep = input.deliverySteps.get(rawMessageId) ?? 0
        if (
            !regionListEligible(
                state,
                config,
                regionGrantKey(
                    materialized.resolution.target.parentMessageId,
                    materialized.resolution.target.partId,
                    materialized.resolution.target.region,
                ),
                materialized.active,
                deliveryStep,
            )
        )
            continue
        if (materialized.active.kind !== "raw" && materialized.active.kind !== "journal-body")
            continue

        const sourceTask = state.toolParameters.get(outcome.value.sourceTaskCallId)
        state.asyncRegionListMap.set(regionRef, {
            regionKey: materialized.resolution.key,
            messageRef,
            description: sourceTask ? extractParameterKey("task", sourceTask.parameters) : "",
            tokens: estimate(materialized.active.body),
        })
    }
}

// CP-ICM-capacity-list-refresh (MF-A): the SINGLE render-eligibility gate. capacityHasNew (the
// fire decision) and the delta renderer MUST agree on what is renderable. A ref that is in the map
// + unsurfaced but whose toolParameters entry was FIFO-evicted (>1000 tool outputs) would otherwise
// keep hasNew=true while the delta renders empty → capacityEmitted never fires → the surface
// counter never resets → capacitySurfaceDueThisStep self-sustains → per-step injection (M1).
// Returns the callID iff renderable (in map, not managed, in toolIdList, AND present in
// toolParameters), else null.
/**
 * CP-ctx-047 B3: `ops` is a REQUIRED argument, never a default.
 *
 * The prior form hardcoded `classifyOperation(active, "prune")`, so a distill-only configuration
 * evaluated every form against an operation the agent does not have — and the starvation footer,
 * whose claim names the enabled operations, was answered from that prune-shaped population. A
 * default would preserve exactly that silent substitution at the next call site; requiring the
 * argument makes each caller declare which question it is asking.
 */
function bodyFormEligible(
    state: SessionState,
    callID: string,
    table: ActiveRepresentationTable,
    ops: readonly MatrixOperation[],
): boolean {
    const active = table.get(callID)
    if (!active) return false
    if (active.kind === "journal-body" && !state.allPromoted && !state.promotedCallIds.has(callID)) return false
    if (active.kind === "journal-prune" || active.kind === "journal-part-removed") return false
    return ops.some((op) => classifyOperation(active, op).kind !== "reject")
}

/**
 * The list-admission operation set. The manageable list and the capacity delta advertise refs for
 * management generally, and that contract is UNCHANGED by B3: these sites keep evaluating forms
 * against `prune` exactly as before, stated explicitly rather than buried in a hardcoded literal.
 *
 * Whether the LIST should itself become operation-qualified in a distill-only configuration is a
 * real question this constant makes visible — but it changes which refs are advertised, so it is
 * reported for decision rather than settled here. B3's finding was scoped to the footer.
 */
const LIST_ADMISSION_OPS: readonly MatrixOperation[] = ["prune"]

/** The enabled body operations as the matrix names them, for an operation-qualified population. */
function enabledMatrixOperations(enabled: EnabledBodyOperations): MatrixOperation[] {
    const ops: MatrixOperation[] = []
    if (enabled.prune) ops.push("prune")
    if (enabled.distill) ops.push("extract-distill")
    return ops
}

function renderableCallID(state: SessionState, ref: string, active: ActiveRepresentationTable): string | null {
    const callID = state.manageableIdMap.get(ref)
    if (!callID) return null
    if (state.stagedPrimaryTargets.has(callID)) return null
    if (!bodyFormEligible(state, callID, active, LIST_ADMISSION_OPS)) return null
    if (state.overflowWithheldCallIds.has(callID)) return null
    if (!state.toolIdList.includes(callID)) return null
    if (!state.toolParameters.has(callID)) return null
    return callID
}

// Message index of a ref's containing message — recency signal for display ordering (MF-B).
// -1 when unresolved.
function messageIndexOf(state: SessionState, ref: string, messages: WithParts[]): number {
    const parsed = parseCompoundRef(ref)
    if (!parsed) return -1
    const rawId = state.messageRefs.byRef.get(parsed.messageRef)
    if (rawId === undefined) return -1
    return messages.findIndex((m) => m.info.id === rawId)
}

// CP-040 §4.2 — the region sibling of `renderableCallID`, arm for arm, and the arms are what make
// it a sibling rather than a lookalike:
//
//   in `manageableIdMap`     → in `asyncRegionListMap` (a region has no callID; §11 B2 keeps that
//                              map callID-valued, so the enumeration lives beside it)
//   not `stagedPrimaryTargets` → not `stagedRegionToolFor` (the queue's own region domain)
//   not `manage.toolIds`      → no surviving region revision (the class-local managed set)
//   in `toolIdList`           → the callback message still resolves in this array
//   in `toolParameters`       → covered by map membership; regions are not in the tool cache, so
//                              there is no FIFO eviction to defend against here
//
// Overflow-withheld content is bodyless for both target classes. `renderableCallID` excludes a
// withheld sync tool output, and the region materializer excludes a withheld async callback region;
// neither may be advertised to a body tool while its body is absent. Exclusion is not erasure:
// after withholding clears, a still-eligible output or region can re-enter the phase-local list.
//
// Returns the entry iff renderable, else null — the same shape, so the two walks read alike.
function renderableRegionRef(
    state: SessionState,
    config: PluginConfig,
    ref: string,
    messages: WithParts[],
    input: AsyncRegionListInput | undefined,
): AsyncRegionListEntry | null {
    const entry = state.asyncRegionListMap.get(ref)
    if (!entry) return null
    if (stagedRegionToolFor(state, entry.regionKey)) return null
    return regionListMembership(state, config, ref, messages, input)
}

/**
 * CP-ctx-047 B3: `renderableRegionRef` minus its staging arm — every LIVE eligibility arm, with
 * the queue question left to the caller.
 *
 * The split exists because two consumers ask different questions of the same relation. The list
 * renders what an agent can act on, so a staged region is not renderable. The starvation footer
 * must count a staged region as an eligible target that IS queued — if staging suppressed
 * membership, `queued === total` could never be reached and the footer's whole claim would be
 * unreachable. One definition of region eligibility serves both; only the staging arm moves.
 */
function regionListMembership(
    state: SessionState,
    config: PluginConfig,
    ref: string,
    messages: WithParts[],
    input: AsyncRegionListInput | undefined,
): AsyncRegionListEntry | null {
    const entry = state.asyncRegionListMap.get(ref)
    if (!entry) return null
    if (!input) return null
    if (messageIndexOf(state, ref, messages) < 0) return null
    const rawMessageId = state.messageRefs.byRef.get(entry.messageRef)
    if (!rawMessageId) return null
    const outcome = input.context.classifications.get(rawMessageId)
    if (!isClassifiedAsyncCallback(outcome)) return null
    if (`${entry.messageRef}-${outcome.value.regionTag}` !== ref) return null
    const materialized = materializeRegionAt(
        input.context,
        rawMessageId,
        outcome.value.regionTag,
        ref,
    )
    if (materialized.resolution.kind === "absent") return null
    const deliveryStep = input.deliverySteps.get(rawMessageId) ?? 0
    if (
        !regionListEligible(
            state,
            config,
            regionGrantKey(
                materialized.resolution.target.parentMessageId,
                materialized.resolution.target.partId,
                materialized.resolution.target.region,
            ),
            materialized.active,
            deliveryStep,
        )
    )
        return null
    return entry
}

/**
 * Display-only fallback for an entry-frozen region when this step's storage evidence read failed.
 * It cannot mint a ref or authorize a body tool. Apply every invalidator knowable without raw
 * storage; uncertain revision survival waits for the next successful evidence read.
 */
function regionRefSurvivesEvidenceFailure(
    state: SessionState,
    ref: string,
    messages: WithParts[],
): boolean {
    const entry = state.asyncRegionListMap.get(ref)
    if (!entry) return false
    if (stagedRegionToolFor(state, entry.regionKey)) return false
    if (state.overflowWithheldRegionKeys.has(entry.regionKey)) return false
    if (messageIndexOf(state, ref, messages) < 0) return false

    const latestRevision = state.manage.regionRevisions[entry.regionKey]?.at(-1)
    if (!latestRevision) return true
    if (latestRevision.representation.kind === "prune") return false

    // A journal body remains grant-gated in every S state. The durable evidence supplies the
    // exact target needed to reconstruct the relation-local grant key without consulting raw.
    const evidence = state.manage.regionEvidence[entry.regionKey]
    if (!evidence) return false
    return (
        state.allPromoted ||
        state.promotedCallIds.has(
            regionGrantKey(
                evidence.target.parentMessageId,
                evidence.target.partId,
                evidence.target.region,
            ),
        )
    )
}

// Collect renderable candidates for the given refs, preserving the given ref order. Dispatches on
// the ref's own form — `classifyCompoundRefFragment` is the same discriminator the body tools use,
// so the list cannot disagree with them about what a ref names.
function collectDisplayCandidates(
    state: SessionState,
    refs: Iterable<string>,
    messages: WithParts[],
    config: PluginConfig,
    active: ActiveRepresentationTable,
    regionInput?: AsyncRegionListInput,
): ManageableDisplayCandidate[] {
    const out: ManageableDisplayCandidate[] = []
    for (const ref of refs) {
        const parsed = parseCompoundRef(ref)
        if (parsed && classifyCompoundRefFragment(parsed.fragment) === "region") {
            const entry = renderableRegionRef(state, config, ref, messages, regionInput)
            if (!entry) continue
            out.push({
                ref,
                tool: "task",
                description: entry.description,
                tokenCount: entry.tokens,
                messageIdx: messageIndexOf(state, ref, messages),
            })
            continue
        }
        const callID = renderableCallID(state, ref, active)
        if (!callID) continue
        const entry = state.toolParameters.get(callID)!
        const form = active.get(callID)!
        out.push({
            ref,
            tool: entry.tool,
            description: extractParameterKey(entry.tool, entry.parameters),
            tokenCount: "canonicalPart" in form ? countToolTokens(form.canonicalPart) : undefined,
            messageIdx: messageIndexOf(state, ref, messages),
        })
    }
    return out
}

function isRenderableRef(
    state: SessionState,
    config: PluginConfig,
    ref: string,
    messages: WithParts[],
    active: ActiveRepresentationTable,
    regionInput?: AsyncRegionListInput,
    regionEvidenceReadFailed = false,
): boolean {
    const parsed = parseCompoundRef(ref)
    return parsed && classifyCompoundRefFragment(parsed.fragment) === "region"
        ? regionInput
            ? renderableRegionRef(state, config, ref, messages, regionInput) !== null
            : regionEvidenceReadFailed
              ? regionRefSurvivesEvidenceFailure(state, ref, messages)
              : false
        : renderableCallID(state, ref, active) !== null
}

// CP-ctx-047 §3.6 — no `messages` parameter. The position now comes from the coordinate captured
// for this transform, so this renderer no longer supplies the array its percentile is measured
// against, and cannot supply the wrong one.
function renderManageableLine(
    c: ManageableDisplayCandidate,
    state: SessionState,
    config: PluginConfig,
): string {
    const description = c.description ? `${c.tool}, ${c.description}` : c.tool
    const tokenSuffix = c.tokenCount !== undefined ? ` (~${c.tokenCount} tokens)` : ""
    const hint = getItemHint(c.tool, c.tokenCount)
    const hintSuffix = hint ? ` [${hint}]` : ""
    // F3a (CP-ICM-cache-aware-operations): continuous context-depth cost signal, appended.
    // OMITS when no current coordinate exists — the list is rendered by the same transform that
    // captures one, so absence here means a real fault, not a routine gap worth a suffix on
    // every line.
    const posSuffix = formatPositionHint(c.ref, state, config)
    return `${c.ref}: ${description}${tokenSuffix}${hintSuffix}${posSuffix}`
}

// CP-ICM-capacity-list-refresh (D7 + MF-B): display-only cap. The eligibility MAP is never capped —
// only the rendered lines. Selection is structural: PRIMARY = message recency (later message =
// newer). Post-entry items (appended by growManageableIdMap) live in strictly later messages than
// the entry-frozen set, so recency-DESC GUARANTEES newly-arrived content wins cap slots before
// older entry-overflow — the content this CP exists to surface is never starved. Token size DESC is
// the secondary tiebreaker. cap <= 0 (or candidates <= cap) ⇒ uncapped, original order preserved.
function applyDisplayCap(
    candidates: ManageableDisplayCandidate[],
    cap: number,
): { shown: ManageableDisplayCandidate[]; hidden: number } {
    if (cap <= 0 || candidates.length <= cap) return { shown: candidates, hidden: 0 }
    const ordered = [...candidates].sort((a, b) => {
        if (a.messageIdx !== b.messageIdx) return b.messageIdx - a.messageIdx
        return (b.tokenCount ?? 0) - (a.tokenCount ?? 0)
    })
    return { shown: ordered.slice(0, cap), hidden: candidates.length - cap }
}

// CP-ICM-capacity-list-refresh: content-bearing delta — items that cooled into eligibility AFTER
// phase entry. Applies the display cap, records DISPLAYED refs as surfaced (MF2: the capped-out
// overflow stays unsurfaced → surfaces in a later window), position hints per line.
function buildCapacityDeltaNotice(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    unsurfacedRefs: string[],
    active: ActiveRepresentationTable,
    regionInput?: AsyncRegionListInput,
): string | null {
    const candidates = collectDisplayCandidates(
        state,
        unsurfacedRefs,
        messages,
        config,
        active,
        regionInput,
    )
    if (candidates.length === 0) return null
    const cap = config.contextAwareness.manageableListCap ?? 40
    const { shown, hidden } = applyDisplayCap(candidates, cap)
    const lines = shown.map((c) => renderManageableLine(c, state, config))
    for (const c of shown) state.manageableListSurfacedRefs.add(c.ref)
    const n = shown.length
    const verb = n === 1 ? "output has" : "outputs have"
    let body =
        `${n} ${verb} become manageable since this phase began:\n` +
        `${lines.join("\n")}\n` +
        `Eligible for extract-distill / prune now.`
    if (hidden > 0) {
        body += ` +${hidden} more eligible — eligibility map remains complete.`
    }
    // B4b: the capacity delta carries NEW actionable refs → render under <manageable-items>
    // growth framing (self-labelling list content, consistent with the B6 base) — NOT a directive.
    return `<manageable-outputs>\n${body}\n</manageable-outputs>`
}

// CP-ICM-capacity-list-refresh (MF8): content-less re-arm — nothing new to surface, still above the
// capacity threshold. Split from the content-bearing delta: it does NOT claim new items ("the items
// above"); neutral, non-nag, returns the decision to the agent. Bounded by config.maxRearms.
/**
 * CP-ctx-047 §3.5 - the eligible output/region population, from the REAL admission,
 * representation, host-evidence and policy gates, BEFORE display capping or staging suppression.
 *
 * Two sources make membership UNDECIDABLE rather than empty, and both are checked before any
 * count is trusted, because a partially-known population supports neither population claim:
 *
 *   - §5.1's eviction finding, reached from the other side. `toolParameters` is FIFO-evicted
 *     while the address map is NOT cleared with it, and the evicted entry is where the TOOL NAME
 *     lives. Without the name the protected-name relation cannot be evaluated at all, so that
 *     occurrence's eligibility is undecidable - the same shape as `body-protected`'s
 *     `membershipUnknown`, and the second consumer §3.5's unknown branch was written for.
 *   - A failed region-evidence read, which leaves region membership undetermined for the same
 *     reason: absence of evidence is not evidence of absence.
 *
 * Regions are counted conservatively. If a region's staged disposition is not recorded under its
 * ref it reads as unqueued, which SUPPRESSES the all-queued claim rather than asserting it -
 * §3.5's safe direction, since "some eligible targets are not queued" needs no footer at all.
 */
function eligibleBodyPopulation(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    active: ActiveRepresentationTable,
    regionEvidenceReadFailed: boolean,
    enabled: EnabledBodyOperations,
    regionInput: AsyncRegionListInput | undefined,
): EligiblePopulation {
    // B3: the population must answer the question the FOOTER asks. Its claims name the enabled
    // operations, so membership is qualified by those same operations rather than by `prune`.
    const ops = enabledMatrixOperations(enabled)
    for (const callID of state.manageableIdMap.values()) {
        if (state.toolParameters.has(callID)) continue
        // B3: the eviction check is CONDITIONAL, not unconditional. Losing the cache entry loses
        // the tool NAME, so only the protected-name and protected-path relations become
        // unevaluable. An occurrence already excluded by a name-independent gate is decidably a
        // non-member without the name and cannot change any count, so it must not make the whole
        // population unknown. These arms mirror the name-independent gates of
        // `isManageableEligible`; if one is added there and not here, this walk reports `unknown`
        // more often than needed, which SUPPRESSES a claim rather than asserting a false one.
        if (!bodyFormEligible(state, callID, active, ops)) continue
        if (state.overflowWithheldCallIds.has(callID)) continue
        if (!state.toolIdList.includes(callID)) continue
        return { kind: "unknown", cause: "an admitted output was evicted from the tool cache" }
    }
    if (regionEvidenceReadFailed) {
        return { kind: "unknown", cause: "region eligibility evidence could not be read" }
    }
    // B3: region membership is not knowable without this step's classification input, and
    // `asyncRegionListMap` is a MINT-ONCE cache, not a live set. Entries present with no input is
    // the same undetermined state as a failed evidence read, so it takes the same answer.
    if (state.asyncRegionListMap.size > 0 && !regionInput) {
        return { kind: "unknown", cause: "region eligibility evidence could not be read" }
    }
    let total = 0
    let queued = 0
    for (const [callID, entry] of state.toolParameters) {
        if (!isManageableEligible(state, config, callID, entry, messages, active, ops)) continue
        total++
        if (state.stagedPrimaryTargets.has(callID)) queued++
    }
    // B3: every live region arm, then the queue's OWN region domain. The prior walk counted every
    // minted ref unconditionally — so a region since pruned, withheld or removed still counted as
    // eligible — and asked `stagedPrimaryTargets.has(ref)`, testing a region DISPLAY ref against a
    // CALLID-only set, so a genuinely queued region always counted as unqueued. Both errors push
    // toward "some eligible, not all queued", which renders no footer at all.
    for (const [ref, entry] of state.asyncRegionListMap) {
        if (!regionListMembership(state, config, ref, messages, regionInput)) continue
        total++
        if (stagedRegionToolFor(state, entry.regionKey)) queued++
    }
    return { kind: "known", total, queued }
}

function buildQueueStatusLine(state: SessionState): string {
    const totals = stagedTotals(state)
    return `Queued: ${totals.opCount} operations (~${formatTokenCount(totals.plannedTotal)} planned) — execute-management applies; icm-cmd queue-clear [tool] revises.`
}

function buildCapacityRearmNotice(state: SessionState, config: PluginConfig): string {
    if (state.stagedOps.length > 0) {
        const totals = stagedTotals(state)
        const extendHint = config.contextAwareness.promotion.enabled
            ? "`icm-cmd promote <ref>` for protected outputs, compress for message ranges"
            : "compress for message ranges"
        return `Context remains above the capacity threshold. Your queue holds ${totals.opCount} operations (~${formatTokenCount(totals.plannedTotal)} planned) — would executing recover enough capacity for the work to proceed? Execute to realize them; extend the plan if recoverable capacity sits beyond it (${extendHint}); or \`icm-cmd queue-clear\` releases it if you've reconsidered.`
    }
    // B4b: the re-arm is informational re-surfacing of the standing management opportunity — a
    // plain list-adjacent annotation, NOT an imperative. It must NOT carry <system-reminder> /
    // `ICM ·` directive framing (that would over-weight it toward management, contra anti-eagerness).
    const bodyHint = config.contextAwareness.promotion.enabled
        ? "extract-distill / prune; `icm-cmd promote <ref>` reaches protected outputs"
        : "extract-distill / prune"
    return `Context remains above the capacity threshold. Recoverable capacity may sit in the manageable outputs (${bodyHint}) or in message ranges (compress) — weigh where it sits, and whether an operation would recover enough for the work to proceed; or continue, if the current context serves the work ahead.`
}

const buildManageableItemsList = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    configuredMode: ManagementMode,
    active: ActiveRepresentationTable,
    regionInput?: AsyncRegionListInput,
    regionEvidenceReadFailed = false,
): string => {
    // B6: capture the entry-frozen base ONCE per phase, then re-render it byte-stably every
    // management step. The rendered lines (with the as-of-entry position hint baked in) are
    // snapshotted into entryListLines so the base is byte-identical across non-management steps.
    // managementListInitialized marks capture-complete and is the capacity-list-refresh
    // prerequisite.
    if (!state.managementListInitialized) {
        // CP-ctx-047 §7 item 9: the address map is NOT built here any more. It is built at a
        // phase-active site in insertManagementContext — this renderer's only caller — which runs
        // before this point, so the map is already populated and frozen. Promotions (icm-cmd
        // promote) and, in capacity phases, append-only growth (growManageableIdMap) modify the
        // MAP afterward; the entry-frozen BASE (entryListLines) is unaffected — growth surfaces
        // via the landed delta path.
        const refs = [...state.manageableIdMap.keys(), ...state.asyncRegionListMap.keys()]
        const candidates = collectDisplayCandidates(state, refs, messages, config, active, regionInput)

        // CP-ICM-capacity-list-refresh (D7 + MF-C): the display cap is CAPACITY-SCOPED and pairs
        // with Path-B surfacing (which paginates the capped-out overflow into view as the agent
        // manages the top-N away). It applies ONLY when capacityListRefresh is on. optimize/reset
        // phases stay UNCAPPED, so their entry list is byte-identical to the freeze.
        const capScoped =
            (state.phaseReason === "capacity-threshold" || state.phaseReason === "overflow") &&
            config.contextAwareness.capacityListRefresh !== false
        const cap = capScoped ? (config.contextAwareness.manageableListCap ?? 40) : 0
        const { shown, hidden } = applyDisplayCap(candidates, cap)

        // Snapshot the rendered base — per ref, with the position hint frozen at entry (the line
        // is captured verbatim, so formatPositionHint's per-step drift cannot churn it). In a
        // capacity phase the entry set is the capped `shown` subset; capped-out overflow is
        // surfaced by the landed delta/pagination path, not the durable base.
        state.entryListLines = shown.map((c) => ({
            ref: c.ref,
            line: renderManageableLine(c, state, config),
        }))
        state.entryListOverflow =
            hidden > 0
                ? `+${hidden} more eligible — eligibility map remains complete (target any by ref; compress handles ranges).`
                : ""

        // MF2: seed surfaced-refs with the DISPLAYED refs (capacity only) so the delta surfaces
        // only genuinely-new (or capped-out) items, never re-lists the entry set.
        if (capScoped) {
            for (const c of shown) state.manageableListSurfacedRefs.add(c.ref)
        }
        state.managementListInitialized = true
    }

    // B6: re-render the entry-frozen base, emitting only still-renderable refs (a managed/removed/
    // FIFO-evicted item drops off — that drop rides the management op's own cache invalidation).
    // Surviving lines are byte-identical to entry → cache-safe across non-management steps. On a
    // transient storage-read failure, only this already-proven base may use the local-invalidator
    // fallback; fresh admission, capacity deltas, and body tools still require positive evidence.
    const survivingLines: string[] = []
    for (const { ref, line } of state.entryListLines) {
        if (
            isRenderableRef(
                state,
                config,
                ref,
                messages,
                active,
                regionInput,
                regionEvidenceReadFailed,
            )
        )
            survivingLines.push(line)
    }

    if (survivingLines.length === 0) {
        // CP-ctx-047 §3.5/C - the starvation feedback has MOVED to the management carrier, where
        // its claims are derived from the eligible POPULATION rather than inferred from this
        // render being empty. Both old inferences were unsound in the same direction: an empty
        // DISPLAY conflates a genuinely empty population with one that was capped, filtered or
        // staged out of view, and "a queue exists" was never evidence that the queue COVERS every
        // eligible target. The counts the old text carried are not lost - the queue-status line
        // reports them from the carrier (§3.7), which is why that move had to land first.
        //
        // THE WRAPPER STAYS (user ruling). Moving the footer out is not the same as removing the
        // element around it: the wrapper's PRESENCE is the B6 durable base, which §7 item 8
        // retires in step 6, not here. Dropping it only on starvation steps would not remove that
        // property but make it FLICKER - present on ordinary steps, absent on starvation ones -
        // which is worse than either endpoint and breaks a property step 6 owns before step 6
        // arrives. So an empty body is emitted through the ordinary wrapper.
        if (state.contextAwareness.managementPhaseActive) {
            return wrapManageableItems(
                "",
                true,
                state.phaseReason,
                state.resolvedMode ?? configuredMode,
            )
        }
        return ""
    }

    let body = survivingLines.join("\n")
    if (state.entryListOverflow) {
        body += `\n${state.entryListOverflow}`
    }
    // CP-ctx-047 §3.7/E - the queue-status line has MOVED to the management carrier (§3.3's
    // fixed order: phase indicator, figure, topology, queue line, footer). Its rendered string is
    // unchanged; only its carrier moves.
    //
    // §9 row 11 is why this lands before step 6 rather than during it: the line sat between spans
    // that step 6 deletes, so removing the list would have taken the queue line with it by
    // accident. Re-homing first makes that impossible rather than merely watched-for.
    //
    // One behaviour follows from the move rather than being chosen: the line was gated on a
    // NON-EMPTY list body, so a phase whose every target was queued showed no queue line at all.
    // In the carrier it is gated on the queue itself, which is the condition it actually reports.

    return wrapManageableItems(
        body,
        state.contextAwareness.managementPhaseActive,
        state.phaseReason,
        state.resolvedMode ?? configuredMode,
    )
}

/**
 * E.12 reset-availability firing condition (§13.5.2), side-effect-free. Extracted
 * (CP-ICM-cache-injection-gating) so the status-injection event predicate and the E.12
 * injection block share ONE definition — the predicate must keep the status line on the step
 * E.12 fires, and duplicating this multi-branch condition would risk drift. Mirrors the prior
 * inline logic exactly: reset.enabled/!resetNoticeShown/!resetActive gate, "auto" resolution,
 * optimize vs cyclic branch.
 */
function isResetNoticeDue(
    state: SessionState,
    config: PluginConfig,
    configuredMode: ManagementMode,
    capabilities: ManagementCapabilities,
): boolean {
    // CP-036 §3.4 — E.12 is PRESENTATION ONLY. Eligibility is the one shared predicate; this
    // function adds the latch and the cadence and decides nothing else. Splitting it this way
    // is what makes notice/handler drift structurally impossible (DD-1).
    //
    // Two consequences of routing through the predicate, both intended:
    //   - mode-CYCLIC now requires capacity evidence too. The old cyclic branch checked only
    //     the cycle count, so a cyclic session could advertise reset before any qualifying
    //     management had applied. Evidence is a mode-independent prerequisite (§4.1).
    //   - the notice inherits `activated`, `!cooldownPending`, empty-queue and usable-path.
    //     ICM must not advertise a reset the handler would reject — with a staged queue the
    //     handler now refuses (DD-5), so advertising it would invite exactly the failure the
    //     rejection exists to prevent.
    if (!evaluateResetEligibility(state, config, capabilities).eligible) return false

    // Presentation latch: one-shot per epoch. Carries no authority (DD-2) — it can only
    // SUPPRESS a notice, never permit an entry.
    if (state.resetNoticeShown) return false

    // --- modePresentationEventDue: cadence only, never authority (DD-13) ---
    // Defense-in-depth: resolve "auto" inline (same pattern as updateContextUsage). If
    // state.resolvedMode is unresolved, "auto" → optimize/cyclic by model context limit.
    let effectiveMode = state.resolvedMode ?? configuredMode
    if (effectiveMode === "auto") {
        effectiveMode =
            (state.modelContextLimit ?? 0) >= config.contextAwareness.modeAutoThreshold
                ? "optimize"
                : "cyclic"
    }
    if (effectiveMode === "optimize") {
        // mode-optimize: at a management-triggering event (capacity phase or the first step of
        // an assessment checkpoint). Because evidence now records at APPLY time (§4.2), a
        // pinned capacity phase can present E.12 on the next transform after its queue
        // applies — it no longer has to wait for a phase exit that may never come (R-4).
        return (
            state.contextAwareness.managementPhaseActive ||
            (state.assessmentCheckpointActive && state.assessmentStepCounter === 1)
        )
    }
    // mode-cyclic: when cycle count reaches threshold, at management phase.
    return (
        state.contextAwareness.managementCycleCount >=
            config.contextAwareness.reset.cyclicTriggerCount &&
        state.contextAwareness.managementPhaseActive
    )
}

// CP-ICM-injection-redesign (B2): byte-stable phase indicator — the single owner of phase
// state (the status line's phaseSuffix was removed — M2). Carries NO volatile value (no %, no
// token/step counts), so its bytes change only at true phase transitions. Pure render of
// existing state — adds NO lifecycle wiring (it only reads fields the phase state machine
// already mutates). Rendered as U1's first block (innermost, byte-stable — §3.4). cycle =
// managementCycleCount + 1 (the counter increments at phase exit, so +1 is the current
// 1-indexed cycle — L1). Management takes precedence over an assessment sub-state: capacity /
// init-management entry clears the checkpoint, so they are mutually exclusive in practice.
const buildPhaseIndicator = (state: SessionState, config: PluginConfig): string => {
    if (!config.contextAwareness.enabled) return ""
    if (state.contextAwareness.managementPhaseActive) {
        const cycleN = state.contextAwareness.managementCycleCount + 1
        const overflowLabel = state.phaseReason === "overflow" ? " · overflow" : ""
        return `MANAGEMENT PHASE · cycle ${cycleN}${overflowLabel}`
    }
    if (state.assessmentCheckpointActive) {
        return `WORK PHASE · ASSESSMENT OPEN`
    }
    return `WORK PHASE`
}

const unwindUnavailableDisposition = (
    state: SessionState,
    logger: Logger,
    reason: "inactive" | "unenrolled" | "all-disabled",
): void => {
    if (state.cooldownPending) {
        const exitTier = state.lastExitTier
        stayOpenManagementPhase(state)
        logger.debug("Provisional phase exit unwound before injection return", {
            reason,
            exitTier,
            retryPreserved: state.turnHasUnresolvedManagementRetry,
        })
        return
    }

    if (
        state.turnBoundaryExit ||
        state.turnBoundaryGeneration !== null ||
        state.turnBoundaryVoluntary
    ) {
        clearTurnBoundary(state)
        logger.debug("Unadmitted terminal boundary cleared before injection return", { reason })
    }
}

/** Resolve every provisional exit against the freshest post-overflow lifecycle state. */
const resolvePostOverflowDisposition = (
    state: SessionState,
    thresholds: EnrolledContextAwarenessPolicy["thresholds"],
    logger: Logger,
): void => {
    if (!state.cooldownPending) return

    const exitTier = state.lastExitTier
    const terminalGrade = exitTier === 2 ? (state.turnBoundaryVoluntary ? "V" : "I") : null
    const thresholdPct = getThresholdPct(state)
    const pathABinds = thresholds.managementPhase > 0 && thresholdPct >= thresholds.managementPhase

    if (pathABinds) {
        stayOpenManagementPhase(state)
        if (exitTier === 2) {
            // The terminal turn ended even though capacity authority keeps the phase open.
            state.turnHasUnresolvedManagementRetry = false
        }
        logger.debug("Post-overflow disposition kept management phase open — PATH A", {
            exitTier,
            terminalGrade,
            thresholdPct,
            managementPhaseThreshold: thresholds.managementPhase,
        })
        return
    }

    const applied = state.phaseHadManagementTool
    const queued = state.stagedOps.length > 0
    const retry = state.turnHasUnresolvedManagementRetry

    if (exitTier === 2) {
        let stayOpenReason: string | null = null
        if (!applied && !queued && retry) {
            stayOpenReason = "retry"
        } else if (terminalGrade === "I" && queued) {
            stayOpenReason = "indeterminate-with-queue"
        } else if (state.resetActive && applied && queued) {
            stayOpenReason = "applied-reset-with-new-tail"
        }

        if (stayOpenReason) {
            stayOpenManagementPhase(state)
        } else {
            // The candidate remains live for the cooldown executor; only its grade carrier clears.
            clearTurnBoundary(state)
        }
        // Every admitted terminal disposition consumes retry evidence from the ended turn.
        state.turnHasUnresolvedManagementRetry = false
        logger.debug("Tier-2 post-overflow disposition resolved", {
            terminalGrade,
            applied,
            queued,
            retry,
            outcome: stayOpenReason ? "stay-open" : "close",
            reason: stayOpenReason,
            resetActive: state.resetActive,
        })
        return
    }

    // Tier 3 has no terminal grade. An already-applied reset with a newer tail HOLDs;
    // unapplied reset cancellation and applied-empty site-(b) continue to cooldown routing.
    if (state.resetActive && exitTier === 3 && applied && queued) {
        stayOpenManagementPhase(state)
        logger.debug("Tier-3 reset exit held for newer staged tail", {
            applied,
            queued,
            retry,
        })
        return
    }

    clearTurnBoundary(state)
}

export const insertManagementContext = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    regionInput?: AsyncRegionListInput,
    regionEvidenceReadFailed = false,
    requestActiveTable?: ActiveRepresentationTable,
    /**
     * CP-ctx-047 §3.3 — the rendered `<context-topology>` block, ALREADY BUILT by the caller.
     *
     * It arrives pre-rendered rather than being computed here because §2.1 fixes the observation
     * at the post-management, post-overflow, pre-injection point, and the inputs that define that
     * point (`activeBlocks`, the callback verdicts, the raw pre-management array) live in the
     * transform. Threading four more parameters in so this function could re-derive what the
     * caller already holds would move the pipeline-point knowledge to the wrong module.
     */
    topologyBlock?: string,
): void => {
    // === ACTIVATION GATE ===
    // If ICM has not activated, no operational injection of any kind
    if (!state.contextAwareness.activated) {
        unwindUnavailableDisposition(state, logger, "inactive")
        return
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    const active = requestActiveTable ?? buildManagementActiveView(state, messages, state.toolParameters.keys())
    if (!enrolledPolicy) {
        unwindUnavailableDisposition(state, logger, "unenrolled")
        return
    }

    // CP-036 change 20 — the stage+execute capability view resolves ONCE, in the shared
    // resolver, so the notice, the handler and the conditional prompt cannot drift (§3.1).
    // Host permissions ("most restrictive wins" — a per-agent deny in opencode.json is
    // respected) now live there; this site consumes the result.
    //
    // The three booleans keep their names because downstream gating reads them; only their
    // SOURCE changes. `capabilities` additionally carries the `execute` term, which this site
    // never needed but the reset predicate does.
    const capabilities = resolveManagementCapabilities(state, config)
    const pruneEnabled = capabilities.prune
    const distillEnabled = capabilities.distill
    const compressEnabled = capabilities.compress
    const anyToolEnabled = capabilities.anyStageTool

    if (!anyToolEnabled && !config.contextAwareness.enabled) {
        unwindUnavailableDisposition(state, logger, "all-disabled")
        return
    }

    // === CP-ctx-047 §7 item 9: ADDRESS-MAP CONSTRUCTION, RE-HOMED ===
    // The map is built HERE, at a phase-active site, rather than inside the manageable-items
    // renderer. Two facts, not one.
    //
    // (1) The renderer is going away (§7 item 8), and the map must outlive it.
    // (2) It repairs a present defect. `buildManageableIdMap` had exactly one production call
    //     site, nested in `buildManageableItemsList`, which runs only under
    //     `pruneOrDistillEnabled` — while `compress.ts:247` resolves a compound-ref `preserve`
    //     through this same map and throws when the lookup misses. In a COMPRESS-ONLY
    //     configuration nothing ever built the map, so an ordinary compound-ref `preserve`
    //     could not resolve. A map's lifetime must not depend on a renderer whose capability
    //     gate is NARROWER than the map's own consumers.
    //
    // `anyToolEnabled` is therefore the correct gate: it is the union the capability resolver
    // already computes (`reset-eligibility.ts:86`), so it covers every staging tool that can
    // consume the map — compress included — and cannot drift from the resolver.
    //
    // Ordering matters and is guaranteed by placement: this runs before the capacity growth
    // block below, so `growManageableIdMap` always appends to a built map, never creates one.
    if (state.contextAwareness.managementPhaseActive && anyToolEnabled) {
        if (!state.manageableIdMapFrozen) {
            buildManageableIdMap(state, config, logger, messages, active)
            state.manageableIdMapFrozen = true
        }
    }

    // === THRESHOLD-AWARE GATING ===
    // Modes set default thresholds; user overrides always respected.
    // Injection occurs when ANY user-configured threshold is met.
    // "Dormant" behavior emerges from thresholds being unmet, not hard gates.
    const thresholdPct = getThresholdPct(state)
    const thresholds = enrolledPolicy.thresholds

    // CP-042: finalize the provisional exit only after overflow queue application and
    // withholding have updated the canonical threshold field, and before any injection gate.
    resolvePostOverflowDisposition(state, thresholds, logger)

    const shouldInjectCritical = thresholds.critical > 0 && state.contextAwareness.criticalActive
    const shouldInjectManagementPhase =
        thresholds.managementPhase > 0 && state.contextAwareness.managementPhaseActive
    const shouldInjectAdvisory = thresholds.advisory > 0 && thresholdPct >= thresholds.advisory

    // If no configured thresholds are met, check for management phase or pending cooldown.
    // H5 fix: work phase still injects context status (§3.7) — no early return.
    // Management-related injection gates handle their own state checks below.
    if (!shouldInjectCritical && !shouldInjectManagementPhase && !shouldInjectAdvisory) {
        // managementPhaseActive = true → continue injection below normal thresholds
        // cooldownPending = true → allow cooldown message to fire (one-shot)
        // assessmentCheckpointActive = true → inject assessment checkpoint notice
        // assessmentCompletePending = true → inject assessment complete notice
        // None of above = work phase — context status only (fall through)
    }

    // === Capacity SURFACING decision (CP-ICM-capacity-list-refresh) ===
    // capacityActive: a capacity-threshold phase that is active and NOT exiting (MF7 — never on the
    // cooldown step). Default-on (undefined ⇒ enabled). Since CP-ctx-047 §7 item 10 this gates the
    // capacity DELTA SURFACE and its counters ONLY — map growth moved out from under it, below.
    // SURFACING additionally requires being above threshold (below it, the phase is exiting —
    // nothing to surface for).
    const capacityRefreshEnabled = config.contextAwareness.capacityListRefresh !== false
    const capacityActive =
        capacityRefreshEnabled &&
        (state.phaseReason === "capacity-threshold" || state.phaseReason === "overflow") &&
        state.contextAwareness.managementPhaseActive &&
        !state.cooldownPending
    const capAboveThreshold =
        thresholds.managementPhase > 0 && thresholdPct >= thresholds.managementPhase
    // CP-ctx-047 §7 item 10 - GROWTH IS PHASE-WIDE. This is deliberately the same condition as
    // the build site above, plus map readiness, so build and growth cannot diverge about which
    // phases own a map. All three conjuncts changed, each for its own reason:
    //
    //   phase       capacityActive -> managementPhaseActive. Growth now reaches EVERY management
    //               phase, optimize and reset included. This is an INTENTIONAL ADMISSION CHANGE:
    //               more outputs enter the map in those phases than did before. Growth is
    //               cache-neutral (it mutates only the map, never message bytes), so no phase
    //               needs excluding. It also drops `capacityRefreshEnabled`, which governs the
    //               capacity delta surface: a capacity-named key must not decide whether an
    //               optimize phase can address its own outputs.
    //   readiness   managementListInitialized -> manageableIdMapFrozen. The list renderer no
    //               longer owns map lifetime (item 9); the flag the build site sets does.
    //               `managementListInitialized` is written ONLY inside the list builder, which
    //               never runs in compress-only, so it could not serve this gate at all.
    //   capability  (pruneEnabled || distillEnabled) -> anyToolEnabled, the same resolver union
    //               the build site uses, so every map consumer is covered - compress included.
    if (
        state.contextAwareness.managementPhaseActive &&
        state.manageableIdMapFrozen &&
        anyToolEnabled
    ) {
        growManageableIdMap(state, config, logger, messages, active)
    }
    // One derivation feeds entry, capacity delta, and frozen revalidation. Candidate entries are
    // minted only from storage-backed evidence and only on their first eligible encounter.
    //
    // CP-ctx-047 §7 item 10 - DISPOSITION for this parallel gate: BOTH conjuncts stay as they are,
    // and the capability one is deliberately NARROWER than the growth gate's just above.
    //   phase       already `managementPhaseActive`; it never carried the capacity restriction the
    //               growth gate did, so there was nothing here to widen.
    //   capability  stays `(pruneEnabled || distillEnabled)` because `asyncRegionListMap` is a
    //               BODY-TOOL structure. It has no compress consumer at all: compress reads region
    //               GRANTS (`promotedCallIds` via `regionGrantKey`, :393/:488) to decide whether a
    //               Task-held message may be folded, and it REJECTS a region-form `preserve` ref
    //               outright (:239-245, "compress preserves whole messages"). Widening this to
    //               `anyToolEnabled` would mint region entries a compress-only session can never
    //               address.
    if (
        regionInput &&
        state.contextAwareness.managementPhaseActive &&
        (pruneEnabled || distillEnabled)
    ) {
        deriveAsyncRegionListEntries(state, config, regionInput)
    }
    // Unsurfaced = in the map, eligible, not yet DISPLAYED (MF2 — includes capped-out overflow).
    // MF-A: filter through the SAME renderableCallID gate the delta renderer uses (incl. the
    // toolParameters-presence check) so capacityHasNew cannot drift from what actually renders — a
    // FIFO-evicted entry no longer produces a phantom hasNew (which would self-sustain injection).
    const capacityUnsurfaced: string[] = []
    if (capacityActive && state.managementListInitialized) {
        for (const ref of state.manageableIdMap.keys()) {
            if (state.manageableListSurfacedRefs.has(ref)) continue
            if (!renderableCallID(state, ref, active)) continue
            capacityUnsurfaced.push(ref)
        }
        // CP-ctx-054 L3 — async regions are walked second through their class-specific renderer.
        // Entries may already have been admitted for the management-entry snapshot, grown during
        // a capacity/overflow phase, or admitted after promotion/reset. The separate survivor walk
        // preserves region-specific form and eligibility checks instead of conflating ref classes.
        for (const ref of state.asyncRegionListMap.keys()) {
            if (state.manageableListSurfacedRefs.has(ref)) continue
            if (!renderableRegionRef(state, config, ref, messages, regionInput)) continue
            capacityUnsurfaced.push(ref)
        }
    }
    const capacityHasNew = capacityUnsurfaced.length > 0
    // MF1 floor: Path B never fires faster than content cools into eligibility.
    const surfaceInterval = Math.max(
        config.contextAwareness.stepProtection ?? 0,
        config.contextAwareness.sunsetSteps ?? 0,
    )
    const maxRearms = config.contextAwareness.maxRearms ?? 2
    const capacitySurfaceDueThisStep =
        capacityActive &&
        capAboveThreshold &&
        state.managementListInitialized &&
        state.capacitySurfaceCounter >= surfaceInterval &&
        (capacityHasNew || state.stagedOps.length > 0 || state.capacityRearmCount < maxRearms)

    // === CP-ICM-cache-injection-gating: event-gated status injection ===
    // The bare ambient [context: N%] status line is the only per-step injection surface; on
    // ordinary in-loop steps it poisons OpenCode's tail cache-breakpoints (no durable boundary
    // forms → zero-read regime → full-context rewrites; S85). Gate it to meaningful events so
    // silent steps inject NOTHING (cache-clean), while every notice is preserved.
    //
    // CRITICAL (must-have #1, audit H1): the advisory/management-phase/critical notices are
    // emitted BY buildContextStatus, which is BRANCH-PRIORITIZED (first matching tier returns)
    // and sets the *Shown latches as a side-effect. `thresholdStatusDue` mirrors that first-match
    // branch order — NOT a flat disjunction. A flat OR mis-fires on a direct-to-critical jump
    // while managementPhaseActive=true: the critical branch never sets managementPhaseShown (it
    // only does so when !managementPhaseActive, ~inject.ts:90), so a `!managementPhaseShown`
    // disjunct would stay true every step at >=critical and reintroduce per-step injection (the
    // exact regression H1). Branch-priority yields `!criticalShown` at >=critical → silent once
    // the critical notice has fired; the management-phase notice still fires later when
    // utilization settles into [managementPhase, critical) (managementPhaseShown never consumed).
    // (Below critical this is equivalent to the prior disjunction in all reachable states, since
    // buildContextStatus sets advisoryShown whenever the mgmt/critical notice fires, so
    // managementPhaseShown=true ⟹ advisoryShown=true — the only divergent case is unreachable.)
    // buildContextStatus is called ONLY when injecting — never call-and-discard (which would
    // consume a one-shot latch without emitting its notice).
    const ca = state.contextAwareness
    const thresholdStatusDue =
        thresholds.critical > 0 && thresholdPct >= thresholds.critical
            ? !ca.criticalShown
            : thresholds.managementPhase > 0 && thresholdPct >= thresholds.managementPhase
              ? !ca.managementPhaseShown
              : thresholds.advisory > 0 && thresholdPct >= thresholds.advisory
                ? !ca.advisoryShown
                : false

    const statusInjectThisStep =
        config.contextAwareness.statusInjection === "every-step" ||
        state.isNewTurnThisStep || // turn start (cache-free position)
        state.managementPhaseEntryThisStep || // management phase entry (list + entry directive accompany)
        state.cooldownPending || // phase exit / cooldown (E.4 / E.4b / E.7)
        (state.assessmentCheckpointActive && state.assessmentStepCounter === 1) || // E.1
        state.assessmentCompletePending || // E.3
        state.lastStepHadManagementTool || // management-tool event (may be staging-only)
        state.managementStatusDueThisStep || // CLI management event: promote / reset (audit M1/M2)
        state.overflowEventThisStep || // overflow withholding event (entry or nested active phase)
        thresholdStatusDue || // threshold notices (branch-prioritized; mirrors buildContextStatus first-match)
        capacitySurfaceDueThisStep || // CP-ICM-capacity-list-refresh: rate-limited delta / re-arm (Path B)
        isResetNoticeDue(state, config, enrolledPolicy.configuredMode, capabilities) // E.12 reset-availability notice

    const contentParts: string[] = []
    // CP-ICM-injection-redesign (B1, increment 1): the manageable-items list rides U1
    // (byte-stable bucket), separate from the volatile U2 bucket (contentParts). The
    // once-at-entry emission logic is preserved here; durable re-render (B6) is a later
    // increment.
    let u1ListContent: string | null = null

    // Context status leads (when this step qualifies). Build it ONLY inside the gate so the
    // *Shown latch side-effects never fire on a suppressed step.
    //
    // CP-ctx-047 §3.4 - during a management phase the figure RIDES THE CARRIER (U1) rather than
    // U2, and this stays the ONE place it is built. The result is STASHED rather than re-derived
    // later, because `buildContextStatus`'s threshold branches are one-shot latches: a second
    // call on the same step returns a bare figure and SILENTLY DROPS the notice text the first
    // call produced. That is exactly what §3.4's "does not discard a latch-mutating call" guards,
    // and it is why the carrier reuses this value instead of asking for its own.
    //
    // The placement decision is taken HERE, beside the build, so U2's ordering is untouched: on a
    // management step nothing is pushed to `contentParts`, so the status cannot both lead U2 and
    // ride U1. Exactly one figure per carrier (§3.4), by construction rather than by assertion.
    const carrierTakesFigure = state.contextAwareness.managementPhaseActive
    let carrierFigure: string | null = null
    if (statusInjectThisStep) {
        const contextStatus = buildContextStatus(state, config, thresholds, thresholdPct)
        if (contextStatus) {
            if (carrierTakesFigure) carrierFigure = contextStatus
            else contentParts.push(contextStatus)
            logger.debug("Context status injected", {
                status: contextStatus,
                statusInjection: config.contextAwareness.statusInjection,
                carrier: carrierTakesFigure,
            })
        }
    } else if (carrierTakesFigure) {
        // §3.4: on a management step with NO existing trigger the carrier calls the PURE
        // formatter once. `formatContextFigure` is documented non-mutating, so no latch fires on
        // a step that did not qualify for status - the same discipline the gate above enforces,
        // reached from the other side. It returns "" without a reading or a positive limit, which
        // is how §9 row 5's "a missing reading yields no manufactured figure" is satisfied: the
        // empty string becomes null and nothing is pushed.
        carrierFigure = formatContextFigure(state, config) || null
    }

    // === ASSESSMENT CHECKPOINT NOTICE (E.1) ===
    // Injected once when checkpoint fires (assessmentStepCounter === 1 = first step)
    if (state.assessmentCheckpointActive && state.assessmentStepCounter === 1) {
        // A7/B3: terse function-call invoking the Assessment-Checkpoint Protocol (mode-optimize.md)
        // + Context Optimization (system.md), rendered as a <system-reminder> directive (Mode B:
        // fires once; durability carried by U1's `· ASSESSMENT OPEN` sub-state).
        contentParts.push(
            wrapDirective(
                "ASSESSMENT CHECKPOINT. Metacognitive check-in. You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your context against that trajectory and the project's evolution — would refining what you hold strengthen your capacity for the work ahead? Continue working, manage now, or manage later.",
            ),
        )
        logger.info("Assessment checkpoint notice injected", {
            epoch: state.checkpointEpoch,
            stepCounter: state.assessmentStepCounter,
        })
    }

    // === ASSESSMENT COMPLETE NOTICE (E.3) ===
    if (state.assessmentCompletePending) {
        // A7/B3 concluding variant (b): assessment closed, nothing managed (no phase was left).
        contentParts.push(
            wrapDirective(
                "ASSESSMENT CHECKPOINT CLOSED. No management this interval. Return your full attention to the work — respect phase boundaries.",
            ),
        )
        state.assessmentCompletePending = false
        logger.info("Assessment complete notice injected")
    }

    // === RESET AVAILABILITY NOTICE (E.12) — ONE-SHOT (§13.5.2) ===
    // Injected once when trigger criteria are met at a management-triggering event.
    // mode-optimize: after capacity-triggered management, at next capacity or assessment trigger.
    // mode-cyclic: when managementCycleCount >= cyclicTriggerCount, at management entry.
    // Firing condition is isResetNoticeDue (shared with the status-injection event predicate
    // above, so the status line always accompanies this notice).
    if (isResetNoticeDue(state, config, enrolledPolicy.configuredMode, capabilities)) {
        // Rendered as a <system-reminder> directive (A7/B3). CP-036 §7.1 REPLACED the content —
        // the note that once stood here saying it was "unchanged (per scope)" was true only of
        // the injection-redesign CP that wrote it.
        //
        // What went, and why: the plateau attribution and the "multiple optimization cycles" // icm-sweep-allow: multiple optimization cycles
        // claim were both false — false under the repaired evidence rule too, where ONE
        // qualifying apply suffices (DD-4: evidence is a weak anti-first-action prerequisite,
        // not a plateau signal). The batch instructions went because they are execution
        // guidance and E.12 fires at the DECISION moment; they live in `reset.md`, which
        // renders at entry. E.12 keeps only the sequencing beat — persist BEFORE entering —
        // because pre-entry persistence faces no phase-closure clock, while during-phase
        // persistence spends the within-turn sunset budget (§6.5, DD-20).
        contentParts.push(
            wrapDirective(
                `IN-SESSION RESET AVAILABLE. Capacity-conditioned management has applied in this session, which makes \`icm-cmd reset\` (Bash CLI) available: one management phase for deep re-curation of your whole context — tool-name and step protection are lifted, and the per-cycle retention floor is suspended; how you manage is otherwise exactly as configured. Availability is mechanical; it does not establish that reset is warranted. Weigh it against continuing ordinary management and against carrying the work to a fresh session. Entered under capacity pressure, reset persists until your management recovers capacity below the capacity-threshold. If you proceed, persist state-worthy understanding first — then enter with \`icm-cmd reset\`; entry requires an empty management queue.`,
            ),
        )
        state.resetNoticeShown = true
        // Own flag-set (CP A1): E.12 is OUTSIDE the cooldown block and reachable on a
        // non-flushing step (e.g. an assessment-checkpoint step), so the cooldown-block
        // flag would miss it — leaving DD-3's anti-re-injection guarantee a reachable hole.
        markPersistPending(state, "reset-notice-shown-e12")
        logger.info("Reset availability notice injected (E.12)", {
            configuredMode: enrolledPolicy.configuredMode,
            resolvedMode: state.resolvedMode,
            capacityManagementOccurred: state.capacityManagementOccurred,
            managementCycleCount: state.contextAwareness.managementCycleCount,
        })
    }

    if (state.cooldownPending) {
        // UD-R4(B) can UNWIND a provisional exit here rather than closing it, so the
        // persist-pending mark at the end of this block must follow the actual outcome
        // instead of assuming the block always closes a phase.
        let phaseClosed = true
        if (state.resetActive && !state.phaseHadManagementTool) {
            // CP-042 minimum reset routing: a reset that never applied a queue is a
            // cancellation, not reset completion. Preserve maturity/capacity/grant evidence.
            const discardedQueue = captureDiscardedQueue(state)
            if (discardedQueue.count > 0) {
                logger.debug("Queue discarded at reset cancellation", {
                    count: discardedQueue.count,
                    plannedTokens: discardedQueue.plannedTokens,
                    hadDistill: discardedQueue.hadDistill,
                })
            }
            const exitPct = getThresholdPct(state)
            cancelUnappliedReset(state)
            // CP-036 §7.4 — reset-specific cancellation wording. Until now this branch
            // reused E.4b's generic no-tool close, which is true of an ordinary phase but
            // silent about the thing the agent most needs to know: the reset it entered
            // ended with nothing applied, and NOTHING WAS RECORDED. §14.1 forbids an
            // unapplied close emitting completion wording; this states the opposite fact
            // plainly rather than leaving the agent to infer it from silence. The E.4b
            // string it used to share is deliberately left untouched at its own branch.
            contentParts.push(
                appendDiscardNotice(
                    wrapDirective(
                        "WORK PHASE. The in-session reset closed without an applied management queue — no reset was recorded, and reset remains available on the same terms. Return your full attention to the work — respect phase boundaries.",
                    ),
                    discardedQueue,
                ),
            )
            logger.info("Reset cancelled before queue application", {
                exitPct,
                discardedCount: discardedQueue.count,
            })
        } else if (state.resetActive && state.stagedOps.length > 0) {
            // UD-R4(B) — a newer staged tail DEFERS site-(b) completion and every passive
            // close. The queue postdates the apply that earned completion, so preserving it
            // extends DD-5's rule that reset never discards agent-authored work; reset and
            // the queue stay live until the agent executes or explicitly clears it.
            //
            // Belt-and-braces by design rather than by redundancy.
            // `resolvePostOverflowDisposition` already holds Tier-2 and Tier-3 exits in this
            // state, and Tier 0 and Tier 1 both require an EMPTY queue — so nothing should
            // reach here. But §14.1 makes "UD-R4(B)'s newer tail is discarded, stranded, or
            // allowed to close the phase" a merge blocker, and today that guarantee lives
            // entirely in a different function. This states the precondition at the site
            // that must not violate it, which is where a later refactor would break it.
            phaseClosed = false
            stayOpenManagementPhase(state)
            logger.debug("Reset completion deferred — newer staged tail (UD-R4(B))", {
                stagedOps: state.stagedOps.length,
                exitTier: state.lastExitTier,
            })
        } else if (state.resetActive) {
            // CP-036 §6.1 completion SITE (b): an ordinary BELOW-threshold phase exit with
            // prior applies (`A,!Q`). Reaching this branch IS the below-threshold proof —
            // `resolvePostOverflowDisposition` re-checks PATH A against the freshest count
            // and holds the phase open at or above the threshold — so a second threshold
            // test here would be re-deciding a question already decided. Site (b) exists
            // for post-apply estimate lag: a conservative estimate left capacity looking
            // high at site (a), and the next real reading landed below.
            //
            // What stood here was the pre-CP minimum seam — an inline field list that
            // completed on `phaseHadManagementTool` alone, with no capacity qualification
            // and no settled tuple. The settlement now single-homes in
            // `completeAppliedReset` so sites (a) and (b) cannot diverge.
            const cycleCount = state.contextAwareness.managementCycleCount
            const exitPct = getThresholdPct(state)
            // Telemetry derived first (CQ-10) — the completion rests the queue and plan.
            // Provably empty by this branch's own condition; captured anyway so the notice
            // shape stays uniform with every other close path.
            const discardedQueue = captureDiscardedQueue(state)

            completeAppliedReset(state, Date.now())

            // E.4: management genuinely occurred, so the ordinary complete notice is the
            // truthful close. Site (a) has its own §7.4 result line instead, because it
            // closes inside the tool call and never reaches this notice.
            contentParts.push(appendDiscardNotice(wrapCooldownMessage(cycleCount), discardedQueue))
            logger.info("Reset complete", {
                resetCount: state.resetCount,
                cycleCount,
                exitPct,
                site: "b",
            })
        } else {
            // Normal cooldown — one-shot mechanism. Fire cooldown + work phase transition.

            // Capture before any reset — drives both cycle accounting and the C2 notice.
            const hadManagementTool = state.phaseHadManagementTool
            const wasOverflowPhase = state.phaseReason === "overflow"
            const discardedQueue = captureDiscardedQueue(state)
            if (discardedQueue.count > 0) {
                logger.debug("Queue discarded at phase close", {
                    count: discardedQueue.count,
                    plannedTokens: discardedQueue.plannedTokens,
                    hadDistill: discardedQueue.hadDistill,
                })
            }

            // H6 fix: increment cycle count at exit, only if management tools were used (§3.6)
            if (hadManagementTool) {
                state.contextAwareness.managementCycleCount++
            }
            const cycleCount = state.contextAwareness.managementCycleCount
            const exitPct = getThresholdPct(state)

            // CP-036 change 4 — THE EXIT-TIME EVIDENCE ASSIGNMENT IS DELIBERATELY GONE.
            // Do not reinstate it. It read:
            //
            //     if (phaseReason === "capacity-threshold" || (wasOverflowPhase && hadManagementTool))
            //         state.capacityManagementOccurred = true
            //
            // and carried three defects at once. R-15: the first disjunct never tested
            // `hadManagementTool`, so a capacity phase that timed out having managed
            // NOTHING still recorded evidence — and E.12 then told the agent its context
            // "has undergone multiple optimization cycles", which was simply false. R-3: // icm-sweep-allow: multiple optimization cycles
            // recording at exit is the wrong boundary. R-4: it is also unreachable exactly
            // when reset matters most — a session pinned above the threshold stays in one
            // long phase that never exits (PATH A), so real management applied INSIDE it
            // could never establish eligibility.
            //
            // Evidence now records at the successful nonempty apply, under §4.2's
            // qualification, in `tools/execute.ts` (inside the persisted candidate) and in
            // `hooks.ts`'s overflow queue-first path. A pinned phase becomes eligible on the
            // next transform after its queue applies, which is R-4's repair.

            // H2: Hard-floor exit notice (E.7) vs normal cooldown (E.4).
            // Capture exitTier BEFORE the shared cleanup nulls lastExitTier.
            const exitTier = state.lastExitTier

            // Shared phase-exit cleanup (D2) — see exitManagementPhase
            exitManagementPhase(state)

            if (wasOverflowPhase) {
                contentParts.push(
                    appendDiscardNotice(
                        wrapDirective(
                            "WORK PHASE. Overflow phase closed. The withheld output(s) stay replaced in your context, and each one's notice explains how to recover it. To free room to restore a large output, you'll first need to re-enter a management phase — do so as your mode and configuration provide.",
                        ),
                        discardedQueue,
                    ),
                )
                logger.info("Overflow phase exited", {
                    cycleCount,
                    exitPct,
                    hadManagementTool,
                })
            } else if (exitTier === 1) {
                // E.7: Hard-floor exit — distinct notice per SPEC E.7
                // No cycle count (implies agent chose to finish — inaccurate for forced exit)
                // No "Respect phase boundaries" (system terminated, not agent — reads as rebuke)
                contentParts.push(
                    // A7/B3 (E.7): hard-floor exit — distinct, no "respect phase boundaries"
                    // (system-forced, not the agent's choice — reads as a rebuke otherwise).
                    appendDiscardNotice(
                        wrapDirective(
                            "WORK PHASE. Management phase reached its per-cycle retention floor.",
                        ),
                        discardedQueue,
                    ),
                )
            } else if (!hadManagementTool) {
                // C2 / E.4b: No-tool exit — agent entered management (init-management or
                // capacity) but no management tool succeeded. Neutral close; no cycle count
                // (managementCycleCount did not increment, §3.6) — "cycle 0 complete" is invalid.
                contentParts.push(
                    // A7/B3 (E.4b): management phase entered but no tool ran. Phase-truthful —
                    // NOT variant (a) "Management complete" (nothing managed), NOT variant (b)
                    // "ASSESSMENT CHECKPOINT CLOSED" (a management phase was entered and left).
                    appendDiscardNotice(
                        wrapDirective(
                            "WORK PHASE. Management phase closed — no management this cycle. Return your full attention to the work — respect phase boundaries.",
                        ),
                        discardedQueue,
                    ),
                )
            } else {
                // E.4: Normal management complete notice
                contentParts.push(
                    appendDiscardNotice(wrapCooldownMessage(cycleCount), discardedQueue),
                )
            }
            logger.info("Management cycle complete", {
                cycleCount,
                exitPct,
                hadManagementTool,
            })
        }

        // Every cooldown sub-branch that CLOSES mutates persisted fields (resetCount /
        // managementCycleCount / capacityManagementOccurred / gates). Flag once here — the
        // final statement INSIDE the cooldownPending true-branch. NEVER in the `else`
        // below: it runs every management-phase step (entry directive + manageable-list
        // injection), so a flag-set there would fire a write every step, violating §3.9.
        //
        // Gated on the outcome because UD-R4(B) can unwind instead of closing. A hold
        // mutates only phase-local scalars and would otherwise be recorded under a reason
        // — "phase-exit-cooldown" — describing an exit that did not happen.
        if (phaseClosed) {
            markPersistPending(state, "phase-exit-cooldown")
        }
    } else if (anyToolEnabled) {
        // A7/B3 (Pass 2b): the standalone "Entering management" directive — the SINGLE entry
        // imperative (folds in the former cyclic nudge so they never stack). Fires ONCE at
        // management-phase entry (managementPhaseEntryThisStep); thereafter the durable list
        // (B6) + the U1 phase indicator (B2) carry the standing state, so it does not repeat
        // per step. The `— capacity` label distinguishes capacity-pressure entry from
        // agent-initiated. Tools are licensed (we are inside `if (anyToolEnabled)`).
        let overflowDirectiveEmitted = false
        if (state.managementPhaseEntryThisStep) {
            const entryCycleN = state.contextAwareness.managementCycleCount + 1
            if (state.phaseReason === "overflow") {
                contentParts.push(wrapDirective(buildOverflowDirectiveText(state, config)))
                overflowDirectiveEmitted = true
            } else {
                const capacityLabel =
                    state.phaseReason === "capacity-threshold" ? " — capacity" : ""
                const taskFoldLine = config.tools.compress.protectedTools.includes("task")
                    ? ""
                    : TASK_FOLD_LINE
                const promoteClause = config.contextAwareness.promotion.enabled
                    ? ", promoting anything protected you *determined* needs to be refined"
                    : ""
                contentParts.push(
                    wrapDirective(
                        `MANAGEMENT PHASE · cycle ${entryCycleN}${capacityLabel}. Management tools are licensed; the eligible tool outputs are now shown — compress additionally reaches message ranges the list cannot show.${taskFoldLine} You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your context against that trajectory and the project's evolution, then reconcile what should be refined against what is eligible${promoteClause}; choose by reach and manage in conservation order, refining what you hold to strengthen your capacity for the work ahead. Your operations stage into a queue — decisions now, transformation at execution. When the next operation would degrade your context rather than improve it, your plan is complete: review what you have queued, then execute.`,
                    ),
                )
            }
        }

        if (state.overflowEventThisStep && !overflowDirectiveEmitted) {
            contentParts.push(wrapDirective(buildOverflowDirectiveText(state, config)))
        }

        const pruneOrDistillEnabled = pruneEnabled || distillEnabled

        // §3.7/§13.4 (B6): the manageable-items base is DURABLE during management — emitted
        // EVERY management step (not once at entry). buildManageableItemsList captures the
        // entry-frozen set on its first call (setting managementListInitialized) and re-renders
        // it byte-stably thereafter; the starvation guard (E.5) rides the same every-step
        // emission. `icm-cmd promote` confirmations and the landed capacity delta supplement it.
        if (pruneOrDistillEnabled && state.contextAwareness.managementPhaseActive) {
            const manageableItemsList = buildManageableItemsList(
                state,
                config,
                logger,
                messages,
                enrolledPolicy.configuredMode,
                active,
                regionInput,
                regionEvidenceReadFailed,
            )
            if (manageableItemsList) {
                // Route the durable base to U1 (byte-stable bucket), not the volatile U2.
                u1ListContent = manageableItemsList
            }
        }
    }

    // === CP-ICM-capacity-list-refresh: emit delta / re-arm (MF7/MF8) ===
    // capacitySurfaceDueThisStep ⊂ statusInjectThisStep, so any emission below rides a step where
    // the status line is already pushed (CP-A1 notice-implies-status invariant holds). Path A:
    // status injecting for ANOTHER reason + new content → the delta rides it free. Path B: the
    // rate-limited standalone (new content, or the bounded content-less re-arm). Guarded
    // capacityActive (⇒ !cooldownPending) so it never fires on exit / in optimize-reset phases.
    let capacityEmitted = false
    if (capacityActive && capAboveThreshold && state.managementListInitialized) {
        if (capacityHasNew && statusInjectThisStep) {
            const deltaNotice = buildCapacityDeltaNotice(
                state,
                config,
                messages,
                capacityUnsurfaced,
                active,
                regionInput,
            )
            if (deltaNotice) {
                contentParts.push(deltaNotice)
                capacityEmitted = true
                state.capacityRearmCount = 0 // new content surfaced → not stuck
            }
        } else if (capacitySurfaceDueThisStep) {
            contentParts.push(buildCapacityRearmNotice(state, config))
            if (state.stagedOps.length === 0) {
                state.capacityRearmCount++
            }
            capacityEmitted = true
        }
    }
    // Counter bookkeeping (MF3): reset on emit or management-op, else increment each
    // capacity-above-threshold step. Phase-local; never persisted (MF4 — no markPersistPending).
    if (capacityActive && capAboveThreshold) {
        state.capacitySurfaceCounter =
            capacityEmitted || state.lastStepHadManagementTool
                ? 0
                : state.capacitySurfaceCounter + 1
    }

    // CP-ICM-cache-injection-gating invariant (debug): in event-gated mode, every separate
    // notice should ride a step where the predicate already injected the status line — each
    // notice condition is a predicate disjunct, so this holds by construction. A notice present
    // without the status line signals predicate undercoverage; surface it for diagnosis.
    // (Direct-call unit tests that bypass the hooks.ts flag plumbing can trip this benignly.)
    if (
        config.contextAwareness.statusInjection !== "every-step" &&
        !statusInjectThisStep &&
        contentParts.length > 0
    ) {
        logger.debug(
            "INVARIANT: notice injected without accompanying status line (event predicate undercoverage)",
            {
                cooldownPending: state.cooldownPending,
                managementPhaseEntryThisStep: state.managementPhaseEntryThisStep,
                assessmentCheckpointActive: state.assessmentCheckpointActive,
            },
        )
    }

    // === U1 / U2 ASSEMBLY (CP-ICM-injection-redesign Stage B, Option-2 — §8.6) ===
    // U2 = the event-gated VOLATILE bucket assembled above (status leads it; notices follow).
    // The "notice injected without accompanying status line" invariant above checks THIS
    // bucket — U1's byte-stable content is exempt because it rides every active step (§6 r22e).
    const u2Parts = contentParts

    // U1 = the byte-stable bucket: phase indicator (B2) + the once-at-entry manageable-items
    // list. The phase indicator is computed from CURRENT state (after any cooldown/exit
    // mutations above), so on an exit step it reflects the post-transition phase — consistent
    // with the concluding notice that rides U2. U1 is non-empty post-activation (the phase
    // indicator), so normalizeMessages never drops it (L-1).
    const u1Parts: string[] = []
    const phaseIndicator = buildPhaseIndicator(state, config)
    if (phaseIndicator) {
        u1Parts.push(phaseIndicator)
    }
    // §3.3's fixed carrier order is phase indicator, figure, topology, queue line, footer. The
    // figure (B) has now moved; the queue line (E) has not, so it still rides the list content
    // below. `carrierFigure` was decided beside its build above - never re-derived here, because
    // a second `buildContextStatus` call would drop the notice text the first one produced.
    if (carrierFigure) {
        u1Parts.push(carrierFigure)
    }
    // §3.2 gates the topology to a management step, and the phase indicator above is
    // deliberately post-transition — so on a CLOSING transform the two disagreed. The block
    // is built by `hooks.ts` while the phase is still active, survives `exitManagementPhase`
    // at :1792 of this function, and was then appended under a `WORK PHASE` indicator beside
    // a "Management complete" notice: a management surface addressed to an agent that has
    // just been told to return to the work.
    //
    // This conjunct is LOAD-BEARING, unlike the queue line's below. `hooks.ts:2254` builds a
    // block only when `managementPhaseActive && anyStageTool`, so HOLDING one while the phase
    // is inactive can ONLY mean this transform closed it. The check is therefore exactly
    // targeted at the closing step and a no-op on every other — and it is reachable, which is
    // what separates it from the redundant-by-construction conjunct documented below.
    //
    // Suppression, not annotation: withholding the block adds no model-visible text, so the
    // §11 surface is untouched. Re-labelling the indicator was rejected — the phase really
    // did close, and the indicator is the one carrier that must stay phase-truthful.
    if (topologyBlock && state.contextAwareness.managementPhaseActive) {
        u1Parts.push(topologyBlock)
    }
    // §3.7/E - the queue-status line, re-homed from the list body. Same rendered string; the
    // carrier is what changed. It sits after the topology and ahead of the legacy list content,
    // which keeps §3.3's relative order (topology, queue line) while the list still trails.
    //
    // The phase conjunct is REDUNDANT TODAY, and is kept deliberately rather than trimmed. A
    // mutation dropping it killed nothing, which is the honest result: `exitManagementPhase`
    // (`state/phase-lifecycle.ts:38-56`) clears `managementPhaseActive` and empties `stagedOps`
    // together, and its own docblock records that it is the single ACTUAL-exit path and the only
    // correct home for that clearing. So a non-empty queue outside a management phase is not
    // merely untested - it is unreachable by construction, and no fixture could express it.
    // The conjunct is a second line that becomes load-bearing only if that atomic clearing is
    // ever split; it is documented here rather than pinned by a test shaped to look like it kills.
    if (state.contextAwareness.managementPhaseActive && state.stagedOps.length > 0) {
        u1Parts.push(buildQueueStatusLine(state))
    }
    // §3.5/C - the body-target starvation footer, last in §3.3's fixed order. The capability
    // guard is not an optimization: in a compress-only configuration no body operation exists, so
    // the footer's question is INAPPLICABLE rather than answered "none", and skipping the
    // population walk is what that means in code.
    if (state.contextAwareness.managementPhaseActive && (pruneEnabled || distillEnabled)) {
        // B3: ONE enabled set, bound to the claim AND the population. The defect was precisely
        // that the footer's claim named the enabled operations while its population was computed
        // from a hardcoded `prune`; deriving both from the same value is what keeps them agreeing.
        const enabledBodyOps: EnabledBodyOperations = { distill: distillEnabled, prune: pruneEnabled }
        const starvationFooter = buildStarvationFooter({
            enabled: enabledBodyOps,
            population: eligibleBodyPopulation(
                state,
                config,
                messages,
                active,
                regionEvidenceReadFailed,
                enabledBodyOps,
                regionInput,
            ),
        })
        if (starvationFooter) {
            u1Parts.push(starvationFooter)
        }
    }
    if (u1ListContent) {
        u1Parts.push(u1ListContent)
    }

    if (u1Parts.length === 0 && u2Parts.length === 0) {
        return
    }

    // cooldownPending should always be consumed by the cooldown block above. If it survives,
    // something prevented the cooldown path from executing.
    if (state.cooldownPending) {
        logger.warn("INVARIANT: cooldownPending not consumed by inject pipeline", {
            anyToolEnabled,
            cooldownPending: state.cooldownPending,
        })
    }

    // Capture the base ONCE, before appending anything — so it resolves the real last user
    // message, never an ICM-injected U1/U2 (the M-3 synthetic-skip in isIgnoredUserMessage
    // also guards this). §4.2.
    const base = getLastUserMessage(messages)
    if (!base) {
        return
    }

    // Trailing synthetic USER messages replace the single combined synthetic part AND the
    // user/assistant tail fork. The old assistant-tail text/tool part was the Session-30
    // "tool_use without tool_result" crash class; user-message text blocks avoid it entirely
    // (B5/§8.6 BLOCK-1). Append U1 INNERMOST (byte-stable), then U2 AFTER it (volatile) — the
    // §3.4 ordering invariant. Distinct deterministic, content-derived seeds (M-2): identical
    // content yields identical IDs (byte-stable U1 ⇒ stable IDs), and the distinct
    // "icm-u1:"/"icm-u2:" namespaces guarantee U1 and U2 never collide on message/part IDs (nor
    // with the compress-summary anchorMessageId seed used elsewhere).
    //
    // CP-038 §4.16: the two appends are staged as one presentation plan and handed to
    // `request-presentation.ts`, which is the only module that may add a message to the
    // request. Ordering is carried by the plan's operation order, so U1 still lands innermost
    // and U2 after it. Nothing above this point changed: which steps produce a U1, a U2, or
    // neither is still decided entirely by the event predicate and the byte-stable bucket —
    // and it must stay that way, because U2's absence on ordinary steps is what keeps a cache
    // breakpoint on the rolling persistent tail.
    const operations: RequestPresentationOperation[] = []

    if (u1Parts.length > 0) {
        const u1Content = "\n" + u1Parts.join("\n")
        const phaseKey = state.contextAwareness.managementPhaseActive
            ? "management"
            : state.assessmentCheckpointActive
              ? "assessment"
              : "work"
        const u1Seed = `icm-u1:${phaseKey}:${state.contextAwareness.managementCycleCount}:${u1Content}`
        operations.push({
            kind: "append-message",
            message: createSyntheticUserMessage(base, u1Content, undefined, u1Seed),
            reason: "phase",
        })
    }

    if (u2Parts.length > 0) {
        const u2Content = "\n" + u2Parts.join("\n")
        const u2Seed = `icm-u2:${u2Content}`
        operations.push({
            kind: "append-message",
            message: createSyntheticUserMessage(base, u2Content, undefined, u2Seed),
            reason: "status",
        })
    }

    applyRequestPresentation(messages, { operations }, logger)
}
