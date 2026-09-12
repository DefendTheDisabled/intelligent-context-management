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

export const QUALIFIED_INVENTORY_SCHEMA_VERSION = "cp-ctx-058:qualified-inventory-v1"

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
    /** Names which pinned file carries the licence; its digest is single-homed in `pinnedFiles`. */
    readonly license: { readonly spdxId: string; readonly file: string }
    readonly provenance: QualifiedPackageProvenance
}

export type QualifiedAsset = QualifiedWasmAsset | QualifiedPackageAsset

interface QualifiedProfileBase {
    readonly profileId: string
    readonly algorithmRevision: string
    readonly assetId: string
    readonly evidenceRef: string
}

export interface QualifiedWasmProfile extends QualifiedProfileBase {
    readonly kind: "wasm"
    /** The `count(ptr, len, family)` rule selector. Meaningless for a package. */
    readonly family: number
}

export interface QualifiedPackageProfile extends QualifiedProfileBase {
    readonly kind: "package"
}

/**
 * A counting rule over an asset.
 *
 * `kind` IS DERIVED FROM THE REFERENCED ASSET, not restated in the JSON. A profile that declared
 * its own kind could disagree with the asset it names; deriving it makes that disagreement
 * unrepresentable, and gives consumers a discriminant that cannot drift from the thing it discriminates.
 */
export type QualifiedProfile = QualifiedWasmProfile | QualifiedPackageProfile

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
    const files = new Set<string>()
    return entries.map((entry, index) => {
        const record = requireRecord(entry, `${label}[${index}]`)
        const file = requireText(record.file, `${label}[${index}].file`)
        if (files.has(file)) invalid(`${label} repeats ${JSON.stringify(file)}`)
        files.add(file)
        return Object.freeze({
            file,
            bytes: requireByteCount(record.bytes, `${label}[${index}].bytes`),
            sha256: requireDigest(record.sha256, `${label}[${index}].sha256`),
        })
    })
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

/** Fields that belong to exactly one asset kind, so borrowing one is caught rather than ignored. */
const WASM_ONLY_FIELDS = [
    "manifestFile",
    "manifestSchemaVersion",
    "imports",
    "requiredExports",
    "conformanceOnlyExports",
    "licenses",
] as const
const PACKAGE_ONLY_FIELDS = [
    "packageName",
    "packageVersion",
    "entry",
    "pinnedFiles",
    "license",
] as const

function rejectForeignFields(
    record: Record<string, unknown>,
    label: string,
    kind: string,
    foreign: readonly string[],
): void {
    for (const field of foreign) {
        // A field with nothing to describe is worse than a missing one: it reads as a verified pin
        // while pinning nothing. `manifestFile` on a package would name a file that never ships.
        if (record[field] !== undefined) {
            invalid(`${label} is kind ${JSON.stringify(kind)} and must not carry ${field}`)
        }
    }
}

function readWasmAsset(
    record: Record<string, unknown>,
    label: string,
    assetId: string,
    sha256: string,
): QualifiedWasmAsset {
    rejectForeignFields(record, label, "wasm", PACKAGE_ONLY_FIELDS)
    return Object.freeze({
        assetId,
        kind: "wasm" as const,
        file: requireText(record.file, `${label}.file`),
        bytes: requireByteCount(record.bytes, `${label}.bytes`),
        sha256,
        manifestFile: requireText(record.manifestFile, `${label}.manifestFile`),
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
    rejectForeignFields(record, label, "package", WASM_ONLY_FIELDS)
    const packageVersion = requireText(record.packageVersion, `${label}.packageVersion`)
    if (!EXACT_VERSION_PATTERN.test(packageVersion)) {
        invalid(`${label}.packageVersion must be an exact version, got ${JSON.stringify(packageVersion)}`)
    }
    const pinnedFiles = readFilePins(record.pinnedFiles, `${label}.pinnedFiles`)
    const license = requireRecord(record.license, `${label}.license`)
    const licenseFile = requireText(license.file, `${label}.license.file`)
    // The licence names a pinned file rather than repeating its digest, so the two cannot disagree.
    if (!pinnedFiles.some((pin) => pin.file === licenseFile)) {
        invalid(`${label}.license.file ${JSON.stringify(licenseFile)} names no pinned file`)
    }
    const vocabularyFile = requireText(record.file, `${label}.file`)
    if (pinnedFiles.some((pin) => pin.file === vocabularyFile)) {
        // Kept apart deliberately: the vocabulary is verified once against the installed tree and
        // proved functionally by the reference plans, so a second home for its digest is the exact
        // duplication this inventory exists to remove.
        invalid(`${label}.file ${JSON.stringify(vocabularyFile)} must not repeat in pinnedFiles`)
    }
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
        provenance: readPackageProvenance(record.provenance, `${label}.provenance`),
    })
}

function readAsset(value: unknown, index: number): QualifiedAsset {
    const label = `assets[${index}]`
    const record = requireRecord(value, label)
    const kind = requireText(record.kind, `${label}.kind`)
    const sha256 = requireDigest(record.sha256, `${label}.sha256`)
    const assetId = requireText(record.assetId, `${label}.assetId`)
    // THE MINTING RULE, MADE MECHANICAL (EP-D-ii). A dependency id that encodes its own artifact
    // digest cannot name one artifact while pinning another: changing the bytes necessarily changes
    // the id, so a mutated asset under a reused dependency key is unwritable rather than discouraged.
    //
    // It holds UNCHANGED for a package, because the digest it mints from is the VOCABULARY module —
    // the bytes that determine the rule. A changed vocabulary mints a new dependency id for a
    // package exactly as changed artifact bytes do for WebAssembly.
    if (assetId !== `${kind}-sha256:${sha256}`) {
        invalid(`${label}.assetId must be ${JSON.stringify(`${kind}-sha256:${sha256}`)}`)
    }
    // CLOSED, not open. An unrecognized kind previously produced an asset with every WASM field
    // missing-but-required, so it failed with a misleading message about `manifestFile` instead of
    // naming the real defect.
    if (kind === "wasm") return readWasmAsset(record, label, assetId, sha256)
    if (kind === "package") return readPackageAsset(record, label, assetId, sha256)
    return invalid(`${label}.kind must be "wasm" or "package", got ${JSON.stringify(kind)}`)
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
    if (kind === "package") {
        // A package profile carrying `family` is the invented-WASM-field defect in its other
        // direction: `family` selects a rule inside a WebAssembly `count` export, so on a package it
        // would be a number nothing reads — and a later reader could mistake it for a live selector.
        if (record.family !== undefined) {
            invalid(`${label} counts through a package asset and must not carry family`)
        }
        return Object.freeze({ ...base, kind: "package" as const })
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
    if (profiles.length === 0) {
        throw new QualifiedInventoryError(
            `Qualified inventory asset ${assetId} carries no profile; an artifact nothing counts through must not ship`,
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
