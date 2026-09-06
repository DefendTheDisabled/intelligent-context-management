import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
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

const CANONICAL_POSIX_BYTES = Buffer.from(
    '#!/usr/bin/env sh\nexec "$ICM_RUNTIME" "$ICM_CLI" "$@"\n',
)
const POSIX_WRAPPER_LINES = ["#!/usr/bin/env sh", 'exec "$ICM_RUNTIME" "$ICM_CLI" "$@"', ""]
const WINDOWS_WRAPPER_LINES = ['@"%ICM_RUNTIME%" "%ICM_CLI%" %*', ""]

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
    it("enforces LF for the canonical POSIX wrapper and preserves wrapper semantics", () => {
        const attributes = spawnSync(
            "git",
            ["check-attr", "-z", "text", "eol", "--", "bin/icm-cmd"],
            { cwd: root, encoding: "utf8" },
        )
        assert.equal(attributes.status, 0, attributes.stderr)
        assert.deepEqual(attributes.stdout.split("\0"), [
            "bin/icm-cmd",
            "text",
            "set",
            "bin/icm-cmd",
            "eol",
            "lf",
            "",
        ])
        assert.deepEqual(bytes("bin/icm-cmd"), CANONICAL_POSIX_BYTES)
        assert.deepEqual(semanticLines("bin/icm-cmd.cmd"), WINDOWS_WRAPPER_LINES)
        assert.deepEqual(semanticLines("bin/icm"), POSIX_WRAPPER_LINES)
        assert.deepEqual(semanticLines("bin/icm.cmd"), WINDOWS_WRAPPER_LINES)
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

    it("forwards spaced paths and arguments and propagates child exit status", () => {
        const scratch = mkdtempSync(path.join(tmpdir(), "icm cmd test "))
        const probe = path.join(scratch, "probe fixture.mjs")
        writeFileSync(
            probe,
            "console.log(JSON.stringify(process.argv.slice(2)))\nprocess.exit(37)\n",
            "utf8",
        )

        try {
            const env = {
                ...process.env,
                ICM_RUNTIME: process.execPath,
                ICM_CLI: probe,
            }
            const wrapper = path.join(
                root,
                process.platform === "win32" ? "bin/icm-cmd.cmd" : "bin/icm-cmd",
            )
            const result =
                process.platform === "win32"
                    ? spawnSync("cmd.exe", ["/d", "/q"], {
                          cwd: root,
                          env,
                          encoding: "utf8",
                          input: `call "${wrapper}" "alpha beta" omega\r\nexit /b %errorlevel%\r\n`,
                      })
                    : spawnSync(wrapper, ["alpha beta", "omega"], {
                          cwd: root,
                          env,
                          encoding: "utf8",
                      })

            assert.equal(result.status, 37, result.stderr)
            assert.match(result.stdout, /\["alpha beta","omega"\]/)
        } finally {
            rmSync(scratch, { recursive: true, force: true })
        }
    })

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
