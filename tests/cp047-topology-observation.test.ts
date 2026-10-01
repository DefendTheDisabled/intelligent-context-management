/**
 * CP-ctx-047 §3.1 — banding the census into the grid's five rows.
 *
 * THE COUNTER IS DELIBERATELY `text.length`. The thing under test is the BANDING and the value
 * grammar, not the tokenizer: a real counter would make every expected cell an opaque number that
 * could only be checked by re-running the counter, which asserts nothing. With length as the
 * counter, every expected cell is arithmetic the reader can verify by eye, and a mis-banded unit
 * shows up as a wrong number in a named band rather than as two opaque values that differ.
 *
 * THE CONFUSABLE TRIPLE THIS FILE EXISTS FOR. `body-protected` has three states that a naive
 * implementation collapses into "no body-protected total":
 *   - the column is OMITTED       (compress-only, or the U-5 checkpoint variant) — key absent
 *   - the column APPLIES and is 0 (nothing protected) — a rendered zero
 *   - membership is UNDECIDABLE   (FIFO-evicted tool name) — `partial`, never the decided subset
 * All three must diverge, and the second and third are the pair that reads alike.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    buildTopologyObservation,
    TOPOLOGY_OBSERVATION_CAUSES,
    type TopologyObservationInput,
} from "../lib/messages/topology-observation.js"
import { bandForOrdinal } from "../lib/messages/topology-surface.js"
import type { CensusComposition, Unit, UnitChannel } from "../lib/messages/context-observation.js"
import type { CounterDecision } from "../lib/messages/context-observation.js"
import type { BodyProtectedMembership } from "../lib/messages/body-protected.js"

const lengthCounter = {
    profileId: "test-length",
    algorithmRevision: "1",
    assetId: "test",
    count: (t: string) => t.length,
    countBatch: (ts: readonly string[]) => ts.reduce((n, t) => n + t.length, 0),
}

const VALIDATED: CounterDecision = {
    kind: "validated",
    counter: lengthCounter as any,
    counterId: "test-length",
    // CP-ctx-058 A4 — a validated decision never carries a class policy; see the invariant on
    // `CounterDecision`. The class-proxy contrast is exercised in the CP-058 suites, which drive
    // the real `decideObservationCounter`; these fixtures are about rendering, not selection.
    classProxyId: null,
}
const FALLBACK: CounterDecision = {
    kind: "declared-fallback",
    counter: lengthCounter as any,
    counterId: "legacy-v1",
    // A declared fallback reached WITHOUT a policy — the legacy case, not the class-proxy one.
    classProxyId: null,
}

const unit = (messageId: string, channel: UnitChannel, text: string, managed = false): Unit =>
    ({ owner: { messageId }, channel, text, managed }) as Unit

/**
 * THE `as CensusComposition` CAST IS GONE, and its removal is the point. The cast asserted
 * conformance this literal did not have, so when `nonText` was added to the interface every one of
 * these fixtures kept compiling and 15 tests failed at RUNTIME with `Cannot read properties of
 * undefined` inside production code. The genuinely-annotated fixture in `cp047-census-valuation`
 * failed at COMPILE time instead, on the same change — which is the contrast worth keeping.
 */
const census = (units: Unit[], over: Partial<CensusComposition> = {}): CensusComposition => ({
    units,
    unattributed: [],
    nonText: [],
    incomplete: [],
    ...over,
})

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `m${i}`)

const base = (over: Partial<TopologyObservationInput> = {}): TopologyObservationInput => ({
    messageIds: ids(5),
    census: census([]),
    decision: VALIDATED,
    fixed: { kind: "available", tokens: 41200 },
    ...over,
})

const ok = (r: ReturnType<typeof buildTopologyObservation>) => {
    assert.equal(r.kind, "available", `expected available, got ${JSON.stringify(r)}`)
    return (r as Extract<typeof r, { kind: "available" }>).input
}

const tokensOf = (c: any): number => (c?.kind === "count" ? c.tokens : 0)

describe("CP-047 §3.1 — banded topology observation", () => {
    describe("fixture premises", () => {
        it("FIXTURE GUARD: the counter is length, so every expected cell is checkable arithmetic", () => {
            assert.equal(lengthCounter.count("abcde"), 5)
        })

        it("FIXTURE GUARD: bandForOrdinal classifies this file's ordinals as the tests assume", () => {
            // N=11 gives p = 0,10,20,...,100 — exact boundaries at ordinals 2, 4, 6, 8.
            const got = Array.from({ length: 11 }, (_, i) => bandForOrdinal(i, 11))
            assert.deepEqual(got, [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5])
            assert.equal(bandForOrdinal(0, 1), 1, "a singleton sits at 0% and lands in band 1")
        })
    })

    describe("band assignment", () => {
        it("distributes units by their owner's PRESENTED ordinal", () => {
            const input = base({
                messageIds: ids(11),
                census: census([
                    unit("m0", "assistant-text", "a".repeat(10)), // band 1
                    unit("m3", "assistant-text", "b".repeat(20)), // band 2
                    unit("m5", "tool-result", "c".repeat(30)), // band 3
                    unit("m7", "callback-region", "d".repeat(40)), // band 4
                    unit("m10", "block-carrier", "e".repeat(50)), // band 5
                ]),
            })
            const grid = ok(buildTopologyObservation(input))
            assert.equal(tokensOf(grid.bands[0].assistant), 10)
            assert.equal(tokensOf(grid.bands[1].assistant), 20)
            assert.equal(tokensOf(grid.bands[2].tools), 30)
            assert.equal(tokensOf(grid.bands[3].regions), 40)
            assert.equal(tokensOf(grid.bands[4].blocks), 50)
        })

        it("DISCRIMINATES the boundary arithmetic, which mid-band ordinals do not", () => {
            // N=11 puts ordinals 2/4/6/8 at exactly p=20/40/60/80 — the only points where an error
            // in the denominator moves a unit across a boundary.
            //
            // This test exists because the test above does NOT discriminate it. Its ordinals
            // (0/3/5/7/10) sit mid-band, so changing the denominator from `total-1` to `total` — a
            // ~9% shift — leaves every one of them in the same band and the assertions all pass.
            // Exercising a function is not testing its boundary arithmetic; only points that sit
            // ON a boundary can tell a correct denominator from a nearly-correct one.
            const grid = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(11),
                        census: census([
                            unit("m2", "assistant-text", "a".repeat(11)),
                            unit("m4", "assistant-text", "b".repeat(22)),
                            unit("m6", "assistant-text", "c".repeat(33)),
                            unit("m8", "assistant-text", "d".repeat(44)),
                        ]),
                    }),
                ),
            )
            assert.equal(tokensOf(grid.bands[1].assistant), 11, "p=20 opens band 2; it is not the top of band 1")
            assert.equal(tokensOf(grid.bands[2].assistant), 22, "p=40 opens band 3")
            assert.equal(tokensOf(grid.bands[3].assistant), 33, "p=60 opens band 4")
            assert.equal(tokensOf(grid.bands[4].assistant), 44, "p=80 opens band 5, which is closed at 100")
            assert.equal(grid.bands[0].assistant.kind, "zero", "no unit sits below p=20 here")
        })

        it("a singleton array puts everything in band 1, and the rest are known zeros", () => {
            const grid = ok(
                buildTopologyObservation(
                    base({ messageIds: ids(1), census: census([unit("m0", "assistant-text", "xyz")]) }),
                ),
            )
            assert.equal(tokensOf(grid.bands[0].assistant), 3)
            for (let b = 1; b < 5; b++) {
                assert.equal(grid.bands[b].assistant.kind, "zero", `band ${b + 1} is a known zero, not absent`)
            }
        })

        it("channels aggregate into their base columns (§2.3)", () => {
            const grid = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([
                            unit("m0", "tool-input", "1234"),
                            unit("m0", "tool-input-framing", "56"),
                            unit("m0", "tool-result", "789"),
                            unit("m0", "callback-envelope", "ab"),
                            unit("m0", "callback-region", "cde"),
                        ]),
                    }),
                ),
            )
            assert.equal(tokensOf(grid.bands[0].tools), 9, "input + framing + result")
            assert.equal(tokensOf(grid.bands[0].regions), 5, "envelope + interior")
        })
    })

    describe("overlays are of-which over the same units (§3.1 subset invariants)", () => {
        it("managed never exceeds its band's tool+region+block base, and never counts prose", () => {
            const grid = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([
                            unit("m0", "assistant-text", "p".repeat(100), true), // managed prose contributes NOTHING
                            unit("m0", "user-text", "u".repeat(100), true),
                            unit("m0", "reasoning", "r".repeat(100), true),
                            unit("m0", "tool-result", "t".repeat(40), true),
                            unit("m0", "tool-result", "u".repeat(60), false),
                        ]),
                    }),
                ),
            )
            const b = grid.bands[0]
            assert.equal(tokensOf(b.assistant), 100)
            assert.equal(tokensOf(b.user), 100)
            assert.equal(tokensOf(b.reasoning), 100)
            assert.equal(tokensOf(b.tools), 100)
            assert.equal(tokensOf(b.managed), 40, "only the managed tool unit; prose is excluded")
            assert.ok(
                tokensOf(b.managed) <= tokensOf(b.tools) + tokensOf(b.regions) + tokensOf(b.blocks),
                "managed must be a subset of the non-text base columns",
            )
        })
    })

    describe("body-protected: the confusable triple", () => {
        const units = [unit("m0", "tool-result", "r".repeat(30))]

        it("ABSENT membership omits the column key on EVERY band (compress-only, checkpoint)", () => {
            const grid = ok(
                buildTopologyObservation(base({ messageIds: ids(1), census: census(units) })),
            )
            for (const band of grid.bands) {
                assert.equal(
                    "bodyProtected" in band,
                    false,
                    "an omitted column must be an ABSENT key — a present zero would render a column §5.2 says is inapplicable",
                )
            }
        })

        it("PRESENT but empty renders a known zero — the question applies, the answer is none", () => {
            const membership: BodyProtectedMembership = {
                units: new Set(),
                unknown: new Set(),
            } as any
            const grid = ok(
                buildTopologyObservation(
                    base({ messageIds: ids(1), census: census(units), bodyProtected: membership }),
                ),
            )
            assert.equal(grid.bands[0].bodyProtected?.kind, "zero")
        })

        it("UNKNOWN membership renders `partial`, never the decided subset (§2.6)", () => {
            const decided = unit("m0", "tool-result", "d".repeat(10))
            const undecidable = unit("m0", "tool-result", "u".repeat(90))
            const membership: BodyProtectedMembership = {
                units: new Set([decided]),
                unknown: new Set([undecidable]),
            } as any
            const grid = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([decided, undecidable]),
                        bodyProtected: membership,
                    }),
                ),
            )
            assert.equal(
                grid.bands[0].bodyProtected?.kind,
                "partial",
                "reporting the decided 10 as the total would under-report by exactly the undecidable part",
            )
        })

        it("unknown in ONE band does not make another band partial", () => {
            const decided = unit("m0", "tool-result", "d".repeat(10))
            const undecidable = unit("m10", "tool-result", "u".repeat(90))
            const membership: BodyProtectedMembership = {
                units: new Set([decided]),
                unknown: new Set([undecidable]),
            } as any
            const grid = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(11),
                        census: census([decided, undecidable]),
                        bodyProtected: membership,
                    }),
                ),
            )
            assert.equal(grid.bands[0].bodyProtected?.kind, "count", "band 1 is fully decided")
            assert.equal(tokensOf(grid.bands[0].bodyProtected), 10)
            assert.equal(grid.bands[4].bodyProtected?.kind, "partial", "band 5 holds the undecidable unit")
        })
    })

    describe("unavailable propagation — each cause distinct", () => {
        it("an incomplete census withholds every number BEFORE counting", () => {
            const r = buildTopologyObservation(
                base({ census: census([unit("m0", "assistant-text", "x")], { incomplete: ["block-carrier"] }) }),
            )
            assert.equal(r.kind, "unavailable")
            assert.equal((r as any).cause, TOPOLOGY_OBSERVATION_CAUSES.censusIncomplete)
        })

        it("an unavailable counter carries ITS OWN cause, not the census's", () => {
            const r = buildTopologyObservation(
                base({ decision: { kind: "unavailable", cause: "epoch unresolvable" } }),
            )
            assert.equal(r.kind, "unavailable")
            assert.equal(
                (r as any).cause,
                "epoch unresolvable",
                "the counter's cause must survive — collapsing both to one label loses which gate fired",
            )
        })

        it("a counting failure withholds the number, not the process (§2.7)", () => {
            const throwing = {
                ...lengthCounter,
                count: () => {
                    throw new Error("OrdinaryAccountingError")
                },
            }
            const r = buildTopologyObservation(
                base({
                    messageIds: ids(1),
                    census: census([unit("m0", "assistant-text", "x")]),
                    decision: {
                        kind: "validated",
                        counter: throwing as any,
                        counterId: "t",
                        classProxyId: null,
                    },
                }),
            )
            assert.equal(r.kind, "unavailable")
            assert.equal((r as any).cause, TOPOLOGY_OBSERVATION_CAUSES.countFailed)
        })

        it("a unit whose owner is off the presented array is unavailable, not silently dropped", () => {
            const r = buildTopologyObservation(
                base({ messageIds: ids(3), census: census([unit("ghost", "assistant-text", "x")]) }),
            )
            assert.equal(r.kind, "unavailable")
            assert.equal((r as any).cause, TOPOLOGY_OBSERVATION_CAUSES.ownerOffArray)
        })

        it("an empty presented array has no positions to band", () => {
            const r = buildTopologyObservation(base({ messageIds: [], census: census([]) }))
            assert.equal(r.kind, "unavailable")
            assert.equal((r as any).cause, TOPOLOGY_OBSERVATION_CAUSES.emptyArray)
        })

        it("every enumerated cause is a single line within §2.6's 80 code points", () => {
            for (const [name, cause] of Object.entries(TOPOLOGY_OBSERVATION_CAUSES)) {
                assert.ok([...cause].length <= 80, `${name} exceeds 80 code points`)
                assert.ok(!/[\r\n]/.test(cause), `${name} is not a single line`)
            }
        })
    })

    describe("disclosures render only on a non-default fact (D-12)", () => {
        it("CP-ctx-058 L10c: the counter's identity reaches the disclosures on NO route", () => {
            // THIS LEAF WAS RE-AIMED, NOT ADDED. It used to assert the opposite half of a
            // distinction the product no longer draws: a declared fallback named itself here
            // while a validated counter stayed unmarked, so the rendered block differed by route.
            // The user ruled that line unactionable on 2026-09-18. What is worth pinning now is
            // that the two routes have become indistinguishable at this surface — a mutation
            // restoring the population makes `fallback.disclosures` defined and fails here.
            const validated = ok(buildTopologyObservation(base({ messageIds: ids(1) })))
            const fallback = ok(
                buildTopologyObservation(base({ messageIds: ids(1), decision: FALLBACK })),
            )
            // FIXTURE GUARD: two genuinely different decisions, or this measures one route twice
            // and would pass no matter what the builder did.
            assert.equal(VALIDATED.kind, "validated")
            assert.equal(FALLBACK.kind, "declared-fallback")
            assert.deepEqual(
                validated.disclosures,
                fallback.disclosures,
                "the counter's identity still leaks into the disclosures on one of the two routes",
            )
            assert.equal(
                validated.disclosures,
                undefined,
                "with no unattributed span and no withheld output, D-12 leaves nothing to disclose at all",
            )
        })

        it("unattributed spans disclose a COUNT and an unavailable quantity, never chars-as-tokens", () => {
            const none = ok(buildTopologyObservation(base({ messageIds: ids(1) })))
            assert.equal(none.disclosures?.unattributed, undefined, "silence means a complete walk found none")

            const some = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([], {
                            unattributed: [
                                { messageId: "m0", cause: "envelope match failed", chars: 40 },
                                { messageId: "m0", cause: "carrier text differs", chars: 60 },
                            ] as any,
                        }),
                    }),
                ),
            )
            // AUDIT S1 — REPAIRED CONTRACT. This asserted `nonTextItems === 2` for two UNATTRIBUTED
            // spans: a count drawn from one population reported under a label naming another, which
            // is what made the rendered line ("non-text content: N items") false. The quantity half
            // is unchanged and still the point of the test; the count half now belongs to the
            // non-text population, which is EMPTY in this fixture.
            assert.equal(
                some.disclosures?.unattributed?.nonTextItems,
                0,
                "no non-text part was observed here — the span count is not this field's subject",
            )
            assert.equal(
                (some.disclosures?.unattributed?.text as any)?.kind,
                "unavailable",
                "the spans keep chars, not text — reporting 100 chars as 100 tokens is a category error",
            )
        })

        it("AUDIT S1: a non-text part is counted, and does NOT enter the token grid", () => {
            const withFile = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([], {
                            nonText: [
                                { messageId: "m0", partId: "p1", partType: "file", mime: "image/png" },
                            ] as any,
                        }),
                    }),
                ),
            )
            assert.equal(withFile.disclosures?.unattributed?.nonTextItems, 1)
            // The line renders for the NON-TEXT population alone, and its text half must then be a
            // real zero rather than `unavailable`: a complete walk valued every piece of text it
            // found, so naming a failure there would be a fabrication in the opposite direction.
            assert.equal((withFile.disclosures?.unattributed?.text as any)?.kind, "zero")
            // §2.6's narrow claim — the grid estimates observable TEXT. A part with no text must not
            // mint a unit, or the window is understated by something that looks like a measurement.
            for (const band of withFile.bands) {
                assert.equal(
                    (band.assistant as any).kind,
                    "zero",
                    "a non-text part must contribute no text mass to any band",
                )
            }
        })

        it("AUDIT S1: both populations present are reported INDEPENDENTLY", () => {
            // The discriminating case. With one source feeding both halves this was structurally
            // impossible to get right: the two figures could not disagree, so a fixture carrying
            // both could never expose the conflation.
            const both = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([], {
                            unattributed: [
                                { messageId: "m0", cause: "envelope match failed", chars: 40 },
                                { messageId: "m0", cause: "carrier text differs", chars: 60 },
                            ] as any,
                            nonText: [
                                { messageId: "m0", partId: "p1", partType: "file", mime: "image/png" },
                                { messageId: "m0", partId: "p2", partType: "file", mime: "image/jpeg" },
                                { messageId: "m0", partId: "p3", partType: "file" },
                            ] as any,
                        }),
                    }),
                ),
            )
            assert.equal(
                both.disclosures?.unattributed?.nonTextItems,
                3,
                "three non-text parts — NOT the two unattributed spans",
            )
            assert.equal((both.disclosures?.unattributed?.text as any)?.kind, "unavailable")
        })

        it("withheld outputs disclose only when observed; zero is not a standing line", () => {
            assert.equal(
                ok(buildTopologyObservation(base({ messageIds: ids(1), withheldOutputs: 0 })))
                    .disclosures?.withheldOutputs,
                undefined,
            )
            assert.equal(
                ok(buildTopologyObservation(base({ messageIds: ids(1), withheldOutputs: 3 })))
                    .disclosures?.withheldOutputs,
                3,
            )
        })

        it("no non-default fact means no disclosures object at all", () => {
            const grid = ok(buildTopologyObservation(base({ messageIds: ids(1) })))
            assert.equal(grid.disclosures, undefined)
        })
    })

    describe("the fixed tier", () => {
        it("passes through both value-grammar forms", () => {
            assert.deepEqual(
                ok(buildTopologyObservation(base({ messageIds: ids(1) }))).fixed,
                { kind: "count", tokens: 41200 },
            )
            assert.deepEqual(
                ok(
                    buildTopologyObservation(
                        base({
                            messageIds: ids(1),
                            fixed: { kind: "unavailable", cause: "no first reading" },
                        }),
                    ),
                ).fixed,
                { kind: "unavailable", cause: "no first reading" },
            )
        })

        it("is EXCLUDED from every band cell and both overlays (§10.2)", () => {
            const grid = ok(
                buildTopologyObservation(
                    base({
                        messageIds: ids(1),
                        census: census([unit("m0", "assistant-text", "x".repeat(7))]),
                        fixed: { kind: "available", tokens: 999_999 },
                    }),
                ),
            )
            let summed = 0
            for (const band of grid.bands) {
                summed +=
                    tokensOf(band.user) + tokensOf(band.assistant) + tokensOf(band.reasoning) +
                    tokensOf(band.tools) +
                    tokensOf(band.regions) +
                    tokensOf(band.blocks)
            }
            assert.equal(
                summed,
                7,
                "the grid totals the observed units only — the fixed tier is a separately based line, never a band cell or an unexplained residual",
            )
        })
    })
})
