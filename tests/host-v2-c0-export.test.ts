import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { verifyC0Export } from "../scripts/c0-export.mjs"

const manifestPath = "packages/core/test/acf/context/manifest.json"
const sourcePath = "packages/core/src/acf/context/fixture.ts"
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")

function fixture(t: { after: (fn: () => void) => void }, source = "export const api = 1\n") {
    const root = mkdtempSync(join(tmpdir(), "icm3-c0-hash-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const manifest = {
        paths: [sourcePath, manifestPath],
        hashes: [{ path: sourcePath, sha256: sha256(source) }],
    }
    for (const path of manifest.paths) mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, sourcePath), source)
    const bytes = JSON.stringify(manifest, null, 2) + "\n"
    writeFileSync(join(root, manifestPath), bytes)
    return { root, manifest, manifestSha256: sha256(bytes) }
}

test("C0 hash verifier accepts exact LF files against embedded hashes and an external self-hash", (t) => {
    const { root, manifestSha256 } = fixture(t)
    const result = verifyC0Export(root, manifestSha256)
    assert.equal(result.files.length, result.manifest.paths.length)
    assert.equal(
        result.files.find((file: { path: string; sha256: string }) => file.path === manifestPath)
            ?.sha256,
        manifestSha256,
    )
})

test("C0 embedded hash mismatch refuses a physically changed file, not a recomputed receipt", (t) => {
    const { root, manifestSha256 } = fixture(t)
    writeFileSync(join(root, sourcePath), "export const api = 2\n")
    assert.throws(() => verifyC0Export(root, manifestSha256), /embedded hash mismatch/)
})

test("C0 manifest self-hash mismatch refuses a physically changed manifest", (t) => {
    const { root, manifestSha256 } = fixture(t)
    const bytes = readFileSync(join(root, manifestPath), "utf8")
    writeFileSync(join(root, manifestPath), bytes + "\n")
    assert.throws(() => verifyC0Export(root, manifestSha256), /manifest self-hash mismatch/)
})

test("C0 verifier rejects missing, duplicate and unlisted embedded hashes", (t) => {
    const { root, manifest } = fixture(t)
    for (const hashes of [
        [],
        [...manifest.hashes, ...manifest.hashes],
        [...manifest.hashes, { path: "packages/other.ts", sha256: "a".repeat(64) }],
    ]) {
        const bytes = JSON.stringify({ ...manifest, hashes }) + "\n"
        writeFileSync(join(root, manifestPath), bytes)
        assert.throws(() => verifyC0Export(root, sha256(bytes)), /hash every|invalid embedded/)
    }
})

test("C0 verifier requires LF even when a CRLF file matches its declared hash", (t) => {
    const { root, manifestSha256 } = fixture(t, "export const api = 1\r\n")
    assert.throws(() => verifyC0Export(root, manifestSha256), /not LF/)
})
