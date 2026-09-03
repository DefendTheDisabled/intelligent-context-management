import type { ActiveOutput, ActiveRepresentationTable, SessionState, WithParts } from "../state"
import {
    buildRawMessageIndex,
    commitSurvives,
    materializeActiveOutput,
    resolveTargetIdentity,
} from "./active-representation"
import type {
    ActiveAsyncRegion,
    AsyncCallbackClassificationMap,
    AsyncCallbackRegionTag,
    AsyncRegionJournal,
    AsyncRegionResolution,
    AsyncRegionRevision,
    AsyncRegionTargetEvidenceStore,
    AsyncRegionWithholdingView,
    PersistenceMembershipEvidence,
} from "./async-task-return"
import {
    asyncRegionWithholdingView,
    classifyAsyncCallbacks,
    isClassifiedAsyncCallback,
    materializeActiveAsyncRegion,
    resolveAsyncRegion,
} from "./async-task-return"
import type { DerivedCompressionView } from "../state"
import { classifyCompoundRefFragment } from "../ref-grammar"
import { parseCompoundRef } from "./utils"
import {
    composeCompressionJournal,
    deriveCompressionView,
    legacyOmitFloor,
} from "../state/compress-journal"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { isNativelyCompacted } from "../shared-utils"

/**
 * CP-038 §15 step 9, consumer half — the ONE place a management tool asks §2.13 "what is
 * this occurrence now?" so §2.11's `classifyOperation` can answer "may I operate on it?".
 *
 * §2.11 is explicit that this is not optional: *"Result/error templates, stats, and commit
 * all consume this one enum."* Before this module the templates had no matrix to derive
 * from — `distill.ts` collapsed six causes into one `Invalid ref:` string and
 * `prune-shared.ts` never inspected form or status at all — so §4.15.6's per-ref causes
 * were not merely unwritten, they were **underivable**. That is why this lands with the
 * templates rather than after them.
 *
 * ## Source completeness, stated rather than implied
 *
 * `bind.ts`'s `buildCompileAddressView` declines to assemble a `MaterializationSnapshot`
 * because two of its views "have no complete source in current state", and warns against a
 * production surface that "LOOKS authoritative while being partly fabricated". That warning
 * is honoured here by naming each view's source and its completeness:
 *
 * - `compressionView`   — COMPLETE. Journal replay, exactly as `applyManagement` derives it.
 * - `withheldCallIds`   — COMPLETE. `state.overflowWithheldCallIds` is the whole of ICM's
 *                         own withholding record.
 * - `compactedCallIds`  — COMPLETE by this codebase's own definition of native compaction:
 *                         `isNativelyCompacted(state, parent)`, the identical predicate the
 *                         tool cache, overflow scan, token accounting and renderer use.
 * - `storageOnlyCallIds`— **EMPTY. No source exists.** This is the one genuine gap, and it
 *                         is safe in one direction only, which is why it is acceptable
 *                         here: an empty set can only ever *under*-report `bodyless`, never
 *                         fabricate a reject. An occurrence that should have resolved
 *                         `external-bodyless{storage-only}` instead resolves to whatever it
 *                         resolves to today — the classification this build already gives
 *                         it. No agent is told something false; at worst one is not told
 *                         something true. A fabricated reject would be the opposite trade
 *                         and is not made anywhere in this module.
 *
 * When a storage-only source lands, populate it here and nowhere else; every consumer of
 * this view inherits it without change.
 */
export function buildManagementActiveView(
    state: SessionState,
    messages: WithParts[],
    callIDs: Iterable<string>,
): ActiveRepresentationTable {
    // AM-7: one fresh raw index per tool call, never a per-target whole-session rescan.
    const raw = buildRawMessageIndex(messages)

    const compressionView = deriveCompressionView({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        // The authoritative transform (`applyManagement`) is where CJ-7's anchor
        // fail-closed belongs and where it still runs. A tool asking "what form does THIS
        // occurrence have" is not certifying the compression graph, and letting an
        // unrelated unrenderable block abort a prune would convert a rendering fault into
        // a management outage without protecting anything.
        enforceRenderability: false,
    })

    const compactedCallIds = new Set<string>()
    for (const [callID, located] of raw.toolsByCallId) {
        const parent = raw.messagesById.get(located.parentMessageId)
        if (parent && isNativelyCompacted(state, parent as WithParts)) compactedCallIds.add(callID)
    }

    const table = new Map<string, ActiveOutput>()
    for (const callID of callIDs) {
        if (table.has(callID)) continue
        table.set(
            callID,
            // Deliberately NOT wrapped in try/catch. `MalformedJournalError` means persisted
            // state is corrupt, and §2.9 requires ICM to fail closed rather than proceed on
            // a model it knows is wrong. Both tools already surface a thrown error as a tool
            // failure carrying that message, which is the fail-closed signal; inventing an
            // agent-facing string for an unreachable corrupt-state path would add vocabulary
            // for a branch that should never fire.
            materializeActiveOutput({
                identity: resolveTargetIdentity(raw, callID),
                journal: state.manage.revisions[callID],
                snapshot: {
                    raw,
                    compressionView,
                    withholdingView: {
                        withheldCallIds: state.overflowWithheldCallIds,
                        storageOnlyCallIds: EMPTY_CALL_IDS,
                    },
                    nativeCompactionView: { compactedCallIds },
                },
                fingerprintOrderedPartIds: computeOrderedPartIdsFingerprint,
            }),
        )
    }
    return table
}

const EMPTY_CALL_IDS: ReadonlySet<string> = new Set<string>()

/**
 * CP-040 §3.5.1 — the addressability gate's evidence, and where its discriminating power
 * actually comes from.
 *
 * §3.1.2 rule 2 requires POSITIVE evidence that the host recorded a candidate's MessageID and
 * PartID before ICM offers to mutate it, and ends *"This document states the requirement; it
 * does not design the storage API that satisfies it."* B1 therefore made the evidence a required
 * resolver parameter and warned that satisfying it with `() => true` would be a vacuous gate.
 *
 * THE EVIDENCE IS THE ARRAY'S PROVENANCE, NOT THIS FUNCTION'S BODY. Every management tool
 * obtains its messages from `client.session.messages({ path: { id: sessionId } })`. That is a
 * DATABASE READ, verified at source rather than assumed: the HTTP handler calls
 * `SessionError.mapStorageNotFound(session.messages(...))`, and `Session.messages` pages
 * `MessageV2.page(...).pipe(Effect.provideService(Database.Service, database))`
 * (`opencode_main/packages/opencode/src/session/session.ts:1097-1119`). A message in that array
 * is host-recorded BY CONSTRUCTION — it was just read back out of storage by ID. A request-only
 * message another plugin appended during transform, and ICM's own never-persisted U1/U2, are
 * absent from it.
 *
 * SO BE PRECISE ABOUT WHAT THIS IS. Passed a persisted-source index it is a real predicate that
 * really returns false for an unrecorded message or part — but at a body tool it cannot reject
 * anything `resolveAsyncRegion` has not already rejected, because that resolver looks the parent
 * and part up in this same index first. It is a guard whose safety property is carried by its
 * INPUT. That is why the parameter name says `persisted` and why this is not `() => true`: the
 * distinction between "I checked a persisted source" and "I asserted true" is the whole gate.
 *
 * WHERE THE GATE BECOMES LOAD-BEARING, named because the next lane to need it will meet it: a
 * consumer working from the TRANSFORM view rather than a storage read — the manageable-outputs
 * list built in `inject.ts`, and overflow's candidate scan. There the array genuinely does
 * contain request-only messages, ICM's own included, and passing that array here would produce
 * exactly the vacuous gate B1 warned about, because every visible message would satisfy it.
 * Such a consumer needs evidence acquired at classification time from a storage read and cached
 * for the session, which is what rule 2 specifies and what no lane has built yet. Do not reuse
 * this factory there.
 */
export function membershipFromPersistedMessages(
    persistedRaw: ReturnType<typeof buildRawMessageIndex>,
): PersistenceMembershipEvidence {
    return {
        hostRecorded: (messageId: string, partId: string): boolean => {
            const message = persistedRaw.messagesById.get(messageId)
            if (!message) return false
            const parts = Array.isArray(message.parts) ? message.parts : []
            return parts.some((part) => part.id === partId)
        },
    }
}

/**
 * Membership proven by ICM's OWN DURABLE REGION EVIDENCE — the gate for a journal-driven consumer.
 *
 * WHY THE PERSISTED-MESSAGES FACTORY CANNOT SERVE HERE. `membershipFromPersistedMessages` carries
 * its safety property in its INPUT: it is a real predicate only when handed an array that came
 * from a storage read. `computeJournalReconciliation` runs inside the transform, on the transform
 * view, which contains request-only messages and ICM's own overlays — precisely the case that
 * factory's docblock names when it says do not reuse it there. Handing it that array would
 * produce the vacuous gate B1 warned about.
 *
 * WHAT THIS ASKS INSTEAD, and why it is genuinely discriminating. A journal-driven consumer does
 * not scan messages for candidates; it walks targets ICM already recorded, each of which reached
 * `regionEvidence` through a body tool that resolved it against a storage read. So the question
 * "did the host record this message and part?" is already answered for exactly these targets, and
 * this predicate answers it from that record. It returns FALSE for every message and part not in
 * the store — including any ICM overlay — so it is not `() => true` wearing a different name.
 *
 * The scope limit, stated because it bounds reuse: this is sound ONLY for a consumer whose
 * candidates come from the evidence store itself. Pointed at an arbitrary message it would answer
 * "not recorded" for genuine host content that simply has no region, which is the wrong answer to
 * a different question.
 */
export function membershipFromRegionEvidence(
    evidence: AsyncRegionTargetEvidenceStore,
): PersistenceMembershipEvidence {
    return {
        hostRecorded: (messageId: string, partId: string): boolean =>
            Object.values(evidence).some(
                (entry) =>
                    entry.target.parentMessageId === messageId && entry.target.partId === partId,
            ),
    }
}

/**
 * The prepared views one tool call resolves every region ref against — assembled once (AM-7),
 * then handed to the class home's resolver and materializer unchanged.
 */
export type AsyncRegionContext = {
    readonly raw: ReturnType<typeof buildRawMessageIndex>
    readonly classifications: AsyncCallbackClassificationMap
    readonly membership: PersistenceMembershipEvidence
    /**
     * CP-040 §3.5.1 — REQUIRED, and the absence of `| undefined` is the guard.
     *
     * B2 shipped this as `AsyncRegionJournal | undefined` with `buildAsyncRegionContext` passing
     * a literal `undefined`, safe only because nothing could yet write a revision. B3 makes
     * revisions writable, and at that moment a forgotten journal stops being inert: the
     * materializer would select no revision and report a PRUNED region as `raw`, silently
     * re-offering a body the agent removed and mis-valuing it in the same breath.
     *
     * Narrowing the type is what closes it, rather than a comment saying to remember. An empty
     * `{}` is still perfectly representable — that is the honest "this session has revised no
     * region" — but a builder can no longer decline to answer the question. The distinction is
     * deliberate and mirrors `AsyncRegionMaterializationInput.journal`, which stays
     * `readonly AsyncRegionRevision[] | undefined` because "this REGION has no revisions" is a
     * real state, whereas "the context forgot the store" is not.
     */
    readonly journal: AsyncRegionJournal
    readonly compressionView: Pick<DerivedCompressionView, "omittedMessageIds">
    readonly withholding: AsyncRegionWithholdingView
    readonly nativeCompactedMessageIds: ReadonlySet<string>
    readonly fingerprintOrderedPartIds: (partIds: readonly string[]) => string
}

/**
 * CP-040 §3.5.1 — the async-region sibling of `buildManagementActiveView`.
 *
 * HOMED HERE, beside its tool-output sibling, and that placement follows the precedent above
 * rather than departing from it: `buildManagementActiveView` assembles views for the tool-output
 * class while `materializeActiveOutput` — the actual raw inspection, identity resolution and
 * materialization — lives in `active-representation.ts`. The region split is identical: this
 * assembles, and `async-task-return.ts` materializes. AM-6's single-authority-per-occurrence-class
 * rule governs the resolver/materializer/matrix, not the gathering of views a caller hands them,
 * so this is not a second class home.
 *
 * Each view's source and completeness, on the same terms the sibling states them:
 *
 * - `raw`, `classifications` — COMPLETE. One fresh index and one classification pass per tool
 *   call (AM-7), never a per-target rescan.
 * - `membership`            — COMPLETE, and see the factory above for where its authority comes
 *                             from. Callers MUST pass a storage-read array.
 * - `compressionView`       — COMPLETE. The identical journal replay the sibling uses.
 * - `nativeCompactedMessageIds` — COMPLETE by this codebase's own definition of native
 *                             compaction. Message-keyed rather than callID-keyed because a
 *                             callback's equivalent of `compactedCallIds` is that same
 *                             predicate applied to the callback's own message (§3.5.1).
 * - `withholding`           — **COMPLETE as of lane B7b.** `state.overflowWithheldRegionKeys` is
 *                             the whole of ICM's own region-withholding record, and this now
 *                             reads it — the same standing the sibling's `withheldCallIds` has
 *                             had all along.
 *
 *                             THE EARLIER "EMPTY IS SAFE" NOTE WAS THE WRONG ANALOGY, and it is
 *                             worth saying why rather than just deleting it. It leaned on the
 *                             sibling's `storageOnlyCallIds`, which is empty because no source
 *                             exists for it anywhere. But the sibling's WITHHOLDING view is not
 *                             empty: `buildManagementActiveView` passes the real
 *                             `overflowWithheldCallIds`, so a withheld tool output materializes
 *                             `external-bodyless{overflow-withheld}` and a body tool rejects it.
 *                             An empty region view therefore did not merely under-report — it
 *                             broke PARITY, leaving a withheld region body-manageable while its
 *                             CallID sibling was not. An agent could extract-distill the raw
 *                             interior of content ICM had already replaced with a notice in the
 *                             request, authoring a revision against bytes the model never saw.
 * - `journal`               — **COMPLETE, and wired to the live store as of lane B3.** It reads
 *                             `state.manage.regionRevisions`, the sibling of
 *                             `state.manage.revisions`, which `installBoundCommit` appends to in
 *                             authored order under the batch's shared commit boundary. B2 passed
 *                             a literal `undefined` here, safe only while nothing could write a
 *                             revision; B3 made revisions writable, so that gap would now make
 *                             the materializer report a PRUNED region as `raw`. The field's type
 *                             is what prevents the regression — see `AsyncRegionContext.journal`.
 *
 *                             CORRECTED 2026-08-27 — this said the store is PROCESS-LOCAL "until
 *                             lane B4's v6 graph", and that a restart initializes it empty,
 *                             unobservably, because `compileQueue` still refuses to draft a
 *                             region revision. BOTH halves have since landed and both claims are
 *                             now false: B4 persists the region graph at `PERSISTED_VERSION` 6
 *                             (`manage.regionRevisions` / `manage.regionEvidence`, validated on
 *                             decode and reconciled against fresh raw on resume), and B5c opened
 *                             the `compileQueue` arm. A restart restores the journal rather than
 *                             discarding it, which is exactly what stops a resurrected body.
 */
export function buildAsyncRegionContext(
    state: SessionState,
    persistedMessages: WithParts[],
    classifications: AsyncCallbackClassificationMap = classifyAsyncCallbacks(persistedMessages),
): AsyncRegionContext {
    const raw = buildRawMessageIndex(persistedMessages)

    const compressionView = deriveCompressionView({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        enforceRenderability: false,
    })

    const nativeCompactedMessageIds = new Set<string>()
    for (const message of persistedMessages) {
        if (isNativelyCompacted(state, message)) nativeCompactedMessageIds.add(message.info.id)
    }

    return {
        raw,
        // The transform hook already classifies the pre-management request once. Accept that
        // verdict while deriving raw/membership exclusively from host storage, so request-only
        // lookalikes can never manufacture positive addressability evidence.
        classifications,
        membership: membershipFromPersistedMessages(raw),
        journal: state.manage.regionRevisions,
        compressionView,
        withholding: asyncRegionWithholdingView(state.overflowWithheldRegionKeys),
        nativeCompactedMessageIds,
        fingerprintOrderedPartIds: computeOrderedPartIdsFingerprint,
    }
}

/**
 * The region tag the message at `rawMessageId` exposes, or `null` if it is not a classified
 * callback. Used only to sharpen a rejection (§3.2): a bare `msgNNNN` at a body tool gets the
 * region ref that WOULD have worked when the message is a callback, and the general
 * compound-ref teaching when it is anything else.
 */
export function exposedRegionForMessage(
    context: AsyncRegionContext,
    rawMessageId: string | undefined,
): AsyncCallbackRegionTag | null {
    if (rawMessageId === undefined) return null
    const outcome = context.classifications.get(rawMessageId)
    return isClassifiedAsyncCallback(outcome) ? outcome.value.regionTag : null
}

/**
 * Resolve one region compound ref against a prepared context and materialize its active form.
 *
 * Returns `null` only when the ref is not region-SHAPED at all — a dispatch answer, never a
 * membership one. Every other outcome, including "this message exposes no such region", arrives
 * as a resolved `absent`/`bodyless` form carrying its own reason, because those are answers the
 * agent needs told apart (§3.4).
 */
export function materializeRegionRef(
    context: AsyncRegionContext,
    ref: string,
    rawMessageId: string | undefined,
): { resolution: AsyncRegionResolution; active: ActiveAsyncRegion } | null {
    const parsed = parseCompoundRef(ref)
    if (!parsed || classifyCompoundRefFragment(parsed.fragment) !== "region") return null

    return materializeRegionAt(
        context,
        rawMessageId,
        parsed.fragment as AsyncCallbackRegionTag,
        ref,
    )
}

/**
 * Resolve and materialize a region from its TARGET COORDINATES rather than from an agent-typed
 * ref — the entry point the accounting consumers need, and the one assembly site both entry
 * points share.
 *
 * WHY THE REF-BASED ENTRY DOES NOT SERVE THEM. `parseCompoundRef` requires a canonical `msgNNNN`
 * message component (`ref-grammar.ts`), which is an ICM-allocated session-local LABEL. An
 * accounting consumer holds a raw `msg_…` id and a classification, not a label — `/icm context`
 * never touches `state.messageRefs`, and `computeJournalReconciliation` walks a durable journal
 * keyed by `AsyncRegionKey`. Synthesizing a label to satisfy the parser would fabricate an
 * agent-facing address for a consumer that has no agent, and would fail outright for a callback
 * that has no allocated ref. Coordinates are what these callers actually have, so coordinates are
 * what this takes.
 *
 * IT IS NOT A SECOND DERIVATION SITE. `materializeRegionRef` now delegates here, so there remains
 * exactly one place that pairs `resolveAsyncRegion` with `materializeActiveAsyncRegion` — which is
 * what §3.5.4 requires of a shared consumer: dispatch once, consume an already-resolved value,
 * never reconstruct canonical text independently.
 */
export function materializeRegionAt(
    context: AsyncRegionContext,
    rawMessageId: string | undefined,
    region: AsyncCallbackRegionTag,
    /**
     * Echoed into an `absent` outcome so an agent-facing rejection can name the ref that was
     * typed. Accounting consumers never surface the outcome and pass the diagnostic form
     * `<rawMessageId>:<region>` — deliberately NOT ref-shaped, so a diagnostic string can never be
     * mistaken for, or copied as, a real compound ref.
     */
    compoundRef: string,
    /**
     * Value this region at a SPECIFIC slice of its revision list rather than at its current one.
     *
     * Only an accounting consumer needs this: `computeJournalReconciliation` must compare the form
     * the provider reading was denominated against with the form the next request will carry, and
     * those are two slices of one journal. `undefined` means "use the context's journal", which is
     * what every ordinary caller wants; an EMPTY ARRAY is a distinct, meaningful override meaning
     * "no revisions apply" — hence the explicit `!== undefined` test rather than a falsy check,
     * which would silently collapse the two.
     */
    journalOverride?: readonly AsyncRegionRevision[],
): { resolution: AsyncRegionResolution; active: ActiveAsyncRegion } {
    const resolution = resolveAsyncRegion({
        request: { compoundRef, region },
        rawMessageId,
        raw: context.raw,
        classifications: context.classifications,
        membership: context.membership,
    })

    const active = materializeActiveAsyncRegion({
        resolution,
        // No optional chain on `context.journal`: the field is REQUIRED (see its declaration), so
        // `?.` would state a possibility the type has ruled out. The index access can still be
        // `undefined` — that is "this region has no revisions", which the materializer's input
        // type admits on purpose.
        journal:
            journalOverride !== undefined
                ? journalOverride
                : resolution.kind === "present"
                  ? context.journal[resolution.key]
                  : undefined,
        raw: context.raw,
        compressionView: context.compressionView,
        withholding: context.withholding,
        nativeCompactedMessageIds: context.nativeCompactedMessageIds,
        fingerprintOrderedPartIds: context.fingerprintOrderedPartIds,
    })

    return { resolution, active }
}

/** The diagnostic echo an accounting consumer passes to `materializeRegionAt`. */
export const accountingRegionEcho = (rawMessageId: string, region: string): string =>
    `${rawMessageId}:${region}`

/**
 * Total accessor: a callID the view was not built for resolves `absent` rather than
 * `undefined`, so a consumer cannot silently skip the matrix by forgetting a target.
 */
export function activeOutputFor(view: ActiveRepresentationTable, callID: string): ActiveOutput {
    return view.get(callID) ?? { kind: "absent", callID, reason: "missing-target" }
}
