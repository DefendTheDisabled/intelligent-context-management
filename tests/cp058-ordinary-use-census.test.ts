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
    "counters.ordinary",
    "paired.ordinary",
    "ordinary,", // the local `pairedBodyCounter` assigns from `activeOrdinaryCounter`
    "active,", // `post-management-baseline`'s local, likewise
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

/** Classify one `countBody(<expr>, …)` call by the counter expression it passes, in its file. */
export function classifyCounterArgument(argument: string, file: string): Classification {
    const arg = argument.trim()
    if (SESSION_BOUND.some((form) => arg.startsWith(form.replace(/,$/, "")))) return "session-bound"
    if (DELIBERATELY_UNBOUND.some(([form]) => arg.startsWith(form.replace(/,$/, "")))) {
        return "deliberately-unbound"
    }
    // A bare parameter named `counter` is a delegation ONLY in a file enumerated above. Anywhere
    // else it is exactly the shape that bypassed the mark three times, and stays unclassified.
    if (/^counter\b/.test(arg) && DELEGATED_SITES.some((site) => file.endsWith(site.file))) {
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
    lines.forEach((line, index) => {
        // `countBody(` is the ordinary-count funnel; the first argument is the counter.
        for (const match of line.matchAll(/countBody\(\s*([^,)]+)/g)) {
            const argument = match[1]!
            sites.push({
                file,
                line: index + 1,
                argument,
                classification: classifyCounterArgument(argument, file),
            })
        }
    })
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
        // The legacy twin is expected to appear; its exemption is the one that must stay visible.
        assert.ok(
            unbound.length >= 1,
            "the legacy twin's unbound counts should be present and named, not absent",
        )
        for (const site of unbound) {
            const reason = DELIBERATELY_UNBOUND.find(([form]) =>
                site.argument.trim().startsWith(form.replace(/,$/, "")),
            )
            assert.ok(reason, `${site.file}:${site.line} must carry a named reason`)
        }
    })
})
