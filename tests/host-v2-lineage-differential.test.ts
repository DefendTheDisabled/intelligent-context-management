import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeAdapter } from "../.c0/packages/core/test/acf/context/fake-adapter"
import { runContracts, type Harness } from "../.c0/packages/core/test/acf/context/suite"
import { lineage, applies } from "../.c0/packages/core/src/acf/context/present"
import type { Boundary, ContextDomain, View } from "../.c0/packages/plugin/src/promise/acf-context"
import { policyRecords } from "../lib/host/v2/records/read"
import { readHandoverBoundary, scopeToHandover } from "../lib/host/v2/handover"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow, facts, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import * as runtime from "@opencode/plugin/promise/acf-context"
import pin from "../c0-pin.json"
import { retirementSubcases, type RetirementEvidence } from "./host-v2-retirement-differential"

import { v1OracleSkip } from "./v1-phase-oracle"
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
        linked = 0,
        masked = 0,
        nativeSkips = 0,
        afterReturn = 0
    const differences: string[] = [],
        replacementDifferences: string[] = [],
        negativeDifferences: string[] = []
    const ids = (records: View["records"]) => records.map((record) => record.id).sort()
    // Independent replacement using ONLY the exported functions, including ICM's
    // masked-predecessor closure. !== false is the confusable, intentionally wrong
    // carrier selection; it must disagree on the official corpus.
    const replacement = (view: View, negative = false) => {
        const population = { lo: view.population!.boundary, hi: Number.MAX_SAFE_INTEGER }
        const resolved = runtime.lineage(
            view.records.filter((record) => !record.retired),
            population,
        )
        const carriers = new Set(
            view.records
                .filter(
                    (record) =>
                        !record.retired &&
                        record.kind === "carrier" &&
                        (negative
                            ? resolved.get(record.id) !== false
                            : resolved.get(record.id) === true),
                )
                .map((record) => record.id),
        )
        const candidates = new Map(
            view.records
                .filter(
                    (record) =>
                        !record.retired &&
                        (record.kind === "carrier"
                            ? carriers.has(record.id)
                            : record.record?.kind === "hideCarrier"
                              ? carriers.has(record.record.carrier)
                              : runtime.applies(record, population, resolved)),
                )
                .map((record) => [record.id, record]),
        )
        const selected = new Set<string>()
        const pending = [...candidates.values()]
            .filter((record) => !record.masked)
            .map((record) => record.id)
        for (const id of pending) {
            if (selected.has(id)) continue
            const record = candidates.get(id)
            if (!record) continue
            selected.add(id)
            pending.push(...record.supersedes)
        }
        return view.records.filter((record) => selected.has(record.id))
    }
    const observe = (host: Harness, operation: string) => {
        const state = ++states
        // Start ALL reads synchronously, including after synchronous mutations;
        // no later fixture action can replace the snapshot being compared.
        const status = host.drive.status()
        assert.ok(!("then" in status), "the fake must provide a synchronous status snapshot")
        // Do not even read owner metadata in a native-mode observation.
        if (status.mode === "native") {
            nativeSkips++
            return
        }
        const bodies = host.domain.bodies(host.sessionID, undefined, { presented: false })
        const views = boundaries.map((boundary) =>
            host.domain.view(host.sessionID, { presented: false, bodies: true, boundary }),
        )
        checks.push(
            Promise.all([bodies, Promise.all(views)])
                .then(([bodies, views]) => {
                    const seqs = new Map(views[0].rows.map((row) => [row.id, row.seq]))
                    const handovers = bodies
                        .flatMap((body) => {
                            const acf = body.metadata?.acf as
                                | { handover?: { owner?: unknown }; copyOf?: unknown }
                                | undefined
                            return body.type === "compaction" &&
                                body.status === "completed" &&
                                acf?.copyOf === undefined &&
                                typeof acf?.handover?.owner === "string"
                                ? [seqs.get(body.id)!]
                                : []
                        })
                        .filter((seq) => seq !== undefined)
                    const H = handovers.length ? Math.max(...handovers) : undefined
                    if (H !== undefined) afterReturn++
                    for (const [index, view] of views.entries()) {
                        if (!view.population || !view.records.length) continue
                        // Scope to the latest MARKED H, never enrolledSeq or the
                        // serving-model population boundary. Durable metadata stays stored.
                        const scoped =
                            H === undefined
                                ? view
                                : {
                                      ...view,
                                      rows: view.rows.filter((row) => row.seq >= H),
                                      records: view.records.filter(
                                          (record) => record.createdSeq > H,
                                      ),
                                      commits: view.commits.filter((commit) => commit.revision > H),
                                  }
                        const population = {
                            lo: view.population.boundary,
                            hi: Number.MAX_SAFE_INTEGER,
                        }
                        const resolved = lineage(
                            scoped.records.filter((record) => !record.retired),
                            population,
                        )
                        const expected = scoped.records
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
                        let selected!: ReturnType<typeof policyRecords>
                        assert.doesNotThrow(() => {
                            selected = policyRecords(scoped, runtime)
                        })
                        const actual = selected
                            .filter((record) => !record.masked && record.kind !== "hideCarrier")
                            .map((record) => record.id)
                            .sort()
                        comparisons++
                        if (scoped.records.some((record) => record.unit !== undefined)) linked++
                        if (scoped.records.some((record) => record.masked)) masked++
                        const label = `state ${state}/${operation}/${index}`
                        if (JSON.stringify(actual) !== JSON.stringify(expected))
                            differences.push(label)
                        const replaced = replacement(scoped)
                        if (JSON.stringify(ids(selected)) !== JSON.stringify(ids(replaced)))
                            replacementDifferences.push(label)
                        if (
                            JSON.stringify(ids(selected)) !==
                            JSON.stringify(ids(replacement(scoped, true)))
                        )
                            negativeDifferences.push(label)
                        if (H !== undefined) {
                            assert.ok(
                                selected.every((record) => record.createdSeq > H),
                                `${label}: pre-H record reached post-H rows`,
                            )
                            assert.ok(scoped.rows.every((row) => row.seq >= H))
                            assert.ok(scoped.commits.every((commit) => commit.revision > H))
                        }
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
        })
        const synchronous = new Set(["bound", "append", "reopen", "reading"])
        const asynchronous = new Set([
            "enroll",
            "preRender",
            "revert",
            "retire",
            "floor",
            "prepared",
            "handover",
            "returned",
            "configure",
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
    assert.deepEqual(differences, [], "actual ICM policy selection equals Core's applicable set")
    assert.deepEqual(
        replacementDifferences,
        [],
        "actual ICM policy selection equals the exported-function replacement",
    )
    assert.ok(
        negativeDifferences.length > 0,
        "confusable carrier-selection mutant must genuinely find differences",
    )
    assert.equal(
        result.fixtures,
        pin.results.scenarios,
        "the official runner covers all four pinned fixture files",
    )
    assert.ok(
        comparisons > 0 && linked > 0 && masked > 0 && nativeSkips > 0 && afterReturn > 0,
        `nonempty selection/link/mask/native/return coverage: ${comparisons}/${linked}/${masked}/${nativeSkips}/${afterReturn}`,
    )
    t.diagnostic(
        `${result.fixtures} official scenarios; ${states} states; ${comparisons} comparisons (${linked} linked, ${masked} masked); ${nativeSkips} native skips; ${afterReturn} after-return states; ${differences.length} Core differences; ${replacementDifferences.length} replacement differences; ${negativeDifferences.length} negative differences. floor/prepared are replayed for resulting applicability, not timing qualification.`,
    )
})

test("marked handover scope rejects a pre-H unlinked record; native checkpoints and return enrollment are not the cut", async () => {
    const original = decodeRow({
        id: "msg_scope_body",
        type: "assistant",
        agent: "build",
        model: { providerID: "test", id: "model" },
        time: { created: 2, completed: 3 },
        content: [
            {
                type: "tool",
                id: "call_scope_body",
                name: "read",
                time: { created: 2, completed: 3 },
                state: { status: "completed", input: {}, content: [{ type: "text", text: "raw" }] },
            },
        ],
    })
    const core = createFake(
        [
            {
                seq: 1,
                message: decodeRow({
                    id: "msg_scope_goal",
                    type: "user",
                    text: "Goal",
                    time: { created: 1 },
                }),
            },
            { seq: 2, message: original },
        ],
        { sessionID: SESSION },
    )
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts(0, SESSION))
    const committed = await core.domain.commit(SESSION, {
        base: (await core.domain.view(SESSION, { presented: false })).revision,
        author: { kind: "preparation" },
        records: [
            {
                id: "pre-H-unlinked",
                kind: "replace",
                target: { messageID: original.id, callID: "call_scope_body" },
                field: "tool.output",
                value: "managed",
            },
        ],
    })
    assert.equal(committed.ok, true, JSON.stringify(committed))
    const handed = await core.drive.handover({ eventID: "evt_scope_handover" })
    assert.ok(handed)
    assert.equal(core.drive.status().mode, "native")
    const nativeSeq = core.drive.snapshot().clock + 1
    core.drive.append({
        seq: nativeSeq,
        message: decodeRow({
            id: "msg_scope_native_checkpoint",
            type: "compaction",
            status: "completed",
            reason: "manual",
            summary: "Native compaction while handed over",
            time: { created: nativeSeq },
        }),
    })
    assert.equal(await core.drive.returned(), true)
    const view = await core.domain.view(SESSION, {
        presented: false,
        bodies: true,
        boundary: "latest",
    })
    const H = await readHandoverBoundary(core.domain, SESSION, view, true)
    assert.equal(
        H,
        handed.boundary.seq,
        "the latest plain native checkpoint is not a handover mark",
    )
    assert.notEqual(H, view.enrolledSeq, "return enrollment is later than the handover boundary")
    assert.notEqual(
        H,
        view.population?.boundary,
        "serving population is the later native checkpoint",
    )
    assert.deepEqual(
        policyRecords(view, runtime).map((record) => record.id),
        ["pre-H-unlinked"],
        "confusable unscoped negative really leaks the unlinked metadata",
    )
    const scoped = scopeToHandover(view, H)
    assert.deepEqual(policyRecords(scoped, runtime), [])
    assert.ok(scoped.rows.some((row) => row.id === handed.boundary.id))
    assert.ok(
        handed.copies.every((id) => scoped.rows.some((row) => row.id === id)),
        "do not scope copied rows away at enrolledSeq or population.boundary",
    )
    assert.ok(scoped.commits.every((commit) => commit.revision > H!))
    assert.ok(
        view.records.some((record) => record.id === "pre-H-unlinked"),
        "scoping is a read, not durable record removal",
    )
})

// R74: Core applies a linked record by its stored anchor, not by carrier liveness, so the members of
// an owner-retired carrier keep presenting. The test above compares selected record IDs; this one
// compares what is PRESENTED: Core's presentation, the actual readRecordGraph/readPolicyView, and the
// pinned v1 renderer fed an independently built FLOOR + legacy-unanchored state.
// Raw owner retirement is NOT a v1 tool operation, and nothing here is a converter or kept-cut claim.
test("permanent retirement semantic differential: owner-retired units keep applying by stored anchor in ICM, retained v1 and Core", { skip: v1OracleSkip() }, async (t) => {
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
