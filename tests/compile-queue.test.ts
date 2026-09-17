import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { TEST_ORDINARY_EPOCH } from "./ordinary-epoch-fixture.js"
import { compileQueue } from "../lib/state/staged-queue.js"
import type {
    ActiveOutput,
    ActiveRepresentationTable,
    AuthoredMutationKey,
    QueueCompileResult,
    StagedOperation,
    SurvivingParentBasis,
} from "../lib/state/types.js"

/**
 * CP-038 §6.1 — the boundary/ID-free compiler.
 *
 * §14 "Plan/bind certification" requires that a valid unbound plan contain ZERO
 * commit-boundary and ZERO real/placeholder block-ID fields, that both stage-preview
 * currencies be complete, and that an invalid result carry only errors/display. The first
 * of those is a NEGATIVE claim about an object graph, so the scan that proves it carries a
 * positive control — a scanner that cannot see an injected `blockId` proves nothing.
 */

/** Field names an unbound plan may never contain, at any depth (§6.1, F-67). */
const FORBIDDEN_IN_UNBOUND = ["blockId", "createdBlockId", "commit", "commitBoundary"]

function findForbidden(value: unknown, path = "plan"): string[] {
    const hits: string[] = []
    if (Array.isArray(value)) {
        value.forEach((entry, i) => hits.push(...findForbidden(entry, `${path}[${i}]`)))
        return hits
    }
    if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
            if (FORBIDDEN_IN_UNBOUND.includes(key)) {
                hits.push(`${path}.${key}`)
            }
            hits.push(...findForbidden(child, `${path}.${key}`))
        }
    }
    return hits
}

function key(seq: number): AuthoredMutationKey {
    return {
        messageOrdinal: 1,
        messageCreatedAt: 200,
        messageId: "a1",
        partIndex: seq,
        partId: `prt_${seq}`,
        callId: `call_${seq}`,
    }
}

function activeOutput(callID: string, parentMessageId: string): ActiveOutput {
    return {
        kind: "raw-terminal",
        source: "raw",
        form: "ordinary-completed",
        address: { callID, parentMessageId, partId: `p_${callID}` },
        canonicalPart: {} as any,
    } as ActiveOutput
}

function view(entries: Array<[string, string]>): ActiveRepresentationTable {
    return new Map(entries.map(([callID, parent]) => [callID, activeOutput(callID, parent)]))
}

/**
 * The compiler treats the provider reading as an opaque identity token — it is copied into
 * both currencies and never inspected — so the fixture does not need a real one.
 */
const currency = {
    ordinaryCounterId: "provider-usage",
    legacyCounterId: "legacy-test",
    ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
    reading: { kind: "provider-reading" } as any,
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
}

function buildStaleEpoch(): string {
    return TEST_ORDINARY_EPOCH.replace("alias:unknown-model", "alias:stale-model")
}

function prune(seq: number, callIDs: string[], plannedDelta = 100): StagedOperation {
    return {
        seq,
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "prune",
        plannedDelta,
        origins: new Map(),
        authoredKey: key(seq),
        callIDs,
    } as StagedOperation
}

function distill(seq: number, callID: string, plannedDelta = 200): StagedOperation {
    return {
        seq,
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "extract-distill",
        plannedDelta,
        origins: new Map(),
        authoredKey: key(seq),
        callID,
        replacementText: "distilled",
        originalTokens: 500,
        replacementTokens: 300,
    } as StagedOperation
}

function compress(
    seq: number,
    opts: {
        manageableToolIds?: string[]
        manageableMessageIds?: string[]
        preserveCallIds?: string[]
        plannedDelta?: number
    } = {},
): StagedOperation {
    return {
        seq,
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "compress",
        plannedDelta: opts.plannedDelta ?? 900,
        origins: new Map(),
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        authoredKey: key(seq),
        anchorMessageId: "m_anchor",
        expandedSummary: "SUMMARY BODY",
        consumedBlockIds: [],
        manageableToolIds: opts.manageableToolIds ?? [],
        manageableMessageIds: opts.manageableMessageIds ?? ["m1", "m2"],
        preserveCallIds: opts.preserveCallIds ?? [],
        guardCurrentTurn: true,
        newSummaryTokens: 50,
        liveRemoved: 950,
    } as StagedOperation
}

function compile(intents: StagedOperation[], v = view([])): QueueCompileResult {
    return compileQueue([], v, intents, currency)
}

describe("§6.1 three exhaustive representable results", () => {
    it("empty intents compile to the empty-valid RESTING variant with no authority", () => {
        const result = compile([])
        assert.equal(result.valid, true)
        assert.equal((result as any).empty, true)
        assert.deepEqual((result as any).displaySummaries, [])
        // CQ-10: the resting variant exposes no reading, no effects and no commit draft, so
        // nothing can read stale authority out of a closed phase.
        assert.equal("plan" in result, false)
    })

    it("a nonempty queue compiles to a complete plan carrying BOTH currencies", () => {
        const result = compile([prune(1, ["c1"]), distill(2, "c2")])
        assert.equal(result.valid, true)
        assert.equal((result as any).empty, false)

        const plan = (result as any).plan
        assert.ok(plan.ordinaryEffects, "ordinaryEffects is required in a valid plan")
        assert.ok(plan.overflowEffects, "overflowEffects is required in a valid plan")
        assert.equal(plan.ordinaryEffects.counterId, "provider-usage")
        assert.equal(plan.ordinaryEffects.counterEpoch, TEST_ORDINARY_EPOCH)
        assert.equal(plan.overflowEffects.tokenizer, "o200k")
        assert.equal(plan.overflowEffects.projectionBase.kind, "provider-reading")
        assert.equal(plan.intents.length, 2)
        assert.equal(plan.commitDraft.outputRevisionDrafts.length, 2)
    })

    it("rejects an unestablished currency before operation arithmetic", () => {
        const result = compileQueue([], view([]), [prune(1, ["c1"])], {
            ...currency,
            ordinaryCounterEpoch: null,
        })
        assert.equal(result.valid, false)
        assert.equal((result as any).errors[0].code, "ordinary-counter-epoch-unestablished")
    })

    it("rejects a stale operation before reading its token delta", () => {
        const op = prune(1, ["c1"]) as any
        op.counterEpoch = buildStaleEpoch()
        Object.defineProperty(op, "plannedDelta", {
            enumerable: true,
            get() {
                throw new Error("token arithmetic was reached")
            },
        })

        const result = compileQueue([], view([]), [op], currency)

        assert.equal(result.valid, false)
        assert.deepEqual((result as any).errors, [
            {
                seq: 1,
                code: "stale-counter-epoch",
                message: "Staged operation belongs to a stale ordinary counter epoch",
            },
        ])
        assert.equal(op.counterEpoch, buildStaleEpoch(), "compile does not mutate retained queue input")
    })

    it("an invalid result carries only errors and display — no plan", () => {
        const unkeyed = { ...(prune(1, ["c1"]) as any), authoredKey: undefined }
        const result = compile([unkeyed])
        assert.equal(result.valid, false)
        assert.equal("plan" in result, false)
        assert.equal((result as any).errors[0].code, "missing-authored-key")
    })
})

describe("§14 certification: a valid unbound plan carries no boundary and no block ID", () => {
    it("finds zero forbidden fields anywhere in the plan graph", () => {
        const result = compile([
            prune(1, ["c1"]),
            distill(2, "c2"),
            compress(3, { manageableMessageIds: ["m1", "m2"] }),
        ])
        const plan = (result as any).plan
        assert.deepEqual(
            findForbidden(plan),
            [],
            "an unbound plan must contain no commit boundary and no real/placeholder block ID",
        )
    })

    it("POSITIVE CONTROL: the scan detects an injected blockId and commit", () => {
        const result = compile([compress(1)])
        const plan = JSON.parse(JSON.stringify((result as any).plan))
        plan.commitDraft.compressBlockDrafts[0].blockId = 999999
        plan.commitDraft.commit = { kind: "tool-call" }

        const hits = findForbidden(plan)
        assert.ok(
            hits.some((h) => h.endsWith(".blockId")),
            "the scanner must see a placeholder block ID, or the assertion above is vacuous",
        )
        assert.ok(hits.some((h) => h.endsWith(".commit")))
    })
})

describe("§6.2 composition dispositions", () => {
    it("prune + compress with NO preserve → subsumed, and it contributes zero credit", () => {
        const result = compile(
            [prune(1, ["c1"], 100), compress(2, { manageableToolIds: ["c1"] })],
            view([["c1", "m1"]]),
        )
        const plan = (result as any).plan
        const pruneIntent = plan.intents.find((i: any) => i.seq === 1)

        assert.equal(pruneIntent.disposition, "subsumed")
        assert.equal(plan.ordinaryEffects.perIntent["1"].credit, 0, "subsumed earns no credit")
        // CP-ctx-058 L6b — RETIRED WHOLE, superseded coverage verified by name one line up. This
        // was the explicit legacy parallel of the assertion above ("on the legacy side either"),
        // reading `plan.legacyPathEffects.perIntent["1"].credit`. `LegacyPathEffects` retires
        // with §5.5 row 3, and with a single currency the ordinary assertion IS the whole claim
        // — there is no second side for a subsumed intent to earn credit on. Note this site was
        // invisible to `tsc` (`plan` is read through `any`), so it failed at RUNTIME while the
        // typecheck reported the file clean: the census sweep, not the error histogram, is what
        // surfaces this class.
        // The output leaves with its parent, so no revision is committed for it.
        assert.equal(
            plan.commitDraft.outputRevisionDrafts.some((d: any) => d.callID === "c1"),
            false,
        )
    })

    it("distill + compress WITH preserve → preserved, and it keeps its credit and revision", () => {
        const result = compile(
            [distill(1, "c1", 200), compress(2, { manageableToolIds: ["c1"], preserveCallIds: ["c1"] })],
            view([["c1", "m1"]]),
        )
        const plan = (result as any).plan

        assert.equal(plan.intents.find((i: any) => i.seq === 1).disposition, "preserved")
        assert.equal(plan.ordinaryEffects.perIntent["1"].credit, 200)
        assert.equal(
            plan.commitDraft.outputRevisionDrafts.some((d: any) => d.callID === "c1"),
            true,
        )
    })

    it("two disjoint compresses are both visible", () => {
        const result = compile([compress(1), compress(2)])
        const plan = (result as any).plan
        assert.deepEqual(
            plan.intents.map((i: any) => i.disposition),
            ["visible", "visible"],
        )
        assert.equal(plan.commitDraft.compressBlockDrafts.length, 2)
    })

    it("a preserved output's parent is RETAINED, partitioning the selected set (CJ-4.1)", () => {
        // PRODUCTION SHAPE, and the shape is the point. `compress.ts` builds
        // `manageableMessageIds` as the REMOVAL set and excludes a preserved output's parent
        // from it (`hasProtectedPart`), so `m1` is NOT staged — the compiler must admit it to
        // the selected domain from the preserve itself. The earlier form of this fixture staged
        // `["m1", "m2"]`, a shape the tool never produces, and that is how the retained set
        // stayed empty in production while this test stayed green (14 failed executes across
        // 6 sessions, 2026-08-31..09-06). `tests/compress-preserve-commit.test.ts` drives the
        // real tool through commit; this pins the compiler's half.
        const result = compile(
            [compress(1, { manageableMessageIds: ["m2"], preserveCallIds: ["c1"] })],
            view([["c1", "m1"]]),
        )
        const draft = (result as any).plan.commitDraft.compressBlockDrafts[0]

        assert.deepEqual(draft.retainedMessageIds, ["m1"])
        assert.deepEqual(draft.removableMessageIds, ["m2"])
        // CJ-4.1: retained and removable partition the selected domain disjointly.
        assert.deepEqual(
            [...draft.retainedMessageIds, ...draft.removableMessageIds].sort(),
            [...draft.selectedSourceMessageIds].sort(),
        )
        assert.equal(
            draft.retainedMessageIds.some((id: string) => draft.omittedMessageIds.includes(id)),
            false,
            "a retained parent may not also be omitted (CJ-4.2)",
        )
        // CJ-4.3: the evidence names exactly the retained parent.
        assert.deepEqual(draft.preserveEvidence, [
            { callId: "c1", parentMessageId: "m1", reason: "authored-preserve" },
        ])
    })

    it("a preserved parent that a caller DID stage for removal is still retained, never removed", () => {
        // Defensive shape — not what the tool stages, but the partition must hold for it too:
        // a preserve outranks a removal of the same message.
        const result = compile(
            [compress(1, { manageableMessageIds: ["m1", "m2"], preserveCallIds: ["c1"] })],
            view([["c1", "m1"]]),
        )
        const draft = (result as any).plan.commitDraft.compressBlockDrafts[0]
        assert.deepEqual(draft.retainedMessageIds, ["m1"])
        assert.deepEqual(draft.removableMessageIds, ["m2"])
        assert.deepEqual([...draft.selectedSourceMessageIds].sort(), ["m1", "m2"])
    })

    it("an UNRESOLVABLE preserve target contributes no retained parent and leaves evidence CJ-4.3 rejects", () => {
        // §2.13 AM-1 — fail closed at commit rather than fabricate a parent.
        const result = compile(
            [compress(1, { manageableMessageIds: ["m2"], preserveCallIds: ["c_absent"] })],
            view([]),
        )
        const draft = (result as any).plan.commitDraft.compressBlockDrafts[0]
        assert.deepEqual(draft.retainedMessageIds, [])
        assert.deepEqual(draft.preserveEvidence, [
            { callId: "c_absent", parentMessageId: "", reason: "authored-preserve" },
        ])
    })
})

describe("§2.14 authored key gates counted/record-producing operations", () => {
    it("an unkeyed compress is refused, not cast past the gate", () => {
        const unkeyed = { ...(compress(1) as any), authoredKey: undefined }
        const result = compile([unkeyed])
        assert.equal(result.valid, false)
        assert.equal((result as any).errors[0].code, "missing-authored-key")
    })

    it("an unkeyed prune is refused", () => {
        const unkeyed = { ...(prune(1, ["c1"]) as any), authoredKey: undefined }
        assert.equal(compile([unkeyed]).valid, false)
    })

    it("POSITIVE CONTROL: the same operations WITH keys compile valid", () => {
        assert.equal(compile([compress(1)]).valid, true)
        assert.equal(compile([prune(1, ["c1"])]).valid, true)
    })

    it("allows an unkeyed prune only when a keyed compress fully subsumes it", () => {
        const unkeyed = { ...(prune(1, ["c1"]) as any), authoredKey: undefined }
        const result = compile(
            [unkeyed, compress(2, { manageableToolIds: ["c1"] })],
            view([["c1", "m1"]]),
        )

        assert.equal(result.valid, true)
        if (!result.valid || result.empty) assert.fail("the subsumed pair must produce a plan")
        assert.equal(result.plan.intents.find((intent) => intent.seq === 1)?.disposition, "subsumed")
        assert.equal(result.plan.ordinaryEffects.perIntent["1"].credit, 0)
        assert.equal(
            result.plan.commitDraft.outputRevisionDrafts.some((draft) => draft.callID === "c1"),
            false,
            "the subsumed prune emits no independent record draft",
        )
    })

    it("the same unkeyed prune fails when it is preserved beside the compress", () => {
        const unkeyed = { ...(prune(1, ["c1"]) as any), authoredKey: undefined }
        const result = compile(
            [unkeyed, compress(2, { manageableToolIds: ["c1"], preserveCallIds: ["c1"] })],
            view([["c1", "m1"]]),
        )

        assert.equal(result.valid, false)
        if (result.valid) assert.fail("a preserved keyless prune must invalidate the plan")
        assert.deepEqual(
            result.errors.map(({ seq, code }) => ({ seq, code })),
            [{ seq: 1, code: "missing-authored-key" }],
        )
    })

    it("several subsumed keyless members do not hide one visible keyless member", () => {
        const subsumedPrune = { ...(prune(1, ["c1"]) as any), authoredKey: undefined }
        const subsumedDistill = { ...(distill(2, "c2") as any), authoredKey: undefined }
        const visiblePrune = { ...(prune(3, ["c3"]) as any), authoredKey: undefined }
        const result = compile(
            [
                subsumedPrune,
                subsumedDistill,
                visiblePrune,
                compress(4, { manageableToolIds: ["c1", "c2"] }),
            ],
            view([
                ["c1", "m1"],
                ["c2", "m2"],
                ["c3", "m3"],
            ]),
        )

        assert.equal(result.valid, false)
        if (result.valid) assert.fail("the visible keyless member must invalidate the mixed plan")
        assert.deepEqual(
            result.errors.map(({ seq, code }) => ({ seq, code })),
            [{ seq: 3, code: "missing-authored-key" }],
            "only the counted/record-producing keyless member is an error",
        )
    })
})

describe("the compiler is total", () => {
    it("an internal throw becomes an invalid result rather than propagating", () => {
        // `origins` is read during compilation; a hostile getter models an internal fault.
        const hostile: any = compress(1)
        Object.defineProperty(hostile, "manageableMessageIds", {
            get() {
                throw new Error("boom")
            },
        })

        const result = compile([hostile])
        assert.equal(result.valid, false)
        assert.equal((result as any).errors[0].code, "compile-threw")
        assert.match((result as any).errors[0].message, /boom/)
    })
})

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (§9.3 item 1) — discriminating tests for `compileQueue`'s
 * INERT per-draft `outputAuthorityCandidate`. Every compress-bearing test ABOVE this block
 * stages against `rawMessages: []` (the `compile()` helper's hardcoded default), so a candidate
 * derivation failure for EVERY ONE of those pre-existing operations is the expected, harmless
 * steady state this describe block exists to prove safe — see the first test below.
 */
describe("§9.3 Lane 3 item 1 — compileQueue's inert output-authority candidate", () => {
    function toolMessage(id: string, callIDs: string[]): any {
        return {
            info: { id },
            parts: callIDs.map((callID) => ({ type: "tool", callID, id: `p-${callID}` })),
        }
    }

    it("STEADY STATE: every compress test above this block stages against rawMessages: [], so its candidate is {valid:false} — and that affects NOTHING else already asserted about those plans", () => {
        const result = compile([compress(1, { manageableMessageIds: ["m1", "m2"] })])
        assert.equal(result.valid, true)
        const draft = (result as any).plan.commitDraft.compressBlockDrafts[0]
        assert.equal(draft.outputAuthorityCandidate.valid, false)
        assert.equal(draft.outputAuthorityCandidate.error.code, "unresolved-removal-targets")
        assert.equal(draft.outputAuthorityCandidate.error.seq, 1)
    })

    it("a candidate DERIVES VALIDLY once compileQueue is given messages the operation's fields actually resolve against, and matches the shared derivation directly", () => {
        const messages = [toolMessage("m1", ["c1"]), toolMessage("m2", [])]
        const result = compileQueue(
            messages,
            view([["c1", "m1"]]),
            [compress(1, { manageableMessageIds: ["m1", "m2"], manageableToolIds: ["c1"] })],
            currency,
        )
        assert.equal(result.valid, true)
        if (!result.valid || result.empty) {
            assert.fail("expected a nonempty valid plan")
        } else {
            const draft = result.plan.commitDraft.compressBlockDrafts[0] as any
            assert.equal(draft.outputAuthorityCandidate.valid, true)
            assert.deepEqual(
                new Set(draft.outputAuthorityCandidate.topology.selectedSourceMessageIds),
                new Set(["m1", "m2"]),
            )
            assert.deepEqual(draft.outputAuthorityCandidate.topology.outputEffects, [
                { callId: "c1", parentMessageId: "m1", disposition: "subsumed-by-parent-removal" },
            ])
        }
    })

    it("INERTNESS: varying ONLY outputAuthorityEvidence (a candidate-affecting input) changes NOTHING else in the returned plan — identical valid/errors/displaySummaries and every other commitDraft field", () => {
        // "c1" lives in "m1", which is NOT removed here (only "m2" is) — so "m1" is a candidate
        // SURVIVING parent, and the evidence varied below actually reaches `outputEffects`'
        // basis computation. (A parent that IS directly removed short-circuits to
        // "subsumed-by-parent-removal" before any external basis is ever consulted, which would
        // make this comparison vacuous — the earlier draft of this test made exactly that
        // mistake.)
        const messages = [toolMessage("m1", ["c1"]), toolMessage("m2", [])]
        const withoutEvidence = compress(1, { manageableMessageIds: ["m2"], manageableToolIds: ["c1"] })
        const withEvidence = {
            ...withoutEvidence,
            outputAuthorityEvidence: {
                messagePreserveIds: [] as string[],
                externalBases: [
                    {
                        parentMessageId: "m1",
                        parentBases: ["configured-protection"] as SurvivingParentBasis[],
                    },
                ],
            },
        }

        const resultA = compileQueue(messages, view([["c1", "m1"]]), [withoutEvidence], currency)
        const resultB = compileQueue(messages, view([["c1", "m1"]]), [withEvidence], currency)

        // The surrounding plan's own validity is UNAFFECTED either way — without evidence "m1"
        // has no basis to survive (impossible-surviving-parent, an INVALID candidate); with it,
        // "m1" survives via configured-protection (a VALID candidate). Neither outcome gates
        // `compileQueue`'s own result.
        assert.equal(resultA.valid, true)
        assert.equal(resultB.valid, true)
        if (resultA.valid && !resultA.empty && resultB.valid && !resultB.empty) {
            const stripCandidate = (plan: unknown) =>
                JSON.parse(
                    JSON.stringify(plan, (key, value) =>
                        key === "outputAuthorityCandidate" ? undefined : value,
                    ),
                )
            assert.deepEqual(stripCandidate(resultA.plan), stripCandidate(resultB.plan))
            // The candidates THEMSELVES do differ (one invalid, one valid), proving the field is
            // genuinely computed from the varied input rather than a static placeholder the
            // strip above could be hiding.
            const draftA = resultA.plan.commitDraft.compressBlockDrafts[0] as any
            const draftB = resultB.plan.commitDraft.compressBlockDrafts[0] as any
            assert.equal(draftA.outputAuthorityCandidate.valid, false)
            assert.equal(draftA.outputAuthorityCandidate.error.code, "impossible-surviving-parent")
            assert.equal(draftB.outputAuthorityCandidate.valid, true)
            assert.notDeepEqual(draftA.outputAuthorityCandidate, draftB.outputAuthorityCandidate)
        } else {
            assert.fail("expected both compiles to produce nonempty valid plans")
        }
    })

    it("every one of the four typed invalid reasons surfaces as a PlanError with a matching code — never a thrown exception, never a gate on the surrounding plan's own validity", () => {
        // unresolved-removal-targets: manageableMessageIds references a message absent from raw.
        const r1 = compileQueue([], view([]), [compress(1, { manageableMessageIds: ["ghost"] })], currency)
        assert.equal(r1.valid, true)
        if (r1.valid && !r1.empty) {
            const c = r1.plan.commitDraft.compressBlockDrafts[0].outputAuthorityCandidate as any
            assert.equal(c.valid, false)
            assert.equal(c.error.code, "unresolved-removal-targets")
        }

        // unresolved-output-targets: manageableToolIds references a call absent from raw (the
        // OLD silent-`continue` defect §2.1's derivation closes).
        const messages2 = [toolMessage("m1", [])]
        const r2 = compileQueue(
            messages2,
            view([]),
            [compress(2, { manageableMessageIds: ["m1"], manageableToolIds: ["ghost-call"] })],
            currency,
        )
        assert.equal(r2.valid, true)
        if (r2.valid && !r2.empty) {
            const c = r2.plan.commitDraft.compressBlockDrafts[0].outputAuthorityCandidate as any
            assert.equal(c.valid, false)
            assert.equal(c.error.code, "unresolved-output-targets")
        }

        // unresolved-preserve-targets: preserveCallIds references a call absent from raw.
        const r3 = compileQueue(
            [],
            view([]),
            [compress(3, { manageableMessageIds: [], preserveCallIds: ["ghost-preserve"] })],
            currency,
        )
        assert.equal(r3.valid, true)
        if (r3.valid && !r3.empty) {
            const c = r3.plan.commitDraft.compressBlockDrafts[0].outputAuthorityCandidate as any
            assert.equal(c.valid, false)
            assert.equal(c.error.code, "unresolved-preserve-targets")
        }

        // impossible-surviving-parent: c1's parent m2 is removed by nothing, retained by
        // nothing, and carries no external basis at all.
        const messages4 = [toolMessage("m1", []), toolMessage("m2", ["c1"])]
        const r4 = compileQueue(
            messages4,
            view([]),
            [compress(4, { manageableMessageIds: ["m1"], manageableToolIds: ["c1"] })],
            currency,
        )
        assert.equal(r4.valid, true)
        if (r4.valid && !r4.empty) {
            const c = r4.plan.commitDraft.compressBlockDrafts[0].outputAuthorityCandidate as any
            assert.equal(c.valid, false)
            assert.equal(c.error.code, "impossible-surviving-parent")
        }
    })

    it("the candidate introduces no §14-forbidden field — the existing certification scanner covers it automatically; this test documents that coverage rather than duplicating the scan", () => {
        const messages = [toolMessage("m1", ["c1"])]
        const result = compileQueue(
            messages,
            view([["c1", "m1"]]),
            [compress(1, { manageableMessageIds: ["m1"], manageableToolIds: ["c1"] })],
            currency,
        )
        if (result.valid && !result.empty) {
            assert.deepEqual(findForbidden(result.plan), [])
        } else {
            assert.fail("expected a nonempty valid plan")
        }
    })
})
