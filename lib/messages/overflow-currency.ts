/**
 * CP-ctx-058 §5 — THE LINEAGE-BOUND PROJECTION CURRENCY, and §5.4's failure policy.
 *
 * ============================================================================================
 * WHAT THIS CLOSES
 * ============================================================================================
 *
 * `getProjectionBase` took the legacy Claude-2 twin whenever provenance was `derived`, while every
 * local term the projection then adjusts — post-reading growth, suppression, candidate output and
 * its replacement notice, reach sizing — was denominated in the OVERFLOW counter
 * (`claude2×1.35` / `o200k` / `bytelen`). Base in one basis, terms in another: an upper bound
 * minus an upper bound is not an upper bound. C-4 already proved threading is correctness for the
 * *identity*; this extends the same discipline to the *profile*, so one transaction has one
 * currency from base through render.
 *
 * ============================================================================================
 * THE RULE, AND WHY IT IS NOT "ALWAYS USE THE MODERN COUNTER"
 * ============================================================================================
 *
 * §5.3's fallback selection is explicit that modernization is QUALIFICATION-GATED:
 *
 *   - a **qualified** profile denominates its own transaction, with NO multiplier (EP-15);
 *   - an **unqualified/unavailable** route keeps its declared per-job incumbent fallback — which
 *     for overflow is exactly today's `resolveOverflowTokenCounter`: `claude2×factor` for an
 *     unqualified Claude route, `bytelen` for an unrecognized model, `claude2` for none;
 *   - a **resumed pre-058 legacy HOLD** takes its *unscaled* legacy descriptor (§5.2 row 4), which
 *     deliberately retires ×1.35 for that held estimate only.
 *
 * The last two both carry the LEGACY descriptor, and nothing in the descriptor separates them —
 * which is why `OverflowProjectionTransaction.origin` exists and why `legacy-hold` is a value
 * rather than a comment. Getting this wrong in either direction is a real defect: scaling a held
 * legacy estimate double-counts a factor already inside it, and dropping the factor from an
 * unqualified Claude route removes the only cushion that path has.
 *
 * ============================================================================================
 * §5.4 IS ENFORCED BY A GUARDED HELPER, NOT BY DISCIPLINE
 * ============================================================================================
 *
 * "Never let an uncaught counter error abort the request" cannot be maintained by remembering to
 * wrap each call: the two catches this landing REMOVES (`countO200k`'s blanket byte fallback and
 * `countLegacyBody`'s rough `length / 4`) are precisely what happens when the policy lives inside
 * the primitive — a byte count reported under an `o200k` label, which EP-11 and §5.4 forbid. So
 * the primitives now propagate and the POLICY receives them here, where it can be path-specific:
 * a failed candidate is dropped and credited **zero**, a failed growth term degrades to bytes and
 * says so, and a failed reach sizing takes the labelled non-credit fallback.
 */

import type {
    OverflowCountDegradation,
    OverflowCounterIdentity,
    OverflowProjectionOrigin,
    OverflowProjectionProfile,
    OverflowProjectionTransaction,
    ProviderReadingIdentity,
    SessionState,
} from "../state"
import { epochBodyDescriptor } from "../state/ordinary-accounting"
import { LEGACY_BODY_PROFILE_ID } from "../accounting/legacy-body-counter"
import { resolveOverflowTokenCounter, type OverflowTokenCounter } from "../token-utils"

/** §5.4's label. One home, so a degraded status can never be spelled two ways. */
export function degradedStatusFor(profileId: string | null): string {
    return `bytelen-degraded-from-${profileId ?? "declared-fallback"}`
}

const byteLength = (text: string): number => (text ? Buffer.byteLength(text, "utf8") : 0)

/**
 * The byte-length counter §5.4 degrades TO, carrying its own label.
 *
 * Byte length is a true upper bound on any BPE token count (every token consumes at least one
 * UTF-8 byte), so degrading can only over-project — early, recoverable withholding. That is the
 * safe direction, and it is the same reasoning `countO200k`'s removed catch relied on. What was
 * wrong there was not the arithmetic but the LABEL: it reported bytes as `o200k`.
 */
function degradedCounter(profileId: string | null): OverflowTokenCounter {
    return {
        count: byteLength,
        countBatch: (texts) => (texts.length === 0 ? 0 : byteLength(texts.join(" "))),
        kind: degradedStatusFor(profileId),
    }
}

/**
 * Build the transaction. Callers supply the pieces they already hold; nothing is re-derived here.
 *
 * `heldLegacy` is the caller's answer to §5.2 row 4 — it is NOT inferable from the descriptor, see
 * the header. `base` may be finalized later in the step (the ordinary path learns it only once the
 * transition has been applied), which is why it is nullable rather than required.
 */
export function buildOverflowProjectionTransaction(input: {
    identity: OverflowCounterIdentity
    epoch: string | null
    heldLegacy: boolean
    reading?: ProviderReadingIdentity | null
    base?: number | null
    outgoing: OverflowProjectionTransaction["outgoing"]
    origin?: OverflowProjectionOrigin
}): OverflowProjectionTransaction {
    const descriptor = epochBodyDescriptor(input.epoch)
    const isLegacy = descriptor?.profileId === LEGACY_BODY_PROFILE_ID
    // A legacy descriptor is P only for a HELD legacy estimate (§5.2 row 4). On a fresh selection
    // the same descriptor means "no qualified profile applies", whose answer is the declared
    // incumbent fallback — `profile: null`.
    const profile: OverflowProjectionProfile | null =
        descriptor && (!isLegacy || input.heldLegacy)
            ? {
                  profileId: descriptor.profileId,
                  algorithmRevision: descriptor.algorithmRevision,
                  assetId: descriptor.assetId,
              }
            : null
    return {
        profile,
        identity: input.identity,
        origin: input.origin ?? (profile && isLegacy ? "legacy-hold" : "ordinary-epoch"),
        outgoing: input.outgoing,
        reading: input.reading ?? null,
        countedScope: input.epoch,
        base: input.base ?? null,
        degradation: null,
    }
}

/**
 * The transaction's executable counter, resolved from the PROCESS registry.
 *
 * ⚠ NOT session-bound. `sessionBoundCounter` exists to mark ordinary use for L4's first-use
 * disclosure, and the overflow floor's internal projection arithmetic is not the ordinary
 * management estimate that disclosure describes. In every case where P is qualified the ordinary
 * path resolved the same epoch and marks it there; the one divergence is overflow-only mode
 * (`contextAwareness.enabled=false`), which has no ordinary accounting at all. Deliberately left
 * as-is rather than widened inside this landing — widening the disclosure is a change to L4's
 * audited notice behaviour, and it is recorded as an open question rather than made silently.
 *
 * Metadata validity is NOT executable availability (EP-E, §5.3 step 7): a registered profile whose
 * engine did not initialize resolves to `null` here, and the answer is §5.4's non-blocking
 * degraded treatment — never a recast of the held number as old arithmetic, and never a throw.
 */
export function resolveTransactionCounter(
    state: SessionState,
    transaction: OverflowProjectionTransaction,
): OverflowTokenCounter {
    if (!transaction.profile) return resolveOverflowTokenCounter(transaction.identity)
    const resolved = state.ordinaryCounters?.resolveDescriptor(transaction.profile) ?? null
    if (!resolved) {
        recordDegradation(transaction, "profile-unavailable")
        return degradedCounter(transaction.profile.profileId)
    }
    return {
        // Batch semantics are IDENTICAL on both sides — `createOrdinaryBodyCounter` and
        // `estimateTokensBatch` both `join(" ")` — so this adapter changes the profile, never the
        // shape of what is counted.
        count: (text) => resolved.count(text),
        countBatch: (texts) => (texts.length === 0 ? 0 : resolved.countBatch(texts)),
        kind: resolved.profileId,
    }
}

// ============================================================================================
// §5.4 — the guarded counting surface
// ============================================================================================

/** A count that either produced a number or did not. No third state, and no silent substitution. */
export type CountAttempt = { ok: true; value: number } | { ok: false; cause: unknown }

export function tryCount(counter: OverflowTokenCounter, text: string): CountAttempt {
    try {
        const value = counter.count(text)
        if (!Number.isSafeInteger(value) || value < 0) {
            return { ok: false, cause: new Error(`Invalid overflow count (${counter.kind})`) }
        }
        return { ok: true, value }
    } catch (cause) {
        return { ok: false, cause }
    }
}

export function tryCountBatch(counter: OverflowTokenCounter, texts: string[]): CountAttempt {
    try {
        const value = counter.countBatch(texts)
        if (!Number.isSafeInteger(value) || value < 0) {
            return { ok: false, cause: new Error(`Invalid overflow batch count (${counter.kind})`) }
        }
        return { ok: true, value }
    } catch (cause) {
        return { ok: false, cause }
    }
}

/**
 * §5.4 growth row — byte length for the FAILED TERM ONLY, labelled, structural allowances kept.
 *
 * "For the failed term only" is the whole point: the caller keeps its per-message overhead, its
 * image allowances and its clamping, and substitutes bytes for exactly the text it could not
 * count. A whole-calculation fallback would discard allowances the policy explicitly retains.
 */
export function degradedBatchTokens(
    transaction: OverflowProjectionTransaction | null | undefined,
    term: string,
    texts: string[],
): number {
    recordDegradation(transaction, term)
    return texts.length === 0 ? 0 : byteLength(texts.join(" "))
}

/** The same, for a single-text term. */
export function degradedTokens(
    transaction: OverflowProjectionTransaction | null | undefined,
    term: string,
    text: string,
): number {
    recordDegradation(transaction, term)
    return byteLength(text)
}

export function recordDegradation(
    transaction: OverflowProjectionTransaction | null | undefined,
    term: string,
): void {
    if (!transaction) return
    const existing = transaction.degradation
    if (!existing) {
        transaction.degradation = {
            status: degradedStatusFor(transaction.profile?.profileId ?? null),
            profileId: transaction.profile?.profileId ?? null,
            terms: [term],
            droppedCandidates: [],
        }
        return
    }
    if (!existing.terms.includes(term)) existing.terms.push(term)
}

/**
 * §5.4 candidate row — a DROPPED candidate, credited zero.
 *
 * Kept separate from `terms` because the consequences differ and conflating them would hide the
 * one that matters for recovery: a degraded term still contributes a (conservative) number, while
 * a dropped candidate contributes nothing AND removes recoverable capacity. §5.4 is explicit that
 * "dropping every uncountable candidate may leave insufficient recoverable capacity" — so the
 * count of what was dropped is the evidence an operator needs, not an implementation detail.
 */
export function recordDroppedCandidate(
    transaction: OverflowProjectionTransaction | null | undefined,
    identifier: string,
): void {
    if (!transaction) return
    if (!transaction.degradation) {
        transaction.degradation = {
            status: degradedStatusFor(transaction.profile?.profileId ?? null),
            profileId: transaction.profile?.profileId ?? null,
            terms: [],
            droppedCandidates: [identifier],
        }
        return
    }
    if (!transaction.degradation.droppedCandidates.includes(identifier)) {
        transaction.degradation.droppedCandidates.push(identifier)
    }
}

/** The §5.4 identity-and-limits log payload: the label, the original P, and the affected terms. */
export function degradationLogFields(
    degradation: OverflowCountDegradation | null | undefined,
): Record<string, unknown> | null {
    if (!degradation) return null
    return {
        degradedStatus: degradation.status,
        degradedFromProfileId: degradation.profileId,
        degradedTerms: degradation.terms,
        droppedCandidates: degradation.droppedCandidates,
    }
}
