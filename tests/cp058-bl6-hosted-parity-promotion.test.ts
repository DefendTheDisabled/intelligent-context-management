import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import type { OrdinaryCounterProfileRegistration } from "../lib/accounting/ordinary-body-counter.js"
import {
    GPT_GENERATION_CLASS_POLICY_ID,
    ROUTE_REGISTRATIONS,
    routeKey,
    routeSelfQualification,
} from "../lib/accounting/model-registrations.js"
import { createSessionState } from "../lib/state/state.js"
import { createReadingProvenanceHandler, observeReadingCurrency } from "../lib/state/reading-provenance.js"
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
 * CP-ctx-058 B-L6 — what the PROMOTION itself owes, beyond the selections it changes.
 *
 * The four hosted Phase-B routes were promoted to `admission: "exact"` on measured hosted-route
 * parity. Three duties follow that no re-aimed leaf elsewhere covers, because each is a property
 * of the promotion as a WHOLE rather than of any one route's selection:
 *
 *   A. EACH ROUTE CITES ITS OWN EVIDENCE. One campaign produced four result files, and §4.5 exists
 *      to keep a shared campaign from becoming a shared qualification.
 *   B. PREPARATION STAYS LAZY. Four new registrations must not cost a Claude session four engines.
 *   C. NOTHING NEW BECAME MODEL-VISIBLE. The promotion edits a data table; if a profile id or an
 *      evidence path reached a rendered surface, that would be a new disclosure nobody designed.
 *
 * ⚠ ON (C), THE HONEST FINDING IS A REMOVAL, NOT AN ADDITION. Before promotion these four routes
 * rendered `basis: declared fallback (legacy-claude2)` in the topology block; a validated counter
 * is UNMARKED (CP-047 §3.1), so they now render no basis line at all. That is the promotion's only
 * model-visible consequence, and suite C asserts it in both directions — nothing added, and the
 * line genuinely gone — rather than reporting a clean grep over the diff.
 */

const noopLogger = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

/** The four routes B-L6 measured, each with the profile and evidence file its own campaign earned. */
const PROMOTED = [
    {
        providerId: "opencode-go",
        modelId: "glm-5.3",
        profileId: "glm53Compact",
        evidenceFile: "phase-b-hosted-parity-glm53-20260919.json",
    },
    {
        providerId: "opencode-go",
        modelId: "deepseek-v4-pro",
        profileId: "deepseekV4ProCompact",
        evidenceFile: "phase-b-hosted-parity-deepseek-20260919.json",
    },
    {
        providerId: "opencode",
        modelId: "kimi-k3",
        profileId: "kimiK3Compact",
        evidenceFile: "phase-b-hosted-parity-kimi-20260919.json",
    },
    {
        providerId: "google",
        modelId: "antigravity-gemini-3.8-flash-high",
        profileId: "gemma4E4bItCompact",
        evidenceFile: "phase-b-hosted-parity-gemma4-20260919.json",
    },
] as const

const COMPACT_PROFILE_IDS = PROMOTED.map((p) => p.profileId)
const CLAUDE_FACADES = ["claudeUtokV5Opus", "claudeUtokV5Sonnet"]
const DIRECT_OPUS = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
} as const

// ---------------------------------------------------------------------------------------------
// A. Own evidence
// ---------------------------------------------------------------------------------------------

describe("CP-ctx-058 B-L6 — a shared campaign is not a shared qualification", () => {
    it("the four promoted routes cite four DISTINCT evidence references", () => {
        const refs = new Map<string, string>()
        for (const route of PROMOTED) {
            const key = routeKey(route.providerId, route.modelId)
            const registration = ROUTE_REGISTRATIONS.get(key)
            assert.ok(registration, `${key} must be registered`)
            const own = routeSelfQualification(registration)
            assert.ok(own, `${key} must qualify itself`)
            assert.equal(own.admission, "exact", `${key} was measured`)
            // NAMED, not merely non-empty. A route pointed at a SIBLING's result file would still
            // be non-empty, still be distinct from the others, and still be wrong — so the file
            // each route cites is asserted against the route, not against the set.
            assert.ok(
                own.evidenceRef.endsWith(route.evidenceFile),
                `${key} must cite its own campaign (${own.evidenceRef})`,
            )
            refs.set(key, own.evidenceRef)
        }
        // THE SET PROPERTY, which the per-route check above does not imply: four routes could each
        // cite "its own" file by name while two of those names were the same string.
        assert.equal(
            new Set(refs.values()).size,
            4,
            `four qualifications require four references, got ${JSON.stringify([...refs])}`,
        )
        // AND NOT THE CLASS POLICY'S. The GPT roster shares ONE reference across three routes
        // precisely because one generation-class measurement qualifies all three — the opposite
        // arrangement, and the reason §4.5's distinction is not merely bookkeeping.
        const gptRefs = new Set(
            [...ROUTE_REGISTRATIONS.values()]
                .map((r) => routeSelfQualification(r))
                .filter((own) => own?.classProxyId === GPT_GENERATION_CLASS_POLICY_ID)
                .map((own) => own!.evidenceRef),
        )
        assert.equal(gptRefs.size, 1, "the GPT roster shares one class measurement")
        for (const ref of refs.values()) {
            assert.equal(gptRefs.has(ref), false, "a measured route must not cite the class evidence")
        }
    })
})

// ---------------------------------------------------------------------------------------------
// B. Lazy preparation
// ---------------------------------------------------------------------------------------------

/**
 * The REAL profile registrations, wrapped so each load is recorded by profile id.
 *
 * ⚠ DELIBERATELY NOT STUBBED. A stub would make every profile available for free, which is exactly
 * the fixture permissiveness that let an earlier CP-058 mutation survive: the thing under test is
 * whether an engine is BUILT, so a fixture that builds nothing can only ever report zero. Wrapping
 * the shipped loaders means a wrong binding loads a wrong real table and the recorder names it.
 */
function recordingProfiles() {
    const loaded: string[] = []
    const profiles: OrdinaryCounterProfileRegistration[] = DEFAULT_PROFILE_REGISTRATIONS.map(
        (entry) => ({
            descriptor: entry.descriptor,
            load: async () => {
                loaded.push(entry.descriptor.profileId)
                return entry.load()
            },
            loadSync: entry.loadSync
                ? () => {
                      loaded.push(entry.descriptor.profileId)
                      return entry.loadSync!()
                  }
                : undefined,
        }),
    )
    return { profiles, loaded }
}

describe("CP-ctx-058 B-L6 — four new registrations cost a session nothing until it uses one", () => {
    it("a CLAUDE-ONLY session builds ZERO compact instances", async () => {
        const { profiles, loaded } = recordingProfiles()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles,
        })
        // REGISTRATION IS NOT PREPARATION, asserted before the ingress runs. If construction built
        // its table eagerly, every assertion below would be about a registry that had already paid.
        //
        // ⚠ `assert.equal(length, 0)` RATHER THAN `deepEqual(loaded, [])`, and not as a style
        // preference: `deepEqual` carries an `asserts actual is T` signature, so comparing a
        // `string[]` against a literal `[]` NARROWS the variable to `never[]` for the rest of the
        // function and every later `loaded.includes(...)` stops compiling. Measured here, not
        // guessed — it is what the typecheck reported.
        assert.equal(loaded.length, 0, "constructing the registry must build nothing")

        await registry.prepareFor(DIRECT_OPUS)
        const selection = registry.selectPreferred(DIRECT_OPUS)
        assert.equal(selection.counter.profileId, "claudeUtokV5Opus")

        // THE DUTY: no compact vocabulary was touched.
        for (const profileId of COMPACT_PROFILE_IDS) {
            assert.equal(
                loaded.includes(profileId),
                false,
                `a Claude session must not build ${profileId}`,
            )
        }
        assert.equal(loaded.includes("o200kBaseLiteral"), false, "nor the GPT package")
        // THE CALIBRATION, without which the four absences above are equally consistent with "this
        // recorder sees nothing at all". Both Claude facades share ONE dependency, so preparing
        // either publishes both — the recorder must show exactly that.
        assert.deepEqual([...loaded].sort(), [...CLAUDE_FACADES].sort())
        assert.equal(registry.synchronousFallbacks().length, 0, "the ingress beat the sync path")
    })

    for (const route of PROMOTED) {
        it(`${route.providerId}/${route.modelId} builds EXACTLY ONE instance — its own`, async () => {
            const { profiles, loaded } = recordingProfiles()
            const registry = await createOrdinaryCounterRegistry({
                legacyCounter: LEGACY_BODY_COUNTER,
                logger: noopLogger,
                profiles,
            })
            assert.equal(loaded.length, 0, "constructing the registry must build nothing")

            const identity = {
                providerId: route.providerId,
                modelId: route.modelId,
                apiModelId: null,
            }
            await registry.prepareFor(identity)
            assert.equal(registry.selectPreferred(identity).counter.profileId, route.profileId)

            // EXACTLY ONE, AND ITS OWN. The four vocabularies sit on four distinct dependencies
            // behind one shared engine, so "one compact table loaded" is a real measurement rather
            // than a consequence of them being bundled — preparing GLM must not ready Kimi.
            assert.deepEqual(
                [...loaded],
                [route.profileId],
                `expected exactly [${route.profileId}], got ${JSON.stringify(loaded)}`,
            )
            // Stated the other way too, so a future registration that quietly joins this
            // dependency is caught by name rather than only by the array length above.
            for (const other of [...COMPACT_PROFILE_IDS, ...CLAUDE_FACADES, "o200kBaseLiteral"]) {
                if (other === route.profileId) continue
                assert.equal(loaded.includes(other), false, `${route.modelId} must not build ${other}`)
            }
            assert.equal(registry.synchronousFallbacks().length, 0, "the ingress beat the sync path")
        })
    }
})

// ---------------------------------------------------------------------------------------------
// C. Nothing new became model-visible
// ---------------------------------------------------------------------------------------------

/** Every shipped prompt surface: the `.md` sources and the generated modules the tools read from. */
function modelVisiblePromptCorpus(): Map<string, string> {
    const corpus = new Map<string, string>()
    const root = new URL("../lib/prompts/", import.meta.url)
    for (const name of readdirSync(root)) {
        if (name.endsWith(".md")) corpus.set(`lib/prompts/${name}`, readFileSync(new URL(name, root), "utf8"))
    }
    const codegen = new URL("_codegen/", root)
    for (const name of readdirSync(codegen)) {
        if (name.endsWith(".generated.ts")) {
            corpus.set(`lib/prompts/_codegen/${name}`, readFileSync(new URL(name, codegen), "utf8"))
        }
    }
    return corpus
}

describe("CP-ctx-058 B-L6 — the promotion adds no model-visible string", () => {
    it("no profile id, evidence path or route key reaches the shipped prompt corpus", () => {
        const corpus = modelVisiblePromptCorpus()
        // INSTRUMENT FIRST. A census that read nothing would report a clean result, and the tool
        // descriptions the agent actually sees are the generated modules rather than the `.md`.
        assert.ok(corpus.size >= 16, `census read only ${corpus.size} prompt files`)
        assert.ok(corpus.has("lib/prompts/system.md"))
        assert.ok(corpus.has("lib/prompts/_codegen/system.generated.ts"))
        // POSITIVE CONTROL: a token that IS present must be found by the same search, or a silent
        // read failure would be indistinguishable from the absences below.
        assert.ok(
            [...corpus.values()].some((text) => text.includes("execute-management")),
            "instrument: the census must be able to FIND a token that is present",
        )

        const introduced = [
            ...COMPACT_PROFILE_IDS,
            ...PROMOTED.map((p) => p.evidenceFile),
            ...PROMOTED.map((p) => routeKey(p.providerId, p.modelId)),
            "phase-b-hosted-parity",
            "route-qualification",
        ]
        for (const [path, text] of corpus) {
            for (const token of introduced) {
                assert.equal(
                    text.includes(token),
                    false,
                    `${path} names "${token}"; the promotion must stay invisible to the agent`,
                )
            }
        }
    })

    it("a promoted route renders NO basis line, and leaks neither its profile nor its evidence", async () => {
        // THE REMOVAL, MEASURED PER ROUTE. Kimi's case is pinned in `cp058-l8a-basis-text.test.ts`
        // as that file's step-1 exact contrast; this covers all four, because one route's
        // rendering establishes nothing about the other three's bindings.
        for (const route of PROMOTED) {
            const label = `${route.providerId}/${route.modelId}`
            const { decision } = await liveDecision({
                providerId: route.providerId,
                modelId: route.modelId,
                apiModelId: null,
            })
            assert.equal(decision.kind, "validated", label)
            const block = topologyBlockFor(decision)
            assert.equal(basisLine(block), null, `${label} must render no basis line`)
            assert.equal(block.includes("declared fallback"), false, label)
            assert.equal(block.includes(route.profileId), false, `${label} must not leak its executable`)
            assert.equal(block.includes(route.evidenceFile), false, `${label} must not leak its evidence`)
            assert.equal(block.includes(route.modelId), false, `${label} must not leak its route`)
            // The block DID render, so every absence above is a property of the rendering rather
            // than of a producer that failed.
            assert.match(block, /^fixed/m, label)
        }
    })

    it("CONTROL: the surface still renders a basis line when one is owed", async () => {
        // Without this the silences above are equally consistent with "this renderer emits no
        // basis line for anything" — which would pass while the GPT class proxy had gone silent
        // and stopped disclosing that its count is a generation-class guess.
        const { decision } = await liveDecision({
            providerId: "openai",
            modelId: "gpt-6-astra",
            apiModelId: null,
        })
        assert.equal(decision.kind, "declared-fallback")
        const block = topologyBlockFor(decision)
        assert.equal(basisLine(block), `basis: declared fallback (${GPT_GENERATION_CLASS_POLICY_ID})`)
    })
})

// ---------------------------------------------------------------------------------------------
// Harness — duplicated from the neighbouring suites deliberately: importing a `.test.ts` module
// would re-register every one of its suites in this run. The PRODUCERS are the production ones.
// ---------------------------------------------------------------------------------------------

let sequence = 0

async function liveDecision(identity: {
    providerId: string
    modelId: string
    apiModelId: string | null
}) {
    const { profiles } = recordingProfiles()
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        profiles,
    })
    // Preparation is an ingress's job; `reading-provenance.ts` performs none. Without it a
    // qualified identity reports `engine-not-prepared` and its epoch names legacy, which would
    // make every assertion above pass for the wrong reason.
    await registry.prepareFor(identity)

    const state = createSessionState(registry)
    const sessionId = `ses_cp058_bl6_${++sequence}`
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
    return { state, registry, decision: decideObservationCounter(state) }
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
    return block.split("\n").find((line) => line.startsWith("basis:")) ?? null
}
