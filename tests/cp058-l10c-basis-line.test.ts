import { describe, it } from "node:test"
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
import { GPT_GENERATION_CLASS_POLICY_ID } from "../lib/accounting/model-registrations.js"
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

/**
 * CP-ctx-058 L10c — THE `basis:` LINE IS REMOVED FROM `<context-topology>`, ON EVERY ROUTE.
 *
 * User ruling, 2026-09-18, on being shown that the agent-facing block carried
 * `basis: declared fallback (…)` on non-exact routes: *"That also should be removed."* It restates
 * the ruling he had given the same day against the (separate, already-removed) user-facing notice:
 * *"it provides no information upon which an agent or a user may act — it is by it's nature not
 * supporting either user or agent."*
 *
 * WHAT THIS FILE PINS, AND WHY IT IS NOT MERELY AN ABSENCE TEST. An absence assertion
 * (`no line starts with "basis:"`) is necessary and nowhere near sufficient: it passes just as
 * happily if the renderer broke and emitted nothing at all, and it says nothing about the
 * requirement that *the rest of the block be byte-identical*. So the assertions here are
 * exact-equality against a measured golden, plus a one-line-difference assertion against the
 * measured PRE-REMOVAL form.
 *
 * PROVENANCE OF THE TWO PINNED BLOCKS. Both were rendered at `5479b99` — the pre-removal tip —
 * through this same producer path, and transcribed from that run rather than retyped. The
 * box-drawing and em-dash characters are written as `\u2502`/`\u2014` escapes so the bytes under
 * test can never depend on this file's own encoding.
 *
 * THE FIXTURE IS DELIBERATELY EMPTY-CENSUS. With no counted units every band is a known zero and
 * `fixed` is a supplied literal, so the block is independent of which counter the route selected.
 * That is what makes "all three routes now render byte-identical blocks" a statement about the
 * removal rather than about three counters happening to agree. A census with real text would make
 * each route's grid differ by arithmetic and destroy the comparison.
 */

// ---------------------------------------------------------------------------------------------
// Harness — the production path, not a hand-built decision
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
 * Every registered profile, stubbed with its own arithmetic, so the suite stays hermetic — no
 * vocabulary asset and no `gpt-tokenizer` load. The stubs cannot affect the rendered block here:
 * the census is empty, so nothing is counted.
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
 * Mirrors `cp058-l8a-basis-text.test.ts`'s harness deliberately rather than importing it:
 * importing a `.test.ts` module would re-register every one of its suites in this run. The
 * PRODUCERS are the production ones either way.
 */
async function liveDecision(identity: {
    providerId: string
    modelId: string
    apiModelId: string | null
}): Promise<CounterDecision> {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        profiles: stubbedProfiles(),
    })
    // Preparation is an ingress's job; `reading-provenance.ts` performs none. Without it a
    // qualified identity reports `engine-not-prepared` and its epoch names legacy — which would
    // silently turn the exact-Claude arm into a third fallback arm.
    await registry.prepareFor(identity)
    const state = createSessionState(registry)
    const sessionId = `ses_cp058_l10c_${++sequence}`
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
    return decideObservationCounter(state)
}

const observationInput = (decision: CounterDecision): TopologyObservationInput => ({
    messageIds: ["m0"],
    census: { units: [], unattributed: [], nonText: [], incomplete: [] } as CensusComposition,
    decision,
    fixed: { kind: "available", tokens: 41_200 },
})

function blockFor(decision: CounterDecision): string {
    const observation = buildTopologyObservation(observationInput(decision))
    assert.equal(
        observation.kind,
        "available",
        `fixture: the observation must render, got ${JSON.stringify(observation)}`,
    )
    return renderTopology(
        (observation as Extract<typeof observation, { kind: "available" }>).input,
    )
}

// ---------------------------------------------------------------------------------------------
// The three routes the ruling names
// ---------------------------------------------------------------------------------------------

/**
 * Unregistered → declared fallback whose `counterId` is the legacy DESCRIPTOR TRIPLE.
 *
 * MOVED AT THE PHASE-B MERGE from `opencode/kimi-k3` to `google/antigravity-gemini-3.1-pro`,
 * for exactly the reason the proxy arm below was moved at L7: B-L6 measured Kimi's gateway and
 * promoted the route to `exact`, so Kimi now reaches a VALIDATED counter and can no longer play
 * the unregistered part. Leaving it here would have collapsed this guard's legacy arm onto its
 * exact arm — the same silent-degradation failure the note below warns about, arriving from the
 * other side.
 *
 * Gemini 3.1 Pro is the right successor rather than a convenient one: it is a REAL roster route
 * (`principal-gemini` runs it), it is deliberately left unqualified — the Gemma-4 profile ships
 * and is conformant, but 3.1 is not the route B-L6 measured and EP-4 forbids inheriting 3.8's
 * evidence — and `google` is not a corroborated provider, so neither registry step can reach it.
 * Its `apiModelId` is carried rather than nulled because that is the adversarial shape: it proves
 * the fallback is reached even when the route DOES report an API identity.
 *
 * ⚠ Do NOT "restore" this to a measured route. Every assertion in this file would still pass.
 */
const LEGACY = {
    providerId: "google",
    modelId: "antigravity-gemini-3.1-pro",
    apiModelId: "gemini-3.1-pro-preview",
} as const
/**
 * Registered as a generation-class proxy → declared fallback carrying a `classProxyId`.
 *
 * MOVED AT L7 from `gpt-6-astra` to `gpt-5.6-terra`, and the move is the point rather than a
 * detail. This constant's job is to be a GENUINE class proxy, because the fixture guard below
 * needs three routes on three different arms — without one, "all three render the same block"
 * could be true because all three took the same path. L7 promoted `gpt-6-astra` and
 * `gpt-5.6-sol` to `exact` on their own route evidence and left `gpt-5.6-terra` unmeasured, so
 * astra can no longer play this part and terra is the only GPT route that can.
 *
 * ⚠ Do NOT "restore" this to astra. Re-pointing it at a promoted route silently collapses the
 * guard's proxy arm onto its exact arm, and every assertion here would still pass.
 */
const GPT_PROXY = { providerId: "openai", modelId: "gpt-5.6-terra", apiModelId: null } as const
/** Exact registration → validated; this route NEVER carried a basis line, before or after. */
const EXACT = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
} as const

const GRID =
    "<context-topology>\n" +
    "band             text    tools  regions   blocks \u2502 managed\n" +
    "1 (0-20%)           \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "2 (20-40%)          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "3 (40-60%)          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "4 (60-80%)          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "5 (80-100%)         \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "fixed          ~41.2K   system prompt, tool definitions\n"

/** Historical block retained as the independent mapping target: 9 lines, 448 characters. */
const GOLDEN = GRID + "</context-topology>"

// CP-ctx-067 B2: retain the measured historical pin unchanged; pin the approved six-column
// rendering independently and map ONLY the two new known-zero columns and user label back.
const CURRENT_GOLDEN =
    "<context-topology>\n" +
    "band             user  assistant  reasoning    tools  regions   blocks \u2502 managed\n" +
    "1 (0-20%)           \u2014          \u2014          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "2 (20-40%)          \u2014          \u2014          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "3 (40-60%)          \u2014          \u2014          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "4 (60-80%)          \u2014          \u2014          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "5 (80-100%)         \u2014          \u2014          \u2014        \u2014        \u2014        \u2014 \u2502       \u2014\n" +
    "fixed          ~41.2K   system prompt, tool definitions\n</context-topology>"

function mapApprovedColumnsBack(block: string): string {
    return block.split("\n").map((line) => {
        if (line.startsWith("band ")) {
            assert.equal(line.slice(21, 43), "  assistant  reasoning")
            assert.equal(line.slice(0, 21), "band             user")
            return "band             text" + line.slice(43)
        }
        if (/^[1-5] \(\d+-\d+%\)/.test(line)) {
            assert.equal(line.slice(21, 43), "          \u2014          \u2014", "empty census: new columns MUST be known zero")
            return line.slice(0, 21) + line.slice(43)
        }
        return line
    }).join("\n")
}

/**
 * What the GPT class-proxy route rendered at `5479b99`. Pinned as the instrument's positive
 * control: the equality above can only be trusted if this file can tell the two forms apart.
 *
 * The legacy route's pre-removal line is not pinned as a literal because its `counterId` embeds
 * the asset lock closure's SHA-256, which a future asset change would move for reasons unrelated
 * to this removal. Its shape is asserted structurally instead, and its measured form at
 * `5479b99` was:
 *   basis: declared fallback (["legacy-claude2","0.0.4","lock-closure-sha256:f1c6477188…"])
 */
const PRE_REMOVAL_GPT = GRID + "basis: declared fallback (gpt-generation-class-o200k)\n</context-topology>"

describe("CP-ctx-058 L10c — <context-topology> renders no basis line on any route", () => {
    it("FIXTURE GUARD: the three routes really are three different counter decisions", async () => {
        const [legacy, proxy, exact] = await Promise.all([
            liveDecision(LEGACY),
            liveDecision(GPT_PROXY),
            liveDecision(EXACT),
        ])
        // Without this, "all three render the same block" could be true because all three took the
        // same path — which would measure one route three times and prove nothing about the other two.
        assert.equal(legacy.kind, "declared-fallback", "LEGACY must reach a declared fallback")
        assert.equal(proxy.kind, "declared-fallback", "GPT_PROXY must reach a declared fallback")
        assert.equal(exact.kind, "validated", "EXACT must reach a validated counter")
        assert.equal(
            legacy.kind === "declared-fallback" ? legacy.classProxyId : "MISSING",
            null,
            "LEGACY names no class policy — it is the descriptor-triple arm",
        )
        assert.equal(
            proxy.kind === "declared-fallback" ? proxy.classProxyId : "MISSING",
            GPT_GENERATION_CLASS_POLICY_ID,
            "GPT_PROXY names its class policy — it is the arm whose line differed from LEGACY's",
        )
    })

    it("INSTRUMENT CONTROL: the pinned pre-removal form differs from the golden by exactly the basis line", () => {
        assert.notEqual(
            PRE_REMOVAL_GPT,
            GOLDEN,
            "the two pinned forms are identical — this file could not observe the removal",
        )
        const removed = PRE_REMOVAL_GPT.split("\n").filter((l) => !l.startsWith("basis: "))
        assert.equal(
            PRE_REMOVAL_GPT.split("\n").length - removed.length,
            1,
            "the pre-removal pin must carry exactly one basis line",
        )
        assert.equal(
            removed.join("\n"),
            GOLDEN,
            "the golden must be the pre-removal form MINUS its basis line and nothing else",
        )
    })

    for (const [label, identity] of [
        ["LEGACY (descriptor triple)", LEGACY],
        ["GPT class proxy (policy)", GPT_PROXY],
        ["EXACT Claude (never marked)", EXACT],
    ] as const) {
        it(`${label}: renders the golden block, byte for byte`, async () => {
            const block = blockFor(await liveDecision(identity))
            assert.equal(block, CURRENT_GOLDEN)
            assert.equal(mapApprovedColumnsBack(block), GOLDEN)
        })
    }

    it("the three routes now render byte-identical blocks", async () => {
        const blocks = await Promise.all(
            [LEGACY, GPT_PROXY, EXACT].map(async (i) => blockFor(await liveDecision(i))),
        )
        assert.equal(new Set(blocks).size, 1, "the routes still differ in the rendered block")
        // Before the removal this set held THREE members: the descriptor triple, the class policy,
        // and the unmarked exact route. Collapsing to one IS the change.
        assert.equal(blocks[0], CURRENT_GOLDEN)
        assert.equal(mapApprovedColumnsBack(blocks[0]), GOLDEN)
    })

    it("THE EXACT ROUTE'S OLD BYTES SURVIVE: only B2's approved columns differ from 5479b99", async () => {
        // L10c removed a line this route never had. B2 now adds columns; mapping only those
        // columns back must still reproduce the historical exact-route block byte for byte.
        const block = blockFor(await liveDecision(EXACT))
        assert.equal(block, CURRENT_GOLDEN)
        assert.equal(mapApprovedColumnsBack(block), GOLDEN)
        assert.equal(GOLDEN.split("\n").length, 9)
        assert.equal(GOLDEN.length, 448)
    })

    it("no route's block carries basis vocabulary at all", async () => {
        // NECESSARY, NOT SUFFICIENT — recorded as such. This passes on an empty string too, which
        // is why the equality assertions above are the real guard and this is a legibility check
        // for a reader scanning the file.
        for (const identity of [LEGACY, GPT_PROXY, EXACT]) {
            const block = blockFor(await liveDecision(identity))
            assert.equal(block.includes("basis:"), false)
            assert.equal(block.includes("declared fallback"), false)
            assert.match(block, /^fixed/m, "the block itself must still render")
        }
    })
})
