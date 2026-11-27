// Own public SDK copies for typechecking and the bundled canonical runtime schema.
// Never link another checkout's node_modules; packet provenance records the schema's bytes.
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync, existsSync, lstatSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const HOST_PIN = "f4570e46c9ea5344c3cfab5b2e9df99a6180afd6"
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const host = process.argv[2]
if (!host) throw new Error("Usage: node scripts/v2/prepare-types.mjs <host git repository>")
if (!existsSync(join(root, "node_modules")))
    throw new Error("Install this worktree's lockfile first")
const packages = ["plugin", "client", "protocol", "schema", "util", "ai", "theme"]
const git = (...args) => execFileSync("git", ["-C", host, ...args], { maxBuffer: 32 * 1024 * 1024, windowsHide: true })
// A commissioned reader may have show-only access to the host. Enumerate public source
// trees through that same read-only path; never inspect the host's working tree.
const files = []
function sourceTree(directory) {
    const listing = git("show", `${HOST_PIN}:${directory}`).toString()
    for (const name of listing.split("\n").slice(2).filter(Boolean)) {
        if (name.startsWith(".env")) continue
        if (name.endsWith("/")) sourceTree(`${directory}/${name.slice(0, -1)}`)
        else if (/\.(?:ts|tsx|json)$/.test(name)) files.push(`${directory}/${name}`)
    }
}
for (const name of packages) {
    files.push(`packages/${name}/package.json`)
    sourceTree(`packages/${name}/src`)
}
for (const name of packages) {
    const target = join(root, "node_modules", "@opencode", name)
    if (existsSync(target) && lstatSync(target).isSymbolicLink())
        throw new Error(`Refuse linked ${target}`)
    if (existsSync(target) && !existsSync(join(target, ".icm-type-copy")))
        throw new Error(`Refuse unowned ${target}`)
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, ".icm-type-copy"), HOST_PIN + "\n")
}
// Each read is an explicit public-source blob at the unchanged type-preparation pin.
for (const file of files) {
    const [, name, ...tail] = file.split("/")
    const target = join(root, "node_modules", "@opencode", name, ...tail)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, git("show", `${HOST_PIN}:${file}`))
}
console.log(
    JSON.stringify({
        hostPin: HOST_PIN,
        files: files.length,
        destination: "own node_modules/@opencode",
    }),
)
