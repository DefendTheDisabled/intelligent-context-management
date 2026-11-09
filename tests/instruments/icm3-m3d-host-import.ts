// Author: Assistant-Sonnet 2026-11-08T18:56-06:00
// Edited by: Assistant-Sonnet 2026-11-08T23:14-06:00 - host-pin selection (M3e FX2): `--host <commit>`, a per-pin
// asset root and v2 output directory, and an optional host on the projection API; a801b90e10 stays the default.
// ICM 3.x M3d fixtures, FX2 (relay 2026-11-08T18-45_delegation_icm3-m3d-fixtures.md).
//
// Turns v1 session rows (the FX1 fixture row form) into the v2 rows OpenCode v2's REAL v1->v2 importer
// projection produces at a Core commit of the host repository (default a801b90e10; `--host` / an explicit
// host argument selects another, e.g. 2e71d6f82a, acf-main-v2 with the CP-ocp-106 receipt fix) and Core's own row decode
// returns from raw `bodies()`:
//
//   1. projection  packages/core/src/database/v1-migration.bun.ts :: transformSession   (pure, no I/O)
//   2. read decode packages/core/src/session/history.ts :: decodeMessageRowSync          (SessionLegacy.message
//                  + id/type + Schema.decodeUnknownSync(SessionMessage.Info), the path `ContextView.bodies`
//                  takes for unpresented reads via decodeMessageRows)
//   3. JSON form   Schema.encodeSync(SessionMessage.Info): times as epoch-ms numbers, the form C0's StoredRow
//                  fixtures use (`decodeRow` = decode + lossless re-encode).
//
// The host sources are materialized by `git show` at the pin (the host repository is only ever read through
// git ls-tree / git show / git rev-parse) into an owned asset root, every file checked against its immutable
// git blob on each setup. The default pin's root is `.c0/m3d-importer/`; any other pin gets its own sibling
// `.c0/m3d-importer-<pin10>/` (sources, receipt, install), so two pins never share a file. The projection runs
// in an isolated Bun child (own HOME/XDG/TEMP, tripwires on fetch/spawn/sockets, `--no-install`), only the
// pure projection: no database, no service start.
//
// Imports only Node builtins at load time (`typescript` is required lazily, for source discovery during a
// fresh materialization only).
//
// CLI (from the repository root). `--host <commit>` / `--host=<commit>` may appear anywhere: a commit-ish of
// the host repository, resolved to its full SHA (default a801b90e10):
//   node --import tsx --import ./tests/xdg-isolate.mjs tests/instruments/icm3-m3d-host-import.ts \
//        --write [--host C] <v1 fixture files or dirs...>
//                                                  writes <root>/v2/<name>.v2.json (default pin) or
//                                                  <root>/v2-<pin8>/<name>.v2.json beside <root>/v1/<name>.json
//   node ... --check [--host C] [<v2 files or dirs...>]
//                                                  re-projects each v2 file against the host RECORDED in it and
//                                                  verifies sourceSha256 + bytes (default: tests/fixtures/v1-import
//                                                  v2/ and every v2-<pin8>/; with --host, each file must record it)
//   node ... --setup [--host C]                    materialize + install only, print the receipt summary
//
// Not covered (only `transformSession` and the row decode run):
//   - the orchestration around the projection in `run()`: permission translation, session/project/directory
//     ownership, local file-attachment acquisition (`attachments` is not supplied, so `file:` parts read as
//     unavailable references), the worktree used to relativize snapshot paths, profile pins, event/KV writes;
//   - anything Core does to the rows after import (instruction state, `session_part` rows, blob refs: a row
//     carrying a media: file ref makes the child refuse rather than guess);
//   - a real SQLite round trip (the JSON text column is modelled by JSON.parse(JSON.stringify(data))).
// First use needs the network once, for `bun install` into the isolated asset root; later runs are offline.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import { builtinModules, createRequire } from "node:module"
import { basename, dirname, join, posix, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const HOST = "C:/ai-work/DTD/opencode-pr/opencode_main"
/** The default host pin (Core a801b90e10): every call that names no host projects at this commit. */
export const HOST_PIN = "a801b90e10c4c81d7ac6273b8568fe7a5aff75b6"
export const BUN = "C:/ai-work/testing/runtime/bun-1.4.2/bun.exe"
export const BUN_VERSION = "1.4.2"
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
/** The asset root of the default pin; another pin's is `importerRoot(pin)`. */
export const IMPORTER = join(ROOT, ".c0/m3d-importer")
export const FIXTURES = join(ROOT, "tests/fixtures/v1-import")
export const V1_FORMAT = "icm.v1-import-fixture/1"
export const V2_FORMAT = "icm.v1-import-v2rows/1"

/** Host modules the child imports directly; their static import closure is what gets materialized. */
export const ENTRIES = [
    "packages/core/src/database/v1-migration.bun.ts",
    "packages/core/src/session/history.ts",
    "packages/schema/src/session-message.ts",
    "packages/schema/src/session-legacy.ts",
] as const
const PACKAGES = ["core", "ai", "schema", "util", "plugin"] as const
const MANIFESTS = ["package.json", ...PACKAGES.map((name) => `packages/${name}/package.json`)]
const CONDITIONS = ["bun", "import", "default"]

export const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
/** The git blob object ID of these bytes, so a file can be checked against `git ls-tree` without a git call. */
export const gitBlobId = (bytes: Buffer) =>
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")

const hostGit = (...args: string[]) =>
    execFileSync("git", ["-C", HOST, ...args], { maxBuffer: 512 * 1024 * 1024 })

const FULL_SHA = /^[0-9a-f]{40}$/

/**
 * The full SHA of a commit-ish in the host repository, or undefined when it names no commit there. Read-only
 * (`git rev-parse --verify --quiet <x>^{commit}`); an empty, option-like or whitespace-bearing argument is
 * refused rather than passed to git. A branch or tag name resolves to its CURRENT tip: pin a SHA to stay put.
 */
export function tryResolveHost(commitish: string): string | undefined {
    if (!commitish || /^-|[\s\0]/.test(commitish)) return undefined
    try {
        const full = hostGit("rev-parse", "--verify", "--quiet", `${commitish}^{commit}`)
            .toString("utf8")
            .trim()
        return FULL_SHA.test(full) ? full : undefined
    } catch {
        return undefined
    }
}
export function resolveHost(commitish: string): string {
    const full = tryResolveHost(commitish)
    assert.ok(full, `host commit not found in ${HOST}: ${JSON.stringify(commitish)}`)
    return full
}

/**
 * Asset root of a pin: the default pin keeps `.c0/m3d-importer` (existing roots stay valid); any other pin gets
 * the sibling `.c0/m3d-importer-<pin10>`. Its owner.json records the full SHA, so a prefix collision is refused.
 */
export function importerRoot(pin: string): string {
    assert.match(pin, FULL_SHA, "a host pin is a full 40-hex commit SHA")
    return pin === HOST_PIN ? IMPORTER : join(ROOT, ".c0", `m3d-importer-${pin.slice(0, 10)}`)
}

/** Directory beside v1/ holding a pin's v2 files: `v2` for the default pin, `v2-<pin8>` for any other. */
export function v2DirName(pin: string): string {
    assert.match(pin, FULL_SHA, "a host pin is a full 40-hex commit SHA")
    return pin === HOST_PIN ? "v2" : `v2-${pin.slice(0, 8)}`
}

/** The committed v2 directories under `root` (default FIXTURES): `v2` and every `v2-<pin8>`, sorted. */
export function v2Dirs(root: string = FIXTURES): string[] {
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^v2(-[0-9a-f]{8})?$/.test(entry.name))
        .map((entry) => join(root, entry.name))
        .sort()
}

/** Blob IDs of every file the importer asset root may need, one `git ls-tree` call at the pin. */
export function hostTree(pin: string = HOST_PIN): Map<string, string> {
    assert.match(pin, FULL_SHA, "a host pin is a full 40-hex commit SHA")
    const listing = hostGit(
        "ls-tree",
        "-r",
        "-z",
        pin,
        "--",
        ...MANIFESTS,
        ...PACKAGES.map((name) => `packages/${name}/src`),
    ).toString("utf8")
    const tree = new Map<string, string>()
    for (const entry of listing.split("\0")) {
        if (!entry) continue
        const match = /^\d+ (\w+) ([0-9a-f]{40})\t([\s\S]+)$/.exec(entry)
        assert.ok(match, `unreadable ls-tree entry: ${entry}`)
        if (match[1] === "blob") tree.set(match[3], match[2])
    }
    return tree
}

const safePath = (path: string) =>
    !path
        .split("/")
        .some((part) => !part || part === "." || part === ".." || part.startsWith(".env"))

/**
 * Every listed file must exist under `source` with exactly its pinned git blob (and, when the receipt names
 * one, its SHA-256). Pure over its inputs so a tampered copy can serve as a negative control.
 */
export function verifySourceFiles(
    source: string,
    files: readonly { path: string; blob?: string; sha256?: string }[],
    pinned: ReadonlyMap<string, string>,
) {
    const problems: string[] = []
    for (const file of files) {
        assert.ok(safePath(file.path), `unsafe source path: ${file.path}`)
        const target = join(source, file.path)
        if (!existsSync(target)) {
            problems.push(`missing: ${file.path}`)
            continue
        }
        const bytes = readFileSync(target)
        const expected = pinned.get(file.path)
        if (expected === undefined) problems.push(`not in the pinned tree: ${file.path}`)
        else if (gitBlobId(bytes) !== expected)
            problems.push(`differs from its pinned blob: ${file.path}`)
        if (file.blob !== undefined && file.blob !== expected)
            problems.push(`receipt blob differs from the pinned blob: ${file.path}`)
        if (file.sha256 !== undefined && file.sha256 !== sha(bytes))
            problems.push(`receipt SHA-256 differs from the file: ${file.path}`)
    }
    if (problems.length)
        throw new Error(
            `${problems.length} pinned host source problem(s): ${problems.slice(0, 8).join("; ")}`,
        )
}

type Manifest = {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    exports?: unknown
    imports?: Record<string, unknown>
    workspaces?: { catalog?: Record<string, string> }
    overrides?: Record<string, string>
}
type Discovery = {
    files: string[]
    externals: Record<string, { version: string; specifiers: string[] }>
    workspace: Record<string, string>
}

const pickCondition = (value: unknown): string | undefined => {
    if (typeof value === "string") return value
    if (value && typeof value === "object")
        for (const [key, inner] of Object.entries(value))
            if (CONDITIONS.includes(key)) return pickCondition(inner)
    return undefined
}

/** Static value-import closure of ENTRIES over the pinned tree, using TypeScript's parser. */
function discover(tree: Map<string, string>, fetchBlob: (path: string) => Buffer): Discovery {
    const loaded = createRequire(import.meta.url)("typescript")
    const ts = loaded.default ?? loaded
    const builtins = new Set(builtinModules)
    const manifests = new Map<string, Manifest>()
    const manifest = (path: string) => {
        if (!manifests.has(path))
            manifests.set(path, JSON.parse(fetchBlob(path).toString("utf8")) as Manifest)
        return manifests.get(path)!
    }
    const catalog = manifest("package.json").workspaces?.catalog ?? {}
    const owner = (path: string) => /^packages\/([^/]+)\//.exec(path)?.[1]
    const versionOf = (name: string, from: string) => {
        const first = owner(from)
        const order = [...(first ? [first] : []), ...PACKAGES.filter((pkg) => pkg !== first)]
        for (const pkg of order) {
            const m = manifest(`packages/${pkg}/package.json`)
            const declared = m.dependencies?.[name] ?? m.devDependencies?.[name]
            if (declared === undefined) continue
            const version = declared === "catalog:" ? catalog[name] : declared
            assert.equal(
                typeof version,
                "string",
                `unresolved version of ${name} (declared in ${pkg})`,
            )
            assert.ok(!version.startsWith("workspace:"), `${name} is a workspace package`)
            return version
        }
        throw new Error(`no host manifest declares ${name} (imported by ${from})`)
    }
    const importsOf = (path: string, text: string) => {
        const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
        const found: { spec: string; typeOnly: boolean }[] = []
        const visit = (node: any) => {
            if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
                const clause = node.importClause
                const named = clause?.namedBindings
                found.push({
                    spec: node.moduleSpecifier.text,
                    typeOnly:
                        !!clause &&
                        (clause.isTypeOnly ||
                            (!clause.name &&
                                !!named &&
                                ts.isNamedImports(named) &&
                                named.elements.length > 0 &&
                                named.elements.every((element: any) => element.isTypeOnly))),
                })
            } else if (
                ts.isExportDeclaration(node) &&
                node.moduleSpecifier &&
                ts.isStringLiteral(node.moduleSpecifier)
            )
                found.push({ spec: node.moduleSpecifier.text, typeOnly: !!node.isTypeOnly })
            else if (
                ts.isCallExpression(node) &&
                node.expression.kind === ts.SyntaxKind.ImportKeyword &&
                node.arguments.length > 0 &&
                ts.isStringLiteral(node.arguments[0])
            )
                found.push({ spec: node.arguments[0].text, typeOnly: false })
            ts.forEachChild(node, visit)
        }
        visit(sf)
        return found
    }
    const relativeTarget = (from: string, spec: string) => {
        const base = posix.normalize(posix.join(posix.dirname(from), spec))
        const candidates = /\.jsx?$/.test(base)
            ? [base.replace(/\.js$/, ".ts"), base.replace(/\.jsx?$/, ".tsx"), base]
            : [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base]
        const hit = candidates.find((candidate) => tree.has(candidate))
        assert.ok(hit, `unresolved relative import "${spec}" in ${from}`)
        return hit
    }
    const workspace: Record<string, string> = {}
    const workspaceTarget = (spec: string) => {
        const match = /^@opencode\/([^/]+)(?:\/(.+))?$/.exec(spec)!
        assert.ok(
            (PACKAGES as readonly string[]).includes(match[1]),
            `workspace package not materialized: ${spec}`,
        )
        const dir = `packages/${match[1]}`
        const exportsMap = manifest(`${dir}/package.json`).exports as Record<string, unknown>
        const key = match[2] ? `./${match[2]}` : "."
        let target = key in exportsMap ? pickCondition(exportsMap[key]) : undefined
        if (target === undefined)
            for (const [pattern, value] of Object.entries(exportsMap)) {
                if (!pattern.includes("*")) continue
                const [head, tail] = pattern.split("*")
                if (!key.startsWith(head) || !key.endsWith(tail)) continue
                const mid = key.slice(head.length, key.length - tail.length)
                const mapped = pickCondition(value)
                if (mapped) {
                    target = mapped.replace("*", mid)
                    break
                }
            }
        assert.ok(target, `no export condition for ${spec}`)
        const path = posix.normalize(posix.join(dir, target))
        assert.ok(tree.has(path), `workspace export ${spec} -> ${path} is not in the pinned tree`)
        workspace[spec] = path
        return path
    }
    const subpathTarget = (from: string, spec: string) => {
        const pkg = owner(from)
        assert.ok(pkg, `# import outside a package: ${from}`)
        const mapped = pickCondition(manifest(`packages/${pkg}/package.json`).imports?.[spec])
        assert.ok(mapped, `unresolved subpath import ${spec} in ${from}`)
        const path = posix.normalize(posix.join(`packages/${pkg}`, mapped))
        assert.ok(tree.has(path), `subpath import ${spec} -> ${path} is not in the pinned tree`)
        return path
    }

    const queue: string[] = [...ENTRIES]
    const seen = new Set(queue)
    const externals = new Map<string, { version: string; specifiers: Set<string> }>()
    while (queue.length) {
        const path = queue.shift()!
        assert.ok(tree.has(path), `host file is not in the pinned tree: ${path}`)
        for (const { spec, typeOnly } of importsOf(path, fetchBlob(path).toString("utf8"))) {
            if (typeOnly || spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun")
                continue
            if (builtins.has(spec)) continue
            let target: string | undefined
            if (spec.startsWith(".")) target = relativeTarget(path, spec)
            else if (spec.startsWith("@opencode/")) target = workspaceTarget(spec)
            else if (spec.startsWith("#")) target = subpathTarget(path, spec)
            else {
                const name = spec.startsWith("@")
                    ? spec.split("/").slice(0, 2).join("/")
                    : spec.split("/")[0]
                const version = versionOf(name, path)
                const known = externals.get(name)
                if (known) {
                    assert.equal(known.version, version, `${name} is declared at two versions`)
                    known.specifiers.add(spec)
                } else externals.set(name, { version, specifiers: new Set([spec]) })
            }
            if (target && !seen.has(target)) {
                seen.add(target)
                queue.push(target)
            }
        }
    }
    return {
        files: [...seen].sort(),
        externals: Object.fromEntries(
            [...externals]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([name, entry]) => [
                    name,
                    { version: entry.version, specifiers: [...entry.specifiers].sort() },
                ]),
        ),
        workspace: Object.fromEntries(
            Object.entries(workspace).sort(([a], [b]) => a.localeCompare(b)),
        ),
    }
}

type Receipt = {
    commit: string
    entries: readonly string[]
    files: { path: string; blob: string; sha256: string }[]
    externals: Discovery["externals"]
    workspace: Discovery["workspace"]
}

function withSetupLock<T>(root: string, action: () => T): T {
    const lock = join(root, ".setup.lock")
    const deadline = Date.now() + 15 * 60_000
    for (;;) {
        try {
            mkdirSync(lock)
            break
        } catch (error: any) {
            // Windows answers EPERM (or EACCES) while another process's lock directory is still
            // being removed (delete pending): that is the lock being busy, not a failure.
            if (!["EEXIST", ...(process.platform === "win32" ? ["EPERM", "EACCES"] : [])].includes(error.code)) throw error
        }
        if (Date.now() > deadline)
            throw new Error(
                `Timed out waiting for ${lock}; remove it if no other process is setting up the importer asset root`,
            )
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    }
    try {
        return action()
    } finally {
        rmSync(lock, { recursive: true, force: true })
    }
}

const progress = (message: string) => process.stderr.write(`[m3d-importer] ${message}\n`)

export function importerEnv(root: string = IMPORTER) {
    const runtime = join(root, "runtime")
    const env: NodeJS.ProcessEnv = {
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        PATH: `${dirname(BUN)};${process.env.SystemRoot}/System32`,
        HOME: join(runtime, "home"),
        USERPROFILE: join(runtime, "home"),
        APPDATA: join(runtime, "appdata"),
        LOCALAPPDATA: join(runtime, "localappdata"),
        TEMP: join(runtime, "tmp"),
        TMP: join(runtime, "tmp"),
        TMPDIR: join(runtime, "tmp"),
        OPENCODE_TEST_HOME: join(runtime, "home"),
        XDG_CONFIG_HOME: join(runtime, "config"),
        XDG_CACHE_HOME: join(runtime, "cache"),
        XDG_STATE_HOME: join(runtime, "state"),
        XDG_DATA_HOME: join(runtime, "data"),
        BUN_INSTALL_CACHE_DIR: join(root, "install-cache"),
        NODE_ENV: "test",
        CI: "true",
    }
    for (const key of [
        "HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "XDG_DATA_HOME",
    ])
        mkdirSync(env[key]!, { recursive: true })
    return env
}

export type Prepared = {
    /** The full host commit these sources were materialized from. */
    pin: string
    /** The pin's asset root, `importerRoot(pin)`. */
    root: string
    env: NodeJS.ProcessEnv
    source: string
    receipt: Receipt
}

/**
 * Materialize (or re-verify) the pinned host sources and the isolated dependency install of one host commit
 * (`host`: any commit-ish of the host repository, resolved to its full SHA; default the a801 pin). Each pin has
 * its own asset root. Re-verification is against the immutable blob IDs from `git ls-tree` on every call: a
 * marker alone is never trusted.
 */
export function importerSetup(host?: string): Prepared {
    const pin = host === undefined ? HOST_PIN : resolveHost(host)
    const root = importerRoot(pin)
    const parent = join(ROOT, ".c0")
    assert.ok(
        existsSync(parent) && !lstatSync(parent).isSymbolicLink(),
        "export C0 into this checkout first (npm run c0:export, then git checkout -- c0-pin.json)",
    )
    assert.ok(existsSync(BUN), `Bun runtime absent: ${BUN}`)
    mkdirSync(root, { recursive: true })
    assert.ok(!lstatSync(root).isSymbolicLink(), "refuse a linked importer asset root")
    const owner = {
        producer: "ICM M3d FX2 importer instrument",
        worktree: ROOT,
        commit: pin,
        entries: ENTRIES,
    }
    const ownerPath = join(root, "owner.json")
    if (!existsSync(ownerPath)) writeFileSync(ownerPath, JSON.stringify(owner) + "\n")
    assert.deepEqual(
        JSON.parse(readFileSync(ownerPath, "utf8")),
        owner,
        `importer asset root was built for another worktree, pin or entry set: delete ${root} and retry`,
    )
    return withSetupLock(root, () => {
        const tree = hostTree(pin)
        const source = join(root, "source")
        mkdirSync(source, { recursive: true })
        assert.ok(!lstatSync(source).isSymbolicLink())
        const receiptPath = join(root, "source-sha256.json")
        const blobs = new Map<string, Buffer>()
        const fetchBlob = (path: string) => {
            if (!blobs.has(path)) {
                assert.ok(safePath(path), `unsafe source path: ${path}`)
                const blob = hostGit("show", `${pin}:${path}`)
                assert.equal(
                    gitBlobId(blob),
                    tree.get(path),
                    `git show returned another blob for ${path}`,
                )
                blobs.set(path, blob)
            }
            return blobs.get(path)!
        }
        let receipt: Receipt
        if (existsSync(receiptPath)) {
            receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Receipt
            assert.equal(receipt.commit, pin)
            assert.deepEqual(receipt.entries, ENTRIES)
            // A deleted file is re-pulled; a changed one is refused below, never repaired in place.
            for (const file of receipt.files) {
                const target = join(source, file.path)
                if (!existsSync(target)) {
                    mkdirSync(dirname(target), { recursive: true })
                    writeFileSync(target, fetchBlob(file.path))
                }
            }
        } else {
            progress(
                `discovering the import closure of ${ENTRIES.length} host entries at ${pin.slice(0, 10)}`,
            )
            const found = discover(tree, fetchBlob)
            const files = [...new Set([...MANIFESTS, ...found.files])].sort()
            progress(`materializing ${files.length} host files by git show`)
            for (const path of files) {
                const bytes = fetchBlob(path)
                const target = join(source, path)
                mkdirSync(dirname(target), { recursive: true })
                if (!existsSync(target)) writeFileSync(target, bytes)
            }
            receipt = {
                commit: pin,
                entries: ENTRIES,
                files: files.map((path) => ({
                    path,
                    blob: gitBlobId(fetchBlob(path)),
                    sha256: sha(fetchBlob(path)),
                })),
                externals: found.externals,
                workspace: found.workspace,
            }
        }
        verifySourceFiles(source, receipt.files, tree)
        if (!existsSync(receiptPath))
            writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n")
        else
            assert.equal(
                readFileSync(receiptPath, "utf8"),
                JSON.stringify(receipt, null, 2) + "\n",
                "receipt was edited",
            )

        // Isolated dependency install: exactly the bare packages the closure imports, at the versions the host
        // manifests declare. patchedDependencies are not applied: no patched package executes in the projection.
        const hostRoot = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as Manifest
        const catalog = hostRoot.workspaces?.catalog ?? {}
        const manifest = {
            name: "icm3-m3d-importer",
            private: true,
            type: "module",
            dependencies: Object.fromEntries(
                Object.entries(receipt.externals).map(([name, entry]) => [name, entry.version]),
            ),
            overrides: Object.fromEntries(
                Object.entries(hostRoot.overrides ?? {}).map(([name, value]) => [
                    name,
                    value === "catalog:" ? catalog[name] : value,
                ]),
            ),
        }
        const manifestBytes = JSON.stringify(manifest, null, 2) + "\n"
        const aliasBytes =
            JSON.stringify({
                compilerOptions: {
                    paths: Object.fromEntries(
                        Object.entries(receipt.workspace).map(([spec, path]) => [
                            spec,
                            [`./source/${path}`],
                        ]),
                    ),
                },
            }) + "\n"
        for (const [name, bytes] of [
            ["package.json", manifestBytes],
            ["tsconfig.json", aliasBytes],
        ] as const) {
            const target = join(root, name)
            if (existsSync(target))
                assert.equal(readFileSync(target, "utf8"), bytes, `${name} drifted`)
            else writeFileSync(target, bytes)
        }
        const env = importerEnv(root)
        const installed = join(root, "install-complete.json")
        const stamp =
            JSON.stringify({ bun: BUN_VERSION, manifestSha256: sha(manifestBytes) }) + "\n"
        if (!existsSync(installed) || readFileSync(installed, "utf8") !== stamp) {
            assert.equal(
                execFileSync(BUN, ["--version"], { env, encoding: "utf8" }).trim(),
                BUN_VERSION,
            )
            rmSync(join(root, "node_modules"), { recursive: true, force: true })
            progress(
                `bun install of ${Object.keys(manifest.dependencies).length} packages (network, once)`,
            )
            execFileSync(
                BUN,
                ["install", "--ignore-scripts", "--backend=copyfile", "--no-env-file"],
                {
                    cwd: root,
                    env,
                    stdio: ["ignore", 2, 2],
                    timeout: 10 * 60 * 1000,
                },
            )
            // Only the download cache; node_modules holds the copied packages (and is outside the backups).
            rmSync(join(root, "install-cache"), { recursive: true, force: true })
            writeFileSync(installed, stamp)
        }
        return { pin, root, env, source, receipt }
    })
}

/** A prepared importer, or the host commit-ish to prepare one for (undefined: the default pin). */
export type HostRef = Prepared | string | undefined
const prepare = (host: HostRef): Prepared => (typeof host === "object" ? host : importerSetup(host))

// --- the child ---------------------------------------------------------------------------------------------

export type V1MessageRow = {
    id: string
    session_id: string
    time_created: number
    time_updated: number
    data: string
}
export type V1PartRow = V1MessageRow & { message_id: string }
export type ProjectionJob = {
    name: string
    session: { id: string; parentID?: string | null; agent?: string | null; title?: string | null }
    rows: { message: V1MessageRow[]; part: V1PartRow[] }
}
/** A v2 `session_message` row as the importer stores it (`data` parsed back from its JSON text column). */
export type StoredMessageRow = {
    id: string
    session_id: string
    type: string
    seq: number
    time_created: number
    time_updated: number
    data: Record<string, unknown>
}
export type Normalized = { id: string; type: string; differences: string[] }
export type ProjectionResult = {
    name: string
    /** The FX2 `rows`: Core's decoded rows re-encoded to JSON (SessionMessage.Info encoded form). */
    rows: { seq: number; message: Record<string, any> }[]
    /** The importer's own output rows, before the read decode (instrument-only; not written to the file). */
    stored: StoredMessageRow[]
    importer: {
        session: Record<string, any>
        watermark: number
        warnings: Record<string, any>[]
        report: Record<string, any>
    }
    /** Rows whose read decode changed or dropped importer-written fields (instrument-only diagnostics). */
    normalized: Normalized[]
}
export type DecodeResult = Pick<ProjectionResult, "name" | "rows" | "normalized">
type ChildOutput = { bun: string; guards: string[]; results: (ProjectionResult | DecodeResult)[] }

const RESULT_MARKER = "@@M3D-RESULT@@"

function childProgram(prepared: Prepared) {
    const url = (path: string) => pathToFileURL(join(prepared.source, path)).href
    const config = {
        urls: {
            migration: url("packages/core/src/database/v1-migration.bun.ts"),
            history: url("packages/core/src/session/history.ts"),
            message: url("packages/schema/src/session-message.ts"),
            legacy: url("packages/schema/src/session-legacy.ts"),
        },
        source: prepared.source,
        nodeModulesUrl: pathToFileURL(join(prepared.root, "node_modules")).href.toLowerCase(),
        specifiers: Object.values(prepared.receipt.externals).flatMap((entry) => entry.specifiers),
    }
    // String.raw: the child text is plain JavaScript without backticks or template placeholders.
    return String.raw`
        const CFG = ${JSON.stringify(config)}
        const guards = []
        const guard = (target, name, label) => {
            if (typeof target?.[name] !== "function") return
            try { target[name] = function blocked() { throw new Error("M3d importer projection attempted " + label) }; guards.push(label) } catch {}
        }
        guard(globalThis, "fetch", "fetch")
        for (const name of ["WebSocket", "XMLHttpRequest", "EventSource"]) guard(globalThis, name, name)
        for (const name of ["spawn", "spawnSync", "connect", "listen", "serve", "udpSocket"]) guard(Bun, name, "Bun." + name)

        const resolved = (specifier) => Bun.resolveSync(specifier, CFG.source)
        // Every external the closure imports must come from the isolated install, never a parent node_modules.
        for (const specifier of CFG.specifiers) {
            const at = Bun.pathToFileURL(resolved(specifier)).href.toLowerCase()
            if (!at.startsWith(CFG.nodeModulesUrl + "/")) throw new Error("external " + specifier + " resolves outside the isolated install: " + at)
        }
        const { Schema } = await import(Bun.pathToFileURL(resolved("effect")).href)
        const migration = await import(CFG.urls.migration)
        const history = await import(CFG.urls.history)
        const message = await import(CFG.urls.message)
        const legacy = await import(CFG.urls.legacy)
        const encode = Schema.encodeSync(message.Info)

        const canon = (value) =>
            Array.isArray(value) ? "[" + value.map(canon).join(",") + "]"
            : value && typeof value === "object" ? "{" + Object.entries(value).filter(([, v]) => v !== undefined)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => JSON.stringify(k) + ":" + canon(v)).join(",") + "}"
            : JSON.stringify(value) ?? "undefined"
        const differences = (before, after, path) => {
            if (canon(before) === canon(after)) return []
            const objects = before && after && typeof before === "object" && typeof after === "object" && Array.isArray(before) === Array.isArray(after)
            if (!objects) return [path + (before === undefined ? ": added" : after === undefined ? ": dropped" : ": changed")]
            return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => differences(before[key], after[key], path + "." + key))
        }
        // A stored file ref ("media:<hash>") is restored from the blob table on read; no database is available here.
        const mediaRefs = (data) =>
            [...(Array.isArray(data.files) ? data.files : []),
             ...(Array.isArray(data.content) ? data.content.flatMap((part) => (part?.type === "tool" ? (part.state?.content ?? []) : [])) : [])]
                .some((item) => typeof item?.uri === "string" && item.uri.startsWith("media:"))
        // Core's raw bodies() for unpresented reads: decodeMessageRows = SessionBlob.hydrate (a no-op for rows
        // without media: refs, which the importer never writes) then this per-row decode.
        const decodeRows = (stored) => {
            const rows = []
            const normalized = []
            for (const row of stored) {
                if (mediaRefs(row.data)) throw new Error("row " + row.id + " carries a media: file ref; blob hydration needs the database")
                let decoded
                try { decoded = history.decodeMessageRowSync(row) } catch (error) {
                    throw new Error("Core's row decode rejected " + row.id + " (" + row.type + "): " + String(error?.message ?? error).slice(0, 1500))
                }
                const encoded = encode(decoded)
                const input = { ...legacy.message(row.type, row.data), id: row.id, type: row.type }
                const changed = differences(input, encoded, "")
                if (changed.length) normalized.push({ id: row.id, type: row.type, differences: changed })
                rows.push({ seq: row.seq, message: encoded })
            }
            return { rows, normalized }
        }
        const plain = (value) => JSON.parse(JSON.stringify(value))
        const project = (job) => {
            const s = job.session
            const session = {
                id: s.id, project_id: "prj_m3d", workspace_id: null, parent_id: s.parentID ?? null, fork_session_id: null,
                fork_boundary: null, slug: "m3d", directory: "", path: null, title: s.title ?? null, version: "1",
                agent: s.agent ?? null, model: null, revert: null, permission: null, cost: 0, tokens_input: 0,
                tokens_output: 0, tokens_reasoning: 0, tokens_cache_read: 0, tokens_cache_write: 0,
                time_created: 0, time_updated: 0, time_compacting: null, time_archived: null, time_suspended: null,
            }
            const out = migration.transformSession({ session, messages: job.messages, parts: job.parts })
            // The importer stores JSON.stringify(data) in a JSON text column that Core parses on read.
            const stored = out.messages.map((m) => ({
                id: m.id, session_id: m.session_id, type: m.type, seq: m.seq,
                time_created: m.time_created, time_updated: m.time_updated, data: plain(m.data),
            }))
            return {
                name: job.name, ...decodeRows(stored), stored,
                importer: plain({ session: out.session, watermark: out.watermark, warnings: out.warnings, report: out.report }),
            }
        }
        // Each tripwire must throw its own guard error; anything else means the call was not blocked.
        const tripwires = async () => {
            const attempts = {
                fetch: () => fetch("http://127.0.0.1:9/"),
                "Bun.spawn": () => Bun.spawn(["cmd", "/c", "echo", "tripwire"]),
                "Bun.spawnSync": () => Bun.spawnSync(["cmd", "/c", "echo", "tripwire"]),
            }
            const outcome = {}
            for (const [label, attempt] of Object.entries(attempts)) {
                try { await attempt(); outcome[label] = "NOT BLOCKED" } catch (error) { outcome[label] = String(error?.message ?? error) }
            }
            return outcome
        }
        try {
            const payload = JSON.parse(await Bun.stdin.text())
            const results = []
            for (const job of payload.jobs)
                results.push(
                    job.kind === "decode" ? { name: job.name, ...decodeRows(job.rows) }
                    : job.kind === "tripwire" ? { name: job.name, tripwires: await tripwires() }
                    : project(job))
            process.stdout.write("\n${RESULT_MARKER}" + JSON.stringify({ bun: Bun.version, guards, results }) + "\n")
        } catch (error) {
            process.stderr.write("M3D-CHILD-ERROR " + (error?.stack ?? error) + "\n")
            process.exit(1)
        }
    `
}

function runChild(jobs: object[], prepared: Prepared): ChildOutput {
    let stdout: string
    try {
        stdout = execFileSync(
            BUN,
            ["--no-env-file", "--no-install", "--eval", childProgram(prepared)],
            {
                cwd: prepared.root,
                env: prepared.env,
                input: JSON.stringify({ jobs }),
                encoding: "utf8",
                stdio: ["pipe", "pipe", "pipe"],
                maxBuffer: 512 * 1024 * 1024,
                timeout: 5 * 60 * 1000,
            },
        )
    } catch (error: any) {
        throw new Error(
            `M3d importer child failed (exit ${error.status ?? "none"}, signal ${error.signal ?? "none"}):\n${String(error.stderr ?? error.message).slice(-6000)}`,
        )
    }
    const at = stdout.lastIndexOf(RESULT_MARKER)
    assert.ok(at >= 0, `M3d importer child printed no result:\n${stdout.slice(-2000)}`)
    const output = JSON.parse(stdout.slice(at + RESULT_MARKER.length)) as ChildOutput
    assert.equal(output.bun, BUN_VERSION)
    assert.equal(output.results.length, jobs.length)
    for (const label of ["fetch", "Bun.spawn", "Bun.spawnSync"])
        assert.ok(
            output.guards.includes(label),
            `the ${label} tripwire was not installed in the child`,
        )
    // The projection opens no database; a stray file here would mean it did.
    const databases: string[] = []
    const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) walk(path)
            else if (/\.(db|sqlite3?)(-wal|-shm)?$/i.test(entry.name)) databases.push(path)
        }
    }
    walk(join(prepared.root, "runtime"))
    assert.deepEqual(databases, [], "the projection must not create a database")
    return output
}

/**
 * Project v1 rows through the real importer and Core's row decode. One child serves the whole batch. `host` is
 * a prepared importer (`importerSetup(...)`) or the host commit-ish to project at; absent, the default a801 pin.
 */
export function projectV1(jobs: readonly ProjectionJob[], host?: HostRef): ProjectionResult[] {
    const output = runChild(
        jobs.map((job) => ({
            kind: "project",
            name: job.name,
            session: job.session,
            messages: job.rows.message,
            parts: job.rows.part,
        })),
        prepare(host),
    )
    return output.results as ProjectionResult[]
}

/** What each tripwire (network fetch, process spawn) answered when the child attempted it. */
export function probeTripwires(host?: HostRef): Record<string, string> {
    const [result] = runChild([{ kind: "tripwire", name: "tripwire" }], prepare(host)).results
    return (result as unknown as { tripwires: Record<string, string> }).tripwires
}

/** Run stored v2 rows (already in the importer's output form) through only Core's read decode. */
export function decodeStored(
    batches: readonly { name: string; rows: StoredMessageRow[] }[],
    host?: HostRef,
): DecodeResult[] {
    return runChild(
        batches.map((batch) => ({ kind: "decode", ...batch })),
        prepare(host),
    ).results as DecodeResult[]
}

// --- fixtures ----------------------------------------------------------------------------------------------

export type V1Fixture = {
    format: typeof V1_FORMAT
    scenario: string
    session: ProjectionJob["session"]
    rows: ProjectionJob["rows"]
    [key: string]: unknown
}
export type V2File = {
    format: typeof V2_FORMAT
    source: string
    sourceSha256: string
    host: string
    rows: ProjectionResult["rows"]
    importer: ProjectionResult["importer"]
}

export function readV1Fixture(path: string) {
    const bytes = readFileSync(path)
    const fixture = JSON.parse(bytes.toString("utf8")) as V1Fixture
    assert.equal(fixture.format, V1_FORMAT, `${path}: not a v1 import fixture`)
    assert.equal(typeof fixture.scenario, "string", `${path}: scenario`)
    assert.equal(typeof fixture.session?.id, "string", `${path}: session.id`)
    assert.ok(
        Array.isArray(fixture.rows?.message) && Array.isArray(fixture.rows?.part),
        `${path}: rows`,
    )
    for (const row of fixture.rows.message) {
        assert.equal(
            row.session_id,
            fixture.session.id,
            `${path}: message ${row.id} belongs to another session`,
        )
        assert.ok(
            typeof row.data === "string" && JSON.parse(row.data) !== null,
            `${path}: message ${row.id} data`,
        )
    }
    for (const row of fixture.rows.part) {
        assert.equal(
            row.session_id,
            fixture.session.id,
            `${path}: part ${row.id} belongs to another session`,
        )
        assert.ok(
            typeof row.data === "string" && JSON.parse(row.data) !== null,
            `${path}: part ${row.id} data`,
        )
    }
    return { fixture, bytes }
}

/** <root>/v1/<name>.json -> <root>/v2/<name>.v2.json (default pin) or <root>/v2-<pin8>/<name>.v2.json */
export function v2PathFor(v1Path: string, pin: string = HOST_PIN) {
    const absolute = resolve(v1Path)
    assert.equal(
        basename(dirname(absolute)),
        "v1",
        `${v1Path}: a v1 fixture lives in a directory named v1`,
    )
    assert.match(absolute, /\.json$/)
    return join(
        dirname(dirname(absolute)),
        v2DirName(pin),
        basename(absolute).replace(/\.json$/, ".v2.json"),
    )
}

export function buildV2(
    v1Path: string,
    bytes: Buffer,
    result: ProjectionResult,
    pin: string = HOST_PIN,
): V2File {
    return {
        format: V2_FORMAT,
        source: `v1/${basename(v1Path)}`,
        sourceSha256: sha(bytes),
        host: pin,
        rows: result.rows,
        importer: result.importer,
    }
}
export const serializeV2 = (file: V2File) => JSON.stringify(file, null, 2) + "\n"

const jsonFilesIn = (inputs: readonly string[], suffix: RegExp) =>
    inputs.flatMap((input) => {
        const path = resolve(input)
        return lstatSync(path).isDirectory()
            ? readdirSync(path)
                  .filter((name) => suffix.test(name))
                  .sort()
                  .map((name) => join(path, name))
            : [path]
    })

/**
 * Write the v2 files of v1 fixtures projected at one host: `<root>/v2/` for the default pin, `<root>/v2-<pin8>/`
 * for another, each file recording the full host SHA. `host` is a prepared importer or a host commit-ish.
 */
export function writeV2(inputs: readonly string[], host?: HostRef) {
    const files = jsonFilesIn(inputs, /\.json$/).filter((path) => !/\.v2\.json$/.test(path))
    assert.ok(files.length > 0, "no v1 fixture files to project")
    const loaded = files.map((path) => ({ path, ...readV1Fixture(path) }))
    const prepared = prepare(host)
    const results = projectV1(
        loaded.map(({ fixture }) => ({
            name: fixture.scenario,
            session: fixture.session,
            rows: fixture.rows,
        })),
        prepared,
    )
    return loaded.map(({ path, bytes }, index) => {
        const out = v2PathFor(path, prepared.pin)
        mkdirSync(dirname(out), { recursive: true })
        writeFileSync(out, serializeV2(buildV2(path, bytes, results[index], prepared.pin)))
        return {
            v1: path,
            v2: out,
            host: prepared.pin,
            rows: results[index].rows.length,
            normalized: results[index].normalized,
        }
    })
}

/**
 * Re-project every v2 file against the host RECORDED in it (one setup and one child per distinct host) and
 * require the file to be byte-identical, to sit where its host and source place it, and to name its source's
 * SHA-256. An explicit `host` is an assertion: a file recorded for another host fails instead of being
 * re-projected. A recorded host that is not a full SHA, or not a commit of the host repository, fails.
 */
export function checkV2(inputs: readonly string[], host?: HostRef) {
    const files = jsonFilesIn(inputs, /\.v2\.json$/)
    const expected =
        host === undefined ? undefined : typeof host === "object" ? host.pin : resolveHost(host)
    const failures: string[] = []
    type Loaded = {
        path: string
        committed: string
        file: V2File
        v1: string
        fixture: V1Fixture
        bytes: Buffer
    }
    const byHost = new Map<string, Loaded[]>()
    for (const path of files) {
        const committed = readFileSync(path, "utf8")
        const file = JSON.parse(committed) as V2File
        assert.equal(file.format, V2_FORMAT, `${path}: not a v2 rows file`)
        assert.match(file.source, /^v1\/[^/\\]+\.json$/, `${path}: source must be v1/<name>.json`)
        if (typeof file.host !== "string" || !FULL_SHA.test(file.host)) {
            failures.push(`${path}: host must be a full 40-hex commit SHA, found ${file.host}`)
            continue
        }
        if (expected !== undefined && file.host !== expected) {
            failures.push(`${path}: written for host ${file.host}, not ${expected}`)
            continue
        }
        const v1 = join(dirname(dirname(path)), file.source)
        const placed = v2PathFor(v1, file.host)
        if (placed !== resolve(path)) {
            failures.push(`${path}: a file written for host ${file.host} belongs at ${placed}`)
            continue
        }
        const group = byHost.get(file.host) ?? []
        group.push({ path, committed, file, v1, ...readV1Fixture(v1) })
        byHost.set(file.host, group)
    }
    for (const [pin, group] of byHost) {
        if (tryResolveHost(pin) !== pin) {
            for (const { path } of group)
                failures.push(`${path}: host ${pin} is not a commit of ${HOST}`)
            continue
        }
        const prepared = typeof host === "object" ? host : importerSetup(pin)
        const results = projectV1(
            group.map(({ fixture }) => ({
                name: fixture.scenario,
                session: fixture.session,
                rows: fixture.rows,
            })),
            prepared,
        )
        group.forEach(({ path, committed, file, v1, bytes }, index) => {
            if (file.sourceSha256 !== sha(bytes))
                failures.push(`${path}: sourceSha256 does not match ${v1}`)
            if (serializeV2(buildV2(v1, bytes, results[index], pin)) !== committed)
                failures.push(`${path}: re-projection is not byte-identical`)
        })
    }
    return { checked: files.length, failures }
}

// --- CLI ---------------------------------------------------------------------------------------------------

const USAGE =
    "usage: --setup [--host C] | --write [--host C] <v1 files|dirs...> | --check [--host C] [v2 files|dirs...]"

function main(argv: string[]) {
    // `--host <commit>` / `--host=<commit>` may appear anywhere among the arguments.
    const args: string[] = []
    let host: string | undefined
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]
        if (arg !== "--host" && !arg.startsWith("--host=")) {
            args.push(arg)
            continue
        }
        const value = arg === "--host" ? argv[++index] : arg.slice("--host=".length)
        if (host !== undefined || !value || value.startsWith("-")) {
            console.error(
                `${host !== undefined ? "--host given twice" : "--host needs a commit"}\n${USAGE}`,
            )
            process.exitCode = 2
            return
        }
        host = value
    }
    const [mode, ...rest] = args
    if (mode === "--setup") {
        const prepared = importerSetup(host)
        console.log(
            JSON.stringify({
                commit: prepared.receipt.commit,
                files: prepared.receipt.files.length,
                externals: Object.fromEntries(
                    Object.entries(prepared.receipt.externals).map(([name, entry]) => [
                        name,
                        entry.version,
                    ]),
                ),
                receipt: join(prepared.root, "source-sha256.json"),
            }),
        )
    } else if (mode === "--write") {
        for (const item of writeV2(rest, host)) {
            console.log(
                `${item.v2}: ${item.rows} rows` +
                    (item.normalized.length
                        ? ` (${item.normalized.length} row(s) normalized by Core's read decode)`
                        : ""),
            )
            for (const row of item.normalized)
                console.log(`  ${row.id} [${row.type}] ${row.differences.join("; ")}`)
        }
    } else if (mode === "--check") {
        let inputs = rest
        if (inputs.length === 0) {
            // No paths: every committed v2 directory, or only the one the --host selects.
            const wanted = host === undefined ? undefined : v2DirName(resolveHost(host))
            const dirs = v2Dirs().filter((dir) => wanted === undefined || basename(dir) === wanted)
            if (dirs.length === 0) {
                console.log(
                    `0 v2 file(s) checked (${join(FIXTURES, wanted ?? "v2")} does not exist yet)`,
                )
                return
            }
            inputs = dirs
        }
        const { checked, failures } = checkV2(inputs, host)
        for (const failure of failures) console.error(failure)
        console.log(`${checked} v2 file(s) checked, ${failures.length} failure(s)`)
        if (failures.length) process.exitCode = 1
    } else {
        console.error(USAGE)
        process.exitCode = 2
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main(process.argv.slice(2))
