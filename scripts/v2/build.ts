import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFile, writeFile, mkdir, readdir, lstat, rm, cp, chmod } from "node:fs/promises"
import { basename, dirname, join, resolve, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { ARCHIVE_READER_FILES } from "../../lib/log-maintenance/_codegen/reader.generated"
import { copyRuntimeAssets } from "../copy-runtime-assets.mjs"

// Bun before 1.4.2 misparses ICM's TypeScript `declare?.(...)` calls ("Unexpected }"). The bundle it
// produces is plain JavaScript and runs on the host's Bun 1.3.14; only building needs the newer Bun.
const [major, minor, patch] = Bun.version.split(".").map(Number)
if (major < 1 || (major === 1 && (minor < 4 || (minor === 4 && patch < 2)))) {
    throw new Error(`Build the packet with Bun 1.4.2 or later; this is Bun ${Bun.version}. The built packet runs on Bun 1.3.14.`)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const packet = join(root, "packet/v2")
// Requalify the current source assets, not a possibly stale dist. Only this
// worktree's reproducible accounting outputs are removed; no live checkout.
for (const name of ["assets", "licenses", "qualified-inventory.json"]) {
    await rm(join(root, "dist/lib/accounting", name), { recursive: true, force: true })
}
await copyRuntimeAssets(root)
const owner = "CP-ctx-074 P1 generated packet\n"
await mkdir(dirname(packet), { recursive: true })
try {
    const existing = await lstat(packet)
    if (
        !existing.isDirectory() ||
        existing.isSymbolicLink() ||
        (await readFile(join(packet, ".icm-packet-owner"), "utf8")) !== owner
    ) {
        throw new Error("Refuse unowned packet/v2")
    }
    await rm(packet, { recursive: true })
} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
}
await mkdir(packet)
await writeFile(join(packet, ".icm-packet-owner"), owner)
const result = await Bun.build({
    entrypoints: ["server.ts", "tui.ts", "rpc.ts", "lib/cli.ts"].map((p) => join(root, p)),
    outdir: packet,
    naming: "[name].[ext]",
    target: "bun",
    format: "esm",
    splitting: false,
    // The v2 CLI reads only host-set identities (CP-ctx-074 §2.5; lib/host/cli-env.ts).
    define: { __ICM_CLI_HOST__: JSON.stringify("v2") },
    external: [
        "effect",
        "effect/*",
        // The host's loader supplies plugin/effect. ICM imports every other host package
        // (@opencode/ai, @opencode/schema) as types only, so the bundle carries no host source;
        // its one runtime host import, @opencode/plugin/promise/acf-context, stays external and
        // lazy. verify-packet.ts checks that boundary and the import against the packed host.
        "@opencode/plugin",
        "@opencode/plugin/*",
        "@opentui/*",
        "solid-js",
        "solid-js/*",
        "gpt-tokenizer",
        "gpt-tokenizer/*",
        "@anthropic-ai/tokenizer",
        "tiktoken",
        "tiktoken/*",
    ],
    sourcemap: "none",
})
if (!result.success) throw new AggregateError(result.logs, "v2 bundle failed")
const lf = (text: string) => text.replace(/\r\n/g, "\n")
for (const file of result.outputs) await writeFile(file.path, lf(await file.text()))
for (const name of [
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "INSTALL.md",
    "bin/icm-cmd",
    "bin/icm-cmd.cmd",
]) {
    const target = join(packet, name)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, lf(await readFile(join(root, name), "utf8")))
}
// Intentionally empty. The shims start Bun with --no-env-file --no-install and
// --config=<packet>/bunfig.toml (bin/icm-cmd, bin/icm-cmd.cmd), so the folder an agent runs icm-cmd
// in supplies neither a .env nor a bunfig.toml (preloads, install settings) to ICM's CLI.
await writeFile(join(packet, "bunfig.toml"), "")
// The external-manifest verifier travels with the packet; builtins only.
await writeFile(join(packet, "external-manifest.ts"), lf(await readFile(join(root, "scripts/v2/external-manifest.ts"), "utf8")))
await chmod(join(packet, "bin/icm-cmd"), 0o755)
// Existing v1 build performs the full inventory, closure and license qualification.
// Preserve those qualified bytes and the bundle's root-relative import.meta.url paths.
for (const name of ["assets", "licenses", "qualified-inventory.json"]) {
    await cp(join(root, "dist/lib/accounting", name), join(packet, name), { recursive: true })
}
await mkdir(join(packet, "archive-reader"))
for (const file of ARCHIVE_READER_FILES) {
    await writeFile(join(packet, "archive-reader", file.name), lf(file.content))
}
// These packages execute from the packet: the runtime checks now inspect the
// actual o200k encoder bytes, and tiktoken keeps its own WASM-loading closure.
for (const name of ["gpt-tokenizer", "@anthropic-ai/tokenizer", "tiktoken"]) {
    const target = join(packet, "node_modules", name)
    await mkdir(dirname(target), { recursive: true })
    await cp(join(root, "node_modules", name), target, {
        recursive: true,
        filter: (source) => {
            if (basename(source).startsWith(".env") || basename(source) === ".npmrc") {
                throw new Error(
                    `Refuse credential-candidate file in runtime package: ${basename(source)}`,
                )
            }
            return true
        },
    })
}
for (const [name, license] of [
    ["zod", "LICENSE"],
    ["jsonc-parser", "LICENSE.md"],
]) {
    await cp(
        join(root, "node_modules", name, license),
        join(packet, "licenses", `${name}-${license}`),
    )
}
const files: { path: string; size: number; sha256: string; gitBlobId: string }[] = []
async function walk(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
        const file = join(directory, name)
        const stat = await lstat(file)
        if (stat.isSymbolicLink()) throw new Error(`Packet must not contain links: ${file}`)
        if (stat.isDirectory()) {
            await walk(file)
            continue
        }
        if (!stat.isFile()) throw new Error(`Not a packet file: ${file}`)
        const bytes = await readFile(file)
        files.push({
            path: relative(packet, file).replace(/\\/g, "/"),
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            gitBlobId: createHash("sha1")
                .update(`blob ${bytes.length}\0`)
                .update(bytes)
                .digest("hex"),
        })
    }
}
await walk(packet)
const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim()
const manifest = {
    // v2: no bundled host schema to record (the former runtimeSchema hashed a private path the
    // published @opencode/ai does not ship); the host pin is the C0 contract ICM is tested against.
    schema: "icm-v2-packet-v2",
    // The package version, for `icm-cmd version` (lib/commands/version.ts).
    version: JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
    sourceCommit: git("rev-parse", "HEAD"),
    sourceDirty: git("status", "--porcelain", "--untracked-files=normal") !== "",
    hostPin: JSON.parse(await readFile(join(root, "c0-pin.json"), "utf8")).commit,
    bun: Bun.version,
    manifestSelfExcluded: true,
    files,
}
const manifestText = JSON.stringify(manifest, null, 2) + "\n"
await writeFile(join(packet, "MANIFEST.json"), manifestText)
console.log(
    JSON.stringify({
        packet,
        files: files.length,
        bytes: files.reduce((n, f) => n + f.size, 0),
        manifestSha256: createHash("sha256").update(manifestText).digest("hex"),
    }),
)
