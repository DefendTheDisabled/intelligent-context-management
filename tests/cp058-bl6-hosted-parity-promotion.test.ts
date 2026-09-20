import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import type { OrdinaryCounterProfileRegistration } from "../lib/accounting/ordinary-body-counter.js"
import {
    GPT_GENERATION_CLASS_POLICY_ID,
    O200K_BODY_PROFILE_ID,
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

    it("CONTROL: the DECISION still discriminates, though the render no longer can", async () => {
        // ⚠ RE-AIMED AT THE PHASE-B MERGE, and BOTH halves of the original had to move.
        //
        // This leaf was written to answer a real objection: the silences above are equally
        // consistent with "this renderer emits no basis line for anything". On the Phase-B branch
        // that objection was answerable, because the GPT class proxy still rendered
        // `basis: declared fallback (<policy>)`. The merge's other parent makes the objection
        // TRUE — L10c removed the `basis:` line from `topology-surface.ts` for every route on the
        // user's 2026-09-18 ruling — so a control asserting that line is asserting text that no
        // longer exists, and no re-pointing of the route could save it.
        //
        // ITS SUBJECT ALSO MOVED. The control used `gpt-6-astra`, which L7 promoted to `exact` on
        // its own OAuth-route evidence. `gpt-5.6-terra` is the only GPT route still carrying a
        // classProxyId, exactly as `cp058-l10c-basis-line.test.ts` and
        // `cp058-l8a-basis-text.test.ts` both had to move for the same reason.
        //
        // WHAT SURVIVES IS THE REAL PROPERTY. The discrimination did not disappear with the line;
        // it moved to the COUNTER DECISION, which is where the silences above are actually
        // decided. `validated` versus `declared-fallback` still separates a promoted route from an
        // unqualified one, and this arm can still fail — if the registry stopped admitting the
        // class policy, `classProxyId` would go null here while every silence above kept passing.
        const { decision } = await liveDecision({
            providerId: "openai",
            modelId: "gpt-5.6-terra",
            apiModelId: null,
        })
        assert.equal(decision.kind, "declared-fallback", "the surviving class proxy is not validated")
        assert.equal(
            decision.kind === "declared-fallback" ? decision.classProxyId : "MISSING",
            GPT_GENERATION_CLASS_POLICY_ID,
            "the proxy still discloses that its count is a generation-class guess",
        )
        // AND THE RENDER IS SILENT FOR IT TOO — the L10c fact, asserted here rather than left to
        // be inferred from the promoted routes' silence. This is what makes the promoted routes'
        // `basisLine === null` above honest about its own reach: it is a fact about the renderer,
        // not about promotion. `cp058-l10c-basis-line.test.ts` holds the byte-exact form.
        const block = topologyBlockFor(decision)
        assert.equal(basisLine(block), null, "L10c removed the line from the class proxy as well")
        assert.equal(block.includes(O200K_BODY_PROFILE_ID), false, "and it never leaked its executable")
        assert.match(block, /^fixed/m, "the block itself did render")
    })
})

// ---------------------------------------------------------------------------------------------
// CP-ctx-058 B-L6b — the FIFTH hosted route, and the first to share a profile with another.
//
// `opencode-go/deepseek-v4.1-flash` is the route production actually runs (config `a78f6e1` moved
// `associate-deep` onto it hours before B-L6 qualified the base route). It ran its own 16-request
// lane, passed 12/12 at a constant envelope of 175, and is registered on its OWN evidence file.
//
// ⚠ WHY THIS IS A SEPARATE BLOCK RATHER THAN A FIFTH `PROMOTED` ENTRY. Two reasons, and the first
// is mechanical. Widening `PROMOTED` renames the suite-A leaf ("the FOUR promoted routes…"), and
// three rows of `scripts/mutations/cp058-phase-b-l6.json` name that leaf in `expectKills` by
// LITERAL CONTAINMENT — so the rename would report three landed rows OFF TARGET while nothing had
// actually regressed. The second is substantive: B-L6's four leaves assert what B-L6 measured, and
// keeping them at their measured population is what lets a reader tell the two campaigns apart.
//
// THE PROPERTY THAT IS GENUINELY NEW, and it is the reason this block is not ceremonial. Every
// route registered before today bound a profile NO OTHER ROUTE BOUND, so "cites its own evidence"
// and "binds its own table" were the same assertion wearing two hats. This route binds
// `deepseekV4ProCompact` — the table `deepseek-v4-pro` already binds. Binding is therefore
// IDENTICAL on the two rows, and the evidence reference is the ONLY thing distinguishing a route
// that was measured from one that inherited a sibling's result. That is the exact shape EP-4
// forbids, so it is asserted directly rather than as a corollary.
// ---------------------------------------------------------------------------------------------

/** The B-L6b route, and the base route it shares a table with. */
const ROSTER_ROUTE = {
    providerId: "opencode-go",
    modelId: "deepseek-v4.1-flash",
    profileId: "deepseekV4ProCompact",
    evidenceFile: "phase-b-roster-parity-deepseek-v41-flash-retry-20260919.json",
} as const
/** The base route: same gateway, same packed table, a DIFFERENT campaign. */
const BASE_DEEPSEEK = {
    providerId: "opencode-go",
    modelId: "deepseek-v4-pro",
    evidenceFile: "phase-b-hosted-parity-deepseek-20260919.json",
} as const
/**
 * The unpromoted sibling, and this subject has now been re-aimed TWICE for the same good reason.
 *
 * ⚠ RE-AIMED AT B-L6c. This probe previously used `glm-5.3-flash`, which was measured and REFUSED
 * at B-L6b — an excellent negative precisely because its table was never in question. B-L6c then
 * measured it again on an instrument built for a DRIFTING envelope and it PASSED, so it is now
 * registered (see `model-registrations.ts`). A negative that gets promoted stops being a negative:
 * left here, every assertion below would be masked in ordinary use.
 *
 * The replacement is deliberately FICTITIOUS. `glm-5.3-air` is not a route anyone runs, has no
 * registration and no packed asset, and shares the `opencode-go/glm-5.3` prefix — which is exactly
 * the shape a catch-all would swallow. A real-but-unmeasured route would drift into registration
 * the moment someone measured it, which is how this probe lost its subject twice; a fictitious one
 * cannot, so the assertions keep a stable subject while remaining a live test of the rule.
 */
const UNPROMOTED_ROSTER_ROUTE = { providerId: "opencode-go", modelId: "glm-5.3-air" } as const

/** B-L6c: the route this file previously used as its negative, now measured and promoted. */
const GLM_FLASH = {
    providerId: "opencode-go",
    modelId: "glm-5.3-flash",
    profileId: "glm53Compact",
    evidenceFile: "phase-b-roster-frame-consistency-glm53-flash-20260919.json",
} as const
/** Its base route: same gateway, same packed table, a DIFFERENT campaign and a different rule. */
const BASE_GLM = {
    providerId: "opencode-go",
    modelId: "glm-5.3",
    evidenceFile: "phase-b-hosted-parity-glm53-20260919.json",
} as const

describe("CP-ctx-058 B-L6b — a shared TABLE is not a shared qualification", () => {
    it("the registration is exact, binds the shared profile, and cites its OWN campaign", () => {
        const key = routeKey(ROSTER_ROUTE.providerId, ROSTER_ROUTE.modelId)
        const registration = ROUTE_REGISTRATIONS.get(key)
        assert.ok(registration, `${key} must be registered`)
        const own = routeSelfQualification(registration)
        assert.ok(own, `${key} must qualify itself`)
        assert.equal(own.admission, "exact", `${key} was measured on its own lane`)
        assert.equal(own.bodyProfileId, ROSTER_ROUTE.profileId)
        // THE WHOLE STRING, not a suffix. The evidence path is the only field distinguishing this
        // row from an inherited one, so a partial match is not enough to establish it.
        assert.equal(
            own.evidenceRef,
            `testing/model-tokenizers/cp-ctx-058/results/${ROSTER_ROUTE.evidenceFile}`,
        )
        // EP-4: exact means exact about WHICH ROUTE was measured. No API identity was disclosed by
        // this gateway, so claiming one would let a future model row be inherited by name.
        assert.equal(registration.apiModelId, null)
        assert.equal(registration.corroboration, null)
        assert.equal(own.classProxyId, null, "an exact route names no class policy")
    })

    it("THE INHERITANCE IT WOULD HAVE BEEN: it must not cite deepseek-v4-pro's file", () => {
        // The failure this landing could most plausibly have shipped, stated as its own leaf.
        // Pointing the new row at the base route's result file would bind the right table, select
        // the right counter, produce the right numbers, and be WRONG — because no measurement of
        // THIS route would stand behind it. Every other assertion in this file would still pass.
        const rosterOwn = routeSelfQualification(
            ROUTE_REGISTRATIONS.get(routeKey(ROSTER_ROUTE.providerId, ROSTER_ROUTE.modelId))!,
        )
        const baseOwn = routeSelfQualification(
            ROUTE_REGISTRATIONS.get(routeKey(BASE_DEEPSEEK.providerId, BASE_DEEPSEEK.modelId))!,
        )
        assert.ok(rosterOwn && baseOwn)
        // PREMISE, asserted rather than assumed: the two really do share one table. Without this
        // the distinctness below is trivially true of any two unrelated routes.
        assert.equal(
            rosterOwn.bodyProfileId,
            baseOwn.bodyProfileId,
            "premise: these two routes bind the SAME packed table",
        )
        assert.notEqual(rosterOwn.evidenceRef, baseOwn.evidenceRef)
        assert.ok(baseOwn.evidenceRef.endsWith(BASE_DEEPSEEK.evidenceFile))
        assert.equal(
            rosterOwn.evidenceRef.includes(BASE_DEEPSEEK.evidenceFile),
            false,
            "the roster route must not rest on the base route's campaign",
        )
    })

    it("the UNPROMOTED sibling earns nothing, through the real registry", async () => {
        // An unmeasured route is exactly as unqualified as a measured-and-refused one, and the
        // registry must treat them identically. This is the arm that would fail if someone
        // registered a route "since the table matches" — the inference EP-4 exists to refuse, and
        // the one a shared-profile landing is most tempted by.
        const identity = { ...UNPROMOTED_ROSTER_ROUTE, apiModelId: null }
        assert.equal(
            ROUTE_REGISTRATIONS.has(routeKey(identity.providerId, identity.modelId)),
            false,
            `${identity.modelId} must carry no registration`,
        )
        const { decision } = await liveDecision(identity)
        assert.equal(decision.kind, "declared-fallback")
        assert.equal(
            decision.kind === "declared-fallback"
                ? (JSON.parse(decision.counterId) as string[])[0]
                : "MISSING",
            LEGACY_BODY_COUNTER.profileId,
            "an unqualified route counts with the declared incumbent",
        )
        assert.equal(
            decision.kind === "declared-fallback" ? decision.classProxyId : "MISSING",
            null,
            "and names no policy, because no policy caught it either",
        )
    })
})

describe("CP-ctx-058 B-L6c — the refused route, re-measured on an instrument built for drift", () => {
    it("is exact, binds the SHARED glm table, and cites its OWN frame-consistency evidence", () => {
        const key = routeKey(GLM_FLASH.providerId, GLM_FLASH.modelId)
        const registration = ROUTE_REGISTRATIONS.get(key)
        assert.ok(registration, `${key} must be registered after B-L6c`)
        const own = routeSelfQualification(registration)
        assert.ok(own, `${key} must qualify itself`)
        assert.equal(own.admission, "exact", "measured on its own frame-consistency lane")
        assert.equal(own.bodyProfileId, GLM_FLASH.profileId)
        // THE WHOLE STRING. Binding no longer distinguishes this row from an inherited one — the
        // base route binds the very same profile — so the evidence path is the ONLY field that does.
        assert.equal(
            own.evidenceRef,
            `testing/model-tokenizers/cp-ctx-058/results/${GLM_FLASH.evidenceFile}`,
        )
        // EP-4: this gateway disclosed no API identity, so claiming one would let a future model
        // row be inherited by name.
        assert.equal(registration.apiModelId, null)
        assert.equal(registration.corroboration, null)
        assert.equal(own.classProxyId, null, "an exact route names no class policy")
    })

    it("THE INHERITANCE IT WOULD HAVE BEEN: it must not cite glm-5.3's campaign", () => {
        // This landing's most plausible wrong ship. Pointing the new row at the base route's file
        // would bind the right table, select the right counter, produce the right numbers, and be
        // WRONG — no measurement of THIS route would stand behind it, and every other assertion in
        // this describe would still pass. It is also the sharper case than the deepseek pair's,
        // because here the two lanes used DIFFERENT INSTRUMENTS: the base route was qualified by
        // envelope-differencing, which was refuted for this one.
        const flashOwn = routeSelfQualification(
            ROUTE_REGISTRATIONS.get(routeKey(GLM_FLASH.providerId, GLM_FLASH.modelId))!,
        )
        const baseOwn = routeSelfQualification(
            ROUTE_REGISTRATIONS.get(routeKey(BASE_GLM.providerId, BASE_GLM.modelId))!,
        )
        assert.ok(flashOwn && baseOwn)
        // PREMISE, asserted rather than assumed: without this the distinctness below is trivially
        // true of any two unrelated routes.
        assert.equal(
            flashOwn.bodyProfileId,
            baseOwn.bodyProfileId,
            "premise: these two routes bind the SAME packed table",
        )
        assert.notEqual(flashOwn.evidenceRef, baseOwn.evidenceRef)
        assert.ok(baseOwn.evidenceRef.endsWith(BASE_GLM.evidenceFile))
        assert.equal(
            flashOwn.evidenceRef.includes(BASE_GLM.evidenceFile),
            false,
            "the flash route must not rest on the base route's campaign",
        )
    })

    it("costs a Claude session nothing, and costs ITSELF exactly one shared instance", async () => {
        // Three claims in one leaf because they are one property: a fifth exact route must not move
        // the lazy-preparation cost for anyone, including itself.
        const { profiles, loaded } = recordingProfiles()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles,
        })
        assert.equal(loaded.length, 0, "constructing the registry must build nothing")

        // (1) A Claude-only session still builds ZERO compact instances — restated at B-L6c rather
        // than inherited, because the registration count grew again and this is the cost that must
        // not grow with it.
        await registry.prepareFor(DIRECT_OPUS)
        assert.equal(registry.selectPreferred(DIRECT_OPUS).counter.profileId, "claudeUtokV5Opus")
        for (const profileId of COMPACT_PROFILE_IDS) {
            assert.equal(
                loaded.includes(profileId),
                false,
                `a Claude session must not build ${profileId}`,
            )
        }
        assert.deepEqual([...loaded].sort(), [...CLAUDE_FACADES].sort())

        // (2) The flash route then builds EXACTLY ONE more — the glm table.
        const flash = { ...GLM_FLASH, apiModelId: null }
        await registry.prepareFor(flash)
        assert.equal(registry.selectPreferred(flash).counter.profileId, GLM_FLASH.profileId)
        assert.deepEqual(
            [...loaded].sort(),
            [...CLAUDE_FACADES, GLM_FLASH.profileId].sort(),
            `exactly one compact instance, got ${JSON.stringify(loaded)}`,
        )

        // (3) MEASURED, not assumed: the BASE route now reuses it. Preparation is keyed by
        // DEPENDENCY (`descriptor.assetId`) and short-circuits on `dependencyReady`; installation
        // is keyed by `profileId`. Both glm routes resolve to one assetId, so this is a no-op —
        // the same mechanism the deepseek pair established, asserted here through the real registry
        // rather than carried over by analogy.
        const base = { ...BASE_GLM, apiModelId: null }
        await registry.prepareFor(base)
        assert.deepEqual(
            [...loaded].sort(),
            [...CLAUDE_FACADES, GLM_FLASH.profileId].sort(),
            `the base route must reuse the prepared table, got ${JSON.stringify(loaded)}`,
        )
        // AND IT REALLY SELECTS IT — otherwise "no second load" would be equally satisfied by a
        // route that silently fell back to the incumbent.
        assert.equal(registry.selectPreferred(base).counter.profileId, GLM_FLASH.profileId)
        assert.equal(registry.synchronousFallbacks().length, 0, "the ingress beat the sync path")
    })
})

describe("CP-ctx-058 B-L6b — a second route on one table costs a session nothing extra", () => {
    it("alone, it builds EXACTLY ONE instance — the table it shares", async () => {
        const { profiles, loaded } = recordingProfiles()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles,
        })
        assert.equal(loaded.length, 0, "constructing the registry must build nothing")

        const identity = { ...ROSTER_ROUTE, apiModelId: null }
        await registry.prepareFor(identity)
        assert.equal(registry.selectPreferred(identity).counter.profileId, ROSTER_ROUTE.profileId)
        assert.deepEqual([...loaded], [ROSTER_ROUTE.profileId])
        for (const other of [...COMPACT_PROFILE_IDS, ...CLAUDE_FACADES, "o200kBaseLiteral"]) {
            if (other === ROSTER_ROUTE.profileId) continue
            assert.equal(loaded.includes(other), false, `must not build ${other}`)
        }
        assert.equal(registry.synchronousFallbacks().length, 0, "the ingress beat the sync path")
    })

    it("MEASURED, not assumed: preparing BOTH deepseek routes loads the table ONCE", async () => {
        // ⚠ THE QUESTION THIS LANDING HAD TO ANSWER RATHER THAN GUESS. Two routes now bind one
        // profile, so "does the second route cost a second engine?" became askable for the first
        // time. It does not, and the mechanism is worth naming because it is not the obvious one:
        // preparation is keyed by DEPENDENCY (`descriptor.assetId`), and `prepareDependency`
        // short-circuits on `dependencyReady` before any loader runs. Installation is keyed by
        // `profileId`. Both routes resolve to the same assetId, so the second `prepareFor` is a
        // no-op and ONE instance serves both.
        //
        // Asserted through the recording loaders rather than by reading the source, because the
        // claim is about what the shipped registry DOES.
        const { profiles, loaded } = recordingProfiles()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles,
        })
        const base = { ...BASE_DEEPSEEK, apiModelId: null }
        const roster = { ...ROSTER_ROUTE, apiModelId: null }

        await registry.prepareFor(base)
        assert.deepEqual([...loaded], [ROSTER_ROUTE.profileId], "the base route builds the table")

        await registry.prepareFor(roster)
        // THE MEASUREMENT: still exactly one load, not two.
        assert.deepEqual(
            [...loaded],
            [ROSTER_ROUTE.profileId],
            `the second route must reuse the prepared table, got ${JSON.stringify(loaded)}`,
        )
        // AND BOTH ROUTES REALLY DO SELECT IT — otherwise "no second load" would be equally
        // consistent with the second route having silently fallen back to legacy.
        assert.equal(registry.selectPreferred(base).counter.profileId, ROSTER_ROUTE.profileId)
        assert.equal(registry.selectPreferred(roster).counter.profileId, ROSTER_ROUTE.profileId)
        assert.equal(
            registry.selectPreferred(base).counter,
            registry.selectPreferred(roster).counter,
            "one prepared instance, shared by identity",
        )
        assert.equal(registry.synchronousFallbacks().length, 0)
    })

    it("a CLAUDE-ONLY session still builds ZERO compact instances", async () => {
        // The registration count grew; the Claude cost must not have. Restated for B-L6b rather
        // than inherited from suite B, because "four registrations cost nothing" is not the same
        // claim as "five do" — a fifth row joining the wrong dependency group would show here.
        const { profiles, loaded } = recordingProfiles()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles,
        })
        await registry.prepareFor(DIRECT_OPUS)
        assert.equal(registry.selectPreferred(DIRECT_OPUS).counter.profileId, "claudeUtokV5Opus")
        assert.equal(loaded.includes(ROSTER_ROUTE.profileId), false)
        assert.deepEqual([...loaded].sort(), [...CLAUDE_FACADES].sort())
    })
})

describe("CP-ctx-058 B-L6b — the promotion adds no model-visible string", () => {
    it("neither the new route key nor its evidence file reaches the prompt corpus", () => {
        const corpus = modelVisiblePromptCorpus()
        assert.ok(corpus.size >= 16, `census read only ${corpus.size} prompt files`)
        assert.ok(
            [...corpus.values()].some((text) => text.includes("execute-management")),
            "instrument: the census must be able to FIND a token that is present",
        )
        for (const [path, text] of corpus) {
            for (const token of [
                ROSTER_ROUTE.evidenceFile,
                routeKey(ROSTER_ROUTE.providerId, ROSTER_ROUTE.modelId),
                ROSTER_ROUTE.modelId,
                "phase-b-roster-parity",
            ]) {
                assert.equal(
                    text.includes(token),
                    false,
                    `${path} names "${token}"; the promotion must stay invisible to the agent`,
                )
            }
        }
    })

    it("a promoted roster route is VALIDATED; the refused sibling still counts with the incumbent", async () => {
        // THE CONTRAST IS THE TEST. Both routes sit on the same gateway and the same table; only
        // one was measured.
        //
        // ⚠ RE-AIMED AT THE PHASE-B MERGE, and the leaf's TITLE moved with its assertions. It read
        // "a promoted roster route renders NO basis line; the refused sibling renders one" — a
        // contrast at the RENDER, which the merge's other parent abolished: L10c removed the
        // `basis:` line from `topology-surface.ts` for every route, so the refused sibling renders
        // no line either and `assert.ok(refusedLine)` asserted text that no longer exists.
        //
        // THE CONTRAST ITSELF IS UNHARMED, because it was never really about the line. What the
        // line reported was the COUNTER DECISION, and that still separates these two routes
        // exactly as before: the measured one is `validated`, the unmeasured one falls back to the
        // declared incumbent. Reading it at the decision is also strictly better evidence than
        // parsing it back out of a rendered string — see the triple note below, whose own
        // `npm ci` fragility this retires.
        const promoted = await liveDecision({ ...ROSTER_ROUTE, apiModelId: null })
        assert.equal(promoted.decision.kind, "validated")
        const promotedBlock = topologyBlockFor(promoted.decision)
        assert.equal(basisLine(promotedBlock), null)
        assert.equal(promotedBlock.includes(ROSTER_ROUTE.profileId), false)
        assert.equal(promotedBlock.includes(ROSTER_ROUTE.evidenceFile), false)
        assert.match(promotedBlock, /^fixed/m, "the block did render")

        const refused = await liveDecision({ ...UNPROMOTED_ROSTER_ROUTE, apiModelId: null })
        assert.equal(refused.decision.kind, "declared-fallback")
        // ⚠ READ THE PROFILE OUT OF THE TRIPLE, don't substring-match the whole thing. `counterId`
        // is `JSON.stringify([profileId, algorithmRevision, assetId])`, and that third element is a
        // LOCKFILE-DERIVED digest which changes whenever dependencies do. Matching the whole string
        // would make this leaf fail on an unrelated `npm ci`, which is a decaying assertion, not a
        // strict one. An UNREGISTERED route also names no class policy, so this arm carries the
        // descriptor triple rather than the `(<policy>)` form a class proxy carries — asserted
        // below, because it is what separates this arm from the proxy control's arm.
        assert.equal(
            refused.decision.kind === "declared-fallback"
                ? (JSON.parse(refused.decision.counterId) as string[])[0]
                : "MISSING",
            LEGACY_BODY_COUNTER.profileId,
            "the refused sibling counts with the declared incumbent",
        )
        assert.equal(
            refused.decision.kind === "declared-fallback" ? refused.decision.classProxyId : "MISSING",
            null,
            "an unregistered route inherits no class policy from its measured sibling",
        )
        // BOTH blocks are now silent, and that is the L10c fact rather than a promotion effect.
        // Asserted here so the promoted route's silence above is not read as meaning more than it
        // does; `cp058-l10c-basis-line.test.ts` holds the byte-exact form for all three arms.
        assert.equal(basisLine(topologyBlockFor(refused.decision)), null)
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
