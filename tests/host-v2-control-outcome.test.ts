import assert from "node:assert/strict"
import { test } from "node:test"
import { controlOutcome } from "../scripts/m1b-control-outcome.mjs"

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
