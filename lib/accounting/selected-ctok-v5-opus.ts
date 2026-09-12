import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import {
    OrdinaryBodyCounterInitializationError,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
} from "./ordinary-body-counter.js"
import {
    canonicalJson,
    expectedRuntimeManifest,
    qualifiedAsset,
    qualifiedProfile,
} from "./qualified-inventory.js"
import { createWasmBodyCounter } from "./wasm-body-counter.js"
import {
    getWebAssemblyHost,
    supportsSynchronousInstantiation,
    type WasmInstance,
    type WasmModule,
    type WebAssemblyHost,
} from "./webassembly-runtime.js"

/**
 * The one literal this module still owns: WHICH profile it loads. Everything else about that
 * profile — its revision, its artifact and digest, its required ABI, its provenance and its license
 * closure — is read from the checked-in qualified inventory (CP-ctx-058 INV), so this file and
 * `scripts/copy-runtime-assets.mjs` can no longer hold two copies of the same pins that drift apart.
 */
const PROFILE_ID = "selectedCtokV5Opus"
const PROFILE = qualifiedProfile(PROFILE_ID)
const ASSET = qualifiedAsset(PROFILE.assetId)

export const SELECTED_CTOK_V5_OPUS_DESCRIPTOR: Readonly<OrdinaryBodyCounterDescriptor> =
    Object.freeze({
        profileId: PROFILE.profileId,
        algorithmRevision: PROFILE.algorithmRevision,
        assetId: PROFILE.assetId,
    })

export const SELECTED_CTOK_V5_OPUS_ARTIFACT = Object.freeze({
    file: ASSET.file,
    bytes: ASSET.bytes,
    sha256: ASSET.sha256,
    family: PROFILE.family,
})

const RUNTIME_MANIFEST_FILE = ASSET.manifestFile
const DEFAULT_ASSET_DIRECTORY = new URL("./assets/", import.meta.url)
const REQUIRED_EXPORTS = ASSET.requiredExports
const LICENSES = ASSET.licenses

const EXPECTED_MANIFEST = expectedRuntimeManifest(ASSET.assetId)

export type WasmInstantiator = (module: WasmModule) => WasmInstance | Promise<WasmInstance>

export interface SelectedCtokV5OpusLoadOptions {
    readonly assetDirectory?: URL
    readonly instantiate?: WasmInstantiator
}

function initializationError(
    code: ConstructorParameters<typeof OrdinaryBodyCounterInitializationError>[0],
    message: string,
    cause?: unknown,
): OrdinaryBodyCounterInitializationError {
    return new OrdinaryBodyCounterInitializationError(
        code,
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
        message,
        cause,
    )
}

function parseAndValidateManifest(bytes: Uint8Array): void {
    let parsed: unknown
    try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    } catch (cause) {
        throw initializationError(
            "manifest-invalid",
            `Selected ordinary body counter manifest ${RUNTIME_MANIFEST_FILE} is not valid UTF-8 JSON`,
            cause,
        )
    }
    if (canonicalJson(parsed) !== canonicalJson(EXPECTED_MANIFEST)) {
        throw initializationError(
            "manifest-invalid",
            `Selected ordinary body counter manifest ${RUNTIME_MANIFEST_FILE} does not match the qualified CP-ctx-053 runtime identity`,
        )
    }
}

function validateCompiledModule(module: WasmModule, wasm: WebAssemblyHost): void {
    const imports = wasm.Module.imports(module)
    if (imports.length !== 0) {
        throw initializationError(
            "wasm-abi",
            `Selected ordinary body counter WASM unexpectedly imports ${imports
                .map((entry) => `${entry.module}.${entry.name}`)
                .join(", ")}`,
        )
    }
    const available = new Map(wasm.Module.exports(module).map((entry) => [entry.name, entry.kind]))
    for (const required of REQUIRED_EXPORTS) {
        if (available.get(required.name) !== required.kind) {
            throw initializationError(
                "wasm-abi",
                `Selected ordinary body counter WASM export ${JSON.stringify(required.name)} must be ${required.kind}`,
            )
        }
    }
}

function defaultInstantiate(wasm: WebAssemblyHost, module: WasmModule): Promise<WasmInstance> {
    return wasm.instantiate(module, {})
}

function assertAssetDirectory(assetDirectory: URL): void {
    if (assetDirectory.protocol !== "file:") {
        throw initializationError(
            "manifest-read",
            `Selected ordinary body counter asset directory must be a file URL, got ${assetDirectory.protocol}`,
        )
    }
}

/**
 * The integrity gate, shared by the async and synchronous paths.
 *
 * Deliberately ONE implementation: the sync bounded fallback is a different scheduling strategy,
 * never a different trust boundary. Two copies of a digest check are two things that can drift,
 * and the one that drifts is the one nobody reads.
 */
function verifyAssetIntegrity(wasmBytes: Uint8Array): void {
    const actualHash = createHash("sha256").update(wasmBytes).digest("hex")
    if (
        wasmBytes.byteLength !== SELECTED_CTOK_V5_OPUS_ARTIFACT.bytes ||
        actualHash !== SELECTED_CTOK_V5_OPUS_ARTIFACT.sha256
    ) {
        throw initializationError(
            "asset-integrity",
            `Selected ordinary body counter asset integrity mismatch: expected ${SELECTED_CTOK_V5_OPUS_ARTIFACT.bytes} bytes/${SELECTED_CTOK_V5_OPUS_ARTIFACT.sha256}, got ${wasmBytes.byteLength} bytes/${actualHash}`,
        )
    }
}

/** Host resolution + compile + ABI validation, shared by both paths. */
function compileVerifiedModule(wasmBytes: Uint8Array): {
    wasm: WebAssemblyHost
    module: WasmModule
} {
    const wasm = getWebAssemblyHost()
    if (wasm === null) {
        throw initializationError(
            "wasm-compile",
            "Selected ordinary body counter requires a JavaScript host with WebAssembly support",
        )
    }
    let module: WasmModule
    try {
        module = new wasm.Module(wasmBytes)
    } catch (cause) {
        throw initializationError(
            "wasm-compile",
            "Selected ordinary body counter asset did not compile as WebAssembly",
            cause,
        )
    }
    validateCompiledModule(module, wasm)
    return { wasm, module }
}

export async function loadSelectedCtokV5OpusCounter(
    options: SelectedCtokV5OpusLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    assertAssetDirectory(assetDirectory)

    let manifestBytes: Uint8Array
    try {
        manifestBytes = await readFile(new URL(RUNTIME_MANIFEST_FILE, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            `Cannot read selected ordinary body counter manifest ${RUNTIME_MANIFEST_FILE}`,
            cause,
        )
    }
    parseAndValidateManifest(manifestBytes)

    let wasmBytes: Uint8Array
    try {
        wasmBytes = await readFile(new URL(SELECTED_CTOK_V5_OPUS_ARTIFACT.file, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "asset-read",
            `Cannot read selected ordinary body counter asset ${SELECTED_CTOK_V5_OPUS_ARTIFACT.file}`,
            cause,
        )
    }
    verifyAssetIntegrity(wasmBytes)
    const { wasm, module } = compileVerifiedModule(wasmBytes)

    let instance: WasmInstance
    try {
        instance = await (options.instantiate ?? ((input) => defaultInstantiate(wasm, input)))(
            module,
        )
    } catch (cause) {
        throw initializationError(
            "wasm-instantiate",
            "Selected ordinary body counter WebAssembly failed to instantiate",
            cause,
        )
    }
    return createWasmBodyCounter(
        instance.exports,
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        SELECTED_CTOK_V5_OPUS_ARTIFACT.family,
    )
}

/**
 * CP EP-5's MEASURED SYNCHRONOUS BOUNDED FALLBACK — not the default path.
 *
 * Reached only when a synchronous consumer needs a dependency no ingress prepared. It runs the
 * SAME manifest, integrity and ABI gates as the async loader (`verifyAssetIntegrity`,
 * `compileVerifiedModule`), because a fallback that relaxes verification to save latency would
 * trade the one property the artifact pins exist to guarantee.
 *
 * Bounded: `readFileSync` of a pinned-size artifact, one digest, one compile, one instantiation.
 * No network, no build, no subprocess, and no asynchronous yield — so it is legal inside the
 * synchronous count/bind/install regions the invariant protects.
 *
 * Throws rather than returning null: the caller records the failure per dependency and serves a
 * truthful declared fallback. A silent null here would be indistinguishable from "not qualified".
 */
export function loadSelectedCtokV5OpusCounterSync(
    options: SelectedCtokV5OpusLoadOptions = {},
): OrdinaryBodyCounter {
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    assertAssetDirectory(assetDirectory)

    let manifestBytes: Uint8Array
    try {
        manifestBytes = readFileSync(new URL(RUNTIME_MANIFEST_FILE, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            `Cannot read selected ordinary body counter manifest ${RUNTIME_MANIFEST_FILE}`,
            cause,
        )
    }
    parseAndValidateManifest(manifestBytes)

    let wasmBytes: Uint8Array
    try {
        wasmBytes = readFileSync(new URL(SELECTED_CTOK_V5_OPUS_ARTIFACT.file, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "asset-read",
            `Cannot read selected ordinary body counter asset ${SELECTED_CTOK_V5_OPUS_ARTIFACT.file}`,
            cause,
        )
    }
    verifyAssetIntegrity(wasmBytes)
    const { wasm, module } = compileVerifiedModule(wasmBytes)

    if (!supportsSynchronousInstantiation(wasm)) {
        throw initializationError(
            "wasm-instantiate",
            "Selected ordinary body counter synchronous fallback requires WebAssembly.Instance",
        )
    }
    let instance: WasmInstance
    try {
        instance = new wasm.Instance(module, {})
    } catch (cause) {
        throw initializationError(
            "wasm-instantiate",
            "Selected ordinary body counter WebAssembly failed to instantiate synchronously",
            cause,
        )
    }
    return createWasmBodyCounter(
        instance.exports,
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        SELECTED_CTOK_V5_OPUS_ARTIFACT.family,
    )
}

export const SELECTED_CTOK_V5_OPUS_LICENSES = LICENSES
