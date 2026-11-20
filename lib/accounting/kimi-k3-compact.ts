import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedVocabularyAsset, qualifiedVocabularyProfile } from "./qualified-inventory.js"
import {
    loadVocabularyCounter,
    loadVocabularyCounterSync,
    qualifiedVocabularyDescriptor,
    type VocabularyEngineLoadOptions,
} from "./vocabulary-engine.js"

/**
 * Kimi K3, counted by the compact WASM core — CP-ctx-058 Phase B, landing B-L4.
 *
 * THE FOURTH VOCABULARY ON THE SAME ENGINE, AND THE FIRST ON A RULE THAT IS NOT HUGGINGFACE BPE.
 * Gemma, DeepSeek and GLM all resolve merges offline into (left id, right id) pairs, which is why
 * their tables carry ids and ranks. tiktoken has no merges list at all: `mergeable_ranks` maps a
 * BYTE STRING to a rank and the loop merges the adjacent pair whose *concatenation* ranks lowest.
 * The selection policy is identical — lowest rank, leftmost on ties — so the engine's heap is
 * reused; the rank SOURCE differs, so rule 3 runs its own merge over byte offsets.
 *
 * That single difference drives everything else about this profile, including the two facts below
 * that a reader should not have to infer from the other three.
 *
 * WHAT THIS TABLE CARRIES, WHICH IS UNLIKE THE OTHER THREE. Because the runtime must be able to ask
 * the rank of an arbitrary slice of the body, there is no reduction available and no id-pair form of
 * the question. The table carries the WHOLE vocabulary — 163,584 surface forms, 1,105,983 bytes of
 * decoded UTF-8 — where GLM carries a 893-entry count-equivalent reduction and the other two carry
 * no multi-character surface forms at all. Kimi's licence is NOT a standard OSI licence, so that is a redistribution fact and is
 * stated in `licenses/NOTICES.md` §3 rather than left in the bytes. §3's original claim that no table
 * carried upstream surface forms was falsified once by GLM; this landing re-states it per rule rather
 * than patching it a second time.
 *
 * THE WHOLE-PIECE SHORT-CIRCUIT IS COUNT-INERT HERE, AND SAYING SO PREVENTS A FALSE INFERENCE.
 * `_encode_ordinary_native` looks each pre-token up whole before running BPE — the same semantics
 * HuggingFace buys with `ignore_merges`. It needs no extra table section, because the byte-string →
 * rank map the merge loop already requires IS the lookup. It also changes no count: all 163,584
 * surfaces reconstruct to exactly one symbol under plain BPE (0 load-bearing, against GLM's 893),
 * which is structural for a tiktoken-TRAINED vocabulary, since every entry was made by merging two
 * existing entries. So a mutation removing it kills nothing, and a later reader must not reason from
 * a protection that is not there. It is kept because it is what the reference does and because it
 * skips the merge loop on the common case. Its error direction is the safe one: over-firing returns 1
 * where BPE returns more and conformance catches it, while under-firing is invisible AND count-safe.
 *
 * ROUTED EXACT SINCE B-L6 (2026-09-19). `opencode/kimi-k3` selects this profile as `exact` on its
 * hosted-parity evidence (see its registration in `model-registrations.ts`).
 *
 * B-L4 landed it registered but routed by nothing, for DeepSeek's and GLM's reason rather than
 * Gemma's. `opencode/kimi-k3` is a proxy, and whether it served the open-weight tokenizer this table
 * was packed from was then unestablished. Reproducing 210/210 offline matches the RULE; it never
 * establishes that a host SERVES that tokenizer. A proxy serving a different tokenizer would produce
 * a confident wrong number, which is worse than the declared fallback because the fallback is
 * legible as an estimate. B-L6 settled it by usage-differencing through that route.
 *
 * Preparation is keyed per dependency, so this engine and its table load only when a selected route
 * names this descriptor.
 */
const PROFILE_ID = "kimiK3Compact"
const PROFILE = qualifiedVocabularyProfile(PROFILE_ID)
const ASSET = qualifiedVocabularyAsset(PROFILE.assetId)

export type KimiK3CompactLoadOptions = VocabularyEngineLoadOptions

export const KIMI_K3_COMPACT_DESCRIPTOR = qualifiedVocabularyDescriptor(PROFILE_ID)

export const KIMI_K3_COMPACT_ARTIFACT = Object.freeze({
    ruleId: ASSET.ruleId,
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    loaderAssetId: ASSET.loaderAssetId,
    closureSha256: ASSET.closureSha256,
})

export const KIMI_K3_COMPACT_LICENSES = ASSET.licenses

export function loadKimiK3CompactCounter(options: KimiK3CompactLoadOptions = {}): Promise<OrdinaryBodyCounter> {
    return loadVocabularyCounter(PROFILE_ID, options)
}

export function loadKimiK3CompactCounterSync(options: KimiK3CompactLoadOptions = {}): OrdinaryBodyCounter {
    return loadVocabularyCounterSync(PROFILE_ID, options)
}
