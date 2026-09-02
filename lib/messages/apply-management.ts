import type { CompressSummary, DerivedCompressionView, SessionState, WithParts } from "../state"
import {
    composeCompressionJournal,
    deriveCompressionSnapshot,
    deriveCompressionView,
    legacyOmitFloor,
} from "../state/compress-journal"
import type { CompressionSnapshot, CompressionSuppressionEvent } from "../state/compress-journal"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { buildRawMessageIndex, commitSurvives } from "./active-representation"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { isNativelyCompacted, getLastUserMessage } from "../shared-utils"
import { collectMessageContents } from "../token-utils"
import { resolveStepOverflowCounter } from "./overflow-protection"
// Fix 3: COMPRESS_SUMMARY_PREFIX no longer needed here — prefix stored at creation time in compress.ts
import { createSyntheticUserMessage, generateStableId, isIgnoredUserMessage } from "./utils"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { asyncRegionWithholdingView, canonicalRegionWriteFor, classifyAsyncCallbacks } from "./async-task-return"
import type { AsyncCallbackClassificationMap, AsyncRegionKey } from "./async-task-return"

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
): CompressionSnapshot => {
    // CQ-11: rendering derives from CJ-1 survival-filtered replay, not from flat state.
    // `compressSummaries` is a bridge/cache and the journal is authority. After CP-ctx-051 B2,
    // queue commits no longer write `manage.messageIds`; its remaining read is compatibility
    // input for unmarked sidecars until A2 converts and deletes it.
    //
    // `composeCompressionJournal` is what makes that true now that bind writes exact
    // records: it returns the real records, plus the v3 bridge for blocks that predate any
    // record. That residue is no longer "restored sidecar state" — the journals persist
    // and a v4 restore carries its journal directly, while a pre-v4 file is migration-
    // converted before it ever reaches rendering — so what the bridge now covers is anything
    // created before the first bind, plus whatever that conversion left flat. A block
    // covered by a real record is EXCLUDED from the bridge, or the graph would carry a
    // duplicate `createdBlockId` and CJ-4 would fail closed on it.
    //
    // With no records the composition is exactly the old bridge, so pre-bind behaviour is
    // unchanged — which is what the differential fixtures assert.
    const speculative = options.speculative === true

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
                : computeSuppressionCharge(state, config, messages, raw, compressionView)
    }

    filterCompressedRanges(state, logger, messages, compressionView)
    removeManagedFullTools(state, logger, messages)
    applyExtractDistillReplacements(state, logger, messages)
    removeManagedToolOutputs(state, logger, messages)
    removeManagedToolInputs(state, logger, messages)
    removeManagedToolErrors(state, logger, messages)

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
        )
    }
    return compressionSnapshot
}

type ApplyManagementOptions =
    | {
          speculative: true
          speculativeOmissionOverlay: ReadonlySet<string>
          preManagementClassifications?: AsyncCallbackClassificationMap
      }
    | {
          speculative?: false
          speculativeOmissionOverlay?: never
          preManagementClassifications?: AsyncCallbackClassificationMap
      }

/**
 * CP-ctx-051 §4.4 — derive one stack-scoped view at an authoritative boundary.
 *
 * This wrapper single-homes the live-state/raw binding shared by the pre-accounting boundary,
 * authoritative rendering and command-local consumers. The pure kernel remains responsible for
 * replay and certification; this function only supplies current state, raw and commit survival.
 */
export function deriveCurrentCompressionSnapshot(
    state: SessionState,
    messages: WithParts[],
    mode: "certifying" | "non-certifying" = "certifying",
): CompressionSnapshot {
    const raw = buildRawMessageIndex(messages)
    return deriveCompressionSnapshot({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: (commit) =>
            commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        mode,
        alreadyWarnedBlockIds: state.unrenderableBlocksWarned,
    })
}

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
 * One compatibility residue remains until A2: `legacyOmitFloor` still unions flat IDs restored
 * from an unmarked sidecar, so an exact omission mirrored by a PRE-B2 build can remain omitted
 * until DD-12 conversion classifies and drops that input. B2 stops creating new mirrors; it does
 * not pretend already-persisted ones have been converted. The floor is computed ONCE below and
 * passed unchanged into every re-derive. The operator warning stays grade-neutral across this
 * transition; after A2, only the legacy-grade residual remains.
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
): number {
    const counter = resolveStepOverflowCounter(state, config, messages)
    const counterfactual = deriveCompressionView({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        enforceRenderability: false,
    })

    let charge = 0

    // A predecessor the suppressed record had consumed renders again — the dominant term, and
    // the one the sealed case is made of (25,601 o200k tokens as the fixture landed; the audit
    // that found it measured 23,999 on its own probe). Filtering reuses "the skip IS the undo",
    // so consumption is undone along with the record.
    for (const [blockId, summary] of rendered.activeBlocks) {
        if (counterfactual.activeBlocks.has(blockId)) continue
        charge += counter.count(summary.summary)
    }

    // Source messages that render again. INERT TODAY and written anyway: while the flat omit
    // floor outlives the record (`legacyOmitFloor`'s union), a filtered record's omissions stay
    // in the floor and nothing returns, so this loop finds nothing. §15 step 9 changes that,
    // and a charge that silently under-counted from the day the floor was demoted would be far
    // harder to find than one written correctly now. Same discipline, and the same reason, as
    // the restoration loop in `computeJournalReconciliation`.
    for (const messageId of counterfactual.omittedMessageIds) {
        if (rendered.omittedMessageIds.has(messageId)) continue
        const msg = raw.messagesById.get(messageId) as WithParts | undefined
        if (!msg) continue // absent from raw contributes nothing to the next request
        if (isNativelyCompacted(state, msg)) continue
        if (msg.info.role === "user" && isIgnoredUserMessage(msg)) continue
        charge += counter.countBatch(collectMessageContents(msg))
    }

    return charge
}

const removeManagedFullTools = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    const messagesToRemove: string[] = []

    for (const msg of messages) {
        if (isNativelyCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const partsToRemove: string[] = []

        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            if (part.tool !== "edit" && part.tool !== "write") {
                continue
            }

            partsToRemove.push(part.callID)
        }

        if (partsToRemove.length === 0) {
            continue
        }

        msg.parts = parts.filter(
            (part) => part.type !== "tool" || !partsToRemove.includes(part.callID),
        )

        if (msg.parts.length === 0) {
            messagesToRemove.push(msg.info.id)
        }
    }

    if (messagesToRemove.length > 0) {
        const result = messages.filter((msg) => !messagesToRemove.includes(msg.info.id))
        messages.length = 0
        messages.push(...result)
    }
}

/**
 * Apply extract-distill in-place replacements.
 * Runs BEFORE removeManagedToolOutputs so that extract-distilled items get their replacement
 * content while removeManagedToolOutputs skips them (via extractDistillReplacements check).
 */
const applyExtractDistillReplacements = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): void => {
    if (state.extractDistillReplacements.size === 0) {
        return
    }

    for (const msg of messages) {
        if (isNativelyCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!part.callID || !state.extractDistillReplacements.has(part.callID)) {
                continue
            }
            if (part.state.status !== "completed") {
                continue
            }

            part.state.output = state.extractDistillReplacements.get(part.callID)!
        }
    }
}

const removeManagedToolOutputs = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    for (const msg of messages) {
        if (isNativelyCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            // Skip extract-distilled items — their replacement was applied by
            // applyExtractDistillReplacements() earlier in the pipeline
            if (state.extractDistillReplacements.has(part.callID)) {
                continue
            }
            if (part.state.status !== "completed") {
                continue
            }
            if (part.tool === "question" || part.tool === "edit" || part.tool === "write") {
                continue
            }

            part.state.output = REMOVED_TOOL_OUTPUT_REPLACEMENT
        }
    }
}

const removeManagedToolInputs = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    for (const msg of messages) {
        if (isNativelyCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            if (part.state.status !== "completed") {
                continue
            }
            if (part.tool !== "question") {
                continue
            }

            if (part.state.input?.questions !== undefined) {
                part.state.input.questions = REMOVED_QUESTION_INPUT_REPLACEMENT
            }
        }
    }
}

const removeManagedToolErrors = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    for (const msg of messages) {
        if (isNativelyCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            if (part.state.status !== "error") {
                continue
            }

            // Remove all string inputs for errored tools
            const input = part.state.input
            if (input && typeof input === "object") {
                for (const key of Object.keys(input)) {
                    if (typeof input[key] === "string") {
                        input[key] = REMOVED_TOOL_ERROR_INPUT_REPLACEMENT
                    }
                }
            }
        }
    }
}

const filterCompressedRanges = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
    view: DerivedCompressionView,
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
                }
                continue
            }
            // Find user message for variant and as base for synthetic message
            const msgIndex = messages.indexOf(msg)
            const userMessage = getLastUserMessage(messages, msgIndex)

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
            continue
        }

        // Normal message, include it
        result.push(msg)
    }

    // Replace messages array contents
    messages.length = 0
    messages.push(...result)
}
