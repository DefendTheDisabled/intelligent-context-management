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
 *
 * ⚠ ii-b-2 — AND PER CALL, NOT PER REGION, WHICH IS THE STRONGER FORM THIS LACKED. A region
 * sanction pardons whatever the sanctioned function is *currently written to do*, so it cannot
 * distinguish the reason a site was sanctioned from what the site now says. Measured: mutation `by`
 * rewrites `resolveTransactionCounter`'s one line from `overflowCounterForKind(currency.incumbentKind)`
 * to `resolveOverflowTokenCounter(transaction.identity)` — the exact route-derivation this census
 * exists to forbid, restored INSIDE a sanctioned region, and the census passed. The sanction is now
 * the RELATIONSHIP: which primitive, reached with which argument.
 *
 * `call` is the required text of the call. `null` marks a genuine REGION sanction, and exactly one
 * site earns it — the constructor, whose whole function is to derive a currency from a route, so
 * pinning its internals would pin an implementation rather than a contract.
 * `endAnchor` bounds an object method that the declaration-only region walker cannot close.
 */
const SANCTIONED: ReadonlyArray<{
    file: string
    anchor: string
    call: string | null
    endAnchor?: string
    reason: string
}> = [
    {
        file: "messages/overflow-currency.ts",
        anchor: "export function projectionCurrency",
        call: null,
        reason: "THE CONSTRUCTOR. The one legitimate route read in the system: a fresh binding's incumbent is whatever the current route declares, which is what stops the rule freezing a session to its first arithmetic. Region-sanctioned deliberately — route derivation IS its contract.",
    },
    // fu1 F5: v1's `incumbentKindForIdentity` site (`overflowCounterForKind(kind)`, the parse half
    // of the constructor's normalization pair, reading a STORED kind) left with the continuation it
    // served; 3.x builds every currency from the route, so there is no stored identity to parse.
    {
        file: "messages/overflow-currency.ts",
        anchor: "export function resolveTransactionCounter",
        call: "overflowCounterForKind(currency.incumbentKind)",
        reason: "reads `currency.incumbentKind` — the TRANSACTION'S OWN currency, not the route. This is the site R9 fixed and R11 made structural, and the argument is the fix: pinning the primitive without the argument sanctions the defect as readily as the repair.",
    },
    {
        file: "messages/overflow-protection.ts",
        anchor: "export function resolveOverflowCounter",
        call: "resolveOverflowTokenCounter(resolveOverflowCounterIdentity(config, messages, serving))",
        reason: "TIER 3, the unbound path R4 deliberately preserved. No transaction exists, so there is no currency to read. CP065 supplies the serving model when known; otherwise the legacy fresh scan stays. The step resolver delegates here rather than minting a second primitive call.",
    },
    {
        file: "messages/overflow-protection.ts",
        anchor: "export function resolveStepOverflowCounter",
        call: "resolveOverflowTokenCounter(bound)",
        reason: "TIER 2, the bound IDENTITY path for a step that bound an identity but no transaction. The argument is the BOUND identity; re-deriving one here would be tier 3 wearing tier 2's name.",
    },
    {
        file: "host/v2/accounting.ts",
        anchor: "async tokenQuote(",
        endAnchor: "async readBasis(",
        call: "overflowCounterForKind(p.kind)",
        reason: "TOKEN-QUOTE CLASSIFICATION ONLY: recognizes whether the already-bound P is a built-in byte/legacy counter. It neither derives nor replaces P; a compatible alternate token estimate is a separate complete valuation currency for counts-only late recovery.",
    },
    {
        file: "host/v2/accounting.ts",
        anchor: "async tokenQuote(",
        endAnchor: "async readBasis(",
        call: 'overflowCounterForKind("claude2")',
        reason: "TOKEN-QUOTE FALLBACK ONLY: the explicit generic token estimator, never a new projection currency. The same renderer prices it separately; bound E/P and management statistics remain unchanged. Pin both the literal argument and the method boundary.",
    },
    {
        file: "host/v2/accounting.ts",
        anchor: "async revalue(",
        endAnchor: "async reconcile(",
        call: 'overflowCounterForKind(value.counter ?? "")',
        reason: "ACCEPTED-REVISION RECONSTRUCTION ONLY: looks up the arithmetic recorded in that accepted delta, never a route or a new governing P. It prices the historical transaction in its own currencies and refuses an unavailable counter. Pin the recorded-field argument and the revalue/reconcile boundary.",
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
        // ii-b-2 — THE RELATIONSHIP IS CHECKED BEFORE THE REGION, not after. A call that does not
        // say what the sanction sanctions is unclassified wherever it sits, so a region can never
        // launder it.
        if (site.call !== null && !lines[lineIndex]!.includes(site.call)) continue
        const end = site.endAnchor
        if (end && !lines.slice(lineIndex + 1).some((line) => line.includes(end))) continue
        for (let i = lineIndex; i >= 0; i--) {
            const line = lines[i]!
            if (end && line.includes(end)) break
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
    it("ce/cm — no site in lib/ derives a projection currency from the route or config", () => {
        const callSites: {
            file: string
            line: number
            text: string
            sanctioned: boolean
            anchor: string | null
            site: (typeof SANCTIONED)[number] | null
        }[] = []

        for (const file of sourceFiles(LIB)) {
            const lines = readFileSync(file, "utf8").split(/\r?\n/)
            lines.forEach((line, index) => {
                if (!isCallSite(line)) return
                const governing = governingSanctionedSite(file, lines, index)
                callSites.push({
                    file: normalizePath(file),
                    line: index + 1,
                    text: line.trim(),
                    sanctioned: governing !== null,
                    anchor: governing?.anchor ?? null,
                    site: governing,
                })
            })
        }

        // ── ii-b-2: EVERY SANCTION IS USED EXACTLY ONCE ──────────────────────────────────────
        // A sanction that matches nothing is not harmless. It means either the site it was written
        // for has moved — in which case that site is now unclassified and the census below says so —
        // or the entry is stale and is sitting in the table pardoning nothing while reading as
        // governance. Asserting the count makes an unused sanction fail as loudly as an
        // unsanctioned call, which is what stops the table drifting out of contact with the source.
        assert.deepEqual(
            SANCTIONED.map((site) => callSites.filter((s) => s.site === site).length),
            SANCTIONED.map(() => 1),
            "each sanctioned relationship governs exactly one live call site",
        )

        // ── POSITIVE CONTROL ON THE HARVEST ──────────────────────────────────────────────────
        // A census that reads nothing classifies nothing and passes. These assert that the scan
        // actually reached the two files whose call sites are known to exist, and that the
        // classifier resolved a real anchor in each — so "no unclassified sites" is a statement
        // about the corpus rather than about an empty list.
        const inCurrency = callSites.filter((s) => s.file.endsWith("messages/overflow-currency.ts"))
        const inProtection = callSites.filter((s) =>
            s.file.endsWith("messages/overflow-protection.ts"),
        )
        // fu1 F5: two known sites remain in overflow-currency.ts (the constructor's route read and
        // `resolveTransactionCounter`'s kind read); v1's third, `incumbentKindForIdentity`, left with
        // the O continuation.
        assert.ok(
            inCurrency.length >= 2,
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

    it("CP065 tier-3 relationship admits the serving-model argument, not the selected-history-only confusable", () => {
        const anchor = "export function resolveOverflowCounter(config, messages, serving) {"
        const correct = [
            anchor,
            "    return resolveOverflowTokenCounter(resolveOverflowCounterIdentity(config, messages, serving))",
            "}",
        ]
        const incorrect = [
            anchor,
            "    return resolveOverflowTokenCounter(resolveOverflowCounterIdentity(config, messages))",
            "}",
        ]
        for (const lines of [correct, incorrect]) assert.equal(isCallSite(lines[1]!), true)
        assert.equal(
            governingSanctionedSite("lib/messages/overflow-protection.ts", correct, 1)?.anchor,
            "export function resolveOverflowCounter",
        )
        assert.equal(
            governingSanctionedSite("lib/messages/overflow-protection.ts", incorrect, 1),
            null,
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

    it("v2 token quotes permit only the two exact non-P relationships inside their method", () => {
        const file = "lib/host/v2/accounting.ts"
        const lines = [
            "async tokenQuote(slot) {",
            "    if (p && !overflowCounterForKind(p.kind)) candidates.push(p)",
            '    candidates.push(overflowCounterForKind("claude2")!)',
            "},",
            "async readBasis(slot) {",
            '    const unrelated = overflowCounterForKind("claude2")',
            "}",
        ]
        for (const index of [1, 2, 5]) assert.equal(isCallSite(lines[index]!), true)
        assert.equal(governingSanctionedSite(file, lines, 1)?.call, "overflowCounterForKind(p.kind)")
        assert.equal(governingSanctionedSite(file, lines, 2)?.call, 'overflowCounterForKind("claude2")')
        assert.equal(governingSanctionedSite(file, lines, 5), null, "the next method is not pardoned")
        assert.equal(governingSanctionedSite(file, lines.slice(0, 4), 2), null, "a missing end boundary fails closed")
        assert.equal(governingSanctionedSite("lib/host/v2/source.ts", lines, 2), null)
        const route = [...lines]; route[1] = "    const counter = resolveOverflowTokenCounter(config)"
        assert.equal(isCallSite(route[1]!), true)
        assert.equal(governingSanctionedSite(file, route, 1), null, "the quote method cannot launder route-derived P")
        const wrongArgument = [...lines]; wrongArgument[2] = "    candidates.push(overflowCounterForKind(currency.incumbentKind))"
        assert.equal(governingSanctionedSite(file, wrongArgument, 2), null)
    })

    it("v2 normalization reconstructs only the accepted delta's recorded arithmetic", () => {
        const file = "lib/host/v2/accounting.ts"
        const lines = [
            "async revalue(sessionID, view, revision) {",
            '    const counter = counters.find((c) => c?.kind === value.counter) ?? overflowCounterForKind(value.counter ?? "")',
            "},",
            "async reconcile(sessionID, view) {",
            '    const unrelated = overflowCounterForKind(value.counter ?? "")',
            "}",
        ]
        assert.equal(isCallSite(lines[1]!), true)
        assert.equal(governingSanctionedSite(file, lines, 1)?.call, 'overflowCounterForKind(value.counter ?? "")')
        assert.equal(governingSanctionedSite(file, lines, 4), null, "the next method is not pardoned")
        assert.equal(governingSanctionedSite(file, lines.slice(0, 3), 1), null, "a missing boundary fails closed")
        assert.equal(governingSanctionedSite("lib/host/v2/source.ts", lines, 1), null)
        const wrongArgument = [...lines]; wrongArgument[1] = "    const counter = overflowCounterForKind(currency.incumbentKind)"
        assert.equal(isCallSite(wrongArgument[1]!), true)
        assert.equal(governingSanctionedSite(file, wrongArgument, 1), null)
        const route = [...lines]; route[1] = "    const counter = resolveOverflowTokenCounter(transaction.identity)"
        assert.equal(isCallSite(route[1]!), true)
        assert.equal(governingSanctionedSite(file, route, 1), null, "record repair cannot launder a route-derived P")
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
        // fu1 F5: 3.x mints one provenance. v1's `continued-from-stored` (a continued O value's
        // currency) left with the continuation, so the control requires only the one that remains.
        assert.ok(
            constructorSource.includes('provenance: "fresh-from-route"'),
            "CONTROL: the provenance is minted in the constructor, so the scan above could have found it elsewhere",
        )
    })
})
