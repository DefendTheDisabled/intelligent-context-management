/**
 * CP-ctx-047 §3.5 - the body-target starvation footer.
 *
 * WHAT THIS REPLACES, AND WHY IT IS NOT A RENAME. The incumbent footer inferred its answer from
 * the RENDERED LIST: zero surviving displayed lines, plus a test for whether any queue exists.
 * Neither is proof of the claim it makes. "Nothing was displayed" conflates a genuinely empty
 * eligible population with one that was capped, filtered, or staged out of the display; and "some
 * queue exists" is not evidence that the queue COVERS every eligible target. §3.5 is explicit
 * that removing the display requires a truthful replacement of that inference rather than an
 * assertion that the old predicates were already exact. So the population is computed from the
 * real gates and passed in, and this module decides only which of three claims it supports.
 *
 * THE THREE PREDICATES ARE NOT A DEFAULT PLUS TWO EXCEPTIONS. Each names the same population
 * (tool outputs and Task callback regions) and the same relation (the enabled body operations),
 * and each is emitted only when its own evidence holds:
 *
 *   - every eligible target is covered by a staged operation  -> the all-queued claim
 *   - the population is KNOWN empty                           -> the none-eligible claim
 *   - membership needed for either claim is unavailable       -> the evidence-unavailable claim
 *
 * UNKNOWN IS NOT NONE. This is the distinction the module exists to hold. If a target's
 * eligibility cannot be established, the population is not empty - it is undetermined - and
 * rendering "nothing is eligible" would state as fact something the evidence does not support.
 * §3.5: "Silence is never rendered as 'nothing is eligible.'"
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It is not derived from the queue count (§3.5, and mass is not
 * eligibility). It does not repeat the operation count or planned reduction, because the
 * queue-status line already carries both (§3.5, §3.7) - which is why re-homing that line had to
 * land first, or this text would drop information nothing else provides. It prescribes no
 * execution and restates no reconciliation method: those live in the standing protocol, and U-8
 * governs - runtime feedback supplies facts the agent lacks, never directives its standing
 * instructions already carry. In particular it does NOT tell the agent that compress remains
 * available: a controlled probe found agents did not misread the all-queued footer as "management
 * complete", and the closure pull proved overdetermined, present with and without such a line.
 *
 * SCOPE, STATED ON EVERY BRANCH. The footer speaks only about tool outputs and Task callback
 * regions. Blocks and message-scale compression are outside its population, so none of the three
 * may read as a claim about management eligibility in general.
 */

/** The enabled body operations, from `resolveManagementCapabilities` - config AND host deny. */
export interface EnabledBodyOperations {
    readonly distill: boolean
    readonly prune: boolean
}

/**
 * The eligible output/region population, computed from the real admission, representation,
 * host-evidence and policy gates BEFORE display capping or staging suppression (§3.5).
 *
 * `unknown` is not a count. It carries the reason membership could not be established, and its
 * presence disqualifies both population claims regardless of what `total` and `queued` hold: a
 * partially-known population cannot support "all are queued" or "none are eligible".
 */
export type EligiblePopulation =
    | { readonly kind: "known"; readonly total: number; readonly queued: number }
    | { readonly kind: "unknown"; readonly cause: string }

export interface StarvationFooterInput {
    readonly enabled: EnabledBodyOperations
    readonly population: EligiblePopulation
}

/** §2.6's bound, reused: a controlled single-line label, never an exception dump. */
export const FOOTER_CAUSE_MAX_CODE_POINTS = 80

/**
 * §3.5's operation-name substitution, so a configuration never reads about a tool it lacks.
 */
export function enabledBodyOperationNames(enabled: EnabledBodyOperations): string | null {
    if (enabled.distill && enabled.prune) return "extract-distill or prune"
    if (enabled.distill) return "extract-distill"
    if (enabled.prune) return "prune"
    return null
}

/** CP-ctx-065 §8.6: the notice writer owns this clearing line's stored-delivery trigger. */
export function buildStarvationClearingLine(enabled: EnabledBodyOperations): string | null {
    const ops = enabledBodyOperationNames(enabled)
    return ops === null
        ? null
        : `Some tool outputs or Task callback regions currently eligible for ${ops} are not queued.`
}

/** Bound a cause to one line and §2.6's code-point cap. */
function boundCause(cause: string): string {
    const single = cause.replace(/[\r\n]+/g, " ").trim()
    const points = [...single]
    return points.length <= FOOTER_CAUSE_MAX_CODE_POINTS
        ? single
        : points.slice(0, FOOTER_CAUSE_MAX_CODE_POINTS).join("")
}

/**
 * Render the footer, or `null` when none applies.
 *
 * `null` has three distinct causes, deliberately not distinguished in the output, because in each
 * the footer's question is inapplicable or unnecessary rather than answered:
 *
 *   - COMPRESS-ONLY (no body operation enabled). §3.5: the footer does not render at all - its
 *     question is inapplicable, "not answered 'none'". Rendering the none-eligible line here
 *     would tell an agent nothing is eligible for operations it does not have.
 *   - SOME ELIGIBLE TARGETS ARE NOT QUEUED. Neither claim is true, and §3.5 says neither footer
 *     is needed: the ordinary case needs no feedback.
 *   - An empty population under no enabled operation, which is the first case again.
 */
export function buildStarvationFooter(input: StarvationFooterInput): string | null {
    const ops = enabledBodyOperationNames(input.enabled)
    // Compress-only is checked FIRST so no population state can reach a claim about operations
    // that do not exist for this agent.
    if (ops === null) return null

    const population = input.population

    // Unknown outranks both population claims. Ordered ahead of them rather than after, so a
    // partially-known population can never fall through into "all queued" or "none eligible".
    if (population.kind === "unknown") {
        return `Eligibility of tool outputs and Task callback regions for ${ops} unavailable: ${boundCause(population.cause)}.`
    }

    if (population.total === 0) {
        return `No tool outputs or Task callback regions currently eligible for ${ops}.`
    }

    if (population.queued === population.total) {
        return `All tool outputs and Task callback regions currently eligible for ${ops} are queued.`
    }

    // Some eligible, not all queued - the ordinary case. No footer.
    return null
}
