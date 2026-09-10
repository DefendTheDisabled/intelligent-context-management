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

function newCaseTitles() {
    const titles = new Set()
    const add = (line) => {
        const m = line.match(/^\s*it\("(.+?)",/)
        if (m) titles.add(norm(m[1]))
    }
    for (const line of readFileSync(
        join(ROOT, "tests/cp057-lane-boundary-reconciliation.test.ts"),
        "utf8",
    ).split("\n")) {
        add(line)
    }
    const body = readFileSync(join(ROOT, "tests/async-region-body-tools.test.ts"), "utf8").split("\n")
    const start = body.findIndex((l) => /^describe\("CP-ctx-057/.test(l))
    if (start < 0) throw new Error("could not locate this CP's describes in async-region-body-tools")
    for (const line of body.slice(start)) add(line)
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
        results.push({ id: m.id, note: m.note, newKilled: mine.length, preExisting: other.length, other })
        console.log(
            `\n${m.id}\n  ${m.note}\n  pass=${r.pass} fail=${r.fail} | new killed=${mine.length} | PRE-EXISTING killed=${other.length}`,
        )
        if (mine.length === 0) console.log("  !! NO NEW CASE DISCRIMINATES THIS MUTATION")
        if (other.length) console.log("  pre-existing: " + other.slice(0, 6).join(" | "))
    } finally {
        for (const b of backups) writeFileSync(join(ROOT, b.file), b.text)
    }
}

console.log("\n=== summary ===")
for (const r of results) {
    console.log(
        `${r.id.padEnd(28)} new=${String(r.newKilled).padStart(3)}  pre-existing=${String(r.preExisting).padStart(3)}`,
    )
}
const blind = results.filter((r) => r.newKilled === 0)
console.log(
    blind.length
        ? `\nNON-DISCRIMINATING (must be fixed or declared): ${blind.map((b) => b.id).join(", ")}`
        : "\nevery mutation is discriminated by at least one new case",
)
