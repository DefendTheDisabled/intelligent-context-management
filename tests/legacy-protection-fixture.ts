/**
 * CP-ctx-067 Part A — the ONE shared legacy-protection fixture.
 *
 * Part A changed the SHIPPED DEFAULTS so that only user-authored messages are protected: both
 * tool-name lists and `/icm sweep`'s list are empty, and the two new keys
 * (`protectedCompressedBlocks`, `protectedDistilledOutputs`) default to false. A test whose subject
 * is PROTECTED BEHAVIOUR — promotion, grants, refusals, the `body-protected` column, the frozen
 * re-refinement answer — used to get that protection for free from `defaultConfig`. Those tests
 * set it explicitly through this fixture, so each keeps testing protection rather than being
 * rewritten to expect none. Tests whose subject is the defaults themselves assert the new
 * defaults directly and do not use this file.
 *
 * The values are exactly the pre-Part-A behaviour at `149f6fa`: the seven-tool body and sweep
 * list, `task` as the only compress anchor, and both managed-content relations on (they were
 * hard-wired then).
 */
import type { PluginConfig } from "../lib/config.js"

/** The pre-Part-A `DEFAULT_PROTECTED_TOOLS`, for the body list and `/icm sweep`'s list. */
export const LEGACY_PROTECTED_TOOLS: readonly string[] = Object.freeze([
    "task",
    "write",
    "edit",
    "multiedit",
    "apply_patch",
    "skill",
    "question",
])

/** The pre-Part-A compress-anchor default. */
export const LEGACY_COMPRESS_PROTECTED_TOOLS: readonly string[] = Object.freeze(["task"])

/**
 * The two managed-content relations as they were hard-wired before Part A — for inputs that take
 * the protection configuration directly (`AdmissionInputs`, the spine, the topology adapter).
 */
export const LEGACY_MANAGED_PROTECTION = Object.freeze({
    protectedDistilledOutputs: true,
    protectedCompressedBlocks: true,
} as const)

/**
 * Apply the pre-Part-A protection to a config IN PLACE and return it, so it composes with the
 * existing `deepCloneConfig(defaultConfig)` and hand-built fixtures alike. Only the protection
 * surface is touched; a test that then narrows one relation (e.g. empties the compress list)
 * does so after this call, exactly as it did against the old default.
 */
export function withLegacyProtection<T extends Record<string, any>>(config: T): T {
    const c: any = config
    c.tools ??= {}
    c.tools.settings = { ...(c.tools.settings ?? {}), protectedTools: [...LEGACY_PROTECTED_TOOLS] }
    c.tools.compress = {
        ...(c.tools.compress ?? {}),
        protectedTools: [...LEGACY_COMPRESS_PROTECTED_TOOLS],
    }
    c.commands = {
        ...(c.commands ?? { enabled: true }),
        protectedTools: [...LEGACY_PROTECTED_TOOLS],
    }
    c.protectedDistilledOutputs = true
    c.protectedCompressedBlocks = true
    return config
}

/** Type-level check that the fixture's keys stay real `PluginConfig` keys. */
export type LegacyManagedProtectionKeys = keyof typeof LEGACY_MANAGED_PROTECTION &
    keyof PluginConfig
