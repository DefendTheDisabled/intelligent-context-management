import { test } from "node:test"
import { witnessNativeForkUnit } from "./host-v2-fork-unit-fixture"

// R47 replacement for v1 reduced-carry warning/migration/cutoff assertions in L6c
// and T11's reduced arm. M3's degraded legacy conversion is NOT waived here.
test("R47 Core whole-unit positive: lifecycle/read and cold restore carry synthesis with no phantom graph", async () => {
    await witnessNativeForkUnit(false)
})
test("R47 Core partial-unit negative: reopened anchor drops the whole unit; own bound reading replaces unbound inherited usage", async () => {
    await witnessNativeForkUnit(true)
})
