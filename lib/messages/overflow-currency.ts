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
    ContextCountBasis,
    CoveredProjectionPart,
    OverflowCountDegradation,
    OverflowCounterIdentity,
    OverflowProjectionOrigin,
    OverflowProjectionProfile,
    OverflowProjectionTransaction,
    ProjectionCurrency,
    ProviderReadingIdentity,
    SessionState,
} from "../state"
import { epochBodyDescriptor } from "../state/ordinary-accounting"
// Leaf edge, safe against the cycle rule: `basis-notice`'s only import is type-only.
import { markCounterUsed } from "../accounting/basis-notice"
import { LEGACY_BODY_PROFILE_ID } from "../accounting/legacy-body-counter"
import type { AppliedCallCounting } from "./active-representation"
import {
    overflowCounterForKind,
    resolveOverflowTokenCounter,
    type OverflowTokenCounter,
} from "../token-utils"

/**
 * CP-ctx-058 L5a fixes — RECORD THAT THE PROJECTION COUNTER ACTUALLY COUNTED.
 *
 * L4 marks ordinary use so a session discloses an unsupported or unconfirmed basis once. Overflow
 * arithmetic was unmarked, and the gap is not cosmetic: an OVERFLOW-ONLY session has no ordinary
 * accounting at all, so an unqualified route could shape every withholding decision the user
 * experiences and disclose nothing. Astra measured exactly that — growth 255, zero notices.
 *
 * The mark is keyed the same way L4 keys it (`hasCounterBeenUsed(state.countedProfileIds, id)`),
 * so the ordinary gate is untouched. Incumbent fallbacks are marked by their COUNTER KIND
 * (`bytelen`, `claude2x1.35`) because that is their whole identity — there is no profile id to
 * name, and "the declared fallback's status" is precisely what L4 discloses for ordinary.
 *
 * DIAGNOSTIC DUTY, never able to fail the arithmetic it observes — the same containment rule
 * `markOrdinaryUse` established. A state with no scope records nothing and counts normally.
 */
function markProjectionUse(state: SessionState, counterId: string): void {
    // ⚠ A SEPARATE LEDGER FROM ORDINARY USE, and the separation is the fix.
    //
    // Both marks used to land in `countedProfileIds`. On a GPT class-proxy route the ORDINARY
    // selection resolves the same `o200kBaseLiteral` the projection counts through, so a
    // projection-only mark satisfied the ordinary gate and the notice claimed "context accounting"
    // for work that was purely overflow. Two different claims about the session need two different
    // pieces of evidence; sharing one set made them indistinguishable by construction.
    const scope = state?.countedProjectionBasisIds
    if (!scope) return
    markCounterUsed(scope, counterId)
}

/**
 * CP-ctx-058 L5a fixes 2 — WRAP THE COUNTER SO USE IS MARKED WHERE COUNTING HAPPENS.
 *
 * The same construction `sessionBoundCounter` uses for ordinary, and for the same reason: a mark
 * placed at a call site is a mark some future producer reaches around, while a mark on the object
 * fires wherever that object is used, with no per-site edit and no way to opt out. Marking at
 * resolution instead made "a counter was chosen" indistinguishable from "arithmetic happened",
 * and the notice claims the latter.
 */
function markingCounter(
    state: SessionState,
    counter: OverflowTokenCounter,
    basisId: string,
): OverflowTokenCounter {
    return {
        count(text: string): number {
            // ⚠ ONLY WHEN THERE IS REAL WORK. An empty string is not arithmetic, and marking on
            // the call rather than on the content is how a projection that counted nothing came to
            // claim it had counted.
            if (text.length > 0) markProjectionUse(state, basisId)
            return counter.count(text)
        },
        countBatch(texts: string[]): number {
            // `countBatch([])` returns 0 without touching the tokenizer, and a batch of empty
            // strings is the same. Either marked the profile and produced a first-use notice for a
            // session whose projection had no post-reading content at all.
            if (texts.some((text) => text.length > 0)) markProjectionUse(state, basisId)
            return counter.countBatch(texts)
        },
        kind: counter.kind,
    }
}

/**
 * CP-ctx-058 L5a fixes 3 B8 / R11 — EMIT: the identity an incumbent KIND is recorded under.
 *
 * This is the arithmetic a projection is ACTUALLY denominated in, reduced to one comparable string.
 * Not "the profile id or else legacy". A null profile means the declared incumbent, and the
 * incumbents are genuinely different arithmetics from one another and from unscaled legacy:
 * `bytelen` counts bytes, `claude2x1.35` scales, `o200k` is a different vocabulary entirely.
 * Collapsing them all onto the legacy id made a legacy-valued queue look compatible with a bytes
 * or scaled projection, which is precisely how 462 legacy tokens were credited against a
 * projection that was not in legacy tokens.
 *
 * ⚠ `claude2` IS unscaled legacy, and mapping it back is load-bearing rather than tidy: §5.2
 * row 4's resumed HOLD carries the legacy descriptor as its P, and an unqualified Claude route
 * with `anthropicTokenFactor: 1` resolves the plain `claude2` kind. Both are the same arithmetic
 * the queue was valued in, so both must keep auto-applying — a gate that retained them would stall
 * queue-first recovery on exactly the sessions that have no modern profile to move to.
 */
function normalizedIncumbentIdentity(kind: string): string {
    // ⚠ A FACTOR OF EXACTLY 1 IS UNSCALED LEGACY ARITHMETIC, and the kind is spelled `claude2x1`
    // rather than `claude2` — matching the bare literal alone left a route that produces
    // NUMERICALLY IDENTICAL counts to the legacy counter looking like a different currency. That
    // over-retains: queue-first recovery would stall on sessions whose arithmetic actually agrees,
    // which is the opposite error from the one B8 fixes and just as real. The factor is parsed
    // rather than string-matched so this holds for any spelling of one.
    const scaled = /^claude2x(.+)$/.exec(kind)
    if (kind === "claude2" || (scaled && Number(scaled[1]) === 1)) return LEGACY_BODY_PROFILE_ID
    return kind
}

/**
 * CP-ctx-058 R11 — PARSE: the incumbent counter KIND a stored identity denotes, or `null`.
 *
 * ⚠ THE INVERSE OF THE RULE ABOVE, AND IT LIVES BESIDE IT FOR THE REASON THE DEFECT EXISTED. The
 * two halves were written by different code: this module EMITTED the normalized `legacy-claude2`
 * for a factor-1 incumbent (correctly — B8), while the coherence check asked
 * `overflowCounterForKind`, which knows only counter KINDS and has never heard of a profile id. So
 * a legitimate 56,761 O was born unprovable and its successor refused a lineage this module had
 * itself produced. Emitting and parsing from one place is what makes "what the writer stores, the
 * reader accepts" a property rather than a hope.
 *
 * Reconstructing `legacy-claude2` as plain `claude2` is exact, not approximate: `claude2x1` scales
 * by one, and `Math.ceil` of an integer is that integer. The only thing lost is which of the two
 * numerically identical spellings the route originally used, which no consumer can act on.
 *
 * `null` for a kind that cannot be reconstructed — a guessed factor is a guessed currency, and the
 * answer to that is refusal.
 */
function incumbentKindForIdentity(identity: string): string | null {
    const kind = identity === LEGACY_BODY_PROFILE_ID ? "claude2" : identity
    return overflowCounterForKind(kind) ? kind : null
}

/**
 * CP-ctx-058 R11 — THE ONE CONSTRUCTOR. Two entry branches, one output, no other producer.
 *
 * ⚠ WHY A CONSTRUCTOR RATHER THAN A FIELD ASSIGNMENT AT EACH SITE. The currency was previously
 * assembled at whichever site needed it, from whatever that site happened to hold, and every such
 * site reached for the ROUTE when it needed the incumbent half. Three audit rounds each closed one
 * of them — the gate (R8), the executable counter (R9), then the writeback — while another still
 * did it, because closing a site is not closing a class. A single constructor is: there is nowhere
 * else a currency can come from, and the census test pins that.
 *
 * `from: "route"` — a FRESH binding. The caller has already decided P (§5.2's rows: Q for a measured
 * base, E otherwise); this resolves the declared incumbent when that decision was "no qualified
 * profile", which is the one legitimate route read in the system.
 *
 * `from: "stored"` — a CONTINUATION. Validates coherence and reconstructs the counter kind, so
 * "provable" means precisely "the thing that will be asked for can be produced" rather than a
 * separate, driftable opinion about it. Returns `null` when the stored evidence cannot prove its
 * own currency — the two halves disagreeing, or an unreconstructible kind — and `null` is the
 * refusal R10 turned from a boolean into a decision.
 */
export type ProjectionCurrencyFromRoute = {
    from: "route"
    identity: OverflowCounterIdentity
    /** Q or E as the caller's §5.2 row decided; `null` means "no qualified profile applies". */
    profile: OverflowProjectionProfile | null
}

export type ProjectionCurrencyFromStored = { from: "stored"; basis: ContextCountBasis }

export type ProjectionCurrencyInput = ProjectionCurrencyFromRoute | ProjectionCurrencyFromStored

/**
 * A FRESH binding ALWAYS has a currency — the route always declares an incumbent, even when it
 * qualifies no profile. Stated as an overload so no caller needs a non-null assertion, which is the
 * same reasoning R5 used on the factory cast: an invariant the compiler carries cannot be forgotten.
 */
export function projectionCurrency(input: ProjectionCurrencyFromRoute): ProjectionCurrency
/** A CONTINUATION may fail to prove its own currency, and `null` is R10's refusal. */
export function projectionCurrency(input: ProjectionCurrencyFromStored): ProjectionCurrency | null
export function projectionCurrency(input: ProjectionCurrencyInput): ProjectionCurrency | null {
    if (input.from === "route") {
        if (input.profile) {
            return {
                identity: input.profile.profileId,
                profile: input.profile,
                incumbentKind: null,
                provenance: "fresh-from-route",
            }
        }
        // THE ONE LEGITIMATE ROUTE READ. A fresh binding's incumbent IS whatever this route
        // declares — that is what stops the fix freezing every session to its first arithmetic.
        const kind = resolveOverflowTokenCounter(input.identity).kind
        return {
            identity: normalizedIncumbentIdentity(kind),
            profile: null,
            incumbentKind: kind,
            provenance: "fresh-from-route",
        }
    }
    const basis = input.basis
    if (basis.origin !== "overflow-projection") return null
    const identity = basis.projectionIdentity
    if (typeof identity !== "string" || identity.length === 0) return null
    const profile = basis.projectionProfile ?? null
    if (profile) {
        // QUALIFIED — the two halves must agree about the currency. A mismatch means neither is
        // authoritative, so there is nothing to continue.
        if (identity !== profile.profileId) return null
        return { identity, profile, incumbentKind: null, provenance: "continued-from-stored" }
    }
    // INCUMBENT — no profile, so the identity is the whole of it and must reconstruct.
    const incumbentKind = incumbentKindForIdentity(identity)
    if (!incumbentKind) return null
    return { identity, profile: null, incumbentKind, provenance: "continued-from-stored" }
}

/**
 * The gate, reading the currency object rather than re-deriving either side.
 *
 * P != E means the staged queue — valued in E — is unvalued in P. Both the builder and the
 * continuation call this, so the two can never answer it by two expressions that agree until one
 * is edited.
 */
function requiresPValuationFor(
    gateEpochIdentity: string | undefined,
    currency: ProjectionCurrency,
): boolean {
    return (gateEpochIdentity ?? LEGACY_BODY_PROFILE_ID) !== currency.identity
}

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
/**
 * R8 — E FOR THE GATE, resolved one way for both binders.
 *
 * "E" in `requiresPValuation` means *the arithmetic the staged queue was valued in*, which is the
 * session's retained ordinary epoch — unscaled legacy when it names none. It is emphatically NOT
 * whatever epoch the builder was handed: the overflow-only binder legitimately passes a SYNTHETIC
 * epoch derived from the outgoing model, because that is how a session with no ordinary accounting
 * obtains a P at all. Deriving E from that compared P against itself, so the gate read `false` on
 * exactly the path with no ordinary accounting to correct it.
 *
 * Exported and required below so both binders resolve E by the same call rather than by two
 * expressions that agree until one is edited.
 */
export function retainedEpochArithmeticIdentity(ordinaryEpoch: string | null): string {
    return epochBodyDescriptor(ordinaryEpoch)?.profileId ?? LEGACY_BODY_PROFILE_ID
}

export function buildOverflowProjectionTransaction(input: {
    identity: OverflowCounterIdentity
    epoch: string | null
    /**
     * R8 — the session's RETAINED ordinary epoch, for the gate only. Required rather than optional:
     * a defaulted parameter is how the synthetic-epoch defect would quietly return at the next call
     * site, and making it required puts the enumeration in the compiler's hands.
     */
    ordinaryEpoch: string | null
    heldLegacy: boolean
    reading?: ProviderReadingIdentity | null
    base?: number | null
    outgoing: OverflowProjectionTransaction["outgoing"]
    origin?: OverflowProjectionOrigin
    /**
     * CP-ctx-058 L5a fixes B1 — this step's base is an ADMITTED PROVIDER MEASUREMENT.
     *
     * The distinction §5.2 turns on, and it is not readable from the epoch: row 1 (measured) takes
     * **P = Q**, the OUTGOING model's profile, because a provider total is not a local estimate and
     * the local terms adjusting it belong to the model about to receive them. Rows 2-3 (ordinary
     * derived, HOLD) take **P = E**, because the base itself was produced by E's arithmetic and
     * relabelling it Q would claim a reconstruction that never happened.
     */
    measuredBase?: boolean
    /** Q — the outgoing model's profile, when one qualifies. */
    outgoingProfile?: OverflowProjectionProfile | null
}): OverflowProjectionTransaction {
    const descriptor = epochBodyDescriptor(input.epoch)
    const isLegacy = descriptor?.profileId === LEGACY_BODY_PROFILE_ID
    // E — the accepted reading's profile. A legacy descriptor is E only for a HELD legacy estimate
    // (§5.2 row 4); on a fresh selection the same descriptor means "no qualified profile applies",
    // whose answer is the declared incumbent fallback — `profile: null`.
    const epochProfile: OverflowProjectionProfile | null =
        descriptor && (!isLegacy || input.heldLegacy)
            ? {
                  profileId: descriptor.profileId,
                  algorithmRevision: descriptor.algorithmRevision,
                  assetId: descriptor.assetId,
              }
            : null
    // §5.2 row 1 takes Q; everything else takes E.
    //
    // ⚠ Q IS NOT "THE QUALIFIED PROFILE, OR ELSE E". For a measured base the row is unconditional,
    // and an unqualified outgoing route's Q is its DECLARED PER-JOB FALLBACK — `claude2×factor` for
    // an unqualified Claude model, `bytelen` for an unknown non-Claude one (§5.3 fallback
    // selection). Reaching for `epochProfile` when Q was null collapsed row 1 back onto rows 2-3
    // and denominated the local terms in the READING's profile, which is the exact substitution
    // row 1 exists to forbid.
    //
    // `profile: null` IS how a declared incumbent is carried — `resolveTransactionCounter` resolves
    // it through `identity` and gets the multiplier or bytes — so the measured case simply keeps
    // Q as it found it, null included. The earlier `LEGACY_BODY_PROFILE_ID` guard in
    // `outgoingRequestProfile` remains correct and is what makes this safe: it refuses *unscaled
    // legacy* as a qualified Q, leaving the declared fallback to be applied here instead.
    const measured = input.measuredBase === true
    const profile = measured ? (input.outgoingProfile ?? null) : epochProfile
    // R8 — resolved from the session's retained epoch, independently of `input.epoch` above.
    const gateEpochIdentity = retainedEpochArithmeticIdentity(input.ordinaryEpoch)
    // R11 — CONSTRUCTED ONCE, READ EVERYWHERE. The §5.2 row decision above chooses P; the
    // constructor turns that decision plus the route into the one value every later consumer reads.
    // This is the system's only legitimate route read for currency purposes.
    const currency = projectionCurrency({ from: "route", identity: input.identity, profile })
    const origin: OverflowProjectionOrigin =
        input.origin ??
        (measured ? "provider-measured" : profile && isLegacy ? "legacy-hold" : "ordinary-epoch")
    return {
        currency,
        identity: input.identity,
        origin,
        outgoing: input.outgoing,
        reading: input.reading ?? null,
        countedScope: input.epoch,
        base: input.base ?? null,
        degradation: null,
        // P != E: the staged queue is valued in E and therefore unvalued in P.
        //
        // ⚠ COMPARE ACTUAL ARITHMETIC IDENTITY. Legacy arithmetic is a real E — that much the
        // previous form got right — but it then mapped BOTH absent profiles to the legacy id, and
        // a null P does not mean legacy: it means the DECLARED INCUMBENT, which is `bytelen` for an
        // unknown model and `claude2×factor` for an unqualified Claude one. Neither is unscaled
        // legacy arithmetic. So a real legacy-valued queue installed against a bytes or scaled
        // projection and its credit was subtracted in the wrong unit — the same mixed-basis
        // subtraction the gate exists to stop, surviving one layer deeper than the previous fix
        // reached.
        //
        // Each side now answers "what arithmetic is this actually in?":
        //   E — the epoch's profile, or unscaled legacy when it names none;
        //   P — a qualified profile id, or the declared incumbent's own kind, EXCEPT that a plain
        //       `claude2` incumbent IS unscaled legacy and must compare equal to it, which is what
        //       lets §5.2 row 4's resumed HOLD keep auto-applying.
        // R8 — E comes from the RETAINED ordinary epoch, never from `input.epoch`.
        //
        // `epochProfile` is derived from whatever epoch the builder was handed, and on the
        // overflow-only path that is a SYNTHETIC epoch built from the outgoing model. Comparing
        // against it compared P with itself: the audit measured this gate reporting `false` on the
        // overflow-only binder for the identical case the ordinary binder reported `true`, with
        // actual E still Opus. Stored below so the continuation reads the same value rather than
        // re-deriving from `countedScope`, which carries the same synthetic epoch.
        gateEpochIdentity,
        requiresPValuation: requiresPValuationFor(gateEpochIdentity, currency),
    }
}

/**
 * R2 — §5.2 ROW 5 MADE EXECUTABLE: continue the value's own projection lineage.
 *
 * Applied by a binder once its step-1 decision is known to have adopted NO usable reading (and so,
 * on that path, performed no HOLD recomputation — the applier never runs). A separate operation
 * rather than a branch inside `buildOverflowProjectionTransaction`, because the builder runs before
 * that decision exists: it is the same seam at which the bound `reading` is already settled.
 *
 * WHAT THE AUDIT MEASURED WITHOUT THIS: an o200k O value of 56,732 survived the step, and the
 * enrolled successor bound P back to Opus / the ordinary epoch — the projection continued in an
 * arithmetic that did not produce its own base. Both branches also rebuilt `degradation` clean, so
 * a degraded projection presented itself as healthy for as long as the value lived.
 *
 * The descriptor is rebuilt from the retained COUNTED SCOPE, not from `basisId`: the scope is the
 * epoch string and embeds profileId + algorithmRevision + assetId (§5.6), which is the full triple
 * P needs, while `basisId` is deliberately only the bare id.
 *
 * Returns whether it applied, so the caller knows to re-resolve the executable counter — P has
 * changed, and a counter resolved against the pre-continuation profile would denominate the terms
 * in the arithmetic this function just corrected.
 */
/**
 * R10 — is a projection-origin basis PROVABLE?
 *
 * Coherence is what makes a retained O usable, and the two shapes are checked for what each one
 * actually needs:
 *   - QUALIFIED — a profile is present and the stored identity is that profile's id. A mismatch
 *     means the two halves disagree about the currency, and neither is authoritative.
 *   - INCUMBENT — no profile, and the identity reconstructs to a real counter. `overflowCounterForKind`
 *     is the same function that later builds it, so "coherent" here means precisely "the thing that
 *     will be asked for can be produced" rather than a separate, driftable opinion about it.
 *
 * Exported so the writeback constructor and this runtime check share one rule: a second copy is how
 * a basis becomes representable through one path and refused through the other.
 */
export function isProvableProjectionBasis(basis: ContextCountBasis): boolean {
    // R11 — ONE RULE, NOT A SECOND OPINION. This used to restate the coherence checks inline, and
    // the restatement is exactly where defect 3 lived: it asked `overflowCounterForKind`, which
    // knows counter KINDS, about an identity this module had normalized to a PROFILE ID. Asking the
    // constructor instead makes "provable" mean "a currency can actually be built from it" by
    // construction, so the predicate cannot drift from what the continuation will do next.
    return projectionCurrency({ from: "stored", basis }) !== null
}

/**
 * R10 — the three answers a continuation can give, because two were never enough.
 *
 * `refused` is the one the boolean could not express. An unprovable O basis previously returned
 * `false`, which the binder read as "not a continuation" and answered by leaving its freshly built
 * transaction in place — so an unprovable lineage continued on a GUESSED currency instead of being
 * declined. Measured: omitting the identity retained the numeric base 56,732, and omitting the
 * profile as well reinterpreted it under `claude2x1.35`. Refusal must reach the binder.
 */
export type ContinuationOutcome = "continued" | "not-applicable" | "refused"

export function applyRetainedOverflowContinuation(
    transaction: OverflowProjectionTransaction,
    retained: ContextCountBasis | null | undefined,
): ContinuationOutcome {
    if (!retained || retained.origin !== "overflow-projection") return "not-applicable"
    // R10/R11 — a projection origin that cannot prove its own currency is REFUSED, not guessed at,
    // and the CONSTRUCTOR is the single home for that judgment: it validates coherence and
    // reconstructs the incumbent kind in one step, so "is it provable" and "what will be used"
    // cannot become different questions answered by different code. That split is precisely how a
    // legitimate factor-1 incumbent came to be born unprovable.
    //
    // The check runs at runtime as well as in the type because process state can be hand-built or
    // arrive from a producer outside `lib/`; the type closes the door for producers we compile.
    const currency = projectionCurrency({ from: "stored", basis: retained })
    if (!currency) return "refused"
    // ⚠ R2′ — P COMES FROM THE CARRIED IDENTITY, NOT FROM THE SCOPE'S DESCRIPTOR.
    //
    // The superseded form rebuilt P via `epochBodyDescriptor(retained.countedScope)`. That scope is
    // the ordinary EPOCH, so its descriptor is **E's** — reconstructing from it silently rebuilt E
    // and called it P. Measured: a real **o200k** O value continued under **Opus**, with or without
    // the epoch cleared. Worse, both sides of the gate then derived from the same descriptor, so
    // `requiresPValuation` read **false** and a queue valued in E was admitted against a projection
    // that was not in E — the exact mixed-basis admission the gate exists to refuse.
    //
    // `countedScope` answers "what was counted"; `currency.identity` answers "in which currency".
    // Only the second can bind P, and it is stored rather than recomputed because a declared
    // incumbent's identity depends on the outgoing route's kind and factor — recomputing it against
    // a route that has since changed answers a different question than the one the value carries.
    //
    // R9/R11 — the arithmetic this value is denominated in now travels onto the step as ONE object,
    // so the executable counter resolves FROM IT rather than from whatever route is current now.
    transaction.currency = currency
    transaction.origin = "overflow-projection"
    transaction.countedScope = retained.countedScope
    transaction.degradation = retained.degradation
    transaction.coveredParts = retained.coveredParts ?? null
    // R8 — E is the gate identity BOUND THIS STEP, not a re-derivation from `countedScope`.
    //
    // `countedScope` is now O's own scope, and before it was overwritten it was whatever epoch the
    // builder was handed — the synthetic one on the overflow-only path. Either way it is the wrong
    // source for E. `gateEpochIdentity` is resolved once per binding from the retained ordinary
    // epoch by one shared helper, so both binders answer this question identically.
    //
    // R11 — and P is the CURRENCY OBJECT'S own identity rather than a third derivation. The
    // superseded form fell back to deriving from the route whenever the stored identity was absent;
    // that fallback was unreachable (the coherence check already refuses an absent identity) and was
    // one more place a route could silently supply a currency.
    transaction.requiresPValuation = requiresPValuationFor(transaction.gateEpochIdentity, currency)
    return "continued"
}

/**
 * §5.4's UNAVAILABLE-ARITHMETIC SHAPE: a counter that throws, carrying its degraded label.
 *
 * It used to return a byte counter, and that silently valued everything: a candidate was credited
 * 30,000 bytes against 4,501 P tokens, the projection recorded `full-success`, and the writeback
 * then threw on a number nothing could reconcile. Byte length is a valid DEGRADED SUBSTITUTE for an
 * additive term, and never a valid REMOVAL CREDIT — subtracting bytes from a P-denominated
 * projection is the mixed basis §5 exists to close.
 *
 * So the counter THROWS, and §5.4's guarded surface then applies the correct rule per path, which
 * is exactly what it was built to do: candidates drop with zero credit and are recorded, growth
 * takes labelled bytes for the failed term, reach takes the labelled non-credit fallback. One
 * shape, four correct outcomes, no site-by-site special-casing.
 *
 * The label is recorded for diagnostics but deliberately NOT marked as used: this counter never
 * completes a count, and a notice claiming arithmetic that only ever threw would be the same false
 * claim in the opposite direction.
 *
 * R11 — single-homed because BOTH arms of the resolver now need it: a qualified profile whose
 * engine did not initialize (the real, measured case) and an incumbent kind that cannot be
 * reconstructed (structurally unreachable, routed here rather than asserted).
 */
function unavailableCounter(
    transaction: OverflowProjectionTransaction,
    profileId: string,
): OverflowTokenCounter {
    recordDegradation(transaction, "profile-unavailable")
    transaction.projectionBasisId = degradedStatusFor(profileId)
    const unavailable = () => {
        throw new Error(`Ordinary body profile unavailable for projection (${profileId})`)
    }
    return { count: unavailable, countBatch: unavailable, kind: degradedStatusFor(profileId) }
}

/**
 * The transaction's executable counter, resolved from the PROCESS registry.
 *
 * ⚠ USE IS MARKED ON THE COUNTER, NOT HERE — "who counts, not who calls", which is the rule L4
 * established for ordinary and had to learn three times. Marking at RESOLUTION made an
 * overflow-only transform that resolved a counter and then performed zero physical counts emit a
 * first-use notice, which is the same false claim L4's own `countBody` mark was moved to avoid.
 * The returned counter marks inside `count`/`countBatch`, so a resolution that never counts stays
 * silent by construction.
 *
 * The earlier note here — that overflow arithmetic is not the ordinary estimate the disclosure
 * describes — was overruled: an overflow-only session on an unqualified route shapes every
 * withholding decision the user experiences, and it is the one session with no ordinary path to
 * disclose on its behalf. So the projection basis is disclosed too, incumbent fallbacks included,
 * and `projectionBasisId` carries the basis the notice gate must test.
 *
 * Metadata validity is NOT executable availability (EP-E, §5.3 step 7): a registered profile whose
 * engine did not initialize resolves to `null` here, and the answer is §5.4's non-blocking
 * degraded treatment — never a recast of the held number as old arithmetic, and never a throw.
 */
export function resolveTransactionCounter(
    state: SessionState,
    transaction: OverflowProjectionTransaction,
): OverflowTokenCounter {
    const currency = transaction.currency
    if (!currency.profile) {
        // (a) DECLARED INCUMBENT FALLBACK — no P was ever selected, because this route qualifies
        // no profile. Bytes for an unknown non-Claude model and `claude2×factor` for an unqualified
        // Claude one are the CP's explicit status quo until Phase B: a declared support status, not
        // a failure and not a degradation. Recording a degradation here would label every
        // unqualified session as broken and make the real failures below unfindable.
        // ⚠ R9/R11 — THE INCUMBENT IS THE CURRENCY'S OWN KIND, NEVER A FRESH ROUTE LOOKUP.
        //
        // `transaction.identity` is the CURRENT route. For a fresh binding that is exactly right —
        // the incumbent is whatever this route declares. For a CONTINUATION it is the defect: the
        // audit measured a `bytelen` O of 57,238 continuing under `o200k` after a switch to a
        // qualified GPT route, pricing new growth at 605 where the stored arithmetic gives 2,404.
        // A retained number is denominated in the arithmetic that produced it, not in the one the
        // session happens to be speaking now (CP §5.4: "Do not reinterpret a retained modern
        // estimate").
        //
        // Both provenances are served by ONE read. `fresh-from-route` recorded this route's kind at
        // construction; `continued-from-stored` recorded the kind that produced the number. The
        // route is consulted once, inside the constructor, and never again — which is what makes
        // the fix a closed class rather than a third patched site.
        const incumbent = overflowCounterForKind(currency.incumbentKind)
        // STRUCTURALLY UNREACHABLE, and routed rather than asserted. The constructor stores an
        // incumbent kind only after reconstructing it on both branches, so a null here means the
        // invariant itself broke. It takes §5.4's existing unavailable-arithmetic answer rather
        // than a `!`: this runs at BINDING time, outside the guarded counting surface, so a
        // TypeError here would escape into the hook — which §5.4 forbids outright.
        if (!incumbent) return unavailableCounter(transaction, currency.incumbentKind)
        // The declared fallback's own status IS its basis — `bytelen`, `claude2x1.35` — because no
        // profile id names it. L4 discloses a declared fallback for ordinary; this is the same
        // disclosure for the projection job, and `projectionBasisId` is what the notice gate reads
        // instead of a hardcoded ordinary fallback id that this route never uses.
        transaction.projectionBasisId = incumbent.kind
        return markingCounter(state, incumbent, incumbent.kind)
    }
    const resolved = state.ordinaryCounters?.resolveDescriptor(currency.profile) ?? null
    if (!resolved) {
        // (b) FAILURE — a P WAS selected and its engine is unavailable (EP-E: metadata validity is
        // not executable availability). §5.4 governs, and the fix is which SHAPE this returns.
        //
        // It used to return a byte counter, and that silently valued everything: a candidate was
        // credited 30,000 bytes against 4,501 P tokens, the projection recorded `full-success`,
        // and the writeback then threw on a number nothing could reconcile. Byte length is a valid
        // DEGRADED SUBSTITUTE for an additive term, and never a valid REMOVAL CREDIT — subtracting
        // bytes from a P-denominated projection is the mixed basis §5 exists to close.
        //
        // So the counter THROWS, and §5.4's guarded surface then applies the correct rule per
        // path, which is exactly what it was built to do: candidates drop with zero credit and are
        // recorded, growth takes labelled bytes for the failed term, reach takes the labelled
        // non-credit fallback. One shape, four correct outcomes, no site-by-site special-casing.
        return unavailableCounter(transaction, currency.profile.profileId)
    }
    transaction.projectionBasisId = resolved.profileId
    return markingCounter(
        state,
        {
            // Batch semantics are IDENTICAL on both sides — `createOrdinaryBodyCounter` and
            // `estimateTokensBatch` both `join(" ")` — so this adapter changes the profile, never
            // the shape of what is counted.
            count: (text) => resolved.count(text),
            countBatch: (texts) => (texts.length === 0 ? 0 : resolved.countBatch(texts)),
            kind: resolved.profileId,
        },
        resolved.profileId,
    )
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

/** One step's input-form policy, without a runtime edge out of the representation algebra. */
export function appliedCallCountingFor(state: SessionState, counter: OverflowTokenCounter): AppliedCallCounting {
    return {
        counter,
        scope: state.sessionId ?? "",
        onDegradation: () => recordDegradation(state.overflowBoundEffects?.transaction, "applied-call-input-eligibility"),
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

/**
 * CP-ctx-058 L5a fixes — §5.2 ROW 5: the value now on the state came from OVERFLOW, so say so.
 *
 * After an O writeback the transaction still read `ordinary-epoch`, which describes where the step
 * STARTED rather than what produced the number that is now current. Row 5 requires the projection
 * origin and descriptor to be carried explicitly, precisely because "`derived` plus the ordinary
 * epoch is insufficient" evidence for a successor — the ordinary epoch did not produce this value.
 *
 * P, scope and base are deliberately untouched: the currency did not change when overflow wrote
 * its projection — it IS the currency the projection was denominated in.
 */
export function recordProjectionWriteback(
    transaction: OverflowProjectionTransaction | null | undefined,
): void {
    if (!transaction) return
    transaction.origin = "overflow-projection"
}

/**
 * CP-ctx-058 §5.3 step 6 / EP-D-ii — the RETAINED basis for a value overflow itself wrote.
 *
 * The transient transaction dies with the transform (EP-D-i); this is what the NEXT transform has
 * to reason from, and §5.2 row 5 is explicit about why a bare `derived` + ordinary epoch will not
 * serve: "`derived` plus the ordinary epoch is insufficient, especially overflow-only. Carry the
 * projection origin/descriptor explicitly, not a reconstructed ordinary/legacy pair."
 *
 * `consumedReasoning` is the row's other half — "reasoning already consumed". The projected figure
 * already contains the carry, which is why the writeback zeroes it; recording the amount is what
 * lets a successor prove the reasoning was consumed ONCE rather than infer it from a zero that
 * could equally mean "there was none".
 *
 * Read from the transaction AFTER `recordProjectionWriteback` has set its origin, so the transient
 * record stays the single authority for that word rather than this function spelling it a second
 * time. With no transaction bound — a direct `applyOverflowProtection`, or a tool outside any
 * transform — the origin is still overflow's, and only the DESCRIPTOR is unknown: the honest record
 * is the origin with a null basis, never a carried predecessor that would credit E for a number
 * overflow produced.
 */
export function projectionWritebackBasis(
    transaction: OverflowProjectionTransaction | null | undefined,
    consumedReasoning: number,
    fallbackScope: string | null,
    /**
     * R7 — every part this projection's growth term priced, including any withholding notice the
     * same pass created. A successor charges what lies outside this set, exactly once.
     */
    coveredParts: CoveredProjectionPart[] | null,
): ContextCountBasis {
    return {
        origin: transaction?.origin ?? "overflow-projection",
        basisId:
            transaction?.projectionBasisId ?? transaction?.currency.profile?.profileId ?? null,
        countedScope: transaction?.countedScope ?? fallbackScope,
        consumedReasoning,
        degradation: transaction?.degradation ?? null,
        // R2′ — recorded at the writeback, where P is still known. `projectionIdentity` is the
        // authority for the currency comparison; `projectionProfile` is the descriptor it names,
        // null for a declared incumbent whose identity is its kind rather than a profile.
        //
        // ⚠ R11 — THE TRANSACTION'S CURRENCY, NOT A RECONSTRUCTION FROM THE CURRENT ROUTE.
        //
        // This used to recompute the identity from `(profile, identity)`, and for a CONTINUED
        // INCUMBENT that reads the route — which is not what priced the number. Measured: a
        // `bytelen` O continued correctly under a qualified GPT route and EXECUTED in bytes, but
        // its second writeback recorded `o200k`; the validator accepted it, and the next transform
        // then priced new growth at 605 where the stored arithmetic gives 2,404. A producer defect:
        // the writeback recorded the route it was standing on rather than the currency it spent.
        //
        // The qualified arm was never route-derived — a present profile short-circuited the old
        // helper — so this changes exactly the incumbent arm, which is what the control pins.
        projectionIdentity: transaction?.currency.identity ?? null,
        projectionProfile: transaction?.currency.profile ?? null,
        coveredParts,
    }
}

export function recordDegradation(
    transaction: OverflowProjectionTransaction | null | undefined,
    term: string,
): void {
    if (!transaction) return
    const existing = transaction.degradation
    if (!existing) {
        transaction.degradation = {
            status: degradedStatusFor(transaction.currency.profile?.profileId ?? null),
            profileId: transaction.currency.profile?.profileId ?? null,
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
            status: degradedStatusFor(transaction.currency.profile?.profileId ?? null),
            profileId: transaction.currency.profile?.profileId ?? null,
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
