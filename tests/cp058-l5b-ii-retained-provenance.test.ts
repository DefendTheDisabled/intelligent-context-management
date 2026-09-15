/**
 * CP-ctx-058 L5b-ii — RETAINED SCALAR PROVENANCE (EP-D-ii, §5.3 step 6) and the E/P base
 * separation, driven through the real producers.
 *
 * THE LIFETIME IS THE WHOLE POINT, and it is what makes this suite different from L5a's. L5a's
 * transaction is reset per transform, so every one of its cases could observe a single step. §5.3
 * step 6 requires provenance to survive the step boundary — "derived successors carry that
 * degradation until an independently valid reading/baseline replaces the value, NOT merely until
 * the next log line" — so the cases below drive a binder, then drive it AGAIN, and assert across
 * the boundary. A single-transform fixture structurally cannot fail the way these can.
 *
 * Every case goes through `updateContextUsage`, `preflightOverflowAccounting`,
 * `applyOverflowProtection`, `armPostManagementBaseline` or `setContextCount` itself. Nothing
 * assigns `contextCountBasis` directly: that would assert the consumers read a field, which was
 * never in doubt, and say nothing about whether the producers write it — the precise blindness
 * that let the L5a defect survive 4,132 tests.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import {
    LEGACY_BODY_COUNTER,
    LEGACY_BODY_PROFILE_ID,
} from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { createSessionState } from "../lib/state/state.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { setContextCount } from "../lib/state/context-count.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { updateContextUsage } from "../lib/hooks.js"
import {
    applyOverflowProtection,
    projectOverflow,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

type RouteIdentity = { providerId: string; modelId: string; apiModelId: string | null }

const IDENTITY: RouteIdentity = {
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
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

async function registry() {
    const selected = createOrdinaryBodyCounter(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, (text) =>
        LEGACY_BODY_COUNTER.count(text),
    )
    return createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        selectedCounterLoader: async () => selected,
        selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
    })
}

function assistant(state: SessionState, id: string, created: number, total = 80_000): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "assistant",
            providerID: IDENTITY.providerId,
            modelID: IDENTITY.modelId,
            time: { created },
            tokens: { input: total - 100, output: 100, reasoning: 11, cache: { read: 0, write: 0 } },
        },
        parts: [{ type: "step-finish", id: `${id}-finish` }],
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

function testConfig(enabled = true): any {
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
            },
        },
        commands: { enabled: true, protectedTools: [] },
        tools: { settings: { protectedTools: [] } },
        compactionAuto: false,
    }
}

function acceptedState(counters: any, limit = 1_000_000): SessionState {
    const state = createSessionState(counters)
    state.sessionId = `ses_l5bii_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = limit
    state.contextAwareness.usableCapacity = limit
    state.modelLimitsFor = { ...IDENTITY } as any
    // Enrolment is a fixture PREMISE — `updateContextUsage` returns above the binding without it.
    state.agentName = "test-agent"
    state.resolvedMode = "optimize"
    const counter = counters.resolvePreferred(IDENTITY)
    state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(IDENTITY, counter)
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
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return state
}

// ================================================================================================
// EP-D-ii's lifetime claim — PROCESS-ONLY, proved the way EP-D-i's was
// ================================================================================================

describe("CP-ctx-058 EP-D-ii — the retained basis is process-only", () => {
    it("never appears in persistence, migration or fork — with a positive control that fires", () => {
        // §3 Class D's instrument discipline, extended to EP-D-ii's home. A grep returning zero is
        // only evidence if the same grep CAN return non-zero against the same files, which is what
        // the control establishes — otherwise "absent" and "the search was broken" are one result.
        // Paths are explicit rather than assembled from a shared prefix: `fork.ts` sits at
        // `lib/fork.ts`, not beside the other two, and a wrong path throws ENOENT here instead of
        // quietly reducing the population to two files and still reporting a clean result.
        const files = ["state/persistence.ts", "state/migration.ts", "fork.ts"]
        let controlHits = 0
        for (const f of files) {
            const text = readFileSync(new URL(`../lib/${f}`, import.meta.url), "utf8")
            assert.ok(text.length > 0, `PREMISE: ${f} was actually read`)
            assert.equal(
                text.includes("contextCountBasis"),
                false,
                `${f} must not serialize, migrate or fork the retained basis (EP-D-ii is process-only)`,
            )
            if (text.includes("ordinaryCounterEpoch")) controlHits++
        }
        assert.equal(
            controlHits,
            files.length,
            "POSITIVE CONTROL: `ordinaryCounterEpoch` is a persisted field and must be found in all three",
        )
    })

    it("a fresh session starts with an explicitly null basis, not undefined", async () => {
        // `createSessionState` ends in `as unknown as SessionState`, which erases missing-field
        // checking entirely — so a required field omitted from that literal type-checks clean and
        // surfaces only here, as `undefined` under a type declaring `ContextCountBasis | null`.
        const state = createSessionState(await registry())
        assert.equal(state.contextCountBasis, null)
        assert.equal("contextCountBasis" in state, true, "the key exists rather than being absent")
    })
})

// ================================================================================================
// §5.3 step 6 — the sole writer settles one currency per value
// ================================================================================================

describe("CP-ctx-058 §5.3 step 6 — establish versus carry", () => {
    it("a MEASURED reading establishes fresh lineage and clears any carried degradation", async () => {
        const counters = await registry()
        const state = acceptedState(counters)
        // Seed a degraded overflow lineage by hand through the SOLE WRITER (not by assignment),
        // so what is cleared below is a value the writer itself produced.
        setContextCount(state, {
            count: 90_000,
            usagePct: 9,
            provenance: "derived",
            basis: {
                origin: "overflow-projection",
                basisId: "bytelen",
                countedScope: "scope-old",
                consumedReasoning: 42,
                degradation: {
                    status: "bytelen-degraded-from-x",
                    profileId: "x",
                    terms: ["growth"],
                    droppedCandidates: [],
                },
            },
            // The L6-owned twin guard still governs: a DERIVED write in a modern-epoch session
            // must present a counterpart or `setContextCount` throws. Supplying it keeps this
            // fixture about provenance rather than about the witness L6 will retire.
            counterpart: { kind: "common", source: "overflow", baseline: { kind: "retain" } },
        })
        assert.equal(state.contextCountBasis?.origin, "overflow-projection", "PREMISE: O is carried")

        setContextCount(state, {
            count: 100_000,
            usagePct: 10,
            provenance: "measured",
            counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
        })
        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "provider-measured", "a genuine reading establishes, not borrows")
        assert.equal(basis?.degradation, null, "and the carried degradation ends at that boundary")
        assert.equal(basis?.consumedReasoning, undefined, "O's consumed reasoning does not survive it")
        assert.equal(basis?.basisId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
    })

    it("a DERIVED successor carries its predecessor's basis WHOLE, scope included", async () => {
        const counters = await registry()
        const state = acceptedState(counters)
        setContextCount(state, {
            count: 90_000,
            usagePct: 9,
            provenance: "derived",
            basis: {
                origin: "overflow-projection",
                basisId: "o200k",
                countedScope: "scope-from-overflow",
                consumedReasoning: 7,
                degradation: {
                    status: "bytelen-degraded-from-o200k",
                    profileId: "o200k",
                    terms: ["growth"],
                    droppedCandidates: ["cand-1"],
                },
            },
            counterpart: { kind: "common", source: "overflow", baseline: { kind: "retain" } },
        })
        const before = state.contextCountBasis

        setContextCount(state, {
            count: 88_000,
            usagePct: 9,
            provenance: "derived",
            counterpart: { kind: "common", source: "preflight-v2", baseline: { kind: "retain" } },
        })
        const after = state.contextCountBasis
        assert.equal(after?.origin, "overflow-projection")
        assert.equal(after?.basisId, "o200k")
        // ⚠ THE SCOPE IS THE SUBTLE HALF. Refreshing it to today's epoch would leave the value
        // claiming a scope that never produced it — §5.2 row 5 says "keep O's actual basis/origin
        // AND COUNTED SCOPE", not merely its origin.
        assert.equal(after?.countedScope, "scope-from-overflow")
        assert.equal(after?.consumedReasoning, 7, "reasoning stays consumed exactly once")
        assert.equal(after?.degradation?.status, "bytelen-degraded-from-o200k")
        assert.deepEqual(after, before, "carried whole, not rebuilt field by field")
    })

    it("arming a post-management BASELINE establishes, ending the carry (§5.3 step 6's second clause)", async () => {
        const counters = await registry()
        const state = acceptedState(counters)
        setContextCount(state, {
            count: 90_000,
            usagePct: 9,
            provenance: "derived",
            basis: {
                origin: "overflow-projection",
                basisId: "bytelen",
                countedScope: "scope-old",
                consumedReasoning: 3,
                degradation: {
                    status: "bytelen-degraded-from-y",
                    profileId: "y",
                    terms: ["reach"],
                    droppedCandidates: [],
                },
            },
            counterpart: { kind: "common", source: "overflow", baseline: { kind: "retain" } },
        })
        assert.equal(state.contextCountBasis?.origin, "overflow-projection", "PREMISE: O is carried")

        const messages = [assistant(state, "a1", 100, 80_000)]
        armPostManagementBaseline(state, messages, 40_000, 4, 40_000, "explicit-v3")

        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "ordinary-epoch", "a baseline replaces the value, so it re-establishes")
        assert.equal(basis?.degradation, null, "the carried degradation does not outlive it")
        assert.equal(basis?.consumedReasoning, undefined)
    })
})

// ================================================================================================
// Discriminator 4 — O-ORIGIN CONTINUATION ACROSS TRANSFORMS
// ================================================================================================

describe("CP-ctx-058 discriminator 4 — O origin continues, then yields to real evidence", () => {
    /** A state whose projection genuinely exceeds the boundary, so the floor writes back. */
    async function overflowing(): Promise<{ state: SessionState; messages: WithParts[] }> {
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [
            assistant(state, "a1", 100, 40_000),
            toolMessage(state, "t1", 200, "overflow output ".repeat(6_000)),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "PREMISE: a transaction is bound")
        state.contextAwareness.lastTokenCount = 45_000
        tx.base = 45_000
        state.contextAwareness.overflowReasoningCarry = 900
        return { state, messages }
    }

    it("an O writeback records overflow origin, P, counted scope and the reasoning it consumed", async () => {
        const { state, messages } = await overflowing()
        const scopeAtBind = state.overflowBoundEffects.transaction!.countedScope

        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(result.triggered, true, "PREMISE: the floor actually acted")

        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "overflow-projection", "the value on the state came from overflow")
        assert.equal(basis?.countedScope, scopeAtBind, "carrying the scope the projection was denominated in")
        assert.equal(
            basis?.consumedReasoning,
            900,
            "the carry is recorded BEFORE the writeback zeroes it — a recorded 0 would be indistinguishable from 'there was none'",
        )
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            0,
            "PREMISE: the writeback did zero the live carry, so the record is the only surviving evidence",
        )
    })

    it("a derived successor with NO fresh reading keeps O's basis and does not re-consume reasoning", async () => {
        const { state, messages } = await overflowing()
        applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        const afterWriteback = state.contextCountBasis
        assert.equal(afterWriteback?.origin, "overflow-projection", "PREMISE: O was written")
        const txAtWriteback = state.overflowBoundEffects.transaction
        assert.ok(txAtWriteback, "PREMISE: the writeback ran against a bound transaction")

        // The NEXT transform with NO usable reading — §5.2 row 5's "prior O writeback with no fresh
        // usable reading". The message array deliberately carries no tokenized assistant, so the
        // observer finds nothing to adopt and `updateContextUsage` returns on its readingUsable
        // guard. That is the real shape of the row: an O value is otherwise DESIGNED to be
        // self-corrected by the next genuine reading, so a fixture that supplies one is testing the
        // opposite case (covered separately below).
        const noReading = [toolMessage(state, "t2", 300, "a later tool output")]
        updateContextUsage(state, testConfig(), noopLogger, noReading, new Set(), false)

        const carried = state.contextCountBasis
        assert.equal(carried?.origin, "overflow-projection", "the successor did not silently become an E value")
        assert.equal(carried?.countedScope, afterWriteback?.countedScope, "with O's own counted scope")
        assert.equal(carried?.consumedReasoning, 900, "and reasoning is still consumed exactly once")

        // ⚠ THE CONTRAST THAT MAKES THIS A TEST OF THE LIFETIME RATHER THAN OF A FIELD.
        //
        // EP-D-i and EP-D-ii are two homes precisely because one cannot do the other's job. Across
        // this same boundary the TRANSIENT record is gone or disowned — `updateContextUsage` marks
        // the carried transaction stale at entry — while the RETAINED basis above is intact. If a
        // future change merged them back onto `overflowBoundEffects`, this assertion is what fails.
        // Discriminated by OBJECT IDENTITY, because "stale" is the wrong instrument here and the
        // difference is worth recording: `updateContextUsage` binds a NEW transaction well above
        // its readingUsable guard, so a fresh record exists even on a transform that adopts no
        // reading. The transient record therefore does not survive — it is REPLACED — while the
        // retained basis asserted above is the same value throughout.
        assert.notStrictEqual(
            state.overflowBoundEffects.transaction,
            txAtWriteback,
            "the per-transform record was replaced, which is why provenance cannot live on it",
        )
        assert.strictEqual(
            state.contextCountBasis,
            afterWriteback,
            "while the retained record is carried across the boundary unchanged — the two lifetimes EP-D splits",
        )
    })

    it("a genuine NEW reading establishes without borrowing the O label", async () => {
        const { state, messages } = await overflowing()
        applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(state.contextCountBasis?.origin, "overflow-projection", "PREMISE: O was written")

        // A real, strictly-later provider reading — the first of §5.3 step 6's two terminators.
        const withNewReading = [...messages, assistant(state, "a2", 900, 30_000)]
        updateContextUsage(state, testConfig(), noopLogger, withNewReading, new Set(), false)

        const basis = state.contextCountBasis
        assert.notEqual(
            basis?.origin,
            "overflow-projection",
            "a genuine reading establishes its own lineage rather than inheriting overflow's",
        )
        assert.equal(basis?.consumedReasoning, undefined, "O's consumed-reasoning record does not survive it")
    })
})

// ================================================================================================
// The carried should-fix, resolved — A STALE TRANSACTION IS NEVER CONSUMED
// ================================================================================================

describe("CP-ctx-058 L5b-ii — a stale transaction is refused by every consumer", () => {
    it("the base and the counter both fall back once the record is marked stale", async () => {
        const counters = await registry()
        const state = acceptedState(counters)
        const messages = [assistant(state, "a1", 100, 80_000)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "PREMISE: a transaction is bound")
        assert.notEqual(tx.stale, true, "PREMISE: and it is fresh")
        tx.base = 300_000

        // CONFUSABLE POSITIVE, through the same consumers: while fresh, both read the transaction.
        assert.equal(
            projectOverflow(state, testConfig(), messages, new Set())?.components.baseTokens,
            300_000,
        )
        assert.equal(
            resolveStepOverflowCounter(state, testConfig(), messages).kind,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )

        // A transform that returns on one of the three guards ABOVE the binding marks the carried
        // record stale rather than deleting it — "none" and "not this step" stay distinguishable.
        state.modelContextLimit = 0
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        assert.equal(tx.stale, true, "PREMISE: the guard marked it")
        state.modelContextLimit = 1_000_000
        state.contextAwareness.lastTokenCount = 120_000

        assert.equal(
            projectOverflow(state, testConfig(), messages, new Set())?.components.baseTokens,
            120_000,
            "the base falls back to the raw scalar — last step's base is not this step's",
        )
        assert.notEqual(
            resolveStepOverflowCounter(state, testConfig(), messages).kind,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            "and the counter falls to tier 2/3 rather than denominating this step in last step's P",
        )
    })
})
