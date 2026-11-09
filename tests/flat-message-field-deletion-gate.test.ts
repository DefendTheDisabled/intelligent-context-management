import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const root = process.cwd()

function tsFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((name) => {
        const path = join(directory, name)
        return statSync(path).isDirectory() ? tsFiles(path) : name.endsWith(".ts") ? [path] : []
    })
}

const legacyFixtureFiles = new Set([
    "tests/async-region-context-command.test.ts",
    // CP-ctx-056 R-3: the loss witness REQUIRES the legacy floor beside a malformed summary —
    // a pre-v4 envelope whose `manage.messageIds` still names a hidden message is exactly the
    // input whose summary must not be silently filtered. Historical decode input, never a live
    // field, which is what this set exists to permit.
    "tests/cp056-validator-producer-coherence.test.ts",
    "tests/compression-omission-authority.test.ts",
    "tests/fork-state.test.ts",
    "tests/journal-queue-support-exports.test.ts",
    "tests/region-persistence-v6.test.ts",
    "tests/restore-block-ids.test.ts",
    "tests/schema-migration.test.ts",
    "tests/session-delete.test.ts",
    "tests/state-persistence.test.ts",
    "tests/v4-migration.test.ts",
    // M3d (CP-ctx-074 2.15): the version-window fixture generator reads the v3 pin's own loaded
    // `manage.messageIds` floor as that pin's oracle - historical decode input, never a live field.
    "tests/fixtures/v1-import/generate-v1.ts",
])

function violations(path: string, source: string): string[] {
    const normalized = path.replaceAll("\\", "/")
    if (normalized.endsWith("tests/flat-message-field-deletion-gate.test.ts")) return []
    const found: string[] = []
    const direct = /\b(?:\w+\.)?manage\s*(?:\?\.|\.)\s*messageIds\b/g
    const manageLiteral = /\bmanage\s*:\s*\{[\s\S]{0,800}?\bmessageIds\s*:/g
    const liveDeclaration = /\bmessageIds\??\s*:\s*(?:Readonly)?Set\s*</g
    const allowedProductionDirect = new Set([
        "lib/state/compress-journal.ts",
        "lib/state/migration.ts",
        "lib/state/persistence.ts",
        // CP054 P4 reads the old field only in its inert v6 byte normalizer.
        "lib/state/output-authority-transaction-candidate.ts",
    ])

    if (
        direct.test(source) &&
        !allowedProductionDirect.has(normalized) &&
        !legacyFixtureFiles.has(normalized)
    ) {
        found.push(`${normalized}: direct manage.messageIds access`)
    }
    if (manageLiteral.test(source) && !legacyFixtureFiles.has(normalized)) {
        found.push(`${normalized}: manage object carries messageIds`)
    }
    if (liveDeclaration.test(source)) {
        found.push(`${normalized}: live Set-shaped messageIds declaration`)
    }
    return found
}

describe("CP-ctx-051 A2 — live flat omission field is retired", () => {
    it("permits messageIds only in version-scoped persisted decode and conversion input", () => {
        const files = [
            ...["server.ts", "tui.ts", "rpc.ts"].map((name) => join(root, name)),
            ...tsFiles(join(root, "lib")),
            ...tsFiles(join(root, "scripts")),
            ...tsFiles(join(root, "tests")),
        ]
        assert.ok(files.length > 100, "the repository-wide TypeScript harvest is nonempty")
        const found = files.flatMap((path) =>
            violations(relative(root, path), readFileSync(path, "utf8")),
        )
        assert.deepEqual(found, [])

        const expectedAllowedDirectCounts = new Map([
            ["lib/state/compress-journal.ts", 1],
            ["lib/state/migration.ts", 9],
            ["lib/state/persistence.ts", 3],
            ["lib/state/state.ts", 0],
            // Third occurrence: the explicitly historical v0–v3 carrier's input to the
            // incumbent migration. It never becomes a current SessionState field.
            ["lib/state/output-authority-transaction-candidate.ts", 3],
        ])
        for (const [path, expected] of expectedAllowedDirectCounts) {
            const source = readFileSync(join(root, path), "utf8")
            assert.equal(
                [...source.matchAll(/\b(?:\w+\.)?manage\s*(?:\?\.|\.)\s*messageIds\b/g)].length,
                expected,
                `${path} keeps an exact, reviewable conversion-input occurrence count`,
            )
        }
    })

    it("positive control rejects every pinned-base writer shape", () => {
        const seeded = [
            "state.manage.messageIds.add(id)",
            "state.manage.messageIds = new Set()",
            "const clone = { manage: { messageIds: new Set(state.manage.messageIds) } }",
            "interface Manage { messageIds: Set<string> }",
            "const fork = { manage: { messageIds: [] } }",
        ]
        assert.equal(
            seeded.filter((source, index) => violations(`seed-${index}.ts`, source).length > 0)
                .length,
            seeded.length,
        )

        const harvestedSeeds = new Map([
            ["lib/state/staged-queue.ts", "state.manage.messageIds.add(id)"],
            ["lib/tools/compress.ts", "state.manage.messageIds = new Set()"],
            ["lib/host/v2/records/read.ts", "const target = { manage: { messageIds: [] } }"],
            ["lib/state/types.ts", "interface Manage { messageIds: Set<string> }"],
        ])
        const caught = [...harvestedSeeds].filter(([path, seed]) => {
            const harvested = readFileSync(join(root, path), "utf8")
            return violations(path, `${harvested}\n${seed}`).length > 0
        })
        assert.equal(
            caught.length,
            harvestedSeeds.size,
            "the positive control passes through the real repository harvest, not only the matcher",
        )
        assert.deepEqual(violations("lib/host/v2/records/read.ts",
            "const target = { outputAuthority: { records: [] }, legacyCompressedMessageIds: [] }"), [],
        "canonical graph and legacy-floor spelling must not be mistaken for the retired live field")
    })
})
