// CP-ctx-074 C-3: exact portable sources, not a runtime or a moving host checkout.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pinPath = join(root, "c0-pin.json")
const pin = process.argv[2] ?? JSON.parse(readFileSync(pinPath, "utf8")).commit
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
// Resolve the commit from archive metadata locally: no extra command against the
// read-only host (whose allowed operations are show and this commissioned archive).
const archive = git("-c", "core.autocrlf=false", "archive", pin, "--", ...manifest.paths)
const commit = execFileSync("git", ["get-tar-commit-id"], {
    // Git reads just the two-block header; avoid an early-closed stdin pipe on Windows.
    input: archive.subarray(0, 1024),
    encoding: "utf8",
    cwd: root,
}).trim()
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("C0 archive has no canonical commit ID")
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
execFileSync("tar", ["-xf", "-", "-C", destination], { input: archive })
const files = manifest.paths.map((path) => {
    const bytes = readFileSync(join(destination, path))
    return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
})
writeFileSync(
    join(destination, "SHA256.json"),
    JSON.stringify({ pin: commit, contract: manifest.contract, files }, null, 2) + "\n",
)
// An explicit export is a deliberate pin change; keep its one tracked home current.
writeFileSync(pinPath, JSON.stringify({ commit }, null, 4) + "\n")
console.log(
    JSON.stringify({ pin: commit, contract: manifest.contract, paths: files.length, destination }),
)
