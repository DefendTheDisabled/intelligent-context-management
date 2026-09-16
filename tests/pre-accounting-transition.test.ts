import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { computeReconciliation, type ReconciliationInput } from "../lib/messages/sync.js"
import {
    applyContextUsageTransition,
    preflightOverflowAccounting,
    updateContextUsage,
} from "../lib/hooks.js"
import {
    projectOverflow,
    resolveOverflowCounter,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import type { ContextUsageTransition } from "../lib/state/types.js"
import {
    buildOrdinaryCounterEpoch,
    requestMatchesOrdinaryReading,
} from "../lib/state/ordinary-counter-epoch.js"
import {
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
    TEST_ORDINARY_CURRENCY,
    TEST_ORDINARY_EPOCH,
    TEST_ORDINARY_READING,
} from "./ordinary-epoch-fixture.js"

/**
 * CP-038 §2.8 (PA-1/PA-2/PA-3) — the pre-accounting transition and its checked applier.
 *
 * §14 "Full resulting-state equality + typed fields" is the governing spec: assert EVERY
 * field of the three resulting slices against independent expected values, including exact
 * `lastExitTier` across each exit tier, prove the applier writes without rescanning, and
 * prove the transition truly covers every write the accounting step makes.
 */

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
}

const cfg = (managementPhase = 90, hardFloor = false): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        modeAutoThreshold: 400_000,
        thresholds: { advisory: 0, managementPhase, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 3,
        hardFloor: { enabled: hardFloor, retentionPct: 0.5 },
        sunsetSteps: 6,
    },
})

/** A 1M-window mode-optimize session with its enrollment policy already resolved, so a
 *  diff across an accounting step isolates ACCOUNTING effects from the guard's ensure
 *  side-effect (`ensureEnrolledContextAwarenessPolicy` writes `enrolledContextAwareness`). */
function makeState(config: any = cfg()): any {
    const state = createRawSessionState() as any
    establishTestOrdinaryEpoch(state)
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.activated = true
    state.resolvedMode = "optimize"
    ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, () => {})
    return state
}

function policyOf(state: any): any {
    return state.enrolledContextAwareness
}

/** One assistant carrying `total` tokens. `created` is omitted by default, matching the
 *  token-only fixtures the pinned suites build. */
function msgs(total: number, opts: { created?: number; id?: string; reasoning?: number } = {}): any[] {
    const info: any = {
        id: opts.id ?? "a1",
        role: "assistant",
        tokens: {
            input: total - 100,
            output: 100,
            cache: { read: 0, write: 0 },
            reasoning: opts.reasoning ?? 0,
        },
    }
    if (opts.created !== undefined) info.time = { created: opts.created }
    return [{ info, parts: [] }]
}

/**
 * A user-only conversation: no assistant, therefore no tokenized reading, which is PA-3's
 * conservative-unknown branch.
 *
 * Returns `any[]` for the same reason `msgs()` above does — these fixtures are deliberately
 * looser than the SDK's `Message` union (no `sessionID`/`time`/`agent`/`model`), because the
 * accounting scan reads only `info.role` and `info.tokens` and the pinned suites have always
 * built them that way.
 */
function userOnlyMsgs(): any[] {
    return [{ info: { id: "u1", role: "user" }, parts: [] }]
}

function reconcile(state: any, config: any = cfg(), messages: any[] = msgs(500_000), isNewTurn = false) {
    return computeReconciliation({
        state,
        config,
        policy: policyOf(state),
        messages,
        compressionOmittedMessageIds: new Set<string>(),
        isNewTurn,
        ordinaryCurrency: TEST_ORDINARY_CURRENCY,
    })
}

// ================================================================
// 1. Purity — the producer writes nothing (§10: "no direct state write")
// ================================================================

/** Freezes plain objects reachably. Map/Set are skipped deliberately: `Object.freeze` does
 *  not make them immutable, so freezing them would give false assurance. The producer only
 *  ever writes plain properties on `state` / `state.contextAwareness`, which ARE frozen. */
function deepFreezePlain(value: any, seen = new Set<any>()): any {
    if (value === null || typeof value !== "object") return value
    if (value instanceof Map || value instanceof Set) return value
    if (seen.has(value)) return value
    seen.add(value)
    for (const key of Object.keys(value)) deepFreezePlain(value[key], seen)
    return Object.freeze(value)
}

describe("CP-038 PA-1 — computeReconciliation is pure", () => {
    it("requires a deliberate nullable binding in every ordinary-currency input", () => {
        const currency: ReconciliationInput["ordinaryCurrency"] = {
            ...TEST_ORDINARY_CURRENCY,
            binding: null,
        }
        const { binding, ...withoutBinding } = currency
        // @ts-expect-error Absent evidence must be explicit null, never an omitted input field.
        const incomplete: ReconciliationInput["ordinaryCurrency"] = withoutBinding
        void incomplete
        assert.equal(binding, null)
    })

    it("writes nothing, on the clean path and the sticky-baseline path", () => {
        for (const withBaseline of [false, true]) {
            const state = makeState()
            state.contextAwareness.lastTokenCount = 400_000
            if (withBaseline) {
                state.contextAwareness.postManagementBaseline = {
                    active: true,
                    baselineCount: 300_000,
                    baselineUsagePct: 30,
                    anchorMessageId: "a1",
                    anchorCreatedAt: 5_000,
                    overflowReasoningCarry: 11,
                }
            }
            const config = cfg()
            const policy = policyOf(state)
            const before = JSON.stringify(state, jsonSafe)

            deepFreezePlain(state)
            const outcome = computeReconciliation({
                state,
                config,
                policy,
                messages: msgs(500_000, { created: 9_000 }),
                compressionOmittedMessageIds: new Set<string>(),
                isNewTurn: true,
                ordinaryCurrency: TEST_ORDINARY_CURRENCY,
            })

            assert.equal(outcome.readingUsable, true, `reading usable (baseline=${withBaseline})`)
            assert.equal(
                JSON.stringify(state, jsonSafe),
                before,
                `producer mutated state (baseline=${withBaseline})`,
            )
        }
    })

    it("POSITIVE CONTROL: the same freeze instrument catches the applier's writes", () => {
        // Without this control, the purity assertion above could pass because the freeze
        // does nothing rather than because the producer is pure.
        const state = makeState()
        state.contextAwareness.lastTokenCount = 400_000
        const outcome = reconcile(state)
        assert.equal(outcome.readingUsable, true)

        deepFreezePlain(state)
        assert.throws(
            () => applyContextUsageTransition(state, (outcome as any).transition),
            TypeError,
            "freeze instrument failed to catch a known writer — the purity result above is void",
        )
    })
})

function jsonSafe(key: string, value: any): any {
    // CP-ctx-058 L4 fixes 4: omit DIAGNOSTIC use-evidence from whole-state comparisons. Ordinary
    // counting now records which basis did this session's arithmetic, so the field changes on any
    // counting path — which is not an accounting write, and is not what these cases guard.
    // (`snapshotFields` needs its own guard: it stringifies each value separately, so the replacer
    // sees the root key `""` there and this check cannot fire.)
    if (key === "countedProfileIds") return undefined
    if (value instanceof Map) return [...value.entries()]
    if (value instanceof Set) return [...value.values()]
    return value
}

// ================================================================
// 2. The transition covers EVERY write the accounting step makes (§14)
// ================================================================

/** Flattened `field -> JSON` view of the state fields an accounting step could touch. */
function snapshotFields(state: any): Record<string, string> {
    const out: Record<string, string> = {}
    for (const key of Object.keys(state)) {
        if (key === "contextAwareness") continue
        // CP-ctx-058 L4 fixes 4: `countedProfileIds` is DIAGNOSTIC use-evidence, not accounting
        // state, and this view is defined as "the state fields an accounting step could touch".
        // Ordinary counting now records which basis did the session's arithmetic, so the field
        // legitimately changes on any counting path; including it would make these immutability
        // cases fail for a reason outside the duty they state.
        if (key === "countedProfileIds") continue
        const v = state[key]
        if (typeof v === "function") continue
        out[key] = JSON.stringify(v, jsonSafe)
    }
    for (const key of Object.keys(state.contextAwareness)) {
        out[`contextAwareness.${key}`] = JSON.stringify(state.contextAwareness[key], jsonSafe)
    }
    return out
}

function changedFields(before: Record<string, string>, after: Record<string, string>): string[] {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    return [...keys].filter((k) => before[k] !== after[k]).sort()
}

/** Exactly the fields `applyContextUsageTransition` writes, plus the two durability
 *  transients `markPersistPending` sets and the §9.3/§9.4 overflow seam transient
 *  `updateContextUsage` carries. Anything outside this set escaping the transition is the
 *  regression §14 names. */
const APPLIER_OWNED = new Set([
    "ordinaryCounterpart",
    // CP-ctx-058 §5.3 step 6 / EP-D-ii — the retained basis is applier-owned for exactly the same
    // reason, and by exactly the same route, as the twin witness above it: both are written by
    // `setContextCount`, which the applier reaches through `applyContextUsageTransition`. §5.5
    // retires `ordinaryCounterpart` and names this its successor, so the two belong in this set
    // together until that landing removes the first.
    //
    // Added rather than the guard relaxed: the escaped-field assertion is unchanged and still
    // fails on anything outside this set, which is what kept its POSITIVE CONTROL meaningful.
    "contextCountBasis",
    "ordinaryCounterEpoch",
    "ordinaryReadingIdentity",
    "acceptedReadingBinding",
    "planGeneration",
    "contextAwareness.lastTokenCount",
    "contextAwareness.lastTokenCountProvenance",
    "contextAwareness.lastUsagePct",
    "contextAwareness.overflowReasoningCarry",
    "contextAwareness.activated",
    "contextAwareness.criticalActive",
    "contextAwareness.managementPhaseActive",
    "contextAwareness.advisoryShown",
    "contextAwareness.managementPhaseShown",
    "contextAwareness.criticalShown",
    "contextAwareness.postManagementBaseline",
    "accumulationCounter",
    "accumulationAnchor",
    "accumulationNeedsDerive",
    "accumulationAnchorNeedsReset",
    "assessmentCheckpointActive",
    "checkpointEpoch",
    "initManagementUsedThisEpoch",
    "managementEntryTokenCount",
    "assessmentStepCounter",
    "assessmentCompletePending",
    "phaseReason",
    "stepsSinceManagement",
    "turnBoundaryExit",
    "turnBoundaryGeneration",
    "turnBoundaryVoluntary",
    "executeCompletedPendingExit",
    "cooldownPending",
    "lastExitTier",
    "cliManagementOccurredLastStep",
    // durability side effects carried as application.durableReasons
    "persistPending",
    "persistPendingReason",
    // CP-038 §9.3/§9.4 bound-effects carry
    "overflowBoundEffects",
])

describe("CP-038 §14 — no accounting-mutated field escapes the transition", () => {
    const scenarios: Array<[string, () => { state: any; config: any; messages: any[]; isNewTurn: boolean }]> = [
        [
            "clean step",
            () => ({ state: makeState(), config: cfg(), messages: msgs(500_000), isNewTurn: false }),
        ],
        [
            "checkpoint fires",
            () => {
                const state = makeState()
                state.contextAwareness.lastTokenCount = 300_000
                state.accumulationCounter = 149_000
                return { state, config: cfg(), messages: msgs(460_000), isNewTurn: false }
            },
        ],
        [
            "capacity entry",
            () => ({ state: makeState(), config: cfg(90), messages: msgs(950_000), isNewTurn: false }),
        ],
        [
            "exit while phase active",
            () => {
                const state = makeState(cfg(0))
                state.contextAwareness.managementPhaseActive = true
                state.executeCompletedPendingExit = true
                return { state, config: cfg(0), messages: msgs(500_000), isNewTurn: false }
            },
        ],
        [
            "sticky-baseline hold at a turn boundary",
            () => {
                const state = makeState()
                state.contextAwareness.lastTokenCount = 400_000
                state.contextAwareness.postManagementBaseline = {
                    active: true,
                    baselineCount: 300_000,
                    baselineUsagePct: 30,
                    anchorMessageId: "a1",
                    anchorCreatedAt: 9_000,
                    overflowReasoningCarry: 7,
                }
                return {
                    state,
                    config: cfg(),
                    messages: msgs(900_000, { created: 9_000, id: "a1" }),
                    isNewTurn: true,
                }
            },
        ],
    ]

    for (const [name, build] of scenarios) {
        it(`${name}: every changed field is applier-owned`, () => {
            const { state, config, messages, isNewTurn } = build()
            const before = snapshotFields(state)
            updateContextUsage(state, config, noopLogger, messages, new Set<string>(), isNewTurn)
            const changed = changedFields(before, snapshotFields(state))

            assert.ok(changed.length > 0, "scenario changed nothing — it proves nothing")
            const escaped = changed.filter((k) => !APPLIER_OWNED.has(k))
            assert.deepEqual(escaped, [], `fields written outside the applier: ${escaped.join(", ")}`)
        })
    }

    it("POSITIVE CONTROL: the differ reports a field written outside the applier", () => {
        // Proves the assertions above discriminate rather than always returning empty.
        const state = makeState()
        const before = snapshotFields(state)
        updateContextUsage(state, cfg(), noopLogger, msgs(500_000), new Set<string>(), false)
        state.resetCount = 42 // stands in for an accounting path writing an unowned field

        const changed = changedFields(before, snapshotFields(state))
        assert.ok(changed.includes("resetCount"), "differ missed a known out-of-set write")
        assert.deepEqual(
            changed.filter((k) => !APPLIER_OWNED.has(k)),
            ["resetCount"],
        )
    })
})

// ================================================================
// 3. Full resulting-state equality against independent expected values (§14)
// ================================================================

describe("CP-038 §14 — full resulting-state equality", () => {
    it("clean step: all three slices equal independently computed values", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 480_000
        state.accumulationCounter = 1_000
        state.accumulationAnchor = 400_000

        const outcome = reconcile(state, cfg(), msgs(500_000)) as any
        assert.equal(outcome.readingUsable, true)
        const t: ContextUsageTransition = outcome.transition

        // count = (500_000 - 100) + 100 = 500_000; ceiling and usable are both 1M.
        assert.deepEqual(t.resultingContextAwareness, {
            count: {
                count: 500_000,
                usagePct: 50,
                provenance: "measured",
                // R1 — the transition producer now STATES its provenance, so the datum it emits
                // carries it. Superseded duty: this expectation previously pinned the pre-R1 shape,
                // in which the disposition was inferred downstream from `provenance`.
                basis: { kind: "establish" },
                counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
            },
            overflowReasoningCarry: 0,
            activated: true,
            criticalActive: false,
            managementPhaseActive: false,
            advisoryShown: false,
            managementPhaseShown: false,
            criticalShown: false,
            postManagementBaseline: null,
        })
        assert.deepEqual(t.resultingAccumulation, {
            // 1_000 + (500_000 - 480_000) = 21_000
            counter: 21_000,
            anchor: 400_000,
            needsDerive: false,
            anchorNeedsReset: false,
        })
        assert.deepEqual(t.resultingPhaseState, {
            assessmentCheckpointActive: false,
            checkpointEpoch: 0,
            initManagementUsedThisEpoch: false,
            managementEntryTokenCount: 0,
            assessmentStepCounter: 0,
            assessmentCompletePending: false,
            phaseReason: null,
            stepsSinceManagement: 0,
            turnBoundaryExit: false,
            turnBoundaryGeneration: null,
            turnBoundaryVoluntary: false,
            executeCompletedPendingExit: false,
            cooldownPending: false,
            lastExitTier: null,
            cliManagementOccurredLastStep: false,
        })
        assert.deepEqual(t.ordinary, {
            counterId: "provider-usage",
            counterEpoch: TEST_ORDINARY_EPOCH,
            readingIdentity: TEST_ORDINARY_READING,
            acceptedReadingBinding: null,
            epochRelation: "same",
            requestMismatch: false,
            affectedViewDelta: 0,
            effectiveCount: 500_000,
        })
        assert.deepEqual(t.overflow, { fullProjectionRequired: false, growthCharge: 0 })
        assert.deepEqual(t.selectedRevisionChanges, [])
        assert.deepEqual(t.application, { class: "local", durableReasons: [] })
    })

    it("capacity entry: durable, phase-reason set, counter re-anchored at the live count", () => {
        const state = makeState(cfg(90))
        state.contextAwareness.lastTokenCount = 500_000
        state.accumulationCounter = 40_000
        // Anchored already, so this isolates `capacity-entry`. Without it the session-start
        // seed fires first — correct behaviour, and the pre-extraction source order
        // (accumulation block, then capacity entry) is pinned by the applier suite.
        state.accumulationAnchor = 400_000

        const outcome = reconcile(state, cfg(90), msgs(950_000)) as any
        const t: ContextUsageTransition = outcome.transition

        assert.equal(t.resultingContextAwareness.managementPhaseActive, true)
        assert.equal(t.resultingContextAwareness.criticalActive, true) // 95 >= 94
        assert.equal(t.resultingPhaseState.phaseReason, "capacity-threshold")
        assert.equal(t.resultingPhaseState.managementEntryTokenCount, 950_000)
        assert.equal(t.resultingPhaseState.initManagementUsedThisEpoch, false)
        assert.equal(t.resultingAccumulation.counter, 0)
        assert.equal(t.resultingAccumulation.anchor, 950_000)
        assert.deepEqual(t.application, { class: "durable", durableReasons: ["capacity-entry"] })
    })

    it("sticky-baseline HOLD reports derived provenance and the icm-estimate counter", () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 300_000
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 300_000,
            baselineUsagePct: 30,
            anchorMessageId: "a1",
            anchorCreatedAt: 9_000,
            overflowReasoningCarry: 7,
        }

        // Scan message IS the anchor → provably stale → HOLD.
        const outcome = reconcile(
            state,
            cfg(),
            msgs(925_000, { created: 9_000, id: "a1", reasoning: 13 }),
        ) as any
        const t: ContextUsageTransition = outcome.transition

        assert.equal(t.resultingContextAwareness.count.provenance, "derived")
        assert.equal(t.ordinary.counterId, "icm-estimate")
        // HOLD keeps the estimate, never the stale-high 925K raw scan.
        assert.ok((t.resultingContextAwareness.count.count as number) < 925_000)
        // carry = baseline's own carry (7) + the anchor's reasoning looked up BY ID (13)
        assert.equal(t.resultingContextAwareness.overflowReasoningCarry, 20)
    })

    it("no usable reading: nothing is applied, and overflow must full-project", () => {
        const state = makeState()
        const before = snapshotFields(state)

        const outcome = computeReconciliation({
            state,
            config: cfg(),
            policy: policyOf(state),
            messages: userOnlyMsgs(),
            compressionOmittedMessageIds: new Set<string>(),
            isNewTurn: false,
            ordinaryCurrency: TEST_ORDINARY_CURRENCY,
        })

        assert.equal(outcome.readingUsable, false)
        assert.deepEqual((outcome as any).overflow, {
            fullProjectionRequired: true,
            growthCharge: 0,
        })

        updateContextUsage(state, cfg(), noopLogger, userOnlyMsgs(), new Set<string>(), false)
        const changed = changedFields(before, snapshotFields(state))
        assert.deepEqual(
            changed,
            ["overflowBoundEffects"],
            "PA-3 conservative-unknown must write no accounting or phase state",
        )
        assert.equal(state.overflowBoundEffects.fullProjectionRequired, true)
    })
})

describe("CP-ctx-053 Phase A — accepted-reading currency boundary", () => {
    const modelA = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
    const modelB = {
        providerId: "anthropic",
        modelId: "alias-b",
        apiModelId: "claude-sonnet-5",
    }

    function identifiedReading(identity: typeof modelA, total: number, id: string, reasoning = 0): any[] {
        return [
            {
                info: {
                    id,
                    role: "assistant",
                    providerID: identity.providerId,
                    modelID: identity.modelId,
                    time: { created: 100 },
                    tokens: {
                        input: total - 100,
                        output: 100,
                        reasoning,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [],
            },
        ]
    }

    it("preserves the A estimate and freezes ordinary decisions during request-B/reading-A", () => {
        const state = makeState(cfg(90))
        establishTestOrdinaryEpoch(state, modelA)
        state.modelLimitsFor = modelB
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 400_000
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 400_000,
            baselineUsagePct: 40,
            anchorMessageId: "a-old",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 9,
        }
        state.accumulationCounter = 149_999
        state.accumulationAnchor = 200_000
        state.stepsSinceManagement = 5
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = 3
        state.turnBoundaryVoluntary = true
        state.managementActivityGeneration = 3
        state.executeCompletedPendingExit = true
        state.cliManagementOccurredLastStep = true

        const epochA = buildOrdinaryCounterEpoch(modelA)!
        const outcome = computeReconciliation({
            state,
            config: cfg(90),
            policy: policyOf(state),
            messages: identifiedReading(modelA, 950_000, "a-old"),
            compressionOmittedMessageIds: new Set<string>(),
            isNewTurn: false,
            ordinaryCurrency: {
                identity: modelA,
                epoch: epochA,
                relation: "same",
                requestMismatch: true,
                preserveLegacyBaseline: false,
                binding: null,
            },
        }) as any

        assert.equal(outcome.transition.ordinary.requestMismatch, true)
        assert.equal(outcome.transition.resultingContextAwareness.count.provenance, "derived")
        assert.equal(outcome.transition.resultingContextAwareness.postManagementBaseline?.active, true)
        assert.deepEqual(outcome.transition.resultingAccumulation, {
            counter: 149_999,
            anchor: 200_000,
            needsDerive: false,
            anchorNeedsReset: false,
        })
        assert.equal(outcome.transition.resultingPhaseState.stepsSinceManagement, 5)
        assert.equal(outcome.transition.resultingPhaseState.turnBoundaryExit, true)
        assert.equal(outcome.transition.resultingPhaseState.turnBoundaryGeneration, 3)
        assert.equal(outcome.transition.resultingPhaseState.turnBoundaryVoluntary, true)
        assert.equal(outcome.transition.resultingPhaseState.executeCompletedPendingExit, true)
        assert.equal(outcome.transition.resultingPhaseState.cliManagementOccurredLastStep, true)
        assert.equal(outcome.transition.resultingPhaseState.cooldownPending, false)
        assert.equal(outcome.transition.resultingPhaseState.lastExitTier, null)
    })

    it("takes the first genuine B reading raw before HOLD and re-arms without a same-step checkpoint", () => {
        const state = makeState()
        establishTestOrdinaryEpoch(state, modelA)
        state.modelLimitsFor = modelB
        state.contextAwareness.lastTokenCount = 400_000
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 700_000,
            baselineUsagePct: 70,
            anchorMessageId: "a-old",
            anchorCreatedAt: 50,
            overflowReasoningCarry: 99,
        }
        state.accumulationCounter = 200_000
        state.accumulationAnchor = 100_000

        const epochB = buildOrdinaryCounterEpoch(modelB)!
        const outcome = computeReconciliation({
            state,
            config: cfg(),
            policy: policyOf(state),
            messages: identifiedReading(modelB, 80_000, "b-first", 17),
            compressionOmittedMessageIds: new Set<string>(),
            isNewTurn: false,
            ordinaryCurrency: {
                identity: modelB,
                epoch: epochB,
                relation: "transition",
                requestMismatch: false,
                preserveLegacyBaseline: false,
                binding: null,
            },
        }) as any

        assert.deepEqual(outcome.transition.resultingContextAwareness.count, {
            count: 80_000,
            usagePct: 8,
            provenance: "measured",
            // R1 — as above: the emitted datum states its disposition.
            basis: { kind: "establish" },
            counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
        })
        assert.equal(outcome.transition.resultingContextAwareness.postManagementBaseline, null)
        assert.equal(outcome.transition.resultingContextAwareness.overflowReasoningCarry, 17)
        assert.deepEqual(outcome.transition.resultingAccumulation, {
            counter: 0,
            anchor: 80_000,
            needsDerive: false,
            anchorNeedsReset: false,
        })
        assert.equal(outcome.transition.resultingPhaseState.assessmentCheckpointActive, false)

        applyContextUsageTransition(state, outcome.transition)
        assert.equal(state.ordinaryCounterEpoch, epochB)
        assert.deepEqual(state.ordinaryReadingIdentity, modelB)
        assert.equal(requestMatchesOrdinaryReading(state.modelLimitsFor, state.ordinaryReadingIdentity), true)
    })

    it("keeps mismatch active after an aborted B request and ends it on a proved return to A", () => {
        const state = makeState()
        establishTestOrdinaryEpoch(state, modelA)
        state.modelLimitsFor = modelB
        const before = snapshotFields(state)

        updateContextUsage(state, cfg(), noopLogger, userOnlyMsgs(), new Set<string>(), false)

        assert.equal(requestMatchesOrdinaryReading(state.modelLimitsFor, state.ordinaryReadingIdentity), false)
        assert.deepEqual(changedFields(before, snapshotFields(state)), ["overflowBoundEffects"])
        state.modelLimitsFor = { ...modelA, modelId: "different-alias-same-api" }
        assert.equal(requestMatchesOrdinaryReading(state.modelLimitsFor, state.ordinaryReadingIdentity), true)
    })

    it("rekeys an equivalent unresolved-to-exact refinement without disturbing held numeric state", async () => {
        const unresolvedA = { providerId: "anthropic", modelId: "alias-a", apiModelId: null }
        const exactA = { ...unresolvedA, apiModelId: "claude-opus-5" }
        const state = makeState()
        establishTestOrdinaryEpoch(state, unresolvedA)
        state.sessionId = "ses_refinement"
        state.acceptedReadingBinding = { sessionId: state.sessionId,
            reading: { messageId: "a1", timeCreated: 1 }, identity: unresolvedA }
        await observeTestReadingRequest(state, "a1", exactA)
        state.modelLimitsFor = exactA
        state.stats.totalManageTokens = 77
        state.contextAwareness.lastTokenCount = 1_000
        state.contextAwareness.lastTokenCountProvenance = "derived"
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 1_000,
            baselineUsagePct: 0,
            anchorMessageId: "a1",
            anchorCreatedAt: 1,
            overflowReasoningCarry: 9,
        }
        state.accumulationCounter = 12
        state.accumulationAnchor = 988
        const warnings: Array<{ message: string; details: any }> = []
        const debugs: Array<{ message: string; details: any }> = []
        const logger: any = {
            info() {},
            error() {},
            warn(message: string, details: any) {
                warnings.push({ message, details })
            },
            debug(message: string, details: any) {
                debugs.push({ message, details })
            },
        }
        const messages: any[] = [
            {
                info: {
                    id: "a1",
                    role: "assistant",
                    providerID: "anthropic",
                    modelID: "alias-a",
                    time: { created: 1 },
                    tokens: {
                        input: 1_900,
                        output: 100,
                        reasoning: 9,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [],
            },
        ]

        updateContextUsage(state, cfg(), logger, messages, new Set<string>(), false)

        const exactEpoch = buildOrdinaryCounterEpoch(exactA)
        assert.equal(state.ordinaryCounterEpoch, exactEpoch)
        assert.equal(state.stats.counterEpoch, exactEpoch)
        assert.equal(state.stats.totalManageTokens, 77)
        assert.equal(state.contextAwareness.lastTokenCount, 1_000)
        assert.equal(state.contextAwareness.postManagementBaseline?.anchorMessageId, "a1")
        assert.equal(state.accumulationCounter, 12)
        assert.equal(state.accumulationAnchor, 988)
        assert.equal(warnings.length, 0, "validated exact Opus no longer emits a provisional warning")
        const usage = debugs.find((entry) => entry.message === "Context usage updated")
        assert.equal(usage?.details.ordinaryEpochRelation, "refinement")
        assert.equal(usage?.details.ordinaryProviderId, "anthropic")
        assert.equal(usage?.details.ordinaryApiModelId, "claude-opus-5")
    })

    it("logs non-Anthropic establishment as structured debug data without a Claude warning", async () => {
        const identity = { providerId: "openai", modelId: "gpt-alias", apiModelId: "gpt-5.6" }
        const state = makeState()
        await observeTestReadingRequest(state, "g1", identity)
        state.ordinaryCounterEpoch = null
        state.ordinaryReadingIdentity = null
        state.stats.counterEpoch = undefined
        state.modelLimitsFor = identity
        const warnings: string[] = []
        const debugs: Array<{ message: string; details: any }> = []
        const logger: any = {
            info() {},
            error() {},
            warn(message: string) {
                warnings.push(message)
            },
            debug(message: string, details: any) {
                debugs.push({ message, details })
            },
        }
        const messages: any[] = [
            {
                info: {
                    id: "g1",
                    role: "assistant",
                    providerID: "openai",
                    modelID: "gpt-alias",
                    time: { created: 1 },
                    tokens: {
                        input: 900,
                        output: 100,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [],
            },
        ]

        updateContextUsage(state, cfg(), logger, messages, new Set<string>(), false)

        assert.deepEqual(warnings, [])
        const usage = debugs.find((entry) => entry.message === "Context usage updated")
        assert.equal(usage?.details.ordinaryEpochRelation, "unestablished")
        assert.equal(usage?.details.ordinaryProviderId, "openai")
        assert.equal(usage?.details.ordinaryApiModelId, "gpt-5.6")
    })
})

// ================================================================
// 4. Exact lastExitTier across every exit tier (§14)
// ================================================================

describe("CP-038 §14 — exact lastExitTier per exit tier", () => {
    function activePhase(config: any): any {
        const state = makeState(config)
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 500_000
        return state
    }

    it("Tier 0 — execute-management completion", () => {
        const state = activePhase(cfg(0))
        state.executeCompletedPendingExit = true
        const t = (reconcile(state, cfg(0)) as any).transition as ContextUsageTransition
        assert.equal(t.resultingPhaseState.lastExitTier, 0)
        assert.equal(t.resultingPhaseState.cooldownPending, true)
        assert.equal(t.resultingPhaseState.executeCompletedPendingExit, false)
    })

    it("Tier 1 — over-management floor", () => {
        const config = cfg(0, true)
        const state = activePhase(config)
        // floor = 900_000 * 0.5 = 450_000 → 45% ; reading 100_000 → 10% < 45%
        state.managementEntryTokenCount = 900_000
        const t = (reconcile(state, config, msgs(100_000)) as any).transition as ContextUsageTransition
        assert.equal(t.resultingPhaseState.lastExitTier, 1)
        assert.equal(t.resultingPhaseState.cooldownPending, true)
    })

    it("Tier 2 — turn-end closure, with the admitted grade retained", () => {
        const state = activePhase(cfg(0))
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = 3
        state.managementActivityGeneration = 3
        state.turnBoundaryVoluntary = true
        const t = (reconcile(state, cfg(0)) as any).transition as ContextUsageTransition
        assert.equal(t.resultingPhaseState.lastExitTier, 2)
        assert.equal(t.resultingPhaseState.turnBoundaryExit, false)
        assert.equal(t.resultingPhaseState.turnBoundaryGeneration, null)
        assert.equal(t.resultingPhaseState.turnBoundaryVoluntary, true, "grade V carried to inject")
    })

    it("Tier 3 — within-turn sunset", () => {
        const state = activePhase(cfg(0))
        state.stepsSinceManagement = 5 // +1 == sunsetSteps 6
        state.lastStepHadManagementTool = false
        const t = (reconcile(state, cfg(0)) as any).transition as ContextUsageTransition
        assert.equal(t.resultingPhaseState.lastExitTier, 3)
        assert.equal(t.resultingPhaseState.stepsSinceManagement, 6)
    })

    it("PATH A — above threshold pins the counter at 0 and does not exit", () => {
        const state = activePhase(cfg(90))
        const t = (reconcile(state, cfg(90), msgs(950_000)) as any)
            .transition as ContextUsageTransition
        assert.equal(t.resultingPhaseState.lastExitTier, null)
        assert.equal(t.resultingPhaseState.cooldownPending, false)
        assert.equal(t.resultingPhaseState.stepsSinceManagement, 0)
    })
})

// ================================================================
// 5. The applier is mechanical — it writes the slices verbatim
// ================================================================

describe("CP-038 PA-2 — applyContextUsageTransition writes verbatim", () => {
    it("lands every slice and fires durable reasons in authored order", () => {
        const state = makeState()
        const transition: ContextUsageTransition = {
            providerReading: null,
            readingUsable: true,
            selectedRevisionChanges: [],
            ordinary: {
                counterId: "provider-usage",
                counterEpoch: TEST_ORDINARY_EPOCH,
                readingIdentity: TEST_ORDINARY_READING,
                acceptedReadingBinding: null,
                epochRelation: "same",
                requestMismatch: false,
                affectedViewDelta: 0,
                effectiveCount: 7,
            },
            overflow: { fullProjectionRequired: false, growthCharge: 0 },
            resultingContextAwareness: {
                // Models `sync.ts`'s transition datum, which under R1 always establishes — the HOLD
                // arm included, since it re-derives from an anchor rather than carrying.
                count: {
                    count: 123,
                    usagePct: 45,
                    provenance: "derived",
                    basis: { kind: "establish" as const },
                },
                overflowReasoningCarry: 9,
                activated: true,
                criticalActive: true,
                managementPhaseActive: true,
                advisoryShown: true,
                managementPhaseShown: true,
                criticalShown: true,
                postManagementBaseline: null,
            },
            resultingAccumulation: {
                counter: 11,
                anchor: 22,
                needsDerive: true,
                anchorNeedsReset: true,
            },
            resultingPhaseState: {
                assessmentCheckpointActive: true,
                checkpointEpoch: 4,
                initManagementUsedThisEpoch: true,
                managementEntryTokenCount: 55,
                assessmentStepCounter: 2,
                assessmentCompletePending: true,
                phaseReason: "capacity-threshold",
                stepsSinceManagement: 3,
                turnBoundaryExit: true,
                turnBoundaryGeneration: 8,
                turnBoundaryVoluntary: true,
                executeCompletedPendingExit: true,
                cooldownPending: true,
                lastExitTier: 2,
                cliManagementOccurredLastStep: true,
            },
            application: { class: "durable", durableReasons: ["first-reason", "last-reason"] },
        }

        applyContextUsageTransition(state, transition)

        assert.equal(state.contextAwareness.lastTokenCount, 123)
        assert.equal(state.contextAwareness.lastUsagePct, 45)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 9)
        assert.equal(state.contextAwareness.criticalActive, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.accumulationCounter, 11)
        assert.equal(state.accumulationAnchor, 22)
        assert.equal(state.accumulationNeedsDerive, true)
        assert.equal(state.accumulationAnchorNeedsReset, true)
        assert.equal(state.checkpointEpoch, 4)
        assert.equal(state.managementEntryTokenCount, 55)
        assert.equal(state.phaseReason, "capacity-threshold")
        assert.equal(state.turnBoundaryGeneration, 8)
        assert.equal(state.lastExitTier, 2)
        assert.equal(state.cliManagementOccurredLastStep, true)
        assert.equal(state.persistPending, true)
        assert.equal(
            state.persistPendingReason,
            "last-reason",
            "durable reasons fire in order; the last wins, matching the pre-extraction emission order",
        )
    })

    it("does NOT own the two fields PA-2 wrongly enumerated (68b396e correction)", () => {
        const state = makeState()
        state.capacityManagementOccurred = true
        state.postManagementBaselineNeedsValidation = true

        updateContextUsage(state, cfg(), noopLogger, msgs(500_000), new Set<string>(), false)

        assert.equal(
            state.capacityManagementOccurred,
            true,
            "accounting must not clobber the apply-time evidence gating reset eligibility",
        )
        assert.equal(
            state.postManagementBaselineNeedsValidation,
            true,
            "accounting must not consume the flag post-management-baseline.ts owns",
        )
    })
})

// ================================================================
// 6. Overflow bound-effects seam (§9.3/§9.4)
// ================================================================

describe("CP-038 §9.4 — bound growth charge reaches the projection base", () => {
    const overflowCfg = (): any => {
        const c = cfg()
        c.contextAwareness.overflowProtection = {
            enabled: true,
            safetyMargin: 10_000,
            operationalRoom: 20_000,
        }
        c.compactionAuto = false
        return c
    }

    function projectionState(): any {
        const state = makeState(overflowCfg())
        state.modelInputLimit = 1_000_000
        state.contextAwareness.lastTokenCount = 500_000
        return state
    }

    /** The overflow path dereferences `msg.info.time.created` via the explicit view predicate,
     *  so these fixtures carry a timestamp the accounting-only fixtures can omit. */
    const overflowMsgs = (): any[] => msgs(500_000, { created: 1_000 })

    // --- §9.3: the reading identity, not a re-derivation ------------------
    //
    // The defect this closes: overflow does NOT scan the array reconciliation scanned.
    // `applyManagement` rebuilds `messages` in place between them, so a backward re-scan
    // here can select a different message than the one `lastTokenCount` was measured from.
    //
    // The fixture makes the two disagree BY CONSTRUCTION. Two tokenized assistants: a
    // re-derivation picks the newest (a2); the bound reading names the older (a1). Because
    // `estimatePostReadingGrowthForOverflow` counts every part of messages AFTER the anchor
    // but only tool parts OF the anchor, the three regimes produce three strictly
    // increasing growths — which is what makes each assertion discriminating rather than
    // merely non-crashing.
    const tokenized = (id: string, created: number, input: number, parts: any[]): any => ({
        info: {
            id,
            role: "assistant",
            time: { created },
            tokens: { input, output: 100, cache: { read: 0, write: 0 }, reasoning: 0 },
        },
        parts,
    })
    const toolPart = (callID: string): any => ({
        type: "tool",
        id: `p_${callID}`,
        tool: "read",
        callID,
        state: { status: "completed", output: "TOOL-OUTPUT ".repeat(200) },
    })
    /** a1 carries a TEXT part that only a full projection counts (it is skipped on the
     *  anchor message itself), so full-projection is strictly greater than anchored-at-a1. */
    const twoReadings = (): any[] => [
        tokenized("a1", 1_000, 400_000, [
            { type: "text", id: "t1", text: "PADDING ".repeat(200) },
            toolPart("call-a1"),
        ]),
        tokenized("a2", 2_000, 500_000, [toolPart("call-a2")]),
    ]
    const growthOf = (state: any): number =>
        projectOverflow(state, overflowCfg(), twoReadings(), new Set<string>())!.components
            .postReadingGrowth

    const readingOf = (messageId: string): any => ({
        messageId,
        stepFinishPartId: `sf_${messageId}`,
        timeCreated: 0,
    })

    it("honours the BOUND reading over a fresh backward scan", () => {
        const rederived = projectionState()
        delete rederived.overflowBoundEffects

        const bound = projectionState()
        bound.overflowBoundEffects = {
            fullProjectionRequired: false,
            growthCharge: 0,
            reading: readingOf("a1"),
        }

        assert.ok(
            growthOf(bound) > growthOf(rederived),
            `bound-to-a1 growth (${growthOf(bound)}) must exceed re-derived-to-a2 growth ` +
                `(${growthOf(rederived)}); equality would mean the identity was ignored`,
        )
    })

    it("full-projects when reconciliation had no usable reading", () => {
        const full = projectionState()
        full.overflowBoundEffects = {
            fullProjectionRequired: true,
            growthCharge: 0,
            reading: null,
        }
        const anchored = projectionState()
        anchored.overflowBoundEffects = {
            fullProjectionRequired: false,
            growthCharge: 0,
            reading: readingOf("a1"),
        }
        assert.ok(
            growthOf(full) > growthOf(anchored),
            "a full projection counts a1's text part, which anchoring AT a1 skips",
        )
    })

    it("full-projects when the bound reading's message is gone from the array", () => {
        // The conservative direction: a reading whose message management has since removed
        // cannot bound growth, so nothing may be treated as already-counted.
        const missing = projectionState()
        missing.overflowBoundEffects = {
            fullProjectionRequired: false,
            growthCharge: 0,
            reading: readingOf("a-removed-by-management"),
        }
        const full = projectionState()
        full.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0, reading: null }
        assert.equal(growthOf(missing), growthOf(full))
    })

    it("callers outside the transform path keep the pre-§9.3 derivation", () => {
        // A standalone `projectOverflow` never ran reconciliation, so there is no identity
        // to honour and the backward scan remains correct. Guards the regression direction.
        const absent = projectionState()
        delete absent.overflowBoundEffects
        const explicitlyUnbound = projectionState()
        explicitlyUnbound.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 0 }
        assert.equal(growthOf(absent), growthOf(explicitlyUnbound))
    })

    it("a nonzero charge raises the base by exactly that amount", () => {
        const zero = projectionState()
        zero.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 0 }
        const charged = projectionState()
        charged.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 25_000 }

        const p0 = projectOverflow(zero, overflowCfg(), overflowMsgs(), new Set<string>())
        const p1 = projectOverflow(charged, overflowCfg(), overflowMsgs(), new Set<string>())

        assert.ok(p0 && p1)
        assert.equal(p1!.components.baseTokens - p0!.components.baseTokens, 25_000)
        assert.equal(p1!.projected - p0!.projected, 25_000)
    })

    it("the charge does NOT become an eighth summed component", () => {
        // `projected` is pinned to the exact seven-term sum; §9.4 says the charge is added
        // "before the first projection", i.e. to the base.
        const state = projectionState()
        state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 25_000 }
        const p = projectOverflow(state, overflowCfg(), overflowMsgs(), new Set<string>())!
        assert.equal(
            p.projected,
            p.components.baseTokens +
                p.components.reasoningCarry +
                p.components.postReadingGrowth +
                p.components.imageMediaTokens +
                p.components.providerToolOverhead +
                p.components.futureIcmInjection +
                p.components.messageIdTags,
        )
    })

    it("a negative charge can never lower the base (§9.4 prefers overestimation)", () => {
        const state = projectionState()
        state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: -50_000 }
        const p = projectOverflow(state, overflowCfg(), overflowMsgs(), new Set<string>())!
        assert.equal(p.components.baseTokens, 500_000)
    })

    it("an absent seam transient is tolerated as no charge", () => {
        const state = projectionState()
        delete state.overflowBoundEffects
        const p = projectOverflow(state, overflowCfg(), overflowMsgs(), new Set<string>())!
        assert.equal(p.components.baseTokens, 500_000)
    })

    it("updateContextUsage carries the transition's bound effects onto state each step", () => {
        const state = projectionState()
        // Every field is seeded STALE — including §9.3's reading identity — so the assertion
        // below proves each one is REPLACED from the transition rather than merely being
        // present. A fixture that left `reading` absent would let a writer that never sets
        // it pass.
        state.overflowBoundEffects = {
            fullProjectionRequired: true,
            growthCharge: 999,
            reading: { messageId: "stale", stepFinishPartId: "stale", timeCreated: 1 },
            counter: { providerId: "stale", modelId: "stale", anthropicTokenFactor: 9 },
            // CP-ctx-058 L5a — the projection transaction is seeded STALE for exactly the reason
            // every field beside it is: a writer that never sets it would otherwise pass on an
            // absent value. Every member is deliberately wrong, including a profile, so a partial
            // reset is visible as a partial reset.
            transaction: {
                profile: { profileId: "stale", algorithmRevision: "stale", assetId: "stale" },
                identity: { providerId: "stale", modelId: "stale", anthropicTokenFactor: 9 },
                origin: "overflow-projection",
                outgoing: {
                    providerId: "stale",
                    modelId: "stale",
                    apiModelId: "stale",
                    inputLimit: 1,
                    contextLimit: 1,
                },
                reading: { messageId: "stale", stepFinishPartId: "stale", timeCreated: 1 },
                countedScope: "stale-scope",
                base: 999,
                degradation: null,
            },
        }

        updateContextUsage(state, overflowCfg(), noopLogger, msgs(600_000), new Set<string>(), false)

        // The transaction is asserted SEPARATELY below rather than inlined here, so this case does
        // not have to hardcode the outgoing-limits shape to keep testing what it exists to test.
        const { transaction, ...boundRest } = state.overflowBoundEffects
        assert.deepEqual(
            boundRest,
            {
                fullProjectionRequired: false,
                growthCharge: 0,
                // The identity of the assistant the reading was actually taken from. These
                // fixtures carry no step-finish part and no `time`, so the identity's other
                // two fields are the documented absent-values, not placeholders.
                reading: { messageId: "a1", stepFinishPartId: "", timeCreated: 0 },
                // C-4's counter identity, replaced from THIS step like every field beside it.
                // All three values are `undefined` because this fixture is assistant-only —
                // no user message means no provider/model to read — and `overflowCfg()` sets
                // no `anthropicTokenFactor`. Asserted as present-and-undefined rather than
                // omitted, because that is exactly what the resolver produces and the whole
                // point of this assertion is that no field escapes the self-reset.
                counter: { providerId: undefined, modelId: undefined, anthropicTokenFactor: undefined },
            },
            "the transient must self-reset from the transition, never accumulate",
        )

        // CP-ctx-058 L5a §5.3 step 2 — the transaction obeys the SAME self-reset rule, and every
        // assertion below names a seeded stale value it had to displace.
        assert.ok(transaction, "a transaction must be bound, not left absent")
        // `null`, and it is a POSITIVE result rather than a missing one: this fixture's epoch is
        // legacy arithmetic on a FRESH selection, which §5.3's fallback selection answers with the
        // declared incumbent overflow fallback. A profile here would mean the held-legacy row
        // (§5.2 row 4) had fired without a HOLD — the one confusion `origin` exists to prevent.
        assert.equal(transaction.currency.profile, null, "displaces the seeded stale profile")
        // CP-ctx-058 L5a fixes 2 B5(b) — SUPERSEDED DUTY: `ordinary-epoch` → `provider-measured`.
        // This step admits a fresh provider reading with no post-management baseline holding over
        // it, so §5.2 row 1 applies. The seeded-stale displacement this line exists to prove is
        // unchanged — the seed is `overflow-projection`, and both candidate values differ from it.
        assert.equal(transaction.origin, "provider-measured", "displaces the seeded overflow origin")
        assert.equal(transaction.base, 600_000, "displaces the seeded 999 base")
        assert.notEqual(transaction.countedScope, "stale-scope")
        assert.deepEqual(transaction.reading, { messageId: "a1", stepFinishPartId: "", timeCreated: 0 })
        assert.equal(transaction.identity.providerId, undefined, "displaces the seeded identity")
        assert.equal(transaction.outgoing.providerId, null, "displaces the seeded outgoing identity")
        assert.equal(transaction.degradation, null, "a clean step records no degradation")
    })
})

// ================================================================
// C-4 — ONE counter identity per transform
//
// THE DEFECT THIS PINS. `resolveOverflowCounter` reads provider/model off the LAST REAL
// USER MESSAGE. It used to run twice per transform against two different arrays:
// `updateContextUsage` scanned raw, `applyManagement` then rebuilt the array in place, and
// `applyOverflowProtection` scanned the result. Under a valid `protectedUserMessages:false`
// compress does not exclude user messages, so the newest model-bearing one can be omitted in
// between — and the growth charge denominated in the first currency was added to a projection
// base denominated in the second. Determinism from (model, factor) never closed it: the
// deterministic function's INPUT was changing.
// ================================================================

describe("CP-038 §9.1 C-4 — the step binds its counter identity", () => {
    /** A REAL user message: a partless one holds no non-ignored part, and `getLastUserMessage`
     *  would skip it - so the part is what makes the fixture reachable.
     *
     *  `sessionID` and `agent` added by CP-040 DR-1, and they are what makes the MODEL above
     *  reach the counter: the selector now asks `isIcmTurnBoundaryMessage`, which requires
     *  sessionID, agent and model together. Without all three this fixture is never selected,
     *  both resolutions fall back to the unfactored `claude2` branch, and the "two model
     *  FAMILIES provably differ" precondition below collapses into a collision - the exact
     *  failure that precondition exists to rule out. */
    const userMsg = (id: string, providerID: string, modelID: string, created: number): any => ({
        info: {
            id,
            sessionID: "ses_pat",
            role: "user",
            agent: "build",
            time: { created },
            model: { providerID, modelID },
        },
        parts: [{ id: `prt_${id}`, type: "text", text: `body of ${id}` }],
    })

    /** Two model FAMILIES, newest GPT: o200k while u2 is present, claude2x once it is gone.
     *  Different families is what makes the two resolutions provably differ instead of
     *  colliding on one tokenizer — the same precondition discipline the §9.4 currency
     *  fixture needed after its first version passed on a collision. */
    const raw = (): any[] => [
        userMsg("u1", "anthropic", "opus-5-thinking", 500),
        userMsg("u2", "openai", "gpt-5.6", 700),
        ...msgs(500_000, { created: 900 }),
    ]
    /** What `applyManagement` leaves behind when compress omits the newest user message. */
    const managed = (all: any[]): any[] => all.filter((m) => m.info.id !== "u2")

    it("uses the BOUND identity after management removes the message it was read from", () => {
        const state = makeState()
        const all = raw()
        updateContextUsage(state, cfg(), noopLogger, all, new Set<string>(), false)

        const bound = state.overflowBoundEffects.counter
        assert.ok(bound, "the step binds an identity")
        assert.equal(bound.modelId, "gpt-5.6", "read from the newest real user message")
        const boundKind = resolveOverflowTokenCounter(bound).kind

        // POSITIVE CONTROL. Without this the assertion below passes even if both currencies
        // are the same, which is precisely how the original defect stayed invisible.
        assert.notEqual(
            resolveOverflowCounter(cfg(), managed(all)).kind,
            boundKind,
            "fixture precondition: a fresh re-scan after management WOULD change currency",
        )

        // The contract: the consumer resolves the step's currency, not the array's.
        assert.equal(
            resolveStepOverflowCounter(state, cfg(), managed(all)).kind,
            boundKind,
            "the charge and the base it adjusts stay in one currency across the transform",
        )
    })

    it("falls back to a fresh scan when no identity was bound", () => {
        // The fallback is a real path, not defensive padding, and it must genuinely scan —
        // a fallback that returned some fixed default would be a second silent currency.
        const state = makeState()
        const all = raw()
        state.overflowBoundEffects.counter = null

        assert.equal(
            resolveStepOverflowCounter(state, cfg(), managed(all)).kind,
            resolveOverflowCounter(cfg(), managed(all)).kind,
            "unbound falls through to the pre-C-4 behaviour on the array it is given",
        )
    })

    it("binds an identity on the OVERFLOW-ONLY path, where updateContextUsage returns early", () => {
        // `contextAwareness.enabled=false` with overflow enabled is a SUPPORTED configuration,
        // and it is precisely the branch the entry-clear left identity-less: updateContextUsage
        // clears, then returns on its `enabled` guard, so the step reached applyManagement with
        // no identity. F-17's charge then scanned the RAW array while the final projection
        // scanned the MANAGED one — the same cross-currency defect C-4 forbids, on the branch
        // the enabled-path fixture structurally could not see.
        const state = makeState()
        state.modelContextLimit = 1_000_000
        state.modelInputLimit = 1_000_000
        const disabled = cfg()
        disabled.contextAwareness.enabled = false
        disabled.contextAwareness.overflowProtection = {
            enabled: true,
            safetyMargin: 10_000,
            operationalRoom: 20_000,
        }
        const all = raw()

        // The transform's real order: the entry-clear runs, then the guard returns.
        updateContextUsage(state, disabled, noopLogger, all, new Set<string>(), false)
        assert.equal(state.overflowBoundEffects.counter, null, "cleared, then returned on the guard")

        preflightOverflowAccounting(state, disabled, noopLogger, all)

        const bound = state.overflowBoundEffects.counter
        assert.ok(bound, "the overflow-only path binds its own identity")
        const boundKind = resolveOverflowTokenCounter(bound).kind

        // POSITIVE CONTROL, as on the enabled branch: without it this passes even when both
        // currencies coincide.
        assert.notEqual(
            resolveOverflowCounter(disabled, managed(all)).kind,
            boundKind,
            "fixture precondition: a fresh managed-view scan WOULD differ",
        )
        assert.equal(
            resolveStepOverflowCounter(state, disabled, managed(all)).kind,
            boundKind,
            "no supported config leaves a step identity-less while charges are computed",
        )
    })

    it("clears a stale identity before ANY guard can return", () => {
        // Cleared at entry rather than per early-return path: this exercises the FIRST guard,
        // so a clear placed after any of the three would leave last step's identity standing
        // — the value that would silently misdenominate a projection on a step whose
        // accounting never ran.
        const state = makeState()
        state.overflowBoundEffects.counter = { providerId: "stale", modelId: "stale" }
        const disabled = cfg()
        disabled.contextAwareness.enabled = false

        updateContextUsage(state, disabled, noopLogger, raw(), new Set<string>(), false)

        assert.equal(state.overflowBoundEffects.counter, null, "no identity outlives its step")
    })
})
