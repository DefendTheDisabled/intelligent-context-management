import { describe, it, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
    createOrdinaryBodyCounter,
    type OrdinaryCounterProfileRegistration,
} from "../lib/accounting/ordinary-body-counter.js"
import {
    createOrdinaryCounterRegistry,
    DEFAULT_PROFILE_REGISTRATIONS,
} from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    GEMINI_3_1_GEMMA_CLASS_POLICY_ID,
    GEMMA_4_E4B_IT_BODY_PROFILE_ID,
    GPT_GENERATION_CLASS_POLICY_ID,
    HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID,
    KIMI_K3_BODY_PROFILE_ID,
    O200K_BODY_PROFILE_ID,
} from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { createSessionState } from "../lib/state/state.js"
import {
    createReadingProvenanceHandler,
    observeReadingCurrency,
} from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import {
    decideObservationCounter,
    type CensusComposition,
    type CounterDecision,
} from "../lib/messages/context-observation.js"
import {
    buildTopologyObservation,
    type TopologyObservationInput,
} from "../lib/messages/topology-observation.js"
import { renderTopology } from "../lib/messages/topology-surface.js"
import {
    countInformational,
    resolveInformationalBasis,
} from "../lib/messages/informational-basis.js"
import {
    formatBasisNotice,
    resetBasisNoticeLedger,
    takeUnattemptedBasisNotices,
} from "../lib/accounting/basis-notice.js"
import { noteBasisUseAtIngress } from "../lib/hooks.js"

/**
 * CP-ctx-058 L8a item 1 — BASIS TEXT FOR A MODEL-LEVEL CLASS PROXY, at the surfaces that render it.
 *
 * ============================================================================================
 * THE PREMISE THIS FILE CORRECTS BEFORE TESTING IT
 * ============================================================================================
 *
 * The brief for this landing asked that FIVE surfaces — the list/cache basis, promote,
 * `/icm context`, the topology fixed tier, and the first-use notice — render
 * `declared fallback (<classProxyId>)`. Two facts about the shipped code make that premise false
 * as written, and both are established by reading the producers rather than inferred:
 *
 *  1. ONLY TWO SURFACES RENDER A BASIS STRING AT ALL. `topology-surface.ts:258` renders
 *     `basis: declared fallback (<classProxyId ?? counterId>)`, and `basis-notice.ts:228` renders
 *     the first-use sentence. The other three consume the SAME decision through
 *     `resolveInformationalBasis` in order to COUNT (`tool-cache.ts:86,144`, `promote.ts:182`,
 *     `context.ts:428`) and emit no basis text whatsoever — `/icm context`'s only basis-derived
 *     string is `unavailable (<cause>)` for a withheld category (`context.ts:566`).
 *  2. THE FIRST-USE NOTICE DELIBERATELY DOES NOT SAY "declared fallback". Its docblock forbids the
 *     vocabulary outright ("no 'basis', no 'admission', no 'declared fallback', no profile ids"),
 *     and `cp058-l4b-notices-and-gates.test.ts` pins that prohibition. It names the policy inside a
 *     plain-language sentence instead.
 *
 * So the property actually owed — and tested here — is ONE property with two renderings and three
 * silences: wherever a class-proxy count is described, the description names the POLICY and never
 * the EXECUTABLE; and where nothing is described, nothing leaks.
 *
 * ⚠ AND THE RENDERING ALREADY LANDED. `2026-09-11T16-04_handoff…` §7.63 deviation 7 records that
 * "`topology-surface.ts` does not yet RENDER the policy into basis text", citing the comment at
 * `context-observation.ts:870`. The comment is stale: L4b landed the render at `1a1e268`
 * (`git log -S 'classProxyId ?? d.basis.counterId'`), and `topology-observation.ts:256-258` says so
 * in the same commit. The stale comment is corrected in this landing. This is the portfolio's
 * technique 9 in a new dress — a claim about behaviour verified against a NEIGHBOURING ARTIFACT
 * (a comment) rather than against the mechanism.
 *
 * ============================================================================================
 * WHAT MAKES THE MODEL-LEVEL CASE A SEPARATE CASE
 * ============================================================================================
 *
 * The route-level proxies resolve at `registry.ts` step 1; Gemini 3.1 Pro resolves at step 2, a
 * different branch that carried a HARDCODED `classProxyId: null` until `01a54b6`. T2 pinned the
 * FIELD on that branch. This file pins the STRING, which is the thing a reader actually sees, and
 * it pins it through the producers rather than by constructing a `CounterDecision` by hand — a
 * hand-built decision would render correctly no matter which branch production takes.
 */

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

const noopLogger = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

/**
 * Every registered profile, stubbed with its OWN arithmetic.
 *
 * Distinct per profile so a case cannot pass by selecting the wrong stub: the counts differ, and
 * the fixture guard below checks the descriptor each identity actually reaches. Stubbing ALL of
 * them (not only Phase B) keeps the suite hermetic — no 32 MB vocabulary and no gpt-tokenizer load
 * — and means `synchronousFallbacks()` must stay empty for the whole run.
 */
function stubbedProfiles(): OrdinaryCounterProfileRegistration[] {
    return DEFAULT_PROFILE_REGISTRATIONS.map((entry, index) => {
        const stub = createOrdinaryBodyCounter(
            entry.descriptor,
            (text) => LEGACY_BODY_COUNTER.count(text) + index + 1,
        )
        return { descriptor: entry.descriptor, load: async () => stub }
    })
}

let sequence = 0

/**
 * Drive a model identity through the production reading path to a live observation decision.
 *
 * Mirrors `cp058-route-first-registry.test.ts`'s `readThrough` deliberately rather than importing
 * it: importing a `.test.ts` module would re-register every one of its suites in this run. The
 * PRODUCERS are the production ones either way — `createReadingProvenanceHandler`,
 * `observeReadingCurrency`, `decideObservationCounter`.
 */
async function liveDecision(identity: {
    providerId: string
    modelId: string
    apiModelId: string | null
}) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        profiles: stubbedProfiles(),
    })
    // Preparation is an ingress's job; `reading-provenance.ts` performs none. Without it a
    // qualified identity reports `engine-not-prepared` and its epoch names legacy, which would
    // make every assertion below pass for the wrong reason.
    await registry.prepareFor(identity)
    assert.deepEqual(
        registry.synchronousFallbacks(),
        [],
        "fixture: a stubbed registry must never reach an engine through the synchronous bounded fallback",
    )

    const state = createSessionState(registry)
    const sessionId = `ses_cp058_l8a_basis_${++sequence}`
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
    assert.ok(observed, "fixture: the production path must produce a currency observation")
    state.ordinaryReadingIdentity = observed.identity
    state.ordinaryCounterEpoch = observed.epoch
    state.modelLimitsFor = observed.identity
    return { state, sessionId, registry, decision: decideObservationCounter(state) }
}

const census = (): CensusComposition => ({
    units: [],
    unattributed: [],
    nonText: [],
    incomplete: [],
})

const observationInput = (decision: CounterDecision): TopologyObservationInput => ({
    messageIds: ["m0"],
    census: census(),
    decision,
    fixed: { kind: "available", tokens: 41_200 },
})

/** The rendered topology block for a live decision, through the real observation builder. */
function topologyBlockFor(decision: CounterDecision): string {
    const observation = buildTopologyObservation(observationInput(decision))
    assert.equal(
        observation.kind,
        "available",
        `fixture: the observation must render, got ${JSON.stringify(observation)}`,
    )
    return renderTopology((observation as Extract<typeof observation, { kind: "available" }>).input)
}

/** The single `basis:` line, or null when the surface renders none. */
function basisLine(block: string): string | null {
    const line = block.split("\n").find((l) => l.startsWith("basis:"))
    return line ?? null
}

const GEMINI_3_1 = {
    providerId: "google",
    modelId: "antigravity-gemini-3.1-pro",
    apiModelId: "gemini-3.1-pro-preview",
} as const
const KIMI = { providerId: "opencode", modelId: "kimi-k3", apiModelId: null } as const
const GPT = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: null } as const
const EXACT_OPUS = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
} as const

// ---------------------------------------------------------------------------------------------
// A. The topology basis line
// ---------------------------------------------------------------------------------------------

describe("CP-058 L8a item 1 — the topology basis line names the POLICY, at both levels", () => {
    it("MODEL-LEVEL (step 2): Gemini 3.1 Pro renders its own policy, never the Gemma-4 executable", async () => {
        const { decision } = await liveDecision(GEMINI_3_1)
        // The premise, asserted rather than assumed: a fallback that reached legacy would render a
        // basis line too, and this case would then be about the wrong branch entirely.
        assert.equal(decision.kind, "declared-fallback")
        // `counterId` is `JSON.stringify([profileId, algorithmRevision, assetId])`, so the profile
        // is read out of the triple rather than matched as a substring of the whole.
        assert.equal(
            decision.kind === "declared-fallback"
                ? (JSON.parse(decision.counterId) as string[])[0]
                : "MISSING",
            GEMMA_4_E4B_IT_BODY_PROFILE_ID,
            "premise: the count really was taken by the Gemma-4 profile",
        )

        const block = topologyBlockFor(decision)
        assert.equal(
            basisLine(block),
            `basis: declared fallback (${GEMINI_3_1_GEMMA_CLASS_POLICY_ID})`,
        )
        // THE DISCRIMINATOR. The executable is what a reader must NOT be shown: an exact
        // registration for these weights would select the same engine, so naming it would report
        // exact-model evidence for a documentary mapping.
        assert.equal(
            block.includes(GEMMA_4_E4B_IT_BODY_PROFILE_ID),
            false,
            "the Gemma-4 executable must not appear anywhere in the rendered block",
        )
    })

    it("EQUALITY CONTROL (step 1): a route-level proxy renders the same SHAPE with its own policy", async () => {
        const { decision } = await liveDecision(KIMI)
        assert.equal(decision.kind, "declared-fallback")
        const block = topologyBlockFor(decision)
        assert.equal(
            basisLine(block),
            `basis: declared fallback (${HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID})`,
        )
        assert.equal(block.includes(KIMI_K3_BODY_PROFILE_ID), false)
    })

    it("EQUALITY CONTROL: the GPT generation proxy is unchanged by the model-level arm", async () => {
        const { decision } = await liveDecision(GPT)
        assert.equal(decision.kind, "declared-fallback")
        const block = topologyBlockFor(decision)
        assert.equal(
            basisLine(block),
            `basis: declared fallback (${GPT_GENERATION_CLASS_POLICY_ID})`,
        )
        assert.equal(block.includes(O200K_BODY_PROFILE_ID), false)
    })

    it("NO-FALLBACK CONTROL: an exact Claude route renders NO basis line at all", async () => {
        // A validated counter is unmarked (CP-047 §3.1). Without this the three cases above would
        // be equally consistent with "the surface always prints a basis line".
        const { decision } = await liveDecision(EXACT_OPUS)
        assert.equal(decision.kind, "validated")
        assert.equal(
            decision.kind === "validated" ? decision.classProxyId : "MISSING",
            null,
            "premise: an exact registration names no policy",
        )
        const block = topologyBlockFor(decision)
        assert.equal(basisLine(block), null)
        assert.equal(block.includes("declared fallback"), false)
        // The block itself DID render — otherwise the absence above would prove only that the
        // producer failed.
        assert.match(block, /^fixed/m)
    })
})

// ---------------------------------------------------------------------------------------------
// B. The first-use notice
// ---------------------------------------------------------------------------------------------

describe("CP-058 L8a item 1 — the first-use notice names the POLICY, at both levels", () => {
    beforeEach(() => resetBasisNoticeLedger())

    /** Count once so the notice's actual-use gate opens, then drive the real ingress. */
    async function noticeFor(identity: {
        providerId: string
        modelId: string
        apiModelId: string | null
    }): Promise<string | null> {
        const { state, sessionId } = await liveDecision(identity)
        const counted = countInformational(resolveInformationalBasis(state), "some body text")
        assert.notEqual(counted, undefined, "premise: the session must actually have counted")
        await noteBasisUseAtIngress(undefined, state, sessionId, noopLogger as any, "sizing")
        const due = takeUnattemptedBasisNotices()
        return due.length === 0 ? null : formatBasisNotice(due[0])
    }

    it("MODEL-LEVEL: the notice names the Gemini policy, not the Gemma-4 executable", async () => {
        const text = await noticeFor(GEMINI_3_1)
        assert.ok(text, "an unconfirmed class proxy is a disclosable status")
        assert.ok(
            text.includes(
                `ICM is counting it with a tokenizer matched to its model generation (${GEMINI_3_1_GEMMA_CLASS_POLICY_ID}), which matches its model generation but has not been confirmed against this exact model.`,
            ),
            `notice did not carry the policy sentence:\n${text}`,
        )
        assert.equal(text.includes(GEMMA_4_E4B_IT_BODY_PROFILE_ID), false)
        // The prohibition L4b pinned, re-asserted HERE because this is a new call site into the
        // same formatter and the vocabulary rule is what makes the sentence readable at all.
        assert.equal(text.includes("declared fallback"), false)
    })

    it("EQUALITY CONTROL: a route-level proxy produces the same sentence with its own policy", async () => {
        const text = await noticeFor(KIMI)
        assert.ok(text)
        assert.ok(
            text.includes(
                `a tokenizer matched to its model generation (${HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID})`,
            ),
            `notice did not carry the policy sentence:\n${text}`,
        )
        assert.equal(text.includes(KIMI_K3_BODY_PROFILE_ID), false)
    })

    it("NO-NOTICE CONTROL: an exact Claude route discloses nothing", async () => {
        // `noticeStatusFor` returns null for `exact`, so the ingress returns before recording. The
        // control discriminates: without it, "the notice named the policy" would be satisfied by a
        // surface that announces every session.
        assert.equal(await noticeFor(EXACT_OPUS), null)
    })
})

// ---------------------------------------------------------------------------------------------
// C. The three amount surfaces — what they actually do, asserted as what they actually do
// ---------------------------------------------------------------------------------------------

describe("CP-058 L8a item 1 — the amount surfaces carry the policy's COUNT and render no basis text", () => {
    it("the one decision the cache, promote and `/icm context` share carries the policy", async () => {
        // A4: "One report and its component estimates use that same decision." All three reach it
        // through `resolveInformationalBasis`, so pinning the decision pins all three at once —
        // and the count they take is the PROXY'S engine, not legacy arithmetic.
        const { state } = await liveDecision(GEMINI_3_1)
        const decision = resolveInformationalBasis(state)
        assert.equal(decision.kind, "declared-fallback")
        assert.equal(
            decision.kind === "declared-fallback" ? decision.classProxyId : "MISSING",
            GEMINI_3_1_GEMMA_CLASS_POLICY_ID,
        )
        const viaProxy = countInformational(decision, "abcdefghij")
        assert.notEqual(viaProxy, undefined)
        assert.notEqual(
            viaProxy,
            LEGACY_BODY_COUNTER.count("abcdefghij"),
            "the amount surfaces must count with the proxy's engine, not with legacy arithmetic",
        )
    })

    it("MEASURED, NOT ASSUMED: no amount surface emits basis text, so none can leak the executable", async () => {
        // The brief expected a rendered `declared fallback (<policy>)` here. It does not exist:
        // these surfaces render AMOUNTS. Asserting the silence is what keeps the finding honest —
        // if a future landing adds basis text to `/icm context` or promote, this fails and the
        // author is sent to the two renderers above rather than inventing a third phrasing.
        const sources = ["lib/commands/context.ts", "lib/commands/promote.ts", "lib/state/tool-cache.ts"]
        const { readFileSync } = await import("node:fs")
        const root = new URL("../", import.meta.url)
        for (const relative of sources) {
            const text = readFileSync(new URL(relative, root), "utf8")
            // POSITIVE CONTROL for the read itself: each of these files demonstrably reaches the
            // shared decision, so an empty or wrong read cannot pass as "no basis text".
            assert.ok(
                text.includes("resolveInformationalBasis"),
                `instrument: ${relative} must be the file that resolves the shared basis`,
            )
            const code = text
                .split("\n")
                .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
                .join("\n")
            assert.equal(
                /declared fallback/.test(code),
                false,
                `${relative} now renders basis text; the two renderers in this file are its precedent`,
            )
        }
    })
})
