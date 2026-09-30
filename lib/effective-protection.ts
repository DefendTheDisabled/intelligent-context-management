import type { PluginConfig } from "./config"
import { compressedBlocksProtected, distilledOutputsProtected } from "./messages/body-protected"

/**
 * The effective protection configuration disclosed to operators and logged at enrollment.
 * Keeping the governing-key derivation here prevents the two surfaces from drifting.
 */
export interface EffectiveProtection {
    settingsProtectedTools: readonly string[]
    compressProtectedTools: readonly string[]
    commandsProtectedTools: readonly string[]
    protectedUserMessages: boolean
    /** CP-ctx-067 Part A — through the relations' one home, not the raw keys. */
    protectedCompressedBlocks: boolean
    protectedDistilledOutputs: boolean
    protectedFilePatterns: readonly string[]
    stepHoldDisplay: string
    stepHoldLog: string
    promotionEnabled: boolean
}

export function deriveEffectiveProtection(config: PluginConfig): EffectiveProtection {
    let stepHoldDisplay: string
    let stepHoldLog: string

    if (config.contextAwareness.enabled) {
        const steps = config.contextAwareness.stepProtection
        if (steps > 0) {
            stepHoldDisplay = `${steps} steps   (contextAwareness.stepProtection governs; top-level stepProtection is ignored while contextAwareness.enabled is true)`
            stepHoldLog = `${steps} (contextAwareness.stepProtection)`
        } else {
            stepHoldDisplay = "off   (contextAwareness.stepProtection: 0)"
            stepHoldLog = "off (contextAwareness.stepProtection: 0)"
        }
    } else if (config.stepProtection.enabled) {
        const steps = config.stepProtection.steps
        stepHoldDisplay = `${steps} steps   (top-level stepProtection governs; contextAwareness is disabled)`
        stepHoldLog = `${steps} (stepProtection, top-level)`
    } else {
        stepHoldDisplay = "off   (top-level stepProtection.enabled: false)"
        stepHoldLog = "off (stepProtection.enabled: false)"
    }

    return {
        settingsProtectedTools: config.tools.settings.protectedTools,
        compressProtectedTools: config.tools.compress.protectedTools,
        commandsProtectedTools: config.commands.protectedTools,
        protectedUserMessages: config.protectedUserMessages,
        protectedCompressedBlocks: compressedBlocksProtected(config),
        protectedDistilledOutputs: distilledOutputsProtected(config),
        protectedFilePatterns: config.protectedFilePatterns,
        stepHoldDisplay,
        stepHoldLog,
        promotionEnabled: config.contextAwareness.promotion.enabled,
    }
}

export function formatEffectiveProtectionList(values: readonly string[]): string {
    return values.length > 0 ? values.join(", ") : "(none)"
}
