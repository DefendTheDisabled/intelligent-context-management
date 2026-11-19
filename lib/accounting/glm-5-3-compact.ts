import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedVocabularyAsset, qualifiedVocabularyProfile } from "./qualified-inventory.js"
import {
    loadVocabularyCounter,
    loadVocabularyCounterSync,
    qualifiedVocabularyDescriptor,
    type VocabularyEngineLoadOptions,
} from "./vocabulary-engine.js"

/**
 * GLM-5.3, counted by the compact WASM core — CP-ctx-058 Phase B, landing B-L3.
 *
 * THE THIRD VOCABULARY ON THE SAME ENGINE, and the first whose rule needed something the engine did
 * not already have. GLM shares DeepSeek's rule id (`hf-bpe-bytelevel-r1`) but sets HuggingFace's
 * `ignore_merges`: a pre-token that is itself a vocabulary entry is one token, with no merges run.
 * That arrived as a flag bit and a trailing table section — APPENDED, so Gemma's and DeepSeek's
 * packed tables are byte-identical under the extended layout and still bind, with no re-pack and no
 * format version bump. The engine grew 972 bytes for the lookup; the `unicode-case` tables GLM's
 * `(?i:…)` pattern needs cost 46,850 more, leaving 13.2% under the 1 MiB bound.
 *
 * ROUTED EXACT SINCE B-L6 (2026-09-19). `opencode-go/glm-5.3` and `opencode-go/glm-5.3-flash`
 * select this profile as `exact`, each on its own evidence: glm-5.3 by hosted parity, glm-5.3-flash
 * by a frame-consistency rule, because its gateway's request overhead drifts (see their
 * registrations in `model-registrations.ts`).
 *
 * B-L3 landed it registered but routed by nothing, for DeepSeek's reason rather than Gemma's.
 * `opencode-go/glm-5.3` is a proxy, and whether it served the open-weight tokenizer this table was
 * packed from was then unestablished — B1 recorded that boundary and the oracle manifest states it
 * as its own epistemic limit. Reproducing 229/229 offline matches the RULE; it never establishes
 * that a host SERVES that tokenizer. A proxy serving a different tokenizer would produce a confident
 * wrong number, which is worse than the declared fallback because the fallback is legible as an
 * estimate. B-L6 settled it on measurement through each route.
 *
 * ONE DISCLOSURE THIS PROFILE OWES THAT THE OTHER TWO DO NOT. Its packed table carries 893 upstream
 * multi-character surface forms (8,492 bytes of decoded UTF-8) — the count-equivalent reduction of a
 * 154,820-entry vocabulary, not the vocabulary. The other two tables carry no multi-character surface
 * forms. That is a redistribution fact, so it is stated in `licenses/NOTICES.md` §3 rather than left
 * in the bytes.
 *
 * Preparation is keyed per dependency, so this engine and its table load only when a selected route
 * names this descriptor.
 */
const PROFILE_ID = "glm53Compact"
const PROFILE = qualifiedVocabularyProfile(PROFILE_ID)
const ASSET = qualifiedVocabularyAsset(PROFILE.assetId)

export type Glm53CompactLoadOptions = VocabularyEngineLoadOptions

export const GLM_5_3_COMPACT_DESCRIPTOR = qualifiedVocabularyDescriptor(PROFILE_ID)

export const GLM_5_3_COMPACT_ARTIFACT = Object.freeze({
    ruleId: ASSET.ruleId,
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    loaderAssetId: ASSET.loaderAssetId,
    closureSha256: ASSET.closureSha256,
})

export const GLM_5_3_COMPACT_LICENSES = ASSET.licenses

export function loadGlm53CompactCounter(options: Glm53CompactLoadOptions = {}): Promise<OrdinaryBodyCounter> {
    return loadVocabularyCounter(PROFILE_ID, options)
}

export function loadGlm53CompactCounterSync(options: Glm53CompactLoadOptions = {}): OrdinaryBodyCounter {
    return loadVocabularyCounterSync(PROFILE_ID, options)
}
