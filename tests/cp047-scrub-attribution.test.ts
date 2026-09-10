import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints.js"
import {
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    buildRawMessageIndex,
    materializeActiveOutput,
    resolveTargetIdentity,
} from "../lib/messages/active-representation.js"
import { censusComposition } from "../lib/messages/context-observation.js"
import type { CensusComposition, Unit } from "../lib/messages/context-observation.js"
import type { ActiveOutput, CommitBoundary, ToolRevision, WithParts } from "../lib/state/types.js"

/**
 * CP-ctx-047 audit B2 - scrub attribution and reach.
 *
 * WHY THIS FILE DRIVES THE PRODUCER. The defect it pins survived a 3,700-test suite because the
 * existing fixtures HAND-BUILD what the materializer emits: they assert on an `ActiveOutput` shape
 * they wrote themselves, so a `journal-prune` whose representation the producer would never pair
 * with that form still reads as valid. `cp047-body-protected.test.ts:133-155` is the concrete
 * case - it reuses an input unit keyed `prompt` under a QUESTION form and expects the question
 * scrub to reach it, a pairing `activePruneRepr` cannot produce. The auditor's standing warning is
 * explicit that adding mutations to those fixtures would preserve the wrong contract, so every
 * scene below starts from a raw host part and runs the REAL
 * `resolveTargetIdentity -> materializeActiveOutput` pipeline.
 *
 * AND IT PRESENTS THE CANONICAL PART. `censusComposition` reads `part.state` off the PRESENTED
 * array, which in production holds the materialized body - not host raw. A fixture that presents
 * the raw part would census UNSCRUBBED input and silently disagree with production about which
 * members even exist. `censusFor` therefore feeds `active.canonicalPart` back in.
 */

const fp = computeOrderedPartIdsFingerprint

function toolPart(opts: {
    id?: string
    callID?: string
    tool?: string
    status?: "completed" | "error"
    output?: string
    error?: string
    input?: Record<string, unknown>
}): any {
    const status = opts.status ?? "completed"
    const state: any = { status, input: opts.input ?? {} }
    if (status === "completed") {
        state.output = opts.output ?? "raw output"
        state.title = "t"
        state.metadata = {}
        state.time = { start: 1, end: 2 }
    } else {
        state.error = opts.error ?? "boom"
        state.time = { start: 1, end: 2 }
    }
    return {
        id: opts.id ?? "p1",
        sessionID: "ses",
        messageID: "m1",
        type: "tool",
        callID: opts.callID ?? "c1",
        tool: opts.tool ?? "read",
        state,
    }
}

function message(id: string, parts: any[]): WithParts {
    return { info: { id, time: { created: 1000 }, role: "assistant" } as any, parts }
}

const emptyViews = {
    compressionView: {
        omittedMessageIds: new Set<string>(),
        compressedParentCallIds: new Set<string>(),
        activeBlocks: new Map(),
    },
    withholdingView: { withheldCallIds: new Set<string>(), storageOnlyCallIds: new Set<string>() },
    nativeCompactionView: { compactedCallIds: new Set<string>() },
}

const survivingCommit: CommitBoundary = { kind: "legacy-unanchored" }
const pruneRevision: ToolRevision[] = [{ representation: { kind: "prune" }, commit: survivingCommit }]

/** Raw part -> REAL materialization -> present the canonical body -> census. */
function censusFor(raw: any, journal?: ToolRevision[]): { active: ActiveOutput; composition: CensusComposition } {
    const rawIndex = buildRawMessageIndex([message("m1", [raw])])
    const active = materializeActiveOutput({
        identity: resolveTargetIdentity(rawIndex, raw.callID),
        journal,
        snapshot: { raw: rawIndex, ...emptyViews },
        fingerprintOrderedPartIds: fp,
    })
    const presented = (active as any).canonicalPart ?? raw
    const composition = censusComposition({
        messages: [message("m1", [presented])],
        activeTable: new Map<string, ActiveOutput>([[raw.callID, active]]),
        activeBlocks: new Map(),
        callbacks: [],
    })
    return { active, composition }
}

const inputUnit = (c: CensusComposition, key: string): Unit | undefined =>
    c.units.find((u) => u.channel === "tool-input" && (u as any).inputKey === key)

const resultUnit = (c: CensusComposition): Unit | undefined => c.units.find((u) => u.channel === "tool-result")
const errorUnit = (c: CensusComposition): Unit | undefined => c.units.find((u) => u.channel === "tool-error")

/** The representation the PRODUCER pairs with each form. Asserted, never assumed. */
function reprKindOf(active: ActiveOutput): string {
    assert.equal(active.kind, "journal-prune", `expected a journal-prune, got ${active.kind}`)
    return (active as any).representation.kind
}

// ================================================================
// FIXTURE GUARD - the scenes are real
// ================================================================
describe("CP-047 B2 fixture guard: the producer pairs form with representation", () => {
    it("ordinary completed + prune materializes ordinary-stub", () => {
        const { active } = censusFor(toolPart({ tool: "read", status: "completed" }), pruneRevision)
        assert.equal(reprKindOf(active), "ordinary-stub")
    })

    it("question completed + prune materializes question-input-scrub", () => {
        const { active } = censusFor(
            toolPart({ tool: "question", status: "completed", input: { questions: ["q"] } }),
            pruneRevision,
        )
        assert.equal(reprKindOf(active), "question-input-scrub")
    })

    it("question error + prune materializes question-error-input-scrub", () => {
        const { active } = censusFor(
            toolPart({ tool: "question", status: "error", input: { questions: ["q"] } }),
            pruneRevision,
        )
        assert.equal(reprKindOf(active), "question-error-input-scrub")
    })

    it("ordinary error + prune materializes error-input-scrub", () => {
        const { active } = censusFor(toolPart({ tool: "read", status: "error" }), pruneRevision)
        assert.equal(reprKindOf(active), "error-input-scrub")
    })
})

// ================================================================
// RESULT ATTRIBUTION - only the stub transforms the result
// ================================================================
describe("CP-047 B2 result attribution", () => {
    it("ordinary-stub DOES mark the replaced result managed (positive control)", () => {
        const { composition } = censusFor(toolPart({ tool: "read", status: "completed" }), pruneRevision)
        const result = resultUnit(composition)
        assert.ok(result, "expected a tool-result unit")
        assert.equal(result.text, REMOVED_TOOL_OUTPUT_REPLACEMENT)
        assert.equal(result.managed, true)
    })

    it("question-input-scrub does NOT mark the RETAINED answer managed", () => {
        const { composition } = censusFor(
            toolPart({ tool: "question", status: "completed", output: "the user's answer", input: { questions: ["q"] } }),
            pruneRevision,
        )
        const result = resultUnit(composition)
        assert.ok(result, "expected a tool-result unit")
        // The host's answer SURVIVED the prune - `retained: "host-output"` says so in the type.
        assert.equal(result.text, "the user's answer")
        assert.equal(result.managed, false)
    })

    it("error-input-scrub does NOT mark the RETAINED error managed", () => {
        const { composition } = censusFor(
            toolPart({ tool: "read", status: "error", error: "ENOENT: no such file" }),
            pruneRevision,
        )
        const err = errorUnit(composition)
        assert.ok(err, "expected a tool-error unit")
        assert.equal(err.text, "ENOENT: no such file")
        assert.equal(err.managed, false)
    })

    it("question-error-input-scrub does NOT mark the RETAINED error managed", () => {
        const { composition } = censusFor(
            toolPart({ tool: "question", status: "error", error: "interrupted", input: { questions: ["q"] } }),
            pruneRevision,
        )
        const err = errorUnit(composition)
        assert.ok(err, "expected a tool-error unit")
        assert.equal(err.text, "interrupted")
        assert.equal(err.managed, false)
    })
})

// ================================================================
// INPUT REACH - the members the scrub ACTUALLY replaced
// ================================================================
describe("CP-047 B2 input reach", () => {
    it("question scrub reaches `questions` and NOT an untouched sibling", () => {
        const { composition } = censusFor(
            toolPart({ tool: "question", status: "completed", input: { questions: ["q"], other: "untouched" } }),
            pruneRevision,
        )
        const questions = inputUnit(composition, "questions")
        const other = inputUnit(composition, "other")
        assert.ok(questions && other, "expected both input value units")
        assert.equal(questions.text, JSON.stringify(REMOVED_QUESTION_INPUT_REPLACEMENT))
        assert.equal(questions.managed, true)
        // The auditor's reproduction: `other` was dragged in as managed mass it never lost.
        assert.equal(other.text, JSON.stringify("untouched"))
        assert.equal(other.managed, false)
    })

    it("question scrub with NO `questions` member attributes nothing", () => {
        const { composition } = censusFor(
            toolPart({ tool: "question", status: "completed", input: { note: "kept" } }),
            pruneRevision,
        )
        const note = inputUnit(composition, "note")
        assert.ok(note, "expected the input value unit")
        assert.equal(note.managed, false)
    })

    it("error scrub reaches EVERY string member and no non-string one", () => {
        const { composition } = censusFor(
            toolPart({ tool: "read", status: "error", input: { prompt: "p", limit: 5, options: { a: 1 } } }),
            pruneRevision,
        )
        const prompt = inputUnit(composition, "prompt")
        const limit = inputUnit(composition, "limit")
        const options = inputUnit(composition, "options")
        assert.ok(prompt && limit && options, "expected three input value units")
        assert.equal(prompt.text, JSON.stringify(REMOVED_TOOL_ERROR_INPUT_REPLACEMENT))
        assert.equal(prompt.managed, true)
        // The auditor's reproduction: untouched `limit` and `options` were included.
        assert.equal(limit.managed, false)
        assert.equal(options.managed, false)
    })

    it("question-error routes to the ERROR scrub, so an array `questions` is NOT reached", () => {
        // THE NAMING TRAP. `question-error-input-scrub` carries "question" in its name but falls to
        // the error branch (`active-representation.ts:569-571`), which replaces string-valued
        // members only. An ARRAY `questions` is therefore untouched while a string sibling is not.
        const { composition } = censusFor(
            toolPart({ tool: "question", status: "error", input: { questions: ["q"], note: "n" } }),
            pruneRevision,
        )
        const questions = inputUnit(composition, "questions")
        const note = inputUnit(composition, "note")
        assert.ok(questions && note, "expected both input value units")
        assert.equal(questions.managed, false)
        assert.equal(note.text, JSON.stringify(REMOVED_TOOL_ERROR_INPUT_REPLACEMENT))
        assert.equal(note.managed, true)
    })

    it("ordinary-stub leaves the input entirely unattributed", () => {
        const { composition } = censusFor(
            toolPart({ tool: "read", status: "completed", input: { path: "/f", limit: 2 } }),
            pruneRevision,
        )
        assert.equal(inputUnit(composition, "path")?.managed, false)
        assert.equal(inputUnit(composition, "limit")?.managed, false)
    })

    it("framing spans are never managed", () => {
        const { composition } = censusFor(
            toolPart({ tool: "question", status: "completed", input: { questions: ["q"] } }),
            pruneRevision,
        )
        const framing = composition.units.filter((u) => u.channel === "tool-input-framing")
        assert.ok(framing.length > 0, "expected framing spans")
        assert.ok(
            framing.every((u) => u.managed === false),
            "framing must never be attributed",
        )
    })
})

// ================================================================
// NEGATIVE CONTROL - an untransformed body attributes nothing
// ================================================================
describe("CP-047 B2 negative control", () => {
    it("raw-terminal with no journal marks nothing managed, on any channel", () => {
        const { active, composition } = censusFor(
            toolPart({ tool: "question", status: "completed", input: { questions: ["q"], other: "o" } }),
            undefined,
        )
        assert.equal(active.kind, "raw-terminal")
        assert.ok(composition.units.length > 0, "expected units")
        assert.ok(
            composition.units.every((u) => u.managed === false),
            "an untransformed body has no managed mass",
        )
    })
})
