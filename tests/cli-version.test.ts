/**
 * `icm-cmd version` (lib/commands/version.ts): the CLI answers it itself, from the packet's
 * MANIFEST.json when it runs from a built packet and from package.json, c0-pin.json and Git when it
 * runs from a source checkout.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
    ICM_PACKAGE_NAME,
    formatVersion,
    gitHead,
    readVersionInfo,
} from "../lib/commands/version"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const PIN = "fedcba9876543210fedcba9876543210fedcba98"

function packet(manifest: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-version-packet-"))
    writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify(manifest))
    return join(dir, "cli.js")
}

function source(pkg: Record<string, unknown>, pin?: string): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-version-source-"))
    mkdirSync(join(dir, "lib"))
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg))
    if (pin) writeFileSync(join(dir, "c0-pin.json"), JSON.stringify({ commit: pin }))
    return join(dir, "lib", "cli.ts")
}

test("version: a packet reports its MANIFEST.json version, source commit and host pin", () => {
    const info = readVersionInfo(
        packet({ schema: "icm-v2-packet-v2", version: "3.0.0", sourceCommit: COMMIT, hostPin: PIN }),
        () => assert.fail("a packet never asks Git"),
    )
    assert.deepEqual(info, { origin: "packet", version: "3.0.0", sourceCommit: COMMIT, hostPin: PIN })
    assert.equal(
        formatVersion(info),
        [
            "Intelligent Context Management 3.0.0",
            `Packet built from commit ${COMMIT}`,
            `Host pin ${PIN}: the acf-opencode commit whose context API this build was made against (a record of the build, not of the running OpenCode)`,
        ].join("\n"),
    )
})

test("version: a packet built from a dirty checkout says so; a clean one does not", () => {
    const dirty = readVersionInfo(
        packet({ schema: "icm-v2-packet-v2", version: "3.0.0", sourceCommit: COMMIT, sourceDirty: true, hostPin: PIN }),
    )
    assert.equal(dirty?.sourceDirty, true)
    assert.equal(formatVersion(dirty).split("\n")[1], `Packet built from commit ${COMMIT}, with uncommitted changes`)
    const clean = readVersionInfo(
        packet({ schema: "icm-v2-packet-v2", version: "3.0.0", sourceCommit: COMMIT, sourceDirty: false, hostPin: PIN }),
    )
    assert.equal(clean?.sourceDirty, undefined)
    assert.equal(formatVersion(clean).split("\n")[1], `Packet built from commit ${COMMIT}`)
})

test("version: a packet built before the version field says so rather than guessing", () => {
    const info = readVersionInfo(packet({ schema: "icm-v2-packet-v2", sourceCommit: COMMIT, hostPin: PIN }))
    assert.equal(info?.version, undefined)
    assert.match(formatVersion(info), /^Intelligent Context Management \(version not recorded\)\n/)
})

test("version: a source checkout reports package.json's version, Git's HEAD and c0-pin.json", () => {
    const cli = source({ name: ICM_PACKAGE_NAME, version: "3.0.0" }, PIN)
    const info = readVersionInfo(cli, () => COMMIT)
    assert.deepEqual(info, { origin: "source", version: "3.0.0", sourceCommit: COMMIT, hostPin: PIN })
    assert.match(formatVersion(info), new RegExp(`\\nSource checkout at commit ${COMMIT}\\n`))
})

test("version: without Git the source checkout is reported as an unknown commit", () => {
    const info = readVersionInfo(source({ name: ICM_PACKAGE_NAME, version: "3.0.0" }, PIN), () => undefined)
    assert.equal(formatVersion(info).split("\n")[1], "source (unknown commit)")
})

test("version CONTROL: another schema's MANIFEST.json or another package is not taken for ICM", () => {
    // A foreign manifest beside the CLI is skipped; with no ICM package.json above it, nothing is found.
    assert.equal(readVersionInfo(packet({ schema: "something-else", version: "9.9.9" }), () => COMMIT), undefined)
    assert.equal(readVersionInfo(source({ name: "another-package", version: "9.9.9" }), () => COMMIT), undefined)
    assert.match(formatVersion(undefined), /version unknown/)
})

test("version: this checkout reports its own package.json version, c0-pin.json and HEAD", () => {
    const info = readVersionInfo(join(ROOT, "lib", "cli.ts"))
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    const pin = JSON.parse(readFileSync(join(ROOT, "c0-pin.json"), "utf8"))
    assert.equal(info?.origin, "source")
    assert.equal(info?.version, pkg.version)
    assert.equal(info?.hostPin, pin.commit)
    assert.equal(info?.sourceCommit, gitHead(ROOT))
})

test("version: `icm-cmd version` answers without a session, and other commands still need one", () => {
    const run = (...args: string[]) =>
        spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "lib", "cli.ts"), ...args], {
            cwd: ROOT,
            encoding: "utf8",
            env: { ...process.env, ICM_IPC_URL: "", ICM_IPC_TOKEN: "" },
        })
    const version = run("version")
    assert.equal(version.status, 0, version.stderr)
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    assert.equal(version.stdout.split(/\r?\n/)[0], `Intelligent Context Management ${pkg.version}`)
    const status = run("context-status")
    assert.equal(status.status, 1)
    assert.match(status.stderr, /ICM CLI unavailable in this session/)
})

test("version: the packet build records the package version in MANIFEST.json", () => {
    const build = readFileSync(join(ROOT, "scripts", "v2", "build.ts"), "utf8")
    assert.match(build, /version: JSON\.parse\(await readFile\(join\(root, "package\.json"\), "utf8"\)\)\.version,/)
})
