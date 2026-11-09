// Author: Partner-Opus 2026-11-06T03:50-06:00
// Edited by: Partner-Opus 2026-11-09T02:56-06:00 - copied unmodified from testing/icm3-a6r/build-packet.mjs (agent/icm3-a6r) for the converter trial's native tier
// A4: build the unmodified ICM 3.x v2 packet from this worktree's committed source into the
// venue's Core test tree, so its externals (effect, @opencode/plugin) resolve to the archived
// host exactly as the native loader supplies them. Mirrors scripts/v2/build.ts; no product edit.
// Usage: bun build-packet.mjs <targetDir> <coreArchiveRoot>
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const [target, core] = process.argv.slice(2)
assert(target && core, "usage: build-packet.mjs <targetDir> <coreArchiveRoot>")
assert(!existsSync(target), `refusing to overwrite ${target}`)
const git = (...args) => execFileSync("git", ["--no-optional-locks", "-C", root, ...args], { encoding: "utf8" }).trim()
const head = git("rev-parse", "HEAD")
const libDirty = git("status", "--porcelain", "--", "lib", "server.ts", "package.json")
assert.equal(libDirty, "", "product source must be clean")
const schema = path.join(core, "packages/ai/src/schema/messages.ts")
assert(existsSync(schema), "archived host schema missing")
mkdirSync(target, { recursive: true })
const built = await Bun.build({
    entrypoints: [path.join(root, "server.ts"), path.join(root, "lib", "cli.ts")],
    outdir: target,
    naming: "[name].[ext]",
    target: "bun",
    format: "esm",
    splitting: false,
    sourcemap: "none",
    define: { __ICM_CLI_HOST__: JSON.stringify("v2") },
    alias: { "@opencode/ai/schema/messages": schema },
    external: ["effect", "effect/*", "@opencode/plugin", "@opencode/plugin/*", "@opentui/*", "solid-js", "solid-js/*",
        "gpt-tokenizer", "gpt-tokenizer/*", "@anthropic-ai/tokenizer", "tiktoken", "tiktoken/*"],
})
if (!built.success) throw new AggregateError(built.logs, "bundle failed")
for (const file of built.outputs) writeFileSync(file.path, (await file.text()).replace(/\r\n/g, "\n"))
for (const name of ["LICENSE", "icm.schema.json", "bin/icm-cmd", "bin/icm-cmd.cmd"]) {
    mkdirSync(path.dirname(path.join(target, name)), { recursive: true })
    cpSync(path.join(root, name), path.join(target, name))
}
cpSync(path.join(root, "lib/accounting/assets"), path.join(target, "assets"), { recursive: true })
cpSync(path.join(root, "lib/accounting/licenses"), path.join(target, "licenses"), { recursive: true })
cpSync(path.join(root, "lib/accounting/qualified-inventory.json"), path.join(target, "qualified-inventory.json"))
for (const name of ["gpt-tokenizer", "@anthropic-ai/tokenizer", "tiktoken"])
    cpSync(path.join(root, "node_modules", name), path.join(target, "node_modules", name), { recursive: true })
const { ARCHIVE_READER_FILES } = await import(path.join(root, "lib/log-maintenance/_codegen/reader.generated.ts"))
mkdirSync(path.join(target, "archive-reader"))
for (const file of ARCHIVE_READER_FILES) writeFileSync(path.join(target, "archive-reader", file.name), file.content)
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex")
const server = path.join(target, "server.js")
const receipt = { schema: "icm3-a4-packet-v1", sourceCommit: head, bun: Bun.version, hostSchema: schema,
    hostSchemaSha256: sha(schema), serverSha256: sha(server), serverBytes: statSync(server).size,
    cliSha256: sha(path.join(target, "cli.js")), files: readdirSync(target) }
writeFileSync(path.join(target, "A4-PACKET.json"), JSON.stringify(receipt, null, 2))
console.log(JSON.stringify(receipt))
