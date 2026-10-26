import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const root = process.cwd()

interface SourceLine {
    path: string
    number: number
    text: string
}

function tsFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((name) => {
        const path = join(directory, name)
        return statSync(path).isDirectory() ? tsFiles(path) : name.endsWith(".ts") ? [path] : []
    })
}

function sourceLines(paths: readonly string[]): SourceLine[] {
    return paths.flatMap((path) =>
        readFileSync(path, "utf8")
            .split(/\r?\n/)
            .map((text, index) => ({
                path: relative(root, path).replaceAll("\\", "/"),
                number: index + 1,
                text,
            })),
    )
}

const lines = sourceLines([...tsFiles(join(root, "lib")), ...tsFiles(join(root, "tests"))])

function token(...parts: string[]): string {
    return parts.join("")
}

function occurrences(needle: string, candidates: readonly SourceLine[] = lines): SourceLine[] {
    return candidates.filter((line) => line.text.includes(needle))
}

function definitions(name: string, candidates: readonly SourceLine[] = lines): SourceLine[] {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const declaration = new RegExp(
        `\\b(?:export\\s+)?function\\s+${escaped}\\s*\\(|\\b(?:const|let|var)\\s+${escaped}\\s*=`,
    )
    return candidates.filter((line) => declaration.test(line.text))
}

function pathCounts(found: readonly SourceLine[]): Map<string, number> {
    const counts = new Map<string, number>()
    for (const line of found) counts.set(line.path, (counts.get(line.path) ?? 0) + 1)
    return counts
}

function sortedEntries(counts: ReadonlyMap<string, number>): Array<[string, number]> {
    return [...counts].sort(([left], [right]) => left.localeCompare(right))
}

describe("CP-ctx-051 lane G — final-tip static sweeps", () => {
    it("keeps retired compression symbols out of production", () => {
        const retired = [
            {
                name: token("isMessage", "Compacted"),
                allowedTests: new Map<string, number>(),
            },
            {
                name: token("legacyFloor", "Demoted"),
                allowedTests: new Map([["tests/fork-state.test.ts", 3]]),
            },
            {
                name: token("viewRepair", "MessageIds"),
                allowedTests: new Map([
                    ["tests/fork-state.test.ts", 1],
                    ["tests/human-surfaces.test.ts", 1],
                ]),
            },
            {
                name: token("collectLegacy", "ExactAncestry"),
                allowedTests: new Map([["tests/fork-state.test.ts", 1]]),
            },
        ]

        for (const { name, allowedTests } of retired) {
            const found = occurrences(name)
            assert.deepEqual(
                found.filter((line) => line.path.startsWith("lib/")),
                [],
                `${name} has no production occurrence`,
            )
            assert.deepEqual(
                sortedEntries(pathCounts(found.filter((line) => line.path.startsWith("tests/")))),
                sortedEntries(allowedTests),
                `${name} remains only in its pinned test-only controls`,
            )

            const seeded: SourceLine = {
                path: "lib/seed.ts",
                number: 1,
                text: `const planted = ${name}`,
            }
            assert.equal(
                occurrences(name, [seeded]).length,
                1,
                `${name} positive control fires through the same whole-line matcher`,
            )
        }
    })

    it("keeps one shared exact-ancestry definition", () => {
        const shared = token("collectExact", "AncestryOmissions")
        const found = definitions(shared)
        assert.deepEqual(
            found.map((line) => line.path),
            ["lib/state/compress-journal.ts"],
        )

        const seeded: SourceLine = {
            path: "lib/seed.ts",
            number: 1,
            text: `function ${shared}() {}`,
        }
        assert.equal(
            definitions(shared, [...lines, seeded]).length,
            2,
            "a duplicate-definition seed makes the uniqueness sweep fail",
        )
    })

    it("pins the durable-floor helper to one converted-state caller class", () => {
        const helper = token("legacyOmit", "Floor")
        const callNeedle = `${helper}(`
        const definitions = occurrences(`function ${callNeedle}`)
        assert.deepEqual(
            definitions.map((line) => line.path),
            ["lib/state/compress-journal.ts"],
        )

        const definitionKeys = new Set(definitions.map((line) => `${line.path}:${line.number}`))
        const callers = occurrences(callNeedle).filter(
            (line) =>
                line.path.startsWith("lib/") && !definitionKeys.has(`${line.path}:${line.number}`),
        )
        const expected = new Map([
            ["lib/messages/apply-management.ts", 1],
            ["lib/messages/journal-reconciliation.ts", 2],
            ["lib/messages/overflow-protection.ts", 1],
            ["lib/state/bind.ts", 1],
        ])
        assert.deepEqual(sortedEntries(pathCounts(callers)), sortedEntries(expected))
        // Current body/region visibility moved to the certifying supplier. The remaining
        // direct floor callers are the retained counterfactual/accounting/bind consumers.
        // CP-ctx-077 R6 adds the startup off-charge counterfactual over current graph state;
        // it reads the same durable floor, never persisted compatibility bytes.

        const persistence = readFileSync(join(root, "lib/state/persistence.ts"), "utf8")
        const fork = readFileSync(join(root, "lib/fork.ts"), "utf8")
        // Lane 6 moves conversion to the owned sidecar transaction; current fork snapshots
        // are already graph-authoritative, not a second unmarked-floor conversion entrance.
        assert.match(persistence, /new CandidateSidecarTransaction\(bytes, raw\)/)
        assert.match(fork, /snapshotPersistedSessionState\(live/)

        const seeded: SourceLine = {
            path: "lib/seed.ts",
            number: 1,
            text: `const leaked = ${callNeedle}persisted)`,
        }
        assert.notDeepEqual(
            sortedEntries(pathCounts([...callers, seeded])),
            sortedEntries(expected),
            "an unconverted persisted-byte caller seed breaks the exact caller inventory",
        )
    })
})
