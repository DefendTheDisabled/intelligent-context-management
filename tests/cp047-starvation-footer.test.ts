/**
 * CP-ctx-047 §3.5 - the body-target starvation footer.
 *
 * The acceptance test is the CONFUSABLE SET, not coverage. Three pairs read alike to a naive
 * implementation and must return opposite results:
 *
 *   omitted        vs. none-eligible   - compress-only has no body operation, so the question is
 *                                        INAPPLICABLE. Rendering "none eligible" there would tell
 *                                        an agent nothing is eligible for tools it does not have.
 *   unknown        vs. none-eligible   - "membership could not be established" is not "the
 *                                        population is empty". §3.5: silence is never rendered as
 *                                        "nothing is eligible."
 *   unknown        vs. all-queued      - an undetermined population cannot support EITHER claim,
 *                                        even when the counts it does carry would satisfy one.
 *
 * The third is the ordering test. A implementation that checks the counts before the unknown flag
 * passes every coverage test and still states a claim its evidence does not support.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    buildStarvationFooter,
    enabledBodyOperationNames,
    FOOTER_CAUSE_MAX_CODE_POINTS,
    type EligiblePopulation,
} from "../lib/messages/starvation-footer.js"

const BOTH = { distill: true, prune: true }
const known = (total: number, queued: number): EligiblePopulation => ({ kind: "known", total, queued })
const unknown = (cause: string): EligiblePopulation => ({ kind: "unknown", cause })

const ALL_QUEUED = /^All tool outputs and Task callback regions currently eligible for .+ are queued\.$/
const NONE = /^No tool outputs or Task callback regions currently eligible for .+\.$/
const UNAVAILABLE = /^Eligibility of tool outputs and Task callback regions for .+ unavailable: .+\.$/

describe("§3.5 the three predicates diverge", () => {
    it("every eligible target queued -> the all-queued claim", () => {
        const out = buildStarvationFooter({ enabled: BOTH, population: known(3, 3) })
        assert.ok(out, "a claim is rendered")
        assert.match(out!, ALL_QUEUED)
    })

    it("a KNOWN empty population -> the none-eligible claim", () => {
        const out = buildStarvationFooter({ enabled: BOTH, population: known(0, 0) })
        assert.ok(out)
        assert.match(out!, NONE)
    })

    it("membership unavailable -> the evidence-unavailable claim, carrying its cause", () => {
        const out = buildStarvationFooter({
            enabled: BOTH,
            population: unknown("an admitted output was evicted from the tool cache"),
        })
        assert.ok(out)
        assert.match(out!, UNAVAILABLE)
        assert.match(out!, /evicted from the tool cache/, "the cause is reported, not swallowed")
    })

    it("some eligible but not all queued -> NO footer (the ordinary case needs no feedback)", () => {
        assert.equal(buildStarvationFooter({ enabled: BOTH, population: known(3, 1) }), null)
    })
})

describe("§3.5 confusable pairs - each must diverge", () => {
    // FIXTURE GUARD: the premise is a population that WOULD produce a claim under some enabled
    // operation. If this rendered null for the wrong reason, the compress-only case below would
    // pass trivially - an empty result proving nothing.
    it("FIXTURE GUARD: this population does render a claim when an operation is enabled", () => {
        assert.ok(
            buildStarvationFooter({ enabled: BOTH, population: known(0, 0) }),
            "premise: an empty population under prune+distill renders the none-eligible claim",
        )
    })

    it("compress-only is OMITTED, not answered 'none'", () => {
        const out = buildStarvationFooter({
            enabled: { distill: false, prune: false },
            population: known(0, 0),
        })
        assert.equal(out, null, "§3.5: the question is inapplicable, not answered")
    })

    it("unknown is NOT none - an undetermined population never claims emptiness", () => {
        const out = buildStarvationFooter({ enabled: BOTH, population: unknown("read failed") })
        assert.ok(out)
        assert.doesNotMatch(out!, NONE, "silence is never rendered as 'nothing is eligible'")
        assert.match(out!, UNAVAILABLE)
    })

    it("unknown OUTRANKS a count that would otherwise satisfy the all-queued claim", () => {
        // The ordering test. `total === queued` here, so an implementation that consults the
        // counts before the unknown flag renders "all queued" - a claim its evidence cannot
        // support, because membership itself is undetermined.
        const population = {
            kind: "unknown",
            cause: "region eligibility evidence could not be read",
            total: 4,
            queued: 4,
        } as unknown as EligiblePopulation
        const out = buildStarvationFooter({ enabled: BOTH, population })
        assert.ok(out)
        assert.doesNotMatch(out!, ALL_QUEUED, "a partially-known population supports neither claim")
        assert.match(out!, UNAVAILABLE)
    })
})

describe("§3.5 operation-name substitution", () => {
    it("names only what is enabled", () => {
        assert.equal(enabledBodyOperationNames({ distill: true, prune: true }), "extract-distill or prune")
        assert.equal(enabledBodyOperationNames({ distill: true, prune: false }), "extract-distill")
        assert.equal(enabledBodyOperationNames({ distill: false, prune: true }), "prune")
        assert.equal(enabledBodyOperationNames({ distill: false, prune: false }), null)
    })

    it("a distill-only configuration never reads about prune", () => {
        const out = buildStarvationFooter({
            enabled: { distill: true, prune: false },
            population: known(0, 0),
        })
        assert.ok(out)
        assert.match(out!, /eligible for extract-distill\./)
        assert.doesNotMatch(out!, /prune/, "no configuration names a tool it lacks")
    })
})

describe("§2.6 the cause is a controlled label", () => {
    it("bounds an over-long cause to the code-point cap", () => {
        const out = buildStarvationFooter({ enabled: BOTH, population: unknown("x".repeat(200)) })
        assert.ok(out)
        const cause = out!.replace(/^.*unavailable: /, "").replace(/\.$/, "")
        assert.equal([...cause].length, FOOTER_CAUSE_MAX_CODE_POINTS, "capped, not an exception dump")
    })

    it("collapses a multi-line cause to one line", () => {
        const out = buildStarvationFooter({ enabled: BOTH, population: unknown("first\nsecond\r\nthird") })
        assert.ok(out)
        assert.doesNotMatch(out!, /[\r\n]/, "single line - the footer is one rendered row")
        assert.match(out!, /first second third/)
    })
})
