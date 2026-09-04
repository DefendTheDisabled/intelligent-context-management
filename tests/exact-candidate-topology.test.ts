import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    buildValidatedExactCandidateRecord,
    deriveExactCandidateTopology,
    deriveOrRejectNewCandidateTopology,
} from "../lib/state/exact-candidate-topology.js"
import type { ExactCandidateTopologyInput } from "../lib/state/exact-candidate-topology.js"
import { buildOutputAuthorityEvidence } from "../lib/state/output-authority-evidence.js"
import { OutputAuthorityCandidateError } from "../lib/state/output-authority-candidate-validators.js"
import type {
    RawMessageIndex,
    StagedCompressOutputAuthorityEvidence,
    SurvivingParentBasis,
} from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.2 A2 / §3.8 C1 / §3.13 C6 (integration review
// correction pass) — pure candidate topology derivation, now consuming the SAME
// `StagedCompressOutputAuthorityEvidence` shape the real `compress.ts` producer builds via
// `buildOutputAuthorityEvidence` (see `tests/preserve-stage-application.test.ts` for the
// real-producer-seam tests this pure suite complements, not duplicates). Still inert: nothing
// in `compress.ts`/`compressDraftFor`/`bind.ts`'s v6 route calls this file's functions.
// ================================================================

function rawIndexFrom(
    toolParents: ReadonlyArray<readonly [callId: string, parentMessageId: string]>,
    orderedMessageIds: readonly string[] = ["m1", "m2", "m3"],
): RawMessageIndex {
    return {
        orderedMessageIds,
        messagesById: new Map(),
        toolsByCallId: new Map(
            toolParents.map(([callId, parentMessageId], index) => [
                callId,
                { parentMessageId, partIndex: index, partId: `p-${callId}` },
            ]),
        ),
    }
}

function evidence(overrides: Partial<StagedCompressOutputAuthorityEvidence> = {}): StagedCompressOutputAuthorityEvidence {
    return { messagePreserveIds: [], externalBases: [], ...overrides }
}

/** One parent, one basis — the common single-external-hold shape most tests need. */
function singleBasisEvidence(parentMessageId: string, basis: SurvivingParentBasis): StagedCompressOutputAuthorityEvidence {
    return evidence({ externalBases: [{ parentMessageId, parentBases: [basis] }] })
}

function baseInput(overrides: Partial<ExactCandidateTopologyInput> & { raw: RawMessageIndex }): ExactCandidateTopologyInput {
    return {
        removableMessageIds: [],
        removableToolIds: [],
        compoundPreserveCallIds: [],
        evidence: evidence(),
        ...overrides,
    }
}

function requireValid(result: ReturnType<typeof deriveExactCandidateTopology>) {
    assert.equal(result.valid, true, "expected a valid topology")
    if (!result.valid) throw new Error("unreachable")
    return result.topology
}

function requireInvalid<R extends string>(result: ReturnType<typeof deriveExactCandidateTopology>, reason: R) {
    assert.equal(result.valid, false, "expected an invalid result")
    if (result.valid) throw new Error("unreachable")
    assert.equal(result.reason, reason)
    return result
}

// ----------------------------------------------------------------
// A-T1 — exact producer path: selected = raw order, retained = {P}, removable/omitted = {R1,R2}
// ----------------------------------------------------------------

describe("A-T1 — exact producer path topology", () => {
    it("selected = [R1,P,R2] in RAW transcript order; retained={P}; removable/omitted={R1,R2}; P's output gets preserveEvidence, no outputEffect", () => {
        const raw = rawIndexFrom(
            [
                ["call-r1", "R1"],
                ["call-p", "P"],
                ["call-r2", "R2"],
            ],
            ["R1", "P", "R2"],
        )
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({
                    raw,
                    removableMessageIds: ["R2", "R1"], // deliberately out of raw order in the input
                    removableToolIds: ["call-r1", "call-r2"],
                    compoundPreserveCallIds: ["call-p"],
                }),
            ),
        )
        assert.deepEqual(topology.selectedSourceMessageIds, ["R1", "P", "R2"])
        assert.deepEqual(topology.retainedMessageIds, ["P"])
        assert.deepEqual(new Set(topology.removableMessageIds), new Set(["R1", "R2"]))
        assert.deepEqual(new Set(topology.omittedMessageIds), new Set(["R1", "R2"]))
        assert.deepEqual(topology.outputEffects, [
            { callId: "call-r1", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" },
            { callId: "call-r2", parentMessageId: "R2", disposition: "subsumed-by-parent-removal" },
        ])
        assert.deepEqual(topology.preserveEvidence, [
            { callId: "call-p", parentMessageId: "P", reason: "authored-preserve" },
        ])
    })

    it("STABLE ORDERING: selected order matches raw transcript order regardless of input array order", () => {
        const raw = rawIndexFrom([["call-p", "m2"]], ["m1", "m2", "m3"])
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({ raw, removableMessageIds: ["m3", "m1"], compoundPreserveCallIds: ["call-p"] }),
            ),
        )
        assert.deepEqual(topology.selectedSourceMessageIds, ["m1", "m2", "m3"])
    })
})

// ----------------------------------------------------------------
// A-T3 — message-ref control: preserveCallIds/preserveEvidence stay EMPTY
// ----------------------------------------------------------------

describe("A-T3 — message-ref-only control", () => {
    it("no compound preserve at all: preserveEvidence is empty, and the message-ref-only parent stays outside selected", () => {
        const raw = rawIndexFrom([["call-b", "m2"]])
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({
                    raw,
                    removableMessageIds: ["m1", "m3"],
                    removableToolIds: ["call-b"],
                    evidence: evidence({ messagePreserveIds: ["m2"] }),
                }),
            ),
        )
        assert.deepEqual(topology.preserveEvidence, [])
        assert.ok(!topology.selectedSourceMessageIds.includes("m2"), "message-ref-only parent must stay outside selected")
        assert.deepEqual(topology.outputEffects, [], "Option A excludes the sibling's output too")
    })
})

// ----------------------------------------------------------------
// A-T4 / A-T14 / U-T3 — every external hold, via the SAME evidence shape a real producer builds
// ----------------------------------------------------------------

const EXTERNAL_HOLD_BASES: SurvivingParentBasis[] = [
    "configured-protection",
    "file-hold",
    "step-hold",
    "protected-user",
    "callback-hold",
]

describe("A-T4 / A-T14 / U-T3 — external-only vs. mixed (compound-preserve + external) holds", () => {
    for (const basis of EXTERNAL_HOLD_BASES) {
        it(`${basis}: (a) external-only keeps the parent outside selected; sibling B still gets a surviving-revision with ONLY "${basis}"`, () => {
            const raw = rawIndexFrom([["call-b", "m2"]]) // held call "call-a" itself carries no output — it never enters removableToolIds, matching a real producer's classification
            const topology = requireValid(
                deriveExactCandidateTopology(
                    baseInput({
                        raw,
                        removableMessageIds: ["m1", "m3"],
                        removableToolIds: ["call-b"],
                        evidence: singleBasisEvidence("m2", basis),
                    }),
                ),
            )
            assert.ok(!topology.selectedSourceMessageIds.includes("m2"), "external-only parent must stay outside selected")
            assert.deepEqual(topology.outputEffects, [
                { callId: "call-b", parentMessageId: "m2", disposition: "surviving-revision", parentBases: [basis] },
            ])
            assert.deepEqual(topology.preserveEvidence, [])
        })

        it(`${basis}: (b) MIXED with compound preserve — parent is selected+retained via authored-retained; B's effect ALSO carries "${basis}" in canonical order`, () => {
            const raw = rawIndexFrom([
                ["call-p", "m2"],
                ["call-b", "m2"],
            ])
            const topology = requireValid(
                deriveExactCandidateTopology(
                    baseInput({
                        raw,
                        removableMessageIds: ["m1", "m3"],
                        removableToolIds: ["call-b"],
                        compoundPreserveCallIds: ["call-p"],
                        evidence: singleBasisEvidence("m2", basis),
                    }),
                ),
            )
            assert.deepEqual(topology.selectedSourceMessageIds, ["m1", "m2", "m3"])
            assert.deepEqual(topology.retainedMessageIds, ["m2"])
            assert.deepEqual(topology.preserveEvidence, [
                { callId: "call-p", parentMessageId: "m2", reason: "authored-preserve" },
            ])
            assert.deepEqual(topology.outputEffects, [
                {
                    callId: "call-b",
                    parentMessageId: "m2",
                    disposition: "surviving-revision",
                    parentBases: ["authored-retained", basis],
                },
            ])
        })

        it(`${basis}: PROMOTION control — once no evidence names the basis (promoted), BOTH become ordinary removable outputs of a removed parent`, () => {
            const raw = rawIndexFrom([
                ["call-a", "m2"],
                ["call-b", "m2"],
            ])
            const topology = requireValid(
                deriveExactCandidateTopology(
                    baseInput({
                        raw,
                        removableMessageIds: ["m1", "m2", "m3"],
                        removableToolIds: ["call-a", "call-b"],
                        // evidence defaults to empty — nothing holds "m2" any more
                    }),
                ),
            )
            assert.deepEqual(new Set(topology.outputEffects.map((e) => e.callId)), new Set(["call-a", "call-b"]))
            for (const effect of topology.outputEffects) {
                assert.equal(effect.disposition, "subsumed-by-parent-removal")
            }
        })
    }

    it("U-T3 basis matrix: ALL FIVE external bases simultaneously, plus authored-retained, in exact canonical order", () => {
        const raw = rawIndexFrom([
            ["call-p", "m2"],
            ["call-b", "m2"],
        ])
        const topology = requireValid(
            deriveExactCandidateTopology({
                raw,
                removableMessageIds: ["m1", "m3"],
                removableToolIds: ["call-b"],
                compoundPreserveCallIds: ["call-p"],
                evidence: evidence({
                    externalBases: [
                        {
                            parentMessageId: "m2",
                            parentBases: [
                                "configured-protection",
                                "file-hold",
                                "step-hold",
                                "protected-user",
                                "callback-hold",
                            ],
                        },
                    ],
                }),
            }),
        )
        assert.deepEqual(topology.outputEffects, [
            {
                callId: "call-b",
                parentMessageId: "m2",
                disposition: "surviving-revision",
                parentBases: [
                    "authored-retained",
                    "configured-protection",
                    "file-hold",
                    "step-hold",
                    "protected-user",
                    "callback-hold",
                ],
            },
        ])
    })
})

// ----------------------------------------------------------------
// A-T15 / U-T3 — DD-U1 Option A: message-ref total exclusion, including the mixed-form case
// ----------------------------------------------------------------

describe("A-T15 / U-T3 — DD-U1 Option A message-ref total exclusion", () => {
    it("message-ref alone: every output in the named message is excluded from outputEffects, parent stays outside selected", () => {
        const raw = rawIndexFrom([["call-b", "m2"]])
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({
                    raw,
                    removableMessageIds: ["m1", "m3"],
                    removableToolIds: ["call-b"],
                    evidence: evidence({ messagePreserveIds: ["m2"] }),
                }),
            ),
        )
        assert.equal(topology.outputEffects.length, 0)
        assert.ok(!topology.selectedSourceMessageIds.includes("m2"))
    })

    it("MIXED: a compound ref ALSO names an occurrence in the message-ref-preserved parent — the parent is still selected+retained, but the message ref STILL suppresses every sibling body effect", () => {
        const raw = rawIndexFrom([
            ["call-p", "m2"],
            ["call-b", "m2"],
        ])
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({
                    raw,
                    removableMessageIds: ["m1", "m3"],
                    removableToolIds: ["call-b"],
                    compoundPreserveCallIds: ["call-p"],
                    evidence: evidence({ messagePreserveIds: ["m2"] }),
                }),
            ),
        )
        assert.deepEqual(topology.selectedSourceMessageIds, ["m1", "m2", "m3"])
        assert.deepEqual(topology.retainedMessageIds, ["m2"])
        assert.deepEqual(topology.preserveEvidence, [
            { callId: "call-p", parentMessageId: "m2", reason: "authored-preserve" },
        ])
        assert.deepEqual(topology.outputEffects, [])
    })

    it("disjoint external-only-parent effects elsewhere are unaffected by an unrelated message-ref preserve", () => {
        const raw = rawIndexFrom(
            [
                ["call-b", "m2"],
                ["call-external", "m4"],
            ],
            ["m1", "m2", "m3", "m4", "m5"],
        )
        const topology = requireValid(
            deriveExactCandidateTopology({
                raw,
                removableMessageIds: ["m1", "m3", "m5"],
                removableToolIds: ["call-b", "call-external"],
                compoundPreserveCallIds: [],
                evidence: evidence({
                    messagePreserveIds: ["m2"],
                    externalBases: [{ parentMessageId: "m4", parentBases: ["file-hold"] }],
                }),
            }),
        )
        assert.deepEqual(topology.outputEffects, [
            { callId: "call-external", parentMessageId: "m4", disposition: "surviving-revision", parentBases: ["file-hold"] },
        ])
    })
})

// ----------------------------------------------------------------
// U-T1 / U-T2 — ordinary removal and compound-preserve topology-only round-trip assertions
// ----------------------------------------------------------------

describe("U-T1 — ordinary removed parent gives its output subsumed-by-parent-removal, no revision", () => {
    it("a plain removable message's tool output is subsumed, never surviving", () => {
        const raw = rawIndexFrom([["call-a", "m1"]])
        const topology = requireValid(
            deriveExactCandidateTopology(baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-a"] })),
        )
        assert.deepEqual(topology.outputEffects, [
            { callId: "call-a", parentMessageId: "m1", disposition: "subsumed-by-parent-removal" },
        ])
    })
})

describe("U-T2 — compound-preserve exact topology: preserved call gets evidence not an effect; sibling gets one parent-linked revision", () => {
    it("A (preserved) → preserveEvidence only; B (eligible sibling) → one surviving-revision with authored-retained", () => {
        const raw = rawIndexFrom([
            ["call-a", "P"],
            ["call-b", "P"],
        ])
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({ raw, removableMessageIds: [], removableToolIds: ["call-b"], compoundPreserveCallIds: ["call-a"] }),
            ),
        )
        assert.deepEqual(topology.preserveEvidence, [{ callId: "call-a", parentMessageId: "P", reason: "authored-preserve" }])
        assert.deepEqual(topology.outputEffects, [
            { callId: "call-b", parentMessageId: "P", disposition: "surviving-revision", parentBases: ["authored-retained"] },
        ])
        assert.ok(!topology.outputEffects.some((effect) => effect.callId === "call-a"))
    })
})

// ----------------------------------------------------------------
// Integration review correction item C — TOTALITY: no silent skip; every invalid reason is
// distinct and named; restoring controls for each.
// ----------------------------------------------------------------

describe("Totality (item C) — unresolved preserve targets", () => {
    it("names every unresolved call ID and produces no topology at all", () => {
        const raw = rawIndexFrom([["call-ok", "m1"]])
        const result = deriveExactCandidateTopology(
            baseInput({ raw, removableMessageIds: ["m1"], compoundPreserveCallIds: ["call-ok", "call-missing"] }),
        )
        const invalid = requireInvalid(result, "unresolved-preserve-targets")
        assert.deepEqual(invalid.reason === "unresolved-preserve-targets" ? invalid.unresolvedCallIds : null, ["call-missing"])
    })

    it("restoring mutation: unresolved fails; resolving it (present in raw) succeeds", () => {
        const rawMissing = rawIndexFrom([])
        assert.equal(deriveExactCandidateTopology(baseInput({ raw: rawMissing, compoundPreserveCallIds: ["call-p"] })).valid, false)
        const rawPresent = rawIndexFrom([["call-p", "P"]])
        assert.equal(deriveExactCandidateTopology(baseInput({ raw: rawPresent, compoundPreserveCallIds: ["call-p"] })).valid, true)
    })
})

describe("Totality (item C) — unresolved removal targets (a removal ID absent from raw invalidates, never silently disappears)", () => {
    it("a removableMessageIds entry not in raw.orderedMessageIds invalidates the whole derivation", () => {
        const raw = rawIndexFrom([], ["m1", "m2"])
        const result = deriveExactCandidateTopology(baseInput({ raw, removableMessageIds: ["m1", "m-not-in-raw"] }))
        const invalid = requireInvalid(result, "unresolved-removal-targets")
        assert.deepEqual(
            invalid.reason === "unresolved-removal-targets" ? invalid.unresolvedMessageIds : null,
            ["m-not-in-raw"],
        )
    })

    it("restoring mutation: an absent removal ID fails; the same ID present in raw succeeds", () => {
        const rawMissing = rawIndexFrom([], ["m1"])
        assert.equal(deriveExactCandidateTopology(baseInput({ raw: rawMissing, removableMessageIds: ["m1", "m2"] })).valid, false)
        const rawPresent = rawIndexFrom([], ["m1", "m2"])
        assert.equal(deriveExactCandidateTopology(baseInput({ raw: rawPresent, removableMessageIds: ["m1", "m2"] })).valid, true)
    })
})

describe("Totality (item C) — unresolved output targets (was the old silent `continue` defect)", () => {
    it("a removableToolIds entry that does not resolve against raw invalidates rather than being silently skipped", () => {
        const raw = rawIndexFrom([["call-real", "m1"]])
        const result = deriveExactCandidateTopology(
            baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-real", "call-ghost"] }),
        )
        const invalid = requireInvalid(result, "unresolved-output-targets")
        assert.deepEqual(invalid.reason === "unresolved-output-targets" ? invalid.unresolvedCallIds : null, ["call-ghost"])
    })

    it("restoring mutation: a ghost output call fails; the same call present in raw succeeds", () => {
        const rawMissing = rawIndexFrom([["call-real", "m1"]])
        assert.equal(
            deriveExactCandidateTopology(
                baseInput({ raw: rawMissing, removableMessageIds: ["m1"], removableToolIds: ["call-real", "call-ghost"] }),
            ).valid,
            false,
        )
        const rawPresent = rawIndexFrom([
            ["call-real", "m1"],
            ["call-ghost", "m1"],
        ])
        assert.equal(
            deriveExactCandidateTopology(
                baseInput({ raw: rawPresent, removableMessageIds: ["m1"], removableToolIds: ["call-real", "call-ghost"] }),
            ).valid,
            true,
        )
    })
})

describe("Totality (item C) — impossible surviving-parent (no basis at all)", () => {
    it("a removableToolIds entry whose parent is neither removed, message-preserved, retained, nor externally held invalidates rather than being silently dropped", () => {
        const raw = rawIndexFrom([["call-b", "m2"]])
        const result = deriveExactCandidateTopology(
            baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-b"] }), // "m2" is untouched by anything
        )
        const invalid = requireInvalid(result, "impossible-surviving-parent")
        if (invalid.reason === "impossible-surviving-parent") {
            assert.equal(invalid.callId, "call-b")
            assert.equal(invalid.parentMessageId, "m2")
        }
    })

    it("restoring mutation: a basis-less surviving parent fails; supplying ANY applicable basis passes", () => {
        const raw = rawIndexFrom([["call-b", "m2"]])
        assert.equal(deriveExactCandidateTopology(baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-b"] })).valid, false)
        assert.equal(
            deriveExactCandidateTopology(
                baseInput({
                    raw,
                    removableMessageIds: ["m1"],
                    removableToolIds: ["call-b"],
                    evidence: singleBasisEvidence("m2", "file-hold"),
                }),
            ).valid,
            true,
        )
    })
})

describe("Totality (item C) — canonicalize/dedupe", () => {
    it("a duplicate removableToolIds entry is deduplicated, producing exactly one outputEffect", () => {
        const raw = rawIndexFrom([["call-a", "m1"]])
        const topology = requireValid(
            deriveExactCandidateTopology(baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-a", "call-a"] })),
        )
        assert.equal(topology.outputEffects.length, 1)
    })
})

// ----------------------------------------------------------------
// deriveOrRejectNewCandidateTopology — integration verification item 4: the NEW operation's
// own candidate must FAIL CLOSED before staging, never silently degrade to `undefined` for the
// overlap check to compare past. `compress.ts`'s pre-staging call site is the real caller; this
// exercises the wrapper directly at the pure level, since it is a thin, total-input-independent
// wrapper around `deriveExactCandidateTopology` (already exhaustively covered by every Totality
// describe block above) — one representative invalid case exercises the whole throw path.
// ----------------------------------------------------------------

describe("deriveOrRejectNewCandidateTopology — integration verification item 4", () => {
    it("PASSES: a valid input returns the topology directly, not a wrapped {valid,...} result", () => {
        const raw = rawIndexFrom([["call-a", "m1"]])
        const topology = deriveOrRejectNewCandidateTopology(
            baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-a"] }),
        )
        assert.deepEqual(topology.removableMessageIds, ["m1"])
        assert.equal(topology.outputEffects.length, 1)
    })

    it("REJECTS: an invalid input (unresolved removal target) THROWS an actionable, CP-054-scoped error, rather than returning undefined for the caller to silently degrade past", () => {
        const raw = rawIndexFrom([])
        assert.throws(
            () =>
                deriveOrRejectNewCandidateTopology(
                    baseInput({ raw, removableMessageIds: ["m-ghost"], removableToolIds: [] }),
                ),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.match(error.message, /Compress failed/)
                assert.match(error.message, /removal target message.*no longer resolves/)
                assert.match(error.message, /CP-ctx-054 Addendum/)
                assert.match(error.message, /No changes applied/)
                return true
            },
        )
    })

    it("restoring mutation: the SAME invalid input, once its removal target is corrected to a resolvable one, no longer throws", () => {
        const raw = rawIndexFrom([["call-a", "m1"]])
        assert.throws(
            () =>
                deriveOrRejectNewCandidateTopology(
                    baseInput({ raw, removableMessageIds: ["m-ghost"], removableToolIds: [] }),
                ),
            Error,
        )
        assert.doesNotThrow(() =>
            deriveOrRejectNewCandidateTopology(
                baseInput({ raw, removableMessageIds: ["m1"], removableToolIds: ["call-a"] }),
            ),
        )
    })
})

// ----------------------------------------------------------------
// buildOutputAuthorityEvidence — the pure helper compress.ts uses (item E)
// ----------------------------------------------------------------

describe("buildOutputAuthorityEvidence", () => {
    it("collects multiple independently-applicable bases for the same parent, in canonical order", () => {
        const raw = rawIndexFrom([
            ["call-configured", "m2"],
            ["call-file", "m2"],
        ])
        const result = buildOutputAuthorityEvidence(raw, {
            messagePreserveIds: [],
            configuredProtectedToolIds: ["call-configured"],
            fileHeldToolIds: ["call-file"],
            stepHeldToolIds: [],
            stepHeldMessageIds: [],
            protectedUserMessageIds: [],
            callbackHeldMessageIds: [],
        })
        assert.deepEqual(result.externalBases, [
            { parentMessageId: "m2", parentBases: ["configured-protection", "file-hold"] },
        ])
    })

    it("message-scoped facts (protected-user, callback-hold) apply directly by message ID, no tool resolution needed", () => {
        const raw = rawIndexFrom([], ["m1", "m2"])
        const result = buildOutputAuthorityEvidence(raw, {
            messagePreserveIds: [],
            configuredProtectedToolIds: [],
            fileHeldToolIds: [],
            stepHeldToolIds: [],
            stepHeldMessageIds: [],
            protectedUserMessageIds: ["m1"],
            callbackHeldMessageIds: ["m2"],
        })
        assert.deepEqual(result.externalBases, [
            { parentMessageId: "m1", parentBases: ["protected-user"] },
            { parentMessageId: "m2", parentBases: ["callback-hold"] },
        ])
    })

    it("a duplicated message ID within one fact list still yields ONE basis, not a duplicate (defensive general-purpose dedup, independent of any specific caller scenario)", () => {
        const raw = rawIndexFrom([], ["m1"])
        const result = buildOutputAuthorityEvidence(raw, {
            messagePreserveIds: [],
            configuredProtectedToolIds: [],
            fileHeldToolIds: [],
            stepHeldToolIds: [],
            stepHeldMessageIds: [],
            protectedUserMessageIds: [],
            callbackHeldMessageIds: ["m1", "m1"],
        })
        assert.deepEqual(result.externalBases, [{ parentMessageId: "m1", parentBases: ["callback-hold"] }])
    })

    it("integration verification item 2 — message-scoped step-hold and Task-hold on the SAME message are INDEPENDENT facts that both record, yielding canonical ['step-hold','callback-hold'] rather than one collapsing into the other", () => {
        const raw = rawIndexFrom([], ["m1"])
        const result = buildOutputAuthorityEvidence(raw, {
            messagePreserveIds: [],
            configuredProtectedToolIds: [],
            fileHeldToolIds: [],
            stepHeldToolIds: [],
            stepHeldMessageIds: ["m1"],
            protectedUserMessageIds: [],
            callbackHeldMessageIds: ["m1"],
        })
        assert.deepEqual(result.externalBases, [
            { parentMessageId: "m1", parentBases: ["step-hold", "callback-hold"] },
        ])
    })

    it("restoring mutation: message-scoped step-hold alone (no Task hold) yields step-hold only", () => {
        const raw = rawIndexFrom([], ["m1"])
        const result = buildOutputAuthorityEvidence(raw, {
            messagePreserveIds: [],
            configuredProtectedToolIds: [],
            fileHeldToolIds: [],
            stepHeldToolIds: [],
            stepHeldMessageIds: ["m1"],
            protectedUserMessageIds: [],
            callbackHeldMessageIds: [],
        })
        assert.deepEqual(result.externalBases, [{ parentMessageId: "m1", parentBases: ["step-hold"] }])
    })
})

// ----------------------------------------------------------------
// buildValidatedExactCandidateRecord — construction + Lane-2 validation, still fully inert
// ----------------------------------------------------------------

describe("buildValidatedExactCandidateRecord", () => {
    it("merges a valid topology with a test-supplied shell into a candidate that passes Lane-2 validation", () => {
        const raw = rawIndexFrom(
            [
                ["call-r1", "R1"],
                ["call-p", "P"],
            ],
            ["R1", "P"],
        )
        const topology = requireValid(
            deriveExactCandidateTopology(
                baseInput({ raw, removableMessageIds: ["R1"], removableToolIds: ["call-r1"], compoundPreserveCallIds: ["call-p"] }),
            ),
        )
        const record = buildValidatedExactCandidateRecord(
            topology,
            {
                authoredKey: {
                    messageOrdinal: 5,
                    messageCreatedAt: 1000,
                    messageId: "m-exec",
                    partIndex: 0,
                    partId: "p-exec",
                    callId: "call-exec",
                },
                createdBlockId: 1,
                anchorMessageId: "R1",
                storedSummary: "[compressed conversation block b1]",
                consumedBlocks: [],
                commit: { kind: "tool-call", messageId: "m-exec", partId: "p-exec", callId: "call-exec" },
                integrity: {
                    originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
                    forkLineage: [],
                    recordIntegrityFingerprint: "fp-record",
                },
            },
            raw,
        )
        assert.equal(record.kind, "exact-compress")
        assert.deepEqual(record.selectedSourceMessageIds, ["R1", "P"])
        assert.deepEqual(record.outputEffects, topology.outputEffects)
    })

    it("throws the Lane-2 typed validator error when the shell/topology combination is itself invalid", () => {
        const raw = rawIndexFrom([["call-p", "P"]])
        const topology = requireValid(deriveExactCandidateTopology(baseInput({ raw, compoundPreserveCallIds: ["call-p"] })))
        assert.throws(
            () =>
                buildValidatedExactCandidateRecord(topology, {
                    authoredKey: { messageOrdinal: 0, messageCreatedAt: 0, messageId: "m", partIndex: 0, partId: "p", callId: "c" },
                    createdBlockId: 1,
                    anchorMessageId: "P",
                    storedSummary: "x",
                    consumedBlocks: [],
                    commit: { kind: "tool-call", messageId: "m", partId: "p", callId: "c" },
                    marginallyNewlyOmittedMessageIds: ["not-omitted-anywhere"],
                    integrity: {
                        originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
                        forkLineage: [],
                        recordIntegrityFingerprint: "fp",
                    },
                }),
            OutputAuthorityCandidateError,
        )
    })
})
