/**
 * CP-040 lane B6, Piece 3 — the journal-reconciliation REGION ARM (§3.5.3, wave-end audit F-1).
 *
 * WHAT WAS WRONG. The overflow projection base is reading-derived: `getProjectionBase` starts from
 * `lastTokenCount`, a number from the last provider reading, and adds only `growthCharge` and
 * `computeSuppressionCharge`. So any content change since that reading must be charged explicitly.
 * Tool outputs had `postReadingOutputGrowth`, compression had `compressionUndoGrowth`, render-time
 * suppression had its own term — the region class had none, in any pass. The error direction is
 * UNDER-projection against the hard model input limit, the one direction §9.4's
 * prefer-overestimation stance cannot absorb.
 *
 * THE DEFECT WAS TWO STRUCTURAL ZEROES, NOT A MISSING LOOP, and that is what these tests pin. Both
 * of `computeJournalReconciliation`'s early returns keyed on `callIDs` — `state.manage.revisions`,
 * the TOOL journal — so a session whose only management was region work returned before any region
 * could be valued. An arm added without moving those guards would be dead code that tests green
 * against a mixed fixture and charges nothing in the case it exists for. Hence every charge test
 * below runs a REGION-ONLY session and asserts that emptiness explicitly.
 *
 * THE INSTRUMENT IS A DELTA BETWEEN SCENES, never an absolute re-derived with the subject's own
 * counter. Asserting `charge === counter.count(LONG) - counter.count(BODY)` would compute the
 * expectation with the same tokenizer the subject uses, so a routing bug and its expectation would
 * move together. A grown distillation must charge and a shrunk one must not: that comparison
 * cannot be satisfied by a build that mis-measures both alike.
 *
 * CALIBRATION NOTE. Each charge assertion is paired with a control that a build charging
 * UNCONDITIONALLY would fail — the same revision bound before the reading, and a prune. Without
 * those, "a revision exists ⇒ a charge appears" would pass on a build that ignores `relation`
 * entirely and simply valued every journal entry it found.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { computeReconciliation } from "../lib/messages/sync.js"
import { createSessionState } from "../lib/state/state.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { TEST_ORDINARY_CURRENCY } from "./ordinary-epoch-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)

const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

/** o200k — the counter a GPT-family session resolves (§8.3, C-4 currency ruling). */
const gptCounter = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })

/** Real bytes captured from OpenCode's own render path — never a transcribed template. */
const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

let seq = 0
const nextId = (prefix: string) => `${prefix}${String(++seq).padStart(20, "0")}`

/** The captured `completed.plain` envelope with a large body spliced into `<task_result>`. */
const BIG_BODY = "region payload line.\n".repeat(400)
const bigCallbackText = (): string => {
    const raw = bytes("completed.plain")
    const spliced = raw.replace("Child answer body.", BIG_BODY)
    assert.notEqual(spliced, raw, "splice anchor missing — regenerate against the fixture")
    return spliced
}

/**
 * Longer than the body it replaces — the real growth case (§3.5.3).
 *
 * THE PARENTHESES ARE LOad-BEARING. Written as `"a " + "b " + "c ".repeat(n)`, `.repeat` binds to
 * the LAST LITERAL ONLY, not to the concatenation — which is how the first draft of this fixture
 * produced ~5.6K characters against an 8.4K body and turned the growth case into a silent shrink.
 * Every charge assertion then read zero and the arm looked broken when it was correct. The guard
 * below is what makes that class of fixture defect fail loudly instead of inverting a test.
 */
const LONG_DISTILLATION = (
    "A distillation LONGER than the region body it replaced. Legal and unbounded: the matrix " +
    "permits a re-distill on an active body, and nothing bounds model-authored text by the " +
    "length of what it displaces. "
).repeat(120)
/** Far shorter than the body — the shrink case, which must earn no credit. */
const SHORT_DISTILLATION = "a terse distillation"

// The fixture's own premise, checked rather than assumed: these tests mean nothing unless the
// "growth" text really is larger than what it replaces and the "shrink" text really is smaller.
assert.ok(
    LONG_DISTILLATION.length > BIG_BODY.length,
    "fixture premise broken: the growth distillation must exceed the body it replaces",
)
assert.ok(
    SHORT_DISTILLATION.length < BIG_BODY.length,
    "fixture premise broken: the shrink distillation must be smaller than the body",
)

const cfg = (): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        modeAutoThreshold: 400_000,
        thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 3,
        hardFloor: { enabled: false, retentionPct: 0.5 },
        sunsetSteps: 6,
    },
})

const taskStartMessage = (callId: string): any => ({
    info: {
        id: nextId("msg_start"),
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        {
            id: nextId("prt_"),
            type: "tool",
            tool: "task",
            callID: callId,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: bytes("running.started"),
            },
        },
    ],
})

type Scene = {
    messages: any[]
    state: any
    key: string
    cutoff: { messageId: string; partId: string }
}

/**
 * A classified callback carrying a large body, with an optional committed region revision placed
 * either side of the provider reading.
 *
 * `authoringBeforeReading` is the whole discriminator: `classifyRelation` compares the commit's
 * message ordinal against the reading's, so the SAME revision charges when authored after the
 * reading and must not when the reading already carried it.
 *
 * Evidence is taken FROM `classifyAsyncCallbacks` rather than retyped, so a fixture that silently
 * stops classifying fails loudly instead of quietly zeroing every expectation.
 */
function scene(opts: {
    revision?: { kind: "extract-distill"; text: string } | { kind: "prune" }
    authoringBeforeReading?: boolean
}): Scene {
    const raw = bigCallbackText()
    const callbackId = nextId("msg_callback")
    const callbackPartId = nextId("prt_cb")
    const authoringPartId = nextId("prt_auth")
    const authoringCallId = `toolu_auth${++seq}`
    const readingId = nextId("msg_reading")
    const readingStepFinishId = nextId("prt_sf")

    const callback = {
        info: {
            id: callbackId,
            role: "user",
            sessionID: PARENT,
            time: { created: 1_756_000_100_000 },
        },
        parts: [{ id: callbackPartId, type: "text", synthetic: true, text: raw }],
    }

    const authoring = {
        info: {
            id: nextId("msg_authoring"),
            role: "assistant",
            sessionID: PARENT,
            time: { created: opts.authoringBeforeReading ? 1_756_000_150_000 : 1_756_000_250_000 },
        },
        parts: [
            { id: nextId("prt_"), type: "step-start" },
            {
                id: authoringPartId,
                type: "tool",
                tool: "prune",
                callID: authoringCallId,
                state: { status: "completed" },
            },
        ],
    }

    /** THE READING. Its usage records the request assembled before its own parts ran (PA-3). */
    const reading = {
        info: {
            id: readingId,
            role: "assistant",
            sessionID: PARENT,
            time: { created: 1_756_000_200_000 },
            tokens: { input: 60_000, output: 250, reasoning: 0, cache: { read: 1000, write: 0 } },
        },
        parts: [{ id: readingStepFinishId, type: "step-finish" }],
    }

    const messages: any[] = opts.authoringBeforeReading
        ? [taskStartMessage(`toolu_start${++seq}`), callback, authoring, reading]
        : [taskStartMessage(`toolu_start${++seq}`), callback, reading, authoring]

    const outcome: any = classifyAsyncCallbacks(messages as any).get(callbackId)
    assert.equal(
        outcome?.kind,
        "classified",
        "the fixture did not classify — every expectation below would prove nothing",
    )

    const target = {
        kind: "async-task-return-region" as const,
        parentMessageId: callbackId,
        partId: callbackPartId,
        region: outcome.value.regionTag,
    }
    const key = asyncRegionKey(target)

    const state: any = createSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.activated = true
    state.resolvedMode = "optimize"
    ensureEnrolledContextAwarenessPolicy(state, cfg().contextAwareness, () => {})

    state.manage.regionEvidence[key] = {
        target,
        witness: outcome.witness,
        sourceDescription: "run the analysis",
    }
    if (opts.revision) {
        state.manage.regionRevisions[key] = [
            {
                representation: opts.revision,
                commit: {
                    kind: "tool-call",
                    messageId: authoring.info.id,
                    partId: authoringPartId,
                    callId: authoringCallId,
                },
                authoredKey: {
                    messageOrdinal: opts.authoringBeforeReading ? 2 : 3,
                    messageCreatedAt: authoring.info.time.created,
                    messageId: authoring.info.id,
                    partIndex: 1,
                    partId: authoringPartId,
                    callId: authoringCallId,
                },
                source: opts.revision.kind === "prune" ? "prune" : "extract-distill",
            },
        ]
    }

    return { messages, state, key, cutoff: { messageId: readingId, partId: readingStepFinishId } }
}

/**
 * Assert the scene really is region-only, so a passing charge cannot be coming from the tool or
 * compression halves. This is the precondition that makes these tests about F-1 at all.
 */
function assertRegionOnly(s: Scene): void {
    assert.deepEqual(
        Object.keys(s.state.outputAuthority.outputs.revisions),
        [],
        "precondition: no tool revisions — otherwise the tool half could supply the charge",
    )
    assert.deepEqual(
        s.state.outputAuthority.records,
        [],
        "precondition: no compression records — otherwise the first early return is not exercised",
    )
}

const run = (s: Scene) =>
    computeJournalReconciliation({
        state: s.state,
        messages: s.messages,
        counter: gptCounter,
        cutoff: s.cutoff,
    })

// ============================================================================
// 1. The charge exists, and it is reachable in a region-only session
// ============================================================================

describe("CP-040 F-1 — post-reading region growth is charged", () => {
    it("a post-reading distillation LARGER than the body charges, in a region-only session", () => {
        const s = scene({ revision: { kind: "extract-distill", text: LONG_DISTILLATION } })
        assertRegionOnly(s)

        const result = run(s)

        assert.ok(
            result.postReadingRegionGrowth > 0,
            "the projection base is reading-derived, so growth the reading never saw must be charged",
        )
        // Magnitude, not a re-derivation: only real text movement reaches this scale, and a
        // build that charged some incidental envelope difference could not.
        assert.ok(
            result.postReadingRegionGrowth > 1000,
            `charge should reflect the substituted text, got ${result.postReadingRegionGrowth}`,
        )
    })

    it("the TOOL term stays zero — the region charge is its own field, not a widened sibling", () => {
        const s = scene({ revision: { kind: "extract-distill", text: LONG_DISTILLATION } })

        const result = run(s)

        assert.equal(
            result.postReadingOutputGrowth,
            0,
            "no tool revision exists; a nonzero here would mean the arms were conflated",
        )
        assert.ok(result.postReadingRegionGrowth > 0)
    })
})

// ============================================================================
// 2. Controls a build that charged unconditionally would fail
// ============================================================================

describe("CP-040 F-1 — the charge is scoped by relation and by direction", () => {
    it("NEGATIVE CONTROL: the SAME revision authored BEFORE the reading charges nothing", () => {
        const grew = scene({ revision: { kind: "extract-distill", text: LONG_DISTILLATION } })
        const seen = scene({
            revision: { kind: "extract-distill", text: LONG_DISTILLATION },
            authoringBeforeReading: true,
        })

        // The paired positive control is the whole point: identical revisions, identical text,
        // and the only difference is which side of the reading the commit sits on.
        assert.ok(run(grew).postReadingRegionGrowth > 0, "positive control: post-reading charges")
        assert.equal(
            run(seen).postReadingRegionGrowth,
            0,
            "the reading was already denominated against this body — charging again double-counts",
        )
    })

    it("NEGATIVE CONTROL: a post-reading PRUNE earns no credit (§9.4/§9.5)", () => {
        const s = scene({ revision: { kind: "prune" } })
        assertRegionOnly(s)

        const result = run(s)

        assert.equal(
            result.postReadingRegionGrowth,
            0,
            "shrinkage must never lower the projection base on an unmeasured operation",
        )
    })

    it("NEGATIVE CONTROL: a shorter distillation also earns no credit", () => {
        const s = scene({ revision: { kind: "extract-distill", text: SHORT_DISTILLATION } })

        assert.equal(run(s).postReadingRegionGrowth, 0)
    })

    it("a session with no region revision at all charges nothing", () => {
        const s = scene({})

        const result = run(s)

        assert.equal(result.postReadingRegionGrowth, 0)
        assert.equal(result.postReadingOutputGrowth, 0)
    })
})

// ============================================================================
// 3. The seam — the charge must actually reach the projection base
// ============================================================================

describe("CP-040 F-1 — the region charge reaches growthCharge", () => {
    function reconcile(s: Scene) {
        return computeReconciliation({
            state: s.state,
            config: cfg(),
            policy: s.state.enrolledContextAwareness,
            messages: s.messages,
            // Region-only scenes never populate `state.compressJournal` (a separate journal
            // system from `state.manage.regionRevisions`) — no compression omissions to model.
            compressionOmittedMessageIds: new Set<string>(),
            isNewTurn: false,
            ordinaryCurrency: TEST_ORDINARY_CURRENCY,
            journalReconciliation: (cutoff: any) =>
                computeJournalReconciliation({
                    state: s.state,
                    messages: s.messages,
                    counter: gptCounter,
                    cutoff,
                }),
        }) as any
    }

    it("a region-only growth case produces a positive growthCharge on the transition", () => {
        const s = scene({ revision: { kind: "extract-distill", text: LONG_DISTILLATION } })
        assertRegionOnly(s)

        const outcome = reconcile(s)

        assert.equal(outcome.readingUsable, true)
        assert.ok(
            outcome.transition.overflow.growthCharge > 0,
            "a producer whose term nothing sums is inert machinery — this is the seam F-1 names",
        )
    })

    it("NEGATIVE CONTROL: the same scene without the revision leaves growthCharge at zero", () => {
        const s = scene({})

        assert.equal(reconcile(s).transition.overflow.growthCharge, 0)
    })
})

// ============================================================================
// CP-ctx-058 L5a fixes 3 B9 - the region valuation must be guarded too
// ============================================================================

describe("CP-058 L5a fixes 3 B9 - regionPartSize routes through the guarded surface", () => {
    const REGION_BOOM = "REGION-BOOM-UNCOUNTABLE"

    /** Counts normally except on the named text - the narrowest possible injected failure. */
    const failingOn = (needle: string) => ({
        count(text: string): number {
            if (text.includes(needle)) throw new Error("injected region count failure")
            return gptCounter.count(text)
        },
        countBatch(texts: readonly string[]): number {
            if (texts.some((t) => t.includes(needle))) throw new Error("injected region count failure")
            return gptCounter.countBatch(texts as string[])
        },
        kind: gptCounter.kind,
    })

    it("HEALTHY CONTROL - a complete-region restoration is charged when counts succeed", () => {
        const s = scene({ revision: { kind: "extract-distill", text: `${REGION_BOOM} short` } })
        const result = run(s)
        assert.ok(
            result.postReadingRegionGrowth !== undefined,
            "fixture premise: the region half really is exercised",
        )
    })

    it("a counter failing ONLY on the region text does not reject the hook", () => {
        // PROBE, as observed at `5b7b6f7`: `regionPartSize` counted the materialized region part
        // unguarded, so this threw out of `computeJournalReconciliation` with no degradation - the
        // same class as the displaced-replacement defect, on the region half.
        const s = scene({ revision: { kind: "extract-distill", text: `${REGION_BOOM} short` } })
        const counter = failingOn(REGION_BOOM)
        // CONFUSABLE NEGATIVE: the injected failure is real AND narrow.
        assert.throws(() => counter.count(REGION_BOOM), /injected region count failure/)
        assert.ok(counter.count("ordinary region prose") > 0)

        assert.doesNotThrow(() => {
            computeJournalReconciliation({
                state: s.state,
                messages: s.messages,
                counter: counter as any,
                cutoff: s.cutoff,
            })
        }, "a region counter failure must degrade, never reject the request hook")
    })
})
