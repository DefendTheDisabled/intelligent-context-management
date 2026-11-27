// Copied from testing/icm3-a6final/prepare/extract-core.mjs (35cab4f3) by Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20 for CP-ctx-088's native gates:
// only the venue (the icm3-appliedas run root) and its owner check differ.
// Author: Associate-Opus (ses_e410670d1ffeNKUEHs5PBEFQfR) 2026-11-09T00:31-06:00
// Ported from the M2b venue's extract-core.mjs (Partner-GPT): pins are parameters, not constants.
// Source realization only: census every tar header BEFORE any payload is opened, refuse unsafe or
// credential-shaped paths, verify the archive's own global PAX commit, then extract and materialize
// in-root symlinks as identical regular files. Never launches Core; never touches the host repository.
// Usage: bun extract-core.mjs <venue> <full-core-commit>
//   expects <venue>\core-<commit8>.tar (made by run-a6final.ps1 with git archive); writes <venue>\core-<commit8>\
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

const [venue, commit] = process.argv.slice(2)
assert(venue && /^C:\\ai-work\\testing\\_test-runs\\icm3-appliedas$/i.test(path.resolve(venue)), "venue must be the owned icm3-appliedas run root")
assert.match(commit ?? "", /^[a-f0-9]{40}$/, "full 40-hex Core commit required")
assert(!lstatSync(venue).isSymbolicLink())
const owner = JSON.parse(readFileSync(path.join(venue, "owner.json"), "utf8"))
assert.equal(owner.session, "ses_e0d0e1e03ffeo6yIYV64g0SqjH"); assert.match(owner.purpose, /no credentials/)
const short = commit.slice(0, 8), code = path.join(venue, `core-${short}`), archive = path.join(venue, `core-${short}.tar`)
const sha = (data) => createHash("sha256").update(data).digest("hex")
const string = (data) => data.toString("utf8").split("\0")[0]
const safe = (name) => name.length > 0 && !path.win32.isAbsolute(name) && !name.includes("\\") &&
    !name.includes(":") && !name.split("/").some((part) => part === ".." || /[ .]$/.test(part))
const forbidden = (name) => name.split("/").some((part) => /^\.env/i.test(part) || /^(auth\.json|\.npmrc|\.git)$/i.test(part))
const targetOf = (name, target) => {
    assert(!path.win32.isAbsolute(target) && !target.includes("\\") && !target.includes(":"))
    const result = path.posix.normalize(path.posix.join(path.posix.dirname(name), target))
    assert(safe(result) && !forbidden(result), `Escaping/unsafe link: ${name} -> ${target}`)
    return result
}
// Calibrate the path selectors on confusable pairs before trusting them.
assert(safe("packages/core/src/index.ts") && !safe("../foreign/index.ts") && !safe("C:/foreign/index.ts") && !safe("packages/.. /x"))
assert(forbidden("packages/a/.envrc") && !forbidden("packages/a/environment.ts") && forbidden("x/auth.json") && !forbidden("x/oauth.json"))
assert.equal(targetOf("packages/a/link", "../b/file"), "packages/b/file")
assert.throws(() => targetOf("packages/a/link", "../../../foreign"), { code: "ERR_ASSERTION" })
const pax = (data) => {
    const result = {}
    for (let at = 0; at < data.length;) {
        const space = data.indexOf(32, at), length = Number(data.subarray(at, space).toString())
        assert(space > at && length > 0 && at + length <= data.length, "Invalid PAX record")
        const text = data.subarray(space + 1, at + length - 1).toString(), equal = text.indexOf("=")
        result[text.slice(0, equal)] = text.slice(equal + 1); at += length
    }
    return result
}
function census(file) {
    const length = statSync(file).size, descriptor = openSync(file, "r"), entries = []
    const metadata = (at, size) => { const data = Buffer.alloc(size); assert.equal(readSync(descriptor, data, 0, size, at), size); return data }
    let local = {}, global = {}
    try { for (let at = 0; at + 512 <= length;) {
        const header = metadata(at, 512)
        if (header.every((byte) => byte === 0)) break
        const size = parseInt(string(header.subarray(124, 136)).trim() || "0", 8)
        assert(Number.isSafeInteger(size) && size >= 0 && at + 512 + size <= length)
        const type = string(header.subarray(156, 157)) || "0"
        const data = type === "g" || type === "x" ? metadata(at + 512, size) : undefined
        at += 512 + Math.ceil(size / 512) * 512
        if (type === "g") { global = { ...global, ...pax(data) }; continue }
        if (type === "x") { local = pax(data); continue }
        const prefix = string(header.subarray(345, 500)), raw = string(header.subarray(0, 100))
        const name = (local.path ?? (prefix ? `${prefix}/${raw}` : raw)).replace(/\/$/, "")
        const link = local.linkpath ?? string(header.subarray(157, 257)); local = {}
        assert(safe(name) && !forbidden(name), `Unsafe/excluded archive path: ${name}`)
        assert(["0", "2", "5"].includes(type), `Unsupported file kind: ${name}/${type}`)
        entries.push({ name, type, ...(type === "2" ? { link } : {}) })
    } } finally { closeSync(descriptor) }
    assert.equal(global.comment, commit, "git archive's own global PAX commit must equal the requested pin")
    assert.equal(new Set(entries.map((entry) => entry.name)).size, entries.length, "Duplicate archive path")
    return { bytes: readFileSync(file), entries }
}
assert(existsSync(archive), `missing ${archive}`)
assert(!existsSync(code), "Never overlay an existing source realization; choose a new pin or retain the old one")
const { bytes, entries } = census(archive)
const byName = new Map(entries.map((entry) => [entry.name, entry]))
const resolveLink = (entry, seen = new Set()) => {
    assert(!seen.has(entry.name), "Symlink cycle"); seen.add(entry.name)
    const next = byName.get(targetOf(entry.name, entry.link))
    assert(next && next.type !== "5", `Missing/non-file link target: ${entry.name}`)
    return next.type === "2" ? resolveLink(next, seen) : next.name
}
const links = entries.filter((entry) => entry.type === "2").map((entry) => ({ path: entry.name, target: resolveLink(entry) }))
mkdirSync(code)
execFileSync("tar", [...links.map((entry) => `--exclude=${entry.path}`), "-xf", archive, "-C", code], { stdio: "pipe" })
for (const link of links) {
    const from = path.join(code, link.target), to = path.join(code, link.path)
    mkdirSync(path.dirname(to), { recursive: true }); assert(!existsSync(to))
    copyFileSync(from, to); assert.equal(sha(readFileSync(to)), sha(readFileSync(from)))
}
const missing = entries.filter((entry) => !existsSync(path.join(code, entry.name))).length
assert.equal(missing, 0)
const result = { schema: "icm3-appliedas-core-source-v1", commit, archive: path.basename(archive), bytes: bytes.length, sha256: sha(bytes),
    entries: entries.length, materializedSymlinks: links.length, missingEntries: 0, code: path.basename(code), at: new Date().toISOString(),
    method: "git archive of the pin (read-only host access); header census before payload; global PAX commit equals the pin; in-root links copied" }
writeFileSync(path.join(venue, `source-archive-${short}.json`), JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
writeFileSync(path.join(code, ".archive-owner.json"), JSON.stringify({ commit, archiveSha256: result.sha256, phase: "extracted" }, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify(result))
