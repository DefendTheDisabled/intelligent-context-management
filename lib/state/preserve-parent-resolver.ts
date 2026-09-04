/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (§3.2 A2) — the one pure preserve-parent resolver used at
 * every site that must answer "what is this preserved call's current parent, against THIS raw
 * snapshot": stage-candidate construction, `prepareStagedQueue`'s application precondition, and
 * compile-time (pure/differential) candidate derivation.
 *
 * Deliberately a LEAF module — imports only `RawMessageIndex`'s type from `./types` — so it can
 * be imported from `lib/state/staged-queue.ts` (the application-precondition site) without ever
 * importing anything from `lib/state/bind.ts`. `bind.ts` already imports (type-only) from
 * `staged-queue.ts` (`import type { PreparedQueueApplication, QueueCurrencyIdentity } from
 * "./staged-queue"`), so a resolver that instead pulled a raw-index BUILDER from `bind.ts` (e.g.
 * `buildCompileAddressView`) would close a cycle. The Addendum's own §3.2 names the fix: build
 * the raw index through `lib/messages/active-representation.ts#buildRawMessageIndex` at every
 * call site instead — that module does not import from `staged-queue.ts`, so no cycle forms.
 *
 * NO EMPTY SENTINEL. §2.1's root defect was exactly this: the current
 * `staged-queue.ts#compressDraftFor` resolves an unresolved preserve call via
 * `parentOf(callId) ?? ""`, silently substituting an empty-string parent rather than failing
 * the compilation. This resolver instead returns a closed, exhaustive discriminated result: it
 * either resolves EVERY requested call ID (returning ordered pairs) or names EVERY call ID that
 * did not resolve — there is no third shape and no field that could hold `""`.
 */
import type { RawMessageIndex } from "./types"

/** One preserved call's resolved parent, as of the raw snapshot the resolver was called with. */
export interface PreserveParentPair {
    callId: string
    parentMessageId: string
}

/**
 * Exhaustive, no-partial-credit result. When ANY requested call ID fails to resolve, the whole
 * result is the failure arm — callers must not read `pairs` from a construction that mixes
 * resolved and unresolved outcomes, because none of §3.2's three call sites has a use for a
 * partially-resolved topology: stage-candidate/commit-time derivation needs every preserve
 * target resolved before it can compute a valid topology at all (§3.2 item 2: "keep the
 * compiler total by returning an invalid stage-time plan"), and the application precondition
 * (§3.7.1) needs to name every stale target, not just the first.
 */
export type PreserveParentResolution =
    | { readonly resolved: true; readonly pairs: readonly PreserveParentPair[] }
    | { readonly resolved: false; readonly unresolvedCallIds: readonly string[] }

/**
 * Resolves each of `preserveCallIds` to its current parent against `raw`, in the SAME order the
 * caller supplied them ("preserve stable raw order where the topology requires it" — the
 * ordering itself is the caller's; this function neither reorders nor deduplicates). A call ID
 * "resolves" when `raw.toolsByCallId` has an entry for it; the entry's `parentMessageId` is used
 * verbatim, with no further validation of what kind of message that parent is (that judgment —
 * removable vs. retained vs. external-only-held — belongs to the topology derivation that
 * consumes this result, not to the resolver).
 *
 * An empty `preserveCallIds` array resolves trivially to `{resolved: true, pairs: []}` — there
 * is nothing to fail, and an empty result is not the empty-sentinel this module forbids (that
 * prohibition is about substituting an empty PARENT for one unresolved CALL, not about a request
 * naming zero calls in the first place).
 */
export function resolvePreserveParents(
    raw: RawMessageIndex,
    preserveCallIds: readonly string[],
): PreserveParentResolution {
    const pairs: PreserveParentPair[] = []
    const unresolvedCallIds: string[] = []
    for (const callId of preserveCallIds) {
        const located = raw.toolsByCallId.get(callId)
        if (located) {
            pairs.push({ callId, parentMessageId: located.parentMessageId })
        } else {
            unresolvedCallIds.push(callId)
        }
    }
    if (unresolvedCallIds.length > 0) {
        return { resolved: false, unresolvedCallIds }
    }
    return { resolved: true, pairs }
}
