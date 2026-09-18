import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedWasmAsset, qualifiedWasmProfile } from "./qualified-inventory.js"
import {
    loadQualifiedCounter,
    loadQualifiedCounterSync,
    qualifiedDescriptor,
    type WasmAssetLoadOptions,
    type WasmInstantiator,
} from "./wasm-asset-engine.js"

/**
 * The `v5-only` Claude artifact — RETAINED FOR HISTORICAL RESOLUTION ONLY (CP-ctx-058 A2, §5.6).
 *
 * Since L2 this profile is no longer selected for fresh counting: `claude-opus-5` resolves to the
 * all-family artifact's Opus facade. It stays registered because a persisted epoch names the whole
 * descriptor triple, and `state.ts` restores an epoch only when `buildOrdinaryCounterEpoch` over
 * the RESTORED counter reproduces the persisted string exactly. A different `profileId` or
 * `assetId` therefore cannot carry a pre-L2 epoch forward, whatever aliasing were attempted —
 * which is why EP-9's "remove an old loader only after proving the saved reading can hand off"
 * resolves to retention here, not deletion. Dropping it would clear those epochs on the first
 * resume after deployment; the observation surface would report that truthfully
 * (`epochUnresolvable` → `unavailable`, never a silent legacy number), but continuity would be
 * lost for no gain.
 *
 * Cost of retention is package bytes only, not runtime work: preparation is keyed per dependency,
 * so this artifact loads only when a restore ingress actually names its descriptor.
 *
 * Reversal condition: a bounded amendment giving the epoch comparison a supersession mechanism
 * (CP §12 fences improvising one) makes deletion safe; until then this file stays.
 */
const PROFILE_ID = "selectedCtokV5Opus"
const PROFILE = qualifiedWasmProfile(PROFILE_ID)
const ASSET = qualifiedWasmAsset(PROFILE.assetId)

export type { WasmInstantiator }
export type SelectedCtokV5OpusLoadOptions = WasmAssetLoadOptions

export const SELECTED_CTOK_V5_OPUS_DESCRIPTOR = qualifiedDescriptor(PROFILE_ID)

export const SELECTED_CTOK_V5_OPUS_ARTIFACT = Object.freeze({
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    family: PROFILE.family,
})

export const SELECTED_CTOK_V5_OPUS_LICENSES = ASSET.licenses

export function loadSelectedCtokV5OpusCounter(
    options: SelectedCtokV5OpusLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadQualifiedCounter(PROFILE_ID, options)
}

export function loadSelectedCtokV5OpusCounterSync(
    options: SelectedCtokV5OpusLoadOptions = {},
): OrdinaryBodyCounter {
    return loadQualifiedCounterSync(PROFILE_ID, options)
}
