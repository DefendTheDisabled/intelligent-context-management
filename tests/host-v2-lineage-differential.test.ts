import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeAdapter } from "../.c0/packages/core/test/acf/context/fake-adapter"
import { runContracts, type Harness } from "../.c0/packages/core/test/acf/context/suite"
import { lineage, applies } from "../.c0/packages/core/src/acf/context/present"
import type { Boundary, ContextDomain } from "../.c0/packages/plugin/src/promise/acf-context"
import { policyRecords } from "../lib/host/v2/records/read"
import * as runtime from "@opencode/plugin/promise/acf-context"
import pin from "../c0-pin.json"
import { retirementSubcases, type RetirementEvidence } from "./host-v2-retirement-differential"

// Core's runtime functions own the rule. Keep ICM's selection and masked-history
// layer honest against Core's applicable set at every re-pin.
test("permanent lineage differential: every C0 fixture state matches Core's exported lineage/applies", async (t) => {
    const adapter = fakeAdapter()
    const originals = new WeakMap<Harness, Harness>()
    const checks: Promise<unknown>[] = []
    const boundaries = [
        "latest",
        "local",
        { providerID: "test", id: "a" },
        { providerID: "test", id: "b" },
    ] as Boundary[]
    let states = 0,
        comparisons = 0,
        linked = 0
    const observe = (host: Harness, operation: string) => {
        const state = ++states
        // Start ALL reads synchronously, including after synchronous mutations;
        // no later fixture action can replace the snapshot being compared.
        const views = boundaries.map((boundary) =>
            host.domain.view(host.sessionID, { presented: false, boundary }),
        )
        checks.push(
            Promise.all(views)
                .then((views) => {
                    for (const [index, view] of views.entries()) {
                        if (!view.population || !view.records.length) continue
                        const population = {
                            lo: view.population.boundary,
                            hi: Number.MAX_SAFE_INTEGER,
                        }
                        const resolved = lineage(
                            view.records.filter((record) => !record.retired),
                            population,
                        )
                        const expected = view.records
                            .filter(
                                (record) =>
                                    !record.retired &&
                                    !record.masked &&
                                    record.kind !== "hideCarrier" &&
                                    applies(record, population, resolved) &&
                                    (record.kind !== "carrier" ||
                                        (record.anchorSeq !== undefined &&
                                            record.anchorSeq >= population.lo)),
                            )
                            .map((record) => record.id)
                            .sort()
                        let actual!: string[]
                        assert.doesNotThrow(() => {
                            actual = policyRecords(view, runtime)
                                .filter((record) => !record.masked && record.kind !== "hideCarrier")
                                .map((record) => record.id)
                                .sort()
                        })
                        comparisons++
                        if (view.records.some((record) => record.unit !== undefined)) linked++
                        assert.deepEqual(
                            actual,
                            expected,
                            `state ${state}/${operation}/${index}: ${JSON.stringify(view.records)}`,
                        )
                    }
                })
                .then(
                    () => undefined,
                    (error) => error,
                ),
        )
    }
    const wrap = (host: Harness): Harness => {
        const domain = (source: ContextDomain): ContextDomain => ({
            ...source,
            async commit(...args) {
                const result = await source.commit(...args)
                observe(host, "commit")
                return result
            },
            async release(...args) {
                const result = await source.release(...args)
                observe(host, "release")
                return result
            },
            async reenroll(...args) {
                const result = await source.reenroll(...args)
                observe(host, "reenroll")
                return result
            },
        })
        const synchronous = new Set(["bound", "append", "reopen", "reading"])
        const asynchronous = new Set([
            "enroll",
            "preRender",
            "revert",
            "retire",
            "floor",
            "prepared",
        ])
        const drive = Object.fromEntries(
            Object.entries(host.drive).map(([key, value]) => {
                const fn = value as (...args: any[]) => any
                if (key === "fork") return [key, async (...args: any[]) => wrap(await fn(...args))]
                if (synchronous.has(key))
                    return [
                        key,
                        (...args: any[]) => {
                            const result = fn(...args)
                            observe(host, key)
                            return result
                        },
                    ]
                if (asynchronous.has(key))
                    return [
                        key,
                        async (...args: any[]) => {
                            const result = await fn(...args)
                            observe(host, key)
                            return result
                        },
                    ]
                return [key, value]
            }),
        ) as unknown as Harness["drive"]
        const wrapped: Harness = {
            ...host,
            domain: domain(host.domain),
            asOwner: (owner) => domain(host.asOwner(owner)),
            drive,
        }
        originals.set(wrapped, host)
        observe(host, "create/restart/fork")
        return wrapped
    }
    let result!: Awaited<ReturnType<typeof runContracts>>
    await assert.doesNotReject(async () => {
        result = await runContracts({
            create: async (...args) => wrap(await adapter.create(...args)),
            restart: async (host) => wrap(await adapter.restart(originals.get(host)!)),
        })
    })
    const failures = (await Promise.all(checks)).filter((error) => error !== undefined)
    assert.deepEqual(failures, [], "no skipped exceptions or differential mismatches")
    assert.equal(
        result.fixtures,
        pin.results.scenarios,
        "the official runner covers all four pinned fixture files",
    )
    assert.ok(
        states >= 236 && comparisons >= 824 && linked >= 244,
        `state/comparison coverage: ${states}/${comparisons}/${linked}`,
    )
    t.diagnostic(
        `${result.fixtures} official scenarios; ${states} observed states; ${comparisons} comparisons (${linked} with units)`,
    )
})

// R74: Core applies a linked record by its stored anchor, not by carrier liveness, so the members of
// an owner-retired carrier keep presenting. The test above compares selected record IDs; this one
// compares what is PRESENTED: Core's presentation, the actual readRecordGraph/readPolicyView, and the
// pinned v1 renderer fed an independently built FLOOR + legacy-unanchored state.
// Raw owner retirement is NOT a v1 tool operation, and nothing here is a converter or kept-cut claim.
test("permanent retirement semantic differential: owner-retired units keep applying by stored anchor in ICM, retained v1 and Core", async (t) => {
    const done: RetirementEvidence[] = []
    for (const subcase of retirementSubcases)
        await t.test(subcase.name, async (subtest) => {
            done.push(await subcase.run(subtest))
        })
    // A failed subcase is already reported by its own subtest.
    if (done.length !== retirementSubcases.length) return
    const states = done.reduce((sum, item) => sum + item.states, 0)
    const comparisons = done.reduce((sum, item) => sum + item.comparisons, 0)
    assert.ok(
        done.length === 15 && states === 61 && comparisons === 426,
        `state/comparison coverage: ${done.length}/${states}/${comparisons}`,
    )
    t.diagnostic(`${done.length} subcases; ${states} presented states; ${comparisons} comparisons`)
})
