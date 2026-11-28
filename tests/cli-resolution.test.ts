import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
    copyFileSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import { renderSystemPrompt } from "../lib/prompts/index.js"

const root = fileURLToPath(new URL("../", import.meta.url))
const source = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8")
const bytes = (relativePath: string) => readFileSync(path.join(root, relativePath))
const semanticLines = (relativePath: string) => source(relativePath).split(/\r?\n/)

const gitIndexMode = (relativePath: string): string => {
    const result = spawnSync("git", ["ls-files", "--stage", "--", relativePath], {
        cwd: root,
        encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    const match = /^(\d{6})\s+[0-9a-f]+\s+\d+\t/.exec(result.stdout.trim())
    assert.ok(match, `missing Git index entry for ${relativePath}`)
    return match[1]
}

const LAUNCHER_ERROR = "icm-cmd: run this inside an OpenCode session with the ICM plugin loaded"
const POSIX_WRAPPER_LINES = [
    "#!/usr/bin/env sh",
    'if [ -z "$ICM_RUNTIME" ] || [ -z "$ICM_CLI" ]; then',
    `    echo "${LAUNCHER_ERROR}" >&2`,
    "    exit 127",
    "fi",
    'BUN_BE_BUN=1 exec "$ICM_RUNTIME" --no-env-file --no-install --config="${ICM_CLI%/*}/bunfig.toml" "$ICM_CLI" "$@"',
    "",
]
const CANONICAL_POSIX_BYTES = Buffer.from(POSIX_WRAPPER_LINES.join("\n"))
const WINDOWS_WRAPPER_LINES = [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    "if not defined ICM_RUNTIME (",
    `    echo ${LAUNCHER_ERROR} >&2`,
    "    exit /b 127",
    ")",
    "if not defined ICM_CLI (",
    `    echo ${LAUNCHER_ERROR} >&2`,
    "    exit /b 127",
    ")",
    'set "BUN_BE_BUN=1"',
    'for %%I in ("%ICM_CLI%") do set "ICM_PACKET_DIR=%%~dpI"',
    '"%ICM_RUNTIME%" --no-env-file --no-install "--config=%ICM_PACKET_DIR%bunfig.toml" "%ICM_CLI%" %*',
    "exit /b %errorlevel%",
    "",
]
const LAUNCHER_ARGS = ["alpha beta", "omega", "", "dollar$value", "amp&value"]

/** The shims pass Bun's own flags (--no-env-file, --no-install, --config), so the fake runtime is a
 *  real Bun: ICM_HOST_BUN, else one on PATH. Without one these launcher tests skip. */
function findBun(): string | undefined {
    if (process.env.ICM_HOST_BUN) return process.env.ICM_HOST_BUN
    const found = spawnSync(process.platform === "win32" ? "where" : "which", ["bun"], {
        encoding: "utf8",
        windowsHide: true,
    })
    const first = found.status === 0 ? found.stdout.split(/\r?\n/)[0]?.trim() : ""
    return first ? first : undefined
}
const LAUNCHER_BUN = findBun()
const NO_BUN = LAUNCHER_BUN ? false : "no Bun: set ICM_HOST_BUN"

function launcherFixture() {
    const scratch = mkdtempSync(path.join(tmpdir(), "icm cmd test "))
    const probe = path.join(scratch, "probe fixture.mjs")
    const runtime = path.join(
        scratch,
        process.platform === "win32" ? "bun runtime.exe" : "bun runtime",
    )
    if (process.platform === "win32") copyFileSync(LAUNCHER_BUN!, runtime)
    else symlinkSync(LAUNCHER_BUN!, runtime)
    // The packet ships an empty bunfig.toml beside cli.js; the shims name it with --config.
    writeFileSync(path.join(scratch, "bunfig.toml"), "")
    writeFileSync(
        probe,
        "console.log(JSON.stringify({ args: process.argv.slice(2), bunMode: process.env.BUN_BE_BUN, marker: process.env.ICM_TEST_DOTENV_MARKER ?? null }))\n" +
            "process.exit(Number(process.env.ICM_TEST_LAUNCHER_EXIT))\n",
    )
    return { scratch, env: { ...process.env, ICM_RUNTIME: runtime, ICM_CLI: probe } }
}

/** Inspect the environment before/after in the same calling shell, not in Node's parent. */
function runLauncher(scratch: string, wrapper: string, env: NodeJS.ProcessEnv, cwd?: string) {
    if (process.platform === "win32") {
        const caller = path.join(scratch, "calling cmd fixture.cmd")
        writeFileSync(
            caller,
            [
                "@echo off",
                "echo ICM_TEST_BEFORE=[%BUN_BE_BUN%]",
                `call "${wrapper}" ${LAUNCHER_ARGS.map((arg) => `"${arg}"`).join(" ")}`,
                'set "ICM_TEST_CHILD_STATUS=%errorlevel%"',
                "echo ICM_TEST_AFTER=[%BUN_BE_BUN%]",
                "exit /b %ICM_TEST_CHILD_STATUS%",
                "",
            ].join("\r\n"),
        )
        return spawnSync("cmd.exe", ["/d", "/q", "/c", `call "${caller}"`], {
            env,
            encoding: "utf8",
            windowsVerbatimArguments: true,
            ...(cwd ? { cwd } : {}),
        })
    }
    return spawnSync(
        "sh",
        [
            "-c",
            [
                'printf "ICM_TEST_BEFORE=[%s]\\n" "${BUN_BE_BUN-}"',
                'wrapper=$1; shift; sh "$wrapper" "$@"',
                "child_status=$?",
                'printf "ICM_TEST_AFTER=[%s]\\n" "${BUN_BE_BUN-}"',
                'exit "$child_status"',
            ].join("\n"),
            "icm-caller",
            wrapper,
            ...LAUNCHER_ARGS,
        ],
        { env, encoding: "utf8", ...(cwd ? { cwd } : {}) },
    )
}

const currentActionSurfaces = [
    "lib/cli.ts",
    "lib/commands/promote.ts",
    "lib/commands/queue-clear.ts",
    "lib/commands/reset.ts",
    "lib/hooks.ts",
    "lib/messages/inject.ts",
    "lib/state/persistence.ts",
    "lib/state/state.ts",
    "lib/state/phase-transitions.ts",
    "lib/state/types.ts",
    "lib/tools/queue-result.ts",
    "lib/prompts/system.md",
    "lib/prompts/mode-optimize.md",
    "lib/prompts/mode-cyclic.md",
    "lib/prompts/compress.md",
    "lib/prompts/extract-distill.md",
    "lib/prompts/_codegen/system.generated.ts",
    "lib/prompts/_codegen/mode-optimize.generated.ts",
    "lib/prompts/_codegen/mode-cyclic.generated.ts",
    "lib/prompts/_codegen/compress.generated.ts",
    "lib/prompts/_codegen/extract-distill.generated.ts",
] as const

const standingPromptFiles = [
    "lib/prompts/system.md",
    "lib/prompts/mode-optimize.md",
    "lib/prompts/mode-cyclic.md",
    "lib/prompts/_codegen/system.generated.ts",
    "lib/prompts/_codegen/mode-optimize.generated.ts",
    "lib/prompts/_codegen/mode-cyclic.generated.ts",
] as const

const allToolFlags = {
    distill: true,
    compress: true,
    prune: true,
    executeManagement: true,
    contextAwareness: true,
}

describe("CP-043 icm-cmd command address", () => {
    it("T-C1: declares the canonical command and its installer floor", () => {
        const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
        const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"))
        assert.deepEqual(manifest.bin, { "icm-cmd": "bin/icm-cmd" })
        assert.equal(manifest.engines.opencode, ">=2.2.5")
        assert.deepEqual(lock.packages[""].bin, manifest.bin)
        assert.deepEqual(lock.packages[""].engines, manifest.engines)
        assert.equal(
            bytes(manifest.bin["icm-cmd"]).toString("utf8").startsWith("#!/usr/bin/env sh\n"),
            true,
        )
        assert.equal(bytes(manifest.bin["icm-cmd"]).includes(0x0d), false)
        assert.equal(gitIndexMode(manifest.bin["icm-cmd"]), "100755")
    })

    it("enforces LF for the canonical POSIX wrapper and preserves wrapper semantics", () => {
        for (const wrapper of ["bin/icm-cmd", "bin/icm"]) {
            const attributes = spawnSync(
                "git",
                ["check-attr", "-z", "text", "eol", "--", wrapper],
                { cwd: root, encoding: "utf8" },
            )
            assert.equal(attributes.status, 0, attributes.stderr)
            assert.deepEqual(attributes.stdout.split("\0"), [
                wrapper,
                "text",
                "set",
                wrapper,
                "eol",
                "lf",
                "",
            ])
            assert.deepEqual(bytes(wrapper), CANONICAL_POSIX_BYTES)
        }
        assert.deepEqual(semanticLines("bin/icm-cmd.cmd"), WINDOWS_WRAPPER_LINES)
        assert.deepEqual(semanticLines("bin/icm"), POSIX_WRAPPER_LINES)
        assert.deepEqual(semanticLines("bin/icm.cmd"), WINDOWS_WRAPPER_LINES)
        for (const wrapper of ["bin/icm-cmd.cmd", "bin/icm.cmd"]) {
            assert.equal(bytes(wrapper).toString("utf8"), WINDOWS_WRAPPER_LINES.join("\r\n"))
        }
    })

    it("protects canonical and legacy wrapper modes in the source Git index", () => {
        assert.equal(gitIndexMode("bin/icm-cmd"), "100755")
        assert.equal(gitIndexMode("bin/icm-cmd.cmd"), "100644")
        assert.equal(gitIndexMode("bin/icm"), "100644")
        assert.equal(gitIndexMode("bin/icm.cmd"), "100644")
    })

    it(
        "marks the canonical POSIX wrapper executable on POSIX",
        { skip: process.platform === "win32" },
        () => {
            assert.notEqual(statSync(path.join(root, "bin/icm-cmd")).mode & 0o111, 0)
        },
    )

    for (const windows of [false, true]) {
        it(
            `T-B${windows ? "2" : "1"}: forwards argv and exit 0/3; Bun mode stays in the child`,
            { skip: windows !== (process.platform === "win32") || NO_BUN },
            () => {
                const { scratch, env } = launcherFixture()
                try {
                    for (const name of ["icm-cmd", "icm"]) {
                        const wrapper = path.join(root, "bin", `${name}${windows ? ".cmd" : ""}`)
                        for (const initial of [undefined, "caller-sentinel"]) {
                            for (const status of [0, 3]) {
                                const childEnv: NodeJS.ProcessEnv = {
                                    ...env,
                                    ICM_TEST_LAUNCHER_EXIT: String(status),
                                }
                                if (initial === undefined) delete childEnv.BUN_BE_BUN
                                else childEnv.BUN_BE_BUN = initial
                                const result = runLauncher(scratch, wrapper, childEnv)
                                assert.equal(result.status, status, result.stderr)
                                const report = JSON.parse(
                                    result.stdout
                                        .split(/\r?\n/)
                                        .find((line) => line.startsWith("{")) ?? "null",
                                )
                                assert.deepEqual(report, { args: LAUNCHER_ARGS, bunMode: "1", marker: null })
                                assert.ok(
                                    result.stdout.includes(`ICM_TEST_BEFORE=[${initial ?? ""}]`),
                                    result.stdout,
                                )
                                assert.ok(
                                    result.stdout.includes(`ICM_TEST_AFTER=[${initial ?? ""}]`),
                                    result.stdout,
                                )
                            }
                        }
                    }
                } finally {
                    rmSync(scratch, { recursive: true, force: true })
                }
            },
        )
        it(
            `T-B${windows ? "2" : "1"}: each missing launcher variable reports stderr and exit 127`,
            { skip: windows !== (process.platform === "win32") || NO_BUN },
            () => {
                const { scratch, env } = launcherFixture()
                try {
                    for (const name of ["icm-cmd", "icm"]) {
                        const wrapper = path.join(root, "bin", `${name}${windows ? ".cmd" : ""}`)
                        for (const missing of ["ICM_RUNTIME", "ICM_CLI"]) {
                            const childEnv: NodeJS.ProcessEnv = {
                                ...env,
                                BUN_BE_BUN: "caller-sentinel",
                            }
                            delete childEnv[missing]
                            const result = runLauncher(scratch, wrapper, childEnv)
                            assert.equal(result.status, 127, result.stderr)
                            assert.equal(result.stderr.trim(), LAUNCHER_ERROR)
                            assert.ok(!result.stdout.includes('{"args":'), "the CLI did not run")
                            assert.ok(
                                result.stdout.includes("ICM_TEST_AFTER=[caller-sentinel]"),
                                result.stdout,
                            )
                        }
                    }
                } finally {
                    rmSync(scratch, { recursive: true, force: true })
                }
            },
        )
        it(
            `T-B${windows ? "2" : "1"}: the folder icm-cmd runs in supplies no .env and no bunfig.toml preload`,
            { skip: windows !== (process.platform === "win32") || NO_BUN },
            () => {
                const { scratch, env } = launcherFixture()
                // A project folder with marker files this test creates; no real .env is read.
                const project = mkdtempSync(path.join(tmpdir(), "icm cmd project "))
                try {
                    writeFileSync(path.join(project, ".env"), "ICM_TEST_DOTENV_MARKER=from-dotenv\n")
                    writeFileSync(path.join(project, "preload marker.mjs"), 'console.log("ICM-TEST-PRELOAD-RAN")\n')
                    writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./preload marker.mjs"]\n')
                    const childEnv: NodeJS.ProcessEnv = { ...env, ICM_TEST_LAUNCHER_EXIT: "0" }
                    delete childEnv.ICM_TEST_DOTENV_MARKER
                    // CONTROL: Bun run plainly in that folder loads both markers.
                    const control = spawnSync(LAUNCHER_BUN!, [env.ICM_CLI!], {
                        cwd: project,
                        env: childEnv,
                        encoding: "utf8",
                        windowsHide: true,
                    })
                    assert.equal(control.status, 0, control.stderr)
                    assert.ok(control.stdout.includes("ICM-TEST-PRELOAD-RAN"), "control: the preload runs")
                    assert.ok(control.stdout.includes('"marker":"from-dotenv"'), "control: the .env loads")
                    for (const name of ["icm-cmd", "icm"]) {
                        const wrapper = path.join(root, "bin", `${name}${windows ? ".cmd" : ""}`)
                        const result = runLauncher(scratch, wrapper, childEnv, project)
                        assert.equal(result.status, 0, result.stderr)
                        assert.ok(!result.stdout.includes("ICM-TEST-PRELOAD-RAN"), result.stdout)
                        const report = JSON.parse(
                            result.stdout.split(/\r?\n/).find((line) => line.startsWith("{")) ?? "null",
                        )
                        assert.deepEqual(report, { args: LAUNCHER_ARGS, bunMode: "1", marker: null })
                    }
                } finally {
                    rmSync(project, { recursive: true, force: true })
                    rmSync(scratch, { recursive: true, force: true })
                }
            },
        )
    }

    // 3.1.0 review findings 4 and 5: the Windows shims keep a packet path holding `!` when the calling
    // cmd has delayed expansion on, and the POSIX shims start no helper found on PATH before Bun
    // (the credential is in that environment).
    it(
        "T-B2: a packet path holding ! survives a caller with delayed expansion on",
        { skip: process.platform !== "win32" || NO_BUN },
        () => {
            const base = launcherFixture()
            const scratch = mkdtempSync(path.join(tmpdir(), "icm cmd bang! "))
            try {
                const runtime = path.join(scratch, "bun runtime.exe")
                const probe = path.join(scratch, "probe fixture.mjs")
                copyFileSync(base.env.ICM_RUNTIME!, runtime)
                copyFileSync(base.env.ICM_CLI!, probe)
                writeFileSync(path.join(scratch, "bunfig.toml"), "")
                const childEnv: NodeJS.ProcessEnv = { ...base.env, ICM_RUNTIME: runtime, ICM_CLI: probe, ICM_TEST_LAUNCHER_EXIT: "0" }
                for (const name of ["icm-cmd", "icm"]) {
                    const wrapper = path.join(root, "bin", `${name}.cmd`)
                    const caller = path.join(scratch, "delayed caller.cmd")
                    writeFileSync(caller, ["@echo off", `call "${wrapper}" one`, "exit /b %errorlevel%", ""].join("\r\n"))
                    for (const delayed of ["/v:off", "/v:on"]) {
                        const result = spawnSync("cmd.exe", ["/d", "/q", delayed, "/c", `call "${caller}"`], {
                            env: childEnv,
                            encoding: "utf8",
                            windowsVerbatimArguments: true,
                            windowsHide: true,
                        })
                        assert.equal(result.status, 0, `${name} ${delayed}: ${result.stderr}`)
                        assert.ok(result.stdout.includes('{"args":["one"]'), `${name} ${delayed}: ${result.stdout}`)
                    }
                }
            } finally {
                rmSync(scratch, { recursive: true, force: true })
                rmSync(base.scratch, { recursive: true, force: true })
            }
        },
    )
    it(
        "T-B1: the shim looks up no helper on PATH before Bun starts",
        { skip: process.platform === "win32" || NO_BUN },
        () => {
            const { scratch, env } = launcherFixture()
            const shadow = mkdtempSync(path.join(tmpdir(), "icm cmd shadow "))
            try {
                const marker = path.join(shadow, "ran")
                for (const helper of ["dirname", "basename", "sed", "readlink"]) {
                    writeFileSync(path.join(shadow, helper), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 })
                }
                const childEnv: NodeJS.ProcessEnv = { ...env, ICM_TEST_LAUNCHER_EXIT: "0", PATH: `${shadow}:${process.env.PATH ?? ""}` }
                for (const name of ["icm-cmd", "icm"]) {
                    const result = runLauncher(scratch, path.join(root, "bin", name), childEnv)
                    assert.equal(result.status, 0, result.stderr)
                    assert.ok(result.stdout.includes('{"args":'), result.stdout)
                    assert.equal(existsSync(marker), false, `${name} ran a PATH helper`)
                }
            } finally {
                rmSync(shadow, { recursive: true, force: true })
                rmSync(scratch, { recursive: true, force: true })
            }
        },
    )

    it("uses the canonical basename in CLI usage while retaining all five controls", () => {
        const cli = source("lib/cli.ts")
        assert.match(cli, /Usage: icm-cmd <command> \[args\]/)
        assert.doesNotMatch(cli, /Usage: icm <command>/)
        for (const command of [
            "init-management",
            "promote",
            "queue-clear",
            "context-status",
            "reset",
        ]) {
            assert.match(cli, new RegExp(`\\b${command}\\b`))
        }
    })

    it("has no old copyable command syntax in the scoped live surfaces", () => {
        const oldCommand = /\bicm (?:init-management|promote|queue-clear|context-status|reset)\b/
        const oldUsage = /Usage: icm <command>/

        for (const relativePath of currentActionSurfaces) {
            const text = source(relativePath)
            assert.doesNotMatch(text, oldCommand, relativePath)
            assert.doesNotMatch(text, oldUsage, relativePath)
        }
    })

    it("keeps legacy and canonical reset commands out of standing prompts", () => {
        const standingPrompts = [
            ...standingPromptFiles.map(
                (relativePath) => [relativePath, source(relativePath)] as const,
            ),
            ["rendered mode-optimize", renderSystemPrompt({ ...allToolFlags, modeOptimize: true })],
            ["rendered mode-cyclic", renderSystemPrompt({ ...allToolFlags, modeOptimize: false })],
        ] as const

        for (const [label, text] of standingPrompts) {
            assert.doesNotMatch(text, /\bicm reset\b/, label)
            assert.doesNotMatch(text, /\bicm-cmd reset\b/, label)
        }
    })
})
