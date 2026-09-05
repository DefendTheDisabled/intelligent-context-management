/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (integration review correction, items A/E) — the pure
 * helper the real `compress.ts` producer uses to convert its own classification facts into
 * the canonical `StagedCompressOutputAuthorityEvidence` shape consumed by compile-time
 * candidate capture and direct candidate tests.
 *
 * `compress.ts` computes each `facts` set via an ADDITIVE pass alongside its EXISTING
 * short-circuiting classification control flow (which this correction leaves byte-for-byte
 * unchanged) — this module's only job is to fold those already-independent facts into
 * parent-keyed, canonically-ordered evidence. It does not itself decide what counts as held;
 * it only records what `compress.ts` tells it, once per applicable basis, deduplicated per
 * parent message.
 */
import type { RawMessageIndex, StagedCompressOutputAuthorityEvidence, SurvivingParentBasis } from "./types"
import { CANONICAL_SURVIVING_PARENT_BASIS_ORDER } from "./output-authority-candidate-validators"

/**
 * The classification facts `compress.ts` observes, independently of its existing short-circuit
 * control flow. `configuredProtectedToolIds`/`fileHeldToolIds`/`stepHeldToolIds` are tool-call
 * scoped (resolved to their parent message here); `protectedUserMessageIds`/
 * `stepHeldMessageIds`/`callbackHeldMessageIds` are already message-scoped, since a protected
 * user message or an async-callback's Task/step hold applies to the WHOLE message and a
 * callback parent may have no synchronous call ID to key on at all.
 *
 * `stepHeldMessageIds` is DISTINCT from `stepHeldToolIds` (integration verification item 2):
 * an async-callback message's own step-age hold is message-scale (the callback carries no
 * synchronous tool call to key a tool-scoped hold on), so it is recorded as its own `step-hold`
 * basis here rather than folded into `callbackHeldMessageIds`. Rev3 requires every
 * independently applicable basis to be recorded — a callback message held BOTH by step age and
 * by Task-name protection must yield canonical `['step-hold','callback-hold']`, not a single
 * collapsed `callback-hold`. `callbackHeldMessageIds` is therefore Task-hold-only: it names a
 * message held because it is an unreleased async Task callback (`compressProtectsTask` without
 * a grant) OR because it is a not-yet-finalized `retryable` callback candidate — the latter has
 * no promotion escape (§0.7 is silent on it) and is recorded here for the same reason: it is a
 * real, currently-effective hold on the message, independent of whether step protection also
 * applies.
 */
export interface OutputAuthorityClassificationFacts {
    messagePreserveIds: readonly string[]
    configuredProtectedToolIds: readonly string[]
    fileHeldToolIds: readonly string[]
    stepHeldToolIds: readonly string[]
    stepHeldMessageIds: readonly string[]
    protectedUserMessageIds: readonly string[]
    callbackHeldMessageIds: readonly string[]
}

/**
 * Folds independently-collected classification facts into stable, raw-transcript-ordered,
 * canonically-sorted `StagedCompressOutputAuthorityEvidence`. A tool ID that does not resolve
 * against `raw` is silently skipped HERE (evidence-collection is advisory; the topology
 * derivation that consumes this evidence is where an unresolved TARGET call — as opposed to an
 * unresolved HELD call contributing background evidence — is required to fail closed).
 */
export function buildOutputAuthorityEvidence(
    raw: RawMessageIndex,
    facts: OutputAuthorityClassificationFacts,
): StagedCompressOutputAuthorityEvidence {
    const basisByParent = new Map<string, Set<SurvivingParentBasis>>()

    function record(parentMessageId: string, basis: SurvivingParentBasis): void {
        let set = basisByParent.get(parentMessageId)
        if (!set) {
            set = new Set()
            basisByParent.set(parentMessageId, set)
        }
        set.add(basis)
    }

    function recordToolScoped(toolIds: readonly string[], basis: SurvivingParentBasis): void {
        for (const toolId of toolIds) {
            const parentMessageId = raw.toolsByCallId.get(toolId)?.parentMessageId
            if (parentMessageId !== undefined) record(parentMessageId, basis)
        }
    }

    recordToolScoped(facts.configuredProtectedToolIds, "configured-protection")
    recordToolScoped(facts.fileHeldToolIds, "file-hold")
    recordToolScoped(facts.stepHeldToolIds, "step-hold")
    // Integration verification item 2 — message-scoped step-hold (a callback's own step-age
    // hold), recorded as the SAME "step-hold" basis as the tool-scoped case above but from an
    // independent fact set, so a callback held by BOTH step age and Task-name protection
    // records BOTH bases rather than one collapsing into the other.
    for (const messageId of facts.stepHeldMessageIds) record(messageId, "step-hold")
    for (const messageId of facts.protectedUserMessageIds) record(messageId, "protected-user")
    for (const messageId of facts.callbackHeldMessageIds) record(messageId, "callback-hold")

    const externalBases = raw.orderedMessageIds
        .filter((id) => basisByParent.has(id))
        .map((parentMessageId) => {
            const bases = basisByParent.get(parentMessageId)
            return {
                parentMessageId,
                parentBases: CANONICAL_SURVIVING_PARENT_BASIS_ORDER.filter((basis) => bases?.has(basis)),
            }
        })

    const messagePreserveIds = new Set(facts.messagePreserveIds)
    return {
        messagePreserveIds: raw.orderedMessageIds.filter((id) => messagePreserveIds.has(id)),
        externalBases,
    }
}
