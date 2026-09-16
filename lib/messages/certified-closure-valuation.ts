import type {
    CompressOutputEffect,
    SessionState,
    ToolRevisionStreamJournal,
    WithParts,
} from "../state/types"
import { materializeCandidateActiveTable } from "../state/output-authority-candidate-render"
import { certifiedCurrentCompressionSnapshot, type CurrentCompressionSnapshot } from "../state/current-compression"
import { buildCompressInducedRevisionCandidates } from "../state/output-authority-graded-revisions"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { pairedBodyCounter } from "../state/ordinary-accounting"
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

/** Signed, both currencies. Positive is a SAVING; negative is growth the batch must carry. */
export interface CertifiedSiblingDelta {
    readonly ordinary: number
    readonly legacy: number
}

/**
 * Raised when a certified member's presented before- or after-form cannot be resolved. Distinct
 * from a whole-part absence, which is a valid zero — see the module docblock.
 */
export class CertifiedClosurePresentationError extends Error {
    constructor(message: string, readonly cause?: unknown) {
        super(message)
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
                    )
                }
                if (!("canonicalPart" in activeBefore)) {
                    throw new CertifiedClosurePresentationError(
                        `certified sibling ${callId} resolves to a bodyless current form ` +
                            `(${activeBefore.kind}) with withholding disabled; its presented form ` +
                            `cannot be resolved`,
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
            throw new CertifiedClosurePresentationError(
                "the certified sibling closure could not be resolved at its presented representation",
                error,
            )
        }
    }
}

/**
 * The ordinary/legacy pair, priced from the shared presentation. The exported signature is
 * unchanged from the form `bind.ts`, `staged-queue.ts`, `hooks.ts` and `execute.ts` already consume.
 *
 * The counter pair is resolved lazily and only once a closure actually exists, which preserves the
 * property the previous single-function form had: a batch with no surviving sibling pays nothing.
 */
export function createCertifiedSiblingValuer(
    state: SessionState,
    messages: WithParts[],
): CertifiedSiblingValuer {
    const present = createCertifiedSiblingPresenter(state, messages)
    let counters: ReturnType<typeof pairedBodyCounter> | null = null
    return (outputEffects) => {
        const presentations = present(outputEffects)
        if (presentations.length === 0) return { ordinary: 0, legacy: 0 }
        counters ??= pairedBodyCounter(state)
        let ordinary = 0
        let legacy = 0
        for (const presented of presentations) {
            const beforeCount = counters.count(presented.beforeText)
            const afterCount =
                presented.afterText === undefined
                    ? { ordinary: 0, legacy: 0 }
                    : counters.count(presented.afterText)
            const structure = presented.wholePartRemoved ? TOOL_OVERHEAD : 0
            // SIGNED — no clamp. A stub larger than the body it replaces is growth this batch
            // genuinely costs, and clamping it is the omission this module exists to close.
            ordinary += beforeCount.ordinary - afterCount.ordinary + structure
            legacy += beforeCount.legacy - afterCount.legacy + structure
        }
        return { ordinary, legacy }
    }
}

/**
 * CP-ctx-058 §5.3 step 4 — the SAME closure, priced in the overflow projection's P.
 *
 * ⚠ WHY A SINGLE COUNTER HERE IS THE PRODUCTION CONTRACT AND NOT THE HAZARD b2-ii REJECTED. That
 * landing declined an *injectable* counter parameter on the paired valuer, because a caller free to
 * pass any counter reopens "two counters that happen to agree": the unit fixture would price with
 * `COUNT` while production priced with `pairedBodyCounter`, and the test could not see the
 * difference. The hazard was arbitrary provenance, not arity.
 *
 * This entry's counter has exactly one legitimate source — `resolveTransactionCounter` over the
 * step's bound `ProjectionCurrency` — and that is what makes it the contract rather than an
 * injection point: the number it produces is denominated in the arithmetic the projection is
 * actually spending, which is the whole of what step 4 asks for. Callers pass a `price` closure
 * rather than the counter itself so this module stays free of `overflow-currency` imports and the
 * §5.4 guarded surface (`tryCount`) stays single-homed where its degradation policy lives.
 *
 * MEMBERSHIP AND PRESENTATION ARE SHARED WITH THE PAIRED VALUER, by construction: both walk
 * `presentCertifiedSiblings`. So P and E can differ in arithmetic and cannot differ in *what they
 * priced* — the property that makes the two figures comparable instead of merely adjacent.
 */
export type CertifiedSiblingValuerInP = (
    outputEffects: readonly CompressOutputEffect[],
) => number

export function createCertifiedSiblingValuerInP(
    state: SessionState,
    messages: WithParts[],
    price: (texts: readonly string[]) => number,
): CertifiedSiblingValuerInP {
    const present = createCertifiedSiblingPresenter(state, messages)
    return (outputEffects) => {
        let total = 0
        for (const presented of present(outputEffects)) {
            const structure = presented.wholePartRemoved ? TOOL_OVERHEAD : 0
            total +=
                price(presented.beforeText) -
                (presented.afterText === undefined ? 0 : price(presented.afterText)) +
                structure
        }
        return total
    }
}
