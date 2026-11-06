/**
 * CP-ctx-058 L5b-ii — RETAINED SCALAR PROVENANCE (EP-D-ii, §5.3 step 6) and the E/P base
 * separation, through retained producers/consumers with explicit component inputs.
 *
 * THE LIFETIME IS THE WHOLE POINT, and it is what makes this suite different from L5a's. L5a's
 * transaction is reset per transform, so every one of its cases could observe a single step. §5.3
 * step 6 requires provenance to survive the step boundary — "derived successors carry that
 * degradation until an independently valid reading/baseline replaces the value, NOT merely until
 * the next log line" — so the cases below drive a binder, then drive it AGAIN, and assert across
 * the boundary. A single-transform fixture structurally cannot fail the way these can.
 *
 * R47 RETIRE_H: the v1 overflow actor no longer produces O in Native. These are
 * COMPONENT contracts for the retained basis constructors, sole writer, binders and
 * continuation consumers, not claims that a current host performs that sequence.
 * Declared counts, coverage and already-consumed reasoning are input data. No test
 * helper projects/selects/withholds, walks coverage, writes a request or claims a
 * Core receipt. Actual Core application is covered separately in host-v2-floor.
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
import { MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { O200K_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/o200k-body-counter.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import {
    isProvableProjectionBasis,
    projectionCurrency,
    recordDegradation,
    resolveTransactionCounter,
} from "../lib/messages/overflow-currency.js"
// v1 tier zero's O writeback, a test fixture since it left lib (necessity recheck N4).
import { projectionWritebackBasis, recordProjectionWriteback } from "./overflow-writeback-fixture.js"
import { markCounterUsed } from "../lib/accounting/basis-notice.js"
import { buildOrdinaryCounterEpoch, hasStaleOrdinaryEpochOperation } from "../lib/state/ordinary-counter-epoch.js"
import { setContextCount } from "../lib/state/context-count.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { updateContextUsage, preflightOverflowAccounting } from "../lib/hooks.js"
import {
    buildOverflowReplacementNotice,
    projectOverflow,
    resolveOverflowCounterIdentity,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection.js"
import { presentedFormIdentity } from "../lib/messages/informational-basis.js"
import type { CoveredProjectionPart, SessionState, WithParts } from "../lib/state/types.js"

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
        registrations: MODEL_REGISTRATIONS,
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
        basis: { kind: "establish" },
    })
    return state
}

/** Explicit scalar/basis INPUT, not an overflow writer or coverage walk. */
function retainedBasisInput(state: SessionState, count: number,
    coverage: CoveredProjectionPart[] | null = null, consumedReasoning = 0) {
    const tx = state.overflowBoundEffects.transaction
    assert.ok(tx, "the real binder supplied the transaction whose metadata is tested")
    resolveTransactionCounter(state, tx) // establishes the executable basis ID, not a route guess
    recordProjectionWriteback(tx)
    const basis = projectionWritebackBasis(tx, consumedReasoning, state.ordinaryCounterEpoch, coverage)
    setContextCount(state, { count, usagePct: null, provenance: "derived", basis })
    return basis
}

/** One declared covered field. IDs/texts are case inputs, never discovered by a copied host walk. */
function coveredInput(state: SessionState, id: string, kind: string, texts: string[]): CoveredProjectionPart {
    const counter = resolveTransactionCounter(state, state.overflowBoundEffects.transaction!)
    return { id, formId: presentedFormIdentity(kind, texts), tokens: counter.countBatch(texts), mediaTokens: 0 }
}

// ================================================================================================
// EP-D-ii's lifetime claim — PROCESS-ONLY, proved the way EP-D-i's was
// ================================================================================================

describe("CP-ctx-058 EP-D-ii — the retained basis is process-only", () => {
    it("never appears in the retained persistence/migration kernels — with a positive control that fires", () => {
        // §3 Class D's instrument discipline, extended to EP-D-ii's home. A grep returning zero is
        // only evidence if the same grep CAN return non-zero against the same files, which is what
        // the control establishes — otherwise "absent" and "the search was broken" are one result.
        // RETIRE_H: lib/fork.ts was physically deleted. Actual emitted-value coverage
        // below remains stronger than this source check; native cold/fork starts fresh policy.
        const files = ["state/persistence.ts", "state/migration.ts"]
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
            "POSITIVE CONTROL: `ordinaryCounterEpoch` is found in both retained files",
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
        })
        assert.equal(state.contextCountBasis?.origin, "overflow-projection", "PREMISE: O is carried")

        setContextCount(state, {
            count: 100_000,
            usagePct: 10,
            provenance: "measured",
            basis: { kind: "establish" },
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
        })
        const before = state.contextCountBasis

        setContextCount(state, {
            count: 88_000,
            usagePct: 9,
            provenance: "derived",
            // R1 — models PREFLIGHT, the one producer that legitimately carries: it subtracts a
            // delta it just applied, in the value's own currency, contributing no new arithmetic.
            basis: { kind: "carry" },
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
        })
        assert.equal(state.contextCountBasis?.origin, "overflow-projection", "PREMISE: O is carried")

        const messages = [assistant(state, "a1", 100, 80_000)]
        armPostManagementBaseline(state, messages, 40_000, 4)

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
    /** A real bound transaction; the retained O value is separately declared by each case. */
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

    it("the basis constructor records bound P, counted scope and declared consumed reasoning", async () => {
        const { state, messages } = await overflowing()
        const scopeAtBind = state.overflowBoundEffects.transaction!.countedScope

        const currency = state.overflowBoundEffects.transaction!.currency
        retainedBasisInput(state, 45_000, null, 900)

        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "overflow-projection", "the value on the state came from overflow")
        assert.equal(basis?.countedScope, scopeAtBind, "carrying the scope the projection was denominated in")
        assert.equal(
            basis?.consumedReasoning,
            900,
            "the declared nonzero consumed amount is retained, not inferred from a zero carry",
        )
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            900,
            "metadata construction does not implement the retired actor's carry zeroing",
        )
        assert.strictEqual(state.overflowBoundEffects.transaction!.currency, currency)
        assert.equal(basis?.projectionIdentity, currency.identity)
        assert.equal(basis?.projectionProfile, currency.profile)
    })

    it("a derived successor with NO fresh reading keeps O's basis and does not re-consume reasoning", async () => {
        const { state, messages } = await overflowing()
        retainedBasisInput(state, 45_000, null, 900)
        state.contextAwareness.overflowReasoningCarry = 0 // declared already-consumed input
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
        retainedBasisInput(state, 45_000, null, 900)
        state.contextAwareness.overflowReasoningCarry = 0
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
// L5b-ii-a FIXES — the audit's findings, each driven through the real producers
// ================================================================================================

/**
 * An O writeback whose P is a DIFFERENT arithmetic from the session's epoch — Astra's shape:
 * an o200k O value over a retained Opus epoch.
 *
 * ⚠ THE PREVIOUS FORM OF THIS FIXTURE COULD NOT DISCRIMINATE, and that is the whole reason
 * defect 1 survived my last round. It created O with **P = E** (both Opus) and then cleared the
 * epoch to manufacture a difference. Under that shape "bind P from O's carried identity" and
 * "rebuild P from the scope's descriptor" return the SAME answer, so the case passed under both
 * the correct and the defective implementation. Clearing the epoch tested only that the scope
 * was consulted — never that the currency was.
 *
 * The epoch is now RETAINED and P is moved instead, so the two rules give different answers and
 * mutations `br`/`bs` can kill. The currency is built before the writeback rather than after,
 * so the REAL `projectionWritebackBasis` records it and the REAL continuation reads it.
 *
 * MODULE SCOPE, deliberately: the R1/R2/R3 and R10 suites both drive it. Scoping it inside one
 * `describe` made it invisible to the other — a scope error, not a reason to duplicate a fixture
 * whose premises are the load-bearing part.
 */
async function oUnderForeignP(foreignP = true) {
    const counters = await registry()
    const state = acceptedState(counters, 50_000)
    const epochProfileId = epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId
    assert.equal(epochProfileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "PREMISE: E is Opus")
    const messages = [
        assistant(state, "a1", 100, 40_000),
        toolMessage(state, "t1", 200, "overflow output ".repeat(6_000)),
    ]
    updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
    const tx = state.overflowBoundEffects.transaction
    assert.ok(tx, "PREMISE: bound")
    state.contextAwareness.lastTokenCount = 45_000
    tx.base = 45_000
    state.contextAwareness.overflowReasoningCarry = 900
    // §5.2 row 1's shape: the projection is denominated in the OUTGOING model's profile while
    // the session's epoch remains Opus. Set on the transaction so the real writeback records it.
    // R11 - through the real constructor rather than assigned onto the transaction, so the fixture
    // installs a shape the producer actually signs.
    if (foreignP) {
        tx.currency = projectionCurrency({
            from: "route",
            identity: tx.identity,
            profile: { ...O200K_BODY_COUNTER_DESCRIPTOR },
        })
    }
    recordDegradation(tx, "post-reading-growth")
    // The short presented form and its coverage are declared component inputs,
    // not a request mutated by a replacement overflow actor.
    const notice = buildOverflowReplacementNotice("t1-call", {
        tool: "read", tier: "rerun-safe", estimatedTokens: 12000,
    })
    ;(messages[1].parts[0] as any).state.output = notice
    retainedBasisInput(state, 45_000, [coveredInput(state, "t1-p", "tool", ["{}", notice])], 900)
    state.contextAwareness.overflowReasoningCarry = 0
    const oBasis = state.contextCountBasis
    assert.equal(oBasis?.origin, "overflow-projection", "PREMISE: O is on the state")
    assert.ok(oBasis?.degradation, "PREMISE: O carries a degradation")

    // THE RULING'S REQUIRED PREMISE. Without it this fixture can silently regress to P = E and
    // every continuation case below would pass for the wrong reason.
    assert.equal(
        oBasis?.projectionIdentity !== epochProfileId,
        foreignP,
        foreignP
            ? "PREMISE: O.P differs from the epoch profile, so scope-derived and identity-derived binding DIVERGE"
            : "CONTROL PREMISE: O.P equals the epoch profile",
    )
    assert.equal(
        epochBodyDescriptor(oBasis?.countedScope ?? null)?.profileId,
        epochProfileId,
        "PREMISE: the counted SCOPE still names E — which is exactly why it cannot supply P",
    )
    return { state, messages, oBasis: oBasis!, epochProfileId: epochProfileId! }
}
const oThenDivergentEpoch = () => oUnderForeignP(true)

describe("CP-ctx-058 R1/R2/R3 fixes — provenance by producer, and O actually continued", () => {

    it("br/bs — the successor binds P from O's carried IDENTITY, never from the scope", async () => {
        const { state, oBasis, epochProfileId } = await oUnderForeignP(true)
        // No usable reading: the observer adopts nothing, so the continuation applies.
        const noReading = [toolMessage(state, "t2", 300, "later output")]
        updateContextUsage(state, testConfig(), noopLogger, noReading, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "a transaction is bound on the continuation step")
        assert.equal(tx.origin, "overflow-projection", "the step continues O's lineage")
        // `br` — rebuilding P from `countedScope` yields the EPOCH's descriptor (Opus). Astra's
        // measured defect: a real o200k O value continuing under Opus.
        assert.equal(tx.currency.profile?.profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId, "P is O's own currency")
        assert.notEqual(tx.currency.profile?.profileId, epochProfileId, "and is NOT the epoch's descriptor")
        // `bs` — with P and E genuinely different arithmetics, the gate must say so. Derived from
        // the scope, both sides came from one descriptor and this read FALSE, admitting an E-valued
        // queue against a projection that was not in E.
        assert.equal(tx.requiresPValuation, true, "P != E is reported, so the queue is retained")
        assert.equal(tx.countedScope, oBasis.countedScope, "O's counted scope travels with it")
    })

    it("bs — E comes from the epoch bound THIS step, not from O's recorded counted scope", async () => {
        // ⚠ WHY THIS CASE EXISTS: the `br/bs` case above CANNOT discriminate `bs`, and the mutation
        // campaign proved it — `bs` survived with 0 kills. That fixture asserts O's counted scope
        // names E, so "E from the bound gate identity" and "E from the retained scope" return the
        // SAME id and swapping them is a no-op. A second degenerate premise of exactly the kind
        // this suite has already been caught on twice.
        //
        // The two sources diverge only when E and O's scope disagree — Astra's E1 != E2 question.
        // Here P and the CURRENT epoch are both Opus while O's recorded scope names a different
        // profile, so exactly one source agrees with P and the gate's answer is decisive:
        //   correct  — E (bound, Opus) vs P (Opus)            -> false
        //   mutated  — E (from scope, o200k) vs P (Opus)      -> true
        const { state } = await oUnderForeignP(false)
        const basis: any = structuredClone(state.contextCountBasis)
        assert.equal(basis.projectionIdentity, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "PREMISE: P is Opus")
        // Only PARSED by the mutated expression, never resolved, so this needs no live counter.
        basis.countedScope = buildOrdinaryCounterEpoch(IDENTITY, O200K_BODY_COUNTER_DESCRIPTOR as any)
        assert.notEqual(
            epochBodyDescriptor(basis.countedScope)?.profileId,
            epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId,
            "PREMISE: the recorded scope and the CURRENT epoch name different profiles — without this the case is inert",
        )
        setContextCount(state, {
            count: 56_732,
            usagePct: 10,
            provenance: "derived",
            basis,
        })
        updateContextUsage(state, testConfig(), noopLogger, [toolMessage(state, "t2", 300, "later")], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "PREMISE: a coherent O still continues — the scope is not part of coherence")
        assert.equal(
            tx.requiresPValuation,
            false,
            "E is the epoch bound this step; taking it from O's recorded scope reports a mismatch that does not exist",
        )
    })

    it("CONTROL — when O's P IS the epoch's profile, the same path reports P == E", async () => {
        // The confusable negative for the pair above: identical mechanism, one variable moved. It
        // fails if the continuation ever hardcodes a foreign profile or forces the gate true.
        const { state, epochProfileId } = await oUnderForeignP(false)
        updateContextUsage(state, testConfig(), noopLogger, [toolMessage(state, "t2", 300, "later")], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.equal(tx?.origin, "overflow-projection")
        assert.equal(tx?.currency.profile?.profileId, epochProfileId, "P is the epoch's profile here")
        assert.equal(tx?.requiresPValuation, false, "so the queue is NOT retained for a currency mismatch")
    })

    it("bn — O's degradation reaches the successor's TRANSACTION, not just the basis", async () => {
        const { state, oBasis } = await oThenDivergentEpoch()
        const noReading = [toolMessage(state, "t2", 300, "later output")]
        updateContextUsage(state, testConfig(), noopLogger, noReading, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        // The audit found the degradation surviving on `contextCountBasis` while the TRANSACTION —
        // the record every §5.4 consumer actually reads — was rebuilt clean, so a degraded
        // projection presented itself as healthy for as long as the value lived.
        assert.equal(tx?.degradation?.status, oBasis.degradation?.status)
        assert.deepEqual(tx?.degradation?.terms, oBasis.degradation?.terms)
    })

    it("bm/bt/bu — O coverage is per PART, so genuinely new content is charged exactly once", async () => {
        // R7. The superseded rule anchored at the boundary MESSAGE and lost real content: the first
        // new message became the walker's own anchor, so `includeAllParts` dropped its text (455
        // tokens), and a part appended to the boundary message was never visited at all (452).
        // Both are correct for a READING anchor, whose own parts are step-start/step-finish — which
        // is exactly why the two mechanisms must not share one.
        const growthFor = async (build: (s: SessionState, oView: WithParts[]) => WithParts[]) => {
            const { state, messages: oView } = await oThenDivergentEpoch()
            const covered = state.contextCountBasis?.coveredParts
            assert.ok(covered && covered.length > 0, "PREMISE: the writeback recorded per-part coverage")
            // ⚠ ii-b-2 — THE FIXTURE'S OWN PREMISE, AND IT USED TO BE FALSE.
            //
            // This case once rebuilt `t1` from RAW despite declaring coverage for a short
            // NOTICE. The view therefore
            // presented 11,893 tokens of body where O had paid for a notice — a genuinely changed
            // form asserted to be unchanged content. Identity-only coverage could not tell, so the
            // defect sat here invisibly; form-aware coverage failed it on the first run.
            //
            // The view now reuses the declared presented input, and this assertion is
            // what stops it drifting back: a raw 6,000-repeat body cannot price this small.
            const pricedT1 = covered.find((c) => c.id === "t1-p")
            assert.ok(
                pricedT1 && pricedT1.tokens !== null && pricedT1.tokens < 1_000,
                `PREMISE: O priced t1 at its WITHHELD form, not its raw body (got ${pricedT1?.tokens})`,
            )
            const view = build(state, oView)
            updateContextUsage(state, testConfig(), noopLogger, view, new Set(), false)
            assert.deepEqual(
                state.overflowBoundEffects.transaction?.coveredParts,
                covered,
                "PREMISE: the continuation carried that coverage onto this step's transaction",
            )
            return projectOverflow(state, testConfig(), view, new Set())!.components.postReadingGrowth
        }
        // The same explicitly declared presented form whose coverage was supplied above.
        const oOwnOutput = (_s: SessionState, oView: WithParts[]) => oView[1]!
        const NEW_TEXT = "APPENDED AT THE BOUNDARY ".repeat(50)

        // O's own output, unchanged — every part covered. The original `bm` property.
        assert.equal(
            await growthFor((s, o) => [oOwnOutput(s, o)]),
            0,
            "O's own content is not charged twice",
        )

        // A genuinely NEW message carrying TEXT. The index rule scored this 0.
        const textAfter = await growthFor((s, o) => [
            oOwnOutput(s, o),
            {
                info: { id: "new-text", sessionID: s.sessionId!, role: "user", time: { created: 300 } },
                parts: [{ id: "new-text-part", type: "text", text: NEW_TEXT }],
            } as unknown as WithParts,
        ])
        assert.ok(textAfter > 0, "the first new message's TEXT is charged, not skipped as an anchor")

        // A new part appended to a COVERED message. The index rule never visited it.
        const partAtBoundary = await growthFor((s, o) => {
            const msg = oOwnOutput(s, o)
            ;(msg.parts as any[]).push({
                id: "appended-part",
                type: "tool",
                tool: "read",
                callID: "appended-call",
                state: { status: "completed", input: {}, output: NEW_TEXT, time: { start: 8, end: 9 } },
            })
            return [msg]
        })
        assert.ok(partAtBoundary > 0, "a new part on a covered message is charged")

        // THE DISCRIMINATOR for the overhead rule: the SAME content as a wholly new message. Its
        // only difference is the per-message overhead, which a covered message has already paid.
        // Without this contrast both cases above could pass while the overhead rule was inverted.
        const toolAfter = await growthFor((s, o) => [
            oOwnOutput(s, o),
            toolMessage(s, "t2", 300, NEW_TEXT),
        ])
        assert.ok(
            toolAfter > partAtBoundary,
            "a wholly new message additionally costs the overhead a covered message already paid",
        )
    })

    it("bl — a HOLD recomputation after O establishes E, and never wears O's label", async () => {
        const { state } = await oThenDivergentEpoch()
        assert.equal(state.contextCountBasis?.origin, "overflow-projection", "PREMISE: O is current")

        // §5.2 row 5's other half, and finding B: a HOLD RE-DERIVES `anchor + growth` with the
        // epoch's own counter. It is a different producer, so it establishes — the superseded
        // "derived carries" rule tagged exactly this number `overflow-projection` and re-armed its
        // consumed reasoning.
        const messages = [assistant(state, "a1", 100, 40_000)]
        armPostManagementBaseline(state, messages, 73_151, 90)

        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "ordinary-epoch", "a HOLD is anchored E, not a descendant of O")
        assert.equal(basis?.consumedReasoning, undefined, "and it does not re-arm O's consumed reasoning")
        assert.equal(basis?.degradation, null, "nor inherit O's degradation")
    })

    it("bo — a session reinitialization clears the basis AND both use ledgers", async () => {
        const counters = await registry()
        const state = acceptedState(counters)
        markCounterUsed(state.countedProfileIds, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        markCounterUsed(state.countedProjectionBasisIds, "bytelen")
        assert.ok(state.contextCountBasis, "PREMISE: a basis is present")
        assert.equal(state.countedProfileIds.size > 0, true, "PREMISE: ordinary ledger non-empty")
        assert.equal(state.countedProjectionBasisIds.size > 0, true, "PREMISE: projection ledger non-empty")

        resetSessionState(state)

        // The wholesale `contextAwareness` replacement zeroes the count; before R3 the basis and
        // BOTH ledgers survived it, so a reinitialized session could answer a provenance question —
        // or stay silent on a first-use notice — from a conversation it no longer is.
        assert.equal(state.contextCountBasis, null, "the basis goes with the count")
        assert.equal(state.countedProfileIds.size, 0, "and the ordinary ledger is emptied")
        assert.equal(state.countedProjectionBasisIds.size, 0, "and so is the projection ledger")
    })
})

// ================================================================================================
// R10 — AN UNPROVABLE O LINEAGE IS REFUSED, NOT GUESSED AT
// ================================================================================================

describe("CP-ctx-058 R10 — a projection basis that cannot prove its currency gets no transaction", () => {
    /**
     * Writes a (possibly damaged) basis back through the REAL sole writer, then drives a successor
     * with no usable reading. Hand-built process state is precisely what the runtime check defends
     * against, so the damage is applied to a genuine O basis rather than to a fabricated one.
     */
    async function successorAfterDamage(damage: (b: any) => void) {
        const { state } = await oUnderForeignP(true)
        const basis: any = structuredClone(state.contextCountBasis)
        assert.equal(basis.origin, "overflow-projection", "PREMISE: a real O basis to damage")
        damage(basis)
        setContextCount(state, {
            count: 56_732,
            usagePct: 10,
            provenance: "derived",
            basis,
        })
        assert.equal(state.contextAwareness.lastTokenCount, 56_732, "PREMISE: the numeric base is on the state")
        const view = [toolMessage(state, "t2", 300, "later output")]
        updateContextUsage(state, testConfig(), noopLogger, view, new Set(), false)
        return { state, view }
    }

    it("bv — a missing identity is refused: no transaction, and the numeric base is NOT continued", async () => {
        const { state, view } = await successorAfterDamage((b) => delete b.projectionIdentity)
        assert.equal(
            state.overflowBoundEffects.transaction,
            undefined,
            "refusal means NO transaction — leaving a guessed one is what made the previous refusal inert",
        )
        assert.equal(
            projectOverflow(state, testConfig(), view, new Set()),
            null,
            "the null-base row, never the retained 56,732 under an unproved currency",
        )
    })

    it("bw — a missing profile on a qualified O is refused, not reinterpreted under the route", async () => {
        // Astra measured this one continuing under `claude2x1.35` — the route's arithmetic silently
        // adopted for a number it did not produce.
        const { state, view } = await successorAfterDamage((b) => {
            delete b.projectionProfile
        })
        assert.equal(state.overflowBoundEffects.transaction, undefined)
        assert.equal(projectOverflow(state, testConfig(), view, new Set()), null)
    })

    it("bw — INCOHERENT evidence is refused even though both fields are present", async () => {
        // The subtler shape: a profile AND an identity, disagreeing. Neither half is authoritative,
        // so there is nothing to continue. A presence check alone would accept this.
        const { state, view } = await successorAfterDamage((b) => {
            b.projectionIdentity = "some-other-profile-id"
        })
        assert.equal(state.overflowBoundEffects.transaction, undefined)
        assert.equal(projectOverflow(state, testConfig(), view, new Set()), null)
    })

    it("CONTROL — an UNDAMAGED qualified O still continues through the same path", async () => {
        // The confusable negative. Without it every assertion above would pass equally if the
        // continuation had simply stopped working.
        const { state, view } = await successorAfterDamage(() => {})
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "a coherent O is continued, not refused")
        assert.equal(tx.origin, "overflow-projection")
        assert.equal(tx.currency.profile?.profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId)
        assert.notEqual(projectOverflow(state, testConfig(), view, new Set()), null)
    })

    it("CONTROL — a coherent INCUMBENT O (no profile, parseable kind) continues", async () => {
        // The other coherent shape, so the rule cannot degenerate into "a profile is required".
        const { state, view } = await successorAfterDamage((b) => {
            b.projectionProfile = null
            b.projectionIdentity = "bytelen"
        })
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "an incumbent whose kind reconstructs is provable")
        assert.equal(tx.currency.identity, "bytelen")
        assert.equal(tx.currency.provenance, "continued-from-stored")
        assert.notEqual(projectOverflow(state, testConfig(), view, new Set()), null)
    })
})

// ================================================================================================
// R9 — THE STORED IDENTITY GOVERNS THE EXECUTABLE COUNTER
// ================================================================================================

describe("CP-ctx-058 R9 — a continuation prices in the arithmetic that produced its number", () => {
    const GPT_ROUTE = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: "gpt-6-astra" }
    const UNKNOWN_ROUTE = { providerId: "vendor-x", modelId: "vendor-x-model", apiModelId: null }

    /** An O writeback whose P is a DECLARED INCUMBENT (no profile — its identity IS its kind). */
    async function incumbentO(routeAtWriteback: any) {
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [
            assistant(state, "a1", 100, 40_000),
            toolMessage(state, "t1", 200, "overflow output ".repeat(6_000)),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "PREMISE: bound")
        state.contextAwareness.lastTokenCount = 45_000
        tx.base = 45_000
        // An incumbent: no profile, and an identity whose route qualifies nothing. Built through
        // the real constructor, so the incumbent kind is resolved the way production resolves it.
        tx.identity = { ...routeAtWriteback } as any
        tx.currency = projectionCurrency({ from: "route", identity: tx.identity, profile: null })
        retainedBasisInput(state, 45_000)
        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "overflow-projection", "PREMISE: O was written")
        assert.equal(basis?.projectionProfile, null, "PREMISE: O is an incumbent, carrying no profile")
        return { state, basis: basis! }
    }

    it("by — a bytelen O keeps BYTES after a switch to a qualified GPT route", async () => {
        const { state, basis } = await incumbentO(UNKNOWN_ROUTE)
        assert.equal(basis.projectionIdentity, "bytelen", "PREMISE: the stored arithmetic is bytes")

        // The session switches to a route that DOES qualify a profile. Resolving the counter from
        // the route would now answer `o200k`; resolving it from the stored identity answers bytes.
        state.modelLimitsFor = { ...GPT_ROUTE } as any
        updateContextUsage(state, testConfig(), noopLogger, [toolMessage(state, "t2", 300, "later")], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "a transaction is bound on the continuation step")
        assert.equal(tx.currency.identity, "bytelen", "the stored kind travelled onto the step")
        assert.equal(tx.currency.provenance, "continued-from-stored")
        const counter = resolveTransactionCounter(state, tx)
        assert.equal(counter.kind, "bytelen", "priced in the arithmetic that produced the number, not the route's")

        // THE INSTRUMENT RULE: the two counters must be physically distinct, or this establishes
        // nothing. Bytes and o200k give materially different counts for the same text.
        const sample = "GENUINELY NEW CONTENT ".repeat(50)
        const routeCounter = resolveOverflowTokenCounter(GPT_ROUTE)
        assert.equal(routeCounter.kind, "o200k", "PREMISE: the current route really does qualify o200k")
        assert.notEqual(
            counter.count(sample),
            routeCounter.count(sample),
            "PREMISE: the stored and route counters price the same text differently",
        )
    })

    it("bz — a scaled-Claude incumbent keeps its STORED factor, not the current config's", async () => {
        // `claude2x1.5` written, then a session whose configured factor is 1.35. Taking the factor
        // from the current config would silently re-denominate the retained number.
        const { state, basis } = await incumbentO({
            providerId: "anthropic",
            modelId: "claude-opus-5",
            anthropicTokenFactor: 1.5,
        })
        assert.equal(basis.projectionIdentity, "claude2x1.5", "PREMISE: the stored arithmetic is x1.5")

        updateContextUsage(state, testConfig(), noopLogger, [toolMessage(state, "t2", 300, "later")], new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        const counter = resolveTransactionCounter(state, tx!)
        assert.equal(counter.kind, "claude2x1.5", "the stored factor governs, not the config's 1.35")
    })

    it("CONTROL — a FRESH binding still resolves its incumbent from the current route", async () => {
        // The confusable negative. `continued-from-stored` is set only by a continuation, so a
        // fresh binding must be untouched by R9 — otherwise the fix would freeze every session to
        // whatever arithmetic it first used.
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        state.modelLimitsFor = { ...GPT_ROUTE } as any
        updateContextUsage(state, testConfig(), noopLogger, [assistant(state, "a1", 100, 40_000)], new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(
            tx.currency.provenance,
            "fresh-from-route",
            "PREMISE: nothing was carried — this currency was built from the route",
        )
    })
})

// ================================================================================================
// R8 — THE GATE COMPARES AGAINST ACTUAL E, ON BOTH BINDERS
// ================================================================================================

describe("CP-ctx-058 R8 — E for the gate is the retained ordinary epoch, never a synthetic one", () => {
    /** Drives the OVERFLOW-ONLY binder, whose `contextAwareness.enabled` is false. */
    function overflowOnly(state: SessionState, messages: WithParts[]) {
        const cfg = testConfig(false)
        preflightOverflowAccounting(state, cfg, noopLogger, messages)
        return state.overflowBoundEffects.transaction
    }

    it("bx — the overflow-only binder resolves E from the RETAINED epoch, not from the outgoing model", async () => {
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const epochIdentity = epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId
        assert.equal(epochIdentity, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "PREMISE: E is Opus")

        // The outgoing route is a DIFFERENT model from the epoch. This binder builds a synthetic
        // epoch from it — legitimately, since that is how a session with no ordinary accounting
        // obtains a P at all — and the defect was reusing that synthetic value as E.
        state.modelLimitsFor = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: "gpt-6-astra" } as any
        const messages = [assistant(state, "a1", 100, 40_000)]
        const tx = overflowOnly(state, messages)

        assert.ok(tx, "PREMISE: the overflow-only binder bound a transaction")
        assert.equal(
            tx.gateEpochIdentity,
            epochIdentity,
            "E is the retained epoch's identity — deriving it from the outgoing model compared P with itself",
        )
    })

    it("CONTROL — with the outgoing route ON the epoch's own model, E is unchanged", async () => {
        // One variable moved. Fails if E is ever sourced from the outgoing route, since here the two
        // coincide and the assertion above could pass for the wrong reason.
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const epochIdentity = epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId
        const tx = overflowOnly(state, [assistant(state, "a1", 100, 40_000)])
        assert.ok(tx)
        assert.equal(tx.gateEpochIdentity, epochIdentity)
    })

    it("both binders resolve E by the same rule for the same session", async () => {
        // The asymmetry F1 measured: identical session, identical E, two different answers. Asserted
        // as EQUALITY of the resolved identity rather than of the gate's boolean, so the case stays
        // about the resolution rule and does not silently depend on which profiles happen to differ.
        const counters = await registry()
        const a = acceptedState(counters, 50_000)
        const b = acceptedState(counters, 50_000)
        a.modelLimitsFor = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: "gpt-6-astra" } as any
        b.modelLimitsFor = { ...a.modelLimitsFor } as any

        updateContextUsage(a, testConfig(), noopLogger, [assistant(a, "a1", 100, 40_000)], new Set(), false)
        const ordinaryTx = a.overflowBoundEffects.transaction
        const overflowOnlyTx = overflowOnly(b, [assistant(b, "a1", 100, 40_000)])

        assert.ok(ordinaryTx && overflowOnlyTx, "PREMISE: both binders bound")
        assert.equal(
            overflowOnlyTx.gateEpochIdentity,
            ordinaryTx.gateEpochIdentity,
            "the two binders must not disagree about what arithmetic valued the queue",
        )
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

        // R4 — SUPERSEDED DUTY, NAMED. This case previously asserted that a refused stale
        // transaction falls back to the raw scalar (120,000). That IS the mixed basis the audit
        // measured: a base from one lineage priced by a freshly scanned counter from another. A
        // refused transaction now takes §5.2's null-base row instead, so there is no projection at
        // all. The case keeps its original subject — that a stale record is not consumed — and only
        // its expected consequence moves.
        assert.equal(
            projectOverflow(state, testConfig(), messages, new Set()),
            null,
            "a refused stale record takes the null-base row rather than reading the scalar",
        )
        assert.notEqual(
            resolveStepOverflowCounter(state, testConfig(), messages).kind,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            "and the counter falls to tier 2/3 rather than denominating this step in last step's P",
        )
    })
})

// ================================================================================================
// R11 - ONE TRANSACTION CURRENCY, ONE CONSTRUCTOR
//
// Three defects of ONE class. The transaction's currency was threaded as separate values through
// roughly ten sites, and each fix round closed one site that re-derived it from the ROUTE while
// another still did. Each case below drives its defect through the real producers.
// ================================================================================================

/** `overflow-protection.ts:64` - the growth walk's per-message overhead. */
const R11_PER_MESSAGE_OVERHEAD = 4

/** A route that qualifies o200k, so a route-derived currency is physically distinct from bytes. */
const R11_GPT_ROUTE = { providerId: "openai", modelId: "gpt-6-astra" }
/** A route that qualifies nothing and is not Claude-shaped: its declared incumbent is `bytelen`. */
const R11_UNKNOWN_ROUTE = { providerId: "vendor-x", modelId: "vendor-x-model" }
/** Claude-shaped but unqualified: its declared incumbent is `claude2x<factor>`. */
const R11_SCALED_ROUTE = { providerId: "anthropic", modelId: "claude-audit-unqualified" }

/**
 * Exactly 24 UTF-8 bytes per copy - 16 ASCII, 3 for the CJK codepoint, 4 for the emoji, 1 space -
 * so 100 copies is exactly 2,400 bytes and the expected growth is 2,404.
 *
 * The expectation is derived from the TEXT and the documented overhead constant, never from the
 * counter under test: an expectation computed through the code it checks moves with the bug.
 */
const R11_TEXT = "UNICODE PAYLOAD \u6C34\u{1F600} ".repeat(100)

/** A turn-boundary user message - what `resolveOverflowCounterIdentity` reads the route off. */
function r11TurnBoundary(
    state: SessionState,
    id: string,
    created: number,
    route: { providerId: string; modelId: string },
): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "user",
            agent: "test-agent",
            time: { created },
            model: { providerID: route.providerId, modelID: route.modelId },
        },
        parts: [{ type: "text", id: `${id}-t`, text: "go" }],
    } as unknown as WithParts
}

function r11TextMessage(state: SessionState, id: string, created: number, text: string): WithParts {
    return {
        info: { id, sessionID: state.sessionId!, role: "assistant", time: { created } },
        parts: [{ type: "text", id: `${id}-p`, text }],
    } as unknown as WithParts
}

/**
 * A declared O input denominated in a DECLARED INCUMBENT, from the real binder.
 *
 * Nothing is poked onto the transaction: the route travels on a real turn-boundary message (which
 * is what `resolveOverflowCounterIdentity` actually reads) and `modelLimitsFor` names the same
 * unqualified route, so `outgoingRequestProfile` legitimately returns null and the builder selects
 * the incumbent itself. A fixture that assigned `tx.profile`/`tx.identity` would be asserting
 * against a shape the producer never signed.
 */
async function r11IncumbentO(
    route: { providerId: string; modelId: string },
    options: { factor?: number } = {},
) {
    const counters = await registry()
    const state = acceptedState(counters, 50_000)
    const cfg = testConfig()
    if (options.factor !== undefined) {
        cfg.contextAwareness.overflowProtection.anthropicTokenFactor = options.factor
    }
    // E stays the session's Opus epoch; only the OUTGOING route moves.
    assert.equal(
        epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId,
        CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        "PREMISE: E is Opus",
    )
    state.modelLimitsFor = { ...route, apiModelId: null } as any
    const user = r11TurnBoundary(state, "u1", 50, route)
    const tool = toolMessage(state, "t1", 200, "declared retained tool result")
    const messages = [user, assistant(state, "a1", 100, 40_000), tool]
    assert.equal(
        resolveOverflowCounterIdentity(cfg, messages).modelId,
        route.modelId,
        "PREMISE: the view's turn-boundary message really does carry the route under test",
    )

    updateContextUsage(state, cfg, noopLogger, messages, new Set(), false)
    const tx = state.overflowBoundEffects.transaction
    assert.ok(tx, "PREMISE: a transaction is bound")
    state.contextAwareness.lastTokenCount = 45_000
    tx.base = 45_000
    retainedBasisInput(state, 45_000, [
        coveredInput(state, "u1-t", "text", ["go"]),
        coveredInput(state, "t1-p", "tool", ["{}", "declared retained tool result"]),
    ])
    const basis = state.contextCountBasis
    assert.equal(basis?.origin, "overflow-projection", "PREMISE: O is on the state")
    assert.equal(basis?.projectionProfile, null, "PREMISE: O is an INCUMBENT - it carries no profile")
    return { state, cfg, basis: basis!, user, tool }
}

describe("CP-ctx-058 R11 cb - a writeback records the transaction's currency, never the route", () => {
    it("a SECOND O writeback keeps bytes, so the third transform prices 2,404 and not 605", async () => {
        const { state, cfg, basis, user, tool } = await r11IncumbentO(R11_UNKNOWN_ROUTE)
        assert.equal(basis.projectionIdentity, "bytelen", "PREMISE: the first O is denominated in BYTES")

        // The session switches to a route that DOES qualify a different arithmetic. R9 already keeps
        // EXECUTION in bytes; what this case is about is what the next writeback RECORDS.
        state.modelLimitsFor = { ...R11_GPT_ROUTE, apiModelId: null } as any
        ;(user.info as any).model = {
            providerID: R11_GPT_ROUTE.providerId,
            modelID: R11_GPT_ROUTE.modelId,
        }
        const view2 = [user, tool]
        assert.equal(
            resolveOverflowTokenCounter(resolveOverflowCounterIdentity(cfg, view2)).kind,
            "o200k",
            "PREMISE: the CURRENT route resolves a genuinely different arithmetic",
        )

        updateContextUsage(state, cfg, noopLogger, view2, new Set(), false)
        const tx2 = state.overflowBoundEffects.transaction
        assert.ok(tx2, "PREMISE: the continuation bound a transaction")
        assert.equal(
            resolveTransactionCounter(state, tx2).kind,
            "bytelen",
            "PREMISE: R9 - the step EXECUTES in the stored arithmetic",
        )

        retainedBasisInput(state, 45_000, state.contextCountBasis!.coveredParts ?? null)
        const basis2 = state.contextCountBasis
        assert.equal(basis2?.origin, "overflow-projection", "PREMISE: the second writeback landed")
        assert.equal(
            basis2?.projectionIdentity,
            "bytelen",
            "the writeback records the currency that PRICED the number - reconstructing it from the current route relabels the value",
        )

        // And the consequence the relabelling produces one transform later.
        const growth = r11TextMessage(state, "m3", 400, R11_TEXT)
        const view3 = [user, tool, growth]
        updateContextUsage(state, cfg, noopLogger, view3, new Set(), false)
        const projection = projectOverflow(state, cfg, view3, new Set())
        assert.ok(projection, "PREMISE: the third transform projects")

        const bytesPrice = Buffer.byteLength(R11_TEXT, "utf8") + R11_PER_MESSAGE_OVERHEAD
        const routePrice =
            resolveOverflowTokenCounter(resolveOverflowCounterIdentity(cfg, view3)).count(R11_TEXT) +
            R11_PER_MESSAGE_OVERHEAD
        assert.equal(bytesPrice, 2_404, "PREMISE: the payload is exactly 2,400 bytes")
        assert.notEqual(bytesPrice, routePrice, "PREMISE: the two arithmetics price this text differently")
        assert.equal(
            projection.components.postReadingGrowth,
            bytesPrice,
            "growth is priced in the arithmetic the retained value is denominated in",
        )
    })

    it("CONTROL - a QUALIFIED continuation already records its own profile, isolating the incumbent arm", async () => {
        // The confusable negative that bounds the defect. `projectionArithmeticIdentity` returns
        // `profile.profileId` when a profile is present, so the qualified arm was never
        // route-derived - only the incumbent arm was. Without this the fix could be mistaken for a
        // change to both.
        const { state, messages } = await oUnderForeignP(true)
        assert.equal(
            state.contextCountBasis?.projectionIdentity,
            O200K_BODY_COUNTER_DESCRIPTOR.profileId,
            "a qualified O records its own profile id",
        )

        state.modelLimitsFor = { ...IDENTITY } as any
        const view2 = [messages[1]!]
        updateContextUsage(state, testConfig(), noopLogger, view2, new Set(), false)
        const tx2 = state.overflowBoundEffects.transaction
        assert.ok(tx2, "PREMISE: the qualified O continued")
        retainedBasisInput(state, 45_000, state.contextCountBasis!.coveredParts ?? null)
        assert.equal(
            state.contextCountBasis?.projectionIdentity,
            O200K_BODY_COUNTER_DESCRIPTOR.profileId,
            "and its second writeback still records o200k, under an Opus route",
        )
    })
})

describe("CP-ctx-058 R11 cc/cd - what the writer stores, the reader accepts", () => {
    it("a factor-1 incumbent O is PROVABLE and continues in unscaled legacy arithmetic", async () => {
        const { state, cfg, basis, user, tool } = await r11IncumbentO(R11_SCALED_ROUTE, { factor: 1 })

        assert.equal(basis.basisId, "claude2x1", "PREMISE: the EXECUTED counter's kind carries the factor")
        assert.equal(
            basis.projectionIdentity,
            LEGACY_BODY_PROFILE_ID,
            "PREMISE: B8 - a factor of exactly 1 IS unscaled legacy arithmetic, and is normalized to it",
        )
        assert.equal(
            isProvableProjectionBasis(basis),
            true,
            "the identity this module EMITS must be one it can PARSE - a writer and reader that disagree refuse valid lineage",
        )

        // A fresh binding on this route would now answer `claude2x1.35`, so the two sources diverge.
        cfg.contextAwareness.overflowProtection.anthropicTokenFactor = 1.35
        const view2 = [user, tool]
        updateContextUsage(state, cfg, noopLogger, view2, new Set(), false)
        const tx2 = state.overflowBoundEffects.transaction
        assert.ok(tx2, "a coherent factor-1 lineage CONTINUES rather than being refused")
        assert.notEqual(
            projectOverflow(state, cfg, view2, new Set()),
            null,
            "and the projection is produced, not declined",
        )
        assert.equal(
            resolveTransactionCounter(state, tx2).kind,
            "claude2",
            "reconstructed as the unscaled legacy arithmetic it is, not as the current config's 1.35",
        )
    })

    it("CONTROL - a scaled incumbent is NOT collapsed onto legacy", async () => {
        // The other direction of the same rule. If normalization over-reached, `claude2x1.5` would
        // also become unscaled legacy and the stored factor would be lost.
        const { basis } = await r11IncumbentO(R11_SCALED_ROUTE, { factor: 1.5 })
        assert.equal(basis.projectionIdentity, "claude2x1.5", "a real factor stays its own currency")
        assert.equal(isProvableProjectionBasis(basis), true)
    })
})

describe("CP-ctx-058 R11 ca - a refusal is THIS transform's decision, not a standing condition", () => {
    /** Produces a refusal on the OVERFLOW-ONLY binder and leaves the session there. */
    async function refusedOverflowOnly() {
        const { state } = await oUnderForeignP(true)
        const damaged: any = structuredClone(state.contextCountBasis)
        assert.equal(damaged.origin, "overflow-projection", "PREMISE: a real O basis to damage")
        delete damaged.projectionIdentity
        setContextCount(state, {
            count: 56_732,
            usagePct: 10,
            provenance: "derived",
            basis: damaged,
        })
        const cfg = testConfig(false)
        preflightOverflowAccounting(state, cfg, noopLogger, [toolMessage(state, "t2", 300, "later")])
        assert.equal(
            state.overflowBoundEffects.projectionRefused,
            true,
            "PREMISE: this transform refused an unprovable lineage",
        )
        assert.equal(state.overflowBoundEffects.transaction, undefined, "PREMISE: and bound nothing")
        return { state, cfg }
    }

    it("a genuine reading on the NEXT overflow-only transform binds and projects normally", async () => {
        const { state, cfg } = await refusedOverflowOnly()
        const withReading = [assistant(state, "a9", 900, 12_010)]
        preflightOverflowAccounting(state, cfg, noopLogger, withReading)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "a valid new transaction is bound")
        assert.equal(tx.base, 12_010, "on the reading this transform actually took")
        assert.notEqual(
            state.overflowBoundEffects.projectionRefused,
            true,
            "the PREVIOUS transform's refusal is not this transform's decision",
        )
        assert.notEqual(
            projectOverflow(state, cfg, withReading, new Set()),
            null,
            "so the transport floor projects again rather than staying blind",
        )
    })

    it("an armed post-management baseline on the NEXT overflow-only transform likewise recovers", async () => {
        const { state, cfg } = await refusedOverflowOnly()
        const view = [toolMessage(state, "t3", 400, "later")]
        armPostManagementBaseline(state, view, 45_000, 5)
        assert.equal(
            state.contextAwareness.lastTokenCount,
            45_000,
            "PREMISE: the baseline replaced the value, ending the overflow lineage",
        )

        preflightOverflowAccounting(state, cfg, noopLogger, view)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx, "a valid new transaction is bound")
        assert.equal(tx.base, 45_000)
        assert.notEqual(state.overflowBoundEffects.projectionRefused, true)
        assert.notEqual(projectOverflow(state, cfg, view, new Set()), null)
    })

    it("CONTROL - a refusal that is STILL this transform's decision continues to refuse", async () => {
        // The confusable negative: clearing the flag per transform must not make refusal inert. The
        // same damaged lineage, re-presented with no new evidence, refuses again.
        const { state, cfg } = await refusedOverflowOnly()
        const view = [toolMessage(state, "t4", 500, "later still")]
        preflightOverflowAccounting(state, cfg, noopLogger, view)
        assert.equal(state.overflowBoundEffects.projectionRefused, true, "still unprovable, so still refused")
        assert.equal(state.overflowBoundEffects.transaction, undefined)
        assert.equal(projectOverflow(state, cfg, view, new Set()), null)
    })
})

/** `PER_MESSAGE_OVERHEAD` — `overflow-protection.ts:64`. Named here so the identity below reads. */
const PER_MESSAGE_OVERHEAD = 4

describe("CP-ctx-058 ii-b-2 — a covered part is charged for what its FORM has changed by", () => {
    /**
     * One message, ONE part, covered by O — which is what makes the identity below exact. With a
     * single part the uncovered projection is `price(form) + PER_MESSAGE_OVERHEAD`, and the covered
     * one is the change term alone, because a message holding a covered part has already paid its
     * overhead. So the two runs differ by exactly the two quantities under test.
     */
    const coverageCase = async (mutate: (part: any) => void) => {
        const { state, messages: oView } = await oThenDivergentEpoch()
        const priced = state.contextCountBasis?.coveredParts?.find((c) => c.id === "t1-p")
        assert.ok(
            priced && priced.tokens !== null && priced.tokens > 0,
            "PREMISE: the writeback PRICED this part, so a difference against it is meaningful",
        )
        const msg = oView[1]!
        mutate((msg.parts as any[])[0])

        updateContextUsage(state, testConfig(), noopLogger, [msg], new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx?.coveredParts?.length, "PREMISE: the continuation carried coverage onto this step")

        const growth = () =>
            projectOverflow(state, testConfig(), [msg], new Set())!.components.postReadingGrowth
        const covered = growth()
        // The SAME view with coverage removed — the part charged in full, as a wholly new one.
        tx.coveredParts = null
        const uncovered = growth()
        return { priced: priced.tokens!, covered, uncovered }
    }

    it("UNCHANGED — a covered part whose form is identical is still charged nothing", async () => {
        const { priced, covered, uncovered } = await coverageCase(() => {})
        assert.equal(covered, 0, "R7's property survives: O's own content is not charged twice")
        // Cross-validates the RECORD against the WALK: the price the writeback stored is the same
        // measurement the walk makes of that form. Without this the two could drift apart and every
        // difference below would be measured against a number nothing else agrees with.
        assert.equal(
            priced,
            uncovered - PER_MESSAGE_OVERHEAD,
            "the stored price IS the walk's own price for this form",
        )
    })

    it("ck — a covered part that GREW is charged `current − priced`, not zero and not its whole body", async () => {
        // Astra's measured shape: a distill growing 2 → 30,011 left base and projection unchanged,
        // omitting 30,009. Identity-only coverage skipped it; this charges exactly the difference.
        const { priced, covered, uncovered } = await coverageCase((part) => {
            part.state.output = `${part.state.output}${" GROWN BY DISTILLATION".repeat(4_000)}`
        })
        const expected = uncovered - PER_MESSAGE_OVERHEAD - priced
        assert.ok(expected > 0, "PREMISE: the form genuinely grew")
        assert.equal(covered, expected, "the charge is the DIFFERENCE against the priced form")
        // THE DISCRIMINATOR between this rule and the conservative whole-after-body fallback: those
        // two agree whenever `priced` is small, so without a large priced form the case cannot tell
        // them apart. `priced` is the withheld notice here, so assert the gap is real and non-trivial.
        assert.notEqual(
            covered,
            uncovered - PER_MESSAGE_OVERHEAD,
            "and NOT the whole after-body, which is the failed-price fallback, not this path",
        )
        // And it is not the per-message overhead returning either: a covered message has paid it.
        assert.ok(covered < uncovered, "a covered grown part costs strictly less than a new one")
    })

    it("ck — a covered part that SHRANK yields a NEGATIVE charge, because the base still holds its larger form", async () => {
        // The signed half. Clamping here would keep projecting mass the request no longer carries
        // and go on withholding against capacity that is genuinely free.
        const { priced, covered, uncovered } = await coverageCase((part) => {
            part.state.output = "x"
        })
        const expected = uncovered - PER_MESSAGE_OVERHEAD - priced
        assert.ok(expected < 0, "PREMISE: the form genuinely shrank")
        assert.equal(covered, expected, "the same identity, signed")
        assert.ok(covered < 0, "a shrinking covered part REDUCES the projection")
    })

    it("a covered part whose price FAILED falls back to the whole presented after-body (§5.4)", async () => {
        // §5.4's growth row: with no usable price on one side, charge the complete presented AFTER
        // body rather than a difference that would be part measurement and part estimate.
        const { state, messages: oView } = await oThenDivergentEpoch()
        const basis: any = state.contextCountBasis
        const record = basis.coveredParts.find((c: any) => c.id === "t1-p")
        assert.ok(record.tokens !== null, "PREMISE: it priced successfully, so nulling it is the variable")
        record.tokens = null
        record.mediaTokens = null

        const msg = oView[1]!
        ;(msg.parts as any[])[0].state.output = "REWRITTEN ENTIRELY ".repeat(2_000)
        updateContextUsage(state, testConfig(), noopLogger, [msg], new Set(), false)
        const tx = state.overflowBoundEffects.transaction!
        const covered = projectOverflow(state, testConfig(), [msg], new Set())!.components
            .postReadingGrowth
        tx.coveredParts = null
        const uncovered = projectOverflow(state, testConfig(), [msg], new Set())!.components
            .postReadingGrowth
        assert.equal(
            covered,
            uncovered - PER_MESSAGE_OVERHEAD,
            "the whole after-body, without the overhead a covered message already paid",
        )
        assert.ok(covered > 0, "PREMISE: the fallback charged something rather than degrading to zero")
    })
})

describe("CP-ctx-058 ii-b-2 — the unbound rule refuses a BOUND-WRITTEN O, and only that", () => {
    /**
     * The unbound path: no transaction, no bound identity, a retained O scalar, tier 3's fresh scan.
     * Reached in production by an enabled-but-UNENROLLED session — `updateContextUsage` returns at
     * its enrolment guard without binding, `preflightOverflowAccounting` returns immediately because
     * `contextAwareness.enabled` is true, and `projectOverflow` has no enrolment guard at all.
     */
    const unboundWithRetainedO = async (writtenByBoundTransform: boolean) => {
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [toolMessage(state, "t1", 200, "overflow output ".repeat(6_000))]

        let transaction: any = undefined
        if (writtenByBoundTransform) {
            updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
            transaction = state.overflowBoundEffects.transaction
            assert.ok(transaction, "PREMISE: a transaction was bound to PRICE the O")
            // The retained metadata primitive changes origin. No current Native caller
            // of this old writeback sequence is claimed by this component input.
            recordProjectionWriteback(transaction)
        }
        setContextCount(state, {
            count: 45_000,
            usagePct: 90,
            provenance: "derived",
            basis: projectionWritebackBasis(transaction, 0, state.ordinaryCounterEpoch, null),
        } as any)

        // NOW make the successor unbound: no transaction, no bound identity, nothing marked stale.
        state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 0 } as any
        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "overflow-projection", "PREMISE: the retained scalar IS an O")
        assert.equal(
            basis?.projectionIdentity !== null && basis?.projectionIdentity !== undefined,
            writtenByBoundTransform,
            "PREMISE: the recorded identity is exactly what separates the two populations",
        )
        assert.equal(state.contextAwareness.lastTokenCount, 45_000, "PREMISE: the scalar is readable")
        return { state, messages }
    }

    it("cl — an O a BOUND transform priced is REFUSED on the unbound path", async () => {
        // Astra's measured harm: a 23,129 o200k value read back under a freshly scanned `bytelen`.
        // The currency it was priced in is recorded and this step cannot prove it still resolves it.
        const { state, messages } = await unboundWithRetainedO(true)
        assert.equal(
            projectOverflow(state, testConfig(), messages, new Set()),
            null,
            "a recorded currency the unbound path cannot honour refuses rather than mixes bases",
        )
    })

    it("CONTROL — an O the UNBOUND world priced is ADMITTED, so overflow's own recovery still projects", async () => {
        // The confusable negative, and the reason the projection-origin arm alone was over-reach:
        // it cost 3 leaves, all of them overflow RE-WITHHOLDING after overflow's own writeback. This
        // O carries no recorded identity because no transaction priced it — it came from the same
        // freshly scanned world this step stands in, which is R4's preserved pre-L5a behaviour.
        const { state, messages } = await unboundWithRetainedO(false)
        const projection = projectOverflow(state, testConfig(), messages, new Set())
        assert.ok(
            projection !== null,
            "refusing this would blind the transport floor on every unenrolled session",
        )
        assert.ok(projection.projected > 45_000, "and it projects from the retained O, not from nothing")
    })

    it("ii-b-2 — a continuation takes NO synchronous fallback (§7.35 NOT-BUILT 2)", async () => {
        // R9's preparation source. The retained O basis's profile must be resolvable from what the
        // registry already PREPARED; if the continuation reaches it through the synchronous bounded
        // fallback instead, the counts are still right and the provenance is wrong — the exact L2b
        // defect that made eleven green suites value against real artifact bytes. An empty
        // fallback log is the guard that discriminates it, because the fallback path returns a
        // usable counter rather than an error.
        const { state } = await oThenDivergentEpoch()
        const fallbacks = () => [...(state.ordinaryCounters as any).synchronousFallbacks()]
        // THE DELTA, not the absolute log. Measuring absolutely would fold in whatever the FIXTURE's
        // own setup did, so a clean result would be a statement about `acceptedState` rather than
        // about the continuation. The delta isolates the claim to the path under test.
        const before = fallbacks()
        const view = [toolMessage(state, "t2", 300, "later output")]
        updateContextUsage(state, testConfig(), noopLogger, view, new Set(), false)
        const tx = state.overflowBoundEffects.transaction!
        assert.equal(tx.origin, "overflow-projection", "PREMISE: this step actually continues O")
        // Resolve the executable counter — the step that would take a fallback if one were needed.
        assert.ok(resolveTransactionCounter(state, tx), "PREMISE: a counter was actually resolved")
        const after = fallbacks()
        assert.equal(
            after.length,
            before.length,
            `the continuation resolved its profile from prepared state, never through the bounded fallback (new entries: ${JSON.stringify(after.slice(before.length))})`,
        )
    })

    it("ii-b-2 — qualified O under a DIFFERENT qualified route keeps O's arithmetic (§7.35 NOT-BUILT 5)", async () => {
        // R9 built bytelen→GPT and the scaled-Claude factor; qualified→qualified was the untested
        // arm. Here O is o200k and the session's epoch/route is Opus — two QUALIFIED profiles, so
        // neither side is an incumbent fallback and the continuation must still spend O's.
        const { state, epochProfileId } = await oUnderForeignP(true)
        const view = [toolMessage(state, "t2", 300, "later output")]
        updateContextUsage(state, testConfig(), noopLogger, view, new Set(), false)
        const tx = state.overflowBoundEffects.transaction!
        assert.equal(
            tx.currency.profile?.profileId,
            O200K_BODY_COUNTER_DESCRIPTOR.profileId,
            "P stays O's qualified profile",
        )
        assert.notEqual(tx.currency.profile?.profileId, epochProfileId, "PREMISE: the two differ")
        const counter = resolveTransactionCounter(state, tx)
        const opus = resolveTransactionCounter(state, {
            ...tx,
            currency: projectionCurrency({
                from: "route",
                identity: tx.identity,
                profile: { ...CLAUDE_UTOK_V5_OPUS_DESCRIPTOR },
            }),
        } as any)
        // PHYSICALLY DISTINCT, asserted rather than assumed: if the two qualified profiles happened
        // to count identically, "it kept O's arithmetic" would be unfalsifiable here.
        const probe = "qualified-vs-qualified ".repeat(200)
        assert.notEqual(
            counter.count(probe),
            opus.count(probe),
            "PREMISE: the two qualified arithmetics genuinely differ on this text",
        )
    })

    it("ii-b-2 — an UNAVAILABLE engine degrades truthfully and carries (§7.35 NOT-BUILT 3)", async () => {
        // §5.4's identity row: a degraded result says `bytelen-degraded-from-<profileId>` and does
        // NOT rewrite the base or pretend P was something else. "Metadata readability is not
        // executable availability" (§5.3 step 7) — the profile parses, the engine will not resolve.
        const { state } = await oThenDivergentEpoch()
        const basis: any = state.contextCountBasis
        assert.ok(basis.projectionIdentity, "PREMISE: O names a qualified profile")
        // Metadata intact, engine absent — which is the distinction §5.3 step 7 insists on. The
        // descriptor is well formed and its id still matches the stored identity, so the lineage
        // remains PROVABLE; what the registry cannot do is produce an executable counter for it.
        // Fabricated rather than achieved by mutating the registry: it is frozen, and freezing is
        // the correct design — a test that could reassign `resolveDescriptor` would also be a test
        // that could silently reassign it somewhere it mattered.
        const storedId = "unavailable-engine-profile"
        // O's OWN recorded degradation, captured before the profile is swapped — the two are
        // different facts and the case below turns on their staying different.
        const carriedStatus = basis.degradation?.status
        assert.ok(carriedStatus, "PREMISE: O already carries a degradation of its own")
        basis.projectionProfile = { ...O200K_BODY_COUNTER_DESCRIPTOR, profileId: storedId }
        basis.projectionIdentity = storedId
        assert.equal(
            (state.ordinaryCounters as any).resolveDescriptor(basis.projectionProfile),
            null,
            "PREMISE: the registry genuinely cannot resolve this descriptor to an engine",
        )

        const view = [toolMessage(state, "t2", 300, "later output")]
        updateContextUsage(state, testConfig(), noopLogger, view, new Set(), false)
        const tx = state.overflowBoundEffects.transaction!
        const baseBefore = tx.base
        const counter = resolveTransactionCounter(state, tx)
        assert.equal(
            counter.kind,
            `bytelen-degraded-from-${storedId}`,
            "the label names the profile it degraded FROM, so no number from X reports as Y",
        )
        assert.equal(tx.base, baseBefore, "the BASE is untouched — degradation is a term, not a rebase")
        assert.equal(
            tx.currency.profile?.profileId,
            storedId,
            "and P itself is unchanged: the label reports the calculation, not a new currency",
        )
        // CARRIED, and carried UNCHANGED. O's own degradation names the profile O was denominated
        // in; the unavailable-engine degradation above names the profile this step could not
        // execute. Recording either over the other would report a number from X as Y, which is
        // exactly what §5.4's identity row forbids.
        assert.equal(
            tx.degradation?.status,
            carriedStatus,
            "O's recorded degradation travels onto the transaction every §5.4 consumer reads",
        )
        assert.notEqual(
            carriedStatus,
            counter.kind,
            "PREMISE: the two degradations are distinct facts, so neither can be masking the other",
        )
    })
})

describe("CP-ctx-058 ii-b-2 — the staged queue's basis and the gate's E (§7.35 NOT-BUILT 4)", () => {
    /**
     * R8's unasserted premise. The gate compares P against `gateEpochIdentity` — E as resolved from
     * the session's retained ordinary epoch — and then admits or retains the QUEUE. That comparison
     * is only meaningful if the queue was itself valued in that same epoch, which nothing asserted.
     *
     * ⚠ SCOPE, STATED. This drives the real guard over `state.stagedOps`, and the ops carry the
     * epoch the stager records. It does NOT re-prove that the stager records it — that is
     * `stagedOps`' own contract, covered by the staging suites. What is proved here is the
     * relationship the gate depends on, and its refusal when the two diverge.
     */
    const withQueueAt = async (opEpoch: (sessionEpoch: string | null) => string | null) => {
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [toolMessage(state, "t1", 200, "overflow output ".repeat(6_000))]
        state.stagedOps = [{ counterEpoch: opEpoch(state.ordinaryCounterEpoch) }] as any
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        return { state, tx: state.overflowBoundEffects.transaction! }
    }

    it("the queue's recorded basis IS the epoch the gate resolves E from", async () => {
        const { state, tx } = await withQueueAt((e) => e)
        assert.ok(state.ordinaryCounterEpoch, "PREMISE: the session has a retained epoch")
        assert.equal(
            hasStaleOrdinaryEpochOperation(state),
            false,
            "the staged op's basis agrees with the session epoch",
        )
        assert.equal(
            tx.gateEpochIdentity,
            epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId,
            "and the gate's E is resolved from that same epoch, so P vs E compares like with like",
        )
    })

    it("E1 → E2 is already REFUSED, so a queue valued in a retired epoch cannot install", async () => {
        // The confusable negative, turning on one variable: the queue's recorded epoch alone.
        const { state, tx } = await withQueueAt(() => "epoch-E1-retired")
        assert.notEqual(state.ordinaryCounterEpoch, "epoch-E1-retired", "PREMISE: E1 != E2")
        assert.equal(
            hasStaleOrdinaryEpochOperation(state),
            true,
            "the guard `hooks.ts:401` consults declines auto-apply for a queue valued in another epoch",
        )
        // And the gate's own E is unaffected — the two mechanisms are independent refusals, which
        // is why E1→E2 needed asserting separately rather than being read off `requiresPValuation`.
        assert.equal(
            tx.gateEpochIdentity,
            epochBodyDescriptor(state.ordinaryCounterEpoch)?.profileId,
            "E still names the CURRENT epoch; staleness is the queue's property, not E's",
        )
    })
})

describe("CP-ctx-058 ii-b-2 — T6: the basis and the transaction are PROCESS-ONLY, by the real writer", () => {
    it("the real persistence writer emits neither coverage nor the bound transaction", async () => {
        // Stronger than the source grep beside it, and deliberately so: a grep asserts a SYMBOL is
        // absent from the retained source files, while this drives the actual producer and asserts the VALUE is
        // absent from what it emits. §5.6's obligation is about writer output ("Do not infer
        // old-reader compatibility merely from an unchanged version; test actual writer output").
        const { state } = await oThenDivergentEpoch()
        assert.ok(
            state.contextCountBasis?.coveredParts?.length,
            "PREMISE: this state genuinely carries per-part coverage to lose",
        )
        assert.ok(state.overflowBoundEffects.transaction, "PREMISE: and a bound transaction")

        const emitted = JSON.stringify(snapshotPersistedSessionState(state))
        assert.equal(emitted.includes("coveredParts"), false, "coverage is process-only")
        assert.equal(emitted.includes("contextCountBasis"), false, "the retained basis is process-only")
        assert.equal(
            emitted.includes("overflowBoundEffects"),
            false,
            "and so is the per-transform transaction — no sidecar-version increment is forced",
        )
        // POSITIVE CONTROL that fires on the SAME emitted bytes: without it, "absent" and "the
        // writer emitted nothing" are the same result.
        assert.ok(
            emitted.includes("ordinaryCounterEpoch"),
            "CONTROL: a genuinely persisted field IS present, so the scan could have found the others",
        )
    })

    it("reinitialization clears both, so nothing survives into a reused session", async () => {
        // The `{clear}` half. Fork is covered by construction rather than by a fixture: `remapForkedState`
        // consumes a PERSISTED state, and the case above establishes these fields never reach one —
        // so there is no fork input that could carry them, which is a stronger statement than a
        // fork fixture asserting they came out empty.
        const { state } = await oThenDivergentEpoch()
        assert.ok(state.contextCountBasis && state.overflowBoundEffects.transaction, "PREMISE: both set")
        resetSessionState(state)
        assert.equal(state.contextCountBasis, null, "the retained basis is cleared, not carried")
        assert.equal(state.overflowBoundEffects.transaction, undefined, "and the transaction with it")
        assert.equal(
            state.overflowBoundEffects.projectionRefused,
            undefined,
            "and no refusal decision outlives the session it was made in",
        )
    })
})

describe("CP-ctx-058 ii-b-2 — the unbound rule's scope", () => {
    it("an ordinary-epoch scalar on the unbound path is untouched by this rule", async () => {
        // Scope. The rule is about a PROJECTION origin; an ordinary scalar continuing under a fresh
        // scan is pre-L5a behaviour L5a asserted byte-identical and this landing does not revisit.
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [toolMessage(state, "t1", 200, "overflow output ".repeat(6_000))]
        state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 0 } as any
        assert.notEqual(
            state.contextCountBasis?.origin,
            "overflow-projection",
            "PREMISE: this scalar is ordinary, not an O",
        )
        assert.ok(projectOverflow(state, testConfig(), messages, new Set()) !== null)
    })
})
