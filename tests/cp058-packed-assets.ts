import assert from "node:assert/strict"
import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
    qualifiedPackageAsset,
    QUALIFIED_INVENTORY,
    type QualifiedPackageAsset,
} from "../lib/accounting/qualified-inventory.js"

/**
 * CP-ctx-058 — run the REAL packaging copier into a temp package root and return its `dist` asset
 * directory.
 *
 * WHY PACKED BYTES RATHER THAN A SOURCE WRAPPER. T1's named production risk is a wrapper selecting
 * family 3 while the SHIPPED binary traps; only bytes that went through packaging can retire it.
 * T8 needs the same root for a different reason: per-dependency isolation is only a real claim when
 * the two dependencies are two real artifacts that can be independently corrupted.
 *
 * The returned directory is also what makes each case COLD. `wasm-asset-engine.ts` keys its engine
 * cache on `(assetId, assetDirectory.href)`, so a fresh temp root can never be served a warm engine
 * built from the default directory, and a corrupted root can never be rescued by a clean one.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const SOURCE_ACCOUNTING = join(ROOT, "lib", "accounting")

/**
 * Every file the packed closure SHIPS, DERIVED from the inventory rather than hand-listed.
 *
 * Hand-listing was tractable while the closure was four flat files; Phase B makes it fifteen across
 * four subdirectories, and a hand-kept copy of a list the copier derives independently is the drift
 * this inventory exists to remove. A package dependency contributes nothing: it is verified in its
 * installed tree and packs no byte.
 */
export const PACKED_ASSET_FILES: readonly string[] = Object.freeze(
    QUALIFIED_INVENTORY.assets.flatMap((asset) =>
        asset.kind === "package"
            ? []
            : [
                  asset.file,
                  ...(asset.kind === "vocabulary" ? asset.dataFiles.map((pin) => pin.file) : []),
                  asset.manifestFile,
              ],
    ),
)

/** The licence UNION across every kind — a shared text is named once, as the copier reads it. */
export const PACKED_LICENSE_FILES: readonly string[] = Object.freeze([
    ...new Set(QUALIFIED_INVENTORY.assets.flatMap((asset) => asset.licenses.map((pin) => pin.file))),
])

/**
 * The size of the packed closure — a GOLDEN, and single-homed here because three suites asserted it.
 *
 * Deliberately a pinned number while the two lists above are derived, and that split is the point.
 * Derived lists keep the fixtures from drifting from the pins both gates check; a derived COUNT
 * could only ever agree with the data it came from, so it could not notice a closure that grew by a
 * file nobody intended. The golden is what makes such growth a review decision.
 *
 * Composition today: 15 asset files (2 WebAssembly artifacts + their 2 manifests + 4 vocabulary
 * primaries + 3 tokenizer configurations + 4 vocabulary manifests) + 11 licence texts + the
 * inventory itself.
 */
export const PACKED_FILE_COUNT = 27

/**
 * CP-ctx-058 A3 — the PACKAGE dependencies, and the fixture scaffolding the copier now requires of
 * any package root it is pointed at.
 *
 * SINGLE-HOMED HERE, and the reason is a defect this landing committed once already. The packaging
 * suite's own fixture was taught the dependency first; the THREE suites that build a packed root
 * through `packedAssetDirectory` were not, and twelve of them failed. Teaching each fixture separately
 * is the shape that rots as the set grows — so the scaffolding lives beside the helper every packed-root
 * consumer already calls, and a fourth consumer inherits it rather than rediscovering the failure.
 *
 * ⚠ PLURAL, AND THE SINGULAR FORM WAS THE SAME DEFECT ONE SCALE LARGER. This read
 * `assets.find(kind === "package")` — THE FIRST ONE — while `copy-runtime-assets.mjs` verifies
 * EVERY package asset. With one dependency the two agreed by accident. Phase B declares three, so a
 * fixture built from "the first" would present one dependency to a copier demanding three, and every
 * packed-root consumer would fail at once. The set is taken WHOLE here so that agreement is
 * structural rather than incidental.
 *
 * Derived from the inventory rather than hardcoded, so the stubs cannot drift from the pins the
 * copier checks.
 */
export const PACKAGE_DEPENDENCIES: readonly QualifiedPackageAsset[] = (() => {
    const entries = QUALIFIED_INVENTORY.assets.filter((asset) => asset.kind === "package")
    assert.ok(entries.length > 0, "fixture premise: the inventory must carry a package asset")
    return Object.freeze(entries.map((entry) => qualifiedPackageAsset(entry.assetId)))
})()

/**
 * ONE NAMED dependency — for a suite that is about a PARTICULAR backend rather than the set.
 *
 * A suite that means `gpt-tokenizer` must say so. Reaching for "the first package asset" is how a
 * test comes to corrupt one dependency while asserting about another, and the failure would read as
 * a product defect rather than as a fixture aiming at the wrong tree.
 */
export function packageDependency(packageName: string): QualifiedPackageAsset {
    const asset = PACKAGE_DEPENDENCIES.find((entry) => entry.packageName === packageName)
    assert.ok(asset, `fixture premise: the inventory must carry ${packageName}`)
    return asset
}

/** The shipped manifest a fixture must present: the copier verifies the EXACT declared pin. */
export function fixturePackageJson(): string {
    return JSON.stringify({
        name: "@defendthedisabled/intelligent-context-management",
        dependencies: Object.fromEntries(
            PACKAGE_DEPENDENCIES.map((asset) => [asset.packageName, asset.packageVersion]),
        ),
    })
}

/**
 * Every file ONE dependency's fixture tree must carry for the copier's package gate.
 *
 * INCLUDES THE PRIMARY FILE as of the L3 fixes. L3 pinned `gpt-tokenizer`'s vocabulary but verified
 * it nowhere, on the argument that the 57 reference plans establish it functionally; the audit
 * falsified that with a one-byte rank change that passed all 57. Both gates now hash it, so a
 * fixture standing in for a package root must carry it — which is the price of the gate rather than
 * an oversight. For a Phase-B loader the same rule pins the module that EXECUTES a vocabulary.
 */
export function dependencyStubFiles(asset: QualifiedPackageAsset): readonly string[] {
    return Object.freeze([...asset.pinnedFiles.map((pin) => pin.file), asset.file])
}

/** Install every declared dependency's verified files into a fixture root's `node_modules`. */
export function installDependencyStub(root: string): void {
    for (const asset of PACKAGE_DEPENDENCIES) {
        const source = join(ROOT, "node_modules", asset.packageName)
        for (const file of dependencyStubFiles(asset)) {
            const destination = join(root, "node_modules", asset.packageName, file)
            mkdirSync(dirname(destination), { recursive: true })
            copyFileSync(join(source, file), destination)
        }
    }
    // The installed tree's own attestation, which the copier compares against the inventory's npm
    // integrity. Written from the inventory so a fixture is attested by default; the acceptance
    // suite mutates it to drive the refusal. EVERY dependency gets a row: the copier attests each
    // one, so a lock naming only the first would report the rest as unattested.
    const lockPath = join(root, "node_modules", ".package-lock.json")
    mkdirSync(dirname(lockPath), { recursive: true })
    writeFileSync(
        lockPath,
        JSON.stringify({
            packages: Object.fromEntries(
                PACKAGE_DEPENDENCIES.map((asset) => [
                    `node_modules/${asset.packageName}`,
                    {
                        version: asset.packageVersion,
                        resolved: asset.provenance.resolved,
                        integrity: asset.provenance.integrity,
                    },
                ]),
            ),
        }),
    )
}

/**
 * Build a package-root fixture WITHOUT running the copier.
 *
 * Split out so the acceptance suite can corrupt a root and drive the real copier at it, rather than
 * rebuilding this scaffolding beside a second copy that would drift from it.
 */
export function createPackageFixtureRoot(name: string): string {
    return buildFixtureRoot(name)
}

/** Run the real copier against a fixture root and return its raw result. */
export function runCopier(root: string): SpawnSyncReturns<string> {
    return spawnSync(process.execPath, [join(root, "scripts", "copy-runtime-assets.mjs")], {
        encoding: "utf8",
    })
}

export function packedAssetDirectory(name: string): URL {
    const root = buildFixtureRoot(name)
    const result = runCopier(root)
    assert.equal(result.status, 0, `packaging failed: ${result.stderr}`)
    // Trailing separator: the loader resolves its files with `new URL(file, assetDirectory)`.
    return pathToFileURL(join(root, "dist", "lib", "accounting", "assets") + sep)
}

function buildFixtureRoot(name: string): string {
    const root = mkdtempSync(join(tmpdir(), `cp058-packed-${name}-${process.pid}-`))
    mkdirSync(join(root, "scripts"), { recursive: true })
    mkdirSync(join(root, "lib", "accounting", "assets"), { recursive: true })
    mkdirSync(join(root, "lib", "accounting", "licenses"), { recursive: true })
    mkdirSync(join(root, "dist", "lib", "accounting"), { recursive: true })
    writeFileSync(join(root, "package.json"), fixturePackageJson())
    installDependencyStub(root)
    copyFileSync(
        join(ROOT, "scripts", "copy-runtime-assets.mjs"),
        join(root, "scripts", "copy-runtime-assets.mjs"),
    )
    copyFileSync(
        join(SOURCE_ACCOUNTING, "qualified-inventory.json"),
        join(root, "lib", "accounting", "qualified-inventory.json"),
    )
    // The inventory declares forward-slash RELATIVE paths and Phase B puts each vocabulary in its
    // own subdirectory, so a fixture must create those directories rather than assuming one flat
    // level. Split on "/" deliberately: `join` would accept the raw string on Windows but not on a
    // POSIX host, where `a/b` and `a\b` are different names.
    for (const file of PACKED_ASSET_FILES) {
        const destination = join(root, "lib", "accounting", "assets", ...file.split("/"))
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(SOURCE_ACCOUNTING, "assets", ...file.split("/")), destination)
    }
    for (const file of PACKED_LICENSE_FILES) {
        const destination = join(root, "lib", "accounting", "licenses", ...file.split("/"))
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(SOURCE_ACCOUNTING, "licenses", ...file.split("/")), destination)
    }
    return root
}
