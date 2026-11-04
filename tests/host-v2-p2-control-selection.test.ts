import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const root = fileURLToPath(new URL("..", import.meta.url))
const preflight = (ids: string) => spawnSync(process.execPath, [
    "scripts/m1b-guard-controls.mjs", "--m2a", "--preflight", `--ids=${ids}`,
    "scripts/m2c-guard-controls.json",
], { cwd: root, encoding: "utf8" })

test("P2 physical selection: exact IDs select only their canonical sites", () => {
    const result = preflight("F1-feature-off-restore,F5-stale-cas-nonempty-rejected")
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^2 exact physical sites verified\s*$/)
})

test("P2 physical selection control: a confusable missing ID cannot silently drop a control", () => {
    const result = preflight("F1-feature-off-restore,F5-stale-cas-nonempty-rejecteD")
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /selected control ID not found: F5-stale-cas-nonempty-rejecteD/)
    assert.doesNotMatch(result.stdout, /physical sites verified/)
})

test("P2 physical selection control: duplicate and empty IDs are refused", () => {
    for (const ids of ["F1-feature-off-restore,F1-feature-off-restore", "F1-feature-off-restore,"]) {
        const result = preflight(ids)
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /selected IDs must be unique|select exact nonempty control IDs/)
    }
})
