import assert from "node:assert/strict"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow as CoreRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { readAppliedCallEvidence, authoredAt } from "../lib/host/v2/records/read"
import { readRecordGraph } from "./host-v2-record-oracle"
import {
    createAppliedCallReconciler,
    applicationOwnership,
    planApplicationAppliedCalls,
    planAppliedCalls,
    readAppliedCallAccounting as readAccountingAt,
    type AppliedCallRestore,
} from "../lib/host/v2/applied-calls"
import { commitFinishedGraph, type FinishedGraph } from "../lib/host/v2/records/compile"
import type { RecordCore, CoreCommit, CoreRecord, CoreResult } from "../lib/host/v2/records/types"
import {
    deriveAppliedCallIndex,
    applyAppliedCallPlaceholders,
    appliedSummaryPlaceholder,
    APPLIED_DISTILLATION_PLACEHOLDER,
} from "../lib/messages/active-representation"
import type { OverflowTokenCounter } from "../lib/token-utils"
import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return"
/** CP-ctx-090: an applied compress call shows input `{}` beside a result note naming its block. */
const assertMarker = (call: { input: any; output: string }, block = 1) => {
    assert.deepEqual(call.input, {})
    assert.match(call.output, new RegExp(`^ICM · This call's summary became block b${block}, after which ICM pruned `))
}
import {
    recordsToolBridge,
    type RecordApplicationValuation,
} from "../lib/host/v2/records/tool-bridge"
import { encodeIcmV2State } from "../lib/host/v2/state"
import type { AppliedCallSelectionContext } from "../lib/host/v2/applied-call-policy"
import { beginIcmApplication } from "../lib/host/v2/state-commit"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { appliedCompressNote } from "../lib/messages/applied-call-note"

import { v1PresenterOracle, v1PresenterOracleSkip } from "./v1-phase-oracle"
const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }
// Tests use the current request; production passes Core's pinned project/floor facts.
const readAppliedCallAccounting = async (
    core: RecordCore,
    input: Pick<ReturnType<typeof facts>, "sessionID">,
    options: { afterRevision?: number; view?: Awaited<ReturnType<RecordCore["view"]>> } = {},
) => {
    const view = options.view ?? (await core.view(input.sessionID, { presented: false }))
    return readAccountingAt(core, { sessionID: input.sessionID, revision: view.revision }, options)
}
const mid = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const product = "Findings with their rationale and unresolved consequences. ".repeat(40)
const input = { targets: [{ id: "msg0001-body12", distillation: product }] }
const tool = (id: string, name = "read", args: object = {}) => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input: args, content: [{ type: "text", text: "raw output" }] },
    time: { created: 2, completed: 3 },
})
const row = (seq: number, name: string, type: string, extra: object = {}): CoreRow => ({
    seq,
    message: decodeRow({
        id: mid(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant"
            ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
            : {}),
        ...extra,
    }),
})
const counter = (
    kind = "A",
    count: (text: string) => number = (text) => text.length,
): OverflowTokenCounter => ({ kind, count, countBatch: (texts) => count(texts.join(" ")) })
function slot(): RecordsSession {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState()
    slot.policy.sessionId = SESSION
    slot.policy.agentName = "build"
    return slot
}
const source = (same = false, unsettled = false) => [
    row(1, "user", "user", { text: "goal" }),
    row(2, "body", "assistant", { content: [tool("call_body123")] }),
    ...(!same
        ? [
              row(3, "stage", "assistant", {
                  content: [tool("call_STAGE123", "extract-distill", input)],
                  ...(unsettled ? { time: { created: 3 } } : {}),
              }),
          ]
        : []),
    row(4, "execute", "assistant", {
        content: [
            ...(same ? [tool("call_STAGE123", "extract-distill", input)] : []),
            tool("call_EXECUTE", "execute-management"),
        ],
    }),
]
const productRecord = (same = false): CoreRecord => ({
    id: "product",
    kind: "replace",
    field: "tool.output",
    target: { messageID: mid("body"), callID: "call_body123" },
    value: product,
    meta: {
        v: 2,
        kind: "tool",
        source: "extract-distill",
        form: "extract-distill",
        authored: { seq: same ? 4 : 3, callId: "call_STAGE123" },
    },
})
async function fixture(same = false, unsettled = false, install = true, custom?: CoreRow[]) {
    const raw = custom ?? source(same, unsettled),
        core = createFake(raw, { sessionID: SESSION })
    let wrappedPre: ((input: any) => Promise<void>) | undefined
    let unrelatedRuns = 0
    await core.domain.register({
        ...FOUNDATION_OWNER,
        labels: null,
        owns: async () => true,
        hooks: {
            ...FOUNDATION_OWNER.hooks,
            preRender: async (input) => {
                await wrappedPre?.(input)
                unrelatedRuns++
            },
        },
    })
    await core.drive.enroll(facts())
    const cfg = structuredClone(defaultConfig)
    cfg.contextAwareness.stepProtection = 0
    const entry = slot(),
        jobs: Promise<void>[] = [],
        restores: AppliedCallRestore[] = [],
        logs: unknown[] = [],
        warnings: unknown[] = []
    let selected = counter(),
        clock = () => 0
    let rejection: CoreResult | undefined,
        beforeBodies: (() => Promise<void>) | undefined,
        active = true
    let suppressed = new Set<number>()
    const selections: AppliedCallSelectionContext[] = []
    const batches: CoreCommit[] = [],
        bodyReads: (readonly string[] | undefined)[] = []
    const domain: RecordCore = {
        ...core.domain,
        bodies: async (id, ids, options) => {
            bodyReads.push(ids)
            return core.domain.bodies(id, ids, options)
        },
        // One-shot controllable body barrier exercises real background races.
        view: core.domain.view,
        commit: async (id, batch) => {
            batches.push(batch)
            return rejection ?? core.domain.commit(id, batch)
        },
    }
    const readBodies = domain.bodies
    domain.bodies = async (...args) => {
        await beforeBodies?.()
        return readBodies(...args)
    }
    const make = () =>
        createAppliedCallReconciler({
            core: domain,
            config: cfg,
            select: (_id, context) => {
                selections.push(context)
                return { counter: selected, suppressed }
            },
            track: (job) => jobs.push(job),
            restored: (_id, fact) => restores.push(fact),
            now: () => clock(),
            active: () => active,
            log: (...args) => logs.push(args),
            warn: (...args) => warnings.push(args),
        })
    let driver = make()
    wrappedPre = (input) => driver.preRender(input, entry)
    if (install) {
        const view = await core.domain.view(SESSION, { presented: false })
        assert.equal(
            (
                await core.domain.commit(SESSION, {
                    base: view.revision,
                    author: {
                        kind: "tool-call",
                        messageID: mid("execute"),
                        callID: "call_EXECUTE",
                    },
                    records: [productRecord(same)],
                })
            ).ok,
            true,
        )
    }
    const pre = () => driver.preRender(facts(), entry)
    const drain = async () => {
        for (let n = 0; n < jobs.length; n++) await jobs[n]
    }
    const view = () =>
        core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const live = async () =>
        (await view()).records.filter(
            (entry) =>
                !entry.retired && !entry.masked && (entry.meta as any)?.kind === "applied-call",
        )
    const shownInput = async () => {
        const messages = await core.domain.bodies(SESSION, undefined, {
            presented: true,
            boundary: "latest",
        })
        const stage = messages.find((row) => row.id === mid(same ? "execute" : "stage")) as any
        return stage.content.find((item: any) => item.id === "call_STAGE123").state.input
    }
    /** The staging call as presented: its input and its result's text. */
    const shownCall = async () => {
        const messages = await core.domain.bodies(SESSION, undefined, {
            presented: true,
            boundary: "latest",
        })
        const stage = messages.find((row) => row.id === mid(same ? "execute" : "stage")) as any
        const call = stage.content.find((item: any) => item.id === "call_STAGE123")
        return { input: call.state.input, output: call.state.content.map((item: any) => item.text ?? "").join("\n\n") }
    }
    const quiesce = async () => {
        await pre()
        await drain()
        for (let n = 0; n < 8 && driver.status(SESSION).pending; n++) {
            await pre()
            await drain()
        }
        assert.equal(
            driver.status(SESSION).pending,
            false,
            JSON.stringify({ state: driver.status(SESSION), logs }),
        )
    }
    return {
        core,
        domain,
        cfg,
        entry,
        pre,
        drain,
        view,
        live,
        shownInput,
        shownCall,
        quiesce,
        batches,
        bodyReads,
        restores,
        logs,
        warnings,
        selections,
        setCounter: (value: OverflowTokenCounter) => {
            selected = value
        },
        setClock: (value: () => number) => {
            clock = value
        },
        setRejection: (value?: CoreResult) => {
            rejection = value
        },
        setBodyBarrier: (value?: () => Promise<void>) => {
            beforeBodies = value
        },
        close: () => {
            active = false
        },
        get unrelatedRuns() {
            return unrelatedRuns
        },
        setSuppressed: (value: Set<number>) => {
            suppressed = value
        },
        restart: () => {
            driver = make()
            return driver
        },
        get driver() {
            return driver
        },
    }
}

/**
 * The v1 checkout whose presenter T-077 compares against: ICM_V1_PRESENTER_ORACLE, a v1 checkout
 * carrying CP-ctx-083's applied-call presentation (tests/v1-phase-oracle.ts, tests/README.md). There is
 * no default; unset, T-077 is skipped. Deliberately not ICM_V1_PHASE_ORACLE: that one must name the
 * untouched pinned checkout, which predates CP-ctx-083.
 */

test("T-077 quiescent records equal canonical v1", { skip: v1PresenterOracleSkip() }, async () => {
    const f = await fixture()
    await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    const view = await f.view(),
        bodies = await f.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, bodies as unknown as StoredRow[], view.rows)
    const history = readRecordGraph(view, mapped)
    const oracle = await import(
        pathToFileURL(`${v1PresenterOracle()}/lib/messages/active-representation.ts`).href
    )
    const raw = structuredClone(mapped.messages)
    oracle.applyAppliedCallPlaceholders(
        raw,
        oracle.deriveAppliedCallIndex(history.graph, history.regions, () => true),
        new Set(),
        { counter: counter() },
    )
    const expected = (
        raw
            .find((m: any) => m.info.id === mid("stage"))!
            .parts.find((p: any) => p.callID === "call_STAGE123") as any
    ).state.input
    assert.deepEqual(await f.shownInput(), expected)
})

// The v2-only half of T-077 needs no v1 checkout, so it runs whether or not the oracle is set.
test("T-077 unchanged generations write nothing", async () => {
    const f = await fixture()
    await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    const view = await f.view()
    const revision = view.revision
    f.restart()
    await f.quiesce()
    assert.equal((await f.view()).revision, revision, "cold unchanged activation writes no records")
    f.driver.invalidate(SESSION)
    await f.quiesce()
    const stable = (await f.view()).revision
    await f.pre()
    await f.pre()
    assert.equal((await f.view()).revision, stable)
    assert.equal(
        stable,
        revision,
        "an unchanged lifecycle generation neither restores nor re-hides",
    )
    assert.ok(f.batches.every((batch) => batch.author.kind === "preparation"))
})

test("T-077 feature off restores before the first load; on re-hides; full-input pricing fact", async () => {
    const f = await fixture()
    await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false
    f.restart()
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.deepEqual(f.restores.at(-1)!.inputs[0].full, input)
    assert.equal(f.restores.at(-1)!.revision, (await f.view()).revision)
    assert.equal(f.driver.status(SESSION).pending, false)
    f.cfg.tools.settings.appliedCallPlaceholders = true
    f.restart()
    await f.pre()
    assert.deepEqual(await f.shownInput(), input, "hiding never holds this request")
    await f.drain()
    await f.quiesce()
    assert.equal((await f.live()).length, 1)
})

test("M2b CP077 lifetime: forgotten or closed preparation work cannot commit after its body await", async () => {
    for (const close of [false, true]) {
        const f = await fixture()
        await f.quiesce()
        f.cfg.tools.settings.appliedCallPlaceholders = false
        f.restart()
        let release!: () => void, entered!: () => void
        const waiting = new Promise<void>((done) => release = done)
        const reached = new Promise<void>((done) => entered = done)
        f.setBodyBarrier(async () => { entered(); await waiting })
        const before = f.batches.length
        const warnings = f.warnings.length
        const preparation = f.pre()
        await reached
        if (close) f.close()
        else f.driver.forget(SESSION)
        release()
        await preparation
        assert.equal(f.batches.length, before)
        assert.equal(f.warnings.length, warnings)
    }
})

test("M2b CP077 lifetime: an accepted restoration cannot lower a newer published revision", async () => {
    const f = await fixture()
    await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false
    f.restart()
    const commit = f.domain.commit
    let newer = -1
    f.domain.commit = async (...args) => {
        const accepted = await commit(...args)
        if (accepted.ok) {
            const raced = await f.core.domain.commit(SESSION, { base: accepted.revision, author: { kind: "preparation" }, records: [], state: encodeIcmV2State(f.entry.ownerState) })
            assert.equal(raced.ok, true)
            if (raced.ok) { newer = raced.revision; f.entry.latestViewRevision = newer }
        }
        return accepted
    }
    await f.pre()
    assert.ok(newer >= 0)
    assert.equal(f.entry.latestViewRevision, newer)
})

test("T-077 counter A to B restores synchronously, then A re-hides", async () => {
    const f = await fixture()
    await f.quiesce()
    f.setCounter(counter("B", () => 1))
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    await f.drain()
    await f.quiesce()
    assert.equal((await f.live()).length, 0)
    f.setCounter(counter("A"))
    await f.quiesce()
    assert.equal((await f.live()).length, 1)
})

test("T-077 fallback survives a no-op generation and repeated failures; recovery decides in that preRender", async () => {
    const f = await fixture()
    let failing = true
    f.setCounter(
        counter("recovering", (text) => {
            if (failing) throw new Error("not ready")
            return 1
        }),
    )
    await f.quiesce()
    assert.equal(((await f.live())[0].meta as any).basis, "character")
    const revision = (await f.view()).revision
    f.driver.invalidate(SESSION) // Force the genuinely empty job, not just an idle preparation.
    await f.pre()
    await f.drain()
    await f.pre()
    assert.equal((await f.view()).revision, revision)
    assert.equal(f.driver.status(SESSION).fallback, 1)
    failing = false
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.driver.status(SESSION).fallback, 0)
})

test("T-077 fallback recovery that still shrinks supersedes basis without losing fallback history", async () => {
    const f = await fixture()
    let failing = true
    f.setCounter(
        counter("recovering-positive", (text) => {
            if (failing) throw new Error("not ready")
            return text.length
        }),
    )
    await f.quiesce()
    failing = false
    await f.pre()
    assert.equal(((await f.live())[0].meta as any).basis, "token")
    assert.equal(f.driver.status(SESSION).fallback, 0)
    f.cfg.tools.settings.appliedCallPlaceholders = false
    f.restart()
    await f.pre()
    assert.deepEqual(
        await f.shownInput(),
        input,
        "retiring the head cannot resurrect its character predecessor",
    )
    const restored = await readAppliedCallAccounting(f.domain, facts())
    assert.equal(restored.calls.length, 1)
    assert.equal(restored.calls[0].current, null)
    assert.equal(
        restored.calls[0].transitions.filter((entry) => entry.before && !entry.after).length,
        1,
        "masked predecessors never add another restoration",
    )
})

test("T-077 recovery retires the fallback head and its masked token predecessor", async () => {
    const f = await fixture()
    let mode: "token" | "failed" | "equal" = "token"
    f.setCounter(
        counter("same-counter", (text) => {
            if (mode === "failed") throw new Error("count unavailable")
            return mode === "equal" ? 1 : text.length
        }),
    )
    await f.quiesce()
    // CP-ctx-088 Revision 9 (code review R2-S1): a failed count no longer downgrades a token proof held for
    // the same value, so the fallback head here comes from a real change of form. The token predecessor holds
    // an older form (CP-ctx-083's placeholder, as a kept database does), and the re-plan under a failed count
    // supersedes it with a character-basis head in the serving form.
    const current = (await f.live())[0]
    const { applied_as: _marker, ...rest } = (current.record as any).value
    const tokenID = "icm_applied_older_form"
    const rewritten = await f.core.domain.commit(SESSION, {
        base: (await f.view()).revision,
        author: { kind: "preparation" },
        records: [{ ...(current.record as any), id: tokenID,
            value: { ...rest, content: { ...rest.content, summary: appliedSummaryPlaceholder(1) } } }],
        supersede: [{ by: tokenID, ids: [current.id] }],
    } as any)
    assert.ok(rewritten.ok, JSON.stringify(rewritten))
    assert.equal((await f.live())[0].id, tokenID)
    mode = "failed"
    f.driver.invalidate(SESSION, "fork")
    await f.quiesce()
    const charHead = (await f.live())[0]
    assert.equal((charHead.meta as any).basis, "character")
    assert.ok(charHead.supersedes.includes(tokenID))
    mode = "equal"
    await f.pre()
    assert.deepEqual(
        await f.shownInput(),
        input,
        "retiring only the head would resurrect the old token decision",
    )
    assert.equal((await f.live()).length, 0)
    assert.ok(
        (await f.view()).records
            .filter((entry) => (entry.meta as any)?.kind === "applied-call")
            .every((entry) => entry.retired),
    )
})

// acrecon (2026-11-09): a ready batch made stale only by a state-only commit is rebased, not recomputed. No plan
// input lives in ICM's state blob: a plan is a function of the records, their target rows and the selection
// (counter, render suppression), and a selection change raises the generation, which drops the plan. A record
// change after the plan's read still drops it and re-plans (tests/host-v2-acrecon.test.ts AC-4).
test("T-077 a ready batch staled only by a state-only commit is rebased and lands", async () => {
    const f = await fixture()
    await f.pre()
    await f.drain()
    const view = await f.view()
    assert.equal(
        (
            await f.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: { version: 1, blob: {} },
            })
        ).ok,
        true,
    )
    await f.pre()
    assert.equal((await f.live()).length, 1)
    await f.drain()
    await f.quiesce()
    assert.equal((await f.live()).length, 1)
})

test("T-077 Q-Z2 crash: first preRender cannot target the row; Step.Started settles it; request two lands", async () => {
    const f = await fixture(true)
    f.core.drive.reopen(mid("execute"))
    await f.pre()
    await f.drain()
    assert.equal(f.driver.status(SESSION).pending, true)
    assert.equal((await f.live()).length, 0)
    assert.deepEqual(await f.shownInput(), input)
    // Physical negative control: Core really refuses this unsettled target now.
    const v = await f.view(),
        bodies = await f.core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, bodies as unknown as StoredRow[], v.rows)
    const history = readRecordGraph(v, mapped)
    const plan = planAppliedCalls(
        {
            view: v,
            mapped,
            index: deriveAppliedCallIndex(history.graph, history.regions, () => true),
        },
        f.cfg,
        counter(),
        { kind: "preparation" },
    )
    assert.equal(plan.waiting, 1)
    const refused = await f.core.domain.commit(SESSION, {
        base: v.revision,
        author: { kind: "preparation" },
        records: plan.deferred,
    })
    assert.equal(refused.ok, false)
    if (!refused.ok) assert.ok(refused.rejected.some((item) => item.code === "not-settled"))
    // C0 has no Step.Started driver. Simulate exactly the Core ruling's projection:
    // the new step settles the newest abandoned row before writing its own row.
    const staged = f.core.drive.snapshot().rows.find((row) => row.message.id === mid("execute"))!
    ;(staged.message.time as any).completed = 5
    f.core.drive.append(row(f.core.drive.snapshot().clock + 1, "new_step", "assistant", { time: { created: 5 }, content: [] }))
    await f.pre()
    assert.equal((await f.live()).length, 1, "the second request, not a third background cycle")
    assert.equal(f.driver.status(SESSION).pending, false)
})

test("T-077 application emits earlier-call placeholders in one batch; same-row is deferred to next preRender", async () => {
    for (const same of [false, true]) {
        const f = await fixture(same, false, false)
        const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
        const projectedView = {
            ...basis.view,
            records: [
                {
                    id: "product",
                    kind: "replace",
                    targets: [mid("body")],
                    authorSeq: 4,
                    authorMessageID: mid("execute"),
                    createdSeq: basis.revision + 1,
                    supersedes: [],
                    masked: false,
                    meta: productRecord(same).meta,
                    record: productRecord(same),
                },
            ],
        } as any
        const projected = readRecordGraph(projectedView, basis.mapped)
        const finished: FinishedGraph = {
            graph: projected.graph,
            regions: {},
            state: f.entry.ownerState,
            delta: { wholeView: true },
        }
        const author = {
            kind: "tool-call",
            messageID: mid("execute"),
            callID: "call_EXECUTE",
        } as const
        const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter(), author)
        assert.equal(plan.records.length, same ? 0 : 1)
        assert.equal(plan.deferred.length, same ? 1 : 0)
        assert.equal(
            plan.waiting,
            0,
            "a settled same-author row is deferred, not waiting for settlement",
        )
        const result = await commitFinishedGraph(
            f.domain,
            SESSION,
            f.entry,
            basis,
            finished,
            author,
            {
                revalue: async () => {
                    throw new Error("unexpected normalization")
                },
                appliedCalls: {
                    plan,
                    accepted: (revision) => f.driver.applied(SESSION, plan, revision),
                },
            },
        )
        assert.equal(result.result.ok, true, JSON.stringify(result.result))
        if (same) {
            const illegal = await f.core.domain.commit(SESSION, {
                base: (await f.view()).revision,
                author,
                records: plan.deferred,
            })
            assert.equal(illegal.ok, false)
            if (!illegal.ok)
                assert.ok(illegal.rejected.some((reason) => reason.code === "after-author"))
            await f.pre()
        }
        assert.equal((await f.live()).length, 1)
        assert.equal(
            (await f.shownInput()).targets[0].distillation,
            APPLIED_DISTILLATION_PLACEHOLDER,
        )
    }
})

for (const deferred of [false, true])
test(`P2 QAL optional ${deferred ? "deferred" : "ready"}: a floor refusal starts no replacement job before the next preparation`, async () => {
    const f = await fixture(deferred, false, !deferred)
    if (deferred) {
        // The actual application planner and accepted management commit create a
        // valid same-author deferred input hide. No hand-built duplicate sibling.
        const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
        const projected = readRecordGraph({ ...basis.view, records: [{ id: "product", kind: "replace",
            targets: [mid("body")], authorSeq: 4, authorMessageID: mid("execute"), createdSeq: basis.revision + 1,
            supersedes: [], masked: false, meta: productRecord(true).meta, record: productRecord(true) }] } as any, basis.mapped)
        const finished: FinishedGraph = { graph: projected.graph, regions: {}, state: f.entry.ownerState, delta: { wholeView: true } }
        const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
        const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter(), author)
        assert.equal(plan.deferred.length, 1)
        const accepted = await commitFinishedGraph(f.domain, SESSION, f.entry, basis, finished, author, {
            revalue: async () => { throw new Error("unexpected normalization") },
            appliedCalls: { plan, accepted: (revision) => f.driver.applied(SESSION, plan, revision) },
        })
        assert.ok(accepted.result.ok, JSON.stringify(accepted.result))
    } else {
        await f.pre(); await f.drain()
        assert.equal(f.driver.status(SESSION).ready, true, "a real optional background plan is waiting")
    }
    assert.equal((await f.live()).length, 0)
    const before = f.batches.length
    // Classifier/continuation component boundary. The actual C0 prepare-floor
    // lifetime and later retry are separately exercised by P2 QAL's integration case.
    f.setRejection({ ok: false, rejected: [{ code: "floor-window" }] })
    await f.driver.afterRestore(facts(), f.entry)
    await f.drain()
    assert.equal(f.batches.length - before, 1, "one refused write, never another attempt in this pass")
    assert.equal(f.driver.status(SESSION).ready, false, "defer, rather than regenerating the same refused work inside the window")
    assert.equal(f.driver.status(SESSION).blocked, false)
    assert.equal(f.warnings.length, 0)
    assert.equal((await f.live()).length, 0)
    f.setRejection()
    await f.quiesce()
    assert.equal((await f.live()).length, 1, "the valid hide is accepted after a new preparation")
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
})

test("T-077 cold restart reseeds character fallback; no all-history bodies read in reconciliation", async () => {
    const f = await fixture()
    f.setCounter(
        counter("cold", () => {
            throw new Error("offline")
        }),
    )
    await f.quiesce()
    f.restart()
    await f.pre()
    await f.drain()
    assert.ok(f.bodyReads.length)
    assert.ok(
        f.bodyReads.every((ids) => ids !== undefined),
        "reconciliation reads bodies by ID only",
    )
    assert.equal(f.driver.status(SESSION).fallback, 1)
    assert.equal((await f.live()).length, 1)
})

test("T-077 a counter switch before deferred delivery never commits the old-counter decision", async () => {
    const f = await fixture(true, false, false)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const projected = readRecordGraph(
        {
            ...basis.view,
            records: [
                {
                    id: "product",
                    kind: "replace",
                    targets: [mid("body")],
                    authorSeq: 4,
                    authorMessageID: mid("execute"),
                    createdSeq: basis.revision + 1,
                    supersedes: [],
                    masked: false,
                    meta: productRecord(true).meta,
                    record: productRecord(true),
                },
            ],
        } as any,
        basis.mapped,
    )
    const finished: FinishedGraph = {
        graph: projected.graph,
        regions: {},
        state: f.entry.ownerState,
        delta: { wholeView: true },
    }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter("A"), author)
    const committed = await commitFinishedGraph(
        f.domain,
        SESSION,
        f.entry,
        basis,
        finished,
        author,
        {
            revalue: async () => {
                throw new Error("unexpected normalization")
            },
            appliedCalls: {
                plan,
                accepted: (revision) => f.driver.applied(SESSION, plan, revision),
            },
        },
    )
    assert.equal(committed.result.ok, true)
    f.setCounter(counter("B", () => 1))
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    await f.drain()
    await f.quiesce()
    assert.equal((await f.live()).length, 0)
})

test("T-077 deferred targets still unsettled are retried, not committed as a defect", async () => {
    const f = await fixture(true, false, false)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const projected = readRecordGraph(
        {
            ...basis.view,
            records: [
                {
                    id: "product",
                    kind: "replace",
                    targets: [mid("body")],
                    authorSeq: 4,
                    authorMessageID: mid("execute"),
                    createdSeq: basis.revision + 1,
                    supersedes: [],
                    masked: false,
                    meta: productRecord(true).meta,
                    record: productRecord(true),
                },
            ],
        } as any,
        basis.mapped,
    )
    const finished: FinishedGraph = {
        graph: projected.graph,
        regions: {},
        state: f.entry.ownerState,
        delta: { wholeView: true },
    }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter(), author)
    const committed = await commitFinishedGraph(
        f.domain,
        SESSION,
        f.entry,
        basis,
        finished,
        author,
        {
            revalue: async () => {
                throw new Error("unexpected normalization")
            },
            appliedCalls: {
                plan,
                accepted: (revision) => f.driver.applied(SESSION, plan, revision),
            },
        },
    )
    assert.equal(committed.result.ok, true)
    f.core.drive.reopen(mid("execute"))
    await f.pre()
    await f.drain()
    await f.pre()
    await f.drain()
    assert.equal((await f.live()).length, 0)
    assert.equal(f.driver.status(SESSION).pending, true)
    assert.equal(f.driver.status(SESSION).blocked, false)
    assert.equal(f.logs.length, 0)
    const staged = f.core.drive.snapshot().rows.find((row) => row.message.id === mid("execute"))!
    ;(staged.message.time as any).completed = 5 // Fake has no settle driver.
    await f.quiesce()
    assert.equal((await f.live()).length, 1)
})

const emptyPlan = () => ({ records: [], retire: [], supersede: [], deferred: [], waiting: 0 })
test("T-077 waiting counts desired writes only, not every indexed unsettled call", async () => {
    const f = await fixture(true)
    f.core.drive.reopen(mid("execute"))
    f.setCounter(counter("nonshortening", () => 1))
    await f.quiesce()
    assert.equal((await f.live()).length, 0)
    assert.equal(f.batches.length, 0)
})

test("T-077 reopening a row with an unchanged input head causes no restore or wait", async () => {
    const f = await fixture(true)
    await f.quiesce()
    const revision = (await f.view()).revision
    f.core.drive.reopen(mid("execute"))
    f.driver.invalidate(SESSION)
    await f.quiesce()
    assert.equal((await f.view()).revision, revision)
    assert.equal((await f.live()).length, 1)
    assert.equal(f.restores.length, 0)
})

test("T-077 recovery before a ready character decision is installed never hides stale input", async () => {
    const f = await fixture()
    let failing = true
    f.setCounter(
        counter("recover-before-install", () => {
            if (failing) throw new Error("not ready")
            return 1
        }),
    )
    const revision = (await f.view()).revision
    await f.pre()
    await f.drain()
    assert.equal(f.driver.status(SESSION).ready, true)
    failing = false
    await f.pre()
    assert.equal((await f.view()).revision, revision, "no phantom write for the now-empty diff")
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.driver.status(SESSION).pending, false)
})

test("T-077 lifecycle retirement restores a fallback head without waiting for its failing counter", async () => {
    const f = await fixture()
    f.setCounter(
        counter("still-failing", () => {
            throw new Error("not ready")
        }),
    )
    await f.quiesce()
    await f.core.drive.retire(["product"])
    f.driver.invalidate(SESSION)
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.driver.status(SESSION).fallback, 0)
    assert.equal(f.restores.at(-1)?.inputs[0].seq, 3)
    assert.equal(
        (f.restores.at(-1)?.inputs[0].previous as any).targets[0].distillation,
        APPLIED_DISTILLATION_PLACEHOLDER,
    )
})

test("M2b restoration deadline witness: a load before the pending restore has neither the retired product nor its input text", async () => {
    const f = await fixture()
    await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    assert.ok(JSON.stringify(await f.core.domain.bodies(SESSION, undefined, {
        presented: true, boundary: "latest",
    })).includes(product), "the positive case still has the product")
    await f.core.drive.retire(["product"])
    f.driver.invalidate(SESSION, "retired")
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>((done) => release = done)
    const reached = new Promise<void>((done) => entered = done)
    f.setBodyBarrier(async () => { entered(); await waiting })
    const preparation = f.pre()
    await reached
    // This barrier represents the ordering Core's 50ms overrun rule permits. It
    // is not a native timeout/frequency test and deliberately witnesses no fix.
    const firstLoad = await f.core.domain.bodies(SESSION, undefined, {
        presented: true, boundary: "latest",
    })
    assert.equal(JSON.stringify(firstLoad).includes(product), false)
    const loadedStage = firstLoad.find((message) => message.id === mid("stage")) as any
    assert.equal(loadedStage.content.find((part: any) => part.id === "call_STAGE123")
        .state.input.targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    release()
    await preparation
    assert.deepEqual(await f.shownInput(), input, "the next load sees the accepted restoration")
    assert.equal(JSON.stringify(firstLoad).includes(product), false, "a late commit does not repair the old load")
})

test("M2b restoration invalidation: a reverted feature-off or old-counter restore is repaired on the next preparation", async () => {
    for (const kind of ["feature-off", "counter"]) {
        const f = await fixture()
        await f.quiesce()
        const authorSeq = f.core.drive.snapshot().clock + 1 // the revert below deletes exactly this row
        f.core.drive.append(row(authorSeq, "restore_author", "user", { text: "newest durable row" }))
        if (kind === "feature-off") {
            f.cfg.tools.settings.appliedCallPlaceholders = false
            f.restart() // The setting is init-only; this is its warm-session activation.
        }
        else f.setCounter(counter("B", () => 1))
        await f.quiesce()
        assert.deepEqual(await f.shownInput(), input)
        await f.core.drive.revert(authorSeq)
        assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
        f.driver.invalidate(SESSION, "revert")
        await f.pre()
        assert.deepEqual(await f.shownInput(), input, kind)
        await f.drain()
    }
})

test("M2b restoration invalidation: revived character heads are rediscovered after revert or missed-event reconcile", async () => {
    for (const reason of ["revert", "reconcile"] as const) {
        const f = await fixture()
        let failing = true
        f.setCounter(counter("same-A", () => {
            if (failing) throw new Error("counter unavailable")
            return 1
        }))
        await f.quiesce()
        assert.equal(f.driver.status(SESSION).fallback, 1)
        const authorSeq = f.core.drive.snapshot().clock + 1 // the revert below deletes exactly this row
        f.core.drive.append(row(authorSeq, "restore_author", "user", { text: "newest durable row" }))
        failing = false
        await f.quiesce()
        assert.deepEqual(await f.shownInput(), input)
        await f.core.drive.revert(authorSeq)
        failing = true
        f.driver.invalidate(SESSION, reason)
        await f.pre()
        assert.equal(f.driver.status(SESSION).fallback, 1, reason)
        failing = false
        await f.pre()
        assert.deepEqual(await f.shownInput(), input)
        await f.drain()
    }
})

test("M2b restoration invalidation: an older metadata read cannot mark a newer invalidation seeded", async () => {
    const f = await fixture()
    await f.quiesce()
    const authorSeq = f.core.drive.snapshot().clock + 1 // the revert below deletes exactly this row
    f.core.drive.append(row(authorSeq, "restore_author", "user", { text: "newest durable row" }))
    f.cfg.tools.settings.appliedCallPlaceholders = false
    f.restart()
    await f.quiesce()
    assert.deepEqual(await f.shownInput(), input, "the later author really restored the input")
    const view = f.domain.view
    let release!: () => void, entered!: () => void, once = true
    const waiting = new Promise<void>((done) => release = done)
    const reached = new Promise<void>((done) => entered = done)
    f.domain.view = async (...args) => {
        const snapshot = structuredClone(await view(...args))
        if (once) { once = false; entered(); await waiting }
        return snapshot
    }
    f.driver.invalidate(SESSION, "reconcile")
    const older = f.pre()
    await reached
    await f.core.drive.revert(authorSeq)
    f.driver.invalidate(SESSION, "revert")
    release()
    await older
    f.domain.view = view
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
})

test("T-077 a rejected required restore is visible, contained, and not resubmitted until a trigger", async () => {
    const f = await fixture()
    await f.quiesce()
    f.setCounter(counter("B", () => 1))
    f.setRejection({ ok: false, rejected: [{ code: "unknown-record" }] })
    await assert.doesNotReject(f.pre())
    const count = f.batches.length
    await assert.doesNotReject(f.pre())
    assert.equal(f.batches.length, count, "the same rejected write is not sent again")
    assert.equal(f.warnings.length, 1)
    assert.ok(JSON.stringify(f.logs).includes("unknown-record"))
    f.setRejection()
    f.driver.invalidate(SESSION)
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.restores.at(-1)?.inputs[0].seq, 3)
})

test("C0 defect path: restoration failure does not disable other owner work or claim a veto", async () => {
    const f = await fixture()
    await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false
    f.restart()
    f.setRejection({ ok: false, rejected: [{ code: "unknown-record" }] })
    await assert.doesNotReject(f.core.drive.preRender(facts()))
    // status() is an object since Part 2: comparing the object to a string would pass vacuously.
    assert.notEqual(f.core.drive.status().status, "failing")
    assert.equal(f.unrelatedRuns, 1)
    assert.equal(f.warnings.length, 1)
    assert.equal(
        (await f.shownInput()).targets[0].distillation,
        APPLIED_DISTILLATION_PLACEHOLDER,
        "Core keeps its accepted record; the visible defect is not a request veto",
    )
    assert.equal(f.restores.length, 0, "no fact claims that the rejected write landed")
})

test("T-077 a stale required restore can retry, unlike a defect rejection", async () => {
    const f = await fixture()
    await f.quiesce()
    f.setCounter(counter("B", () => 1))
    f.setRejection({ ok: false, rejected: [{ code: "stale-base" }] })
    const before = f.batches.length
    await assert.doesNotReject(f.pre())
    assert.equal(f.batches.length - before, 2, "one fresh retry, never a busy loop")
    assert.equal(f.driver.status(SESSION).blocked, false)
    f.setRejection()
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
})

test("T-077 one real CAS race rereads metadata and restores inside the same preparation", async () => {
    const f = await fixture()
    await f.quiesce()
    f.setCounter(counter("B", () => 1))
    const commit = f.domain.commit
    let raced = false
    f.domain.commit = async (id, batch) => {
        if (!raced) {
            raced = true
            const changed = await f.core.domain.commit(id, {
                base: batch.base,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State({ ...f.entry.ownerState, resetCount: 1 }),
            })
            assert.ok(changed.ok)
        }
        return commit(id, batch)
    }
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.batches.at(-1)!.base, f.batches.at(-2)!.base + 1)
    assert.equal(f.restores.length, 1, "the rejected CAS never emits a fact")
    assert.equal(f.warnings.length, 0)
})

test("T-077 a mixed or empty rejection is a defect, never an unlimited stale retry", async () => {
    for (const rejected of [[], [{ code: "stale-base" }, { code: "unknown-record" }]]) {
        const f = await fixture()
        await f.quiesce()
        f.setCounter(counter("B", () => 1))
        f.setRejection({ ok: false, rejected })
        const count = f.batches.length
        await f.pre()
        await f.pre()
        assert.equal(f.batches.length - count, 1)
        assert.equal(f.warnings.length, 1)
    }
})

test("T-077 background ready retirements emit the full previous/row/revision fact", async () => {
    const f = await fixture()
    await f.quiesce()
    await f.core.drive.retire(["product"])
    f.driver.applied(SESSION, emptyPlan(), (await f.view()).revision)
    await f.pre()
    await f.drain()
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    const fact = f.restores.at(-1)!
    assert.ok(fact, "an accepted background restoration must emit its notification")
    assert.equal(fact.revision, (await f.view()).revision)
    assert.deepEqual(fact.inputs[0], {
        messageID: mid("stage"),
        seq: 3,
        callID: "call_STAGE123",
        full: input,
        previous: {
            targets: [{ id: input.targets[0].id, distillation: APPLIED_DISTILLATION_PLACEHOLDER }],
        },
    })
})

async function staleDeferred(f: Awaited<ReturnType<typeof fixture>>) {
    const view = await f.view(),
        head = (await f.live())[0].record as any
    f.driver.applied(
        SESSION,
        { ...emptyPlan(), deferred: [{ ...head, id: "deferred-stale" }] },
        view.revision,
    )
    await f.core.drive.retire(["product"])
}
test("T-077 a deferred stale recompile emits its restoring fact", async () => {
    const f = await fixture()
    await f.quiesce()
    await staleDeferred(f)
    await f.pre()
    assert.deepEqual(await f.shownInput(), input)
    assert.equal(f.restores.at(-1)?.revision, (await f.view()).revision)
    assert.equal(f.restores.at(-1)?.inputs[0].seq, 3)
})

test("T-077 a deferred recompile read refusal is contained and blocks repeated defective work", async () => {
    const f = await fixture()
    await f.quiesce()
    await staleDeferred(f)
    let reads = 0
    f.setBodyBarrier(async () => {
        if (++reads === 2) throw new Error("deferred evidence unavailable")
    })
    await assert.doesNotReject(f.pre())
    assert.equal(f.driver.status(SESSION).blocked, true)
    const count = f.batches.length
    await f.pre()
    assert.equal(f.batches.length, count)
    assert.ok(JSON.stringify(f.logs).includes("deferred evidence unavailable"))
})

test("T-077 an application restoration emits a fact, and the accessor follows Core/reading lifetime", async () => {
    const f = await fixture()
    await f.quiesce()
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const finished: FinishedGraph = {
        graph: basis.policyGraph.graph,
        regions: basis.policyGraph.regions,
        state: f.entry.ownerState,
    }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(
        basis,
        finished,
        f.cfg,
        counter("B", () => 1),
        author,
    )
    assert.equal(plan.retire.length, 1)
    const committed = await commitFinishedGraph(
        f.domain,
        SESSION,
        f.entry,
        basis,
        finished,
        author,
        {
            revalue: async () => {
                throw new Error("unexpected normalization")
            },
            appliedCalls: {
                plan,
                accepted: (revision, restoration) =>
                    f.driver.applied(SESSION, plan, revision, restoration),
            },
        },
    )
    assert.equal(committed.result.ok, true)
    assert.deepEqual(committed.restoration, f.restores.at(-1))
    const factsNow = await readAppliedCallAccounting(f.domain, facts(), {
        afterRevision: basis.revision,
    })
    assert.equal(factsNow.calls.length, 1)
    assert.equal(factsNow.calls[0].current, null)
    assert.equal(factsNow.calls[0].transitions.length, 1)
    assert.equal(factsNow.calls[0].transitions[0].authorKind, "tool-call")
    assert.deepEqual(
        (
            await readAppliedCallAccounting(f.domain, facts(), {
                afterRevision: (await f.view()).revision,
            })
        ).calls,
        [],
    )

    const g = await fixture()
    await g.quiesce()
    const authorSeq = g.core.drive.snapshot().clock + 1 // the revert below deletes exactly this row
    g.core.drive.append(row(authorSeq, "restore_author", "user", { text: "newest durable row" }))
    g.cfg.tools.settings.appliedCallPlaceholders = false
    g.restart()
    await g.pre()
    assert.equal((await readAppliedCallAccounting(g.domain, facts())).calls[0].current, null)
    await g.core.drive.revert(authorSeq)
    assert.ok((await readAppliedCallAccounting(g.domain, facts())).calls[0].current)
    assert.equal((await g.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
})

test("T-077 a paused job never holds the request, and stale/forgotten/closed jobs cannot publish", async () => {
    for (const change of ["counter", "forget", "close"]) {
        const f = await fixture()
        let release!: () => void, entered!: () => void
        const waiting = new Promise<void>((resolve) => {
            entered = resolve
        })
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        f.setBodyBarrier(async () => {
            entered()
            await gate
        })
        await f.pre()
        await waiting
        assert.equal(f.driver.status(SESSION).running, true)
        assert.deepEqual(
            await f.shownInput(),
            input,
            "the load is independent of the background body read",
        )
        if (change === "counter") {
            f.setCounter(counter("B", () => 1))
            await f.pre()
        } else if (change === "forget") f.driver.forget(SESSION)
        else f.close()
        f.setBodyBarrier()
        release()
        await f.drain()
        assert.equal(f.driver.status(SESSION).ready, false, change)
        assert.equal((await f.live()).length, 0)
    }
})

test("T-077 failed jobs from stale, forgotten and closed work cannot warn or block new work", async () => {
    for (const change of ["counter", "forget", "close"]) {
        const f = await fixture()
        let fail!: (error: Error) => void, entered!: () => void
        const waiting = new Promise<void>((resolve) => {
            entered = resolve
        })
        const gate = new Promise<void>((_resolve, reject) => {
            fail = reject
        })
        f.setBodyBarrier(async () => {
            entered()
            await gate
        })
        await f.pre()
        await waiting
        if (change === "counter") {
            f.setCounter(counter("B", () => 1))
            await f.pre()
        } else if (change === "forget") f.driver.forget(SESSION)
        else f.close()
        f.setBodyBarrier()
        fail(new Error("late read failure"))
        await f.drain()
        assert.equal(f.warnings.length, 0, change)
        assert.equal(f.logs.length, 0, change)
        assert.equal(f.driver.status(SESSION).blocked, false, change)
    }
})

test("T-077 hidden compress carrier remains historical evidence; suppression and feature-off restore synchronously", async () => {
    const rows = source()
    const staged: any = rows.find((row) => row.message.id === mid("stage"))!.message
    staged.content[0].name = "compress"
    // CP-ctx-090 folds only a call whose stored arguments the note can restate: a topic and a canonical range.
    staged.content[0].state.input = { topic: "findings", content: { startId: "msg0002", endId: "msg0002", summary: product } }
    const f = await fixture(false, false, false, rows)
    const installed = await f.core.domain.commit(SESSION, {
        base: (await f.view()).revision,
        author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" },
        records: [
            {
                id: "carrier",
                kind: "carrier",
                anchor: mid("body"),
                text: product + "\n<icm-id>b1</icm-id>",
                meta: {
                    v: 2,
                    kind: "exact-compress",
                    blockId: 1,
                    authored: { seq: 3, callId: "call_STAGE123" },
                    range: { startSeq: 2, endSeq: 2 },
                    direct: [[2, 2]],
                    effects: [
                        {
                            callId: "call_body123",
                            parentSeq: 2,
                            disposition: "subsumed-by-parent-removal",
                        },
                    ],
                },
            },
            {
                id: "omit",
                kind: "omit",
                intervals: [{ lo: 2, hi: 2 }],
                unit: "carrier",
                meta: { v: 2, kind: "floor" },
            },
        ],
    })
    assert.ok(installed.ok, JSON.stringify(installed))
    await f.quiesce()
    assertMarker(await f.shownCall())
    const hideStageSeq = f.core.drive.snapshot().clock + 1 // the block-removal record below names this row
    f.core.drive.append(
        row(hideStageSeq, "hide_stage", "assistant", { content: [tool("call_HIDE", "prune")] }),
    )
    f.core.drive.append(
        row(f.core.drive.snapshot().clock + 1, "hide_execute", "assistant", {
            content: [tool("call_EXEC2", "execute-management")],
        }),
    )
    assert.equal(
        (
            await f.core.domain.commit(SESSION, {
                base: (await f.view()).revision,
                author: { kind: "tool-call", messageID: mid("hide_execute"), callID: "call_EXEC2" },
                records: [
                    {
                        id: "hide",
                        kind: "hideCarrier",
                        carrier: "carrier",
                        meta: {
                            v: 2,
                            kind: "block-removal",
                            blockId: 2,
                            authored: { seq: hideStageSeq, callId: "call_HIDE" },
                        },
                    },
                ],
            })
        ).ok,
        true,
    )
    f.driver.invalidate(SESSION)
    await f.quiesce()
    assertMarker(await f.shownCall())
    const view = await f.view(),
        raw = await f.core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, raw as unknown as StoredRow[], view.rows),
        history = readRecordGraph(view, mapped)
    assert.deepEqual(
        readAppliedCallEvidence(view, mapped, new Map()),
        deriveAppliedCallIndex(history.graph, history.regions, () => true),
    )
    const shown = await f.core.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    assert.equal(
        shown.some((row) => row.id === "ctx_carrier"),
        false,
    )
    f.setSuppressed(new Set([1]))
    f.driver.invalidate(SESSION)
    await f.pre()
    assert.equal((await f.shownInput()).content.summary, product)
    assert.equal((await f.shownCall()).output, "raw output", "the result is restored with the input")
    // fu2: suppression is decided per render, as v1 does. A block that renders again shrinks the
    // selector's set; the reconciler raises on the changed set alone (no lifecycle invalidation)
    // and the call is placeholdered again, so the saving returns before any restart.
    f.setSuppressed(new Set())
    await f.pre()
    await f.quiesce()
    assertMarker(await f.shownCall())
    f.driver.invalidate(SESSION)
    await f.quiesce()
    f.cfg.tools.settings.appliedCallPlaceholders = false
    f.restart()
    await f.pre()
    assert.equal(
        (await f.shownInput()).content.summary,
        product,
        "the first feature-off request restores hidden-product call text",
    )
    assert.equal((await f.shownCall()).output, "raw output", "and its result")
})

test("T-077 native callback without childID: compiler freezes its proven body span; projection equals the full reader", async () => {
    const child = "ses_native_without_child"
    const envelope = (body: string) =>
        `<subagent sessionID="${child}" state="completed" description="work">\n${body}\n</subagent>`
    const launch: any = tool("call_NATIVE", "subagent")
    launch.state.metadata = { status: "running", sessionID: child, notificationID: mid("callback") }
    const rows = [
        row(1, "user", "user", { text: "goal" }),
        row(2, "launch", "assistant", { content: [launch] }),
        row(3, "callback", "synthetic", {
            text: envelope("raw callback"),
            description: "work",
            metadata: { source: "subagent", state: "completed" },
        }),
        row(5, "stage", "assistant", {
            content: [tool("call_STAGE123", "extract-distill", input)],
        }),
        row(8, "execute", "assistant", { content: [tool("call_EXECUTE", "execute-management")] }),
    ]
    const f = await fixture(false, false, false, rows)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const classified = classifyAsyncCallbacks(basis.mapped.messages).get(mid("callback"))!
    assert.equal(classified.kind, "classified")
    if (classified.kind !== "classified")
        assert.fail("native callback must classify from its unique launch")
    const callback = basis.mapped.bySeq.get(3)!
    const key = asyncRegionKey({
        kind: "async-task-return-region",
        parentMessageId: callback.info.id,
        partId: callback.parts[0].id,
        region: "task_result",
    })
    const finished: FinishedGraph = {
        graph: basis.policyGraph.graph,
        state: f.entry.ownerState,
        regions: {
            [key]: [
                {
                    source: "extract-distill",
                    representation: { kind: "extract-distill", text: product },
                    authoredKey: authoredAt(basis.mapped, 5, "call_STAGE123"),
                    commit: {
                        kind: "tool-call",
                        messageId: mid("execute"),
                        partId: mid("execute") + "#0",
                        callId: "call_EXECUTE",
                    },
                },
            ],
        },
    }
    const compiled = await commitFinishedGraph(
        f.domain,
        SESSION,
        f.entry,
        basis,
        finished,
        { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" },
        {
            revalue: async () => {
                throw new Error("unexpected normalization")
            },
        },
    )
    assert.equal(compiled.result.ok, true)
    const frozen: any = compiled.compiled.records[0]
    assert.equal(frozen.meta.bodyStart, classified.value.bodyStart)
    assert.equal(frozen.meta.bodyEnd, classified.value.bodyEnd)
    await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    const v = await f.view(),
        raw = await f.core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, raw as unknown as StoredRow[], v.rows),
        full = readRecordGraph(v, mapped)
    const text = new Map([[mid("callback"), envelope("raw callback")]])
    assert.deepEqual(
        readAppliedCallEvidence(v, mapped, text),
        deriveAppliedCallIndex(full.graph, full.regions, () => true),
    )
    const malformed = structuredClone(v) as any
    malformed.records.find((entry: any) => entry.id === frozen.id).meta.bodyStart++
    assert.throws(
        () => readRecordGraph(malformed, mapped),
        (error: any) => /region span/.test(error.detail),
    )
    assert.throws(
        () => readAppliedCallEvidence(malformed, mapped, text),
        (error: any) => /source envelope/.test(error.detail),
    )
    const wrongEnd = structuredClone(v) as any
    wrongEnd.records.find((entry: any) => entry.id === frozen.id).meta.bodyEnd--
    assert.throws(
        () => readRecordGraph(wrongEnd, mapped),
        (error: any) => /region span/.test(error.detail),
    )
    // Each malformed case passes the other envelope clauses, so a removed
    // clause cannot hide behind another guard in the physical controls.
    for (const defect of ["prefix", "suffix", "reversed", "past-end"]) {
        const bad = structuredClone(v) as any
        const entry = bad.records.find((entry: any) => entry.id === frozen.id)
        if (defect === "prefix") entry.record.value = "#" + entry.record.value
        else if (defect === "suffix") entry.record.value = entry.record.value.slice(0, -1)
        else if (defect === "past-end") entry.meta.bodyEnd = envelope("raw callback").length + 1
        else {
            entry.meta.bodyEnd = entry.meta.bodyStart - 1
            const rawText = envelope("raw callback")
            entry.record.value =
                rawText.slice(0, entry.meta.bodyStart) + product + rawText.slice(entry.meta.bodyEnd)
        }
        assert.throws(
            () => readAppliedCallEvidence(bad, mapped, text),
            (error: any) => /source envelope/.test(error.detail),
            defect,
        )
    }
})

test("T-077 the real bridge supplies actual before/after inputs, excludes deferred relief, and notifies only accepted applications", async () => {
    for (const same of [false, true]) {
        const f = await fixture(same, false, false)
        const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
        const graph = readRecordGraph(
            {
                ...basis.view,
                records: [
                    {
                        id: "product",
                        kind: "replace",
                        targets: [mid("body")],
                        authorSeq: 4,
                        authorMessageID: mid("execute"),
                        createdSeq: basis.revision + 1,
                        supersedes: [],
                        masked: false,
                        meta: productRecord(same).meta,
                        record: productRecord(same),
                    },
                ],
            } as any,
            basis.mapped,
        ).graph
        const projected = { ...f.entry.policy!, outputAuthority: graph }
        const commit = {
            sessionID: SESSION,
            basis,
            projected,
            authorMessageID: mid("execute"),
            callID: "call_EXECUTE",
            effects: { totalDelta: 10, preAnchorDelta: 10, postAnchorDelta: 0 } as any,
        }
        const base = (await f.view()).revision
        const absent = recordsToolBridge(f.domain, () => f.entry, f.cfg, logger, {
            select: () => ({ counter: counter(), suppressed: new Set() }),
            revalue: async () => {
                throw new Error("not normalized")
            },
        })
        if (!same) {
            await assert.rejects(absent.commitPolicyGraph(commit), (error: any) =>
                /whole-view accounting kernel/.test(error.detail),
            )
            assert.equal((await f.view()).revision, base)
        }
        let valued = 0,
            notified = 0
        let selection: AppliedCallSelectionContext | undefined
        let valuation: RecordApplicationValuation | undefined
        let notifiedRevision: number | undefined,
            slotRevisionAtNotification: number | null | undefined
        const delta = { wholeViewsPricedByKernel: true }
        const bridge = recordsToolBridge(f.domain, () => f.entry, f.cfg, logger, {
            revalue: async () => {
                throw new Error("not normalized")
            },
            select: (_id, context) => {
                selection = context
                return { counter: counter("kernel-A"), suppressed: new Set() }
            },
            valueApplication: async (input) => {
                valued++
                valuation = input
                return { delta, state: input.finished.state, effects: input.effects }
            },
            applied: (id, plan, revision, restoration) => {
                notified++
                notifiedRevision = revision
                slotRevisionAtNotification = f.entry.latestViewRevision
                f.driver.applied(id, plan, revision, restoration)
            },
        })
        const accepted = await bridge.commitPolicyGraph(commit)
        assert.ok(accepted?.beforeInstall && accepted.installed)
        accepted.beforeInstall()
        // This boundary test acknowledges its consumer. The public execute tests exercise the actual live installer.
        accepted.installed()
        assert.equal(valued, 1)
        assert.equal(notified, 1)
        assert.ok(selection?.kind === "application")
        assert.equal(selection.projected, projected)
        assert.equal(selection.basis, basis)
        assert.ok(valuation)
        assert.equal(valuation.counter.kind, "kernel-A")
        assert.equal(valuation.beforeInputs.length, 0)
        assert.equal(valuation.afterInputs.length, same ? 0 : 1)
        assert.ok(valuation.finished.graph.outputs.revisions.call_body123)
        assert.equal(slotRevisionAtNotification, notifiedRevision)
        assert.deepEqual(f.batches.at(-1)?.delta, delta)
        assert.equal((await f.live()).length, same ? 0 : 1)
        if (same) {
            f.setCounter(counter("kernel-A"))
            await f.pre()
            assert.equal((await f.live()).length, 1)
        }
    }
})

test("T-077 accounting view includes identical re-hides, repeated flips and the reading head, not summed restoration events", async () => {
    const f = await fixture()
    await f.quiesce()
    const anchor = (await f.view()).revision
    for (const kind of ["B", "A"]) {
        f.setCounter(counter(kind))
        await f.pre()
        const exposed = await readAppliedCallAccounting(f.domain, facts(), {
            afterRevision: anchor,
        })
        assert.ok(exposed.calls[0].atReading)
        assert.equal(exposed.calls[0].current, null)
        assert.deepEqual(exposed.calls[0].full, input)
        await f.quiesce()
        const settled = await readAppliedCallAccounting(f.domain, facts(), {
            afterRevision: anchor,
        })
        const call = settled.calls[0]
        assert.deepEqual(call.current?.value, call.atReading?.value)
        assert.equal(call.transitions.length, kind === "B" ? 2 : 4)
        assert.ok(
            call.transitions.every(
                (change) => !change.hasDelta && change.authorKind === "preparation",
            ),
        )
        const birth = call.transitions.at(-1)!
        assert.equal(
            birth.before,
            null,
            "a new head without a supersede edge is still a transition",
        )
        assert.ok(birth.after && birth.after.createdRevision === birth.revision)
        assert.equal(call.transitions[0].before?.createdRevision, anchor)
    }
})

test("T-077 application historical evidence retains repeated equal products rather than set-deduplicating them", async () => {
    const rows = source()
    ;(rows[2].message as any).content[0].state.input = {
        targets: [input.targets[0], input.targets[0]],
    }
    const f = await fixture(false, false, true, rows)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    for (const [historical, applied] of [
        [2, 1],
        [1, 2],
        [2, 2],
    ]) {
        const history = structuredClone(basis.history)
        const graph = structuredClone(basis.policyGraph.graph)
        const old = history.graph.outputs.revisions.call_body123
        const next = graph.outputs.revisions.call_body123
        old.revisions = Array.from({ length: historical }, () => structuredClone(old.revisions[0]))
        next.revisions = Array.from({ length: applied }, () => structuredClone(next.revisions[0]))
        const finished: FinishedGraph = {
            graph,
            regions: basis.policyGraph.regions,
            state: f.entry.ownerState,
        }
        const plan = planApplicationAppliedCalls(
            { ...basis, history },
            finished,
            f.cfg,
            counter(),
            {
                kind: "tool-call",
                messageID: mid("execute"),
                callID: "call_EXECUTE",
            },
            undefined,
            // The duplicated revisions are a planner input the record compiler refuses, so this test states the
            // application's ownership (CP-ctx-090: a deliberate change taking no call) instead of compiling it.
            { takenOver: new Map(), creates: true },
        )
        assert.ok(plan.records[0], "two applied products must yield a replacement")
        const targets = (plan.records[0].value as any).targets
        assert.equal(
            targets.filter((item: any) => item.distillation === APPLIED_DISTILLATION_PLACEHOLDER)
                .length,
            2,
            `${historical}/${applied}: exactly the maximum multiplicity, not union sum or set`,
        )
    }
})

test("T-077 application-delta provenance lets a consumer fold assumed input without double growth or forward credit", async () => {
    const f = await fixture(),
        basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const finished: FinishedGraph = {
        graph: basis.policyGraph.graph,
        regions: basis.policyGraph.regions,
        state: f.entry.ownerState,
        delta: { pricedByKernel: true },
    }
    const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
    const plan = planApplicationAppliedCalls(basis, finished, f.cfg, counter(), author)
    const committed = await commitFinishedGraph(
        f.domain,
        SESSION,
        f.entry,
        basis,
        finished,
        author,
        {
            revalue: async () => {
                throw new Error("not normalized")
            },
            appliedCalls: {
                plan,
                accepted: (revision, restoration) =>
                    f.driver.applied(SESSION, plan, revision, restoration),
            },
        },
    )
    assert.ok(committed.result.ok)
    f.setCounter(counter("B", () => 1))
    await f.pre()
    let view = await readAppliedCallAccounting(f.domain, facts(), { afterRevision: basis.revision })
    assert.equal(view.calls[0].atReading, null)
    assert.equal(view.calls[0].transitions[0].hasDelta, true)
    assert.equal(view.calls[0].transitions[0].authorKind, "tool-call")
    assert.equal(view.calls[0].transitions[1].hasDelta, false)
    assert.equal(f.restores.at(-1)?.authorKind, "preparation")
    assert.equal(f.restores.at(-1)?.hasDelta, false)
    // Test-only consumer of the data contract, NOT M2a accounting acceptance.
    const growth = (call: (typeof view.calls)[number]) => {
        let assumed = call.atReading?.value ?? call.full
        for (const change of call.transitions)
            if (change.hasDelta && !change.deltaStale) assumed = change.after?.value ?? call.full
        return Math.max(
            0,
            JSON.stringify(call.current?.value ?? call.full).length -
                JSON.stringify(assumed).length,
        )
    }
    assert.ok(
        growth(view.calls[0]) > 0,
        "outside restoration reverses only the still-present application credit",
    )
    f.setCounter(counter("A"))
    await f.quiesce()
    view = await readAppliedCallAccounting(f.domain, facts(), { afterRevision: basis.revision })
    assert.equal(view.calls[0].transitions.length, 3)
    assert.equal(
        growth(view.calls[0]),
        0,
        "identical re-hide does not leave an unearned growth charge",
    )
    const rawAnchor = await readAppliedCallAccounting(f.domain, facts(), { afterRevision: 0 })
    assert.equal(
        growth({ ...rawAnchor.calls[0], transitions: [] }),
        0,
        "a hide never gives forward relief below a raw anchor",
    )
    const head = (await f.live())[0]
    await f.core.drive.retire([head.id])
    view = await readAppliedCallAccounting(f.domain, facts(), { afterRevision: basis.revision })
    assert.equal(
        view.calls[0].transitions.at(-1)?.authorKind,
        null,
        "native retirement is not invented as an owner commit",
    )
})

test("T-077 metadata-mandatory restoration precedes optional evidence refusal; unverified hiding restores safely", async () => {
    for (const kind of ["counter", "feature", "history"]) {
        const f = await fixture()
        await f.quiesce()
        if (kind === "history") await f.core.drive.retire(["product"])
        f.driver.invalidate(SESSION, "retired")
        if (kind === "counter") f.setCounter(counter("B", () => 1))
        if (kind === "feature") f.cfg.tools.settings.appliedCallPlaceholders = false
        const original = f.domain.bodies
        const originalCommit = f.domain.commit
        let reads = 0,
            atCommitReads = -1
        f.domain.commit = async (...args) => {
            atCommitReads = reads
            return originalCommit(...args)
        }
        f.domain.bodies = async (...args) => {
            reads++
            if (reads === (kind === "history" ? 1 : 2))
                throw new Error("optional product evidence refused")
            return original(...args)
        }
        await f.pre()
        assert.deepEqual(await f.shownInput(), input, kind)
        assert.equal(f.restores.length, 1)
        assert.ok(f.batches.at(-1)?.retire?.length)
        if (kind !== "history")
            assert.equal(
                atCommitReads,
                1,
                "only the necessary raw staging input precedes its commit",
            )
        f.domain.bodies = original
        await f.drain()
    }
})

test("T-077 accounting unchanged metadata exits before bodies; changed requests are revision-pinned", async () => {
    const f = await fixture()
    await f.quiesce()
    const current = (await f.view()).revision
    let recordBodies = 0,
        rawBodies = 0
    const instrument: RecordCore = {
        ...f.domain,
        view: async (id, options) => {
            if (options.bodies) recordBodies++
            return f.domain.view(id, options)
        },
        bodies: async (...args) => {
            rawBodies++
            return f.domain.bodies(...args)
        },
    }
    const unchanged = await readAccountingAt(
        instrument,
        { sessionID: SESSION, revision: current },
        { afterRevision: current },
    )
    assert.deepEqual(unchanged.calls, [])
    assert.equal(recordBodies, 0)
    assert.equal(rawBodies, 0)
    for (const revision of [current - 1, current + 1])
        await assert.rejects(
            readAccountingAt(instrument, { sessionID: SESSION, revision }),
            /differs from the request/,
        )
    let views = 0
    await assert.rejects(
        readAccountingAt(
            {
                ...instrument,
                view: async (id, options) => {
                    const view = await instrument.view(id, options)
                    return ++views === 2 ? { ...view, revision: current + 1 } : view
                },
            },
            { sessionID: SESSION, revision: current },
        ),
        /moved while reading bodies/,
    )
    f.setCounter(counter("restored", () => 1))
    await f.pre()
    const restoredRevision = (await f.view()).revision
    recordBodies = rawBodies = 0
    const stillUnchanged = await readAccountingAt(
        instrument,
        { sessionID: SESSION, revision: restoredRevision },
        { afterRevision: restoredRevision },
    )
    assert.deepEqual(stillUnchanged.calls, [])
    assert.equal(recordBodies, 0, "retirement at the reading revision is not new growth")
    assert.equal(rawBodies, 0)
})

test("T-077 preparation selection receives the exact current Core facts, not yesterday's request model", async () => {
    const f = await fixture(),
        incoming = facts()
    await f.driver.preRender(incoming, f.entry)
    assert.equal(f.selections[0].kind, "preparation")
    if (f.selections[0].kind === "preparation") assert.equal(f.selections[0].facts, incoming)
    await f.drain()
})

test("T-077 bounded fallback slice: all-failed keeps every item; recovery restores untried heads in the same load", async () => {
    const rows = source()
    ;(rows[1].message as any).content.push(tool("call_BODY2"))
    ;(rows[2].message as any).content.push(tool("call_SECOND123", "extract-distill", input))
    const f = await fixture(false, false, false, rows)
    const second = {
        ...productRecord(),
        id: "product2",
        target: { messageID: mid("body"), callID: "call_BODY2" },
        meta: { ...(productRecord().meta as any), authored: { seq: 3, callId: "call_SECOND123" } },
    } as CoreRecord
    assert.ok(
        (
            await f.core.domain.commit(SESSION, {
                base: (await f.view()).revision,
                author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" },
                records: [productRecord(), second],
            })
        ).ok,
    )
    let failing = true,
        sliced = false,
        time = 0
    // Each count costs 20 ms once slicing is under test, so the first item exhausts the slice
    // and the second is genuinely untried (a clock keyed to call order would also tick for
    // unrelated observation reads).
    f.setCounter(
        counter("sliced", () => {
            if (sliced) time += 20
            if (failing) throw new Error("count unavailable")
            return 1
        }),
    )
    await f.quiesce()
    assert.equal(f.driver.status(SESSION).fallback, 2)
    const revision = (await f.view()).revision
    sliced = true
    f.setClock(() => time)
    await f.pre()
    assert.equal((await f.view()).revision, revision)
    assert.equal(
        f.driver.status(SESSION).fallback,
        2,
        "a time slice is not evidence of count recovery",
    )
    failing = false
    const counted = time
    await f.pre()
    assert.equal(time - counted, 40, "only the first item is counted in the recovering load")
    assert.equal(
        (await f.live()).length,
        0,
        "the untried second input restores with the recovered first input",
    )
    assert.equal(f.restores.at(-1)?.inputs.length, 2)
    assert.equal(f.driver.status(SESSION).fallback, 0)
    await f.quiesce()
})

test("T-077 failed evidence after a restart cannot retain stale hiding, even before a lifecycle notification", async () => {
    const f = await fixture()
    await f.quiesce()
    await f.core.drive.retire(["product"])
    f.restart()
    await f.pre()
    assert.deepEqual(
        await f.shownInput(),
        input,
        "cold activation checks the persisted head against Core's current record history",
    )
})

test("T-077 accounting view rejects impossible anchors, competing heads and missing bodies; removed calls are absent", async () => {
    const f = await fixture()
    await f.quiesce()
    await assert.rejects(
        readAppliedCallAccounting(f.domain, facts(), {
            afterRevision: (await f.view()).revision + 1,
        }),
        /reading revision/,
    )
    const v = await f.view(),
        entry = v.records.find((entry) => (entry.meta as any)?.kind === "applied-call")!
    const conflicting = {
        ...v,
        records: [
            ...v.records,
            { ...entry, id: "conflict", record: { ...entry.record!, id: "conflict" } },
        ],
    }
    await assert.rejects(
        readAppliedCallAccounting(f.domain, facts(), { view: conflicting as any }),
        /competing input heads/,
    )
    const absent = { ...v, records: v.records.map((entry) => ({ ...entry, record: undefined })) }
    await assert.rejects(
        readAppliedCallAccounting({ ...f.domain, view: async () => absent }, facts()),
        /input record unavailable/,
    )
    assert.deepEqual(
        (await readAppliedCallAccounting({ ...f.domain, bodies: async () => [] }, facts())).calls,
        [],
    )
})

test("R62: AP temporary pre-dispatch settlement refusal leaves same-generation work retryable", async (t) => {
    const f = await fixture()
    await f.pre()
    await f.drain()
    assert.equal(f.driver.status(SESSION).ready, true, "a genuine background plan is ready")
    let entered!: () => void, resume!: () => void, once = true
    const reached = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<void>((resolve) => { resume = resolve })
    const view = f.domain.view
    f.domain.view = async (...args) => {
        const captured = await view(...args)
        if (once) { once = false; entered(); await held }
        return captured
    }
    const pending = f.pre()
    await reached
    const operation = beginIcmApplication(f.domain, SESSION, f.entry)
    const before = f.batches.length
    try {
        resume()
        await pending // The actual ready-batch commit guard and preparation catch run here.
        assert.equal(operation.dispatched, false)
        assert.equal(f.batches.length, before, "neither application nor AP reached Core.commit")
        t.diagnostic(JSON.stringify({ atRefusal: f.driver.status(SESSION), logs: f.logs }))
    } finally {
        operation.finish() // A real pre-dispatch abandonment, with no accepted notification.
        f.domain.view = view
        resume()
    }
    // No invalidate/applied/counter switch: rebuild and consume in the SAME generation.
    await f.pre()
    await f.drain()
    await f.pre()
    const actual = { ...f.driver.status(SESSION), live: (await f.live()).length,
        writes: f.batches.length - before }
    t.diagnostic(JSON.stringify({ afterRetry: actual, logs: f.logs }))
    assert.equal(actual.blocked, false, "temporary readiness is not a generation-poisoning defect")
    assert.equal(actual.live, 1, "the owed placeholder is eventually committed without a raising event")
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
})

test("R62: AP hard Core duplicate-id refusal stays blocked until a real invalidation", async (t) => {
    const f = await fixture()
    await f.pre()
    await f.drain()
    assert.equal(f.driver.status(SESSION).ready, true)
    const commit = f.domain.commit
    let refusal: CoreResult | undefined
    // Inject a writer defect into the genuine AP plan; actual Core validation,
    // not a fabricated rejection result or unrelated callback exception, refuses it.
    f.domain.commit = async (id, batch) => {
        assert.equal(batch.records.length, 1)
        refusal = await commit(id, { ...batch, records: [...batch.records, ...batch.records] })
        return refusal
    }
    await f.pre()
    assert.ok(refusal && !refusal.ok)
    assert.ok(refusal.rejected.some((item) => item.code === "duplicate-id"))
    const attempts = f.batches.length
    assert.equal(f.driver.status(SESSION).blocked, true)
    assert.equal((await f.live()).length, 0)
    await f.pre()
    await f.drain()
    await f.pre()
    assert.equal(f.batches.length, attempts, "a real hard defect must not retry in the same generation")
    assert.equal(f.driver.status(SESSION).blocked, true)
    t.diagnostic(JSON.stringify({ refusal, attempts, blocked: f.driver.status(SESSION), logs: f.logs }))
    f.domain.commit = commit
    f.driver.invalidate(SESSION, "reconcile")
    await f.pre()
    await f.drain()
    await f.pre()
    assert.equal(f.driver.status(SESSION).blocked, false)
    assert.equal((await f.live()).length, 1, "the public invalidation legitimately raises a new generation")
})

test("CP-083: a record an earlier build wrote with CP-077's stub is superseded by the self-describing stub; stored input unchanged", async (t) => {
    const f = await fixture()
    const OLD = "[Applied to this target; distillation text omitted]"
    // What a build before CP-ctx-083 wrote at its preparation: an applied-call input replacement
    // carrying the old stub, with this line's own record metadata.
    const before = await f.view()
    const written = await f.core.domain.commit(SESSION, {
        base: before.revision,
        author: { kind: "preparation" },
        records: [{
            id: "icm_applied_before_cp083",
            kind: "replace",
            field: "tool.input",
            target: { messageID: mid("stage"), callID: "call_STAGE123" },
            value: { targets: [{ id: input.targets[0].id, distillation: OLD }] },
            meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call", counter: "A", basis: "token" },
        }],
    })
    assert.equal(written.ok, true, JSON.stringify(written))
    assert.equal((await f.shownInput()).targets[0].distillation, OLD, "FIXTURE GUARD: Core presents the earlier build's stub")
    // A restart into this build: a fresh reconciler, as a new process has.
    f.restart()
    // How many preparations until Core presents the new stub (this line stores presentation).
    let preparations = 0
    while ((await f.shownInput()).targets[0].distillation === OLD && preparations < 6) {
        await f.pre()
        await f.drain()
        preparations++
    }
    t.diagnostic(`preparations until the new stub is presented: ${preparations}`)
    await f.quiesce()
    assert.equal((await f.shownInput()).targets[0].distillation, APPLIED_DISTILLATION_PLACEHOLDER)
    const live = await f.live()
    assert.equal(live.length, 1, "one live applied-call record")
    assert.notEqual(live[0].id, "icm_applied_before_cp083", "the earlier record is superseded, not edited")
    const stored = (await f.domain.bodies(SESSION, undefined, { presented: false }))
        .find((row) => row.id === mid("stage")) as any
    assert.deepEqual(stored.content.find((item: any) => item.id === "call_STAGE123").state.input, input,
        "stored input is unchanged")
})

// CP-ctx-090 code review r2 (review-r2-code.md): admission, inherited ownership, and the field-scoped hold.
const COMPRESS_INPUT = { topic: "findings", content: { startId: "msg0002", endId: "msg0002", summary: product } }
/** The staging call made a compress call, with its block's carrier committed by `author`. */
async function compressFixture(author: any, install = false) {
    const rows = source()
    const staged: any = rows.find((row) => row.message.id === mid("stage"))!.message
    staged.content[0].name = "compress"
    staged.content[0].state.input = structuredClone(COMPRESS_INPUT)
    const f = await fixture(false, false, install, rows)
    const carrier = await f.core.domain.commit(SESSION, {
        base: (await f.view()).revision,
        author,
        records: [
            {
                id: "carrier", kind: "carrier", anchor: mid("body"), text: product + "\n",
                meta: { v: 2, kind: "exact-compress", blockId: 1, authored: { seq: 3, callId: "call_STAGE123" },
                    range: { startSeq: 2, endSeq: 2 }, direct: [[2, 2]],
                    effects: [{ callId: "call_body123", parentSeq: 2, disposition: "subsumed-by-parent-removal" }] },
            },
            { id: "omit", kind: "omit", intervals: [{ lo: 2, hi: 2 }], unit: "carrier", meta: { v: 2, kind: "floor" } },
        ],
    } as any)
    assert.ok(carrier.ok, JSON.stringify(carrier))
    return f
}
const EXECUTE = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
const prunedResult = (id: string) => ({
    id, kind: "replace", field: "tool.output", target: { messageID: mid("stage"), callID: "call_STAGE123" },
    value: "pruned: the staging call's result", meta: { v: 2, kind: "tool", source: "prune", form: "prune", authored: { seq: 4, callId: "call_EXECUTE" } },
}) as CoreRecord

test("CP-090 r2 M01: an overflow-applied block is admitted only by a deliberate application that creates a management record", async () => {
    const f = await compressFixture({ kind: "preparation" })
    await f.quiesce()
    assert.deepEqual(await f.live(), [], "a floor-applied block gets no display of its own")
    assert.deepEqual((await f.shownCall()).input, COMPRESS_INPUT)
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const unchanged: FinishedGraph = { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions, state: f.entry.ownerState }
    const ownership = applicationOwnership(basis, unchanged, EXECUTE)
    assert.equal(ownership.creates, false, "an execute whose queue all dropped creates no management record")
    assert.deepEqual(planApplicationAppliedCalls(basis, unchanged, f.cfg, counter(), EXECUTE, undefined, ownership).records, [],
        "so it admits no earlier block")
    const deliberate = planApplicationAppliedCalls(basis, unchanged, f.cfg, counter(), EXECUTE, undefined, { takenOver: new Map(), creates: true })
    assert.deepEqual(deliberate.records.map((record: any) => record.field).sort(), ["tool.input", "tool.output"],
        "a deliberate application that creates a record admits it: the pair, in one plan")
    assert.deepEqual(planApplicationAppliedCalls(basis, unchanged, f.cfg, counter(), { kind: "preparation" }, undefined, { takenOver: new Map(), creates: true }).records, [],
        "a floor application never admits")
    f.close()
})

test("CP-090 r2 M02: an inherited input-only hide beside another owner's result record is restored; the owner's edit stays", async () => {
    const f = await compressFixture(EXECUTE)
    const old = { ...COMPRESS_INPUT, content: { ...COMPRESS_INPUT.content, summary: appliedSummaryPlaceholder(1) } }
    const seeded = await f.core.domain.commit(SESSION, {
        base: (await f.view()).revision,
        author: EXECUTE,
        records: [
            { id: "old_hide", kind: "replace", field: "tool.input", target: { messageID: mid("stage"), callID: "call_STAGE123" }, value: old,
                meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call", counter: "A", basis: "token" } } as CoreRecord,
            prunedResult("pruned"),
        ],
    })
    assert.ok(seeded.ok, JSON.stringify(seeded))
    await f.quiesce()
    assert.deepEqual(await f.live(), [], "the whole applied-call history is retired")
    const shown = await f.shownCall()
    assert.deepEqual(shown.input, COMPRESS_INPUT, "full arguments")
    assert.equal(shown.output, "pruned: the staging call's result", "beside the other owner's result, unchanged")
    assert.ok((await f.view()).records.some((entry: any) => entry.id === "pruned" && !entry.retired && !entry.masked))
    f.close()
})

test("CP-090 r2 M02 control: an extract-distill placeholder beside another owner's result record stays (its display is its input)", async () => {
    const f = await fixture()
    await f.quiesce()
    const before = await f.live()
    assert.equal(before.length, 1, "the placeholder input")
    const seeded = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author: EXECUTE, records: [prunedResult("pruned")] })
    assert.ok(seeded.ok, JSON.stringify(seeded))
    f.driver.invalidate(SESSION)
    await f.quiesce()
    assert.deepEqual((await f.live()).map((entry: any) => entry.id), before.map((entry: any) => entry.id), "the placeholder is kept")
    assert.equal((await f.shownCall()).output, "pruned: the staging call's result")
    f.close()
})

test("CP-090 r2 S02: a mismatched masked ancestor under a valid live pair is left, so the pair is not split by closure", async () => {
    const f = await compressFixture(EXECUTE)
    f.setCounter(counter("B"))
    const target = { messageID: mid("stage"), callID: "call_STAGE123" }
    const note = appliedCompressNote(COMPRESS_INPUT, 1)!
    const meta = (kind: string) => ({ v: ICM_RECORD_META_VERSION, kind: "applied-call", counter: kind, basis: "token" })
    const first = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author: EXECUTE, records: [
        { id: "in_A", kind: "replace", field: "tool.input", target, value: {}, meta: meta("A") } as CoreRecord,
    ] })
    assert.ok(first.ok, JSON.stringify(first))
    const second = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author: EXECUTE,
        supersede: [{ by: "in_B", ids: ["in_A"] }],
        records: [
            { id: "in_B", kind: "replace", field: "tool.input", target, value: {}, meta: meta("B") } as CoreRecord,
            { id: "out_B", kind: "replace", field: "tool.output", target, value: note, meta: meta("B") } as CoreRecord,
        ] } as any)
    assert.ok(second.ok, JSON.stringify(second))
    const pair = async (when: string) => {
        const shown = await f.shownCall()
        assert.equal(JSON.stringify(shown.input) === "{}", shown.output === note, `${when}: both fields of the pair or neither`)
        return JSON.stringify(shown.input) === "{}"
    }
    await f.pre() // the mandatory pass runs before any background plan
    assert.equal(await pair("after the mandatory pass"), true, "the valid B pair is kept")
    const live = (await f.view()).records.filter((entry: any) => !entry.retired).map((entry: any) => entry.id)
    assert.ok(live.includes("in_A") && live.includes("in_B") && live.includes("out_B"), JSON.stringify(live))
    await f.drain()
    await f.quiesce()
    assert.equal(await pair("after reconciliation"), true, "the valid B pair is still shown once reconciliation is done (re-review R3-S4)")
    f.close()
})

// CP-ctx-090 re-review r3 (review-r3-fixes.md R3-M1, R3-S1).
const onBody = (id: string, meta: object) => ({
    id, kind: "replace", field: "tool.output", target: { messageID: mid("body"), callID: "call_body123" }, value: `${id}: body result`, meta,
}) as CoreRecord
test("CP-090 r3 M1: a deliberate commit that only rebinds a withholding admits no block; one creating a management record does", async () => {
    const f = await compressFixture({ kind: "preparation" })
    await f.quiesce()
    assert.deepEqual(await f.live(), [], "an overflow-applied block gets no display of its own")
    const basis = (await readPolicyView(f.domain, SESSION, f.entry, f.cfg, logger)).basis
    const unchanged: FinishedGraph = { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions, state: f.entry.ownerState }
    const rebind = onBody("rebind", { v: ICM_RECORD_META_VERSION, kind: "withholding" })
    // The census over what the compiler would commit: the all-dropped execute plus a still-due rebind.
    const withRebind: FinishedGraph = { ...unchanged, withholding: { retire: [], records: [rebind] } }
    const ownership = applicationOwnership(basis, withRebind, EXECUTE)
    assert.equal(ownership.creates, false, "a withholding rebind is not a management record")
    assert.deepEqual(planApplicationAppliedCalls(basis, withRebind, f.cfg, counter(), EXECUTE, undefined, ownership).records, [],
        "so the execute plans no pair")
    const prune = onBody("prune_body", { v: ICM_RECORD_META_VERSION, kind: "tool", source: "prune", form: "prune" })
    assert.equal(applicationOwnership(basis, { ...unchanged, withholding: { retire: [], records: [prune] } }, EXECUTE).creates, true,
        "control: the same census over a record that is management")
    // What Core accepts from that execute, and what a fresh admission read derives from it.
    const accepted = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author: EXECUTE, records: [rebind] })
    assert.ok(accepted.ok, JSON.stringify(accepted))
    f.driver.invalidate(SESSION)
    await f.quiesce()
    assert.deepEqual(await f.live(), [], "the committed rebind admits nothing")
    assert.deepEqual((await f.shownCall()).input, COMPRESS_INPUT)
    // A later deliberate commit that creates a management record (a prune of another call) admits the block.
    const pruned = await f.core.domain.commit(SESSION, { base: (await f.view()).revision, author: EXECUTE,
        supersede: [{ by: "prune_body", ids: ["rebind"] }], records: [prune] } as any)
    assert.ok(pruned.ok, JSON.stringify(pruned))
    f.driver.invalidate(SESSION)
    await f.quiesce()
    assert.deepEqual((await f.live()).map((entry: any) => entry.record.field).sort(), ["tool.input", "tool.output"], "the pair")
    const shown = await f.shownCall()
    assert.deepEqual(shown.input, {})
    assert.equal(shown.output, appliedCompressNote(COMPRESS_INPUT, 1))
    f.close()
})

test("CP-090 r3 S1: an inherited hide another owner holds is restored even while its counter keeps failing", async () => {
    const f = await compressFixture(EXECUTE)
    const old = { ...COMPRESS_INPUT, content: { ...COMPRESS_INPUT.content, summary: appliedSummaryPlaceholder(1) } }
    const seeded = await f.core.domain.commit(SESSION, {
        base: (await f.view()).revision,
        author: EXECUTE,
        records: [
            { id: "old_hide", kind: "replace", field: "tool.input", target: { messageID: mid("stage"), callID: "call_STAGE123" }, value: old,
                meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call", counter: "A", basis: "character" } } as CoreRecord,
            prunedResult("pruned"),
        ],
    })
    assert.ok(seeded.ok, JSON.stringify(seeded))
    f.setCounter(counter("A", () => { throw new Error("count unavailable") }))
    f.restart() // a resume, so the character head is seeded as a pending fallback decision
    for (let n = 0; n < 4; n++) {
        await f.pre()
        await f.drain()
    }
    assert.deepEqual(await f.live(), [], "the held call's applied-call history is retired despite the failing count")
    const shown = await f.shownCall()
    assert.deepEqual(shown.input, COMPRESS_INPUT, "full arguments")
    assert.equal(shown.output, "pruned: the staging call's result", "beside the other owner's result, unchanged")
    const view = await f.view()
    assert.ok(view.records.some((entry: any) => entry.id === "old_hide" && entry.retired), "retired in storage")
    assert.ok(view.records.some((entry: any) => entry.id === "pruned" && !entry.retired && !entry.masked), "the owner's edit stays")
    f.close()
})
