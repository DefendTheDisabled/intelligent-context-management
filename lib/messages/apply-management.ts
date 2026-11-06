import type {
    CommitBoundary,
    CompressSummary,
    DerivedCompressionView,
    RawMessageIndex,
    SessionState,
    WithParts,
} from "../state"
import {
    composeCompressionJournal,
    deriveCompressionView,
    legacyOmitFloor,
} from "../state/compress-journal"
import type { CompressionSnapshot, CompressionSuppressionEvent } from "../state/compress-journal"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { appliedCallInputRestorations, applyAppliedCallPlaceholders, buildRawMessageIndex, commitSurvives, deriveAppliedCallIndex } from "./active-representation"
import type { AppliedCallIndex } from "./active-representation"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { isNativelyCompacted, getCompressedBlockMetadataDonor } from "../shared-utils"
// CP-ctx-058 L5a fixes B2 — §5.4's guarded surface for the suppression charge's positive terms.
import { appliedCallCountingFor, degradedBatchTokens, degradedTokens, recordDegradation, tryCount, tryCountBatch } from "./overflow-currency"
import { collectMessageContents, observeAppliedCallFirstTransform, type OverflowTokenCounter } from "../token-utils"
import { replayedReasoningTokens, selectReplayedRequestModel } from "./replayed-reasoning"
import { resolveStepOverflowCounter, settleObsoleteWithholding } from "./overflow-protection"
// Fix 3: COMPRESS_SUMMARY_PREFIX no longer needed here — prefix stored at creation time in compress.ts
import { createSyntheticUserMessage, generateStableId, isIgnoredUserMessage } from "./utils"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { asyncRegionWithholdingView, canonicalRegionWriteFor, classifyAsyncCallbacks } from "./async-task-return"
import type { AsyncCallbackClassificationMap, AsyncRegionKey } from "./async-task-return"
import { materializeCandidateActiveTable, projectCandidateModelView } from "../state/output-authority-candidate-render"
import { deriveCurrentCompressionSnapshot } from "../state/current-compression"
export { deriveCurrentCompressionSnapshot } from "../state/current-compression"

const lastAppliedCallIndexes = new WeakMap<SessionState, AppliedCallIndex>()

// M4 fix: updated placeholder per SPEC §6.5
// Exported (CP-ICM-compress-accuracy-and-planning §1.3.6) so calculateTokensSaved values the
// removal delta as (output − stub) / (input − stub) instead of crediting the surviving input+wrapper.
//
// CP-038 §4.16: these bytes are now defined in `active-representation.ts` — the renderer
// depends on the algebra, not the reverse — and re-exported here so every existing importer
// (token-utils, prune-shared, tests) is unaffected. Byte-identity is a Do-No-Harm
// requirement, so there is exactly one definition rather than two that could drift.
export {
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
} from "./active-representation"

import {
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
} from "./active-representation"

export const applyManagement = (
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
    /**
     * `speculative` marks a valuation pass over a message SUBSET (the compress estimate's
     * clone) rather than the authoritative transform. It relaxes CJ-7's anchor fail-closed,
     * which is defined against the whole post-cleanup conversation; see
     * `deriveCompressionView`.
     *
     * `speculativeOmissionOverlay` is CP-ctx-051 §4.6's stack-scoped view of earlier staged
     * compress operations. It is required only for the speculative estimate and cannot be passed
     * to the authoritative render branch by type.
     *
     * `preManagementClassifications` is the transform's own correlation verdict, computed on the
     * line before this call and shared with `applyOverflowProtection` so ONE pass serves both
     * region consumers. Omitting it is correct, not degraded: the fallback below classifies at
     * the same pre-mutation point inside this function. It is a parameter only to spare the
     * second pass.
     */
    options: ApplyManagementOptions = {},
    declare?: import("../request-context").PresentationDeclare,
): CompressionSnapshot & {
    activeTable: import("../state/types").ActiveRepresentationTable
    resolveUnwithheldActive: () => import("../state/types").ActiveRepresentationTable
    resolveCurrentActive: () => import("../state/types").ActiveRepresentationTable
} => {
    // Rendering and public block reach share current graph replay plus per-block certification.
    // Historical summary bridging belongs exclusively to version-scoped migration, never here.
    const speculative = options.speculative === true
    const authoritative = !speculative && options.authoritative === true
    if (authoritative) observeAppliedCallFirstTransform(state, config)

    // CP-040 §4.5 (lane B5) — resolved BEFORE `filterCompressedRanges` rebuilds `messages` and
    // before the five mutators below rewrite part bodies in place.
    //
    // The region writer at the bottom of this function needs two different views and they stop
    // being the same conversation here. Classification and correlation must run over FRESH RAW —
    // the conversation as the host recorded it, including a Task-start stub the compression view
    // may omit from the rendered request — while the WRITE has to land in the post-filter array
    // the provider will actually see. Reusing the post-filter array for classification would make
    // a callback stop classifying because its correlated start was compressed away, which is a
    // rendered-view fact masquerading as a correlation fact.
    //
    // TWO FINISHED VALUES, NOT AN ARRAY, and that is this pass's repair. Lane B5 captured
    // `[...messages]`, which preserves message MEMBERSHIP but shares part objects — so
    // `removeManagedToolOutputs` and `applyExtractDistillReplacements` below wrote straight
    // through the "pre-filter" snapshot. An ordinary prune of the Task-start stub's own tool
    // output therefore broke correlation exactly as a compress of its message did, silently,
    // because `finalized` reads `state.output.startsWith(taskStartStubPrefix(...))` and `task` is
    // not among the `question | edit | write` tools that mutator skips. Resolving the CLASSIFI-
    // CATION here rather than an array to classify later removes the aliasing question instead of
    // answering it: a decided verdict cannot be written through, however the mutator set grows.
    // A deeper copy would work only for as long as it stayed deep enough.
    //
    // The compacted-ID set is the other half, and it is deliberately a `Set<string>` for the same
    // reason: it reads only `info.id`/`info.time.created`, which no mutator touches, but leaving
    // an array in scope is an invitation to read content off it later.
    //
    // Resolved conditionally: a session with no region revisions is every session until a region
    // op is executed, and it pays one `Object.keys` rather than a classification pass.
    const regionRevisionKeys = Object.keys(state.manage.regionRevisions)
    const preFilterClassifications =
        regionRevisionKeys.length > 0
            ? (options.preManagementClassifications ?? classifyAsyncCallbacks(messages))
            : null
    const preFilterCompactedMessageIds =
        regionRevisionKeys.length > 0 ? collectCompactedMessageIds(state, messages) : null
    const replaySnapshot = deriveCurrentCompressionSnapshot(
        state,
        messages,
        speculative ? "non-certifying" : "certifying",
        options.speculative === true ? options.speculativeSurvivalSource : undefined,
    )
    const compressionSnapshot =
        speculative && options.speculativeOmissionOverlay.size > 0
            ? {
                  ...replaySnapshot,
                  view: {
                      ...replaySnapshot.view,
                      omittedMessageIds: new Set([
                          ...replaySnapshot.view.omittedMessageIds,
                          ...options.speculativeOmissionOverlay,
                      ]),
                  },
              }
            : replaySnapshot
    const raw = compressionSnapshot.raw
    const compressionView = compressionSnapshot.view
    const suppressed = compressionSnapshot.suppressedBlockIds
    if (!speculative) state.renderSuppressedBlockIds = new Set(suppressed)
    const authority = state.outputAuthority
    const appliedCalls = config.tools?.settings?.appliedCallPlaceholders !== false
        ? options.appliedCallIndex ?? deriveAppliedCallIndex(authority, state.manage.regionRevisions, replaySnapshot.commitSurvives)
        : null
    // Resolve before filtering can remove a model-bearing user. Production and valuation
    // callers pass their already-bound counter; standalone raw callers use the same resolver.
    const overflowCounter = options.overflowCounter ??
        (suppressed.size > 0 || (appliedCalls?.size ?? 0) > 0 ? resolveStepOverflowCounter(state, config, messages) : undefined)
    if (!speculative && compressionSnapshot.suppressionEvents.length > 0) {
        reportCompressionSuppressions(
            state,
            logger,
            suppressed,
            compressionSnapshot.suppressionEvents,
        )
    }

    // §9.4 F-17×B-1 — suppression is an ACCOUNTING EVENT, and this is the only place its
    // outcome is known. The survival pass that produced `growthCharge` ran before this and
    // keys purely on commit survival, so it cannot see a record that survives replay and is
    // then filtered at render.
    //
    // Never on a speculative pass: that one values a message SUBSET (the compress estimate's
    // clone) and relaxes renderability, so anything it "suppressed" is an artefact of the
    // subset rather than a fact about the next request. Writing from it would charge the real
    // projection for a valuation the real view never sees.
    if (!speculative) {
        state.overflowBoundEffects.suppressionCharge =
            suppressed.size === 0
                ? 0
                : computeSuppressionCharge(state, config, messages, raw, compressionView, suppressed, overflowCounter!)
    }

    const compactedCallIds = new Set<string>()
    for (const [callId, location] of raw.toolsByCallId) {
        const parent = raw.messagesById.get(location.parentMessageId)
        if (parent && isNativelyCompacted(state, parent as WithParts)) compactedCallIds.add(callId)
    }
    const materialization = {
        raw,
        targetCallIds: raw.orderedToolCallIds,
        state: authority.outputs,
        compressionView,
        withholdingView: { withheldCallIds: state.overflowWithheldCallIds, storageOnlyCallIds: new Set<string>() },
        nativeCompactionView: { compactedCallIds },
    }
    // Same post-queue raw/graph snapshot, different withholding policy. No replay over the
    // rendered array; no table retained across requests or a subsequent authority install.
    const materializeUnwithheld = () => materializeCandidateActiveTable({
        ...materialization,
        withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() },
    }, computeOrderedPartIdsFingerprint, replaySnapshot.commitSurvives)
    // Gate C re-audit R4 — settle obsolete withholding BEFORE the table the projection renders
    // from is built, so an output that became ordinarily managed while withheld renders its
    // managed canonical form rather than host raw. `settleObsoleteWithholding` carries the full
    // rationale; the ordering IS the fix, because withholding outranks the revision in AM-5 and
    // the reapply walk that owns the clear runs after projection. Never on the speculative
    // valuation pass: that one prices a message SUBSET and must not mutate the live registry.
    let unwithheld = !speculative && state.overflowWithheldCallIds.size > 0
        ? materializeUnwithheld()
        : undefined
    if (unwithheld) settleObsoleteWithholding(state, unwithheld)
    // Reuse rather than rebuild when settlement emptied the registry: `materialization` now
    // carries the same two empty withholding sets `materializeUnwithheld` supplies, so the two
    // tables are built from identical inputs.
    const active = unwithheld && state.overflowWithheldCallIds.size === 0
        ? unwithheld
        : materializeCandidateActiveTable(materialization, computeOrderedPartIdsFingerprint, replaySnapshot.commitSurvives)
    if (unwithheld === undefined && state.overflowWithheldCallIds.size === 0) unwithheld = active
    const resolveUnwithheldActive = () => {
        if (state.outputAuthority !== authority) throw new Error("Output authority changed after render snapshot")
        return unwithheld ??= materializeUnwithheld()
    }
    // CP-ctx-047 S3 - the same graph under the withholding registry AS IT STANDS AT CALL TIME.
    // `active` above was materialized from that registry as it stood BEFORE
    // `applyOverflowProtection` ran, and overflow both withholds and clears. A consumer that
    // observes the POST-overflow transcript therefore pairs a withholding notice with the
    // representation its body had before it was withheld - the notice is measured (the census
    // walks the presented array) but attributed as a live, body-protected output, which is
    // exactly the "withheld notice has no live body" contract inverted.
    //
    // Reads `state.overflowWithheldCallIds` HERE rather than through the captured
    // `materialization`, so correctness does not rest on overflow mutating that set in place
    // rather than replacing it. That aliasing happens to hold today; it is not a premise worth
    // depending on silently.
    //
    // Deliberately NOT memoized. `unwithheld` may cache because its policy is constant (nothing
    // withheld); this one's answer changes with the registry, so a cached table would reintroduce
    // the staleness it exists to remove.
    const resolveCurrentActive = () => {
        if (state.outputAuthority !== authority) throw new Error("Output authority changed after render snapshot")
        return materializeCandidateActiveTable({
            ...materialization,
            withholdingView: {
                withheldCallIds: state.overflowWithheldCallIds,
                storageOnlyCallIds: new Set<string>(),
            },
        }, computeOrderedPartIdsFingerprint, replaySnapshot.commitSurvives)
    }
    filterCompressedRanges(state, logger, messages, compressionView, declare)
    const canonical = projectCandidateModelView(messages, active, compressionView.omittedMessageIds, declare)
    // Projection already deep-copies addressed raw/replacement tool parts. Complete mutable
    // ownership for its borrowed tool arms here, paying only for those remaining subtrees.
    // Text containers are detached for the downstream region/presentation writers.
    messages.splice(0, messages.length, ...canonical.map((message) => ({
        ...message,
        parts: message.parts.map((part) => part.type === "tool"
            ? !active.has(part.callID) || active.get(part.callID)?.kind === "external-bodyless" ? structuredClone(part) : part
            : { ...part }),
    })) as WithParts[])

    if (preFilterClassifications && preFilterCompactedMessageIds) {
        writeCanonicalAsyncRegions(
            state,
            logger,
            messages,
            raw,
            compressionView,
            preFilterClassifications,
            preFilterCompactedMessageIds,
            regionRevisionKeys,
            replaySnapshot.commitSurvives,
            declare,
        )
    }
    if (appliedCalls) {
        const index = appliedCalls
        const totals = index.size > 0
            ? applyAppliedCallPlaceholders(messages, index, suppressed, appliedCallCountingFor(state, overflowCounter!), declare)
            : { calls: 0, fields: 0, charsReplaced: 0 }
        if (authoritative) {
            const previous = lastAppliedCallIndexes.get(state)
            const changed = previous ? previous.size !== index.size || [...index].some(([key, entry]) => {
                const old = previous.get(key)
                return !old || old.compressBlockId !== entry.compressBlockId ||
                    old.distillRevisionCount !== entry.distillRevisionCount ||
                    old.distillProducts.some((text, i) => text !== entry.distillProducts[i])
            }) : index.size > 0
            if (changed) logger.debug("Applied-call placeholders", totals)
            lastAppliedCallIndexes.set(state, index)
        }
    }
    return { ...compressionSnapshot, activeTable: active, resolveUnwithheldActive, resolveCurrentActive }
}

type ApplyManagementOptions = {
    /** Always derived over authoritative raw, including on a subset valuation. */
    appliedCallIndex?: AppliedCallIndex
    /** Bound before any message mutation, shared with this step's projection. */
    overflowCounter?: OverflowTokenCounter
    /** Only the real request transform may announce an index change or observe startup. */
    authoritative?: boolean
} & (
    | {
          speculative: true
          speculativeOmissionOverlay: ReadonlySet<string>
          /**
           * The authoritative transcript this subset was taken from, REQUIRED rather than
           * optional so a speculative caller cannot silently key commit survival on its own
           * subset (Gate C B1). Survival asks whether an operation's executor still exists;
           * that question has no answer inside a clone of the messages being removed.
           */
          speculativeSurvivalSource: WithParts[] | RawMessageIndex
          preManagementClassifications?: AsyncCallbackClassificationMap
       }
    | {
          speculative?: false
          speculativeOmissionOverlay?: never
          speculativeSurvivalSource?: never
          preManagementClassifications?: AsyncCallbackClassificationMap
       })

/**
 * The pre-filter natively-compacted message IDs, resolved at the same point as the correlation
 * verdict. Membership and `info.time.created` are all this reads — no mutator writes either — but
 * it is materialised as a set rather than left as an array so no later reader can take CONTENT
 * off a "pre-management" array that no longer holds any.
 */
const collectCompactedMessageIds = (state: SessionState, messages: WithParts[]): ReadonlySet<string> => {
    const ids = new Set<string>()
    for (const message of messages) {
        if (isNativelyCompacted(state, message)) ids.add(message.info.id)
    }
    return ids
}



/**
 * CP-040 §4.5 / §3.5.2 item 4 (lane B5) — THE CANONICAL ASYNC-REGION WRITER.
 *
 * WHAT THIS FIXES, stated plainly because every layer above it already believed it worked. The
 * five mutators above guard on `part.type === "tool"` and write only `part.state.output`. An
 * async callback region lives in the TEXT part of a synthetic user message, so before this
 * function a committed region revision changed NO BYTE of the outgoing request. Lane B3 measured
 * the consequence by mutation: with `compileQueue`'s region arm removed, a region prune compiled
 * `valid=true`, reported `finalSignedDelta=780`, and rendered `-780 tokens` — coherent at the
 * plan, accounting and display layers, and false against the request. That is why the proof this
 * lane owes is a BYTE assertion on the rendered array, not a plan-level or accounting-level one:
 * the phantom saving is invisible to both.
 *
 * ONE SUBSTITUTION RULE, ONE REGION (§4.5). The write is the complete canonical part —
 * `prefix + activeBody + suffix` — so the `<task id=… state=…>` opening line, both body tags and
 * the closing `</task>` survive byte-identical, and only the named region's interior changes. The
 * child SessionID therefore stays retrievable on the envelope's own `id` attribute, which is what
 * keeps a pruned callback recoverable. Everything interior goes, including a `task_evidence=`
 * line, a recovery sentence and a `<task_warning>` element — all three are inside the region.
 *
 * NO STORED OFFSETS, and none are needed. The envelope survives every body operation, so
 * `bodyStart`/`bodyEnd` are re-derived from the template against fresh raw on every transform.
 * That is also what makes the write safe under host history changing beneath it.
 *
 * FAIL CLOSED, VIA THE ONE GATE. Text is obtained only from `canonicalRegionWriteFor`, which
 * corroborates the durable record against a freshly derived witness — including the raw-text
 * hash — before it resolves anything. A record the present bytes contradict is QUARANTINED and
 * nothing is written; a record whose source is simply gone is dropped. Both leave the callback
 * rendering raw, which is the conservative direction: the failure mode is showing the agent more
 * than it last chose to keep, never presenting a stale managed body as current.
 *
 * BOTH QUEUE-APPLICATION PATHS ARE SERVED, and that is why the writer sits HERE rather than in
 * `execute-management`. A region revision can be installed by the agent's explicit
 * `execute-management` or autonomously by overflow preflight, and `applyManagement` runs after
 * both on every transform (`hooks.ts`: preflight → applyManagement → overflow projection). A fix
 * reaching only the explicit path is a defect this project has already paid for. Sitting before
 * the overflow projection also means overflow measures the MATERIALIZED region rather than the
 * raw body it no longer sends (§3.5.3).
 *
 * KNOWN IMPRECISION, on the speculative valuation path only, and it is about COMMITTED revisions.
 * `computeLiveRemoved` clones just the messages a compress would remove, so if that subset
 * excludes the correlated Task-start stub the callback does not classify, this writer does not
 * run on the clone, and the estimate prices that callback at raw. Bounded: it can only OVER-state
 * a compress saving for a callback that is both in range and separately revised, never
 * under-state one, and it never affects what is removed.
 *
 * THE STAGED-BUT-UNCOMMITTED SIBLING IS NOW CLOSED, and by a different mechanism — the earlier
 * note here predicted both would close together with lane B6's complete-text counting, and that
 * turned out to be wrong about this one. A staged region op cannot be closed by rendering,
 * because rendering is what the missing correlation blocks; `computeLiveRemoved` subtracts the
 * staged operation's own carried `beforeTokens − afterTokens` instead
 * (`compress.ts#stagedRegionCreditWithin`), which needs no classification. The imprecision above
 * survives precisely because a COMMITTED revision carries no such staged pair to subtract.
 */
const writeCanonicalAsyncRegions = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
    raw: ReturnType<typeof buildRawMessageIndex>,
    compressionView: DerivedCompressionView,
    classifications: AsyncCallbackClassificationMap,
    nativeCompactedMessageIds: ReadonlySet<string>,
    regionRevisionKeys: string[],
    /**
     * Gate C re-audit R1 — the AUTHORITATIVE commit-survival closure, from the same snapshot that
     * already supplies it to the synchronous active table. On the speculative valuation pass
     * `raw` is the clone of the messages a compress would REMOVE, so asking survival of it
     * declares every operation whose executor sits outside that subset dead. The callback then
     * materializes `raw` and `computeLiveRemoved` prices it at the host body an already-committed
     * region revision had replaced — crediting a compress with mass the request no longer
     * carries, in both currencies. B1 closed exactly this for synchronous outputs and this is its
     * remaining consumer.
     *
     * The subset stays the population rendered and counted; only the survival QUESTION widens.
     */
    commitSurvives: (commit: CommitBoundary) => boolean,
    declare?: import("../request-context").PresentationDeclare,
): void => {
    // Indexed over the POST-filter array on purpose: a callback whose message the compression
    // view omitted is not in `messages` at all, so there is no part to write and the lookup
    // correctly finds nothing. The materializer independently reports that case `bodyless`.
    const byId = new Map<string, WithParts>()
    for (const message of messages) byId.set(message.info.id, message)

    let written = 0
    let quarantined = 0
    const skipped: string[] = []

    for (const rawKey of regionRevisionKeys) {
        const key = rawKey as AsyncRegionKey
        const record = state.manage.regionEvidence[key]

        const result = canonicalRegionWriteFor({
            record,
            revisions: state.manage.regionRevisions[key],
            outcome: record?.target
                ? classifications.get(record.target.parentMessageId)
                : undefined,
            raw,
            compressionView,
            // Lane B7 — the real view, projected from ICM's own withholding state. It was a
            // hard-coded empty constant, which made the writer structurally unable to report a
            // withheld region `bodyless`: it would have gone on writing the raw interior of
            // content ICM had already withheld from the request.
            withholding: asyncRegionWithholdingView(state.overflowWithheldRegionKeys),
            nativeCompactedMessageIds,
            fingerprintOrderedPartIds: computeOrderedPartIdsFingerprint,
            commitSurvives,
        })

        if (result.kind === "skip") {
            if (result.reason === "quarantined") quarantined++
            skipped.push(result.reason)
            continue
        }

        const message = byId.get(result.target.parentMessageId)
        if (!message) continue

        const part = (message.parts ?? []).find(
            (candidate) => (candidate as { id?: string }).id === result.target.partId,
        ) as { type?: string; text?: string } | undefined
        if (!part || part.type !== "text") continue

        part.text = result.canonicalPartText
        declare?.([result.target.partId])
        written++
    }

    if (written > 0 || quarantined > 0) {
        // A quarantine is the alarming outcome and never folded into the skip total: it means
        // durable evidence disagreed with bytes that ARE present, which is a different fact from
        // a source that legitimately went away.
        logger.debug("Async callback regions rendered", {
            written,
            quarantined,
            skipped: skipped.length,
        })
    }
}

/**
 * CJ-7 fails closed on an unrenderable active block. F-17: that throw originates inside
 * `deriveCompressionView`, and `applyManagement` is called from the transform handler with no
 * catch open anywhere above it — so a single unrenderable block failed EVERY subsequent
 * provider request, indefinitely, with no in-session exit (`/icm reset` does not retire the
 * journals, `resetOnCompaction` is unreachable under this project's permanent
 * `compaction.auto=false`, and the agent cannot reach `icm-cmd` without a request succeeding
 * first). Recovery was out-of-band only.
 *
 * The remedy is per-block, never per-session: the pure `deriveCompressionSnapshot` kernel
 * suppresses the offending block and re-derives; this boundary owns the resulting effects.
 *
 * Retry is safe BY CONSTRUCTION, and that fact is what makes the kernel a loop rather than a
 * delicate unwind: `deriveCompressionView` runs before `filterCompressedRanges` and the five
 * mutators, so the throw is always PRE-MUTATION. Nothing partial has to be undone, and the
 * retry re-enters a function that has not touched `messages`.
 *
 * Suppression is per-step and unpersisted — the set is local to this call and re-derived from
 * raw on every transform — so a block whose anchor returns (a fork, a restore, ordinary host
 * behaviour) renders again on its own. That is the continuable-terminal property; persisting
 * it would convert a transient view condition into a durable mutation.
 *
 * Suppressing by FILTERING THE RECORD OUT rather than dropping it from the active map at the
 * end is deliberate: it reuses replay's existing "the skip IS the undo" semantics, so a
 * predecessor the suppressed record consumed becomes active again and can cover the region its
 * unrenderable successor no longer covers.
 *
 * THE NORMATIVE RESIDUAL IS GRADE-SPECIFIC (CP-ctx-051 §5.2-§5.3). Suppressing an exact record
 * removes both its summary and its record-local omissions, so its sources return unless native
 * compaction or independent authority still omits them. A legacy-grade record has no record-local
 * omission set: its sources remain in `legacyCompressedMessageIds`, whose attribution cannot
 * safely be subdivided when one legacy record is suppressed.
 *
 * The floor is computed ONCE below and passed unchanged into every re-derive. Unmarked v4-v6
 * sidecars are DD-12-converted at load, so an exact-owned compatibility duplicate does not
 * survive here unless conservative conversion deliberately made it legacy-grade.
 *
 * ONE CONSEQUENCE WORTH STATING, because it bounds what suppression can cost: with omissions
 * held by the floor, the view change is confined to summaries — the suppressed block's stops
 * rendering, and any predecessor it consumed starts again. No source message returns. That is
 * why the accounting seam this opens (a reactivated predecessor larger than its suppressed
 * successor) is bounded by summary size rather than by the compressed source behind it.
 *
 * Prevention (anchor-tolerance for legacy records in replay) was considered and NOT adopted:
 * it would contradict D-D/CJ-8's "a legacy record ... must never be skipped by replay", which
 * is settled design and not amendable from an implementation lane. The catch is also strictly
 * wider — it covers the two causes prevention could not reach, an empty/invalid stored summary
 * and an anchor collision (EX-2(ii)).
 */
function reportCompressionSuppressions(
    state: SessionState,
    logger: Logger,
    suppressed: ReadonlySet<number>,
    events: readonly CompressionSuppressionEvent[],
): void {
    // ERROR on the FIRST step this block fails, DEBUG on every step after. The pure kernel reads
    // the warned set but never changes it; this boundary logs every event before
    // `noteUnrenderableBlocks` records the successful step's first sightings.
    for (const event of events) {
        const report = event.firstSighting ? logger.error : logger.debug
        report.call(logger, "Compression block suppressed — unrenderable on the authoritative pass", {
            blockId: event.blockId,
            reason: event.reason,
            firstSighting: event.firstSighting,
        })
    }
    noteUnrenderableBlocks(state, logger, suppressed)
}

/** Queue newly-suppressed blocks for the operator channel, once per block per session. */
function noteUnrenderableBlocks(
    state: SessionState,
    logger: Logger,
    suppressed: ReadonlySet<number>,
): void {
    for (const blockId of suppressed) {
        if (state.unrenderableBlocksWarned.has(blockId)) continue
        state.unrenderableBlocksWarned.add(blockId)
        state.pendingUnrenderableBlockIds.push(blockId)
    }
    logger.debug("Compression view rendered with suppressed blocks", {
        suppressed: [...suppressed],
        pendingReport: state.pendingUnrenderableBlockIds.length,
    })
}

/**
 * §9.4 F-17×B-1 — value what suppression ADDED to the rendered view.
 *
 * The counterfactual is the view the survival pass valued: the whole journal with nothing
 * suppressed. `enforceRenderability: false` is what makes deriving it safe — an unrenderable
 * block is precisely the condition that made the authoritative pass throw, and this pass must
 * not fail closed on it. That flag is the same speculative-valuation mechanism CJ-7 already
 * uses for one predicate serving a certifying render and a non-certifying valuation; this is
 * the valuation side.
 *
 * The cost is one extra replay, and ONLY on a step that actually suppressed something — the
 * healthy path never reaches here.
 *
 * ASYMMETRIC BY RULE, matching the sibling term in `computeJournalReconciliation`: charge
 * everything suppression introduced, credit nothing it removed. The suppressed block's own
 * summary stops rendering, and that reduction is deliberately NOT credited — §9.5's
 * same-currency lower bound charges introduced content and credits only proven removal, and
 * crediting here would let an estimate lower the projection on the strength of a degraded
 * state the next request has not been measured in.
 */
function computeSuppressionCharge(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    raw: ReturnType<typeof buildRawMessageIndex>,
    rendered: DerivedCompressionView,
    suppressed: ReadonlySet<number>,
    counter: OverflowTokenCounter,
): number {
    const counterfactual = deriveCompressionView({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        enforceRenderability: false,
    })

    let charge = 0
    const requestModel = selectReplayedRequestModel(messages, state.requestContext?.servingModel)

    // A predecessor the suppressed record had consumed renders again — the dominant term, and
    // the one the sealed case is made of (25,601 o200k tokens as the fixture landed; the audit
    // that found it measured 23,999 on its own probe). Filtering reuses "the skip IS the undo",
    // so consumption is undone along with the record.
    for (const [blockId, summary] of rendered.activeBlocks) {
        if (counterfactual.activeBlocks.has(blockId)) continue
        // CP-ctx-058 L5a fixes B2 — render suppression is a POSITIVE restoration charge, guarded
        // under §5.4's growth row. ⚠ This corrects plan §7.21's "apply-management.ts needs no
        // edit": that finding was about the counter RESOLUTION (`computeSuppressionCharge` already
        // used the step's overflow counter, and still does) and it held. It said nothing
        // about the FAILURE POLICY, and an unguarded throw here escapes the request hook.
        const blockCharge = tryCount(counter, summary.summary)
        charge += blockCharge.ok
            ? blockCharge.value
            : degradedTokens(
                  state.overflowBoundEffects?.transaction,
                  "suppression-block-charge",
                  summary.summary,
              )
    }

    // Source messages restored by certification contribute growth as well as predecessor
    // blocks. A separate durable legacy floor can still keep a message omitted; only the
    // difference between this counterfactual and the certified current view is charged.
    const chargedWhole = new Set(rendered.omittedMessageIds)
    for (const messageId of counterfactual.omittedMessageIds) {
        if (rendered.omittedMessageIds.has(messageId)) continue
        const msg = raw.messagesById.get(messageId) as WithParts | undefined
        if (!msg) continue // absent from raw contributes nothing to the next request
        if (isNativelyCompacted(state, msg)) continue
        if (msg.info.role === "user" && isIgnoredUserMessage(msg)) continue
        chargedWhole.add(messageId)
        charge += replayedReasoningTokens(msg, requestModel, "addition")
        const restoredCharge = tryCountBatch(counter, collectMessageContents(msg))
        charge += restoredCharge.ok
            ? restoredCharge.value
            : degradedBatchTokens(
                  state.overflowBoundEffects?.transaction,
                  "suppression-restored-charge",
                  collectMessageContents(msg),
              )
    }

    if (config.tools?.settings?.appliedCallPlaceholders !== false) {
        const index = deriveAppliedCallIndex(state.outputAuthority, state.manage.regionRevisions,
            (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint))
        for (const pair of appliedCallInputRestorations(messages, index, index, chargedWhole, appliedCallCountingFor(state, counter), suppressed)) {
            const msg = pair.message
            if (isNativelyCompacted(state, msg) || (msg.info.role === "user" && isIgnoredUserMessage(msg))) continue
            const full = tryCount(counter, pair.full)
            const placeholder = tryCount(counter, pair.placeholdered)
            if (!placeholder.ok) recordDegradation(state.overflowBoundEffects?.transaction, "suppression-call-input-credit")
            charge += Math.max(0, (full.ok ? full.value : degradedTokens(
                state.overflowBoundEffects?.transaction, "suppression-call-input", pair.full,
            )) - (placeholder.ok ? placeholder.value : 0))
        }
    }
    return charge
}

const filterCompressedRanges = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
    view: DerivedCompressionView,
    declare?: import("../request-context").PresentationDeclare,
): void => {
    // EX-2(i) — NO early return on an empty omit set. A compress whose range yields zero
    // removable messages but at least one manageable tool output is legal, and arises
    // naturally when every parent in the range holds a protected part (the ordinary
    // delegation-heavy arc). Under the old gate such a compress allocated a block and stored
    // a summary that was then NEVER RENDERED. CQ-11 dissolves that structurally, so the
    // replay-driven renderer MUST NOT reintroduce a non-empty-flat-set precondition here.
    const omitted = view.omittedMessageIds
    if (omitted.size === 0 && view.activeBlocks.size === 0) {
        return
    }

    // EX-2(ii) — resolve by anchor through a map, not a `.find()` over an array. Two blocks
    // sharing an anchor previously collapsed silently because both resolved to the first;
    // `assertRenderable` has already failed closed on that case, so this map is unambiguous
    // by construction.
    const summaryByAnchor = new Map<string, CompressSummary>()
    for (const summary of view.activeBlocks.values()) {
        summaryByAnchor.set(summary.anchorMessageId, summary)
    }

    const result: WithParts[] = []

    for (const msg of messages) {
        const msgId = msg.info.id

        // Check if there's a summary to inject at this anchor point
        const summary = summaryByAnchor.get(msgId)
        if (summary && typeof summary.summary === "string" && summary.summary.length > 0) {
            const syntheticId = generateStableId("msg_icm_summary", summary.anchorMessageId)
            const alreadyInjected = messages.some((m) => m.info.id === syntheticId)
            if (alreadyInjected) {
                if (!omitted.has(msgId)) {
                    result.push(msg)
                } else {
                    declare?.([msgId])
                }
                continue
            }
            // Find user message for variant and as base for synthetic message.
            // CP-ctx-065 §4.3 (R25-01): when no turn-boundary user message precedes the anchor —
            // a range starting at SAMS's stored start state, before the first user message — the
            // donor is the anchor itself (a notice carries the fields) or the first turn-boundary
            // user message after it. Without that fallback the range vanished with no summary.
            const msgIndex = messages.indexOf(msg)
            const userMessage = getCompressedBlockMetadataDonor(messages, msgIndex)

            if (userMessage) {
                const userInfo = userMessage.info as UserMessage
                // Fix 3: prefix is already stored in summary.summary at creation time
                const summaryContent = summary.summary
                result.push(
                    createSyntheticUserMessage(
                        userMessage,
                        summaryContent,
                        userInfo.variant,
                        summary.anchorMessageId,
                    ),
                )
                declare?.([syntheticId])

                logger.info("Injected compress summary", {
                    anchorMessageId: msgId,
                    summaryLength: summary.summary.length,
                })
            } else {
                logger.warn("No user message found for compress summary", {
                    anchorMessageId: msgId,
                })
            }
        }

        // Skip messages the derived view omits (CJ-1 replay ∪ the CJ-8 legacy floor).
        if (omitted.has(msgId)) {
            declare?.([msgId])
            continue
        }

        // Normal message, include it
        result.push(msg)
    }

    // Replace messages array contents
    messages.length = 0
    messages.push(...result)
}
