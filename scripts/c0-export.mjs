// CP-ctx-074 C-3: exact portable sources, not a runtime or a moving host checkout.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pin = process.argv[2]
const host = process.argv[3] ?? "C:/ai-work/DTD/opencode-pr/opencode_main"
if (!pin || !/^[0-9a-f]{7,40}$/.test(pin))
    throw new Error("Usage: npm run c0:export -- <C0 commit> [host Git repository]")
const manifestPath = "packages/core/test/acf/context/manifest.json"
const git = (...args) => execFileSync("git", ["-C", host, ...args], { maxBuffer: 32 * 1024 * 1024 })
const manifest = JSON.parse(git("show", `${pin}:${manifestPath}`).toString("utf8"))
if (!Array.isArray(manifest.paths) || !manifest.paths.includes(manifestPath))
    throw new Error("C0 manifest has no portable path list")
for (const path of manifest.paths) {
    if (
        typeof path !== "string" ||
        !path.startsWith("packages/") ||
        path.includes("\\") ||
        path.split("/").some((part) => !part || part === ".." || part.startsWith(".env"))
    )
        throw new Error("C0 manifest contains an unsafe path")
}
const destination = join(root, ".c0")
const marker = ".icm-c0-export"
if (existsSync(destination)) {
    if (
        lstatSync(destination).isSymbolicLink() ||
        !existsSync(join(destination, marker)) ||
        readFileSync(join(destination, marker), "utf8") !== "CP-ctx-074 C-3\n"
    )
        throw new Error("Refuse unowned or linked .c0 export directory")
    rmSync(destination, { recursive: true })
}
mkdirSync(destination)
writeFileSync(join(destination, marker), "CP-ctx-074 C-3\n")
const archive = git("-c", "core.autocrlf=false", "archive", pin, "--", ...manifest.paths)
execFileSync("tar", ["-xf", "-", "-C", destination], { input: archive })
const files = manifest.paths.map((path) => {
    const bytes = readFileSync(join(destination, path))
    return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
})
writeFileSync(
    join(destination, "SHA256.json"),
    JSON.stringify({ pin, contract: manifest.contract, files }, null, 2) + "\n",
)
console.log(JSON.stringify({ pin, contract: manifest.contract, paths: files.length, destination }))
