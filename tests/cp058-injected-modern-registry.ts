import assert from "node:assert/strict"
import {
    createOrdinaryBodyCounter,
    type OrdinaryBodyCounter,
    type OrdinaryCounterRegistry,
} from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import {
    CLAUDE_MODEL_REGISTRATIONS,
    type ModelProfileRegistration,
} from "../lib/accounting/model-registrations.js"

/**
 * CP-ctx-058 L2b — the one home for "a suite that injects a modern counter and then values with it".
 *
 * WHY THIS EXISTS, AND WHAT IT PREVENTS. Fifteen valuation suites each built this registry inline,
 * naming the production Opus descriptor themselves. When L2b moved `claude-opus-5` onto the
 * all-family artifact, a suite still naming the RETIRED descriptor published its counter under
 * `selectedCtokV5Opus` while selecting `claudeUtokV5Opus` — which is unprepared, so `selectProfile`
 * took the synchronous bounded fallback and loaded the real 628 KB artifact. Correct counts, wrong
 * place. Eleven of those suites went on PASSING, because their duty is valuation arithmetic and a
 * genuinely-correct Opus count satisfies it.
 *
 * A green suite could not see that, so the remedy is not a comment telling the next author to
 * remember: the descriptor is named HERE, once, and the two guards below run on every construction.
 *
 *   1. The identity production resolves must select the injected counter BY OBJECT. If the
 *      descriptor ever drifts from what `claude-opus-5` registers, every caller fails at fixture
 *      construction instead of quietly valuing against real artifact bytes.
 *   2. `synchronousFallbacks()` must be empty. Guard 1 fixes the object identity; guard 2 fixes
 *      WHERE the engine came from — and it is the guard that actually discriminates the L2b defect,
 *      because the fallback path returns a usable counter rather than an error.
 *
 * Both are cheap and both run before any caller assertion, so a drifted descriptor reports itself
 * as a fixture failure rather than as a mysterious arithmetic one.
 */

/** The identity production actually resolves. */
export const INJECTED_OPUS_IDENTITY = Object.freeze({
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
})

/** The alias shape most valuation suites use; it reaches the same registration by corroboration. */
export const INJECTED_OPUS_ALIAS_IDENTITY = Object.freeze({
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
})

const SILENT_LOGGER = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

/**
 * M != L by construction: one extra primitive token per non-empty body keeps ordinary and legacy
 * arithmetic discriminating, without coupling a valuation regression to WASM internals.
 */
export const DISCRIMINATING_PRIMITIVE = (text: string): number => LEGACY_BODY_COUNTER.count(text) + 1

export interface InjectedModernRegistryOptions {
    /** Override the discriminating arithmetic where a suite needs its own perturbation. */
    readonly primitive?: (text: string) => number
    /** Override the qualification table; the selection guards are skipped when it is not production. */
    readonly registrations?: ReadonlyMap<string, ModelProfileRegistration>
    readonly logger?: { warn(message: string, details: unknown): void }
}

export function injectedModernCounter(
    primitive: (text: string) => number = DISCRIMINATING_PRIMITIVE,
): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, primitive)
}

export async function injectedModernRegistry(
    options: InjectedModernRegistryOptions = {},
): Promise<{ registry: OrdinaryCounterRegistry; selected: OrdinaryBodyCounter }> {
    const selected = injectedModernCounter(options.primitive)
    const registrations = options.registrations ?? CLAUDE_MODEL_REGISTRATIONS
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: options.logger ?? SILENT_LOGGER,
        registrations,
        selectedCounterLoader: async () => selected,
        // Declared rather than inferred: the registry refuses an injection naming a profile it does
        // not register, so this line is what turns a drifted descriptor into a construction error.
        selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
    })

    // The guards. Skipped only when a caller deliberately supplies a non-production table — a
    // rollback/de-qualification fixture is TESTING that Opus stops selecting, so asserting it does
    // would contradict the case rather than protect it.
    if (registrations === CLAUDE_MODEL_REGISTRATIONS) {
        for (const identity of [INJECTED_OPUS_IDENTITY, INJECTED_OPUS_ALIAS_IDENTITY]) {
            assert.equal(
                registry.selectPreferred(identity).counter,
                selected,
                `fixture: ${identity.providerId}/${identity.modelId} must select the INJECTED counter — a descriptor that no longer matches the registered profile would load the real artifact instead`,
            )
        }
        assert.deepEqual(
            registry.synchronousFallbacks(),
            [],
            "fixture: an injected registry must never reach an engine through the synchronous bounded fallback",
        )
    }

    return { registry, selected }
}
