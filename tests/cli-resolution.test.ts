import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"

const root = fileURLToPath(new URL("../", import.meta.url))
const source = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8")
const bytes = (relativePath: string) => readFileSync(path.join(root, relativePath))

const CANONICAL_POSIX_BYTES = Buffer.from(
    '#!/usr/bin/env sh\nexec "$ICM_RUNTIME" "$ICM_CLI" "$@"\n',
)
const CANONICAL_WINDOWS_BYTES = Buffer.from('@"%ICM_RUNTIME%" "%ICM_CLI%" %*\n')
const LEGACY_POSIX_BYTES = Buffer.from('#!/usr/bin/env sh\nexec "$ICM_RUNTIME" "$ICM_CLI" "$@"\n')
const LEGACY_WINDOWS_BYTES = Buffer.from('@"%ICM_RUNTIME%" "%ICM_CLI%" %*\n')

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
    "lib/prompts/compress.md",
    "lib/prompts/extract-distill.md",
    "lib/prompts/_codegen/system.generated.ts",
    "lib/prompts/_codegen/mode-optimize.generated.ts",
    "lib/prompts/_codegen/compress.generated.ts",
    "lib/prompts/_codegen/extract-distill.generated.ts",
] as const

describe("CP-043 icm-cmd command address", () => {
    it("ships exact canonical wrappers and preserves legacy wrapper bytes", () => {
        assert.deepEqual(bytes("bin/icm-cmd"), CANONICAL_POSIX_BYTES)
        assert.deepEqual(bytes("bin/icm-cmd.cmd"), CANONICAL_WINDOWS_BYTES)
        assert.deepEqual(bytes("bin/icm"), LEGACY_POSIX_BYTES)
        assert.deepEqual(bytes("bin/icm.cmd"), LEGACY_WINDOWS_BYTES)
    })

    it(
        "marks the canonical POSIX wrapper executable on POSIX",
        { skip: process.platform === "win32" },
        () => {
            assert.notEqual(statSync(path.join(root, "bin/icm-cmd")).mode & 0o111, 0)
        },
    )

    it("forwards arguments through the platform wrapper", () => {
        const scratch = mkdtempSync(path.join(tmpdir(), "icm-cmd-test-"))
        const probe = path.join(scratch, "probe.mjs")
        writeFileSync(probe, "console.log(JSON.stringify(process.argv.slice(2)))\n", "utf8")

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
                          input: `call "${wrapper}" alpha beta omega\r\nexit /b %errorlevel%\r\n`,
                      })
                    : spawnSync(wrapper, ["alpha", "beta", "omega"], {
                          cwd: root,
                          env,
                          encoding: "utf8",
                      })

            assert.equal(result.status, 0, result.stderr)
            assert.match(result.stdout, /\["alpha","beta","omega"\]/)
        } finally {
            rmSync(scratch, { recursive: true, force: true })
        }
    })

    it("uses the canonical basename in CLI usage while retaining all four controls", () => {
        const cli = source("lib/cli.ts")
        assert.match(cli, /Usage: icm-cmd <command> \[args\]/)
        assert.doesNotMatch(cli, /Usage: icm <command>/)
        for (const command of ["init-management", "promote", "queue-clear", "reset"]) {
            assert.match(cli, new RegExp(`\\b${command}\\b`))
        }
    })

    it("has no old copyable command syntax in the scoped live surfaces", () => {
        const oldCommand = /\bicm (?:init-management|promote|queue-clear|reset)\b/
        const oldUsage = /Usage: icm <command>/

        for (const relativePath of currentActionSurfaces) {
            const text = source(relativePath)
            assert.doesNotMatch(text, oldCommand, relativePath)
            assert.doesNotMatch(text, oldUsage, relativePath)
        }
    })

    it("keeps reset out of all standing prompt sources", () => {
        assert.doesNotMatch(source("lib/prompts/system.md"), /icm-cmd reset/)
        assert.doesNotMatch(source("lib/prompts/mode-optimize.md"), /icm-cmd reset/)
        assert.doesNotMatch(source("lib/prompts/mode-cyclic.md"), /icm-cmd reset/)
    })
})
