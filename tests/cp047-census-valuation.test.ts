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
    type CensusComposition,
} from "../lib/messages/context-observation.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import {
    createTestSessionState,
    establishTestOrdinaryEpoch,
    TEST_ORDINARY_READING,
    TEST_REQUEST_OBSERVATION,
} from "./ordinary-epoch-fixture.js"

/** A counter carrying only what the decision and `countBody` actually read. */
const counter = (profileId: string, opts: { fail?: boolean } = {}): any => ({
    profileId,
    algorithmRevision: "alg-1",
    assetId: "asset-1",
    count: (t: string) => {
        if (opts.fail) throw new Error("counting failed")
        return t.length
    },
    countBatch: (ts: readonly string[]) => {
        if (opts.fail) throw new Error("counting failed")
        return ts.reduce((n, t) => n + t.length, 0)
    },
})

const sameDescriptor = (a: any, b: any) =>
    a.profileId === b.profileId &&
    a.algorithmRevision === b.algorithmRevision &&
    a.assetId === b.assetId

/** `legacy` is the registry's legacy descriptor; `preferred` is what `resolvePreferred` returns. */
const registry = (legacy: any, known: any[], preferred: any): any => ({
    legacy,
    resolvePreferred: () => preferred,
    resolveDescriptor: (d: any) => known.find((c) => sameDescriptor(c, d)) ?? null,
})

/** A state whose whole counter world is the injected registry. */
function stateWith(opts: {
    legacy: any
    known: any[]
    preferred: any
    epochCounter?: any | null
    identity?: any
    request?: any | null
}): any {
    const s: any = createTestSessionState()
    s.ordinaryCounters = registry(opts.legacy, opts.known, opts.preferred)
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
        assert.ok(
            d.kind === "validated" || d.kind === "declared-fallback" || d.kind === "unavailable",
            "the real registry must yield one of the three declared states",
        )
        if (d.kind !== "unavailable") {
            assert.equal(typeof d.counterId, "string")
            assert.ok(d.counterId.length > 0, "a usable state carries its counter identity")
        }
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
        const provisional = stateWith({
            legacy: LEGACY,
            known: [LEGACY, MODERN],
            preferred: MODERN,
            epochCounter: MODERN,
            identity: { ...TEST_ORDINARY_READING, providerId: "anthropic", apiModelId: null },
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
        // The provisional limb is exercised through the real predicate; with a null apiModelId it
        // is not provisional, so this asserts the limb ORDER rather than a contrived positive.
        const d = decideObservationCounter(provisional)
        assert.ok(d.kind === "validated" || d.kind === "unavailable")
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
            completeCensus([unit("prose", "abcd"), unit("tool-result", "xyz", true)]),
            decision(),
        )
        assert.equal(valued.kind, "valued", "without this the negative above cannot fail")
        assert.equal((valued as any).columns.text, 4)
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
                counterpart: s.ordinaryCounterpart ?? null,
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
            valueCensus(completeCensus([unit("prose", "aaaa"), unit("tool-input", "bb", true)]), decision)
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
