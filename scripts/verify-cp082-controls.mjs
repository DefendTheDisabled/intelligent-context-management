// CP-ctx-082 6.1: deliberately broken production variants of C1, one per guard. Each must make
// the named tests in tests/cp082-receipt-boundaries.test.ts fail on an assertion; a load error,
// a timeout or a failure elsewhere is NOT a kill. Each mutation is byte-restored in finally.
// Run: node scripts/verify-cp082-controls.mjs [id]
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const test = "tests/cp082-receipt-boundaries.test.ts"
const UTILS = "lib/tools/compress-utils.ts"
const TOOL = "lib/tools/compress.ts"
const ORACLE = "equivalence oracle"
const controls = [
    // No stored-only classification: a receipt endpoint is refused as before C1. Every test that
    // needs a normalization, including the tool-level guard and consumer tests, must fail.
    { id: "C1-off", file: UTILS, changes: [[
        "        return { kind: \"stored-only\", rawIndex }\n",
        "        return undefined // DELIBERATE MUTANT\n",
    ]], mustFail: [
        "start: a receipt resolves to the admitted row after it",
        "a metadata-protected all-ignored context notice in the run: selection",
        "a metadata-protected all-ignored context notice in the run: staging",
        "a stored-only side with an unknown counterpart",
        "start: equal staged semantics",
        "the current-instruction guard refuses identically",
        "the empty-removal guard refuses identically",
        "the operator progress bar reads the resolved indices",
        "refs with an ordinal gap", // LINE-SPECIFIC: v1 names its P19 test here
        ORACLE,
    ] },
    // The walk crosses admitted (assistant) rows.
    { id: "C1-cross-admitted", file: UTILS, changes: [[
        "        return row !== undefined && isStoredOnlyUserRow(row)\n",
        "        return row !== undefined && (isStoredOnlyUserRow(row) || row.info.role === \"assistant\") // DELIBERATE MUTANT\n",
    ]], mustFail: ["runs of 2", ORACLE] },
    // The walk passes a non-admitted, non-stored-only row (a persisted msg_icm_summary_* row).
    { id: "C1-walk-past-unadmitted", file: UTILS, changes: [[
        "        return row !== undefined && isStoredOnlyUserRow(row)\n",
        "        return row !== undefined && (isStoredOnlyUserRow(row) || row.info.id.startsWith(\"msg_icm_summary\")) // DELIBERATE MUTANT\n",
    ]], mustFail: ["a stopping row the lookup does not admit", ORACLE] },
    // The walk is not bounded by the named interval. (At a history edge an unbounded walk runs off
    // the end and coincides with the bounded one, so the edges test is not expected to see it.)
    { id: "C1-unbounded-walk", file: UTILS, changes: [[
        "            index >= namedStartIndex && index <= namedEndIndex;\n",
        "            index >= 0 && index < context.rawMessages.length; // DELIBERATE MUTANT\n",
    ]], mustFail: [
        "an interval of only stored-only rows gets the interval-only refusal",
        "the walk stays within the named interval",
        ORACLE,
    ] },
    // Ordering is checked only when neither side is stored-only (Revision 2's order).
    { id: "C1-order-after-walk", file: UTILS, changes: [[
        "    if (namedStartIndex > namedEndIndex) {\n",
        "    if (start.kind === \"hit\" && end.kind === \"hit\" && namedStartIndex > namedEndIndex) { // DELIBERATE MUTANT\n",
    ]], mustFail: ["a reversed range gets today's ordering refusal", ORACLE] },
    // The walk passes an active block's anchor (review F1).
    { id: "C1-no-anchor-guard", file: UTILS, changes: [[
        "            if (index !== stopIndex && anchorsActiveBlock(index)) return undefined\n",
        "            if (false && index !== stopIndex && anchorsActiveBlock(index)) return undefined // DELIBERATE MUTANT\n",
    ]], mustFail: [
        "start: a walk that would pass the anchor",
        "end: the mirror case",
        "an anchor at a skipped row other than the named one",
        ORACLE,
    ] },
    // A stopping row the lookup does not admit is substituted anyway.
    { id: "C1-admit-any-stop", file: UTILS, changes: [[
        "        const reference = used === undefined ? undefined : lookup.get(used)\n",
        "        const reference = used === undefined ? undefined : (lookup.get(used) ?? { kind: \"message\" as const, rawIndex: stopIndex, messageId: stopRow!.info.id }) // DELIBERATE MUTANT\n",
    ]], mustFail: ["a stopping row the lookup does not admit", ORACLE] },
    // An all-stored-only interval gets today's unavailable text instead of the interval-only one.
    { id: "C1-no-interval-refusal", file: UTILS, changes: [[
        "        throw new HiddenOnlyIntervalError(validStartId.ref, validEndId.ref)\n",
        "        throwCombinedIssues([unavailableBoundaryIssue(\"start\", validStartId.ref)]) // DELIBERATE MUTANT\n",
    ]], mustFail: [
        "an interval of only stored-only rows gets the interval-only refusal",
        "edges: all-stored-only intervals",
        "an interval of only stored-only rows is refused through the tool",
        ORACLE,
    ] },
    // The resolved reference keeps the NAMED row's raw index. Selection is unchanged (resolveRange
    // skips the row), so the oracle passes; only the progress-bar consumer test can see it.
    { id: "C1-named-rawIndex", file: UTILS, changes: [[
        "        normalized.push({ side, named: parsed.ref, used, skipped: high - low })\n        return reference\n",
        "        normalized.push({ side, named: parsed.ref, used, skipped: high - low })\n        return { ...reference, rawIndex: namedIndex } // DELIBERATE MUTANT\n",
    ]], mustFail: ["the operator progress bar reads the resolved indices"] },
    // The same corruption on the end side only (GPT code audit M1): selection, staging, result text
    // and logs are unchanged, so only the end-side progress-bar test can see it.
    { id: "C1-named-rawIndex-end", file: UTILS, changes: [[
        "        normalized.push({ side, named: parsed.ref, used, skipped: high - low })\n        return reference\n",
        "        normalized.push({ side, named: parsed.ref, used, skipped: high - low })\n        return side === \"end\" ? { ...reference, rawIndex: namedIndex } : reference // DELIBERATE MUTANT\n",
    ]], mustFail: ["the operator progress bar reads the resolved end index"] },
    // Authored provenance removed, which would make the staged records equal field for field.
    { id: "C1-provenance-dropped", file: TOOL, changes: [[
        "                        toolCtx.messageID,\n                        \"compress\",\n",
        "                        \"\", // DELIBERATE MUTANT\n                        \"compress\",\n",
    ]], mustFail: ["start: equal staged semantics", "end and both"] },
    // LINE-SPECIFIC: v1's P19-no-rebuild control has no site here (Core's ordinals supply refs).
    // This line's counterpart: the stopping row's ref computed by raw-index arithmetic instead of
    // read from the current maps, which an ordinal gap exposes.
    { id: "C1-ref-by-arithmetic", file: UTILS, changes: [[
        "        const used = stopRow ? state.messageRefs.byRawId.get(stopRow.info.id) : undefined\n",
        "        const used = stopRow ? `msg${String(stopIndex).padStart(4, \"0\")}` : undefined // DELIBERATE MUTANT\n",
    ]], mustFail: ["refs with an ordinal gap"] },
    // The C1 log lines lose the invocation's call ID, so the analyzer cannot join them exactly.
    { id: "C1-log-no-callID", file: TOOL, changes: [[
        "            const invocation = { messageID: toolCtx.messageID, callID: invocationCallId(toolCtx) }\n",
        "            const invocation = { messageID: toolCtx.messageID, callID: undefined as string | undefined } // DELIBERATE MUTANT\n",
    ]], mustFail: ["both C1 log lines end with the invoking messageID and callID"] },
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
            "--test", "--test-reporter=tap", test],
        { cwd: root, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
    } finally {
        writeFileSync(path, original)
        assert.deepEqual(readFileSync(path), original, `${control.id}: restore original bytes, including line endings`)
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const failed = [...output.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m.groups?.[0] ?? m[1])
    const missing = control.mustFail.filter((name) => !failed.some((f) => f.includes(name)))
    const validKill = result.status === 1 && !result.error && output.includes("ERR_ASSERTION") && missing.length === 0
    console.log(JSON.stringify({ control: control.id, exit: result.status, failedTests: failed.length, missing, byteRestored: true, validKill }))
    if (!validKill) {
        console.error(output)
        throw new Error(`${control.id}: the named tests did not all fail on an assertion`)
    }
    killed++
}
assert.ok(killed > 0, "unknown control selector")
console.log(`CP082 deliberately broken variants killed: ${killed}; all original source bytes restored.`)
