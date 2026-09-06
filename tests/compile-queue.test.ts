import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { compileQueue } from "../lib/state/staged-queue.js"
import type {
    ActiveOutput,
    ActiveRepresentationTable,
    AuthoredMutationKey,
    QueueCompileResult,
    StagedOperation,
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
    reading: { kind: "provider-reading" } as any,
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
}

function prune(seq: number, callIDs: string[], plannedDelta = 100): StagedOperation {
    return {
        seq,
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
        tool: "compress",
        plannedDelta: opts.plannedDelta ?? 900,
        origins: new Map(),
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
        assert.equal(plan.overflowEffects.tokenizer, "o200k")
        assert.equal(plan.overflowEffects.projectionBase.kind, "provider-reading")
        assert.equal(plan.intents.length, 2)
        assert.equal(plan.commitDraft.outputRevisionDrafts.length, 2)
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
