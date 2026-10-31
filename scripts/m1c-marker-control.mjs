// Run a physically applied control. This driver NEVER edits source or writes receipts.
// Source perturbation/restoration belongs to apply_patch; raw stdout is the receipt.
import { spawnSync } from "node:child_process"

const [label, expected, pattern, ...files] = process.argv.slice(2)
if (!label || !["passed", "killed", "invalid"].includes(expected) || !pattern || !files.length)
    throw new Error("Expected: label passed|killed|invalid test-name-pattern test-file...")
const run = spawnSync(process.execPath, [
    "--import", "tsx", "--import", "./tests/xdg-isolate.mjs", "--test",
    "--test-reporter=spec", "--test-name-pattern", pattern, ...files,
], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
const output = (run.stdout ?? "") + (run.stderr ?? "")
const passed = Number(/(?:ℹ|#) pass (\d+)/.exec(output)?.[1] ?? 0)
const failed = Number(/(?:ℹ|#) fail (\d+)/.exec(output)?.[1] ?? 0)
// Node reports a passing FILE when the pattern matches no leaf tests. Counts
// alone would silently certify an empty control; require a matching test name.
const names = new RegExp(pattern)
const matched = output.split(/\r?\n/).some((line) => /^\s*[✔✖]/u.test(line) && names.test(line))
const result = matched && run.status === 0 && passed > 0 ? "passed"
    : matched && run.status === 1 && failed > 0 && output.includes("ERR_ASSERTION") ? "killed" : "invalid"
process.stdout.write(output)
console.log(JSON.stringify({ label, expected, result, exit: run.status, passed, failed, matched }))
if (result !== expected) process.exitCode = 2
