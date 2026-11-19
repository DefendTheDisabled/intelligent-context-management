import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")
// Documentation prose is rewrapped freely; its pins compare text with whitespace runs collapsed.
// At the publication cut the operator reference moved from the README into docs/: the command
// table to docs/commands.md, protection to docs/configuration.md, and the tools to docs/tools.md.
const flat = (text: string): string => text.replace(/\s+/g, " ")
const doc = (path: string): string => flat(read(path))
const PUBLIC_DOCS = ["README.md", "INSTALL.md", "docs/acf-opencode.md", "docs/commands.md", "docs/configuration.md", "docs/models.md", "docs/modes.md", "docs/tools.md"]

describe("CP-ctx-054 L7b operator and maintainer documentation", () => {
    it("documents context disclosure and fail-closed sweep in the command table", () => {
        // docs/commands.md states these rows in plain terms; the pinned
        // properties are protection disclosure, sweep's honored holds and reported skips, and
        // stats' per-session scope. The commands' own output is pinned where it is produced:
        // the complete `Protection (effective)` block in protection-operator-disclosure.test.ts,
        // and sweep's inoperable-versus-unknown skip report in sweep-protection.test.ts.
        const source = doc("docs/commands.md")
        assert.ok(
            source.includes(
                "| `/icm context` | Token usage by category (system, user, assistant, tools), management savings, and the protection in force |",
            ),
        )
        assert.ok(
            source.includes(
                "Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages` and step protection; outputs it cannot or may not prune are skipped and reported.",
            ),
        )
        // ICM 3.x (M3f review F-4): v2 passes loadAllTime: null (lib/hooks.ts), so /icm stats has no saved-session total.
        assert.ok(source.includes("| `/icm stats` | This session's figures: tokens managed (an estimate), managed tool outputs, messages omitted now, and when management last ran. There is no total across sessions |"))
        assert.doesNotMatch(source, /Saved-session counts sum only readable histories/)
    })

    it("documents replacement lists, the protect-a-tool example, per-relation parity, and additive file patterns", () => {
        const source = doc("docs/configuration.md")
        // CP-ctx-067 Part A (§A5) rewrote the table's lead and the worked example: protection is
        // opt-in, so the example now protects a tool rather than unprotecting Task.
        for (const required of [
            "Every protection is a setting. **By default ICM protects only user-authored messages",
            "| `protectedCompressedBlocks` |",
            "| `protectedDistilledOutputs` |",
            "**Each list replaces; it does not add.**",
            "`protectedFilePatterns` is the one list that accumulates across layers.",
            "**Task protection is representation-independent, per relation.**",
            "**Example: protect Task returns.**",
            '"commands": { "protectedTools": ["task"] },',
            '"compress": { "protectedTools": ["task"] }',
            "`/icm context` prints the protection in force",
            "any tool's `filePath`, `multiedit`'s per-edit `filePath`",
            "neither promotion nor an in-session reset lifts the hold.",
            "Overflow protection does not consult file patterns.",
        ]) {
            assert.ok(source.includes(required), `docs/configuration.md missing ${JSON.stringify(required)}`)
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
                "// multiedit's per-edit filePath, and apply_patch patchText (see Protection).",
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

    // CP-ctx-047 step 6: the two `inject.ts` members of this group are RETIRED, not weakened.
    // CP-ctx-054 corrected two stale docblocks that both sat inside the `<manageable-outputs>`
    // machinery — the withheld-asymmetry note above the delta's `renderableCallID` filter, and the
    // class-separated survivor walk in the capacity-surfacing block. CP-ctx-047 deletes that
    // machinery, so BOTH the stale claims and their corrections are gone: the negatives could no
    // longer fail for the right reason and the positives named text that no longer exists.
    //
    // The PROPERTIES survive executably and are guarded behaviorally, which is stronger than the
    // comment regex was:
    //   - withheld symmetry (a withheld sync output and a withheld async region are both excluded)
    //     is executable at `inject.ts` `renderableCallID` and the `eligibleBodyPopulation` region
    //     walk, and is guarded by `async-region-overflow.test.ts` "rejects body operations while
    //     withheld, and supports them when it is not" (which asserts the sync/region PARITY
    //     directly, control-first) and `cp047-withheld-form-currency.test.ts` "POPULATION ... a
    //     withheld output is never advertised".
    //   - the class-separated walk (regions walked through their own renderer rather than
    //     conflated with sync ref classes) survives in `eligibleBodyPopulation` and in
    //     `enumerate`'s row composition, guarded by `cp047-starvation-population.test.ts`.
    it("retires the CP-owned stale internal comments without changing their executable sites", () => {
        const queue = read("lib/tools/queue-result.ts")
        const phase = read("lib/state/phase-lifecycle.ts")
        const compress = read("lib/tools/compress.ts")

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
        const source = read("docs/tools.md")
        for (const path of PUBLIC_DOCS) {
            assert.doesNotMatch(
                doc(path),
                /promote msgNNNN` grants it, after which its \*\*returned content\*\*/,
                path,
            )
        }
        // One paragraph of docs/tools.md, rewrapped lines joined.
        const paragraph = source
            .replace(/\r\n/g, "\n")
            .split("\n\n")
            .map(flat)
            .find((block) =>
                block.startsWith("**Asynchronous Task returns are reached at two scales."),
            )
        assert.ok(paragraph)
        assert.match(paragraph, /returned content.*compound ref/is)
        assert.match(paragraph, /raw region needs no promotion.*tools\.settings\.protectedTools/is)
        // CP-ctx-067 Part A: the journal-body grant is conditional on `protectedDistilledOutputs`,
        // a hold separate from `task`'s, which covers the region in every form (distill.ts).
        assert.match(paragraph, /While `protectedDistilledOutputs` is on, a region already replaced by `extract-distill` also needs a phase grant/is)
        assert.match(paragraph, /protection covers the region in every form, raw or already distilled/is)
        assert.match(paragraph, /message ref.*compress.*preserve/is)
    })
})
