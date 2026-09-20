import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

/**
 * CP-ctx-058 INV — the CHECKED-IN qualified inventory: one home for every asset digest, profile
 * identity, provenance record, required export and license pin that the runtime loader and the
 * packaging copier must agree about.
 *
 * WHY CHECKED IN RATHER THAN DERIVED (CP A1). An untrusted manifest must not nominate the digest
 * that "verifies" itself. `lib/accounting/assets/<manifestFile>` ships BESIDE the artifact, so it is
 * data to be checked, never the authority; this file is the authority, reviewed in the repository
 * and read as bytes. A build-time-generated manifest as the reference would make the check circular.
 *
 * WHY TWO LEVELS. `assets` are what actually LOAD — an artifact is one dependency, one preparation,
 * one engine. `profiles` are counting rules over an asset. Two profiles over one artifact (A2's Opus
 * and Sonnet facades) therefore share every asset pin and license by construction rather than by two
 * agreeing copies, which is the drift this file exists to remove.
 *
 * WHY THIS IS READ SYNCHRONOUSLY AT MODULE SCOPE. `SELECTED_CTOK_V5_OPUS_DESCRIPTOR` and its
 * siblings are module-level constants consulted at import time by the registry and by roughly twenty
 * test files; they cannot become asynchronous without changing every consumer. The read is bounded —
 * one small local file, once per process, no network, no yield — and a failure here is a broken
 * install rather than a degradable condition: a missing inventory is the same tier of fault as a
 * missing compiled module, and is reported as such rather than silently degrading to an unverifiable
 * profile identity.
 *
 * The copier (`scripts/copy-runtime-assets.mjs`) reads and validates the SAME file independently,
 * deliberately: a build-time gate that verifies compiled output must not depend on compiled output.
 * The duplication this file removes is the DATA, not the reading of it.
 */

export const QUALIFIED_INVENTORY_SCHEMA_VERSION = "cp-ctx-058:qualified-inventory-v2"

const INVENTORY_FILE = "qualified-inventory.json"
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export interface QualifiedExportPin {
    readonly name: string
    readonly kind: string
}

/** A pinned file: its path relative to its own root, plus the bytes/digest it must have. */
export interface QualifiedFilePin {
    readonly file: string
    readonly bytes: number
    readonly sha256: string
}

/** Retained name for the license subset of `QualifiedFilePin`; the shape is identical. */
export type QualifiedLicensePin = QualifiedFilePin

export interface QualifiedProvenance {
    readonly candidateId: string
    readonly candidateRepositoryCommit: string
    readonly candidateManifestSha256: string
    readonly sourcePath: string
    readonly evidenceRef: string
}

/** Where a package dependency came from, in the terms npm itself records. */
export interface QualifiedPackageProvenance {
    readonly registry: string
    readonly resolved: string
    /** The npm integrity of the resolved tarball — the trust mechanism that covers its bytes. */
    readonly integrity: string
    readonly evidenceRef: string
}

/**
 * A VENDORED BINARY ARTIFACT: bytes this package ships, verifies against a checked-in digest, and
 * only then executes. Its manifest ships beside it as data to be checked, never as authority.
 */
export interface QualifiedWasmAsset {
    readonly assetId: string
    readonly kind: "wasm"
    readonly file: string
    readonly bytes: number
    readonly sha256: string
    readonly manifestFile: string
    readonly manifestSchemaVersion: string
    readonly imports: readonly QualifiedExportPin[]
    readonly requiredExports: readonly QualifiedExportPin[]
    readonly conformanceOnlyExports: readonly QualifiedExportPin[]
    readonly provenance: QualifiedProvenance
    readonly licenses: readonly QualifiedLicensePin[]
}

/**
 * A PACKAGE-MODULE DEPENDENCY: code resolved from `node_modules` at runtime, which this package
 * declares and pins but does not ship.
 *
 * WHY THE SHAPE DIFFERS RATHER THAN BORROWING THE WASM FIELDS. A package has no artifact in
 * `lib/accounting/assets`, no manifest shipped beside it and no WebAssembly ABI, so `manifestFile`,
 * `requiredExports` and `imports` would be fields with nothing to describe — invented structure that
 * reads as verified while pinning nothing. What a package genuinely has is a name, an exact version,
 * an integrity over the tarball, an import specifier, and files with digests.
 *
 * WHERE ITS TRUST COMES FROM, in two separable claims — conflating them is what left the counting
 * identity unestablished in L3. `npm` verifies the tarball against `integrity` AT INSTALL TIME: that
 * covers the bytes npm wrote, when it wrote them, and the copier compares it against the installed
 * tree's own attestation. It says nothing about the tree afterwards. RUNTIME IDENTITY is a different
 * claim and is established by the file digests below — including the vocabulary — verified at the
 * build gate and again before the dependency is admitted at preparation.
 */
export interface QualifiedPackageAsset {
    readonly assetId: string
    readonly kind: "package"
    readonly packageName: string
    /** An EXACT version, never a range: a range would let a consumer install a different rule. */
    readonly packageVersion: string
    /** The import specifier the loader uses, pinned here so the inventory stays its single home. */
    readonly entry: string
    /**
     * The VOCABULARY MODULE — the file whose bytes determine the counting rule, and the digest
     * `assetId` is minted from.
     *
     * It is held apart from `pinnedFiles` because it is the IDENTITY, not one pin among several —
     * but it is verified exactly as they are, at both gates. ⚠ L3 shipped it unverified on the
     * argument that T3's 57 reference plans prove it functionally; the audit falsified that by
     * changing one rank byte, which changed a count while all 57 plans passed. A vocabulary holds
     * ~200,000 ranks and the plans touch a few hundred tokens: they SAMPLE the rule, they do not PIN
     * it. Measured cost of pinning it: 1.49 ms for read + SHA-256.
     */
    readonly file: string
    readonly bytes: number
    readonly sha256: string
    /** The small files the build gate verifies in place: entry, rule, encoder, manifest, license. */
    readonly pinnedFiles: readonly QualifiedFilePin[]
    /**
     * The dependency's SPDX id, and which pinned file carries its licence text.
     *
     * `file` is NULL when the published tarball ships no licence file at all — measured for
     * `tiktoken@1.0.22`, whose npm artifact carries none. That case is not licence-less: the text
     * must then be shipped by ICM and pinned in `licenses` below, so `null` names a real obligation
     * rather than waiving one. When `file` is a string it must name a member of `pinnedFiles`, so
     * the digest stays single-homed there.
     */
    readonly license: { readonly spdxId: string; readonly file: string | null }
    /**
     * Licence texts ICM SHIPS for this dependency from `lib/accounting/licenses/`, packed by the
     * copier.
     *
     * MAY be empty when the installed tree carries its own licence file, and MUST be non-empty when
     * it does not — that single implication is the whole constraint. Both together is legitimate and
     * expected: `@huggingface/tokenizers` ships an in-tree LICENSE yet still warrants a retained
     * local copy and attribution, because its package publishes no NOTICE file.
     */
    readonly licenses: readonly QualifiedLicensePin[]
    readonly provenance: QualifiedPackageProvenance
}

/**
 * Where a vendored vocabulary came from upstream. Provenance for review and the licence record —
 * never a runtime dereference, and never the thing that verifies the bytes (the digests do that).
 */
export interface QualifiedVocabularySource {
    readonly repository: string
    readonly revision: string
    readonly evidenceRef: string
}

/**
 * A VENDORED VOCABULARY: checked-in bytes this package ships and verifies, whose counting rule is
 * executed by the loader named through `loaderAssetId` — an npm package, or a shipped WASM engine.
 *
 * WHY A THIRD KIND RATHER THAN EITHER EXISTING ONE (CP-ctx-058 L8a). A Phase-B profile needs both
 * halves at once and each existing kind supplies exactly one: `wasm` ships bytes but has no npm
 * dependency; `package` is verified in its installed tree and deliberately packs nothing
 * (`scripts/copy-runtime-assets.mjs` partitions on exactly that, and reports dependencies apart
 * from packed files so the build never claims to have published bytes it did not copy).
 *
 * WHY THE LOADER IS A REFERENCE RATHER THAN NESTED PINS. Three profiles — GLM-5.3, DeepSeek V4 Pro
 * and Gemma-4 — share ONE loader and differ only in vocabulary. Nesting the loader's pins inside
 * each would put three hand-kept copies of one dependency's digests in this file, which is the
 * drift this inventory exists to remove. The edge single-homes them.
 *
 * ⚠ THE EDGE IS ONLY HALF THE GUARANTEE, AND THE OTHER HALF LIVES IN THE ADAPTER. A validated
 * reference proves the named package is VERIFIED; it does not by itself prove the adapter EXECUTES
 * that package. The adapter must therefore import `loaderAsset.entry` — never a source literal —
 * so verification and import derive from this one field and cannot name different packages. The
 * o200k precedent shows the failure it prevents: it hard-codes its import at module scope and uses
 * `entry` only for diagnostics, so its verification and its execution are two independent claims.
 */
export interface QualifiedVocabularyAsset {
    readonly assetId: string
    readonly kind: "vocabulary"
    /**
     * The ADAPTER rule this vocabulary is counted by, shared across profiles on one loader.
     *
     * Part of the identity closure, and not redundant with a profile's `algorithmRevision`: that is
     * per-profile and already inside the descriptor triple, so it alone would let a changed shared
     * preprocessing rule move three profiles' revisions while leaving three `assetId`s — hence
     * three DEPENDENCY KEYS — unchanged, and two profiles could then share a stale engine.
     */
    readonly ruleId: string
    /** The governing vocabulary; ships, is packed, and keeps its own independent digest. */
    readonly file: string
    readonly bytes: number
    readonly sha256: string
    /** Further checked-in bytes the rule loads (tokenizer configuration); ship and are packed. */
    readonly dataFiles: readonly QualifiedFilePin[]
    /**
     * The asset whose module executes this vocabulary — a `kind: "package"` npm dependency, or a
     * `kind: "wasm"` shipped engine (CP-ctx-058 B-L1's compact core; see the loader edge in
     * `parseQualifiedInventory` for why that widening is a widening and not a new schema).
     */
    readonly loaderAssetId: string
    /** Ships beside the vocabulary as data CHECKED against this inventory, never as authority. */
    readonly manifestFile: string
    readonly manifestSchemaVersion: string
    /**
     * The digest `assetId` is minted from, over the WHOLE count-determining closure — and it is
     * RECOMPUTED by both readers rather than trusted, which is what makes reuse unwritable.
     *
     * ⚠ WHY NOT THE PRIMARY FILE'S DIGEST, as `wasm` and `package` use. It was, in the first draft,
     * and an adversarial review falsified the property that draft claimed. Minting from
     * `tokenizer.json` alone leaves `loaderAssetId`, every `dataFiles` pin and `ruleId` outside the
     * identity, so an author could point the vocabulary at a different loader, or change the
     * tokenizer configuration, while `{profileId, algorithmRevision, assetId}` stayed byte-identical
     * — a different counting rule admitted under the old descriptor, and a persisted epoch carried
     * onto it. Every individual byte still passed its own digest check. That is an IDENTITY ALIAS,
     * not a missing hash, and no amount of per-file hashing closes it.
     */
    readonly closureSha256: string
    readonly source: QualifiedVocabularySource
    readonly licenses: readonly QualifiedLicensePin[]
}

export type QualifiedAsset = QualifiedWasmAsset | QualifiedPackageAsset | QualifiedVocabularyAsset

interface QualifiedProfileBase {
    readonly profileId: string
    readonly algorithmRevision: string
    readonly assetId: string
    readonly evidenceRef: string
}

export interface QualifiedWasmProfile extends QualifiedProfileBase {
    readonly kind: "wasm"
    /** The `count(ptr, len, family)` rule selector. Meaningless for a package or a vocabulary. */
    readonly family: number
}

export interface QualifiedPackageProfile extends QualifiedProfileBase {
    readonly kind: "package"
}

export interface QualifiedVocabularyProfile extends QualifiedProfileBase {
    readonly kind: "vocabulary"
}

/**
 * A counting rule over an asset.
 *
 * `kind` IS DERIVED FROM THE REFERENCED ASSET, not restated in the JSON. A profile that declared
 * its own kind could disagree with the asset it names; deriving it makes that disagreement
 * unrepresentable, and gives consumers a discriminant that cannot drift from the thing it discriminates.
 */
export type QualifiedProfile =
    | QualifiedWasmProfile
    | QualifiedPackageProfile
    | QualifiedVocabularyProfile

export interface QualifiedInventory {
    readonly schemaVersion: string
    readonly assets: readonly QualifiedAsset[]
    readonly profiles: readonly QualifiedProfile[]
}

export class QualifiedInventoryError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message, cause === undefined ? undefined : { cause })
        this.name = "QualifiedInventoryError"
    }
}

function invalid(detail: string): never {
    throw new QualifiedInventoryError(`Qualified inventory ${INVENTORY_FILE} is invalid: ${detail}`)
}

function requireText(value: unknown, label: string): string {
    if (typeof value !== "string" || value.length === 0)
        invalid(`${label} must be a non-empty string`)
    return value
}

function requireDigest(value: unknown, label: string): string {
    const text = requireText(value, label)
    if (!SHA256_PATTERN.test(text)) invalid(`${label} must be a lowercase hex sha256`)
    return text
}

/**
 * A path a pin NAMES: relative to its own root, and structurally unable to leave it.
 *
 * WHY THE SHAPE IS CHECKED HERE RATHER THAN WHERE THE PATH IS JOINED. Every one of these strings
 * becomes a filesystem read — `join(node_modules/<package>, pin.file)` at the build gate,
 * `new URL(file, assetDirectory)` at runtime — so a declared `../../` or `C:/…` is an inventory that
 * reads bytes outside the root it claims to describe. Checking it at the join sites would put one
 * rule in five places and let the next join site forget it.
 *
 * ONE SPELLING, deliberately: a backslash is REFUSED rather than normalized. This is one checked-in
 * file read on every platform, and `a\b` is a legal single FILE NAME on POSIX while naming a
 * subdirectory on Windows — a path whose identity depends on who reads it is the drift this file
 * exists to remove. `isAbsolute` is likewise not used: it answers for the HOST platform, and this
 * rule must give the same answer everywhere.
 *
 * SUBDIRECTORIES ARE PERMITTED — CP-ctx-058 §9 gives each Phase-B vocabulary its own directory.
 * What is refused is leaving the root, and any segment whose meaning depends on resolution.
 */
function requireRelativePath(value: unknown, label: string): string {
    const text = requireText(value, label)
    if (text.includes("\0")) invalid(`${label} must not contain a NUL byte`)
    if (text.includes("\\")) {
        invalid(`${label} must use forward slashes, got ${JSON.stringify(text)}`)
    }
    // Absolute in any spelling: POSIX root, Windows UNC (a second leading slash is caught as an
    // empty segment below), or a drive-letter prefix — including the drive-RELATIVE `C:file`, whose
    // resolution depends on a per-drive working directory.
    if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) {
        invalid(`${label} must be relative to its own root, got ${JSON.stringify(text)}`)
    }
    for (const segment of text.split("/")) {
        if (segment.length === 0) {
            invalid(`${label} must not contain an empty path segment, got ${JSON.stringify(text)}`)
        }
        if (segment === "." || segment === "..") {
            invalid(
                `${label} must not contain a ${JSON.stringify(segment)} segment, got ${JSON.stringify(text)}`,
            )
        }
    }
    return text
}

/**
 * Refuse two paths that name one destination on a filesystem that does not distinguish their case.
 *
 * Exact repetition is a duplicate pin; a case-only difference is worse, because it reads as two
 * distinct files to a reviewer and to this process, while the destination it is copied to may hold
 * only one. Refusing the pair makes it a reviewable inventory defect rather than a build that
 * publishes whichever byte arrived last.
 */
function requireDistinctPaths(files: readonly string[], label: string): void {
    const seen = new Map<string, string>()
    for (const file of files) {
        const existing = seen.get(file.toLowerCase())
        if (existing !== undefined) {
            invalid(
                existing === file
                    ? `${label} repeats ${JSON.stringify(file)}`
                    : `${label} names both ${JSON.stringify(existing)} and ${JSON.stringify(file)}, which collide on a case-insensitive filesystem`,
            )
        }
        seen.set(file.toLowerCase(), file)
    }
}

function requireByteCount(value: unknown, label: string): number {
    if (!Number.isSafeInteger(value) || (value as number) <= 0) {
        invalid(`${label} must be a positive safe integer`)
    }
    return value as number
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        invalid(`${label} must be an object`)
    }
    return value as Record<string, unknown>
}

function requireArray(value: unknown, label: string): readonly unknown[] {
    if (!Array.isArray(value)) invalid(`${label} must be an array`)
    return value
}

function readExportPins(value: unknown, label: string, allowEmpty: boolean): QualifiedExportPin[] {
    const entries = requireArray(value, label)
    if (!allowEmpty && entries.length === 0) invalid(`${label} must not be empty`)
    const names = new Set<string>()
    return entries.map((entry, index) => {
        const record = requireRecord(entry, `${label}[${index}]`)
        const name = requireText(record.name, `${label}[${index}].name`)
        if (names.has(name)) invalid(`${label} repeats ${JSON.stringify(name)}`)
        names.add(name)
        return Object.freeze({
            name,
            kind: requireText(record.kind, `${label}[${index}].kind`),
        })
    })
}

function readFilePins(value: unknown, label: string): QualifiedFilePin[] {
    const entries = requireArray(value, label)
    if (entries.length === 0) invalid(`${label} must not be empty`)
    const pins = entries.map((entry, index) => {
        const record = requireRecord(entry, `${label}[${index}]`)
        return Object.freeze({
            file: requireRelativePath(record.file, `${label}[${index}].file`),
            bytes: requireByteCount(record.bytes, `${label}[${index}].bytes`),
            sha256: requireDigest(record.sha256, `${label}[${index}].sha256`),
        })
    })
    requireDistinctPaths(
        pins.map((pin) => pin.file),
        label,
    )
    return pins
}

function readProvenance(value: unknown, label: string): QualifiedProvenance {
    const record = requireRecord(value, label)
    return Object.freeze({
        candidateId: requireText(record.candidateId, `${label}.candidateId`),
        candidateRepositoryCommit: requireText(
            record.candidateRepositoryCommit,
            `${label}.candidateRepositoryCommit`,
        ),
        candidateManifestSha256: requireDigest(
            record.candidateManifestSha256,
            `${label}.candidateManifestSha256`,
        ),
        sourcePath: requireText(record.sourcePath, `${label}.sourcePath`),
        evidenceRef: requireText(record.evidenceRef, `${label}.evidenceRef`),
    })
}

/**
 * A package dependency's provenance, in the terms npm records: where it came from and the integrity
 * that covers the tarball's bytes. `integrity` is a subresource-integrity string (`sha512-<base64>`),
 * not a bare hex digest, so it is validated by shape rather than by `requireDigest`.
 */
function readPackageProvenance(value: unknown, label: string): QualifiedPackageProvenance {
    const record = requireRecord(value, label)
    const integrity = requireText(record.integrity, `${label}.integrity`)
    if (!/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
        invalid(`${label}.integrity must be a subresource-integrity string, got ${JSON.stringify(integrity)}`)
    }
    return Object.freeze({
        registry: requireText(record.registry, `${label}.registry`),
        resolved: requireText(record.resolved, `${label}.resolved`),
        integrity,
        evidenceRef: requireText(record.evidenceRef, `${label}.evidenceRef`),
    })
}

/** Exactly one version, never a range: a range lets a consumer install a different counting rule. */
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

/**
 * WHICH KINDS MAY CARRY WHICH FIELD — declared ONCE, with the per-kind foreign set derived.
 *
 * Two of these fields are legitimately shared (`manifestFile`/`manifestSchemaVersion` by `wasm` and
 * `vocabulary`; `provenance` by `wasm` and `package`) and `licenses` is now carried by all three,
 * so the former two flat "X_ONLY" lists could no longer express membership without a third list
 * that has to agree with them. Three hand-kept lists of one relation is the drift this file exists
 * to remove — so the relation is stated once and `rejectForeignFields` derives from it.
 */
const FIELD_OWNERS: Readonly<Record<string, readonly QualifiedAsset["kind"][]>> = Object.freeze({
    manifestFile: Object.freeze(["wasm", "vocabulary"] as const),
    manifestSchemaVersion: Object.freeze(["wasm", "vocabulary"] as const),
    imports: Object.freeze(["wasm"] as const),
    requiredExports: Object.freeze(["wasm"] as const),
    conformanceOnlyExports: Object.freeze(["wasm"] as const),
    provenance: Object.freeze(["wasm", "package"] as const),
    packageName: Object.freeze(["package"] as const),
    packageVersion: Object.freeze(["package"] as const),
    entry: Object.freeze(["package"] as const),
    pinnedFiles: Object.freeze(["package"] as const),
    license: Object.freeze(["package"] as const),
    ruleId: Object.freeze(["vocabulary"] as const),
    dataFiles: Object.freeze(["vocabulary"] as const),
    loaderAssetId: Object.freeze(["vocabulary"] as const),
    closureSha256: Object.freeze(["vocabulary"] as const),
    source: Object.freeze(["vocabulary"] as const),
})

function rejectForeignFields(
    record: Record<string, unknown>,
    label: string,
    kind: QualifiedAsset["kind"],
): void {
    for (const [field, owners] of Object.entries(FIELD_OWNERS)) {
        if (owners.includes(kind)) continue
        // A field with nothing to describe is worse than a missing one: it reads as a verified pin
        // while pinning nothing. `manifestFile` on a package would name a file that never ships.
        if (record[field] !== undefined) {
            invalid(`${label} is kind ${JSON.stringify(kind)} and must not carry ${field}`)
        }
    }
}

/**
 * The count-determining closure of a vocabulary asset, as a digest.
 *
 * Serialized through the SAME `canonicalJson` the copier carries, so the two independent readers
 * cannot disagree about what was hashed — key order, and therefore the digest, is fixed by
 * construction rather than by both authors happening to write keys in one order.
 *
 * `dataFiles` is hashed IN DECLARED ORDER and is not sorted: reordering them is a change to the
 * inventory a reviewer should see as a new identity, not one the digest silently absorbs.
 */
export function vocabularyClosureDigest(closure: {
    readonly ruleId: string
    readonly file: string
    readonly bytes: number
    readonly sha256: string
    readonly dataFiles: readonly QualifiedFilePin[]
    readonly loaderAssetId: string
}): string {
    return createHash("sha256")
        .update(
            canonicalJson({
                ruleId: closure.ruleId,
                primary: { file: closure.file, bytes: closure.bytes, sha256: closure.sha256 },
                dataFiles: closure.dataFiles.map((pin) => ({
                    file: pin.file,
                    bytes: pin.bytes,
                    sha256: pin.sha256,
                })),
                loaderAssetId: closure.loaderAssetId,
            }),
        )
        .digest("hex")
}

function readWasmAsset(
    record: Record<string, unknown>,
    label: string,
    assetId: string,
    sha256: string,
): QualifiedWasmAsset {
    rejectForeignFields(record, label, "wasm")
    const file = requireRelativePath(record.file, `${label}.file`)
    const manifestFile = requireRelativePath(record.manifestFile, `${label}.manifestFile`)
    // The two bytes this asset SHIPS, checked against each other: they are copied into one
    // destination directory, so a collision between them is a destination this build cannot satisfy.
    requireDistinctPaths([file, manifestFile], `${label} shipped files`)
    return Object.freeze({
        assetId,
        kind: "wasm" as const,
        file,
        bytes: requireByteCount(record.bytes, `${label}.bytes`),
        sha256,
        manifestFile,
        manifestSchemaVersion: requireText(
            record.manifestSchemaVersion,
            `${label}.manifestSchemaVersion`,
        ),
        imports: Object.freeze(readExportPins(record.imports, `${label}.imports`, true)),
        requiredExports: Object.freeze(
            readExportPins(record.requiredExports, `${label}.requiredExports`, false),
        ),
        conformanceOnlyExports: Object.freeze(
            readExportPins(record.conformanceOnlyExports, `${label}.conformanceOnlyExports`, true),
        ),
        provenance: readProvenance(record.provenance, `${label}.provenance`),
        licenses: Object.freeze(readFilePins(record.licenses, `${label}.licenses`)),
    })
}

function readPackageAsset(
    record: Record<string, unknown>,
    label: string,
    assetId: string,
    sha256: string,
): QualifiedPackageAsset {
    rejectForeignFields(record, label, "package")
    const packageVersion = requireText(record.packageVersion, `${label}.packageVersion`)
    if (!EXACT_VERSION_PATTERN.test(packageVersion)) {
        invalid(`${label}.packageVersion must be an exact version, got ${JSON.stringify(packageVersion)}`)
    }
    const pinnedFiles = readFilePins(record.pinnedFiles, `${label}.pinnedFiles`)
    const license = requireRecord(record.license, `${label}.license`)
    // NULL IS A REAL STATE, not an omission. `tiktoken@1.0.22` publishes no licence file in its
    // tarball at all (measured in a clean `npm ci` tree), so there is no pinned file to name. The
    // obligation MOVES rather than lapsing: `licenses` below must then pin the text ICM ships.
    const licenseFile =
        license.file === null ? null : requireText(license.file, `${label}.license.file`)
    // The licence names a pinned file rather than repeating its digest, so the two cannot disagree.
    if (licenseFile !== null && !pinnedFiles.some((pin) => pin.file === licenseFile)) {
        invalid(`${label}.license.file ${JSON.stringify(licenseFile)} names no pinned file`)
    }
    // Allowed to be empty, unlike a WebAssembly asset's: a dependency whose own tree carries its
    // licence needs no shipped copy. What is NOT allowed is neither.
    const licenseEntries = requireArray(record.licenses, `${label}.licenses`)
    const licenses =
        licenseEntries.length === 0 ? [] : readFilePins(record.licenses, `${label}.licenses`)
    if (licenseFile === null && licenses.length === 0) {
        invalid(
            `${label} pins no licence text: its installed tree carries none, so ${label}.licenses must pin the copy ICM ships`,
        )
    }
    const vocabularyFile = requireRelativePath(record.file, `${label}.file`)
    if (pinnedFiles.some((pin) => pin.file === vocabularyFile)) {
        // Kept apart deliberately: the vocabulary is verified once against the installed tree and
        // proved functionally by the reference plans, so a second home for its digest is the exact
        // duplication this inventory exists to remove.
        invalid(`${label}.file ${JSON.stringify(vocabularyFile)} must not repeat in pinnedFiles`)
    }
    // Every path this asset resolves inside ONE installed tree, checked as a set. The exact repeat
    // above names its own defect precisely; this catches the case-only pair, which on a filesystem
    // that does not distinguish them is the same file verified twice under two identities.
    requireDistinctPaths(
        [...pinnedFiles.map((pin) => pin.file), vocabularyFile],
        `${label} installed files`,
    )
    return Object.freeze({
        assetId,
        kind: "package" as const,
        packageName: requireText(record.packageName, `${label}.packageName`),
        packageVersion,
        entry: requireText(record.entry, `${label}.entry`),
        file: vocabularyFile,
        bytes: requireByteCount(record.bytes, `${label}.bytes`),
        sha256,
        pinnedFiles: Object.freeze(pinnedFiles),
        license: Object.freeze({
            spdxId: requireText(license.spdxId, `${label}.license.spdxId`),
            file: licenseFile,
        }),
        licenses: Object.freeze(licenses),
        provenance: readPackageProvenance(record.provenance, `${label}.provenance`),
    })
}

function readVocabularyAsset(
    record: Record<string, unknown>,
    label: string,
    assetId: string,
    sha256: string,
): QualifiedVocabularyAsset {
    rejectForeignFields(record, label, "vocabulary")
    const file = requireRelativePath(record.file, `${label}.file`)
    const bytes = requireByteCount(record.bytes, `${label}.bytes`)
    const ruleId = requireText(record.ruleId, `${label}.ruleId`)
    const loaderAssetId = requireText(record.loaderAssetId, `${label}.loaderAssetId`)
    // Allowed to be empty: a rule whose whole vocabulary is one file has no auxiliary bytes, and
    // Kimi K3 is exactly that case — its adapter reads the ranks alone, while its pattern and the
    // official 256-special map are transcribed into the adapter and bound by `ruleId`. Pinning its
    // `tokenizer_config.json` here would declare a file nothing reads, which is the invented-field
    // defect `rejectForeignFields` exists to catch one level up. The three JSON profiles each carry
    // a tokenizer configuration their loader genuinely loads.
    const dataFileEntries = requireArray(record.dataFiles, `${label}.dataFiles`)
    const dataFiles =
        dataFileEntries.length === 0 ? [] : readFilePins(record.dataFiles, `${label}.dataFiles`)
    // The primary vocabulary is the asset's own pin; repeating it in `dataFiles` would be a second
    // home for one digest — the duplication this inventory exists to remove.
    if (dataFiles.some((pin) => pin.file === file)) {
        invalid(`${label}.file ${JSON.stringify(file)} must not repeat in dataFiles`)
    }
    // DELIBERATELY OUTSIDE THE CLOSURE DIGEST BELOW. The manifest is DERIVED from the closure, so
    // hashing it into the identity the manifest describes would be circular. It is still a path this
    // asset ships, so it belongs to the destination-collision set.
    const manifestFile = requireRelativePath(record.manifestFile, `${label}.manifestFile`)
    requireDistinctPaths(
        [file, ...dataFiles.map((pin) => pin.file), manifestFile],
        `${label} shipped files`,
    )
    const declaredClosure = requireDigest(record.closureSha256, `${label}.closureSha256`)
    const computedClosure = vocabularyClosureDigest({
        ruleId,
        file,
        bytes,
        sha256,
        dataFiles,
        loaderAssetId,
    })
    // RECOMPUTED, NOT COMPARED TO ITSELF. The declared digest is checked against one derived here
    // from the inventory's own fields, so an author who edits `loaderAssetId`, a `dataFiles` pin or
    // `ruleId` without recomputing fails HERE rather than silently keeping the old identity. An
    // inventory whose `closureSha256` and `assetId` merely agree with each other still fails: the
    // recompute is the gate, not their agreement.
    if (declaredClosure !== computedClosure) {
        invalid(
            `${label}.closureSha256 does not match the closure it describes: declared ${declaredClosure}, computed ${computedClosure}`,
        )
    }
    const source = requireRecord(record.source, `${label}.source`)
    return Object.freeze({
        assetId,
        kind: "vocabulary" as const,
        ruleId,
        file,
        bytes,
        sha256,
        dataFiles: Object.freeze(dataFiles),
        loaderAssetId,
        manifestFile,
        manifestSchemaVersion: requireText(
            record.manifestSchemaVersion,
            `${label}.manifestSchemaVersion`,
        ),
        closureSha256: computedClosure,
        source: Object.freeze({
            repository: requireText(source.repository, `${label}.source.repository`),
            revision: requireText(source.revision, `${label}.source.revision`),
            evidenceRef: requireText(source.evidenceRef, `${label}.source.evidenceRef`),
        }),
        licenses: Object.freeze(readFilePins(record.licenses, `${label}.licenses`)),
    })
}

function readAsset(value: unknown, index: number): QualifiedAsset {
    const label = `assets[${index}]`
    const record = requireRecord(value, label)
    const kind = requireText(record.kind, `${label}.kind`)
    const sha256 = requireDigest(record.sha256, `${label}.sha256`)
    const assetId = requireText(record.assetId, `${label}.assetId`)
    // THE MINTING RULE, MADE MECHANICAL (EP-D-ii). A dependency id that encodes its own governing
    // digest cannot name one thing while pinning another: changing the bytes necessarily changes
    // the id, so a mutated asset under a reused dependency key is unwritable rather than discouraged.
    //
    // For `wasm` and `package` the governing digest is the asset's own primary bytes — the artifact,
    // and the vocabulary module whose bytes determine the rule, respectively.
    //
    // A `vocabulary` mints from its CLOSURE instead, and checks that inside its own reader, because
    // its rule is determined by more than one file: the loader it executes through and its auxiliary
    // configuration are as count-determining as the vocabulary itself. Minting from the primary
    // digest alone would leave those outside the identity and admit a different rule under an
    // unchanged descriptor.
    if (kind === "wasm" || kind === "package") {
        if (assetId !== `${kind}-sha256:${sha256}`) {
            invalid(`${label}.assetId must be ${JSON.stringify(`${kind}-sha256:${sha256}`)}`)
        }
    }
    // CLOSED, not open. An unrecognized kind previously produced an asset with every WASM field
    // missing-but-required, so it failed with a misleading message about `manifestFile` instead of
    // naming the real defect.
    if (kind === "wasm") return readWasmAsset(record, label, assetId, sha256)
    if (kind === "package") return readPackageAsset(record, label, assetId, sha256)
    if (kind === "vocabulary") {
        const asset = readVocabularyAsset(record, label, assetId, sha256)
        if (assetId !== `vocabulary-sha256:${asset.closureSha256}`) {
            invalid(
                `${label}.assetId must be ${JSON.stringify(`vocabulary-sha256:${asset.closureSha256}`)}`,
            )
        }
        return asset
    }
    return invalid(
        `${label}.kind must be "wasm", "package" or "vocabulary", got ${JSON.stringify(kind)}`,
    )
}

function readProfile(
    value: unknown,
    index: number,
    assetKinds: ReadonlyMap<string, QualifiedAsset["kind"]>,
): QualifiedProfile {
    const label = `profiles[${index}]`
    const record = requireRecord(value, label)
    const assetId = requireText(record.assetId, `${label}.assetId`)
    const kind = assetKinds.get(assetId)
    if (kind === undefined) invalid(`${label}.assetId names no registered asset`)
    const base = {
        profileId: requireText(record.profileId, `${label}.profileId`),
        algorithmRevision: requireText(record.algorithmRevision, `${label}.algorithmRevision`),
        assetId,
        evidenceRef: requireText(record.evidenceRef, `${label}.evidenceRef`),
    }
    if (kind === "package" || kind === "vocabulary") {
        // A non-WebAssembly profile carrying `family` is the invented-field defect in its other
        // direction: `family` selects a rule inside a WebAssembly `count` export, so here it would
        // be a number nothing reads — and a later reader could mistake it for a live selector.
        if (record.family !== undefined) {
            invalid(`${label} counts through a ${kind} asset and must not carry family`)
        }
        return kind === "package"
            ? Object.freeze({ ...base, kind: "package" as const })
            : Object.freeze({ ...base, kind: "vocabulary" as const })
    }
    const family = record.family
    if (!Number.isSafeInteger(family) || (family as number) < 0) {
        invalid(`${label}.family must be a non-negative safe integer`)
    }
    return Object.freeze({ ...base, kind: "wasm" as const, family: family as number })
}

export function parseQualifiedInventory(text: string): QualifiedInventory {
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch (cause) {
        throw new QualifiedInventoryError(
            `Qualified inventory ${INVENTORY_FILE} is not valid JSON`,
            cause,
        )
    }
    const record = requireRecord(parsed, "inventory")
    if (record.schemaVersion !== QUALIFIED_INVENTORY_SCHEMA_VERSION) {
        invalid(
            `schemaVersion must be ${JSON.stringify(QUALIFIED_INVENTORY_SCHEMA_VERSION)}, got ${JSON.stringify(record.schemaVersion)}`,
        )
    }
    const assetEntries = requireArray(record.assets, "assets")
    if (assetEntries.length === 0) invalid("assets must not be empty")
    const assets = assetEntries.map(readAsset)
    /** assetId -> kind, so a profile's discriminant is DERIVED from the asset it names. */
    const assetKinds = new Map<string, QualifiedAsset["kind"]>()
    for (const asset of assets) {
        if (assetKinds.has(asset.assetId)) invalid(`assets repeat ${JSON.stringify(asset.assetId)}`)
        assetKinds.set(asset.assetId, asset.kind)
    }
    const profileEntries = requireArray(record.profiles, "profiles")
    if (profileEntries.length === 0) invalid("profiles must not be empty")
    const profileIds = new Set<string>()
    const profiles = profileEntries.map((entry, index) => {
        const profile = readProfile(entry, index, assetKinds)
        if (profileIds.has(profile.profileId)) {
            invalid(`profiles repeat ${JSON.stringify(profile.profileId)}`)
        }
        profileIds.add(profile.profileId)
        return profile
    })
    // THE LOADER EDGE, RESOLVED HERE rather than at preparation. A vocabulary names the asset whose
    // module executes it; a dangling or wrong-kind reference is a registration defect that should
    // fail the build and construction, not surface as a puzzling runtime condition later.
    //
    // ⚠ CP-ctx-058 B-L1 WIDENED THIS FROM `package` TO `package | wasm`, AND THAT IS A REAL CHANGE
    // TO WHAT THIS INVENTORY ACCEPTS — flagged for ratification rather than slipped in.
    //
    // The `package` restriction was an artifact of Phase B's FIRST form, where every vocabulary was
    // executed by an npm tokenizer (`@huggingface/tokenizers`, `tiktoken`). The user withdrew that
    // form on measured memory (130-410 MiB resident per model) and its replacement is a compiled
    // WASM core reading an offline-packed table. That core is a SHIPPED ARTIFACT, not an installed
    // dependency, so under the original predicate no compact-core vocabulary could be registered at
    // all. There is no schema-neutral encoding: `loaderAssetId` is required, non-empty, inside the
    // closure digest, and previously had to resolve to a `package`; and a `wasm` asset carrying no
    // profile is legal ONLY as a live vocabulary's loader (the liveness arm just below), which is
    // exactly what the engine is.
    //
    // WHAT DID NOT CHANGE, which is why this is a widening and not a new schema: the field set, the
    // closure-digest identity rule (`loaderAssetId` was always hashed as a string), the liveness
    // arm, the shipped-closure partition, and the copier. Every document valid before remains valid.
    // The field's stated meaning — "the asset whose module executes this vocabulary" — is satisfied
    // by a wasm engine exactly; only the accident of which kinds existed made it read as "package".
    //
    // The alternative, deliberately not taken here: bump `schemaVersion` to `-v3`. Declined because
    // the document SHAPE is unchanged and the version string has exactly one producer and two
    // in-repo readers that move together, so a bump would buy churn rather than safety. If a future
    // reader ever lives outside this repository, that calculus inverts and the bump is owed.
    for (const asset of assets) {
        if (asset.kind !== "vocabulary") continue
        const loaderKind = assetKinds.get(asset.loaderAssetId)
        if (loaderKind === undefined) {
            invalid(
                `asset ${asset.assetId} names loaderAssetId ${JSON.stringify(asset.loaderAssetId)}, which is not a registered asset`,
            )
        }
        if (loaderKind !== "package" && loaderKind !== "wasm") {
            invalid(
                `asset ${asset.assetId} names loaderAssetId ${JSON.stringify(asset.loaderAssetId)}, which is kind ${JSON.stringify(loaderKind)} rather than a package dependency or a shipped wasm engine`,
            )
        }
    }
    // LIVENESS. An asset earns its place by being counted through: DIRECTLY by a profile, or as the
    // loader a live vocabulary executes through. The second arm is what makes a loader-only package
    // asset legal at all — no profile references `tiktoken` or `@huggingface/tokenizers` directly,
    // because profiles reference the vocabulary whose rule those modules run.
    //
    // Anything else is unverifiable weight whose failure no admission outcome could report, which is
    // why the build gate refuses an unprofiled asset for the same reason.
    const profiledAssets = new Set(profiles.map((profile) => profile.assetId))
    const liveAssets = new Set(profiledAssets)
    for (const asset of assets) {
        if (asset.kind === "vocabulary" && profiledAssets.has(asset.assetId)) {
            liveAssets.add(asset.loaderAssetId)
        }
    }
    for (const asset of assets) {
        if (!liveAssets.has(asset.assetId)) {
            invalid(
                `asset ${asset.assetId} carries no profile and is no live vocabulary's loader; an asset nothing counts through must not ship`,
            )
        }
    }
    // THE SHIPPED CLOSURE, AS A SET. Every packed path lands in ONE `assets/` directory, so two
    // assets naming one destination is a build that publishes whichever byte arrived last. A package
    // dependency contributes nothing here: it is verified in its installed tree and packs nothing.
    requireDistinctPaths(
        assets.flatMap((asset) => {
            if (asset.kind === "package") return []
            if (asset.kind === "vocabulary") {
                return [asset.file, ...asset.dataFiles.map((pin) => pin.file), asset.manifestFile]
            }
            return [asset.file, asset.manifestFile]
        }),
        "the shipped asset closure",
    )
    // THE LICENCE UNION is a union on purpose: two artifacts built from one vendored crate set SHARE
    // those files rather than each owning a private copy, so an exact repeat is expected and must
    // agree on its pins. What is refused is a second SPELLING of one destination, and one name
    // pinned two ways — the copier refuses both, and a gate that admits what its consumer rejects
    // moves the failure from the build to the first session.
    const licensePins = new Map<string, QualifiedFilePin>()
    const licenseSpellings = new Map<string, string>()
    for (const asset of assets) {
        for (const pin of asset.licenses) {
            const spelled = licenseSpellings.get(pin.file.toLowerCase())
            if (spelled !== undefined && spelled !== pin.file) {
                invalid(
                    `assets name both ${JSON.stringify(spelled)} and ${JSON.stringify(pin.file)} as licence files, which collide on a case-insensitive filesystem`,
                )
            }
            licenseSpellings.set(pin.file.toLowerCase(), pin.file)
            const existing = licensePins.get(pin.file)
            if (
                existing !== undefined &&
                (existing.bytes !== pin.bytes || existing.sha256 !== pin.sha256)
            ) {
                invalid(`assets disagree about license ${JSON.stringify(pin.file)}`)
            }
            licensePins.set(pin.file, pin)
        }
    }
    return Object.freeze({
        schemaVersion: QUALIFIED_INVENTORY_SCHEMA_VERSION,
        assets: Object.freeze(assets),
        profiles: Object.freeze(profiles),
    })
}

/** The checked-in inventory, read once per process from this module's own directory. */
export const QUALIFIED_INVENTORY: QualifiedInventory = (() => {
    const location = new URL(`./${INVENTORY_FILE}`, import.meta.url)
    let text: string
    try {
        text = readFileSync(location, "utf8")
    } catch (cause) {
        throw new QualifiedInventoryError(
            `Cannot read the checked-in qualified inventory at ${location.href}; reinstall or rebuild ICM`,
            cause,
        )
    }
    return parseQualifiedInventory(text)
})()

export function qualifiedAsset(assetId: string): QualifiedAsset {
    const asset = QUALIFIED_INVENTORY.assets.find((entry) => entry.assetId === assetId)
    if (asset === undefined) {
        throw new QualifiedInventoryError(
            `Qualified inventory has no asset ${JSON.stringify(assetId)}`,
        )
    }
    return asset
}

export function qualifiedProfile(profileId: string): QualifiedProfile {
    const profile = QUALIFIED_INVENTORY.profiles.find((entry) => entry.profileId === profileId)
    if (profile === undefined) {
        throw new QualifiedInventoryError(
            `Qualified inventory has no profile ${JSON.stringify(profileId)}`,
        )
    }
    return profile
}

/** Every profile that counts through one artifact — the facades one preparation makes usable. */
export function qualifiedProfilesForAsset(assetId: string): readonly QualifiedProfile[] {
    return Object.freeze(QUALIFIED_INVENTORY.profiles.filter((entry) => entry.assetId === assetId))
}

/**
 * NARROWING ACCESSORS — the invariant lives in the type signature, not in a comment.
 *
 * `wasm-asset-engine.ts` must never be handed a package asset, and the WASM `count(ptr, len, family)`
 * binding must never be handed a profile with no family. Stating that as a rule to remember is how
 * this portfolio's recurring defect is written; taking a NARROWED type instead makes the wrong call
 * fail at compile time, because the fields the wrong implementation would need are absent from the
 * parameter (SAMS `context-management:1048` technique 1).
 */
export function qualifiedWasmAsset(assetId: string): QualifiedWasmAsset {
    const asset = qualifiedAsset(assetId)
    if (asset.kind !== "wasm") {
        throw new QualifiedInventoryError(
            `Qualified inventory asset ${JSON.stringify(assetId)} is kind ${JSON.stringify(asset.kind)}, not a WebAssembly artifact`,
        )
    }
    return asset
}

export function qualifiedPackageAsset(assetId: string): QualifiedPackageAsset {
    const asset = qualifiedAsset(assetId)
    if (asset.kind !== "package") {
        throw new QualifiedInventoryError(
            `Qualified inventory asset ${JSON.stringify(assetId)} is kind ${JSON.stringify(asset.kind)}, not a package dependency`,
        )
    }
    return asset
}

export function qualifiedWasmProfile(profileId: string): QualifiedWasmProfile {
    const profile = qualifiedProfile(profileId)
    if (profile.kind !== "wasm") {
        throw new QualifiedInventoryError(
            `Qualified inventory profile ${JSON.stringify(profileId)} counts through a ${profile.kind} asset and has no WebAssembly family`,
        )
    }
    return profile
}

export function qualifiedPackageProfile(profileId: string): QualifiedPackageProfile {
    const profile = qualifiedProfile(profileId)
    if (profile.kind !== "package") {
        throw new QualifiedInventoryError(
            `Qualified inventory profile ${JSON.stringify(profileId)} counts through a ${profile.kind} asset, not a package dependency`,
        )
    }
    return profile
}

export function qualifiedVocabularyAsset(assetId: string): QualifiedVocabularyAsset {
    const asset = qualifiedAsset(assetId)
    if (asset.kind !== "vocabulary") {
        throw new QualifiedInventoryError(
            `Qualified inventory asset ${JSON.stringify(assetId)} is kind ${JSON.stringify(asset.kind)}, not a vendored vocabulary`,
        )
    }
    return asset
}

export function qualifiedVocabularyProfile(profileId: string): QualifiedVocabularyProfile {
    const profile = qualifiedProfile(profileId)
    if (profile.kind !== "vocabulary") {
        throw new QualifiedInventoryError(
            `Qualified inventory profile ${JSON.stringify(profileId)} counts through a ${profile.kind} asset, not a vendored vocabulary`,
        )
    }
    return profile
}

/**
 * The dependency a vocabulary executes through — an npm `package`, or a shipped `wasm` engine.
 *
 * THE POINT OF THIS ACCESSOR IS THAT AN ADAPTER CANNOT HAND-ROLL THE LOOKUP. An adapter must verify
 * AND execute the same loader, so it takes both from this one resolved asset — never from a module
 * specifier or a filename written as a source literal beside it. Two independent expressions of
 * "which backend" is exactly how an inventory comes to verify one loader while the count is produced
 * by another; the o200k precedent has that shape today, hard-coding its import at module scope while
 * `entry` serves only diagnostics.
 *
 * Returns the UNION deliberately, so callers must discriminate on `kind` rather than receive a
 * silently-narrowed type. A compact-core adapter wants the wasm arm; a package adapter wants the
 * other; neither should be able to reach the wrong one without saying so.
 *
 * Total by construction: `parseQualifiedInventory` has already established that every vocabulary's
 * `loaderAssetId` resolves to a registered `package` or `wasm` asset, so this cannot fail on a
 * parsed inventory.
 */
export function qualifiedVocabularyLoader(
    assetId: string,
): QualifiedPackageAsset | QualifiedWasmAsset {
    const loaderId = qualifiedVocabularyAsset(assetId).loaderAssetId
    const loader = qualifiedAsset(loaderId)
    if (loader.kind === "package" || loader.kind === "wasm") return loader
    /* c8 ignore next 3 -- unreachable: the loader edge admits only `package` and `wasm`. */
    throw new QualifiedInventoryError(
        `Qualified inventory asset ${JSON.stringify(loaderId)} is kind ${JSON.stringify(loader.kind)}, which cannot execute a vocabulary`,
    )
}

/**
 * The immutable descriptor triple a profile is registered and admitted under.
 *
 * Single-homed here rather than in a loader, because it is profile IDENTITY and both the WebAssembly
 * engine and the package profile need exactly the same derivation. A second copy would be two
 * agreeing sources for the one thing this inventory exists to make unambiguous.
 */
export function qualifiedProfileDescriptor(profileId: string): {
    readonly profileId: string
    readonly algorithmRevision: string
    readonly assetId: string
} {
    const profile = qualifiedProfile(profileId)
    return Object.freeze({
        profileId: profile.profileId,
        algorithmRevision: profile.algorithmRevision,
        assetId: profile.assetId,
    })
}

/**
 * The runtime manifest an asset's shipped `<manifestFile>` must equal.
 *
 * Derived here so the shipped manifest is CHECKED against the inventory rather than trusted, and so
 * the loader and the copier cannot drift about what "matching" means.
 */
export function expectedRuntimeManifest(assetId: string): unknown {
    // WASM-ONLY, and the narrowing is the point. A package dependency ships no manifest beside
    // itself — its own `package.json` is its manifest and is verified by digest — so deriving an
    // "expected manifest" for one would produce a shape describing a file that never exists.
    const asset = qualifiedWasmAsset(assetId)
    const profiles = qualifiedProfilesForAsset(assetId).filter(
        // Total by derivation: `kind` comes FROM this asset, so every profile on a wasm asset is a
        // wasm profile. The filter is what narrows the type; it is not a guard against a real case.
        (entry): entry is QualifiedWasmProfile => entry.kind === "wasm",
    )
    // AN ENGINE SHARED BY VOCABULARIES CARRIES NO PROFILE OF ITS OWN, and that is legal — the
    // liveness arm in `parseQualifiedInventory` has said so since the `vocabulary` kind existed
    // ("carries no profile AND is no live vocabulary's loader"). CP-ctx-058 B-L1 made the case real:
    // the compact core's engine is a `wasm` asset that every Phase-B vocabulary executes through,
    // counted through indirectly rather than directly.
    //
    // This guard predates that and tested only the first half, so it would have refused a manifest
    // for an artifact the parser and the copier both accept — three derivations of one rule, two
    // agreeing and one not. Nothing calls it on that path today (its only production consumer is
    // `wasm-asset-engine.ts`, which loads profiled assets), so this is a latent divergence rather
    // than a live defect; it is corrected here because a later landing would otherwise meet it as a
    // puzzling throw, and because a rule stated three ways must be stated the same way each time.
    const isLiveVocabularyLoader = QUALIFIED_INVENTORY.assets.some(
        (entry) => entry.kind === "vocabulary" && entry.loaderAssetId === assetId,
    )
    if (profiles.length === 0 && !isLiveVocabularyLoader) {
        throw new QualifiedInventoryError(
            `Qualified inventory asset ${assetId} carries no profile and is no live vocabulary's loader; an artifact nothing counts through must not ship`,
        )
    }
    // CP-ctx-058 A2 — the manifest describes ONE ASSET and the N PROFILES that count through it.
    // The v1 shape put a single profile and its family inside `runtime`, which could not express
    // two facades over one artifact; v2 separates the two levels exactly as the inventory does, so
    // adding the Sonnet facade is a data change rather than another schema.
    return {
        schemaVersion: asset.manifestSchemaVersion,
        asset: {
            assetId: asset.assetId,
            kind: asset.kind,
            artifact: asset.file,
            bytes: asset.bytes,
            sha256: asset.sha256,
            imports: asset.imports,
            requiredExports: asset.requiredExports,
            conformanceOnlyExports: asset.conformanceOnlyExports,
        },
        profiles: profiles.map((profile) => ({
            profileId: profile.profileId,
            algorithmRevision: profile.algorithmRevision,
            family: profile.family,
        })),
        provenance: asset.provenance,
        licenses: asset.licenses,
    }
}

/**
 * The runtime manifest a VOCABULARY asset's shipped `<manifestFile>` must equal.
 *
 * Separate from `expectedRuntimeManifest` rather than generalized with it, because the two describe
 * different things and a merged shape would carry fields that are empty for one kind: a WebAssembly
 * artifact's manifest is about an ABI (imports, required exports, a family selector), and a
 * vocabulary's is about a CLOSURE (the rule, the auxiliary bytes, the loader it executes through).
 * Folding them together would reintroduce exactly the invented-field defect `rejectForeignFields`
 * exists to catch, one level up.
 *
 * It restates the closure so the shipped manifest is self-describing to a reviewer — and it remains
 * data CHECKED against this inventory, never authority: the inventory mints `assetId` from a digest
 * it recomputes itself, so a shipped manifest can never nominate the identity that verifies it.
 */
export function expectedVocabularyManifest(assetId: string): unknown {
    const asset = qualifiedVocabularyAsset(assetId)
    const profiles = qualifiedProfilesForAsset(assetId).filter(
        // Total by derivation: `kind` comes FROM this asset, so every profile on a vocabulary asset
        // is a vocabulary profile. The filter narrows the type; it is not a guard against a real case.
        (entry): entry is QualifiedVocabularyProfile => entry.kind === "vocabulary",
    )
    if (profiles.length === 0) {
        throw new QualifiedInventoryError(
            `Qualified inventory asset ${assetId} carries no profile; a vocabulary nothing counts through must not ship`,
        )
    }
    return {
        schemaVersion: asset.manifestSchemaVersion,
        asset: {
            assetId: asset.assetId,
            kind: asset.kind,
            ruleId: asset.ruleId,
            vocabulary: asset.file,
            bytes: asset.bytes,
            sha256: asset.sha256,
            dataFiles: asset.dataFiles,
            loaderAssetId: asset.loaderAssetId,
            closureSha256: asset.closureSha256,
        },
        profiles: profiles.map((profile) => ({
            profileId: profile.profileId,
            algorithmRevision: profile.algorithmRevision,
        })),
        source: asset.source,
        licenses: asset.licenses,
    }
}

/** Key-sorted JSON, so two structurally equal manifests compare equal regardless of key order. */
export function canonicalJson(value: unknown): string {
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
