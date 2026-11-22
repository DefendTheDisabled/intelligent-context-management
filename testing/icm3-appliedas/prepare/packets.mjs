// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T07:22-06:00
// CP-ctx-088 native gates: the two ICM packets this harness loads, adapted from testing/icm3-a6final/prepare/import-packet.mjs
// (35cab4f3). Each packet is a byte-for-byte copy checked against its own MANIFEST.json and an external-manifest seal; nothing
// in it is rebuilt, renamed or added.
//   bun packets.mjs import <run-root> <clean-clone> <icm-commit>      the candidate, built in a clean clone at <icm-commit>
//   bun packets.mjs copy   <run-root> <a6final-venue> <icm-commit>    an already sealed packet copied from another venue (read-only)
//   bun packets.mjs verify <run-root> <icm-commit>                     recheck a packet already in the run root
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
// verify-packet.ts's check count on the candidate's common: 9 through 72dc3f5d, 10 from 3.0.0's icm-cmd version check.
const VERIFY_CHECKS = 10

const [mode, root, from, icmArg] = process.argv.slice(2)
assert(/^C:\\ai-work\\testing\\_test-runs\\icm3-appliedas$/i.test(path.resolve(root ?? "")), "run root must be the icm3-appliedas root")
assert.equal(JSON.parse(readFileSync(path.join(root, "owner.json"), "utf8")).session, "ses_e0d0e1e03ffeo6yIYV64g0SqjH")
const icm = mode === "verify" ? from : icmArg
assert.match(icm ?? "", /^[a-f0-9]{40}$/, "full 40-hex ICM commit required")
const i8 = icm.slice(0, 8)
const target = path.join(root, `packet-${i8}`), externalFile = path.join(root, `packet-${i8}-external-manifest.json`)
const receiptFile = path.join(root, `packet-${i8}-receipt.json`)
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const blob = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
const bunJson = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, ["--no-env-file", ...args], { cwd, encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean).at(-1))
function walk(base, directory = "") {
    const files = []
    for (const entry of readdirSync(directory ? path.join(base, directory) : base, { withFileTypes: true })) {
        const rel = directory ? directory + "/" + entry.name : entry.name, full = path.join(base, rel)
        assert(!/^\.env/i.test(entry.name) && !/^(\.npmrc|auth\.json)$/i.test(entry.name), `Credential-candidate file in the packet: ${rel}`)
        assert(!lstatSync(full).isSymbolicLink(), `Linked input refused: ${rel}`)
        if (entry.isDirectory()) files.push(...walk(base, rel))
        else { const bytes = readFileSync(full); files.push({ path: rel, size: bytes.length, sha256: sha(bytes) }) }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path))
}
function checkAgainstManifest(directory) {
    const manifestBytes = readFileSync(path.join(directory, "MANIFEST.json"))
    const manifest = JSON.parse(manifestBytes.toString("utf8"))
    const present = walk(directory).map((f) => f.path).filter((p) => p !== "MANIFEST.json").sort()
    assert.deepEqual(present, manifest.files.map((f) => f.path).sort(), "the packet holds exactly the files its MANIFEST lists")
    for (const entry of manifest.files) {
        const bytes = readFileSync(path.join(directory, entry.path))
        assert.equal(bytes.length, entry.size, `size: ${entry.path}`); assert.equal(sha(bytes), entry.sha256, `sha256: ${entry.path}`)
        assert.equal(blob(bytes), entry.gitBlobId, `git blob: ${entry.path}`)
    }
    return { manifest, manifestSha256: sha(manifestBytes) }
}
const externalVerify = (sha256) => bunJson(root, path.join(target, "external-manifest.ts"), "verify", externalFile, target, "--expect-sha256", sha256)

if (mode === "verify") {
    const receipt = JSON.parse(readFileSync(receiptFile, "utf8"))
    assert.equal(receipt.icm_commit, icm)
    assert.deepEqual(walk(target), receipt.candidate_files, "Packet changed since its receipt")
    assert.equal(checkAgainstManifest(target).manifestSha256, receipt.packet_manifest_sha256)
    assert.equal(sha(readFileSync(externalFile)), receipt.external.sha256, "external manifest changed since its seal")
    const external = externalVerify(receipt.external.sha256)
    console.log(JSON.stringify({ pass: true, icm, files: receipt.candidate_files.length, manifestSha256: receipt.packet_manifest_sha256, external }))
    process.exit(0)
}
for (const existing of [target, externalFile, receiptFile]) assert(!existsSync(existing), `Retain an existing packet; never overwrite (${existing})`)
let receipt
if (mode === "import") {
    const git = (...args) => execFileSync("git", ["--no-optional-locks", "-C", from, ...args], { encoding: "utf8" }).trim()
    assert.equal(git("rev-parse", "HEAD"), icm, "the clean clone's HEAD is the ICM commit")
    assert.equal(git("status", "--porcelain", "--untracked-files=normal"), "", "the clone is clean")
    const built = path.join(from, "packet", "v2")
    const { manifest, manifestSha256 } = checkAgainstManifest(built)
    assert.equal(manifest.sourceCommit, icm); assert.equal(manifest.sourceDirty, false)
    assert.equal(manifest.hostPin, JSON.parse(readFileSync(path.join(from, "c0-pin.json"), "utf8")).commit)
    const verificationBytes = readFileSync(path.join(from, "packet", "verification.json")), verification = JSON.parse(verificationBytes.toString("utf8"))
    assert.equal(verification.sourceCommit, icm); assert.equal(verification.checks.length, VERIFY_CHECKS); assert.equal(verification.providerCalls, 0)
    cpSync(built, target, { recursive: true, errorOnExist: true, force: false })
    assert.equal(checkAgainstManifest(target).manifestSha256, manifestSha256)
    const sealed = bunJson(from, "scripts/v2/external-manifest.ts", "seal", path.join("packet", "v2"), externalFile)
    assert.equal(sealed.sourceCommit, icm); assert.equal(sha(readFileSync(externalFile)), sealed.sha256)
    writeFileSync(path.join(root, `packet-${i8}-verification.json`), verificationBytes, { flag: "wx" })
    receipt = { origin: "built here", source: from, hostPin: manifest.hostPin, packet_manifest_sha256: manifestSha256,
        verification: { sha256: sha(verificationBytes), checks: verification.checks.length }, external: { sha256: sealed.sha256, files: sealed.files } }
} else if (mode === "copy") {
    assert(/^C:\\ai-work\\testing\\_test-runs\\icm3-a6final$/i.test(path.resolve(from)), "copies come only from the a6final venue (read-only)")
    const other = JSON.parse(readFileSync(path.join(from, `packet-${i8}-receipt.json`), "utf8"))
    assert.equal(other.icm_commit, icm); assert.equal(other.kind, "packet")
    const sourceDir = path.join(from, `packet-${i8}`)
    assert.deepEqual(walk(sourceDir), other.candidate_files, "source packet changed since its own receipt")
    assert.equal(checkAgainstManifest(sourceDir).manifestSha256, other.packet_manifest_sha256)
    assert.equal(sha(readFileSync(path.join(from, `packet-${i8}-external-manifest.json`))), other.external.sha256)
    cpSync(sourceDir, target, { recursive: true, errorOnExist: true, force: false })
    cpSync(path.join(from, `packet-${i8}-external-manifest.json`), externalFile, { errorOnExist: true, force: false })
    assert.equal(checkAgainstManifest(target).manifestSha256, other.packet_manifest_sha256)
    receipt = { origin: `copied from ${from}`, sourceReceipt: { source: other.source, source_head: other.source_head, c0: other.c0_commit },
        hostPin: other.packet_manifest.hostPin, packet_manifest_sha256: other.packet_manifest_sha256, external: { sha256: other.external.sha256, files: other.external.files } }
} else throw new Error(`unknown mode ${mode}`)
const files = walk(target)
const external = externalVerify(receipt.external.sha256)
receipt = { schema: "icm3-appliedas-packet-v1", icm_commit: icm, ...receipt, externalVerifiedCopy: external,
    candidate_files: files, candidate_total_bytes: files.reduce((n, f) => n + f.size, 0), at: new Date().toISOString() }
writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ pass: true, packet: target, icm, files: files.length, manifestSha256: receipt.packet_manifest_sha256,
    server: files.find((f) => f.path === "server.js")?.sha256, external: receipt.external.sha256 }))
