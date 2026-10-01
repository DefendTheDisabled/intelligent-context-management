/**
 * CP-ctx-047 §2.7 - valuation: one declared counter identity per observation.
 *
 * THE SECTION OPENS WITH ITS OWN TRAP, and these tests are built around it: "Epoch acceptance,
 * request matching and `not provisional` do not by themselves identify a validated counter." A
 * matched GPT reading passes every one of those checks and is still a LEGACY count. So the pairs
 * below are not coverage - each is two states that a naive implementation reports identically.
 *
 * TWO KINDS OF FIXTURE, DELIBERATELY. Section 0 drives the REAL registry through the production
 * fixture helpers, so the decision is known to work on production shapes. Everything after it
 * injects a fake registry through `state.ordinaryCounters`, because the six-step decision has
 * branches the real registry cannot be talked into on demand - a retained modern descriptor the
 * registry no longer prefers, for instance, is a *disagreement* between two sources that only an
 * injected pair can stage. Without section 0 those fixtures would prove the logic self-consistent
 * and nothing more.
 *
 * WHAT `unavailable` MEANS HERE. It withholds a NUMBER, never the process and never the identity.
 * `activeOrdinaryCounter` throws on an unresolvable epoch because ordinary accounting must not
 * proceed on a guess; a diagnostic has the opposite duty, so the same evidence yields a report
 * rather than an exception. Section 3 pins both halves of that.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    decideObservationCounter,
    valueCensus,
    COUNTER_CAUSES,
    COUNTER_CAUSE_MAX_CODE_POINTS,
    censusComposition,
    CHANNEL_COLUMN,
    type CensusComposition,
} from "../lib/messages/context-observation.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import type {
    OrdinaryBodyCounter,
    OrdinaryCounterFallbackCause,
    OrdinaryCounterRegistry,
} from "../lib/accounting/ordinary-body-counter.js"
import type { ModelAdmission } from "../lib/accounting/model-registrations.js"
import {
    createTestSessionState,
    establishTestOrdinaryEpoch,
    TEST_ORDINARY_READING,
    TEST_REQUEST_OBSERVATION,
} from "./ordinary-epoch-fixture.js"

/** A counter carrying only what the decision and `countBody` actually read. */
/**
 * `failOn` (AUDIT C2) fails for ONE unit's text rather than all of them. Without it the
 * all-or-nothing `fail` cannot express C2's question at all: with every unit failing, "discard the
 * whole observation" and "discard only the failed unit's aggregate" are the same outcome.
 */
const counter = (profileId: string, opts: { fail?: boolean; failOn?: string } = {}): any => ({
    profileId,
    algorithmRevision: "alg-1",
    assetId: "asset-1",
    count: (t: string) => {
        if (opts.fail || (opts.failOn !== undefined && t === opts.failOn)) {
            throw new Error("counting failed")
        }
        return t.length
    },
    countBatch: (ts: readonly string[]) => {
        if (opts.fail || (opts.failOn !== undefined && ts.includes(opts.failOn))) {
            throw new Error("counting failed")
        }
        return ts.reduce((n, t) => n + t.length, 0)
    },
})

const sameDescriptor = (a: any, b: any) =>
    a.profileId === b.profileId &&
    a.algorithmRevision === b.algorithmRevision &&
    a.assetId === b.assetId

/**
 * `legacy` is the registry's legacy descriptor; `preferred` is what selection returns.
 *
 * CP-ctx-058 A1: the fake must emit the SELECTION shape the real registry emits, not just a
 * counter — `decideObservationCounter` reads `admission` to label a class proxy and
 * `fallbackCause` to refuse a registered-but-unadmitted model. `admission` defaults to `exact`,
 * which reproduces the pre-CP-058 behaviour of every existing case here.
 *
 * TYPED AGAINST `OrdinaryCounterRegistry` ON PURPOSE. While this returned `any` it was exempt from
 * the one check that catches an interface move: it typechecked clean while missing `selectPreferred`
 * entirely, and six tests failed at runtime instead. A producer fake that cannot go stale silently
 * is worth more than one that is convenient to write.
 */
const registry = (
    legacy: OrdinaryBodyCounter,
    known: OrdinaryBodyCounter[],
    preferred: OrdinaryBodyCounter,
    admission: ModelAdmission = "exact",
    fallbackCause: OrdinaryCounterFallbackCause | null = null,
): OrdinaryCounterRegistry => ({
    legacy,
    // Injected counters are already prepared, so no fallback is ever reachable through this fake.
    synchronousFallbacks: () => [],
    selectPreferred: () => ({
        counter: preferred,
        admission,
        basis: admission === "unavailable" ? ("declared-fallback" as const) : ("corroborated-model" as const),
        reason: null,
        fallbackCause:
            fallbackCause ?? (admission === "unavailable" ? "no-qualified-profile" : null),
        evidenceRef: admission === "unavailable" ? null : "test-only-evidence",
        // CP-ctx-058 A4 — DERIVED from `admission`, never a free parameter. The real registry's
        // invariant is that a policy id is present exactly when a class policy selected, so a fake
        // that let a caller set the two independently could express a state production cannot
        // reach and would silently certify a consumer that reads them inconsistently.
        classProxyId: admission === "class-proxy" ? "test-class-proxy-policy" : null,
    }),
    resolvePreferred: () => preferred,
    resolveDescriptor: (d) => known.find((c) => sameDescriptor(c, d)) ?? null,
    // CP-ctx-058 L1b. These tests inject counters that are ALREADY prepared, so metadata
    // resolution mirrors executable resolution and preparation is a completed no-op. Stated
    // explicitly rather than stubbed with `null`/`false`, because a fake that claims nothing is
    // ready would contradict the very counters it hands back.
    describeDescriptor: (d) => known.find((c) => sameDescriptor(c, d)) ?? null,
    // CP-ctx-058 L4: this fake carries no route table, so no identity qualifies a profile — `null`
    // is the truthful answer and means "would take the declared legacy fallback".
    describeIdentity: () => null,
    isPrepared: (d) => known.some((c) => sameDescriptor(c, d)),
    prepareFor: async () => null,
    prepareDescriptor: async (d) => {
        const found = known.find((c) => sameDescriptor(c, d))
        return found
            ? {
                  dependencyId: found.assetId,
                  ready: true,
                  profileIds: [found.profileId],
                  failure: null,
                  synchronous: false,
              }
            : null
    },
})

/** A state whose whole counter world is the injected registry. */
function stateWith(opts: {
    legacy: any
    known: any[]
    preferred: any
    epochCounter?: any | null
    identity?: any
    request?: any | null
    admission?: ModelAdmission
    fallbackCause?: OrdinaryCounterFallbackCause | null
}): any {
    const s: any = createTestSessionState()
    s.ordinaryCounters = registry(
        opts.legacy,
        opts.known,
        opts.preferred,
        opts.admission,
        opts.fallbackCause ?? null,
    )
    const identity = opts.identity ?? TEST_ORDINARY_READING
    s.ordinaryReadingIdentity = identity
    s.modelLimitsFor = opts.request === undefined ? TEST_REQUEST_OBSERVATION : opts.request
    s.ordinaryCounterEpoch =
        opts.epochCounter === null || opts.epochCounter === undefined
            ? null
            : buildOrdinaryCounterEpoch(identity, opts.epochCounter)
    return s
}

const LEGACY = counter("legacy-profile")
const MODERN = counter("modern-profile")

/** A complete census, so the render guard has something that CAN value (§10.2 / chunk-4 D). */
const completeCensus = (units: any[]): CensusComposition => ({
    units,
    unattributed: [],
    // A complete walk that observed no non-text content. Empty means NONE OBSERVED here, which is
    // exactly what this helper's name asserts — not "not checked".
    nonText: [],
    incomplete: [],
})

const unit = (channel: string, text: string, managed = false): any => ({
    owner: { messageId: "m1", partId: "p1" },
    channel,
    text,
    managed,
})

// ===============================================================================================
// 0. FIXTURE PREMISE - the decision runs on the real registry, not only on injected ones
// ===============================================================================================

describe("CP-ctx-047 §2.7: the decision works on production shapes", () => {
    it("a state built by the production fixture reaches a LABELLED state, not a crash", () => {
        const s: any = createTestSessionState()
        establishTestOrdinaryEpoch(s)
        s.modelLimitsFor = TEST_REQUEST_OBSERVATION
        const d = decideObservationCounter(s)
        // AUDIT C1 — this asserted `validated || declared-fallback || unavailable`, which is EVERY
        // kind the type has: a tautology that could not fail, and so could not detect the fixture
        // reaching a different decision. The production fixture's identity is the alias-only story
        // (`unknown-provider`/`unknown-model`, `apiModelId: null`), which resolves through the real
        // registry to the legacy counter — a DECLARED FALLBACK, not a validated modern one. Naming
        // it is what makes a change in that resolution visible here.
        assert.equal(
            d.kind,
            "declared-fallback",
            "the alias-only fixture identity resolves to the legacy counter; a different kind means " +
                "the registry or the fixture's identity story moved",
        )
        // The guard that stood here (`if (d.kind !== "unavailable")`) is now UNREACHABLE and the
        // compiler says so: once the kind is asserted, TS narrows it and the comparison has no
        // overlap (TS2367). The tautology above was what kept it looking live. A usable state
        // always carries its counter identity, so this is asserted unconditionally.
        assert.equal(typeof d.counterId, "string")
        assert.ok(d.counterId.length > 0, "a usable state carries its counter identity")
    })
})

// ===============================================================================================
// 1. The four discriminations (§10.2 counter-compatibility states)
// ===============================================================================================

describe("CP-ctx-047 §2.7: counter-compatibility states that read alike and must diverge", () => {
    it("PAIR: missing epoch vs. unresolvable established epoch", () => {
        const missing = decideObservationCounter(
            stateWith({ legacy: LEGACY, known: [LEGACY], preferred: LEGACY, epochCounter: null }),
        )
        const unresolvable = stateWith({
            legacy: LEGACY,
            known: [LEGACY], // MODERN is deliberately absent: the epoch resolves to nothing here
            preferred: LEGACY,
            epochCounter: MODERN,
        })

        assert.equal(missing.kind, "declared-fallback", "no epoch: the known legacy counter (step 1)")
        assert.equal(
            decideObservationCounter(unresolvable).kind,
            "unavailable",
            "a RETAINED MODERN epoch this process cannot resolve must not be silently replaced " +
                "by an unlabelled legacy count (step 2)",
        )
        assert.equal(
            (decideObservationCounter(unresolvable) as any).cause,
            COUNTER_CAUSES.epochUnresolvable,
        )
    })

    it("PAIR: matched modern validated vs. matched GPT legacy", () => {
        // Both pass steps 1-3 identically. Step 4 is what separates them.
        const modern = decideObservationCounter(
            stateWith({
                legacy: LEGACY,
                known: [LEGACY, MODERN],
                preferred: MODERN,
                epochCounter: MODERN,
            }),
        )
        const gptLegacy = decideObservationCounter(
            stateWith({
                legacy: LEGACY,
                known: [LEGACY],
                preferred: LEGACY,
                epochCounter: LEGACY,
            }),
        )

        assert.equal(modern.kind, "validated")
        assert.equal(
            gptLegacy.kind,
            "declared-fallback",
            "an accepted legacy epoch that matches the request and is not provisional is STILL " +
                "legacy - this is the case §2.7 opens by warning about",
        )
        assert.notEqual(modern.kind, gptLegacy.kind, "the two must not collapse onto one label")
    })

    it("PAIR: provisional registration vs. registry no longer prefers the retained descriptor", () => {
        // Both are `unavailable`, and a naive implementation would give them one cause. Step 5 has
        // two limbs and they are different facts about the world.
        //
        // AUDIT C1 — the previous fixture supplied `apiModelId: null`, for which the old
        // Anthropic-only predicate returned false at its FIRST guard, so the limb this half exists
        // to exercise was never reached.
        //
        // CP-ctx-058 L1a FIX 1 — SUPERSEDED MECHANISM, SAME DUTY, STRONGER TEST. This half used to
        // reach the limb through the global registration table (`claude-sonnet-5` being globally
        // unadmitted). That gate was the defect: it overruled a route that had qualified itself,
        // answering `validated` or `unavailable` according to which API name the provider echoed.
        // The limb is now reached through the registry's OWN resolution
        // (`selectPreferred(...).fallbackCause === "registered-not-admitted"`).
        //
        // The fixture therefore stages what the REAL registry emits for a registered-but-unadmitted
        // model: it falls back to the LEGACY counter while the session still holds the MODERN
        // epoch. That makes BOTH limbs true at once — the selection differs from the retained
        // descriptor AND the model was declined — so this now pins the limb ORDER, which the old
        // fixture could not: with the order reversed the cause would be `registrySelectionDiffers`
        // and the specific diagnosis would be lost.
        const provisionalIdentity = {
            ...TEST_ORDINARY_READING,
            providerId: "anthropic",
            apiModelId: "claude-sonnet-5",
        }
        const provisional = stateWith({
            legacy: LEGACY,
            known: [LEGACY, MODERN],
            preferred: LEGACY,
            admission: "unavailable",
            fallbackCause: "registered-not-admitted",
            epochCounter: MODERN,
            identity: provisionalIdentity,
            // ONE COHERENT IDENTITY STORY. Changing the identity alone is not enough: the request
            // still observed the default model, so the EARLIER request-match limb fired and
            // returned "current request does not match the accepted reading" — step 5 was never
            // reached and the test would have been repaired into testing a different limb.
            request: { ...provisionalIdentity },
        })
        const notPreferred = decideObservationCounter(
            stateWith({
                legacy: LEGACY,
                known: [LEGACY, MODERN],
                preferred: LEGACY, // the registry has moved on; the epoch still names MODERN
                epochCounter: MODERN,
            }),
        )

        assert.equal(notPreferred.kind, "unavailable")
        assert.equal(
            (notPreferred as any).cause,
            COUNTER_CAUSES.registrySelectionDiffers,
            "a retained modern descriptor the registry no longer prefers is NOT validated, and " +
                "is not silently converted to fallback either",
        )
        // AUDIT C1 — this accepted `validated || unavailable`, i.e. either outcome, on a fixture
        // that was not provisional in the first place. It therefore asserted nothing: not the
        // limb's result, and not the limb ORDER it claimed to be checking. With a genuinely
        // provisional registration the limb is reached, and its SPECIFIC cause is required — which
        // is what makes this a PAIR, two limbs of step 5 carrying two different facts rather than
        // one shared `unavailable`.
        const d = decideObservationCounter(provisional)
        assert.equal(d.kind, "unavailable")
        assert.equal(
            (d as any).cause,
            COUNTER_CAUSES.provisionalRegistration,
            "a provisional registration must carry its OWN cause, not the sibling limb's",
        )
        assert.notEqual(
            (d as any).cause,
            COUNTER_CAUSES.registrySelectionDiffers,
            "the two limbs must not collapse onto one cause - the whole point of this pair",
        )
    })

    it("PAIR: matched vs. mismatched request identity", () => {
        const matched = decideObservationCounter(
            stateWith({ legacy: LEGACY, known: [LEGACY, MODERN], preferred: MODERN, epochCounter: MODERN }),
        )
        const mismatched = decideObservationCounter(
            stateWith({
                legacy: LEGACY,
                known: [LEGACY, MODERN],
                preferred: MODERN,
                epochCounter: MODERN,
                request: { ...TEST_REQUEST_OBSERVATION, providerId: "someone-else" },
            }),
        )
        const absent = decideObservationCounter(
            stateWith({
                legacy: LEGACY,
                known: [LEGACY, MODERN],
                preferred: MODERN,
                epochCounter: MODERN,
                request: null,
            }),
        )

        assert.equal(matched.kind, "validated")
        assert.equal((mismatched as any).cause, COUNTER_CAUSES.requestMismatch)
        assert.equal((absent as any).cause, COUNTER_CAUSES.noCurrentRequest)
        assert.notEqual(
            (mismatched as any).cause,
            (absent as any).cause,
            "a mismatch and an absence are different facts and must not share a cause",
        )
    })
})

// ===============================================================================================
// 2. Precedence - the decision is ORDERED, and the order is observable
// ===============================================================================================

describe("CP-ctx-047 §2.7: the ordered decision reports the FIRST failing step", () => {
    it("an unresolvable epoch is reported before a request mismatch", () => {
        const both = stateWith({
            legacy: LEGACY,
            known: [LEGACY], // step 2 fails
            preferred: LEGACY,
            epochCounter: MODERN,
            request: { ...TEST_REQUEST_OBSERVATION, providerId: "someone-else" }, // step 3 would too
        })
        assert.equal(
            (decideObservationCounter(both) as any).cause,
            COUNTER_CAUSES.epochUnresolvable,
            "step 2 precedes step 3; reordering them changes the reported cause",
        )
    })
})

// ===============================================================================================
// 3. The hard constraints (§2.7)
// ===============================================================================================

describe("CP-ctx-047 §2.7: the constraints a diagnostic may not relax", () => {
    it("NO EPOCH MUTATION and no ordinary effect change - the decision reads only", () => {
        const s = stateWith({
            legacy: LEGACY,
            known: [LEGACY, MODERN],
            preferred: MODERN,
            epochCounter: MODERN,
        })
        const before = {
            epoch: s.ordinaryCounterEpoch,
            identity: JSON.stringify(s.ordinaryReadingIdentity),
            stats: JSON.stringify(s.stats ?? null),
            staged: s.stagedOps.length,
        }
        decideObservationCounter(s)
        valueCensus(completeCensus([unit("tool-result", "BODY")]), decideObservationCounter(s))
        assert.equal(s.ordinaryCounterEpoch, before.epoch, "the epoch is never rekeyed")
        assert.equal(JSON.stringify(s.ordinaryReadingIdentity), before.identity)
        assert.equal(JSON.stringify(s.stats ?? null), before.stats, "statistics are never stamped")
        assert.equal(s.stagedOps.length, before.staged)
    })

    it("NO LEGACY-UNDER-MODERN LABEL - a legacy descriptor never returns `validated`", () => {
        const d = decideObservationCounter(
            stateWith({ legacy: LEGACY, known: [LEGACY], preferred: LEGACY, epochCounter: LEGACY }),
        )
        assert.notEqual(d.kind, "validated")
        assert.equal(d.kind, "declared-fallback", "labelled as what it is")
    })

    it("NO DIAGNOSTIC-INDUCED TRANSPORT FAILURE - a throwing counter reports, never throws", () => {
        const FAILING = counter("modern-profile", { fail: true })
        const s = stateWith({
            legacy: LEGACY,
            known: [LEGACY, FAILING],
            preferred: FAILING,
            epochCounter: FAILING,
        })
        const decision = decideObservationCounter(s)
        assert.equal(decision.kind, "validated", "the identity is selected before any counting")
        const valued = valueCensus(completeCensus([unit("tool-result", "BODY")]), decision)
        assert.equal(valued.kind, "unavailable")
        assert.equal((valued as any).cause, COUNTER_CAUSES.countFailed)
        assert.equal(
            s.ordinaryCounterEpoch,
            buildOrdinaryCounterEpoch(TEST_ORDINARY_READING, FAILING),
            "a counting failure changes NO accounting state",
        )
    })

    /**
     * AUDIT C2 — THE SCOPE OF A COUNT FAILURE. Pinned as a DELIBERATE CONTRACT, not discovered
     * behaviour, because the two governing texts do not agree and the code silently follows one.
     *
     *   §2.6 (line 247): "A numeric aggregate is valid iff its constituent membership is known and
     *   every unit it purports to total has a count. This applies to band cells, row totals,
     *   channel totals and both overlays. A count failure in an unrelated, known-excluded unit
     *   does not poison a smaller valid aggregate."
     *
     *   §2.7 (line 278): "Any operation-time counting failure makes that numeric observation
     *   unavailable, without changing its selected identity or any accounting state."
     *
     * Every unit belongs to exactly ONE column, so a failing `tool-result` unit is precisely
     * "unrelated, known-excluded" with respect to the text column — which still holds a count for
     * every unit IT purports to total. §2.6 therefore says `text` survives. `valueCensus` wraps the
     * whole loop in one `try` and discards all four columns, which is §2.7's global reading.
     *
     * THE IMPLEMENTED BEHAVIOUR IS THE GLOBAL ONE, and this test states it as such. It is NOT
     * asserted here as the correct reading — see the reconciliation note on `valueCensus` for why
     * closing the gap is a design change rather than a repair, and why it was not taken silently.
     * When that decision is made, this is the test that should go red first.
     *
     * The prior count-failure test above cannot reach this question: its counter fails on every
     * unit and its census holds one, so both readings produce the same answer there.
     */
    it("AUDIT C2: one unit's failure discards ALL columns (§2.7's global reading, pinned)", () => {
        const FAIL_TEXT = "FAILHERE"
        const SELECTIVE = counter("modern-profile", { failOn: FAIL_TEXT })
        const s = stateWith({
            legacy: LEGACY,
            known: [LEGACY, SELECTIVE],
            preferred: SELECTIVE,
            epochCounter: SELECTIVE,
        })
        const decision = decideObservationCounter(s)
        assert.equal(decision.kind, "validated")

        // FIXTURE GUARD: the two units must land in DIFFERENT columns, or the distinction this
        // test exists for is inexpressible — exactly the flaw in the all-or-nothing fixture above.
        const survivingText = "TEXTMASS"
        const census = completeCensus([
            unit("assistant-text", survivingText), // -> text
            unit("tool-result", FAIL_TEXT), // -> tools
        ])
        assert.notEqual(
            CHANNEL_COLUMN["assistant-text"],
            CHANNEL_COLUMN["tool-result"],
            "fixture premise: the surviving and failing units must occupy different columns",
        )

        const valued = valueCensus(census, decision)
        assert.equal(valued.kind, "unavailable", "current contract: the WHOLE observation is withheld")
        assert.equal((valued as any).cause, COUNTER_CAUSES.countFailed)

        // The §2.6 reading this does NOT implement, stated as a computable fact rather than prose:
        // the text column had a count for every unit it purports to total.
        const textOnly = valueCensus(completeCensus([unit("assistant-text", survivingText)]), decision)
        assert.equal(textOnly.kind, "valued", "the text column is independently countable")
        assert.equal(
            (textOnly as any).columns.assistant,
            survivingText.length,
            "so §2.6's 'smaller valid aggregate' genuinely exists here — it is discarded by choice",
        )
    })

    it("every enumerated cause honours the rendered-label bound", () => {
        for (const [name, cause] of Object.entries(COUNTER_CAUSES)) {
            assert.ok([...cause].length <= COUNTER_CAUSE_MAX_CODE_POINTS, `${name} too long`)
            assert.ok(!/[\r\n]/.test(cause), `${name} must be a single line`)
        }
    })
})

// ===============================================================================================
// 4. The render guard, with the positive counterpart that makes it falsifiable
// ===============================================================================================

describe("CP-ctx-047 §2.6: an incomplete walk withholds numbers; a complete one does not", () => {
    const decision = () =>
        decideObservationCounter(
            stateWith({ legacy: LEGACY, known: [LEGACY, MODERN], preferred: MODERN, epochCounter: MODERN }),
        )

    it("NEGATIVE: the live census is incomplete, so valuation withholds before counting", () => {
        const live = censusComposition({ messages: [] })
        assert.ok(live.incomplete.length > 0, "premise: this stage is incomplete")
        const valued = valueCensus(live, decision())
        assert.equal(valued.kind, "unavailable")
    })

    it("POSITIVE COUNTERPART: a complete census DOES value - the guard can fail", () => {
        const valued = valueCensus(
            completeCensus([unit("assistant-text", "abcd"), unit("tool-result", "xyz", true)]),
            decision(),
        )
        assert.equal(valued.kind, "valued", "without this the negative above cannot fail")
        assert.equal((valued as any).columns.assistant, 4)
        assert.equal((valued as any).columns.tools, 3)
        assert.equal((valued as any).overlay.tools, 3, "the overlay is an of-which over the same units")
        assert.equal((valued as any).counterState, "validated")
    })

    it("the incomplete gate precedes the counter gate", () => {
        const live = censusComposition({ messages: [] })
        const unavailableCounter = decideObservationCounter(
            stateWith({ legacy: LEGACY, known: [LEGACY], preferred: LEGACY, epochCounter: MODERN }),
        )
        const valued = valueCensus(live, unavailableCounter)
        assert.notEqual(
            (valued as any).cause,
            COUNTER_CAUSES.epochUnresolvable,
            "the walk's incompleteness is reported first - no counter identity makes an " +
                "unbounded gap bounded",
        )
    })
})

// ===============================================================================================
// 5. INDEPENDENCE IN THE NEEDED DIRECTION (§10.2's opening)
// ===============================================================================================

describe("CP-ctx-047 §10.2: diagnostics do not move accounting", () => {
    /**
     * THE DIRECTION MATTERS AND THE CP SAYS SO. Varying overflow's counter and asserting the
     * diagnostic unchanged proves only that accounting does not depend on diagnostics - the
     * REVERSE of the claim. What is owed is: hold the authoritative inputs fixed, vary the
     * DIAGNOSTIC's identity, classification and banding, and show accounting did not move.
     */
    it("varying the diagnostic counter identity moves no accounting state", () => {
        const snapshot = (s: any) =>
            JSON.stringify({
                epoch: s.ordinaryCounterEpoch,
                identity: s.ordinaryReadingIdentity,
                request: s.modelLimitsFor,
                stats: s.stats ?? null,
                staged: s.stagedOps.length,
                // CP-ctx-058 L6b — was `counterpart: s.ordinaryCounterpart`. The twin witness is
                // retired, so that key would now read `null` in every variant: a snapshot term
                // that cannot differ has stopped discriminating and would have gone on passing
                // whatever the diagnostic did. Re-homed onto §5.5 row 2's successor — the
                // retained basis is what `setContextCount` writes now, so it is the accounting
                // state a diagnostic must still be shown not to move.
                basis: s.contextCountBasis ?? null,
                lastTokenCount: s.contextAwareness.lastTokenCount,
            })

        const variants = [
            { legacy: LEGACY, known: [LEGACY, MODERN], preferred: MODERN, epochCounter: MODERN },
            { legacy: LEGACY, known: [LEGACY], preferred: LEGACY, epochCounter: LEGACY },
            { legacy: LEGACY, known: [LEGACY], preferred: LEGACY, epochCounter: MODERN },
            { legacy: LEGACY, known: [LEGACY, MODERN], preferred: LEGACY, epochCounter: MODERN },
        ]

        const seen = new Set<string>()
        for (const v of variants) {
            const s = stateWith(v as any)
            const before = snapshot(s)
            const decision = decideObservationCounter(s)
            seen.add(decision.kind === "unavailable" ? `unavailable:${decision.cause}` : decision.kind)
            // Vary classification and banding too: value several different unit shapes.
            valueCensus(completeCensus([unit("assistant-text", "aaaa"), unit("tool-input", "bb", true)]), decision)
            valueCensus(completeCensus([unit("block-carrier", "cccccc", true)]), decision)
            valueCensus(completeCensus([]), decision)
            assert.equal(snapshot(s), before, "no accounting field moved under ANY diagnostic state")
        }

        assert.ok(
            seen.size >= 3,
            `the sweep must actually traverse distinct diagnostic states, saw: ${[...seen].join(", ")}`,
        )
    })
})
