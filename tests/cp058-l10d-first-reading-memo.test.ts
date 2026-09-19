/**
 * CP-ctx-058 L10d — the `fixed` tier survives the observation cap.
 *
 * THE DEFECT. `state.ordinaryRequestObservations` is a 32-entry FIFO
 * (`MAX_ORDINARY_REQUEST_OBSERVATIONS`) whose eviction deletes the OLDEST key
 * (`reading-provenance.ts`, `observations.delete(observations.keys().next().value!)`). Every
 * consumer of that map keys it on the CURRENT or OWNING request — for which a recent window is
 * exactly the right structure — except one: `firstReadingSharesBasis` asks about the session's
 * FIRST message, which is the one key guaranteed to be evicted first. Its only other evidence
 * source leans the same way, because `acceptedReadingBinding` is installed from
 * `selectProviderReading`, which walks BACKWARDS and names the NEWEST reading.
 *
 * So from the 33rd distinct assistant message onward neither source could answer, the gate
 * returned `unknown`, and `<context-topology>`'s `fixed` row read
 * `unavailable (first reading could not be attributed to a counter)` for the rest of the session.
 * Field-measured at 16 of 21 renders of a fresh Opus session, switching at exactly
 * `currentStep: 33` — monotone, one-way, and permanent.
 *
 * THE FIX is a single process-only slot, `state.firstReadingIdentityMemo`, captured on the first
 * successful attribution and consulted only where the observation record is ABSENT. A message's
 * identity never changes, so the fact belongs in a slot rather than in a recency cache.
 *
 * WHAT EACH LEAF DISCRIMINATES, stated because this project has paid for assertions that could
 * not fail. §A's guard asserts the fixture's own premise, so a fixture that never reached the cap
 * fails AS A FIXTURE rather than as a defect. §B is the discriminator: it is the leaf a mutation
 * removing the fix must kill, and it asserts a PRESENT count rather than an absent cause string,
 * because an absence assertion passes just as happily against an empty block. §C–§E are
 * PRESERVATION controls — they pass before and after the fix, and they are here to prove the slot
 * does not answer where it must not. They are labelled as controls rather than counted as
 * evidence for the fix.
 *
 * WHERE EACH ASSERTION IS MADE, and why it is not arbitrary. The tier's STATE (a count, or
 * withheld) is asserted against the `<context-topology>` row; the withholding CAUSE is asserted
 * through `/icm context`'s `splitUnavailable`. That split keeps this file's subject — whether the
 * first reading can be attributed — independent of how the topology row happens to render a
 * cause, which is a separate surface with its own landing. A control that pinned the cause string
 * inside the block would fail the day that render changes, for a reason having nothing to do with
 * what the control tests.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { FIXED_TIER_CAUSES } from "../lib/messages/context-observation.js"
import { MAX_ORDINARY_REQUEST_OBSERVATIONS } from "../lib/state/reading-provenance.js"
import {
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import {
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
} from "./ordinary-epoch-fixture.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"

const FIRST = "a1"

/** The adapter input, with `countText` OMITTED so the production counter path is exercised. */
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
        toolStepAtPart: new Map(),
        omitBodyProtected: false,
    }
}

function assistantReading(id: string): any {
    return {
        info: {
            id,
            sessionID: "ses_t",
            role: "assistant",
            time: { created: 200 },
            providerID: INJECTED_OPUS_IDENTITY.providerId,
            modelID: INJECTED_OPUS_IDENTITY.modelId,
            tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } },
        },
        parts: [
            { id: `${id}t`, type: "text", messageID: id, sessionID: "ses_t", text: "reply" },
            { type: "step-finish", id: `sf-${id}`, messageID: id, sessionID: "ses_t" },
        ],
    }
}

function conversation(firstReadingId: string = FIRST): any[] {
    return [
        {
            info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
            parts: [{ id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "OPENING" }],
        },
        assistantReading(firstReadingId),
    ]
}

/**
 * A live Opus session: an established Opus epoch and a matching current request, so the first
 * reading's identity and today's basis agree and the tier is derivable.
 *
 * NO `acceptedReadingBinding` is installed, deliberately. With one, the binding would answer for
 * the first reading while the session held exactly one reading and the fixture would stop
 * isolating the observation path this landing repairs.
 */
async function opusSession(): Promise<{ state: any; messages: any[] }> {
    const { registry } = await injectedModernRegistry()
    const state: any = createSessionState(registry)
    state.sessionId = "ses_t"
    establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
    state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
    assert.equal(
        state.acceptedReadingBinding,
        null,
        "fixture: this fixture must isolate the OBSERVATION path — a binding would answer instead",
    )
    return { state, messages: conversation() }
}

/**
 * Consume the cap through the REAL `chat.params` hook, exactly as a production step does — one
 * distinct assistant message id per step.
 *
 * The extra ids need no messages in the rendered array: the cap is keyed by message id, and
 * `findFirstProviderReading` selects the first message that HAS a reading, which is untouched by
 * how many later ids were prepared. Driving the real handler is what makes this the production
 * eviction rather than a hand-emptied map.
 */
async function drivePastTheCap(state: any): Promise<number> {
    let steps = 1 // the first reading's own preparation
    for (let i = 0; i < MAX_ORDINARY_REQUEST_OBSERVATIONS; i++) {
        await observeTestReadingRequest(state, `later-${i}`, INJECTED_OPUS_IDENTITY as any)
        steps++
    }
    return steps
}

describe("CP-ctx-058 L10d §A — the fixture reaches the cap it claims to reach", () => {
    it("FIXTURE GUARD: the real hook evicts the first reading's observation, and only it", async () => {
        const { state } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.equal(
            state.ordinaryRequestObservations.has(FIRST),
            true,
            "fixture: the first reading must be recorded before the cap can evict it",
        )

        const steps = await drivePastTheCap(state)

        // The premise, asserted rather than assumed. A fixture that never crossed the cap would
        // make every leaf below pass for the wrong reason.
        assert.equal(
            steps,
            MAX_ORDINARY_REQUEST_OBSERVATIONS + 1,
            "fixture: the boundary is the first step PAST the cap",
        )
        assert.equal(
            state.ordinaryRequestObservations.has(FIRST),
            false,
            "fixture: the cap must have evicted the OLDEST key — the first reading",
        )
        assert.equal(
            state.ordinaryRequestObservations.size,
            MAX_ORDINARY_REQUEST_OBSERVATIONS,
            "fixture: the store holds exactly the cap after eviction",
        )
        assert.equal(
            state.ordinaryRequestObservations.has("later-0"),
            true,
            "fixture: eviction is oldest-first, so a LATER key must survive — otherwise the store " +
                "emptied for some other reason and the guard above proves nothing",
        )
    })
})

describe("CP-ctx-058 L10d §B — the tier survives the cap (THE DISCRIMINATOR)", () => {
    it("the `fixed` row still carries a count on the step that evicts the first reading", async () => {
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)

        // A render BEFORE the cap — production renders topology on every management step, and
        // this is the attribution that captures the fact.
        const before = buildTopologyView(adapterInput(state, messages)).block
        assert.match(before, /^fixed\s+~\d/m, "premise: the tier must derive before the cap")

        await drivePastTheCap(state)

        const after = buildTopologyView(adapterInput(state, messages)).block
        // ASSERTS A PRESENT COUNT, not an absent cause. `doesNotMatch` alone would pass against an
        // empty block, which is the degrading-assertion failure this portfolio has paid for.
        assert.match(
            after,
            /^fixed\s+~\d/m,
            "the tier must survive eviction of the evidence that first established it",
        )
        assert.doesNotMatch(after, new RegExp(FIXED_TIER_CAUSES.endpointIdentityUnknown))
        assert.equal(
            after,
            before,
            "the cap must not change the rendered block at all — the tier is the same fact",
        )
    })

    it("the `/icm context` System row follows the same repair", async () => {
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)

        const beforeSplit: any = analyzeTokens(state, messages)
        assert.equal(
            beforeSplit.splitUnavailable,
            null,
            "premise: the split must derive before the cap",
        )

        await drivePastTheCap(state)

        const after: any = analyzeTokens(state, messages)
        assert.equal(
            after.splitUnavailable,
            null,
            "the second consumer of the same gate must be repaired with it — a fix at one use " +
                "site and not the other is this CP's recurring defect class",
        )
        assert.ok(after.system > 0, "the System row must carry a real quantity, not a clamped zero")
    })
})

describe("CP-ctx-058 L10d §C–§E — preservation controls (pass before AND after the fix)", () => {
    it("CONTROL §C: a first reading that never had provenance recorded stays withheld", async () => {
        // The limitation `context-observation.ts` states, and which this landing does NOT widen:
        // absence of qualification evidence must never prove legacy arithmetic. Nothing was ever
        // attributed here, so there is nothing for the slot to have captured.
        const { state, messages } = await opusSession()
        await drivePastTheCap(state)

        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            /^fixed\s+unavailable/m,
            "with nothing ever attributed, the tier must be withheld",
        )
        assert.equal(
            (analyzeTokens(state, messages) as any).splitUnavailable,
            FIXED_TIER_CAUSES.endpointIdentityUnknown,
            "and the diagnosis must be ABSENT EVIDENCE, never a mismatch finding",
        )
    })

    it("CONTROL §D: when the FIRST READING CHANGES, the live path answers — the slot never leaks", async () => {
        const { state } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        const original = conversation(FIRST)
        assert.match(
            buildTopologyView(adapterInput(state, original)).block,
            /^fixed\s+~\d/m,
            "premise: the slot must be captured for the ORIGINAL first reading",
        )

        await drivePastTheCap(state)

        // Compaction or deletion can replace the session's opening message. The slot is keyed by
        // message id, so it stops matching and the tier falls back to the live evidence path —
        // which, for a reading that was never attributed, is `unknown`.
        const replaced = conversation("different-first")
        assert.match(
            buildTopologyView(adapterInput(state, replaced)).block,
            /^fixed\s+unavailable/m,
            "a slot keyed to another message must never answer for this one",
        )
        assert.equal(
            (analyzeTokens(state, replaced) as any).splitUnavailable,
            FIXED_TIER_CAUSES.endpointIdentityUnknown,
            "the replacement reading was never attributed, so the diagnosis is absent evidence",
        )
    })

    it("CONTROL §E: a RECORDED CONFLICT is not answered by the slot", async () => {
        // `createReadingProvenanceHandler` writes `null` for a message whose retries disagreed
        // about the model. That is a recorded FINDING, not the evidence gap eviction leaves, and
        // the consult is gated on `has(id)` precisely so the two cannot be confused. Gating on the
        // falsy VALUE instead would convert a deliberate `unknown` into an attribution.
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            /^fixed\s+~\d/m,
            "premise: the slot must be captured before the conflict is recorded",
        )

        // A retry of the SAME message under a different model — the handler's conflict arm.
        await observeTestReadingRequest(state, FIRST, {
            providerId: "openai",
            modelId: "gpt-6-astra",
            apiModelId: "gpt-6-astra",
        } as any)
        assert.equal(
            state.ordinaryRequestObservations.get(FIRST),
            null,
            "fixture: the handler must have recorded a CONFLICT, not a second observation",
        )
        assert.equal(
            state.ordinaryRequestObservations.has(FIRST),
            true,
            "fixture: a conflict is PRESENT-and-null — that is what distinguishes it from eviction",
        )

        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            /^fixed\s+unavailable/m,
            "a conflicted reading must stay unattributed",
        )
        assert.equal(
            (analyzeTokens(state, messages) as any).splitUnavailable,
            FIXED_TIER_CAUSES.endpointIdentityUnknown,
            "a recorded conflict is an absence of usable evidence, not a mismatch finding",
        )
    })

    it("CONTROL §F: a whole-session reset discards the slot with the rest of the identity evidence", async () => {
        const { state } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        buildTopologyView(adapterInput(state, conversation()))
        assert.notEqual(
            state.firstReadingIdentityMemo,
            null,
            "premise: the slot must be populated before a reset can be shown to clear it",
        )

        resetSessionState(state)
        assert.equal(
            state.firstReadingIdentityMemo,
            null,
            "the slot is identity evidence and must not outlive the session it describes",
        )
    })
})
