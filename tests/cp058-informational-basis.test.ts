/**
 * CP-ctx-058 L4 / T9 — one informational basis, and the form-aware invalidation rule.
 *
 * WHAT THESE TESTS ARE FOR, stated so a later reader does not have to infer it:
 *
 *  1. That a cached informational amount is invalidated by a change to EITHER its counter
 *     descriptor or its presented form — and, the half that is easy to omit, that an UNCHANGED
 *     pair does NOT recount. Without that negative control, "invalidation works" is satisfied by
 *     an implementation that simply recounts every time, which is not a cache and not the rule.
 *     The instrument is a counter that records its own invocations, so "did it recount?" is a
 *     MEASURED fact rather than an inference from a returned number.
 *
 *  2. That a counting failure WITHHOLDS the affected amount and leaves unrelated successful
 *     amounts standing, without aborting the request (CP §5.4's diagnostic row).
 *
 *  3. That the three basis outcomes stay DISTINGUISHABLE — `validated`, `declared-fallback` and
 *     `unavailable` — because A4's whole instruction where the reading/request relation is
 *     unresolved is to preserve that distinction rather than invent a modern current amount.
 *
 * The cache and `/icm context` cases drive the REAL producers (`syncToolCache`, `analyzeTokens`)
 * over a real `SessionState` whose registry carries
 * the instrumented counter, so selection happens through the real decision rather than a stub.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import {
    createOrdinaryBodyCounter,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterRegistry,
} from "../lib/accounting/ordinary-body-counter.js"
import { refreshToolEntryAmount, syncToolCache } from "../lib/state/tool-cache.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { COUNTER_CAUSES, type CounterDecision } from "../lib/messages/context-observation.js"
import {
    basisIdentityOf,
    countInformational,
    presentedFormIdentity,
    resolveInformationalBasis,
    revalueCachedAmount,
    WITHHELD_AMOUNT,
} from "../lib/messages/informational-basis.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import type { WithParts } from "../lib/state/types.js"

// ============================================================================
// Instruments
// ============================================================================

const THROW_ON = "%%COUNT-FAILS%%"

interface Instrument {
    readonly counter: OrdinaryBodyCounter
    /** Every text the primitive was actually asked to count, in order. */
    readonly seen: string[]
    calls(): number
}

/**
 * A REAL counter (built through `createOrdinaryBodyCounter`, so batch semantics are production's)
 * over an instrumented primitive. The primitive throws for any text containing `THROW_ON`, which
 * is how a failure is injected for ONE output while its neighbours still count.
 */
function instrument(profileId: string, revision = "1"): Instrument {
    const seen: string[] = []
    const counter = createOrdinaryBodyCounter(
        { profileId, algorithmRevision: revision, assetId: `asset-${profileId}` },
        (text: string) => {
            seen.push(text)
            if (text.includes(THROW_ON)) throw new Error("injected count failure")
            // Deliberately NOT length/4: a distinctive scale makes a wrong-counter result obvious.
            return text.length === 0 ? 0 : Math.max(1, Math.ceil(text.length / 3))
        },
    )
    return { counter, seen, calls: () => seen.length }
}

/** A registry whose `legacy` counter is the instrument — the shape a no-epoch state selects. */
function registryWith(legacy: OrdinaryBodyCounter): OrdinaryCounterRegistry {
    const same = (d: OrdinaryBodyCounterDescriptor) =>
        d.profileId === legacy.profileId &&
        d.algorithmRevision === legacy.algorithmRevision &&
        d.assetId === legacy.assetId
    return Object.freeze({
        legacy,
        synchronousFallbacks: () => Object.freeze([]),
        selectPreferred: () =>
            Object.freeze({
                counter: legacy,
                admission: "unavailable" as const,
                basis: "declared-fallback" as const,
                reason: "test registry",
                fallbackCause: "no-qualified-profile" as const,
                evidenceRef: null,
                classProxyId: null,
            }),
        resolvePreferred: () => legacy,
        resolveDescriptor: (d: OrdinaryBodyCounterDescriptor) => (same(d) ? legacy : null),
        describeDescriptor: (d: OrdinaryBodyCounterDescriptor) => (same(d) ? legacy : null),
        // CP-ctx-058 L4: no route table here, so no identity qualifies a profile.
        describeIdentity: () => null,
        isPrepared: () => true,
        prepareFor: async () => null,
        prepareDescriptor: async () => null,
    })
}

const decisionFor = (counter: OrdinaryBodyCounter): CounterDecision => ({
    kind: "declared-fallback",
    counter,
    counterId: JSON.stringify([counter.profileId, counter.algorithmRevision, counter.assetId]),
    classProxyId: null,
})

const UNAVAILABLE: CounterDecision = { kind: "unavailable", cause: COUNTER_CAUSES.noCurrentRequest }

const noopLogger = (): any => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
    forSession: () => noopLogger(),
})

function toolMessage(id: string, callID: string, output: string, created: number): WithParts {
    return {
        info: { id, role: "assistant", sessionID: "ses_test", time: { created } },
        parts: [
            { id: `${id}-step`, type: "step-start", messageID: id },
            {
                id: `${id}-tool`,
                type: "tool",
                messageID: id,
                callID,
                tool: "bash",
                state: {
                    status: "completed",
                    input: { command: "echo hi" },
                    output,
                },
            },
        ],
    } as any
}

// ============================================================================
// A. The presented-form identity discriminates
// ============================================================================

describe("CP-058 L4 — presented-form identity", () => {
    it("POSITIVE CONTROL: identical spans produce an identical identity", () => {
        assert.equal(
            presentedFormIdentity("raw-terminal", ["alpha", "beta"]),
            presentedFormIdentity("raw-terminal", ["alpha", "beta"]),
        )
    })

    it("THE CASE THE CHEAP PROXY WOULD MISS: same length and span count, different content", () => {
        // `kind + spans + chars` is IDENTICAL for these two. Only a digest separates them, and a
        // collision here is precisely the silently-stale amount the rule exists to prevent.
        const a = presentedFormIdentity("raw-terminal", ["abcd"])
        const b = presentedFormIdentity("raw-terminal", ["abce"])
        assert.notEqual(a, b, "equal-length different-content forms must not share an identity")
    })

    it("span BOUNDARIES are part of the identity", () => {
        // Same concatenation, different partition. Without the separator these would collide.
        assert.notEqual(
            presentedFormIdentity("raw-terminal", ["ab", "c"]),
            presentedFormIdentity("raw-terminal", ["a", "bc"]),
        )
    })

    it("the form KIND is part of the identity", () => {
        assert.notEqual(
            presentedFormIdentity("raw-terminal", ["same"]),
            presentedFormIdentity("journal-body", ["same"]),
        )
    })
})

// ============================================================================
// B. Invalidation — with the negative control that makes it mean something
// ============================================================================

describe("CP-058 L4 — cached-amount invalidation", () => {
    it("NEGATIVE CONTROL: an unchanged basis and form do NOT recount", () => {
        const i = instrument("p1")
        const d = decisionFor(i.counter)
        const form = presentedFormIdentity("raw-terminal", ["hello world"])

        const first = revalueCachedAmount(d, undefined, form, ["hello world"])
        assert.equal(i.calls(), 1, "the first valuation counts")
        assert.notEqual(first.tokens, undefined)

        const second = revalueCachedAmount(d, first, form, ["hello world"])
        assert.equal(i.calls(), 1, "an unchanged pair must be REUSED, not recounted")
        assert.equal(second.tokens, first.tokens)
        assert.equal(second.basisId, first.basisId)
        assert.equal(second.formId, first.formId)
    })

    it("a DESCRIPTOR change recounts", () => {
        const original = instrument("p1")
        const moved = instrument("p2")
        const form = presentedFormIdentity("raw-terminal", ["hello world"])

        const first = revalueCachedAmount(decisionFor(original.counter), undefined, form, [
            "hello world",
        ])
        const second = revalueCachedAmount(decisionFor(moved.counter), first, form, ["hello world"])

        assert.equal(moved.calls(), 1, "the new basis must count for itself")
        assert.notEqual(second.basisId, first.basisId, "the recorded basis moves with the counter")
    })

    it("a PRESENTED-FORM change recounts", () => {
        const i = instrument("p1")
        const d = decisionFor(i.counter)

        const first = revalueCachedAmount(d, undefined, presentedFormIdentity("raw-terminal", ["before"]), [
            "before",
        ])
        const second = revalueCachedAmount(
            d,
            first,
            presentedFormIdentity("journal-prune", ["after"]),
            ["after"],
        )

        assert.equal(i.calls(), 2, "a changed form must be recounted under the same basis")
        assert.notEqual(second.formId, first.formId)
        assert.equal(second.basisId, first.basisId, "the basis did not move, so its id must not")
    })

    it("a previously WITHHELD amount is never reused as a count", () => {
        const i = instrument("p1")
        const d = decisionFor(i.counter)
        const form = presentedFormIdentity("raw-terminal", ["body"])

        // Both identities agree, but there is no amount. Reusing this would republish a
        // withholding as though it were a measured zero-or-more.
        const stale = { tokens: undefined, basisId: basisIdentityOf(d)!, formId: form }
        const revalued = revalueCachedAmount(d, stale, form, ["body"])

        assert.equal(i.calls(), 1, "a hole must be recounted, not reused")
        assert.notEqual(revalued.tokens, undefined)
    })

    it("an unavailable basis withholds, and clears all three facts together", () => {
        const i = instrument("p1")
        const good = revalueCachedAmount(
            decisionFor(i.counter),
            undefined,
            presentedFormIdentity("raw-terminal", ["body"]),
            ["body"],
        )
        assert.notEqual(good.tokens, undefined)

        const withheld = revalueCachedAmount(UNAVAILABLE, good, good.formId!, ["body"])
        assert.deepEqual(withheld, WITHHELD_AMOUNT)
        assert.equal(withheld.basisId, undefined, "a stale basis must not survive a withholding")
        assert.equal(withheld.formId, undefined, "a stale form must not survive a withholding")
    })
})

// ============================================================================
// C. countInformational — never throws, never substitutes zero
// ============================================================================

describe("CP-058 L4 — countInformational", () => {
    it("an injected count failure WITHHOLDS rather than throwing or reporting zero", () => {
        const i = instrument("p1")
        const result = countInformational(decisionFor(i.counter), [THROW_ON])
        assert.equal(result, undefined, "a failed count is withheld")
        assert.notEqual(result, 0, "zero is a quantity, not an absence")
    })

    it("an unavailable basis withholds without consulting a counter", () => {
        assert.equal(countInformational(UNAVAILABLE, ["anything"]), undefined)
    })

    it("basisIdentityOf returns null — never a sentinel that could match a cached key", () => {
        assert.equal(basisIdentityOf(UNAVAILABLE), null)
    })
})

// ============================================================================
// D. Producer-driven — the REAL tool cache
// ============================================================================

describe("CP-058 L4 — tool cache, through the real producer", () => {
    const drive = (i: Instrument, messages: WithParts[]) => {
        const state = createSessionState(registryWith(i.counter))
        state.sessionId = "ses_test"
        const cfg = deepCloneConfig(defaultConfig)
        // Step protection is `state.currentStep - step < steps`, so in a fixture with no step
        // history EVERY tool is inside the protected window and is never cached — and therefore
        // never valued. Disabled here for the same reason `consumer-discrimination.test.ts`
        // disables it: recency must not be able to explain a missing amount, because the variable
        // under test is the VALUATION, not admission.
        cfg.contextAwareness.stepProtection = 0
        const callIds = messages.flatMap((m) =>
            (m.parts as any[]).filter((p) => p.type === "tool").map((p) => p.callID),
        )
        const active = buildManagementActiveView(state, messages, callIds)
        syncToolCache(state, cfg, noopLogger(), messages, new Set<string>(), active)
        const afterSync = i.calls()
        // Cost fix D2b: the sync caches outputs unvalued; the amount is valued on demand, by the
        // shared rule, when a consumer (promote) shows it. `value` is that consumer's step.
        const value = () => {
            const decision = resolveInformationalBasis(state)
            for (const [callID, entry] of state.toolParameters) refreshToolEntryAmount(entry, decision, active.get(callID))
        }
        value()
        return { state, cfg, active, messages, value, afterSync }
    }

    it("values each cached output and records BOTH identities beside the amount", () => {
        const i = instrument("p1")
        const { state, afterSync } = drive(i, [toolMessage("m1", "c1", "some output here", 1000)])

        assert.equal(afterSync, 0, "D2b: the sync itself counts nothing")
        const entry = state.toolParameters.get("c1")!
        assert.ok(entry, "the producer cached the output")
        assert.notEqual(entry.tokenCount, undefined, "and valued it")
        assert.ok(entry.tokenBasisId, "the basis that produced the amount is recorded")
        assert.ok(entry.tokenFormId, "so is the presented form")
    })

    it("NEGATIVE CONTROL: re-valuing an unchanged table does not re-tokenize", () => {
        const i = instrument("p1")
        const { state, cfg, active, messages, value } = drive(i, [toolMessage("m1", "c1", "some output here", 1000)])
        const afterSync = i.calls()
        assert.ok(afterSync >= 1, "premise: the first valuation actually counted")

        // Cost fix D2b: the next sync keeps the entry, and the next on-demand valuation goes
        // through the same shared rule (`valueOutput`), so it is the re-valuation here.
        syncToolCache(state, cfg, noopLogger(), messages, new Set<string>(), active)
        value()
        assert.equal(
            i.calls(),
            afterSync,
            "an unchanged basis and form must be reused — otherwise this is a per-step recount, not a cache",
        )
    })

    it("one output's count failure withholds ONLY its amount, and the pass completes", () => {
        const i = instrument("p1")
        const { state } = drive(i, [
            toolMessage("m1", "good", "ordinary output", 1000),
            toolMessage("m2", "bad", `output containing ${THROW_ON}`, 2000),
        ])

        const good = state.toolParameters.get("good")!
        const bad = state.toolParameters.get("bad")!

        assert.notEqual(good.tokenCount, undefined, "an unrelated successful amount survives")
        assert.equal(bad.tokenCount, undefined, "the failed amount is withheld")
        assert.equal(bad.tokenBasisId, undefined, "and carries no stale identity")
    })
})

// ============================================================================
// E. Producer-driven — /icm context categories
// ============================================================================

describe("CP-058 L4 — /icm context categories, through the real producer", () => {
    const messages = (): WithParts[] => [
        {
            info: { id: "u1", role: "user", sessionID: "ses_test", time: { created: 1 } },
            parts: [{ id: "u1-t", type: "text", messageID: "u1", text: "the opening prompt" }],
        } as any,
        toolMessage("m1", "c1", "tool output body", 1000),
    ]

    it("counts every category under ONE basis when that basis is available", () => {
        const i = instrument("p1")
        const state = createSessionState(registryWith(i.counter))
        state.sessionId = "ses_test"

        const breakdown = analyzeTokens(state, messages())
        assert.equal(
            breakdown.categoriesUnavailable,
            null,
            "an available basis reports categories rather than withholding them",
        )
    })

    it("a failing counter withholds the categories while PRESERVING the provider total", () => {
        const i = instrument("p1")
        const state = createSessionState(registryWith(i.counter))
        state.sessionId = "ses_test"

        const withFailure = messages()
        ;(withFailure[0] as any).parts[0].text = `opening ${THROW_ON}`

        const breakdown = analyzeTokens(state, withFailure)
        assert.ok(
            breakdown.categoriesUnavailable,
            "a count failure names its cause instead of publishing a fabricated split",
        )
        assert.equal(
            typeof breakdown.total,
            "number",
            "the provider total is not a local count and survives — §6 row 14",
        )
    })
})

// ============================================================================
// F. The three basis outcomes stay distinguishable
// ============================================================================

describe("CP-058 L4 — basis decision outcomes", () => {
    it("no epoch yields a DECLARED FALLBACK carrying a usable counter", () => {
        const i = instrument("p1")
        const state = createSessionState(registryWith(i.counter))
        const basis = resolveInformationalBasis(state)

        assert.equal(basis.kind, "declared-fallback")
        assert.notEqual(countInformational(basis, ["text"]), undefined)
    })

    it("an epoch with NO current request is UNAVAILABLE — and is distinguishable from a fallback", () => {
        const i = instrument("p1")
        const state = createSessionState(registryWith(i.counter))
        // The cold-resume instant: an accepted epoch and reading, no hydrated request yet.
        state.ordinaryCounterEpoch = "epoch-that-will-not-resolve"
        const basis = resolveInformationalBasis(state)

        assert.equal(basis.kind, "unavailable", "A4 forbids inventing a current amount here")
        assert.notEqual(
            basis.kind,
            "declared-fallback",
            "the two outcomes must stay separately reportable, never collapsed",
        )
        assert.ok("cause" in basis && basis.cause, "and the unavailable outcome names its cause")
    })
})
