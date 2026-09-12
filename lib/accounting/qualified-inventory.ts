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

export interface QualifiedLicensePin {
    readonly file: string
    readonly bytes: number
    readonly sha256: string
}

export interface QualifiedProvenance {
    readonly candidateId: string
    readonly candidateRepositoryCommit: string
    readonly candidateManifestSha256: string
    readonly sourcePath: string
    readonly evidenceRef: string
}

export interface QualifiedAsset {
    readonly assetId: string
    readonly kind: string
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

export interface QualifiedProfile {
    readonly profileId: string
    readonly algorithmRevision: string
    readonly assetId: string
    readonly family: number
    readonly evidenceRef: string
}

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

function readLicensePins(value: unknown, label: string): QualifiedLicensePin[] {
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

function readAsset(value: unknown, index: number): QualifiedAsset {
    const label = `assets[${index}]`
    const record = requireRecord(value, label)
    const kind = requireText(record.kind, `${label}.kind`)
    const sha256 = requireDigest(record.sha256, `${label}.sha256`)
    const assetId = requireText(record.assetId, `${label}.assetId`)
    // THE MINTING RULE, MADE MECHANICAL (EP-D-ii). A dependency id that encodes its own artifact
    // digest cannot name one artifact while pinning another: changing the bytes necessarily changes
    // the id, so a mutated asset under a reused dependency key is unwritable rather than discouraged.
    if (assetId !== `${kind}-sha256:${sha256}`) {
        invalid(`${label}.assetId must be ${JSON.stringify(`${kind}-sha256:${sha256}`)}`)
    }
    return Object.freeze({
        assetId,
        kind,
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
        licenses: Object.freeze(readLicensePins(record.licenses, `${label}.licenses`)),
    })
}

function readProfile(
    value: unknown,
    index: number,
    assetIds: ReadonlySet<string>,
): QualifiedProfile {
    const label = `profiles[${index}]`
    const record = requireRecord(value, label)
    const assetId = requireText(record.assetId, `${label}.assetId`)
    if (!assetIds.has(assetId)) invalid(`${label}.assetId names no registered asset`)
    const family = record.family
    if (!Number.isSafeInteger(family) || (family as number) < 0) {
        invalid(`${label}.family must be a non-negative safe integer`)
    }
    return Object.freeze({
        profileId: requireText(record.profileId, `${label}.profileId`),
        algorithmRevision: requireText(record.algorithmRevision, `${label}.algorithmRevision`),
        assetId,
        family: family as number,
        evidenceRef: requireText(record.evidenceRef, `${label}.evidenceRef`),
    })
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
    const assetIds = new Set<string>()
    for (const asset of assets) {
        if (assetIds.has(asset.assetId)) invalid(`assets repeat ${JSON.stringify(asset.assetId)}`)
        assetIds.add(asset.assetId)
    }
    const profileEntries = requireArray(record.profiles, "profiles")
    if (profileEntries.length === 0) invalid("profiles must not be empty")
    const profileIds = new Set<string>()
    const profiles = profileEntries.map((entry, index) => {
        const profile = readProfile(entry, index, assetIds)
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
 * The runtime manifest an asset's shipped `<manifestFile>` must equal.
 *
 * Derived here so the shipped manifest is CHECKED against the inventory rather than trusted, and so
 * the loader and the copier cannot drift about what "matching" means.
 */
export function expectedRuntimeManifest(assetId: string): unknown {
    const asset = qualifiedAsset(assetId)
    const profiles = qualifiedProfilesForAsset(assetId)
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
