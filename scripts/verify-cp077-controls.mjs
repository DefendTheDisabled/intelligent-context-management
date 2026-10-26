// CP-ctx-077 E1: deliberately broken production variants, never a mocked replacement.
// Each mutation is byte-restored in finally; a load error or timeout is NOT a killed mutant.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const application = "tests/cp077-applied-call-placeholders.test.ts"
const reversal = "tests/cp077-reversal-projection.test.ts"
const active = "lib/messages/active-representation.ts"
const controls = [
    { id: "T1-undeclared", file: active, test: application, pattern: "T-1 completed", failures: 1,
        changes: [["            declare?.([part.id])", "            // DELIBERATE MUTANT: no declaration"]] },
    { id: "T3-no-cardinality", file: active, test: application, pattern: "T-3 (?:[a-f]-|f:)", failures: 6,
        changes: [["entry.distillRevisionCount !== input.targets.length", "false"]] },
    { id: "T6-subset-index", file: "lib/tools/compress.ts", test: application, pattern: "T-6 speculative", failures: 1,
        changes: [["candidateCommitSurvival(authoritativeRaw, computeOrderedPartIdsFingerprint)",
            "candidateCommitSurvival(buildRawMessageIndex(removedCopy), computeOrderedPartIdsFingerprint)"]] },
    { id: "T7-step-marker", file: active, test: application, pattern: "T-7 on/off", failures: 1,
        changes: [["export const appliedSummaryPlaceholder", "let unstablePlaceholderStep = 0\nexport const appliedSummaryPlaceholder"],
            ["`[Applied as block b${blockId}; summary text omitted]`",
                "`[Applied as block b${blockId}; summary text omitted; step ${++unstablePlaceholderStep}]`"]] },
    { id: "T20-no-cutoff", file: "lib/token-utils.ts", test: reversal, pattern: "T-20 feature-off", failures: 2,
        projectionFailures: 2,
        changes: [["appliedCallFeatureOffCutoffs.set(state, Date.now())", "void state // DELIBERATE MUTANT: no cutoff"]] },
    { id: "T20-array-cutoff", file: "lib/token-utils.ts", test: reversal, pattern: "T-20 a hidden", failures: 1,
        changes: [["appliedCallFeatureOffCutoffs.set(state, Date.now())",
            "appliedCallFeatureOffCutoffs.set(state, inheritedReadingCutoffFor(messages) ?? 0)"]] },
    { id: "T21-no-undo-term", file: "lib/messages/journal-reconciliation.ts", test: reversal, pattern: "T-21 sticky", failures: 4,
        projectionFailures: 4,
        changes: [["if (input.appliedCallPlaceholders !== false)", "if (false)"]] },
    { id: "T14-no-suppression-term", file: "lib/messages/apply-management.ts", test: application, pattern: "T-14 suppression", failures: 1,
        changes: [["if (config.tools?.settings?.appliedCallPlaceholders !== false) {\n        const index = deriveAppliedCallIndex(state.outputAuthority",
            "if (false) {\n        const index = deriveAppliedCallIndex(state.outputAuthority"]] },
    { id: "T16-unsupplied-flag", file: "lib/hooks.ts", test: application, pattern: "T-16 prompt", failures: 1,
        changes: [["appliedCallPlaceholders: config.tools?.settings?.appliedCallPlaceholders !== false &&\n                (promptCapabilities.compress || promptCapabilities.distill),",
            "appliedCallPlaceholders: false,"]] },
    { id: "T18-no-guard", file: "lib/tools/compress-utils.ts", test: application, pattern: "T-18 guards", failures: 1,
        changes: [["if (isAppliedCallPlaceholder(args.content.summary))", "if (false)"]] },
    ...["messageId", "partId", "callId"].map((field) => ({
        id: `T12-missing-${field}`, file: active, test: application, pattern: "T-12 historical", failures: 1,
        changes: [["`${messageId}\\0${partId}\\0${callId}`", "`${messageId}\\0${partId}\\0${callId}`".replace(`\${${field}}`, "")]],
    })),
]

let killed = 0
for (const control of controls) {
    if (process.argv[2] && process.argv[2] !== control.id) continue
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
        result = spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs",
            "--test", "--test-reporter=tap", `--test-name-pattern=${control.pattern}`, control.test],
        { cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024 })
    } finally {
        writeFileSync(path, original)
        assert.deepEqual(readFileSync(path), original, `${control.id}: restore original bytes, including line endings`)
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const failCount = Number(output.match(/# fail (\d+)/)?.[1])
    const failureNames = [...output.matchAll(/not ok \d+ - (T-[^\r\n]+)/g)].map((match) => match[1])
    const projectionEvidence = [...new Set(output.match(/first off projection \d+ must cover \d+|projected=\d+ real=\d+ growth=\d+/g) ?? [])]
    const projectionFailures = [...output.matchAll(/error: ['"]?(?:first off projection \d+ must cover \d+|projected=\d+ real=\d+ growth=\d+)/g)].length
    const validKill = result.status === 1 && !result.error && output.includes("ERR_ASSERTION") &&
        failCount === control.failures && failureNames.length === control.failures &&
        (!control.projectionFailures || projectionFailures === control.projectionFailures)
    console.log(JSON.stringify({ control: control.id, exit: result.status, assertionFailures: failCount,
        byteRestored: true, validKill, failureNames, projectionEvidence }))
    if (!validKill) {
        console.error(output)
        throw new Error(`${control.id}: did not produce the required assertion-only failure population`)
    }
    killed++
}
assert.ok(killed > 0, "unknown control selector")
console.log(`CP077 deliberately broken variants killed: ${killed}; all original source bytes restored.`)
