import type { ActiveOutput, ActiveRepresentationTable, SessionState, WithParts } from "../state"
import {
    buildRawMessageIndex,
    commitSurvives,
    materializeActiveOutput,
    resolveTargetIdentity,
} from "./active-representation"
import {
    composeCompressionJournal,
    deriveCompressionView,
    legacyOmitFloor,
} from "../state/compress-journal"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { isMessageCompacted } from "../shared-utils"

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
 *                         `isMessageCompacted(state, parent)`, the identical predicate the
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
        if (parent && isMessageCompacted(state, parent as WithParts)) compactedCallIds.add(callID)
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
 * Total accessor: a callID the view was not built for resolves `absent` rather than
 * `undefined`, so a consumer cannot silently skip the matrix by forgetting a target.
 */
export function activeOutputFor(view: ActiveRepresentationTable, callID: string): ActiveOutput {
    return view.get(callID) ?? { kind: "absent", callID, reason: "missing-target" }
}
