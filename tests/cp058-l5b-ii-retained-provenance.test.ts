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
 * fu1 F5 — THE O-ORIGIN HALF OF THIS SUITE IS RETIRED (v1-only). Most of these cases drove a
 * retained `overflow-projection` basis (an "O value": the figure v1's overflow writeback wrote) into
 * its consumers — the §5.2 row 5 continuation, its refusal (R10), the stored-currency executable
 * counter (R9/R11), per-part coverage (R7/ii-b-2) and the unbound rule. Nothing on 3.x writes an O
 * value: its writer left `lib` with v1's tier zero (necessity N4) and lived on only as the test
 * fixture `tests/overflow-writeback-fixture.ts`, now deleted. fu1 F5 removed the consumers and
 * narrowed `setContextCount`'s disposition so no caller can install one. Canonical v1 keeps every
 * retired case; each is named below where it stood. The cases that test a non-O behaviour stay,
 * three of them PORTED to seed their predecessor through the 3.x writer instead of an O basis.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { O200K_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/o200k-body-counter.js"
import { GUARDED_STRUCTURE_REVISION } from "../lib/accounting/removal-guard.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { markCounterUsed } from "../lib/accounting/basis-notice.js"
import { buildOrdinaryCounterEpoch, hasStaleOrdinaryEpochOperation } from "../lib/state/ordinary-counter-epoch.js"
import { setContextCount } from "../lib/state/context-count.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { updateContextUsage } from "../lib/hooks.js"
import { projectOverflow, resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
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

/**
 * fu1 F5 PORT — a DEGRADED predecessor, seeded through the sole writer by the one 3.x producer of a
 * carried degradation: a derived HOLD whose removal guard degraded (`context-count.ts`'s establish
 * arm). The three ported cases below used a hand-built O basis for this; their subject was never the
 * O origin but what establish and carry do to whatever basis precedes them.
 */
function seedDegradedPredecessor(state: SessionState, count = 90_000) {
    setContextCount(state, {
        count,
        usagePct: 9,
        provenance: "derived",
        basis: {
            kind: "establish",
            removalGuard: { structureRevision: GUARDED_STRUCTURE_REVISION, degraded: true },
        },
    })
    const basis = state.contextCountBasis
    assert.equal(basis?.origin, "ordinary-epoch", "PREMISE: the seed is a derived value")
    assert.ok(basis?.degradation, "PREMISE: and it carries a degradation that a successor could inherit")
    return basis!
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
        // fu1 F5 PORT: the predecessor was a hand-built degraded O basis; it is now the degraded
        // HOLD `seedDegradedPredecessor` writes. The O-only assertion (O's consumed reasoning does
        // not survive) retires with the field.
        const counters = await registry()
        const state = acceptedState(counters)
        seedDegradedPredecessor(state)

        setContextCount(state, {
            count: 100_000,
            usagePct: 10,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        const basis = state.contextCountBasis
        assert.equal(basis?.origin, "provider-measured", "a genuine reading establishes, not borrows")
        assert.equal(basis?.degradation, null, "and the carried degradation ends at that boundary")
        assert.equal(basis?.basisId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
    })

    it("a DERIVED successor carries its predecessor's basis WHOLE, scope included", async () => {
        // fu1 F5 PORT: the predecessor was a hand-built O basis with a foreign scope; it is now the
        // degraded HOLD, and the session's epoch is MOVED before the carry so a rebuild would record
        // a different scope — the discrimination the foreign scope supplied before.
        const counters = await registry()
        const state = acceptedState(counters)
        const before = seedDegradedPredecessor(state)
        const scopeAtSeed = before.countedScope
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(IDENTITY, O200K_BODY_COUNTER_DESCRIPTOR as any)
        assert.notEqual(state.ordinaryCounterEpoch, scopeAtSeed, "PREMISE: a rebuild would record a different scope")

        setContextCount(state, {
            count: 88_000,
            usagePct: 9,
            provenance: "derived",
            // R1 — models PREFLIGHT, the one producer that legitimately carries: it subtracts a
            // delta it just applied, in the value's own currency, contributing no new arithmetic.
            basis: { kind: "carry" },
        })
        const after = state.contextCountBasis
        assert.equal(after?.origin, "ordinary-epoch")
        assert.equal(after?.basisId, before.basisId)
        // ⚠ THE SCOPE IS THE SUBTLE HALF. Refreshing it to today's epoch would leave the value
        // claiming a scope that never produced it.
        assert.equal(after?.countedScope, scopeAtSeed)
        assert.equal(after?.degradation?.status, before.degradation?.status)
        assert.deepEqual(after, before, "carried whole, not rebuilt field by field")
    })

    it("arming a post-management BASELINE establishes, ending the carry (§5.3 step 6's second clause)", async () => {
        // fu1 F5 PORT: the predecessor was a hand-built degraded O basis; it is now the degraded
        // HOLD. A carry would keep its degradation, so its absence is what shows the arm replaced
        // the value. The O-only assertion (no consumed reasoning) retires with the field.
        const counters = await registry()
        const state = acceptedState(counters)
        const before = seedDegradedPredecessor(state)

        const messages = [assistant(state, "a1", 100, 80_000)]
        armPostManagementBaseline(state, messages, 40_000, 4)

        const basis = state.contextCountBasis
        assert.notStrictEqual(basis, before, "PREMISE: the arm wrote a new basis")
        assert.equal(basis?.origin, "ordinary-epoch", "a baseline replaces the value, so it re-establishes")
        assert.equal(basis?.degradation, null, "the carried degradation does not outlive it")
    })
})

// RETIRED (v1-only): describe "CP-ctx-058 discriminator 4 - O origin continues, then yields to real
// evidence" (3 cases: "the basis constructor records bound P, counted scope and declared consumed
// reasoning", "a derived successor with NO fresh reading keeps O's basis and does not re-consume
// reasoning", "a genuine NEW reading establishes without borrowing the O label"). Each wrote an O
// basis through the v1 writeback fixture and followed it across transforms; 3.x writes no O value
// (fu1 F5). The non-O half — a measured reading establishes — is the first case above.

describe("CP-ctx-058 R1/R2/R3 fixes — provenance by producer", () => {
    // RETIRED (v1-only): "br/bs - the successor binds P from O's carried IDENTITY, never from the
    // scope", "bs - E comes from the epoch bound THIS step, not from O's recorded counted scope",
    // "CONTROL - when O's P IS the epoch's profile, the same path reports P == E", "bn - O's
    // degradation reaches the successor's TRANSACTION, not just the basis", "bm/bt/bu - O coverage
    // is per PART, so genuinely new content is charged exactly once" and "bl - a HOLD recomputation
    // after O establishes E, and never wears O's label", with their `oUnderForeignP` fixture. Each
    // continued a retained O basis through `applyRetainedOverflowContinuation`, which fu1 F5 removed
    // with the O basis itself. bl's non-O property — a HOLD arm establishes E — is the baseline case
    // above.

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

// RETIRED (v1-only): describe "CP-ctx-058 R10 - a projection basis that cannot prove its currency
// gets no transaction" (5 cases: "bv - a missing identity is refused: no transaction, and the
// numeric base is NOT continued", "bw - a missing profile on a qualified O is refused, not
// reinterpreted under the route", "bw - INCOHERENT evidence is refused even though both fields are
// present", "CONTROL - an UNDAMAGED qualified O still continues through the same path", "CONTROL -
// a coherent INCUMBENT O (no profile, parseable kind) continues"). The refusal judged a retained O
// basis; with no O basis on 3.x there is nothing to judge (fu1 F5). The live refusal flag
// (`projectionRefused`, set by `host/v2/accounting.ts` on a no-reading preparation) is unaffected.

describe("CP-ctx-058 R9 — a fresh binding's incumbent comes from the current route", () => {
    // RETIRED (v1-only): "by - a bytelen O keeps BYTES after a switch to a qualified GPT route" and
    // "bz - a scaled-Claude incumbent keeps its STORED factor, not the current config's", with their
    // `incumbentO` fixture. Both continued an O value's stored currency (`continued-from-stored`),
    // which fu1 F5 removed. Their control stays: it pins the fresh binding they were contrasted with.
    const GPT_ROUTE = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: "gpt-6-astra" }

    it("CONTROL — a FRESH binding still resolves its incumbent from the current route", async () => {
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
    // RETIRED (v1-only): "bx - the overflow-only binder resolves E from the RETAINED epoch, not
    // from the outgoing model", "CONTROL - with the outgoing route ON the epoch's own model, E is
    // unchanged" and "both binders resolve E by the same rule for the same session", with their
    // `overflowOnly` driver.
    // v1's overflow-only binder, `preflightOverflowAccounting`, left the 3.x line (necessity recheck
    // N2). 3.x has one binder: `host/v2/accounting.ts` runs `updateContextUsage` with
    // `contextAwareness.enabled` forced true (phase policy deferred), so an awareness-off session takes
    // the enrolled binder, whose cases stay. Awareness-off through the native floor is driven against
    // pinned v1 in `host-v2-fu1o-awareness-off.test.ts` (fu1 F2). Canonical v1 keeps these cases.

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

        // A transform that returns on one of the guards ABOVE the binding marks the carried record
        // stale rather than deleting it — "none" and "not this step" stay distinguishable.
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

// RETIRED (v1-only): describe "CP-ctx-058 R11 cb - a writeback records the transaction's currency,
// never the route" (2 cases: "a SECOND O writeback keeps bytes, so the third transform prices 2,404
// and not 605", "CONTROL - a QUALIFIED continuation already records its own profile, isolating the
// incumbent arm") and describe "CP-ctx-058 R11 cc/cd - what the writer stores, the reader accepts"
// (2 cases: "a factor-1 incumbent O is PROVABLE and continues in unscaled legacy arithmetic",
// "CONTROL - a scaled incumbent is NOT collapsed onto legacy"), with their `r11IncumbentO` fixture.
// All four tested what an O writeback records and what a continuation then parses back; 3.x has
// neither the writer nor the parser (fu1 F5). The incumbent normalization they exercised on the way
// in (`normalizedIncumbentIdentity`, B8) is unchanged on the fresh-binding path.

// RETIRED (v1-only): describe "CP-ctx-058 R11 ca - a refusal is THIS transform's decision, not a
// standing condition" (3 cases: "a genuine reading on the NEXT overflow-only transform binds and
// projects normally", "an armed post-management baseline on the NEXT overflow-only transform
// likewise recovers", "CONTROL - a refusal that is STILL this transform's decision continues to
// refuse"). Each drove the overflow-only binder's own refusal reset.
// v1's overflow-only binder, `preflightOverflowAccounting`, left the 3.x line (necessity recheck
// N2). 3.x has one binder: `host/v2/accounting.ts` runs `updateContextUsage` with
// `contextAwareness.enabled` forced true (phase policy deferred), so an awareness-off session takes
// the enrolled binder, whose cases stay. Canonical v1 keeps these cases.

// RETIRED (v1-only): describe "CP-ctx-058 ii-b-2 - a covered part is charged for what its FORM has
// changed by" (4 cases: "UNCHANGED - a covered part whose form is identical is still charged
// nothing", "ck - a covered part that GREW is charged `current - priced`, not zero and not its whole
// body", "ck - a covered part that SHRANK yields a NEGATIVE charge, because the base still holds its
// larger form", "a covered part whose price FAILED falls back to the whole presented after-body
// (5.4)"). They exercised the growth walk's covered-part arms, which only a continued O value could
// feed; fu1 F5 removed those arms and left the rest of the walk unchanged.

// RETIRED (v1-only): describe "CP-ctx-058 ii-b-2 - the unbound rule refuses a BOUND-WRITTEN O, and
// only that" (5 cases: "cl - an O a BOUND transform priced is REFUSED on the unbound path", "CONTROL
// - an O the UNBOUND world priced is ADMITTED, so overflow's own recovery still projects", "ii-b-2 -
// a continuation takes NO synchronous fallback (7.35 NOT-BUILT 2)", "ii-b-2 - qualified O under a
// DIFFERENT qualified route keeps O's arithmetic (7.35 NOT-BUILT 5)", "ii-b-2 - an UNAVAILABLE
// engine degrades truthfully and carries (7.35 NOT-BUILT 3)"). Each judged or continued a retained
// O value; with none on 3.x the unbound path reads the scalar unconditionally, which the scope case
// at the end of this file pins.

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
    /**
     * fu1 F5 PORT: both cases built their state with the O fixture (`oThenDivergentEpoch`) for
     * setup only. They now bind a real transaction through `updateContextUsage` over an accepted
     * reading and carry the degraded HOLD as the retained basis, which is a basis the writer can
     * actually hold on 3.x. The `coveredParts` assertion retires with the field.
     */
    const boundWithRetainedBasis = async () => {
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [assistant(state, "a1", 100, 40_000)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        seedDegradedPredecessor(state, 45_000)
        assert.ok(state.overflowBoundEffects.transaction, "PREMISE: a bound transaction")
        assert.ok(state.contextCountBasis?.degradation, "PREMISE: and a retained basis with content to lose")
        return state
    }

    it("the real persistence writer emits neither the retained basis nor the bound transaction", async () => {
        // Stronger than the source grep beside it, and deliberately so: a grep asserts a SYMBOL is
        // absent from the retained source files, while this drives the actual producer and asserts the VALUE is
        // absent from what it emits. §5.6's obligation is about writer output ("Do not infer
        // old-reader compatibility merely from an unchanged version; test actual writer output").
        const state = await boundWithRetainedBasis()

        const emitted = JSON.stringify(snapshotPersistedSessionState(state))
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
        const state = await boundWithRetainedBasis()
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
        // Scope. An ordinary scalar continuing under a fresh scan is pre-L5a behaviour L5a asserted
        // byte-identical. With v1's O refusal gone (fu1 F5) this is the whole unbound path on 3.x.
        const counters = await registry()
        const state = acceptedState(counters, 50_000)
        const messages = [toolMessage(state, "t1", 200, "overflow output ".repeat(6_000))]
        state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 0 } as any
        assert.equal(
            state.contextCountBasis?.origin,
            "provider-measured",
            "PREMISE: this scalar is an ordinary accepted reading",
        )
        assert.ok(projectOverflow(state, testConfig(), messages, new Set()) !== null)
    })
})
