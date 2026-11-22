// Author: Partner-GPT 2026-11-01T05:26-06:00
// Edited by: Partner-GPT 2026-11-01T06:30-06:00 — named partial-floor and induced-revision discriminators.
// Named R79 baselines for independent native-v1 consumption and physical controls.
import { test } from "node:test"
import { returnedBConsumption } from "./host-v2-retirement-differential"

import { v1OracleSkip } from "./v1-phase-oracle"
test("R79 returned B conditional product-only queue consume preserves visible bodies and historical evidence", { skip: v1OracleSkip() }, async () => {
    await returnedBConsumption("product-only")
})

test("R79 returned B raw-range consume directly selects the visible bodies", { skip: v1OracleSkip() }, async () => {
    await returnedBConsumption("raw-range")
})

test("R79 returned B anchor-only public consume keeps the other raw body visible", { skip: v1OracleSkip() }, async () => {
    await returnedBConsumption("anchor-only")
})

test("R79 partial-unit projection floor hides a new row outside the old orphan floor", { skip: v1OracleSkip() }, async (t) => {
    const evidence = await returnedBConsumption("partial-floor")
    t.diagnostic(`${evidence.states} presented states; ${evidence.comparisons} comparisons`)
})

test("R79 partial-unit induced revisions survive legacy downgrade and full-population re-entry", { skip: v1OracleSkip() }, async (t) => {
    const evidence = await returnedBConsumption("partial-induced")
    t.diagnostic(`${evidence.states} presented states; ${evidence.comparisons} comparisons`)
})
