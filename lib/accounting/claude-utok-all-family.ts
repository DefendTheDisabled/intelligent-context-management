import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedWasmAsset, qualifiedWasmProfile } from "./qualified-inventory.js"
import {
    loadQualifiedCounter,
    loadQualifiedCounterSync,
    qualifiedDescriptor,
    type WasmAssetLoadOptions,
} from "./wasm-asset-engine.js"

/**
 * CP-ctx-058 A2 — the all-family Claude artifact and its TWO qualified facades.
 *
 * ONE artifact, ONE compiled engine, two selectable counting rules:
 *   - family 2 / V5        (Opus)   — strips trailing raw ASCII whitespace;
 *   - family 3 / V5Sonnet  (Sonnet) — trailing-newline ladder, retains other trailing whitespace.
 *
 * The family is a CALL parameter of the WASM `count(ptr, len, family)` export, not instance state,
 * so both facades are two `createWasmBodyCounter` bindings over the SAME `instance.exports`. The
 * sharing itself lives in `wasm-asset-engine.ts` and is observable through
 * `wasmAssetEngineTelemetry()`; the registry's per-dependency preparation guarantees one
 * preparation, which is a different and weaker claim than one engine.
 *
 * Families 0 (V3) and 1 (V4.7) are present in the binary and register NOTHING: no roster model
 * selects them. That is deliberate per A2 — the extra old-family capability inside the file cannot
 * be selected by any roster model, and the low-level unsupported-family test uses an id OUTSIDE
 * 0–3, which traps. Valid ids 0 and 1 answer normally in this build, and demanding that they trap
 * would be testing the RETIRED `v5-only` binary's behaviour, not this one's.
 */
const OPUS_PROFILE_ID = "claudeUtokV5Opus"
const SONNET_PROFILE_ID = "claudeUtokV5Sonnet"

const OPUS_PROFILE = qualifiedWasmProfile(OPUS_PROFILE_ID)
const SONNET_PROFILE = qualifiedWasmProfile(SONNET_PROFILE_ID)
const ASSET = qualifiedWasmAsset(OPUS_PROFILE.assetId)

export type ClaudeUtokAllFamilyLoadOptions = WasmAssetLoadOptions

export const CLAUDE_UTOK_V5_OPUS_DESCRIPTOR = qualifiedDescriptor(OPUS_PROFILE_ID)
export const CLAUDE_UTOK_V5_SONNET_DESCRIPTOR = qualifiedDescriptor(SONNET_PROFILE_ID)

export const CLAUDE_UTOK_ALL_FAMILY_ARTIFACT = Object.freeze({
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    opusFamily: OPUS_PROFILE.family,
    sonnetFamily: SONNET_PROFILE.family,
})

export const CLAUDE_UTOK_ALL_FAMILY_LICENSES = ASSET.licenses

export function loadClaudeUtokV5OpusCounter(
    options: ClaudeUtokAllFamilyLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadQualifiedCounter(OPUS_PROFILE_ID, options)
}

export function loadClaudeUtokV5OpusCounterSync(
    options: ClaudeUtokAllFamilyLoadOptions = {},
): OrdinaryBodyCounter {
    return loadQualifiedCounterSync(OPUS_PROFILE_ID, options)
}

export function loadClaudeUtokV5SonnetCounter(
    options: ClaudeUtokAllFamilyLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadQualifiedCounter(SONNET_PROFILE_ID, options)
}

export function loadClaudeUtokV5SonnetCounterSync(
    options: ClaudeUtokAllFamilyLoadOptions = {},
): OrdinaryBodyCounter {
    return loadQualifiedCounterSync(SONNET_PROFILE_ID, options)
}
