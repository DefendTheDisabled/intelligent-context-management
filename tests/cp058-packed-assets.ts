import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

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

export function packedAssetDirectory(name: string): URL {
    const root = mkdtempSync(join(tmpdir(), `cp058-packed-${name}-${process.pid}-`))
    mkdirSync(join(root, "scripts"), { recursive: true })
    mkdirSync(join(root, "lib", "accounting", "assets"), { recursive: true })
    mkdirSync(join(root, "lib", "accounting", "licenses"), { recursive: true })
    mkdirSync(join(root, "dist", "lib", "accounting"), { recursive: true })
    writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@defendthedisabled/intelligent-context-management" }),
    )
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
