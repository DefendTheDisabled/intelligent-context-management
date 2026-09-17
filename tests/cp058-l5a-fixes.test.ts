/**
 * CP-ctx-058 L5a FIXES — Astra's four blockers and the should-fix set, each pinned at the site the
 * audit found it and through the producer it used.
 *
 * Every case below was written as a PROBE first, run against `1030b5d`, and observed to fail in the
 * way the audit described. The failing observation is recorded beside each case, so a later reader
 * can tell a regression guard from a test that never discriminated anything.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import {
    LEGACY_BODY_COUNTER,
    LEGACY_BODY_PROFILE_ID,
} from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { O200K_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/o200k-body-counter.js"
import { createSessionState } from "../lib/state/state.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { setContextCount } from "../lib/state/context-count.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import {
    updateContextUsage,
    preflightOverflowAccounting,
    applyQueueOnOverflowPreflight,
} from "../lib/hooks.js"
import { productionFixture } from "./cp054-production-fixture.js"
import {
    projectionBindInputsFor,
    valueStagedQueueInProjectionCurrency,
} from "../lib/tools/projection-queue-valuation.js"
import {
    applyOverflowProtection,
    projectOverflow,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection.js"
import {
    buildOverflowProjectionTransaction,
    degradedStatusFor,
    resolveTransactionCounter,
} from "../lib/messages/overflow-currency.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { noteBasisUseAtIngress } from "../lib/hooks.js"
import { resetBasisNoticeLedger, takeUnattemptedBasisNotices } from "../lib/accounting/basis-notice.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

const OPUS = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const GPT = { providerId: "openai", modelId: "gpt-5.6", apiModelId: null }
/** Unqualified, non-Claude: the declared incumbent for overflow is BYTES. */
const UNKNOWN = { providerId: "acme", modelId: "acme-1", apiModelId: null }
/** An UNREGISTERED Anthropic route: qualifies no profile, so its declared incumbent keeps x1.35. */
const HAIKU = { providerId: "anthropic", modelId: "claude-haiku-9", apiModelId: null }

const BOOM = "BOOM-UNCOUNTABLE"
const noopLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

function collectingLogger() {
    const records: { message: string; fields: any }[] = []
    const logger: any = {
        debug(message: string, fields: any) {
            records.push({ message, fields })
        },
        info() {},
        warn() {},
        error() {},
        forSession() {
            return this
        },
    }
    return { logger, records }
}

async function registry(primitive?: (text: string) => number, opts: { failSelected?: boolean } = {}) {
    const selected = createOrdinaryBodyCounter(
        CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
        primitive ?? ((text) => LEGACY_BODY_COUNTER.count(text)),
    )
    return {
        selected,
        registry: await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            registrations: CLAUDE_MODEL_REGISTRATIONS,
            selectedCounterLoader: async () => {
                if (opts.failSelected) throw new Error("engine unavailable")
                return selected
            },
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        }),
    }
}

function failingPrimitive(text: string): number {
    if (text.includes(BOOM)) throw new Error("injected count failure")
    return LEGACY_BODY_COUNTER.count(text)
}

function assistant(state: SessionState, id: string, created: number, total = 80_000, model: any = OPUS): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "assistant",
            providerID: model.providerId,
            modelID: model.modelId,
            time: { created },
            tokens: { input: total - 100, output: 100, reasoning: 11, cache: { read: 0, write: 0 } },
        },
        parts: [{ type: "step-finish", id: `${id}-finish` }],
    } as unknown as WithParts
}

function user(state: SessionState, id: string, created: number, model: any): WithParts {
    return {
        info: { id, sessionID: state.sessionId!, role: "user", agent: "test-agent", time: { created }, model },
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

function baseState(counters: any, outgoing: any = OPUS): SessionState {
    const state = createSessionState(counters)
    state.sessionId = `ses_fix_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.modelLimitsFor = { ...outgoing } as any
    state.agentName = "test-agent"
    state.resolvedMode = "optimize"
    return state
}

/** An accepted reading on `reading`, with the outgoing request set to `outgoing`. */
function measuredState(counters: any, reading: any, outgoing: any, count = 90_000): SessionState {
    const state = baseState(counters, outgoing)
    const counter = counters.resolvePreferred(reading)
    state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(reading, counter)
    state.ordinaryReadingIdentity = reading
    state.acceptedReadingBinding = {
        sessionId: state.sessionId!,
        reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
        identity: reading,
    }
    setContextCount(state, {
        count,
        usagePct: 9,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return state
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
// B4 — the incumbent countO200k must use the SAME literal primitive as the ordinary adapter
// ================================================================================================

describe("CP-058 L5a fixes B4 — the overflow path counts literal text", () => {
    /**
     * AUDIT PROBE, as observed at `1030b5d`: `gpt.count("<|endoftext|>")` THREW
     * (`Disallowed special token found`) while the ordinary adapter returned 7. L5a's own new test
     * asserted the throw — pinning the prohibited behaviour rather than the contract. CP A3 is
     * explicit that both ordinary and overflow reuse the corrected primitive.
     */
    it("a literal special-token string counts as TEXT on the overflow path, matching ordinary", () => {
        const gpt = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })
        assert.equal(gpt.count("<|endoftext|>"), 7, "literal markers are body text, not frame markers")
        assert.equal(gpt.countBatch(["<|endoftext|>"]), 7)
        // ⚠ STRUCTURAL-MODE NEGATIVE: `allowedSpecial` would collapse this to ONE id (199999).
        // Asserting `!== 1` is what separates "counts literally" from "counts structurally"; a
        // test asserting only "does not throw" would pass in the prohibited mode too.
        assert.notEqual(gpt.count("<|endoftext|>"), 1)
        // Ordinary prose is unaffected — the confusable negative through the same counter.
        assert.ok(gpt.count("ordinary prose") > 0)
    })
})

// ================================================================================================
// B1 — a measured base binds Q; an ordinary-derived base binds E
// ================================================================================================

describe("CP-058 L5a fixes B1 — lineage discrimination at binding", () => {
    /**
     * AUDIT PROBE, as observed at `1030b5d`: with an Opus accepted reading and a GPT outgoing
     * request over a provider-measured 90,000 base, the binder took the observed epoch
     * unconditionally (`hooks.ts:1181`) and bound `claudeUtokV5Opus`. CP §5.2 row 1 requires
     * **P = Q** for an admitted provider-measured base: the local terms are the OUTGOING model's.
     */
    it("PROBE B1a — measured base + Opus reading + GPT outgoing binds Q (o200k), base preserved", async () => {
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, OPUS, GPT)
        const messages = [assistant(state, "a1", 100, 90_000)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.base, 90_000, "the provider total is never retokenized")
        assert.equal(tx.currency.profile?.profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId, "P = Q")
        assert.notEqual(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(tx.origin, "provider-measured")
    })

    it("PROBE B1b — the RECIPROCAL: GPT reading + Opus outgoing binds Q (Opus)", async () => {
        // The reciprocal is what proves the rule is "the outgoing model" rather than "prefer
        // o200k" or "prefer whichever differs".
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, GPT, OPUS)
        const messages = [assistant(state, "a1", 100, 90_000, GPT)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.base, 90_000)
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "P = Q")
    })

    it("CONFUSABLE NEGATIVE — an ordinary-DERIVED base still binds E, not Q", async () => {
        // Rows 2-3 are unchanged by this fix, and this is the pair that keeps B1 from becoming
        // "always bind the outgoing model" — which would destroy §5.2 row 3.
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, OPUS, GPT)
        const anchor = assistant(state, "a1", 100, 900_000)
        armPostManagementBaseline(state, [anchor], 400_000, 40, 410_000, "explicit-v3")
        updateContextUsage(state, testConfig(), noopLogger, [anchor], new Set(), false)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.equal(tx.base, 400_000)
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "P = E")
        assert.equal(tx.origin, "ordinary-epoch")
    })

    /**
     * B1's ruled CONSEQUENCE. Where P != E the queue's staged effects are E-valued and therefore
     * unvalued in P, and the certified-topology P valuation is L5b (§5.3 step 4). Until it lands,
     * preflight must not auto-apply such a queue: retain it, continue withholding recovery. That
     * is step 4's own failure clause, not a new rule.
     */
    it("P != E marks the transaction as requiring P valuation (queue not auto-appliable)", async () => {
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const mismatched = measuredState(counters, OPUS, GPT)
        updateContextUsage(state0(mismatched), testConfig(), noopLogger, [assistant(mismatched, "a1", 100, 90_000)], new Set(), false)
        const tx = mismatched.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.requiresPValuation, true, "P != E: staged E-valued effects are unvalued in P")

        // ⚠ CONFUSABLE NEGATIVE through the same field: P == E must stay auto-appliable, or the
        // flag would disable queue-first recovery for every ordinary session.
        const matched = measuredState(counters, OPUS, OPUS)
        updateContextUsage(matched, testConfig(), noopLogger, [assistant(matched, "a1", 100, 90_000)], new Set(), false)
        assert.equal(matched.overflowBoundEffects.transaction?.requiresPValuation, false)
    })
})

/** Identity helper so the mismatched state above reads as one expression. */
function state0(s: SessionState): SessionState {
    return s
}

/**
 * CP-ctx-058 L5b-i(b2-ii) FIXES gap 1 — the gate's ENFORCEMENT, not its construction.
 *
 * Astra's audit measured mutation `ap` (disable the CONSUMER at `hooks.ts:387`) killing **nothing**
 * on the full 4,224, while `y` (perturb the PRODUCER at `overflow-currency.ts:268`) killed 3. The
 * suite discriminated whether `requiresPValuation` is computed correctly and never whether anything
 * OBEYS it — so a full-hook probe installed a legacy-E queue under a bytes-P projection instead of
 * retaining it, and every test still passed.
 *
 * WHY THE EXISTING PREFLIGHT CASES COULD NOT CATCH IT. The gate reads
 * `state.overflowBoundEffects?.transaction?.requiresPValuation`. A test that calls
 * `applyQueueOnOverflowPreflight` DIRECTLY never binds a transaction, so the optional chain is
 * `undefined` and the gate is inert. `cp054-production-proof.test.ts:37` installs for exactly that
 * reason — not because its currencies agree: its `test/test` identity resolves to `bytelen`, so on
 * a bound transaction it would be the retain case. Binding through `updateContextUsage` is what
 * makes the gate reachable at all, and it is the step the pre-existing cases skip.
 *
 * ONE VARIABLE: the outgoing route. E is unscaled legacy in BOTH arms (the default legacy-only
 * registry qualifies no profile), and `anthropicTokenFactor` is pinned to 1 in both so the factor
 * can never be the thing that differs.
 */
describe("CP-058 L5b-i(b2-ii) fixes — the P != E retain gate is ENFORCED, not merely computed", () => {
    async function stagedOverflowFixture(identity: any) {
        const f = productionFixture({ identity })
        // The factor lives on the overflow sub-config (`getOverflowConfig(config)`), not the root.
        // Pinned to 1 in BOTH arms so the factor can never be the thing that differs between them.
        ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = 1
        const staged: any = await f.compress([f.outputRef("keepAA")])
        assert.ok(!staged?.isError, `fixture: compress staged (${JSON.stringify(staged)?.slice(0, 160)})`)
        assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
        // THE STEP THE EXISTING CASES SKIP — bind the transaction so the gate has something to read.
        //
        // ORDER MATTERS, and getting it wrong is silent: `updateContextUsage` RECOMPUTES
        // `lastTokenCount` from the actual messages, so seeding the near-limit count before this
        // call has it overwritten by the fixture's real (small) count and overflow never triggers.
        // Bind first, then seed.
        updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
        // CP-ctx-058 L5b-ii — SEED BOTH, because the projection is now lineage-bound.
        //
        // `getProjectionBase` reads the TRANSACTION'S base rather than this shared scalar, so
        // seeding the scalar alone no longer reaches the projection and overflow silently stops
        // triggering — which reads as a broken gate rather than an unseeded fixture.
        //
        // Setting both is not a workaround, it is what models production: the base is finalized
        // from the same transition that writes the scalar, and the only mid-step writer
        // (`applyQueueOnOverflowPreflight`) adjusts the transaction's base alongside it. A fixture
        // that moved one and not the other would be asserting against a state production cannot
        // produce — the premise error this suite has hit twice before.
        const bound = f.state.overflowBoundEffects?.transaction
        assert.ok(bound, "fixture: updateContextUsage bound a transaction to seed")
        f.state.contextAwareness.lastTokenCount = 19_999
        bound.base = 19_999
        const projection = projectOverflow(f.state, f.config, f.raw, new Set())
        assert.ok(
            projection &&
                Number.isFinite(projection.triggerThreshold) &&
                projection.projected > projection.triggerThreshold,
            "fixture: overflow genuinely triggers, so a null return can only be the gate's decision",
        )
        return f
    }

    /**
     * ⚠ SUPERSEDED BY ACTIVATION (§5.3 step 4, ii-b-1c), AND THE SUPERSESSION IS THE POINT.
     *
     * This case asserted RETAIN, because that was the gate's whole behaviour while the P valuation
     * did not exist: an unvalued queue could not install, so `requiresPValuation` meant "retain".
     * Activation separates those two facts. The queue is now VALUED in the transaction's own
     * currency and installed, and the user's ruling is queue-first on mismatch — retain survives
     * only as the FAILURE clause, which `cp058-l5b-ii-b-projection-valuation.test.ts` drives through
     * an unresolvable projection profile.
     *
     * It is rewritten rather than deleted because it is the one pre-existing leaf the activation
     * killed, and the discriminator it carried — that something OBEYS the flag rather than merely
     * computing it (Astra's `ap`/`y` measurement) — is still exactly what is needed. It now asserts
     * obedience in the other direction, plus the number that obedience spends.
     */
    it("INSTALLS a legacy-E queue under a bytes-P projection, adjusting the base by the P figure", async () => {
        const f = await stagedOverflowFixture({
            providerId: "test",
            modelId: "test",
            apiModelId: "test-api",
        })
        const tx = f.state.overflowBoundEffects?.transaction
        assert.ok(tx, "fixture: a transaction is bound")
        assert.equal(tx.requiresPValuation, true, "PREMISE: P (bytelen) != E (unscaled legacy)")
        const baseBefore = tx.base
        assert.ok(baseBefore !== null, "fixture: the transaction carries a base to adjust")

        // Computed BEFORE the apply, through the production entry. It is traceless by construction
        // (R-C5), so running it here cannot change what the apply below does — and the pair of calls
        // is itself a use of that property.
        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
        })

        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "queue-first recovery must now serve the mismatch population")
        assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")

        // THE DISCRIMINATOR, and its premise stated first: if the two figures were equal this would
        // assert nothing at all, which is how an E-figure regression would pass unnoticed.
        assert.ok(valued.preAnchorDelta !== 0, `PREMISE: the P figure is non-zero (${valued.preAnchorDelta})`)
        assert.notEqual(
            valued.preAnchorDelta,
            applied.preAnchorDelta,
            "PREMISE: P and E genuinely differ here, so the base can only match one of them",
        )
        assert.equal(
            tx.base,
            Math.max(0, baseBefore - valued.preAnchorDelta),
            "the base moved by the P figure — the E-denominated one must NOT reach it",
        )
    })

    it("CONFUSABLE POSITIVE: the same queue installs when P == E", async () => {
        // Identical in every respect except the outgoing route, which makes P `claude2x1` —
        // normalized to unscaled legacy by `projectionArithmeticIdentity`, so it EQUALS E.
        // A non-null `apiModelId` is required by the fixture's accepted-reading helper (story (b)).
        // It qualifies no modern profile here — the default registry is legacy-only — so E stays
        // unscaled legacy and only P moves, which is the single variable this pair turns on.
        const f = await stagedOverflowFixture({
            providerId: "anthropic",
            modelId: "claude-legacy-unqualified",
            apiModelId: "claude-legacy-unqualified",
        })
        const tx = f.state.overflowBoundEffects?.transaction
        assert.ok(tx, "fixture: a transaction is bound")
        assert.equal(
            tx.requiresPValuation,
            false,
            "PREMISE: a factor of exactly 1 IS unscaled legacy, so the currencies agree",
        )

        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "queue-first recovery must still work where the arithmetic agrees")
        assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")
    })
})

// ================================================================================================
// B2 — positive restoration and suppression failures must not abort the request
// ================================================================================================

describe("CP-058 L5a fixes B2 — restoration and suppression failures degrade, never escape", () => {
    /**
     * AUDIT PROBE, as observed at `1030b5d`: a counter throw inside journal restoration
     * (`journal-reconciliation.ts:371`, reached from `hooks.ts:1244`) escaped `updateContextUsage`
     * and took the transform down. Healthy control: 820.
     */
    /**
     * ⚠ HONEST SCOPE. This asserts the transform survives an uncountable body on the ordinary
     * path. It does NOT reach journal restoration: `compressionUndoGrowth` needs a compression
     * record whose commit no longer survives, so that a counterfactual and the actual view
     * diverge, and a plain tool message never produces one. My first version of this case passed
     * on `1030b5d` — against the UNFIXED code — which is exactly what a test that never reaches
     * its subject looks like. The structural guard below is what actually pins B2's four sites.
     */
    it("PROBE B2a (ordinary path) — an uncountable body does not abort the transform", async () => {
        const { registry: counters } = await registry(failingPrimitive)
        const state = measuredState(counters, OPUS, OPUS)
        const anchor = assistant(state, "a1", 100, 90_000)
        const messages = [anchor, toolMessage(state, "m1", 200, `${BOOM} restored body`)]
        assert.doesNotThrow(() =>
            updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false),
        )
        assert.doesNotThrow(() =>
            applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set()),
        )
    })

    /**
     * B2's real guard, and it is structural for a stated reason: the two restoration paths are
     * reachable only through fixtures (a dead compression commit; a suppressed render) whose
     * construction cost exceeds what this landing can justify, while the DEFECT is simply an
     * unguarded `counter.count*` on a positive-restoration term. So the assertion is about the
     * shape of those four sites, which is precisely what mutations `m` and `n` restore.
     *
     * The same technique the ordinary-use census uses, with the same discipline: the file read is
     * asserted non-empty first, so a path typo cannot pass as a clean result.
     */
    it("B2 STRUCTURAL — the four restoration/suppression sites route through the guarded surface", async () => {
        const { readFile } = await import("node:fs/promises")
        const root = new URL("../lib/messages/", import.meta.url)
        for (const [file, expected] of [
            ["journal-reconciliation.ts", 2],
            ["apply-management.ts", 2],
        ] as const) {
            const text = await readFile(new URL(file, root), "utf8")
            assert.ok(text.length > 1_000, `${file} must actually have been read`)
            // POSITIVE CONTROL on the selection: these files really do contain the guarded calls.
            const guarded = [...text.matchAll(/try(Count|CountBatch)\(counter,/g)].length
            assert.ok(guarded >= expected, `${file}: expected >= ${expected} guarded counts`)
            // The defect's own shape: a bare counter call on a restoration/suppression term.
            const unguarded = [...text.matchAll(/\+=\s*counter\.count(Batch)?\(/g)].length
            assert.equal(unguarded, 0, `${file}: a positive term still counts unguarded`)
        }
    })

    it("HEALTHY CONTROL — the same path with a countable body produces a real number", async () => {
        // Without this, B2a would be satisfied by a path that silently counts nothing at all.
        const { registry: counters } = await registry(failingPrimitive)
        const state = measuredState(counters, OPUS, OPUS)
        const anchor = assistant(state, "a1", 100, 90_000)
        const messages = [anchor, toolMessage(state, "m1", 200, "healthy restored body")]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const projection = projectOverflow(state, testConfig(), messages, new Set())
        assert.ok(projection)
        assert.ok(projection.components.postReadingGrowth > 0)
        assert.equal(state.overflowBoundEffects.transaction?.degradation, null, "healthy: no label")
    })
})

// ================================================================================================
// B3 — an unavailable SELECTED P is a §5.4 failure; an unqualified route is a declared fallback
// ================================================================================================

describe("CP-058 L5a fixes B3 — failure and declared fallback are different things", () => {
    /**
     * AUDIT PROBE, as observed at `1030b5d`: with the named dependency failing preparation,
     * `overflow-currency.ts:145-148` returned a BYTES counter, a candidate was valued at 30,000
     * bytes against 4,501 P tokens, the projection recorded `full-success` 983,522, and
     * `context-count.ts:42` then threw at writeback.
     */
    /**
     * ⚠ THIS IS AN OVERFLOW-ONLY CONDITION, and establishing that was itself a finding.
     *
     * On the ENROLLED path an unresolvable retained epoch never reaches overflow at all:
     * `activeOrdinaryCounter` throws "ICM ordinary body counter for the accepted epoch is
     * unavailable" during ordinary accounting, which is §5.3 step 7's "refuse dependent management
     * valuation" working as designed. So the state Astra measured — a bytes-valued candidate and a
     * `full-success` projection — is reachable only where no ordinary accounting runs first. That
     * is exactly what §5.2 row 5 means by "especially overflow-only".
     *
     * The fixture is therefore: a retained modern epoch from a session when the engine worked, a
     * process where preparation now fails, and no outgoing limits yet resolved — so the
     * overflow-only binder falls back to that retained epoch and SELECTS a P it cannot resolve.
     */
    it("PROBE B3a — a selected-but-unavailable P drops candidates with zero credit and does not throw", async () => {
        const { registry: counters } = await registry(undefined, { failSelected: true })
        const state = measuredState(counters, OPUS, OPUS)
        // The epoch is built FROM THE DESCRIPTOR, not from `resolvePreferred`: with the engine
        // failing, `resolvePreferred` returns the legacy fallback and no P is ever selected, which
        // is case (a). My first fixture did exactly that and tested (a) while claiming (b).
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(
            OPUS,
            createOrdinaryBodyCounter(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, () => 0),
        )
        // No outgoing limits resolved yet, so the overflow-only binder falls back to the retained
        // epoch rather than resolving Q.
        state.modelLimitsFor = null as any
        state.modelInputLimit = 10_000
        const anchor = assistant(state, "a1", 100, 400_000)
        const messages = [anchor, toolMessage(state, "m1", 200, "recoverable ".repeat(2_000))]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)

        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.ok(tx.currency.profile, "P WAS selected — this is a failure case, not a declared fallback")

        let result: any
        assert.doesNotThrow(() => {
            result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        }, "the writeback records degradation instead of throwing")
        // Nothing may be credited from bytes.
        assert.equal(state.overflowWithheldCallIds.has("m1-call"), false)
        assert.equal(result.withheldCount, 0)
        const degradation = state.overflowBoundEffects.transaction?.degradation
        assert.ok(degradation, "the unavailable engine is recorded")
        assert.equal(degradation.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(degradation.status, degradedStatusFor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId))
    })

    it("CONFUSABLE NEGATIVE — an UNQUALIFIED route keeps its declared incumbent unchanged", async () => {
        // (a) vs (b): both end with "no qualified engine counted this", and only the transaction
        // knows whether a P was ever SELECTED. An unknown non-Claude route's incumbent is bytes,
        // and that is the CP's explicit status quo until Phase B — not a failure, not a label.
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.currency.profile, null, "no P was selected")
        assert.equal(resolveStepOverflowCounter(state, testConfig(), messages).kind, "bytelen")
        assert.equal(tx.degradation, null, "a declared fallback is not a degradation")
    })
})

// ================================================================================================
// Should-fix
// ================================================================================================

describe("CP-058 L5a fixes — should-fix set", () => {
    it("an O writeback sets the transaction origin the row requires", async () => {
        // PROBE, as observed: origin still read `ordinary-epoch` after O was written.
        const { registry: counters } = await registry()
        const state = measuredState(counters, OPUS, OPUS)
        state.modelInputLimit = 10_000
        const anchor = assistant(state, "a1", 100, 400_000)
        const messages = [anchor, toolMessage(state, "m1", 200, "recoverable ".repeat(2_000))]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(result.triggered, true)
        assert.equal(state.overflowBoundEffects.transaction?.origin, "overflow-projection")
    })

    it("a guarded early return does not carry YESTERDAY's transaction as if bound today", async () => {
        // PROBE, as observed: `hooks.ts:1112` clears only `counter`, so a transform that binds
        // nothing retained the previous step's transaction and every consumer read it as current.
        const { registry: counters } = await registry()
        const state = measuredState(counters, OPUS, OPUS)
        const messages = [assistant(state, "a1", 100, 90_000)]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        assert.ok(state.overflowBoundEffects.transaction, "bound on a normal step")

        // Now a step that returns on a guard BEFORE the binding.
        state.modelContextLimit = 0
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const carried = state.overflowBoundEffects.transaction
        assert.ok(
            carried == null || carried.stale === true,
            "a transform that binds nothing must not present a stale transaction as current",
        )
    })

    it("the projection log carries the degradation list in ONE record", async () => {
        // PROBE, as observed: dropped-candidate and reach-fallback details arise AFTER the
        // projection log and were absent from it, so the diagnostic could not be read.
        const { registry: counters } = await registry(failingPrimitive)
        const state = measuredState(counters, OPUS, OPUS)
        state.modelInputLimit = 10_000
        const anchor = assistant(state, "a1", 100, 400_000)
        const messages = [
            anchor,
            toolMessage(state, "m1", 200, `${BOOM} ${"uncountable ".repeat(2_000)}`),
            toolMessage(state, "m2", 300, "recoverable ".repeat(2_000)),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const { logger, records } = collectingLogger()
        applyOverflowProtection(state, logger, testConfig(), messages, new Set())
        const summary = records.filter((r) => r.message === "Overflow transaction degradation")
        assert.equal(summary.length, 1, "exactly one degradation record per transaction")
        assert.ok(summary[0]!.fields.droppedCandidates.includes("m1-call"))
        assert.equal(summary[0]!.fields.degradedFromProfileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
    })

    // CP-ctx-058 L5a fixes 3 — SUPERSEDED TITLE AND DUTY. This said overflow arithmetic marks
    // "ordinary use", which fixes 3 explicitly reverses: projection use is its OWN evidence, in
    // its own ledger, because "ICM counted your context for transport safety" is a different claim
    // from "ICM counted it for management" — and on a GPT class-proxy route both jobs resolve the
    // same profile id, so one shared set made them indistinguishable exactly where they diverge.
    it("overflow arithmetic records PROJECTION use, distinctly from ordinary use", async () => {
        // PROBE, as observed: overflow-only on an unqualified route produced growth 255 and ZERO
        // notices, because only the ordinary path marked use and this session has no ordinary path.
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
            toolMessage(state, "m1", 200, "growth body that must be counted"),
        ]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        projectOverflow(state, testConfig(false), messages, new Set())
        assert.ok(
            state.countedProjectionBasisIds.size > 0,
            "the projection counter's actual use is recorded, incumbent fallbacks included",
        )
        // THE DISTINCTNESS CLAIM, and it is the stronger half: a projection-only session must not
        // look like it did ordinary accounting, or the notice names the wrong job.
        assert.equal(state.countedProfileIds.size, 0, "projection use is not ordinary use")
    })

    it("CONFUSABLE NEGATIVE — a session that never counts discloses nothing", async () => {
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        assert.equal(state.countedProfileIds.size, 0)
    })
})

// ================================================================================================
// L5a fixes 2 — B5/B6/B7 and the disclosure wiring
// ================================================================================================

describe("CP-058 L5a fixes 2 B5 — measured bases take Q, including a declared fallback", () => {
    it("B5(a) — a measured base under an UNQUALIFIED Claude route takes claude2x1.35, not E", async () => {
        // PROBE, as observed at `84b98b8`: bound `claudeUtokV5Opus` (E). CP 5.2 row 1 is
        // unconditional — P = Q — and an unqualified route's Q is its DECLARED per-job fallback.
        const { registry: counters } = await registry()
        const state = measuredState(counters, OPUS, HAIKU)
        const messages = [
            user(state, "u1", 50, { providerID: "anthropic", modelID: "claude-haiku-9" }),
            assistant(state, "a1", 100, 90_000),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.base, 90_000)
        assert.equal(tx.origin, "provider-measured")
        // `null` IS the assertion — a declared fallback is carried as a null profile, which is
        // strictly stronger than "not Opus". (A follow-up `tx.profile?.profileId` check was both
        // redundant and untypeable: the line above narrows `profile` to `never`.)
        assert.equal(tx.currency.profile, null, "a declared fallback is carried as a null profile")
        assert.equal(resolveStepOverflowCounter(state, testConfig(), messages).kind, "claude2x1.35")
    })

    it("B5(a) — an unknown non-Claude measured route takes bytelen, not E", async () => {
        const { registry: counters } = await registry()
        const state = measuredState(counters, OPUS, UNKNOWN)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.origin, "provider-measured")
        assert.equal(resolveStepOverflowCounter(state, testConfig(), messages).kind, "bytelen")
    })

    it("B5(b) — a reading that RELEASES a real HOLD binds Q, not the held estimate's E", async () => {
        // PROBE, as observed: bound Opus because the binder read the PRE-transition baseline flag.
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, OPUS, GPT)
        const anchor = assistant(state, "a1", 100, 400_000)
        armPostManagementBaseline(state, [anchor], 102_500, 10, 102_500, "explicit-v3")
        // A genuine STRICTLY-POST-ANCHOR reading: R1 adopts it unconditionally.
        const fresh = assistant(state, "a2", 200, 102_500)
        updateContextUsage(state, testConfig(), noopLogger, [anchor, fresh], new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "measured", "the HOLD released")
        assert.equal(tx.origin, "provider-measured")
        assert.equal(tx.currency.profile?.profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId, "P = Q")
    })

    it("B5(b) CONFUSABLE NEGATIVE — a reading that does NOT release the HOLD still binds E", async () => {
        // Same fixture minus the fresh reading: the selected reading IS the anchor, so it is stale
        // and the hold continues. Without this pair, "always bind Q" would pass B5(b).
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, OPUS, GPT)
        const anchor = assistant(state, "a1", 100, 400_000)
        armPostManagementBaseline(state, [anchor], 102_500, 10, 102_500, "explicit-v3")
        updateContextUsage(state, testConfig(), noopLogger, [anchor], new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived", "still holding")
        assert.equal(tx.currency.profile?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "P = E")
    })
})

describe("CP-058 L5a fixes 2 B6 — legacy arithmetic is an E", () => {
    it("a legacy-E queue under a measured o200k Q requires P valuation (retained)", async () => {
        // PROBE, as observed: requiresPValuation=false, the queue installed, and 462 legacy tokens
        // were subtracted from an o200k projection.
        // ⚠ THE READING'S ROUTE MUST BE UNQUALIFIED WHILE THE OUTGOING MODEL IS GPT. My first
        // fixture used a GPT reading with no epoch, and the observer simply ESTABLISHED an o200k
        // epoch from that reading — E = P = o200k, and `requiresPValuation:false` was correct.
        // The condition Astra measured is cross-model: staged effects valued in legacy (the
        // reading's route qualifies nothing) meeting a projection denominated in the outgoing
        // model's o200k. Asserting the premise below is what keeps this honest.
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, UNKNOWN, GPT)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        // PREMISE: the queue's valuation currency really is legacy (no qualified epoch profile).
        assert.equal(
            counters.resolvePreferred(UNKNOWN as any).profileId,
            LEGACY_BODY_PROFILE_ID,
            "the reading's route must qualify nothing, or this tests the wrong thing",
        )
        assert.equal(tx.currency.profile?.profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId, "P = Q")
        assert.equal(tx.requiresPValuation, true, "legacy E vs o200k P is a real mismatch")
    })

    it("CONFUSABLE NEGATIVE — a legacy-E queue under an unqualified (legacy) P installs", async () => {
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        setContextCount(state, {
            count: 90_000,
            usagePct: 9,
            provenance: "measured",
            basis: { kind: "establish" },
            counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
        })
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        // ⚠ CP-ctx-058 L5a fixes 3 B8 — SUPERSEDED, AND THIS CASE ENCODED THE DEFECT.
        //
        // It asserted `false` for an unknown non-Claude route, on the reasoning that "no qualified
        // profile on either side" meant the same arithmetic. It does not: this route's P is
        // `bytelen`, and a legacy-valued queue credited against a bytes projection is exactly the
        // 462-token mis-subtraction Astra measured. The genuine compatible pair — legacy E against
        // an UNSCALED-LEGACY P — is covered by the resumed-HOLD control in the B8 matrix above.
        assert.equal(
            state.overflowBoundEffects.transaction?.requiresPValuation,
            true,
            "bytes are not unscaled legacy arithmetic, so this queue is unvalued in P",
        )
    })
})

describe("CP-058 L5a fixes 2 B7 + disclosure", () => {
    it("B7 STRUCTURAL — every journal body valuation routes through the guarded surface", async () => {
        const { readFile } = await import("node:fs/promises")
        const text = await readFile(
            new URL("../lib/messages/journal-reconciliation.ts", import.meta.url),
            "utf8",
        )
        assert.ok(text.length > 1_000, "the file must actually have been read")
        // POSITIVE CONTROL on the selection: the guarded form is present.
        assert.ok(/tryCount\(counter, body\)/.test(text), "bodySize must guard its count")
        // The defect's own shape: an unguarded body count.
        assert.equal(
            [...text.matchAll(/return body === null \? 0 : counter\.count\(body\)/g)].length,
            0,
            "the output-revision valuation still counts unguarded",
        )
        // A degraded before/after must charge the after-body, never a subtraction.
        assert.ok(
            /beforeOutcome\.degraded \|\| afterOutcome\.degraded/.test(text),
            "a degraded before/after pair must not mix units",
        )
    })

    it("DISCLOSURE — the mark fires on USE, not on resolution", async () => {
        // PROBE, as observed: a qualified overflow-only transform that resolved a counter and
        // performed zero counts emitted a notice, because the mark fired at resolution.
        const { registry: counters } = await registry()
        const state = measuredState(counters, OPUS, OPUS)
        const tx = state.overflowBoundEffects.transaction ?? null
        assert.equal(tx, null)
        const built = buildOverflowProjectionTransaction({
            identity: {},
            epoch: state.ordinaryCounterEpoch,
            // R8 — E for the gate. This case's E and its builder epoch genuinely coincide (an
            // ordinary-binder shape), so they are supplied as the same value rather than elided.
            ordinaryEpoch: state.ordinaryCounterEpoch,
            heldLegacy: false,
            outgoing: {
                providerId: null,
                modelId: null,
                apiModelId: null,
                inputLimit: null,
                contextLimit: null,
            },
        })
        const counter = resolveTransactionCounter(state, built)
        assert.equal(
            state.countedProjectionBasisIds.size,
            0,
            "resolution alone must disclose nothing",
        )
        assert.equal(built.projectionBasisId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        // Now COUNT, and the basis is recorded.
        assert.ok(counter.count("some body text") > 0)
        assert.equal(
            state.countedProjectionBasisIds.has(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId),
            true,
        )
    })

    it("DISCLOSURE — an unqualified overflow-only projection records its DECLARED basis", async () => {
        // PROBE, as observed: growth counted, zero notices, because the mark recorded the
        // projection basis while the gate tested the ordinary fallback id `legacy-claude2`.
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
            toolMessage(state, "m1", 200, "growth body that must be counted"),
        ]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        projectOverflow(state, testConfig(false), messages, new Set())
        const tx = state.overflowBoundEffects.transaction
        assert.ok(tx)
        assert.equal(tx.projectionBasisId, "bytelen", "the declared fallback IS the basis")
        assert.equal(
            state.countedProjectionBasisIds.has("bytelen"),
            true,
            "the gate can now ask about the basis that actually counted",
        )
    })
})

describe("CP-058 L5a fixes 2 - the disclosure GATE itself", () => {
    it("an unqualified overflow-only session that COUNTS emits one notice naming `overflow`", async () => {
        // PROBE, as observed at `84b98b8`: zero notices. The gate asked the ledger about the
        // ORDINARY selection's fallback id (`legacy-claude2`) while the projection had marked
        // `bytelen`, so the question and the evidence named different things.
        resetBasisNoticeLedger()
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
            toolMessage(state, "m1", 200, "growth body that must be counted"),
        ]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        projectOverflow(state, testConfig(false), messages, new Set())
        await noteBasisUseAtIngress(undefined, state, state.sessionId!, noopLogger, "context accounting")
        const notices = takeUnattemptedBasisNotices()
        assert.equal(notices.length, 1, "the session that shaped every withholding decision discloses")
        assert.ok(notices[0]!.jobs.includes("overflow"), "the notice names the job that counted")
    })

    it("CONFUSABLE NEGATIVE - a disclosable route that never COUNTS stays quiet", async () => {
        // Status is non-null here (a class proxy IS disclosable), so this is not quiet because
        // there was nothing to say - it is quiet because no arithmetic happened. That is the half
        // `markingCounter` protects, and a mark-on-resolution regression makes this fire.
        resetBasisNoticeLedger()
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = baseState(counters, GPT)
        const built = buildOverflowProjectionTransaction({
            identity: {},
            epoch: null,
            // R8 — this fixture has no retained ordinary epoch, so E is unscaled legacy.
            ordinaryEpoch: null,
            heldLegacy: false,
            outgoing: { providerId: null, modelId: null, apiModelId: null, inputLimit: null, contextLimit: null },
            measuredBase: true,
            outgoingProfile: {
                profileId: O200K_BODY_COUNTER_DESCRIPTOR.profileId,
                algorithmRevision: O200K_BODY_COUNTER_DESCRIPTOR.algorithmRevision,
                assetId: O200K_BODY_COUNTER_DESCRIPTOR.assetId,
            },
        })
        state.overflowBoundEffects.transaction = built
        // RESOLVE, and deliberately never count.
        resolveTransactionCounter(state, built)
        await noteBasisUseAtIngress(undefined, state, state.sessionId!, noopLogger, "context accounting")
        assert.equal(takeUnattemptedBasisNotices().length, 0, "resolution is not use")
    })
})

// ================================================================================================
// L5a fixes 3 — B8 arithmetic-identity queue gate, and the disclosure basis/empty-batch defects
// ================================================================================================

/**
 * ⚠ RE-DERIVED AT ACTIVATION (ii-b-1c). These rows pin how `requiresPValuation` is CONSTRUCTED —
 * which arithmetic pairs are a genuine mismatch — and that construction is unchanged. What changed
 * is the DISPOSITION each mismatch earns: a mismatch is no longer a retain, it is a request for a P
 * valuation, and the queue installs once that valuation succeeds. The two row titles that said
 * "(retained)" said it about a consequence they never asserted; they now say what they test.
 *
 * The outcome half of B8 — which cells install, by which figure, and which still retain — lives in
 * `cp058-l5b-ii-b-projection-valuation.test.ts`, driven end to end through `applyQueueOnOverflowPreflight`.
 */
describe("CP-058 L5a fixes 3 B8 - the queue gate keys on ACTUAL arithmetic identity", () => {
    /** Build a measured transaction whose E is legacy and whose outgoing route is `outgoing`. */
    async function legacyEUnder(outgoing: any) {
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = measuredState(counters, UNKNOWN, outgoing)
        // ⚠ THE USER MESSAGE CARRIES THE OUTGOING MODEL. `resolveOverflowCounterIdentity` reads it
        // to resolve the declared incumbent, so a hardcoded acme model here would resolve `bytelen`
        // for every row and the claude2x1.35 case would silently test the bytes case instead.
        const messages = [
            user(state, "u1", 50, { providerID: outgoing.providerId, modelID: outgoing.modelId }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
        ]
        updateContextUsage(state, testConfig(), noopLogger, messages, new Set(), false)
        // PREMISE: the queue really is valued in unscaled legacy.
        assert.equal(
            counters.resolvePreferred(UNKNOWN as any).profileId,
            LEGACY_BODY_PROFILE_ID,
            "the reading's route must qualify nothing or this tests the wrong thing",
        )
        return { state, messages }
    }

    it("legacy-E x BYTELEN P is a mismatch (P != E: a P valuation is required)", async () => {
        const { state, messages } = await legacyEUnder(UNKNOWN)
        assert.equal(resolveStepOverflowCounter(state, testConfig(), messages).kind, "bytelen")
        assert.equal(
            state.overflowBoundEffects.transaction?.requiresPValuation,
            true,
            "bytes are not unscaled legacy arithmetic",
        )
    })

    it("legacy-E x CLAUDE2x1.35 P is a mismatch (P != E: a P valuation is required)", async () => {
        const { state, messages } = await legacyEUnder(HAIKU)
        assert.equal(resolveStepOverflowCounter(state, testConfig(), messages).kind, "claude2x1.35")
        assert.equal(
            state.overflowBoundEffects.transaction?.requiresPValuation,
            true,
            "a scaled Claude count is not unscaled legacy arithmetic",
        )
    })

    it("CONTROL: legacy-E x o200k P is a mismatch (already held before fixes 3)", async () => {
        const { state } = await legacyEUnder(GPT)
        assert.equal(state.overflowBoundEffects.transaction?.requiresPValuation, true)
    })

    it("CONTROL: legacy-E x UNSCALED-LEGACY P (resumed HOLD) installs", async () => {
        const { registry: counters } = await registry()
        const state = baseState(counters)
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(OPUS, counters.legacy)
        state.ordinaryReadingIdentity = OPUS
        state.acceptedReadingBinding = {
            sessionId: state.sessionId!,
            reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
            identity: OPUS,
        }
        setContextCount(state, {
            count: 80_000,
            usagePct: 8,
            provenance: "measured",
            basis: { kind: "establish" },
            counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
        })
        const anchor = assistant(state, "a1", 100, 900_000)
        armPostManagementBaseline(state, [anchor], 400_000, 40, 400_000, "explicit-v3")
        updateContextUsage(state, testConfig(), noopLogger, [anchor], new Set(), false)
        const tx = state.overflowBoundEffects.transaction
        assert.equal(tx?.origin, "legacy-hold")
        assert.equal(tx?.requiresPValuation, false, "same unscaled legacy arithmetic on both sides")
    })

    it("CONTROL: a modern P equal to E installs", async () => {
        const { registry: counters } = await registry()
        const state = measuredState(counters, OPUS, OPUS)
        updateContextUsage(state, testConfig(), noopLogger, [assistant(state, "a1", 100, 90_000)], new Set(), false)
        assert.equal(state.overflowBoundEffects.transaction?.requiresPValuation, false)
    })
})

describe("CP-058 L5a fixes 3 - disclosure names the basis that actually counted", () => {
    it("the notice renders the PROJECTION basis, not the ordinary fallback label", async () => {
        resetBasisNoticeLedger()
        const { registry: counters } = await registry()
        const state = baseState(counters, UNKNOWN)
        const messages = [
            user(state, "u1", 50, { providerID: "acme", modelID: "acme-1" }),
            assistant(state, "a1", 100, 90_000, UNKNOWN),
            toolMessage(state, "m1", 200, "growth body that must be counted"),
        ]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        projectOverflow(state, testConfig(false), messages, new Set())
        await noteBasisUseAtIngress(undefined, state, state.sessionId!, noopLogger, "context accounting")
        const notices = takeUnattemptedBasisNotices()
        assert.equal(notices.length, 1)
        assert.ok(
            notices[0]!.basisLabel.includes("bytelen"),
            `the notice must name what counted; got: ${notices[0]!.basisLabel}`,
        )
        assert.ok(
            !notices[0]!.basisLabel.includes(LEGACY_BODY_PROFILE_ID),
            "it must not name the ordinary fallback the projection never used",
        )
    })

    it("a class-proxy overflow-only session with ZERO counts stays quiet", async () => {
        // An empty batch is not a count. `countBatch([])` returning 0 marked the profile anyway,
        // so a projection with no post-reading content claimed arithmetic that never happened.
        resetBasisNoticeLedger()
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = baseState(counters, GPT)
        const messages = [
            user(state, "u1", 50, { providerID: "openai", modelID: "gpt-5.6" }),
            assistant(state, "a1", 100, 90_000, GPT),
        ]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        projectOverflow(state, testConfig(false), messages, new Set())
        await noteBasisUseAtIngress(undefined, state, state.sessionId!, noopLogger, "context accounting")
        assert.equal(takeUnattemptedBasisNotices().length, 0, "an empty batch is not arithmetic")
    })

    it("a class-proxy overflow-only session WITH counts emits one notice naming `overflow`", async () => {
        resetBasisNoticeLedger()
        const { registry: counters } = await registry()
        await counters.prepareFor(GPT as any)
        const state = baseState(counters, GPT)
        const messages = [
            user(state, "u1", 50, { providerID: "openai", modelID: "gpt-5.6" }),
            assistant(state, "a1", 100, 90_000, GPT),
            toolMessage(state, "m1", 200, "growth body that must be counted"),
        ]
        preflightOverflowAccounting(state, testConfig(false), noopLogger, messages)
        projectOverflow(state, testConfig(false), messages, new Set())
        await noteBasisUseAtIngress(undefined, state, state.sessionId!, noopLogger, "context accounting")
        const notices = takeUnattemptedBasisNotices()
        assert.equal(notices.length, 1)
        assert.deepEqual(notices[0]!.jobs, ["overflow"], "a projection-only mark is not context accounting")
        assert.ok(notices[0]!.basisLabel.includes("generation"), "the class-proxy basis is named")
    })
})
