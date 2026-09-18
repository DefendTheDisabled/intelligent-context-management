/**
 * CP-ctx-058 A4 — ONE informational basis, and the invalidation rule that keeps a cached amount
 * honest about which basis produced it.
 *
 * ============================================================================================
 * WHAT THIS MODULE IS FOR
 * ============================================================================================
 *
 * Before A4, every informational amount ICM showed — the tool cache's per-output size, the async
 * region list, promotion's `(~N tokens)`, `/icm context`'s categories, and the topology block's
 * fixed-tier subtraction — reached `countTokens`, i.e. Claude-2 arithmetic, REGARDLESS of which
 * model the session was actually running. Meanwhile the topology CENSUS beside them counted
 * through `decideObservationCounter`. So one block could report its columns under a modern
 * profile and its `fixed` tier under Claude-2, and a GPT session's promotion line reported Claude
 * numbers for an o200k conversation. That is the mixed-basis defect A4 exists to close.
 *
 * THE DECISION IS NOT REIMPLEMENTED HERE. `decideObservationCounter` already IS A4's ordered
 * rule — prefer a resolvable accepted epoch consistent with the report's provenance; otherwise a
 * legitimately established current basis with its status; and where the reading/request relation
 * is unresolved, preserve `unavailable` versus `declared-fallback` rather than inventing a modern
 * current amount. Adding a second decision function would be the one change guaranteed to let the
 * census and its neighbours disagree again, so this module RE-EXPORTS that decision and adds only
 * the vocabulary a CACHED amount needs.
 *
 * ============================================================================================
 * WHY A FORM IDENTITY AND NOT JUST A COUNTER IDENTITY
 * ============================================================================================
 *
 * A4: "Cached entries carry counter descriptor AND presented-form identity and are
 * invalidated/recounted when either changes." The two are independent failure modes:
 *
 *   - the DESCRIPTOR changes when the session's basis moves (a legacy→modern handoff, a model
 *     switch mid-session, an epoch restore). An amount counted under Claude-2 and relabelled
 *     under a modern profile is EP-10's named defect: "Renaming a cached Claude-2 amount is not
 *     updating it."
 *   - the PRESENTED FORM changes when ICM manages the output — a prune replaces a body with a
 *     notice, an extract-distill replaces it with managed text. The cached amount then describes
 *     bytes that are no longer in the request.
 *
 * Either alone leaves the other undetected, which is why both are keys rather than one.
 *
 * ============================================================================================
 * THE FORM IDENTITY IS A DIGEST, AND HERE IS WHY IT IS NOT A CHEAPER PROXY
 * ============================================================================================
 *
 * The obvious cheap identity is `kind + span count + total characters`. It is REJECTED here: two
 * different bodies of equal length and span count collide, and the consequence of a collision is
 * a silently stale amount — the exact class this rule exists to prevent. A structural proxy that
 * fails silently in the case it is meant to catch is not a safeguard.
 *
 * So the identity includes a digest over the span text with a separator, which makes span
 * BOUNDARIES part of the identity (`["ab","c"]` and `["a","bc"]` differ). The cost is one linear
 * pass over text that has already been materialized — strictly cheaper than the tokenization it
 * avoids, and for a WASM counter dramatically so, because it never crosses the module boundary.
 *
 * ⚠ THE DIGEST WAS 32-BIT FNV-1a AND THAT WAS WRONG. Corrected rather than quietly swapped,
 * because the reasoning is what a successor would otherwise re-derive. FNV-1a was chosen as "a
 * change detector, not a cryptographic hash" — true of its PURPOSE and irrelevant to its WIDTH.
 * 32 bits gives a ~50% collision chance across roughly 77,000 distinct forms, and a long session's
 * tool cache holds up to 1,000 live entries revalued every transform. The audit found a real one
 * by deterministic search through the production cache producers: two equal-length, equal-span
 * bodies sharing `raw-terminal:2:39:7d950d41`, where the cache republished 17 for a body whose
 * true count was 16.
 *
 * THE POINT IS NOT THAT 32 BITS IS SMALL. It is that this digest carries a REUSE DECISION whose
 * failure mode is a silently wrong number — the precise defect the structural proxy was rejected
 * for above. Having refused a proxy that fails silently, accepting a digest that fails silently
 * at a computable rate was the same error one level down. The identity is now SHA-256 over the
 * same joined spans, truncated to 128 bits, which is not a performance concern: it is one pass
 * over already-materialized text, in native code, against a tokenization it still avoids.
 *
 * `kind`, `spans` and `chars` are retained ALONGSIDE the digest rather than replaced by it. They
 * cost nothing, they make a mismatch legible in a log line, and they mean a digest collision must
 * also coincide in three structural facts to go undetected.
 */

import { createHash } from "node:crypto"
import type { SessionState } from "../state/types"
import { countBody } from "../state/ordinary-accounting"
import { decideObservationCounter, type CounterDecision } from "./context-observation"

export { decideObservationCounter }
export type { CounterDecision }

/**
 * A4's decision for a whole report and its component estimates.
 *
 * ONE call per report, not one per amount. A4: "One report and its component estimates use that
 * same decision." Resolving per amount would let a report's own rows disagree if state changed
 * between them, and would pay the decision cost N times for an answer that cannot vary within a
 * single render.
 */
export function resolveInformationalBasis(state: SessionState): CounterDecision {
    const decision = decideObservationCounter(state)
    // CP-ctx-058 L4 fixes 2 (R3) — bind this report's decision to the SESSION whose arithmetic it
    // will do, so `countInformational` can record use per-session without a session parameter
    // threaded through ten call sites (or an ambient "current session", which CP A1 forbids).
    //
    // Keyed on object identity in a WeakMap: a decision is already a per-report, per-session
    // object, so the mapping is exact and needs no new field on `CounterDecision` — which would
    // otherwise ripple to every construction site for the fourth time in this CP.
    if (decision.kind !== "unavailable" && state.countedProfileIds) {
        decisionScopes.set(decision, state.countedProfileIds)
    }
    return decision
}

/** Decision object -> the session use-set to record into. Weak, so decisions stay collectable. */
const decisionScopes = new WeakMap<object, Set<string>>()

/**
 * The cached-amount validity key for a basis: the counter's descriptor identity, or `null` when
 * no basis is available.
 *
 * `null` is deliberately NOT a sentinel string. An unavailable basis must never compare equal to
 * a cached key, and a string would eventually be chosen to match one.
 */
export function basisIdentityOf(decision: CounterDecision): string | null {
    return decision.kind === "unavailable" ? null : decision.counterId
}

/**
 * Count under a resolved basis, or WITHHOLD.
 *
 * `undefined` means withheld, and it is the return for both of A4's withholding cases: the basis
 * itself is unavailable, or the count failed at operation time. §5.4's diagnostic row governs
 * both — "Withhold its amount and any dependent total; preserve known basis/status and unrelated
 * successful amounts. Do not abort the request."
 *
 * THIS FUNCTION NEVER THROWS, and that is the whole contract. `countBody` throws
 * `OrdinaryAccountingError` by design, because ordinary ACCOUNTING must fail loudly rather than
 * proceed on a guess. A diagnostic has the opposite duty: a number nobody asked for must not take
 * down a request. Same evidence, different duty — the same asymmetry `valueCensus` already
 * documents against `activeOrdinaryCounter`.
 *
 * ZERO IS NOT THE FALLBACK. Returning `0` on failure would publish a fabricated quantity
 * indistinguishable from a genuinely empty body, which is the substitution §2.6 and §5.4 forbid.
 * Callers render an absent amount by omitting it, never by showing zero.
 */
export function countInformational(
    decision: CounterDecision,
    text: string | readonly string[],
): number | undefined {
    if (decision.kind === "unavailable") return undefined
    // CP-ctx-058 L4 fixes 2 (R3) — record the use against THIS session, not globally. Marked on
    // the attempt, because a withheld amount whose cause IS the basis still shaped what the user
    // sees. A decision with no bound scope (hand-constructed in a test, or built outside
    // `resolveInformationalBasis`) simply records nothing rather than falling back to a global.
    decisionScopes.get(decision)?.add(decision.counter.profileId)
    try {
        return countBody(decision.counter, text)
    } catch {
        return undefined
    }
}

/**
 * The form digest: SHA-256 over the joined spans, truncated to 128 bits.
 *
 * 128 bits is not chosen for cryptographic strength — nothing here is adversarial. It is chosen so
 * the collision probability over any realistic corpus of presented forms is far below every other
 * failure mode in this system, which is the property a reuse decision actually needs. The
 * truncation keeps the identity short enough to sit in a log line and be compared by eye.
 */
function formDigest(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32)
}

/**
 * The presented-form identity of the spans an amount was counted over.
 *
 * `kind` names the active representation (`raw-terminal`, `journal-body`, `journal-prune`, …) so
 * a form transition is caught even in the pathological case where a replacement digests the same
 * as what it replaced.
 */
export function presentedFormIdentity(kind: string, texts: readonly string[]): string {
    let chars = 0
    for (const text of texts) chars += text.length
    // U+0000 as separator: it cannot occur in host-delivered text, so a span boundary can never be
    // forged by content that merely contains the separator.
    return `${kind}:${texts.length}:${chars}:${formDigest(texts.join("\u0000"))}`
}

/** A cached amount and the two identities that make it valid. */
export interface CachedInformationalAmount {
    /** `undefined` when withheld — never `0` as a stand-in. */
    readonly tokens: number | undefined
    /** The counter descriptor that produced `tokens`; `undefined` when withheld. */
    readonly basisId: string | undefined
    /** The presented form that produced `tokens`; `undefined` when withheld. */
    readonly formId: string | undefined
}

/**
 * The withheld amount, exported so a caller that cannot even reach spans — an output with no live
 * body, a region resolved absent — expresses withholding as the SAME value the basis layer does,
 * rather than hand-building a triple and risking a partial one.
 */
export const WITHHELD_AMOUNT: CachedInformationalAmount = Object.freeze({
    tokens: undefined,
    basisId: undefined,
    formId: undefined,
})

const WITHHELD = WITHHELD_AMOUNT

/**
 * Revalue a cached amount, recounting ONLY when the basis or the presented form has changed.
 *
 * THE REUSE GATE REQUIRES ALL THREE FACTS TO AGREE, and requires the cached amount to exist. A
 * cached entry carrying a `basisId` but no `tokens` is not a valid reuse — it is a previously
 * withheld amount, and reusing it would republish a withholding as a count.
 *
 * ON WITHHOLDING, THE IDENTITIES ARE CLEARED WITH THE AMOUNT. Retaining a stale `basisId` beside
 * an absent amount would make the next call compare against a basis that did not produce
 * anything, and a later matching basis would then "reuse" a hole. §5.4 requires withholding the
 * amount while preserving the KNOWN basis/status — the status lives on the decision and the
 * observation, which are untouched here; this entry simply holds no amount.
 *
 * Earlier successful, independent entries are never revisited by this function, which is §5.4's
 * "previously successful independent cache updates need not be rolled back" expressed as scope:
 * one entry in, one entry out.
 */
export function revalueCachedAmount(
    decision: CounterDecision,
    cached: Partial<CachedInformationalAmount> | undefined,
    formId: string,
    texts: readonly string[],
): CachedInformationalAmount {
    const basisId = basisIdentityOf(decision)
    if (basisId === null) return WITHHELD
    if (
        cached !== undefined &&
        cached.tokens !== undefined &&
        cached.basisId === basisId &&
        cached.formId === formId
    ) {
        return { tokens: cached.tokens, basisId, formId }
    }
    const tokens = countInformational(decision, texts)
    return tokens === undefined ? WITHHELD : { tokens, basisId, formId }
}
