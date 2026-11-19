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
 * ROUTED EXACT FOR ONE ROUTE SINCE B-L6 (2026-09-19). `google/antigravity-gemini-3.8-flash-high`
 * selects this profile as `exact` on B-L6's hosted-parity evidence: usage-differencing through that
 * route matched this vocabulary in final-user position. In tool-result position the transport does
 * not charge carriage returns as this profile counts them (18 counted against 3 charged on an 8-CRLF
 * body; whether CR is deleted or CRLF normalized to LF is not settled), so ICM over-counts
 * CRLF-bearing tool output on that route; its registration in `model-registrations.ts` records the
 * bound. First-party Gemini routes (`google/gemini-*`) and
 * Gemini 4 have no registration and stay on the declared fallback.
 *
 * HOW IT GOT THERE. B-L1 landed the profile packaged, conformant (217/217 against the preserved
 * oracle on Node 24, Bun/win32 and Bun/linux) and reachable by descriptor, but selected by no route.
 * The only mapping evidence then was Google's own SDK mapping `gemini-3.1-pro-preview` to this
 * vocabulary, which covers 3.1, not the 3.8 route in use; claiming 3.8 on 3.1's evidence would have
 * been the family guess CP §0 forbids, and offline conformance establishes that the RULE is right,
 * never that a host SERVES that tokenizer. B-L6's hosted measurement closed that cell for the 3.8
 * route only.
 *
 * Preparation is keyed per dependency, so this engine and its table load only when a selected
 * route names this descriptor.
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
