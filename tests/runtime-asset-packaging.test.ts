import { createHash } from "node:crypto"
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { describe, it } from "node:test"
import assert from "node:assert/strict"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, "scripts", "copy-runtime-assets.mjs")
const SOURCE_ACCOUNTING = join(ROOT, "lib", "accounting")
const ASSET_FILES = ["claude_utok_wasm_v5.wasm", "selected-ctok-v5-opus.json"]
const LICENSE_FILES = [
    "NOTICES.md",
    "Unicode-License.txt",
    "ctok-MIT.txt",
    "oh-my-pi-MIT.txt",
    "ruzstd-MIT.txt",
    "xutf-MIT.txt",
]

function sha256(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex")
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
    writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@defendthedisabled/intelligent-context-management" }),
    )
    copyFileSync(SCRIPT, join(root, "scripts", "copy-runtime-assets.mjs"))
    for (const file of ASSET_FILES) {
        copyFileSync(
            join(SOURCE_ACCOUNTING, "assets", file),
            join(root, "lib", "accounting", "assets", file),
        )
    }
    for (const file of LICENSE_FILES) {
        copyFileSync(
            join(SOURCE_ACCOUNTING, "licenses", file),
            join(root, "lib", "accounting", "licenses", file),
        )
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
        assert.deepEqual(
            readdirSync(join(SOURCE_ACCOUNTING, "assets")).sort(),
            [...ASSET_FILES].sort(),
        )
        assert.deepEqual(
            readdirSync(join(SOURCE_ACCOUNTING, "licenses")).sort(),
            [...LICENSE_FILES].sort(),
        )

        const manifest = JSON.parse(
            readFileSync(join(SOURCE_ACCOUNTING, "assets", "selected-ctok-v5-opus.json"), "utf8"),
        )
        assert.equal(manifest.profile.profileId, "selectedCtokV5Opus")
        assert.equal(manifest.profile.algorithmRevision, "utok-wasm-v5-only-v1")
        assert.equal(manifest.runtime.family, 2)
        assert.deepEqual(manifest.runtime.imports, [])
        assert.deepEqual(manifest.runtime.requiredExports, [
            { name: "memory", kind: "memory" },
            { name: "alloc", kind: "function" },
            { name: "dealloc", kind: "function" },
            { name: "count", kind: "function" },
        ])
        assert.equal(
            manifest.provenance.candidateRepositoryCommit,
            "ec7db2bcb936b17ee6beb37643ce6d8e6ecdb73f",
        )
        assert.equal(
            manifest.provenance.candidateManifestSha256,
            "cebeb60cd358540cbf1faf9baa58e3db517d7fc80662b24689754dcef1e21049",
        )
        for (const license of manifest.licenses) {
            const licensePath = join(SOURCE_ACCOUNTING, "licenses", license.file)
            assert.equal(readFileSync(licensePath).byteLength, license.bytes)
            assert.equal(sha256(licensePath), license.sha256)
        }
        assert.equal(
            sha256(join(SOURCE_ACCOUNTING, "assets", "claude_utok_wasm_v5.wasm")),
            manifest.runtime.sha256,
        )
        assert.equal(
            readFileSync(join(SOURCE_ACCOUNTING, "assets", "claude_utok_wasm_v5.wasm")).byteLength,
            543_926,
        )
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
        assert.doesNotMatch(sourceFiles, /\.normalize\(/)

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
        assert.deepEqual(packageJson.files, ["dist/", "bin/", "README.md", "LICENSE"])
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
        assert.equal(report.files.length, 8)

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
        assert.deepEqual(
            readdirSync(join(root, "dist", "lib", "accounting", "assets")).sort(),
            [...ASSET_FILES].sort(),
        )
        assert.deepEqual(
            readdirSync(join(root, "dist", "lib", "accounting", "licenses")).sort(),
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
        assert.equal(report.files.length, 8)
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

    it("contains no cleanup, recursive delete, part-file, fsync, or cwd-relative machinery", () => {
        const source = readFileSync(SCRIPT, "utf8")
        assert.doesNotMatch(source, /rmSync|rm\(|unlink|rmdir|recursive\s*:\s*true/)
        assert.doesNotMatch(source, /\.part|fsync/)
        assert.doesNotMatch(source, /process\.cwd/)
        assert.match(source, /fileURLToPath\(import\.meta\.url\)/)
        assert.match(source, /COPYFILE_EXCL/)
    })
})
