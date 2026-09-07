import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { createSessionState } from "../lib/state/state.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { setContextCount } from "../lib/state/context-count.js"
import {
    armPostManagementBaseline,
    estimatePostAnchorGrowth,
} from "../lib/state/post-management-baseline.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { observeReadingCurrency } from "../lib/state/reading-provenance.js"
import { computeReconciliation, selectProviderReading } from "../lib/messages/sync.js"
import { applyContextUsageTransition } from "../lib/hooks.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

/**
 * Gate C — S1: a plain HOLD must not advance the LEGACY numeric baseline on its own.
 *
 * `resolvePostManagementUsage` deliberately returns the UNCHANGED baseline on a
 * non-reconciling HOLD (`post-management-baseline.ts:358-364`), so the ordinary baseline
 * stays at B. The counterpart write, however, was requested purely on `nextBaseline?.active`
 * (`sync.ts:787-799`) and `setContextCount` builds the baseline pair by spreading the CURRENT
 * pair (`context-count.ts:65-71`) — so the stored LEGACY baseline silently became `L + growth`
 * while the ordinary baseline stayed `B`. `matchingPair` (`sync.ts:269-274`) re-matched it on
 * anchor + epoch alone, so the next HOLD added the same post-anchor growth to L a second time.
 *
 * The discriminator is the ASYMMETRY: across two identical consecutive HOLDs the ordinary
 * count is stable and only the legacy count drifts. R2 (turn boundary) legitimately folds
 * BOTH — that is the control which shows this is about scope, not about suppressing folds.
 *
 * Driver note: this exercises the real producer/applier pair (`computeReconciliation` ->
 * `applyContextUsageTransition`) rather than `updateContextUsage`, whose currency-observation
 * guards are not satisfiable from a synthetic state — an early return there writes nothing
 * at all and would silently look like "zero growth".
 */

const IDENTITY = {
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
}

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const testConfig = (): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 3,
        hardFloor: { enabled: false, retentionPct: 0.5 },
        sunsetSteps: 6,
    },
})

const testPolicy = (): any => ({
    mode: "optimize",
    thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
    accumulationInterval: 150_000,
    assessmentStepLimit: 3,
    hardFloor: { enabled: false, retentionPct: 0.5 },
    sunsetSteps: 6,
})

/** M != L: the selected ordinary counter is deliberately one token per string above legacy. */
async function modernRegistry() {
    const selected = createOrdinaryBodyCounter(
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 1,
    )
    return createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        selectedCounterLoader: async () => selected,
    })
}

function assistant(state: SessionState, id: string, created: number, total = 900_000): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "assistant",
            providerID: IDENTITY.providerId,
            modelID: IDENTITY.modelId,
            time: { created },
            tokens: {
                input: total - 100,
                output: 100,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            },
        },
        parts: [{ type: "step-finish", id: `${id}-finish` }],
    } as unknown as WithParts
}

/** A genuine host user message strictly after the anchor — real post-anchor growth. */
function userGrowth(state: SessionState, id: string, created: number, text: string): WithParts {
    return {
        info: { id, sessionID: state.sessionId!, role: "user", time: { created } },
        parts: [{ type: "text", id: `${id}-text`, text }],
    } as unknown as WithParts
}

async function acceptedState(): Promise<SessionState> {
    const counters = await modernRegistry()
    const state = createSessionState(counters)
    state.sessionId = `ses_s1_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.resolvedMode = "optimize"
    const reading = assistant(state, "a1", 100)
    state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(
        IDENTITY,
        counters.resolvePreferred(IDENTITY),
    )
    state.ordinaryReadingIdentity = IDENTITY
    state.acceptedReadingBinding = {
        sessionId: state.sessionId,
        reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
        identity: IDENTITY,
    }
    // Clean measured pair first — a modern derived count requires an established counterpart.
    setContextCount(state, {
        count: 900_000,
        usagePct: 90,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    assert.equal(selectProviderReading([reading])?.info.id, "a1", "fixture: a1 is the reading")
    return state
}

/** One accounting step through the real producer + the real sole applier. */
function step(state: SessionState, messages: WithParts[], isNewTurn: boolean): any {
    const selected = selectProviderReading(messages)!
    const observed = observeReadingCurrency(state, messages, selected)!
    const outcome = computeReconciliation({
        state,
        config: testConfig(),
        policy: testPolicy(),
        messages,
        compressionOmittedMessageIds: new Set<string>(),
        isNewTurn,
        selectedReading: selected,
        ordinaryCurrency: observed,
    }) as any
    assert.ok(outcome.readingUsable, "fixture: the reading must be usable or nothing is applied")
    applyContextUsageTransition(state, outcome.transition)
    return outcome
}

const M_BASE = 400_000
const L_BASE = 410_000

describe("Gate C S1 — plain HOLD must not advance the legacy baseline alone", () => {
    it("two consecutive HOLDs do not accrue the same legacy growth twice", async () => {
        const state = await acceptedState()
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], M_BASE, 40, L_BASE, "explicit-v3")

        const baseline = state.contextAwareness.postManagementBaseline!
        assert.equal(baseline.active, true, "fixture: baseline armed")
        assert.equal(baseline.baselineCount, M_BASE)
        assert.equal(baseline.anchorMessageId, "a1", "fixture: anchored on a1")
        assert.equal(state.ordinaryCounterpart.baseline?.legacyCount, L_BASE)

        const grown = userGrowth(
            state,
            "u2",
            200,
            "genuinely new host content arriving after the management anchor",
        )
        const messages = [anchor, grown]

        // FIXTURE GUARD — the discriminator is vacuous unless growth is actually positive
        // in BOTH currencies, and the two currencies must genuinely differ (M != L).
        const growthM = estimatePostAnchorGrowth(
            state,
            messages,
            baseline,
            new Set<string>(),
            activeOrdinaryCounter(state),
        )
        const growthL = estimatePostAnchorGrowth(
            state,
            messages,
            baseline,
            new Set<string>(),
            state.ordinaryCounters.legacy,
        )
        assert.ok(growthL > 0, `fixture: legacy post-anchor growth must be positive (${growthL})`)
        assert.notEqual(growthM, growthL, "fixture: M and L must genuinely differ")

        // HOLD #1 — the scan resurfaces the anchor a1 itself, so the reading is stale -> HOLD.
        const first = step(state, messages, false)
        assert.equal(first.transition.resultingContextAwareness.count.provenance, "derived")
        const m1 = state.contextAwareness.lastTokenCount
        const l1 = state.ordinaryCounterpart.current!.legacyCount
        assert.equal(m1, M_BASE + growthM, "HOLD #1 ordinary = B + growth")
        assert.equal(l1, L_BASE + growthL, "HOLD #1 legacy = L + growth")

        // HOLD #2 — identical input, identical growth. Nothing new has arrived, so BOTH
        // currencies must report exactly what they reported on HOLD #1.
        step(state, messages, false)
        const m2 = state.contextAwareness.lastTokenCount
        const l2 = state.ordinaryCounterpart.current!.legacyCount

        assert.equal(m2, m1, "ordinary is stable across identical HOLDs (control side)")
        assert.equal(
            l2,
            l1,
            `legacy must be stable too; drifting by exactly one growth (${growthL}) is S1`,
        )
        assert.equal(
            state.contextAwareness.postManagementBaseline?.baselineCount,
            M_BASE,
            "ordinary baseline never folded on a plain HOLD",
        )
        assert.equal(
            state.ordinaryCounterpart.baseline?.legacyCount,
            L_BASE,
            "legacy baseline must not fold on a plain HOLD either",
        )

        // THE MECHANISM: a plain HOLD did not fold the ordinary baseline, so it must not
        // re-scope the legacy baseline either. Asserted last so a regression reports the
        // token-level harm above before naming its cause.
        assert.deepEqual(
            first.transition.resultingContextAwareness.count.counterpart.baseline,
            { kind: "retain" },
            "a non-reconciling HOLD must RETAIN the baseline pair, not re-set it from the current pair",
        )
    })

    it("CONTROL zero growth: repeated HOLDs are stable in both currencies", async () => {
        const state = await acceptedState()
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], M_BASE, 40, L_BASE, "explicit-v3")

        // No post-anchor content at all.
        for (let i = 0; i < 3; i++) {
            step(state, [anchor], false)
            assert.equal(state.contextAwareness.lastTokenCount, M_BASE, `step ${i}: ordinary held`)
            assert.equal(
                state.ordinaryCounterpart.current!.legacyCount,
                L_BASE,
                `step ${i}: legacy held`,
            )
        }
    })

    it("CONTROL direct R2: a turn boundary folds growth ONCE in both currencies", async () => {
        const state = await acceptedState()
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], M_BASE, 40, L_BASE, "explicit-v3")
        const baseline = state.contextAwareness.postManagementBaseline!

        const grown = userGrowth(state, "u2", 200, "content added during the blind window")
        const messages = [anchor, grown]
        const growthM = estimatePostAnchorGrowth(
            state,
            messages,
            baseline,
            new Set<string>(),
            activeOrdinaryCounter(state),
        )
        const growthL = estimatePostAnchorGrowth(
            state,
            messages,
            baseline,
            new Set<string>(),
            state.ordinaryCounters.legacy,
        )
        assert.ok(growthL > 0, `fixture: legacy growth must be positive (${growthL})`)

        // R2: still holding at a turn boundary -> fold growth into BOTH baselines, ONCE.
        // Here `set` is correct: the ordinary baseline itself is being reconciled.
        const r2 = step(state, messages, true)
        assert.equal(
            r2.transition.resultingContextAwareness.count.counterpart.baseline.kind,
            "set",
            "R2 reconciles the ordinary baseline, so the pair is legitimately re-set",
        )
        assert.equal(
            state.contextAwareness.postManagementBaseline?.baselineCount,
            M_BASE + growthM,
            "R2 folds ordinary growth into the ordinary baseline",
        )
        assert.equal(
            state.ordinaryCounterpart.baseline?.legacyCount,
            L_BASE + growthL,
            "R2 folds legacy growth into the legacy baseline — the SAME reconciliation",
        )
        assert.equal(state.contextAwareness.lastTokenCount, M_BASE + growthM)
        assert.equal(state.ordinaryCounterpart.current!.legacyCount, L_BASE + growthL)
    })
})
