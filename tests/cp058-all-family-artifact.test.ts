import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    CLAUDE_UTOK_ALL_FAMILY_ARTIFACT,
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
    loadClaudeUtokV5OpusCounter,
    loadClaudeUtokV5SonnetCounter,
} from "../lib/accounting/claude-utok-all-family.js"
import { wasmAssetEngineTelemetry } from "../lib/accounting/wasm-asset-engine.js"
import { getWebAssemblyHost } from "../lib/accounting/webassembly-runtime.js"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const SOURCE_ACCOUNTING = join(ROOT, "lib", "accounting")
const SONNET_FIXTURE = join(ROOT, "tests", "fixtures", "cp058-sonnet5-live.json")

const ASSET_FILES = [
    "claude_utok_wasm_all_family.wasm",
    "claude_utok_wasm_v5.wasm",
    "claude-utok-all-family.json",
    "selected-ctok-v5-opus.json",
]
const LICENSE_FILES = [
    "NOTICES.md",
    "oh-my-pi-MIT.txt",
    "ctok-MIT.txt",
    "xutf-MIT.txt",
    "ruzstd-MIT.txt",
    "Unicode-License.txt",
]

/**
 * Run the REAL packaging copier into a temp package root and return its `dist` asset directory.
 *
 * T1 requires conformance against the PACKED artifact rather than a source wrapper: the named
 * production risk is a wrapper selecting family 3 while the shipped binary traps, which only bytes
 * that went through packaging can retire.
 */
function packedAssetDirectory(name: string): URL {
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
    const result = spawnSync(process.execPath, [join(root, "scripts", "copy-runtime-assets.mjs")], {
        encoding: "utf8",
    })
    assert.equal(result.status, 0, `packaging failed: ${result.stderr}`)
    // Trailing separator: the loader resolves its files with `new URL(file, assetDirectory)`.
    return pathToFileURL(join(root, "dist", "lib", "accounting", "assets") + "\\")
}

/** Raw ABI over the packed bytes, for the family-range and full-message checks. */
function packedExports(assetDirectory: URL): Record<string, any> {
    const bytes = readFileSync(new URL(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.file, assetDirectory))
    const host = getWebAssemblyHost()
    assert.ok(host !== null, "the test host must provide WebAssembly")
    assert.ok(host.Instance !== undefined, "the test host must provide synchronous instantiation")
    const module = new host.Module(bytes)
    return new host.Instance(module, {}).exports as Record<string, any>
}

function callWasm(exports: Record<string, any>, fn: string, text: string, family: number): number {
    const encoded = new TextEncoder().encode(text)
    const pointer = exports.alloc(encoded.length)
    new Uint8Array(exports.memory.buffer, pointer, encoded.length).set(encoded)
    try {
        return exports[fn](pointer, encoded.length, family)
    } finally {
        exports.dealloc(pointer, encoded.length)
    }
}

describe("CP-ctx-058 A2 — the all-family Claude artifact and its two facades", () => {
    it("pins the artifact and the committed Sonnet fixture before asserting anything about them", () => {
        // FIXTURE PREMISE FIRST. A conformance claim over a fixture whose own identity is unchecked
        // establishes nothing; a malformed fixture must fail AS a fixture, not as a defect.
        assert.equal(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.bytes, 628_342)
        assert.equal(
            CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.sha256,
            "7b55ece284358392ddae7a20457dd1a4acc77425921a625e0d09aaa7e6a10f33",
        )
        assert.equal(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.opusFamily, 2)
        assert.equal(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.sonnetFamily, 3)

        const fixtureBytes = readFileSync(SONNET_FIXTURE)
        assert.equal(fixtureBytes.byteLength, 5_203)
        assert.equal(
            createHash("sha256").update(fixtureBytes).digest("hex"),
            "6ea5dfc68cf1f13d76a732bb42cb18296ec25614fcdc400d3b30c4b7eb29b6b3",
        )
        const rows = JSON.parse(fixtureBytes.toString("utf8"))
        assert.equal(rows.length, 63)

        // Two distinct profiles over ONE asset — the property A2's second facade depends on.
        assert.equal(
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId,
            CLAUDE_UTOK_V5_SONNET_DESCRIPTOR.assetId,
        )
        assert.notEqual(
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            CLAUDE_UTOK_V5_SONNET_DESCRIPTOR.profileId,
        )
        assert.notEqual(
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.algorithmRevision,
            CLAUDE_UTOK_V5_SONNET_DESCRIPTOR.algorithmRevision,
        )
    })

    it("builds ONE engine for both facades, from packed bytes", async () => {
        const assetDirectory = packedAssetDirectory("shared")
        const before = wasmAssetEngineTelemetry()
        const opus = await loadClaudeUtokV5OpusCounter({ assetDirectory })
        const sonnet = await loadClaudeUtokV5SonnetCounter({ assetDirectory })
        const after = wasmAssetEngineTelemetry()

        // The claim A2 makes and §7.6 item 1 says the LOADER must prove: one preparation is not one
        // engine. A mutation that instantiates per facade advances these by two.
        assert.equal(after.modules - before.modules, 1, "two facades must compile one module")
        assert.equal(after.instances - before.instances, 1, "two facades must share one instance")

        // ...and they are nonetheless distinct counters with distinct identities.
        assert.notEqual(opus, sonnet)
        assert.equal(opus.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(sonnet.profileId, CLAUDE_UTOK_V5_SONNET_DESCRIPTOR.profileId)
    })

    it("selects genuinely different rules per family, on the trailing-newline ladder", async () => {
        const assetDirectory = packedAssetDirectory("ladder")
        const opus = await loadClaudeUtokV5OpusCounter({ assetDirectory })
        const sonnet = await loadClaudeUtokV5SonnetCounter({ assetDirectory })

        // CP §2.2's calibration control. Family 2 strips trailing raw ASCII whitespace, so 16 and 17
        // newlines count alike; family 3's ladder distinguishes them. If both facades shared one
        // family this contrast would collapse — which is what makes it the discriminator rather
        // than a decoration.
        assert.equal(opus.count("hello" + "\n".repeat(16)), 2)
        assert.equal(opus.count("hello" + "\n".repeat(17)), 2)
        assert.equal(sonnet.count("hello" + "\n".repeat(16)), 2)
        assert.equal(sonnet.count("hello" + "\n".repeat(17)), 3)
    })

    it("reproduces the retained Opus body vectors exactly on the new artifact", async () => {
        const assetDirectory = packedAssetDirectory("opus")
        const opus = await loadClaudeUtokV5OpusCounter({ assetDirectory })
        // The Phase-B V5 vectors the shipped Opus profile has always been held to. Reproducing them
        // on the NEW bytes is the evidence that the artifact swap preserves the Opus rule; the
        // U+0897 rows are the Unicode-15.1 data pin the candidate deliberately retains.
        const vectors: ReadonlyArray<readonly [string, number]> = [
            ["", 0],
            ["hello world\n", 3],
            ["test\u0897text", 5],
            ["a\u0897\u0301b", 6],
            ["a\u0301\u0897b", 5],
            ["x\u{105d2}\u0307y", 8],
            ["x\u{105c9}y", 6],
        ]
        for (const [text, expected] of vectors) {
            assert.equal(opus.count(text), expected, JSON.stringify(text))
        }
    })

    it("matches all 63 recorded Sonnet count_tokens rows through family 3", () => {
        const assetDirectory = packedAssetDirectory("sonnet")
        const exports = packedExports(assetDirectory)
        const rows: ReadonlyArray<{ text: string; count: number }> = JSON.parse(
            readFileSync(SONNET_FIXTURE, "utf8"),
        )
        assert.equal(rows.length, 63, "assert the population before claiming a rate over it")

        // These are FULL-MESSAGE provider counts (body + per-family frame), so they are reached
        // through `message_count`, not the product body counter. Comparing them against `count`
        // would silently compare two different quantities.
        let exact = 0
        for (const row of rows) {
            if (callWasm(exports, "message_count", row.text, 3) === row.count) exact += 1
        }
        assert.equal(exact, 63)

        // CONFUSABLE NEGATIVE through the same instrument: the Opus family must NOT reproduce these
        // whitespace-heavy rows. W measured 45/63; a family selector that did nothing would score 63.
        let opusExact = 0
        for (const row of rows) {
            if (callWasm(exports, "message_count", row.text, 2) === row.count) opusExact += 1
        }
        assert.equal(opusExact, 45, "the Opus rule must differ from Sonnet on 18 of the 63 rows")
    })

    it("answers for every registered family and traps outside 0-3", () => {
        const assetDirectory = packedAssetDirectory("families")
        const exports = packedExports(assetDirectory)

        // Families 0 and 1 ANSWER in this build. That is the positive evidence that the packed
        // bytes are the all-family artifact and not the retired `v5-only` binary, which traps for
        // every id but 2. A2 registers nothing for them because no roster model selects them.
        for (const family of [0, 1, 2, 3]) {
            const count = callWasm(exports, "count", "hello world\n", family)
            assert.ok(Number.isSafeInteger(count) && count > 0, `family ${family} must answer`)
        }
        // The low-level unsupported-family case uses an id OUTSIDE 0-3, per A2.
        for (const family of [4, 255]) {
            assert.throws(
                () => callWasm(exports, "count", "hello", family),
                /unreachable|RuntimeError/,
                `family ${family} must be rejected`,
            )
        }
    })
})
