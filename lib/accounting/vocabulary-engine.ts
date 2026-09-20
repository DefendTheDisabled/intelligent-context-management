import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { zstdDecompressSync } from "node:zlib"
import {
    createOrdinaryBodyCounter,
    OrdinaryBodyCounterInitializationError,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
} from "./ordinary-body-counter.js"
import {
    canonicalJson,
    expectedVocabularyManifest,
    qualifiedProfileDescriptor,
    qualifiedVocabularyAsset,
    qualifiedVocabularyLoader,
    qualifiedVocabularyProfile,
    type QualifiedVocabularyAsset,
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
 * CP-ctx-058 Phase B — the loader for vocabularies counted by the compact WASM core.
 *
 * WHY THIS IS A SECOND LOADER RATHER THAN A BRANCH IN `wasm-asset-engine.ts`. That module shares
 * ONE INSTANCE per artifact, because a Claude facade selects its rule through a `count(…, family)`
 * CALL PARAMETER — so Opus and Sonnet genuinely are one engine with two call sites. The compact
 * core is the opposite shape: its rule and its whole vocabulary are BOUND INTO MODULE STATE by
 * `init_adopt`, so one instance can serve exactly one vocabulary. Routing this through the existing
 * cache would hand Gemma's instance to the next model that asked for the same artifact and count
 * one model's body against another's table — a wrong number with no failure. The engine itself
 * refuses a second bind so that mistake cannot be made silently, and this module is where the
 * correct sharing lives.
 *
 * THE SPLIT THAT MAKES IT CHEAP: the compiled `Module` — the expensive half — is shared across every
 * vocabulary on one engine artifact; only the `Instance` is per vocabulary, and an instance's cost
 * is its own table. So four models cost one compile and four tables (~23 MiB projected), not four
 * compiles.
 *
 * TRUST ORDER, carried unchanged from the withdrawn Phase-B loader and from the correction it
 * embodied over the o200k precedent — every digest is verified BEFORE the bytes it covers are
 * executed or interpreted:
 *
 *   rule binding → loader (engine) digest → engine ABI → shipped manifest → vocabulary digest → bind
 *
 * The rule binding comes first because it is the cheapest disagreement to detect and the most
 * consequential to miss: an engine that implements a different rule from the one the inventory says
 * this vocabulary is counted by would otherwise produce confident, wrong numbers.
 */

/**
 * Inventory `ruleId` → the rule number whose bit the engine sets in `rule_mask()`.
 *
 * This map IS the rule binding. The inventory names a rule as a string inside the identity closure;
 * the artifact reports a set of numbers. Neither alone proves they agree, and an adapter that simply
 * trusted the pairing would be the "verification and execution are two independent claims" defect
 * the inventory exists to remove. Every entry here must be matched by a bit in `RULE_MASK` in
 * `tools/bpec-wasm/src/lib.rs`; B-L3/B-L4 extend both together.
 */
const RULE_NUMBERS: ReadonlyMap<string, number> = new Map([
    ["hf-bpe-spm-r1", 1],
    ["hf-bpe-bytelevel-r1", 2],
    ["tiktoken-r1", 3],
])

const DEFAULT_ASSET_DIRECTORY = new URL("./assets/", import.meta.url)

/**
 * How far above its own steady state one instance may sit before the next count re-binds it.
 *
 * WHY A RECYCLE EXISTS AT ALL. WebAssembly linear memory only ever grows, so a counting workspace is
 * returned to the module's allocator but never to the process: measured, a second large body costs
 * nothing and a later small one never brings the figure down (`neverReturnsOnItsOwn`). Dropping the
 * instance is therefore the only mechanism that can return an engine to its table-sized footprint,
 * and the compiled module is cached, so re-binding costs a table read, a digest check, a decompress
 * and an instantiate — measured at 18.0 ms (Gemma, 4.1 MB container) and 6.1 ms (DeepSeek, 985 KB).
 *
 * WHY 4 MiB, from measurement rather than taste. Growth is ~1.0–1.3x the body for the ByteLevel rule
 * and ~43x for the SPM rule (whose pre-tokenizer is a no-op, so the whole body is one BPE word).
 * Against a production census of what this counter is actually handed — `countBatch` joins its inputs
 * into ONE body, with a per-message-join median of 3.6 KB and a whole-conversation-join median of
 * 349 KB — 4 MiB puts the trigger at a ~3.6 MiB body for rule 2, which nothing measured reaches, and
 * at a ~96 KiB body for rule 1. The trade at that trigger is 18 ms of re-bind against the >=30 ms the
 * count itself costs, improving with size (at the 349 KB median, 18 ms against ~120 ms).
 *
 * Lower would recycle ordinary work for little recovered; higher would let each resident instance
 * hold more than a re-bind costs to release. This is a two-way door: it changes only when memory is
 * reclaimed, never what is counted.
 */
const RECYCLE_MARGIN_BYTES = 4 * 1024 * 1024

export interface VocabularyEngineLoadOptions {
    readonly assetDirectory?: URL
    readonly instantiate?: (module: WasmModule) => WasmInstance | Promise<WasmInstance>
}

/** An instance with its table bound, plus what is needed to decide and perform a recycle. */
interface BoundVocabulary {
    readonly exports: WasmExports
    /** Linear memory immediately after `init_adopt` — the floor a recycle returns to. */
    readonly steadyBytes: number
    readonly driver: OrdinaryBodyCounter
    /** `null` where the caller owns the instance's lifetime, so this module must not replace it. */
    readonly rebind: (() => BoundVocabulary) | null
}

/** Compiled engines, shared across vocabularies. Keyed by engine asset AND asset directory. */
const modules = new Map<string, WasmModule>()
/** Bound vocabularies, one per `(vocabulary asset, asset directory)`. */
const bound = new Map<string, BoundVocabulary>()
/** In-flight async binds, so two concurrent facade loads coalesce onto one. */
const pending = new Map<string, Promise<BoundVocabulary>>()

/**
 * Construction counters — the OBSERVABLE behind the sharing claim above. Two vocabularies on one
 * engine must advance `modules` by exactly one and `instances` by two. A mutation that compiles per
 * vocabulary advances `modules` by two, which is what makes the claim testable rather than asserted.
 */
let moduleConstructions = 0
let instanceConstructions = 0
/** Recycles performed, and keys where one failed and the policy stood down. Both are observables. */
let recycles = 0
const recycleStoodDown = new Set<string>()

/** Linear memory of one bound instance, or `null` where the export is unreadable. */
function instanceMemoryBytes(entry: BoundVocabulary): number | null {
    const memory = (entry.exports as { memory?: { buffer: ArrayBuffer } }).memory
    /* c8 ignore next -- `bindInstance` cannot return without a memory export. */
    return memory === undefined ? null : memory.buffer.byteLength
}

export function vocabularyEngineTelemetry(): {
    readonly modules: number
    readonly instances: number
    readonly cachedModules: number
    readonly cachedVocabularies: number
    readonly recycles: number
    readonly recycleStoodDown: number
    readonly residentBytes: number
    readonly steadyBytes: number
} {
    // The two figures the recycle policy is ABOUT, summed across live instances because each owns its
    // own linear memory. `resident > steady` is growth a count left behind; `resident === steady` is an
    // engine at its table-sized floor. Reported together so neither can be read without the other.
    let resident = 0
    let steady = 0
    for (const entry of bound.values()) {
        resident += instanceMemoryBytes(entry) ?? entry.steadyBytes
        steady += entry.steadyBytes
    }
    return Object.freeze({
        modules: moduleConstructions,
        instances: instanceConstructions,
        cachedModules: modules.size,
        cachedVocabularies: bound.size,
        recycles,
        recycleStoodDown: recycleStoodDown.size,
        residentBytes: resident,
        steadyBytes: steady,
    })
}

/** Test-only reset, so one process can exercise cold preparation more than once. */
export function resetVocabularyEngineCachesForTests(): void {
    modules.clear()
    bound.clear()
    pending.clear()
    moduleConstructions = 0
    instanceConstructions = 0
    recycles = 0
    recycleStoodDown.clear()
}

/**
 * See `WasmAssetEnginePendingElsewhereError` — the same decline, at this module's boundary.
 * A synchronous caller that finds an async bind in flight declines rather than building a second
 * instance and overwriting the cache entry. Declining is NOT an engine failure: recording it would
 * cache a terminal outcome for a dependency that is merely busy.
 */
export class VocabularyEnginePendingElsewhereError extends Error {
    readonly enginePendingElsewhere = true as const
    constructor(assetId: string, assetDirectory: URL) {
        super(
            `Vocabulary engine construction is already in flight for ${assetId} at ${assetDirectory.href}; the synchronous caller declines rather than building a second instance`,
        )
        this.name = "VocabularyEnginePendingElsewhereError"
    }
}

function initializationError(
    code: ConstructorParameters<typeof OrdinaryBodyCounterInitializationError>[0],
    profileId: string,
    message: string,
    cause?: unknown,
): OrdinaryBodyCounterInitializationError {
    return new OrdinaryBodyCounterInitializationError(code, profileId, message, cause)
}

function cacheKey(assetId: string, assetDirectory: URL): string {
    return `${assetId}\n${assetDirectory.href}`
}

function assertAssetDirectory(profileId: string, assetDirectory: URL): void {
    if (assetDirectory.protocol !== "file:") {
        throw initializationError(
            "manifest-read",
            profileId,
            `Vocabulary asset directory must be a file URL, got ${assetDirectory.protocol}`,
        )
    }
}

/** The rule this vocabulary claims, as a number the engine can be asked to confirm. */
function requiredRuleNumber(asset: QualifiedVocabularyAsset, profileId: string): number {
    const ruleNumber = RULE_NUMBERS.get(asset.ruleId)
    if (ruleNumber === undefined) {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Vocabulary rule ${JSON.stringify(asset.ruleId)} has no compact-core implementation; this engine cannot count it`,
        )
    }
    return ruleNumber
}

function verifyDigest(
    profileId: string,
    label: string,
    bytes: Uint8Array,
    expectedBytes: number,
    expectedSha256: string,
): void {
    const actual = createHash("sha256").update(bytes).digest("hex")
    if (bytes.byteLength !== expectedBytes || actual !== expectedSha256) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Vocabulary ${label} integrity mismatch: expected ${expectedBytes} bytes/${expectedSha256}, got ${bytes.byteLength} bytes/${actual}`,
        )
    }
}

function parseAndValidateManifest(
    asset: QualifiedVocabularyAsset,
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
            `Vocabulary manifest ${asset.manifestFile} is not valid UTF-8 JSON`,
            cause,
        )
    }
    if (canonicalJson(parsed) !== canonicalJson(expectedVocabularyManifest(asset.assetId))) {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Vocabulary manifest ${asset.manifestFile} does not match the qualified closure identity`,
        )
    }
}

/** The engine artifact a vocabulary executes through, narrowed and checked. */
function engineAssetFor(asset: QualifiedVocabularyAsset, profileId: string): QualifiedWasmAsset {
    const loader = qualifiedVocabularyLoader(asset.assetId)
    if (loader.kind !== "wasm") {
        throw initializationError(
            "manifest-invalid",
            profileId,
            `Vocabulary ${asset.assetId} executes through ${loader.kind} loader ${loader.assetId}; the compact core requires a shipped wasm engine`,
        )
    }
    return loader
}

function compileEngine(
    engine: QualifiedWasmAsset,
    profileId: string,
    wasmBytes: Uint8Array,
): { wasm: WebAssemblyHost; module: WasmModule } {
    const wasm = getWebAssemblyHost()
    if (wasm === null) {
        throw initializationError(
            "wasm-compile",
            profileId,
            "The compact vocabulary core requires a JavaScript host with WebAssembly support",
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
            "Compact vocabulary engine did not compile as WebAssembly",
            cause,
        )
    }
    const imports = wasm.Module.imports(module)
    if (imports.length !== 0) {
        throw initializationError(
            "wasm-abi",
            profileId,
            `Compact vocabulary engine unexpectedly imports ${imports.map((e) => `${e.module}.${e.name}`).join(", ")}`,
        )
    }
    const available = new Map(wasm.Module.exports(module).map((e) => [e.name, e.kind]))
    for (const required of engine.requiredExports) {
        if (available.get(required.name) !== required.kind) {
            throw initializationError(
                "wasm-abi",
                profileId,
                `Compact vocabulary engine export ${JSON.stringify(required.name)} must be ${required.kind}`,
            )
        }
    }
    return { wasm, module }
}

/**
 * Decompress the packed container on the HOST, never inside the module.
 *
 * The container is `[u32 LE uncompressedLength][zstd frame]`. The declared length is checked against
 * what the frame actually produced, so a truncated or padded container is refused here rather than
 * binding a partially-correct table.
 *
 * The engine deliberately ships no decompressor: doing this in-module measured 46.31 MiB of linear
 * memory against 9.13 MiB here, and WebAssembly linear memory never shrinks, so the decoder's
 * transient working set would have become the permanent steady state.
 */
function decompressTable(profileId: string, container: Uint8Array): Uint8Array {
    if (container.byteLength < 4) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Vocabulary container is ${container.byteLength} bytes; it cannot carry a length prefix`,
        )
    }
    const view = new DataView(container.buffer, container.byteOffset, container.byteLength)
    const declared = view.getUint32(0, true)
    let table: Uint8Array
    try {
        table = zstdDecompressSync(container.subarray(4))
    } catch (cause) {
        throw initializationError(
            "asset-integrity",
            profileId,
            "Vocabulary container did not decompress as a zstd frame",
            cause,
        )
    }
    if (table.byteLength !== declared) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Vocabulary container declared ${declared} decompressed bytes but produced ${table.byteLength}`,
        )
    }
    return table
}

/**
 * Instantiate, confirm the rule, and adopt the table.
 *
 * `init_adopt` takes ownership of the buffer written into linear memory, so there is no `dealloc`
 * on the success path — that is the whole point of adopt-in-place, and deallocating here would free
 * the table out from under the engine.
 */
function bindInstance(
    wasm: WebAssemblyHost,
    instance: WasmInstance,
    profileId: string,
    ruleNumber: number,
    table: Uint8Array,
): BoundCore {
    const exports = instance.exports as WasmExports & {
        rule_mask?: () => number
        init_adopt?: (pointer: number, length: number) => number
        alloc?: (length: number) => number
        memory?: { buffer: ArrayBuffer }
    }
    if (typeof exports.rule_mask !== "function" || typeof exports.init_adopt !== "function") {
        throw initializationError(
            "wasm-abi",
            profileId,
            "Compact vocabulary engine is missing the `rule_mask` / `init_adopt` ABI",
        )
    }
    // RULE BINDING — the inventory's rule string and the artifact's implemented rule SET must agree
    // before a single body is counted. An engine that does not implement this vocabulary's rule would
    // otherwise be confidently wrong rather than detectably wrong.
    //
    // B-L2 made this a set membership rather than an equality. One engine now serves two rules with
    // each table's header naming the member it needs, so `rule_mask()` reports a bitmask and the
    // check asks whether THIS vocabulary's rule is in it. The query stays PRE-BIND, which is what
    // keeps rule binding first in the trust order: asking the engine which rule it had bound would
    // require binding before it could be checked.
    const mask = exports.rule_mask()
    /* c8 ignore next 3 -- `RULE_NUMBERS` is a source literal; this guards a future typo, not input. */
    if (!Number.isInteger(ruleNumber) || ruleNumber < 1 || ruleNumber > 32) {
        throw initializationError("manifest-invalid", profileId, `Rule number ${ruleNumber} is out of range`)
    }
    if (((mask >>> (ruleNumber - 1)) & 1) !== 1) {
        throw initializationError(
            "wasm-abi",
            profileId,
            `Compact vocabulary engine implements rules 0x${(mask >>> 0).toString(16)}, which does not include rule ${ruleNumber} that this vocabulary is counted by`,
        )
    }
    // ...AND the rule the TABLE ITSELF declares must be the same rule. The mask check above asks only
    // whether the engine implements the rule the INVENTORY names; nothing asked whether the asset
    // agrees. `count_text` dispatches on the table's own header byte, so an asset whose declared
    // `ruleId` is wrong-but-implemented would bind and count by its table's rule instead — silently,
    // and the identity closure would not notice, because it pins `ruleId` and the bytes TOGETHER
    // against later tampering rather than against the two DISAGREEING when they were authored.
    //
    // B-L4 is what made this worth closing: with two implemented rules a wrong declaration was
    // usually an unimplemented rule and refused by the mask; with three, the wrong declaration is
    // more likely to name a rule some other model really uses. The table bytes are already
    // digest-verified by the time they arrive here, so the whole close is one comparison, pre-bind,
    // with no ABI change and nothing added to the hot path.
    //
    // A table too short to hold a header is left to `init_adopt` below, which refuses it and says so
    // accurately; diagnosing that as a rule disagreement would be a worse answer, not an earlier one.
    const ruleDeclaredByTable = table.byteLength > 5 ? table[5] : undefined
    if (ruleDeclaredByTable !== undefined && ruleDeclaredByTable !== ruleNumber) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Packed table declares rule ${ruleDeclaredByTable} but this vocabulary is registered as rule ${ruleNumber}; the asset and its inventory entry disagree`,
        )
    }
    const alloc = exports.alloc
    const memory = exports.memory
    /* c8 ignore next 3 -- the ABI gate above and `compileEngine`'s requiredExports check cover this. */
    if (typeof alloc !== "function" || memory === undefined) {
        throw initializationError("wasm-abi", profileId, "Compact vocabulary engine ABI is incomplete")
    }
    const pointer = alloc(table.byteLength)
    new Uint8Array(memory.buffer, pointer, table.byteLength).set(table)
    const adopted = exports.init_adopt(pointer, table.byteLength)
    if (adopted !== table.byteLength) {
        throw initializationError(
            "asset-integrity",
            profileId,
            `Compact vocabulary engine refused the packed table (${table.byteLength} bytes); its header, rule or layout disagrees with this asset`,
        )
    }
    void wasm
    instanceConstructions += 1
    // Read AFTER `init_adopt`, so the floor a recycle returns to is the table-bound state rather than
    // the pre-allocation one. `alloc` grew memory to hold the table; adopting it kept that growth.
    return Object.freeze({ exports: instance.exports, steadyBytes: memory.buffer.byteLength })
}

/**
 * Give a freshly bound instance its driver and its own re-bind, so a recycle produces something
 * indistinguishable from a first binding.
 *
 * The driver is built here rather than at the public boundary because a recycled instance needs its
 * OWN driver: `createWasmBodyCounter` captures the exports it validated, and handing the old driver
 * a new instance's memory is precisely the silent-wrong-number failure this module exists to prevent.
 */
function completeBinding(
    core: BoundCore,
    profileId: string,
    rebind: (() => BoundVocabulary) | null,
): BoundVocabulary {
    return Object.freeze({
        exports: core.exports,
        steadyBytes: core.steadyBytes,
        driver: createWasmBodyCounter(core.exports, descriptorFor(profileId), IGNORED_FAMILY),
        rebind,
    })
}

/**
 * Re-bind this vocabulary into a FRESH instance of the already-compiled module.
 *
 * WHAT IS RE-VERIFIED, AND WHAT DELIBERATELY IS NOT. The table is read from disk again, so its digest
 * is checked again — the bytes being bound are always bytes this build has verified. The ENGINE is
 * not re-read: the cached module was compiled from verified bytes and a recycle executes no new code,
 * so re-hashing 862 KB would cost ~10 ms per recycle to re-establish a claim nothing has weakened.
 * The shipped manifest is likewise a preparation-time deployment check over an identity that cannot
 * change between two counts in one process. Trust order is preserved where it bears: `bindInstance`
 * still confirms the rule mask BEFORE adopting.
 *
 * REJECTED: retaining the decompressed table in JS heap to make this cheap. It would move ~8 MiB per
 * model out of linear memory and into host heap PERMANENTLY, which is not a saving — it is the same
 * bytes in a different accounting bucket, and worse, because the wasm copy is the one a recycle can
 * release while a retained host copy never goes away.
 */
function rebinderFor(
    p: Prepared,
    profileId: string,
    assetDirectory: URL,
    wasm: WebAssemblyHost,
    module: WasmModule,
): () => BoundVocabulary {
    const rebind = (): BoundVocabulary => {
        if (!supportsSynchronousInstantiation(wasm)) {
            throw initializationError(
                "wasm-instantiate",
                profileId,
                "Recycling a compact vocabulary instance requires synchronous WebAssembly.Instance",
            )
        }
        const container = readFileSync(new URL(p.asset.file, assetDirectory))
        verifyDigest(profileId, "table", container, p.asset.bytes, p.asset.sha256)
        const table = decompressTable(profileId, container)
        const instance = new wasm.Instance(module, {})
        return completeBinding(bindInstance(wasm, instance, profileId, p.ruleNumber, table), profileId, rebind)
    }
    return rebind
}

/**
 * After a count, return this instance to its table-sized footprint if it has outgrown the margin.
 *
 * FAIL-SAFE BY CONSTRUCTION. A recycle recovers memory; it establishes nothing about the count that
 * just succeeded. So a failure here must never turn a working count into an error: the existing
 * instance keeps serving and the policy stands down for that key, which `vocabularyEngineTelemetry`
 * reports rather than hides. The alternative — surfacing the failure — would trade a correct answer
 * the caller already has for an exception about housekeeping.
 */
function maybeRecycle(key: string, entry: BoundVocabulary): void {
    if (entry.rebind === null || recycleStoodDown.has(key)) return
    const resident = instanceMemoryBytes(entry)
    /* c8 ignore next -- `bindInstance` cannot return without a memory export. */
    if (resident === null) return
    if (resident <= entry.steadyBytes + RECYCLE_MARGIN_BYTES) return
    try {
        bound.set(key, entry.rebind())
        recycles += 1
    } catch {
        recycleStoodDown.add(key)
    }
}

/**
 * The counter handed to callers on the shared path: it resolves the CURRENT binding on every call,
 * so a recycle between counts is invisible to the holder.
 *
 * A counter that captured one instance would keep counting through an instance this module had
 * already replaced — still correct, but holding the very memory the recycle exists to release.
 */
function recyclingCounter(key: string, profileId: string, initial: BoundVocabulary): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(descriptorFor(profileId), (text) => {
        const entry = bound.get(key) ?? initial
        const value = entry.driver.count(text)
        maybeRecycle(key, entry)
        return value
    })
}

interface BoundCore {
    readonly exports: WasmExports
    readonly steadyBytes: number
}

interface Prepared {
    readonly asset: QualifiedVocabularyAsset
    readonly engine: QualifiedWasmAsset
    readonly ruleNumber: number
}

function prepare(profileId: string): Prepared {
    const profile = qualifiedVocabularyProfile(profileId)
    const asset = qualifiedVocabularyAsset(profile.assetId)
    return { asset, engine: engineAssetFor(asset, profileId), ruleNumber: requiredRuleNumber(asset, profileId) }
}

async function buildAsync(
    p: Prepared,
    profileId: string,
    assetDirectory: URL,
    options: VocabularyEngineLoadOptions,
    shareModule: boolean,
): Promise<BoundVocabulary> {
    const read = async (file: string, label: string): Promise<Uint8Array> => {
        try {
            return await readFile(new URL(file, assetDirectory))
        } catch (cause) {
            throw initializationError("asset-read", profileId, `Cannot read vocabulary ${label} ${file}`, cause)
        }
    }
    const engineBytes = await read(p.engine.file, "engine")
    verifyDigest(profileId, "engine", engineBytes, p.engine.bytes, p.engine.sha256)
    const { wasm, module } = resolveModule(p, profileId, engineBytes, assetDirectory, shareModule)

    let manifestBytes: Uint8Array
    try {
        manifestBytes = await readFile(new URL(p.asset.manifestFile, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            profileId,
            `Cannot read vocabulary manifest ${p.asset.manifestFile}`,
            cause,
        )
    }
    parseAndValidateManifest(p.asset, profileId, manifestBytes)

    const container = await read(p.asset.file, "table")
    verifyDigest(profileId, "table", container, p.asset.bytes, p.asset.sha256)
    const table = decompressTable(profileId, container)

    let instance: WasmInstance
    try {
        instance = await (options.instantiate ?? ((input: WasmModule) => wasm.instantiate(input, {})))(module)
    } catch (cause) {
        throw initializationError(
            "wasm-instantiate",
            profileId,
            "Compact vocabulary engine failed to instantiate",
            cause,
        )
    }
    return completeBinding(
        bindInstance(wasm, instance, profileId, p.ruleNumber, table),
        profileId,
        // No recycling where the CALLER supplied `instantiate`: that instance is theirs, and silently
        // replacing it with one this module built would discard the thing they asked to control.
        shareModule ? rebinderFor(p, profileId, assetDirectory, wasm, module) : null,
    )
}

function buildSync(
    p: Prepared,
    profileId: string,
    assetDirectory: URL,
    shareModule: boolean,
): BoundVocabulary {
    const read = (file: string, label: string): Uint8Array => {
        try {
            return readFileSync(new URL(file, assetDirectory))
        } catch (cause) {
            throw initializationError("asset-read", profileId, `Cannot read vocabulary ${label} ${file}`, cause)
        }
    }
    const engineBytes = read(p.engine.file, "engine")
    verifyDigest(profileId, "engine", engineBytes, p.engine.bytes, p.engine.sha256)
    const { wasm, module } = resolveModule(p, profileId, engineBytes, assetDirectory, shareModule)

    let manifestBytes: Uint8Array
    try {
        manifestBytes = readFileSync(new URL(p.asset.manifestFile, assetDirectory))
    } catch (cause) {
        throw initializationError(
            "manifest-read",
            profileId,
            `Cannot read vocabulary manifest ${p.asset.manifestFile}`,
            cause,
        )
    }
    parseAndValidateManifest(p.asset, profileId, manifestBytes)

    const container = read(p.asset.file, "table")
    verifyDigest(profileId, "table", container, p.asset.bytes, p.asset.sha256)
    const table = decompressTable(profileId, container)

    if (!supportsSynchronousInstantiation(wasm)) {
        throw initializationError(
            "wasm-instantiate",
            profileId,
            "Compact vocabulary synchronous fallback requires WebAssembly.Instance",
        )
    }
    let instance: WasmInstance
    try {
        instance = new wasm.Instance(module, {})
    } catch (cause) {
        throw initializationError(
            "wasm-instantiate",
            profileId,
            "Compact vocabulary engine failed to instantiate synchronously",
            cause,
        )
    }
    return completeBinding(
        bindInstance(wasm, instance, profileId, p.ruleNumber, table),
        profileId,
        shareModule ? rebinderFor(p, profileId, assetDirectory, wasm, module) : null,
    )
}

/** Compile once per engine artifact, or reuse the shared compile. */
function resolveModule(
    p: Prepared,
    profileId: string,
    engineBytes: Uint8Array,
    assetDirectory: URL,
    shareModule: boolean,
): { wasm: WebAssemblyHost; module: WasmModule } {
    if (!shareModule) return compileEngine(p.engine, profileId, engineBytes)
    const key = cacheKey(p.engine.assetId, assetDirectory)
    const cached = modules.get(key)
    if (cached !== undefined) {
        const wasm = getWebAssemblyHost()
        /* c8 ignore next 3 -- a host that vanished between two loads in one process. */
        if (wasm === null) {
            throw initializationError("wasm-compile", profileId, "WebAssembly host became unavailable")
        }
        return { wasm, module: cached }
    }
    const built = compileEngine(p.engine, profileId, engineBytes)
    modules.set(key, built.module)
    return built
}

function descriptorFor(profileId: string): OrdinaryBodyCounterDescriptor {
    return qualifiedProfileDescriptor(profileId)
}

/** The immutable descriptor triple a compact-core profile is registered and admitted under. */
export function qualifiedVocabularyDescriptor(profileId: string): OrdinaryBodyCounterDescriptor {
    return descriptorFor(profileId)
}

/**
 * The family argument is `0` and is IGNORED by this ABI.
 *
 * `createWasmBodyCounter` is reused rather than reimplemented — it carries the pointer validation,
 * memory-range check and trap handling that this path needs identically, and a second copy would be
 * two things that drift. Its `count(ptr, len, family)` third argument is simply not read by a
 * two-parameter wasm export. The rule lives in the TABLE HEADER here, not in a call parameter,
 * which is precisely why one instance serves one vocabulary.
 */
const IGNORED_FAMILY = 0

export async function loadVocabularyCounter(
    profileId: string,
    options: VocabularyEngineLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    const p = prepare(profileId)
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    assertAssetDirectory(profileId, assetDirectory)
    const shareable = options.instantiate === undefined

    if (!shareable) {
        const engine = await buildAsync(p, profileId, assetDirectory, options, false)
        return engine.driver
    }
    const key = cacheKey(p.asset.assetId, assetDirectory)
    let engine: BoundVocabulary
    const ready = bound.get(key)
    if (ready) engine = ready
    else {
        const inflight = pending.get(key)
        if (inflight) engine = await inflight
        else {
            const run = buildAsync(p, profileId, assetDirectory, options, true)
                .then((built) => {
                    bound.set(key, built)
                    return built
                })
                .finally(() => {
                    pending.delete(key)
                })
            pending.set(key, run)
            engine = await run
        }
    }
    return recyclingCounter(key, profileId, engine)
}

export function loadVocabularyCounterSync(
    profileId: string,
    options: VocabularyEngineLoadOptions = {},
): OrdinaryBodyCounter {
    const p = prepare(profileId)
    const assetDirectory = options.assetDirectory ?? DEFAULT_ASSET_DIRECTORY
    assertAssetDirectory(profileId, assetDirectory)
    const shareable = options.instantiate === undefined

    if (!shareable) {
        return buildSync(p, profileId, assetDirectory, false).driver
    }
    const key = cacheKey(p.asset.assetId, assetDirectory)
    let engine: BoundVocabulary
    const ready = bound.get(key)
    if (ready) engine = ready
    else if (pending.has(key)) {
        throw new VocabularyEnginePendingElsewhereError(p.asset.assetId, assetDirectory)
    } else {
        engine = buildSync(p, profileId, assetDirectory, true)
        bound.set(key, engine)
    }
    return recyclingCounter(key, profileId, engine)
}
