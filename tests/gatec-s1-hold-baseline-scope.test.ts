import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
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

/** M != L: the shared helper's injected counter is one token per string above legacy. */
async function modernRegistry() {
    return (await injectedModernRegistry()).registry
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
        basis: { kind: "establish" },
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

/**
 * ⚠ CP-ctx-058 L6b — SUPERSEDED DUTY, and this file's SUBJECT is what retired. Read the narrowing
 * rather than the diff.
 *
 * S1 was: a plain HOLD re-scoped the LEGACY baseline while leaving the ordinary one alone, so
 * legacy drifted by exactly one growth per HOLD. The defect needed TWO baselines to exist — one
 * folding while the other held. §5.5 rows 1 and 4 retire the legacy baseline and
 * `armPostManagementBaseline`'s `legacyNewTokens` parameter, so S1 is not detected-and-refused but
 * UNREPRESENTABLE: there is one baseline, and it cannot disagree with itself.
 *
 * What survives is what this file itself labelled "(control side)" — the ordinary half. That is a
 * demotion from subject to sole content, stated plainly rather than dressed up. These cases now
 * cover the surviving baseline's own lifecycle: a plain HOLD never folds it, repeated HOLDs are
 * stable, and a turn-boundary R2 folds growth exactly once. That is §5.5 row 4's preserved
 * freshness property; the legacy-scope regression this suite was written to catch cannot recur.
 */
describe("Gate C S1 — plain HOLD must not advance the baseline", () => {
    it("two consecutive HOLDs do not accrue the same growth twice", async () => {
        const state = await acceptedState()
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], M_BASE, 40)

        const baseline = state.contextAwareness.postManagementBaseline!
        assert.equal(baseline.active, true, "fixture: baseline armed")
        assert.equal(baseline.baselineCount, M_BASE)
        assert.equal(baseline.anchorMessageId, "a1", "fixture: anchored on a1")

        const grown = userGrowth(
            state,
            "u2",
            200,
            "genuinely new host content arriving after the management anchor",
        )
        const messages = [anchor, grown]

        // FIXTURE GUARD — the case is vacuous unless growth is actually positive.
        const growthM = estimatePostAnchorGrowth(
            state,
            messages,
            baseline,
            new Set<string>(),
            activeOrdinaryCounter(state),
        )
        assert.ok(growthM > 0, `fixture: post-anchor growth must be positive (${growthM})`)

        // HOLD #1 — the scan resurfaces the anchor a1 itself, so the reading is stale -> HOLD.
        const first = step(state, messages, false)
        assert.equal(first.transition.resultingContextAwareness.count.provenance, "derived")
        const m1 = state.contextAwareness.lastTokenCount
        assert.equal(m1, M_BASE + growthM, "HOLD #1 = B + growth")

        // HOLD #2 — identical input, identical growth. Nothing new has arrived, so the count
        // must report exactly what it reported on HOLD #1.
        step(state, messages, false)
        const m2 = state.contextAwareness.lastTokenCount

        assert.equal(m2, m1, "the count is stable across identical HOLDs")
        assert.equal(
            state.contextAwareness.postManagementBaseline?.baselineCount,
            M_BASE,
            "the baseline never folded on a plain HOLD",
        )
        // CP-ctx-058 L6b — the legacy half of each pair above retires, and with it the
        // `counterpart.baseline === {kind:"retain"}` mechanism assertion: that directive addressed
        // the twin's baseline MIRROR, which `setContextCount` no longer carries (source-verified:
        // it holds zero `postManagementBaseline` references). The surviving mechanism is the
        // assertion directly above — the real baseline did not fold — which is the thing the
        // retain directive existed to cause.
    })

    it("CONTROL zero growth: repeated HOLDs are stable", async () => {
        const state = await acceptedState()
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], M_BASE, 40)

        // No post-anchor content at all.
        for (let i = 0; i < 3; i++) {
            step(state, [anchor], false)
            assert.equal(state.contextAwareness.lastTokenCount, M_BASE, `step ${i}: held`)
        }
    })

    it("CONTROL direct R2: a turn boundary folds growth ONCE", async () => {
        const state = await acceptedState()
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], M_BASE, 40)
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
        assert.ok(growthM > 0, `fixture: growth must be positive (${growthM})`)

        // R2: still holding at a turn boundary -> fold growth into the baseline, ONCE.
        step(state, messages, true)
        assert.equal(
            state.contextAwareness.postManagementBaseline?.baselineCount,
            M_BASE + growthM,
            "R2 folds growth into the baseline",
        )
        assert.equal(state.contextAwareness.lastTokenCount, M_BASE + growthM)
    })
})
