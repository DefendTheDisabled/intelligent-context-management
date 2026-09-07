import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")

describe("CP-ctx-054 L7b operator and maintainer documentation", () => {
    it("documents context disclosure and fail-closed sweep in the command table", () => {
        const source = read("README.md")
        assert.ok(
            source.includes(
                "| `/icm context` | Token usage breakdown by category (system, user, assistant, tools), management savings, and the effective protection configuration (`Protection (effective)`: the three protected-tool lists, user-message protection, file patterns, the governing step hold, promotion) |",
            ),
        )
        assert.ok(
            source.includes(
                "| `/icm sweep` | Prune all tool outputs since the last user message. Optional count: `/icm sweep 10` prunes the last 10. Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages`, and step protection. Known bodyless or nonterminal outputs are skipped as inoperable; missing protection metadata is reported separately as unknown. Each output counts under its first matching skip category |",
            ),
        )
        assert.ok(source.includes("| `/icm stats` | Active managed tool-output and currently omitted-message counts, separately from cumulative managed-token estimates. Saved-session counts sum only readable histories with available host raw; excluded sessions are reported and contribute to none of the totals |"))
    })

    it("documents replacement lists, the Task-off example, per-relation parity, and additive file patterns", () => {
        const source = read("README.md")
        for (const required of [
            "Protection is **per relation**, and each relation has its own list:",
            "**Each list replaces, it does not add.**",
            "`protectedFilePatterns` is the one list that accumulates across layers.",
            "**Task protection is representation-independent, per relation.**",
            "**Worked example — unprotect Task everywhere, keep the other six defaults.**",
            '"commands": { "protectedTools": ["write", "edit", "multiedit", "apply_patch", "skill", "question"] },',
            '"compress": { "protectedTools": [] }',
            "`/icm context` prints the protection in force",
            "any tool's `filePath` parameter",
            "Neither promotion nor an in-session reset lifts the hold.",
            "This is the one protection list that accumulates across config files",
            "Overflow protection does not consult it.",
        ]) {
            assert.ok(source.includes(required), `README missing ${JSON.stringify(required)}`)
        }
        assert.doesNotMatch(
            source,
            /The `protectedTools` arrays in each section add to this default list/,
        )
        assert.doesNotMatch(
            source,
            /Task protection is representation-independent\. A Task return is protected/,
        )
        assert.ok(
            source.includes(
                "// Protect matching file paths from deliberate management. Covers any tool's filePath,",
            ),
        )
        assert.ok(
            source.includes(
                "// multiedit's per-edit filePath, and apply_patch patchText; see details below.",
            ),
        )
        assert.doesNotMatch(source, /Patterns match tool parameters\.filePath/)
    })

    it("records the semantic migration, operator surface, and ordinary costs in Unreleased", () => {
        const source = read("CHANGELOG.md")
        const unreleased = source.slice(
            source.indexOf("## [Unreleased]"),
            source.indexOf("## [2026-03-08]"),
        )
        for (const required of [
            "CP-ctx-054",
            "relation-scoped protection",
            "replace rather than accumulate",
            "`protectedFilePatterns` remains additive",
            '`["mytool"]`',
            "Task-off",
            "`/icm context`",
            "temporary whole-message retention",
            "metadata-unknown",
            "token-count capture or estimate",
            "restart",
        ]) {
            assert.ok(
                unreleased.includes(required),
                `CHANGELOG [Unreleased] missing ${JSON.stringify(required)}`,
            )
        }
        assert.match(
            unreleased,
            /representation-independent, per relation|per-relation representation independence/,
            "the CP-040 claim must be qualified in current Unreleased material",
        )
    })

    it("keeps the pre-release history intact and labels its old protection claims as historical", () => {
        const source = read("ICM-PRE-RELEASE-CHANGES.md")
        assert.ok(
            source.includes(
                "Separate from global `tools.settings.protectedTools` (which guards distill/prune/sweep and includes 11 tool types — too broad for compress)",
            ),
            "the historical bullet must remain byte-preserved",
        )
        assert.match(source, /Historical note.*relation-scoped|relation-scoped.*historical note/is)
        assert.match(source, /not current authority/i)
    })

    it("retires all four CP-owned stale internal comments without changing their executable sites", () => {
        const inject = read("lib/messages/inject.ts")
        const queue = read("lib/tools/queue-result.ts")
        const phase = read("lib/state/phase-lifecycle.ts")
        const compress = read("lib/tools/compress.ts")

        assert.doesNotMatch(inject, /A withheld region is excluded; a withheld tool OUTPUT is not/)
        assert.match(inject, /overflow-withheld.*sync tool output.*async callback region/is)
        assert.doesNotMatch(inject, /the ONLY surface on which a promoted region reaches the list/)
        assert.doesNotMatch(inject, /structurally delta-only/)
        assert.match(
            inject,
            /management-entry snapshot.*capacity\/overflow phase.*promotion\/reset.*separate survivor walk.*ref classes/is,
        )
        assert.match(queue, /file-pattern or step hold/)
        assert.doesNotMatch(phase, /region enumeration rests with the grants that produced it/)
        assert.match(phase, /phase-local.*derived eligibility/is)
        assert.doesNotMatch(
            compress,
            /global protectedTools \(which guards distill\/prune\/sweep\)/,
        )
        assert.match(compress, /compress relation/i)
    })

    it("does not make raw S0 callback addressing depend on promotion", () => {
        const source = read("README.md")
        assert.doesNotMatch(
            source,
            /promote msgNNNN` grants it, after which its \*\*returned content\*\*/,
        )
        const paragraph = source
            .split("\n")
            .find((line) =>
                line.startsWith("**Asynchronous Task returns are reached at two scales."),
            )
        assert.ok(paragraph)
        assert.match(paragraph, /returned content.*compound ref/is)
        assert.match(paragraph, /raw region needs no promotion.*tools\.settings\.protectedTools/is)
        assert.match(paragraph, /journal body always requires a phase grant/is)
        assert.match(paragraph, /message ref.*compress.*preserve/is)
    })
})
