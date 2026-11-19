import { createHash } from "node:crypto"
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { parseQualifiedInventory } from "../lib/accounting/qualified-inventory.js"
import {
    fixturePackageJson,
    installDependencyStub,
    PACKED_ASSET_FILES,
    PACKED_FILE_COUNT,
    PACKED_LICENSE_FILES,
} from "./cp058-packed-assets.js"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, "scripts", "copy-runtime-assets.mjs")
const SOURCE_ACCOUNTING = join(ROOT, "lib", "accounting")
const INVENTORY_FILE = "qualified-inventory.json"
// DERIVED from the inventory, single-homed in the fixture module. Hand-listing was tractable while
// the closure was four flat files; Phase B made it fifteen across four subdirectories, and a second
// hand-kept copy of a list the copier derives independently is precisely the drift the checked-in
// inventory exists to remove. L9-U withdrew those vocabularies and the closure is flat again, but
// the derivation stays: the argument was never about the list's length.
// `PACKED_FILE_COUNT` remains a pinned golden so the closure cannot grow unnoticed.
const ASSET_FILES = PACKED_ASSET_FILES
/** `assets[0]` in the inventory — the artifact current counting uses. */
const ALL_FAMILY_MANIFEST = "claude-utok-all-family.json"
const LICENSE_FILES = PACKED_LICENSE_FILES

function sha256(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex")
}

/**
 * Every FILE beneath a shipped directory, as forward-slash paths relative to it.
 *
 * Recursive as of Phase B, which put each vocabulary in its own subdirectory. A flat `readdirSync`
 * would return the directory NAMES (`kimi-k3`) and compare them against declared paths
 * (`kimi-k3/tiktoken.model`), so the exact-set assertion would fail for a reason that has nothing to
 * do with the closure being wrong. Directories are filtered out rather than compared, because the
 * inventory declares files; an empty directory is the copier's own check, not this one's.
 *
 * L9-U withdrew those vocabularies, so nothing shipped is nested today and a flat read would pass.
 * The recursion is RETAINED rather than reverted: the copier's own gate is still recursive, and a
 * fixture reader that silently stopped matching it would hide exactly the divergence this suite
 * exists to catch when the compact WASM core nests again.
 */
function shippedFiles(directory: string): string[] {
    return readdirSync(directory, { recursive: true })
        .map((entry) => String(entry).split(sep).join("/"))
        .filter((entry) => statSync(join(directory, entry)).isFile())
        .sort()
}



function freshRetainedPackageFixture(name: string, accountingDirectory = true): string {
    const root = join(
        tmpdir(),
        `cp053-c1-package-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    )
    mkdirSync(root)
    mkdirSync(join(root, "scripts"))
    mkdirSync(join(root, "lib", "accounting", "assets"), { recursive: true })
    mkdirSync(join(root, "lib", "accounting", "licenses"), { recursive: true })
    mkdirSync(join(root, "dist", "lib"), { recursive: true })
    if (accountingDirectory) mkdirSync(join(root, "dist", "lib", "accounting"))
    // CP-ctx-058 A3 — the copier verifies that the SHIPPED manifest declares the pinned dependency
    // exactly, and that its pinned files are installed. Both come from the shared packed-root helper
    // so this fixture and `packedAssetDirectory` cannot drift apart about what a package root needs.
    writeFileSync(join(root, "package.json"), fixturePackageJson())
    installDependencyStub(root)
    copyFileSync(SCRIPT, join(root, "scripts", "copy-runtime-assets.mjs"))
    // CP-ctx-058 INV: the copier's root of trust. A fixture without it cannot reach any of the
    // closure checks below, because the inventory is read before anything is verified against it.
    copyFileSync(
        join(SOURCE_ACCOUNTING, INVENTORY_FILE),
        join(root, "lib", "accounting", INVENTORY_FILE),
    )
    // Phase B gave each vocabulary its own subdirectory, so a fixture must CREATE those directories
    // rather than assuming one flat level. Retained past L9-U's withdrawal for the reason given on
    // `shippedFiles`: the copier's gate is still recursive. Split on "/" deliberately: the inventory
    // declares forward-slash relative paths, and `join` would accept the raw string on Windows but
    // name a single file on a POSIX host.
    for (const file of ASSET_FILES) {
        const destination = join(root, "lib", "accounting", "assets", ...file.split("/"))
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(SOURCE_ACCOUNTING, "assets", ...file.split("/")), destination)
    }
    for (const file of LICENSE_FILES) {
        const destination = join(root, "lib", "accounting", "licenses", ...file.split("/"))
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(SOURCE_ACCOUNTING, "licenses", ...file.split("/")), destination)
    }
    return root
}

function runFixture(root: string, args: string[] = []) {
    const cwd = join(root, "foreign-cwd")
    if (!existsSync(cwd)) mkdirSync(cwd)
    return spawnSync(
        process.execPath,
        [join(root, "scripts", "copy-runtime-assets.mjs"), ...args],
        {
            cwd,
            encoding: "utf8",
            env: { ...process.env, TSX_DISABLE_CACHE: "1" },
        },
    )
}

describe("CP-ctx-053 C1 — source runtime asset closure", () => {
    it("contains only the exact product assets and required notice/license allowlist", () => {
        assert.deepEqual(shippedFiles(join(SOURCE_ACCOUNTING, "assets")), [...ASSET_FILES].sort())
        assert.deepEqual(
            shippedFiles(join(SOURCE_ACCOUNTING, "licenses")),
            [...LICENSE_FILES].sort(),
        )

        // CP-ctx-058 A2 — TWO assets now ship: the all-family artifact that current counting uses,
        // and the retired `v5-only` artifact retained so a pre-L2 persisted epoch still resolves
        // (§5.6/EP-9). Both manifests use the v2 shape, which separates the ASSET from the N
        // PROFILES that count through it; the v1 shape could not express two facades over one file.
        const manifestFor = (file: string) =>
            JSON.parse(readFileSync(join(SOURCE_ACCOUNTING, "assets", file), "utf8"))

        const allFamily = manifestFor("claude-utok-all-family.json")
        assert.equal(allFamily.schemaVersion, "cp-ctx-058:ordinary-body-runtime-v2")
        assert.equal(allFamily.asset.artifact, "claude_utok_wasm_all_family.wasm")
        assert.equal(allFamily.asset.bytes, 628_342)
        assert.deepEqual(
            allFamily.profiles.map((profile: any) => [profile.profileId, profile.family]),
            [
                ["claudeUtokV5Opus", 2],
                ["claudeUtokV5Sonnet", 3],
            ],
        )
        assert.equal(
            allFamily.provenance.candidateManifestSha256,
            "dbaf961970e72fe208c5ed8f032470b175a16c5b388c0d991f89c34ed375af51",
        )

        const retained = manifestFor("selected-ctok-v5-opus.json")
        assert.equal(retained.schemaVersion, "cp-ctx-058:ordinary-body-runtime-v2")
        assert.deepEqual(
            retained.profiles.map((profile: any) => [profile.profileId, profile.family]),
            [["selectedCtokV5Opus", 2]],
        )
        assert.equal(
            retained.provenance.candidateRepositoryCommit,
            "ec7db2bcb936b17ee6beb37643ce6d8e6ecdb73f",
        )
        assert.equal(
            retained.provenance.candidateManifestSha256,
            "cebeb60cd358540cbf1faf9baa58e3db517d7fc80662b24689754dcef1e21049",
        )

        for (const manifest of [allFamily, retained]) {
            assert.deepEqual(manifest.asset.imports, [])
            assert.deepEqual(manifest.asset.requiredExports, [
                { name: "memory", kind: "memory" },
                { name: "alloc", kind: "function" },
                { name: "dealloc", kind: "function" },
                { name: "count", kind: "function" },
            ])
            for (const license of manifest.licenses) {
                const licensePath = join(SOURCE_ACCOUNTING, "licenses", license.file)
                assert.equal(readFileSync(licensePath).byteLength, license.bytes)
                assert.equal(sha256(licensePath), license.sha256)
            }
            const artifactPath = join(SOURCE_ACCOUNTING, "assets", manifest.asset.artifact)
            assert.equal(sha256(artifactPath), manifest.asset.sha256)
            assert.equal(readFileSync(artifactPath).byteLength, manifest.asset.bytes)
        }
    })

    it("keeps the product driver leaf-only and never imports the Phase-B CLI wrapper", () => {
        const sourceFiles = readdirSync(SOURCE_ACCOUNTING)
            .filter((file) => file.endsWith(".ts"))
            .map((file) => readFileSync(join(SOURCE_ACCOUNTING, file), "utf8"))
            .join("\n")
        assert.doesNotMatch(sourceFiles, /count-body\.mjs/)
        assert.doesNotMatch(sourceFiles, /from\s+["'][^"']*token-utils/)
        assert.doesNotMatch(sourceFiles, /from\s+["'][^"']*\/state(?:\/|["'])/)
        assert.doesNotMatch(sourceFiles, /from\s+["'][^"']*hooks/)
        assert.doesNotMatch(sourceFiles, /currentModel|current_model|activeModel/)
        // Host Unicode normalization stays out of the modern counters: Bun/Node Unicode versions
        // vary, so those profiles own pinned tables inside their WASM (CP-ctx-053 §6.2). The one
        // sanctioned host call is the LEGACY primitive's NFKC, which is exactly what the library's
        // own `countTokens` has always done — CP-ctx-069 moved that call from node_modules into
        // `lib/` when it began reusing one tokenizer. Pinned by exact line, so a second site, or
        // any modern one, still fails here.
        const normalizeSites = readdirSync(SOURCE_ACCOUNTING)
            .filter((file) => file.endsWith(".ts"))
            .flatMap((file) =>
                readFileSync(join(SOURCE_ACCOUNTING, file), "utf8")
                    .split(/\r?\n/)
                    .filter((line) => /\.normalize\(/.test(line))
                    .map((line) => `${file}: ${line.trim()}`),
            )
        assert.deepEqual(normalizeSites, [
            'legacy-body-counter.ts: return (legacyTokenizer ??= getTokenizer()).encode(text.normalize("NFKC"), "all").length',
        ])

        const notices = readFileSync(join(SOURCE_ACCOUNTING, "licenses", "NOTICES.md"), "utf8")
        assert.match(notices, /product driver is `lib\/accounting\/wasm-body-counter\.ts`/)
        assert.match(notices, /`count-body\.mjs` is not imported or packaged as the driver/)
    })

    it("appends the copy step after clean and tsc without adding a dependency", () => {
        const packageJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
        assert.equal(
            packageJson.scripts.build,
            "npm run clean && tsc && node scripts/copy-runtime-assets.mjs",
        )
        assert.deepEqual(packageJson.files, [
            "dist/",
            "bin/",
            "README.md",
            "LICENSE",
            "THIRD_PARTY_NOTICES.md",
        ])
        assert.equal(packageJson.dependencies["@anthropic-ai/tokenizer"], "^0.0.4")
        assert.equal("ctok" in packageJson.dependencies, false)
    })
})

describe("CP-ctx-053 C1 — bounded build copier", () => {
    it("resolves from its own script URL and copies exact bytes from a foreign cwd", () => {
        const root = freshRetainedPackageFixture("success")
        const result = runFixture(root)
        assert.equal(result.status, 0, result.stderr)
        const report = JSON.parse(result.stdout)
        assert.equal(report.packageRoot, root)
        assert.equal(report.files.length, PACKED_FILE_COUNT)

        for (const file of ASSET_FILES) {
            const source = join(root, "lib", "accounting", "assets", file)
            const destination = join(root, "dist", "lib", "accounting", "assets", file)
            assert.equal(sha256(destination), sha256(source), file)
            assert.deepEqual(readFileSync(destination), readFileSync(source), file)
        }
        for (const file of LICENSE_FILES) {
            const source = join(root, "lib", "accounting", "licenses", file)
            const destination = join(root, "dist", "lib", "accounting", "licenses", file)
            assert.equal(sha256(destination), sha256(source), file)
            assert.deepEqual(readFileSync(destination), readFileSync(source), file)
        }
        // The compiled loader reads the inventory from its own directory, so the packed tree must
        // carry the same root of trust the build verified against — byte-identical, beside the JS.
        const packedInventory = join(root, "dist", "lib", "accounting", INVENTORY_FILE)
        assert.deepEqual(
            readFileSync(packedInventory),
            readFileSync(join(root, "lib", "accounting", INVENTORY_FILE)),
        )
        assert.ok(
            report.files.some((file: any) => file.path === `dist/lib/accounting/${INVENTORY_FILE}`),
            "the packed report must name the inventory it shipped",
        )
        // Recursive at the DESTINATION for the same reason as at the source: the packed closure is
        // nested as of Phase B, and a flat listing would compare directory names against declared
        // file paths. Exact set equality at both ends is the property being asserted.
        assert.deepEqual(
            shippedFiles(join(root, "dist", "lib", "accounting", "assets")),
            [...ASSET_FILES].sort(),
        )
        assert.deepEqual(
            shippedFiles(join(root, "dist", "lib", "accounting", "licenses")),
            [...LICENSE_FILES].sort(),
        )
    })

    it("accepts only a bounded explicit absolute ICM package root", () => {
        const root = freshRetainedPackageFixture("explicit-root")
        const cwd = join(root, "foreign-cwd")
        mkdirSync(cwd)
        const result = spawnSync(process.execPath, [SCRIPT, "--package-root", root], {
            cwd,
            encoding: "utf8",
        })
        assert.equal(result.status, 0, result.stderr)
        const report = JSON.parse(result.stdout)
        assert.equal(report.packageRoot, root)
        assert.equal(report.files.length, PACKED_FILE_COUNT)
        assert.ok(
            report.files.every(
                (file: any) =>
                    Number.isSafeInteger(file.bytes) &&
                    file.bytes > 0 &&
                    /^[0-9a-f]{64}$/.test(file.sha256),
            ),
        )
    })

    it("rejects relative package roots before touching any output", () => {
        const result = spawnSync(process.execPath, [SCRIPT, "--package-root", "relative-root"], {
            encoding: "utf8",
        })
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /must be an absolute path/)
    })

    it("refuses unexpected source asset or license files before creating destinations", () => {
        for (const [kind, path] of [
            ["asset", ["lib", "accounting", "assets", "unexpected.body"]],
            ["license", ["lib", "accounting", "licenses", "unexpected.txt"]],
        ] as const) {
            const root = freshRetainedPackageFixture(`extra-${kind}`)
            writeFileSync(join(root, ...path), "unexpected")
            const result = runFixture(root)
            assert.notEqual(result.status, 0)
            assert.match(result.stderr, /must contain exactly/)
            assert.equal(existsSync(join(root, "dist", "lib", "accounting", "assets")), false)
            assert.equal(existsSync(join(root, "dist", "lib", "accounting", "licenses")), false)
        }
    })

    it("refuses corrupt source bytes and a pre-existing destination", () => {
        const corrupt = freshRetainedPackageFixture("corrupt")
        writeFileSync(
            join(corrupt, "lib", "accounting", "assets", "claude_utok_wasm_v5.wasm"),
            "corrupt",
        )
        const corruptResult = runFixture(corrupt)
        assert.notEqual(corruptResult.status, 0)
        assert.match(corruptResult.stderr, /Runtime asset mismatch/)
        assert.equal(existsSync(join(corrupt, "dist", "lib", "accounting", "assets")), false)

        const stale = freshRetainedPackageFixture("stale-destination")
        mkdirSync(join(stale, "dist", "lib", "accounting", "assets"))
        writeFileSync(join(stale, "dist", "lib", "accounting", "assets", "stale.wasm"), "stale")
        const staleResult = runFixture(stale)
        assert.notEqual(staleResult.status, 0)
        assert.match(staleResult.stderr, /refusing a stale or mismatched destination/)
        assert.equal(existsSync(join(stale, "dist", "lib", "accounting", "licenses")), false)
    })

    it("refuses a semantically changed product manifest before copying", () => {
        const root = freshRetainedPackageFixture("manifest-mismatch")
        const manifestPath = join(root, "lib", "accounting", "assets", "selected-ctok-v5-opus.json")
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
        manifest.provenance.sourcePath = "different/source"
        writeFileSync(manifestPath, JSON.stringify(manifest))

        const result = runFixture(root)
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /does not match the qualified CP-ctx-053 identity/)
        assert.equal(existsSync(join(root, "dist", "lib", "accounting", "assets")), false)
        assert.equal(existsSync(join(root, "dist", "lib", "accounting", "licenses")), false)
    })

    it("refuses a linked accounting destination that could escape package dist", () => {
        const root = freshRetainedPackageFixture("linked-destination", false)
        const outside = join(
            tmpdir(),
            `cp053-c1-package-outside-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        )
        mkdirSync(outside)
        symlinkSync(outside, join(root, "dist", "lib", "accounting"), "junction")

        const result = runFixture(root)
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /must be a real directory, not a link/)
        assert.deepEqual(readdirSync(outside), [])
    })

    it("verifies packed bytes against the checked-in inventory's pins, not the shipped manifest", () => {
        // CP-ctx-058 INV. Each negative below leaves the fixture INTERNALLY CONSISTENT — inventory
        // and manifest agreeing — and changes only what the inventory claims about the real bytes.
        // That is the confusable case: a check that trusted the manifest, or that kept its own
        // hard-coded pins, would pass every one of them.
        const rewrite = (
            root: string,
            mutateInventory: (inventory: any) => void,
            mutateManifest: (manifest: any) => void = () => {},
        ) => {
            const inventoryPath = join(root, "lib", "accounting", INVENTORY_FILE)
            // `assets[0]` is the all-family artifact, so its manifest is the one that must stay
            // consistent with the mutated inventory for the byte checks below to be the thing
            // under test rather than a manifest mismatch firing first.
            const manifestPath = join(root, "lib", "accounting", "assets", ALL_FAMILY_MANIFEST)
            const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"))
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
            mutateInventory(inventory)
            mutateManifest(manifest)
            writeFileSync(inventoryPath, JSON.stringify(inventory, null, 4))
            writeFileSync(manifestPath, JSON.stringify(manifest, null, 4))
        }

        // POSITIVE CONTROL through the same fixture path: unmutated, the copier succeeds. Without
        // it, a fixture broken for some unrelated reason would make every negative below "pass".
        const control = freshRetainedPackageFixture("inventory-control")
        rewrite(
            control,
            () => {},
            () => {},
        )
        const controlResult = runFixture(control)
        assert.equal(controlResult.status, 0, controlResult.stderr)

        // The inventory drives the manifest expectation: changing the inventory ALONE must make
        // the shipped manifest stop matching.
        const provenance = freshRetainedPackageFixture("inventory-provenance")
        rewrite(provenance, (inventory) => {
            inventory.assets[0].provenance.sourcePath = "different/source"
        })
        const provenanceResult = runFixture(provenance)
        assert.notEqual(provenanceResult.status, 0)
        assert.match(provenanceResult.stderr, /does not match the qualified CP-ctx-053 identity/)

        // A wrong assetSha256 fails the packed check, with the manifest agreeing throughout.
        const digest = `${"0".repeat(63)}1`
        const wrongDigest = freshRetainedPackageFixture("inventory-digest")
        rewrite(
            wrongDigest,
            (inventory) => {
                inventory.assets[0].sha256 = digest
                inventory.assets[0].assetId = `wasm-sha256:${digest}`
                // BOTH facades reference this asset; leaving either behind would fail the
                // "names no registered asset" guard instead of the byte check under test.
                inventory.profiles[0].assetId = `wasm-sha256:${digest}`
                inventory.profiles[1].assetId = `wasm-sha256:${digest}`
            },
            (manifest) => {
                manifest.asset.sha256 = digest
                manifest.asset.assetId = `wasm-sha256:${digest}`
            },
        )
        const digestResult = runFixture(wrongDigest)
        assert.notEqual(digestResult.status, 0)
        assert.match(digestResult.stderr, /Runtime asset mismatch/)
        assert.equal(
            existsSync(join(wrongDigest, "dist", "lib", "accounting", "assets")),
            false,
            "a failed digest check must not have created any destination",
        )

        // A wrong assetBytes fails it too — a separate pin from the digest, separately load-bearing.
        const wrongBytes = freshRetainedPackageFixture("inventory-bytes")
        rewrite(
            wrongBytes,
            (inventory) => (inventory.assets[0].bytes = 628_341),
            (manifest) => (manifest.asset.bytes = 628_341),
        )
        const bytesResult = runFixture(wrongBytes)
        assert.notEqual(bytesResult.status, 0)
        assert.match(bytesResult.stderr, /Runtime asset mismatch/)

        // The license closure comes from the inventory: a file it names must actually be there.
        const missingLicense = freshRetainedPackageFixture("inventory-license")
        rmSync(join(missingLicense, "lib", "accounting", "licenses", "ctok-MIT.txt"))
        const licenseResult = runFixture(missingLicense)
        assert.notEqual(licenseResult.status, 0)
        assert.match(licenseResult.stderr, /must contain exactly/)

        // And the root of trust is VALIDATED, not merely parsed: a malformed inventory stops the
        // build rather than shipping an unverifiable closure.
        const malformed = freshRetainedPackageFixture("inventory-malformed")
        rewrite(malformed, (inventory) => (inventory.schemaVersion = "cp-ctx-058:other"))
        const malformedResult = runFixture(malformed)
        assert.notEqual(malformedResult.status, 0)
        assert.match(malformedResult.stderr, /Qualified inventory .* is invalid/)
    })

    it("F-G: the copier and the compiled reader agree on inventory validity, duplicates included", () => {
        // THE DEFECT WAS A DIVERGENCE, not a missing check in the abstract. The copier lacked the
        // duplicate-profile-id invariant the compiled reader enforces, so a duplicated profile
        // with a consistent manifest passed the build gate — all eleven files verified — and was
        // then refused by the loader at import. A build gate that admits what its consumer
        // rejects moves the failure from the build to the first session.
        //
        // The assertion is therefore AGREEMENT between the two gates, on BOTH verdicts.
        const inventoryText = (root: string) =>
            readFileSync(join(root, "lib", "accounting", INVENTORY_FILE), "utf8")

        // POSITIVE: a healthy package passes both.
        const healthy = freshRetainedPackageFixture("fg-healthy")
        const healthyResult = runFixture(healthy)
        assert.equal(healthyResult.status, 0, healthyResult.stderr)
        assert.doesNotThrow(() => parseQualifiedInventory(inventoryText(healthy)))

        // NEGATIVE: a duplicated profile id. The duplicate is a copy of an existing entry, so the
        // inventory stays internally consistent and the duplicate itself is what fires rather
        // than some downstream mismatch.
        const duplicate = freshRetainedPackageFixture("fg-duplicate-profile")
        const duplicatePath = join(duplicate, "lib", "accounting", INVENTORY_FILE)
        const inventory = JSON.parse(readFileSync(duplicatePath, "utf8"))
        inventory.profiles.push({ ...inventory.profiles[0] })
        writeFileSync(duplicatePath, JSON.stringify(inventory, null, 4))

        const duplicateResult = runFixture(duplicate)
        assert.notEqual(duplicateResult.status, 0, "the copier must refuse a duplicated profile id")
        assert.match(duplicateResult.stderr, /profiles repeat/)
        assert.throws(() => parseQualifiedInventory(inventoryText(duplicate)), /profiles repeat/)
        assert.equal(
            existsSync(join(duplicate, "dist", "lib", "accounting", "assets")),
            false,
            "a refused inventory must not have created any destination",
        )
    })

    it("contains no cleanup, recursive delete, part-file, fsync, or cwd-relative machinery", () => {
        const source = readFileSync(SCRIPT, "utf8")
        assert.doesNotMatch(source, /rmSync|rm\(|unlink|rmdir|recursive\s*:\s*true/)
        assert.doesNotMatch(source, /\.part|fsync/)
        assert.doesNotMatch(source, /process\.cwd/)
        assert.match(source, /fileURLToPath\(import\.meta\.url\)/)
        assert.match(source, /COPYFILE_EXCL/)
    })
})
