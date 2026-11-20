// CP-ctx-074 C-3: exact portable sources, not a runtime or a moving host checkout.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const manifestPath = "packages/core/test/acf/context/manifest.json"
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

function pathsOf(manifest) {
    if (
        !Array.isArray(manifest.paths) ||
        !manifest.paths.includes(manifestPath) ||
        new Set(manifest.paths).size !== manifest.paths.length
    )
        throw new Error("C0 manifest has no unique portable path list")
    for (const path of manifest.paths) {
        if (
            typeof path !== "string" ||
            !path.startsWith("packages/") ||
            path.includes("\\") ||
            path
                .split("/")
                .some((part) => !part || part === "." || part === ".." || part.startsWith(".env"))
        )
            throw new Error("C0 manifest contains an unsafe path")
    }
    return manifest.paths
}

/** T-1: the expected self-hash comes from Core's external results, not this export. */
export function verifyC0Export(destination, expectedManifestSha256) {
    if (!/^[0-9a-f]{64}$/.test(expectedManifestSha256 ?? ""))
        throw new Error("C0 pin needs the manifest self-hash from Core's results.json")
    const manifestBytes = readFileSync(join(destination, manifestPath))
    if (sha256(manifestBytes) !== expectedManifestSha256)
        throw new Error("C0 manifest self-hash mismatch")
    const manifest = JSON.parse(manifestBytes.toString("utf8"))
    const paths = pathsOf(manifest)
    if (!Array.isArray(manifest.hashes))
        throw new Error("C0 manifest has no embedded hashes; use Core's final C0 pin")
    const hashes = new Map()
    for (const entry of manifest.hashes) {
        if (
            !paths.includes(entry.path) ||
            entry.path === manifestPath ||
            hashes.has(entry.path) ||
            !/^[0-9a-f]{64}$/.test(entry.sha256)
        )
            throw new Error("C0 manifest contains an invalid embedded hash")
        hashes.set(entry.path, entry.sha256)
    }
    if (hashes.size !== paths.length - 1)
        throw new Error("C0 manifest does not hash every exported file")
    hashes.set(manifestPath, expectedManifestSha256)
    const files = paths.map((path) => {
        const bytes = readFileSync(join(destination, path))
        const hash = sha256(bytes)
        if (hash !== hashes.get(path)) throw new Error(`C0 embedded hash mismatch: ${path}`)
        if (bytes.includes(Buffer.from("\r\n"))) throw new Error(`C0 export is not LF: ${path}`)
        return { path, bytes: bytes.length, sha256: hash }
    })
    return { manifest, files }
}

function main() {
    const pinPath = join(root, "c0-pin.json")
    const savedPin = JSON.parse(readFileSync(pinPath, "utf8"))
    const usage =
        "Usage: npm run c0:export -- [<C0 commit> <acf-opencode Git repository> [Core results.json]]. " +
        "The repository may instead come from ICM_HOST_REPO; the commit defaults to c0-pin.json's."
    const pin = process.argv[2] ?? savedPin.commit
    const host = process.argv[3] ?? process.env.ICM_HOST_REPO
    if (!pin || !/^[0-9a-f]{7,40}$/.test(pin)) throw new Error(usage)
    if (!host)
        throw new Error(
            `No acf-opencode Git repository given. ${usage} ` +
                "Clone acf-opencode (any checkout containing that commit) and name its folder.",
        )
    // A new pin is commissioned with Core's separately recorded proof. Persist only
    // its integrity anchor and suite expectations; later exports need no owner file.
    let expected = savedPin
    if (process.argv[4]) {
        const result = JSON.parse(readFileSync(resolve(process.argv[4]), "utf8"))
        const counts = result.checks.node_archive_contracts
        expected = {
            commit: result.code_commit,
            manifestSha256: result.export.hashes.find((file) => file.path === manifestPath)?.sha256,
            results: {
                scenarios: counts.scenarios,
                decoded_rows: counts.decoded_rows,
                rejection_codes: counts.rejection_codes,
                controls: counts.controls,
            },
        }
    }
    if (
        !/^[0-9a-f]{64}$/.test(expected.manifestSha256 ?? "") ||
        !["scenarios", "decoded_rows", "rejection_codes", "controls"].every(
            (key) => Number.isSafeInteger(expected.results?.[key]) && expected.results[key] > 0,
        )
    )
        throw new Error(
            "C0 pin needs Core's manifest self-hash and suite results; supply its results.json as the third argument",
        )
    const git = (...args) =>
        execFileSync("git", ["-C", host, ...args], { maxBuffer: 32 * 1024 * 1024 })
    const manifest = JSON.parse(git("show", `${pin}:${manifestPath}`).toString("utf8"))
    pathsOf(manifest)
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
    if (commit !== expected.commit) throw new Error("C0 results/pin commit mismatch")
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
    const { files } = verifyC0Export(destination, expected.manifestSha256)
    writeFileSync(
        join(destination, "SHA256.json"),
        JSON.stringify({ pin: commit, contract: manifest.contract, files }, null, 2) + "\n",
    )
    writeFileSync(
        join(destination, "RESULTS.json"),
        JSON.stringify(expected.results, null, 2) + "\n",
    )
    // An explicit export is a deliberate pin change; keep its one tracked home current.
    writeFileSync(pinPath, JSON.stringify(expected, null, 4) + "\n")
    console.log(
        JSON.stringify({
            pin: commit,
            contract: manifest.contract,
            paths: files.length,
            destination,
        }),
    )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
