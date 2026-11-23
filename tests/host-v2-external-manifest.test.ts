// Author: Partner-Opus 2026-11-09T12:33-06:00 — the external manifest's seal/verify pair accepts a built packet and refuses
// each confusable broken one (scripts/v2/external-manifest.ts).
// Edited by: Partner-Opus 2026-11-09T14:20-06:00 — review fixes: descriptor identity bound to the verified MANIFEST.json, the
// co-tenancy harness's member rule, ancestor reparse points, and an expected manifest SHA-256.
// Edited by: Partner-Opus 2026-11-22T22:45-06:00 — ICM 3.0.3: verify runs on any Bun that can run it, reports the runtime the
// seal recorded, and falls back to Windows PowerShell; seal alone keeps the maintainers' pinned runtime.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, rmdirSync, readFileSync, appendFileSync, symlinkSync, existsSync } from "node:fs"
import { basename, delimiter, dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import {
    assertMemberPath, assertSealRuntime, sealPacket, verifyExternal, verifyExternalBytes, verifyPacket, PACKET_BUN_SHA256, PACKET_BUN_VERSION,
    type ExternalManifest,
} from "../scripts/v2/external-manifest"

const COMMIT = "a".repeat(40)
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const blob = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")

/** A packet in scripts/v2/build.ts's shape: files, then a self-excluded MANIFEST.json listing them. */
function packet(overrides: Record<string, unknown> = {}, extra: Record<string, string> = {}, parent = tmpdir()): string {
    const root = mkdtempSync(join(parent, "icm-external-manifest-"))
    const files: Record<string, string> = { "server.js": "export default {}\n", "bin/icm-cmd": "#!/bin/sh\n", "INSTALL.md": "# Install\n", ...extra }
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    const entries = Object.keys(files).sort().map((path) => {
        const bytes = readFileSync(join(root, path))
        return { path, size: bytes.byteLength, sha256: sha(bytes), gitBlobId: blob(bytes) }
    })
    const manifest = { schema: "icm-v2-packet-v2", sourceCommit: COMMIT, sourceDirty: false, hostPin: "b".repeat(40), bun: "1.4.4", manifestSelfExcluded: true, files: entries, ...overrides }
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
            assert.equal(result.hostPin, "b".repeat(40))
            assert.equal(manifest.runtime.version, "1.4.4")
            assert.match(manifest.notes.coTenancy, /No owner-assertion manifest is supplied/)
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    const broken: [string, (root: string, manifest: ExternalManifest) => void, RegExp][] = [
        ["one changed byte", (root) => appendFileSync(join(root, "server.js"), " "), /size drift|content drift/],
        ["an extra file", (root) => writeFileSync(join(root, "extra.js"), "x"), /closure differs/],
        ["a missing file", (root) => rmSync(join(root, "INSTALL.md")), /closure differs/],
        ["a root package.json", (root) => writeFileSync(join(root, "package.json"), "{}"), /Forbidden root file/],
        ["a credential-candidate name", (root) => writeFileSync(join(root, ".env"), "X=1"), /Unsafe or excluded/],
        // ICM 3.0.3: a runtime record of the wrong shape is refused; another well-formed runtime verifies (below).
        ["a runtime record with no version", (_root, manifest) => { (manifest.runtime as any).version = undefined }, /identity\/runtime/],
        ["a runtime record whose digest is not SHA-256", (_root, manifest) => { manifest.runtime.sha256 = "not-a-digest" }, /identity\/runtime/],
        ["an unsafe member path", (_root, manifest) => { manifest.files[0].path = "../escape" }, /Unsafe/],
        ["a rewritten MANIFEST.json", (root) => {
            const path = join(root, "MANIFEST.json"), value = JSON.parse(readFileSync(path, "utf8"))
            value.hostPin = "f".repeat(40)
            writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
        }, /size drift|content drift/],
        // Review SHOULD-2: the external descriptor of MANIFEST.json must agree with the verified file, field by field.
        ["a descriptor naming another path", (_root, manifest) => { manifest.inPacketManifest.path = "NOT-MANIFEST.json" }, /differs from the one sealed/],
        ["a descriptor naming another schema", (_root, manifest) => { manifest.inPacketManifest.schema = "wrong" }, /descriptor disagrees/],
        ["a descriptor naming another source", (_root, manifest) => { manifest.inPacketManifest.sourceCommit = "9".repeat(40) }, /descriptor disagrees/],
        ["a descriptor naming another host pin", (_root, manifest) => { manifest.inPacketManifest.hostPin = "f".repeat(40) }, /descriptor disagrees/],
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

    // Review SHOULD-3: the co-tenancy harness's member rule (set-files.ps1:33).
    it("admits ordinary member paths and refuses the names the co-tenancy harness refuses", () => {
        for (const ok of ["server.js", "node_modules/.bin/tsc", "lib/.github/x.js", "a.gitignore", "tsconfig-review.json", "con-figure.js"])
            assert.doesNotThrow(() => assertMemberPath(ok), ok)
        for (const bad of ["accounts.json", "x/ACCOUNTS.JSON", ".git/fixture", "antigravity-accounts.json.bak", "auth.json", ".env.local",
            "service-local.json", "CON", "con.txt", "x/lpt1.log", "nul", "trailing.", "trailing ", "a//b", "a/./b", "a/../b", "a\\b",
            "c:x", "tab\tname", "q?.js", "pipe|.js", "/abs"])
            assert.throws(() => assertMemberPath(bad), /Unsafe or excluded/, JSON.stringify(bad))
    })
    it("refuses to seal a packet holding such a name", () => {
        const extras: Record<string, string>[] = [{ "accounts.json": "{}" }, { ".git/fixture": "x" }]
        for (const extra of extras) {
            const root = packet({}, extra)
            try { assert.throws(() => seal(root), /Unsafe or excluded/) } finally { rmSync(root, { recursive: true, force: true }) }
        }
    })
    it("refuses a packet below a junction or symlinked ancestor, and admits the same packet by its real path", { skip: process.platform !== "win32" }, () => {
        const parent = mkdtempSync(join(tmpdir(), "icm-external-ancestor-"))
        const link = `${parent}-link`
        try {
            const root = packet({}, {}, parent)
            const manifest = seal(root)
            symlinkSync(parent, link, "junction")
            assert.equal(verifyPacket(root, manifest).files, 4, "the real path verifies")
            assert.throws(() => verifyPacket(join(link, basename(root)), manifest), /ancestor reparse point/)
        } finally {
            if (existsSync(link)) rmdirSync(link) // removes the junction itself, not its target
            rmSync(parent, { recursive: true, force: true })
        }
    })
    it("with an expected SHA-256, verifies only the manifest file that receipt names", () => {
        const root = packet()
        const out = join(dirname(root), `${basename(root)}-manifest.json`)
        try {
            const manifest = seal(root)
            writeFileSync(out, JSON.stringify({ files: manifest.files.length, manifest }, null, 2) + "\n")
            const right = sha(readFileSync(out))
            assert.equal(verifyExternal(out, root, right).expectedManifestSha256, "matched")
            assert.equal(verifyExternal(out, root).expectedManifestSha256, "not given")
            assert.throws(() => verifyExternal(out, root, "0".repeat(64)), /not the expected/)
            assert.throws(() => verifyExternal(out, root, "not-a-hash"), /not the expected/)
        } finally {
            rmSync(out, { force: true })
            rmSync(root, { recursive: true, force: true })
        }
    })
    it("hashes and verifies the same manifest bytes: A's receipt never admits packet B (review R-S1)", () => {
        const a = packet(), b = packet({ sourceCommit: COMMIT }, { "server.js": "export default { b: true }\n" })
        try {
            const rawA = Buffer.from(JSON.stringify({ manifest: seal(a) }, null, 2) + "\n")
            const rawB = Buffer.from(JSON.stringify({ manifest: seal(b) }, null, 2) + "\n")
            const shaA = sha(rawA)
            assert.equal(verifyExternalBytes(rawA, a, shaA).expectedManifestSha256, "matched", "A, A's manifest, A's receipt")
            assert.throws(() => verifyExternalBytes(rawA, b, shaA), /drift|closure differs/, "B against A's manifest")
            assert.throws(() => verifyExternalBytes(rawB, b, shaA), /not the expected/, "B's manifest against A's receipt")
        } finally {
            rmSync(a, { recursive: true, force: true })
            rmSync(b, { recursive: true, force: true })
        }
    })
})

describe("ICM 3.0.3: verify needs no particular Bun; seal keeps the maintainers' pinned runtime", () => {
    it("reports the runtime the seal recorded and the Bun the packet was built with", () => {
        const root = packet()
        try {
            const result = verifyPacket(root, seal(root), { reparse: false })
            assert.deepEqual(result.sealedWith, { bun: PACKET_BUN_VERSION, sha256: PACKET_BUN_SHA256 })
            assert.equal(result.builtWithBun, "1.4.4")
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    it("verifies a manifest whose seal recorded another well-formed runtime, and reports that runtime", () => {
        // CONTROL for the malformed-record refusals above: the record is evidence, not a condition on the bytes.
        const root = packet()
        try {
            const manifest = seal(root)
            manifest.runtime = { version: "1.4.2", executable: "another pinned Bun", sha256: "1".repeat(64) }
            const result = verifyPacket(root, manifest, { reparse: false })
            assert.equal(result.files, 4)
            assert.deepEqual(result.sealedWith, { bun: "1.4.2", sha256: "1".repeat(64) })
            appendFileSync(join(root, "server.js"), " ")
            assert.throws(() => verifyPacket(root, manifest, { reparse: false }), /size drift|content drift/, "its bytes are still checked")
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    it("the recorded digest must be a SHA-256 string: an unpinned runtime's string verifies; the same digest in an array is refused", () => {
        const root = packet()
        try {
            const manifest = seal(root)
            manifest.runtime = { version: "1.4.5", executable: "an unpinned Bun", sha256: "a".repeat(64) }
            assert.deepEqual(verifyPacket(root, manifest, { reparse: false }).sealedWith, { bun: "1.4.5", sha256: "a".repeat(64) })
            ;(manifest.runtime as any).sha256 = ["a".repeat(64)]
            assert.throws(() => verifyPacket(root, manifest, { reparse: false }), /identity\/runtime/)
            ;(manifest.runtime as any).sha256 = "a".repeat(64)
            ;(manifest.runtime as any).version = ["1.4.5"]
            assert.throws(() => verifyPacket(root, manifest, { reparse: false }), /identity\/runtime/, "a version in an array is refused too")
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    it("seal accepts only the pinned runtime, naming it as qualification evidence and not a requirement to verify", () => {
        assert.doesNotThrow(() => assertSealRuntime(PACKET_BUN_VERSION, PACKET_BUN_SHA256))
        assert.doesNotThrow(() => assertSealRuntime(PACKET_BUN_VERSION, PACKET_BUN_SHA256.toLowerCase()), "the digest's case does not matter")
        for (const [version, digest, label] of [
            ["1.4.2", "15277C59".padEnd(64, "0"), "another Bun version"],
            [PACKET_BUN_VERSION, "0".repeat(64), "another build of the pinned version"],
            [undefined, "0".repeat(64), "not Bun"],
        ] as const) {
            assert.throws(() => assertSealRuntime(version, digest), (error: Error) =>
                error.message.includes(`runs only on the Bun ${PACKET_BUN_VERSION} executable with SHA-256 ${PACKET_BUN_SHA256}`)
                && error.message.includes("qualification evidence") && error.message.includes("Verifying a packet needs no particular Bun"), label)
        }
    })
    it("the Windows reparse check falls back to Windows PowerShell when pwsh cannot be started", { skip: process.platform !== "win32" }, () => {
        const parent = mkdtempSync(join(tmpdir(), "icm-external-fallback-"))
        const link = `${parent}-link`
        const saved = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
        const systemRoot = process.env.SystemRoot ?? "C:\\Windows"
        try {
            const root = packet({}, {}, parent)
            const manifest = seal(root)
            symlinkSync(parent, link, "junction")
            process.env.PATH = join(systemRoot, "System32") // no pwsh on it
            assert.equal(verifyPacket(root, manifest).files, 4, "the real path verifies without pwsh")
            // CONTROL: the fallback really runs the check; a junction ancestor is still refused without pwsh.
            assert.throws(() => verifyPacket(join(link, basename(root)), manifest), /ancestor reparse point/)
            // With no PowerShell at all, verify is refused naming what it needs.
            process.env.SystemRoot = join(parent, "no-windows-here")
            assert.throws(() => verifyPacket(root, manifest), /needs PowerShell, and neither pwsh nor .*powershell\.exe could be started/)
        } finally {
            process.env.PATH = saved.PATH
            if (saved.SystemRoot === undefined) delete process.env.SystemRoot
            else process.env.SystemRoot = saved.SystemRoot
            if (existsSync(link)) rmdirSync(link) // removes the junction itself, not its target
            rmSync(parent, { recursive: true, force: true })
        }
    })
})

// The verifier as shipped in a packet, run by real runtimes. Node, which runs this suite, runs it in every run (Node strips
// the file's TypeScript types). ICM_TEST_VERIFIER_BUNS lists Bun executables to run it on as well, separated like PATH;
// unset, the Bun runs skip. tests/README.md describes it.
const VERIFIER = readFileSync(new URL("../scripts/v2/external-manifest.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
const SEAL_SCRIPT = fileURLToPath(new URL("../scripts/v2/external-manifest.ts", import.meta.url))
const VERIFIER_BUNS = (process.env.ICM_TEST_VERIFIER_BUNS ?? "").split(delimiter).map((path) => path.trim()).filter(Boolean)
const runtimes: Array<{ label: string; executable: string; bun: boolean }> = [
    { label: `Node ${process.versions.node}`, executable: process.execPath, bun: false },
    ...VERIFIER_BUNS.map((executable) => ({ label: `Bun at ${executable}`, executable, bun: true })),
]

/** A packet carrying the shipped verifier, sealed in-process, with its receipt file and the receipt's SHA-256. */
function shippedPacket(): { root: string; receipt: string; receiptSha256: string } {
    const root = packet({}, { "external-manifest.ts": VERIFIER })
    const receipt = join(dirname(root), `${basename(root)}-manifest.json`)
    const bytes = Buffer.from(JSON.stringify({ files: 5, manifest: seal(root) }, null, 2) + "\n")
    writeFileSync(receipt, bytes, { flag: "wx" })
    return { root, receipt, receiptSha256: sha(bytes) }
}
function run(executable: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
    const result = spawnSync(executable, args, { cwd: tmpdir(), encoding: "utf8", env, timeout: 120_000 })
    const lastLine = result.stdout.trim().split(/\r?\n/).at(-1) ?? ""
    let json: any
    try { json = JSON.parse(lastLine) } catch { json = undefined }
    return { exit: result.status, json, stderr: result.stderr, error: result.error }
}
const runtimeVersion = (executable: string) => spawnSync(executable, ["--version"], { encoding: "utf8" }).stdout.trim()

describe("ICM 3.0.3: the shipped verifier on real runtimes", () => {
    it("lists the Bun runtimes it was given", { skip: VERIFIER_BUNS.length ? false : "ICM_TEST_VERIFIER_BUNS is unset" }, () => {
        for (const executable of VERIFIER_BUNS) assert.ok(existsSync(executable), `${executable} exists`)
    })
    for (const runtime of runtimes) {
        it(`${runtime.label}: verifies a good packet; refuses a replaced byte and an added one`, () => {
            const { root, receipt, receiptSha256 } = shippedPacket()
            const script = join(root, "external-manifest.ts")
            try {
                const good = run(runtime.executable, [script, "verify", receipt, root, "--expect-sha256", receiptSha256])
                assert.equal(good.exit, 0, `${good.stderr}${good.error ?? ""}`)
                assert.equal(good.json?.verified, true)
                assert.equal(good.json?.expectedManifestSha256, "matched")
                assert.equal(good.json?.files, 5)
                assert.deepEqual(good.json?.sealedWith, { bun: PACKET_BUN_VERSION, sha256: PACKET_BUN_SHA256 })
                const version = runtime.bun ? runtimeVersion(runtime.executable) : process.versions.node
                assert.equal(good.json?.verifiedWith, `${runtime.bun ? "Bun" : "Node"} ${version.replace(/^v/, "")}`)

                // A same-length replacement: only a byte comparison catches it, so a size-only verifier cannot pass.
                const file = join(root, "server.js"), bytes = readFileSync(file)
                bytes[0] = bytes[0] === 0x65 ? 0x45 : 0x65 // "e" <-> "E"
                writeFileSync(file, bytes)
                const replaced = run(runtime.executable, [script, "verify", receipt, root, "--expect-sha256", receiptSha256])
                assert.notEqual(replaced.exit, 0)
                assert.match(replaced.stderr, /Packet content drift: server\.js/)

                appendFileSync(file, " ")
                const tampered = run(runtime.executable, [script, "verify", receipt, root, "--expect-sha256", receiptSha256])
                assert.notEqual(tampered.exit, 0)
                assert.match(tampered.stderr, /Packet size drift: server\.js/)
            } finally {
                rmSync(receipt, { force: true })
                rmSync(root, { recursive: true, force: true })
            }
        })
        it(`${runtime.label}: verifies with no pwsh on PATH, through Windows PowerShell`, { skip: process.platform !== "win32" }, () => {
            const { root, receipt, receiptSha256 } = shippedPacket()
            try {
                const env = { ...process.env, PATH: join(process.env.SystemRoot ?? "C:\\Windows", "System32") }
                const good = run(runtime.executable, [join(root, "external-manifest.ts"), "verify", receipt, root, "--expect-sha256", receiptSha256], env)
                assert.equal(good.exit, 0, `${good.stderr}${good.error ?? ""}`)
                assert.equal(good.json?.verified, true)
            } finally {
                rmSync(receipt, { force: true })
                rmSync(root, { recursive: true, force: true })
            }
        })
        it(`${runtime.label}: seal refuses this runtime unless it is the pinned one`, () => {
            const target = packet()
            const out = join(dirname(target), `${basename(target)}-sealed.json`)
            try {
                const sealed = run(runtime.executable, [SEAL_SCRIPT, "seal", target, out])
                assert.notEqual(sealed.exit, 0, "this fixture is never sealable: its MANIFEST.json names another source commit")
                assert.equal(existsSync(out), false)
                const digest = sha(readFileSync(runtime.executable)).toUpperCase()
                const pinned = runtime.bun && runtimeVersion(runtime.executable) === PACKET_BUN_VERSION && digest === PACKET_BUN_SHA256
                if (pinned) assert.doesNotMatch(sealed.stderr, /runs only on/, "CONTROL: the pinned runtime passes seal's runtime rule")
                else assert.match(sealed.stderr, new RegExp(`runs only on the Bun ${PACKET_BUN_VERSION.replaceAll(".", "\\.")} executable`))
            } finally {
                rmSync(out, { force: true })
                rmSync(target, { recursive: true, force: true })
            }
        })
    }
})
