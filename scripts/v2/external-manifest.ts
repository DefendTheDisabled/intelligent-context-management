// ICM 3.x install: a per-file SHA-256 external manifest for a built packet, and its verifier. Builtins only, no imports
// from the ICM source tree, so the copy shipped inside the packet runs on its own.
//
//   seal:   bun scripts/v2/external-manifest.ts seal <packet dir> <external manifest>     (maintainers, from the ICM checkout that built it)
//   verify: bun external-manifest.ts verify <external manifest> <packet dir> [--expect-sha256 <hex>]   (anyone, anywhere; read-only)
//
// verify runs on any Bun that can run this file: it needs only file reads, directory listing, lstat and
// SHA-256/SHA-1 from Node's built-in modules, which Bun 1.3.14, the oldest Bun ICM's packet supports, already provides.
// On Windows it also runs PowerShell for the reparse-point check below. It reports which runtime the seal recorded.
// It verifies bytes, not where they are read from. Off Windows it refuses a symbolic link inside the packet or as its
// root but does not check the root's parent folders for links or the packet for mount points: run it through a path
// you trust, and read a pass as verified bytes, not as a guarantee about where they are stored.
// seal runs only on the maintainers' pinned runtime below: the receipt it writes records that runtime as qualification
// evidence for an official packet. That is not a requirement for installing, running or verifying a packet.
//
// The external manifest is deliberately outside its own hash closure and outside the packet. It covers every packet file,
// MANIFEST.json included, and binds M3f's in-packet MANIFEST.json to it: both must list the same bytes.
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"

/**
 * The maintainers' pinned runtime for sealing an official packet: Bun 1.4.4, identified by the SHA-256 of its Windows x64
 * executable. An official receipt records it as qualification evidence; verifying a packet does not need it.
 */
export const PACKET_BUN_VERSION = "1.4.4"
export const PACKET_BUN_SHA256 = "CB1D8E6564E655E49D30CEAD359750A1CBBD12F42651CAA4B62244D7BD93C244"
/** How the external manifest names that runtime: by version and digest, not by where one machine keeps it. */
export const PACKET_BUN_EXECUTABLE = `the Bun ${PACKET_BUN_VERSION} executable with SHA-256 ${PACKET_BUN_SHA256}`
export const EXTERNAL_SCHEMA = "icm-v2-external-manifest-1"
const IN_PACKET = "MANIFEST.json"
const SCRIPT = "scripts/v2/external-manifest.ts"

export interface PacketFile { path: string; size: number; sha256: string; gitBlob: string }
export interface ExternalManifest {
    schema: string
    sourceCommit: string
    lockSha256: string
    scriptCommit: string
    materializer: { path: string; commit: string; gitBlob: string; sha256: string }
    builder: { version: string; executable: string; sha256: string }
    runtime: { version: string; executable: string; sha256: string }
    files: PacketFile[]
    inPacketManifest: { path: string; sha256: string; schema: string; hostPin: string; sourceCommit: string }
    notes: { relocation: string; dependencyInstallRecipe: string[]; coTenancy: string }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const gitBlob = (bytes: Uint8Array) => createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")
/**
 * The member rule, kept the same as the one the maintainers' installer applies so the two admit the same packets: no backslash, colon,
 * control or Windows-invalid character; no empty, `.` or `..` segment; no segment ending in a space or dot; no Windows
 * device name; no credential, account-store or Git name. Case-insensitive, as PowerShell's -match.
 */
const UNSAFE_MEMBER = /[\\:\x00-\x1f<>"|?*]|(^|\/)(\.{1,2}|\.env(?:\..*)?|\.git|auth\.json|service-local\.json|accounts\.json|antigravity-accounts\.json.*|con(?:\..*)?|prn(?:\..*)?|aux(?:\..*)?|nul(?:\..*)?|com[1-9](?:\..*)?|lpt[1-9](?:\..*)?)(\/|$)|(^|\/)(\/|$)|[ .](\/|$)/i

/** One safe relative member path, by the harness's rule above. */
export function assertMemberPath(path: string): void {
    if (typeof path !== "string" || !path || isAbsolute(path) || UNSAFE_MEMBER.test(path))
        throw new Error(`Unsafe or excluded packet member: ${JSON.stringify(path)}`)
}

/** Every regular file under root, sorted; links, reparse points the platform reports as links, and non-files refuse. */
function walkPacket(root: string): string[] {
    const files: string[] = []
    const walk = (directory: string) => {
        for (const name of readdirSync(directory).sort()) {
            const path = join(directory, name)
            assertMemberPath(relative(root, path).replaceAll("\\", "/"))
            if (directory === root && (/^package\.json$/i.test(name) || /^tsconfig(?:\.|$)/i.test(name)))
                throw new Error(`Forbidden root file: ${name}`)
            const stat = lstatSync(path)
            if (stat.isSymbolicLink()) throw new Error(`Packet link: ${path}`)
            if (stat.isDirectory()) walk(path)
            else if (stat.isFile()) files.push(relative(root, path).replaceAll("\\", "/"))
            else throw new Error(`Non-file packet member: ${path}`)
        }
    }
    const stat = lstatSync(root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Packet root must be an ordinary directory")
    walk(root)
    return files
}

/**
 * Windows reparse points Node does not report as links, in the packet and in every ancestor of its root: a packet is read
 * through plain directories only. Elsewhere this returns at once: walkPacket's lstat already refuses a symbolic-link root
 * or member, and nothing here checks ancestor links or mount points there.
 */
function assertNoWindowsReparse(root: string): void {
    if (process.platform !== "win32") return
    const script = "$ErrorActionPreference='Stop'; $root=[IO.Path]::GetFullPath([Environment]::GetEnvironmentVariable('ICM_PACKET_VERIFY_ROOT')); for($q=[IO.Path]::GetDirectoryName($root);$q;$q=[IO.Path]::GetDirectoryName($q)){if([IO.File]::GetAttributes($q) -band [IO.FileAttributes]::ReparsePoint){throw ('Packet ancestor reparse point: '+$q)}}; $stack=[Collections.Generic.Stack[string]]::new(); $stack.Push($root); while($stack.Count){$p=$stack.Pop(); $a=[IO.File]::GetAttributes($p); if($a -band [IO.FileAttributes]::ReparsePoint){throw ('Packet reparse point: '+$p)}; if($a -band [IO.FileAttributes]::Directory){foreach($c in [IO.Directory]::EnumerateFileSystemEntries($p)){$stack.Push($c)}}}"
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
    // PowerShell 7 (pwsh) where it is installed; otherwise Windows PowerShell 5.1, which Windows includes. Both run the
    // check above the same way. Only a shell that cannot be started moves on to the next one.
    const shells = ["pwsh", join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]
    for (const [index, shell] of shells.entries()) {
        try {
            execFileSync(shell, args, { env: { ...process.env, ICM_PACKET_VERIFY_ROOT: root }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true })
            return
        } catch (error) {
            if ((error as { code?: string }).code === "ENOENT") {
                if (index < shells.length - 1) continue
                throw new Error(`Windows no-reparse check failed: it needs PowerShell, and neither ${shells.join(" nor ")} could be started`)
            }
            throw new Error(`Windows no-reparse check failed: ${String((error as { stderr?: Buffer }).stderr ?? error).trim()}`)
        }
    }
}

/** The packet's file closure with sizes and digests, and M3f's in-packet MANIFEST.json bound to it. */
export function describePacket(root: string): { files: PacketFile[]; inPacket: any; inPacketSha256: string } {
    const files = walkPacket(resolve(root)).map((path) => {
        assertMemberPath(path)
        const bytes = readFileSync(join(root, path))
        return { path, size: bytes.byteLength, sha256: sha256(bytes), gitBlob: gitBlob(bytes) }
    })
    const manifestFile = files.find((file) => file.path === IN_PACKET)
    if (!manifestFile) throw new Error(`The packet has no ${IN_PACKET} (scripts/v2/build.ts writes it)`)
    const raw = readFileSync(join(root, IN_PACKET))
    return { files, inPacket: JSON.parse(raw.toString("utf8")), inPacketSha256: sha256(raw) }
}

/** M3f's MANIFEST.json must list exactly the other files, with the same bytes, for the same source commit. */
export function assertInPacketAgrees(inPacket: any, files: readonly PacketFile[], sourceCommit: string): void {
    if (inPacket?.schema !== "icm-v2-packet-v2" || inPacket.manifestSelfExcluded !== true || !Array.isArray(inPacket.files))
        throw new Error(`${IN_PACKET} is not an icm-v2-packet-v2 manifest`)
    if (inPacket.sourceCommit !== sourceCommit) throw new Error(`${IN_PACKET} names source ${inPacket.sourceCommit}, not ${sourceCommit}`)
    if (inPacket.sourceDirty !== false) throw new Error(`${IN_PACKET} records a dirty source tree; rebuild from a clean commit`)
    const own = files.filter((file) => file.path !== IN_PACKET)
    const listed = new Map<string, any>(inPacket.files.map((file: any) => [file.path, file]))
    if (listed.size !== own.length || inPacket.files.length !== own.length) throw new Error(`${IN_PACKET} does not list exactly the packet's files`)
    for (const file of own) {
        const entry = listed.get(file.path)
        if (!entry || entry.size !== file.size || entry.sha256 !== file.sha256 || entry.gitBlobId !== file.gitBlob)
            throw new Error(`${IN_PACKET} disagrees with the packet bytes: ${file.path}`)
    }
}

/** Seal: describe a built packet and bind it to its clean source commit. Pure apart from reading the packet. */
export function sealPacket(input: {
    packet: string; sourceCommit: string; lockSha256: string; scriptCommit: string
    materializer: ExternalManifest["materializer"]; sealer: { executable: string; sha256: string }
}): ExternalManifest {
    const { files, inPacket, inPacketSha256 } = describePacket(input.packet)
    assertInPacketAgrees(inPacket, files, input.sourceCommit)
    // An official receipt records the qualified build runtime too; a packet built on another Bun can be installed, not sealed.
    if (inPacket.bun !== PACKET_BUN_VERSION)
        throw new Error(`The packet was built with Bun ${inPacket.bun}; an official seal covers only a Bun ${PACKET_BUN_VERSION} build`)
    return {
        schema: EXTERNAL_SCHEMA,
        sourceCommit: input.sourceCommit,
        lockSha256: input.lockSha256,
        scriptCommit: input.scriptCommit,
        materializer: input.materializer,
        // version: the packet build's Bun (MANIFEST.json); executable and sha256: the sealing process, which must be the pinned runtime.
        builder: { version: inPacket.bun, executable: input.sealer.executable, sha256: input.sealer.sha256 },
        runtime: { version: PACKET_BUN_VERSION, executable: PACKET_BUN_EXECUTABLE, sha256: PACKET_BUN_SHA256 },
        files,
        inPacketManifest: { path: IN_PACKET, sha256: inPacketSha256, schema: inPacket.schema, hostPin: inPacket.hostPin, sourceCommit: inPacket.sourceCommit },
        notes: {
            relocation: "Plain-copy the whole directory; verify every file before loading. The packet carries its runtime dependencies (node_modules) and no OpenCode code; the host supplies @opencode/plugin.",
            dependencyInstallRecipe: [],
            coTenancy: "No owner-assertion manifest is supplied: ICM exposes no channel through which an outside check could probe its runtime owner state, and a manifest of not-applicable entries would pass vacuously. ICM registers as its Location's one context-management owner; INSTALL.md describes the plugin entry and its position.",
        },
    }
}

/**
 * Verify: the packet holds exactly the manifest's files, byte for byte, and the in-packet MANIFEST.json agrees. Read-only.
 * The seal's runtime record is reported as recorded evidence, not compared with this script's pin: which Bun sealed a
 * manifest changes no byte or binding checked here, and a packet sealed under another pin verifies the same way.
 */
export function verifyPacket(rootArg: string, manifest: ExternalManifest, options: { reparse?: boolean } = {}) {
    const root = resolve(rootArg)
    if (manifest.schema !== EXTERNAL_SCHEMA || !/^[0-9a-f]{40}$/.test(manifest.sourceCommit) || !/^[0-9a-f]{64}$/i.test(manifest.lockSha256)
        || typeof manifest.runtime?.version !== "string" || !manifest.runtime.version
        || typeof manifest.runtime.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(manifest.runtime.sha256)
        || !Array.isArray(manifest.files) || !manifest.files.length)
        throw new Error("Invalid packet identity/runtime manifest")
    const expected = new Set<string>(), folded = new Set<string>()
    for (const file of manifest.files) {
        assertMemberPath(file.path)
        if (!Number.isSafeInteger(file.size) || file.size < 0 || !/^[0-9a-f]{64}$/i.test(file.sha256) || !/^[0-9a-f]{40}$/.test(file.gitBlob))
            throw new Error(`Invalid packet file record: ${file.path}`)
        if (folded.has(file.path.toLowerCase())) throw new Error(`Duplicate packet member: ${file.path}`)
        expected.add(file.path); folded.add(file.path.toLowerCase())
    }
    if (options.reparse !== false) assertNoWindowsReparse(root)
    const observed = walkPacket(root)
    if (observed.length !== expected.size || observed.some((path) => !expected.has(path)))
        throw new Error(`Packet file closure differs from manifest: ${[...observed.filter((p) => !expected.has(p)).map((p) => `+${p}`),
            ...[...expected].filter((p) => !observed.includes(p)).map((p) => `-${p}`)].slice(0, 5).join(", ")}`)
    let bytes = 0
    for (const file of manifest.files) {
        const content = readFileSync(join(root, file.path))
        if (content.byteLength !== file.size) throw new Error(`Packet size drift: ${file.path}`)
        if (sha256(content) !== file.sha256.toLowerCase()) throw new Error(`Packet content drift: ${file.path}`)
        if (gitBlob(content) !== file.gitBlob) throw new Error(`Packet Git blob drift: ${file.path}`)
        bytes += content.byteLength
    }
    const raw = readFileSync(join(root, IN_PACKET))
    const descriptor = manifest.inPacketManifest
    if (descriptor?.path !== IN_PACKET || sha256(raw) !== descriptor.sha256) throw new Error(`${IN_PACKET} differs from the one sealed`)
    const inPacket = JSON.parse(raw.toString("utf8"))
    assertInPacketAgrees(inPacket, manifest.files, manifest.sourceCommit)
    // The identity reported is the verified file's own, and the external descriptor must agree with it.
    if (descriptor.schema !== inPacket.schema || descriptor.sourceCommit !== inPacket.sourceCommit || descriptor.hostPin !== inPacket.hostPin)
        throw new Error(`The external manifest's ${IN_PACKET} descriptor disagrees with the packet's ${IN_PACKET}`)
    return { root, sourceCommit: inPacket.sourceCommit as string, hostPin: inPacket.hostPin as string, files: observed.length, bytes, links: 0,
        builtWithBun: (inPacket.bun ?? null) as string | null,
        sealedWith: { bun: manifest.runtime.version, sha256: manifest.runtime.sha256 } }
}

/**
 * Verify a copied packet against an external manifest file. With `expectSha256`, the manifest file must also be the one a
 * trusted receipt names: agreement between a packet and its manifests alone does not show where they came from.
 */
export function verifyExternal(manifestPath: string, packetDir: string, expectSha256?: string) {
    return verifyExternalBytes(readFileSync(manifestPath), packetDir, expectSha256)
}

/** The manifest is read once: the bytes whose SHA-256 is checked are the bytes parsed and verified (review R-S1). */
export function verifyExternalBytes(raw: Uint8Array, packetDir: string, expectSha256?: string) {
    const manifestSha256 = sha256(raw)
    if (expectSha256 !== undefined && (!/^[0-9a-f]{64}$/i.test(expectSha256) || expectSha256.toLowerCase() !== manifestSha256))
        throw new Error(`The external manifest's SHA-256 is ${manifestSha256}, not the expected ${expectSha256}`)
    return { verified: true, manifestSha256, expectedManifestSha256: expectSha256 === undefined ? "not given" : "matched",
        ...verifyPacket(packetDir, parseExternalManifest(raw)) }
}

export function readExternalManifest(path: string): ExternalManifest {
    return parseExternalManifest(readFileSync(path))
}

/** A sealed receipt (`{ ..., manifest }`) or a bare manifest, from its bytes. */
export function parseExternalManifest(raw: Uint8Array): ExternalManifest {
    const value = JSON.parse(Buffer.from(raw).toString("utf8"))
    return value.manifest ?? value
}

/**
 * seal's runtime rule. An official packet's receipt records the runtime that sealed it, so maintainers seal on the pinned
 * runtime and the receipt is evidence of that qualification. It is not a requirement for using or verifying a packet.
 */
export function assertSealRuntime(version: string | undefined, digest: string): void {
    if (version !== PACKET_BUN_VERSION || digest.toUpperCase() !== PACKET_BUN_SHA256)
        throw new Error(`seal records the runtime that sealed an official packet as qualification evidence, so it runs only on `
            + `${PACKET_BUN_EXECUTABLE}; this is ${version ? `Bun ${version}` : "not Bun"}, SHA-256 ${digest.toUpperCase()}. `
            + `Verifying a packet needs no particular Bun.`)
}

function sealRuntime(): { version: string; executable: string; sha256: string } {
    const version = (globalThis as { Bun?: { version: string } }).Bun?.version
    const digest = sha256(readFileSync(process.execPath)).toUpperCase()
    assertSealRuntime(version, digest)
    return { version: version!, executable: process.execPath, sha256: digest }
}

/** The runtime running verify, for its report: evidence of what verified, not a condition on it. */
function verifyingRuntime(): string {
    const bun = (globalThis as { Bun?: { version: string } }).Bun?.version
    return bun ? `Bun ${bun}` : `Node ${process.versions.node}`
}

const isMain = typeof process.argv[1] === "string" && resolve(process.argv[1]).replaceAll("\\", "/").endsWith("external-manifest.ts")
if (isMain) {
    const [mode, a, b, flag, expected] = process.argv.slice(2)
    if (mode === "seal" && a && b) {
        const bun = sealRuntime()
        const packet = resolve(a), out = resolve(b)
        const checkout = resolve(import.meta.dirname, "..", "..")
        const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", windowsHide: true }).trim()
        if (git("status", "--porcelain", "--untracked-files=normal")) throw new Error("Commit the ICM checkout before sealing its packet")
        if (existsSync(out)) throw new Error(`Refusing an existing external manifest: ${out}`)
        const scriptCommit = git("log", "-1", "--format=%H", "--", SCRIPT)
        const scriptBytes = readFileSync(join(checkout, SCRIPT))
        const manifest = sealPacket({
            packet, sourceCommit: git("rev-parse", "HEAD"), lockSha256: sha256(readFileSync(join(checkout, "package-lock.json"))), scriptCommit,
            materializer: { path: SCRIPT, commit: scriptCommit, gitBlob: git("rev-parse", `HEAD:${SCRIPT}`), sha256: sha256(scriptBytes) },
            sealer: { executable: bun.executable, sha256: bun.sha256 },
        })
        verifyPacket(packet, manifest)
        const bytes = manifest.files.reduce((sum, file) => sum + file.size, 0)
        const receipt = { files: manifest.files.length, bytes, links: 0, rootPackageJson: false, rootTsconfig: false, source: checkout, destination: packet, manifest }
        const text = JSON.stringify(receipt, null, 2) + "\n"
        writeFileSync(out, text, { flag: "wx" })
        console.log(JSON.stringify({ sealed: out, sha256: sha256(Buffer.from(text)), sourceCommit: manifest.sourceCommit, files: manifest.files.length, bytes }))
    } else if (mode === "verify" && a && b && (flag === undefined || (flag === "--expect-sha256" && expected))) {
        console.log(JSON.stringify({ ...verifyExternal(a, b, expected), verifiedWith: verifyingRuntime() }))
    } else {
        console.error("usage: external-manifest.ts seal <packet dir> <external manifest> | verify <external manifest> <packet dir> [--expect-sha256 <hex>]")
        process.exit(2)
    }
}
