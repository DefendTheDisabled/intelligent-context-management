import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    getInvalidConfigKeys,
    validateConfigTypes,
    defaultConfig,
    deepCloneConfig,
} from "../lib/config.js"

// ================================================================
// CP-ICM-remove-automatic-strategies — config back-compat (DD-1 = hard-remove).
// A legacy icm.jsonc that still carries a `strategies` block must load
// NON-FATALLY after the excision: the strategies.* keys are reported as unknown
// (a warning-toast path, not a crash), type validation does not choke on them,
// and the resulting config has no `strategies` property. Mirrors the existing
// dcp.jsonc -> icm.jsonc tolerance.
// ================================================================

const legacyWithStrategies: any = {
    enabled: true,
    strategies: {
        deduplication: { enabled: true, protectedTools: [] },
        supersedeWrites: { enabled: false },
        purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
    },
}

describe("config back-compat: legacy `strategies` block (CP-ICM-remove-automatic-strategies)", () => {
    it("reports the legacy strategies keys as unknown (non-fatal warning path), without throwing", () => {
        const invalid = getInvalidConfigKeys(legacyWithStrategies)
        // The container and its nested keys are all flagged as unknown (removed from
        // VALID_CONFIG_KEYS). The loader surfaces these as a warning toast and proceeds —
        // it does not reject the config or throw.
        assert.ok(invalid.includes("strategies"), "the `strategies` container is flagged unknown")
        assert.ok(
            invalid.includes("strategies.deduplication.enabled"),
            "nested legacy keys are flagged unknown",
        )
        // Selective, not a blanket reject: a still-valid key is NOT flagged.
        assert.ok(!invalid.includes("enabled"), "valid top-level keys are not flagged")
    })

    it("type validation does not choke on the legacy strategies block (no strategies validator remains)", () => {
        const typeErrors = validateConfigTypes(legacyWithStrategies)
        assert.equal(
            typeErrors.filter((e) => e.key.startsWith("strategies")).length,
            0,
            "no type errors are produced for the removed strategies surface",
        )
    })

    it("the default/loaded config has no `strategies` property post-excision", () => {
        const cfg = deepCloneConfig(defaultConfig)
        assert.equal((cfg as any).strategies, undefined, "config.strategies is absent")
    })
})

describe("overflowProtection config", () => {
    it("exposes safe defaults in the default config", () => {
        const cfg = deepCloneConfig(defaultConfig)

        assert.deepEqual(cfg.contextAwareness.overflowProtection, {
            enabled: true,
            minHeadroomTokens: 12000,
            minWithholdTokens: 8000,
            maxWithheldOutputs: 8,
            reRunSafeTools: ["read", "grep", "glob", "list"],
            excludedTools: ["task"],
        })
    })

    it("accepts overflowProtection keys as valid config", () => {
        const invalid = getInvalidConfigKeys({
            contextAwareness: {
                overflowProtection: {
                    enabled: false,
                    minHeadroomTokens: 9000,
                    minWithholdTokens: 3000,
                    maxWithheldOutputs: 4,
                    reRunSafeTools: ["read"],
                    excludedTools: ["task", "custom"],
                },
            },
        })

        assert.deepEqual(invalid, [])
    })

    it("validates overflowProtection value types", () => {
        const errs = validateConfigTypes({
            contextAwareness: {
                overflowProtection: {
                    enabled: "yes",
                    minHeadroomTokens: -1,
                    minWithholdTokens: "big",
                    maxWithheldOutputs: -2,
                    reRunSafeTools: ["read", 7],
                    excludedTools: "task",
                },
            },
        })

        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.enabled"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.minHeadroomTokens"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.minWithholdTokens"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.maxWithheldOutputs"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.reRunSafeTools"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.excludedTools"))
    })
})
