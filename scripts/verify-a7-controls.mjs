// A7 audit fixes (A7-01, A7-02, A7-05): deliberately broken production variants, never a mocked
// replacement. Each mutation is byte-restored in finally; a load error, timeout, an empty selection or
// a failure outside the expected named tests is NOT a killed mutant. Requires the ICM_V1_* oracle
// settings the Full suite uses (A7-02's v1 control runs the pinned v1 save/restore).
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const test = "tests/host-v2-a7-fixes.test.ts"
const controls = [
    { id: "A7-01-explicit-latest", file: "lib/host/v2/command-services.ts", pattern: "A7-01",
        // The pre-fix command read: an explicit neutral boundary, published as the session's.
        changes: [["                logger.forSession(id),\n                undefined,\n", "                logger.forSession(id),\n                \"latest\",\n"]],
        failures: ["A7-01 fallback-model", "A7-01 matching-model", "A7-01 cold-command", "A7-01 operator /icm stats"] },
    { id: "A7-02-no-return", file: "lib/host/v2/lifecycle.ts", pattern: "A7-02",
        changes: [["    policy.initManagementUsedThisEpoch = record.used\n    return true\n", "    return false\n"]],
        failures: ["A7-02 optimize: a restart returns", "A7-02 fork controls", "A7-02 cold lifecycle ingress"] },
    { id: "A7-02-no-command-diagnostic", file: "lib/host/v2/command-services.ts", pattern: "A7-02",
        changes: [["                                          phaseOpen: true as const,\n", ""]],
        // The stale-epoch control's premise is the command-written diagnostic.
        failures: ["A7-02 optimize: a restart returns", "A7-02 optimize control: a stale-epoch", "A7-02 fork controls", "A7-02 cold lifecycle ingress"] },
    { id: "A7-02-close-unrecorded", file: "lib/host/v2/policy-event.ts", pattern: "A7-02",
        changes: [["const phaseEvent = !!heldRecord &&", "const phaseEvent = false && !!heldRecord &&"]],
        failures: ["A7-02 optimize: a restart returns", "A7-02 optimize control: a normally closed", "A7-02 fork controls", "A7-02 cold lifecycle ingress"] },
    { id: "A7-02-no-epoch-guard", file: "lib/host/v2/lifecycle.ts", pattern: "A7-02",
        changes: [["record.phaseOpen !== true || record.epoch !== state.checkpointEpoch ||", "record.phaseOpen !== true ||"]],
        failures: ["A7-02 optimize control: a stale-epoch"] },
    { id: "A7-02-cold-publication-overwrites", file: "lib/host/v2/lifecycle.ts", pattern: "A7-02",
        // RECHECK-01: cold lifecycle publication rewrites history without re-returning the opportunity.
        changes: [["                if (cold) returnInterruptedInitOpportunity(target.policy, next)\n", ""]],
        failures: ["A7-02 cold lifecycle ingress"] },
    { id: "A7-05-bind-after-floor", file: "lib/host/v2/driver-services.ts", pattern: "A7-05",
        // The pre-fix order: the cut is published to whichever preparation is current after the floor's read.
        changes: [["        const publish = kernel.bindPrepared(input)\n        await floor.prepared(input)\n        await publish()\n",
            "        await floor.prepared(input)\n        await kernel.prepared(input)\n"]],
        failures: ["A7-05 late:", "A7-05 error-recovery ingress", "A7-05 same-row attempts"] },
    { id: "A7-05-borrow-facts", file: "lib/host/v2/accounting.ts", pattern: "A7-05",
        changes: [["await observeRequest(slot, { ...prep.facts, assistantMessageID: input.assistantMessageID })\n        }\n    }",
            "await observeRequest(slot, { ...(preparations.get(slot) ?? prep).facts, assistantMessageID: input.assistantMessageID })\n        }\n    }"]],
        failures: ["A7-05 no-project fallback"] },
]

const run = (pattern) => spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs",
    "--test", "--test-reporter=tap", `--test-name-pattern=${pattern}`, test],
{ cwd: root, encoding: "utf8", timeout: 300_000, maxBuffer: 32 * 1024 * 1024 })
const footer = (output, name) => Number(output.match(new RegExp(`^# ${name} (\\d+)\\r?$`, "m"))?.[1])
/** Executed tests: TAP results typed `test`, never node's file-level wrapper for an empty selection. */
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
const failed = (output) => [...output.matchAll(/^not ok \d+ - ([^\r\n]+)/gm)].map((match) => match[1])

const baselines = new Map()
const baseline = (pattern) => {
    if (baselines.has(pattern)) return baselines.get(pattern)
    const result = run(pattern), output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const selected = population(output)
    const valid = result.status === 0 && !result.error && footer(output, "fail") === 0 && selected > 0
    console.log(JSON.stringify({ baseline: pattern, exit: result.status, selected, valid }))
    if (!valid) { console.error(output); throw new Error(`unmutated selector "${pattern}" must select passing tests`) }
    baselines.set(pattern, selected)
    return selected
}

let killed = 0
for (const control of controls) {
    if (process.argv[2] && process.argv[2] !== control.id) continue
    const selected = baseline(control.pattern)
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
        result = run(control.pattern)
    } finally {
        writeFileSync(path, original)
        assert.deepEqual(readFileSync(path), original, `${control.id}: restore original bytes, including line endings`)
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const names = failed(output)
    const expected = control.failures.every((prefix) => names.filter((name) => name.startsWith(prefix)).length === 1)
    const validKill = result.status === 1 && !result.error && output.includes("ERR_ASSERTION") &&
        population(output) === selected && names.length === control.failures.length && expected
    console.log(JSON.stringify({ control: control.id, exit: result.status, selected: population(output), byteRestored: true,
        validKill, failed: names }))
    if (!validKill) {
        console.error(output)
        throw new Error(`${control.id}: did not produce the required assertion-only failure population`)
    }
    killed++
}
assert.ok(killed > 0, "unknown control selector")
console.log(`A7 deliberately broken variants killed: ${killed}; all original source bytes restored.`)
