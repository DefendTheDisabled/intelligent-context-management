/** CP-ctx-065 §§7.2–7.3. These are priced components, not reasoning/signature bytes. */
export interface RemovalComponents {
    readonly ordinary: number
    readonly reasoning: number
    readonly framing: number
}

export interface RemovalScope {
    readonly removed: RemovalComponents
    readonly added: number
}

export interface ScopedRemovalAccounting {
    readonly pre: RemovalScope
    readonly post: RemovalScope
}

export interface RemovalAdjustment {
    readonly baselineCount?: number
    readonly baselineReasoningCarry?: number
    readonly structureRevision: typeof GUARDED_STRUCTURE_REVISION
    readonly preCount: number
    readonly postCount: number
    readonly count: number
    readonly preDelta: number
    readonly postDelta: number
    readonly withheldCredit: boolean
    readonly degraded: boolean
}

/** Pending correction, carried until a genuine reading; not a new counter epoch. */
export interface RemovalGuardHold {
    readonly structureRevision: typeof GUARDED_STRUCTURE_REVISION
    readonly degraded: boolean
}

export const REMOVAL_GUARD_QUALIFIER =
    "The removal estimate exceeded the context it could debit. Until the next provider reading, the context count credits less of the removal than estimated."
export const GUARDED_STRUCTURE_REVISION = "structure-v3-guarded-reasoning"

export const emptyRemoval = (): RemovalComponents => ({ ordinary: 0, reasoning: 0, framing: 0 })
export const removalTotal = (value: RemovalComponents): number =>
    value.ordinary + value.reasoning + value.framing

export function addRemoval(a: RemovalComponents, b: RemovalComponents): RemovalComponents {
    return {
        ordinary: a.ordinary + b.ordinary,
        reasoning: a.reasoning + b.reasoning,
        framing: a.framing + b.framing,
    }
}

/** Additions cannot justify a removal: they did not contribute to its basis. */
export function guardRemovalApplication(
    base: number,
    growth: number,
    accounting: ScopedRemovalAccounting,
    postRemovalBasis = growth,
    preRemovalBasis = base,
): RemovalAdjustment {
    const scopedDebit = (scope: RemovalScope, reasoning: boolean) =>
        scope.removed.ordinary + scope.removed.framing + (reasoning ? scope.removed.reasoning : 0)
    const contradictory = (reasoning: boolean) =>
        scopedDebit(accounting.pre, reasoning) > preRemovalBasis ||
        scopedDebit(accounting.post, reasoning) > Math.max(0, postRemovalBasis) ||
        // A continued projection can already hold post-reading content in its base. Its
        // gross priced footprint is the debit basis; net re-pricing is still the count's
        // growth. The combined check prevents those overlapping budgets buying two debits.
        (scopedDebit(accounting.pre, reasoning) + scopedDebit(accounting.post, reasoning) > 0 &&
            scopedDebit(accounting.pre, reasoning) + scopedDebit(accounting.post, reasoning) >=
                base + growth)
    const contradicted = contradictory(true)
    const omitReasoning =
        contradicted &&
        (accounting.pre.removed.reasoning > 0 || accounting.post.removed.reasoning > 0)
    const degraded = contradicted && (!omitReasoning || contradictory(false))
    const debit = (scope: RemovalScope) =>
        degraded
            ? 0
            : scope.removed.ordinary +
              scope.removed.framing +
              (omitReasoning ? 0 : scope.removed.reasoning)
    const preDelta = debit(accounting.pre) - accounting.pre.added
    const postDelta = debit(accounting.post) - accounting.post.added
    const preCount = base - preDelta
    const postCount = growth - postDelta
    return {
        structureRevision: GUARDED_STRUCTURE_REVISION,
        preCount,
        postCount,
        count: preCount + postCount,
        preDelta,
        postDelta,
        withheldCredit: contradicted,
        degraded,
    }
}
