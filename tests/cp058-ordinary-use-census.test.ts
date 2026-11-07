/**
 * CP-ctx-058 L4 fixes 4 — THE SOURCE CENSUS.
 *
 * Three landings placed the ordinary-use mark at a call site, and three times a producer reached
 * around it: `countBody` (session-less, R3), then `pairedBodyCounter().count()` — which
 * `post-management-baseline` and `execute` bypass by resolving a counter and calling `countBody`
 * themselves. Marking per site cannot be completed by inspection, because every NEW producer is a
 * fresh chance to miss one, and the misses are invisible until a disclosure silently fails.
 *
 * The mark now rides on the object a session obtains (`sessionBoundCounter`), so any
 * `countBody(counter, …)` marks by construction. What remains checkable — and what this census
 * checks — is that no ordinary count in `lib/` reaches a counter by a route that BYPASSES that
 * binding.
 *
 * ⚠ IT HAS A POSITIVE CONTROL, deliberately. A census that classifies everything it happens to
 * find will also pass on a corpus it fails to read, an expression shape it does not recognise, or
 * a regex that silently matches nothing — which is exactly how this session's mutation harness,
 * its own negative control, and a `!string` coercion each reported success while examining
 * nothing. The control feeds a deliberately UNBOUND call through the same classifier and requires
 * it to be flagged, so "no unclassified sites" means the classifier can still find one.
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

/**
 * Expressions that yield a SESSION-BOUND counter. Each is either a binding function or a local
 * that this project assigns from one; `sessionBoundCounter` wraps at the resolution point, so a
 * count through any of these marks the session by construction.
 */
const SESSION_BOUND = [
    "activeOrdinaryCounter(",
    "resolveEpochBodyCounter(",
    "sessionBoundCounter(",
    "selectedBodyCounter(",
    "counters.ordinary",
    // CP-ctx-058 L6b — `paired.ordinary` and `ordinary,` REMOVED WITH `pairedBodyCounter`. Both
    // named locals that only existed on the twin's helper. Their successor local is recognised
    // structurally by `governingLocalBinding` rather than by name; see the note there for why
    // adding the new name here instead would have blinded this census.
    "active,", // `post-management-baseline`'s local, assigned from a binding call
    "decision.counter", // `CounterDecision.counter`, resolved through the same path
    "basis.counter",
]

/**
 * Counters that are DELIBERATELY unbound, each named with why. The legacy twin is the important
 * one: it is a discarded counterpart, not the operative basis (it survives until L6), so counting
 * with it must NOT be disclosed as the basis that shaped the user's numbers.
 */
const DELIBERATELY_UNBOUND: ReadonlyArray<readonly [string, string]> = [
    ["counters.legacy", "the discarded legacy twin — not the operative basis"],
    ["legacy,", "the discarded legacy twin — not the operative basis"],
    ["state.ordinaryCounters.legacy", "the discarded legacy twin — not the operative basis"],
    ["LEGACY_BODY_COUNTER", "the legacy counter by name, in legacy-path arithmetic"],
    ["registry.legacy", "the registry's legacy counter, resolved without a session"],
]

/**
 * Sites that take a counter as a PARAMETER and merely delegate. Whether they mark depends on what
 * their caller passes, so the binding question belongs at the call site, not here.
 *
 * ⚠ ENUMERATED PER SITE, NOT PER EXPRESSION SHAPE. Adding a bare `counter` to the recognised forms
 * would exempt every future site that resolves a counter some other way and happens to name the
 * local `counter` — which is precisely the bypass class this census exists to catch, granted a
 * blanket pardon. Listing the exact file, line-anchor and reason keeps the exemption small and
 * visible: a NEW delegation point is unclassified until someone justifies it here.
 */
const DELEGATED_SITES: ReadonlyArray<{ file: string; anchor: string; reason: string }> = [
    {
        file: "state\\ordinary-accounting.ts",
        anchor: "export function countBody",
        reason: "the funnel's own declaration, not a call",
    },
    {
        file: "state\\ordinary-accounting.ts",
        anchor: "sessionBoundCounter",
        reason: "the binding's own delegation: it marks, then counts with the underlying counter",
    },
    {
        file: "state\\ordinary-accounting.ts",
        anchor: "export function memoBodyCount",
        reason: "cost fix S3c's memo funnel: it counts through countBody with the caller's (bound) counter and marks a hit itself",
    },
    {
        file: "state\\post-management-baseline.ts",
        anchor: "counter: OrdinaryBodyCounter",
        reason: "helper parameter; its caller resolves through `activeOrdinaryCounter`",
    },
    {
        file: "tools\\compress.ts",
        anchor: "counter: OrdinaryBodyCounter",
        reason: "helper parameter; its caller passes `counters.ordinary`, which is bound",
    },
]

type Classification =
    | "session-bound"
    | "deliberately-unbound"
    | "delegated-parameter"
    | "UNCLASSIFIED"

/**
 * CP-ctx-058 L5a — path spelling is NORMALIZED on both sides.
 *
 * `DELEGATED_SITES` spells its files with backslashes and `sourceFiles` builds with `join`, so on a
 * POSIX checkout `file.endsWith(site.file)` matched nothing and every delegation silently became
 * UNCLASSIFIED — a census that fails loudly on one platform and not the other is not a census.
 */
function normalizePath(path: string): string {
    return path.replace(/\\/g, "/")
}

/** A line that OPENS a new function region, so walking back past it has left the anchor's scope. */
const FUNCTION_DECLARATION = /^\s*(?:export\s+)?(?:async\s+)?function\s/

/**
 * CP-ctx-058 L5a — THE EXEMPTION IS PER RECORDED SITE, not per file.
 *
 * `DELEGATED_SITES` already documents a file AND an anchor, and the anchor was being discarded:
 * any bare `counter` anywhere in a listed file inherited the pardon, so a NEW bypass added to
 * `tools/compress.ts` — a file listed for one helper — would have been classified as delegation.
 * That is the blanket pardon the enumeration's own comment forbids, granted by the classifier.
 *
 * "Governs" is approximated structurally rather than by parsing: walk back from the call to the
 * nearest line carrying the anchor, and stop at the first line that OPENS a different function.
 * The anchor is checked before the stop so a single-line signature — which carries both — still
 * matches, which is also the `export function countBody` declaration's own case.
 */
function governingDelegatedSite(
    file: string,
    lines: readonly string[],
    lineIndex: number,
): (typeof DELEGATED_SITES)[number] | null {
    const normalizedFile = normalizePath(file)
    for (const site of DELEGATED_SITES) {
        if (!normalizedFile.endsWith(normalizePath(site.file))) continue
        for (let i = lineIndex; i >= 0; i--) {
            const line = lines[i]!
            if (line.includes(site.anchor)) return site
            if (i < lineIndex && FUNCTION_DECLARATION.test(line)) break
        }
    }
    return null
}

/** The calls that RESOLVE a session-bound counter. A local assigned from one of these is bound. */
const BINDING_CALLS = [
    "activeOrdinaryCounter(",
    "resolveEpochBodyCounter(",
    "sessionBoundCounter(",
    "selectedBodyCounter(",
]

/**
 * CP-ctx-058 L6b — A LOCAL ASSIGNED FROM A BINDING CALL, RECOGNISED STRUCTURALLY.
 *
 * `pairedBodyCounter` retired, and with it the two comma-suffixed locals `SESSION_BOUND` recorded
 * by name (`ordinary,`, `paired.ordinary`). Its successor `selectedBodyCounter(state)` is assigned
 * to a local named `counter` at thirteen sites, which the classifier then read as UNCLASSIFIED.
 *
 * ⚠ THE OBVIOUS FIX IS THE WRONG ONE. Adding a bare `counter` to `SESSION_BOUND` would classify
 * EVERY bare `counter` in `lib/` as bound, because `SESSION_BOUND` is tested first — short-
 * circuiting the delegated-parameter rule immediately below, whose entire purpose is that a bare
 * parameter named `counter` is pardoned ONLY where a recorded site's anchor governs. That is the
 * blanket pardon L5a removed, and `counter` is precisely the name that bypassed the mark three
 * times. It would have turned this census green by blinding it.
 *
 * So the binding is established the same way delegation is: walk back from the call to the
 * nearest assignment TO THAT IDENTIFIER, and require it to come from a binding call. Walking
 * stops at the first line opening a different function, and an assignment from anything else
 * returns false rather than continuing — a local rebound from `registry.legacy` must NOT inherit
 * a binding recorded further up. `??=` is matched beside `=` because the lazy resolution in
 * `certified-closure-valuation` uses it.
 */
function governingLocalBinding(
    lines: readonly string[],
    lineIndex: number,
    name: string,
): boolean {
    if (!/^[\w$]+$/.test(name)) return false
    const assignment = new RegExp(`\\b${name}\\s*(?:\\?\\?=|=)[^=]`)
    for (let i = lineIndex; i >= 0; i--) {
        const line = lines[i]!
        if (assignment.test(line)) {
            return BINDING_CALLS.some((call) => line.includes(call))
        }
        if (i < lineIndex && FUNCTION_DECLARATION.test(line)) break
    }
    return false
}

/** Classify one `countBody(<expr>, …)` call by the counter expression it passes, at its own site. */
export function classifyCounterArgument(
    argument: string,
    file: string,
    lines: readonly string[] = [],
    lineIndex = 0,
): Classification {
    const arg = argument.trim()
    // CP-ctx-058 L5a fixes — THE RECORDED FORM MUST END AT AN IDENTIFIER BOUNDARY.
    //
    // `startsWith` alone classified by PREFIX, so a new binding named `ordinaryOverride` or
    // `legacyTwinForDiagnostics` inherited the exemption recorded for `ordinary` / `legacy`: the
    // census reported a form it had never recorded as a known, deliberate one.
    //
    // ⚠ NOT an exact-identifier comparison, which is the fix that looks right and is not. The
    // recorded forms are deliberately heterogeneous — call prefixes (`activeOrdinaryCounter(`),
    // member expressions (`counters.ordinary`), and comma-suffixed locals (`ordinary,`) — so
    // extracting a leading identifier and comparing it whole would match almost NOTHING and turn
    // every legitimately classified site UNCLASSIFIED.
    //
    // So the boundary is required only where the form ENDS in an identifier character. A form
    // ending in `(` or `.` already delimits itself, and `arg` never contains a comma or `)`
    // because the census regex excludes both.
    const matchesForm = (form: string) => {
        const name = form.replace(/,$/, "")
        if (!arg.startsWith(name)) return false
        if (!/[\w$]$/.test(name)) return true
        const next = arg.charAt(name.length)
        return next === "" || !/[\w$]/.test(next)
    }
    if (SESSION_BOUND.some(matchesForm)) return "session-bound"
    if (DELIBERATELY_UNBOUND.some(([form]) => matchesForm(form))) {
        return "deliberately-unbound"
    }
    // Checked AFTER the recorded forms and BEFORE the delegated-parameter rule: a local whose own
    // assignment comes from a binding call is bound wherever it sits, but it must not pre-empt an
    // explicitly recorded exemption, and it must not pardon a bare parameter that has no
    // governing assignment at all.
    if (governingLocalBinding(lines, lineIndex, arg)) return "session-bound"
    // A bare parameter named `counter` is a delegation ONLY where a RECORDED site's anchor still
    // governs. Anywhere else it is exactly the shape that bypassed the mark three times, and stays
    // unclassified.
    if (/^counter\b/.test(arg) && governingDelegatedSite(file, lines, lineIndex) !== null) {
        return "delegated-parameter"
    }
    return "UNCLASSIFIED"
}

interface Site {
    readonly file: string
    readonly line: number
    readonly argument: string
    readonly classification: Classification
}

function censusOf(text: string, file: string): Site[] {
    const sites: Site[] = []
    const lines = text.split(/\r?\n/)
    // CP-ctx-058 L5a — MATCHED OVER THE WHOLE TEXT, not line by line. Prettier wraps a call whose
    // arguments do not fit, so `countBody(\n    counter,\n    text,\n)` is an ordinary shape in this
    // corpus — and a per-line scan cannot see it, because the counter argument is not on the line
    // the call opens. Every wrapped ordinary count was therefore invisible to the census that
    // exists to find exactly one thing: a count that bypasses the session binding.
    for (const match of text.matchAll(/countBody\(\s*([^,)]+)/g)) {
        const argument = match[1]!
        // The call's own line, derived from the match offset rather than tracked by the scan.
        const lineIndex = text.slice(0, match.index).split(/\r?\n/).length - 1
        // A CENSUS OF CALLS DOES NOT COUNT PROSE. Widening the scan to the whole text made the
        // docblocks visible, and this corpus documents `countBody(counter, …)` in comments — two
        // of them inside `sessionBoundCounter`'s own explanation of the binding. The former
        // file-level pardon hid that; a site-level one must not turn documentation into a finding.
        // Narrow on purpose: only the three comment openers this corpus actually uses.
        if (/^\s*(?:\*|\/\/|\/\*)/.test(lines[lineIndex] ?? "")) continue
        sites.push({
            file,
            line: lineIndex + 1,
            argument,
            classification: classifyCounterArgument(argument, file, lines, lineIndex),
        })
    }
    return sites
}

describe("CP-058 L4 fixes 4 — ordinary-use source census", () => {
    const files = sourceFiles(LIB)
    const sites = files.flatMap((file) =>
        censusOf(readFileSync(file, "utf8"), file.slice(LIB.length + 1)),
    )

    it("PREMISE: the census actually read the corpus and found ordinary counts", () => {
        // Without this, every assertion below is satisfied by reading nothing at all.
        assert.ok(files.length > 20, `expected a real lib/ corpus, saw ${files.length} files`)
        assert.ok(sites.length >= 5, `expected several countBody sites, saw ${sites.length}`)
    })

    it("⚠ POSITIVE CONTROL: a deliberately UNBOUND call is flagged", () => {
        // Fed through the same classifier the census uses. If this stops failing, the census can
        // no longer detect the thing it exists to detect, and its silence means nothing.
        const fixture = `const n = countBody(someDetachedCounter, text)`
        const flagged = censusOf(fixture, "fixture.ts")
        assert.equal(flagged.length, 1, "the fixture's call must be seen at all")
        assert.equal(
            flagged[0]!.classification,
            "UNCLASSIFIED",
            "an unrecognised counter expression must be flagged, not silently accepted",
        )
    })

    it("⚠ POSITIVE CONTROL 2: a bare `counter` in an UNLISTED file is still flagged", () => {
        // The delegation exemption is per-site by design. This is the control that keeps it so: if
        // it ever stops failing, the exemption has widened into a blanket pardon for the exact
        // shape that bypassed the mark three times.
        const flagged = censusOf(`return countBody(counter, contents)`, "tools\\some-new-tool.ts")
        assert.equal(flagged.length, 1)
        assert.equal(
            flagged[0]!.classification,
            "UNCLASSIFIED",
            "a new delegation point must be justified in DELEGATED_SITES, not assumed",
        )
    })

    it("⚠ POSITIVE CONTROL 3: a bare `counter` OUTSIDE the anchor's region is flagged", () => {
        // The per-site fix's own discriminator. The file IS listed (`tools/compress.ts` carries a
        // `counter: OrdinaryBodyCounter` helper), but this call sits in a DIFFERENT function — the
        // shape a file-level exemption pardoned and a site-level one must not.
        const fixture = [
            "function helper(counter: OrdinaryBodyCounter, text: string) {",
            "    return countBody(counter, text)",
            "}",
            "export function somethingNew(counter: OrdinaryBodyCounter) {",
            "    return 1",
            "}",
            "function laterBypass() {",
            "    const counter = detachedCounter()",
            "    return countBody(counter, text)",
            "}",
        ].join("\n")
        const flagged = censusOf(fixture, "tools\\compress.ts")
        assert.equal(flagged.length, 2, "both countBody calls must be seen")
        assert.equal(
            flagged[0]!.classification,
            "delegated-parameter",
            "the governed helper call keeps its recorded exemption",
        )
        assert.equal(
            flagged[1]!.classification,
            "UNCLASSIFIED",
            "a call in a later function does not inherit another site's exemption",
        )
    })

    it("⚠ POSITIVE CONTROL 4: a REAL call on a non-comment line is still counted", () => {
        // The comment skip's own control. If this stops passing, the skip has widened past prose
        // and the census is silent because it reads nothing — the exact degeneracy it guards.
        const withProse = ["/**", " * calls countBody(counter, text) internally.", " */", "const n = countBody(detached, text)"].join("\n")
        const seen = censusOf(withProse, "tools\\some-new-tool.ts")
        assert.equal(seen.length, 1, "the prose mention is skipped and the real call is not")
        assert.equal(seen[0]!.line, 4)
        assert.equal(seen[0]!.classification, "UNCLASSIFIED")
    })

    it("⚠ PREMISE: a WRAPPED call is seen, and a POSIX-spelled file still classifies", () => {
        // Two instrument premises, asserted rather than assumed. A per-line scan returns 0 for the
        // first and a backslash-only path comparison returns UNCLASSIFIED for the second — in both
        // cases the census reports cleanly while examining nothing.
        const wrapped = censusOf(
            "function helper(\n    counter: OrdinaryBodyCounter,\n) {\n    return countBody(\n        counter,\n        contents,\n    )\n}",
            "state/post-management-baseline.ts",
        )
        assert.equal(wrapped.length, 1, "a prettier-wrapped countBody call must be seen at all")
        assert.equal(wrapped[0]!.argument.trim(), "counter")
        assert.equal(
            wrapped[0]!.classification,
            "delegated-parameter",
            "a POSIX-spelled listed file must still match its recorded site",
        )
    })

    it("every ordinary count in lib/ is session-bound or deliberately unbound", () => {
        const unclassified = sites.filter((s) => s.classification === "UNCLASSIFIED")
        assert.deepEqual(
            unclassified.map((s) => `${s.file}:${s.line} countBody(${s.argument.trim()}`),
            [],
            "an ordinary count reaches its counter by a route that bypasses the session binding",
        )
    })

    it("records the census, so a later reader sees WHICH sites are unbound and why", () => {
        const unbound = sites.filter((s) => s.classification === "deliberately-unbound")
        // CP-ctx-058 L6b — THE CATEGORY IS NOW EMPTY, and the assertion inverts to say so.
        //
        // It previously required at least one: the twin's own unbound counts, whose exemption had
        // to stay visible precisely because counting with a discarded counterpart must never be
        // disclosed as the basis that shaped the user's numbers. §5.5 removes those call sites, so
        // EVERY ordinary count in `lib/` now reaches its counter through the session binding. That
        // is a strengthening, and pinning it at zero is what stops a future unbound count from
        // being waved through by a category that no longer has a reason to be occupied.
        //
        // ⚠ ZERO IS ONLY A RESULT IF THE CLASSIFIER CAN STILL RETURN NON-ZERO. An empty category
        // and a classifier that has forgotten the shape are the same observation from here, so the
        // recorded forms stay in `DELIBERATELY_UNBOUND` and the control below feeds one through
        // the real classifier and requires it to be named. Without that, this leaf would pass on a
        // census that had stopped looking.
        assert.deepEqual(
            unbound.map((s) => `${s.file}:${s.line} countBody(${s.argument.trim()}`),
            [],
            "no lib/ site counts with a deliberately unbound counter after the twin's removal",
        )
        const control = censusOf(
            "const n = countBody(counters.legacy, text)",
            "state\\ordinary-accounting.ts",
        )
        assert.equal(control.length, 1, "PREMISE: the control's call is seen at all")
        assert.equal(
            control[0]!.classification,
            "deliberately-unbound",
            "the classifier must still RECOGNISE an unbound legacy count, or the zero above is vacuous",
        )
        for (const site of unbound) {
            const reason = DELIBERATELY_UNBOUND.find(([form]) =>
                site.argument.trim().startsWith(form.replace(/,$/, "")),
            )
            assert.ok(reason, `${site.file}:${site.line} must carry a named reason`)
        }
    })
})
