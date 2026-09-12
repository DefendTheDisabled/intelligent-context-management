#!/usr/bin/env node

import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const PACKAGE_NAME = "@defendthedisabled/intelligent-context-management"

/**
 * CP-ctx-058 INV — the packed-asset check's ROOT OF TRUST is the checked-in inventory at
 * `lib/accounting/qualified-inventory.json`, not the manifest that ships beside the artifact.
 *
 * This script reads and validates that file itself rather than importing
 * `lib/accounting/qualified-inventory.ts`, and the independence is deliberate: a build-time gate
 * that verifies compiled output must not depend on compiled output, and two independent readers of
 * one file disagree loudly instead of drifting quietly. What INV removed is the duplicated DATA —
 * the artifact digest, profile identity, provenance, required ABI and six license hashes that this
 * file and the loader each used to hard-code.
 */
const INVENTORY_FILE = "qualified-inventory.json"
const INVENTORY_SCHEMA_VERSION = "cp-ctx-058:qualified-inventory-v1"
const SHA256_PATTERN = /^[0-9a-f]{64}$/

function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex")
}

function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
    if (value !== null && typeof value === "object") {
        return `{${Object.keys(value)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
            .join(",")}}`
    }
    return JSON.stringify(value)
}

function isContained(parent, child) {
    const relation = relative(parent, child)
    return (
        relation === "" ||
        (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
    )
}

async function requirePlainDirectory(path, label) {
    let stat
    try {
        stat = await lstat(path)
    } catch (error) {
        throw new Error(`${label} does not exist at ${path}`, { cause: error })
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`${label} must be a real directory, not a link: ${path}`)
    }
}

async function requireAbsent(path, label) {
    try {
        await lstat(path)
    } catch (error) {
        if (error && typeof error === "object" && error.code === "ENOENT") return
        throw error
    }
    throw new Error(`${label} already exists; refusing a stale or mismatched destination: ${path}`)
}

async function requireExactPlainFiles(path, expected, label) {
    const entries = await readdir(path, { withFileTypes: true })
    const names = entries.map((entry) => entry.name).sort()
    const expectedNames = [...expected].sort()
    if (
        entries.some((entry) => !entry.isFile() || entry.isSymbolicLink()) ||
        canonicalJson(names) !== canonicalJson(expectedNames)
    ) {
        throw new Error(
            `${label} must contain exactly ${expectedNames.join(", ")}; found ${names.join(", ") || "nothing"}`,
        )
    }
}

function inventoryInvalid(detail) {
    throw new Error(`Qualified inventory ${INVENTORY_FILE} is invalid: ${detail}`)
}

function inventoryText(value, label) {
    if (typeof value !== "string" || value.length === 0) {
        inventoryInvalid(`${label} must be a non-empty string`)
    }
    return value
}

function inventoryDigest(value, label) {
    const text = inventoryText(value, label)
    if (!SHA256_PATTERN.test(text)) inventoryInvalid(`${label} must be a lowercase hex sha256`)
    return text
}

function inventoryByteCount(value, label) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        inventoryInvalid(`${label} must be a positive safe integer`)
    }
    return value
}

function inventoryExports(value, label, allowEmpty) {
    if (!Array.isArray(value)) inventoryInvalid(`${label} must be an array`)
    if (!allowEmpty && value.length === 0) inventoryInvalid(`${label} must not be empty`)
    const names = new Set()
    return value.map((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            inventoryInvalid(`${label}[${index}] must be an object`)
        }
        const name = inventoryText(entry.name, `${label}[${index}].name`)
        if (names.has(name)) inventoryInvalid(`${label} repeats ${JSON.stringify(name)}`)
        names.add(name)
        return { name, kind: inventoryText(entry.kind, `${label}[${index}].kind`) }
    })
}

function inventoryLicenses(value, label) {
    if (!Array.isArray(value) || value.length === 0) {
        inventoryInvalid(`${label} must be a non-empty array`)
    }
    const files = new Set()
    return value.map((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            inventoryInvalid(`${label}[${index}] must be an object`)
        }
        const file = inventoryText(entry.file, `${label}[${index}].file`)
        if (files.has(file)) inventoryInvalid(`${label} repeats ${JSON.stringify(file)}`)
        files.add(file)
        return {
            file,
            bytes: inventoryByteCount(entry.bytes, `${label}[${index}].bytes`),
            sha256: inventoryDigest(entry.sha256, `${label}[${index}].sha256`),
        }
    })
}

function inventoryProvenance(value, label) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        inventoryInvalid(`${label} must be an object`)
    }
    return {
        candidateId: inventoryText(value.candidateId, `${label}.candidateId`),
        candidateRepositoryCommit: inventoryText(
            value.candidateRepositoryCommit,
            `${label}.candidateRepositoryCommit`,
        ),
        candidateManifestSha256: inventoryDigest(
            value.candidateManifestSha256,
            `${label}.candidateManifestSha256`,
        ),
        sourcePath: inventoryText(value.sourcePath, `${label}.sourcePath`),
        evidenceRef: inventoryText(value.evidenceRef, `${label}.evidenceRef`),
    }
}

/** Exactly one version, never a range: a range lets a consumer install a different counting rule. */
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

const WASM_ONLY_FIELDS = [
    "manifestFile",
    "manifestSchemaVersion",
    "imports",
    "requiredExports",
    "conformanceOnlyExports",
    "licenses",
]
const PACKAGE_ONLY_FIELDS = ["packageName", "packageVersion", "entry", "pinnedFiles", "license"]

/** Mirrors `qualified-inventory.ts`: a field belonging to the other kind is a registration defect. */
function rejectForeignFields(entry, label, kind) {
    const foreign = kind === "package" ? WASM_ONLY_FIELDS : PACKAGE_ONLY_FIELDS
    for (const field of foreign) {
        if (entry[field] !== undefined) {
            inventoryInvalid(`${label} is kind ${JSON.stringify(kind)} and must not carry ${field}`)
        }
    }
}

function inventoryPackageProvenance(value, label) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        inventoryInvalid(`${label} must be an object`)
    }
    const integrity = inventoryText(value.integrity, `${label}.integrity`)
    // A subresource-integrity string (`sha512-<base64>`), not a bare hex digest.
    if (!/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
        inventoryInvalid(
            `${label}.integrity must be a subresource-integrity string, got ${JSON.stringify(integrity)}`,
        )
    }
    return {
        registry: inventoryText(value.registry, `${label}.registry`),
        resolved: inventoryText(value.resolved, `${label}.resolved`),
        integrity,
        evidenceRef: inventoryText(value.evidenceRef, `${label}.evidenceRef`),
    }
}

/**
 * Read the checked-in inventory and return the one asset this package ships, its profiles, and the
 * runtime manifest those together REQUIRE the shipped `<manifestFile>` to equal.
 */
async function readAndValidateInventory(path) {
    let inventory
    try {
        inventory = JSON.parse(await readFile(path, "utf8"))
    } catch (error) {
        throw new Error(`Qualified inventory is not readable JSON: ${path}`, { cause: error })
    }
    if (inventory === null || typeof inventory !== "object" || Array.isArray(inventory)) {
        inventoryInvalid("inventory must be an object")
    }
    if (inventory.schemaVersion !== INVENTORY_SCHEMA_VERSION) {
        inventoryInvalid(
            `schemaVersion must be ${JSON.stringify(INVENTORY_SCHEMA_VERSION)}, got ${JSON.stringify(inventory.schemaVersion)}`,
        )
    }
    if (!Array.isArray(inventory.assets) || inventory.assets.length === 0) {
        inventoryInvalid("assets must be a non-empty array")
    }
    if (!Array.isArray(inventory.profiles) || inventory.profiles.length === 0) {
        inventoryInvalid("profiles must be a non-empty array")
    }

    const assets = inventory.assets.map((entry, index) => {
        const label = `assets[${index}]`
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            inventoryInvalid(`${label} must be an object`)
        }
        const kind = inventoryText(entry.kind, `${label}.kind`)
        const sha256 = inventoryDigest(entry.sha256, `${label}.sha256`)
        const assetId = inventoryText(entry.assetId, `${label}.assetId`)
        // The minting rule: a dependency id encodes its own artifact digest, so it cannot name one
        // artifact while pinning another. It holds unchanged for a package, where the digest is over
        // the VOCABULARY MODULE — the bytes that determine the counting rule.
        if (assetId !== `${kind}-sha256:${sha256}`) {
            inventoryInvalid(
                `${label}.assetId must be ${JSON.stringify(`${kind}-sha256:${sha256}`)}`,
            )
        }
        // CP-ctx-058 A3 — the SAME kind discrimination the compiled reader applies
        // (`qualified-inventory.ts`). F-G's lesson generalized: when this gate and its consumer
        // disagree about what a valid inventory is, the failure moves from the build to the first
        // session. A package asset has no shipped artifact, no manifest beside it and no WebAssembly
        // ABI, so borrowing those fields would pin nothing while reading as verified.
        rejectForeignFields(entry, label, kind)
        if (kind === "package") {
            const packageVersion = inventoryText(entry.packageVersion, `${label}.packageVersion`)
            if (!EXACT_VERSION_PATTERN.test(packageVersion)) {
                inventoryInvalid(
                    `${label}.packageVersion must be an exact version, got ${JSON.stringify(packageVersion)}`,
                )
            }
            const pinnedFiles = inventoryLicenses(entry.pinnedFiles, `${label}.pinnedFiles`)
            const license =
                entry.license === null ||
                typeof entry.license !== "object" ||
                Array.isArray(entry.license)
                    ? inventoryInvalid(`${label}.license must be an object`)
                    : entry.license
            const licenseFile = inventoryText(license.file, `${label}.license.file`)
            if (!pinnedFiles.some((pin) => pin.file === licenseFile)) {
                inventoryInvalid(
                    `${label}.license.file ${JSON.stringify(licenseFile)} names no pinned file`,
                )
            }
            const vocabularyFile = inventoryText(entry.file, `${label}.file`)
            if (pinnedFiles.some((pin) => pin.file === vocabularyFile)) {
                inventoryInvalid(
                    `${label}.file ${JSON.stringify(vocabularyFile)} must not repeat in pinnedFiles`,
                )
            }
            return {
                assetId,
                kind,
                packageName: inventoryText(entry.packageName, `${label}.packageName`),
                packageVersion,
                entry: inventoryText(entry.entry, `${label}.entry`),
                file: vocabularyFile,
                bytes: inventoryByteCount(entry.bytes, `${label}.bytes`),
                sha256,
                pinnedFiles,
                license: {
                    spdxId: inventoryText(license.spdxId, `${label}.license.spdxId`),
                    file: licenseFile,
                },
                provenance: inventoryPackageProvenance(entry.provenance, `${label}.provenance`),
            }
        }
        if (kind !== "wasm") {
            inventoryInvalid(`${label}.kind must be "wasm" or "package", got ${JSON.stringify(kind)}`)
        }
        return {
            assetId,
            kind,
            file: inventoryText(entry.file, `${label}.file`),
            bytes: inventoryByteCount(entry.bytes, `${label}.bytes`),
            sha256,
            manifestFile: inventoryText(entry.manifestFile, `${label}.manifestFile`),
            manifestSchemaVersion: inventoryText(
                entry.manifestSchemaVersion,
                `${label}.manifestSchemaVersion`,
            ),
            imports: inventoryExports(entry.imports, `${label}.imports`, true),
            requiredExports: inventoryExports(
                entry.requiredExports,
                `${label}.requiredExports`,
                false,
            ),
            conformanceOnlyExports: inventoryExports(
                entry.conformanceOnlyExports,
                `${label}.conformanceOnlyExports`,
                true,
            ),
            provenance: inventoryProvenance(entry.provenance, `${label}.provenance`),
            licenses: inventoryLicenses(entry.licenses, `${label}.licenses`),
        }
    })

    /** assetId -> kind, so a profile's discriminant is DERIVED from the asset it names. */
    const known = new Map()
    for (const asset of assets) {
        if (known.has(asset.assetId)) {
            inventoryInvalid(`assets repeat ${JSON.stringify(asset.assetId)}`)
        }
        known.set(asset.assetId, asset.kind)
    }

    // F-G — the SAME uniqueness invariant the compiled reader enforces
    // (`qualified-inventory.ts`, `profiles repeat …`). Without it this build-time gate accepted
    // an inventory the runtime then refused: a duplicated profile id with a consistent manifest
    // passed the copier, verified every packed file, and only failed when the compiled loader
    // parsed the same file at import. A gate that admits what its consumer rejects is worse than
    // no gate — it moves the failure from the build to the first session.
    const seenProfileIds = new Set()
    const profiles = inventory.profiles.map((profile, index) => {
        const label = `profiles[${index}]`
        if (profile === null || typeof profile !== "object" || Array.isArray(profile)) {
            inventoryInvalid(`${label} must be an object`)
        }
        const assetId = inventoryText(profile.assetId, `${label}.assetId`)
        const kind = known.get(assetId)
        if (kind === undefined) {
            inventoryInvalid(`${label}.assetId names no registered asset`)
        }
        // `family` selects a rule inside a WebAssembly `count` export, so it is required for a wasm
        // profile and must be ABSENT on a package one — where it would be a number nothing reads that
        // a later reader could mistake for a live selector.
        if (kind === "package") {
            if (profile.family !== undefined) {
                inventoryInvalid(`${label} counts through a package asset and must not carry family`)
            }
        } else if (!Number.isSafeInteger(profile.family) || profile.family < 0) {
            inventoryInvalid(`${label}.family must be a non-negative safe integer`)
        }
        const profileId = inventoryText(profile.profileId, `${label}.profileId`)
        if (seenProfileIds.has(profileId)) {
            inventoryInvalid(`profiles repeat ${JSON.stringify(profileId)}`)
        }
        seenProfileIds.add(profileId)
        return {
            profileId,
            algorithmRevision: inventoryText(
                profile.algorithmRevision,
                `${label}.algorithmRevision`,
            ),
            assetId,
            kind,
            ...(kind === "package" ? {} : { family: profile.family }),
            evidenceRef: inventoryText(profile.evidenceRef, `${label}.evidenceRef`),
        }
    })

    // CP-ctx-058 A2 — ONE manifest per asset, describing the N profiles that count through it.
    // An artifact nothing counts through must not ship: it would be unverifiable weight whose
    // failure no admission outcome could report.
    return assets.map((asset) => {
        const own = profiles.filter((profile) => profile.assetId === asset.assetId)
        if (own.length === 0) {
            inventoryInvalid(`asset ${asset.assetId} carries no profile`)
        }
        // A package dependency ships no manifest beside itself — its own `package.json` IS its
        // manifest and is verified by digest among `pinnedFiles` — so there is no expectation to
        // derive. Emitting an empty one would be a shape describing a file that never exists.
        if (asset.kind === "package") return { ...asset, profiles: own }
        return {
            ...asset,
            profiles: own,
            expectedManifest: {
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
                profiles: own.map((profile) => ({
                    profileId: profile.profileId,
                    algorithmRevision: profile.algorithmRevision,
                    family: profile.family,
                })),
                provenance: asset.provenance,
                licenses: asset.licenses,
            },
        }
    })
}

async function readAndValidateManifest(path, expectedManifest) {
    let manifest
    try {
        manifest = JSON.parse(await readFile(path, "utf8"))
    } catch (error) {
        throw new Error(`Runtime asset manifest is not readable JSON: ${path}`, { cause: error })
    }
    if (canonicalJson(manifest) !== canonicalJson(expectedManifest)) {
        throw new Error("Runtime asset manifest does not match the qualified CP-ctx-053 identity")
    }
    return manifest
}

async function verifyFile(path, expected) {
    const bytes = await readFile(path)
    const digest = sha256(bytes)
    if (
        (expected.bytes !== undefined && bytes.byteLength !== expected.bytes) ||
        digest !== expected.sha256
    ) {
        throw new Error(
            `Runtime asset mismatch at ${path}: expected ${expected.bytes ?? "recorded"} bytes/${expected.sha256}, got ${bytes.byteLength} bytes/${digest}`,
        )
    }
    return Object.freeze({ bytes: bytes.byteLength, sha256: digest })
}

/**
 * CP-ctx-058 A3 — verify a PACKAGE dependency in place. It packs nothing, so this is the only gate
 * that stands between a drifted dependency and a session counting with a different vocabulary.
 *
 * THREE INDEPENDENT CLAIMS, all about the tree being built:
 *   1. The SHIPPED `package.json` declares the exact pinned version. This is the claim that actually
 *      travels to a consumer: their `npm install` resolves the vocabulary from this pin. A range here
 *      would let a consumer install a different counting rule.
 *   2. The INSTALLED files match their pins — INCLUDING the vocabulary module. This is what
 *      establishes the counting identity; see the correction below.
 *   3. The inventory's npm `integrity` matches the installed tree's own attestation
 *      (`node_modules/.package-lock.json`). See `verifyInstalledAttestation` for what that does and
 *      does not establish.
 *
 * ⚠ THE CLAIM THAT WAS HERE IS EXPERIMENTALLY FALSE, and it is corrected rather than deleted because
 * it is exactly the reasoning a successor would re-derive. It said the 2.2 MB vocabulary need not be
 * hashed here because the 57 reference plans prove it FUNCTIONALLY. The audit changed ONE rank byte
 * (`180020`, `" hardcover"` → `" hardcovez"`): the original text's count went 1 → 2 while all 57
 * plans still passed, this build succeeded, and runtime preparation accepted the dependency. A
 * vocabulary holds ~200,000 ranks; a plan corpus touches a few hundred tokens. The plans SAMPLE the
 * rule; they do not PIN it. Measured cost of pinning it: 1.49 ms median for read + SHA-256.
 */
async function verifyPackageDependency(packageRoot, packageJson, asset) {
    const declared = packageJson?.dependencies?.[asset.packageName]
    if (declared !== asset.packageVersion) {
        throw new Error(
            `Package dependency ${asset.packageName} must be declared as exactly ${asset.packageVersion} in package.json dependencies; found ${declared === undefined ? "no entry" : JSON.stringify(declared)}`,
        )
    }
    const directory = join(packageRoot, "node_modules", asset.packageName)
    const files = []
    // The VOCABULARY MODULE is verified alongside the small pins, not instead of them: it is the file
    // whose bytes determine the counting rule and the digest `assetId` is minted from.
    const verified = [...asset.pinnedFiles, { file: asset.file, bytes: asset.bytes, sha256: asset.sha256 }]
    for (const pin of verified) {
        const path = join(directory, pin.file)
        try {
            files.push({ file: pin.file, ...(await verifyFile(path, pin)) })
        } catch (error) {
            if (error && typeof error === "object" && error.code === "ENOENT") {
                throw new Error(
                    `Package dependency ${asset.packageName}@${asset.packageVersion} is not installed at ${directory} (missing ${pin.file}); install dependencies before building`,
                    { cause: error },
                )
            }
            throw error
        }
    }
    const attestation = await verifyInstalledAttestation(packageRoot, asset)
    return Object.freeze({
        assetId: asset.assetId,
        packageName: asset.packageName,
        packageVersion: asset.packageVersion,
        entry: asset.entry,
        license: asset.license.spdxId,
        attestation,
        files: Object.freeze(files),
    })
}

/**
 * Compare the inventory's recorded npm `integrity` against the INSTALLED TREE's own attestation.
 *
 * WHAT THIS ESTABLISHES: that the tree npm wrote is the tree the inventory qualified — the same
 * registry tarball, by npm's own record. It closes the case where a dependency is swapped wholesale
 * under an unchanged declared version.
 *
 * WHAT IT DOES NOT: `.package-lock.json` is a record npm writes, not a signature over the current
 * bytes. It is not re-derived from the files on disk, so it cannot detect a post-install edit — which
 * is precisely why the file digests above exist and why the vocabulary is among them. Nor is its
 * absence proof of anything: a tree installed by another tool may simply not have one. Absence is
 * therefore REPORTED as unattested rather than silently passed, so a build that cannot make this
 * claim does not look like one that made it.
 */
async function verifyInstalledAttestation(packageRoot, asset) {
    const lockPath = join(packageRoot, "node_modules", ".package-lock.json")
    let lock
    try {
        lock = JSON.parse(await readFile(lockPath, "utf8"))
    } catch (error) {
        if (error && typeof error === "object" && error.code === "ENOENT") {
            return Object.freeze({ state: "unattested", reason: "no node_modules/.package-lock.json" })
        }
        throw new Error(`Installed attestation is not readable JSON: ${lockPath}`, { cause: error })
    }
    const entry = lock?.packages?.[`node_modules/${asset.packageName}`]
    if (entry === undefined) {
        return Object.freeze({
            state: "unattested",
            reason: `no entry for node_modules/${asset.packageName}`,
        })
    }
    if (entry.version !== asset.packageVersion) {
        throw new Error(
            `Installed attestation records ${asset.packageName}@${entry.version}, but the inventory qualifies ${asset.packageVersion}`,
        )
    }
    if (entry.integrity !== asset.provenance.integrity) {
        throw new Error(
            `Installed attestation integrity for ${asset.packageName} does not match the qualified inventory: expected ${asset.provenance.integrity}, found ${entry.integrity === undefined ? "none" : entry.integrity}`,
        )
    }
    return Object.freeze({ state: "attested", integrity: entry.integrity })
}

function parsePackageRoot(argv) {
    if (argv.length === 0) return dirname(dirname(fileURLToPath(import.meta.url)))
    if (argv.length !== 2 || argv[0] !== "--package-root") {
        throw new Error(
            "Usage: node scripts/copy-runtime-assets.mjs [--package-root <absolute-path>]",
        )
    }
    if (!isAbsolute(argv[1])) {
        throw new Error("--package-root must be an absolute path")
    }
    return argv[1]
}

export async function copyRuntimeAssets(packageRootInput) {
    if (!isAbsolute(packageRootInput)) throw new Error("packageRoot must be absolute")
    await requirePlainDirectory(packageRootInput, "Package root")
    const packageRoot = await realpath(packageRootInput)

    const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"))
    if (packageJson?.name !== PACKAGE_NAME) {
        throw new Error(`Refusing non-ICM package root: ${packageRoot}`)
    }

    const sourceAccounting = join(packageRoot, "lib", "accounting")
    const inventoryPath = join(sourceAccounting, INVENTORY_FILE)
    const inventoryAssets = await readAndValidateInventory(inventoryPath)
    // PARTITIONED BY KIND, because "ships bytes" and "is resolved from node_modules" are different
    // obligations. Only a WebAssembly artifact enters the packed closure below; a package dependency
    // is verified IN PLACE and packs nothing, so it must not reach the exact-file, license-union or
    // copy-specification logic — where it would demand an artifact and a manifest that never ship.
    const assets = inventoryAssets.filter((asset) => asset.kind === "wasm")
    const packageAssets = inventoryAssets.filter((asset) => asset.kind === "package")
    // Every asset ships its artifact and its own manifest. The LICENSE closure is the union across
    // assets, because two artifacts built from one vendored crate set share those files rather than
    // each owning a private copy — and two assets disagreeing about a shared file's pins is a
    // registration defect, not something to resolve by last-write-wins.
    const assetFiles = assets.flatMap((asset) => [asset.manifestFile, asset.file])
    const licensePins = new Map()
    for (const asset of assets) {
        for (const entry of asset.licenses) {
            const existing = licensePins.get(entry.file)
            if (existing && (existing.bytes !== entry.bytes || existing.sha256 !== entry.sha256)) {
                inventoryInvalid(`assets disagree about license ${JSON.stringify(entry.file)}`)
            }
            licensePins.set(entry.file, entry)
        }
    }

    const sourceAssets = join(sourceAccounting, "assets")
    const sourceLicenses = join(sourceAccounting, "licenses")
    const distRoot = join(packageRoot, "dist")
    const distAccounting = join(distRoot, "lib", "accounting")
    const destinationAssets = join(distAccounting, "assets")
    const destinationLicenses = join(distAccounting, "licenses")

    for (const [path, label] of [
        [sourceAssets, "Runtime source asset directory"],
        [sourceLicenses, "Runtime source license directory"],
        [distRoot, "Compiled dist directory"],
        [distAccounting, "Compiled accounting directory"],
    ]) {
        await requirePlainDirectory(path, label)
    }
    const realDist = await realpath(distRoot)
    const realDistAccounting = await realpath(distAccounting)
    const realSourceAssets = await realpath(sourceAssets)
    const realSourceLicenses = await realpath(sourceLicenses)
    if (
        !isContained(packageRoot, realSourceAssets) ||
        !isContained(packageRoot, realSourceLicenses)
    ) {
        throw new Error("Runtime asset source escapes the package root")
    }
    if (!isContained(packageRoot, realDist) || !isContained(realDist, realDistAccounting)) {
        throw new Error("Compiled accounting output escapes the package-root dist directory")
    }

    await requireExactPlainFiles(sourceAssets, assetFiles, "Runtime source assets")
    await requireExactPlainFiles(sourceLicenses, [...licensePins.keys()], "Runtime source licenses")
    for (const asset of assets) {
        await readAndValidateManifest(
            join(sourceAssets, asset.manifestFile),
            asset.expectedManifest,
        )
    }
    // Verified BEFORE anything is copied: a drifted dependency should fail the build, not produce a
    // published tree whose counting rule differs from the one the inventory qualified.
    const dependencies = []
    for (const asset of packageAssets) {
        dependencies.push(await verifyPackageDependency(packageRoot, packageJson, asset))
    }

    const specifications = [
        ...assets.map((asset) => ({
            source: join(sourceAssets, asset.file),
            destination: join(destinationAssets, asset.file),
            bytes: asset.bytes,
            sha256: asset.sha256,
        })),
        ...[...licensePins.values()].map((entry) => ({
            source: join(sourceLicenses, entry.file),
            destination: join(destinationLicenses, entry.file),
            bytes: entry.bytes,
            sha256: entry.sha256,
        })),
    ]
    for (const asset of assets) {
        const manifestBytes = await readFile(join(sourceAssets, asset.manifestFile))
        specifications.push({
            source: join(sourceAssets, asset.manifestFile),
            destination: join(destinationAssets, asset.manifestFile),
            bytes: manifestBytes.byteLength,
            sha256: sha256(manifestBytes),
        })
    }
    // The inventory ships too: the compiled loader reads it from its own directory, so the packed
    // tree must carry the same root of trust the build verified against.
    const inventoryBytes = await readFile(inventoryPath)
    specifications.push({
        source: inventoryPath,
        destination: join(distAccounting, INVENTORY_FILE),
        bytes: inventoryBytes.byteLength,
        sha256: sha256(inventoryBytes),
    })

    for (const specification of specifications) {
        await verifyFile(specification.source, specification)
    }
    await requireAbsent(destinationAssets, "Runtime destination asset directory")
    await requireAbsent(destinationLicenses, "Runtime destination license directory")

    // Build runs after clean + tsc. No concurrent reader is owed, so direct exclusive copies are
    // sufficient; a failed build leaves dist disposable for the next clean rather than publishing.
    await mkdir(destinationAssets)
    await mkdir(destinationLicenses)
    const realDestinationAssets = await realpath(destinationAssets)
    const realDestinationLicenses = await realpath(destinationLicenses)
    if (
        !isContained(realDist, realDestinationAssets) ||
        !isContained(realDist, realDestinationLicenses)
    ) {
        throw new Error("Runtime asset destination escapes the package-root dist directory")
    }

    for (const specification of specifications) {
        await copyFile(specification.source, specification.destination, constants.COPYFILE_EXCL)
        await verifyFile(specification.destination, specification)
    }
    await requireExactPlainFiles(destinationAssets, assetFiles, "Runtime destination assets")
    await requireExactPlainFiles(
        destinationLicenses,
        [...licensePins.keys()],
        "Runtime destination licenses",
    )

    return Object.freeze({
        packageRoot,
        files: Object.freeze(
            specifications.map((specification) =>
                Object.freeze({
                    path: relative(packageRoot, specification.destination).split(sep).join("/"),
                    bytes: specification.bytes,
                    sha256: specification.sha256,
                }),
            ),
        ),
        // Reported SEPARATELY from `files`, and the separation is the honest part: these are verified
        // in place, not packed. Folding a dependency into the packed-file list would claim the build
        // published bytes it never copied.
        dependencies: Object.freeze(dependencies),
    })
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null
if (invokedPath === import.meta.url) {
    copyRuntimeAssets(parsePackageRoot(process.argv.slice(2)))
        .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
        .catch((error) => {
            process.stderr.write(
                `copy-runtime-assets: ${error instanceof Error ? error.message : String(error)}\n`,
            )
            process.exitCode = 1
        })
}
