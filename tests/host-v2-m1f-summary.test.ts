// Author: Partner-GPT 2026-10-31T22:00-05:00
// Real retained tools and bridge against C0; independently shaped native v1 tools/rendering.
// No host converter, provider, production account or M2a accounting claim.
import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, template } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows } from "../lib/host/v2/evidence"
import { settled } from "../.c0/packages/core/src/acf/context/validate"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import type { CoreCommit, CoreRecord, RecordCore, CoreView } from "../lib/host/v2/records/types"
import { readRecordGraph } from "./host-v2-record-oracle"
import { compileRecordChange } from "../lib/host/v2/records/compile"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import { computeCandidateRecordIntegrity } from "../lib/state/fingerprints"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { createCompressTool } from "../lib/tools/compress"
import { createPruneTool } from "../lib/tools/prune"
import { createExecuteTool } from "../lib/tools/execute"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"
import { m1fV1Skip, v1N1Oracle, V1_ICM, V1_PIN } from "./host-v2-m1f-v1"

const model = { providerID: "test", id: "model" }
const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
const logger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession: () => logger }
const nope = async (): Promise<never> => {
    throw new Error("Unexpected host/model/notification call")
}
const mid = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const SUMMARY = "Summary fact and its rationale. ".repeat(200)
const BODY = "Independent later findings and open questions. ".repeat(200)
type Action =
    | "A"
    | "Uc"
    | "earlier"
    | "B"
    | "S7"
    | "consume"
    | "remake"
    | "hide"
    | "hide-both"
    | "P0"
    | "P1"
    | "P2"
    | "P3"
type Plan = readonly (readonly Action[])[]
const isPrune = (action: Action) => action === "hide" || action === "hide-both"
const args = (action: Action) =>
    isPrune(action)
        ? { ids: action === "hide-both" ? ["b1", "b2"] : ["b1"] }
        : {
              topic: action === "B" ? "later" : "summary",
              content: {
                  startId: action.startsWith("P")
                      ? `msg000${4 + Number(action.slice(1))}`
                      : action === "remake"
                        ? "b1"
                        : action === "earlier"
                          ? "msg0000"
                          : action === "B"
                            ? "msg0002"
                            : "msg0001",
                  endId: action.startsWith("P")
                      ? `msg000${4 + Number(action.slice(1))}`
                      : action === "remake"
                        ? "b1"
                        : action === "A" || action === "Uc" || action === "earlier"
                          ? "msg0001"
                          : "msg0003",
                  summary: `MARK_${action.startsWith("P") ? action : action === "B" ? "B" : "A"}: conclusions, rationale and unresolved questions.`,
              },
              ...(action === "S7" ? { preserve: ["msg0001"] } : {}),
              ...(action === "consume" || action === "remake" ? { replace: ["b1"] } : {}),
          }
const nativeRef = (value: string) =>
    /^msg\d+$/.test(value)
        ? `msg${String(Number(value.slice(3)) + (Number(value.slice(3)) >= 1 ? 1 : 0)).padStart(4, "0")}`
        : value
function nativeArgs(action: Action) {
    const value: any = structuredClone(args(action))
    if (isPrune(action)) return value
    value.content.startId =
        action === "S7" || action === "Uc" ? "msg0001" : nativeRef(value.content.startId)
    value.content.endId = nativeRef(value.content.endId)
    if (value.preserve) value.preserve = value.preserve.map(nativeRef)
    return value
}
const row = (seq: number, name: string, type: string, extra: object = {}): StoredRow => ({
    seq,
    message: decodeRow({
        id: mid(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model, content: [] } : {}),
        ...extra,
    }),
})
const tool = (id: string, name: string, input: object) => ({
    type: "tool",
    id,
    name,
    time: { created: 2, completed: 3 },
    state: {
        status: "completed",
        input,
        content: [{ type: "text", text: "fixture terminal result" }],
    },
})
type Placement = "same-row" | "separate-stage" | "unsettled"
function sourceRows(plan: Plan, placement?: Placement) {
    const rows = [
        row(0, "goal", "user", { text: "Goal" }),
        row(1, "checkpoint", "compaction", {
            status: "completed",
            reason: "manual",
            summary: SUMMARY,
        }),
        row(2, "r", "user", { text: "Continue with the later findings" }),
        row(3, "body", "assistant", { content: [{ type: "text", text: BODY }] }),
        ...[0, 1, 2, 3].map((index) =>
            row(4 + index, `prelude${index}`, "assistant", {
                content: [{ type: "text", text: `Prelude ${index} evidence. `.repeat(200) }],
            }),
        ),
        row(8, "instruction", "user", { text: "Please consolidate this history" }),
    ]
    let seq = 9
    const batches = plan.map((actions, batch) => {
        const stages = actions.map((action, index) => {
            const name = `stage${batch}_${index}`,
                call = `call_stage${batch}_${index}`
            rows.push(
                row(seq++, name, "assistant", {
                    content: [tool(call, isPrune(action) ? "prune" : "compress", args(action))],
                }),
            )
            return { action, name, call }
        })
        const name = `execute${batch}`,
            call = `call_exec${batch}`
        rows.push(
            row(seq++, name, "assistant", {
                content: [tool(call, "execute-management", {})],
                tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
        )
        return { stages, name, call }
    })
    rows.push(row(seq, "tail", "user", { text: "Latest instruction remains" }))
    if (placement === "same-row" || placement === "separate-stage") {
        assert.equal(plan.length, 1)
        assert.deepEqual(plan[0], ["A"])
        const batch = batches[0],
            stage = batch.stages[0]
        if (placement === "same-row") stage.name = batch.name
        const stageTool = tool(stage.call, "compress", args("A"))
        const executeTool = tool(batch.call, "execute-management", {})
        const tokens = { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const actions =
            placement === "same-row"
                ? [row(2, batch.name, "assistant", { content: [stageTool, executeTool], tokens })]
                : [
                      row(2, stage.name, "assistant", { content: [stageTool] }),
                      row(3, batch.name, "assistant", { content: [executeTool], tokens }),
                  ]
        return {
            rows: [
                rows[0],
                rows[1],
                ...actions,
                row(actions.length + 2, "tail", "user", { text: "Latest instruction remains" }),
            ],
            batches,
        }
    }
    if (placement === "unsettled")
        rows[2] = row(2, "r", "assistant", {
            time: { created: 2 },
            content: [{ type: "text", text: "Unfinished background work" }],
        })
    return { rows, batches }
}
function stateSlot(session = SESSION): RecordsSession {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState()
    Object.assign(slot.policy, {
        sessionId: session,
        agentName: "build",
        modelContextLimit: 20000,
        modelInputLimit: 20000,
    })
    Object.assign(slot.policy.contextAwareness, {
        managementPhaseActive: true,
        lastTokenCount: 10000,
        usableCapacity: 20000,
    })
    return slot
}
function config(base = defaultConfig) {
    const cfg = structuredClone(base)
    cfg.manageNotification = "off"
    cfg.contextAwareness.stepProtection = 0
    cfg.stepProtection.enabled = false
    cfg.compactionAuto = false
    cfg.tools.settings.appliedCallPlaceholders = false
    return cfg
}
const at = (name: string, callID: string) =>
    ({
        sessionID: SESSION,
        messageID: mid(name),
        callID,
        agent: "build",
        directory: "",
        worktree: "",
        abort: new AbortController().signal,
        metadata() {},
        ask: nope,
    }) as any
const synthetic = (id: string) => /^(ctx_|msg_icm_summary_)/.test(id)
function signature(messages: ReturnType<typeof mapRows>["messages"]) {
    return messages.map((m) => ({
        id: synthetic(m.info.id) ? "block" : m.info.id,
        role: m.info.role,
        parts: m.parts.flatMap<Record<string, unknown>>((p: any) =>
            p.type === "text" || p.type === "reasoning"
                ? [{ type: p.type, text: p.text }]
                : p.type === "tool"
                  ? [{ type: p.type, call: p.callID, input: p.state.input, output: p.state.output }]
                  : [],
        ),
    }))
}
const mark = (text: string) =>
    text.includes("MARK_A") ? ["A"] : text.includes("MARK_B") ? ["B"] : []
function coreTokens(messages: readonly any[]) {
    return messages.flatMap((m) =>
        m.type === "compaction"
            ? ["wrapper", ...(m.summary ? ["summary"] : [])]
            : m.type === "synthetic"
              ? mark(m.text)
              : [],
    )
}
function nativeTokens(messages: readonly any[]) {
    return messages.flatMap((m) =>
        m.parts.flatMap((p: any) =>
            p.type === "compaction"
                ? ["wrapper"]
                : p.type === "text"
                  ? m.info.summary
                      ? ["summary"]
                      : mark(p.text)
                  : [],
        ),
    )
}

// Independent v1-native Uc+As shape. This does NOT call mapRows or use the compiler's graph.
async function nativeHarness(rows: StoredRow[], batches: ReturnType<typeof sourceRows>["batches"]) {
    await v1N1Oracle() // Tracked lib/package/lock bytes equal the real 92e6c4f pin.
    execFileSync("git", ["diff", "--exit-code", V1_PIN, "--", "tests/ordinary-epoch-fixture.ts"], {
        cwd: V1_ICM,
        stdio: "pipe",
    })
    const load = (file: string) => import(pathToFileURL(`${V1_ICM}/${file}`).href)
    const [factory, cfg, compress, prune, execute, render, ids, epoch] = await Promise.all([
        load("lib/state/state.ts"),
        load("lib/config.ts"),
        load("lib/tools/compress.ts"),
        load("lib/tools/prune.ts"),
        load("lib/tools/execute.ts"),
        load("lib/messages/apply-management.ts"),
        load("lib/message-ids.ts"),
        load("tests/ordinary-epoch-fixture.ts"),
    ])
    const native: any[] = []
    const stages = new Map(
        batches.flatMap((batch) =>
            batch.stages.map((stage) => [stage.call, stage.action] as const),
        ),
    )
    const part = (messageID: string, index: string | number, body: object) => ({
        id: `prt_${messageID}_${index}`,
        sessionID: SESSION,
        messageID,
        ...body,
    })
    for (const { seq, message: source } of rows) {
        const m: any = source
        const common = { id: m.id, sessionID: SESSION, time: { created: seq } }
        if (m.type === "user") {
            native.push({
                info: {
                    ...common,
                    role: "user",
                    agent: "build",
                    model: { providerID: "test", modelID: "model" },
                },
                parts: [part(m.id, 0, { type: "text", text: m.text })],
            })
            continue
        }
        const info = {
            ...common,
            role: "assistant",
            parentID: mid("instruction"),
            agent: "build",
            mode: "build",
            modelID: "model",
            providerID: "test",
            path: { cwd: "", root: "" },
            cost: 0,
            tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            time: {
                created: seq,
                ...(m.time.completed !== undefined ? { completed: seq + 1 } : {}),
            },
        }
        if (m.type === "compaction") {
            native.push({
                info: {
                    ...common,
                    id: "msg_uc",
                    role: "user",
                    agent: "build",
                    model: { providerID: "test", modelID: "model" },
                },
                parts: [part("msg_uc", 0, { type: "compaction", auto: false })],
            })
            native.push({
                info: {
                    ...info,
                    agent: "compaction",
                    mode: "compaction",
                    summary: true,
                    finish: "stop",
                    parentID: "msg_uc",
                    time: { created: seq, completed: seq + 1 },
                },
                parts: [
                    part(m.id, "step", { type: "step-start" }),
                    part(m.id, 0, { type: "text", text: SUMMARY }),
                    part(m.id, "finish", {
                        type: "step-finish",
                        reason: "stop",
                        cost: 0,
                        tokens: info.tokens,
                    }),
                ],
            })
            continue
        }
        const parts = [
            part(m.id, "step", { type: "step-start" }),
            ...m.content.map((item: any, index: number) =>
                item.type !== "tool"
                    ? part(m.id, index, { type: item.type, text: item.text })
                    : part(m.id, index, {
                          type: "tool",
                          callID: item.id,
                          tool: item.name,
                          state: {
                              status: "completed",
                              input: stages.has(item.id) ? nativeArgs(stages.get(item.id)!) : {},
                              title: item.name,
                              metadata: {},
                              output: "fixture terminal result",
                              time: { start: seq, end: seq + 1 },
                          },
                      }),
            ),
        ]
        native.push({ info, parts })
    }
    const state = factory.createSessionState()
    Object.assign(state, {
        sessionId: SESSION,
        agentName: "build",
        modelContextLimit: 20000,
        modelInputLimit: 20000,
    })
    Object.assign(state.contextAwareness, {
        managementPhaseActive: true,
        lastTokenCount: 10000,
        usableCapacity: 20000,
    })
    const owners = batches.flatMap((batch) => [
        ...batch.stages.map((stage) => mid(stage.name)),
        mid(batch.name),
    ])
    await epoch.establishExactOwningCurrency(state, owners, identity)
    const reading = native.find((m) => m.info.id === mid(batches.at(-1)!.name))
    epoch.establishExactAcceptedReading(state, reading, identity)
    ids.assignMessageRefs(state, native)
    assert.equal(
        state.messageRefs.byRawId.get(mid("checkpoint")),
        "msg0002",
        "native v1 numbers Uc and As separately",
    )
    const settings = config(cfg.defaultConfig)
    const ctx: any = {
        client: {
            session: { messages: async () => ({ data: structuredClone(native) }), prompt: nope },
            tui: { showToast: nope },
        },
        getState: () => state,
        logger,
        config: settings,
        workingDirectory: "",
    }
    return {
        async batch(index: number) {
            state.contextAwareness.managementPhaseActive = true
            const batch = batches[index]
            for (const stage of batch.stages)
                await (
                    isPrune(stage.action)
                        ? prune.createPruneTool(ctx)
                        : compress.createCompressTool(ctx)
                ).execute(nativeArgs(stage.action), at(stage.name, stage.call))
            await execute.createExecuteTool(ctx).execute({}, at(batch.name, batch.call))
            assert.equal(state.stagedOps.length, 0, "real v1 execution applied its queue")
        },
        render() {
            const messages = structuredClone(native)
            render.applyManagement(state, logger, settings, messages)
            return messages
        },
        revertFrom(seq: number) {
            for (let index = native.length - 1; index >= 0; index--)
                if (native[index].info.time.created >= seq) native.splice(index, 1)
        },
    }
}
async function harness(plan: Plan, labels = true, placement?: Placement) {
    const { rows, batches } = sourceRows(plan, placement)
    const native = await nativeHarness(rows, batches)
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({
        ...FOUNDATION_OWNER,
        labels: labels ? template : null,
        owns: async () => true,
    })
    assert.equal(await core.drive.enroll(facts()), true)
    const slot = stateSlot(),
        cfg = config(),
        writes: CoreCommit[] = []
    const state = slot.policy!
    await establishExactOwningCurrency(
        state,
        batches.flatMap((b) => [...b.stages.map((s) => mid(s.name)), mid(b.name)]),
        identity,
    )
    const first = await readPolicyView(core.domain, SESSION, slot, cfg, logger)
    establishExactAcceptedReading(
        state,
        first.rawMessages.find((m) => m.info.id === mid(batches.at(-1)!.name))!,
        identity,
    )
    const domain: RecordCore = {
        ...core.domain,
        async commit(session, input) {
            writes.push(input)
            return core.domain.commit(session, input)
        },
    }
    const bridge = recordsToolBridge(domain, () => slot, cfg, logger, {
        ...recordTestPolicy,
        revalue: nope,
    })
    const ctx: any = {
        client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } },
        getState: () => state,
        logger,
        config: cfg,
        workingDirectory: "",
        ...bridge,
    }
    async function observe(host = core, session = SESSION, target = slot) {
        const read = await readPolicyView(host.domain, session, target, cfg, logger)
        const bodies = await host.domain.bodies(session, undefined, {
            presented: true,
            boundary: "latest",
        })
        const view = await host.domain.view(session, { presented: true, boundary: "latest" })
        assert.deepEqual(
            signature(read.messages),
            signature(mapRows(session, bodies as any, view.rows).messages),
            "summary-hide semantic differential: ICM equals Core fake",
        )
        return { read, bodies, tokens: coreTokens(bodies), v1: nativeTokens(native.render()) }
    }
    return {
        core,
        slot,
        cfg,
        writes,
        native,
        batches,
        observe,
        /** The tools' client, so a test can stand in for Core's session.note receipt writer. */
        client: ctx.client,
        async projectWithoutCoreWrite(index: number) {
            // Test-only interception AFTER retained execute validated/bound G′, BEFORE C-7.
            // It lets a physical C-7 mutant reach the packet assertion instead of failing
            // earlier in Core's independent keep-only/unit validator during fixture setup.
            let finished!: Parameters<typeof compileRecordChange>[1]
            const original = ctx.commitPolicyGraph
            ctx.commitPolicyGraph = async (input: any) => {
                finished = {
                    graph: structuredClone(input.projected.outputAuthority),
                    regions: structuredClone(input.projected.manage.regionRevisions),
                    state: slot.ownerState,
                }
                return { effects: input.effects }
            }
            try {
                state.contextAwareness.managementPhaseActive = true
                const batch = batches[index]
                for (const stage of batch.stages)
                    await (
                        isPrune(stage.action) ? createPruneTool(ctx) : createCompressTool(ctx)
                    ).execute(args(stage.action) as any, at(stage.name, stage.call))
                await createExecuteTool(ctx).execute({}, at(batch.name, batch.call))
            } finally {
                ctx.commitPolicyGraph = original
            }
            assert.ok(
                finished,
                "the real retained execute reached the intercepted pre-write boundary",
            )
            assert.equal(
                writes.length,
                0,
                "fixture construction must not invoke C-7 or write a batch",
            )
            return finished
        },
        async batch(index: number) {
            state.contextAwareness.managementPhaseActive = true
            const batch = batches[index]
            const before = writes.length
            for (const stage of batch.stages)
                await (
                    isPrune(stage.action) ? createPruneTool(ctx) : createCompressTool(ctx)
                ).execute(args(stage.action) as any, at(stage.name, stage.call))
            assert.equal(
                writes.length,
                before,
                "every management call stages, without a Core write",
            )
            await createExecuteTool(ctx).execute({}, at(batch.name, batch.call))
            assert.equal(writes.length, before + 1, "one queue produces one Core commit")
            assert.equal(state.stagedOps.length, 0)
            await native.batch(index)
            return observe()
        },
    }
}

test("Q-AF As-only: one unit-linked empty summary, exact real-v1 order and cold logical anchor", { skip: m1fV1Skip() }, async (t) => {
    const h = await harness([["A"]])
    const application = h.batch(0)
    await assert.doesNotReject(application, "R68's summary-field ref remains manageable while its physical checkpoint stays kept")
    const result = await application
    assert.deepEqual(result.tokens, ["wrapper", "A"])
    assert.deepEqual(result.tokens, result.v1)
    const records = h.writes[0].records
    const carrier = records.find((r) => r.kind === "carrier")!
    const replacement = records.find((r) => r.kind === "replace" && r.field === "text")!
    assert.equal(carrier.anchor, mid("r"))
    assert.equal(replacement.unit, carrier.id)
    assert.equal(replacement.value, "")
    assert.deepEqual(replacement.target, { messageID: mid("checkpoint") })
    assert.deepEqual(
        result.read.basis.policyGraph.graph.legacyCompressedMessageIds,
        [],
        "a healthy unit is not an orphaned carrier-less floor",
    )
    assert.equal(
        records.some((r) => r.kind === "omit"),
        false,
        "a summary-only unit needs no empty omission record",
    )
    const block = result.read.basis.policyGraph.graph.records.find(
        (r) => r.kind === "exact-compress",
    )!
    assert.equal(
        block.anchorMessageId,
        mid("checkpoint"),
        "readback restores the logical As start, not physical R",
    )
    const cold = createFake([], { sessionID: SESSION, snapshot: h.core.drive.snapshot() })
    const restarted = await h.observe(cold, SESSION, stateSlot())
    assert.deepEqual(restarted.tokens, result.tokens)
    assert.deepEqual(restarted.v1, result.v1)
    t.diagnostic(
        JSON.stringify({
            v1: result.v1,
            core: result.tokens,
            physical: carrier.anchor,
            logical: block.anchorMessageId,
        }),
    )
})

test("R68 S7 preserved As and next-row start keep the summary with real-v1 order", { skip: m1fV1Skip() }, async () => {
    for (const action of ["S7", "B"] as const) {
        const h = await harness([[action]])
        const result = await h.batch(0)
        assert.deepEqual(
            result.tokens,
            action === "S7" ? ["A", "wrapper", "summary"] : ["wrapper", "summary", "B"],
        )
        assert.deepEqual(result.tokens, result.v1)
        assert.equal(
            h.writes[0].records.some((r) => r.kind === "replace" && r.field === "text"),
            false,
        )
    }
})

test("R74 direct anchor admissibility: own author and unsettled following rows stay on C before a Core write", { skip: m1fV1Skip() }, async () => {
    for (const placement of ["same-row", "unsettled", "separate-stage"] as const) {
        const h = await harness([["A"]], true, placement)
        const before = await h.observe()
        const finished = await h.projectWithoutCoreWrite(0)
        const packet = compileRecordChange(before.read.basis, finished, {
            kind: "tool-call",
            messageID: mid(h.batches[0].name),
            callID: h.batches[0].call,
        })
        assert.equal(
            packet.records.find((r) => r.kind === "carrier")!.anchor,
            placement === "separate-stage" ? mid(h.batches[0].stages[0].name) : mid("checkpoint"),
            placement,
        )
        assert.equal(h.writes.length, 0)
    }
})

test("R74 real stage/execute accepts same-row and unsettled fallback; separate stage is exact", { skip: m1fV1Skip() }, async () => {
    for (const placement of ["same-row", "unsettled", "separate-stage"] as const) {
        const h = await harness([["A"]], true, placement)
        const result = await h.batch(0)
        assert.equal(h.writes.length, 1, "no attempt-then-fallback commit")
        assert.deepEqual(result.v1, ["wrapper", "A"])
        assert.deepEqual(
            result.tokens,
            placement === "separate-stage" ? result.v1 : ["A", "wrapper"],
        )
        assert.equal(
            h.writes[0].records.find((r) => r.kind === "carrier")!.anchor,
            placement === "separate-stage" ? mid(h.batches[0].stages[0].name) : mid("checkpoint"),
        )
    }
})

test("R74 source settlement facts match every C0 anchor-class branch, including unmapped running rows", () => {
    const baseTool = tool("anchor_tool", "read", {})
    const cases = [
        row(2, "no_completed", "assistant", { time: { created: 2 }, content: [] }),
        row(2, "completed", "assistant", { content: [] }),
        row(2, "running_tool", "assistant", {
            content: [{ ...baseTool, state: { status: "running", input: {}, metadata: {} } }],
        }),
        row(2, "completed_tool", "assistant", { content: [baseTool] }),
        row(2, "errored_tool", "assistant", {
            content: [
                {
                    ...baseTool,
                    state: {
                        status: "error",
                        input: {},
                        error: { type: "tool.execution", message: "fixture" },
                    },
                },
            ],
        }),
        ...["running", "exited"].map((status) =>
            row(2, `shell_${status}`, "shell", {
                shellID: "sh_anchor",
                command: "echo anchor",
                status,
                metadata: { background: true },
                output: { output: "", cursor: 0, size: 0, truncated: false },
            }),
        ),
        ...["running", "completed", "failed"].map((status) =>
            row(2, `compaction_${status}`, "compaction", {
                status,
                reason: "manual",
                ...(status === "failed"
                    ? { error: { type: "fixture", message: "fixture" } }
                    : { summary: "summary" }),
            }),
        ),
        row(2, "ordinary_user", "user", { text: "anchor" }),
    ]
    for (const source of cases) {
        const mapped = mapRows(SESSION, [source.message] as any, [
            {
                id: source.message.id,
                seq: source.seq,
                type: source.message.type,
                keepOnly: false,
                ordinal: 0,
            },
        ])
        assert.equal(
            mapped.unsettled.has(source.message.id),
            !settled(source.message),
            source.message.id,
        )
    }
})

test("real v1 prune bN hides As's product but keeps its sources omitted, including later raw owner retire", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["A"], ["hide"]])
    await h.batch(0)
    const pruned = await h.batch(1)
    assert.deepEqual(pruned.tokens, ["wrapper"])
    assert.deepEqual(pruned.tokens, pruned.v1)
    assert.equal(h.writes[1].records[0].kind, "hideCarrier")
    const before = await h.core.domain.view(SESSION, { presented: false })
    const carrier = h.writes[0].records.find((r) => r.kind === "carrier")!
    const retired = await h.core.domain.commit(SESSION, {
        base: before.revision,
        author: { kind: "preparation" },
        records: [],
        retire: [carrier.id],
    })
    assert.equal(retired.ok, true)
    let orphan!: Awaited<ReturnType<typeof h.observe>>
    await assert.doesNotReject(async () => {
        orphan = await h.observe()
    }, "live orphan effects and a now-no-op hide must remain a readable policy graph")
    assert.deepEqual(
        orphan.tokens,
        ["wrapper"],
        "the raw retire is floor-equivalent, not source restoration",
    )
    assert.deepEqual(
        orphan.tokens,
        orphan.v1,
        "same rendered content as the actual prior prune, not a v1 retire operation",
    )
    assert.ok(
        orphan.read.basis.policyGraph.graph.legacyCompressedMessageIds.includes(mid("checkpoint")),
    )
})

test("R73 B then A: preserve content chronology; only the host wrapper moves", { skip: m1fV1Skip() }, async (t) => {
    const h = await harness([["B"], ["A"]])
    await h.batch(0)
    const result = await h.batch(1)
    assert.deepEqual(result.v1, ["wrapper", "A", "B"])
    assert.deepEqual(result.tokens, ["A", "wrapper", "B"])
    assert.deepEqual(
        result.tokens.filter((s) => s !== "wrapper"),
        result.v1.filter((s) => s !== "wrapper"),
    )
    assert.equal(h.writes[1].records.find((r) => r.kind === "carrier")!.anchor, mid("checkpoint"))
    t.diagnostic(
        JSON.stringify({
            v1: result.v1,
            core: result.tokens,
            difference: "host-wrapper position only",
        }),
    )
})

test("real v1 prune bN mixed multi-hide retirement groups only the surviving target", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["A"], ["B"], ["hide-both"]])
    await h.batch(0)
    await h.batch(1)
    const pruned = await h.batch(2)
    assert.deepEqual(pruned.tokens, ["wrapper"])
    assert.deepEqual(pruned.tokens, pruned.v1)
    assert.equal(h.writes[2].records.filter((record) => record.kind === "hideCarrier").length, 2)
    const before = await h.core.domain.view(SESSION, { presented: false })
    const retired = await h.core.domain.commit(SESSION, {
        base: before.revision,
        author: { kind: "preparation" },
        records: [],
        retire: [h.writes[0].records.find((record) => record.kind === "carrier")!.id],
    })
    assert.equal(retired.ok, true)
    let seen!: Awaited<ReturnType<typeof h.observe>>
    await assert.doesNotReject(async () => {
        seen = await h.observe()
    }, "a grouped hide must not try to consume an already retired target")
    assert.deepEqual(seen.tokens, ["wrapper"])
    assert.deepEqual(seen.tokens, seen.v1)
    assert.deepEqual(seen.read.basis.policyGraph.graph.legacyCompressedMessageIds, [
        mid("checkpoint"),
    ])
    assert.deepEqual(
        seen.read.basis.policyGraph.graph.records.map((outer) => {
            const record = outer.kind === "recorded-v6-exact-compress" ? outer.record : outer
            return [
                record.kind,
                record.createdBlockId,
                (record.consumedBlocks ?? []).map((edge) => edge.blockId),
            ]
        }),
        [
            ["exact-compress", 2, []],
            ["block-removal", 3, [2]],
        ],
    )
})

test("R73 hidden or consumed B: exact next-row placement, including same-batch hide", { skip: m1fV1Skip() }, async (t) => {
    for (const plan of [
        [["B"], ["hide"], ["A"]],
        [["B"], ["hide", "A"]],
        [["B"], ["consume"]],
    ] as Plan[]) {
        const h = await harness(plan)
        let result!: Awaited<ReturnType<typeof h.observe>>
        for (let index = 0; index < plan.length; index++) result = await h.batch(index)
        assert.deepEqual(result.tokens, ["wrapper", "A"])
        assert.deepEqual(result.tokens, result.v1)
        const last = h.writes.at(-1)!.records.find((r) => r.kind === "carrier")!
        assert.equal(last.anchor, mid("r"), "an ended B must not trigger the fallback")
        t.diagnostic(JSON.stringify({ plan, v1: result.v1, core: result.tokens }))
    }
})

test("R73 A first then B: exact order across commits and same-commit decimal ID boundaries", { skip: m1fV1Skip() }, async (t) => {
    for (const plan of [
        [["A"], ["B"]],
        [["A", "B"]],
        [["P0", "P1", "P2", "P3", "A", "B"]],
    ] as Plan[]) {
        const h = await harness(plan)
        let result!: Awaited<ReturnType<typeof h.observe>>
        for (let index = 0; index < plan.length; index++) result = await h.batch(index)
        assert.deepEqual(result.tokens, ["wrapper", "A", "B"])
        assert.deepEqual(result.tokens, result.v1)
        const relevant = h.writes
            .flatMap((w) => w.records)
            .filter(
                (r): r is Extract<CoreRecord, { kind: "carrier" }> =>
                    r.kind === "carrier" && /MARK_[AB]:/.test(r.text),
            )
        assert.deepEqual(
            relevant.map((r) => r.anchor),
            [mid("r"), mid("r")],
        )
        if (plan[0].length > 4) {
            assert.match(relevant[0].id, /_0000000000000009$/)
            assert.match(relevant[1].id, /_0000000000000011$/)
        }
        t.diagnostic(JSON.stringify({ plan, v1: result.v1, core: result.tokens }))
    }
})

test("R73 same-batch B then A is live in G-prime, not merely the pre-batch Core view", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["B", "A"]])
    const result = await h.batch(0)
    assert.deepEqual(result.v1, ["wrapper", "A", "B"])
    assert.deepEqual(result.tokens, ["A", "wrapper", "B"])
    const carriers = h.writes[0].records.filter((r) => r.kind === "carrier")
    assert.deepEqual(
        carriers.map((r) => r.anchor),
        [mid("r"), mid("checkpoint")],
    )
})

test("R73 restart and fork freeze the physical choice and rebuild the logical As start", { skip: m1fV1Skip() }, async () => {
    for (const plan of [[["A"]], [["B"], ["A"]]] as Plan[]) {
        const h = await harness(plan)
        let expected!: Awaited<ReturnType<typeof h.observe>>
        for (let index = 0; index < plan.length; index++) expected = await h.batch(index)
        const snapshot = h.core.drive.snapshot()
        const restarted = createFake([], { sessionID: SESSION, snapshot })
        const cold = await h.observe(restarted, SESSION, stateSlot())
        assert.deepEqual(cold.tokens, expected.tokens)
        assert.deepEqual(cold.v1, expected.v1)
        const CHILD = "ses_m1f_summary_fork" as typeof SESSION
        const fork = restarted.drive.fork({
            sessionID: CHILD,
            eventID: "evt_m1f_summary_fork",
            through: snapshot.rows.at(-1)!.seq,
        })
        const child = createFake([], { sessionID: CHILD, snapshot: fork.snapshot })
        const rebuilt = await h.observe(child, CHILD, stateSlot(CHILD))
        assert.deepEqual(rebuilt.tokens, expected.tokens)
        assert.deepEqual(rebuilt.v1, expected.v1)
        const remap = new Map(fork.event.rows)
        const childC = remap.get(mid("checkpoint"))!,
            childR = remap.get(mid("r"))!
        const record = rebuilt.read.basis.view.records.find(
            (r) => r.record?.kind === "carrier" && r.record.text.includes("MARK_A"),
        )!
        assert.equal((record.record as any).anchor, plan.length === 1 ? childR : childC)
        const logical = rebuilt.read.basis.policyGraph.graph.records.find((r: any) =>
            r.storedSummary?.includes("MARK_A"),
        )!
        assert.equal((logical as any).anchorMessageId, childC)
        assert.equal(
            rebuilt.read.rawMessages
                .find((m) => m.info.id === childC)!
                .parts.find((p) => p.type === "text")!.text,
            SUMMARY,
        )
    }
})

test("R73 remaking As after B consumes the old As unit and retains content chronology", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["A"], ["B"], ["remake"]])
    await h.batch(0)
    await h.batch(1)
    // ICM 3.0.1 receipt counts: the remake's range is b1 alone. The checkpoint's empty frame stays presented under
    // its own ID while its summary is omitted, so the receipt counts the block, not a message.
    h.cfg.manageNotification = "detailed"
    const notes: Array<{ title: string; body: string }> = []
    ;(h.client.session as any).note = async (input: { title: string; body: string }) => { notes.push(input); return { id: "msg_note" } }
    const result = await h.batch(2)
    const receipt = notes.find((note) => /Queued compress/.test(note.title))
    assert.match(receipt?.title ?? "", /^ICM · Queued compress \(1 block, ~\S+ tokens planned\)$/, JSON.stringify(notes))
    assert.ok(receipt!.body.split("\n").includes("→ Items: 1 earlier block consolidated"), receipt!.body)
    assert.deepEqual(result.v1, ["wrapper", "A", "B"])
    assert.deepEqual(result.tokens, ["A", "wrapper", "B"])
    assert.equal(h.writes[2].records.find((r) => r.kind === "carrier")!.anchor, mid("checkpoint"))
    assert.deepEqual([...result.read.snapshot.view.activeBlocks.keys()], [2, 3])
})

test("R68 Uc-start has no second v2 input: same released content, accepted wrapper-position difference", { skip: m1fV1Skip() }, async (t) => {
    const h = await harness([["Uc"]])
    const result = await h.batch(0)
    assert.deepEqual(result.v1, ["A", "wrapper"])
    assert.deepEqual(result.tokens, ["wrapper", "A"])
    assert.deepEqual(
        result.tokens.filter((s) => s !== "wrapper"),
        result.v1.filter((s) => s !== "wrapper"),
    )
    t.diagnostic(
        JSON.stringify({
            v1: result.v1,
            core: result.tokens,
            classification: "R68 host-representation difference; not an added v2 address",
        }),
    )
})

test("summary-hide semantic differential restores raw As on revert, masking outside population, and unit retirement", { skip: m1fV1Skip() }, async () => {
    for (const labels of [false, true]) {
        const h = await harness([["A"]], labels)
        const active = await h.batch(0)
        const carrier = h.writes[0].records.find((r) => r.kind === "carrier")!
        const base = (await h.core.domain.view(SESSION, { presented: false })).revision
        const mask = await h.core.domain.commit(SESSION, {
            base,
            author: { kind: "operator" },
            records: [
                {
                    id: "outside",
                    kind: "carrier",
                    anchor: mid("goal"),
                    text: "Outside population",
                    meta: { v: 2, kind: "legacy-compress", blockId: 2 },
                },
            ],
            supersede: [{ by: "outside", ids: [carrier.id] }],
        })
        assert.equal(mask.ok, true, JSON.stringify(mask))
        const masked = await h.observe()
        assert.deepEqual(
            masked.tokens,
            ["wrapper", "summary"],
            "Core lineage makes the linked hide inapplicable",
        )
        assert.equal(masked.read.snapshot.view.omittedMessageIds.has(mid("checkpoint")), false)
        await h.core.drive.retire(["outside"])
        assert.deepEqual(
            (await h.observe()).tokens,
            active.tokens,
            "retiring the masking presenter restores A and its effect",
        )
        await h.core.drive.retire([carrier.id])
        assert.deepEqual(
            (await h.observe()).tokens,
            ["wrapper", "summary"],
            "Core unit retirement restores the raw summary",
        )
        const reverted = await harness([["A"]], labels)
        await reverted.batch(0)
        const source = reverted.core.drive
            .snapshot()
            .rows.find((r) => r.message.id === mid(reverted.batches[0].stages[0].name))!
        await reverted.core.drive.revert(source.seq)
        reverted.native.revertFrom(source.seq)
        const restored = await reverted.observe()
        assert.deepEqual(restored.tokens, ["wrapper", "summary"])
        assert.deepEqual(restored.tokens, restored.v1, "real v1 suppresses the removed author too")
    }
})

test("Q-AF reader refuses malformed logical-summary evidence before installing policy state", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["A"]])
    const active = await h.batch(0)
    const view = active.read.basis.view
    const hide = view.records.find(
        (r) => r.record?.kind === "replace" && r.record.field === "text",
    )!
    for (const mutation of [
        { record: { ...hide.record!, value: "invented pointer" } },
        { unit: undefined },
        { record: { ...hide.record!, target: { messageID: mid("body") } } },
        { record: { ...hide.record!, target: { messageID: mid("checkpoint"), ordinal: 0 } } },
    ]) {
        const invalid = {
            ...view,
            records: view.records.map((r) => (r.id === hide.id ? { ...r, ...mutation } : r)),
        } as CoreView
        assert.throws(
            () => readRecordGraph(invalid, active.read.basis.mapped),
            (error: unknown) =>
                error instanceof CoreRecordReadRefusal &&
                error.detail.includes("requires a linked text replacement"),
        )
    }
})

test("Q-AF compiler summary targets keep the ordinary before-author and newest-row fences", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["A"]])
    const initial = await h.observe()
    const active = await h.batch(0)
    const finished = {
        graph: active.read.basis.policyGraph.graph,
        regions: {},
        state: h.slot.ownerState,
    }
    assert.throws(
        () =>
            compileRecordChange(initial.read.basis, finished, {
                kind: "tool-call",
                messageID: mid("checkpoint"),
                callID: "not-a-real-author",
            }),
        /summary hide reaches its author or newest row/,
    )
    const truncated = {
        ...initial.read.basis,
        view: {
            ...initial.read.basis.view,
            rows: initial.read.basis.view.rows.filter((r) => r.seq <= 1),
        },
    }
    assert.throws(
        () =>
            compileRecordChange(truncated, finished, {
                kind: "operator",
            }),
        /summary hide reaches its author or newest row/,
    )
})

test("Q-AF direct compiler packet binds the summary effect to its carrier before any Core write", { skip: m1fV1Skip() }, async () => {
    const h = await harness([["A"]])
    const before = await h.observe()
    const finished = await h.projectWithoutCoreWrite(0)
    const compiled = compileRecordChange(before.read.basis, finished, {
        kind: "tool-call",
        messageID: mid("execute0"),
        callID: "call_exec0",
    })
    const carrier = compiled.records.find((r) => r.kind === "carrier")!
    const hide = compiled.records.find((r) => r.kind === "replace" && r.field === "text")!
    assert.equal(hide.unit, carrier.id)
    assert.equal(hide.value, "")
    assert.deepEqual(hide.target, { messageID: mid("checkpoint") })
    assert.deepEqual(compiled.units, [{ carrier: carrier.id, records: [carrier.id, hide.id] }])
})

test("Q-AF earlier-start lowering retains its original anchor; pure full-population Core matches real v1", { skip: m1fV1Skip() }, async () => {
    // A completed summary is itself the public main boundary. This directly exercises the
    // compiler/pure-present contract, not a claim that a pre-boundary ref is live in that view.
    const h = await harness([["A"]])
    const initial = await h.observe(),
        snapshot = h.core.drive.snapshot()
    const active = await h.batch(0)
    const exact = active.read.basis.policyGraph.graph.records.find(
        (r) => r.kind === "exact-compress",
    )!
    const earlier = {
        ...exact,
        anchorMessageId: mid("goal"),
        selectedSourceMessageIds: [mid("goal"), mid("checkpoint")],
        retainedMessageIds: [mid("goal")],
        recordIntegrityFingerprint: "",
    }
    earlier.originProof = {
        kind: "bound-candidate",
        originBoundFingerprint: computeCandidateRecordIntegrity(earlier),
    }
    earlier.recordIntegrityFingerprint = computeCandidateRecordIntegrity(earlier)
    const packet = compileRecordChange(
        initial.read.basis,
        {
            graph: { ...active.read.basis.policyGraph.graph, records: [earlier] },
            regions: {},
            state: h.slot.ownerState,
        },
        { kind: "tool-call", messageID: mid("execute0"), callID: "call_exec0" },
    )
    assert.equal(packet.records.find((r) => r.kind === "carrier")!.anchor, mid("goal"))
    const core = createFake([], { sessionID: SESSION, snapshot })
    const committed = await core.domain.commit(SESSION, {
        base: initial.read.basis.revision,
        author: { kind: "tool-call", messageID: mid("execute0"), callID: "call_exec0" },
        records: packet.records,
        supersede: packet.supersede,
    })
    assert.equal(committed.ok, true, JSON.stringify(committed))
    const whole = core.drive.present({ population: { lo: 0, hi: Number.MAX_SAFE_INTEGER } })
    const nativeSource = sourceRows([["earlier"]])
    const native = await nativeHarness(nativeSource.rows, nativeSource.batches)
    await native.batch(0)
    assert.deepEqual(coreTokens(whole.rows.map((r) => r.message)), nativeTokens(native.render()))
    assert.deepEqual(coreTokens(whole.rows.map((r) => r.message)), ["A", "wrapper"])
    const named = await h.observe(core, SESSION, stateSlot())
    assert.deepEqual(
        named.tokens,
        ["wrapper", "summary"],
        "the out-of-population carrier does not leak its summary effect",
    )
})
