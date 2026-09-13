import type { ContextUsageProvenance, SessionState } from "./types"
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

export type ContextCountUpdateWithCounterpart = ContextCountUpdate & {
    counterpart?: CounterpartDisposition
}

/**
 * Sole post-construction writer for the displayed context count. Its discriminated input makes
 * `lastTokenCount === null ⇔ lastTokenCountProvenance === null` structural rather than a convention
 * each accounting path must remember independently.
 */
export function setContextCount(state: SessionState, update: ContextCountUpdateWithCounterpart): void {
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
    state.contextAwareness.lastTokenCount = update.count
    state.contextAwareness.lastUsagePct = update.usagePct
    state.contextAwareness.lastTokenCountProvenance = update.provenance
}
