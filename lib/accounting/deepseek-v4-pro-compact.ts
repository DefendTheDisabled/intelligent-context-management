import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedVocabularyAsset, qualifiedVocabularyProfile } from "./qualified-inventory.js"
import {
    loadVocabularyCounter,
    loadVocabularyCounterSync,
    qualifiedVocabularyDescriptor,
    type VocabularyEngineLoadOptions,
} from "./vocabulary-engine.js"

/**
 * DeepSeek V4 Pro, counted by the compact WASM core — CP-ctx-058 Phase B, landing B-L2.
 *
 * REGISTERED BUT NOT ROUTED, as `gemma4E4bItCompact` is. The profile is packaged, conformant
 * (1,476/1,476 against the preserved oracle) and reachable through the real registry by descriptor.
 * No route selects it: `opencode-go/deepseek-v4-pro` stays on the declared fallback.
 *
 * WHY, AND THE REASON IS NOT GEMMA'S. Gemma has mapping evidence that covers the wrong version —
 * Google's own SDK maps `gemini-3.1-pro-preview` to this vocabulary while the route in use is 3.8.
 * DeepSeek has NO mapping evidence at all: `opencode-go` is a proxy, and whether it serves the
 * open-weight tokenizer this table was packed from is simply unestablished. B1 recorded that
 * boundary explicitly, and the oracle manifest states it as its own epistemic limit: reproducing
 * these expectations matches the RULE, never that a host SERVES that tokenizer.
 *
 * That the vocabulary is the model's own published artifact is not the question. A proxy can serve a
 * different tokenizer than the weights were trained with, and counting a body against the wrong one
 * produces a confident wrong number — which is worse than the declared fallback, because the fallback
 * is legible as an estimate. B-L6 settles it by usage-differencing through an authorized route.
 *
 * Cost of registering without routing is package bytes, not runtime work: preparation is keyed per
 * dependency, so this engine and its table load only when something actually names this descriptor.
 *
 * Reversal: B-L6 evidence that the route's live counts match, or a user ruling.
 */
const PROFILE_ID = "deepseekV4ProCompact"
const PROFILE = qualifiedVocabularyProfile(PROFILE_ID)
const ASSET = qualifiedVocabularyAsset(PROFILE.assetId)

export type DeepseekV4ProCompactLoadOptions = VocabularyEngineLoadOptions

export const DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR = qualifiedVocabularyDescriptor(PROFILE_ID)

export const DEEPSEEK_V4_PRO_COMPACT_ARTIFACT = Object.freeze({
    ruleId: ASSET.ruleId,
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    loaderAssetId: ASSET.loaderAssetId,
    closureSha256: ASSET.closureSha256,
})

export const DEEPSEEK_V4_PRO_COMPACT_LICENSES = ASSET.licenses

export function loadDeepseekV4ProCompactCounter(
    options: DeepseekV4ProCompactLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadVocabularyCounter(PROFILE_ID, options)
}

export function loadDeepseekV4ProCompactCounterSync(
    options: DeepseekV4ProCompactLoadOptions = {},
): OrdinaryBodyCounter {
    return loadVocabularyCounterSync(PROFILE_ID, options)
}
