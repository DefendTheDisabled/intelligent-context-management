/**
 * CP-ctx-058 L10d - the `fixed` row renders a bare `unavailable`, on every cause.
 *
 * THE RULING. 2026-09-18, on a pushed string a reader could do nothing with: *"it provides no
 * information upon which an agent or a user may act - it is by it's nature not supporting either
 * user or agent"*, and *"if there's any other slop like that, it needs to be removed."* L10c
 * applied it to the `basis:` line. This applies it to the line directly beneath, whose cause
 * parenthetical was the most-rendered string CP-ctx-058 introduced - field-measured at 16 of 21
 * renders of one fresh Opus session.
 *
 * WHAT GOES AND WHAT STAYS, because the two halves of this row answer the test oppositely:
 *
 *  · `unavailable` STAYS. It is the actionable half. Without it a reader cannot tell a withheld
 *    tier from a genuinely empty one, and would subtract a missing number from the totals beside
 *    it - the D-8 fabrication arriving by omission instead of by a clamped zero.
 *  · THE CAUSE GOES. The tier is the system prompt plus tool definitions: an agent cannot manage
 *    it, re-count it, or repair a counter attribution, so its next action is identical under all
 *    six causes.
 *
 * AND THE CAUSE IS REHOMED, NOT DESTROYED - which is why B exists. `TopologyView.fixedCause`
 * carries it to the debug log, and `/icm context` still prints it in full (pinned separately by
 * `cp047-fixed-tier-disclosure.test.ts`). A test that only proved the row lost the cause would be
 * satisfied by code that threw the fact away.
 *
 * WHY THE DIFF IS ASSERTED WHITESPACE-NORMALISED. Removing ` (<cause>)` also moves the value's
 * right-alignment, because `placeRight` aligns a shorter string differently - so the new row is
 * NOT the old row with a substring deleted, and asserting that would be false. Normalising space
 * runs states the real claim exactly: the pre-removal row is the new row PLUS the parenthetical
 * and nothing else. The literals below are measured, not retyped: every one was captured at
 * `d084d9b` through this same producer chain BEFORE the edit.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import {
    decideObservationCounter,
    FIXED_TIER_CAUSES,
    type CensusComposition,
    type CounterDecision,
} from "../lib/messages/context-observation.js"
import {
    buildTopologyObservation,
    type TopologyObservationInput,
} from "../lib/messages/topology-observation.js"
import { renderTopology } from "../lib/messages/topology-surface.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import {
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import {
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
} from "./ordinary-epoch-fixture.js"

/* ------------------------------------------------------------------------------------------- *
 * The measured pre-removal forms, captured at `d084d9b` through the production renderer.
 * ------------------------------------------------------------------------------------------- */

const PRE_REMOVAL_ROW: Readonly<Record<keyof typeof FIXED_TIER_CAUSES, string>> = {
    noReading: "fixed unavailable (no provider reading in this session)   system prompt, tool definitions",
    noFirstUserMessage:
        "fixed unavailable (no first user message in this session)   system prompt, tool definitions",
    notPositive:
        "fixed unavailable (first reading does not exceed the first user message)   system prompt, tool definitions",
    endpointUncountable:
        "fixed unavailable (first user message could not be counted)   system prompt, tool definitions",
    endpointBasisMismatch:
        "fixed unavailable (first reading was measured under a different counter)   system prompt, tool definitions",
    endpointIdentityUnknown:
        "fixed unavailable (first reading could not be attributed to a counter)   system prompt, tool definitions",
}

/** The one row every cause now renders. Measured at the tip. */
const GOLDEN_ROW = "fixed     unavailable   system prompt, tool definitions"

/**
 * The count arm, measured at `d084d9b` AND required to be byte-identical at the tip. This is the
 * control that keeps the change scoped: an edit that reformatted the whole line would satisfy
 * every assertion about the unavailable arm and would fail here.
 */
const COUNT_ROW = "fixed          ~41.2K   system prompt, tool definitions"

/** Collapse runs of spaces, so an alignment shift cannot be mistaken for a content change. */
const squash = (s: string): string => s.replace(/ {2,}/g, " ")

/* ------------------------------------------------------------------------------------------- *
 * Producer harness - the real chain, never a hand-built line
 * ------------------------------------------------------------------------------------------- */

async function validatedDecision(): Promise<{ state: any; decision: CounterDecision }> {
    const { registry } = await injectedModernRegistry()
    const state = createSessionState(registry as any)
    state.sessionId = "ses_cp058_l10d_render"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
    state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY } as any
    return { state, decision: decideObservationCounter(state) }
}

function blockFor(decision: CounterDecision, fixed: any): string {
    const input: TopologyObservationInput = {
        messageIds: ["m0"],
        census: { units: [], unattributed: [], nonText: [], incomplete: [] } as CensusComposition,
        decision,
        fixed,
    }
    const observation = buildTopologyObservation(input)
    assert.equal(observation.kind, "available", "fixture: the observation must render a grid")
    return renderTopology((observation as any).input)
}

const fixedRowOf = (block: string): string => {
    const row = block.split("\n").find((l) => l.startsWith("fixed"))
    assert.ok(row, "fixture or renderer is broken: the block has no `fixed` row at all")
    return row!
}

const CAUSE_NAMES = Object.keys(FIXED_TIER_CAUSES) as (keyof typeof FIXED_TIER_CAUSES)[]

describe("CP-ctx-058 L10d §A — the `fixed` row renders no cause", () => {
    it("FIXTURE GUARD: the six pinned pre-removal rows really are six DIFFERENT strings", () => {
        // Without this, "six causes collapse to one row" could be true because the pins were
        // already identical — which would measure nothing at all.
        assert.equal(new Set(Object.values(PRE_REMOVAL_ROW)).size, 6)
        for (const name of CAUSE_NAMES) {
            assert.ok(
                PRE_REMOVAL_ROW[name].includes(FIXED_TIER_CAUSES[name]),
                `the pin for '${name}' must carry its own cause text`,
            )
        }
        // And the enumeration is complete: a seventh cause added later fails here rather than
        // silently escaping every assertion below.
        assert.deepEqual(CAUSE_NAMES.sort(), Object.keys(PRE_REMOVAL_ROW).sort())
    })

    for (const name of CAUSE_NAMES) {
        it(`${name}: renders the golden row, byte for byte`, async () => {
            const { decision } = await validatedDecision()
            const block = blockFor(decision, {
                kind: "unavailable",
                cause: FIXED_TIER_CAUSES[name],
            })
            assert.equal(fixedRowOf(block), GOLDEN_ROW)
            // The cause must not survive ANYWHERE in the block, not merely on its own row.
            assert.equal(block.includes(FIXED_TIER_CAUSES[name]), false)
        })
    }

    it("THE DIFF: each pre-removal row is the golden row PLUS exactly its parenthetical", () => {
        for (const name of CAUSE_NAMES) {
            const reconstructed = squash(GOLDEN_ROW).replace(
                "unavailable",
                `unavailable (${FIXED_TIER_CAUSES[name]})`,
            )
            assert.equal(
                squash(PRE_REMOVAL_ROW[name]),
                reconstructed,
                `the '${name}' row differs from the golden by something OTHER than its parenthetical`,
            )
        }
    })

    it("INSTRUMENT CONTROL: the pinned pre-removal form is not already the golden form", () => {
        // If these were equal the equality assertions above would pass against an unchanged
        // renderer, and this file could not observe the removal at all.
        for (const name of CAUSE_NAMES) {
            assert.notEqual(PRE_REMOVAL_ROW[name], GOLDEN_ROW)
        }
    })

    it("six causes now render ONE row", async () => {
        const { decision } = await validatedDecision()
        const rows = CAUSE_NAMES.map((name) =>
            fixedRowOf(blockFor(decision, { kind: "unavailable", cause: FIXED_TIER_CAUSES[name] })),
        )
        assert.equal(new Set(rows).size, 1, "the causes still differentiate the row")
        assert.equal(rows[0], GOLDEN_ROW)
    })

    it("THE MARKER SURVIVES: the row still says `unavailable`, and still carries its label", async () => {
        // The actionable half. This is the assertion that must fail if someone "simplifies" the
        // row to an empty value or drops it — which every no-cause assertion above would allow.
        const { decision } = await validatedDecision()
        const row = fixedRowOf(
            blockFor(decision, { kind: "unavailable", cause: FIXED_TIER_CAUSES.noReading }),
        )
        assert.match(row, /^fixed\s+unavailable\s+system prompt, tool definitions$/)
    })

    it("THE COUNT ARM IS UNTOUCHED: byte-identical to its pre-removal form", async () => {
        const { decision } = await validatedDecision()
        const row = fixedRowOf(blockFor(decision, { kind: "available", tokens: 41_200 }))
        assert.equal(row, COUNT_ROW)
    })
})

/* ------------------------------------------------------------------------------------------- *
 * §B - the cause is REHOMED, not destroyed
 * ------------------------------------------------------------------------------------------- */

const userMessage = (id: string, text: string) => ({
    info: { id, sessionID: "ses_cp058_l10d_render", role: "user" },
    parts: [{ id: `${id}-t`, type: "text", text }],
})

const assistantReading = (id: string) => ({
    info: {
        id,
        sessionID: "ses_cp058_l10d_render",
        role: "assistant",
        providerID: INJECTED_OPUS_IDENTITY.providerId,
        modelID: INJECTED_OPUS_IDENTITY.modelId,
        time: { created: 100 },
        tokens: { input: 52_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ type: "step-start" }, { type: "step-finish", id: `${id}-finish` }],
})

function adapterInput(state: any, messages: any[]): any {
    state.managementListInitialized = true
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    return {
        state,
        presented: messages,
        raw: messages,
        activeTable: buildManagementActiveView(state, messages, []),
        activeBlocks: new Map(),
        callbacks: [],
        regionActive: new Map(),
        enabled: { prune: true, distill: true },
        protectedTools: ["task", "write", "edit", "question"],
        toolStepByPart: new Map(),
        omitBodyProtected: false,
    }
}

describe("CP-ctx-058 L10d §B — the withheld cause reaches the operator surface", () => {
    it("a withheld tier publishes its cause on the view, where the debug log reads it", async () => {
        const { state } = await validatedDecision()
        // No assistant reading at all ⇒ `noReading`, the one cause reachable with no provider
        // measurement in the array, so the scene needs no counter arithmetic to be deterministic.
        const messages = [userMessage("u1", "OPENING")]
        const view = buildTopologyView(adapterInput(state, messages))
        assert.equal(view.fixedCause, FIXED_TIER_CAUSES.noReading)
        // …and the block it published alongside carries no trace of it.
        assert.equal(view.block.includes(FIXED_TIER_CAUSES.noReading), false)
        assert.ok(view.block.includes("unavailable"), "the marker must still be in the block")
    })

    it("CONTROL: a tier that carries a figure publishes NO cause key at all", async () => {
        const { state } = await validatedDecision()
        const messages = [userMessage("u1", "OPENING"), assistantReading("a1")]
        // The reading's identity must be RECORDED, or the tier is withheld as
        // `endpointIdentityUnknown` and this control would silently test the withheld arm twice.
        // Its own guard below caught exactly that when this line was missing.
        await observeTestReadingRequest(state, "a1", INJECTED_OPUS_IDENTITY as any)
        const view = buildTopologyView(adapterInput(state, messages))
        assert.match(view.block, /^fixed\s+~\d/m, "fixture: this scene must yield a real figure")
        // ABSENT, not `undefined`-valued: a consumer testing for the key must be able to tell
        // "no cause" from "cause not derived".
        assert.equal("fixedCause" in view, false)
    })
})
