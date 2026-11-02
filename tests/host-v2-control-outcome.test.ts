import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { controlOutcome, matchedPassingTest } from "../scripts/m1b-control-outcome.mjs"

test("control preflight admits only the exact R84 asset and rejects its confusable backup before copying", () => {
    const root = fileURLToPath(new URL("../", import.meta.url))
    const item = { id: "r84-admission", file: "testing/icm3-a6/walk-driver.ts",
        from: "function compareRestartHistory(", to: "function alteredRestartHistory(",
        tests: ["tests/host-v2-a6-pr05.test.ts"], pattern: "^PR05 predicate", expect: "killed" }
    for (const positive of [true, false]) {
        const spec = path.join(tmpdir(), `icm-preflight-${randomUUID()}.json`)
        writeFileSync(spec, JSON.stringify([{ ...item, file: item.file + (positive ? "" : ".backup") }]))
        const result = spawnSync(process.execPath, ["scripts/m1b-guard-controls.mjs", "--m2b", "--preflight", spec],
            { cwd: root, encoding: "utf8", timeout: 30000 })
        assert.ifError(result.error)
        if (positive) {
            assert.equal(result.status, 0, result.stderr)
            assert.match(result.stdout, /1 exact physical sites verified/)
        } else {
            assert.notEqual(result.status, 0)
            assert.match(result.stderr, /AssertionError/)
            assert.doesNotMatch(result.stderr, /ENOENT/, "reject before opening a confusable path")
        }
    }
})

test("physical-control classifier distinguishes a named assertion from quoted child module errors", () => {
    const tap = (code: string, message: string) => `TAP version 13
# Subtest: packet contract
not ok 1 - packet contract
  ---
  failureType: 'testCodeFailure'
  error: |-
    ${message}
      code: 'ERR_MODULE_NOT_FOUND'
  code: '${code}'
  ...
`
    const missing = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module: expected child outcome"
    assert.equal(controlOutcome(1, tap("ERR_ASSERTION", missing)), "killed")
    const passing = "ok 1 - passing control\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n"
    assert.equal(controlOutcome(1, passing + tap("ERR_ASSERTION", missing)), "killed")
    assert.equal(controlOutcome(1, passing), "invalid")
    assert.equal(controlOutcome(1, tap("ERR_MODULE_NOT_FOUND", missing)), "invalid")
    assert.equal(
        controlOutcome(1, tap("ERR_TEST_FAILURE", "SyntaxError: invalid source")),
        "invalid",
    )
    assert.equal(
        controlOutcome(1, tap("ERR_TEST_FAILURE", "quoted code: 'ERR_ASSERTION'")),
        "invalid",
    )
    assert.equal(controlOutcome(1, "SyntaxError: no test loaded"), "invalid")
    assert.equal(controlOutcome(0, tap("ERR_ASSERTION", missing)), "survived")
})

test("M2a control baseline requires the named passing leaf, not a skipped header or suite", () => {
    const leaf = (name: string, type = "test", indent = "") =>
        `${indent}ok 1 - ${name}\n${indent}  ---\n${indent}  duration_ms: 1\n${indent}  type: '${type}'\n${indent}  ...\n`
    assert.equal(matchedPassingTest(leaf("wanted control"), "^wanted"), true)
    assert.equal(matchedPassingTest(leaf("wanted control", "test", "    "), "^wanted"), true)
    const unrelated = leaf("other passing case")
    assert.equal(matchedPassingTest(unrelated + "# Subtest: wanted control\n" + leaf("wanted control # SKIP"), "^wanted"), false)
    assert.equal(matchedPassingTest(unrelated + leaf("wanted control # TODO later"), "^wanted"), false)
    assert.equal(matchedPassingTest(unrelated + leaf("wanted control", "suite"), "^wanted"), false)
    assert.equal(matchedPassingTest(unrelated + leaf("wanted control").replace("ok 1", "not ok 1"), "^wanted"), false)
    assert.equal(matchedPassingTest(unrelated, "^wanted"), false)
})
