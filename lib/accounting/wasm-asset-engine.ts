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
    qualifiedProfileDescriptor,
    qualifiedWasmAsset,
    qualifiedWasmProfile,
    type QualifiedWasmAsset,
} from "./qualified-inventory.js"
import { createWasmBodyCounter } from "./wasm-body-counter.js"
import {
    getWebAssemblyHost,
    supportsSynchronousInstantiation,
    type WasmExports,
    type WasmInstance,
    type WasmModule,
    type WebAssemblyHost,
} from "./webassembly-runtime.js"

/**
 * CP-ctx-058 A2 — ONE compiled engine per artifact, shared by every facade that counts through it.
 *
 * WHY THIS MODULE EXISTS. The registry guarantees one *preparation* per dependency (keyed on
 * `assetId`), and it calls every sibling profile's `load`/`loadSync` inside that one preparation.
 * That is not the same claim as one *engine*: without a shared instance here, two facades over one
 * artifact would compile and instantiate it twice, and "one loaded instance, two selectable
 * counting rules" would be false of the engine while true of the preparation. Sharing is the
 * LOADER's job, and this module is where it is done — and proved, via `wasmAssetEngineTelemetry`.
 *
 * It also single-homes the manifest / integrity / ABI gates for every artifact. The async path and
 * the synchronous bounded fallback differ only in SCHEDULING; they must never differ in what they
 * verify, and two copies of a digest check are two things that can drift.
 */

export type WasmInstantiator = (module: WasmModule) => WasmInstance | Promise<WasmInstance>

export interface WasmAssetLoadOptions {
    readonly assetDirectory?: URL
    readonly instantiate?: WasmInstantiator
}

const DEFAULT_ASSET_DIRECTORY = new URL("./assets/", import.meta.url)

interface WasmAssetEngine {
    readonly exports: WasmExports
}

/**
 * Construction counters. These are the OBSERVABLE behind A2's sharing claim: two facades over one
 * artifact must advance them by exactly one module and one instance. A mutation that instantiates
 * per facade advances them by two, which is what makes the claim testable rather than asserted.
 */
let moduleConstructions = 0
let instanceConstructions = 0

/** Resolved engines, keyed by asset AND asset directory (a different directory is a different file). */
const engines = new Map<string, WasmAssetEngine>()
/** In-flight async construction, so two concurrent facade loads coalesce onto one compile. */
const pending = new Map<string, Promise<WasmAssetEngine>>()

/**
 * F-F — A DECLINE, NOT A FAILURE. Raised when a synchronous load finds an async construction for
 * this exact `(assetId, assetDirectory)` already in flight.
 *
 * Why it needs its own type. A registry declines its OWN in-flight attempt via `inflight`
 * (F-B), but `engines`/`pending` are MODULE state shared by every registry in the process, and
 * the host does not guarantee one registry per process — it initializes through directory-keyed
 * instance state. So registry B's synchronous path can reach an artifact registry A is already
 * building, pass all of B's local guards, compile a second module and overwrite the cache entry:
 * two modules, two instances, and the later completion silently replacing the earlier engine.
 *
 * The precedence is F-B's, lifted to the shared boundary: the in-flight attempt owns the outcome
 * and the synchronous caller declines. What matters is that declining is NOT an engine failure —
 * recording it would cache a terminal outcome for a dependency that is merely busy, permanently
 * disabling a profile because of a transient schedule. The caller returns the truthful
 * `engine-not-prepared` state for that one call and the in-flight attempt settles it for the rest.
 */
export class WasmAssetEnginePendingElsewhereError extends Error {
    readonly enginePendingElsewhere = true as const
    constructor(assetId: string, assetDirectory: URL) {
        super(
            `WASM asset engine construction is already in flight for ${assetId} at ${assetDirectory.href}; the synchronous caller declines rather than building a second engine`,
        )
        this.name = "WasmAssetEnginePendingElsewhereError"
    }
}

/** True for the F-F decline above. Callers must treat it as "not prepared", never as a failure. */
export function isEnginePendingElsewhere(error: unknown): boolean {
    return (
        error instanceof Error &&
        (error as { enginePendingElsewhere?: unknown }).enginePendingElsewhere === true
    )
}

export function wasmAssetEngineTelemetry(): {
    readonly modules: number
    readonly instances: number
    readonly cached: number
} {
    return Object.freeze({
        modules: moduleConstructions,
        instances: instanceConstructions,
        cached: engines.size,
    })
}

function initializationError(
    code: ConstructorParameters<typeof OrdinaryBodyCounterInitializationError>[0],
    profileId: string,
    message: string,
    cause?: unknown,
): OrdinaryBodyCounterInitializationError {
    return new OrdinaryBodyCounterInitializationError(code, profileId, message, cause)
}

function parseAndValidateManifest(
    asset: QualifiedWasmAsset,
    profileId: string,
    bytes: Uint8Array,
): void {
    let parsed: unknown
    try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    } catch (cause) {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Selected ordinary body counter manifest ${asset.manifestFile} is not valid UTF-8 JSON`,
            cause,
        )
    }
    if (canonicalJson(parsed) !== canonicalJson(expectedRuntimeManifest(asset.assetId))) {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Selected ordinary body counter manifest ${asset.manifestFile} does not match the qualified CP-ctx-053 runtime identity`,
        )
    }
}

function validateCompiledModule(
    asset: QualifiedWasmAsset,
    profileId: string,
    module: WasmModule,
    wasm: WebAssemblyHost,
): void {
    const imports = wasm.Module.imports(module)
    if (imports.length !== 0) {
        throw initializationError(
            "wasm-abi",
            profileId,
            `Selected ordinary body counter WASM unexpectedly imports ${imports
                .map((entry) => `${entry.module}.${entry.name}`)
                .join(", ")}`,
        )
    }
    const available = new Map(wasm.Module.exports(module).map((entry) => [entry.name, entry.kind]))
    for (const required of asset.requiredExports) {
        if (available.get(required.name) !== required.kind) {
            throw initializationError(
                "wasm-abi",
                profileId,
                `Selected ordinary body counter WASM export ${JSON.stringify(required.name)} must be ${required.kind}`,
            )
        }
    }
}

function assertAssetDirectory(profileId: string, assetDirectory: URL): void {
    if (assetDirectory.protocol !== "file:") {
        throw initializationError(
            "manifest-read",
            profileId,
            `Selected ordinary body counter asset directory must be a file URL, got ${assetDirectory.protocol}`,
        )
    }
}

/**
 * The integrity gate, shared by the async and synchronous paths and by every artifact.
 *
 * Deliberately ONE implementation: the sync bounded fallback is a different scheduling strategy,
 * never a different trust boundary.
 */
function verifyAssetIntegrity(
    asset: QualifiedWasmAsset,
    profileId: string,
    wasmBytes: Uint8Array,
): void {
    const actualHash = createHash("sha256").update(wasmBytes).digest("hex")
    if (wasmBytes.byteLength !== asset.bytes || actualHash !== asset.sha256) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Selected ordinary body counter asset integrity mismatch: expected ${asset.bytes} bytes/${asset.sha256}, got ${wasmBytes.byteLength} bytes/${actualHash}`,
        )
    }
}

/** Host resolution + compile + ABI validation, shared by both paths. */
function compileVerifiedModule(
    asset: QualifiedWasmAsset,
    profileId: string,
    wasmBytes: Uint8Array,
): { wasm: WebAssemblyHost; module: WasmModule } {
    const wasm = getWebAssemblyHost()
    if (wasm === null) {
        throw initializationError(
            "wasm-compile",
            profileId,
            "Selected ordinary body counter requires a JavaScript host with WebAssembly support",
        )
    }
    let module: WasmModule
    try {
        module = new wasm.Module(wasmBytes)
        moduleConstructions += 1
    } catch (cause) {
        throw initializationError(
            "wasm-compile",
            profileId,
            "Selected ordinary body counter asset did not compile as WebAssembly",
            cause,
        )
    }
    validateCompiledModule(asset, profileId, module, wasm)
    return { wasm, module }
}

/**
 * Whether this load may share the process-wide engine.
 *
 * A caller supplying its own `instantiate` is asking for ITS OWN instance — typically a test
 * seeding a failure or a wrong ABI. Caching such an instance under the default asset directory
 * would hand a test's object to production code later in the same process, so an injected
 * instantiator opts out of the cache in both directions: it neither reads nor writes it.
 */
function shareable(options: WasmAssetLoadOptions): boolean {
    return options.instantiate === undefined
}

function cacheKey(assetId: string, assetDirectory: URL): string {
    return `${assetId}\n${assetDirectory.href}`
}

async function buildEngineAsync(
    asset: QualifiedWasmAsset,
    profileId: string,
    assetDirectory: URL,
    options: WasmAssetLoadOptions,
): Promise<WasmAssetEngine> {
    let manifestBytes: Uint8Array
    try {
        manifestBytes = await readFile(new URL(asset.manifestFile, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            profileId,
            `Cannot read selected ordinary body counter manifest ${asset.manifestFile}`,
            cause,
        )
    }
    parseAndValidateManifest(asset, profileId, manifestBytes)

    let wasmBytes: Uint8Array
    try {
        wasmBytes = await readFile(new URL(asset.file, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "asset-read",
            profileId,
            `Cannot read selected ordinary body counter asset ${asset.file}`,
            cause,
        )
    }
    verifyAssetIntegrity(asset, profileId, wasmBytes)
    const { wasm, module } = compileVerifiedModule(asset, profileId, wasmBytes)

    let instance: WasmInstance
    try {
        instance = await (
            options.instantiate ?? ((input: WasmModule) => wasm.instantiate(input, {}))
        )(module)
        instanceConstructions += 1
    } catch (cause) {
        throw initializationError(
            "wasm-instantiate",
            profileId,
            "Selected ordinary body counter WebAssembly failed to instantiate",
            cause,
        )
    }
    return Object.freeze({ exports: instance.exports })
}

function buildEngineSync(
    asset: QualifiedWasmAsset,
    profileId: string,
    assetDirectory: URL,
): WasmAssetEngine {
    let manifestBytes: Uint8Array
    try {
        manifestBytes = readFileSync(new URL(asset.manifestFile, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            profileId,
            `Cannot read selected ordinary body counter manifest ${asset.manifestFile}`,
            cause,
        )
    }
    parseAndValidateManifest(asset, profileId, manifestBytes)

    let wasmBytes: Uint8Array
    try {
        wasmBytes = readFileSync(new URL(asset.file, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "asset-read",
            profileId,
            `Cannot read selected ordinary body counter asset ${asset.file}`,
            cause,
        )
    }
    verifyAssetIntegrity(asset, profileId, wasmBytes)
    const { wasm, module } = compileVerifiedModule(asset, profileId, wasmBytes)

    if (!supportsSynchronousInstantiation(wasm)) {
        throw initializationError(
            "wasm-instantiate",
            profileId,
            "Selected ordinary body counter synchronous fallback requires WebAssembly.Instance",
        )
    }
    let instance: WasmInstance
    try {
        instance = new wasm.Instance(module, {})
        instanceConstructions += 1
    } catch (cause) {
        throw initializationError(
            "wasm-instantiate",
            profileId,
            "Selected ordinary body counter WebAssembly failed to instantiate synchronously",
            cause,
        )
    }
    return Object.freeze({ exports: instance.exports })
}

function descriptorFor(profileId: string): OrdinaryBodyCounterDescriptor {
    // Delegated rather than rebuilt: profile identity is the inventory's to derive, and a package
    // profile needs the identical triple. Two derivations would be two agreeing sources for the one
    // thing the descriptor must be unambiguous about.
    return qualifiedProfileDescriptor(profileId)
}

/** The immutable descriptor triple a profile is registered and admitted under. */
export function qualifiedDescriptor(profileId: string): OrdinaryBodyCounterDescriptor {
    return descriptorFor(profileId)
}

/**
 * Load one profile's facade, sharing the artifact's compiled engine with every sibling facade.
 * The family is a CALL parameter of the WASM `count` export, so one instance serves every rule.
 */
export async function loadQualifiedCounter(
    profileId: string,
    options: WasmAssetLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    const profile = qualifiedWasmProfile(profileId)
    const asset = qualifiedWasmAsset(profile.assetId)
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    assertAssetDirectory(profileId, assetDirectory)

    let engine: WasmAssetEngine
    if (!shareable(options)) {
        engine = await buildEngineAsync(asset, profileId, assetDirectory, options)
    } else {
        const key = cacheKey(asset.assetId, assetDirectory)
        const ready = engines.get(key)
        if (ready) {
            engine = ready
        } else {
            const inflight = pending.get(key)
            if (inflight) {
                engine = await inflight
            } else {
                const run = buildEngineAsync(asset, profileId, assetDirectory, options)
                    .then((built) => {
                        engines.set(key, built)
                        return built
                    })
                    .finally(() => {
                        pending.delete(key)
                    })
                pending.set(key, run)
                engine = await run
            }
        }
    }
    return createWasmBodyCounter(engine.exports, descriptorFor(profileId), profile.family)
}

/**
 * CP EP-5's MEASURED SYNCHRONOUS BOUNDED FALLBACK — not the default path.
 *
 * Runs the SAME manifest, integrity and ABI gates as the async loader, and shares the same engine
 * cache, so a synchronous first use does not compile a second copy of an artifact the async path
 * already built. Bounded: one `readFileSync` of a pinned-size artifact, one digest, one compile,
 * one instantiation. No network, no build, no subprocess, no asynchronous yield.
 *
 * Throws rather than returning null: the caller records the failure per dependency and serves a
 * truthful declared fallback. A silent null would be indistinguishable from "not qualified".
 */
export function loadQualifiedCounterSync(
    profileId: string,
    options: WasmAssetLoadOptions = {},
): OrdinaryBodyCounter {
    const profile = qualifiedWasmProfile(profileId)
    const asset = qualifiedWasmAsset(profile.assetId)
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    assertAssetDirectory(profileId, assetDirectory)

    let engine: WasmAssetEngine
    if (!shareable(options)) {
        engine = buildEngineSync(asset, profileId, assetDirectory)
    } else {
        const key = cacheKey(asset.assetId, assetDirectory)
        const ready = engines.get(key)
        if (ready) {
            engine = ready
        } else if (pending.has(key)) {
            // F-F — see `WasmAssetEnginePendingElsewhereError`. Building here would produce a
            // second module and instance for one artifact and let the pending completion
            // overwrite this entry. Declining costs this one call its modern count; it does not
            // cost the dependency its admission.
            throw new WasmAssetEnginePendingElsewhereError(asset.assetId, assetDirectory)
        } else {
            engine = buildEngineSync(asset, profileId, assetDirectory)
            engines.set(key, engine)
        }
    }
    return createWasmBodyCounter(engine.exports, descriptorFor(profileId), profile.family)
}
