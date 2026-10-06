import type { ContextCountBasis, ContextUsageProvenance, SessionState } from "./types"
import { activeOrdinaryCounter, resolveEpochBodyCounter } from "./ordinary-accounting"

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
    | {
          kind: "establish"
          removalGuard?: import("../accounting/removal-guard").RemovalGuardHold | null
      }
    | { kind: "clear" }

/**
 * CP-ctx-058 L6b — RENAMED FROM `ContextCountUpdateWithCounterpart`, because the counterpart it
 * named is gone. `basis` is the only qualifier this update now carries, and it is the sole-writer
 * invariant §5.5 row 2 substitutes for the retired legacy witness.
 */
export type ContextCountUpdateWithBasis = ContextCountUpdate & {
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
    update: ContextCountUpdateWithBasis,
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
    const basisId = resolvable ? activeOrdinaryCounter(state).profileId : null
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
        basisId,
        countedScope: state.ordinaryCounterEpoch,
        degradation:
            update.provenance === "derived" &&
            (requested?.kind === "establish"
                ? requested.removalGuard === undefined
                    ? state.contextAwareness.postManagementBaseline?.removalGuard
                    : requested.removalGuard
                : undefined
            )?.degraded
                ? {
                      status: "removal-guard-hold",
                      profileId: basisId,
                      terms: ["removal"],
                      droppedCandidates: [],
                  }
                : null,
    }
}

/**
 * Sole post-construction writer for the displayed context count. Its discriminated input makes
 * `lastTokenCount === null ⇔ lastTokenCountProvenance === null` structural rather than a convention
 * each accounting path must remember independently.
 */
export function setContextCount(state: SessionState, update: ContextCountUpdateWithBasis): void {
    // CP-ctx-058 §5.3 step 6 — resolved BEFORE any mutation, so the carry arm reads the value's
    // actual predecessor rather than something this call has already half-replaced, and so both
    // exits below settle from one decision instead of two that must be kept agreeing.
    const nextBasis = retainedBasisFor(state, update)
    // CP-ctx-067 B3: a later write supersedes this step's projection. Never turn N into the base.
    state.nextRequestEstimate = null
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
    // CP-ctx-058 L6b — THE WITNESS BLOCK THAT STOOD HERE IS GONE, AND WITH IT TWO THROWS AND A
    // GUARD THAT ONLY EXISTED TO SURVIVE IT.
    //
    // It built `ordinaryCounterpart.current/baseline` — epoch, both counter ids, both counts, a
    // source label — and enforced the twin's own preconditions: "Paired legacy context count must
    // be a nonnegative safe integer" and "Modern derived context count requires a paired legacy
    // witness". §5.5 row 2 replaces exactly those with the sole-writer basis/origin invariant,
    // which `retainedBasisFor` above already enforces through a REQUIRED `basis` disposition the
    // compiler checks at every call site — a stronger guard than a runtime demand for a second
    // number, because it cannot be satisfied by accident.
    //
    // The L5a fixes-B3 `epochResolvable` guard goes with it, and that is a simplification rather
    // than a loss. Its whole purpose was that `activeOrdinaryCounter` THROWS for an unresolvable
    // epoch while the witness needed it — so a perfectly well-formed count was aborted after a
    // completed projection. Nothing in this writer calls `activeOrdinaryCounter` unguarded any
    // more: `retainedBasisFor`'s `basisId` is already gated by its own direct resolvability test,
    // recording `null` rather than throwing. The B3 property (an unavailable engine costs the
    // witness, never the value or its provenance) is now structural — there is no witness to cost.
    state.contextCountBasis = nextBasis
    state.contextAwareness.lastTokenCount = update.count
    state.contextAwareness.lastUsagePct = update.usagePct
    state.contextAwareness.lastTokenCountProvenance = update.provenance
}

export interface CapacityFigure {
    count: number
    provenance: Exclude<ContextUsageProvenance, null>
    currency: { kind: "projection"; identity: string } | { kind: "ordinary"; epoch: string | null }
    requiresPValuation: boolean
}

/** One pure selector for displayed and injection-time capacity amounts. */
export function getCapacityFigure(state: SessionState): CapacityFigure | null {
    const estimate = state.nextRequestEstimate
    if (estimate)
        return {
            count: estimate.count,
            provenance: "derived",
            currency: { kind: "projection", identity: estimate.currency },
            requiresPValuation: estimate.requiresPValuation,
        }
    const ca = state.contextAwareness
    if (ca.lastTokenCount === null || ca.lastTokenCountProvenance === null) return null
    return {
        count: ca.lastTokenCount,
        provenance: ca.lastTokenCountProvenance,
        currency: { kind: "ordinary", epoch: state.ordinaryCounterEpoch },
        requiresPValuation: false,
    }
}

export function getCapacityThresholdPct(
    state: SessionState,
    count = getCapacityFigure(state)?.count,
): number {
    if (count === undefined || !state.modelContextLimit) return 0
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    return usable > 0 ? Math.round((count / usable) * 100) : 0
}
