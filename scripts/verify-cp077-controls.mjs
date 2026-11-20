// CP-ctx-077 E1: deliberately broken production variants, never a mocked replacement.
// Each mutation is byte-restored in finally; a load error or timeout is NOT a killed mutant.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const application = "tests/cp077-applied-call-placeholders.test.ts"
const reversal = "tests/cp077-reversal-projection.test.ts"
const reconcile = "tests/host-v2-cp088-reconcile.test.ts"
const active = "lib/messages/active-representation.ts"
const controls = [
    { id: "T1-undeclared", file: active, test: application, pattern: "T-1 completed", failures: 1,
        changes: [["            declare?.([part.id])", "            // DELIBERATE MUTANT: no declaration"]] },
    { id: "T3-no-cardinality", file: active, test: application, pattern: "T-3 (?:[a-f]-|f:)", failures: 6,
        changes: [["entry.distillRevisionCount !== input.targets.length", "false"]] },
    { id: "T6-subset-index", file: "lib/tools/compress.ts", test: application, pattern: "T-6 speculative", failures: 1,
        changes: [["candidateCommitSurvival(authoritativeRaw, computeOrderedPartIdsFingerprint)",
            "candidateCommitSurvival(buildRawMessageIndex(removedCopy), computeOrderedPartIdsFingerprint)"]] },
    // CP-ctx-088 C1: a compress call's marker is `applied_as`, so the step-varying mutant moves there.
    { id: "T7-step-marker", file: active, test: application, pattern: "T-7 on/off", failures: 1,
        changes: [["export const appliedSummaryPlaceholder", "let unstablePlaceholderStep = 0\nexport const appliedSummaryPlaceholder"],
            ["applied_as: `b${entry.compressBlockId}`,", "applied_as: `b${entry.compressBlockId}; step ${++unstablePlaceholderStep}`,"]] },
    // CP-ctx-088 C1/C3 controls: each breaks one property the CP names.
    { id: "C1-summary-shown", file: active, test: application, pattern: "T-1 other keys verbatim", failures: 1,
        changes: [["content: contentWithoutSummary, applied_as",
            "content: { ...contentWithoutSummary, summary: appliedSummaryPlaceholder(entry.compressBlockId!) }, applied_as"]] },
    { id: "C1-raw-applied-as-kept", file: active, test: application, pattern: "T-1 other keys verbatim", failures: 1,
        changes: [["const { applied_as: _raw, ...rest } = input", "const rest = input // DELIBERATE MUTANT: raw applied_as keeps its slot"]] },
    { id: "C3-tokens-only", file: active, test: application, pattern: "T-3 both currencies", failures: 1,
        changes: [["let falls = placeholdered.length < full.length", "let falls = true // DELIBERATE MUTANT: no serialized-length test"]] },
    // CP-ctx-088 Revision 8 (code review S2): the same mutant in a reconciler lifecycle, where it installs a
    // token-only head that the character-counting history check would later retire and re-hide.
    { id: "C3-tokens-only-lifecycle", file: active, test: reconcile, pattern: "T-3b unrelated", failures: 2,
        changes: [["let falls = placeholdered.length < full.length", "let falls = true // DELIBERATE MUTANT: no serialized-length test"]] },
    // Proves both T-3b triggers reach the history check's per-head decision: forced to retire, they fail.
    { id: "T3b-history-check-reached", file: "lib/host/v2/applied-calls.ts", test: reconcile, pattern: "T-3b unrelated", failures: 2,
        changes: [["                                        !next ||", "                                        true || // DELIBERATE MUTANT: retire every head"]] },
    // CP-ctx-088 Revision 8 (code review M1): without the re-plan, a recovered head keeps its written form.
    { id: "C3-recovery-no-replan", file: "lib/host/v2/applied-calls.ts", test: reconcile, pattern: "T-12 (?:a |control)", failures: 2,
        changes: [["if (promoted) raiseHere()", "if (false) raiseHere() // DELIBERATE MUTANT: no re-plan after recovery"]] },
    // Code review R2-S1: without the kept token proof, a flapping counter supersedes an identical head every cycle.
    { id: "C3-token-proof-dropped", file: "lib/host/v2/applied-calls.ts", test: reconcile, pattern: "T-12 flap", failures: 2,
        changes: [["            const keepsTokenProof =\n", "            const keepsTokenProof = false && // DELIBERATE MUTANT: token proof not kept\n"]] },
    // T-20 populations (A7-03): the reversal suite runs only its `ordinary=true` arm on 3.x. Its
    // `ordinary=false` arm drove v1's overflow-only binder (`preflightOverflowAccounting`), which left
    // the 3.x line; `tests/cp077-reversal-projection.test.ts` records that retirement beside its
    // `for (const enabled of [true])` loop. Each T-20 selector therefore selects half the cases it
    // did on v1, and every T-20 expected count below is half its v1 value. The assertions are unchanged.
    { id: "T20-no-cutoff", file: "lib/token-utils.ts", test: reversal, pattern: "T-20 feature-off", failures: 1,
        projectionFailures: 1,
        changes: [["appliedCallFeatureOffCutoffs.set(state, cutoff)", "appliedCallFeatureOffCutoffs.set(state, null) // DELIBERATE MUTANT"]] },
    { id: "T20-reading-cutoff", file: "lib/token-utils.ts", test: reversal, pattern: "T-20 a hidden", failures: 1,
        changes: [["? Date.now() : null", "? state.acceptedReadingBinding?.reading.timeCreated ?? 0 : null"]] },
    { id: "T21-no-undo-term", file: "lib/messages/journal-reconciliation.ts", test: reversal, pattern: "T-21 sticky", failures: 4,
        projectionFailures: 4,
        changes: [["if (input.appliedCallPlaceholders !== false && hasDeadAuthoredCall(state.outputAuthority, state.manage.regionRevisions, survives))", "if (false)"]] },
    { id: "T14-no-suppression-term", file: "lib/messages/apply-management.ts", test: application, pattern: "T-14 suppression", failures: 1,
        changes: [["if (config.tools?.settings?.appliedCallPlaceholders !== false) {\n        const index = deriveAppliedCallIndex(state.outputAuthority",
            "if (false) {\n        const index = deriveAppliedCallIndex(state.outputAuthority"]] },
    // A7-03: v1's system-hook wrapper that supplied this flag was retired from the 3.x line. The
    // flag's actual v2 producer is the shared `renderIcmSystemPrompt` (lib/hooks.ts), which v2's
    // context hook calls (`host/v2/request-driver.ts` appendSystem) and the T-16 prompt test drives.
    { id: "T16-unsupplied-flag", file: "lib/hooks.ts", test: application, pattern: "T-16 prompt", failures: 1,
        changes: [["        appliedCallPlaceholders:\n            config.tools?.settings?.appliedCallPlaceholders !== false &&\n            (promptCapabilities.compress || promptCapabilities.distill),",
            "        appliedCallPlaceholders: false, // DELIBERATE MUTANT: flag not supplied"]] },
    { id: "T18-no-guard", file: "lib/tools/compress-utils.ts", test: application, pattern: "T-18 guards", failures: 1,
        changes: [["if (isAppliedCallPlaceholder(args.content.summary))", "if (false)"]] },
    // CP-ctx-083: the guard must recognize both generations of stub, each on its own.
    // CP-ctx-087 C11: the edited-placeholder grammar also matches the new exact forms, so removing
    // the forms alone is an equivalent mutant; the grammar is neutralized with them, which again
    // removes all recognition of the new form.
    { id: "T18-new-form-unrecognized", file: "lib/tools/compress-utils.ts", test: application, pattern: "T-18 guards", failures: 1,
        changes: [["    /^\\[this text is a placeholder stub; this call's summary was applied as block b\\d+\\]$/,\n    /^\\[this text is a placeholder stub; the distillation was applied to this target\\]$/,\n", ""],
            ["    return APPLIED_CALL_MARKER_GRAMMAR.test(value.replace(/\\s+/g, \" \"))", "    return false // DELIBERATE MUTANT: no edited-placeholder grammar"]] },
    { id: "T18-old-form-unrecognized", file: "lib/tools/compress-utils.ts", test: application, pattern: "T-18 guards", failures: 1,
        changes: [["    /^\\[Applied as block b\\d+; summary text omitted\\]$/,\n    /^\\[Applied to this target; distillation text omitted\\]$/,\n", ""]] },
    { id: "T13-character-only", file: active, test: application, pattern: "T-13 token gate", failures: 4,
        changes: [["falls = after < before", "falls = true // DELIBERATE MUTANT: characters only"]] },
    { id: "T20-no-off-charge", file: "lib/messages/overflow-protection.ts", test: reversal, pattern: "T-20 feature-off", failures: 1,
        projectionFailures: 1,
        changes: [["    return charge\n}\n\nexport function projectOverflow", "    return 0 // DELIBERATE MUTANT: restored input not priced\n}\n\nexport function projectOverflow"]] },
    { id: "T20-full-view", file: "lib/messages/overflow-protection.ts", test: reversal, pattern: "T-20 feature-off", failures: 1,
        upperProjectionFailures: 1,
        changes: [["    if (!requiresAppliedCallFeatureOffCharge(state, authoritative)) return 0",
            "    if (!requiresAppliedCallFeatureOffCharge(state, authoritative)) return 0\n    state.overflowBoundEffects.fullProjectionRequired = true\n    return 0 // DELIBERATE MUTANT: full-view growth instead of input charge"]] },
    { id: "T20-late-arm", file: "lib/token-utils.ts", test: reversal, pattern: "T-20 always-off", failures: 1,
        changes: [["if (appliedCallFeatureOffCutoffs.has(state)) return", "if (appliedCallFeatureOffCutoffs.get(state) != null) return"]] },
    // T16-clone-logging is RETIRED (A7-03), not replaced: its subject, v1's design-C valuation render
    // (`renderProjectionValuationViews`), left the 3.x line with its T-16 debug-line test. Every v2
    // valuation render passes `appliedCallPlaceholders: false` (host/v2 application-accounting,
    // cold-selection, withholding, policy-view), so no v2 producer can emit the line from a clone.
    // `tests/cp077-applied-call-placeholders.test.ts` records the same retirement where the test was.
    { id: "T18-targetless-error", file: "lib/tools/distill.ts", test: application, pattern: "T-18 partial", failures: 1,
        // CP-ctx-082 C2 moved the text into DISTILL_PLACEHOLDER_COPY_REFUSAL; the mutant drops the
        // target at the call site, so it survives a later wording change.
        changes: [["DISTILL_PLACEHOLDER_COPY_REFUSAL(ref)", "DISTILL_PLACEHOLDER_COPY_REFUSAL(\"\")"]] },
    { id: "T13-blank-corroboration", file: active, test: application, pattern: "T-13 whitespace-only", failures: 1,
        changes: [["if (target.distillation?.trim() &&", "if (target.distillation &&"]] },
    { id: "T20-all-survive-exclusion", file: "lib/messages/overflow-protection.ts", test: reversal, pattern: "T-20 U-1", failures: 2,
        projectionFailures: 2,
        changes: [["import { computeOrderedPartIdsFingerprint } from \"../state/fingerprints\"",
            "import { composeCompressionJournal, legacyOmitFloor, replayCompressionJournal } from \"../state/compress-journal\"\nimport { computeOrderedPartIdsFingerprint } from \"../state/fingerprints\""],
        ["    const excluded = compressionOmittedMessageIds",
            "    const excluded = new Set(compressionOmittedMessageIds)\n    const all = replayCompressionJournal({ journal: composeCompressionJournal(state),\n        legacyCompressedMessageIds: legacyOmitFloor(state), commitSurvives: () => true })\n    for (const id of all.omittedMessageIds) excluded.add(id) // DELIBERATE MUTANT: historical omission is not a current whole charge"]] },
    { id: "T13-cache-failure", file: active, test: application, pattern: "T-13 failed count", failures: 1,
        // CP-ctx-088 C3 nests the counter inside the serialized-length test (12-space indent).
        changes: [["try { counting.onDegradation?.() } catch { /* diagnostics cannot change the fallback */ }\n            return true",
            "try { counting.onDegradation?.() } catch { /* diagnostics cannot change the fallback */ }\n            if (cacheKey !== undefined) {\n                let decisions = appliedCallTokenDecisions.get(cacheKey)\n                if (!decisions) appliedCallTokenDecisions.set(cacheKey, decisions = new Map())\n                decisions.set(counter.kind, true) // DELIBERATE MUTANT: cache the failed-count fallback\n            }\n            return true"]] },
    ...["messageId", "partId", "callId"].map((field) => ({
        id: `T12-missing-${field}`, file: active, test: application, pattern: "T-12 historical", failures: 1,
        changes: [["`${messageId}\\0${partId}\\0${callId}`", "`${messageId}\\0${partId}\\0${callId}`".replace(`\${${field}}`, "")]],
    })),
]

const run = (control) => spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs",
    "--test", "--test-reporter=tap", `--test-name-pattern=${control.pattern}`, control.test],
{ cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024 })
const footer = (output, name) => Number(output.match(new RegExp(`^# ${name} (\\d+)\\r?$`, "m"))?.[1])
/** The tests a selector actually ran. Not the footer: when a pattern selects nothing, node reports the
 * file itself as one passing test (an inner `1..0` plan). Counted here: TAP results whose YAML type is
 * `test`, excluding describe suites, skips and that file-level wrapper. */
const population = (output) => {
    const lines = output.split(/\r?\n/)
    let count = 0
    for (let index = 0; index < lines.length; index++) {
        const match = lines[index].match(/^\s*(?:not )?ok \d+ - (.+)$/)
        if (!match || / # SKIP\b/.test(match[1]) || /\.test\.ts$/.test(match[1])) continue
        for (let next = index + 1; next < lines.length && !/^\s*\.\.\.$/.test(lines[next]); next++) {
            const type = lines[next].match(/^\s*type: '(\w+)'/)
            if (type) { if (type[1] === "test") count++; break }
        }
    }
    return count
}

// A7-03: each selector's unmutated population, once per (file, pattern). It must select at least as
// many tests as its control expects to fail, all passing; a selector that matches nothing, or that
// already fails, cannot validate a kill. Each mutant must then run exactly this population.
const baselines = new Map()
const baseline = (control) => {
    const key = `${control.test}\0${control.pattern}`
    if (baselines.has(key)) return baselines.get(key)
    const result = run(control)
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const selected = population(output)
    const valid = result.status === 0 && !result.error && footer(output, "fail") === 0 && selected > 0
    console.log(JSON.stringify({ baseline: control.pattern, test: control.test, exit: result.status, selected, valid }))
    if (!valid) {
        console.error(output)
        throw new Error(`${control.id}: unmutated selector "${control.pattern}" must select passing tests`)
    }
    baselines.set(key, selected)
    return selected
}

let killed = 0
for (const control of controls) {
    if (process.argv[2] && process.argv[2] !== control.id) continue
    const selected = baseline(control)
    assert.ok(selected >= control.failures, `${control.id}: expects ${control.failures} failures from ${selected} selected tests`)
    const path = new URL(`../${control.file}`, import.meta.url)
    const original = readFileSync(path)
    let mutant = original.toString("utf8").replace(/\r\n/g, "\n")
    for (const [from, to] of control.changes) {
        assert.equal(mutant.split(from).length - 1, 1, `${control.id}: mutation must have exactly one known source site`)
        mutant = mutant.replace(from, to)
    }
    let result
    try {
        writeFileSync(path, mutant)
        result = run(control)
    } finally {
        writeFileSync(path, original)
        assert.deepEqual(readFileSync(path), original, `${control.id}: restore original bytes, including line endings`)
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const failCount = footer(output, "fail")
    const failureNames = [...output.matchAll(/not ok \d+ - (T-[^\r\n]+)/g)].map((match) => match[1])
    const projectionEvidence = [...new Set(output.match(/first off projection \d+ must cover \d+|first off projection \d+ exceeds 1\.10 times real \d+|projected=\d+ real=\d+ growth=\d+/g) ?? [])]
    const projectionFailures = [...output.matchAll(/error: ['"]?(?:first off projection \d+ must cover \d+|projected=\d+ real=\d+ growth=\d+)/g)].length
    const upperProjectionFailures = [...output.matchAll(/error: ['"]?first off projection \d+ exceeds 1\.10 times real \d+/g)].length
    const validKill = result.status === 1 && !result.error && output.includes("ERR_ASSERTION") &&
        population(output) === selected &&
        failCount === control.failures && failureNames.length === control.failures &&
        (!control.projectionFailures || projectionFailures === control.projectionFailures) &&
        (!control.upperProjectionFailures || upperProjectionFailures === control.upperProjectionFailures)
    console.log(JSON.stringify({ control: control.id, exit: result.status, selected: population(output), assertionFailures: failCount,
        byteRestored: true, validKill, failureNames, projectionEvidence }))
    if (!validKill) {
        console.error(output)
        throw new Error(`${control.id}: did not produce the required assertion-only failure population`)
    }
    killed++
}
assert.ok(killed > 0, "unknown control selector")
console.log(`CP077 deliberately broken variants killed: ${killed}; all original source bytes restored.`)
