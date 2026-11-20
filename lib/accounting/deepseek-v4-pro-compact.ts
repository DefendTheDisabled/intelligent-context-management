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
 * ROUTED EXACT SINCE B-L6 (2026-09-19). `opencode-go/deepseek-v4-pro` and
 * `opencode-go/deepseek-v4.1-flash` select this profile as `exact`, each on its own hosted-parity
 * evidence (see their registrations in `model-registrations.ts`).
 *
 * HOW IT GOT THERE. B-L2 landed the profile packaged, conformant (1,476/1,476 against the preserved
 * oracle) and reachable by descriptor, but selected by no route, for the reason below.
 *
 * WHY IT WAITED, AND THE REASON WAS NOT GEMMA'S. Gemma had mapping evidence that covered the
 * wrong version — Google's own SDK maps `gemini-3.1-pro-preview` to that vocabulary while the route
 * in use is 3.8. DeepSeek had NO mapping evidence at all: `opencode-go` is a proxy, and whether it
 * served the open-weight tokenizer this table was packed from was unestablished. B1 recorded that
 * boundary explicitly, and the oracle manifest states it as its own epistemic limit: reproducing
 * these expectations matches the RULE, never that a host SERVES that tokenizer.
 *
 * That the vocabulary is the model's own published artifact is not the question. A proxy can serve a
 * different tokenizer than the weights were trained with, and counting a body against the wrong one
 * produces a confident wrong number — which is worse than the declared fallback, because the fallback
 * is legible as an estimate. B-L6 settled it on measurement through each route.
 *
 * Preparation is keyed per dependency, so this engine and its table load only when a selected route
 * names this descriptor.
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
