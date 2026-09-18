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
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 L9-U — T7's Phase-B arm, INVERTED: the five Phase-B routes fall to their DECLARED
 * INCUMBENT in overflow, and disclose that once per session.
 *
 * ⚠ THIS FILE ASSERTED THE OPPOSITE AT L8a, and the inversion is the point of the landing. L8a
 * drove `opencode/kimi-k3` through overflow on a vendored-vocabulary profile and asserted the
 * projection was denominated in `kimiK3Literal`, unscaled by `anthropicTokenFactor`. The user's
 * 2026-09-18 ruling withdrew that runtime form on resident memory (CP §7 B1, Rev 7), so no Phase-B
 * route carries a counter and every one of them projects in bytes.
 *
 * WHAT THIS STILL ESTABLISHES, and why it is not merely the absence of the old claim. The declared
 * incumbent for a non-Claude unknown is BYTE LENGTH, and bytes over-credit removals against a
 * provider-measured base (CP §2.3) — so "these routes project in bytes" is a live property with a
 * known cost, not a null result. Each case is paired with a Claude control that must reach
 * `claude2x1.35` through the same fixture, because a suite that returned `bytelen` for everything
 * would pass the five cases below while telling us nothing.
 *
 * WHAT WAS DELIBERATELY NOT RETAINED. The "no multiplier on a qualified profile" invariance rows
 * and their mutation `l8a-y` tested a property of the WITHDRAWN profiles; there is no qualified
 * non-Claude profile left for them to speak about. They return with the compact WASM core, against
 * its artifacts, not as assertions about code that no longer selects anything.
 */

/** E stays unscaled legacy: the fixture stamps this on every raw message and on the epoch. */
const LEGACY_E = { providerId: "test", modelId: "test", apiModelId: "test-api" }

/**
 * The five Phase-B routes, ALL now unqualified — and they arrive there by two different paths.
 *
 * Kimi, GLM, DeepSeek and Gemini 3.1 are UNREGISTERED: L9-U removed their route and model entries
 * with the vocabularies they selected. Gemini 3.8 is REGISTERED AND BARE: it always carried no
 * qualification trio. Both paths must reach the same answer, and a test that drove only one would
 * leave the other free to drift.
 */
const WITHDRAWN_ROUTES = [
    { providerId: "opencode", modelId: "kimi-k3" },
    { providerId: "opencode-go", modelId: "glm-5.3" },
    { providerId: "opencode-go", modelId: "deepseek-v4-pro" },
    { providerId: "google", modelId: "antigravity-gemini-3.1-pro" },
    { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" },
] as const
/** The one that is REGISTERED and bare, called out where the distinction is the subject. */
const BARE_GEMINI_ROUTE = { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" }
/** The control: a route that genuinely IS qualified, through the same fixture. */
const EXACT_OPUS_ROUTE = { providerId: "anthropic", modelId: "claude-opus-5" }

async function preparedRegistry(route: { providerId: string; modelId: string }) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { warn: () => {} },
        // THE REAL REGISTRATION TABLE, and it matters as much INVERTED as it did before. At L8a a
        // stub would have made "the Kimi counter denominated it" a claim about the stub; now a stub
        // would make "this route reaches BYTES" a claim about a table that simply never held the
        // profile. Driving the shipped registrations is what makes the absence the product's.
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

describe("CP-ctx-058 L9-U - T7/B8: a WITHDRAWN Phase-B route projects in its declared incumbent", () => {
    for (const route of WITHDRAWN_ROUTES) {
        it(`${route.providerId}/${route.modelId} projects in BYTES, not a neighbouring profile`, async () => {
            const f = await stagedPhaseBFixture(route)
            const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
            assert.equal(stepKind, "bytelen", "an unqualified non-Claude route projects in bytes")
            // NAMED NEGATIVES: the four profiles L8a shipped and this landing withdrew. A successor
            // who re-registers one without re-qualifying its route shows up HERE, rather than as a
            // silently different projection basis nobody is looking at.
            for (const withdrawn of [
                "kimiK3Literal",
                "glm53Literal",
                "deepseekV4ProLiteral",
                "gemma4E4bItLiteral",
            ]) {
                assert.notEqual(stepKind, withdrawn, `${withdrawn} no longer ships`)
            }
        })
    }

    it("CONTROL: an exact Claude route does NOT reach bytes through the same fixture", async () => {
        // Without this the five cases above are equally consistent with "this fixture always
        // returns bytelen" - which would pass while the withdrawal had also broken Claude's
        // projection basis. A Claude route resolves either its qualified profile or the incumbent
        // that names its scaling; neither is bytes, and that is what discriminates.
        const f = await stagedPhaseBFixture(EXACT_OPUS_ROUTE)
        const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        assert.notEqual(stepKind, "bytelen", "the fixture does not return bytes unconditionally")
    })

    it("THE REGISTERED-BARE PATH is not the unregistered path, though both end in bytes", async () => {
        // Gemini 3.8 has a route entry; the other four have none. The OUTCOME is identical, which
        // is precisely why the distinction needs asserting somewhere: a successor who deletes the
        // bare entry, or who re-adds one of the four, breaks a different thing each time and this
        // suite would otherwise report neither.
        const f = await stagedPhaseBFixture(BARE_GEMINI_ROUTE)
        assert.equal(resolveStepOverflowCounter(f.state, f.config, f.raw).kind, "bytelen")
    })
})

/**
 * CP-ctx-058 L9-U - THE FIRST-USE DISCLOSURE ON A WITHDRAWN PHASE-B ROUTE.
 *
 * ============================================================================================
 * WHAT THIS SUITE NOW ASSERTS, AND WHAT IT ASSERTED AT L8a
 * ============================================================================================
 *
 * L8a closed the arm 7.64 left open: a QUALIFIED Phase-B route disclosed once as
 * `unconfirmed-class-proxy`, naming its POLICY and never the vendored-vocabulary executable. The
 * user''s 2026-09-18 ruling withdrew those vocabularies, so all five Phase-B routes are unqualified
 * and disclose under the OTHER status - `unqualified` - with the other sentence.
 *
 * THE TWO STATUSES SHARE ONE FORMATTER, which is why this is worth a suite rather than a deletion.
 * A successor who collapses them, or who re-registers a route without its policy, ships a sentence
 * telling the user a tokenizer "matches its model generation" when nothing matched anything. Each
 * case below asserts the unqualified sentence IS present and the class-proxy sentence is NOT.
 *
 * ============================================================================================
 * WHY THE PRODUCTION INGRESS, NOT `noticeStatusFor`
 * ============================================================================================
 *
 * 7.64 recorded a measured result it could not explain: `resolveInformationalBasis(state)` DID
 * resolve the proxy, but `noticeStatusFor(...)` on that value returned `"unqualified"` and
 * `admission` read `undefined`. The cause was a type mismatch - `noticeStatusFor` takes an
 * `OrdinaryCounterSelection` (`basis-notice.ts:90`) and was handed a `CounterDecision`. With the
 * mismatch upstream the ledger recorded nothing, so "quiet on the second transform" was
 * indistinguishable from "never spoke at all".
 *
 * The closure was not a better argument to `noticeStatusFor`; it was not calling it. The PRODUCTION
 * INGRESS is `noteBasisUseAtIngress` (`hooks.ts:858`) - it asks the REGISTRY for the selection,
 * applies the actual-use gate, resolves the owner, and records. That is still how every case below
 * is driven, and it is why they are about the shipped disclosure rather than a value assembled in
 * a test.
 *
 * ============================================================================================
 * THE PREMISE EACH CASE ASSERTS RATHER THAN ARRANGES
 * ============================================================================================
 *
 * `no-qualified-profile` is a DIFFERENT cause from `engine-not-prepared`, and A4 keeps the latter
 * deliberately quiet as a lifecycle state. At L8a that distinction was the trap: a suite that
 * forgot to prepare would observe silence and could read it as a working ledger. Each case below
 * therefore asserts the cause it actually has.
 *
 * ⚠ THE `engine-not-prepared` QUIET IS NOT REACHABLE FROM THIS FILE ANY MORE, and the first draft
 * of this landing asserted that it was. The withdrawn routes have no engine to prepare, which is
 * obvious; what is NOT obvious is that the surviving Claude control cannot reach it either. Every
 * registration that still ships carries `loadSync`, so a selection arriving before preparation is
 * served by the bounded synchronous path (`registry.ts:400`) and reports `exact` with NO fallback
 * cause. Phase B's loaders were the ONLY registrations without a sync path — which is precisely why
 * that quiet was observable from them and is not observable here. The lifecycle state itself stays
 * covered, by fixtures that can withhold a sync path, in `cp058-preparation-lifecycle.test.ts`.
 */

const DISCLOSURE_ROUTES = {
    /** UNREGISTERED since L9-U: the route entry went with the vocabulary it selected. */
    kimi: { providerId: "opencode", modelId: "kimi-k3", apiModelId: null },
    glm: { providerId: "opencode-go", modelId: "glm-5.3", apiModelId: null },
    deepseek: { providerId: "opencode-go", modelId: "deepseek-v4-pro", apiModelId: null },
    /**
     * UNREGISTERED, and the one that reports a corroborated-LOOKING identity. L8a admitted it at
     * registry step 2 through the `google` namespace; both the model row and the namespace are
     * withdrawn, so step 2 is now skipped rather than reached and found empty.
     */
    gemini31: {
        providerId: "google",
        modelId: "antigravity-gemini-3.1-pro",
        apiModelId: "gemini-3.1-pro-preview",
    },
    /** REGISTERED but carrying no qualification trio — unqualified by a DIFFERENT path. */
    gemini38: {
        providerId: "google",
        modelId: "antigravity-gemini-3.8-flash-high",
        apiModelId: null,
    },
    /** The model IS supported: A4 says a qualified model is not an unsupported one. */
    exactOpus: { providerId: "anthropic", modelId: "claude-opus-5", apiModelId: "claude-opus-5" },
} as const

/** The five that must all disclose as `unqualified`, by whichever path they reach it. */
const WITHDRAWN_DISCLOSURE_ROUTES = [
    ["opencode/kimi-k3", DISCLOSURE_ROUTES.kimi],
    ["opencode-go/glm-5.3", DISCLOSURE_ROUTES.glm],
    ["opencode-go/deepseek-v4-pro", DISCLOSURE_ROUTES.deepseek],
    ["google/antigravity-gemini-3.1-pro", DISCLOSURE_ROUTES.gemini31],
    ["google/antigravity-gemini-3.8-flash-high", DISCLOSURE_ROUTES.gemini38],
] as const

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

describe("CP-ctx-058 L9-U - the first-use disclosure, driven through the production ingress", () => {
    beforeEach(() => resetBasisNoticeLedger())

    for (const [label, identity] of WITHDRAWN_DISCLOSURE_ROUTES) {
        it(`${label}: discloses UNQUALIFIED exactly once, then is quiet`, async () => {
            const session = await disclosureSession(identity)

            // THE PREMISE, asserted rather than arranged. `no-qualified-profile` is a DIFFERENT
            // cause from `engine-not-prepared`, and the difference is what makes this honest:
            // nothing here has an engine to prepare, so the quiet an unprepared profile would
            // produce is unavailable as an explanation for anything observed below.
            assert.equal(session.unprepared.fallbackCause, "no-qualified-profile")
            assert.equal(session.selection.fallbackCause, "no-qualified-profile")
            assert.equal(session.selection.admission, "unavailable")
            assert.equal(session.selection.classProxyId, null)

            const client = ancestryClient()
            const first = await transformAndDisclose(session, client)

            assert.equal(first.length, 1, "the first transform discloses exactly once")
            const record = first[0]
            assert.equal(record.ownerSessionId, session.sessionId)
            assert.equal(record.ownerResolved, true, "the host reported a genuine root")
            assert.equal(record.modelLabel, label)
            assert.equal(record.status, "unqualified")
            assert.deepEqual(record.jobs, ["sizing"])

            const text = formatBasisNotice(record)
            assert.ok(
                text.includes(`Token counts for ${label} are approximate.`),
                `notice did not name the route:\n${text}`,
            )
            assert.ok(
                text.includes("ICM has no exact token counter for it yet, so it is estimating with"),
                `notice did not carry the unqualified sentence:\n${text}`,
            )
            // THE STATUSES SHARE ONE FORMATTER, so the class-proxy sentence must not appear here.
            // A successor who collapses `unqualified` into `unconfirmed-class-proxy` would tell the
            // user a tokenizer "matches its model generation" when nothing matched anything.
            assert.equal(
                text.includes("matched to its model generation"),
                false,
                "nothing is matched: these routes have no tokenizer at all",
            )
            // And no withdrawn executable may surface in user-facing text.
            for (const withdrawn of [
                "kimiK3Literal",
                "glm53Literal",
                "deepseekV4ProLiteral",
                "gemma4E4bItLiteral",
            ]) {
                assert.equal(text.includes(withdrawn), false, `${withdrawn} must not be shown`)
            }

            // QUIET ON THE SECOND TRANSFORM - distinguishable from "never spoke", because the
            // first drain above was asserted non-empty.
            const second = await transformAndDisclose(session, client)
            assert.deepEqual(second, [], "the second transform discloses nothing")
        })
    }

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
        const root = "ses_cp058_l9u_root"
        const client = ancestryClient({ ses_cp058_l9u_childA: root, ses_cp058_l9u_childB: root })

        const childA = await disclosureSession(DISCLOSURE_ROUTES.kimi, {
            sessionId: "ses_cp058_l9u_childA",
        })
        const childB = await disclosureSession(DISCLOSURE_ROUTES.kimi, {
            sessionId: "ses_cp058_l9u_childB",
        })

        const firstDrain = await transformAndDisclose(childA, client)
        assert.equal(firstDrain.length, 1)
        assert.equal(firstDrain[0].ownerSessionId, root, "the notice is addressed to the ROOT")

        // B's contribution arrives after A's was taken: it must leave a trace on the record rather
        // than mint a second notice for the same user.
        const secondDrain = await transformAndDisclose(childB, client)
        assert.deepEqual(secondDrain, [], "the second child does not mint a second notice")
        assert.deepEqual(firstDrain[0].contributingSessionIds, [
            "ses_cp058_l9u_childA",
            "ses_cp058_l9u_childB",
        ])
    })

    it("NO-NOTICE CONTROL: an exact Claude route discloses nothing, before OR after preparation", async () => {
        const session = await disclosureSession(DISCLOSURE_ROUTES.exactOpus)
        // ⚠ THIS LINE ASSERTED `engine-not-prepared` IN THE FIRST DRAFT OF L9-U, AND THAT WAS A
        // PREMISE WRITTEN WITHOUT BEING RUN. A selection taken before `prepareFor` does NOT report
        // a lifecycle fallback here: `selectProfile` finds no published counter, calls
        // `prepareDependencySync` (`registry.ts:542-544`), and every shipped registration carries
        // `loadSync` - so the dependency is prepared in that call and the selection returns `exact`
        // with `fallbackCause: null`. The corrected assertion is the one below, and it is a
        // STRONGER property than the one it replaces: EP-5's bounded synchronous path is what keeps
        // a pre-preparation consumer off legacy arithmetic.
        assert.equal(session.unprepared.admission, "exact")
        assert.equal(session.unprepared.fallbackCause, null)
        assert.equal(noticeStatusFor(session.unprepared), null)
        // ...and the SYNCHRONOUS path is what did it, rather than an eager preparation upstream.
        // Without this the two assertions above are equally consistent with a registry that had
        // already loaded everything at construction, which would make the "before" half vacuous.
        const synchronous = session.registry.synchronousFallbacks()
        assert.equal(synchronous.length, 1, "exactly one bounded synchronous preparation")
        assert.equal(synchronous[0]!.surface, "selection")
        // THE SUPPORTED QUIET. A qualified model is not an unsupported one (A4).
        assert.equal(session.selection.admission, "exact")
        assert.equal(noticeStatusFor(session.selection), null)
        const drained = await transformAndDisclose(session, ancestryClient())
        assert.deepEqual(drained, [], "a supported model is not an unsupported one (A4)")
    })
})
