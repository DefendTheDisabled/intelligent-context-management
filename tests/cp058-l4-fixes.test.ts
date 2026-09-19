/**
 * CP-ctx-058 L4 fixes — Astra's close audit of `1a1e268`, R2 arm.
 *
 * ⚠ THIS FILE ONCE COVERED FIVE ARMS. Four of them tested the first-use USER NOTICE — the
 * destination-parameter cells, the emitted prompt and its toast fallback, `parentIdFromSessionGet`,
 * the earned-ancestry walk, and the actual-use disclosure gate. The user withdrew that channel on
 * 2026-09-18, so those arms went with the code they pinned.
 *
 * WHAT REMAINS IS R2, WHICH NEVER BELONGED TO THE NOTICE: the first reading must survive a COLD
 * RESUME, and an ABSENT reading is `unknown` rather than legacy arithmetic. `state.ts:520` retains
 * `acceptedReadingBinding` across a restore while `:522-523` clear `ordinaryReadingIdentity` and
 * `ordinaryRequestObservations`, so a gate consulting only observations withheld a matching Opus
 * reading after an ordinary cold resume — and, with no observation at all, compared legacy to
 * legacy and SHARED, republishing the 52,993/52,994 subtraction. Both arms below pin the
 * DISTINCTION, not just the happy path.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { FIXED_TIER_CAUSES } from "../lib/messages/context-observation.js"
import {
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import {
    establishExactAcceptedReading,
    establishTestOrdinaryEpoch,
} from "./ordinary-epoch-fixture.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

// ============================================================================
// R2 — the first reading survives a COLD RESUME, and absence is not legacy
// ============================================================================
//
// `state.ts:520` retains `acceptedReadingBinding` across a restore while `:522-523` clear
// `ordinaryReadingIdentity` and `ordinaryRequestObservations`. The gate only consulted
// observations, so after an ordinary cold resume a matching Opus reading was WITHHELD — and, with
// no observation at all, the removed alias fallback made Opus-first/legacy-current compare
// legacy-to-legacy and SHARE, republishing the 52,993/52,994 subtraction.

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

describe("CP-058 L4 fix — cold-resume evidence and the absence case (R2)", () => {
    const READING = "a1"

    function readingMessage(): any {
        return {
            info: {
                id: READING,
                sessionID: "ses_t",
                role: "assistant",
                time: { created: 200 },
                providerID: INJECTED_OPUS_IDENTITY.providerId,
                modelID: INJECTED_OPUS_IDENTITY.modelId,
                tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } },
            },
            parts: [
                { id: "a1t", type: "text", messageID: READING, sessionID: "ses_t", text: "reply" },
                { type: "step-finish", id: "sf1", messageID: READING, sessionID: "ses_t" },
            ],
        }
    }

    function conversation(): any[] {
        return [
            {
                info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
                parts: [
                    { id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "OPENING" },
                ],
            },
            readingMessage(),
        ]
    }

    /** A session as it looks AFTER a cold resume: binding retained, observations gone. */
    async function coldResumed() {
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const messages = conversation()
        // The production validator builds the binding from a genuine tokenized reading.
        establishExactAcceptedReading(state, messages[1], INJECTED_OPUS_IDENTITY as any)
        // What `restoreFromPersistence` leaves behind: no observations at all.
        state.ordinaryRequestObservations.clear()
        return { state, registry, messages }
    }

    it("the retained BINDING attributes the first reading — Opus basis shares", async () => {
        const { state, messages } = await coldResumed()
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        const view = buildTopologyView(adapterInput(state, messages))
        // CP-ctx-058 L10d — RE-AIMED BECAUSE IT WENT HOLLOW, not because it failed. This asked
        // the BLOCK whether it carried a cause string. The block stopped carrying causes at all
        // in this landing, so both assertions became trivially true and the leaf would have
        // passed against a tier that was withheld for either reason — the degrading-absence
        // failure this portfolio has already paid for twice.
        //
        // Re-aimed at the surface that now carries the fact, and STRENGTHENED to assert the
        // positive state rather than only the two absences: the tier is published, so there is
        // no cause at all and the row shows a figure.
        assert.equal(
            view.fixedCause,
            undefined,
            "a matching reading must not be withheld merely because a restore cleared observations",
        )
        assert.match(
            view.block,
            /^fixed\s+~\d/m,
            "the tier must actually render a figure; an absent cause alone would also be true " +
                "of a block that failed to render",
        )
    })

    it("the retained BINDING still refuses a legacy basis — withheld, mismatch", async () => {
        const { state, messages } = await coldResumed()
        // The session's CURRENT arithmetic is the legacy fallback while its retained binding
        // attributes the first reading to Opus. Constructed by clearing the epoch: with none,
        // `decideObservationCounter` step 1 returns a declared fallback on the registry's legacy
        // counter, which is the basis this case needs. (Leaving the epoch set instead yields
        // `unavailable (noCurrentRequest)` and no block at all — a different case, not this one.)
        state.ordinaryCounterEpoch = null
        const view = buildTopologyView(adapterInput(state, messages))
        // CP-ctx-058 L10d — the cause moved off the rendered row onto the view, where the debug
        // log reads it. Asserted by EQUALITY rather than by a regex over the block, which is
        // strictly sharper: it distinguishes this diagnosis from the other five.
        assert.equal(view.fixedCause, FIXED_TIER_CAUSES.endpointBasisMismatch)
        assert.match(view.block, /^fixed\s+unavailable/m, "the row must still mark it withheld")
    })

    it("⚠ NO evidence at all is UNKNOWN, never legacy arithmetic", async () => {
        // The alias fallback made "no evidence" indistinguishable from "qualifies nothing", so a
        // legacy basis compared legacy-to-legacy and SHARED. Absence now names itself.
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const view = buildTopologyView(adapterInput(state, conversation()))
        // CP-ctx-058 L10d — re-aimed to the view. Equality carries BOTH halves this leaf needs:
        // it is the unknown diagnosis, and it is therefore not the mismatch one. The old pair of
        // block regexes could only say "one string present, another absent", which after this
        // landing would have been "neither present" and passed vacuously.
        assert.equal(
            view.fixedCause,
            FIXED_TIER_CAUSES.endpointIdentityUnknown,
            "an unattributable reading is a different diagnosis from a known mismatch",
        )
        assert.match(view.block, /^fixed\s+unavailable/m, "the row must still mark it withheld")
    })

    it("the comparison costs no engine load — `synchronousFallbacks()` stays empty", async () => {
        const { state, registry, messages } = await coldResumed()
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        buildTopologyView(adapterInput(state, messages))
        assert.deepEqual([...registry.synchronousFallbacks()], [])
    })
})

// ============================================================================
// RECORD (iv) — the `/icm context` USE SITE of the first-reading gate
// ============================================================================
//
// The gate is wired into two consumers. Topology's wiring is covered by the adapter group in
// `cp058-l4b-notices-and-gates.test.ts`; `/icm context`'s wiring (`context.ts:472-473` feeding
// `:484`) was NOT — and a mutation removing it there survived all 4,073 tests. Same gap class as
// the (a)/(b) survivors, one consumer over: a gate tested only at its helper is not tested where
// it is used.

describe("CP-058 L4 fix — the first-reading gate holds at the /icm context use site", () => {
    const READING = "a1"

    async function contextSession(): Promise<{ state: any; messages: any[] }> {
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const messages: any[] = [
            {
                info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
                parts: [
                    { id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "OPENING" },
                ],
            },
            {
                info: {
                    id: READING,
                    sessionID: "ses_t",
                    role: "assistant",
                    time: { created: 200 },
                    providerID: INJECTED_OPUS_IDENTITY.providerId,
                    modelID: INJECTED_OPUS_IDENTITY.modelId,
                    tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } },
                },
                parts: [
                    { id: "a1t", type: "text", messageID: READING, sessionID: "ses_t", text: "reply" },
                    { type: "step-finish", id: "sf1", messageID: READING, sessionID: "ses_t" },
                ],
            },
        ]
        state.ordinaryRequestObservations.set(READING, {
            providerId: INJECTED_OPUS_IDENTITY.providerId,
            modelId: INJECTED_OPUS_IDENTITY.modelId,
            apiModelId: INJECTED_OPUS_IDENTITY.apiModelId,
        })
        return { state, messages }
    }

    it("Opus reading, LEGACY basis → the split is withheld and NAMES the mismatch", async () => {
        const { state, messages } = await contextSession()
        const breakdown: any = analyzeTokens(state, messages)
        assert.equal(
            breakdown.splitUnavailable,
            FIXED_TIER_CAUSES.endpointBasisMismatch,
            "the cross-basis subtraction must be refused here exactly as it is in topology",
        )
    })

    it("CONTROL: Opus reading, OPUS basis → the split is available", async () => {
        const { state, messages } = await contextSession()
        establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        const breakdown: any = analyzeTokens(state, messages)
        assert.notEqual(
            breakdown.splitUnavailable,
            FIXED_TIER_CAUSES.endpointBasisMismatch,
            "a session must be able to subtract text it measured under its own counter",
        )
    })
})
