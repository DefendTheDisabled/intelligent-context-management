import type { ContextUsageProvenance, SessionState } from "./types"
import { activeOrdinaryCounter, bodyCounterId, unwrapCounter } from "./ordinary-accounting"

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
