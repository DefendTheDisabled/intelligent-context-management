/**
 * CP-ctx-058 R11 — THE PROJECTION-CURRENCY SOURCE CENSUS.
 *
 * Three consecutive audit rounds each closed ONE site that answered "which arithmetic is this
 * number in?" by re-deriving it from the outgoing ROUTE — the gate (R8), then the executable
 * counter (R9), then the writeback — and each time another site still did it. Closing a site is
 * not closing a class, and the three defects were not three bugs: they were one defect visiting
 * three addresses.
 *
 * The structural fix is that a transaction's currency has exactly ONE producer,
 * `projectionCurrency`, and every consumer reads the object it built. What remains checkable by
 * inspection — and what this census checks — is that no other site in `lib/` reaches a currency
 * through the route or the config.
 *
 * ⚠ IT HAS POSITIVE CONTROLS ON BOTH STAGES, and the reason is specific. A census has a SELECTION
 * stage before its PREDICATE, and a selection that silently matches nothing produces a passing
 * census over an empty corpus. CP-ctx-052's first prose guard did exactly that — its controls
 * calibrated the matcher while the harvester was inspecting 0 of 109 lines in one guarded file. So
 * there is no harvester here: every line of every `lib/` file is offered to the predicate, and the
 * controls check the HARVEST (known call sites are actually reached) as well as the CLASSIFIER (an
 * unsanctioned call is actually flagged).
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const LIB = join(import.meta.dirname, "..", "lib")

function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
        else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) out.push(full)
    }
    return out
}

function normalizePath(path: string): string {
    return path.replace(/\\/g, "/")
}

/**
 * The two primitives that can produce an arithmetic from something OTHER than a currency object:
 * one maps a route (provider, model, factor) to a counter, the other maps a bare kind string to
 * one. Every legitimate use of either is enumerated below.
 */
const CURRENCY_PRIMITIVES = ["resolveOverflowTokenCounter(", "overflowCounterForKind("] as const

/** Their own declarations are not call sites. */
const PRIMITIVE_DECLARATION =
    /^export function (resolveOverflowTokenCounter|overflowCounterForKind)\s*\(/

/** A multi-line import member, e.g. `    overflowCounterForKind,`. */
const IMPORT_MEMBER = /^\s*(resolveOverflowTokenCounter|overflowCounterForKind),\s*$/

/** Prose. A comment naming a primitive is discussion, not derivation. */
const PROSE = /^(\*|\/\/|\/\*)/

/**
 * Sites permitted to reach a primitive, each with the reason it is not a currency defect.
 *
 * ⚠ PER SITE, NOT PER FILE — the same discipline the ordinary-use census had to learn. Exempting a
 * FILE would pardon every future call added to it, which is precisely the bypass this exists to
 * catch, granted a blanket amnesty. A new call site is UNCLASSIFIED until someone justifies it here.
 */
const SANCTIONED: ReadonlyArray<{ file: string; anchor: string; reason: string }> = [
    {
        file: "messages/overflow-currency.ts",
        anchor: "export function projectionCurrency",
        reason: "THE CONSTRUCTOR. The one legitimate route read in the system: a fresh binding's incumbent is whatever the current route declares, which is what stops the rule freezing a session to its first arithmetic.",
    },
    {
        file: "messages/overflow-currency.ts",
        anchor: "function incumbentKindForIdentity",
        reason: "the PARSE half of the constructor's normalization pair — it takes a stored identity, never a route, and lives beside the emit half so the two cannot disagree",
    },
    {
        file: "messages/overflow-currency.ts",
        anchor: "export function resolveTransactionCounter",
        reason: "reads `currency.incumbentKind` — the transaction's own currency, not the route. This is the site R9 fixed and R11 made structural.",
    },
    {
        file: "messages/overflow-protection.ts",
        anchor: "export function resolveOverflowCounter",
        reason: "TIER 3, the unbound path R4 deliberately preserved. No transaction exists, so there is no currency to read and a fresh scan is the honest answer — byte-identical to pre-L5a.",
    },
    {
        file: "messages/overflow-protection.ts",
        anchor: "export function resolveStepOverflowCounter",
        reason: "TIER 2, the bound IDENTITY path for a step that bound an identity but no transaction. Same reasoning as tier 3.",
    },
]

/** A line that OPENS a new function region, so walking back past it has left the anchor's scope. */
const FUNCTION_DECLARATION = /^\s*(?:export\s+)?(?:async\s+)?function\s/

function governingSanctionedSite(
    file: string,
    lines: readonly string[],
    lineIndex: number,
): (typeof SANCTIONED)[number] | null {
    const normalizedFile = normalizePath(file)
    for (const site of SANCTIONED) {
        if (!normalizedFile.endsWith(normalizePath(site.file))) continue
        for (let i = lineIndex; i >= 0; i--) {
            const line = lines[i]!
            if (line.includes(site.anchor)) return site
            if (i < lineIndex && FUNCTION_DECLARATION.test(line)) break
        }
    }
    return null
}

/** Is this line a genuine call to one of the primitives? */
function isCallSite(line: string): boolean {
    const trimmed = line.trimStart()
    if (PROSE.test(trimmed)) return false
    if (PRIMITIVE_DECLARATION.test(trimmed)) return false
    if (IMPORT_MEMBER.test(line)) return false
    return CURRENCY_PRIMITIVES.some((primitive) => line.includes(primitive))
}

describe("CP-ctx-058 R11 — a transaction's currency has exactly one producer", () => {
    it("ce — no site in lib/ derives a projection currency from the route or config", () => {
        const callSites: { file: string; line: number; text: string; sanctioned: boolean }[] = []

        for (const file of sourceFiles(LIB)) {
            const lines = readFileSync(file, "utf8").split(/\r?\n/)
            lines.forEach((line, index) => {
                if (!isCallSite(line)) return
                callSites.push({
                    file: normalizePath(file),
                    line: index + 1,
                    text: line.trim(),
                    sanctioned: governingSanctionedSite(file, lines, index) !== null,
                })
            })
        }

        // ── POSITIVE CONTROL ON THE HARVEST ──────────────────────────────────────────────────
        // A census that reads nothing classifies nothing and passes. These assert that the scan
        // actually reached the two files whose call sites are known to exist, and that the
        // classifier resolved a real anchor in each — so "no unclassified sites" is a statement
        // about the corpus rather than about an empty list.
        const inCurrency = callSites.filter((s) => s.file.endsWith("messages/overflow-currency.ts"))
        const inProtection = callSites.filter((s) =>
            s.file.endsWith("messages/overflow-protection.ts"),
        )
        assert.ok(
            inCurrency.length >= 3,
            `HARVEST CONTROL: expected the constructor's own call sites to be found, got ${inCurrency.length}`,
        )
        assert.ok(
            inProtection.length >= 2,
            `HARVEST CONTROL: expected the two preserved unbound tiers to be found, got ${inProtection.length}`,
        )
        assert.ok(
            inCurrency.every((s) => s.sanctioned) && inProtection.every((s) => s.sanctioned),
            "HARVEST CONTROL: the classifier resolved a governing anchor for every known site",
        )

        const unclassified = callSites.filter((s) => !s.sanctioned)
        assert.deepEqual(
            unclassified.map((s) => `${s.file}:${s.line} — ${s.text}`),
            [],
            "a site outside the enumerated set reaches a currency primitive: either it belongs to the constructor, or it is the defect class returning",
        )
    })

    it("CLASSIFIER CONTROL — an unsanctioned call IS flagged", () => {
        // The other half. Without this, "no unclassified sites" could equally mean the predicate
        // cannot recognise a call at all. A synthetic file, fed through the same two functions.
        const synthetic = [
            "export function someNewConsumer(transaction: OverflowProjectionTransaction) {",
            "    const counter = resolveOverflowTokenCounter(transaction.identity)",
            "    return counter.kind",
            "}",
        ]
        assert.equal(isCallSite(synthetic[1]!), true, "the predicate recognises the call")
        assert.equal(
            governingSanctionedSite("lib/messages/overflow-currency.ts", synthetic, 1),
            null,
            "and the classifier refuses to pardon it, because no sanctioned anchor governs it",
        )
    })

    it("CLASSIFIER CONTROL — prose and declarations are NOT call sites", () => {
        // The inverse control: over-matching would make the census fire on its own documentation
        // and on the primitives' own declarations, which is how a guard gets weakened into
        // uselessness by the first person who has to silence it.
        assert.equal(isCallSite(" * uses resolveOverflowTokenCounter(identity) for the fallback"), false)
        assert.equal(isCallSite("    // resolveOverflowTokenCounter(route) would be wrong here"), false)
        assert.equal(isCallSite("export function overflowCounterForKind(kind: string) {"), false)
        assert.equal(isCallSite("    overflowCounterForKind,"), false)
        assert.equal(isCallSite("    const c = overflowCounterForKind(currency.incumbentKind)"), true)
    })

    it("one CONSTRUCTOR — no `ProjectionCurrency` is built outside it", () => {
        // The complementary class. The census above stops a currency being DERIVED elsewhere; this
        // stops one being ASSEMBLED elsewhere, which would reintroduce the same drift by literal.
        // `provenance` is the discriminating field: it exists on no other type in the codebase.
        const offenders: string[] = []
        for (const file of sourceFiles(LIB)) {
            const lines = readFileSync(file, "utf8").split(/\r?\n/)
            lines.forEach((line, index) => {
                const trimmed = line.trimStart()
                if (PROSE.test(trimmed)) return
                if (!/provenance:\s*"(fresh-from-route|continued-from-stored)"/.test(line)) return
                if (normalizePath(file).endsWith("messages/overflow-currency.ts")) return
                offenders.push(`${normalizePath(file)}:${index + 1} — ${trimmed}`)
            })
        }
        assert.deepEqual(
            offenders,
            [],
            "a currency assembled outside `projectionCurrency` bypasses its coherence and normalization rules",
        )

        // POSITIVE CONTROL: the literals exist at all, in the one file allowed to hold them.
        const constructorSource = readFileSync(
            join(LIB, "messages", "overflow-currency.ts"),
            "utf8",
        )
        assert.ok(
            constructorSource.includes('provenance: "fresh-from-route"') &&
                constructorSource.includes('provenance: "continued-from-stored"'),
            "CONTROL: both provenances are minted in the constructor, so the scan above could have found them elsewhere",
        )
    })
})
