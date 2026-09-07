#!/usr/bin/env node

import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const PACKAGE_NAME = "@defendthedisabled/intelligent-context-management"
const MANIFEST_FILE = "selected-ctok-v5-opus.json"
const WASM_FILE = "claude_utok_wasm_v5.wasm"
const WASM_BYTES = 543_926
const WASM_SHA256 = "72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a"
const PROFILE = Object.freeze({
    profileId: "selectedCtokV5Opus",
    algorithmRevision: "utok-wasm-v5-only-v1",
    assetId: `wasm-sha256:${WASM_SHA256}`,
})
const PROVENANCE = Object.freeze({
    candidateId: "utok-wasm-v5-only",
    candidateRepositoryCommit: "ec7db2bcb936b17ee6beb37643ce6d8e6ecdb73f",
    candidateManifestSha256: "cebeb60cd358540cbf1faf9baa58e3db517d7fc80662b24689754dcef1e21049",
    sourcePath: "testing/estimator-accounting/cp-ctx-053/candidates/utok-wasm-v5",
    evidenceRef: "Artifacts_Agents/research/2026-09-03_icm-claude-tokenizer-phase-b.md",
})
const REQUIRED_EXPORTS = Object.freeze([
    Object.freeze({ name: "memory", kind: "memory" }),
    Object.freeze({ name: "alloc", kind: "function" }),
    Object.freeze({ name: "dealloc", kind: "function" }),
    Object.freeze({ name: "count", kind: "function" }),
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

async function readAndValidateManifest(path) {
    let manifest
    try {
        manifest = JSON.parse(await readFile(path, "utf8"))
    } catch (error) {
        throw new Error(`Runtime asset manifest is not readable JSON: ${path}`, { cause: error })
    }
    const expectedRuntime = {
        kind: "wasm",
        artifact: WASM_FILE,
        bytes: WASM_BYTES,
        sha256: WASM_SHA256,
        family: 2,
        imports: [],
        requiredExports: REQUIRED_EXPORTS,
        conformanceOnlyExports: [{ name: "message_count", kind: "function" }],
    }
    const expectedManifest = {
        schemaVersion: "cp-ctx-053:ordinary-body-runtime-v1",
        profile: PROFILE,
        runtime: expectedRuntime,
        provenance: PROVENANCE,
        licenses: LICENSES,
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

    const sourceAssets = join(packageRoot, "lib", "accounting", "assets")
    const sourceLicenses = join(packageRoot, "lib", "accounting", "licenses")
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

    await requireExactPlainFiles(sourceAssets, [MANIFEST_FILE, WASM_FILE], "Runtime source assets")
    await requireExactPlainFiles(
        sourceLicenses,
        LICENSES.map((entry) => entry.file),
        "Runtime source licenses",
    )
    await readAndValidateManifest(join(sourceAssets, MANIFEST_FILE))

    const specifications = [
        {
            source: join(sourceAssets, WASM_FILE),
            destination: join(destinationAssets, WASM_FILE),
            bytes: WASM_BYTES,
            sha256: WASM_SHA256,
        },
        ...LICENSES.map((entry) => ({
            source: join(sourceLicenses, entry.file),
            destination: join(destinationLicenses, entry.file),
            bytes: entry.bytes,
            sha256: entry.sha256,
        })),
    ]
    const manifestBytes = await readFile(join(sourceAssets, MANIFEST_FILE))
    specifications.push({
        source: join(sourceAssets, MANIFEST_FILE),
        destination: join(destinationAssets, MANIFEST_FILE),
        bytes: manifestBytes.byteLength,
        sha256: sha256(manifestBytes),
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
    await requireExactPlainFiles(
        destinationAssets,
        [MANIFEST_FILE, WASM_FILE],
        "Runtime destination assets",
    )
    await requireExactPlainFiles(
        destinationLicenses,
        LICENSES.map((entry) => entry.file),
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
