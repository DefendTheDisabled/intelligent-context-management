/**
 * CP-ctx-056 §6 item 7 — discrimination measurement, NOT a shipped check.
 *
 * For each repair: restore the PRE-FIX branch, run the full suite, and record two numbers —
 * how many of THIS CP's new cases the restoration breaks (must be >= 1, or the new case does
 * not discriminate) and how many PRE-EXISTING tests it kills (a claim about the suite, not
 * about the fix; zero is itself the useful finding).
 *
 * Run: node scripts/cp056-mutation-survival.mjs
 * Restores every file it touches, including on failure.
 */
import { execSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"

// EVERY CP-056 test file, not just the first one.
//
// `preExisting = whole.fail - mine.fail` is only an authorship split if `mine` covers all of
// this CP's OWN cases. While this lane named one file, the cases D later added in
// `cp056-r1-real-paths.test.ts` fell outside it, so a mutation they caught was subtracted as
// somebody else's test and reported as `pre-existing=1`. The count was right about the suite
// and wrong about who wrote the case — an attribution error, not a discrimination finding.
//
// A new CP-056 test file MUST be added here, or its cases will be silently misattributed.
const NEW_FILES = [
    "tests/cp056-validator-producer-coherence.test.ts",
    "tests/cp056-r1-real-paths.test.ts",
].join(" ")

/** Each `from` is the SHIPPED text; each `to` restores the behaviour that shipped before it. */
const mutations = [
    {
        id: "R-1",
        note: "bind no longer refuses an empty sourceTaskCallId",
        file: "lib/state/bind.ts",
        edits: [
            [`typeof evidence.witness.sourceTaskCallId !== "string" ||`, `false ||`],
            [`evidence.witness.sourceTaskCallId.length === 0`, `false`],
        ],
    },
    {
        id: "R-2",
        note: "region revisions accept any known commit kind with no identifiers, and any plain authoredKey",
        file: "lib/state/migration.ts",
        // Restores pre-fix ACCEPTANCE exactly, via one unique anchor (`const commit =
        // revision.commit` — the other two extractions in this file carry `as CommitBoundary`
        // casts). Pre-fix, a plain-record commit whose kind was in the shared set plus a
        // plain-record authoredKey passed with NO field checks; that is precisely what this
        // short-circuit reinstates. Anything it does not short-circuit falls through to the
        // shipped checks, which pre-fix would also have rejected.
        edits: [
            [
                `if (!isPlainRecord(commit)) {`,
                `if (isPlainRecord(commit) && KNOWN_COMMIT_KINDS.has(commit.kind as string) && isPlainRecord(revision.authoredKey)) continue\n            if (!isPlainRecord(commit)) {`,
            ],
        ],
    },
    {
        id: "R-3",
        note: "pre-v6 malformed summaries are silently filtered again",
        file: "lib/state/persistence.ts",
        edits: [
            [
                `if ((state.persistedVersion ?? 0) <= 5 && Object.hasOwn(state, "compressSummaries")) {`,
                `if (false && Object.hasOwn(state, "compressSummaries")) {`,
            ],
        ],
    },
    {
        id: "R-6",
        note: "a present unusable reading collapses into 'no reading' again",
        file: "lib/token-utils.ts",
        edits: [
            [
                `    if (!reading) return undefined`,
                `    if (!reading) return undefined
    if (true) { const c = (reading.info as any)?.time?.created; return typeof c === "number" && Number.isFinite(c) ? c : undefined }`,
            ],
        ],
    },
    {
        id: "R-7-nested",
        note: "the nested initControlRecord epoch permits negatives again",
        file: "lib/state/migration.ts",
        edits: [
            [
                `if (!isNonNegativeSafeInteger(record.checkpointEpoch)) {`,
                `if (typeof record.checkpointEpoch !== "number" || !Number.isSafeInteger(record.checkpointEpoch)) {`,
            ],
        ],
    },
    {
        id: "R-7-toplevel",
        note: "the top-level epoch admits any finite non-negative number again",
        file: "lib/state/output-authority-transaction-candidate.ts",
        edits: [
            [
                `if (Object.hasOwn(s, "checkpointEpoch") && !isNonNegativeSafeInteger(s.checkpointEpoch))`,
                `if (Object.hasOwn(s, "checkpointEpoch") && (typeof s.checkpointEpoch !== "number" || !Number.isFinite(s.checkpointEpoch) || (s.checkpointEpoch as number) < 0))`,
            ],
        ],
    },
    {
        id: "R-8",
        note: "the carryless-baseline discard no longer dirties the state",
        file: "lib/state/state.ts",
        edits: [[`            markPersistPending(state, "baseline-carryless-discarded")`, ``]],
    },
]

const strip = (s) => s.replace(/\u001b\[[0-9;]*m/g, "")

/**
 * The named regression each mutation MUST break. Counting failures is not enough: a mutation
 * that kills some unrelated case still reports `new >= 1` and looks like discrimination. The
 * measurement is only meaningful if the case written FOR that repair is among the dead.
 */
const EXPECTED_VICTIMS = {
    "R-1": ["naming the agent's own ref when mappings agree"],
    "R-2": ["a tool-call commit missing any identifier is refused"],
    "R-3": ["refuses a malformed summary rather than silently dropping it"],
    "R-6": ["a PRESENT reading with an unusable timestamp throws the fixed value-free error"],
    "R-7-nested": ["the NESTED epoch now refuses negatives"],
    "R-7-toplevel": ["the TOP-LEVEL epoch admits the same domain"],
    "R-8": ["discards the baseline AND marks persistence pending"],
}

/**
 * ONE READER FOR BOTH LANES, and it throws rather than returning a number it did not read.
 *
 * CORRECTION, recorded because the wrong version of it was reported: a note in the CP-057
 * harness claimed this runner emits `i`-glyph + U+FE0F and that the pattern below therefore
 * could not match. THAT WAS WRONG. A codepoint dump of real output shows U+2139 followed by a
 * plain U+0020, and this pattern matches it correctly; the PowerShell console renders the glyph
 * as `?`, which is what was misread as a second codepoint. A rendering artifact was diagnosed as
 * a data property. The defect this harness actually had is the UNCALIBRATED SECOND LANE below.
 */
function runSuite(cmd) {
    let out
    try {
        out = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 })
    } catch (error) {
        out = `${error.stdout ?? ""}${error.stderr ?? ""}`
    }
    const text = strip(out)
    const fail = /^\s*(?:\u2139\s*)?fail (\d+)\s*$/m.exec(text)
    const pass = /^\s*(?:\u2139\s*)?pass (\d+)\s*$/m.exec(text)
    if (!fail || !pass) {
        throw new Error(`could not parse a summary from \`${cmd}\` - refusing to report a number I did not read`)
    }
    const f = Number(fail[1])
    const p = Number(pass[1])
    for (const [name, v] of [["fail", f], ["pass", p]]) {
        if (!Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
            throw new Error(`\`${cmd}\` produced a non-finite/negative ${name}: ${v}`)
        }
    }
    // Leaf and parent-suite failures both carry this glyph; substring matching over the whole
    // set is what the victim assertion needs, so no de-duplication is applied here.
    const failed = [...text.matchAll(/^\s*\u2716\s+(.+?)\s*(?:\(\d+[\d.]*ms\))?$/gm)].map((m) => m[1])
    return { fail: f, pass: p, failed }
}

// THE INSTRUMENT'S OWN PRECONDITION, and it is not optional. Without it this harness reported
// `pre-existing-killed = 1` for all seven mutations - a constant across structurally unrelated
// changes, which was not seven findings but one unmutated baseline failure inflating every
// subtraction by exactly 1. A measurement whose control is unasserted degrades silently.
//
// BOTH LANES ARE CALIBRATED, and the second one was the defect an outside review found. Every
// mutant's `new cases killed` is read from a SECOND command (`test:file`), and that lane had no
// zero-mutation baseline of its own - the identical artifact, surviving in the other half of the
// same instrument. A pre-existing failure in the new file would have inflated every `new` count
// and deflated every `pre-existing` count by the same constant, invisibly.
const baselineWhole = runSuite("npm test")
const baselineMine = runSuite(`npm run test:file -- ${NEW_FILES}`)
for (const [label, b] of [["whole suite", baselineWhole], ["test:file lane", baselineMine]]) {
    if (b.fail !== 0) {
        throw new Error(
            `baseline ${label} is not green (fail=${b.fail}); every mutation count below would be ` +
                `skewed by that constant. Fix the baseline before measuring discrimination.`,
        )
    }
}
console.log(
    `baseline whole: pass=${baselineWhole.pass} fail=${baselineWhole.fail} | ` +
        `baseline ${NEW_FILES}: pass=${baselineMine.pass} fail=${baselineMine.fail}\n`,
)

const results = []
const problems = []
for (const m of mutations) {
    const original = readFileSync(m.file, "utf8")
    let mutated = original
    try {
        for (const [from, to] of m.edits) {
            if (!mutated.includes(from)) throw new Error(`anchor not found in ${m.file}: ${from.slice(0, 70)}`)
            mutated = mutated.replace(from, to)
        }
        if (mutated === original) throw new Error(`no-op mutation for ${m.id}`)
        writeFileSync(m.file, mutated)

        const whole = runSuite("npm test")
        const mine = runSuite(`npm run test:file -- ${NEW_FILES}`)

        // The new file's failures are a SUBSET of the whole suite's. A violation means the two
        // lanes disagree about the same mutated tree, so neither number can be trusted.
        if (whole.fail < mine.fail) {
            throw new Error(
                `${m.id}: lane disagreement - whole.fail=${whole.fail} < mine.fail=${mine.fail}`,
            )
        }
        const preExisting = whole.fail - mine.fail

        // COUNTING IS NOT DISCRIMINATION. The case written for this repair must be among the dead.
        const expected = EXPECTED_VICTIMS[m.id] ?? []
        const missing = expected.filter((needle) => !mine.failed.some((n) => n.includes(needle)))
        if (expected.length === 0) problems.push(`${m.id}: no expected victim declared`)
        if (missing.length) problems.push(`${m.id}: named regression did NOT fail -> ${missing.join(" | ")}`)
        if (mine.fail === 0) problems.push(`${m.id}: no new case discriminates this mutation`)

        results.push({
            id: m.id,
            note: m.note,
            newCasesKilled: mine.fail,
            preExistingKilled: preExisting,
            totalFail: whole.fail,
            namedVictimFailed: missing.length === 0 && expected.length > 0,
        })
        console.log(
            `${m.id.padEnd(13)} new-cases-killed=${String(mine.fail).padStart(3)}  ` +
                `pre-existing-killed=${String(preExisting).padStart(3)}  (total ${whole.fail})  ` +
                `named-victim=${missing.length === 0 && expected.length > 0 ? "yes" : "NO"}`,
        )
    } finally {
        writeFileSync(m.file, original)
    }
}

console.log("\n=== CP-ctx-056 mutation-survival summary ===")
for (const r of results) {
    const verdict = r.newCasesKilled >= 1 && r.namedVictimFailed ? "DISCRIMINATES" : "*** DOES NOT DISCRIMINATE ***"
    console.log(
        `${r.id.padEnd(13)} ${verdict}  new=${r.newCasesKilled} pre-existing=${r.preExistingKilled}`,
    )
}
console.log(JSON.stringify(results))

// A non-discriminating mutant is a FINDING, not a warning to scroll past: exiting 0 lets a
// broken measurement pass for a green run.
if (problems.length) {
    console.error("\n*** MEASUREMENT PROBLEMS ***\n" + problems.map((p) => `  - ${p}`).join("\n"))
    process.exit(1)
}
