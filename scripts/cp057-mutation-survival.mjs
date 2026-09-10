#!/usr/bin/env node
/**
 * CP-ctx-057 mutation-survival harness.
 *
 * For each repair: restore the pre-fix behaviour, run the whole suite, and record how many of
 * THIS CP's new cases die and how many PRE-EXISTING tests die. A pre-existing count of zero is
 * the useful finding, not a gap to paper over: it says the class was invisible to the suite
 * before this CP, which is a fact about the suite.
 *
 * THREE INSTRUMENT RULES, each earned by a real failure in this codebase:
 *
 *  1. A GREEN ZERO-MUTATION BASELINE IS ASSERTED BEFORE MEASURING. CP-056's first run reported
 *     `pre-existing = 1` for all seven mutations — a constant across structurally unrelated
 *     changes, which is an instrument artifact, not seven findings. It was one unmutated
 *     baseline failure inflating every subtraction.
 *  2. EVERY ANCHOR'S UNIQUENESS IS ASSERTED. A naive replace-all corrupted three unrelated sites
 *     in `compress.ts` during C2 and produced a file that no longer loaded — `pass 0`, which is
 *     a broken instrument, not a discrimination signal.
 *  3. LINE-BASED, INDENTATION-PRESERVING REPLACEMENT. Sources are CRLF and carry non-ASCII
 *     (U+2014, U+2026, U+00A7) that console output renders lossily, so anchors are matched as
 *     substrings of a line rather than as exact multi-line blocks.
 *
 * A mutation that does not actually remove the mechanism tests nothing: during C4 one mutation
 * changed a conversion expression while leaving its try/catch in place and killed 0, which was a
 * fault in the mutation rather than a finding about the code.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { execSync } from "node:child_process"
import { join } from "node:path"

const ROOT = process.cwd()
const NEW_CASE = /CP-ctx-057/

/** Replace the single line containing `find`, preserving its leading whitespace. */
function mutateLine(text, find, replace) {
    const lines = text.split("\n")
    const hits = []
    for (let i = 0; i < lines.length; i++) if (lines[i].includes(find)) hits.push(i)
    if (hits.length !== 1) {
        throw new Error(`anchor must match exactly one line, matched ${hits.length}: ${find}`)
    }
    const i = hits[0]
    const cr = lines[i].endsWith("\r") ? "\r" : ""
    const indent = lines[i].match(/^\s*/)[0]
    lines[i] = replace === null ? `${indent}// [mutated: line removed]${cr}` : `${indent}${replace}${cr}`
    return lines.join("\n")
}

/** Insert `add` immediately BEFORE the single line containing `find`. */
function insertBefore(text, find, add) {
    const lines = text.split("\n")
    const hits = []
    for (let i = 0; i < lines.length; i++) if (lines[i].includes(find)) hits.push(i)
    if (hits.length !== 1) {
        throw new Error(`anchor must match exactly one line, matched ${hits.length}: ${find}`)
    }
    const i = hits[0]
    const cr = lines[i].endsWith("\r") ? "\r" : ""
    const indent = lines[i].match(/^\s*/)[0]
    lines.splice(i, 0, ...add.map((a) => `${indent}${a}${cr}`))
    return lines.join("\n")
}

const mutations = [
    {
        id: "C4-errorMessage",
        note: "the failure event stops carrying .message; the raw `error` object is all that is logged",
        edits: [
            {
                file: "lib/state/staged-queue.ts",
                op: "line",
                find: "errorMessage: queueFailureErrorMessage(detail.error)",
                to: null,
            },
        ],
    },
    {
        id: "C4-truncation",
        note: "the 1024-unit cap never fires, so an over-limit message is emitted whole",
        edits: [
            {
                file: "lib/state/staged-queue.ts",
                op: "line",
                find: "if (message.length <= QUEUE_FAILURE_ERROR_MESSAGE_LIMIT) return message",
                to: "return message",
            },
        ],
    },
    {
        id: "C2-span-is-subsumption",
        note: "region composition treats RANGE SPAN as subsumption instead of the actual removal set",
        edits: [
            {
                file: "lib/tools/queue-result.ts",
                op: "line",
                find: "const removedMessageIds = new Set(targets.manageableMessageIds)",
                to: "const removedMessageIds = { has: (_id) => true }",
            },
        ],
    },
    {
        id: "C2-preserve-domain",
        note: "the preserved-parent branch loses its message-domain input",
        edits: [
            {
                file: "lib/tools/compress.ts",
                op: "line",
                find: "preserveMessageIds,",
                to: "preserveMessageIds: new Set(),",
            },
        ],
    },
    {
        id: "C3-corroboration-disabled",
        note: "the integrity verdict is never computed — the pre-fix body-ref behaviour exactly",
        edits: [
            {
                file: "lib/messages/target-classification.ts",
                op: "line",
                find: 'if (resolution.kind !== "present") return false',
                to: "return false",
            },
        ],
    },
    {
        id: "C3-current-key-only",
        note: "stored evidence is selected by the CURRENT PartID, so PartID drift reads as 'no prior record'",
        edits: [
            {
                file: "lib/messages/target-classification.ts",
                op: "line",
                find: "if (record.target.region !== region) continue",
                to: "if (record.target.region !== region || record.target.partId !== resolution.target.partId) continue",
            },
        ],
    },
    {
        id: "C3-disclosure-before-S",
        note: "distill discloses integrity BEFORE the S-body gate, leaking it to an ungranted protected target",
        edits: [
            {
                file: "lib/tools/distill.ts",
                op: "insertBefore",
                find: "if (taskBodyProtected && !granted) {",
                add: [
                    "if (integrityMismatch) {",
                    '    return { ok: false, message: regionAbsenceReject(ref, "integrity-mismatch") }',
                    "}",
                ],
            },
        ],
    },
    {
        id: "C3-prune-caller-missing",
        note: "only distill gets the check; prune-shared keeps the pre-fix path",
        edits: [
            {
                file: "lib/tools/prune-shared.ts",
                op: "line",
                find: 'skipped.push({ ref, message: regionAbsenceReject(ref, "integrity-mismatch") })',
                to: "void 0",
            },
        ],
    },
]

function runSuite() {
    let out
    try {
        out = execSync("npm test", { cwd: ROOT, encoding: "utf8", stdio: "pipe", timeout: 600_000 })
    } catch (e) {
        out = `${e.stdout ?? ""}${e.stderr ?? ""}`
    }
    // STRIP VARIATION SELECTORS BEFORE PARSING. The runner emits `ℹ️`/`✔️`/`✖️` — symbol plus
    // U+FE0F — so a pattern written as "symbol then whitespace" matches nothing, and an
    // optional-symbol group silently falls through to match some unrelated line instead. That
    // produced a confident `pass=3479 fail=1` against a suite that was actually green. Same
    // class as the CRLF and em-dash traps: rendered output is not the bytes.
    const clean = out.replace(/\u001b\[[0-9;]*m/g, "").replace(/\uFE0F/g, "")
    // Anchored on the runner's own summary marker rather than on line start, so a stray line
    // beginning "pass ..." cannot be mistaken for the summary.
    const pass = Number((clean.match(/^\s*ℹ\s+pass (\d+)\s*$/m) ?? [])[1] ?? NaN)
    const fail = Number((clean.match(/^\s*ℹ\s+fail (\d+)\s*$/m) ?? [])[1] ?? NaN)
    const failed = [...clean.matchAll(/^\s*✖\s+(.+?)\s*(?:\(\d+[\d.]*ms\))?$/gm)].map((m) => m[1])
    if (!Number.isFinite(pass) || !Number.isFinite(fail)) {
        throw new Error("could not parse the runner summary — refusing to report a number I did not read")
    }
    return { pass, fail, failed, clean }
}

/**
 * WHY THE TITLES ARE READ FROM SOURCE RATHER THAN MATCHED ON A PREFIX.
 *
 * Node reports the LEAF test name, not `describe > it`. Only this CP's describes carry the
 * "CP-ctx-057" marker, so a prefix match put every real new case into the pre-existing bucket
 * and counted only the parent suite line as new — coherent numbers measuring the wrong thing,
 * the same failure shape as the two parser faults above. The set is therefore derived from the
 * source: the C4 file is entirely this CP's, and in the body-tools file every `it` at or after
 * the first CP-ctx-057 describe is this CP's.
 */
const norm = (s) => s.replace(/[^\x20-\x7E]/g, "").replace(/\s+/g, " ").trim()

/**
 * EVERY file carrying this CP's own cases.
 *
 * `preExisting` is `failed - mine`, so it is an AUTHORSHIP split only while `mine` covers all of
 * this CP's cases. A file missing from this list does not go uncounted — its cases get counted as
 * SOMEBODY ELSE'S, which reads as "this mutation broke pre-existing tests" and invites a hunt for
 * a regression that never happened. That is not hypothetical: the CP-056 harness carried exactly
 * this defect against `cp056-r1-real-paths.test.ts` and reported a phantom `pre-existing=1`.
 *
 * `from` restricts parsing to this CP's describes in a file that also holds older cases.
 * A NEW FILE OF THIS CP'S CASES MUST BE ADDED HERE.
 */
const TITLE_SOURCES = [
    { file: "tests/cp057-lane-boundary-reconciliation.test.ts" },
    { file: "tests/async-region-body-tools.test.ts", from: /^describe\("CP-ctx-057/ },
    { file: "tests/async-region-canonical-write.test.ts", from: /^describe\("CP-ctx-057/ },
]

function newCaseTitles() {
    const titles = new Set()
    const add = (line) => {
        const m = line.match(/^\s*it\("(.+?)",/)
        if (m) titles.add(norm(m[1]))
    }
    for (const source of TITLE_SOURCES) {
        const lines = readFileSync(join(ROOT, source.file), "utf8").split("\n")
        if (!source.from) {
            for (const line of lines) add(line)
            continue
        }
        const start = lines.findIndex((l) => source.from.test(l))
        if (start < 0) {
            throw new Error(`could not locate this CP's describes in ${source.file}`)
        }
        for (const line of lines.slice(start)) add(line)
    }
    if (titles.size < 20) throw new Error(`implausibly few new-case titles parsed: ${titles.size}`)
    return titles
}

const NEW_TITLES = newCaseTitles()
console.log(`classifier: ${NEW_TITLES.size} new-case titles parsed from source`)

function classify(failed) {
    const uniq = [...new Set(failed.map(norm))].filter(
        // The runner's own section header matches the same glyph pattern as a failing case.
        (n) => n && n !== "failing tests:" && !NEW_CASE.test(n),
    )
    const mine = uniq.filter((n) => NEW_TITLES.has(n))
    const other = uniq.filter((n) => !NEW_TITLES.has(n))
    return { mine, other }
}

console.log("=== zero-mutation baseline (asserted before any measurement) ===")
const base = runSuite()
console.log(`baseline: pass=${base.pass} fail=${base.fail}`)
if (!(base.fail === 0)) {
    console.error("REFUSING TO MEASURE: baseline is not green.")
    console.error(base.failed.join("\n"))
    process.exit(1)
}

const results = []
for (const m of mutations) {
    const backups = m.edits.map((e) => ({
        file: e.file,
        text: readFileSync(join(ROOT, e.file), "utf8"),
    }))
    try {
        for (const e of m.edits) {
            const p = join(ROOT, e.file)
            const src = readFileSync(p, "utf8")
            const next =
                e.op === "insertBefore"
                    ? insertBefore(src, e.find, e.add)
                    : mutateLine(src, e.find, e.to)
            writeFileSync(p, next)
        }
        const r = runSuite()
        const { mine, other } = classify(r.failed)
        results.push({
            id: m.id,
            note: m.note,
            newKilled: mine.length,
            preExisting: other.length,
            // `mine` and `fail` are retained, not just counted: the expected-victim check needs
            // the NAMES, and the classifier-drift check needs the runner's own failure total.
            mine,
            other,
            fail: r.fail,
        })
        console.log(
            `\n${m.id}\n  ${m.note}\n  pass=${r.pass} fail=${r.fail} | new killed=${mine.length} | PRE-EXISTING killed=${other.length}`,
        )
        if (mine.length === 0) console.log("  !! NO NEW CASE DISCRIMINATES THIS MUTATION")
        if (other.length) console.log("  pre-existing: " + other.slice(0, 6).join(" | "))
    } finally {
        for (const b of backups) writeFileSync(join(ROOT, b.file), b.text)
    }
}

/**
 * The case written FOR each repair must be among the dead.
 *
 * A bare count is a weaker claim than it looks: a mutation can kill the right NUMBER of cases
 * while killing the wrong ones, and a coincidental victim reads exactly like a deliberate one.
 * Naming the victim is what turns "something failed" into "the case built to detect this failed".
 *
 * Substrings, matched against the runner's normalised titles. An entry that is absent asserts
 * nothing (`?? []`), so partial population is safe — but a populated entry that stops matching
 * is a hard failure, which is the point.
 *
 * DELIBERATELY PARTIAL. Only entries verified by an observed run belong here. The eight
 * mutations below predate this check and their victims were never recorded per-mutation, so
 * populating them from inference would assert something never observed — the exact substitution
 * of plausibility for evidence this harness exists to prevent. Populate on the next full run.
 */
const EXPECTED_VICTIMS = {}

const problems = []

console.log("\n=== summary ===")
for (const r of results) {
    console.log(
        `${r.id.padEnd(28)} new=${String(r.newKilled).padStart(3)}  pre-existing=${String(r.preExisting).padStart(3)}`,
    )

    if (r.newKilled === 0) {
        problems.push(`${r.id}: NO new case discriminates this mutation`)
    }

    // Retained attribution: a mutation that failed cases which classified as NEITHER mine nor
    // pre-existing means the title parser and the runner have drifted apart, and every count in
    // this table is then unsafe to read.
    if (r.fail > 0 && r.newKilled === 0 && r.preExisting === 0) {
        problems.push(
            `${r.id}: ${r.fail} failures classified as neither new nor pre-existing — the ` +
                `classifier is not seeing the runner's titles`,
        )
    }

    const expected = EXPECTED_VICTIMS[r.id] ?? []
    const missing = expected.filter((needle) => !r.mine.some((n) => n.includes(needle)))
    if (missing.length) {
        problems.push(`${r.id}: expected victim(s) survived: ${missing.join(" | ")}`)
    }
}

if (problems.length) {
    console.error("\n=== THIS RUN DOES NOT ESTABLISH DISCRIMINATION ===")
    for (const p of problems) console.error(`  - ${p}`)
    // Non-zero exit, because a harness that reports a blind mutation and then exits 0 is a
    // harness whose failure looks exactly like its success to anything but a careful reader.
    process.exit(1)
}

console.log("\nevery mutation is discriminated by at least one new case")
