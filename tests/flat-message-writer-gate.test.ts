import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LIB = join(ROOT, "lib")

function tsFilesUnder(directory: string): string[] {
    const files: string[] = []
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) files.push(...tsFilesUnder(path))
        else if (entry.isFile() && path.endsWith(".ts")) files.push(path)
    }
    return files
}

function matchingLines(source: string, pattern: RegExp): number[] {
    return source
        .split(/\r?\n/)
        .flatMap((line, index) => (pattern.test(line) ? [index + 1] : []))
}

describe("CP-ctx-051 §4.6 — the live flat omission field has no operational writer", () => {
    it("rejects semantic mutation and projection/estimate cloning outside migration/reset construction", () => {
        const violations: string[] = []
        const assignmentAllowlist = new Set([
            "state/migration.ts",
            "state/utils.ts",
        ])

        for (const file of tsFilesUnder(LIB)) {
            const source = readFileSync(file, "utf8")
            const path = relative(LIB, file).replaceAll("\\", "/")

            for (const line of matchingLines(
                source,
                /\.manage\.messageIds\.(?:add|delete|clear)\s*\(/,
            )) {
                violations.push(`${path}:${line}: semantic mutator`)
            }
            for (const line of matchingLines(
                source,
                /messageIds\s*:\s*new Set(?:<[^>]+>)?\s*\(\s*state\.manage\.messageIds\s*\)/,
            )) {
                violations.push(`${path}:${line}: operational clone`)
            }
            if (!assignmentAllowlist.has(path)) {
                for (const line of matchingLines(
                    source,
                    /\.manage\.messageIds\s*=\s*/,
                )) {
                    violations.push(`${path}:${line}: direct assignment`)
                }
            }
        }

        assert.deepEqual(
            violations,
            [],
            `flat omission authority was reintroduced:\n${violations.join("\n")}`,
        )
    })
})
