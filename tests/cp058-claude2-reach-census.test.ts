/**
 * CP-ctx-058 L6 FIXES — THE CLAUDE-2 REACH CENSUS (audit F-1).
 *
 * ⚠ WHY A SOURCE CENSUS AND NOT ANOTHER SENTINEL LEAF. The legacy-call sentinel
 * (`cp058-l6-legacy-call-sentinel.test.ts`) observes counter INVOCATION by replacing entries on
 * `state.ordinaryCounters`. That is the strongest evidence available for anything that reaches
 * Claude-2 THROUGH the registry — and it is structurally incapable of seeing anything that does
 * not, because there is no registry in the path to swap.
 *
 * The L6 audit measured that blind spot rather than arguing it. Two restoring mutations identical
 * in file, target, shape and site — `sessionBoundCounter`'s `count`/`countBatch` — differing in ONE
 * variable, where the legacy counter comes from:
 *
 *   `(state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).legacy`  → killed 6 leaves
 *   `LEGACY_ONLY_REGISTRY.legacy` (registry-external)          → killed 0 of 4,352
 *
 * Both restore a genuine universal second Claude-2 count on every ordinary count on every route.
 * One is detected by the whole suite; the other is invisible to all of it. §6's endpoint — "no
 * routine Claude-2 computation in rows 3–10 on a qualified modern route" — was TRUE at the audited
 * tip, but it was true on a census the auditor performed by hand, not on anything the suite could
 * re-check. This file is that census, made executable.
 *
 * ⚠ WHAT IT GUARDS, STATED AS A FORWARD RISK RATHER THAN A PAST DEFECT. `lib/` reaches Claude-2 by
 * three routes:
 *
 *   1. `registry.legacy` — a direct property read.
 *   2. `registry.resolveDescriptor(<legacy descriptor>)` — the same arithmetic, resolved by
 *      descriptor rather than by name.
 *   3. module-level `countLegacyBody` / `countTokens` / `estimateTokensBatch`, OUTSIDE the registry
 *      entirely (`token-utils.ts`).
 *
 * The sentinel covers 1 and 2. Route 3 has no runtime instrument and cannot have one. The named
 * risk is a future producer pricing a body with `countTokens` on a qualified modern route: §6's
 * endpoint breaks, every sentinel leaf stays green, and nothing says so. A source census cannot
 * observe arithmetic — it observes REACH, which is the property that actually admits the defect.
 *
 * ⚠ IT HAS POSITIVE CONTROLS ON BOTH STAGES, and the reason is CP-ctx-052's measured failure. A
 * census has a SELECTION stage before its PREDICATE, and a selection that silently matches nothing
 * produces a passing census over an empty corpus — that guard inspected 0 of 109 lines in one
 * file it claimed to protect while its seeded controls passed, because the controls calibrated the
 * MATCHER and never the HARVEST. So there is no harvester here: every line of every `lib/**.ts`
 * file is offered to the predicate, and the controls check the harvest (known reaches are actually
 * found) as well as the classifier (an unsanctioned reach is actually flagged).
 *
 * ⚠ AND EVERY SANCTION MUST GOVERN EXACTLY ONE LIVE SITE. A sanction matching nothing is not
 * harmless: either the site it was written for has moved or changed — in which case that site is
 * now unclassified and the census below says so — or the entry is stale and sits in the table
 * pardoning nothing while reading as governance. Asserting the count makes an unused sanction fail
 * as loudly as an unsanctioned reach, which is what keeps the table in contact with the source.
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
 * Every way `lib/` can reach Claude-2 arithmetic, as word-boundary patterns rather than
 * substring-with-paren.
 *
 * The boundary matters in both directions. `/\.legacy\b/` must NOT match `.legacyPath`,
 * `.legacyTokens` or `.legacyCompressedMessageIds` — different concerns that happen to share a
 * prefix. And the bare-name forms (no required `(`) must match an IMPORT as well as a call: a
 * producer module importing `countTokens` has already taken on the reach, and the import is the
 * earliest place the census can say so.
 *
 * The root patterns name the raw dependency inside the primitive's own module, so that every
 * construction and every use of it is a sanctioned line rather than an exempted file. Since
 * CP-ctx-069 the primitive takes ONE instance from the library's `getTokenizer()` and keeps it in the
 * module-private `legacyTokenizer`: `getTokenizer` catches any further construction, and
 * `legacyTokenizer` any further use of the kept instance. `anthropicCountTokens` was the binding
 * before CP-ctx-069 — the library's per-call `countTokens` under an alias — and stays listed so that
 * restoring it is flagged. It needs its own pattern because `countTokens` does not match it under a
 * case-sensitive word-boundary rule: there is no boundary before a capital `C`.
 */
const CLAUDE2_REACHES: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
    { label: "route 1 — registry.legacy", pattern: /\.legacy\b/ },
    { label: "route 2 — resolveDescriptor", pattern: /\bresolveDescriptor\b/ },
    { label: "route 3 — countLegacyBody", pattern: /\bcountLegacyBody\b/ },
    { label: "route 3 — countTokens", pattern: /\bcountTokens\b/ },
    { label: "route 3 — estimateTokensBatch", pattern: /\bestimateTokensBatch\b/ },
    { label: "root — @anthropic-ai/tokenizer", pattern: /@anthropic-ai\/tokenizer/ },
    { label: "root — getTokenizer", pattern: /\bgetTokenizer\b/ },
    { label: "root — legacyTokenizer", pattern: /\blegacyTokenizer\b/ },
    { label: "root — anthropicCountTokens", pattern: /\banthropicCountTokens\b/ },
]

/** Prose. A comment naming a reach is discussion, not derivation. */
const PROSE = /^(\*|\/\/|\/\*)/

/**
 * Sites permitted to reach Claude-2, each with the reason it is not a §6 endpoint violation.
 *
 * ⚠ PER CALL, NOT PER FILE AND NOT PER REGION. Exempting a FILE would pardon every future reach
 * added to it — precisely the bypass this exists to catch, granted a blanket amnesty. A region
 * sanction is barely better: it pardons whatever the sanctioned function is *currently written to
 * do*, so it cannot distinguish the reason a site was sanctioned from what the site now says. The
 * sanction is therefore the RELATIONSHIP: which file, reaching Claude-2 by which exact expression.
 *
 * `text` is the required trimmed text of the line. A sanctioned line that MOVES stays pardoned —
 * position is not the contract. A sanctioned line that CHANGES stops matching, which flags the new
 * text as unclassified and simultaneously fails the one-live-site assertion for the stale entry.
 */
type Sanction = {
    readonly id: string
    readonly file: string
    readonly text: string
    /** How many live sites this exact text has in that file. Defaults to 1. */
    readonly sites?: number
    readonly reason: string
}

const SANCTIONED: ReadonlyArray<Sanction> = [
    // ── THE PRIMITIVE ITSELF — the root all three routes descend from ───────────────────────
    {
        id: "root/dependency-binding",
        file: "accounting/legacy-body-counter.ts",
        text: 'import { getTokenizer } from "@anthropic-ai/tokenizer"',
        reason: "THE ONE PLACE the raw Claude-2 tokenizer enters `lib/`. A second import of this package anywhere else is a new dependency on the incumbent arithmetic and must be argued, not absorbed.",
    },
    {
        id: "root/instance-slot",
        file: "accounting/legacy-body-counter.ts",
        text: "let legacyTokenizer: ReturnType<typeof getTokenizer> | undefined",
        reason: "CP-ctx-069's module-private slot for the ONE reused instance. A declaration: it constructs and counts nothing, and is not exported, so no other module can reach the instance through it.",
    },
    {
        id: "root/primitive-declaration",
        file: "accounting/legacy-body-counter.ts",
        text: "export function countLegacyBody(text: string): number {",
        reason: "the primitive's own declaration. Not a reach — the thing reached.",
    },
    {
        id: "root/primitive-body",
        file: "accounting/legacy-body-counter.ts",
        text: 'return (legacyTokenizer ??= getTokenizer()).encode(text.normalize("NFKC"), "all").length',
        reason: "the primitive's single call: builds the instance on the first non-empty count (CP-ctx-069), then encodes exactly as the library's `countTokens` does. §5.4 removed its hidden `length/4` fallback; the error now propagates and each path applies its own policy.",
    },
    {
        id: "root/counter-construction",
        file: "accounting/legacy-body-counter.ts",
        text: "}, countLegacyBody)",
        reason: "the primitive supplied to `createOrdinaryBodyCounter`, which is what makes `LEGACY_BODY_COUNTER` the registry's declared fallback. CP §3 EP-2 retains it for unqualified routes.",
    },
    // ── RESOLVER DECLARATIONS — the route-2 seam, defined rather than reached ────────────────
    {
        id: "seam/legacy-only-registry-resolver",
        file: "accounting/legacy-body-counter.ts",
        text: "resolveDescriptor: (descriptor: OrdinaryBodyCounterDescriptor) => ordinaryBodyCounterDescriptorsEqual(descriptor, LEGACY_BODY_COUNTER)",
        reason: "`LEGACY_ONLY_REGISTRY`'s own resolver — the standalone default for consumers with no initialized registry. A declaration of the seam, not a use of it.",
    },
    {
        id: "seam/interface-declaration",
        file: "accounting/ordinary-body-counter.ts",
        text: "resolveDescriptor(descriptor: OrdinaryBodyCounterDescriptor): OrdinaryBodyCounter | null",
        reason: "the `OrdinaryCounterRegistry` interface member. A type declaration reaches nothing.",
    },
    {
        id: "seam/registry-implementation",
        file: "accounting/registry.ts",
        text: "resolveDescriptor(descriptor: OrdinaryBodyCounterDescriptor) {",
        reason: "the production registry's implementation of that member. Resolves whatever descriptor it is given — legacy or modern — so it is the seam, not a legacy reach.",
    },
    // ── ROUTE 1 — declared-fallback SELECTION and IDENTITY naming ───────────────────────────
    {
        id: "route1/observation-first-profile-id",
        file: "messages/context-observation.ts",
        text: "const firstProfileId = registry.describeIdentity(identity) ?? registry.legacy.profileId",
        reason: "IDENTITY naming, not arithmetic: names the profile an unassociated identity would fall back to. Reads `.profileId`, never `.count`.",
    },
    {
        id: "route1/observation-legacy-id",
        file: "messages/context-observation.ts",
        text: "const legacyId = bodyCounterId(registry.legacy)",
        reason: "the legacy counter's identity TRIPLE for the observation surface. `bodyCounterId` reads descriptor fields; it counts nothing.",
    },
    {
        id: "route1/observation-declared-fallback",
        file: "messages/context-observation.ts",
        text: "counter: registry.legacy,",
        reason: "§6-LEGITIMATE SELECTION. With no accepted epoch the declared fallback IS Claude-2 (CP §3 EP-2), and `decideObservationCounter` mirrors `activeOrdinaryCounter`. §6's endpoint is scoped to a QUALIFIED MODERN route; this is the unqualified one.",
    },
    {
        id: "route1/active-counter-declared-fallback",
        file: "state/ordinary-accounting.ts",
        text: "return sessionBoundCounter(state, (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).legacy)",
        reason: "§6-LEGITIMATE SELECTION, and the sentinel's own POSITIVE CONTROL drives it: `activeOrdinaryCounter`'s no-epoch arm. A genuine legacy route must invoke legacy exactly once (CP §10.3 discriminator 1).",
    },
    {
        id: "route1/legacy-epoch-construction",
        file: "state/reading-provenance.ts",
        text: "counters.legacy,",
        reason: "builds the legacy EPOCH STRING from descriptor fields. `buildOrdinaryCounterEpoch` is pure identity construction — it never counts.",
    },
    {
        id: "route1/legacy-hold-admission",
        file: "state/reading-provenance.ts",
        text: "counter = counters.legacy",
        reason: "§5.6 row 1's legacy HOLD admission — the mechanism restoring mutation `di` breaks. The braced arm still requires `currentEpoch === null && legacyAdmission`; CP065 also retains that admitted historical epoch rather than rebuilding v3. The guard/retention control below pins this relationship separately from the exact selection line.",
    },
    // ── ROUTE 2 — descriptor resolution, profile-agnostic ───────────────────────────────────
    {
        id: "route2/epoch-resolution",
        file: "state/ordinary-accounting.ts",
        text: "? (state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY).resolveDescriptor(descriptor)",
        reason: "`resolveEpochBodyCounter` resolves whatever the ACCEPTED EPOCH names. On a qualified modern route that is the modern descriptor; it reaches Claude-2 only when the epoch itself is legacy. The throwing sentinel now wraps this seam, so a modern route resolving the legacy descriptor raises.",
    },
    {
        id: "route2/transaction-profile-resolution",
        file: "messages/overflow-currency.ts",
        text: "const resolved = state.ordinaryCounters?.resolveDescriptor(currency.profile) ?? null",
        reason: "resolves the TRANSACTION'S OWN currency profile, never the route (§5.4: 'do not reinterpret a retained modern estimate'). Reaches Claude-2 only for a transaction whose P already is legacy — §5.2 row 4's held estimate.",
    },
    {
        id: "route2/accepted-correction-profile-resolution",
        file: "host/v2/accounting.ts",
        text: "const selected = descriptor ? registry.resolveDescriptor(descriptor) :",
        reason: "revalue resolves each accepted revision delta's OWN stored body descriptor (or its primary management epoch), not the current route. The selected profile must match that stored counter, and an unavailable primary refuses; modern E is never silently recounted in legacy.",
    },
    {
        id: "route2/accepted-correction-legacy-identity",
        file: "host/v2/accounting.ts",
        text: "value.counter === registry.legacy.profileId ? registry.legacy : null",
        reason: "the descriptor-less historical correction arm selects legacy ONLY for a value that already names the legacy profile. It is not an ordinary-request second count or a fallback for a missing modern descriptor; the surrounding qualification is independently pinned below.",
    },
    // ── ROUTE 3 — registry-external, and the reason this census exists ──────────────────────
    {
        id: "route3/primitive-import",
        file: "token-utils.ts",
        text: 'import { countLegacyBody } from "./accounting/legacy-body-counter"',
        reason: "THE REGISTRY-EXTERNAL REACH ITSELF. Retained only to serve the overflow-basis counters below (§6 row 2). No instrument in the suite can observe its use, which is why this table is the guard.",
    },
    {
        id: "route3/countTokens-declaration",
        file: "token-utils.ts",
        text: "export function countTokens(text: string): number {",
        reason: "the module-level wrapper's declaration.",
    },
    {
        id: "route3/countTokens-body",
        file: "token-utils.ts",
        text: "return countLegacyBody(text)",
        reason: "the wrapper's body — the exact expression F-1 names as the forward risk if a row 3–10 producer ever calls it.",
    },
    {
        id: "route3/estimateTokensBatch-declaration",
        file: "token-utils.ts",
        text: "export function estimateTokensBatch(texts: string[]): number {",
        reason: "the batch wrapper's declaration.",
    },
    {
        id: "route3/estimateTokensBatch-body",
        file: "token-utils.ts",
        text: 'return countTokens(texts.join(" "))',
        reason: "the batch wrapper's body.",
    },
    {
        id: "route3/overflow-basis-claude2",
        file: "token-utils.ts",
        text: 'return { count: countTokens, countBatch: estimateTokensBatch, kind: "claude2" }',
        sites: 2,
        reason: "§6 ROW 2, RETAINED BY DESIGN — the overflow projection basis. Two sites, identical text: `resolveOverflowTokenCounter`'s unqualified arm and `overflowCounterForKind`'s parse of a stored `claude2` kind. CP §5.4 keeps both for unqualified/unavailable routes and for honouring a retained incumbent kind. NOT rows 3–10.",
    },
    {
        id: "route3/overflow-basis-scaled-count",
        file: "token-utils.ts",
        text: "count: (text) => Math.ceil(countTokens(text) * factor),",
        sites: 2,
        reason: "§6 row 2's `claude2x<factor>` arm, in the same two functions. The ×1.35 correction applies to an ADDITION/REMOVAL against a Claude-2 basis; §5.2 row 4's held estimate takes the UNSCALED form instead.",
    },
    {
        id: "route3/overflow-basis-scaled-batch",
        file: "token-utils.ts",
        text: "countBatch: (texts) => Math.ceil(estimateTokensBatch(texts) * factor),",
        sites: 2,
        reason: "the batch half of the same two `claude2x<factor>` counters.",
    },
    {
        id: "route3/dormant-distillation-import",
        file: "ui/utils.ts",
        text: 'import { countTokens } from "../token-utils"',
        reason: "DORMANT, per §6's 'Not additional tokenizer passes': `countDistillationTokens` is unreached on the production notification path — `tools/prune.ts` supplies `undefined`. §6 says leave it dormant rather than bundling unrelated cleanup, so it is sanctioned as dormant rather than deleted. A DEAD entry is not a sanctioned one: `countToolTokens` and its dead `inject.ts` import were deleted in this round rather than listed here.",
    },
    {
        id: "route3/dormant-distillation-call",
        file: "ui/utils.ts",
        text: 'return countTokens(distillation.join("\\n"))',
        reason: "the dormant call itself. If it ever becomes live it prices a body in Claude-2 regardless of the session's selected profile, so it stays visible here rather than being exempted by file.",
    },
]

function isReach(line: string): boolean {
    const trimmed = line.trimStart()
    if (PROSE.test(trimmed)) return false
    return CLAUDE2_REACHES.some((reach) => reach.pattern.test(line))
}

/**
 * The table is a PARAMETER, not a closure capture, so the removal control below can pass a
 * genuinely reduced table through the identical classifier rather than simulating one.
 */
function governingSanction(
    file: string,
    line: string,
    table: ReadonlyArray<Sanction> = SANCTIONED,
): Sanction | null {
    const normalizedFile = normalizePath(file)
    const trimmed = line.trim()
    for (const site of table) {
        if (!normalizedFile.endsWith(normalizePath(site.file))) continue
        if (trimmed === site.text) return site
    }
    return null
}

/** Reported relative to the package root, so a failure is readable rather than 120 columns of prefix. */
function displayPath(file: string): string {
    const normalized = normalizePath(file)
    const index = normalized.lastIndexOf("/lib/")
    return index === -1 ? normalized : normalized.slice(index + 1)
}

function censusLib(table: ReadonlyArray<Sanction> = SANCTIONED) {
    const reaches: {
        file: string
        line: number
        text: string
        sanction: string | null
    }[] = []
    for (const file of sourceFiles(LIB)) {
        const lines = readFileSync(file, "utf8").split(/\r?\n/)
        lines.forEach((line, index) => {
            if (!isReach(line)) return
            reaches.push({
                file: displayPath(file),
                line: index + 1,
                text: line.trim(),
                sanction: governingSanction(file, line, table)?.id ?? null,
            })
        })
    }
    return reaches
}

describe("CP-ctx-058 L6 fixes — every reach to Claude-2 in lib/ is enumerated (audit F-1)", () => {
    it("no site in lib/ reaches Claude-2 arithmetic outside the sanctioned set", () => {
        // ── POSITIVE CONTROL ON THE HARVEST, BEFORE ANY CLASSIFICATION ──────────────────────
        // A census that reads nothing classifies nothing and passes. The walk is asserted to have
        // reached a real corpus first, so everything below is a statement about `lib/` rather than
        // about an empty list. This is the stage CP-ctx-052's guard left uncontrolled.
        const files = sourceFiles(LIB)
        assert.ok(files.length > 50, `HARVEST CONTROL: the walk found only ${files.length} lib/ files`)

        const reaches = censusLib()
        const inLegacyCounter = reaches.filter((r) =>
            r.file.endsWith("accounting/legacy-body-counter.ts"),
        )
        const inTokenUtils = reaches.filter((r) => r.file.endsWith("token-utils.ts"))
        assert.ok(
            inLegacyCounter.length >= 3,
            `HARVEST CONTROL: expected the primitive's own module to be found, got ${inLegacyCounter.length}`,
        )
        assert.ok(
            inTokenUtils.length >= 4,
            `HARVEST CONTROL: expected the registry-external wrappers to be found, got ${inTokenUtils.length}`,
        )

        // ── THE CLAIM ──────────────────────────────────────────────────────────────────────
        const unclassified = reaches.filter((r) => r.sanction === null)
        assert.deepEqual(
            unclassified.map((r) => `${r.file}:${r.line} — ${r.text}`),
            [],
            "a site outside the enumerated set reaches Claude-2 arithmetic: either it belongs in the table with its warrant, or it is §6's endpoint breaking",
        )

        // ── EVERY SANCTION GOVERNS EXACTLY THE SITES IT DECLARES ───────────────────────────
        // Three entries declare `sites: 2` because their text is genuinely identical in two
        // functions (`resolveOverflowTokenCounter` and `overflowCounterForKind` are the same two
        // arms twice over). Declaring the multiplicity keeps the drift property intact in BOTH
        // directions: a third copy appearing, or one of the two disappearing, fails here.
        assert.deepEqual(
            SANCTIONED.map((site) => [site.id, reaches.filter((r) => r.sanction === site.id).length]),
            SANCTIONED.map((site) => [site.id, site.sites ?? 1]),
            "each sanctioned relationship governs exactly the number of live reaches it declares",
        )
    })

    it("CLASSIFIER CONTROL — an unsanctioned reach IS flagged, on every route", () => {
        // The other half of the census. Without this, "no unclassified reaches" could equally mean
        // the predicate cannot recognise a reach at all. Synthetic lines, through the same two
        // functions the census uses — one per route, because a predicate can be blind to one route
        // while working on another, which is precisely the defect F-1 found in the sentinel.
        const syntheticProducer = "lib/state/post-management-baseline.ts"
        for (const [route, line] of [
            ["route 1", "    void state.ordinaryCounters.legacy.count(text)"],
            ["route 2", "    const c = registry.resolveDescriptor(legacyDescriptor)"],
            ["route 3", "    void countTokens(body)"],
            ["route 3 (batch)", "    void estimateTokensBatch(bodies)"],
            ["route 3 (primitive)", "    void countLegacyBody(body)"],
            ["root", '    import { countTokens } from "@anthropic-ai/tokenizer"'],
            ["root (CP-ctx-069 binding)", '    import { getTokenizer } from "@anthropic-ai/tokenizer"'],
            ["root (construction)", "    const tokenizer = getTokenizer()"],
            ["root (kept instance)", '    void legacyTokenizer?.encode(body, "all")'],
        ] as const) {
            assert.equal(isReach(line), true, `${route}: the predicate recognises the reach`)
            assert.equal(
                governingSanction(syntheticProducer, line),
                null,
                `${route}: and the classifier refuses to pardon it in a producer module`,
            )
        }
    })

    it("legacy HOLD selection remains guarded and retains the admitted historical epoch", () => {
        const lines = readFileSync(join(LIB, "state", "reading-provenance.ts"), "utf8")
            .split(/\r?\n/).map((line) => line.trim())
        const index = lines.indexOf("counter = counters.legacy")
        assert.ok(index > 0, "HARVEST CONTROL: the sanctioned selection is present")
        const expected = [
            "else if (currentEpoch === null && legacyAdmission) {",
            "counter = counters.legacy",
            "admittedLegacyEpoch = legacyEpoch",
        ]
        const historicalAdmission = (context: readonly string[]): boolean =>
            context.length === expected.length &&
            context.every((line, position) => line === expected[position])
        assert.equal(historicalAdmission(lines.slice(index - 1, index + 2)), true,
            "the actual source qualifies the legacy selection and carries its epoch")
        for (const context of [
            ["else if (legacyAdmission) {", expected[1], expected[2]],
            ["else if (currentEpoch === null) {", expected[1], expected[2]],
            [expected[0], expected[1], "admittedLegacyEpoch = null"],
        ]) {
            assert.equal(historicalAdmission(context), false,
                "a confusable selection cannot drop qualification or retained history")
        }
    })

    it("accepted correction resolves only its own counter and refuses unavailable primary E", () => {
        const lines = readFileSync(join(LIB, "host", "v2", "accounting.ts"), "utf8")
            .split(/\r?\n/).map((line) => line.trim())
        const expected = [
            "if (descriptor) await registry.prepareDescriptor(descriptor)",
            "const selected = descriptor ? registry.resolveDescriptor(descriptor) :",
            "value.counter === registry.legacy.profileId ? registry.legacy : null",
            "const counter = selected && selected.profileId === value.counter ? { kind: selected.profileId,",
            "count: (text: string) => selected.count(text), countBatch: (texts: string[]) => selected.countBatch(texts) } :",
            '!descriptor ? overflowCounterForKind(value.counter ?? "") : null',
            'if (!counter && index === 0) throw new Error("ICM ordinary body counter for the accepted epoch is unavailable")',
        ]
        const qualifies = (context: readonly string[]) => context.length === expected.length &&
            context.every((line, index) => line === expected[index])
        const index = lines.indexOf(expected[0])
        assert.ok(index >= 0, "the actual correction producer is harvested")
        assert.equal(qualifies(lines.slice(index, index + expected.length)), true)
        for (const [position, replacement] of [
            [2, "registry.legacy"],
            [3, "const counter = selected ? { kind: selected.profileId,"],
            [5, 'overflowCounterForKind(value.counter ?? "")'],
            [6, "if (!counter) continue"],
        ] as const) {
            const changed = [...expected]
            changed[position] = replacement
            assert.equal(qualifies(changed), false, "a confusable correction cannot drop qualification or primary refusal")
        }
        for (const site of SANCTIONED.filter((site) => site.id.startsWith("route2/accepted-correction-"))) {
            assert.equal(governingSanction(`lib/${site.file}`, `${site.text} /* altered */`), null)
        }
    })

    it("CLASSIFIER CONTROL — prose and near-miss identifiers are NOT reaches", () => {
        // The inverse control. Over-matching would make the census fire on its own documentation
        // and on unrelated fields that share a prefix — which is how a guard gets weakened into
        // uselessness by the first person who has to silence it.
        assert.equal(isReach(" * `countTokens` is the registry-external wrapper"), false)
        assert.equal(isReach("    // resolveDescriptor(legacy) would be wrong here"), false)
        assert.equal(isReach("/* countLegacyBody is retained for unqualified routes */"), false)
        // ⚠ THE PREFIX FAMILY, and it is the reason the patterns are word-bounded rather than
        // substrings. These are live, unrelated fields; a `.legacy` substring rule would flag every
        // one of them and the table would fill with pardons for things that reach nothing.
        assert.equal(isReach("    const label = op.legacyPath"), false)
        assert.equal(isReach("    legacyCompressedMessageIds: legacyOmitFloor(state),"), false)
        assert.equal(isReach("    const n = summary.legacyTokens ?? 0"), false)
        // CP-ctx-069's two root patterns are word-bounded the same way.
        assert.equal(isReach("    const t = getTokenizerFor(model)"), false)
        assert.equal(isReach("    const ready = legacyTokenizerReady"), false)
        // And the case-sensitivity that makes `anthropicCountTokens` its own pattern rather than a
        // `countTokens` match: no word boundary before a capital `C`.
        assert.equal(/\bcountTokens\b/.test("anthropicCountTokens(text)"), false)
        assert.equal(isReach("    return anthropicCountTokens(text)"), true)
    })

    it("REMOVAL CONTROL — deleting a sanction unclassifies the site it governed", () => {
        // ⚠ THE CONTROL THAT PROVES THE TABLE IS LOAD-BEARING RATHER THAN DECORATIVE. The census
        // above passes; that is consistent with the table doing real work AND with the classifier
        // pardoning everything for some unrelated reason. This removes one entry and re-runs the
        // IDENTICAL census over the IDENTICAL corpus: exactly the site it governed must become
        // unclassified, and nothing else may move.
        for (const victim of ["route3/countTokens-body", "route2/accepted-correction-profile-resolution", "route2/accepted-correction-legacy-identity"]) {
            const governed = SANCTIONED.find((s) => s.id === victim)
            assert.ok(governed, "PREMISE: the entry under test is in the table")

            const withVictim = censusLib()
            const without = censusLib(SANCTIONED.filter((s) => s.id !== victim))

            assert.equal(
                withVictim.filter((r) => r.sanction === null).length,
                0,
                "PREMISE: the full table classifies everything, so the delta below is the removal's",
            )
            const orphaned = without.filter((r) => r.sanction === null)
            assert.deepEqual(
                orphaned.map((r) => r.text),
                [governed.text],
                "removing a sanction must orphan exactly its own site — no more, and not none",
            )
        }
    })
})
