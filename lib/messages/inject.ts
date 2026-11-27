import type { ActiveRepresentationTable, MatrixOperation } from "../state/types"
import { buildManagementActiveView } from "./target-classification"
import { classifyOperation } from "./active-representation"
import type {
    SessionState,
    WithParts,
    PhaseReason,
    ManagementMode,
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
    closeOrdinaryManagementPhase,
    completeAppliedReset,
    stayOpenManagementPhase,
} from "../state/phase-lifecycle"
import { markPersistPending } from "../state/persistence"
import { stagedTotals, stagedRegionToolFor } from "../state/staged-queue"
import { classifyCompoundRefFragment, mintCallIdFragment } from "../ref-grammar"
import type { AsyncRegionListEntry } from "./async-task-return"
import { isClassifiedAsyncCallback } from "./async-task-return"
import type { AsyncRegionContext } from "./target-classification"
import { materializeRegionAt } from "./target-classification"
import { countInformational, resolveInformationalBasis } from "./informational-basis"
import { isStepProtected } from "../state/utils"
import {
    evaluateResetEligibility,
    resolveManagementCapabilities,
    type ManagementCapabilities,
} from "../state/reset-eligibility"
import { buildOverflowDirectiveText } from "./overflow-protection"
import { applyRequestPresentation, type RequestTailOperation } from "./request-presentation"
import { TASK_FOLD_LINE } from "./task-fold-line"
import { buildStarvationFooter, buildStarvationClearingLine, type EligiblePopulation, type EnabledBodyOperations } from "./starvation-footer"
import { formatTopologyTokens } from "./topology-surface"
import { reRefinementGrantRequired } from "./body-protected"
import { getCapacityFigure, getCapacityThresholdPct } from "../state/context-count"
import { capacityThresholdHolds, resolveCapacityThreshold } from "../compact-threshold"
import { effectiveDelivery, preparationNoticeKey } from "../request-context"
import { recordRequestOnlyPresentation, rememberNoticeKey } from "../state/notice-delivery"
import type { NoticeCacheSlot } from "../state/notice-delivery"
import { composeStoredNotice, warnStoredEveryStep, type PreparedIcmNotice } from "./stored-notices"
import { configuredTool, semanticToolInList } from "../host/tool-binding"

// Utility: format raw token counts for display (e.g., 168432 → "168K")
export const formatTokenCount = (tokens: number): string => {
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
    return `${tokens}`
}

// Compute thresholdPct (against usableCapacity) for internal gating decisions.
// This is separate from displayPct (against the display ceiling: limit.input || contextLimit)
// which is what the model sees.
const getThresholdPct = (state: SessionState): number => {
    return getCapacityThresholdPct(state)
}

// Compute remaining tokens before the effective input boundary ICM is protecting.
export const getRemainingBeforeCompaction = (
    state: SessionState,
    config: PluginConfig,
): number | null => {
    const figure = getCapacityFigure(state)
    if (!figure) return null
    const boundary = getEffectiveInputBoundary(state, config)
    if (!boundary || boundary === 0) return null
    return Math.max(0, boundary - figure.count)
}

// Format the boundary-headroom suffix for context status strings.
const formatCompactionSuffix = (state: SessionState, config: PluginConfig): string => {
    const remaining = getRemainingBeforeCompaction(state, config)
    if (remaining === null) return ""
    const isEstimate = getCapacityFigure(state)?.provenance === "derived"
    const estimateNote = isEstimate ? ", ICM-derived estimate" : ""
    return ` | ~${formatTopologyTokens(remaining)} before model input limit${estimateNote}`
}

// Format the model-facing context figure without mutating session state. Threshold notices and
// their one-shot latches are layered on top by buildContextStatus only when status is injected.
export const formatContextFigure = (state: SessionState, config: PluginConfig): string => {
    if (!config.contextAwareness.enabled) return ""
    const figure = getCapacityFigure(state)
    if (!figure || (figure.currency.kind === "ordinary" && state.contextAwareness.lastUsagePct === null)) return ""
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return ""

    // Approximation follows the selected amount's provenance, not management-tool presence.
    const isDerived = figure.provenance === "derived"
    const approx = isDerived ? "~" : ""
    const displayPct = figure.currency.kind === "projection"
        ? Math.round(figure.count / getDisplayCeiling(state) * 100)
        : state.contextAwareness.lastUsagePct
    const used = `${approx}${formatTopologyTokens(figure.count)}`
    // Display ceiling (limit.input || contextLimit) so used/limit/% is coherent for input-limited
    // models (e.g. 84K/258K (33%), not 84K/400K (33%)) — CP-ICM-displaypct-input-ceiling.
    const limit = formatTopologyTokens(getDisplayCeiling(state))
    const compactionSuffix = formatCompactionSuffix(state, config)

    return `ICM · [context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}]`
}

/**
 * CP-ctx-094 C-2 — WHILE A STAGED QUEUE STANDS, A STORED STATUS CARRIES NO BARE FIGURE (SAMS context-management:3117).
 *
 * Under stored delivery a preparation's status is first read at the NEXT model call (context-management:1964), after
 * the response it prepared. When a queue is staged at that preparation and that response runs execute-management, the
 * figure arrives after the execute result and reads as what the application left, though it describes the request
 * before it (3.0.2's field check: 36 of 260 comparable applications, median 169.9K high). While a queue stands, the
 * agent's staging results carry its current figure and the queue's planned total (`buildQueuedProjectionLines`), and
 * the execute result its measured change; the next stored status after an application is current. So a composition
 * stored while a staged queue stands omits a bare figure. A status carrying a threshold sentence keeps it, labelled
 * with the estimate's age (`context before staged queue applies`): the band crossing is recorded once, at
 * composition, and said nowhere else. Cadence, formatter and carrier are unchanged. The test is the queue still
 * standing when this composition stores its notice, after its own phase close (which can discard the queue); each
 * composition decides for itself (a floor's `:floor` suffix is composed after the floor's queue-first application,
 * and a queue the floor retained still stands). A request-only tail is composed for each request and is unchanged; a
 * draft composed for it that a retry stores takes the same stored form where the request driver captures it
 * (`stagedQueueStoredForm`).
 */
export const CONTEXT_STATUS_LABEL = "ICM · [context: "
export const STAGED_QUEUE_STATUS_LABEL = "ICM · [context before staged queue applies: "
export const labelStagedQueueStatus = (status: string): string =>
    status.startsWith(CONTEXT_STATUS_LABEL)
        ? STAGED_QUEUE_STATUS_LABEL + status.slice(CONTEXT_STATUS_LABEL.length)
        : status
/** A composed notice text's stored form while a staged queue stands (one line per notice part): the bare figure
 *  `bare` (`formatContextFigure`'s output) is dropped, a status line carrying a threshold sentence is labelled, and
 *  every other line is unchanged. */
export const stagedQueueStoredForm = (text: string, bare: string): string =>
    text.split("\n").filter((line) => !bare || line !== bare).map(labelStagedQueueStatus).join("\n")

// Build context status string. Uses displayPct (display ceiling: limit.input || contextLimit)
// for model-facing text, but thresholdPct (usableCapacity) for threshold comparisons.
const buildContextStatus = (
    state: SessionState,
    config: PluginConfig,
    thresholds: EnrolledContextAwarenessPolicy["thresholds"],
    thresholdPct: number,
    managementThresholdHeld: boolean,
): string => {
    const contextFigure = formatContextFigure(state, config)
    if (!contextFigure) return ""
    const lastTokenCount = getCapacityFigure(state)?.count ?? null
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
            // CP-ctx-060 BLOCK 25 — the gloss goes; `model input limit` is defined at
            // `system.md:113`, which sits outside every conditional tag and so renders wherever
            // this notice fires. `Otherwise, continue with your task.` is deliberate
            // anti-eagerness configuration (grounding §8.3) and is untouched.
            return `${figureBody} — approaching the model input limit. Consider whether any completed work can be optimized now — to keep your context serving the work ahead, and to recover capacity. Otherwise, continue with your task.]`
        }
        // Near-limit already shown this crossing — just show status
        return contextFigure
    }

    // Management-phase notice (uses thresholdPct for threshold check)
    if (managementThresholdHeld && !state.contextAwareness.managementPhaseShown) {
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
        // CP-ctx-060 BLOCK 26 — the WHOLE headroom sentence goes, not just its gloss, and the
        // `remaining`/`remainingStr` computation goes with it. This was literal self-duplication
        // inside one rendered string: `${figureBody}` is `contextFigure.slice(0, -1)`, whose tail
        // comes from `formatCompactionSuffix` calling THE SAME `getRemainingBeforeCompaction`
        // (`:80`). The agent was reading one quantity twice, in two grammars.
        //
        // The null branch is why the deletion is right rather than despite. Its fallback was
        // `modelContextLimit - lastTokenCount` — a DIFFERENT denominator from
        // `getRemainingBeforeCompaction`, rendered under a label the agent has learned to read as
        // the first. That is denominator divergence, so the branch was not supplying a missing
        // fact but a differently-based one under a borrowed name. Deleting it removes the
        // divergence; the headroom figure keeps its single home in the status prefix.
        return `${figureBody} — context approaching the advisory threshold. Consider whether your current context allocation serves your goals.]`
    }

    return contextFigure
}


/**
 * CP-ctx-065 §8.6 - reset ended because its method was not presented (all modes). Emitted by the
 * preparation whose first-presentation check failed (`reset-carrier.ts`); `wrapDirective`
 * supplies the `ICM · ` label.
 */
export const RESET_NOT_PRESENTED_TEXT =
    "Reset inactive. Initial delivery of its protocol could not be confirmed. Reset protection grants and any remaining staged operations were cleared; applied changes were retained."

/**
 * CP-ctx-065 §8.6 - reset ended because its invoking call is gone (all modes; CP-038 QF-4's
 * `reset` row, `reconcileResetInvoker` in `reset-carrier.ts`).
 */
export const RESET_INVOKER_GONE_TEXT =
    "Reset inactive. Its initiating call could not be confirmed in this branch. Reset protection grants and staged operations were cleared."

// CP-ICM-injection-redesign (B3): wrap an imperative directive in the <system-reminder>
// convention with the `ICM ·` attribution prefix. The agent honors `ICM ·` directives per the
// How ICM Communicates section of system.md (CP-ctx-062 S11). Used for the
// IMPERATIVE notices only (assessment checkpoint, concluding, reset, management-entry) - never
// for the status line, which since CP-ctx-062 carries the same label unwrapped.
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
    const line = `${discarded.count} queued operation(s) were discarded unexecuted.`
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
    index?: { present: ReadonlySet<string>; containing: ReadonlyMap<string, WithParts> },
): boolean {
    if (!bodyFormEligible(state, config, callID, active, ops)) return false
    // Withholding removes the live body from this request; both body tools reject the resulting
    // external-bodyless form, so the eligibility map must not advertise it.
    if (state.overflowWithheldCallIds.has(callID)) return false
    // Protected tools — honor promotedCallIds and allPromoted (C1 fix)
    if (
        !state.allPromoted &&
        configuredTool(config.tools.settings.protectedTools, entry.tool) &&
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
    if (!(index ? index.present.has(callID) : state.toolIdList.includes(callID))) return false
    // M5 fix: skip user-message tool outputs at list construction, not just execution
    if (config.protectedUserMessages) {
        const containingMessage = index ? index.containing.get(callID) : messages.find((msg) =>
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
    containingMessage?: WithParts,
): string | null {
    const containing = containingMessage ?? findContainingMessage(callID, messages)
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
export function growManageableIdMap(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    active: ActiveRepresentationTable,
): void {
    const existingCallIDs = new Set(state.manageableIdMap.values())
    const containing = new Map<string, WithParts>()
    for (const message of messages) for (const part of message.parts) {
        if (part.type === "tool") containing.set(part.callID, message)
    }
    const index = { present: new Set(state.toolIdList), containing }
    let appended = 0
    state.toolParameters.forEach((entry, callID) => {
        if (existingCallIDs.has(callID)) return
        if (!isManageableEligible(state, config, callID, entry, messages, active, LIST_ADMISSION_OPS, index)) return
        const ref = addManageableEntry(state, callID, messages, containing.get(callID))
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

/** `undefined` WITHHOLDS the amount (CP-ctx-058 A4); it is never reported as zero. */
type RegionTokenEstimator = (body: string) => number | undefined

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
            return !semanticToolInList(config.tools.settings.protectedTools, "task") || granted
        case "journal-body":
            // CP-ctx-067 Part A — re-refinement is protection only while configured; otherwise a
            // journal-body region answers the same name relation as a raw one.
            if (reRefinementGrantRequired(active, config)) return granted
            return !semanticToolInList(config.tools.settings.protectedTools, "task") || granted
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
    estimate?: RegionTokenEstimator,
): void {
    // CP-ctx-058 A4 — ONE decision for this pass, and the injected estimator stays the
    // verification seam it already was: tests count its calls to prove an already-minted region is
    // never re-tokenized, and that property is unchanged.
    //
    // MINT-ONCE IS RETAINED HERE, DELIBERATELY, and it is the one place A4's descriptor/form
    // invalidation is NOT built. §6 row 12 asks for it, but the amount on this entry has no
    // production reader — `eligibleBodyPopulation` (`:726`) walks this map for `regionKey` alone,
    // and `promote.ts` records the same fact at its own mint site. Invalidation exists to stop a
    // stale cached amount being REPUBLISHED; with no reader there is nothing to republish, and
    // per-step re-materialization to refresh an unread number is machinery no need warrants.
    // What IS earned is the BASIS: if enumeration ever renders region rows, it must find a number
    // counted under this session's counter rather than a relabelled Claude-2 one.
    // REVERSAL CONDITION: the moment any surface reads `entry.tokens`, the descriptor/form
    // invalidation lands with that reader.
    const basis = resolveInformationalBasis(state)
    const count: RegionTokenEstimator = estimate ?? ((body) => countInformational(basis, [body]))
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
            description: sourceTask ? extractParameterKey(sourceTask.tool, sourceTask.parameters) : "",
            tokens: count(materialized.active.body),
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
    config: PluginConfig,
    callID: string,
    table: ActiveRepresentationTable,
    ops: readonly MatrixOperation[],
): boolean {
    const active = table.get(callID)
    if (!active) return false
    // CP-ctx-067 Part A — through the one predicate: a journal body needs its grant only while
    // `protectedDistilledOutputs` is on. Off, it is admitted like any live body and the tool-name
    // relation (`isManageableEligible`) still applies to it.
    if (reRefinementGrantRequired(active, config) && !state.allPromoted && !state.promotedCallIds.has(callID)) return false
    if (active.kind === "journal-prune" || active.kind === "journal-part-removed") return false
    return ops.some((op) => classifyOperation(active, op).kind !== "reject")
}

/**
 * The admission operation set. Address-map admission advertises refs for
 * management generally, and that contract is UNCHANGED by B3: these sites keep evaluating forms
 * against `prune` exactly as before, stated explicitly rather than buried in a hardcoded literal.
 *
 * Whether ADMISSION should itself become operation-qualified in a distill-only configuration is
 * a real question this constant makes visible - but it changes which refs are addressable, so it
 * is reported for decision rather than settled here. B3's finding was scoped to the footer.
 */
const LIST_ADMISSION_OPS: readonly MatrixOperation[] = ["prune"]

/** The enabled body operations as the matrix names them, for an operation-qualified population. */
function enabledMatrixOperations(enabled: EnabledBodyOperations): MatrixOperation[] {
    const ops: MatrixOperation[] = []
    if (enabled.prune) ops.push("prune")
    if (enabled.distill) ops.push("extract-distill")
    return ops
}

function renderableCallID(
    state: SessionState,
    config: PluginConfig,
    ref: string,
    active: ActiveRepresentationTable,
): string | null {
    const callID = state.manageableIdMap.get(ref)
    if (!callID) return null
    if (state.stagedPrimaryTargets.has(callID)) return null
    if (!bodyFormEligible(state, config, callID, active, LIST_ADMISSION_OPS)) return null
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


/**
 * CP-ctx-047 B3: every LIVE region eligibility arm, with the queue question left to the
 * caller.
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
        if (!bodyFormEligible(state, config, callID, active, ops)) continue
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
    if (effectiveMode === "optimize" || effectiveMode === "compact") {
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
export const buildPhaseIndicator = (state: SessionState, config: PluginConfig): string => {
    if (!config.contextAwareness.enabled) return ""
    if (state.contextAwareness.managementPhaseActive) {
        const cycleN = state.contextAwareness.managementCycleCount + 1
        const overflowLabel = state.phaseReason === "overflow" ? " · overflow" : ""
        const resetLabel = state.resetActive ? " · reset" : ""
        return `ICM · MANAGEMENT PHASE · cycle ${cycleN}${resetLabel}${overflowLabel}`
    }
    if (state.assessmentCheckpointActive) {
        return `ICM · WORK PHASE · ASSESSMENT OPEN`
    }
    return `ICM · WORK PHASE`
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

/**
 * B3 PATH A - does capacity authority hold an open management phase at the current figure?
 * Compact reads its exact boundary, where an unknown figure holds; the other modes read the
 * percentage. Shared with the reset-end phase decision (`reset-carrier.ts`) so the two cannot
 * disagree about what "capacity holds it" means.
 */
export const capacityPathAHolds = (
    state: SessionState,
    policy: EnrolledContextAwarenessPolicy,
    logger: Logger,
): boolean => {
    const thresholds = policy.thresholds
    if (state.resolvedMode === "compact") {
        const exactHeld = capacityThresholdHolds(
            resolveCapacityThreshold(state, policy, (message, details) =>
                logger.warn(message, details),
            ),
            getCapacityFigure(state)?.count ?? null,
            state.contextAwareness.usableCapacity,
        )
        return exactHeld !== false
    }
    return thresholds.managementPhase > 0 && getThresholdPct(state) >= thresholds.managementPhase
}

/** Only operands of an actually unwound, already-admitted exit. Native keeps
 * these in its ordinary row draft until that row's proved floor can finish the decision. */
export interface UnwoundTerminalDisposition {
    readonly voluntary: boolean
    readonly retry: boolean
    /** Existing callers without this field retain the Tier-2 contract. */
    readonly tier?: 0 | 2 | 3
}

/**
 * Native N-2 only. A row whose exit was unwound for its floor ended with no accepted batch to
 * resume it, so its post-overflow figure is the final projection. PATH A holding there is
 * v1's own answer (the branch below): the phase stays open and the ended turn's retry evidence
 * is consumed. Returns false when PATH A does not hold; the caller resolves the exit later.
 */
export const settleUnwoundOnPathA = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    value: UnwoundTerminalDisposition,
): boolean => {
    const policy = ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness,
        (message, details) => logger.warn(message, details))
    if (!policy || !capacityPathAHolds(state, policy, logger)) return false
    const exitTier = value.tier ?? 2
    state.stepsSinceManagement = 0
    if (exitTier === 2) state.turnHasUnresolvedManagementRetry = false
    logger.debug("Post-overflow disposition kept management phase open — PATH A", {
        exitTier,
        terminalGrade: exitTier === 2 ? (value.voluntary ? "V" : "I") : null,
        thresholdPct: getThresholdPct(state),
        managementPhaseThreshold: policy.thresholds.managementPhase,
    })
    return true
}

/** Resolve every provisional exit against the freshest post-overflow lifecycle state. */
const resolvePostOverflowDisposition = (
    state: SessionState,
    policy: EnrolledContextAwarenessPolicy,
    logger: Logger,
    onTerminalUnwind?: (value: UnwoundTerminalDisposition) => void,
    /** N-2: PATH A already failed at the row's own post-overflow figure. */
    pathAFailed = false,
): void => {
    const exitTier = state.lastExitTier
    const terminalGrade = exitTier === 2 ? (state.turnBoundaryVoluntary ? "V" : "I") : null
    const thresholdPct = getThresholdPct(state)
    const thresholds = policy.thresholds
    const pathABinds = !pathAFailed && capacityPathAHolds(state, policy, logger)

    if (pathABinds && state.contextAwareness.managementPhaseActive) {
        // B3 PATH A holds on EVERY high-figure step, not just when unwinding an exit.
        state.stepsSinceManagement = 0
        if (!state.cooldownPending) return
        if (exitTier === 2) onTerminalUnwind?.({ voluntary: terminalGrade === "V", retry: state.turnHasUnresolvedManagementRetry })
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

    if (!state.cooldownPending) return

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
            onTerminalUnwind?.({ voluntary: terminalGrade === "V", retry })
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
    /** Native v2 owns the tail carrier; this callback receives only the unchanged U1/U2 text.
     * It avoids inventing a stored user row merely to donate v1's carrier metadata. */
    nativeTail?: (text: readonly string[]) => void,
    /** Native orchestration only. Resume is admitted by the row's own accepted-floor proof;
     * it does not observe termination, evaluate a new exit tier, or replay a policy clock. */
    terminal?: {
        resume?: UnwoundTerminalDisposition
        /** N-2: the previous row's exit, unwound for a floor that accepted nothing. That floor
         * has passed, so it resolves now, even while this row awaits its own. */
        carried?: UnwoundTerminalDisposition & { readonly pathAFailed: boolean }
        onUnwind?: (value: UnwoundTerminalDisposition) => void
        beforeOverflow?: boolean
    },
): PreparedIcmNotice | undefined => {
    const delivery = effectiveDelivery(state.requestContext)
    const storedDelivery = delivery === "refuse"
    const notice = state.noticeDelivery
    const shown: Array<() => void> = []
    const responseID = state.requestContext.responseID
    const storedKey = preparationNoticeKey(state.requestContext)
    const remember = (slot: NoticeCacheSlot) => {
        if (storedKey && responseID) shown.push(() => rememberNoticeKey(state, slot, storedKey, responseID))
    }
    if (storedDelivery && config.contextAwareness.statusInjection === "every-step") {
        warnStoredEveryStep(logger)
    }
    // === ACTIVATION GATE ===
    // If ICM has not activated, no operational injection of any kind
    if (!state.contextAwareness.activated) {
        unwindUnavailableDisposition(state, logger, "inactive")
        if (storedDelivery && notice.restartPhaseDue) {
            const phase = buildPhaseIndicator(state, config)
            notice.phaseLine = phase
            if (phase) remember("phase")
            return composeStoredNotice(state, phase ? [phase] : [], [], shown)
        }
        return
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    // Its three consumers below (map build, map growth, starvation footer) run only in a management phase,
    // which nothing in this function opens, so outside one the table is not built (ordpath2 item 5).
    const active = requestActiveTable ?? (state.contextAwareness.managementPhaseActive
        ? buildManagementActiveView(state, messages, state.toolParameters.keys()) : undefined)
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

    // === BODY ADDRESS-MAP CONSTRUCTION ===
    // The retired renderer no longer owns this phase-local map. `manageableIdMap` admits and
    // resolves synchronous output refs for body management; promotion and body diagnostics share
    // that state. Compress resolves `preserve` identities from its fresh range evidence instead —
    // preserving an output grants no body authority and never requires admission to this map.
    //
    // Keep the existing `anyToolEnabled` construction gate in this CP. Narrowing the map's phase
    // lifetime is not required for correct preserve resolution and would enlarge this repair into
    // an unrelated eligibility/lifecycle change. Ordering remains load-bearing: build before the
    // capacity-growth block so `growManageableIdMap` appends to an initialized map.
    if (state.contextAwareness.managementPhaseActive && anyToolEnabled) {
        if (!state.manageableIdMapFrozen) {
            buildManageableIdMap(state, config, logger, messages, active!)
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
    const carried = terminal?.carried && !state.cooldownPending ? terminal.carried : undefined
    if (carried) {
        state.cooldownPending = true
        state.lastExitTier = carried.tier ?? 2
        state.turnBoundaryVoluntary = carried.voluntary
        state.turnHasUnresolvedManagementRetry ||= carried.retry
        resolvePostOverflowDisposition(state, enrolledPolicy, logger, undefined, carried.pathAFailed)
    } else if (terminal?.beforeOverflow && state.cooldownPending) {
        if (state.lastExitTier !== null) terminal.onUnwind?.({ tier: state.lastExitTier,
            voluntary: state.turnBoundaryVoluntary, retry: state.turnHasUnresolvedManagementRetry })
        stayOpenManagementPhase(state)
    } else if (terminal?.resume) {
        state.cooldownPending = true
        state.lastExitTier = terminal.resume.tier ?? 2
        state.turnBoundaryVoluntary = terminal.resume.voluntary
        state.turnHasUnresolvedManagementRetry ||= terminal.resume.retry
    }
    if (!carried && !terminal?.beforeOverflow) resolvePostOverflowDisposition(state, enrolledPolicy, logger, terminal?.onUnwind)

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

    // CP-ctx-047 §7 item 10 - GROWTH IS PHASE-WIDE, and since step 6 that is the only regime
    // there is. It is deliberately the same condition as the build site above, plus map
    // readiness, so build and growth cannot diverge about which phases own a map.
    //
    //   phase       every management phase, optimize and reset included. This was an
    //               INTENTIONAL ADMISSION CHANGE when item 10 landed: more outputs enter the
    //               map in those phases than did before. Growth is cache-neutral (it mutates
    //               only the map, never message bytes), so no phase needs excluding.
    //   readiness   `manageableIdMapFrozen`, the flag the build site sets. Step 6 removed the
    //               list renderer that formerly owned map lifetime, along with the list-only
    //               readiness flag that could never serve a compress-only session.
    //   capability  `anyToolEnabled`, the same resolver union the build site uses, so every
    //               map consumer is covered, compress included.
    if (
        state.contextAwareness.managementPhaseActive &&
        state.manageableIdMapFrozen &&
        anyToolEnabled
    ) {
        growManageableIdMap(state, config, logger, messages, active!)
    }
    // One derivation feeds the region population the starvation footer counts. Candidate
    // entries are minted only from storage-backed evidence and only on their first eligible
    // encounter.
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

    // === CP-ICM-cache-injection-gating: event-gated status injection ===
    // The bare ambient [context: N%] status line is the only per-step VOLATILE injection. Gate
    // it to meaningful events. NOT for the cache reason this comment used to give: OpenCode
    // excludes the request-only tail from breakpoint selection, so an ordinary-step status
    // poisons no breakpoint (grounding 6.6). The reasons that survive are cost and staleness -
    // each injected step is fresh uncached input, and a pushed figure is stale once its step
    // ends. Nor do silent steps inject "nothing": U1 still rides every management step and now
    // carries the current figure; what event-gating suppresses is the volatile U2 surface.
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
    const managementThresholdHeld =
        capacityThresholdHolds(
            resolveCapacityThreshold(state, enrolledPolicy),
            getCapacityFigure(state)?.count ?? null,
            state.contextAwareness.usableCapacity,
        ) === true
    const thresholdStatusDue =
        thresholds.critical > 0 && thresholdPct >= thresholds.critical
            ? !ca.criticalShown
            : managementThresholdHeld
              ? !ca.managementPhaseShown
              : thresholds.advisory > 0 && thresholdPct >= thresholds.advisory
                ? !ca.advisoryShown
                 : false

    // Stored cadence follows EVENTS, not staging results or per-step ambient carriers. The
    // observed band is not a "shown" latch: it advances at capture even when an ordinary store
    // error follows, so no renderer or state change is re-run to retry delivery (P10).
    const checkpointFirstStep = state.assessmentCheckpointActive && state.assessmentStepCounter === 1
    const checkpointNoticeDue = checkpointFirstStep &&
        (!(storedDelivery || notice.checkpoint?.requestOnly === false) || notice.checkpointAnnouncedEpoch !== state.checkpointEpoch)
    const resetAvailabilityDue = !state.resetEndThisPreparation && isResetNoticeDue(state, config, enrolledPolicy.configuredMode, capabilities)
    const resetNoticeDue = resetAvailabilityDue && (!storedDelivery || !notice.resetAvailabilityDue)
    const thresholdBand = getCapacityFigure(state) && ca.usableCapacity !== null
        ? JSON.stringify([
            thresholds.advisory > 0 && thresholdPct >= thresholds.advisory,
            managementThresholdHeld,
            thresholds.critical > 0 && thresholdPct >= thresholds.critical,
        ])
        : null
    const thresholdChanged = thresholdBand !== null && thresholdBand !== notice.thresholdBand
    const appliedTransformation = state.managementAppliedSinceNotice || state.overflowEventThisStep
    if (storedDelivery) {
        if (thresholdBand !== null) notice.thresholdBand = thresholdBand
        notice.resetAvailabilityDue = resetAvailabilityDue
    }

    const statusInjectThisStep = storedDelivery
        ? state.isNewTurnThisStep || state.managementPhaseEntryThisStep || appliedTransformation ||
            checkpointNoticeDue || thresholdChanged
        :
        config.contextAwareness.statusInjection === "every-step" ||
        state.isNewTurnThisStep || // turn start (cache-free position)
        state.managementPhaseEntryThisStep || // management phase entry (list + entry directive accompany)
        state.cooldownPending || // phase exit / cooldown (E.4 / E.4b / E.4c)
        (state.assessmentCheckpointActive && state.assessmentStepCounter === 1) || // E.1
        state.assessmentCompletePending || // E.3
        state.lastStepHadManagementTool || // management-tool event (may be staging-only)
        state.managementStatusDueThisStep || // CLI management event: promote / reset (audit M1/M2)
        state.overflowEventThisStep || // overflow withholding event (entry or nested active phase)
        thresholdStatusDue || // threshold notices (branch-prioritized; mirrors buildContextStatus first-match)
        isResetNoticeDue(state, config, enrolledPolicy.configuredMode, capabilities) // E.12 reset-availability notice

    const contentParts: string[] = []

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
    // CP-ctx-094 C-2: the status this preparation built, and whether it is the bare figure (no threshold sentence);
    // if a queue still stands when it is stored, a bare figure is omitted and any other status is labelled below.
    let statusText: string | null = null
    let statusBare = false
    if (statusInjectThisStep) {
        // Only records that a notice was SHOWN are deferred until H2 returns stored/existing.
        // The ordinary path retains its original single call and latch timing byte for byte.
        const statusState = storedDelivery
            ? { ...state, ordinaryCounters: state.ordinaryCounters, contextAwareness: { ...ca } }
            : state
        const contextStatus = buildContextStatus(
            statusState,
            config,
            thresholds,
            thresholdPct,
            managementThresholdHeld,
        )
        statusText = contextStatus || null
        statusBare = !!contextStatus && contextStatus === formatContextFigure(statusState, config)
        if (storedDelivery) {
            for (const key of ["advisoryShown", "managementPhaseShown", "criticalShown"] as const) {
                if (statusState.contextAwareness[key] !== ca[key]) {
                    const value = statusState.contextAwareness[key]
                    shown.push(() => { ca[key] = value })
                }
            }
        }
        if (contextStatus) {
            if (carrierTakesFigure) carrierFigure = contextStatus
            else contentParts.push(contextStatus)
            logger.debug("Context status injected", {
                status: contextStatus,
                statusInjection: config.contextAwareness.statusInjection,
                carrier: carrierTakesFigure,
            })
        }
    } else if (carrierTakesFigure && !storedDelivery) {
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
    if (checkpointNoticeDue) {
        // A7/B3: terse function-call invoking the Assessment-Checkpoint Protocol (mode-optimize.md)
        // + Context Optimization (system.md), rendered as a <system-reminder> directive (Mode B:
        // fires once; durability carried by U1's `· ASSESSMENT OPEN` sub-state).
        contentParts.push(
            wrapDirective(
                "ASSESSMENT CHECKPOINT. Metacognitive check-in. You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your whole context against that trajectory and the project's evolution — would refining what you hold strengthen your capacity for the work ahead? Continue working, manage now, or manage later.",
            ),
        )
        logger.info("Assessment checkpoint notice injected", {
            epoch: state.checkpointEpoch,
            stepCounter: state.assessmentStepCounter,
        })
        if (storedDelivery) {
            notice.checkpointAnnouncedEpoch = state.checkpointEpoch
            const epoch = state.checkpointEpoch
            if (storedKey && responseID) shown.push(() => {
                if (!state.assessmentCheckpointActive || state.checkpointEpoch !== epoch) return
                notice.checkpoint = { key: storedKey, firstResponseID: null, requestOnly: false, epoch }
                rememberNoticeKey(state, "checkpoint", storedKey, responseID)
            })
        }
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

    // === RESET ELEVATION ENDED WITHOUT COMPLETING (CP-ctx-065 §6, §8.6; CP-038 QF-4) ===
    // Set this preparation by the first-presentation check or the invoker reconciliation
    // (`reset-carrier.ts`), which already cleared the grants and staged operations and decided
    // the phase; this only reports it. Any close notice and this preparation's overflow directive
    // follow from that decision below. The transform clears the record after this build.
    const resetEnd = state.resetEndThisPreparation
    if (resetEnd) {
        contentParts.push(
            wrapDirective(
                resetEnd.cause === "invoker-gone"
                    ? RESET_INVOKER_GONE_TEXT
                    : RESET_NOT_PRESENTED_TEXT,
            ),
        )
        logger.info("Reset elevation disclosure injected", { cause: resetEnd.cause })
    }

    // === RESET AVAILABILITY NOTICE (E.12) — ONE-SHOT (§13.5.2) ===
    // Injected once when trigger criteria are met at a management-triggering event.
    // mode-optimize: after capacity-triggered management, at next capacity or assessment trigger.
    // mode-cyclic: when managementCycleCount >= cyclicTriggerCount, at management entry.
    // Firing condition is isResetNoticeDue (shared with the status-injection event predicate
    // above, so the status line always accompanies this notice).
    // CP-ctx-065 §6: never beside a "Reset inactive" disclosure - an availability invitation in
    // the same notice invites an immediate retry into the same failure. The latch stays unset, so
    // the notice keeps its ordinary later trigger.
    if (!resetEnd && resetNoticeDue) {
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
                `IN-SESSION RESET AVAILABLE. Capacity-conditioned management has applied in this session, which makes \`icm-cmd reset\` (Bash CLI) available: one management phase for deep re-curation of your whole context — tool-name and step protection are lifted; how you manage is otherwise exactly as configured. Availability is mechanical; it does not establish that reset is warranted. Weigh it against continuing ordinary management and against carrying the work to a fresh session. Entered under capacity pressure, reset persists until your management recovers capacity below the capacity-threshold. If you proceed, persist state-worthy understanding first — then enter with \`icm-cmd reset\`; entry requires an empty management queue.`,
            ),
        )
        const recordResetNoticeShown = () => {
            state.resetNoticeShown = true
            markPersistPending(state, "reset-notice-shown-e12")
        }
        if (storedDelivery) {
            shown.push(recordResetNoticeShown)
            remember("reset")
        }
        else recordResetNoticeShown()
        // Own flag-set (CP A1): E.12 is OUTSIDE the cooldown block and reachable on a
        // non-flushing step (e.g. an assessment-checkpoint step), so the cooldown-block
        // flag would miss it — leaving DD-3's anti-re-injection guarantee a reachable hole.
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
            // state, and Tier 0 requires an EMPTY queue — so nothing should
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

            // H6 cycle accounting and shared exit cleanup also govern compact's empty close.
            const cycleCount = closeOrdinaryManagementPhase(state)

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
        if (state.managementPhaseEntryThisStep || (notice.managementRestatement && state.contextAwareness.managementPhaseActive)) {
            const entryCycleN = state.contextAwareness.managementCycleCount + 1
            if (state.phaseReason === "overflow" && state.managementPhaseEntryThisStep) {
                contentParts.push(wrapDirective(buildOverflowDirectiveText(state, config, delivery)))
                overflowDirectiveEmitted = true
            } else {
                const capacityLabel =
                    state.phaseReason === "capacity-threshold" ? " — capacity" : ""
                const taskFoldLine = semanticToolInList(config.tools.compress.protectedTools, "task")
                    ? ""
                    : TASK_FOLD_LINE
                const promoteClause = config.contextAwareness.promotion.enabled
                    ? ", promoting anything protected you *determined* needs to be refined"
                    : ""
                contentParts.push(
                    wrapDirective(
                        `MANAGEMENT PHASE · cycle ${entryCycleN}${capacityLabel}. Management tools are licensed; \`<context-topology>\` reports what your context holds and \`icm-cmd enumerate\` names its occurrences — compress additionally reaches message ranges.${taskFoldLine} You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your whole context, from your earlier summaries and older finished material to your latest work, against that trajectory and the project's evolution, then reconcile what should be refined against what is eligible${promoteClause}; choose by reach and manage in conservation order, refining what you hold${state.resolvedMode === "compact" ? " through **Structured Context Renewal**" : ""} to strengthen your capacity for the work ahead.`,
                    ),
                )
            }
        }

        if (state.overflowEventThisStep && !overflowDirectiveEmitted) {
            contentParts.push(wrapDirective(buildOverflowDirectiveText(state, config, delivery)))
        }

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
    if (phaseIndicator && (!storedDelivery || notice.phaseLine !== phaseIndicator || notice.restartPhaseDue)) {
        u1Parts.push(phaseIndicator)
        if (storedDelivery) remember("phase")
    }
    if (storedDelivery) {
        notice.phaseLine = phaseIndicator
        if ((state.managementPhaseEntryThisStep || notice.managementRestatement) && state.contextAwareness.managementPhaseActive) {
            if (storedKey && responseID) shown.push(() => {
                if (!state.contextAwareness.managementPhaseActive) return
                notice.management = { key: storedKey, firstResponseID: null, requestOnly: false }
                rememberNoticeKey(state, "management", storedKey, responseID)
            })
            notice.footer = undefined
            notice.footerStored = false
        }
    }
    // §3.3's fixed carrier order is phase indicator, figure, topology, queue line, footer. The
    // figure (B) has moved into the carrier and the queue line (E) followed it there, so the
    // whole order is now carrier-local. `carrierFigure` was decided beside its build above -
    // never re-derived here, because a second `buildContextStatus` call would drop the notice
    // text the first one produced.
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
    // CP-ctx-047 §3.2 - management carries it every step; an assessment checkpoint carries the
    // U-5 variant when `topologyAtCheckpoint` is enabled. WHICH variant was built is decided by
    // the build gate in `hooks.ts`; this gate only decides whether a built block is carried, so
    // a caller that supplies no block still gets nothing (the adapter suite's negative control).
    if (
        topologyBlock &&
        (!storedDelivery || state.managementPhaseEntryThisStep || notice.managementRestatement || appliedTransformation || checkpointNoticeDue) &&
        (state.contextAwareness.managementPhaseActive || state.assessmentCheckpointActive)
    ) {
        u1Parts.push(topologyBlock)
    }
    // CP-ctx-060 BLOCK 22 — the U1 queue status line is DELETED entire: the function and this
    // guarded push together. It was the highest-recurrence item in either census, re-injecting on
    // EVERY management step with a staged queue, as ordinary uncached input. Both halves failed
    // their own test. The command tail was method with a standing home that renders
    // unconditionally (`system.md:32`, `:72` — both outside every conditional tag). The totals
    // were not ICM measuring something the agent cannot see: `opCount` counts the agent's own
    // staging calls and `plannedTotal` sums the planned figures THOSE CALLS ALREADY RETURNED,
    // re-derived and re-sent on every subsequent step — variation is not novelty. The moment of
    // need is already named by `execute-management`'s own description ("review the plan your queue
    // holds"), which arrives exactly when review is due, from the surface being used. The figures
    // keep their single home in the staging result (`queue-result.ts`, BLOCK 30).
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
                active!,
                regionEvidenceReadFailed,
                enabledBodyOps,
                regionInput,
            ),
        })
        const footerChanged = notice.footer !== starvationFooter
        if (starvationFooter && (!storedDelivery || state.managementPhaseEntryThisStep || footerChanged)) {
            u1Parts.push(starvationFooter)
            if (storedDelivery) {
                shown.push(() => { notice.footerStored = true })
                remember("footer")
            }
        } else if (storedDelivery && footerChanged && (notice.footerStored || notice.footerRestatement) && starvationFooter === null) {
            const clearing = buildStarvationClearingLine(enabledBodyOps)
            if (clearing) u1Parts.push(clearing)
            shown.push(() => { notice.footerStored = false })
            remember("footer")
        }
        if (storedDelivery) notice.footer = starvationFooter
    } else if (storedDelivery) {
        notice.footer = undefined
        notice.footerStored = false
    }
    // Restatement is this preparation's event, not a retry obligation or pending-outcome ledger.
    notice.checkpointRestatement = false
    notice.managementRestatement = false
    notice.footerRestatement = false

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

    // Every block assembled above goes through this ONE composer. It is intentionally not a
    // list of selected notice types: reset disclosure and accounting qualifiers added by other
    // streams flow through exactly the same U1/U2 order without special cases.
    if (storedDelivery) {
        // CP-ctx-094 C-2: while a staged queue still stands (after this composition's own phase close, which can
        // discard it), a bare figure is omitted and a status carrying a threshold sentence is labelled with its age
        // (`labelStagedQueueStatus`). A draft composed for request-only delivery that a retry then stores takes the
        // same form where it is captured (`host/v2/request-driver.ts`, `stagedQueueStoredForm`).
        if (statusText && state.stagedOps.length > 0) {
            const replacement = statusBare ? null : labelStagedQueueStatus(statusText)
            for (const parts of [u1Parts, u2Parts]) {
                const at = parts.indexOf(statusText)
                if (at < 0) continue
                if (replacement === null) parts.splice(at, 1)
                else parts[at] = replacement
            }
            if (replacement === null) {
                logger.debug("Context status omitted while a staged queue stands", { status: statusText, staged: state.stagedOps.length })
                if (u1Parts.length === 0 && u2Parts.length === 0) return
            }
        }
        return composeStoredNotice(state, u1Parts, u2Parts, shown)
    }

    if (nativeTail) {
        nativeTail([u1Parts, u2Parts].filter((parts) => parts.length).map((parts) => "\n" + parts.join("\n")))
        recordRequestOnlyPresentation(state)
        return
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
    // neither is still decided entirely by the event predicate and the byte-stable bucket -
    // but NOT for the cache reason this comment used to give. Breakpoints land on durable
    // messages because OpenCode excludes ephemeral ones from selection (grounding 6.6), so
    // U2's absence protects no breakpoint; cadence is a fresh-input cost, not cache safety.
    const operations: RequestTailOperation[] = []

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
    recordRequestOnlyPresentation(state)
}
