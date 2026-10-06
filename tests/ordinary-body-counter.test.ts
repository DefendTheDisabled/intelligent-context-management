import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createOrdinaryBodyCounter,
    OrdinaryBodyCounterInitializationError,
    OrdinaryBodyCounterRuntimeError,
    type OrdinaryBodyCounter,
} from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import {
    CLAUDE_UTOK_ALL_FAMILY_ARTIFACT,
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    loadClaudeUtokV5OpusCounter,
} from "../lib/accounting/claude-utok-all-family.js"
import {
    loadSelectedCtokV5OpusCounter,
    SELECTED_CTOK_V5_OPUS_ARTIFACT,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
} from "../lib/accounting/selected-ctok-v5-opus.js"
import { createWasmBodyCounter } from "../lib/accounting/wasm-body-counter.js"
import {
    getWebAssemblyHost,
    type WasmExports,
    type WasmInstance,
    type WasmMemory,
} from "../lib/accounting/webassembly-runtime.js"
import { countTokens, estimateTokensBatch } from "../lib/token-utils.js"
import {
    LEGACY_ALGORITHM_REVISION,
    LEGACY_ASSET_ID,
    LEGACY_BODY_PROFILE_ID,
} from "../lib/state/ordinary-counter-epoch.js"

const ASSET_DIRECTORY = new URL("../lib/accounting/assets/", import.meta.url)
const MANIFEST_URL = new URL("selected-ctok-v5-opus.json", ASSET_DIRECTORY)
const WASM_URL = new URL(SELECTED_CTOK_V5_OPUS_ARTIFACT.file, ASSET_DIRECTORY)
const ALL_FAMILY_MANIFEST_URL = new URL("claude-utok-all-family.json", ASSET_DIRECTORY)

const OPUS_IDENTITY = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
}

function legacyCounter(count = countTokens): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(
        {
            profileId: LEGACY_BODY_PROFILE_ID,
            algorithmRevision: LEGACY_ALGORITHM_REVISION,
            assetId: LEGACY_ASSET_ID,
        },
        count,
    )
}

function captureLogger() {
    const warnings: Array<{ message: string; details: any }> = []
    return {
        warnings,
        logger: {
            warn(message: string, details: unknown) {
                warnings.push({ message, details })
            },
        },
    }
}

function freshRetainedAssetFixture(name: string): string {
    const root = join(
        tmpdir(),
        `cp053-c1-counter-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    )
    mkdirSync(root, { recursive: false })
    return root
}

function assetDirectoryUrl(path: string): URL {
    return pathToFileURL(path.endsWith(sep) ? path : `${path}${sep}`)
}

/**
 * A registry whose ONE registered profile is the one `claude-opus-5` selects, loading through a
 * deliberately broken artifact fixture.
 *
 * REGISTERED, NOT INJECTED — and that is the migration, not a detail. These cases exist to show
 * that an artifact failure reaches the user as one actionable warning and a legacy-only selection.
 * Injection would now prove that about a caller-supplied object, while the identity under test
 * resolved to a different profile entirely; registering the profile Opus actually selects keeps the
 * claim a production one. `synchronousFallback: false` also removes the only path by which a
 * "failed" fixture could quietly succeed through the real packaged artifact.
 */
async function fallbackRegistryFor(loader: () => Promise<OrdinaryBodyCounter>): Promise<{
    registry: Awaited<ReturnType<typeof createOrdinaryCounterRegistry>>
    warnings: any[]
}> {
    const capture = captureLogger()
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: legacyCounter(),
        logger: capture.logger,
        synchronousFallback: false,
        profiles: [{ descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, load: loader }],
    })
    await registry.prepareFor(OPUS_IDENTITY)
    return { registry, warnings: capture.warnings }
}

describe("CP-ctx-053 C1 — product WASM body driver", () => {
    it("loads the exact selected bytes and pinned product descriptor", async () => {
        const bytes = readFileSync(WASM_URL)
        assert.equal(bytes.byteLength, 543_926)
        assert.equal(
            createHash("sha256").update(bytes).digest("hex"),
            "72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
        )

        const counter = await loadSelectedCtokV5OpusCounter()
        assert.equal(Object.isFrozen(counter), true)
        assert.deepEqual(
            {
                profileId: counter.profileId,
                algorithmRevision: counter.algorithmRevision,
                assetId: counter.assetId,
            },
            SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        )
        assert.equal("structureRevision" in counter, false)
        assert.equal("bridgeRevision" in counter, false)
    })

    it("matches the retained Phase-B V5 body vectors without importing its CLI wrapper", async () => {
        const counter = await loadSelectedCtokV5OpusCounter()
        const vectors: ReadonlyArray<readonly [string, number]> = [
            ["", 0],
            ["hello world\n", 3],
            ["test\u0897text", 5],
            ["a\u0897\u0301b", 6],
            ["a\u0301\u0897b", 5],
            ["x\u{105d2}\u0307y", 8],
            ["x\u{105c9}y", 6],
        ]
        for (const [text, expected] of vectors) {
            assert.equal(counter.count(text), expected, JSON.stringify(text))
        }
    })

    it("preserves exact incumbent space-join batch semantics", async () => {
        const counter = await loadSelectedCtokV5OpusCounter()
        assert.equal(counter.countBatch([]), 0)
        for (const texts of [
            ["hello", "world"],
            ["", "hello"],
            ["a\u0897", "\u0301b"],
        ]) {
            assert.equal(counter.countBatch(texts), counter.count(texts.join(" ")))
        }
        assert.notEqual(
            counter.countBatch(["", "hello"]),
            counter.count("") + counter.count("hello"),
            "fixture must discriminate one joined body from independent summation",
        )
    })

    it("refreshes the memory view after allocation growth and deallocates the exact pair", () => {
        const wasm = getWebAssemblyHost()
        assert.ok(wasm)
        const memory = new wasm.Memory({ initial: 1, maximum: 3 })
        const bufferBeforeAllocation = memory.buffer
        const deallocations: Array<[number, number]> = []
        const pointer = memory.buffer.byteLength
        let observed = ""
        const exports = {
            memory,
            alloc(length: number) {
                assert.ok(length > 0)
                memory.grow(1)
                return pointer
            },
            count(actualPointer: number, length: number, family: number) {
                assert.equal(family, 2)
                observed = new TextDecoder().decode(
                    new Uint8Array(memory.buffer, actualPointer, length),
                )
                return 17
            },
            dealloc(actualPointer: number, length: number) {
                deallocations.push([actualPointer, length])
            },
        } as unknown as WasmExports
        const counter = createWasmBodyCounter(exports, SELECTED_CTOK_V5_OPUS_DESCRIPTOR, 2)

        assert.equal(counter.count("memory grew \u0897"), 17)
        assert.notEqual(memory.buffer, bufferBeforeAllocation, "fixture must replace the buffer")
        assert.equal(observed, "memory grew \u0897")
        assert.deepEqual(deallocations, [[pointer, new TextEncoder().encode(observed).byteLength]])
    })

    it("plateaus after the largest actual allocation and remains correct across repeated calls", async () => {
        const bytes = readFileSync(WASM_URL)
        const wasm = getWebAssemblyHost()
        assert.ok(wasm)
        const module = new wasm.Module(bytes)
        const instance = await wasm.instantiate(module, {})
        const memory = instance.exports.memory as WasmMemory
        const counter = createWasmBodyCounter(instance.exports, SELECTED_CTOK_V5_OPUS_DESCRIPTOR, 2)
        const large = "largest body \u0897 ".repeat(20_000)
        const expected = counter.count(large)
        const highWater = memory.buffer.byteLength
        assert.ok(expected > 0)
        for (let i = 0; i < 100; i++) {
            assert.equal(
                counter.count(i % 2 === 0 ? large : "hello world\n"),
                i % 2 === 0 ? expected : 3,
            )
        }
        assert.equal(memory.buffer.byteLength, highWater)
    })

    it("rejects wrong ABI before a counter becomes usable", () => {
        const wasm = getWebAssemblyHost()
        assert.ok(wasm)
        assert.throws(
            () =>
                createWasmBodyCounter(
                    { memory: new wasm.Memory({ initial: 1 }) } as WasmExports,
                    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
                    2,
                ),
            (error: unknown) =>
                error instanceof OrdinaryBodyCounterInitializationError &&
                error.code === "wasm-abi",
        )
    })

    it("throws typed, non-fallback errors for traps, invalid ranges, and invalid results", () => {
        const wasm = getWebAssemblyHost()
        assert.ok(wasm)
        const cases: Array<{
            name: string
            expectedCode: OrdinaryBodyCounterRuntimeError["code"]
            alloc?: () => number
            count?: () => number
            dealloc?: () => void
            expectedDeallocations: number
        }> = [
            {
                name: "allocation trap",
                expectedCode: "wasm-allocation-trap",
                alloc: () => {
                    throw new Error("allocation trap")
                },
                expectedDeallocations: 0,
            },
            {
                name: "invalid pointer",
                expectedCode: "wasm-invalid-pointer",
                alloc: () => -1,
                expectedDeallocations: 0,
            },
            {
                name: "count trap",
                expectedCode: "wasm-count-trap",
                count: () => {
                    throw new Error("trap")
                },
                expectedDeallocations: 1,
            },
            {
                name: "invalid range",
                expectedCode: "wasm-memory-range",
                alloc: () => 65_535,
                expectedDeallocations: 1,
            },
            {
                name: "invalid result",
                expectedCode: "wasm-invalid-result",
                count: () => -1,
                expectedDeallocations: 1,
            },
            {
                name: "deallocation trap",
                expectedCode: "wasm-deallocation-trap",
                dealloc: () => {
                    throw new Error("deallocation trap")
                },
                expectedDeallocations: 1,
            },
        ]
        for (const testCase of cases) {
            let deallocations = 0
            const counter = createWasmBodyCounter(
                {
                    memory: new wasm.Memory({ initial: 1 }),
                    alloc: testCase.alloc ?? (() => 0),
                    count: testCase.count ?? (() => 1),
                    dealloc() {
                        deallocations++
                        testCase.dealloc?.()
                    },
                } as unknown as WasmExports,
                SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
                2,
            )
            assert.throws(
                () => counter.count("two bytes"),
                (error: unknown) =>
                    error instanceof OrdinaryBodyCounterRuntimeError &&
                    error.code === testCase.expectedCode,
                testCase.name,
            )
            assert.equal(
                deallocations,
                testCase.expectedDeallocations,
                `${testCase.name} deallocation contract`,
            )
        }
    })

    it("snapshots error identity before a caller can mutate its descriptor", () => {
        const wasm = getWebAssemblyHost()
        assert.ok(wasm)
        const descriptor = {
            profileId: "profile-A",
            algorithmRevision: "algorithm-A",
            assetId: "asset-A",
        }
        const counter = createWasmBodyCounter(
            {
                memory: new wasm.Memory({ initial: 1 }),
                alloc: () => 0,
                count: () => {
                    throw new Error("seeded trap")
                },
                dealloc() {},
            } as unknown as WasmExports,
            descriptor,
            2,
        )
        descriptor.profileId = "profile-B"
        descriptor.algorithmRevision = "algorithm-B"
        descriptor.assetId = "asset-B"

        assert.deepEqual(
            {
                profileId: counter.profileId,
                algorithmRevision: counter.algorithmRevision,
                assetId: counter.assetId,
            },
            {
                profileId: "profile-A",
                algorithmRevision: "algorithm-A",
                assetId: "asset-A",
            },
        )
        let thrown: unknown
        try {
            counter.count("trap")
        } catch (error) {
            thrown = error
        }
        assert.ok(thrown instanceof OrdinaryBodyCounterRuntimeError)
        assert.equal(thrown.profileId, "profile-A")
    })
})

describe("CP-ctx-053 C1 — immutable exact-route registry", () => {
    it("wraps the existing legacy primitive byte-for-byte without importing it from the leaf", () => {
        const counter = legacyCounter()
        assert.equal(Object.isFrozen(counter), true)
        for (const text of ["", "plain text", "Unicode \u0897 \u{105c9}", "x".repeat(1000)]) {
            assert.equal(counter.count(text), countTokens(text))
        }
        for (const texts of [[], ["a"], ["", "hello"], ["a", "b", "c"]]) {
            assert.equal(counter.countBatch(texts), estimateTokensBatch([...texts]))
        }
    })

    // SUPERSEDED DUTY: "selects modern only for exact Anthropic Opus 5 and returns legacy for
    // every confusable" asserted the Anthropic-only admission gate that CP-ctx-058 A1 removes.
    // Selection is now route-first with SCOPED corroboration, so the same confusables must still
    // fall back — but for the correct reason, which this replacement asserts rather than assumes:
    // `other`/`openrouter` fail because they corroborate nothing, not because they are not spelled
    // "anthropic". Every identity from the retired case is carried forward.
    it("admits Opus only through a corroborating route, and reports why each confusable falls back", async () => {
        const capture = captureLogger()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: legacyCounter(),
            logger: capture.logger,
        })
        const opus = {
            providerId: "anthropic",
            modelId: "claude-opus-5",
            apiModelId: "claude-opus-5",
        }
        // CP-ctx-058 L1b-ii. This registry takes the production path — no injected counter — so
        // nothing is prepared at construction. Prepare first, exactly as an ingress now does.
        //
        // DUTY UNCHANGED; a hidden precondition made explicit. Before the fallback was observable
        // this test passed because `selectPreferred` silently loaded the real artifact through the
        // synchronous bounded fallback — correct counts, wrong place. The `warnings.length === 0`
        // assertion at the end is what caught it, and it is worth more stated this way: it now
        // asserts the STEADY STATE (an ingress prepared, so no consumer needed the fallback)
        // rather than merely that nothing went wrong.
        await registry.prepareFor(opus)
        const selection = registry.selectPreferred(opus)
        assert.equal(selection.counter.profileId, "claudeUtokV5Opus")
        assert.equal(selection.admission, "exact")
        assert.equal(selection.basis, "corroborated-model")
        assert.equal(selection.reason, null)
        assert.match(selection.evidenceRef ?? "", /opus-profile2-conformance/)
        assert.equal(registry.resolvePreferred(opus), selection.counter)

        // An uncorroborated gateway that ECHOES a qualified API model name is the case the naive
        // widening admits. It must reach the declared fallback with no evidence attached.
        const fallbacks = [
            { providerId: "other", modelId: "claude-opus-5", apiModelId: "claude-opus-5" },
            { providerId: "openrouter", modelId: "claude-opus-5", apiModelId: "claude-opus-5" },
            // ⚠ WAS `glm-5.3`, changed at CP-ctx-058 L8a. Phase B registers
            // `opencode-go/glm-5.3`, so that identity now resolves at step 1 to its own qualified
            // profile and reaches the legacy counter only because the engine is unprepared here.
            // Every assertion in this loop would still have passed, testing nothing about
            // name-inheritance. The duty needs a gateway model nothing registers.
            {
                providerId: "opencode-go",
                modelId: "unregistered-gateway-model",
                apiModelId: "claude-opus-5",
            },
            { providerId: "anthropic", modelId: "opus-5-thinking", apiModelId: "opus-5-thinking" },
            // SUPERSEDED ROW, AND NOT REPLACED THIS TIME. `claude-sonnet-5` sat here as a
            // registered-but-unadmitted id until L2b admitted it on its own conformance evidence;
            // `claude-fable-5-1` inherited the duty and held it until CP-ctx-058 L7 admitted that
            // one too. Every shipped registration is now `exact`, so the registered-but-unadmitted
            // CAUSE has no specimen left to put in this list - a row for it would assert
            // `declared-fallback` about a model that now resolves to a profile, which is simply
            // false.
            //
            // The list's DUTY is intact: it proves that identities reaching the legacy counter do
            // so for a named, discriminable reason, and the surviving rows still cover an
            // uncorroborated provider (`other`, `openrouter`), a gateway model nothing registers,
            // an unrecognized API id (`opus-5-thinking`), a pre-5 id (`claude-opus-4.1`), and an unresolved
            // pre-5 id (`apiModelId: null`). CP065 admits recognizable Claude 5+ as a class proxy.
            // Only one cause lost its example, and it is the cause that no
            // longer occurs. See `ordinary-counter-epoch.test.ts` for the same finding stated
            // where `isUnadmittedRegisteredModel` is pinned.
            { providerId: "anthropic", modelId: "claude-opus-4.1", apiModelId: "claude-opus-4.1" },
            { providerId: "anthropic", modelId: "claude-opus-4", apiModelId: null },
        ]
        for (const identity of fallbacks) {
            const label = JSON.stringify(identity)
            const fallbackSelection = registry.selectPreferred(identity)
            assert.equal(fallbackSelection.counter, registry.legacy, label)
            assert.equal(fallbackSelection.basis, "declared-fallback", label)
            assert.equal(fallbackSelection.admission, "unavailable", label)
            assert.equal(fallbackSelection.evidenceRef, null, label)
            assert.equal(registry.resolvePreferred(identity), registry.legacy, label)
        }
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), selection.counter)
        assert.equal(
            registry.resolveDescriptor({
                ...CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                assetId: "wasm-sha256:wrong",
            }),
            null,
        )
        assert.equal(Object.isFrozen(registry), true)
        assert.equal(capture.warnings.length, 0)
    })

    it("returns one legacy-only registry and one actionable log for a missing manifest", async () => {
        const missing = freshRetainedAssetFixture("missing")
        const result = await fallbackRegistryFor(() =>
            loadClaudeUtokV5OpusCounter({ assetDirectory: assetDirectoryUrl(missing) }),
        )
        assert.equal(
            result.registry.resolvePreferred({
                providerId: "anthropic",
                modelId: "claude-opus-5",
                apiModelId: "claude-opus-5",
            }),
            result.registry.legacy,
        )
        assert.equal(result.registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), null)
        assert.equal(result.warnings.length, 1)
        assert.equal(result.warnings[0].details.reasonCode, "manifest-read")
        assert.match(result.warnings[0].details.action, /rebuild ICM/)
    })

    it("falls back before arithmetic when the asset hash is corrupt", async () => {
        const root = freshRetainedAssetFixture("corrupt-hash")
        copyFileSync(ALL_FAMILY_MANIFEST_URL, join(root, "claude-utok-all-family.json"))
        writeFileSync(join(root, CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.file), "not selected bytes")
        const result = await fallbackRegistryFor(() =>
            loadClaudeUtokV5OpusCounter({ assetDirectory: assetDirectoryUrl(root) }),
        )
        assert.equal(result.warnings.length, 1)
        assert.equal(result.warnings[0].details.reasonCode, "asset-integrity")
        assert.equal(
            result.registry.resolvePreferred({
                providerId: "anthropic",
                modelId: "claude-opus-5",
                apiModelId: "claude-opus-5",
            }),
            result.registry.legacy,
        )
    })

    it("distinguishes malformed manifests from a missing selected asset and falls back once", async () => {
        const malformedRoot = freshRetainedAssetFixture("malformed-manifest")
        writeFileSync(join(malformedRoot, "claude-utok-all-family.json"), "{not json")
        const malformed = await fallbackRegistryFor(() =>
            loadClaudeUtokV5OpusCounter({
                assetDirectory: assetDirectoryUrl(malformedRoot),
            }),
        )
        assert.equal(malformed.warnings.length, 1)
        assert.equal(malformed.warnings[0].details.reasonCode, "manifest-invalid")

        const missingAssetRoot = freshRetainedAssetFixture("missing-asset")
        copyFileSync(ALL_FAMILY_MANIFEST_URL, join(missingAssetRoot, "claude-utok-all-family.json"))
        const missingAsset = await fallbackRegistryFor(() =>
            loadClaudeUtokV5OpusCounter({
                assetDirectory: assetDirectoryUrl(missingAssetRoot),
            }),
        )
        assert.equal(missingAsset.warnings.length, 1)
        assert.equal(missingAsset.warnings[0].details.reasonCode, "asset-read")
    })

    it("falls back once for instantiate failure and wrong instantiated ABI", async () => {
        const failures = [
            {
                code: "wasm-instantiate",
                instantiate: async () => {
                    throw new Error("seeded instantiate failure")
                },
            },
            {
                code: "wasm-abi",
                instantiate: async () => ({ exports: {} }) as WasmInstance,
            },
        ]
        for (const failure of failures) {
            const result = await fallbackRegistryFor(() =>
                loadClaudeUtokV5OpusCounter({ instantiate: failure.instantiate }),
            )
            assert.equal(result.warnings.length, 1)
            assert.equal(result.warnings[0].details.reasonCode, failure.code)
            assert.equal(
                result.registry.resolvePreferred({
                    providerId: "anthropic",
                    modelId: "claude-opus-5",
                    apiModelId: "claude-opus-5",
                }),
                result.registry.legacy,
            )
        }
    })

    it("never catches an operation-time modern failure or substitutes a legacy count", async () => {
        let legacyCalls = 0
        let callerMutation = 0
        const legacy = legacyCounter((text) => {
            legacyCalls++
            return countTokens(text)
        })
        const modern = Object.freeze({
            ...CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
            count(): number {
                throw new OrdinaryBodyCounterRuntimeError(
                    "wasm-count-trap",
                    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
                    "seeded runtime trap",
                )
            },
            countBatch(): number {
                throw new OrdinaryBodyCounterRuntimeError(
                    "wasm-count-trap",
                    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
                    "seeded runtime trap",
                )
            },
        })
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: legacy,
            logger: captureLogger().logger,
            selectedCounterLoader: async () => modern,
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        })
        const selected = registry.resolvePreferred({
            providerId: "anthropic",
            modelId: "claude-opus-5",
            apiModelId: "claude-opus-5",
        })

        assert.throws(() => {
            callerMutation += selected.count("must fail before caller mutation")
        }, OrdinaryBodyCounterRuntimeError)
        assert.equal(legacyCalls, 0)
        assert.equal(callerMutation, 0)
    })

    it("loads the selected runtime once per factory and never during lookup or count", async () => {
        let loads = 0
        const selected = await loadClaudeUtokV5OpusCounter()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: legacyCounter(),
            logger: captureLogger().logger,
            selectedCounterLoader: async () => {
                loads++
                return selected
            },
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        })
        assert.equal(loads, 1)
        for (let i = 0; i < 20; i++) {
            const resolved = registry.resolvePreferred({
                providerId: "anthropic",
                modelId: "claude-opus-5",
                apiModelId: "claude-opus-5",
            })
            assert.equal(resolved.count("hello world\n"), 3)
        }
        assert.equal(loads, 1)
    })

    it("retains the validated legacy input when caller options change during a successful load", async () => {
        const originalLegacy = legacyCounter()
        const replacementLegacy = createOrdinaryBodyCounter(
            {
                profileId: "replacement-legacy",
                algorithmRevision: "replacement-algorithm",
                assetId: "replacement-asset",
            },
            () => 999,
        )
        const selected = await loadClaudeUtokV5OpusCounter()
        let resolveLoader!: (counter: OrdinaryBodyCounter) => void
        let originalLoads = 0
        let replacementLoads = 0
        const loaderResult = new Promise<OrdinaryBodyCounter>((resolve) => {
            resolveLoader = resolve
        })
        const originalLog = captureLogger()
        const replacementLog = captureLogger()
        const options = {
            legacyCounter: originalLegacy,
            logger: originalLog.logger,
            selectedCounterLoader: () => {
                originalLoads++
                return loaderResult
            },
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        }

        const pendingRegistry = createOrdinaryCounterRegistry(options)
        assert.equal(originalLoads, 1, "precondition: factory reached its pending loader")
        options.legacyCounter = replacementLegacy
        options.logger = replacementLog.logger
        options.selectedCounterLoader = async () => {
            replacementLoads++
            return selected
        }
        resolveLoader(selected)
        const registry = await pendingRegistry

        assert.equal(registry.legacy, originalLegacy)
        assert.equal(
            registry.resolvePreferred({
                providerId: "other",
                modelId: "claude-opus-5",
                apiModelId: "claude-opus-5",
            }),
            originalLegacy,
        )
        assert.equal(registry.resolveDescriptor(originalLegacy), originalLegacy)
        assert.equal(registry.resolveDescriptor(replacementLegacy), null)
        assert.equal(replacementLoads, 0)
        assert.equal(originalLog.warnings.length, 0)
        assert.equal(replacementLog.warnings.length, 0)
    })

    it("retains the validated legacy and logger inputs when a pending load fails", async () => {
        const originalLegacy = legacyCounter()
        const replacementLegacy = createOrdinaryBodyCounter(
            {
                profileId: "replacement-legacy",
                algorithmRevision: "replacement-algorithm",
                assetId: "replacement-asset",
            },
            () => 999,
        )
        let rejectLoader!: (reason: unknown) => void
        let originalLoads = 0
        let replacementLoads = 0
        const loaderResult = new Promise<OrdinaryBodyCounter>((_resolve, reject) => {
            rejectLoader = reject
        })
        const originalLog = captureLogger()
        const replacementLog = captureLogger()
        const options = {
            legacyCounter: originalLegacy,
            logger: originalLog.logger,
            selectedCounterLoader: () => {
                originalLoads++
                return loaderResult
            },
            // REQUIRED HERE, not decorative: this loader REJECTS, so there is no candidate
            // descriptor to infer a profile from. Declaring it is what keeps the failure
            // attributable to a dependency now that more than one is registered.
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        }

        const pendingRegistry = createOrdinaryCounterRegistry(options)
        assert.equal(originalLoads, 1, "precondition: factory reached its pending loader")
        options.legacyCounter = replacementLegacy
        options.logger = replacementLog.logger
        options.selectedCounterLoader = async () => {
            replacementLoads++
            return replacementLegacy
        }
        rejectLoader(new Error("seeded pending-loader failure"))
        const registry = await pendingRegistry

        assert.equal(registry.legacy, originalLegacy)
        assert.equal(
            registry.resolvePreferred({
                providerId: "anthropic",
                modelId: "claude-opus-5",
                apiModelId: "claude-opus-5",
            }),
            originalLegacy,
        )
        assert.equal(registry.resolveDescriptor(originalLegacy), originalLegacy)
        assert.equal(registry.resolveDescriptor(replacementLegacy), null)
        assert.equal(replacementLoads, 0)
        assert.equal(originalLog.warnings.length, 1)
        assert.equal(originalLog.warnings[0].details.reason, "seeded pending-loader failure")
        assert.equal(replacementLog.warnings.length, 0)
    })

    it("rejects a mutable legacy input rather than creating a mutable registry foundation", async () => {
        const mutable = {
            profileId: "legacy",
            algorithmRevision: "legacy",
            assetId: "legacy",
            count: () => 0,
            countBatch: () => 0,
        }
        await assert.rejects(
            () =>
                createOrdinaryCounterRegistry({
                    legacyCounter: mutable,
                    logger: captureLogger().logger,
                }),
            /must be immutable/,
        )
    })
})
