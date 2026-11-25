// Author: Assistant-Sonnet 2026-10-31T17:43-05:00 — M2c seam tests: the accounting kernel's answer
// through recordsToolBridge and the retained execute. The kernels here are test doubles, so these tests
// pin what the bridge and the execute DO with an answer; they are not M2a accounting acceptance.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import {
    recordsToolBridge,
    type RecordApplicationValuation,
    type RecordApplicationValued,
} from "../lib/host/v2/records/tool-bridge"
import type { AppliedCallPlan } from "../lib/host/v2/applied-calls"
import type { SelectAppliedCalls } from "../lib/host/v2/applied-call-policy"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors"
import type {
    CoreCommit,
    CoreRecord,
    CoreRecordView,
    CoreResult,
    RecordCore,
} from "../lib/host/v2/records/types"
import { decodeIcmV2State } from "../lib/host/v2/state"
import type { AppliedEffectsRecord } from "../lib/state/types"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { formatTokenCount } from "../lib/ui/utils"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"
import { recordTestPolicy } from "./host-v2-record-test-policy"

type Valuer = (input: RecordApplicationValuation) => Promise<RecordApplicationValued>
type CommitInput = Parameters<NonNullable<ManageToolContext["commitPolicyGraph"]>>[0]
type Committed = ReturnType<NonNullable<ManageToolContext["commitPolicyGraph"]>>
type Bridge = ReturnType<typeof recordsToolBridge>
type Fake = ReturnType<typeof createFake>

interface CaseOptions {
    /** The valuer under test. Omitted: the fixture's identity valuer. `null`: the bridge gets none. */
    valueApplication?: Valuer | null
    select?: SelectAppliedCalls
    /** Default on: the staging call's input is then replaced by an applied-call record. */
    placeholders?: boolean
    applied?: (sessionID: Session.ID, plan: AppliedCallPlan, revision: number) => void
    /** Stands between the retained execute and the bridge. */
    commitPolicyGraph?: (bridge: Bridge, input: CommitInput) => Committed
    /** Core refuses the whole batch. */
    refuseCommit?: boolean
    /** Committed to Core before anything is read. */
    seed?: (core: Fake) => Promise<void>
}

const priced = (effects: AppliedEffectsRecord) => ({
    total: effects.totalDelta,
    pre: effects.preAnchorDelta,
    post: effects.postAnchorDelta,
})
const metaKind = (record: CoreRecord): unknown =>
    (record as { meta?: { kind?: unknown } }).meta?.kind
const appliedRecords = (batch: CoreCommit) =>
    batch.records.filter((record) => metaKind(record) === "applied-call")
const appliedMeta = { v: 2, kind: "applied-call", counter: "fixture-characters", basis: "token" }

/** The real tool path of host-v2-tool-bridge.test.ts, with every seam of the bridge observable. */
async function kernelCase(options: CaseOptions = {}) {
    const model = { providerID: "test", id: "model" }
    const args = {
        topic: "consolidate",
        content: {
            startId: "msg0000",
            endId: "msg0002",
            summary: "Consolidated findings and open questions. ".repeat(12),
        },
        preserve: [],
    }
    const tool = (id: string, name: string, input: object, running = false) => ({
        type: "tool",
        id,
        name,
        state: {
            status: running ? "running" : "completed",
            input,
            ...(running
                ? { metadata: {} }
                : { content: [{ type: "text", text: "body ".repeat(600) }] }),
        },
        time: { created: 2, ...(running ? {} : { completed: 3 }) },
    })
    const row = (seq: number, id: string, type: string, extra: object): StoredRow => ({
        seq,
        message: decodeRow({
            id,
            type,
            time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
            ...(type === "assistant" ? { agent: "build", model } : {}),
            ...extra,
        }),
    })
    const rows = [
        row(1, "msg_goal", "user", { text: "Goal g1" }),
        row(2, "msg_a1", "assistant", {
            content: [tool("call_read_1", "read", { path: "src/a.ts" })],
        }),
        row(3, "msg_a2", "assistant", {
            content: [{ type: "text", text: "Findings. ".repeat(100) }],
        }),
        row(4, "msg_instruction", "user", { text: "Please consolidate what we have." }),
        row(5, "msg_stage", "assistant", { content: [tool("call_COMPRESS", "compress", args)] }),
        row(6, "msg_execute", "assistant", {
            time: { created: 6 },
            content: [tool("call_EXECUTE", "execute-management", {}, true)],
            tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    await core.drive.enroll(facts())
    await options.seed?.(core)
    const calls: { input: CoreCommit; result: CoreResult }[] = []
    const domain: RecordCore = {
        ...core.domain,
        commit: async (session, input) => {
            const result: CoreResult = options.refuseCommit
                ? { ok: false, rejected: [{ code: "stale-base", detail: "kernel-effects probe" }] }
                : await core.domain.commit(session, input)
            calls.push({ input, result })
            return result
        },
    }
    const warnings: { message: string; detail: any }[] = []
    const debugs: { message: string; detail: any }[] = []
    const logger: any = {
        info() {},
        debug(message: string, detail?: any) {
            debugs.push({ message, detail })
        },
        error() {},
        warn(message: string, detail?: any) {
            warnings.push({ message, detail })
        },
        forSession: () => logger,
    }
    const cfg = structuredClone(defaultConfig)
    cfg.manageNotification = "off"
    cfg.contextAwareness.stepProtection = 0
    cfg.stepProtection.enabled = false
    cfg.compactionAuto = false
    cfg.tools.settings.appliedCallPlaceholders = options.placeholders ?? true
    const slot = createIcmV2SessionState() as RecordsSession,
        state = createSessionState()
    slot.policy = state
    state.sessionId = SESSION
    state.agentName = "build"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 10000
    state.contextAwareness.usableCapacity = 20000
    state.modelContextLimit = state.modelInputLimit = 20000
    const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
    await establishExactOwningCurrency(state, ["msg_stage", "msg_execute"], identity)
    const initial = await readPolicyView(domain, SESSION, slot, cfg, logger)
    establishExactAcceptedReading(
        state,
        initial.rawMessages.find((message) => message.info.id === "msg_execute")!,
        identity,
    )
    const selected: string[] = []
    const valuations: RecordApplicationValuation[] = []
    const select: SelectAppliedCalls = (sessionID, context) => {
        selected.push(sessionID)
        return (options.select ?? recordTestPolicy.select)(sessionID, context)
    }
    const valuer: Valuer | undefined =
        options.valueApplication === null
            ? undefined
            : (input) => {
                  valuations.push(input)
                  return (options.valueApplication ?? recordTestPolicy.valueApplication)(input)
              }
    const bridge = recordsToolBridge(domain, () => slot, cfg, logger, {
        select,
        revalue: async () => {
            throw new Error("unexpected normalization")
        },
        ...(valuer ? { valueApplication: valuer } : {}),
        ...(options.applied ? { applied: options.applied } : {}),
    })
    const handed: CommitInput[] = []
    const ctx: ManageToolContext = {
        client: {
            session: {
                messages: async () => {
                    throw new Error("SDK messages called")
                },
                prompt: async () => {},
            },
            tui: { showToast: async () => {} },
        } as any,
        getState: () => state,
        logger,
        config: cfg,
        workingDirectory: "",
        commitPolicyGraph: (input) => {
            handed.push(input)
            return options.commitPolicyGraph
                ? options.commitPolicyGraph(bridge, input)
                : bridge.commitPolicyGraph(input)
        },
        readPolicyView: (session) => bridge.readPolicyView(session),
    }
    const toolCtx = (messageID: string, callID: string) =>
        ({
            sessionID: SESSION,
            messageID,
            callID,
            agent: "build",
            directory: "",
            worktree: "",
            abort: new AbortController().signal,
            metadata() {},
            ask: async () => {},
        }) as any
    await createCompressTool(ctx).execute(args, toolCtx("msg_stage", "call_COMPRESS"))
    assert.equal(state.stagedOps.length, 1)
    let report: unknown, refusal: unknown
    try {
        report = await createExecuteTool(ctx).execute({}, toolCtx("msg_execute", "call_EXECUTE"))
    } catch (error) {
        refusal = error
    }
    return {
        core,
        state,
        slot,
        calls,
        warnings,
        debugs,
        selected,
        valuations,
        handed,
        report,
        refusal,
    }
}
/** What the live install applied, as `installStagedQueue` reports it. */
const executed = (run: Awaited<ReturnType<typeof kernelCase>>) =>
    run.debugs.find((entry) => entry.message === "Queue executed")!.detail

test("kernel answer: Core commits the valuer's delta and state exactly, and the slot adopts them", async () => {
    let answer: RecordApplicationValued | undefined
    const kernel = await kernelCase({
        valueApplication: async ({ finished, effects, afterInputs }) =>
            (answer = {
                delta: { kernel: "whole-view", planned: afterInputs.length },
                state: {
                    ...finished.state,
                    checkpointEpoch: finished.state.checkpointEpoch + 3,
                    managementCycleCount: finished.state.managementCycleCount + 1,
                },
                effects,
            }),
    })
    assert.equal(kernel.refusal, undefined)
    assert.ok(answer, "the valuer was asked")
    assert.equal(kernel.calls.length, 1)
    const batch = kernel.calls[0].input
    assert.deepEqual(batch.delta, answer.delta)
    const committed = decodeIcmV2State(batch.state)
    assert.deepEqual(
        committed,
        { ...answer.state, writerSessionID: SESSION },
        "the K8 batch encodes the returned state; it stamps the writing session and nothing else",
    )
    assert.deepEqual(kernel.slot.ownerState, committed, "the slot adopts what was committed")
    const saved = await kernel.core.domain.view(SESSION, { presented: false })
    assert.deepEqual(decodeIcmV2State(saved.state), committed)

    // Control: the identity valuer commits the bridge's own assembly, so the differences above come
    // from the valuer's answer and from nothing the bridge defaults.
    const control = await kernelCase()
    assert.equal(control.refusal, undefined)
    const own = control.calls[0].input
    assert.deepEqual(own.delta, priced(control.handed[0].effects))
    assert.notDeepEqual(batch.delta, own.delta)
    assert.equal(decodeIcmV2State(own.state).checkpointEpoch, committed.checkpointEpoch - 3)

    // What the valuer was shown: the prepared effects by reference, the bridge's assembly, and an
    // overlay pair that is exactly the applied-call records this batch adds.
    assert.equal(kernel.valuations.length, 1)
    const [valuation] = kernel.valuations
    assert.equal(valuation.effects, kernel.handed[0].effects)
    assert.deepEqual(valuation.finished.delta, priced(kernel.handed[0].effects))
    assert.equal(valuation.beforeInputs.length, 0)
    const added = appliedRecords(batch)
    // CP-ctx-090: the staging compress call's input and result are replaced together, by one pair.
    assert.deepEqual(added.map((record: any) => record.field).sort(), ["tool.input", "tool.output"],
        "the staging call's input and result are replaced by a pair")
    assert.deepEqual(valuation.afterInputs, added)
})

test("overlays: only inputs in force are priced before; retired and superseded ones are gone after", async () => {
    const input = (id: string, messageID: string, callID: string, path: string): CoreRecord => ({
        id,
        kind: "replace",
        field: "tool.input",
        target: { messageID: messageID as SessionMessage.ID, callID },
        value: { path },
        meta: appliedMeta,
    })
    const seedWith =
        (records: CoreRecord[], supersede?: CoreCommit["supersede"]) => async (core: Fake) => {
            const view = await core.domain.view(SESSION, { presented: false })
            const result = await core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records,
                ...(supersede ? { supersede } : {}),
            })
            assert.equal(result.ok, true, JSON.stringify(result))
        }

    // No tool call wants an input on call_read_1: both its records retire. The older one is masked by
    // its successor, so it is not in force and is not priced.
    const retiring = await kernelCase({
        seed: async (core) => {
            await seedWith([input("icm_applied_old", "msg_a1", "call_read_1", "[old]")])(core)
            await seedWith(
                [input("icm_applied_new", "msg_a1", "call_read_1", "[new]")],
                [{ by: "icm_applied_new", ids: ["icm_applied_old"] }],
            )(core)
        },
    })
    assert.equal(retiring.refusal, undefined)
    const [retired] = retiring.valuations
    assert.deepEqual(
        retired.beforeInputs.map((record) => record.id),
        ["icm_applied_new"],
    )
    const retiringBatch = retiring.calls[0].input
    assert.deepEqual(
        [...(retiringBatch.retire ?? [])].sort(),
        ["icm_applied_new", "icm_applied_old"],
        "no tool call wants the old input any more",
    )
    const planned = appliedRecords(retiringBatch)
    assert.deepEqual(planned.map((record: any) => record.field).sort(), ["tool.input", "tool.output"], "the staging call's pair")
    assert.deepEqual(retired.afterInputs, planned, "retired absent, planned present, nothing else")

    // The staging call's own input is stale: the planned record supersedes it rather than retiring it.
    const stale = await kernelCase({
        seed: seedWith([input("icm_applied_stale", "msg_stage", "call_COMPRESS", "[stale]")]),
    })
    assert.equal(stale.refusal, undefined)
    const [superseding] = stale.valuations
    assert.deepEqual(
        superseding.beforeInputs.map((record) => record.id),
        ["icm_applied_stale"],
    )
    const supersedingBatch = stale.calls[0].input
    const replacement = appliedRecords(supersedingBatch)
    assert.deepEqual(replacement.map((record: any) => record.field).sort(), ["tool.input", "tool.output"])
    // The input record supersedes the stale input; the result record is new beside it.
    assert.deepEqual(supersedingBatch.supersede, [
        { by: replacement.find((record: any) => record.field === "tool.input")!.id, ids: ["icm_applied_stale"] },
    ])
    assert.equal(supersedingBatch.retire, undefined)
    assert.deepEqual(superseding.afterInputs, replacement, "superseded absent, replacement present")
})

test("effects: the valuer's replace the prepared ones for the live install and the execute report", async () => {
    const control = await kernelCase()
    assert.equal(control.refusal, undefined)
    assert.equal(typeof control.report, "string")
    const prepared = control.handed[0].effects
    const afters = [...prepared.perIntentSummaryAfter.values()]
    assert.equal(afters.length, 1, "one compress is staged")
    const SHIFT = 3000
    const shifted = (effects: AppliedEffectsRecord): AppliedEffectsRecord => ({
        ...effects,
        totalDelta: effects.totalDelta + 11,
        postAnchorDelta: effects.postAnchorDelta + 11,
        credit: effects.credit + 5,
        perIntentSummaryAfter: new Map(
            [...effects.perIntentSummaryAfter].map(([seq, after]) => [seq, after + SHIFT]),
        ),
    })
    const valuer: Valuer = async ({ finished, effects }) => ({
        delta: finished.delta,
        state: finished.state,
        effects: shifted(effects),
    })
    const kernel = await kernelCase({ valueApplication: valuer })
    assert.equal(kernel.refusal, undefined)
    assert.equal(kernel.calls.length, 1)

    const arrow = (after: number) => `→ ~${formatTokenCount(after, false)}`
    assert.ok(String(control.report).includes(arrow(afters[0])), String(control.report))
    assert.ok(String(kernel.report).includes(arrow(afters[0] + SHIFT)), String(kernel.report))
    assert.notEqual(kernel.report, control.report)
    assert.equal(
        kernel.state.stats.totalManageTokens,
        control.state.stats.totalManageTokens + 5,
        "the live install credits the kernel's record",
    )
    assert.deepEqual(
        executed(kernel),
        {
            ...executed(control),
            plannedTokens: executed(control).plannedTokens + 11,
            postAnchorDelta: executed(control).postAnchorDelta + 11,
        },
        "the live install applies the kernel's totals, and only those it changed",
    )

    // A resolved void (v1 mocks, other contexts) leaves the prepared effects in force, even though the
    // bridge priced the application and committed it.
    const dropped = await kernelCase({
        valueApplication: valuer,
        commitPolicyGraph: async (bridge, input) => {
            await bridge.commitPolicyGraph(input)
        },
    })
    assert.equal(dropped.refusal, undefined)
    assert.equal(dropped.calls.length, 1)
    assert.equal(dropped.report, control.report)
    assert.equal(dropped.state.stats.totalManageTokens, control.state.stats.totalManageTokens)
    assert.deepEqual(executed(dropped), executed(control))
})

test("bodies: an applied-call record the view served without its body refuses before any write", async () => {
    const view = (extra: Partial<CoreRecordView>): CoreRecordView => ({
        id: "icm_applied_bodiless",
        kind: "replace",
        targets: [],
        createdSeq: 99,
        supersedes: [],
        masked: false,
        meta: appliedMeta,
        ...extra,
    })
    const doctor = (entry: CoreRecordView) =>
        kernelCase({
            commitPolicyGraph: (bridge, input) =>
                bridge.commitPolicyGraph({
                    ...input,
                    basis: input.basis && {
                        ...input.basis,
                        view: {
                            ...input.basis.view,
                            records: [...input.basis.view.records, entry],
                        },
                    },
                }),
        })
    for (const entry of [view({}), view({ masked: true })]) {
        const run = await doctor(entry)
        assert.ok(run.refusal instanceof CorePreInstallRefusal, `masked=${entry.masked}`)
        assert.match(run.refusal.detail, /icm_applied_bodiless lacks its body/)
        assert.equal(run.valuations.length, 0, "the kernel never prices a view it cannot read")
        assert.equal(run.calls.length, 0, "no Core write")
        assert.equal(run.state.stagedOps.length, 1, "the queue is retained")
        assert.equal(run.state.turnHasUnresolvedManagementRetry, true)
    }
    // A retired record is no longer part of the view the kernel prices, so its missing body is no refusal.
    const retired = await doctor(view({ retired: { reason: "owner", rev: 1 } }))
    assert.equal(retired.refusal, undefined)
    assert.equal(retired.calls.length, 1)
})

test("valuer absent: a nonempty application refuses before any write; an empty one keeps the prepared effects", async () => {
    const refused = await kernelCase({ valueApplication: null })
    assert.ok(refused.refusal instanceof CorePreInstallRefusal)
    assert.match(refused.refusal.detail, /whole-view accounting kernel/)
    assert.equal(refused.calls.length, 0)
    assert.equal(refused.state.stagedOps.length, 1)

    const retireOnly = await kernelCase({
        valueApplication: null,
        placeholders: false,
        seed: async (core) => {
            const view = await core.domain.view(SESSION, { presented: false })
            const seeded = await core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [
                    {
                        id: "old_input",
                        kind: "replace",
                        field: "tool.input",
                        target: { messageID: "msg_stage" as any, callID: "call_COMPRESS" },
                        value: { content: { summary: "previous placeholder" } },
                        meta: appliedMeta,
                    },
                ],
            })
            assert.ok(seeded.ok)
        },
    })
    assert.ok(retireOnly.refusal instanceof CorePreInstallRefusal)
    assert.match(retireOnly.refusal.detail, /whole-view accounting kernel/)
    assert.equal(retireOnly.calls.length, 0, "restoration-only diffs also require the kernel")
    assert.equal(retireOnly.state.stagedOps.length, 1)

    let returned: Awaited<Committed> | undefined
    const empty = await kernelCase({
        valueApplication: null,
        placeholders: false,
        commitPolicyGraph: async (bridge, input) =>
            (returned = await bridge.commitPolicyGraph(input)),
    })
    assert.equal(empty.refusal, undefined)
    assert.equal(empty.calls.length, 1)
    assert.equal(appliedRecords(empty.calls[0].input).length, 0, "nothing for a kernel to price")
    assert.ok(returned)
    assert.equal(
        returned.effects,
        empty.handed[0].effects,
        "the prepared effects come back untouched",
    )
    assert.deepEqual(empty.calls[0].input.delta, priced(empty.handed[0].effects))
})

test("pre-write failures are typed refusals: the retained execute settles them and applies nothing", async () => {
    const cases: [string, CaseOptions, RegExp][] = [
        [
            "the valuer throws",
            {
                valueApplication: async () => {
                    throw new Error("kernel exploded")
                },
            },
            /kernel exploded/,
        ],
        [
            "the selector throws",
            {
                select: () => {
                    throw new Error("no serving request")
                },
            },
            /no serving request/,
        ],
        [
            "the valuer answers with a state the schema rejects",
            {
                valueApplication: async ({ finished, effects }) => ({
                    delta: null,
                    state: { ...finished.state, checkpointEpoch: -1 },
                    effects,
                }),
            },
            /ICM record compilation/,
        ],
    ]
    for (const [name, options, detail] of cases) {
        const run = await kernelCase(options)
        assert.ok(run.refusal instanceof CorePreInstallRefusal, name)
        assert.match(run.refusal.detail, detail, name)
        assert.equal(run.calls.length, 0, `${name}: no Core write`)
        assert.equal(run.state.stagedOps.length, 1, `${name}: queue retained`)
        assert.equal(run.state.turnHasUnresolvedManagementRetry, true, name)
        assert.ok(
            run.warnings.some(
                (entry) =>
                    entry.message === "Management commit refused" &&
                    detail.test(entry.detail.detail),
            ),
            `${name}: the operator is told what was refused`,
        )
    }
})

test("notification: it follows an accepted commit; its failure is no refusal, and a refused batch never notifies", async () => {
    const seen: number[] = []
    const noisy = await kernelCase({
        applied: (_session, _plan, revision) => {
            seen.push(revision)
            throw new Error("observer down")
        },
    })
    assert.equal(
        noisy.refusal,
        undefined,
        "the commit is applied; the observer's failure is logged",
    )
    assert.equal(noisy.calls.length, 1)
    const result = noisy.calls[0].result
    assert.ok(result.ok)
    assert.deepEqual(seen, [result.revision])
    assert.ok(
        noisy.warnings.some(
            (entry) =>
                entry.message === "ICM application notification failed; the commit is applied",
        ),
    )
    assert.equal(noisy.state.stagedOps.length, 0, "the application installed")

    const never: number[] = []
    const refused = await kernelCase({
        refuseCommit: true,
        applied: (_session, _plan, revision) => {
            never.push(revision)
        },
    })
    assert.ok(refused.refusal instanceof CorePreInstallRefusal)
    assert.deepEqual(never, [])
    assert.equal(refused.state.stagedOps.length, 1)
})

test("selector: the application is priced with the selected counter, asked once for the invoking session", async () => {
    const counter = {
        kind: "selected-by-test",
        count: (text: string) => text.length,
        countBatch: (texts: string[]) => texts.join(" ").length,
    }
    const run = await kernelCase({ select: () => ({ counter, suppressed: new Set<number>() }) })
    assert.equal(run.refusal, undefined)
    assert.deepEqual(run.selected, [SESSION])
    assert.equal(run.valuations[0].counter, counter)
    const [record] = appliedRecords(run.calls[0].input)
    assert.equal((record as { meta?: { counter?: string } }).meta?.counter, "selected-by-test")
})
