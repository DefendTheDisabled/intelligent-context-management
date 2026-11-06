/**
 * CP-ctx-061 §3.1 — THE identity seam for a synchronous tool-output compound ref.
 *
 * WHAT THIS EXISTS TO SEPARATE. Two questions about one output read alike and are not the same:
 *
 *     May a body tool modify this output's interior?      (admission — `manageableIdMap`)
 *                             ≠
 *     Should this output survive this range replacement?  (identity — this module)
 *
 * Compress's `preserve` asks the second and used to be answered by the first, so an output that
 * `icm-cmd enumerate` truthfully reported as `protected: extract-distill/prune` — explicitly NOT
 * compress-protected — was visible, in range, and unpreservable, with an error claiming it was
 * not in the range at all. The repair is not a wider admission store; it is a resolver that never
 * had access to one.
 *
 * THE DEPENDENCY BOUNDARY IS THE DESIGN. The factory takes a read-only ref→message-ID mapping and
 * a `RawMessageIndex`, and nothing else. It cannot accept `SessionState`, `PluginConfig`,
 * `manageableIdMap`, `promotedCallIds`, a protection list, or an active-body table — so no future
 * edit can quietly reintroduce a policy input, because the policy is not in the parameter list to
 * be read. (Same discipline as `preserve-parent-resolver.ts`: keep the thing that answers an
 * identity question unable to see authority.)
 *
 * TWO STEPS, NOT ONE CALL. `resolveParent` and `resolveOutput` are separate so a caller can apply
 * ITS OWN gates between them — compress must prove selected-range membership and current-model
 * presence before any sibling is enumerated, and promotion applies its own authority checks after
 * identity. A single `resolve(ref)` would force one of those orders on both consumers.
 *
 * LOOKUP BEFORE KIND, ALWAYS. `classifyCompoundRefFragment` is a hint for choosing REJECTION TEXT,
 * never dispatch authority — `tests/compound-refs.test.ts:373-424` proves why with two executable
 * witnesses: `toolu_task_result` beside `toolu_task_resultX` mints the exact fragment `task_result`
 * (grammar-region-shaped, a real synchronous output), and `toolu_task_resultXXXX` mints `task_r`
 * (likewise). A resolver that read the grammar's kind first would tell an agent its own listed
 * output does not exist. So `resolveOutput` consults the concrete CallIDs first and only a genuine
 * zero-match may fall through to a region verdict.
 *
 * THE SAME RULE GOVERNS PARSING. The mint's codomain is "a prefix of a provider's CallID", and a
 * CallID is any string, so a minted fragment can fall outside BOTH grammar alternatives (`acf_3_`,
 * an uppercase-and-underscore prefix, a short ID that mints as itself). So the grammar's refusal of a
 * fragment's SHAPE is not a parse verdict either: `resolveParent` accepts any non-empty fragment
 * under a canonical, indexed message — still without decoding a sibling, so the two-step order
 * holds — and `resolveOutput` reports a genuine zero-match on such a fragment as `invalid-ref`, the
 * same verdict the grammar used to give it first.
 *
 * AND THE BODY TOOLS' LANE. `bodyToolLane` is the one dispatch question extract-distill and prune
 * ask: a ref takes the async-region lane only after the synchronous lookup genuinely misses, and an
 * ambiguous one takes neither, so no admission binding can pick a winner. It answers identity only;
 * every admission, protection and promotion check stays in the tool, in its existing order.
 */
import type { RawMessageIndex } from "../state/types"
import {
    classifyCompoundRefFragment,
    isCanonicalMessageRef,
    parseCompoundRef,
    resolveCallIdFragmentDetailed,
} from "../ref-grammar"

/** A compound ref whose message component named a message the raw index actually holds. */
export interface ToolOutputRefParent {
    /** The ref exactly as the agent submitted it. */
    ref: string
    /** Its message component (`msgNNNN`). */
    messageRef: string
    /** The host message ID that component is bound to, proved present in the raw index. */
    parentMessageId: string
    /** Its fragment component, not yet matched against anything. */
    fragment: string
}

export type ToolOutputRefParentResolution =
    | { kind: "parent"; target: ToolOutputRefParent }
    /** Neither a canonical message component nor a well-formed fragment. */
    | { kind: "invalid-ref"; ref: string }
    /** Well-formed, but its message component names no message in this snapshot. */
    | { kind: "unknown-message"; ref: string; messageRef: string }

export type ToolOutputRefResolution =
    | { kind: "resolved"; target: ToolOutputRefParent; callID: string }
    | { kind: "output-ambiguous"; target: ToolOutputRefParent; candidateCount: number }
    /** Zero synchronous matches AND the fragment spells an exposed region tag. */
    | { kind: "region-ref"; target: ToolOutputRefParent }
    /** Zero synchronous matches and no region reading either. */
    | { kind: "output-not-found"; target: ToolOutputRefParent }
    /** Zero synchronous matches, and the fragment's shape is in neither grammar alternative. */
    | { kind: "invalid-ref"; target: ToolOutputRefParent }

export interface ToolOutputRefResolver {
    /** Step 1 — ref → containing message. Applies no range, view, or authority judgment. */
    resolveParent(ref: string): ToolOutputRefParentResolution
    /** Step 2 — containing message → output identity. Call only after your own gates pass. */
    resolveOutput(target: ToolOutputRefParent): ToolOutputRefResolution
    /**
     * The decoded synchronous CallIDs of one indexed parent, in part order.
     *
     * Exported on the resolver rather than recomputed by callers so a MESSAGE-ref expansion
     * (promotion's bare-`msgNNNN` arm) shares the one operation-local cache with the compound
     * refs beside it, which is what makes "one decode per reached parent" true for a whole
     * command rather than per call shape.
     */
    siblingCallIds(parentMessageId: string): readonly string[]
}

/**
 * Create a resolver for ONE operation — one compress call, or one complete promote command
 * including every message-ref expansion inside it.
 *
 * THE CACHE IS OPERATION-LOCAL BY CONSTRUCTION. It lives in this closure, is keyed by raw parent
 * message ID, and dies with the instance. It is deliberately not a field on `RawMessageIndex`, not
 * attached to `SessionState`, and not a persistent all-occurrence registry (DD-1): two consumers
 * and one raw snapshot do not earn a new lifetime/currency system, and a cache that outlived its
 * snapshot would be answering about a conversation that has moved on.
 */
export function createToolOutputRefResolver(deps: {
    messageIdsByRef: ReadonlyMap<string, string>
    raw: RawMessageIndex
}): ToolOutputRefResolver {
    const { messageIdsByRef, raw } = deps
    const siblingsByParent = new Map<string, readonly string[]>()

    const siblingCallIds = (parentMessageId: string): readonly string[] => {
        const cached = siblingsByParent.get(parentMessageId)
        if (cached) return cached
        const callIds: string[] = []
        // `toolPairs` is the index's own per-parent tool-part record, `[partId, callID]` encoded.
        // A tool part with no callID encodes `null` and names no addressable output, so it is
        // skipped here exactly as the inline scans this replaces skipped a falsy `part.callID`.
        for (const pair of raw.partsByMessageId.get(parentMessageId)?.toolPairs ?? []) {
            const decoded = JSON.parse(pair) as [string, string | null]
            if (typeof decoded[1] === "string" && decoded[1].length > 0) callIds.push(decoded[1])
        }
        const frozen: readonly string[] = callIds
        siblingsByParent.set(parentMessageId, frozen)
        return frozen
    }

    return {
        siblingCallIds,

        resolveParent(ref: string): ToolOutputRefParentResolution {
            const parsed = parseCompoundRef(ref)
            if (!parsed) {
                // LOOKUP BEFORE KIND, at the parse. The grammar refused the fragment's SHAPE, which
                // is a hint, not a verdict: a minted fragment can lie outside both alternatives.
                // Name the parent without decoding a sibling, so the caller's gates still run
                // first; `resolveOutput` turns a genuine zero-match into `invalid-ref`.
                const hyphen = ref.indexOf("-")
                if (hyphen <= 0 || hyphen === ref.length - 1) return { kind: "invalid-ref", ref }
                const messageRef = ref.slice(0, hyphen)
                if (!isCanonicalMessageRef(messageRef)) return { kind: "invalid-ref", ref }
                const parentMessageId = messageIdsByRef.get(messageRef)
                if (!parentMessageId || !raw.messagesById.has(parentMessageId)) {
                    return { kind: "invalid-ref", ref }
                }
                return {
                    kind: "parent",
                    target: { ref, messageRef, parentMessageId, fragment: ref.slice(hyphen + 1) },
                }
            }
            const parentMessageId = messageIdsByRef.get(parsed.messageRef)
            // Both halves are one cause: a ref whose sticky mapping is gone and a ref whose mapped
            // message has left this snapshot are equally unable to name a containing message.
            if (!parentMessageId || !raw.messagesById.has(parentMessageId)) {
                return { kind: "unknown-message", ref, messageRef: parsed.messageRef }
            }
            return {
                kind: "parent",
                target: {
                    ref,
                    messageRef: parsed.messageRef,
                    parentMessageId,
                    fragment: parsed.fragment,
                },
            }
        },

        resolveOutput(target: ToolOutputRefParent): ToolOutputRefResolution {
            const resolution = resolveCallIdFragmentDetailed(
                target.fragment,
                siblingCallIds(target.parentMessageId),
            )
            if (resolution.kind === "resolved") {
                return { kind: "resolved", target, callID: resolution.callID }
            }
            if (resolution.kind === "ambiguous") {
                return {
                    kind: "output-ambiguous",
                    target,
                    candidateCount: resolution.candidateCount,
                }
            }
            // ONLY a genuine zero-match reaches the grammar. See the module note.
            const kind = classifyCompoundRefFragment(target.fragment)
            return kind === "region"
                ? { kind: "region-ref", target }
                : kind === "call-id"
                  ? { kind: "output-not-found", target }
                  : { kind: "invalid-ref", target }
        },
    }
}

/**
 * Which lane does this body-tool ref take? (extract-distill and prune.)
 *
 * `region` only when no synchronous output in its message matches: a resolved fragment is an output
 * ref, whatever its grammar kind, and goes to the `output` lane, whose admission map, protection,
 * step and form checks then decide it. A region-shaped ref whose message is unknown has no
 * synchronous candidate either, so it keeps the region lane and that lane's absence text; the region
 * lane itself resolves only the tag the callback's classification exposes.
 *
 * `ambiguous` when the fragment names more than one output. The caller refuses it with its identity
 * text: two CallIDs whose stripped forms coincide mint one fragment, and the admission map keeps
 * only one binding for it, so letting that binding answer would stage an output the agent did not
 * single out. The same verdict covers a minted fragment that is also another sibling's whole raw
 * CallID (`resolveCallIdFragmentDetailed`'s capture rule). Compress `preserve`, and promotion of a
 * ref the admission map does not hold, read identity without the map, so this one verdict keeps
 * them from naming the wrong output. Promotion admits a longer, uniquely resolving ref when the
 * captured key is all the output holds, and afterwards reports that ref rather than the captured
 * key (`promoteCompoundRef`'s `usableRef`).
 */
export function bodyToolLane(
    resolver: ToolOutputRefResolver,
    ref: string,
): "output" | "region" | "ambiguous" {
    const parent = resolver.resolveParent(ref)
    if (parent.kind === "parent") {
        const output = resolver.resolveOutput(parent.target)
        if (output.kind === "region-ref") return "region"
        return output.kind === "output-ambiguous" ? "ambiguous" : "output"
    }
    if (parent.kind === "invalid-ref") return "output"
    return classifyCompoundRefFragment(ref.slice(ref.indexOf("-") + 1)) === "region" ? "region" : "output"
}
