import type {
    CompressOutputEffect,
    RawMessageIndex,
    SessionState,
    ToolRevisionStreamJournal,
    WithParts,
} from "../state/types"
import { mintCallIdFragment, resolveCallIdFragment } from "../ref-grammar"
import { createToolOutputRefResolver } from "./tool-output-ref-resolution"
import { materializeCandidateActiveTable } from "../state/output-authority-candidate-render"
import { certifiedCurrentCompressionSnapshot, type CurrentCompressionSnapshot } from "../state/current-compression"
import { buildCompressInducedRevisionCandidates } from "../state/output-authority-graded-revisions"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { memoBodyCount, selectedBodyCounter } from "../state/ordinary-accounting"
import type { OrdinaryBodyCounter } from "../accounting/ordinary-body-counter"
import { isNativelyCompacted } from "../shared-utils"
import { extractOverflowPresentedToolContent } from "./overflow-protection"

/**
 * CP-ctx-058 §5.3 step 4 — THE CERTIFIED-CLOSURE SIBLING VALUATION.
 *
 * ## What is valued, and why nothing valued it before
 *
 * CI-1: a compress that keeps its parent standing (a compound-ref `preserve`) prunes that
 * parent's OTHER tool outputs. Those are the certifier's `surviving-revision` effects, and until
 * this module NOTHING counted them. `compress.ts`'s `computeLiveRemoved` values removed parents
 * and consumed-block summaries only; bind's arm and the degraded record were the candidate's
 * deltas minus the real-summary correction. So a batch reported the summary cost of a compress
 * and none of the body cost of the siblings it pruned.
 *
 * THE DIRECTION IS NOT ONE-SIDED, which is why it is a transport-floor defect rather than a
 * tidiness one. A large sibling's SAVING is omitted (the batch under-states what it recovers); a
 * short sibling's GROWTH is omitted, because the induced stub can exceed the body it replaces
 * (measured 1 → 13 ordinary, 1 → 9 legacy), and that under-states what REMAINS — the one error
 * direction overflow cannot absorb. It scales with sibling count and has been live since CI-1
 * activated.
 *
 * ## The seam: certified membership × ACTUAL PRESENTATION
 *
 * Membership is never re-derived here. The caller hands over the certifier's own
 * `outputEffects`, and `buildCompressInducedRevisionCandidates` — the SAME producer the degraded
 * writer uses to author these revisions — decides which of them become revisions and what those
 * revisions are. A `subsumed-by-parent-removal` effect yields no revision and is therefore not a
 * member: it leaves with its parent, already counted in the parent's own removal.
 *
 * Valuation is the differential between two materializations of ONE snapshot: the occurrence as
 * it is presented now, and the occurrence as it will be presented once the induced prune lands.
 *
 * ⚠ `calculateToolTokenReductions` IS NOT THE VALUER, and the reason is measured rather than
 * stylistic. It skips every bodyless form (`classifyOperation(active,"prune").kind === "reject"`,
 * then `beforeBody === undefined`) while still emitting an entry for EVERY requested id, so
 * `id in result` cannot separate "valued at zero" from "not valued" — an already-withheld sibling
 * would come back a silent zero with its id present. It also CLAMPS per term, which would discard
 * exactly the growth case above. (`token-utils.ts` additionally imports the `./state` barrel, so
 * `bind.ts` could not reach it; that is the lesser of the two reasons.)
 *
 * ## Withholding: disabled in the algebra, overlaid exactly once by the shared seam
 *
 * A withheld occurrence materializes `external-bodyless{overflow-withheld}` and
 * `candidateValuationText` returns `null` for it — the notice the provider will actually receive
 * is produced DOWNSTREAM, by request presentation. Valuing such a sibling from the candidate
 * table alone would therefore price it at nothing, or (worse) at the raw body transport is not
 * going to send.
 *
 * So this module resolves the UNWITHHELD active form and passes it through
 * `extractOverflowPresentedToolContent`, the same shared presentation seam
 * `compress.ts`'s `sumRemovedMessages` consumes (D2b): the resolver disables withholding in the
 * active algebra, and the seam overlays the current withholding registry exactly once. A withheld
 * sibling is then priced at its NOTICE — measured matching the actual packet at 113 → 11.
 *
 * The after-form goes through the SAME seam, and the seam is a no-op there by construction:
 * `candidateOverflowRecoverable` is false for a `journal-prune` form, so no notice is overlaid on
 * a body that no longer exists. Passing both through one seam is what makes that an invariant
 * rather than a coincidence.
 *
 * ## Failure is CLOSED, and "nothing there" is not failure
 *
 * An unresolved presentation — a member absent from either table, or a before-form with no
 * canonical part at all — throws. The callers turn that into the §5.4 disposition their route
 * owns: the bound route retains the queue and lets withholding recovery proceed, the degraded
 * route returns the staged plan under its own honest label. Neither credits a zero by absence.
 *
 * A CONFIRMED WHOLE-PART ABSENCE is different and is a valid zero: a prune of an `edit`/`write`
 * occurrence removes the part itself, so the after-form is an entry that resolves with no
 * canonical part. That is the `TOOL_OVERHEAD` case, and the discrimination is exactly "entry
 * present, body absent" versus "entry absent".
 *
 * Counting is inside the same guard as representation here, unlike
 * `calculateToolTokenReductions`, and deliberately: both dispositions are identical at this seam
 * (fail closed), so splitting them would buy a distinction no caller can act on.
 */

/**
 * Signed. Positive is a SAVING; negative is growth the batch must carry.
 *
 * CP-ctx-058 L6b — WAS A `{ordinary, legacy}` PAIR. With the twin retired there is one currency,
 * so the scalar IS the delta; an interface whose only member is `ordinary` would name a
 * distinction that no longer exists.
 */
export type CertifiedSiblingDelta = number

/**
 * CP-ctx-058 L10d/L10e — what the AGENT reads when this batch refuses, single-homed.
 *
 * These throws reach the agent VERBATIM: `execute.ts` re-throws, and the tool framework presents
 * the message as the `execute-management` result. The text they carried was written for whoever
 * was debugging the commit path — "certified-closure valuer", "presented representation",
 * `(CP-ctx-058 §5.3 step 4)` — which is the class CP-038's prompt contract excludes from
 * agent-facing text: *"transform-layer internals … never appear in agent prompts."*
 *
 * ⚠ L10d COLLAPSED ALL THREE TO ONE FIXED SENTENCE, AND THAT WENT TOO FAR. The reasoning was the
 * `fixed` row's: no cause changes what the reader can do, so name none. The analogy does not
 * hold, and the audit's F-7 is right that it does not. For the `fixed` row the tier itself is
 * unmanageable, so every cause is equally inert. HERE THE AFFECTED OUTPUT IS THE LEVER: the agent
 * staged this compress and can re-stage it around that one output. Dropping the handle removed
 * the only fact it could act on — the same recipient-action test the removal was made under,
 * failed in the other direction.
 *
 * AND THE RETRY ADVICE WAS FALSE. "Re-stage or run execute-management again" is deterministic
 * failure for both targeted guards: given the same queue they re-raise identically. Telling an
 * agent to retry something that cannot succeed is worse than saying nothing, because it spends a
 * management step to learn what ICM already knew.
 *
 * SO: TWO FORMS, SPLIT BY WHETHER THERE IS A TARGET TO NAME — not by which guard fired, which is
 * an internal distinction the agent cannot act on. A named output gets the `preserve`/range move;
 * the unnamed case (the outer wrap, which has no single member) gets the queue-level one. The
 * ref is the agent's OWN grammar, minted through D-11's shared rule, never a raw CallID.
 *
 * The diagnosis is not lost: each site still constructs its own exact `detail`, which every
 * settlement site writes to the debug log (L10e item 1).
 */
export function certifiedClosureAgentText(
    outputRef: string | null,
    reach: CertifiedSiblingReach = "addressable",
): string {
    if (!outputRef) {
        return (
            "ICM could not value the tool outputs a compress in this batch would prune; nothing " +
            "was applied and your queue is retained. Clear the compress operations with " +
            "`icm-cmd queue-clear compress`, then re-stage."
        )
    }
    // CP-ctx-058 L10f — THE SAME RECIPIENT-ACTION TEST L10e APPLIED, ONE STEP FURTHER.
    //
    // L10e split this text by whether there is a target to NAME. Naming one is not enough: the
    // move offered has to be one the agent can actually make. For an output whose message has
    // left the conversation — compressed away by an earlier block, or behind a host compaction —
    // `preserve` is not merely unhelpful, compress REJECTS it: its parent gate (`parentGate` in
    // `compress.ts`) requires the parent to be in the model view, so the agent would spend a
    // management step to be told `preserve ref <ref>: its message is not available in the current
    // conversation context` (CP-ctx-087 C1). That is precisely the failure
    // L10e removed in the other direction ("telling an agent to retry something that cannot
    // succeed is worse than saying nothing").
    //
    // The range move survives, and it is genuinely actionable: `msgNNNN` is ordinal, so the agent
    // can re-stage around it without being able to see it in `enumerate`.
    // SINGLE-HOMED OPENING. The two forms differ only in the MOVE they offer, so the clause that
    // names the output and the batch's disposition is written once. Not cosmetic: while it was
    // duplicated, `cp058-l10e.json`'s `l10e-e` — the row guarding that this sentence NAMES the
    // refused output — matched only one of the two copies and silently stopped guarding the other
    // (measured: 2 kills → 0, a survivor). One home means one anchor and no half-guarded text.
    const opening =
        `ICM could not value one tool output this compress would prune (${outputRef}); ` +
        "nothing was applied and your queue is retained. "
    return reach === "out-of-view"
        ? opening +
              "That output's message is no longer in the conversation, so `preserve` cannot " +
              "name it — re-stage with a range that excludes it."
        : opening +
              "Re-stage with that output in `preserve`, or with its message outside the range."
}

/**
 * Whether the agent can still address the output being refused over.
 *
 * `out-of-view` means its parent has left the model view — `isMessageOutsideModelView`'s two
 * causes, an earlier compress's omission or a host compaction. Those are exactly the cases in
 * which `preserve` cannot resolve, so they are exactly the cases that must not be offered it.
 */
export type CertifiedSiblingReach = "addressable" | "out-of-view"

/**
 * The no-target form, named. Retained as an export because it is the text the unnamed case
 * genuinely uses, and because the suite and the mutation guards address it by name.
 */
export const CERTIFIED_CLOSURE_AGENT_TEXT = certifiedClosureAgentText(null)

/**
 * Raised when a certified member's presented before- or after-form cannot be resolved. Distinct
 * from a whole-part absence, which is a valid zero — see the module docblock.
 *
 * CP-ctx-058 L10d — THE SPLIT IS ENFORCED BY THE CONSTRUCTOR, not by each caller remembering it.
 * `detail` is the operator's text and is what every site already passed; `message` is always the
 * agent's. A site cannot accidentally publish internals to the agent, because it has no way to
 * set `message` at all — L10e widens what a site may CHOOSE to exactly one thing, the ref of the
 * output it is refusing over, which is composed into the agent's sentence rather than pasted in.
 *
 * CP-ctx-058 L10f widens it by exactly one more: `reach`, which selects WHICH move the sentence
 * offers. Still not free text — a site chooses between two authored sentences, and the default
 * preserves every existing caller's wording unchanged.
 */
export class CertifiedClosurePresentationError extends Error {
    constructor(
        readonly detail: string,
        readonly outputRef?: string | null,
        readonly cause?: unknown,
        readonly reach: CertifiedSiblingReach = "addressable",
    ) {
        super(certifiedClosureAgentText(outputRef ?? null, reach))
        this.name = "CertifiedClosurePresentationError"
    }
}

/**
 * One compress intent's certified `outputEffects` in; that intent's signed sibling delta out.
 *
 * Per INTENT rather than per batch, because the term is attributed to the compress that induced
 * it and lands on that intent's own side of the management anchor.
 */
export type CertifiedSiblingValuer = (
    outputEffects: readonly CompressOutputEffect[],
) => CertifiedSiblingDelta

/**
 * Structural overhead the API charges for a tool_use/tool_result wrapper pair, recovered only
 * when the successor view holds no canonical part at all. Same constant and same certified
 * meaning as `token-utils.ts`'s whole-part case.
 */
const TOOL_OVERHEAD = 65

const EMPTY_CALL_IDS: ReadonlySet<string> = new Set<string>()

/**
 * CP-ctx-058 L10e — one certified sibling's address IN THE AGENT'S OWN GRAMMAR, or `null`.
 *
 * COMPUTED THROUGH D-11's SHARED MINT, never invented and never a raw CallID. `enumerate` and
 * `promote` compose the same string the same way (`occurrenceRef`, and promotion's message-ref
 * expansion), so the ref this hands the agent is one it can type straight back into `preserve`.
 * The uniqueness domain is the MESSAGE's outputs — every tool part in the parent, not a filtered
 * subset — which is the disagreement D-11's shared rule exists to retire.
 *
 * `null` ON EVERY GAP, and the caller falls back to the queue-level sentence rather than naming
 * something the resolver would reject. The gaps are `occurrenceRef`'s three, plus one more:
 * - a parent this snapshot cannot locate;
 * - a message whose ref this session never minted;
 * - a parent the index decodes no addressable output for;
 * - a minted fragment the resolver refuses as an exact-raw capture.
 * In practice the refs exist wherever this fires from an
 * agent-staged compress, because `compress.ts` assigns them as it stages — but the fallback is
 * what keeps that an observation rather than a dependency.
 */
function certifiedSiblingRef(
    state: SessionState,
    raw: RawMessageIndex,
    siblingCallIds: (parentMessageId: string) => readonly string[],
    callId: string,
): string | null {
    const parentMessageId = raw.toolsByCallId.get(callId)?.parentMessageId
    if (!parentMessageId) return null
    const messageRef = state.messageRefs?.byRawId?.get(parentMessageId)
    if (!messageRef) return null
    const siblings = siblingCallIds(parentMessageId)
    if (siblings.length === 0) return null
    const fragment = mintCallIdFragment(callId, siblings)
    // A minted fragment that is also a sibling's whole raw CallID resolves to neither output (the
    // exact-raw capture rule), so `preserve` would refuse it: a gap like the others above.
    if (resolveCallIdFragment(fragment, siblings) !== callId) return null
    return `${messageRef}-${fragment}`
}

interface SharedPresentationContext {
    compression: CurrentCompressionSnapshot
    compactedCallIds: ReadonlySet<string>
}

/**
 * CP-ctx-058 §5.3 step 4 — ONE certified member's before- and after-form, resolved but NOT priced.
 *
 * The split mirrors `compress.ts`'s `collectRemovedMass`, and for the same reason: membership and
 * presentation are facts about the RANGE, while pricing is a fact about a CURRENCY. Sharing the walk
 * is what lets the overflow projection's P and the ordinary/legacy pair differ in arithmetic while
 * being unable to differ in what they priced.
 */
export interface CertifiedSiblingPresentation {
    readonly callId: string
    /**
     * The presented content blocks, as the seam returns them — a LIST, not one string. Both
     * currencies count it as a batch, which is also what makes `tryCountBatch` the natural guarded
     * form for P.
     */
    readonly beforeText: readonly string[]
    /** `undefined` is a CONFIRMED whole-part absence — the `TOOL_OVERHEAD` case, not a failure. */
    readonly afterText: readonly string[] | undefined
    readonly wholePartRemoved: boolean
}

export type CertifiedSiblingPresenter = (
    outputEffects: readonly CompressOutputEffect[],
) => CertifiedSiblingPresentation[]

/**
 * Resolve the presented forms for one queue application. The snapshot and the compaction view are
 * resolved ONCE and shared by every intent, so two intents in one batch cannot value the same
 * occurrence against different views.
 *
 * Resolved lazily: a batch with no compress intent — or none with a surviving sibling — pays
 * nothing, which matters because both production callers construct this before they know whether
 * the batch has a closure at all.
 */
export function createCertifiedSiblingPresenter(
    state: SessionState,
    messages: WithParts[],
): CertifiedSiblingPresenter {
    let shared: SharedPresentationContext | null = null
    const resolveShared = (): SharedPresentationContext => {
        if (shared) return shared
        const compression = certifiedCurrentCompressionSnapshot(state, messages)
        const compacted = new Set<string>()
        for (const [callID, located] of compression.raw.toolsByCallId) {
            const parent = compression.raw.messagesById.get(located.parentMessageId)
            if (parent && isNativelyCompacted(state, parent as WithParts)) compacted.add(callID)
        }
        shared = { compression, compactedCallIds: compacted }
        return shared
    }

    return (outputEffects) => {
        // MEMBERSHIP COMES FROM THE PRODUCER. `buildCompressInducedRevisionCandidates` is the same
        // function the degraded writer authors these revisions with, and it already implements
        // "one prune revision per `surviving-revision` effect, zero for
        // `subsumed-by-parent-removal`". Re-filtering by disposition here would be a second
        // membership rule free to disagree with the one that writes the bytes.
        const induced = buildCompressInducedRevisionCandidates(outputEffects)
        if (induced.size === 0) return []

        try {
            const { compression, compactedCallIds } = resolveShared()
            // CP-ctx-058 L10e — the ref decoder for THIS invocation, so a batch that refuses over
            // two members decodes each parent once. Built here rather than hoisted beside the
            // snapshot for the reason the snapshot itself is lazy: a batch with no closure must
            // pay nothing, and this is reached only once one exists.
            const refs = createToolOutputRefResolver({
                messageIdsByRef: state.messageRefs.byRef,
                raw: compression.raw,
            })
            const refFor = (callId: string): string | null =>
                certifiedSiblingRef(state, compression.raw, refs.siblingCallIds, callId)
            // CP-ctx-058 L10f — can the agent still ADDRESS this output? The two causes are
            // `isMessageOutsideModelView`'s own two (`shared-utils.ts:61`): an earlier compress's
            // omission, and a host compaction. Asked here from the same two sets the
            // materialization below is driven by, so the sentence the agent reads and the form the
            // renderer resolved cannot disagree about whether the parent is still there.
            const reachFor = (callId: string): CertifiedSiblingReach => {
                const parentMessageId = compression.raw.toolsByCallId.get(callId)?.parentMessageId
                const gone =
                    (parentMessageId !== undefined &&
                        compression.view.omittedMessageIds.has(parentMessageId)) ||
                    compactedCallIds.has(callId)
                return gone ? "out-of-view" : "addressable"
            }
            const targetCallIds = [...induced.keys()]
            const snapshot = {
                raw: compression.raw,
                targetCallIds,
                compressionView: compression.view,
                // D2b — withholding DISABLED in the active algebra. The registry is overlaid
                // below, by the shared presentation seam, exactly once.
                withholdingView: {
                    withheldCallIds: EMPTY_CALL_IDS,
                    storageOnlyCallIds: EMPTY_CALL_IDS,
                },
                nativeCompactionView: { compactedCallIds },
            }
            const before = materializeCandidateActiveTable(
                { ...snapshot, state: state.outputAuthority.outputs },
                computeOrderedPartIdsFingerprint,
                compression.commitSurvives,
            )
            // Valuation-only successors; never installed, never serialized. Appended rather than
            // replacing the stream, so an occurrence that already carries revisions is valued
            // from its CURRENT form rather than from its raw one.
            const revisions: ToolRevisionStreamJournal = {
                ...state.outputAuthority.outputs.revisions,
            }
            for (const [callId, revision] of induced) {
                const stream = revisions[callId]
                revisions[callId] = stream
                    ? { ...stream, revisions: [...stream.revisions, revision] }
                    : { renderFrom: 0, revisions: [revision] }
            }
            const after = materializeCandidateActiveTable(
                { ...snapshot, state: { ...state.outputAuthority.outputs, revisions } },
                computeOrderedPartIdsFingerprint,
                compression.commitSurvives,
            )

            const presented: CertifiedSiblingPresentation[] = []
            for (const callId of targetCallIds) {
                const activeBefore = before.get(callId)
                const activeAfter = after.get(callId)
                if (!activeBefore || !activeAfter) {
                    throw new CertifiedClosurePresentationError(
                        `certified sibling ${callId} has no ${activeBefore ? "successor" : "current"} ` +
                            `representation; its presented form cannot be resolved`,
                        refFor(callId),
                        undefined,
                        reachFor(callId),
                    )
                }
                // CP-ctx-058 L10f — AN ALREADY-COMPRESSED-AWAY PARENT'S SIBLING IS WORTH EXACTLY
                // ZERO, AND THAT IS A PROOF RATHER THAN A CONCESSION.
                //
                // `resolveRange` addresses the RAW transcript, so a later compress's range covers
                // messages an earlier compress removed. When such a parent still holds a currently
                // protected output — a `task` output whose per-phase promotion grant lapsed is the
                // field case — `compress.ts`'s `hasProtectedPart` keeps it, the evidence pass gives
                // it `configured-protection`, and its ordinary siblings are certified
                // `surviving-revision`. They are then materialized here, and
                // `renderActiveOutputForTarget` answers `external-bodyless{compressed-parent}`.
                //
                // Valuing that is not merely hard, it is meaningless: the occurrence's removal
                // ALREADY HAPPENED and was already credited to the earlier block. And the induced
                // prune this compress would add CANNOT change what is presented — the
                // `compressed-parent` test is the FIRST branch of `renderActiveOutputForTarget`
                // (`active-representation.ts:449`) and returns BEFORE `resolveRepresentation()` is
                // ever called (`:469`). So before and after are the same form by construction, the
                // differential is exactly 0, and skipping is the exact answer rather than a
                // fail-open. The invariant is asserted below, not assumed.
                //
                // ⚠ THIS IS NOT A SECOND MEMBERSHIP RULE. Membership still comes wholly from
                // `buildCompressInducedRevisionCandidates`; the record still carries the effect and
                // bind still writes its revision, so the effect/revision bijection
                // (`output-authority-candidate-graph.ts:220`) and the persisted topology are
                // untouched. What is decided here is VALUE, and only for occurrences whose value is
                // provably zero.
                //
                // The other bodyless reasons deliberately keep FAILING CLOSED, and only their
                // wording changes here. `overflow-withheld` and `storage-only` are unreachable in
                // this algebra (D2b disables withholding above). `native-compacted` IS reachable by
                // the identical route — a compacted parent is equally in range, equally retained by
                // `hasProtectedPart`, equally given `configured-protection` by the view-blind
                // evidence pass — and it keeps refusing, because whether a host compaction's
                // successor view is a valid zero is a question this landing has not established.
                // What it does fix is the MOVE that refusal offers: a compacted parent is also
                // outside the model view, so `reachFor` marks it `out-of-view` and the agent is
                // told to re-range rather than to `preserve` something compress would reject.
                //
                // REGRESSION PROVENANCE: before `99088f8` nothing valued CI-1 siblings, so no such
                // member was ever materialized and these compresses applied. This restores that
                // outcome without restoring the omission b2-ii closed — a sibling in a LIVE
                // retained parent is untouched by the test below.
                if (
                    activeBefore.kind === "external-bodyless" &&
                    activeBefore.reason === "compressed-parent"
                ) {
                    if (
                        activeAfter.kind !== "external-bodyless" ||
                        activeAfter.reason !== "compressed-parent"
                    ) {
                        throw new CertifiedClosurePresentationError(
                            `certified sibling ${callId} is presented as ${activeBefore.reason} ` +
                                `before this compress but as ${activeAfter.kind} after it; the ` +
                                `zero-delta invariant for an already-removed parent does not hold`,
                            refFor(callId),
                            undefined,
                            reachFor(callId),
                        )
                    }
                    continue
                }
                if (!("canonicalPart" in activeBefore)) {
                    throw new CertifiedClosurePresentationError(
                        `certified sibling ${callId} resolves to a bodyless current form ` +
                            `(${activeBefore.kind}) with withholding disabled; its presented form ` +
                            `cannot be resolved`,
                        refFor(callId),
                        undefined,
                        reachFor(callId),
                    )
                }
                const beforeText = extractOverflowPresentedToolContent(
                    state,
                    activeBefore.canonicalPart,
                    activeBefore,
                )
                // CONFIRMED WHOLE-PART ABSENCE — the entry resolved and holds no canonical part,
                // which is the certified form of "the prune removed the whole part" (edit/write).
                // The structural wrapper leaves with it.
                const wholePartRemoved = !("canonicalPart" in activeAfter)
                const afterText = wholePartRemoved
                    ? undefined
                    : extractOverflowPresentedToolContent(
                          state,
                          activeAfter.canonicalPart,
                          activeAfter,
                      )
                presented.push({ callId, beforeText, afterText, wholePartRemoved })
            }
            return presented
        } catch (error) {
            if (error instanceof CertifiedClosurePresentationError) throw error
            // NO TARGET TO NAME, and that is a fact about this guard rather than a gap: it wraps
            // whatever the materialization raised, which is not attributable to one member. The
            // agent gets the queue-level move instead of a handle it could not use.
            throw new CertifiedClosurePresentationError(
                "the certified sibling closure could not be resolved at its presented representation",
                null,
                error,
            )
        }
    }
}

/**
 * The ordinary/legacy pair, priced from the shared presentation. The exported signature is
 * unchanged from the form `bind.ts`, `staged-queue.ts`, `hooks.ts` and `execute.ts` already consume.
 *
 * The counter is resolved lazily and only once a closure actually exists, which preserves the
 * property the previous single-function form had: a batch with no surviving sibling pays nothing.
 */
export function createCertifiedSiblingValuer(
    state: SessionState,
    messages: WithParts[],
): CertifiedSiblingValuer {
    const present = createCertifiedSiblingPresenter(state, messages)
    let counter: OrdinaryBodyCounter | null = null
    return (outputEffects) => {
        const presentations = present(outputEffects)
        if (presentations.length === 0) return 0
        // Resolved lazily and only once a closure actually exists, preserving the property the
        // previous paired form had: a batch with no surviving sibling pays nothing.
        counter ??= selectedBodyCounter(state)
        let ordinary = 0
        for (const presented of presentations) {
            const beforeCount = memoBodyCount(counter, presented.beforeText) // S3c
            const afterCount =
                presented.afterText === undefined ? 0 : memoBodyCount(counter, presented.afterText)
            const structure = presented.wholePartRemoved ? TOOL_OVERHEAD : 0
            // SIGNED — no clamp. A stub larger than the body it replaces is growth this batch
            // genuinely costs, and clamping it is the omission this module exists to close.
            ordinary += beforeCount - afterCount + structure
        }
        return ordinary
    }
}

/**
 * ⚠ `createCertifiedSiblingValuerInP` WAS HERE, AND ITS REMOVAL IS RECORDED RATHER THAN SILENT.
 *
 * It priced this same certified closure in the overflow projection's P, as the per-intent half of
 * `71a086f`'s compress-only P entry. Design C (ii-b-1c) supersedes that approach outright: it values
 * the WHOLE staged queue by rendering the request as it stands and as it would stand installed, then
 * pricing the difference — so sibling closure is no longer valued term by term, it arrives inside
 * the after-view because the real `installStagedQueue` already performed CI-1 in the projection the
 * view renders over.
 *
 * With its only caller gone the valuer had zero consumers, and an unconsumed mechanism is removed
 * rather than kept warm for a future that may never arrive. Git holds it; §7.38 holds its design.
 *
 * `createCertifiedSiblingPresenter` below is NOT removed with it — the paired E valuer still walks
 * it, which is what keeps membership and presentation single-homed for the E path.
 */
