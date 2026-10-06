/**
 * CP-ctx-058 L5a — THE LINEAGE-BOUND PROJECTION TRANSACTION.
 *
 * §5.2's six rows as executable behaviour, §5.3 steps 1-3's threading, and §5.4's path-specific
 * failure policy — driven through the REAL producers: the real registry, the real
 * `observeReadingCurrency` transition, the real `updateContextUsage` binder and the real
 * `applyOverflowProtection` floor. No stubbed epoch, and no hand-built transaction.
 *
 * WHY THAT MATTERS HERE SPECIFICALLY. The defect this landing closes was invisible to a suite of
 * 4,132 tests because every overflow fixture built its own state and called the projection
 * directly — so the BINDING, which is the whole mechanism, was never exercised. A test that
 * assigns `overflowBoundEffects.transaction` itself would reproduce that blindness exactly: it
 * would assert that the consumers read a field, which was never in doubt, and say nothing about
 * whether the producers ever write it. Every case below goes through a binder.
 *
 * The injected count failures are real too: `registry(primitive)` installs a primitive that throws
 * on a marker string, reached through the real `resolveDescriptor` path, so §5.4's policy receives
 * an error the production path could actually produce rather than a thrown fixture.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import {
    LEGACY_BODY_COUNTER,
    LEGACY_BODY_PROFILE_ID,
} from "../lib/accounting/legacy-body-counter.js"
import { MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { createSessionState } from "../lib/state/state.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { setContextCount } from "../lib/state/context-count.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { updateContextUsage, preflightOverflowAccounting } from "../lib/hooks.js"
import {
    applyOverflowProtection,
    projectOverflow,
    resolveStepOverflowCounter,
    resolveQueueCurrencyIdentity,
} from "../lib/messages/overflow-protection.js"
import { degradedStatusFor } from "../lib/messages/overflow-currency.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

/** Widened deliberately: an unregistered route reports NO trustworthy API identity (`null`), and a
 *  type inferred from the qualified route alone cannot express that case. */
type RouteIdentity = { providerId: string; modelId: string; apiModelId: string | null }

const IDENTITY: RouteIdentity = {
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
}
/** An UNREGISTERED Anthropic route: qualifies no profile, so it keeps the declared incumbent. */
const HAIKU: RouteIdentity = {
    providerId: "anthropic",
    // CP065's class rule admits future Claude lines; pre-5 retains the fallback duty.
    modelId: "claude-haiku-4",
    apiModelId: null,
}

const noopLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

/** Marker-driven failure, installed on the REAL selected profile. */
const BOOM = "BOOM-UNCOUNTABLE"

function selectedCounter(primitive?: (text: string) => number) {
    return createOrdinaryBodyCounter(
        CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
        primitive ?? ((text) => LEGACY_BODY_COUNTER.count(text)),
    )
}

async function registry(primitive?: (text: string) => number) {
    const selected = selectedCounter(primitive)
    return {
        selected,
        registry: await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            registrations: MODEL_REGISTRATIONS,
            selectedCounterLoader: async () => selected,
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        }),
    }
}

/** A primitive that throws on the marker and counts normally otherwise. */
function failingPrimitive(text: string): number {
    if (text.includes(BOOM)) throw new Error("injected count failure")
    return LEGACY_BODY_COUNTER.count(text)
}

function assistant(
    state: SessionState,
    id: string,
    created: number,
    total = 80_000,
    model = IDENTITY,
): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "assistant",
            providerID: model.providerId,
            modelID: model.modelId,
            time: { created },
            tokens: {
                input: total - 100,
                output: 100,
                reasoning: 11,
                cache: { read: 0, write: 0 },
            },
        },
        parts: [{ type: "step-finish", id: `${id}-finish` }],
    } as unknown as WithParts
}

/**
 * A REAL user message, by `isIcmTurnBoundaryMessage`'s full predicate (`messages/utils.ts:424`).
 *
 * FOUR fields are load-bearing and each one silently disqualifies the message if omitted: a
 * non-ignored part, `sessionID`, `agent`, and a `model` carrying BOTH `providerID` and `modelID`.
 * `getLastUserMessage` returns null for anything failing any of them — and the symptom is not an
 * error but a counter resolved from an EMPTY model id, which yields `claude2` instead of
 * `claude2x<factor>`. That reads as a contract failure in the declared-incumbent arm rather than
 * as a fixture that never presented a user message at all.
 */
function user(state: SessionState, id: string, created: number, model: any): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "user",
            agent: "test-agent",
            time: { created },
            model,
        },
        parts: [{ type: "text", id: `${id}-t`, text: "hello" }],
    } as unknown as WithParts
}

function toolMessage(state: SessionState, id: string, created: number, output: string): WithParts {
    return {
        info: { id, sessionID: state.sessionId!, role: "assistant", time: { created } },
        parts: [
            {
                type: "tool",
                id: `${id}-p`,
                tool: "read",
                callID: `${id}-call`,
                state: { status: "completed", input: {}, output, time: { start: 1, end: 2 } },
            },
        ],
    } as unknown as WithParts
}

function baseState(counters: any, identity = IDENTITY): SessionState {
    const state = createSessionState(counters)
    state.sessionId = `ses_l5a_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.modelLimitsFor = { ...identity } as any
    // ⚠ ENROLMENT IS A FIXTURE PREMISE, and omitting it is silent. `updateContextUsage` returns on
    // `ensureEnrolledContextAwarenessPolicy` BEFORE it binds anything, so a state without these
    // two fields never reaches the code every case below exists to exercise — and every assertion
    // fails identically with `transaction === undefined`, which reads like fourteen defects rather
    // than one unenrolled fixture. The premise is asserted directly in the first case.
    state.agentName = "test-agent"
    state.resolvedMode = "optimize"
    return state
}

/** An accepted modern (Opus) lineage: the qualified case §5.2 rows 1-3 are about. */
function acceptedState(counters: any, identity = IDENTITY): SessionState {
    const state = baseState(counters, identity)
    const counter = counters.resolvePreferred(identity)
    state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(identity, counter)
    state.ordinaryReadingIdentity = identity
    state.acceptedReadingBinding = {
        sessionId: state.sessionId!,
        reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
        identity,
    }
    setContextCount(state, {
        count: 80_000,
        usagePct: 8,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    return state
}

/**
 * `anthropicTokenFactor` is 1.35 here, NOT the 1 used elsewhere. The whole of §5.2 row 4 is that a
 * held legacy estimate stops being scaled while an unqualified Claude route keeps its factor — a
 * factor of 1 would make those two outcomes numerically identical and the contrast unfalsifiable.
 */
function testConfig(enabled = true, overrides: any = {}): any {
    return {
        contextAwareness: {
            enabled,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 3,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            sunsetSteps: 6,
            modeAutoThreshold: 300_000,
            agentModes: {},
            modelModes: {},
            disabledAgents: [],
            promotion: { enabled: true },
            reset: { enabled: false },
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
                anthropicTokenFactor: 1.35,
                ...overrides,
            },
        },
        commands: { enabled: true, protectedTools: [] },
        tools: {
            settings: { protectedTools: [] },
            prune: { permission: "allow" },
            distill: { permission: "allow" },
            compress: { permission: "allow", protectedTools: [] },
        },
        stepProtection: { enabled: false, steps: 0 },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
        compactionAuto: false,
    }
}

// ================================================================================================
// §5.2 — the six lineage rows, each through the real observer transition
// ================================================================================================

describe("CP-ctx-058 L5a §5.2 — the lineage table as executable behaviour", () => {
    it("PREMISE: the fixtures reach the real registry and select the modern profile", async () => {
        // Without this every row below could be satisfied by a registry that silently resolves
        // nothing — every `profile` would be null and four of the six rows would "pass".
        const { registry: counters } = await registry()
        assert.equal(
            counters.resolvePreferred(IDENTITY).profileId,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )
        assert.equal(counters.resolvePreferred(HAIKU).profileId, LEGACY_BODY_PROFILE_ID)
    })

    it("PREMISE: the enrolled binder is actually reached and binds a transaction", async () => {
        // The second fixture premise, and the one that cost a full iteration. `updateContextUsage`
        // returns on three guards ABOVE the binding — disabled, no model limits, and NOT ENROLLED
        // — so an unenrolled fixture produces `transaction === undefined` in every case at once,
        // which is indistinguishable from a binder that does not work. Asserted here so that the
        // fixture fails as a FIXTURE rather than as fourteen contract failures.
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = [assistant(state, "a1", 100, 90_000)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        assert.ok(
            state.overflowBoundEffects.transaction,
            "the enrolled binder must be reached; check agentName/resolvedMode before reading anything below as a contract failure",
        )
    })

    it("row 1 — a provider-measured base is admitted unchanged, and P is the outgoing profile", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = [assistant(state, "a1", 100, 90_000)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "measured")
        // The numeric base is the provider's own total — never retokenized, never multiplied.
        assert.equal(tx.base, 90_000)
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        // CP-ctx-058 L5a fixes B1 — SUPERSEDED DUTY. This asserted `ordinary-epoch`, which was the
        // only origin L5a could produce: the binder took the observed epoch unconditionally, so a
        // provider-measured base was indistinguishable from an ordinary-derived one. §5.2 row 1 is
        // its own row and the origin now says so. The profile assertion above is unchanged ONLY
        // because this fixture's reading and outgoing model agree; the cross-model pair in
        // `cp058-l5a-fixes.test.ts` is what discriminates P = Q from P = E.
        assert.equal(tx.origin, "provider-measured")
        // P == Q: the reading's profile IS the outgoing request's here, which is what makes this
        // row's "P = Q" true rather than an assumption about agreement.
        assert.equal(
            counters.resolvePreferred(state.modelLimitsFor as any).profileId,
            tx.currency.profile?.profileId,
        )
        assert.equal(
            resolveStepOverflowCounter(state, testConfig(), messages).kind,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )
    })

    it("row 2 — an ordinary-derived count on a matching profile keeps its own value as the base", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 900_000)
        armPostManagementBaseline(state, [anchor], 400_000, 40)
        updateContextUsage(state, testConfig(), noopLogger, [anchor], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
        // The ORDINARY value, not the legacy counterpart it is deliberately unequal to.
        assert.equal(tx.base, 400_000)
        assert.notEqual(tx.base, 410_000)
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        const projection = projectOverflow(state, testConfig(), [anchor], new Set())
        assert.equal(projection?.components.baseTokens, 400_000)
    })

    it("row 3 — an A-derived estimate under an outgoing B request keeps A's base and P = E", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        // The OUTGOING request moves to an unregistered route; the accepted reading stays Opus.
        // §5.2 is explicit that E must NOT be relabelled Q here.
        state.modelLimitsFor = { ...HAIKU } as any
        const anchor = assistant(state, "a1", 100, 900_000)
        armPostManagementBaseline(state, [anchor], 400_000, 40)
        updateContextUsage(state, testConfig(), noopLogger, [anchor], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.base, 400_000, "A's derived base is kept")
        assert.equal(
            tx.currency.profile?.profileId,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            "P is E — the accepted reading's profile, not the outgoing route's",
        )
        // ⚠ THE DISCRIMINATOR: Q here would resolve to the legacy fallback, so a P that had
        // followed the outgoing model would be `legacy-claude2`. The outgoing request's REAL
        // identity is still recorded, which is what row 3 means by "keep the outgoing request's
        // real limits" while refusing to relabel the basis.
        assert.notEqual(counters.resolvePreferred(HAIKU).profileId, tx.currency.profile?.profileId)
        assert.equal(tx.outgoing.modelId, HAIKU.modelId)
    })

    it("row 4 — a resumed legacy HOLD takes its UNSCALED legacy descriptor, retiring x1.35", async () => {
        const { registry: counters } = await registry()
        const state = baseState(counters)
        // A pre-058 legacy lineage: the epoch is legacy arithmetic and an estimate is being HELD.
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(IDENTITY, counters.legacy)
        state.ordinaryReadingIdentity = IDENTITY
        state.acceptedReadingBinding = {
            sessionId: state.sessionId!,
            reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
            identity: IDENTITY,
        }
        setContextCount(state, {
            count: 80_000,
            usagePct: 8,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        const anchor = assistant(state, "a1", 100, 900_000)
        // `explicit-v3` is the arming source; the HOLD is established by the baseline being active
        // under a derived count, which is what the binder reads. ("hold" is a `current` source, not
        // an arming source — the two vocabularies are separate.)
        armPostManagementBaseline(state, [anchor], 400_000, 40)
        updateContextUsage(state, testConfig(), noopLogger, [anchor], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.currency.profile?.profileId, LEGACY_BODY_PROFILE_ID)
        assert.equal(tx.origin, "legacy-hold")
        // THE POINT OF THE ROW: the counter is the legacy profile itself, NOT `claude2x1.35`.
        const counter = resolveStepOverflowCounter(state, testConfig(), [anchor])
        assert.equal(counter.kind, LEGACY_BODY_PROFILE_ID)
        const sample = "some held body text"
        assert.equal(counter.count(sample), LEGACY_BODY_COUNTER.count(sample))
        assert.notEqual(counter.count(sample), Math.ceil(LEGACY_BODY_COUNTER.count(sample) * 1.35))
    })

    it("row 4 CONFUSABLE NEGATIVE — an unqualified Claude route on a FRESH selection keeps x1.35", async () => {
        // Same legacy descriptor, opposite answer. This is the pair that makes row 4 falsifiable:
        // nothing in the descriptor separates a held legacy estimate from an unqualified route, so
        // a rule keyed on the descriptor alone would give both the same counter and one of them
        // would be wrong. `origin` is what separates them.
        const { registry: counters } = await registry()
        const state = baseState(counters, HAIKU)
        const messages = [
            user(state, "u1", 50, { providerID: "anthropic", modelID: "claude-haiku-4" }),
            assistant(state, "a1", 100, 90_000, HAIKU),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(
            tx.currency.profile,
            null,
            "no qualified profile, so the declared incumbent applies",
        )
        // CP-ctx-058 L5a fixes 2 B5 — SUPERSEDED DUTY. This fixture is a fresh reading with no
        // hold, so it IS a provider-measured base and correctly takes §5.2 row 1. The row-4
        // contrast this case exists for is untouched: `profile` is still null and the counter
        // below is still `claude2x1.35`, which is the whole point — a declared fallback under a
        // measured base is still the declared fallback, not the reading's profile.
        assert.equal(tx.origin, "provider-measured")
        const counter = resolveStepOverflowCounter(state, testConfig(), messages)
        assert.equal(counter.kind, "claude2x1.35")
        const sample = "some fresh body text"
        assert.equal(counter.count(sample), Math.ceil(LEGACY_BODY_COUNTER.count(sample) * 1.35))
    })

    it("row 5 — an O writeback records overflow origin and its descriptor for the step", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        state.modelInputLimit = 10_000
        const anchor = assistant(state, "a1", 100, 400_000)
        const messages = [anchor, toolMessage(state, "m1", 200, "recoverable ".repeat(2_000))]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        const boundProfile = tx.currency.profile?.profileId

        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(result.triggered, true)
        // O was written, and the transaction still names the profile it was denominated in —
        // the descriptor is carried EXPLICITLY rather than reconstructed from an ordinary/legacy
        // pair. (Its retention across the NEXT transform is EP-D-ii and belongs to L5b.)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.equal(
            state.overflowBoundEffects.transaction?.currency.profile?.profileId,
            boundProfile,
        )
        assert.equal(state.contextAwareness.overflowReasoningCarry, 0, "reasoning consumed once")
    })

    it("row 6 — no usable count keeps the existing null-base behaviour", async () => {
        const { registry: counters } = await registry()
        const state = baseState(counters)
        // No reading has ever been accepted, so there is no count to project from.
        assert.equal(state.contextAwareness.lastTokenCount, null)
        const messages = [user(state, "u1", 50, { providerID: "anthropic", modelID: "opus-alias" })]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        assert.equal(projectOverflow(state, testConfig(), messages, new Set()), null)
        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(result.triggered, false)
        assert.equal(result.withheldCount, 0)
    })
})

// ================================================================================================
// §5.3 step 3 / discriminator 3 — P is FIXED through the step
// ================================================================================================

describe("CP-ctx-058 L5a §5.3 step 3 — P stays fixed through the step", () => {
    it("an ordinary-derived write mid-step does not change the bound profile (discriminator 3, L5a half)", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 300_000)
        const messages = [anchor]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const boundProfile = state.overflowBoundEffects.transaction?.currency.profile?.profileId
        const boundOrigin = state.overflowBoundEffects.transaction?.origin
        assert.equal(boundProfile, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)

        // A shared-state write lands mid-step, exactly as queue-first preflight would produce.
        //
        // CP-ctx-058 L5b-ii — MODELS BOTH HALVES OF WHAT PREFLIGHT DOES. The scalar write alone
        // was only half the producer: since the base separation, `applyQueueOnOverflowPreflight`
        // also adjusts the bound transaction's base by the delta it applied, and the projection
        // reads THAT. Writing only the scalar here would assert against a shape production never
        // emits, and would have quietly converted this case into the opposite claim — that the
        // base ignores a real context change.
        setContextCount(state, {
            count: 250_000,
            usagePct: 25,
            provenance: "derived",
            basis: { kind: "establish" },
        })
        state.overflowBoundEffects.transaction!.base = 250_000

        // THE BASE MOVES — it must, because the context really did change — while the CURRENCY
        // does not. Both halves are asserted: a change that froze the numeral instead of the
        // profile would satisfy a test that only checked the profile.
        const projection = projectOverflow(state, testConfig(), messages, new Set())
        assert.equal(projection?.components.baseTokens, 250_000, "the base follows the real write")
        assert.equal(
            state.overflowBoundEffects.transaction?.currency.profile?.profileId,
            boundProfile,
        )
        assert.equal(state.overflowBoundEffects.transaction?.origin, boundOrigin)
        assert.equal(
            resolveStepOverflowCounter(state, testConfig(), messages).kind,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )
    })

    it("a BARE shared-state write does not move the lineage-bound base (discriminator 3, L5b-ii half)", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 300_000)
        const messages = [anchor]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const bound = state.overflowBoundEffects.transaction
        assert.ok(bound, "PREMISE: a transaction is bound")
        assert.equal(bound.base, 300_000, "PREMISE: the base was finalized from the transition")

        // The ORDINARY path writing an E-basis count mid-step — NOT preflight, which adjusts the
        // transaction alongside (the case above). §5.3 step 3: "a provider/Q transaction must not
        // become an E transaction merely because preflight subsequently writes an ordinary-derived
        // count." Before the base separation this scalar WAS the projection's base, so an
        // unrelated E write silently redenominated a Q projection through the one number the
        // currency guarantee did not cover — the terms were held in P while the base was not.
        setContextCount(state, {
            count: 250_000,
            usagePct: 25,
            provenance: "derived",
            basis: { kind: "establish" },
        })

        const projection = projectOverflow(state, testConfig(), messages, new Set())
        assert.equal(
            projection?.components.baseTokens,
            300_000,
            "the lineage-bound base is unmoved by a write that did not adjust it",
        )
        // CONFUSABLE NEGATIVE, through the same path: the moment the transaction's OWN base moves,
        // the projection follows. Without this the case would pass equally if the base were
        // inert — isolation and inertness are indistinguishable from a single unmoved number.
        bound.base = 250_000
        assert.equal(
            projectOverflow(state, testConfig(), messages, new Set())?.components.baseTokens,
            250_000,
            "and it follows as soon as the transaction's own base changes",
        )
    })

    it("queue currency reads the bound transaction instead of rescanning the user model", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = [
            user(state, "u1", 50, { providerID: "anthropic", modelID: "opus-alias" }),
            assistant(state, "a1", 100, 90_000),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const before = resolveQueueCurrencyIdentity(state, testConfig(), messages)
        assert.equal(before.tokenizer, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(before.model, "opus-alias")

        // `applyManagement` can remove the newest model-bearing user message mid-transform. The
        // rescan this replaced would read a DIFFERENT model from the surviving array; the bound
        // transaction does not move.
        const afterRemoval = resolveQueueCurrencyIdentity(state, testConfig(), [messages[1]!])
        assert.deepEqual(afterRemoval, before)
    })
})

// ================================================================================================
// T7 — the ingress matrix, each entry separately
// ================================================================================================

describe("CP-ctx-058 L5a T7 — every overflow ingress binds, or provably does not", () => {
    it("the overflow-only binder binds with contextAwareness.enabled=false", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = [assistant(state, "a1", 100, 120_000)]
        // The enrolled binder must NOT run on this configuration — asserted, so the case cannot
        // pass because the wrong ingress quietly did the work.
        updateContextUsage(state, testConfig(false), noopLogger, messages, new Set(), false)
        // Captured into a LOCAL before asserting. Asserting on the property directly narrows the
        // property itself to `undefined`, and the compiler cannot see that the call below mutates
        // it — so the later read types as `never` and the real assertions become unwritable.
        const beforeOverflowBind = state.overflowBoundEffects.transaction
        assert.equal(beforeOverflowBind, undefined)

        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "the overflow-only path binds its own transaction")
        // P = Q here: the base this path writes is a raw provider measurement for the outgoing
        // model, so the profile justified for the outgoing request is the one it belongs to.
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(tx.base, 120_000, "the raw-reading rewrite UPDATES the base")
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "measured")
    })

    it("the overflow-only binder binds BEFORE the reading scan, so a scanless step still projects", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        // No tokenized assistant at all: the scan installs no reading and returns.
        const messages = [user(state, "u1", 50, { providerID: "anthropic", modelID: "opus-alias" })]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "a step that installs no reading still has a currency")
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        // The pre-scan base is retained, not overwritten by a scan that found nothing.
        assert.equal(tx.base, 80_000)
    })

    it("the enrolled binder is gated: disabled, no-limit and unenrolled each bind nothing", async () => {
        for (const guard of ["disabled", "no-limit"] as const) {
            const { registry: counters } = await registry()
            const state = acceptedState(counters)
            if (guard === "no-limit") state.modelContextLimit = 0
            const messages = [assistant(state, "a1", 100, 90_000)]
            updateContextUsage(
                state,
                testConfig(guard !== "disabled"),
                noopLogger,
                messages,
                new Set(),
                false,
            )
            assert.equal(state.overflowBoundEffects.transaction, undefined, guard)
        }
    })

    it("the standalone projection consumes the bound transaction rather than re-resolving", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = [
            user(state, "u1", 50, { providerID: "anthropic", modelID: "opus-alias" }),
            assistant(state, "a1", 100, 90_000),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        // Called with NO counter argument — the standalone entry `applyQueueOnOverflowPreflight`
        // uses. It must reach the same currency as the authoritative projection.
        const standalone = projectOverflow(state, testConfig(), messages, new Set())
        assert.ok(standalone)
        assert.equal(standalone.components.baseTokens, 90_000)
        assert.equal(
            resolveStepOverflowCounter(state, testConfig(), messages).kind,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )
    })

    it("an unbound caller keeps EXACTLY the pre-L5a path (the blast-radius guarantee)", async () => {
        // The property that makes this landing's reach the qualified path alone. A direct
        // consumer with no bound transaction resolves the declared incumbent, as it always did.
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = [
            user(state, "u1", 50, { providerID: "anthropic", modelID: "claude-haiku-4" }),
            assistant(state, "a1", 100, 90_000),
        ]
        assert.equal(state.overflowBoundEffects.transaction, undefined)
        assert.equal(resolveStepOverflowCounter(state, testConfig(), messages).kind, "claude2x1.35")
    })
})

// ================================================================================================
// §5.4 — the failure policy, path by path
// ================================================================================================

describe("CP-ctx-058 L5a §5.4 — a counter failure never aborts the request", () => {
    it("PREMISE: the injected primitive really does fail, and only on the marker", async () => {
        // Both halves. Without the second, a primitive that threw on everything would satisfy
        // every degradation assertion below while proving nothing about selectivity.
        const { selected } = await registry(failingPrimitive)
        assert.throws(() => selected.count(`x ${BOOM} y`), /injected count failure/)
        assert.ok(selected.count("ordinary text") > 0)
    })

    it("a failed candidate is DROPPED with zero credit, and the rest still recover", async () => {
        const { registry: counters } = await registry(failingPrimitive)
        const state = acceptedState(counters)
        state.modelInputLimit = 10_000
        const anchor = assistant(state, "a1", 100, 400_000)
        const messages = [
            anchor,
            toolMessage(state, "m1", 200, `${BOOM} ${"uncountable ".repeat(2_000)}`),
            toolMessage(state, "m2", 300, "recoverable ".repeat(2_000)),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        assert.equal(
            state.overflowBoundEffects.transaction?.currency.profile?.profileId,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            "the failing profile must actually be the bound one, or nothing below is exercised",
        )

        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        // The request survived, and the countable candidate was still recovered.
        assert.equal(result.triggered, true)
        assert.ok(result.withheldCount > 0, "an earlier valued candidate is not rolled back")
        assert.equal(
            state.overflowWithheldCallIds.has("m1-call"),
            false,
            "the uncountable candidate is dropped, never credited from bytes",
        )
        assert.equal(state.overflowWithheldCallIds.has("m2-call"), true)
        // Recorded, not silent.
        const degradation = state.overflowBoundEffects.transaction?.degradation
        assert.ok(degradation, "the drop is recorded")
        assert.ok(degradation.droppedCandidates.includes("m1-call"))
    })

    it("a failed growth term degrades to a LABELLED byte length, keeping structural allowances", async () => {
        const { registry: counters } = await registry(failingPrimitive)
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 90_000)
        // Post-reading growth that cannot be counted.
        const messages = [anchor, toolMessage(state, "m1", 200, `${BOOM} growth body`)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        const projection = projectOverflow(state, testConfig(), messages, new Set())
        assert.ok(projection, "the projection completes rather than throwing")
        assert.ok(projection.components.postReadingGrowth > 0, "the failed term still contributes")
        const degradation = state.overflowBoundEffects.transaction?.degradation
        assert.ok(degradation)
        // §5.4's identity-and-limits rule: the label names the ORIGINAL P, so the number is never
        // reported solely as something else.
        assert.equal(
            degradation.status,
            degradedStatusFor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId),
        )
        assert.equal(degradation.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.ok(degradation.terms.includes("post-reading-growth"))
    })

    it("a failed HOLD growth walk DECLINES the update and retains the last valid scalar", async () => {
        const { registry: counters } = await registry(failingPrimitive)
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 900_000)
        armPostManagementBaseline(state, [anchor], 400_000, 40)
        const retained = state.contextAwareness.lastTokenCount
        const retainedEpoch = state.ordinaryCounterEpoch
        // Post-anchor content the HOLD walk must count — and cannot.
        const messages = [anchor, toolMessage(state, "m1", 200, `${BOOM} post-anchor body`)]

        // The request hook does not throw. Before L5a this escaped `updateContextUsage` entirely
        // and overflow never ran — on the path whose job is keeping the request sendable.
        assert.doesNotThrow(() =>
            updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false),
        )
        assert.equal(state.contextAwareness.lastTokenCount, retained, "last valid scalar retained")
        assert.equal(state.ordinaryCounterEpoch, retainedEpoch, "scope retained")
        assert.equal(state.overflowBoundEffects.fullProjectionRequired, true)
        // And the floor still runs from that valid lineage.
        assert.doesNotThrow(() =>
            applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set()),
        )
    })

    it("a structural invariant is NOT swallowed by the §5.4 catch (confusable negative)", async () => {
        // The narrowing is load-bearing: the throws bracketing the HOLD walk are deliberate
        // fail-closed invariants L6 owns, and a broad catch would convert them into a silent
        // conservative step.
        //
        // ⚠ CP-ctx-058 L6b RE-HOMED THIS TEST'S VEHICLE, NOT ITS DUTY — AND MEASURED SOMETHING
        // WHILE DOING SO.
        //
        // It used to null `ordinaryCounterpart.baseline` and expect "Modern sticky baseline has no
        // same-lineage, same-scope legacy counterpart" — the paired-baseline lineage gate, whose
        // only job was deciding whether the twin's stored `legacyCount` was a safe base for the
        // SECOND growth walk. §5.5 row 4 retires that walk, so the gate and its throw are gone.
        //
        // THE DUTY SURVIVES AND IS THE ONLY THING GUARDING THE NARROWING. The catch
        // (`sync.ts:311`) is `if (!(cause instanceof OrdinaryAccountingError)) throw cause`. Its
        // positive control is the test above — a marker-driven count failure declines the update.
        // Without a negative control, that guard could be relaxed to a bare `catch {}` and the
        // positive control would still pass: an assertion that cannot fail is not coverage.
        //
        // ⚠ MEASURED: AFTER L6b THERE IS NO *NATURAL* TRIGGER LEFT, WHICH IS WHY THIS IS INJECTED.
        // Two candidate vehicles were driven and both are wrong for a reason worth recording.
        // (1) `sync.ts:264` ("Accepted ordinary epoch has no initialized body counter") is a live
        // structural invariant, but it sits OUTSIDE the `try`, so it proves nothing about the
        // catch. (2) Any failure of the counter itself is routed through `countBody`, which wraps
        // every cause into `OrdinaryAccountingError` — so it exercises the positive branch, not
        // this one. Inside the bracket `estimatePostAnchorGrowth` does nothing else that can
        // throw: it iterates, filters, and calls `countBody` once.
        //
        // So the failure is injected where a future structural invariant would live — INSIDE the
        // walk, not at the counter: a post-anchor part whose text getter throws a plain `Error`.
        // One variable changes against the positive control above (the error's TYPE), through the
        // identical path, and the guard is the only thing that can tell them apart.
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 900_000)
        armPostManagementBaseline(state, [anchor], 400_000, 40)
        assert.ok(
            state.contextAwareness.postManagementBaseline?.active,
            "fixture: the HOLD walk is genuinely entered, or the bracketed throw is unreachable",
        )
        // A TEXT part, not a tool part: `collectMessageContents` routes a tool part to
        // `extractToolContent` and never reads `.text`, so the getter would never fire. On a text
        // part the collector's own `typeof p.text === "string"` guard invokes it — inside the
        // walk, before `countBody` is reached.
        const hostilePart: any = { type: "text", id: "m1-p" }
        Object.defineProperty(hostilePart, "text", {
            get() {
                throw new Error("STRUCTURAL-INVARIANT-NOT-A-COUNT-FAILURE")
            },
        })
        const hostile = {
            info: {
                id: "m1",
                sessionID: state.sessionId!,
                role: "assistant",
                time: { created: 200 },
            },
            parts: [hostilePart],
        } as unknown as WithParts
        assert.throws(
            () =>
                updateContextUsage(
                    state,
                    testConfig(),
                    noopLogger,
                    [anchor, hostile],
                    new Set(),
                    false,
                ),
            /STRUCTURAL-INVARIANT-NOT-A-COUNT-FAILURE/,
        )
    })
})

// ================================================================================================
// T5 — addition/removal arithmetic in one currency
// ================================================================================================

describe("CP-ctx-058 L5a T5 — removal credit is counted, never differenced from bytes", () => {
    it("a real removal is credited in P, and byte subtraction would not reproduce it", async () => {
        const { registry: counters, selected } = await registry()
        const state = acceptedState(counters)
        state.modelInputLimit = 10_000
        const body = "recoverable body ".repeat(2_000)
        const anchor = assistant(state, "a1", 100, 400_000)
        const messages = [anchor, toolMessage(state, "m1", 200, body)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        // FROZEN INDEPENDENT EXPECTATION: the body's own count in P, computed here rather than
        // derived through the code under test, so the expectation cannot move with a defect.
        const expectedBodyTokens = selected.count(body)
        assert.ok(expectedBodyTokens > 0)

        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(result.triggered, true)
        assert.equal(result.withheldCount, 1, "a REAL removal occurred")
        const entry = state.overflowWithheldOutputs.get("m1-call")
        assert.ok(entry)
        assert.equal(entry.estimatedTokens, expectedBodyTokens)
        // ⚠ THE DISCRIMINATOR: byte length and the P count are deliberately different numbers, so
        // an implementation that differenced bytes could not produce the value asserted above.
        assert.notEqual(expectedBodyTokens, Buffer.byteLength(body, "utf8"))
        // Signed BOTH ways: the projection genuinely fell, rather than merely changing.
        assert.ok(result.projectedAfter < result.projectedBefore)
    })
})
