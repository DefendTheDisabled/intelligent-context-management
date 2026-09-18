import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    KIMI_K3_BODY_COUNTER_DESCRIPTOR,
    loadKimiK3BodyCounter,
} from "../lib/accounting/kimi-k3-body-counter.js"
import {
    DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
    GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
    GLM_5_3_BODY_COUNTER_DESCRIPTOR,
    loadDeepseekV4ProBodyCounter,
    loadGemma4E4bItBodyCounter,
    loadGlm53BodyCounter,
} from "../lib/accounting/hf-json-body-counter.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { O200K_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/o200k-body-counter.js"
import { vocabularyAssetEngineTelemetry } from "../lib/accounting/vocabulary-asset-engine.js"
import { qualifiedVocabularyAsset } from "../lib/accounting/qualified-inventory.js"
import type {
    OrdinaryBodyCounter,
    OrdinaryCounterProfileRegistration,
} from "../lib/accounting/ordinary-body-counter.js"

/**
 * CP-ctx-058 L8a — Phase-B preparation lifecycle and T8 per-dependency isolation.
 *
 * THE CLAIM UNDER TEST is not "each profile works" (T3 establishes that) but "each profile's
 * failure is CONTAINED". Four vendored vocabularies are four dependencies, so a corrupt GLM asset
 * must disable exactly GLM — and the three Hugging-Face profiles sharing one RULE and one LOADER
 * must not thereby share a fate with each other's bytes.
 *
 * ⚠ THIS SUITE DRIVES THE VERIFICATION STAGE. Design Rev 2 §3 asks that the shared-loader failure
 * be produced by "the real module-resolution/import seam AFTER pin verification". It is produced
 * here one step earlier, at loader-identity VERIFICATION. What Rev 2's requirement guards against
 * is three fixture loaders throwing independently and being mistaken for one shared cause; that
 * substance IS established below — ONE shared cause, THREE distinct dependency ids, three separate
 * failure records, and Kimi/Claude/o200k unaffected.
 *
 * THE IMPORT STAGE IS NOW EXERCISED TOO, in `cp058-l8a-loader-import.test.ts`. Read the two
 * together: both stages raise the SAME code, `loader-identity`, so neither suite alone identifies
 * which one ran, and that sibling discriminates them on the one phrase only the import stage can
 * truthfully say ("after its bytes verified", `vocabulary-asset-engine.ts:376`). This suite is its
 * confusable negative control.
 *
 * ⚠ AND THE CLAIM THAT STOOD HERE WAS WRONG, which is worth keeping rather than quietly deleting.
 * It read: "there is no seam that can make `await import(entry)` fail for a test … the only way to
 * break it is to corrupt the installed `node_modules` tree". That conflated RESOLUTION with
 * LOADING. The specifier is indeed the inventory's and resolution is indeed the process's own — but
 * a module load runs `resolve` THEN `load`, and hooking only `load` leaves `import.meta.resolve`
 * and every `readFile` digest check on the real tree while the module itself fails to evaluate.
 * Nothing is corrupted and no other suite is touched, because the hook lives in a child process.
 * The false step was reasoning from one stage of a mechanism to a conclusion about all of it.
 */

const ASSETS = new URL("../lib/accounting/assets/", import.meta.url)
const FIXTURES = new URL("./fixtures/cp058-phase-b/", import.meta.url)

const PHASE_B = [
    {
        profileId: "kimiK3Literal",
        directory: "kimi-k3",
        descriptor: KIMI_K3_BODY_COUNTER_DESCRIPTOR,
        load: loadKimiK3BodyCounter,
        files: ["kimi-k3/tiktoken.model", "kimi-k3/selected-profile.json"],
    },
    {
        profileId: "glm53Literal",
        directory: "glm-5-3",
        descriptor: GLM_5_3_BODY_COUNTER_DESCRIPTOR,
        load: loadGlm53BodyCounter,
        files: [
            "glm-5-3/tokenizer.json",
            "glm-5-3/tokenizer_config.json",
            "glm-5-3/selected-profile.json",
        ],
    },
    {
        profileId: "deepseekV4ProLiteral",
        directory: "deepseek-v4-pro",
        descriptor: DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
        load: loadDeepseekV4ProBodyCounter,
        files: [
            "deepseek-v4-pro/tokenizer.json",
            "deepseek-v4-pro/tokenizer_config.json",
            "deepseek-v4-pro/selected-profile.json",
        ],
    },
    {
        profileId: "gemma4E4bItLiteral",
        directory: "gemma-4-e4b-it",
        descriptor: GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
        load: loadGemma4E4bItBodyCounter,
        files: [
            "gemma-4-e4b-it/tokenizer.json",
            "gemma-4-e4b-it/tokenizer_config.json",
            "gemma-4-e4b-it/selected-profile.json",
        ],
    },
] as const

/** A row and its official expected count, so "still counting" means "still counting CORRECTLY". */
function expectedRow(profileId: string, rowId: string): { text: string; count: number } {
    const corpus = JSON.parse(readFileSync(new URL("corpus.json", FIXTURES), "utf8")) as {
        cases: { id: string; text: string }[]
    }
    const expectation = JSON.parse(readFileSync(new URL(`${profileId}.json`, FIXTURES), "utf8")) as {
        expected: { id: string; count: number }[]
    }
    const row = corpus.cases.find((entry) => entry.id === rowId)
    const expected = expectation.expected.find((entry) => entry.id === rowId)
    assert.ok(row && expected, `fixture premise: ${profileId} must carry row ${rowId}`)
    return { text: row.text, count: expected.count }
}

/** Copy every Phase-B asset into a fresh tree a test may legitimately corrupt. */
function assetTree(name: string): { root: string; directory: URL } {
    const root = mkdtempSync(join(tmpdir(), `cp058-phaseb-${name}-${process.pid}-`))
    for (const profile of PHASE_B) {
        mkdirSync(join(root, profile.directory), { recursive: true })
        for (const file of profile.files) {
            copyFileSync(new URL(file, ASSETS), join(root, ...file.split("/")))
        }
    }
    return { root, directory: pathToFileURL(root + sep) }
}

function registrationsFor(directory: URL): OrdinaryCounterProfileRegistration[] {
    // The REAL loaders, bound to a corruptible tree. Deliberately not stub loaders that throw: the
    // failure must come from the production trust order, or the isolation claim is about fixtures.
    return PHASE_B.map((profile) => ({
        descriptor: profile.descriptor,
        load: () => profile.load({ assetDirectory: directory }),
    }))
}

interface Warning {
    readonly message: string
    readonly details: unknown
}

async function registryOver(
    profiles: OrdinaryCounterProfileRegistration[],
    options: { synchronousFallback?: boolean } = {},
) {
    const warnings: Warning[] = []
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { warn: (message, details) => warnings.push({ message, details }) },
        profiles,
        ...options,
    })
    return { registry, warnings }
}

describe("CP-ctx-058 L8a — Phase-B registration is METADATA; nothing loads until an ingress", () => {
    it("the production table registers four Phase-B profiles on four DISTINCT dependencies", () => {
        const registered = new Map(
            DEFAULT_PROFILE_REGISTRATIONS.map((entry) => [entry.descriptor.profileId, entry]),
        )
        const dependencies = new Set<string>()
        for (const profile of PHASE_B) {
            const entry = registered.get(profile.profileId)
            assert.ok(entry, `${profile.profileId} must be registered in production`)
            dependencies.add(entry.descriptor.assetId)
            // NO SYNCHRONOUS PATH, by design (Rev 2 §3) — and asserted, because its absence is what
            // makes an unprepared Phase-B dependency report `engine-not-prepared` rather than
            // quietly loading a 32 MB asset inside a synchronous counting region.
            assert.equal(
                entry.loadSync,
                undefined,
                `${profile.profileId} must expose no synchronous loader`,
            )
        }
        assert.equal(dependencies.size, 4, "four vocabularies must be four dependencies")
        // The three Hugging-Face profiles share a RULE and a LOADER but NOT a dependency. That
        // asymmetry against the two Claude facades (one artifact, one dependency) is what T8 turns on.
        const hfRuleIds = new Set(
            ["glm53Literal", "deepseekV4ProLiteral", "gemma4E4bItLiteral"].map(
                (profileId) => qualifiedVocabularyAsset(registered.get(profileId)!.descriptor.assetId).ruleId,
            ),
        )
        assert.deepEqual([...hfRuleIds], ["hf-json-literal-r1"])
    })

    it("a CLAUDE-ONLY and a GPT-ONLY preparation construct NO Phase-B engine", async () => {
        const before = vocabularyAssetEngineTelemetry().builds
        const { registry } = await registryOver([...DEFAULT_PROFILE_REGISTRATIONS])
        // Construction alone must load nothing at all.
        assert.equal(vocabularyAssetEngineTelemetry().builds, before)
        for (const profile of PHASE_B) {
            assert.equal(registry.isPrepared(profile.descriptor), false, profile.profileId)
            // Readable without an engine — A1's metadata/executable split.
            assert.ok(registry.describeDescriptor(profile.descriptor))
        }
        // Preparing the two non-Phase-B dependencies must not touch a vocabulary. This is CP §10.1's
        // cost boundary as an assertion: an Opus or GPT session pays nothing for 61.5 MB of
        // vocabularies and ~900 MiB of resident tokenizers it will never count with.
        const claude = await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        const gpt = await registry.prepareDescriptor(O200K_BODY_COUNTER_DESCRIPTOR)
        assert.equal(claude?.ready, true)
        assert.equal(gpt?.ready, true)
        assert.equal(vocabularyAssetEngineTelemetry().builds, before)
        for (const profile of PHASE_B) {
            assert.equal(registry.isPrepared(profile.descriptor), false, profile.profileId)
        }
    })

    it("an unprepared Phase-B descriptor resolves to NOTHING, and logs no synchronous fallback", async () => {
        const { registry } = await registryOver([...DEFAULT_PROFILE_REGISTRATIONS])
        // `resolveDescriptor` normally takes the bounded synchronous path rather than lose a
        // retained epoch. With no `loadSync` on the dependency, `prepareDependencySync` returns
        // false BEFORE recording anything, so the answer is a truthful null.
        assert.equal(registry.resolveDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR), null)
        assert.deepEqual(registry.synchronousFallbacks(), [])

        // THE CONFUSABLE CONTRAST, through the same call: a dependency that DOES have a sync path
        // resolves and records one. Without this, the null above would be equally consistent with
        // "the registry never tried".
        assert.ok(registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR))
        assert.deepEqual(
            registry.synchronousFallbacks().map((record) => record.surface),
            ["descriptor-resolution"],
        )
    })

    it("preparation builds ONCE per dependency — across SEPARATE REGISTRIES, which is the real case", async () => {
        const { directory } = assetTree("prepare-once")
        const before = vocabularyAssetEngineTelemetry()
        const { registry } = await registryOver(registrationsFor(directory))
        const first = await registry.prepareDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR)
        const second = await registry.prepareDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR)
        assert.equal(first?.ready, true)
        assert.deepEqual([...(first?.profileIds ?? [])], ["glm53Literal"])
        assert.equal(second?.ready, true)
        assert.equal(first?.synchronous, false)
        assert.equal(vocabularyAssetEngineTelemetry().builds, before.builds + 1)
        assert.equal(vocabularyAssetEngineTelemetry().cached, before.cached + 1)
        assert.deepEqual(registry.synchronousFallbacks(), [])

        // ⚠ THE TWO CALLS ABOVE DO NOT REACH THE ENGINE CACHE, and an earlier draft believed they
        // did. `prepareDependency` returns early on `dependencyReady`, so the registry's OWN
        // readiness short-circuit answers the second ask and `loadVocabularyCounter` is never
        // called again. The mutation that bypasses the engine cache therefore SURVIVED this case.
        //
        // A SECOND REGISTRY is what exercises it — and it is the real scenario, not a contrivance:
        // the engine cache is MODULE state precisely because the host does not guarantee one
        // registry per process (`wasm-asset-engine.ts` says so at its own cache). Registry B has
        // its own empty `profileCounters`, so it must call the loader again, and the cache must
        // serve it WITHOUT a second 20 MB parse and construction.
        const { registry: secondRegistry } = await registryOver(registrationsFor(directory))
        const viaSecond = await secondRegistry.prepareDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR)
        assert.equal(viaSecond?.ready, true)
        assert.equal(
            vocabularyAssetEngineTelemetry().builds,
            before.builds + 1,
            "a second registry over the same tree must be served from the engine cache",
        )
        // And it must be a WORKING counter, not merely a cache hit reported as ready.
        const row = expectedRow("glm53Literal", "ascii-01")
        assert.equal(
            secondRegistry.resolveDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR)?.count(row.text),
            row.count,
        )
        // CONFUSABLE CONTRAST: a DIFFERENT tree is a different set of bytes and must build again,
        // so the cache is keyed on what determines the count rather than on the asset id alone.
        const { directory: otherTree } = assetTree("prepare-once-other")
        const { registry: thirdRegistry } = await registryOver(registrationsFor(otherTree))
        assert.equal((await thirdRegistry.prepareDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR))?.ready, true)
        assert.equal(vocabularyAssetEngineTelemetry().builds, before.builds + 2)

        // CONCURRENT ingresses coalesce onto the same build rather than racing it.
        const { directory: other } = assetTree("prepare-concurrent")
        const { registry: concurrent } = await registryOver(registrationsFor(other))
        const mid = vocabularyAssetEngineTelemetry().builds
        const results = await Promise.all([
            concurrent.prepareDescriptor(DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR),
            concurrent.prepareDescriptor(DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR),
        ])
        assert.deepEqual(
            results.map((result) => result?.ready),
            [true, true],
        )
        assert.equal(vocabularyAssetEngineTelemetry().builds, mid + 1)
    })
})

describe("CP-ctx-058 L8a — T8: one corrupt vocabulary disables exactly its own profile", () => {
    /** Flip one byte of a shipped vocabulary in a corruptible tree. */
    function corruptOneByte(root: string, relative: string): void {
        const path = join(root, ...relative.split("/"))
        const bytes = readFileSync(path)
        // The LAST byte, so JSON parsing is not what fails — the DIGEST is. A structurally invalid
        // document would refuse for a different reason and this case would stop being about identity.
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0x01
        writeFileSync(path, bytes)
    }

    it("a one-byte GLM corruption disables GLM, and DeepSeek/Gemma/Kimi KEEP COUNTING — by measurement", async () => {
        const { root, directory } = assetTree("corrupt-glm")
        corruptOneByte(root, "glm-5-3/tokenizer.json")
        const { registry, warnings } = await registryOver(registrationsFor(directory))

        const results = new Map<string, Awaited<ReturnType<typeof registry.prepareDescriptor>>>()
        for (const profile of PHASE_B) {
            results.set(profile.profileId, await registry.prepareDescriptor(profile.descriptor))
        }

        const glm = results.get("glm53Literal")
        assert.equal(glm?.ready, false)
        assert.equal(glm?.failure?.code, "asset-integrity")
        assert.match(glm?.failure?.reason ?? "", /glm-5-3\/tokenizer\.json/)
        assert.deepEqual([...(glm?.profileIds ?? [])], [], "a failed dependency publishes no facade")
        assert.equal(registry.resolveDescriptor(GLM_5_3_BODY_COUNTER_DESCRIPTOR), null)

        // THE MEASUREMENT the claim rests on: the siblings are not merely "registered" — they
        // produce the official counts.
        for (const profileId of ["deepseekV4ProLiteral", "gemma4E4bItLiteral", "kimiK3Literal"]) {
            const result = results.get(profileId)
            assert.equal(result?.ready, true, profileId)
            assert.equal(result?.failure, null, profileId)
            const counter = registry.resolveDescriptor(
                PHASE_B.find((entry) => entry.profileId === profileId)!.descriptor,
            )
            assert.ok(counter, profileId)
            const row = expectedRow(profileId, "ascii-01")
            assert.equal(counter.count(row.text), row.count, profileId)
        }

        // ONE terminal log record, naming ONLY the failed dependency's profiles — F-D's duty.
        assert.equal(warnings.length, 1)
        const details = warnings[0]!.details as { dependencyId: string; profileIds: string[] }
        assert.equal(details.dependencyId, GLM_5_3_BODY_COUNTER_DESCRIPTOR.assetId)
        assert.deepEqual(details.profileIds, ["glm53Literal"])
    })

    it("a one-byte Kimi corruption disables Kimi, and the three Hugging-Face profiles keep counting", async () => {
        const { root, directory } = assetTree("corrupt-kimi")
        corruptOneByte(root, "kimi-k3/tiktoken.model")
        const { registry, warnings } = await registryOver(registrationsFor(directory))
        for (const profile of PHASE_B) await registry.prepareDescriptor(profile.descriptor)

        const kimi = await registry.prepareDescriptor(KIMI_K3_BODY_COUNTER_DESCRIPTOR)
        assert.equal(kimi?.ready, false)
        assert.equal(kimi?.failure?.code, "asset-integrity")
        assert.match(kimi?.failure?.reason ?? "", /kimi-k3\/tiktoken\.model/)
        for (const profileId of ["glm53Literal", "deepseekV4ProLiteral", "gemma4E4bItLiteral"]) {
            const counter = registry.resolveDescriptor(
                PHASE_B.find((entry) => entry.profileId === profileId)!.descriptor,
            )
            assert.ok(counter, profileId)
            const row = expectedRow(profileId, "ascii-01")
            assert.equal(counter.count(row.text), row.count, profileId)
        }
        assert.equal(warnings.length, 1)
        assert.deepEqual(
            (warnings[0]!.details as { profileIds: string[] }).profileIds,
            ["kimiK3Literal"],
        )
    })

    it("a failed dependency is NOT retried per count — the failure is cached", async () => {
        const { root, directory } = assetTree("corrupt-retry")
        corruptOneByte(root, "gemma-4-e4b-it/tokenizer.json")
        const { registry, warnings } = await registryOver(registrationsFor(directory))
        const first = await registry.prepareDescriptor(GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR)
        const second = await registry.prepareDescriptor(GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR)
        assert.equal(first?.ready, false)
        assert.equal(second?.ready, false)
        assert.equal(second?.failure?.code, "asset-integrity")
        // Retrying inside a synchronous counting region is the unbounded work the invariant forbids,
        // so one recorded failure must serve every later ask — one warning, not two.
        assert.equal(warnings.length, 1)
    })
})

describe("CP-ctx-058 L8a — T8: the SHARED LOADER's failure reaches exactly its three profiles", () => {
    it("one shared cause disables GLM, DeepSeek and Gemma on three DISTINCT dependencies, and leaves Kimi and o200k counting", async () => {
        // ⚠ THE SEAM, AND WHICH STAGE IT IS — see the module docblock. This drives loader-identity
        // VERIFICATION, not the `await import` that follows it: an empty `dependencyRoot` fails
        // while READING the loader's pinned files, one step before the import. The import stage is
        // driven in `cp058-l8a-loader-import.test.ts`, which uses this leaf as its confusable
        // negative control — same code, same three profiles, same one cause, and the reason text is
        // what separates them. The substance Rev 2 §3 asks for is what is asserted here: ONE cause,
        // THREE separate dependency records, and the unrelated dependencies untouched.
        const { directory } = assetTree("loader-failure")
        const brokenLoaderRoot = mkdtempSync(join(tmpdir(), `cp058-noloader-${process.pid}-`))
        const profiles: OrdinaryCounterProfileRegistration[] = [
            // Kimi keeps a WORKING loader root: its loader is a different package, so a
            // `@huggingface/tokenizers` problem must not reach it. Passing no `dependencyRoot`
            // leaves it on the real derivation.
            {
                descriptor: KIMI_K3_BODY_COUNTER_DESCRIPTOR,
                load: () => loadKimiK3BodyCounter({ assetDirectory: directory }),
            },
            ...(
                [
                    ["glm53Literal", loadGlm53BodyCounter, GLM_5_3_BODY_COUNTER_DESCRIPTOR],
                    [
                        "deepseekV4ProLiteral",
                        loadDeepseekV4ProBodyCounter,
                        DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
                    ],
                    [
                        "gemma4E4bItLiteral",
                        loadGemma4E4bItBodyCounter,
                        GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
                    ],
                ] as const
            ).map(([, load, descriptor]) => ({
                descriptor,
                load: () =>
                    (load as (options: {
                        assetDirectory: URL
                        dependencyRoot: string
                    }) => Promise<OrdinaryBodyCounter>)({
                        assetDirectory: directory,
                        dependencyRoot: brokenLoaderRoot,
                    }),
            })),
            // The two non-Phase-B dependencies, on their real trees.
            ...DEFAULT_PROFILE_REGISTRATIONS.filter((entry) =>
                [
                    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
                    O200K_BODY_COUNTER_DESCRIPTOR.profileId,
                ].includes(entry.descriptor.profileId),
            ),
        ]
        const { registry, warnings } = await registryOver(profiles)

        const failures = new Map<string, { code: string; reason: string } | null>()
        const dependencyIds = new Set<string>()
        for (const [profileId, descriptor] of [
            ["glm53Literal", GLM_5_3_BODY_COUNTER_DESCRIPTOR],
            ["deepseekV4ProLiteral", DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR],
            ["gemma4E4bItLiteral", GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR],
        ] as const) {
            const result = await registry.prepareDescriptor(descriptor)
            assert.equal(result?.ready, false, profileId)
            assert.deepEqual([...(result?.profileIds ?? [])], [], profileId)
            failures.set(profileId, result?.failure ?? null)
            dependencyIds.add(result?.dependencyId ?? "")
        }
        // THREE DISTINCT DEPENDENCIES, each with its OWN failure record carrying the loader code.
        // The naive assertion this avoids is "all three return legacy", which would also pass if
        // they were merely unregistered.
        assert.equal(dependencyIds.size, 3)
        for (const [profileId, failure] of failures) {
            assert.equal(failure?.code, "loader-identity", profileId)
        }
        // Exactly one terminal record per dependency, each naming only its own profile.
        assert.equal(warnings.length, 3)
        assert.deepEqual(
            warnings
                .map((warning) => (warning.details as { profileIds: string[] }).profileIds[0])
                .sort(),
            ["deepseekV4ProLiteral", "gemma4E4bItLiteral", "glm53Literal"],
        )

        // AND THE UNRELATED DEPENDENCIES KEEP COUNTING — measured, not assumed.
        const kimi = await registry.prepareDescriptor(KIMI_K3_BODY_COUNTER_DESCRIPTOR)
        assert.equal(kimi?.ready, true)
        const kimiRow = expectedRow("kimiK3Literal", "ascii-01")
        assert.equal(
            registry.resolveDescriptor(KIMI_K3_BODY_COUNTER_DESCRIPTOR)?.count(kimiRow.text),
            kimiRow.count,
        )
        assert.equal((await registry.prepareDescriptor(O200K_BODY_COUNTER_DESCRIPTOR))?.ready, true)
        assert.equal(
            (await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR))?.ready,
            true,
        )
    })
})
