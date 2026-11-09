// Author: Partner-Opus 2026-11-09T12:33-06:00 — the external manifest's seal/verify pair accepts a built packet and refuses
// each confusable broken one (scripts/v2/external-manifest.ts).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, appendFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { sealPacket, verifyPacket, PACKET_BUN_SHA256, type ExternalManifest } from "../scripts/v2/external-manifest"

const COMMIT = "a".repeat(40)
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const blob = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")

/** A packet in scripts/v2/build.ts's shape: files, then a self-excluded MANIFEST.json listing them. */
function packet(overrides: Record<string, unknown> = {}): string {
    const root = mkdtempSync(join(tmpdir(), "icm-external-manifest-"))
    const files: Record<string, string> = { "server.js": "export default {}\n", "bin/icm-cmd": "#!/bin/sh\n", "INSTALL.md": "# Install\n" }
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    const entries = Object.keys(files).sort().map((path) => {
        const bytes = readFileSync(join(root, path))
        return { path, size: bytes.byteLength, sha256: sha(bytes), gitBlobId: blob(bytes) }
    })
    const manifest = { schema: "icm-v2-packet-v2", sourceCommit: COMMIT, sourceDirty: false, hostPin: "b".repeat(40), bun: "1.4.2", manifestSelfExcluded: true, files: entries, ...overrides }
    writeFileSync(join(root, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n")
    return root
}
const seal = (root: string): ExternalManifest => sealPacket({
    packet: root, sourceCommit: COMMIT, lockSha256: "c".repeat(64), scriptCommit: COMMIT,
    materializer: { path: "scripts/v2/external-manifest.ts", commit: COMMIT, gitBlob: "d".repeat(40), sha256: "e".repeat(64) },
    sealer: { executable: "bun", sha256: PACKET_BUN_SHA256 },
})

describe("external manifest (seal and verify)", () => {
    it("seals every packet file, MANIFEST.json included, and verifies the same bytes", () => {
        const root = packet()
        try {
            const manifest = seal(root)
            assert.deepEqual(manifest.files.map((file) => file.path), ["INSTALL.md", "MANIFEST.json", "bin/icm-cmd", "server.js"])
            const result = verifyPacket(root, manifest)
            assert.equal(result.files, 4)
            assert.equal(manifest.runtime.version, "1.4.2")
    assert.match(manifest.notes.coTenancy, /H4 \(owner assertions\) is UNESTABLISHED/)
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    const broken: [string, (root: string, manifest: ExternalManifest) => void, RegExp][] = [
        ["one changed byte", (root) => appendFileSync(join(root, "server.js"), " "), /size drift|content drift/],
        ["an extra file", (root) => writeFileSync(join(root, "extra.js"), "x"), /closure differs/],
        ["a missing file", (root) => rmSync(join(root, "INSTALL.md")), /closure differs/],
        ["a root package.json", (root) => writeFileSync(join(root, "package.json"), "{}"), /Forbidden root file/],
        ["a credential-candidate name", (root) => writeFileSync(join(root, ".env"), "X=1"), /Excluded file/],
        ["another runtime", (_root, manifest) => { manifest.runtime.sha256 = "0".repeat(64) }, /identity\/runtime/],
        ["an unsafe member path", (_root, manifest) => { manifest.files[0].path = "../escape" }, /Unsafe/],
        ["a rewritten MANIFEST.json", (root) => {
            const path = join(root, "MANIFEST.json"), value = JSON.parse(readFileSync(path, "utf8"))
            value.hostPin = "f".repeat(40)
            writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
        }, /size drift|content drift/],
    ]
    for (const [name, damage, error] of broken) {
        it(`refuses ${name}`, () => {
            const root = packet()
            try {
                const manifest = seal(root)
                damage(root, manifest)
                assert.throws(() => verifyPacket(root, manifest, { reparse: false }), error)
            } finally { rmSync(root, { recursive: true, force: true }) }
        })
    }
    it("refuses to seal a packet whose MANIFEST.json disagrees with its bytes", () => {
        const root = packet()
        try {
            appendFileSync(join(root, "server.js"), " ")
            assert.throws(() => seal(root), /disagrees with the packet bytes/)
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    it("refuses to seal a dirty or foreign build", () => {
        for (const [overrides, error] of [[{ sourceDirty: true }, /dirty/], [{ sourceCommit: "9".repeat(40) }, /names source/], [{ bun: "1.4.3" }, /built with Bun/]] as const) {
            const root = packet(overrides)
            try { assert.throws(() => seal(root), error) } finally { rmSync(root, { recursive: true, force: true }) }
        }
    })
})
