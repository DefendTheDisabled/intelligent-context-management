import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
    getInvalidConfigKeys,
    validateConfigTypes,
    defaultConfig,
    deepCloneConfig,
    getDefaultReachBackstopPct,
    migrateConfigData,
    hostToolPermissions,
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

describe("management tool defaults (CP-ctx-075)", () => {
    it("defaults compress permission to allow", () => {
        assert.equal(defaultConfig.tools.compress.permission, "allow")
    })

    it("hostToolPermissions writes only allow or deny", () => {
        const tools = deepCloneConfig(defaultConfig).tools
        tools.distill.permission = "ask"
        tools.compress.permission = "ask"
        tools.prune.permission = "ask"
        const allAsk = hostToolPermissions(tools)

        tools.distill.permission = "deny"
        tools.prune.permission = "allow"
        const mixed = hostToolPermissions(tools)

        tools.compress.permission = "deny"
        tools.prune.permission = "deny"
        const allDenied = hostToolPermissions(tools)
        assert.equal(Object.hasOwn(allDenied, "execute-management"), false)

        assert.deepEqual(
            { allAsk, mixed, allDenied, defaults: hostToolPermissions(defaultConfig.tools) },
            {
                allAsk: {
                    "extract-distill": "allow",
                    compress: "allow",
                    prune: "allow",
                    "execute-management": "allow",
                },
                mixed: {
                    "extract-distill": "deny",
                    compress: "allow",
                    prune: "allow",
                    "execute-management": "allow",
                },
                allDenied: {
                    "extract-distill": "deny",
                    compress: "deny",
                    prune: "deny",
                },
                defaults: {
                    "extract-distill": "allow",
                    compress: "allow",
                    prune: "allow",
                    "execute-management": "allow",
                },
            },
        )
    })
})

describe("overflowProtection config", () => {
    it("exposes safe defaults in the default config", () => {
        const cfg = deepCloneConfig(defaultConfig)

        assert.deepEqual(cfg.contextAwareness.overflowProtection, {
            enabled: true,
            safetyMargin: 4000,
            operationalRoom: 12000,
            deprioritizeBelowTokens: 8000,
            maxWithheldOutputs: 16,
            reRunSafeTools: ["read", "grep", "glob", "list"],
            excludedTools: [],
        })
    })

    it("accepts overflowProtection keys as valid config", () => {
        const invalid = getInvalidConfigKeys({
            contextAwareness: {
                overflowProtection: {
                    enabled: false,
                    safetyMargin: 1000,
                    operationalRoom: 9000,
                    deprioritizeBelowTokens: 3000,
                    maxWithheldOutputs: 4,
                    reRunSafeTools: ["read"],
                    excludedTools: ["task", "custom"],
                    reachBackstopPct: 0.65,
                },
            },
        })

        assert.deepEqual(invalid, [])
    })

    it("accepts legacy overflowProtection aliases so migration does not warn unknown keys", () => {
        const invalid = getInvalidConfigKeys({
            contextAwareness: {
                overflowProtection: {
                    minHeadroomTokens: 9000,
                    minWithholdTokens: 3000,
                },
            },
        })

        assert.deepEqual(invalid, [])
    })

    it("migrates legacy overflowProtection aliases to the new key names", () => {
        const cfg: any = {
            contextAwareness: {
                overflowProtection: {
                    minHeadroomTokens: 9000,
                    minWithholdTokens: 3000,
                },
            },
        }

        migrateConfigData(cfg)

        assert.equal(cfg.contextAwareness.overflowProtection.operationalRoom, 9000)
        assert.equal(cfg.contextAwareness.overflowProtection.deprioritizeBelowTokens, 3000)
        assert.equal(cfg.contextAwareness.overflowProtection.minHeadroomTokens, undefined)
        assert.equal(cfg.contextAwareness.overflowProtection.minWithholdTokens, undefined)
    })

    it("validates overflowProtection value types", () => {
        const errs = validateConfigTypes({
            contextAwareness: {
                overflowProtection: {
                    enabled: "yes",
                    safetyMargin: -1,
                    operationalRoom: "big",
                    deprioritizeBelowTokens: -2,
                    maxWithheldOutputs: -2,
                    reRunSafeTools: ["read", 7],
                    excludedTools: "task",
                    reachBackstopPct: 0,
                },
            },
        })

        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.enabled"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.safetyMargin"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.operationalRoom"))
        assert.ok(
            errs.some(
                (e) => e.key === "contextAwareness.overflowProtection.deprioritizeBelowTokens",
            ),
        )
        assert.ok(
            errs.some((e) => e.key === "contextAwareness.overflowProtection.maxWithheldOutputs"),
        )
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.reRunSafeTools"))
        assert.ok(errs.some((e) => e.key === "contextAwareness.overflowProtection.excludedTools"))
        assert.ok(
            errs.some((e) => e.key === "contextAwareness.overflowProtection.reachBackstopPct"),
        )

        const highPctErrs = validateConfigTypes({
            contextAwareness: { overflowProtection: { reachBackstopPct: 1.1 } },
        })
        assert.ok(
            highPctErrs.some(
                (e) => e.key === "contextAwareness.overflowProtection.reachBackstopPct",
            ),
        )
    })

    it("applies window-tiered reachBackstopPct defaults", () => {
        assert.equal(getDefaultReachBackstopPct(400_000), 0.55)
        assert.equal(getDefaultReachBackstopPct(450_000), 0.65)
        assert.equal(getDefaultReachBackstopPct(500_000), 0.75)
    })

    // CP-ICM-reasoning-token-overflow-accounting §8/DD-5a — anthropicTokenFactor config knob.
    it("accepts anthropicTokenFactor as a valid config key", () => {
        const invalid = getInvalidConfigKeys({
            contextAwareness: { overflowProtection: { anthropicTokenFactor: 1.5 } },
        })
        assert.deepEqual(invalid, [])
    })

    it("accepts valid anthropicTokenFactor values in [1, 4]", () => {
        for (const anthropicTokenFactor of [1, 1.35, 2, 4]) {
            const errs = validateConfigTypes({
                contextAwareness: { overflowProtection: { anthropicTokenFactor } },
            })
            assert.equal(
                errs.filter((e) => e.key.includes("anthropicTokenFactor")).length,
                0,
                `${anthropicTokenFactor} accepted`,
            )
        }
    })

    it("rejects anthropicTokenFactor < 1, > 4, non-finite, or non-number (stricter than reachBackstopPct)", () => {
        for (const bad of [0.5, 0, 5, Infinity, NaN, "big"]) {
            const errs = validateConfigTypes({
                contextAwareness: { overflowProtection: { anthropicTokenFactor: bad as any } },
            })
            assert.ok(
                errs.some(
                    (e) => e.key === "contextAwareness.overflowProtection.anthropicTokenFactor",
                ),
                `${String(bad)} rejected`,
            )
        }
    })

    it("does not add anthropicTokenFactor to the default config (optional, resolved ?? 1.35 at use)", () => {
        const cfg = deepCloneConfig(defaultConfig)
        assert.equal(
            "anthropicTokenFactor" in cfg.contextAwareness.overflowProtection,
            false,
            "not present in defaults — mirrors reachBackstopPct",
        )
    })
})

describe("CP-044 snapshot config back-compat", () => {
    it("loads documented defaults when both snapshot keys are omitted", () => {
        const cfg = deepCloneConfig(defaultConfig)
        // CP-ctx-085: diagnostics are opt-in (CP-044 D-1's "all" reversed).
        assert.equal(cfg.snapshots, "off")
        assert.equal(cfg.debug, false)
        assert.deepEqual(cfg.snapshotRetention, {
            plainDays: 14,
            retainDays: 45,
            sweepIntervalHours: 24,
            sessionCapGiB: 4,
        })
    })
})

describe("CP-ctx-047 U-5 - the topologyAtCheckpoint config path", () => {
    it("ships OFF by default, in code and in the schema, and the two agree", () => {
        // 3.2 states the default explicitly. The step-7A mutation calibration found it
        // UNGUARDED: flipping the shipped default killed nothing across the whole suite, which
        // would silently enable the checkpoint variant for every user who never sets the key.
        const cfg = deepCloneConfig(defaultConfig)
        assert.equal(cfg.contextAwareness.topologyAtCheckpoint, false, "code default must be off")
        const schema = JSON.parse(readFileSync(new URL("../icm.schema.json", import.meta.url), "utf8"))
        const declared = schema.properties.contextAwareness.properties.topologyAtCheckpoint
        assert.equal(declared.type, "boolean")
        assert.equal(declared.default, false, "schema default must be off")
        // Code and schema can drift independently, so agreement is its own assertion.
        assert.equal(declared.default, cfg.contextAwareness.topologyAtCheckpoint)
    })

    it("is a KNOWN key, so a user can actually set it (reachability)", () => {
        const invalid = getInvalidConfigKeys({ contextAwareness: { topologyAtCheckpoint: true } } as any)
        assert.deepEqual(invalid, [], "setting it would be rejected as an unknown key")
        // POSITIVE CONTROL: the same probe must still reject a genuinely unknown key.
        const control = getInvalidConfigKeys({ contextAwareness: { definitelyNotAKey: true } } as any)
        assert.ok(control.length > 0, "probe is void - it accepts anything")
    })

    it("rejects a non-boolean", () => {
        const errs = validateConfigTypes({ contextAwareness: { topologyAtCheckpoint: "yes" } } as any)
        assert.ok(
            errs.some((e: any) => e.key === "contextAwareness.topologyAtCheckpoint"),
            "a non-boolean was accepted",
        )
    })
})
