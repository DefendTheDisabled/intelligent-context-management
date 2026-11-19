// Physical controls run in an owned, dependency-isolated copy, never in the builder tree.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { controlOutcome, matchedPassingTest } from "./m1b-control-outcome.mjs"

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..")
// The copy is working data, not a program's temporary file: it goes in the agent work folder
// (its owner.json is the folder's owner marker), or where ICM_CONTROL_PARENT names. A campaign
// whose every control matches removes the copy and keeps only its evidence (owner.json,
// results.json, baselines.json, source-manifest.json, receipts/) unless --keep-copy is given;
// any other outcome, an interruption included, leaves the whole copy for diagnosis.
const parent = process.env.ICM_CONTROL_PARENT ?? "C:/ai-work/scratch"
const keepCopy = process.argv.includes("--keep-copy")
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const idArgs = process.argv.slice(2).filter((arg) => arg.startsWith("--ids="))
assert.ok(idArgs.length <= 1, "supply --ids only once")
const selected = idArgs.length ? idArgs[0].slice("--ids=".length).split(",") : undefined
if (selected) {
    assert.ok(selected.every((id) => /^[A-Za-z0-9_-]+$/.test(id)), "select exact nonempty control IDs")
    assert.equal(new Set(selected).size, selected.length, "selected IDs must be unique")
}
const specPaths = process.argv.slice(2).filter((arg) => !arg.startsWith("--ids=") &&
    !["--preflight", "--keep-copy", "--m2a", "--m2c", "--m2b", "--m1f", "--m1g"].includes(arg))
assert.ok(specPaths.length, "supply exact control-spec JSON paths")
const campaign = process.argv.includes("--m2a")
    ? "M2a"
    : process.argv.includes("--m1g")
    ? "M1g"
    : process.argv.includes("--m1f")
      ? "M1f"
    : process.argv.includes("--m2c")
      ? "M2c"
      : process.argv.includes("--m2b")
        ? "M2b"
        : "M1b"
assert.ok(lstatSync(parent).isDirectory())
const specs = specPaths.map((path) => ({ path: resolve(path), bytes: readFileSync(resolve(path)) }))
const allCases = specs.flatMap((spec) => {
    const parsed = JSON.parse(spec.bytes.toString("utf8"))
    assert.ok(Array.isArray(parsed), `Control spec must be a mutation array: ${spec.path}`)
    return parsed
})
assert.equal(new Set(allCases.map((item) => item.id)).size, allCases.length)
if (selected) for (const id of selected)
    assert.ok(allCases.some((item) => item.id === id), `selected control ID not found: ${id}`)
const cases = selected ? allCases.filter((item) => selected.includes(item.id)) : allCases
assert.ok(Array.isArray(cases) && cases.length > 0)
for (const item of cases) {
    assert.match(item.id, /^[A-Za-z0-9_-]+$/)
    assert.ok((item.file.startsWith("lib/") || item.file === "server.ts" ||
        item.file === "testing/icm3-a6/walk-driver.ts") && !item.file.split("/").includes(".."))
    assert.ok(typeof item.from === "string" && item.from.length > 0)
    assert.ok(typeof item.to === "string")
    assert.ok(Array.isArray(item.tests) && item.tests.length > 0)
    assert.ok(item.tests.every((file) => /^tests\/[^/]+\.test\.ts$/.test(file)))
    assert.ok(typeof item.pattern === "string" && item.pattern.length > 0)
    assert.ok(item.expect === "killed" || item.expect === "survived")
}
function sitesOf(text, item) {
    const sites = []
    // Git may check a sibling's LF inventory out beside CRLF source. Match
    // only newline spellings, keeping the actual span and all original bytes.
    const variants = new Set([
        item.from,
        item.from.replace(/\r?\n/g, "\n"),
        item.from.replace(/\r?\n/g, "\r\n"),
    ])
    for (const from of variants) {
        for (
            let index = text.indexOf(from);
            index >= 0;
            index = text.indexOf(from, index + from.length)
        )
            sites.push({ index, length: from.length })
    }
    sites.sort((a, b) => a.index - b.index)
    assert.equal(
        sites.length,
        item.count ?? 1,
        `${item.id}: source-site count must match the inventory`,
    )
    assert.ok(
        Number.isSafeInteger(item.occurrence ?? 0) &&
            (item.occurrence ?? 0) >= 0 &&
            (item.occurrence ?? 0) < sites.length,
    )
    return sites[item.occurrence ?? 0]
}
const invalidSites = []
for (const item of cases) {
    try {
        sitesOf(readFileSync(join(source, item.file), "utf8"), item)
    } catch (error) {
        invalidSites.push(String(error))
    }
}
assert.deepEqual(
    invalidSites,
    [],
    "all one-site controls must apply before making an isolated copy",
)
if (process.argv.includes("--preflight")) {
    console.log(`${cases.length} exact physical sites verified`)
    process.exit(0)
}
const root = mkdtempSync(join(parent, `icm3-${campaign.toLowerCase()}-guards-`))
const receipts = join(root, "receipts")
mkdirSync(receipts)
// The marker meets the work-folder census (/sub-workspace-hygiene: session, project, purpose, release). The caller
// names the current owner (ICM_CONTROL_OWNER, agent@project:ses_...) and, optionally, the release condition
// (ICM_CONTROL_RELEASE); the historical per-campaign owners remain only as a fallback, with a warning.
if (!process.env.ICM_CONTROL_OWNER)
    console.error("warning: ICM_CONTROL_OWNER is unset; the copy's owner marker names the campaign's historical owner")
const owner =
    process.env.ICM_CONTROL_OWNER ??
    (campaign === "M2a"
          ? "Partner-GPT@context-management:ses_e6c50bab7ffeL7sxS4kU871lwO"
          : campaign === "M2c"
         ? "Partner-GPT@context-management:ses_e6c4fdd14ffeRfkIHsWAqYUmvx"
         : campaign === "M2b"
           ? "Partner-GPT@context-management:ses_e6c504137ffeE5DeS4w3qSPQ3S"
         : "Partner-GPT@context-management:ses_e6e34f7a8ffeOEXm47JkuIUb3u")
const ownerSession = /(ses_[A-Za-z0-9]+)/.exec(owner)?.[1]
assert.ok(ownerSession, "ICM_CONTROL_OWNER must name a session (agent@project:ses_...)")
const marker = {
    session: ownerSession,
    project: /@([A-Za-z0-9._-]+):/.exec(owner)?.[1] ?? "context-management",
    purpose:
        process.env.ICM_CONTROL_PURPOSE ??
        `CP-ctx-074 ${campaign} physical guard controls; retain receipts; no disposal granted`,
    release:
        process.env.ICM_CONTROL_RELEASE ??
        "Delete once the campaign's results are recorded in its report; a complete campaign already removed its copy",
    owner,
    source,
    specSha256: sha(Buffer.concat(specs.map((spec) => spec.bytes))),
    specs: specs.map((spec) => ({ path: spec.path, sha256: sha(spec.bytes) })),
    ...(selected ? { selectedIDs: selected } : {}),
    phase: "copying",
}
const mark = () => writeFileSync(join(root, "owner.json"), JSON.stringify(marker, null, 2) + "\n")
mark()
console.log(JSON.stringify({ root, cases: cases.length, phase: marker.phase }))
const manifest = []
function copy(relative) {
    // The exclusion precedes even lstat/read. No secret-bearing fixture is opened or copied.
    if (basename(relative).toLowerCase().startsWith(".env")) return
    // These retained A1 dependency installs are not portable C0 files and their
    // owner markers bind them to the producing checkout. A selected A1 test can
    // construct its own pinned assets; unrelated controls need only the export.
    if (["a1-native", "a1-converter", "icm-test"].some((name) => relative === join(".c0", name))) return
    const input = join(source, relative),
        output = join(root, relative)
    const stat = lstatSync(input)
    assert.equal(stat.isSymbolicLink(), false, `do not follow a copied link: ${relative}`)
    if (stat.isDirectory()) {
        mkdirSync(output, { recursive: true })
        for (const name of readdirSync(input)) copy(join(relative, name))
    } else {
        assert.ok(stat.isFile(), `copy regular files only: ${relative}`)
        const bytes = readFileSync(input)
        mkdirSync(dirname(output), { recursive: true })
        writeFileSync(output, bytes)
        manifest.push({ path: relative, sha256: sha(bytes) })
    }
}
for (const path of [
    "lib",
    "tests",
    ".c0",
    "scripts",
    "testing/icm3-a6/walk-driver.ts",
    "server.ts",
    "tui.ts",
    "rpc.ts",
    "package.json",
    "package-lock.json",
    "c0-pin.json",
    "tsconfig.json",
    "tsconfig.typecheck.json",
    "tsconfig.v2.json",
    // CP-ctx-085: the schema's defaults are asserted beside the config's.
    "icm.schema.json",
])
    if (existsSync(join(source, path))) copy(path)
// M3d: the FX2 importer root's owner marker names its checkout. Every source file under it is
// re-verified against the host pin's git blobs on each use, so re-binding the marker to this copy
// lends no trust; it only spares an offline copy a networked reinstall.
// M3e: one root per host pin (.c0/m3d-importer for a801, .c0/m3d-importer-<pin10> for others).
for (const name of existsSync(join(root, ".c0")) ? readdirSync(join(root, ".c0")) : []) {
    if (name !== "m3d-importer" && !/^m3d-importer-[0-9a-f]{10}$/.test(name)) continue
    const importerOwner = join(root, ".c0", name, "owner.json")
    if (existsSync(importerOwner))
        writeFileSync(importerOwner, JSON.stringify({ ...JSON.parse(readFileSync(importerOwner, "utf8")), worktree: root }) + "\n")
}
writeFileSync(join(root, "source-manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
function command(executable, args, receipt) {
    const result = spawnSync(executable, args, {
        cwd: root,
        env: { ...process.env, TSX_DISABLE_CACHE: "1", ...(campaign === "M2a" ? {
            ICM_V1_ORACLE_GIT_ROOT: source,
        } : {}) },
        encoding: "utf8",
        timeout: 120000,
        maxBuffer: 32 * 1024 * 1024,
    })
    const text = (result.stdout ?? "") + (result.stderr ?? "")
    writeFileSync(join(receipts, receipt), text)
    if (result.error) throw result.error
    return { status: result.status, text }
}
marker.phase = "installing"
mark()
const npm = process.platform === "win32" ? "cmd.exe" : "npm"
const installArgs = ["ci", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"]
const install = command(
    npm,
    process.platform === "win32" ? ["/d", "/s", "/c", "npm", ...installArgs] : installArgs,
    "install.txt",
)
assert.equal(install.status, 0, "isolated npm ci must succeed")
marker.phase = "baselines"
mark()
const results = []
const baselines = new Map()
function test(item, name) {
    const result = command(
        process.execPath,
        [
            "--import",
            "tsx",
            "--import",
            "./tests/xdg-isolate.mjs",
            "--test",
            "--test-reporter=tap",
            `--test-name-pattern=${item.pattern}`,
            ...item.tests,
        ],
        name,
    )
    // Subtests nested in a describe suite are indented; their names count too.
        const names = [...result.text.matchAll(/^ *# Subtest: (.+)$/gm)].map((match) => match[1])
    return {
        ...result,
        passes: Number(result.text.match(/^# pass (\d+)$/m)?.[1] ?? 0),
        named: campaign === "M2a" ? matchedPassingTest(result.text, item.pattern)
            : names.some((name) => new RegExp(item.pattern).test(name)),
    }
}
for (const item of cases) {
    const baselineKey = JSON.stringify([item.tests, item.pattern])
    if (!baselines.has(baselineKey))
        baselines.set(baselineKey, { ...test(item, `${item.id}-baseline.tap`), receipt: `${item.id}-baseline.tap` })
}
// Same populations and cache as before, but establish all of them before the first mutant.
// A late stale selector must not spend a partial campaign before its refusal is discovered.
writeFileSync(join(root, "baselines.json"), JSON.stringify([...baselines].map(([key, value]) => ({
    selection: JSON.parse(key), receipt: value.receipt, status: value.status,
    passes: value.passes, named: value.named,
})), null, 2) + "\n")
for (const item of cases) {
    const baseline = baselines.get(JSON.stringify([item.tests, item.pattern]))
    assert.equal(baseline.status, 0, `${item.id}: baseline must pass`)
    assert.ok(baseline.passes > 0, `${item.id}: pattern must execute a passing assertion case`)
    assert.ok(
        baseline.named,
        `${item.id}: a passing file with zero matching tests is not a baseline`,
    )
}
marker.phase = "testing"
mark()
for (const item of cases) {
    const target = join(root, item.file),
        original = readFileSync(target)
    const text = original.toString("utf8"),
        { index, length } = sitesOf(text, item)
    const baseline = baselines.get(JSON.stringify([item.tests, item.pattern]))
    let mutant
    try {
        writeFileSync(target, text.slice(0, index) + item.to + text.slice(index + length))
        mutant = test(item, `${item.id}-mutant.tap`)
    } finally {
        writeFileSync(target, original)
        assert.equal(sha(readFileSync(target)), sha(original), `${item.id}: exact-byte restoration`)
    }
    const actual = controlOutcome(mutant.status, mutant.text)
    results.push({
        id: item.id,
        expected: item.expect,
        actual,
        baselinePasses: baseline.passes,
        baselineReceipt: baseline.receipt,
        status: mutant.status,
    })
    writeFileSync(join(root, "results.json"), JSON.stringify(results, null, 2) + "\n")
    console.log(`${item.id}: ${actual} (expected ${item.expect})`)
}
marker.phase = "complete"
mark()
console.log(
    JSON.stringify(
        {
            root,
            cases: results.length,
            matched: results.filter((item) => item.expected === item.actual).length,
        },
        null,
        2,
    ),
)
assert.ok(
    results.every((item) => item.expected === item.actual),
    "every guard must be assertion-killed; equivalent control must survive",
)
if (!keepCopy) {
    // Every control matched: the copy has served; keep only the campaign's evidence.
    const evidence = new Set(["owner.json", "results.json", "baselines.json", "source-manifest.json", "receipts"])
    for (const name of readdirSync(root)) if (!evidence.has(name)) rmSync(join(root, name), { recursive: true, force: true })
    marker.phase = "complete; copy removed, evidence kept"
    mark()
    console.log(JSON.stringify({ root, kept: [...evidence] }))
}
