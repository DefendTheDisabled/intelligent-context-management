// Author: Associate-GPT 2026-11-01T03:38-06:00
// R-78: D (this operation's direct removals) is not O (direct + inherited omissions)
// or N (marginal omissions). Fake Core + actual tools; expected facts come ONLY from pinned v1.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts, template } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import type { CoreCommit, RecordCore } from "../lib/host/v2/records/types"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import {
    nativeAssistant,
    nativeIdentity,
    nativeLogger as logger,
    nativeTool,
    nativeUsage,
    nativeUser,
    nativeV1Harness,
} from "./host-v2-m1g-native"
import { v1OracleSkip } from "./v1-phase-oracle"

type Fake = ReturnType<typeof createFake>
type Hold = "neither" | "user" | "task" | "both"
type Batch = { args: any; stage: string; execute: string; stageSeq: number; executeSeq: number }
const mid = (name: string) => `msg_m1g_${name}` as StoredRow["message"]["id"]
const nope = async (): Promise<never> => {
    throw new Error("unexpected host/model call")
}
const NOT_RETURNED = "NOT-YET-RETURNED"
const text = (value: string) => ({ type: "text", text: value })
const call = (id: string, name: string, input: object, output = NOT_RETURNED) => ({
    id,
    name,
    type: "tool",
    time: { created: 2, completed: 3 },
    state: { status: "completed", input: structuredClone(input), content: [text(output)] },
})
const row = (seq: number, name: string, type: string, extra: object = {}): StoredRow => ({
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
const compress = (startId: string, endId: string, n: number, replace?: string[]) => ({
    topic: `direct-${n}`,
    content: {
        startId,
        endId,
        summary: `Summary ${n}: conclusions, rationale and unresolved questions.`,
    },
    ...(replace ? { replace } : {}),
})
function holds(config: any, hold: Hold) {
    config.protectedUserMessages = hold === "user" || hold === "both"
    const names = hold === "task" || hold === "both" ? ["task"] : []
    config.tools.settings.protectedTools = [...names]
    config.tools.compress.protectedTools = [...names]
}
function settings() {
    const config = structuredClone(defaultConfig)
    config.manageNotification = "off"
    config.compactionAuto = false
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    return config
}
function slot(): RecordsSession {
    const value = createIcmV2SessionState() as RecordsSession
    value.policy = createSessionState()
    return value
}
async function restored(core: Fake, sessionID = SESSION): Promise<RecordsSession> {
    const target = slot()
    const view = await core.domain.view(sessionID, {
        presented: false,
        boundary: "latest",
        bodies: true,
    })
    target.ownerState = (await loadIcmV2State(core.domain, sessionID, view)).state
    target.policy = restorePolicyHistory(target.ownerState, sessionID)
    return target
}
const graphFacts = (graph: any) =>
    graph.records
        .filter((record: any) => record.kind === "exact-compress")
        .map((record: any) => ({
            block: record.createdBlockId,
            selected: record.selectedSourceMessageIds,
            direct: record.removableMessageIds,
            // O/N are stable-unique sets, unlike the canonical raw-order D/selected/retained.
            // Native bind unions direct members before ancestry; Core walks row order.
            omitted: [...record.omittedMessageIds].sort(),
            marginal: [...record.marginallyNewlyOmittedMessageIds].sort(),
            retained: record.retainedMessageIds,
            effects: record.outputEffects,
            consumed: record.consumedBlocks.map((edge: any) => edge.blockId),
        }))
const presented = (messages: readonly any[]) =>
    messages.map((message) => ({
        id: /^msg_icm_summary_/.test(message.info.id) ? "block" : message.info.id,
        role: message.info.role,
        parts: (message.parts as any[]).flatMap<Record<string, unknown>>((part: any) => {
            if (part.type === "text" || part.type === "reasoning")
                return [{ type: part.type, text: part.text }]
            if (part.type !== "tool") return []
            // Explicit async-envelope binding, never used to generate graph/D/O expectations.
            if (part.callID === "call_launch") return [{ callID: part.callID, asyncReceipt: true }]
            // Actual replies have separate exact retention checks. Their estimates need not
            // be byte-equal across native host envelopes; do not replace them in stored rows.
            if (/^call_(stage|exec)\d+$/.test(part.callID))
                return [{ callID: part.callID, input: part.state.input }]
            return [{ callID: part.callID, input: part.state.input, output: part.state.output }]
        }),
    }))
function managementRows(batches: readonly Batch[]): StoredRow[] {
    return batches.flatMap((batch, index) => [
        row(batch.stageSeq, batch.stage, "assistant", {
            content: [call(`call_stage${index + 1}`, "compress", batch.args)],
        }),
        row(batch.executeSeq, batch.execute, "assistant", {
            content: [call(`call_exec${index + 1}`, "execute-management", {})],
            tokens: nativeUsage,
        }),
    ])
}
function nativeManagement(session: string, batches: readonly Batch[], parentID: string) {
    return batches.flatMap((batch, index) => [
        nativeAssistant(
            session,
            mid(batch.stage),
            batch.stageSeq,
            [
                nativeTool(
                    `call_stage${index + 1}`,
                    "compress",
                    batch.args,
                    NOT_RETURNED,
                    batch.stageSeq,
                ),
            ],
            parentID,
        ),
        nativeAssistant(
            session,
            mid(batch.execute),
            batch.executeSeq,
            [
                nativeTool(
                    `call_exec${index + 1}`,
                    "execute-management",
                    {},
                    NOT_RETURNED,
                    batch.executeSeq,
                ),
            ],
            parentID,
        ),
    ])
}
function counterexample(session: string) {
    const batches: Batch[] = [
        {
            args: compress("msg0002", "msg0005", 1),
            stage: "stage1",
            execute: "exec1",
            stageSeq: 10,
            executeSeq: 12,
        },
        {
            args: compress("b1", "msg0005", 2, ["b1"]),
            stage: "stage2",
            execute: "exec2",
            stageSeq: 15,
            executeSeq: 18,
        },
    ]
    const child = "ses_m1g_fixture_child"
    const A = "Older authored instruction A. ".repeat(80),
        B = "Findings B. ".repeat(80)
    const C = "Callback C findings. ".repeat(80),
        D = "Findings D. ".repeat(80)
    const launch = call(
        "call_launch",
        "subagent",
        { description: "Fixture callback", agent: "build", prompt: "Synthetic input only" },
        "Async fixture launched",
    )
    Object.assign(launch.state, {
        metadata: { status: "running", sessionID: child, notificationID: mid("c") },
    })
    const rows = [
        row(0, "goal", "user", { text: "Goal remains outside all operations." }),
        row(1, "launch", "assistant", { content: [launch] }),
        row(2, "a", "user", { text: A }),
        row(3, "b", "assistant", { content: [text(B)] }),
        row(4, "c", "synthetic", {
            description: "Fixture callback",
            text: `<subagent sessionID="${child}" state="completed" description="Fixture callback">\n${C}\n</subagent>`,
            metadata: { source: "subagent", childID: child, state: "completed" },
        }),
        row(5, "d", "assistant", { content: [text(D)] }),
        row(6, "instruction", "user", { text: "The latest instruction is outside both ranges." }),
        ...managementRows(batches),
        row(20, "tail", "user", { text: "Keep the latest instruction." }),
    ]
    // Independently authored native-v1 rows. In particular this is a real Task receipt and a
    // synthetic Task-result part, not the current mapper or an A1 expected-side conversion.
    const raw = [
        nativeUser(session, mid("goal"), 0, "Goal remains outside all operations."),
        nativeAssistant(
            session,
            mid("launch"),
            1,
            [
                nativeTool(
                    "call_launch",
                    "task",
                    {},
                    `<task id="${child}" state="running">\n<summary>Async task started</summary>\n<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
                    1,
                    { sessionId: child, jobId: child, parentSessionId: session, background: true },
                ),
            ],
            mid("goal"),
        ),
        nativeUser(session, mid("a"), 2, A),
        nativeAssistant(session, mid("b"), 3, [text(B)], mid("a")),
        nativeUser(
            session,
            mid("c"),
            4,
            `<task id="${child}" state="completed">\n<task_result>\n${C}\n</task_result>\n</task>`,
            true,
        ),
        nativeAssistant(session, mid("d"), 5, [text(D)], mid("a")),
        nativeUser(
            session,
            mid("instruction"),
            6,
            "The latest instruction is outside both ranges.",
        ),
        ...nativeManagement(session, batches, mid("instruction")),
        nativeUser(session, mid("tail"), 20, "Keep the latest instruction."),
    ]
    return { rows, raw, batches }
}
async function current(rows: readonly StoredRow[], batches: readonly Batch[]) {
    let core = createFake(structuredClone(rows), { sessionID: SESSION }),
        target = slot()
    const config = settings(),
        writes: CoreCommit[] = [],
        projected: any[] = [],
        replies: any[] = []
    await core.domain.register({ ...FOUNDATION_OWNER, labels: template, owns: async () => true })
    assert.equal(await core.drive.enroll(facts()), true)
    const domain: RecordCore = {
        view: (...args) => core.domain.view(...args),
        bodies: (...args) => core.domain.bodies(...args),
        async commit(session, input) {
            writes.push(structuredClone(input))
            return core.domain.commit(session, input)
        },
    }
    const bridge = recordsToolBridge(domain, () => target, config, logger, {
        ...recordTestPolicy,
        revalue: nope,
    })
    const ctx: any = {
        client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } },
        getState: () => target.policy!,
        config,
        logger,
        workingDirectory: "",
        ...bridge,
        async commitPolicyGraph(input: any) {
            projected.push(structuredClone(input.projected.outputAuthority))
            return bridge.commitPolicyGraph(input)
        },
    }
    const at = (index: number, execute = false) => ({
        sessionID: SESSION,
        messageID: mid(execute ? batches[index].execute : batches[index].stage),
        callID: `call_${execute ? "exec" : "stage"}${index + 1}`,
        agent: "build",
        directory: "",
        worktree: "",
        abort: new AbortController().signal,
        metadata() {},
        ask: nope,
    })
    async function settle(callID: string, value: unknown) {
        assert.equal(typeof value, "string", "retain the actual current tool return")
        const raw = await core.domain.bodies(SESSION, undefined, { presented: false })
        const parts = (raw as any[])
            .flatMap((message) => message.content ?? [])
            .filter((part) => part.type === "tool" && part.id === callID)
        assert.equal(parts.length, 1)
        parts[0].state.content = [text(value as string)]
        const stored = await core.domain.bodies(SESSION, undefined, { presented: false })
        assert.equal(
            (stored as any[])
                .flatMap((message) => message.content ?? [])
                .find((part) => part.id === callID).state.content[0].text,
            value,
        )
        return value as string
    }
    async function observe(host = core, policy = target) {
        let read!: Awaited<ReturnType<typeof readPolicyView>>
        // Only the actual read is in the assertion: setup/import errors cannot count as refusal evidence.
        await assert.doesNotReject(() =>
            readPolicyView(host.domain, SESSION, policy, config, logger, "latest").then((value) => {
                read = value
            }),
        )
        return read
    }
    return {
        config,
        writes,
        projected,
        replies,
        observe,
        get core() {
            return core
        },
        get slot() {
            return target
        },
        async cold() {
            const cold = createFake([], {
                sessionID: SESSION,
                snapshot: structuredClone(core.drive.snapshot()),
            })
            const policy = await restored(cold)
            return observe(cold, policy)
        },
        async restart() {
            core = createFake([], {
                sessionID: SESSION,
                snapshot: structuredClone(core.drive.snapshot()),
            })
            target = await restored(core)
        },
        async batch(index: number) {
            const state = target.policy!
            Object.assign(state, {
                sessionId: SESSION,
                agentName: "build",
                modelContextLimit: 20_000,
                modelInputLimit: 20_000,
            })
            Object.assign(state.contextAwareness, {
                activated: true,
                managementPhaseActive: true,
                lastTokenCount: 10_000,
                usableCapacity: 20_000,
            })
            const before = await observe()
            await establishExactOwningCurrency(
                state,
                before.rawMessages
                    .filter((message) => message.info.role === "assistant")
                    .map((message) => message.info.id),
                nativeIdentity,
            )
            establishExactAcceptedReading(
                state,
                before.rawMessages.find(
                    (message) => message.info.id === mid(batches[index].execute),
                )!,
                nativeIdentity,
            )
            const count = writes.length
            const staged = await settle(
                at(index).callID,
                await createCompressTool(ctx).execute(batches[index].args, at(index)),
            )
            assert.equal(state.stagedOps.length, 1, `current staging must succeed: ${staged}`)
            assert.equal(writes.length, count, "staging writes no Core record")
            const executed = await settle(
                at(index, true).callID,
                await createExecuteTool(ctx).execute({}, at(index, true)),
            )
            assert.equal(
                writes.length,
                count + 1,
                `one execution must write one Core batch: ${executed}`,
            )
            assert.equal(state.stagedOps.length, 0)
            replies.push({ staged, executed })
            return observe()
        },
    }
}
function nativeAt(batch: Batch, index: number) {
    return [
        { messageID: mid(batch.stage), callID: `call_stage${index + 1}` },
        { messageID: mid(batch.execute), callID: `call_exec${index + 1}` },
    ] as const
}
function assertRepliesStored(h: Awaited<ReturnType<typeof current>>) {
    const rows = h.core.drive.snapshot().rows
    for (const [index, reply] of h.replies.entries())
        for (const [which, key] of [
            ["stage", "staged"],
            ["exec", "executed"],
        ] as const) {
            const parts = rows.flatMap((row) => (row.message as any).content ?? [])
            const part = parts.find((part) => part.id === `call_${which}${index + 1}`)
            assert.equal(part.state.content[0].text, reply[key])
            assert.notEqual(part.state.content[0].text, NOT_RETURNED)
        }
}
function assertNativeRepliesStored(
    native: Awaited<ReturnType<typeof nativeV1Harness>>,
    replies: readonly { staged: string; executed: string }[],
) {
    for (const [index, reply] of replies.entries())
        for (const [which, key] of [
            ["stage", "staged"],
            ["exec", "executed"],
        ] as const) {
            const part = native.raw
                .flatMap((message) => message.parts)
                .find((part) => part.callID === `call_${which}${index + 1}`)
            assert.equal(part.state.output, reply[key])
            assert.notEqual(part.state.output, NOT_RETURNED)
        }
}

test("R78 two worlds: equal aggregate O and actual replies preserve distinct D after native save/reload and warm/cold Core reads", { skip: v1OracleSkip() }, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const worlds = []
        for (const hold of ["user", "task"] as const) {
            const spec = counterexample(`ses_m1g_native_${hold}`)
            const native = await nativeV1Harness(spec.raw),
                h = await current(spec.rows, spec.batches)
            holds(native.config, "neither")
            holds(h.config, "neither")
            const nativeReplies = [
                await native.batch(spec.batches[0].args, ...nativeAt(spec.batches[0], 0)),
            ]
            const first = await h.batch(0)
            assert.deepEqual(graphFacts(first.basis.history.graph), graphFacts(native.graph()))
            await native.restart() // Real pinned-v1 sidecar save, then an EMPTY in-memory state.
            await h.restart() // Real Core snapshot reload and a fresh policy, not the prior G′.
            assert.deepEqual(
                graphFacts((await h.observe()).basis.history.graph),
                graphFacts(native.graph()),
            )
            holds(native.config, hold)
            holds(h.config, hold)
            nativeReplies.push(
                await native.batch(spec.batches[1].args, ...nativeAt(spec.batches[1], 1)),
            )
            await h.batch(1)
            holds(native.config, "both")
            holds(h.config, "both")
            const warm = await h.observe(),
                cold = await h.cold(),
                expected = graphFacts(native.graph())
            assert.deepEqual(
                graphFacts(h.projected.at(-1)),
                expected,
                "real v1, not a reader-derived oracle",
            )
            for (const read of [warm, cold]) {
                assert.deepEqual(graphFacts(read.basis.history.graph), expected)
                assert.deepEqual(graphFacts(read.basis.policyGraph.graph), expected)
                assert.deepEqual(presented(read.messages), presented(native.render()))
            }
            const D = (hold === "user" ? ["b", "c", "d"] : ["a", "b", "d"]).map(mid)
            assert.deepEqual(expected[1].direct, D)
            assert.deepEqual(expected[1].selected, D)
            assert.deepEqual(expected[1].omitted, ["a", "b", "c", "d"].map(mid))
            for (const key of ["marginal", "retained", "effects"] as const)
                assert.deepEqual(expected[1][key], [])
            const carrier = h.writes[1].records.find((record) => record.kind === "carrier")!
            assert.equal((carrier.meta as any).v, 2)
            assert.deepEqual(
                (carrier.meta as any).direct,
                hold === "user"
                    ? [[3, 5]]
                    : [
                          [2, 3],
                          [5, 5],
                      ],
                "compiler must encode D, never the equal aggregate O",
            )
            const omission = warm.basis.view.records.find(
                (record) => record.unit === carrier.id && record.kind === "omit",
            )!
            assert.deepEqual(
                omission.targets,
                ["a", "b", "c", "d"].map(mid),
                "Core still needs O because b2 masks b1",
            )
            assertRepliesStored(h)
            assertNativeRepliesStored(native, nativeReplies)
            const CHILD = `ses_m1g_direct_${hold}_fork` as typeof SESSION
            const fork = h.core.drive.fork({
                sessionID: CHILD,
                eventID: `evt_m1g_direct_${hold}`,
                through: 20,
            })
            const child = createFake([], { sessionID: CHILD, snapshot: fork.snapshot })
            const childPolicy = await restored(child, CHILD)
            let childRead!: Awaited<ReturnType<typeof readPolicyView>>
            await assert.doesNotReject(() =>
                readPolicyView(child.domain, CHILD, childPolicy, h.config, logger, "latest").then(
                    (value) => {
                        childRead = value
                    },
                ),
            )
            const remap = new Map(fork.event.rows)
            const expectedChild = expected.map((record: any) => ({
                ...record,
                ...Object.fromEntries(
                    ["selected", "direct", "omitted", "marginal", "retained"].map((key) => [
                        key,
                        record[key].map((id: string) => remap.get(id as any)),
                    ]),
                ),
            }))
            assert.deepEqual(
                graphFacts(childRead.basis.history.graph),
                expectedChild,
                "forked seq addressing restores the same independently known membership",
            )
            const childCarrier = childRead.basis.view.records.find(
                (record) => record.kind === "carrier" && (record.meta as any).blockId === 2,
            )!
            assert.deepEqual(
                (childCarrier.meta as any).direct,
                (carrier.meta as any).direct,
                "fork copies row seq, not parent row identities or ordinals",
            )
            worlds.push({
                h,
                nativeReplies,
                expected,
                config: structuredClone(h.config),
                rows: h.core.drive.snapshot().rows,
            })
        }
        assert.notDeepEqual(worlds[0].expected[1].direct, worlds[1].expected[1].direct)
        assert.deepEqual(worlds[0].expected[1].omitted, worlds[1].expected[1].omitted)
        assert.deepEqual(worlds[0].nativeReplies, worlds[1].nativeReplies)
        assert.deepEqual(
            worlds[0].h.replies,
            worlds[1].h.replies,
            "actual staging AND execute replies, not fixture constants",
        )
        assert.deepEqual(
            worlds[0].rows,
            worlds[1].rows,
            "all raw source/management bodies agree between worlds",
        )
        assert.deepEqual(
            worlds[0].config,
            worlds[1].config,
            "final common config cannot recover historical D",
        )
    } finally {
        restore()
    }
})

function chain(session: string, name: string) {
    const batches: Batch[] = [
        {
            args: compress("msg0001", "msg0001", 1),
            stage: `${name}_stage1`,
            execute: `${name}_exec1`,
            stageSeq: 5,
            executeSeq: 8,
        },
        {
            args: compress("b1", "b1", 2, ["b1"]),
            stage: `${name}_stage2`,
            execute: `${name}_exec2`,
            stageSeq: 15,
            executeSeq: 17,
        },
        {
            args: compress("b2", "b2", 3, ["b2"]),
            stage: `${name}_stage3`,
            execute: `${name}_exec3`,
            stageSeq: 25,
            executeSeq: 27,
        },
    ]
    const goal = mid(`${name}_goal`),
        body = mid(`${name}_body`),
        rawBody = "Raw body. ".repeat(40)
    return {
        batches,
        body,
        rows: [
            row(1, `${name}_goal`, "user", { text: "Goal" }),
            row(2, `${name}_body`, "assistant", {
                content: [
                    text("Retained sibling findings."),
                    call("call_body", "read", { path: "src/a.ts" }, rawBody),
                ],
            }),
            ...managementRows(batches),
            row(40, `${name}_tail`, "user", { text: "Retain this instruction." }),
        ],
        raw: [
            nativeUser(session, goal, 1, "Goal"),
            nativeAssistant(
                session,
                body,
                2,
                [
                    text("Retained sibling findings."),
                    nativeTool("call_body", "read", { filePath: "src/a.ts" }, rawBody, 2),
                ],
                goal,
            ),
            ...nativeManagement(session, batches, goal),
            nativeUser(session, mid(`${name}_tail`), 40, "Retain this instruction."),
        ],
    }
}
for (const name of ["ds02", "ds03"] as const)
    test(`R78 ${name.toUpperCase()}: three real native-v1 and compiler applications, read before third staging, then confirmed revert`, { skip: v1OracleSkip() }, async () => {
        const restore = setHostToolBinding(V2_HOST_BINDING)
        try {
            const spec = chain(`ses_m1g_native_${name}`, name)
            const native = await nativeV1Harness(spec.raw),
                h = await current(spec.rows, spec.batches)
            const nativeReplies = []
            for (const [index, batch] of spec.batches.entries()) {
                // This read, especially after application 2, is what the old reader refused.
                const before = await h.observe()
                assert.deepEqual(graphFacts(before.basis.history.graph), graphFacts(native.graph()))
                nativeReplies.push(await native.batch(batch.args, ...nativeAt(batch, index)))
                const after = await h.batch(index),
                    expected = graphFacts(native.graph())
                assert.equal(expected.length, index + 1)
                assert.deepEqual(graphFacts(h.projected.at(-1)), expected)
                for (const read of [after, await h.cold()]) {
                    assert.deepEqual(graphFacts(read.basis.history.graph), expected)
                    assert.deepEqual(graphFacts(read.basis.policyGraph.graph), expected)
                    assert.deepEqual(presented(read.messages), presented(native.render()))
                }
                for (const fact of expected) {
                    assert.deepEqual(
                        fact.direct,
                        [spec.body],
                        "each chained selection directly removes the body again",
                    )
                    assert.deepEqual(fact.selected, [spec.body])
                    assert.deepEqual(fact.effects, [
                        {
                            callId: "call_body",
                            parentMessageId: spec.body,
                            disposition: "subsumed-by-parent-removal",
                        },
                    ])
                }
                const carrier = h.writes[index].records.find((record) => record.kind === "carrier")!
                assert.deepEqual((carrier.meta as any).direct, [[2, 2]], "row SEQ 2, not ordinal 1")
                if (index === 1) {
                    await native.restart()
                    await h.restart()
                }
            }
            assertRepliesStored(h)
            assertNativeRepliesStored(native, nativeReplies)
            const boundary = name === "ds02" ? 27 : 17
            await h.core.drive.revert(boundary)
            native.revertFrom(boundary)
            const expected = graphFacts(native.graph()),
                warm = await h.observe(),
                cold = await h.cold()
            assert.deepEqual(
                expected.map((record: any) => record.block),
                name === "ds02" ? [1, 2] : [1],
            )
            for (const read of [warm, cold]) {
                assert.deepEqual(graphFacts(read.basis.history.graph), expected)
                assert.deepEqual(presented(read.messages), presented(native.render()))
                assert.deepEqual(
                    [...read.snapshot.view.activeBlocks.keys()],
                    [...native.snapshot().view.activeBlocks.keys()],
                )
            }
        } finally {
            restore()
        }
    })

test("R78 active and masked v2 compression carriers missing direct fail with CoreRecordReadRefusal, not setup/runtime exceptions", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const spec = counterexample("ses_m1g_missing_direct"),
            h = await current(spec.rows, spec.batches)
        holds(h.config, "neither")
        await h.batch(0)
        holds(h.config, "user")
        await h.batch(1)
        await h.observe() // Positive control through the same reader path.
        for (const block of [1, 2]) {
            const snapshot = structuredClone(h.core.drive.snapshot())
            const carrier = snapshot.entries.find(
                (entry) =>
                    entry.record.kind === "carrier" && (entry.record.meta as any).blockId === block,
            )!
            assert.equal((carrier.record.meta as any).v, 2)
            assert.deepEqual((carrier.record.meta as any).direct, block === 1 ? [[2, 5]] : [[3, 5]])
            delete (carrier.record.meta as any).direct
            const broken = createFake([], { sessionID: SESSION, snapshot }),
                policy = await restored(broken)
            // No imports, fake construction, state setup, or general catch belongs in this wrapper.
            await assert.rejects(
                () => readPolicyView(broken.domain, SESSION, policy, h.config, logger, "latest"),
                (error: unknown) =>
                    error instanceof CoreRecordReadRefusal &&
                    error.recordID === carrier.record.id &&
                    error.recordKind === "carrier" &&
                    /direct/.test(error.detail),
            )
        }
    } finally {
        restore()
    }
})

test("R80 explicit legacy carrier has no D and rejects fabricated exact-selection evidence", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const spec = counterexample("ses_m1g_product_only_legacy")
        const h = await current(spec.rows, spec.batches)
        const before = await h.core.domain.view(SESSION, { presented: false })
        // An independently authored legacy packet: its kind, not an invented empty selection,
        // explicitly says that v1 stores no attributable exact topology.
        const accepted = await h.core.domain.commit(SESSION, {
            base: before.revision,
            author: { kind: "operator" },
            records: [
                {
                    id: "product-only-legacy",
                    kind: "carrier",
                    anchor: mid("a"),
                    text: "A source-free product.\n<icm-id>b1</icm-id>",
                    meta: { v: 2, kind: "legacy-compress", blockId: 1 },
                },
            ],
        })
        assert.equal(accepted.ok, true, JSON.stringify(accepted))
        for (const read of [await h.observe(), await h.cold()]) {
            assert.deepEqual([...read.snapshot.view.activeBlocks.keys()], [1])
            assert.deepEqual([...read.snapshot.view.omittedMessageIds], [])
        }
        for (const direct of [[], [[2, 2]]]) {
            const snapshot = structuredClone(h.core.drive.snapshot())
            const carrier = snapshot.entries.find(
                (entry) => entry.record.id === "product-only-legacy",
            )!
            assert.equal(Object.hasOwn(carrier.record.meta as object, "direct"), false)
            ;(carrier.record.meta as any).direct = direct
            const broken = createFake([], { sessionID: SESSION, snapshot })
            const policy = await restored(broken)
            await assert.rejects(
                () => readPolicyView(broken.domain, SESSION, policy, h.config, logger, "latest"),
                (error: unknown) =>
                    error instanceof CoreRecordReadRefusal &&
                    error.recordID === "product-only-legacy" &&
                    error.recordKind === "carrier" &&
                    /direct/.test(error.detail),
            )
        }
    } finally {
        restore()
    }
})
