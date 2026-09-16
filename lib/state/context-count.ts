import type { ContextCountBasis, ContextUsageProvenance, SessionState } from "./types"
import {
    activeOrdinaryCounter,
    bodyCounterId,
    resolveEpochBodyCounter,
    unwrapCounter,
} from "./ordinary-accounting"

type CounterpartDisposition =
    | { kind: "omit" }
    | {
          kind: "common" | "paired"
          legacyCount?: number
          source: NonNullable<SessionState["ordinaryCounterpart"]["current"]>["source"]
          baseline?:
              | { kind: "retain" | "clear" }
              | { kind: "set"; anchorMessageId: string; anchorCreatedAt: number }
      }

export type ContextCountUpdate =
    | {
          count: null
          usagePct: null
          provenance: null
      }
    | {
          count: number
          usagePct: number | null
          provenance: Exclude<ContextUsageProvenance, null>
      }

/**
 * CP-ctx-058 §5.3 step 6 — how THIS write settles the value's retained provenance (EP-D-ii).
 *
 * Three dispositions, and the default is the one that is safe to forget. Omitting it means "an
 * ordinary write".
 *
 * ⚠ R1 (L5b-ii-a fixes) — PROVENANCE FOLLOWS THE PRODUCER, AND THERE IS NO DEFAULT. This field is
 * REQUIRED: a caller that omits it fails typecheck, which is what makes the enumeration the
 * compiler's job rather than a reviewer's.
 *
 * The superseded design inferred the disposition from `provenance` — measured established, derived
 * carried. It was wrong in a way a producer-driven audit caught and review had not: a HOLD growth
 * recomputation writes `provenance: "derived"`, so an INDEPENDENTLY recomputed `anchor + growth`
 * number inherited a preceding overflow projection's label. Measured: a HOLD of 73,151 arriving
 * after an O value of 77,312 was tagged `overflow-projection` and re-armed its 900 consumed
 * reasoning. The number's producer, not the number's predecessor, decides its provenance.
 *
 *   - a full `ContextCountBasis` — the OVERFLOW writebacks, which alone know P, the counted scope
 *     and the reasoning they consumed;
 *   - `{ kind: "establish" }` — a genuine accepted reading, a baseline arm, or a HOLD
 *     recomputation: fresh lineage from the active epoch, degradation cleared. §5.3 step 6's "an
 *     independently valid reading or baseline replaces the value". Explicit rather than inferred
 *     from the `counterpart.baseline` disposition beside it: that would be a PROXY for the reason,
 *     and it answers "carry" for an anchorless baseline arm, which genuinely does replace.
 *   - `{ kind: "carry" }` — the SAME lineage, whose magnitude may have moved by an in-currency
 *     adjustment the caller itself applied (preflight subtracting an applied queue delta). What
 *     must be unchanged is the PROVENANCE, not the number: a basis records what produced the
 *     lineage, so removing content from a value does not change what counted it. A caller that
 *     contributes NEW arithmetic — a recomputation from an anchor — is a different producer and
 *     must establish instead.
 *   - `{ kind: "clear" }` — session reinitialization (R3). The basis goes null and both use
 *     ledgers empty together, so a reinitialized session cannot answer a provenance question with
 *     a previous session's evidence.
 */
export type ContextCountBasisDisposition =
    | ContextCountBasis
    | { kind: "carry" }
    | { kind: "establish" }
    | { kind: "clear" }

export type ContextCountUpdateWithCounterpart = ContextCountUpdate & {
    counterpart?: CounterpartDisposition
    /** REQUIRED — see the disposition docblock above. There is deliberately no default. */
    basis: ContextCountBasisDisposition
}

/**
 * CP-ctx-058 §5.3 step 6 / EP-D-ii — settle the provenance this value carries forward.
 *
 * EP-E's refinement of the sole-writer invariant: "§5.5's sole-writer basis/origin invariant is the
 * SAME guard with a different predicate — instead of demanding a legacy witness, demand a
 * resolvable basis tag." Keeping the one place that can lie about provenance as the one place that
 * is checked.
 *
 * Pure with respect to `state`: it READS the carried basis and writes nothing, so the caller
 * decides when the value lands and both exits below can settle it identically.
 */
function retainedBasisFor(
    state: SessionState,
    update: ContextCountUpdateWithCounterpart,
): ContextCountBasis | null {
    // `null` count means no value, so no provenance. Keeps the same structural pairing the header
    // below describes for the count/provenance triple.
    if (update.count === null) return null
    const requested = update.basis
    // A full record: the OVERFLOW writebacks, which alone hold P, the counted scope and the
    // reasoning they consumed. Taken verbatim — this function must not second-guess a caller that
    // knows strictly more than it does.
    if ("origin" in requested) return requested
    // R3 — session reinitialization. The ledgers are emptied by the writer alongside this.
    if (requested.kind === "clear") return null
    // ⚠ NO INFERENCE FROM `provenance`. The superseded form read "derived" as "carries", which is
    // what let a HOLD recomputation wear a preceding overflow projection's label (see the
    // disposition docblock). The caller states which producer made this number; this function only
    // obeys.
    if (requested.kind === "carry" && state.contextCountBasis) {
        // §5.2 row 5 / §5.3 step 6 — the successor keeps the predecessor's basis, origin, counted
        // scope, consumed reasoning and degradation, WHOLE.
        //
        // ⚠ Returned UNCHANGED rather than rebuilt with today's scope, and that is the subtle half.
        // Refreshing `countedScope` to the current epoch would leave the value claiming a scope
        // that never produced it — a derived successor of an overflow projection is still that
        // projection's number, which is precisely why row 5 says "keep O's actual basis/origin and
        // counted scope" rather than "keep O's origin".
        return state.contextCountBasis
    }
    // ESTABLISH — a measured reading, an explicit baseline replacement, or the session's first
    // value. Degradation is cleared here and only here: §5.3 step 6 ends the carry at "an
    // independently valid reading or baseline", and this is that boundary.
    //
    // `basisId` uses the SAME direct resolvability test as the counterpart witness below, never a
    // `try`/`catch`. Catching would silently widen to every other failure and record `null` as
    // though the epoch were merely absent — the exact widening the B3 fix rejected.
    const resolvable =
        state.ordinaryCounterEpoch === null ||
        resolveEpochBodyCounter(state, state.ordinaryCounterEpoch) !== null
    return {
        origin: update.provenance === "measured" ? "provider-measured" : "ordinary-epoch",
        // ONE SHAPE FOR THIS FIELD — the bare profile id, NOT `bodyCounterId`'s JSON triple.
        //
        // The overflow writeback fills this same field from `projectionBasisId`, which is a bare
        // profile id or a declared fallback's own kind (`bytelen`, `claude2x1.35`). Establishing a
        // triple here would make one field carry two incomparable shapes depending on which writer
        // produced the value, so nothing downstream could compare a retained basis against a
        // projection basis without first knowing which path had written it.
        //
        // Narrowing loses nothing. EP-D's minting rule makes `profileId` an immutable key on its
        // own — any changed text rule, preprocessing, frame convention or vocabulary asset mints a
        // new one — and the full descriptor triple remains recoverable from `countedScope`, whose
        // epoch string embeds profileId, algorithmRevision and assetId (§5.6).
        basisId: resolvable ? activeOrdinaryCounter(state).profileId : null,
        countedScope: state.ordinaryCounterEpoch,
        degradation: null,
    }
}

/**
 * Sole post-construction writer for the displayed context count. Its discriminated input makes
 * `lastTokenCount === null ⇔ lastTokenCountProvenance === null` structural rather than a convention
 * each accounting path must remember independently.
 */
export function setContextCount(state: SessionState, update: ContextCountUpdateWithCounterpart): void {
    // CP-ctx-058 §5.3 step 6 — resolved BEFORE any mutation, so the carry arm reads the value's
    // actual predecessor rather than something this call has already half-replaced, and so both
    // exits below settle from one decision instead of two that must be kept agreeing.
    const nextBasis = retainedBasisFor(state, update)
    // R3 — SESSION REINITIALIZATION CLEARS THE LEDGERS WITH THE BASIS, in one place.
    //
    // A SID change replaces `contextAwareness` wholesale, which zeroes the count but leaves the
    // retained basis and BOTH use ledgers holding the previous session's evidence — so a
    // reinitialized session could answer a provenance question, or suppress a first-use notice,
    // from a conversation it no longer is. The three are one fact about "what this session has
    // counted", so they are cleared together by the writer that owns the first of them rather than
    // by three statements a future reinit path must remember to repeat.
    if ("kind" in update.basis && update.basis.kind === "clear") {
        state.countedProfileIds.clear()
        state.countedProjectionBasisIds.clear()
    }
    if (update.count === null) {
        if (update.counterpart?.kind !== "omit") {
            state.ordinaryCounterpart = { current: null, baseline: null }
        }
    } else if (update.counterpart?.kind !== "omit") {
        // CP-ctx-058 L5a fixes B3 — AN UNAVAILABLE ENGINE MUST NOT TAKE DOWN THE WRITEBACK.
        //
        // `activeOrdinaryCounter` THROWS when the retained epoch names a profile whose engine did
        // not initialize in this process. It is called here only to build the legacy COUNTERPART
        // WITNESS below (`bodyCounterId(ordinary)`, and the modern/legacy classification) — the
        // twin bookkeeping L6 retires. So an unresolvable engine aborted a writeback whose COUNT
        // was perfectly well-formed, and it did so at the end of a projection that had already
        // completed: measured as a `full-success` projection followed by a throw.
        //
        // §5.4 governs, and the ruling is explicit — record the degradation, do not throw. The
        // degradation is already on the transaction by this point: `resolveTransactionCounter`
        // records `profile-unavailable` when it first fails to resolve P, which is strictly
        // earlier than any writeback it could reach. So the only thing owed here is to stop
        // throwing and to decline to invent a witness that cannot be built.
        //
        // Resolvability is tested DIRECTLY rather than by catching, so this discriminates the one
        // condition it means and leaves every other error propagating: matching on an exception
        // message would silently widen the moment that message changed.
        const epochResolvable =
            state.ordinaryCounterEpoch === null ||
            resolveEpochBodyCounter(state, state.ordinaryCounterEpoch) !== null
        if (!epochResolvable) {
            // The same "no witness" shape the `count === null` branch above writes. Honest: there
            // is no counterpart because the engine that would produce it is gone — not a paired
            // value, and not a fabricated one.
            state.ordinaryCounterpart = { current: null, baseline: null }
            // The basis is settled on THIS exit too. An unresolvable engine costs the numeric
            // WITNESS (there is nothing to build it from); it does not cost the value's
            // provenance, which is the record §5.3 step 7 relies on to avoid recasting a held
            // modern number as old arithmetic. Dropping it here would make the degraded path the
            // one path that forgets what it is denominated in.
            state.contextCountBasis = nextBasis
            state.contextAwareness.lastTokenCount = update.count
            state.contextAwareness.lastUsagePct = update.usagePct
            state.contextAwareness.lastTokenCountProvenance = update.provenance
            return
        }
        const ordinary = activeOrdinaryCounter(state)
        const legacy = state.ordinaryCounters.legacy
        const explicit = update.counterpart
        if (
            explicit?.kind === "paired" &&
            (!Number.isSafeInteger(explicit.legacyCount) || explicit.legacyCount! < 0)
        ) {
            throw new Error("Paired legacy context count must be a nonnegative safe integer")
        }
        // UNWRAPPED identity (CP-ctx-058 L4 fixes 4): `ordinary` is session-bound, so a bare `!==`
        // against the raw registry counter is ALWAYS true and every legacy session would be
        // misclassified as modern, demanding a witness it never had to supply.
        if (!explicit && update.provenance === "derived" && unwrapCounter(ordinary) !== legacy) {
            throw new Error("Modern derived context count requires a paired legacy witness")
        }
        const value = {
            epoch: state.ordinaryCounterEpoch,
            ordinaryCounterId: bodyCounterId(ordinary),
            ordinaryCount: update.count,
            legacyCounterId: bodyCounterId(legacy),
            legacyCount: explicit?.kind === "paired" ? explicit.legacyCount! : update.count,
            source: explicit?.source ?? (update.provenance === "measured" ? "provider" : "hold"),
        }
        const baseline = explicit?.baseline
        state.ordinaryCounterpart.current = value
        if (baseline?.kind === "clear") state.ordinaryCounterpart.baseline = null
        else if (baseline?.kind === "set") {
            state.ordinaryCounterpart.baseline = {
                ...value,
                anchorMessageId: baseline.anchorMessageId,
                anchorCreatedAt: baseline.anchorCreatedAt,
            }
        }
    }
    state.contextCountBasis = nextBasis
    state.contextAwareness.lastTokenCount = update.count
    state.contextAwareness.lastUsagePct = update.usagePct
    state.contextAwareness.lastTokenCountProvenance = update.provenance
}
