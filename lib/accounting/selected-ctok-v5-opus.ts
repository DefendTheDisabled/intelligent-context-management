import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import {
    OrdinaryBodyCounterInitializationError,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
} from "./ordinary-body-counter.js"
import { createWasmBodyCounter } from "./wasm-body-counter.js"
import {
    getWebAssemblyHost,
    supportsSynchronousInstantiation,
    type WasmInstance,
    type WasmModule,
    type WebAssemblyHost,
} from "./webassembly-runtime.js"

export const SELECTED_CTOK_V5_OPUS_DESCRIPTOR: Readonly<OrdinaryBodyCounterDescriptor> =
    Object.freeze({
        profileId: "selectedCtokV5Opus",
        algorithmRevision: "utok-wasm-v5-only-v1",
        assetId: "wasm-sha256:72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
    })

export const SELECTED_CTOK_V5_OPUS_ARTIFACT = Object.freeze({
    file: "claude_utok_wasm_v5.wasm",
    bytes: 543_926,
    sha256: "72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
    family: 2,
})

const RUNTIME_MANIFEST_FILE = "selected-ctok-v5-opus.json"
const DEFAULT_ASSET_DIRECTORY = new URL("./assets/", import.meta.url)
const REQUIRED_EXPORTS = Object.freeze([
    Object.freeze({ name: "memory", kind: "memory" }),
    Object.freeze({ name: "alloc", kind: "function" }),
    Object.freeze({ name: "dealloc", kind: "function" }),
    Object.freeze({ name: "count", kind: "function" }),
])
const CONFORMANCE_ONLY_EXPORTS = Object.freeze([
    Object.freeze({ name: "message_count", kind: "function" }),
])
const LICENSES = Object.freeze([
    Object.freeze({
        file: "NOTICES.md",
        bytes: 1_423,
        sha256: "ad811df2dce4aefcbfe85ef1d4a413b03decca73894bf1467900b2a790adf5a8",
    }),
    Object.freeze({
        file: "oh-my-pi-MIT.txt",
        bytes: 1_144,
        sha256: "16c45f9d667442781f03fa198914cc39abcaa48ec5ed8f644643e554ca2fbf63",
    }),
    Object.freeze({
        file: "ctok-MIT.txt",
        bytes: 1_089,
        sha256: "e395769cad39e407a0c3a688ddf9c1a2f38fa064b3712ae91109ce3cad765cc5",
    }),
    Object.freeze({
        file: "xutf-MIT.txt",
        bytes: 1_068,
        sha256: "fdc54b6d1a7154cfad94e6ea0969670e3cb329fc74f1a2821352af6176c3be90",
    }),
    Object.freeze({
        file: "ruzstd-MIT.txt",
        bytes: 1_075,
        sha256: "d715eb0d9cfe1cc0cc22577e387436aa568b31ca272a7c837004dc0cdde925b5",
    }),
    Object.freeze({
        file: "Unicode-License.txt",
        bytes: 1_995,
        sha256: "f7db81051789b729fea528a63ec4c938fdcb93d9d61d97dc8cc2e9df6d47f2a1",
    }),
])

const EXPECTED_MANIFEST = {
    schemaVersion: "cp-ctx-053:ordinary-body-runtime-v1",
    profile: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
    runtime: {
        kind: "wasm",
        artifact: SELECTED_CTOK_V5_OPUS_ARTIFACT.file,
        bytes: SELECTED_CTOK_V5_OPUS_ARTIFACT.bytes,
        sha256: SELECTED_CTOK_V5_OPUS_ARTIFACT.sha256,
        family: SELECTED_CTOK_V5_OPUS_ARTIFACT.family,
        imports: [],
        requiredExports: REQUIRED_EXPORTS,
        conformanceOnlyExports: CONFORMANCE_ONLY_EXPORTS,
    },
    provenance: {
        candidateId: "utok-wasm-v5-only",
        candidateRepositoryCommit: "ec7db2bcb936b17ee6beb37643ce6d8e6ecdb73f",
        candidateManifestSha256: "cebeb60cd358540cbf1faf9baa58e3db517d7fc80662b24689754dcef1e21049",
        sourcePath: "testing/estimator-accounting/cp-ctx-053/candidates/utok-wasm-v5",
        evidenceRef: "Artifacts_Agents/research/2026-09-03_icm-claude-tokenizer-phase-b.md",
    },
    licenses: LICENSES,
}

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

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>
        return `{${Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
            .join(",")}}`
    }
    return JSON.stringify(value)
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
