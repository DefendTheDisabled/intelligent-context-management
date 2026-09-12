import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
    qualifiedPackageAsset,
    QUALIFIED_INVENTORY,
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

export const PACKED_ASSET_FILES = [
    "claude_utok_wasm_all_family.wasm",
    "claude_utok_wasm_v5.wasm",
    "claude-utok-all-family.json",
    "selected-ctok-v5-opus.json",
]

export const PACKED_LICENSE_FILES = [
    "NOTICES.md",
    "oh-my-pi-MIT.txt",
    "ctok-MIT.txt",
    "xutf-MIT.txt",
    "ruzstd-MIT.txt",
    "Unicode-License.txt",
]

/**
 * CP-ctx-058 A3 — the PACKAGE dependency, and the fixture scaffolding the copier now requires of any
 * package root it is pointed at.
 *
 * SINGLE-HOMED HERE, and the reason is a defect this landing committed once already. The packaging
 * suite's own fixture was taught the dependency first; the THREE suites that build a packed root
 * through `packedAssetDirectory` were not, and twelve of them failed. Teaching each fixture separately
 * is the shape that rots as the set grows — so the scaffolding lives beside the helper every packed-root
 * consumer already calls, and a fourth consumer inherits it rather than rediscovering the failure.
 *
 * Derived from the inventory rather than hardcoded, so the stub cannot drift from the pins the copier
 * checks. Deliberately NOT the 2.2 MB vocabulary module: the copier does not re-hash it, because its
 * digest is verified against the real installed tree by the inventory test and proved functionally by
 * the 57 reference plans.
 */
export const PACKAGE_DEPENDENCY = (() => {
    const entry = QUALIFIED_INVENTORY.assets.find((asset) => asset.kind === "package")
    assert.ok(entry, "fixture premise: the inventory must carry a package asset")
    return qualifiedPackageAsset(entry.assetId)
})()

/** The shipped manifest a fixture must present: the copier verifies the EXACT declared pin. */
export function fixturePackageJson(): string {
    return JSON.stringify({
        name: "@defendthedisabled/intelligent-context-management",
        dependencies: { [PACKAGE_DEPENDENCY.packageName]: PACKAGE_DEPENDENCY.packageVersion },
    })
}

/** Install the dependency's pinned files into a fixture root's `node_modules`. */
export function installDependencyStub(root: string): void {
    const source = join(ROOT, "node_modules", PACKAGE_DEPENDENCY.packageName)
    for (const pin of PACKAGE_DEPENDENCY.pinnedFiles) {
        const destination = join(root, "node_modules", PACKAGE_DEPENDENCY.packageName, pin.file)
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(source, pin.file), destination)
    }
}

export function packedAssetDirectory(name: string): URL {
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
    for (const file of PACKED_ASSET_FILES) {
        copyFileSync(
            join(SOURCE_ACCOUNTING, "assets", file),
            join(root, "lib", "accounting", "assets", file),
        )
    }
    for (const file of PACKED_LICENSE_FILES) {
        copyFileSync(
            join(SOURCE_ACCOUNTING, "licenses", file),
            join(root, "lib", "accounting", "licenses", file),
        )
    }
    const result = spawnSync(process.execPath, [join(root, "scripts", "copy-runtime-assets.mjs")], {
        encoding: "utf8",
    })
    assert.equal(result.status, 0, `packaging failed: ${result.stderr}`)
    // Trailing separator: the loader resolves its files with `new URL(file, assetDirectory)`.
    return pathToFileURL(join(root, "dist", "lib", "accounting", "assets") + sep)
}
