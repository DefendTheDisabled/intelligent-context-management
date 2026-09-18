import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import {
    createOrdinaryBodyCounter,
    OrdinaryBodyCounterInitializationError,
    type OrdinaryBodyCounter,
} from "./ordinary-body-counter.js"
import {
    canonicalJson,
    expectedVocabularyManifest,
    qualifiedProfileDescriptor,
    qualifiedVocabularyAsset,
    qualifiedVocabularyLoader,
    qualifiedVocabularyProfile,
    type QualifiedPackageAsset,
    type QualifiedVocabularyAsset,
} from "./qualified-inventory.js"

/**
 * CP-ctx-058 L8a — the shared trust order for a VENDORED VOCABULARY counted through an npm loader.
 *
 * One implementation for both Phase-B backends, because the trust ORDER is the thing being
 * guaranteed and two copies of an order are two chances to invert it. What differs between Kimi and
 * the three Hugging-Face profiles is only what the verified bytes are turned INTO, which is the
 * `build` callback's job.
 *
 * THE ORDER, and why each step sits where it does (design Rev 2 §3):
 *
 *   0. the asset's `ruleId` must be the rule this adapter implements;
 *   1. resolve the loader package from `loaderAsset.entry` and DERIVE its root from that resolution;
 *   2. verify the root's declared version against the qualified pin;
 *   3. verify every loader pinned file AND the loader's primary module by digest;
 *   4. check the shipped vocabulary manifest, then the vocabulary primary and every data file;
 *   5. `await import(loaderAsset.entry)` — the FIRST execution of any package code;
 *   6. `build(...)` — the adapter validates the pinned pipeline, clones, constructs;
 *   7. wrap in the incumbent facade.
 *
 * Steps 1–4 before 5 correct a trust-order inversion in the o200k precedent, where package code
 * executes at module import and the digests are checked later inside `buildCounter`. Here nothing
 * from the dependency runs until its bytes have been established.
 *
 * ⚠ WHY THE ROOT IS DERIVED FROM `import.meta.resolve` AND NOT FROM `<packageName>/package.json`.
 * The o200k precedent resolves `gpt-tokenizer/package.json` to find its root. That is not portable
 * here and the failure is not cosmetic — MEASURED on this tree:
 *
 *   - `createRequire(...).resolve("@huggingface/tokenizers/package.json")` and the same for
 *     `tiktoken` both throw `ERR_PACKAGE_PATH_NOT_EXPORTED`: each package restricts its `exports`
 *     map, so the manifest is simply not addressable. The precedent's technique cannot run.
 *   - Worse, `createRequire(...).resolve("@huggingface/tokenizers")` returns
 *     `dist/tokenizers.cjs` while `await import("@huggingface/tokenizers")` loads
 *     `dist/tokenizers.mjs`. The `.cjs` file is a DIFFERENT 100,034-byte artifact that the inventory
 *     does not pin. A root derived through `createRequire` would therefore have verified one file
 *     while the count came from another — precisely the "verify one package, execute another" defect
 *     `qualifiedVocabularyLoader` exists to close, reintroduced one level down. (The same divergence
 *     is present for `gpt-tokenizer/encoding/o200k_base`: `cjs/` under require, `esm/` under import.)
 *
 * `import.meta.resolve` answers under the SAME export conditions `await import` will use, so the
 * root is derived from the resolution that actually governs execution. And the derivation is itself
 * a check: the resolved file must BE one of the files this inventory pins, or the suffix cannot be
 * stripped and the loader is refused. A loader whose entry resolves somewhere unpinned fails rather
 * than silently narrowing the root of trust.
 */

export interface VocabularyAssetLoadOptions {
    /**
     * Where the vendored vocabulary bytes live. Defaults to the packaged `assets/` directory.
     *
     * The same seam `WasmAssetLoadOptions.assetDirectory` provides, and for the same reason: the
     * gates below are only meaningful if a test can drive them against a tree it may legitimately
     * corrupt.
     */
    readonly assetDirectory?: URL
    /**
     * The installed loader package's root directory. Defaults to the derivation described above.
     *
     * ⚠ RESIDUAL, STATED RATHER THAN HIDDEN. Overriding this changes which tree is VERIFIED; it
     * cannot change which module `await import` EXECUTES, because that specifier is the inventory's
     * and the host's module cache is process-global. So an override is a way to drive the
     * verification gates, never a way to substitute a different backend implementation — and a test
     * that means to do the latter must drive `build` directly with its own loader module.
     */
    readonly dependencyRoot?: string
}

/** Every byte this profile's rule may read, already established as the qualified bytes. */
export interface VerifiedVocabulary {
    readonly asset: QualifiedVocabularyAsset
    readonly loaderAsset: QualifiedPackageAsset
    /** The imported loader module. `unknown` deliberately: narrowing it is the adapter's business. */
    readonly loaderModule: unknown
    /** The governing vocabulary's verified bytes. */
    readonly primary: Uint8Array
    /** A declared data file's verified bytes. Throws for a file this asset does not declare. */
    dataFile(file: string): Uint8Array
}

/**
 * A profile's counting rule: the `ruleId` it implements, and how it turns verified bytes into a
 * synchronous count primitive.
 *
 * `ruleId` is carried here rather than checked in each adapter so the binding is enforced once, on
 * the path every Phase-B profile takes. It is what makes the adapter-resident half of a rule —
 * Kimi's pattern and special map, which the inventory deliberately does not ship as data files —
 * accountable to the identity closure: change the shared preprocessing and the asset's `ruleId`
 * must move, which re-mints `assetId` and therefore the dependency key.
 */
export interface VocabularyCountingRule {
    readonly ruleId: string
    build(input: VerifiedVocabulary): (text: string) => number
}

const DEFAULT_ASSET_DIRECTORY = new URL("./assets/", import.meta.url)

/**
 * Built primitives, keyed by asset AND by both trees that determine them.
 *
 * A different asset directory or a different dependency root is a different set of bytes, so it
 * must not be served a primitive built from another — the same reasoning as
 * `wasm-asset-engine.ts`'s `(assetId, assetDirectory)` key, extended by the second tree a
 * vocabulary depends on. Failures are NOT cached here: the registry caches a failed dependency so
 * it is not retried per count, and a second cache of the same fact would be a second thing to keep
 * true.
 */
const primitives = new Map<string, (text: string) => number>()
/** In-flight construction, so two concurrent preparations coalesce onto one build. */
const pending = new Map<string, Promise<(text: string) => number>>()

let builds = 0
let loaderImports = 0

/**
 * The OBSERVABLE behind "one dependency, one engine". Two preparations of one vocabulary must leave
 * `builds` at 1; a mutation that constructs per call advances it by two, which is what makes the
 * claim testable rather than asserted.
 */
export function vocabularyAssetEngineTelemetry(): {
    readonly builds: number
    readonly loaderImports: number
    readonly cached: number
} {
    return Object.freeze({ builds, loaderImports, cached: primitives.size })
}

function initializationError(
    code: ConstructorParameters<typeof OrdinaryBodyCounterInitializationError>[0],
    profileId: string,
    message: string,
    cause?: unknown,
): OrdinaryBodyCounterInitializationError {
    return new OrdinaryBodyCounterInitializationError(code, profileId, message, cause)
}

function digest(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex")
}

/** Forward-slash form, so one declared inventory path compares equal on either host. */
function normalizeSeparators(path: string): string {
    return sep === "/" ? path : path.split(sep).join("/")
}

/**
 * Resolve the loader's entry under the ESM conditions and strip the pinned suffix it resolved to.
 *
 * Returns the package root. Refuses when the entry resolves to a file this inventory does not pin,
 * because the root would then be a guess about a tree whose contents are unaccounted for.
 */
function deriveLoaderRoot(
    loaderAsset: QualifiedPackageAsset,
    profileId: string,
): string {
    // ⚠ THIS MUST STAY A BOUND MEMBER CALL (F-BUN-1).
    //
    // It was detached — `const resolve = import.meta.resolve` and then `resolve(entry)`. Node
    // accepts that; BUN REFUSES IT, verbatim: "import.meta.resolve must be bound to an import.meta
    // object". So every Phase-B profile raised `loader-identity` and the registry degraded to
    // legacy arithmetic on ICM's OWN PRODUCTION RUNTIME — OpenCode runs `bun run ./src/index.ts`,
    // which makes Bun the host this code executes on, not a secondary target.
    //
    // Measured on Bun 1.3.14 Windows and ELF-confirmed Linux independently, and DISCRIMINATED
    // rather than assumed: an ATTACHED resolution of the same specifier, in the same file, on the
    // same tree, succeeds on both runtimes — so "Bun cannot resolve these specifiers" is false and
    // attached-vs-detached is the whole difference.
    //
    // `meta` is the import.meta OBJECT (a type assertion is erased, so the reference is unchanged),
    // which is why `meta.resolve(…)` keeps `this` and a lifted function does not. Reading the
    // property to feature-detect is safe on both hosts; only CALLING a lifted copy is refused.
    const meta = import.meta as unknown as { resolve?: (specifier: string) => string }
    if (typeof meta.resolve !== "function") {
        throw initializationError(
            "loader-identity",
            profileId,
            `This host provides no import.meta.resolve, so ${loaderAsset.packageName}'s root cannot be derived from the specifier that will execute it`,
        )
    }
    let resolvedHref: string
    try {
        resolvedHref = meta.resolve(loaderAsset.entry)
    } catch (cause) {
        // THE HOST'S OWN WORDS, because the two causes call for OPPOSITE actions. A specifier that
        // genuinely does not resolve is fixed by reinstalling; a host that refuses the call is not,
        // and reinstalling wastes an operator's time while the real fault stays invisible. The
        // former message asserted "reinstall" unconditionally, so F-BUN-1 presented as a broken
        // install for as long as it stood.
        throw initializationError(
            "loader-identity",
            profileId,
            `Cannot resolve ${loaderAsset.entry} from this module: ${cause instanceof Error ? cause.message : String(cause)} — reinstall ICM's dependencies if the specifier is genuinely absent; a host that refuses the resolution is a different fault and reinstalling cannot fix it`,
            cause,
        )
    }
    let resolvedPath: string
    try {
        resolvedPath = normalizeSeparators(fileURLToPath(resolvedHref))
    } catch (cause) {
        throw initializationError(
            "loader-identity",
            profileId,
            `${loaderAsset.entry} resolved to ${resolvedHref}, which is not a local file`,
            cause,
        )
    }
    // The primary AND the pinned files are all legitimate resolution targets: a package may export
    // an entry module that is pinned as a small file while its identity-bearing primary is a large
    // artifact that entry loads (measured for `tiktoken/lite`, whose entry is `lite/tiktoken.cjs`
    // and whose primary is the 1,073,364-byte `lite/tiktoken_bg.wasm`).
    for (const candidate of [loaderAsset.file, ...loaderAsset.pinnedFiles.map((pin) => pin.file)]) {
        const suffix = `/${candidate}`
        if (resolvedPath.endsWith(suffix)) {
            return resolvedPath.slice(0, resolvedPath.length - suffix.length)
        }
    }
    throw initializationError(
        "loader-identity",
        profileId,
        `${loaderAsset.entry} resolved to ${resolvedPath}, which is not a file the qualified inventory pins for ${loaderAsset.packageName}`,
    )
}

async function verifyLoaderIdentity(
    loaderAsset: QualifiedPackageAsset,
    profileId: string,
    dependencyRoot: string,
): Promise<void> {
    const manifestPath = join(dependencyRoot, "package.json")
    let manifest: { version?: unknown }
    try {
        manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: unknown }
    } catch (cause) {
        throw initializationError(
            "loader-identity",
            profileId,
            `Cannot read ${manifestPath}; reinstall ICM's dependencies`,
            cause,
        )
    }
    // Version first: it is the cheaper check and the more informative diagnosis, so plain version
    // drift reports as itself rather than as an opaque digest mismatch.
    if (manifest.version !== loaderAsset.packageVersion) {
        throw initializationError(
            "loader-identity",
            profileId,
            `Qualified ${loaderAsset.packageName} version ${loaderAsset.packageVersion} does not match the installed ${String(manifest.version)}; a different version is a different counting rule`,
        )
    }
    for (const pin of [
        ...loaderAsset.pinnedFiles,
        { file: loaderAsset.file, bytes: loaderAsset.bytes, sha256: loaderAsset.sha256 },
    ]) {
        const path = join(dependencyRoot, pin.file)
        let bytes: Uint8Array
        try {
            bytes = await readFile(path)
        } catch (cause) {
            throw initializationError(
                "loader-identity",
                profileId,
                `Cannot read ${loaderAsset.packageName} file ${pin.file} at ${path}`,
                cause,
            )
        }
        const actual = digest(bytes)
        if (bytes.byteLength !== pin.bytes || actual !== pin.sha256) {
            throw initializationError(
                "loader-identity",
                profileId,
                `${loaderAsset.packageName} file ${pin.file} does not match its qualified digest: expected ${pin.bytes} bytes/${pin.sha256}, got ${bytes.byteLength} bytes/${actual}`,
            )
        }
    }
}

async function readVerifiedAssetFile(
    asset: QualifiedVocabularyAsset,
    profileId: string,
    assetDirectory: URL,
    pin: { readonly file: string; readonly bytes: number; readonly sha256: string },
): Promise<Uint8Array> {
    let bytes: Uint8Array
    try {
        bytes = await readFile(new URL(pin.file, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "asset-read",
            profileId,
            `Cannot read vendored vocabulary file ${pin.file} for ${asset.assetId}`,
            cause,
        )
    }
    const actual = digest(bytes)
    if (bytes.byteLength !== pin.bytes || actual !== pin.sha256) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Vendored vocabulary file ${pin.file} does not match its qualified digest: expected ${pin.bytes} bytes/${pin.sha256}, got ${bytes.byteLength} bytes/${actual}`,
        )
    }
    return bytes
}

async function verifyShippedManifest(
    asset: QualifiedVocabularyAsset,
    profileId: string,
    assetDirectory: URL,
): Promise<void> {
    let bytes: Uint8Array
    try {
        bytes = await readFile(new URL(asset.manifestFile, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            profileId,
            `Cannot read vendored vocabulary manifest ${asset.manifestFile}`,
            cause,
        )
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    } catch (cause) {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Vendored vocabulary manifest ${asset.manifestFile} is not valid UTF-8 JSON`,
            cause,
        )
    }
    // DATA CHECKED AGAINST THE INVENTORY, never authority. The inventory mints `assetId` from a
    // closure digest it recomputes itself, so a shipped manifest can never nominate the identity
    // that verifies it.
    if (canonicalJson(parsed) !== canonicalJson(expectedVocabularyManifest(asset.assetId))) {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Vendored vocabulary manifest ${asset.manifestFile} does not match the qualified closure for ${asset.assetId}`,
        )
    }
}

function cacheKey(assetId: string, assetDirectory: URL, dependencyRoot: string): string {
    return `${assetId}\n${assetDirectory.href}\n${dependencyRoot}`
}

async function buildPrimitive(
    asset: QualifiedVocabularyAsset,
    loaderAsset: QualifiedPackageAsset,
    profileId: string,
    assetDirectory: URL,
    dependencyRoot: string,
    rule: VocabularyCountingRule,
): Promise<(text: string) => number> {
    await verifyLoaderIdentity(loaderAsset, profileId, dependencyRoot)
    await verifyShippedManifest(asset, profileId, assetDirectory)
    const primary = await readVerifiedAssetFile(asset, profileId, assetDirectory, {
        file: asset.file,
        bytes: asset.bytes,
        sha256: asset.sha256,
    })
    const dataFiles = new Map<string, Uint8Array>()
    for (const pin of asset.dataFiles) {
        dataFiles.set(pin.file, await readVerifiedAssetFile(asset, profileId, assetDirectory, pin))
    }

    // STEP 5 — the first execution of any dependency code, and the specifier is the inventory's.
    // An adapter naming its backend in a source literal beside a verified reference is how an
    // inventory comes to verify one package while another produces the count.
    let loaderModule: unknown
    try {
        loaderModule = await import(loaderAsset.entry)
        loaderImports += 1
    } catch (cause) {
        throw initializationError(
            "loader-identity",
            profileId,
            `Importing ${loaderAsset.entry} failed after its bytes verified; the installed ${loaderAsset.packageName} cannot execute on this host`,
            cause,
        )
    }

    const primitive = rule.build(
        Object.freeze({
            asset,
            loaderAsset,
            loaderModule,
            primary,
            dataFile(file: string): Uint8Array {
                const bytes = dataFiles.get(file)
                if (bytes === undefined) {
                    throw initializationError(
                        "tokenizer-schema",
                        profileId,
                        `${asset.assetId} declares no data file ${JSON.stringify(file)}; this rule reads a file the inventory does not ship`,
                    )
                }
                return bytes
            },
        }),
    )
    if (typeof primitive !== "function") {
        throw initializationError(
            "tokenizer-schema",
            profileId,
            `The counting rule for ${profileId} produced no count primitive`,
        )
    }
    builds += 1
    return primitive
}

/**
 * Prepare one vendored-vocabulary profile.
 *
 * ⚠ THERE IS DELIBERATELY NO SYNCHRONOUS PATH (design Rev 2 §3), and the cost is stated rather than
 * hidden. `await import` is the only honest way to load a package under the export conditions that
 * govern it, and the CJS alternative for `@huggingface/tokenizers` is a DIFFERENT file
 * (`dist/tokenizers.cjs`, 100,034 B) needing its own pins and loading a second instance. So a
 * synchronous consumer reaching an unprepared Phase-B dependency receives `engine-not-prepared` and
 * a truthful declared fallback to legacy arithmetic — structurally supported, because `loadSync` is
 * optional (`ordinary-body-counter.ts`) and `prepareDependencySync` returns false unless EVERY
 * profile on a dependency has one. The price is that Phase-B profiles must be prepared at an
 * ingress, which A1's four-ingress preparation already does.
 */
export async function loadVocabularyCounter(
    profileId: string,
    options: VocabularyAssetLoadOptions,
    rule: VocabularyCountingRule,
): Promise<OrdinaryBodyCounter> {
    const profile = qualifiedVocabularyProfile(profileId)
    const asset = qualifiedVocabularyAsset(profile.assetId)
    // STEP 0 — the rule binding. An adapter implementing `hf-json-literal-r1` must not be handed a
    // vocabulary the inventory says is counted some other way: the adapter-resident half of a rule
    // is only accountable to the identity closure through this field.
    if (asset.ruleId !== rule.ruleId) {
        throw initializationError(
            "tokenizer-schema",
            profileId,
            `Qualified vocabulary ${asset.assetId} is counted by rule ${JSON.stringify(asset.ruleId)}, which this adapter does not implement (it implements ${JSON.stringify(rule.ruleId)})`,
        )
    }
    const loaderAsset = qualifiedVocabularyLoader(profile.assetId)
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    if (assetDirectory.protocol !== "file:") {
        throw initializationError(
            "asset-read",
            profileId,
            `Vendored vocabulary asset directory must be a file URL, got ${assetDirectory.protocol}`,
        )
    }
    const dependencyRoot = options.dependencyRoot ?? deriveLoaderRoot(loaderAsset, profileId)

    const key = cacheKey(asset.assetId, assetDirectory, dependencyRoot)
    const ready = primitives.get(key)
    let primitive: (text: string) => number
    if (ready) {
        primitive = ready
    } else {
        const inflight = pending.get(key)
        if (inflight) {
            primitive = await inflight
        } else {
            const run = buildPrimitive(
                asset,
                loaderAsset,
                profileId,
                assetDirectory,
                dependencyRoot,
                rule,
            )
                .then((built) => {
                    primitives.set(key, built)
                    return built
                })
                .finally(() => {
                    pending.delete(key)
                })
            pending.set(key, run)
            primitive = await run
        }
    }
    return createOrdinaryBodyCounter(qualifiedProfileDescriptor(profileId), primitive)
}

/**
 * ECMAScript `String.prototype.toWellFormed` semantics: every lone surrogate becomes U+FFFD.
 *
 * Written out rather than called, because the count must not vary with host library support — and
 * because it is the FIRST transform in both Phase-B rules, so the oracle's policy ("a JavaScript
 * string is converted with ECMAScript ToWellFormed semantics before UTF-8 backend conversion")
 * has to be reproduced identically on either backend. Shared here for exactly that reason.
 */
export function toWellFormed(text: string): string {
    let output = ""
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index)
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = index + 1 < text.length ? text.charCodeAt(index + 1) : -1
            if (next >= 0xdc00 && next <= 0xdfff) {
                output += text[index] + text[index + 1]
                index += 1
            } else {
                output += "\ufffd"
            }
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            output += "\ufffd"
        } else {
            output += text[index]
        }
    }
    return output
}

/** Raise a schema refusal from an adapter's own pipeline validation. */
export function tokenizerSchemaError(
    profileId: string,
    message: string,
    cause?: unknown,
): OrdinaryBodyCounterInitializationError {
    return initializationError("tokenizer-schema", profileId, message, cause)
}
