import { writeFileSync } from "node:fs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
    loadClaudeUtokV5OpusCounter,
    loadClaudeUtokV5OpusCounterSync,
    loadClaudeUtokV5SonnetCounter,
    loadClaudeUtokV5SonnetCounterSync,
} from "../lib/accounting/claude-utok-all-family.js"
import {
    loadO200kBodyCounter,
    loadO200kBodyCounterSync,
    O200K_BODY_COUNTER_DESCRIPTOR,
} from "../lib/accounting/o200k-body-counter.js"
import { packedAssetDirectory } from "./cp058-packed-assets.js"
import type { OrdinaryCounterProfileRegistration } from "../lib/accounting/ordinary-body-counter.js"

/**
 * CP-ctx-058 L3 / T8 — per-dependency failure isolation across TWO GENUINELY DIFFERENT ENGINE KINDS.
 *
 * L2b proved isolation between two WebAssembly artifacts. That is a weaker claim than it reads as:
 * both went through the same loader, the same integrity gate and the same compile path, so a defect
 * in that shared machinery could not be distinguished from correct keying. o200k is the first
 * dependency whose engine is a JavaScript module rather than a compiled artifact — no manifest, no
 * digest gate, no WebAssembly instantiation — so a failure in one cannot even reach the other's code
 * path. This is what makes "failure is keyed on the DEPENDENCY" testable rather than merely asserted.
 */

// Moved at L7 from `gpt-6-astra` to `gpt-5.6-terra`. This case's claim is about DEPENDENCY
// isolation — a corrupt Claude artifact must leave o200k counting — and any o200k route carries
// that claim equally. What it must not do is quietly change its own subject's admission: the case
// asserts `class-proxy` below, and L7 promoted astra and sol to `exact` on their own route
// evidence. Terra is unmeasured and still a class proxy, so the assertion stays literally true and
// the isolation claim is untouched.
const GPT_IDENTITY = { providerId: "openai", modelId: "gpt-5.6-terra", apiModelId: null }
const CLAUDE_IDENTITY = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
}

function claudeProfiles(assetDirectory: URL): OrdinaryCounterProfileRegistration[] {
    return [
        {
            descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
            load: () => loadClaudeUtokV5OpusCounter({ assetDirectory }),
            loadSync: () => loadClaudeUtokV5OpusCounterSync({ assetDirectory }),
        },
        {
            descriptor: CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
            load: () => loadClaudeUtokV5SonnetCounter({ assetDirectory }),
            loadSync: () => loadClaudeUtokV5SonnetCounterSync({ assetDirectory }),
        },
    ]
}

const O200K_PROFILE: OrdinaryCounterProfileRegistration = {
    descriptor: O200K_BODY_COUNTER_DESCRIPTOR,
    load: loadO200kBodyCounter,
    loadSync: loadO200kBodyCounterSync,
}

function silentLogger() {
    const warnings: unknown[] = []
    return { warnings, logger: { warn: (_m: string, d: unknown) => void warnings.push(d) } }
}

describe("CP-ctx-058 L3 — T8: isolation across a WebAssembly and a package dependency", () => {
    it("a corrupt artifact disables BOTH Claude facades and leaves o200k counting", async () => {
        const assetDirectory = packedAssetDirectory("o200k-isolation-wasm")
        // Corrupt the packed artifact, so the failure is a real integrity failure through the real
        // loader rather than a stubbed rejection.
        writeFileSync(
            new URL("claude_utok_wasm_all_family.wasm", assetDirectory),
            "not a WebAssembly module",
        )
        const { logger } = silentLogger()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger,
            profiles: [...claudeProfiles(assetDirectory), O200K_PROFILE],
        })

        const claudePreparation = await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(claudePreparation?.ready, false)
        assert.equal(claudePreparation?.failure?.code, "asset-integrity")
        const o200kPreparation = await registry.prepareDescriptor(O200K_BODY_COUNTER_DESCRIPTOR)
        assert.equal(o200kPreparation?.ready, true)

        // BOTH facades of the failed dependency are unusable — not merely the one that loaded first.
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), null)
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR), null)

        // ...while the unrelated dependency counts, through the real vocabulary.
        const o200k = registry.resolveDescriptor(O200K_BODY_COUNTER_DESCRIPTOR)
        assert.ok(o200k)
        assert.equal(o200k.count("hello world"), 2)

        // And selection stays truthful on BOTH sides at once: GPT still reaches its class proxy,
        // Claude reports a declared fallback that names the engine rather than silently counting.
        const gpt = registry.selectPreferred(GPT_IDENTITY)
        assert.equal(gpt.counter.profileId, "o200kBaseLiteral")
        assert.equal(gpt.admission, "class-proxy")
        assert.equal(gpt.fallbackCause, null)

        const claude = registry.selectPreferred(CLAUDE_IDENTITY)
        assert.equal(claude.counter, registry.legacy)
        assert.equal(claude.fallbackCause, "engine-unavailable")
        assert.match(claude.reason ?? "", /asset-integrity/)
    })

    it("an o200k preparation failure leaves BOTH Claude facades counting", async () => {
        // A package dependency has no artifact in the packed root to corrupt — its engine is a module
        // in `node_modules`, and breaking the installed package would corrupt the whole test run. So
        // the dependency is REAL (same descriptor, same `assetId`, same registry path) with a loader
        // made to fail. What is under test is the registry's keying, not the loader's internals.
        const assetDirectory = packedAssetDirectory("o200k-isolation-package")
        const failing: OrdinaryCounterProfileRegistration = {
            descriptor: O200K_BODY_COUNTER_DESCRIPTOR,
            load: () => Promise.reject(new Error("o200k vocabulary unavailable")),
            loadSync: () => {
                throw new Error("o200k vocabulary unavailable")
            },
        }
        const { logger } = silentLogger()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger,
            profiles: [...claudeProfiles(assetDirectory), failing],
        })

        const o200kPreparation = await registry.prepareDescriptor(O200K_BODY_COUNTER_DESCRIPTOR)
        assert.equal(o200kPreparation?.ready, false)
        const claudePreparation = await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(claudePreparation?.ready, true)

        // The failed package dependency does not reach the artifact's facades.
        const opus = registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        const sonnet = registry.resolveDescriptor(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR)
        assert.ok(opus && sonnet)
        assert.ok(opus.count("hello world") > 0)
        // The two facades are different RULES over one artifact, so this is not one counter answering
        // twice. The discriminating contrast is TRAILING newlines at 16 vs 17 (T1's ladder): family 2
        // strips trailing raw ASCII whitespace and answers identically, family 3 ladders and does not.
        // An earlier form of this assertion INTERLEAVED the newlines and both facades agreed at 31 —
        // a fixture whose premise was wrong, caught because the assertion could fail.
        const sixteen = `hello world${"\n".repeat(16)}`
        const seventeen = `hello world${"\n".repeat(17)}`
        assert.equal(opus.count(sixteen), opus.count(seventeen), "family 2 strips trailing whitespace")
        assert.notEqual(
            sonnet.count(sixteen),
            sonnet.count(seventeen),
            "family 3 ladders on trailing newlines",
        )

        assert.equal(registry.selectPreferred(CLAUDE_IDENTITY).admission, "exact")
        const gpt = registry.selectPreferred(GPT_IDENTITY)
        assert.equal(gpt.counter, registry.legacy)
        assert.equal(gpt.fallbackCause, "engine-unavailable")
    })

    it("DISCRIMINATOR: a healthy UNPREPARED profile reports not-prepared, never the other's failure", async () => {
        // ⚠ THE SHAPE A GREEN SUITE CANNOT SEE, recorded at §7.10/§7.11 mK. `selectProfile` returns a
        // prepared counter BEFORE it consults `engineFailures`, so any case that prepares the healthy
        // dependency first is structurally blind to how failure is keyed — it cannot distinguish
        // "failure is dependency-keyed" from "failure disables everything". The discriminating shape
        // is a profile that is REGISTERED, HEALTHY and NOT PREPARED while a DIFFERENT dependency has
        // failed. `synchronousFallback: false` is what keeps it unprepared.
        const assetDirectory = packedAssetDirectory("o200k-isolation-unprepared")
        writeFileSync(
            new URL("claude_utok_wasm_all_family.wasm", assetDirectory),
            "not a WebAssembly module",
        )
        const { logger } = silentLogger()
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger,
            synchronousFallback: false,
            profiles: [...claudeProfiles(assetDirectory), O200K_PROFILE],
        })

        // Only the BROKEN dependency is prepared. o200k stays registered, healthy and untouched.
        const failed = await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(failed?.ready, false)
        assert.equal(registry.isPrepared(O200K_BODY_COUNTER_DESCRIPTOR), false)

        const gpt = registry.selectPreferred(GPT_IDENTITY)
        assert.equal(gpt.counter, registry.legacy)
        assert.equal(
            gpt.fallbackCause,
            "engine-not-prepared",
            "a healthy unprepared dependency is a LIFECYCLE state, not the other dependency's defect",
        )
        // The reason must not borrow the failed dependency's diagnosis: collapsing the two would
        // teach an operator to ignore the message that actually means an artifact is broken.
        assert.ok(!/asset-integrity/.test(gpt.reason ?? ""), gpt.reason ?? "")
        assert.match(gpt.reason ?? "", /not prepared/)

        // CONFUSABLE POSITIVE through the same registry: the genuinely broken dependency reports
        // `engine-unavailable`, so the assertion above discriminates the two causes rather than
        // reporting whichever one the registry happens to emit.
        const claude = registry.selectPreferred(CLAUDE_IDENTITY)
        assert.equal(claude.fallbackCause, "engine-unavailable")
    })
})
