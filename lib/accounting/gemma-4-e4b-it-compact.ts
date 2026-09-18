import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedVocabularyAsset, qualifiedVocabularyProfile } from "./qualified-inventory.js"
import {
    loadVocabularyCounter,
    loadVocabularyCounterSync,
    qualifiedVocabularyDescriptor,
    type VocabularyEngineLoadOptions,
} from "./vocabulary-engine.js"

/**
 * Gemma-4 E4B, counted by the compact WASM core — CP-ctx-058 Phase B, landing B-L1.
 *
 * REGISTERED BUT NOT ROUTED, and the distinction is the whole disposition. The profile is
 * packaged, conformant (217/217 against the preserved oracle on Node 24, Bun/win32 and Bun/linux)
 * and reachable through the real registry by descriptor. No route selects it:
 * `google/antigravity-gemini-3.8-flash-high` stays on the declared Claude-2 fallback.
 *
 * WHY, precisely. The only mapping evidence is Google's own SDK mapping `gemini-3.1-pro-preview` to
 * this vocabulary — which covers 3.1. The route in use is 3.8, and its identity is the open cell.
 * Claiming 3.8 on 3.1's evidence would be exactly the family guess CP §0 forbids, and offline
 * conformance establishes that the RULE is right, never that a host SERVES that tokenizer. B-L6
 * settles it by usage-differencing through an authorized generation route; until then the honest
 * position is a qualified profile with no route attached.
 *
 * This mirrors `selectedCtokV5Opus`'s shape — registered, loadable, selected by nothing — and costs
 * the same: package bytes, not runtime work. Preparation is keyed per dependency, so this engine and
 * its table load only when something actually names this descriptor.
 *
 * Reversal: B-L6 evidence that 3.8's live counts match, or a user ruling.
 */
const PROFILE_ID = "gemma4E4bItCompact"
const PROFILE = qualifiedVocabularyProfile(PROFILE_ID)
const ASSET = qualifiedVocabularyAsset(PROFILE.assetId)

export type Gemma4E4bItCompactLoadOptions = VocabularyEngineLoadOptions

export const GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR = qualifiedVocabularyDescriptor(PROFILE_ID)

export const GEMMA_4_E4B_IT_COMPACT_ARTIFACT = Object.freeze({
    ruleId: ASSET.ruleId,
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    loaderAssetId: ASSET.loaderAssetId,
    closureSha256: ASSET.closureSha256,
})

export const GEMMA_4_E4B_IT_COMPACT_LICENSES = ASSET.licenses

export function loadGemma4E4bItCompactCounter(
    options: Gemma4E4bItCompactLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadVocabularyCounter(PROFILE_ID, options)
}

export function loadGemma4E4bItCompactCounterSync(
    options: Gemma4E4bItCompactLoadOptions = {},
): OrdinaryBodyCounter {
    return loadVocabularyCounterSync(PROFILE_ID, options)
}
