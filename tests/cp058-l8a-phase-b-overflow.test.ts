import { describe, it, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
    updateContextUsage,
    applyQueueOnOverflowPreflight,
    preflightOverflowAccounting,
    noteBasisUseAtIngress,
} from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"
import {
    createReadingProvenanceHandler,
    observeReadingCurrency,
} from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import {
    countInformational,
    resolveInformationalBasis,
} from "../lib/messages/informational-basis.js"
import {
    formatBasisNotice,
    noticeStatusFor,
    resetBasisNoticeLedger,
    takeUnattemptedBasisNotices,
} from "../lib/accounting/basis-notice.js"
import {
    GEMINI_3_1_GEMMA_CLASS_POLICY_ID,
    GEMMA_4_E4B_IT_BODY_PROFILE_ID,
    HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID,
    KIMI_K3_BODY_PROFILE_ID,
} from "../lib/accounting/model-registrations.js"
import {
    projectionBindInputsFor,
    valueStagedQueueInProjectionCurrency,
} from "../lib/tools/projection-queue-valuation.js"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 L8a — T7's Phase-B arm: a QUALIFIED route denominates the projection in its OWN
 * arithmetic, with NO multiplier, and a BARE route falls to its declared incumbent.
 *
 * WHAT WAS MISSING. The B8 outcome matrix in `cp058-l5b-ii-b-projection-valuation.test.ts` drives
 * three P currencies — `bytelen`, `claude2x1.35` and `o200k` — and every one of them is either an
 * incumbent kind or a scaled Claude count. No row had ever driven a VENDORED-VOCABULARY profile
 * through overflow, so nothing established that a Phase-B route's projection spends the Phase-B
 * counter rather than degrading to bytes. Measured before writing: `kimi-k3`/`kimiK3Literal` appears
 * in no overflow or projection suite at all.
 *
 * WHY THE `counterKind` ASSERTION CARRIES THE "NO MULTIPLIER" CLAIM, rather than a separate check
 * for the absence of a factor. `resolveTransactionCounter` reports `kind: resolved.profileId` for a
 * qualified profile (`overflow-currency.ts:649`), while an incumbent reports a kind that NAMES its
 * scaling — `claude2x1.35`. So a factor cannot be applied to a qualified profile without either
 * changing that kind or making the arithmetic disagree with the profile's own count; this suite
 * asserts both, and mutation `l8a-y` applies a factor to prove the pair is load-bearing.
 *
 * ⚠ THE PREMISE IS ALSO THE TRAP-GUARD. An unprepared engine yields `engine-not-prepared` and a
 * truthful declared fallback — which for this route is `bytelen`. A row that merely asserted "the
 * base moved" would therefore PASS while testing the fallback instead of the profile. Asserting the
 * `counterKind` by name is what makes the preparation real rather than assumed.
 */

/** E stays unscaled legacy: the fixture stamps this on every raw message and on the epoch. */
const LEGACY_E = { providerId: "test", modelId: "test", apiModelId: "test-api" }

/** The qualified Phase-B route — a class proxy whose executable is a vendored vocabulary. */
const KIMI_ROUTE = { providerId: "opencode", modelId: "kimi-k3" }
/** The BARE route: registered, corroboration null, no qualification trio. */
const BARE_GEMINI_ROUTE = { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" }

async function preparedRegistry(route: { providerId: string; modelId: string }) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { warn: () => {} },
        // The REAL loaders on the REAL vendored assets. A stub would make "the Kimi counter
        // denominated it" a claim about the stub's arithmetic.
        profiles: DEFAULT_PROFILE_REGISTRATIONS,
    })
    await registry.prepareFor({ ...route, apiModelId: route.modelId })
    return registry
}

/**
 * A fixture that binds a transaction and genuinely triggers overflow with a queue staged.
 *
 * Mirrors `stagedOverflowFixture` in the projection-valuation suite rather than importing it:
 * importing a `.test.ts` re-registers its suites. ORDER MATTERS — bind first, then seed, because
 * `updateContextUsage` recomputes `lastTokenCount` from the actual messages.
 */
async function stagedPhaseBFixture(
    outgoing: { providerId: string; modelId: string },
    enabled = true,
    factor = 1,
    /**
     * The SESSION's own identity — E. Defaults to an unregistered route so E stays unscaled legacy
     * and P != E; the disclosure suite overrides it, because that arm is about the basis the
     * session is counted with rather than about the route it is sending to.
     */
    identity: { providerId: string; modelId: string } = LEGACY_E,
) {
    const f = productionFixture({
        identity: { ...identity, apiModelId: (identity as any).apiModelId ?? identity.modelId } as any,
        ordinaryCounters: (await preparedRegistry(outgoing)) as any,
    })
    ;(f.config as any).contextAwareness.enabled = enabled
    // THE OUTGOING ROUTE MOVES IN TWO PLACES, and the first attempt at this fixture moved only one.
    //
    //  (1) `state.modelLimitsFor` — what `outgoingRequestProfile` (`hooks.ts:1391`) resolves through
    //      `resolvePreferred` to decide Q. THIS is what makes a Phase-B route qualify; without it Q
    //      is null and the transaction falls to the declared incumbent.
    //  (2) the last user message's route — what `resolveOverflowCounterIdentity` reads
    //      (`overflow-protection.ts:615`) for the projection IDENTITY.
    //
    // Setting only (2) produced `bytelen` and the row's own premise caught it. Both are set here,
    // and E stays on `LEGACY_E` because the epoch comes from the fixture identity, not from either
    // of these — which is exactly the cross-model separation that makes P != E real.
    ;(f.state as any).modelLimitsFor = {
        providerId: outgoing.providerId,
        modelId: outgoing.modelId,
        apiModelId: outgoing.modelId,
    }
    const lastUser = [...f.raw].reverse().find((m: any) => m.info.role === "user")
    assert.ok(lastUser, "fixture: a user message carries the outgoing route")
    Object.assign(lastUser.info as any, {
        providerID: outgoing.providerId,
        modelID: outgoing.modelId,
        model: { providerID: outgoing.providerId, modelID: outgoing.modelId },
    })
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = factor
    const staged: any = await f.compress([f.outputRef("keepAA")])
    assert.ok(!staged?.isError, `fixture: compress staged (${JSON.stringify(staged)?.slice(0, 160)})`)
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    // TWO BINDERS, gated from opposite sides of the same flag, and exactly one binds.
    if (!enabled) preflightOverflowAccounting(f.state, f.config, f.logger, f.raw)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, `fixture: the ${enabled ? "ENROLLED" : "OVERFLOW-ONLY"} binder bound a transaction`)
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999
    return f
}

describe("CP-ctx-058 L8a — T7/B8: a QUALIFIED Phase-B route denominates P in its own arithmetic", () => {
    for (const enabled of [true, false]) {
        const binder = enabled ? "ENROLLED" : "OVERFLOW-ONLY"
        it(`${binder} binder: P is the Kimi profile, unscaled, and the base moves by the P figure`, async () => {
            const f = await stagedPhaseBFixture(KIMI_ROUTE, enabled)
            const tx = f.state.overflowBoundEffects!.transaction!
            // ⚠ THE TWO BINDERS REACH THE SAME PROFILE BY DIFFERENT §5.2 ROWS, and that was
            // MEASURED before it was asserted. The enrolled binder observes a provider reading, so
            // `measuredBase` is true and the profile arrives as Q — the outgoing route's
            // (`hooks.ts:1579-1589`). The overflow-only binder runs when ordinary awareness is off
            // and takes the epoch row instead. Asserting `provider-measured` for BOTH was this
            // suite's first expectation and it was simply wrong about the overflow-only path.
            //
            // What matters for Phase B is the same on both, and is what the rest of the row pins:
            // the profile that denominates P is the vendored-vocabulary one, not a fallback.
            assert.equal(
                tx.origin,
                enabled ? "provider-measured" : "ordinary-epoch",
                `${binder}: the row this binder takes`,
            )
            assert.equal(tx.currency.profile?.profileId, "kimiK3Literal", "P is the Kimi profile")
            assert.equal(tx.requiresPValuation, true, "PREMISE: P != E")
            const baseBefore = tx.base
            assert.ok(baseBefore !== null, "fixture carries a base")

            // PREMISE AND TRAP-GUARD: the profile id, not `bytelen`, and no `x<factor>` in it.
            const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
            assert.equal(stepKind, "kimiK3Literal", "PREMISE: the step resolved the Kimi profile")
            assert.doesNotMatch(stepKind, /x\d/, "a qualified profile's kind carries NO scaling factor")

            const valued = valueStagedQueueInProjectionCurrency({
                state: f.state,
                config: f.config,
                logger: f.logger,
                messages: f.raw,
                compressionOmittedMessageIds: new Set<string>(),
                bind: projectionBindInputsFor(f.state, f.config, f.raw),
            })
            assert.equal(valued.counterKind, "kimiK3Literal", "the queue was valued in the Kimi profile")

            const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
            assert.ok(applied, "the queue installs")
            assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")
            assert.ok(valued.preAnchorDelta !== 0, "PREMISE: the P figure is non-zero")
            assert.notEqual(
                valued.preAnchorDelta,
                applied.preAnchorDelta,
                "PREMISE: P and E differ, so the base can match only one",
            )
            assert.equal(
                tx.base,
                Math.max(0, baseBefore - valued.preAnchorDelta),
                "the base moved by the P figure",
            )
            console.log(
                `[B8 outcome | ${binder}] kimiK3Literal: P=${valued.preAnchorDelta} ` +
                    `E=${applied.preAnchorDelta} Ptotal=${valued.totalDelta} Ppost=${valued.postAnchorDelta}`,
            )
        })
    }

    it("NO MULTIPLIER, tested as INVARIANCE: `anthropicTokenFactor` does not reach a qualified profile", async () => {
        // ⚠ WHY THIS ARM EXISTS AT ALL. Every other row here pins `factor = 1`, where applying a
        // multiplier would be arithmetically inert — so none of them can fail if the factor DID
        // reach a qualified profile. "No multiplier" is only testable as invariance under a
        // non-unit factor, which is what this measures: the same route, the same queue, 1 vs 1.35.
        //
        // The factor is real on the incumbent path — the B8 matrix's `claude2x1.35` cell turns on
        // it — so this is not asserting that the config key is dead; it is asserting the boundary.
        const atOne = await stagedPhaseBFixture(KIMI_ROUTE, true, 1)
        const atFactor = await stagedPhaseBFixture(KIMI_ROUTE, true, 1.35)
        for (const [name, f] of [["1", atOne], ["1.35", atFactor]] as const) {
            assert.equal(
                resolveStepOverflowCounter(f.state, f.config, f.raw).kind,
                "kimiK3Literal",
                `factor ${name}: PREMISE — still the qualified profile`,
            )
        }
        const value = (f: any) =>
            valueStagedQueueInProjectionCurrency({
                state: f.state,
                config: f.config,
                logger: f.logger,
                messages: f.raw,
                compressionOmittedMessageIds: new Set<string>(),
                bind: projectionBindInputsFor(f.state, f.config, f.raw),
            }).preAnchorDelta
        const pAtOne = value(atOne)
        assert.ok(pAtOne !== 0, "PREMISE: a non-zero P, or invariance is vacuous")
        assert.equal(value(atFactor), pAtOne, "a qualified profile's P is UNSCALED by the factor")
    })

    it("BARE ROUTE CONTROL: an unqualified route falls to its DECLARED INCUMBENT, which is bytes", async () => {
        // The confusable case. Gemini 3.8 is REGISTERED — it is not an unknown string — but it
        // carries no qualification trio, so the route declares an incumbent instead. For a
        // non-Claude route that incumbent is byte length. If this said `kimiK3Literal`, the suite
        // above would be measuring registration rather than qualification.
        const f = await stagedPhaseBFixture(BARE_GEMINI_ROUTE)
        const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        assert.equal(stepKind, "bytelen", "a bare route projects in its declared incumbent")
        assert.notEqual(stepKind, "kimiK3Literal", "and emphatically not a neighbouring route's profile")
    })
})

/**
 * CP-ctx-058 L8a — THE FIRST-USE DISCLOSURE ON A PHASE-B ROUTE. The arm §7.64 left open, closed.
 *
 * ============================================================================================
 * WHAT WAS WRONG, AND WHY THE FIX IS TO STOP CALLING `noticeStatusFor` AT ALL
 * ============================================================================================
 *
 * §7.64 recorded a measured result it could not explain: `resolveInformationalBasis(state)` DID
 * resolve the proxy, but `noticeStatusFor(...)` on that value returned `"unqualified"` instead of
 * `"unconfirmed-class-proxy"` and `admission` read `undefined`. The cause is a type mismatch —
 * `noticeStatusFor` takes an `OrdinaryCounterSelection` (`basis-notice.ts:90`) and was handed a
 * `CounterDecision`. With the mismatch upstream the ledger recorded nothing, so "quiet on the
 * second transform" was indistinguishable from "never spoke at all", and the arm was recorded as
 * NOT DONE rather than given a green assertion it had not earned.
 *
 * The closure is not a better argument to `noticeStatusFor`; it is not calling it. The PRODUCTION
 * INGRESS is `noteBasisUseAtIngress` (`hooks.ts:858`) — it asks the REGISTRY for the selection,
 * applies the actual-use gate, resolves the owner, and records. Driving it is what makes every
 * assertion below about the shipped disclosure rather than about a value assembled in a test.
 *
 * ============================================================================================
 * TWO PREMISES THIS SUITE ASSERTS RATHER THAN ARRANGES, because each has a silent failure
 * ============================================================================================
 *
 *  1. PREPARATION IS WHAT ARMS THE DISCLOSURE. An UNPREPARED Phase-B route selects with
 *     `fallbackCause: "engine-not-prepared"`, and `noticeStatusFor` treats that as QUIET — a
 *     lifecycle state, not a defect. So a suite that forgot to prepare would observe silence and
 *     could read it as "the ledger is working". The unprepared selection is therefore measured
 *     here as a confusable negative, in the same session, before preparation.
 *  2. THE GATE MUST OPEN ON THE PHASE-B ENGINE. `noteBasisUseAtIngress` returns early unless
 *     `state.countedProfileIds` contains `selection.counter.profileId`. A state that skips the
 *     reading-provenance path counts through LEGACY and marks `legacy-claude2` — measured, and it
 *     is exactly what a first attempt at this suite did — so the ingress defers and the drain is
 *     empty. The premise below asserts the marked profile IS the Phase-B one, so a harness that
 *     regressed to legacy fails as a harness.
 *
 * REAL REGISTRY, NOT STUBS, consistent with the rest of this file: a stubbed profile would make
 * "the Kimi counter's use armed the notice" a claim about the stub. Measured cost of preparing all
 * four routes with their real vendored assets in one process: ~1.4 s.
 */

const DISCLOSURE_ROUTES = {
    /** A route-level class proxy whose executable is a vendored vocabulary — the Phase-B case. */
    kimi: { providerId: "opencode", modelId: "kimi-k3", apiModelId: null },
    /** A MODEL-level class proxy: it resolves at registry step 2, a different branch. */
    gemini31: {
        providerId: "google",
        modelId: "antigravity-gemini-3.1-pro",
        apiModelId: "gemini-3.1-pro-preview",
    },
    /** REGISTERED but carrying no qualification trio — the unqualified disclosure. */
    gemini38: {
        providerId: "google",
        modelId: "antigravity-gemini-3.8-flash-high",
        apiModelId: null,
    },
    /** The model IS supported: A4 says a qualified model is not an unsupported one. */
    exactOpus: { providerId: "anthropic", modelId: "claude-opus-5", apiModelId: "claude-opus-5" },
} as const

const disclosureLogger = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

/**
 * A host that ANSWERS ancestry, so the owner key is earned rather than defaulted.
 *
 * `resolveOwnerSessionId` treats a failed lookup as unresolved and addresses the notice to the
 * raising session — correct, but it would make every `ownerSessionId` below trivially equal to the
 * session id and the key's owner component would assert nothing. `parents` maps child -> parent;
 * anything absent is reported as a genuine root.
 */
function ancestryClient(parents: Record<string, string> = {}) {
    return {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: { id: path.id, parentID: parents[path.id] ?? null },
            }),
        },
    }
}

let disclosureSequence = 0

/**
 * Drive ONE session to the point where the production ingress can speak.
 *
 * Mirrors `cp058-l8a-basis-text.test.ts`'s `liveDecision` rather than importing it — importing a
 * `.test.ts` module re-registers every one of its suites in this run — but with the REAL profile
 * registrations instead of stubs.
 */
async function disclosureSession(
    identity: { providerId: string; modelId: string; apiModelId: string | null },
    options: { sessionId?: string } = {},
) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: disclosureLogger as any,
        profiles: DEFAULT_PROFILE_REGISTRATIONS,
    })
    // PREMISE 1, taken BEFORE preparation and in this very session: the quiet that an unprepared
    // engine produces is a different quiet from the one a supported model produces.
    const unprepared = registry.selectPreferred(identity as any)
    await registry.prepareFor(identity as any)
    const selection = registry.selectPreferred(identity as any)

    const state: any = createSessionState(registry as any)
    const sessionId = options.sessionId ?? `ses_cp058_l8a_disclose_${++disclosureSequence}`
    state.sessionId = sessionId
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000

    const handler = createReadingProvenanceHandler(new Map([[sessionId, state]]))
    await handler({
        sessionID: sessionId,
        assistantMessageID: "a1",
        model: {
            providerID: identity.providerId,
            id: identity.modelId,
            api: { id: identity.apiModelId },
        },
    } as any)
    const reading: any = {
        info: {
            id: "a1",
            sessionID: sessionId,
            role: "assistant",
            providerID: identity.providerId,
            modelID: identity.modelId,
            time: { created: 100 },
            tokens: { input: 79_900, output: 100, reasoning: 17, cache: { read: 0, write: 0 } },
        },
        parts: [{ type: "step-finish", id: "a1-finish" }],
    }
    const observed = observeReadingCurrency(state, [reading], selectProviderReading([reading])!)
    assert.ok(observed, "fixture: the production reading path must produce a currency observation")
    state.ordinaryReadingIdentity = observed.identity
    state.ordinaryCounterEpoch = observed.epoch
    state.modelLimitsFor = observed.identity

    return { state, sessionId, registry, selection, unprepared }
}

/** One transform's worth of work: count for real, then run the ingress. Returns what it recorded. */
async function transformAndDisclose(
    session: { state: any; sessionId: string },
    client: ReturnType<typeof ancestryClient>,
    job = "sizing",
) {
    const counted = countInformational(resolveInformationalBasis(session.state), "some body text")
    assert.notEqual(counted, undefined, "premise: the session must actually have counted")
    await noteBasisUseAtIngress(client, session.state, session.sessionId, disclosureLogger as any, job)
    return takeUnattemptedBasisNotices()
}

describe("CP-ctx-058 L8a — the first-use disclosure, driven through the production ingress", () => {
    beforeEach(() => resetBasisNoticeLedger())

    it("PHASE-B ROUTE: one notice per (owner, model, status), naming the POLICY, quiet on the second transform", async () => {
        const session = await disclosureSession(DISCLOSURE_ROUTES.kimi)

        // PREMISE 1 — the confusable quiet. Before preparation this same route is
        // `engine-not-prepared`, which A4 keeps deliberately quiet, so silence here would prove
        // nothing about the ledger.
        assert.equal(session.unprepared.fallbackCause, "engine-not-prepared")
        assert.equal(noticeStatusFor(session.unprepared), null)
        // ...and after preparation it is a class proxy, which IS disclosable.
        assert.equal(session.selection.admission, "class-proxy")
        assert.equal(session.selection.classProxyId, HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID)
        assert.equal(session.selection.counter.profileId, KIMI_K3_BODY_PROFILE_ID)

        const client = ancestryClient()
        const first = await transformAndDisclose(session, client)

        // PREMISE 2 — the gate opened on the PHASE-B engine, not on legacy arithmetic.
        assert.ok(
            session.state.countedProfileIds?.has(KIMI_K3_BODY_PROFILE_ID),
            `premise: the Phase-B counter must be what counted, got ${JSON.stringify([
                ...(session.state.countedProfileIds ?? []),
            ])}`,
        )

        assert.equal(first.length, 1, "the first transform discloses exactly once")
        const record = first[0]
        // THE KEY, component by component — `keyOf(ownerSessionId, modelLabel, status)`.
        assert.equal(record.ownerSessionId, session.sessionId)
        assert.equal(record.ownerResolved, true, "the host reported a genuine root")
        assert.equal(record.modelLabel, "opencode/kimi-k3")
        assert.equal(record.status, "unconfirmed-class-proxy")
        assert.deepEqual(record.jobs, ["sizing"])
        assert.deepEqual(record.contributingSessionIds, [session.sessionId])

        // The POLICY, never the executable — the same prohibition `cp058-l8a-basis-text.test.ts`
        // pins at the model level, re-asserted here because this is a Phase-B route whose
        // executable is a vendored vocabulary a user has no way to interpret.
        const text = formatBasisNotice(record)
        assert.ok(
            text.includes(
                `ICM is counting it with a tokenizer matched to its model generation (${HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID}), which matches its model generation but has not been confirmed against this exact model.`,
            ),
            `notice did not carry the policy sentence:\n${text}`,
        )
        assert.equal(text.includes(KIMI_K3_BODY_PROFILE_ID), false)
        assert.equal(text.includes("declared fallback"), false)

        // QUIET ON THE SECOND TRANSFORM — and it is distinguishable from "never spoke", because
        // the first drain above was asserted non-empty. That degeneracy is exactly what left this
        // arm open in §7.64.
        const second = await transformAndDisclose(session, client)
        assert.deepEqual(second, [], "the second transform discloses nothing")
    })

    it("THE KEY DISCRIMINATES BY MODEL: a different model on the same owner is its own first use", async () => {
        // Without this, "one notice per key" would be equally satisfied by "one notice, ever".
        const client = ancestryClient()
        const kimi = await disclosureSession(DISCLOSURE_ROUTES.kimi)
        assert.equal((await transformAndDisclose(kimi, client)).length, 1)

        const gemini = await disclosureSession(DISCLOSURE_ROUTES.gemini38)
        const second = await transformAndDisclose(gemini, client)
        assert.equal(second.length, 1, "a different model label is a different ledger key")
        assert.equal(second[0].modelLabel, "google/antigravity-gemini-3.8-flash-high")
    })

    it("DELEGATED CHILDREN COALESCE: two sessions under one root produce ONE notice that names both", async () => {
        // The cross-session half of the key. `ownerSessionId` is the ROOT, so a delegated burst
        // must not multiply user attention by the number of subagents (A4).
        const root = "ses_cp058_l8a_root"
        const client = ancestryClient({ ses_cp058_l8a_childA: root, ses_cp058_l8a_childB: root })

        const childA = await disclosureSession(DISCLOSURE_ROUTES.kimi, {
            sessionId: "ses_cp058_l8a_childA",
        })
        const childB = await disclosureSession(DISCLOSURE_ROUTES.kimi, {
            sessionId: "ses_cp058_l8a_childB",
        })

        const firstDrain = await transformAndDisclose(childA, client)
        assert.equal(firstDrain.length, 1)
        assert.equal(firstDrain[0].ownerSessionId, root, "the notice is addressed to the ROOT")

        // B's contribution arrives after A's was taken: it must leave a trace on the record rather
        // than mint a second notice for the same user.
        const secondDrain = await transformAndDisclose(childB, client)
        assert.deepEqual(secondDrain, [], "the second child does not mint a second notice")
        assert.deepEqual(firstDrain[0].contributingSessionIds, [
            "ses_cp058_l8a_childA",
            "ses_cp058_l8a_childB",
        ])
    })

    it("MODEL-LEVEL PROXY: Gemini 3.1 Pro discloses its OWN policy, never the Gemma-4 executable", async () => {
        const session = await disclosureSession(DISCLOSURE_ROUTES.gemini31)
        assert.equal(session.selection.admission, "class-proxy")
        assert.equal(session.selection.classProxyId, GEMINI_3_1_GEMMA_CLASS_POLICY_ID)
        assert.equal(
            session.selection.counter.profileId,
            GEMMA_4_E4B_IT_BODY_PROFILE_ID,
            "premise: the count really is taken by the Gemma-4 profile",
        )

        const drained = await transformAndDisclose(session, ancestryClient())
        assert.equal(drained.length, 1)
        assert.equal(drained[0].status, "unconfirmed-class-proxy")
        const text = formatBasisNotice(drained[0])
        assert.ok(
            text.includes(
                `a tokenizer matched to its model generation (${GEMINI_3_1_GEMMA_CLASS_POLICY_ID})`,
            ),
            `notice did not carry the policy sentence:\n${text}`,
        )
        // THE DISCRIMINATOR: an exact registration for these weights would select the same engine,
        // so naming it would report exact-model evidence for a documentary mapping.
        assert.equal(text.includes(GEMMA_4_E4B_IT_BODY_PROFILE_ID), false)
    })

    it("BARE ROUTE: a registered route with no qualification trio discloses as UNQUALIFIED and names itself", async () => {
        const session = await disclosureSession(DISCLOSURE_ROUTES.gemini38)
        // Registration alone does not qualify, and the cause is what separates this from the
        // unprepared case — measured on the same route, which has no engine to prepare.
        assert.equal(session.unprepared.fallbackCause, "no-qualified-profile")
        assert.equal(session.selection.fallbackCause, "no-qualified-profile")
        assert.equal(session.selection.admission, "unavailable")

        const drained = await transformAndDisclose(session, ancestryClient())
        assert.equal(drained.length, 1)
        assert.equal(drained[0].status, "unqualified")
        assert.equal(drained[0].modelLabel, "google/antigravity-gemini-3.8-flash-high")
        const text = formatBasisNotice(drained[0])
        assert.ok(
            text.includes("Token counts for google/antigravity-gemini-3.8-flash-high are approximate."),
            `notice did not name the route:\n${text}`,
        )
        assert.ok(
            text.includes("ICM has no exact token counter for it yet, so it is estimating with"),
            `notice did not carry the unqualified sentence:\n${text}`,
        )
    })

    it("NO-NOTICE CONTROL: an exact Claude route discloses nothing, so the four cases above are not just 'it always speaks'", async () => {
        const session = await disclosureSession(DISCLOSURE_ROUTES.exactOpus)
        assert.equal(session.selection.admission, "exact")
        assert.equal(noticeStatusFor(session.selection), null)
        const drained = await transformAndDisclose(session, ancestryClient())
        assert.deepEqual(drained, [], "a supported model is not an unsupported one (A4)")
    })
})
