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
 * L9-U withdrew the four vendored vocabularies, so the closure is back to one flat directory and
 * hand-listing would be tractable again. The derivation is KEPT anyway, and deliberately: a
 * hand-kept copy of a list the copier derives independently is the drift this inventory exists to
 * remove, and that argument never depended on the list being long. The `vocabulary` branch below
 * stays live for the same reason the reader's vocabulary rules do — the compact WASM core returns
 * to this shape, and a branch deleted now would be re-derived from memory then.
 *
 * A package dependency contributes nothing: it is verified in its installed tree and packs no byte.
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
 * Composition today: 12 asset files (3 WebAssembly artifacts + their 3 derived manifests, plus three
 * packed vocabulary tables and their three manifests) + 13 licence texts + the inventory itself.
 *
 * ⚠ THAT LINE WAS STALE UNTIL B-L3, and it is worth naming rather than quietly fixing. It described
 * B-L1's closure (8 + 7 + 1 = 16) and survived B-L2 unchanged while the golden below moved to 23 —
 * so the file carried a composition that no longer added up to its own pinned number. The golden
 * itself never drifted, because three suites assert it; the prose beside it had no such gate. Read
 * that as the limit of a comment: the number is guarded, its explanation is not.
 *
 * ⚠ FELL FROM 27 AT L9-U, and the fall was the whole landing rather than a tidy-up. The user's
 * 2026-09-18 ruling withdrew Phase B's four vendored vocabularies on resident memory, taking with
 * them 11 asset files (4 primaries + 3 tokenizer configurations + 4 vocabulary manifests) and 5
 * licence texts. Nothing about the COUNTING RULES those vocabularies implemented was found wrong;
 * the runtime form was. The golden is the review gate on that, in both directions: the compact WASM
 * core returns here and must move this number deliberately.
 *
 * ⚠ ROSE 11 → 16 AT B-L1, deliberately, and this is that return. The compact core adds FIVE files:
 * the shared `bpec_wasm.wasm` engine and its derived manifest, Gemma-4's `.bpec.zst` packed table
 * and its manifest, and `Apache-2.0.txt` for Gemma's licence record. Note what did NOT come back —
 * the 32 MB upstream `tokenizer.json` is not vendored at any point; it is fetched from Git for an
 * offline pack and the 4.1 MB packed table is what ships. So the closure grows by five files for a
 * whole model, where the withdrawn form spent eleven on four.
 *
 * ⚠ ROSE 16 → 23 AT B-L2, and the planned figure was 18 — so this golden did its job. The landing
 * brief expected `16 → 18`, counting DeepSeek's two files: its `.bpec.zst` packed table and its
 * derived manifest. The other FIVE are licence texts the plan did not account for, and they are owed
 * rather than optional:
 *
 *   - `deepseek-v4-pro-MIT.txt` — the model's own licence, for the second vocabulary; and
 *   - `fancy-regex-MIT.txt`, `rust-regex-MIT.txt`, `aho-corasick-memchr-MIT.txt`,
 *     `bit-set-bit-vec-MIT.txt` — the four texts covering the SEVEN Rust crates B-L2 compiles into
 *     the shared engine for rule 2's regex split chain. Four files for seven crates because three of
 *     the texts are byte-identical across their pairs (see `NOTICES.md` §2).
 *
 * Note where the cost did NOT land: the engine is still ONE artifact and one manifest, because the
 * rule travels in each table's header. A second model therefore added two asset files, not a second
 * binary — and the licence growth is a one-time cost of introducing a dependency closure, not a
 * per-model cost. B-L3's GLM and B-L4's Kimi should add two asset files each plus their own model
 * licence, so 23 → 26 → 29 is the shape to expect; if a later landing adds more, that is again a
 * review decision and this number is where it surfaces.
 *
 * ⚠ ROSE 23 → 26 AT B-L3, and the prediction on the line above is CONFIRMED EXACTLY — which is the
 * more interesting outcome of the two. GLM added the three files that paragraph named: its
 * `.bpec.zst` packed table, its derived manifest, and `glm-5-3-License.txt`. Nothing else moved.
 *
 * The contrast with B-L2 is the point. There the plan said 18 and the truth was 23, and this golden
 * is what surfaced the five unaccounted licence texts. Here the corrected model predicted 26 and
 * got 26 — so the same gate that caught an error now evidences that the cost model is right, and in
 * particular that the per-model cost really is two asset files plus one licence, with the crate
 * licences a one-time closure cost rather than a recurring one. B-L4's Kimi is the remaining test of
 * that: 29 if the model holds, and a review decision if it does not.
 *
 * Note what did NOT move again: the engine is still ONE artifact and one manifest, even though B-L3
 * is the first landing whose model needed a FEATURE the engine lacked. `ignore_merges` arrived as a
 * flag bit and an appended table section, so it cost engine BYTES (862,191 → 910,013) and no files.
 *
 * ⚠ ROSE 26 → 29 AT B-L4, and the prediction two paragraphs above is CONFIRMED A SECOND TIME — the
 * line that said "29 if the model holds, and a review decision if it does not" got 29. Kimi added
 * exactly the three files the model names: its `.bpec.zst` packed table, its derived manifest, and
 * `kimi-k3-License.txt`.
 *
 * That is the more interesting half, because B-L4 is the landing that could most easily have broken
 * the model. Kimi is the first vocabulary on a rule that is NOT HuggingFace BPE — a different merge
 * algorithm, a different table section, and the pinned wrapper's chunking constants — and the
 * closure still grew by two asset files plus one licence. The per-model cost is therefore a property
 * of the ARCHITECTURE (one engine, the rule travelling in each table's header) rather than of the
 * rules happening to be similar, which is what three confirmations across three different rule
 * shapes now evidence.
 *
 * The engine's bytes moved again (910,013 → 934,801): +21,952 for the `unicode-script` tables Kimi's
 * `\p{Han}` needs, established by the same one-variable experiment B-L3 used, and +2,836 for rule 3's
 * own code. Still ONE artifact and one manifest, so still no files.
 */
export const PACKED_FILE_COUNT = 29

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
 * ⚠ PLURAL, AND IT STAYS PLURAL THOUGH ONE DEPENDENCY IS DECLARED AGAIN. This read
 * `assets.find(kind === "package")` — THE FIRST ONE — while `copy-runtime-assets.mjs` verifies
 * EVERY package asset. With one dependency the two agreed by ACCIDENT; Phase B declared three and
 * the accident became a failure in every packed-root consumer at once. L9-U withdrew the two loader
 * packages, so the count is one again — which restores the accident, not the correctness. The set is
 * taken WHOLE so that agreement with the copier is structural, and so that the next landing to
 * declare a second dependency inherits a working fixture rather than rediscovering this.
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
