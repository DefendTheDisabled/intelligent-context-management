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

const NEW_FILE = "tests/cp056-validator-producer-coherence.test.ts"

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

function runSuite(cmd) {
    let out
    try {
        out = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 })
    } catch (error) {
        out = `${error.stdout ?? ""}${error.stderr ?? ""}`
    }
    const text = strip(out)
    const fail = /^\s*(?:ℹ\s*)?fail (\d+)\s*$/m.exec(text)
    const pass = /^\s*(?:ℹ\s*)?pass (\d+)\s*$/m.exec(text)
    return { fail: fail ? Number(fail[1]) : NaN, pass: pass ? Number(pass[1]) : NaN }
}

// THE INSTRUMENT'S OWN PRECONDITION, and it is not optional. Without it this harness reported
// `pre-existing-killed = 1` for all seven mutations — a constant across structurally unrelated
// changes, which was not seven findings but one unmutated baseline failure inflating every
// subtraction by exactly 1. A measurement whose control is unasserted degrades silently.
const baseline = runSuite("npm test")
if (baseline.fail !== 0) {
    throw new Error(
        `baseline suite is not green (fail=${baseline.fail}); every mutation count below would ` +
            `be inflated by that constant. Fix the baseline before measuring discrimination.`,
    )
}
console.log(`baseline: pass=${baseline.pass} fail=${baseline.fail}\n`)

const results = []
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
        const mine = runSuite(`npm run test:file -- ${NEW_FILE}`)
        const preExisting = whole.fail - mine.fail

        results.push({ id: m.id, note: m.note, newCasesKilled: mine.fail, preExistingKilled: preExisting, totalFail: whole.fail })
        console.log(
            `${m.id.padEnd(13)} new-cases-killed=${String(mine.fail).padStart(3)}  ` +
                `pre-existing-killed=${String(preExisting).padStart(3)}  (total ${whole.fail})`,
        )
    } finally {
        writeFileSync(m.file, original)
    }
}

console.log("\n=== CP-ctx-056 mutation-survival summary ===")
for (const r of results) {
    const verdict = r.newCasesKilled >= 1 ? "DISCRIMINATES" : "*** DOES NOT DISCRIMINATE ***"
    console.log(`${r.id.padEnd(13)} ${verdict}  new=${r.newCasesKilled} pre-existing=${r.preExistingKilled}`)
}
console.log(JSON.stringify(results))
