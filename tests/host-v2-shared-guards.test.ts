import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import {
    SESSION,
    facts,
    decodeRow,
    fixtureRows,
    template,
} from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { classifyOperation } from "../lib/messages/active-representation"
import { captureScopeIdentity } from "../lib/commands/enumerate"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { createPruneTool } from "../lib/tools/prune"
import { createDistillTool } from "../lib/tools/distill"
import { establishExactOwningCurrency } from "./ordinary-epoch-fixture"
import type { ManageToolContext } from "../lib/tools/types"

const id = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const model = { providerID: "test", id: "model" }
const row = (seq: number, name: string, type: string, extra = {}): StoredRow => ({
    seq,
    message: decodeRow({
        id: id(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model, content: [] } : {}),
        ...extra,
    }),
})
const tool = (
    call: string,
    name = "read",
    input: object = { path: "a" },
    output = "body ".repeat(200),
) => ({
    type: "tool",
    id: call,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: output }] },
    time: { created: 2, completed: 3 },
})
const logger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession: () => logger }
const nope = async (): Promise<never> => {
    throw new Error("unexpected SDK, model or normalization call")
}
function config() {
    const cfg = structuredClone(defaultConfig)
    cfg.contextAwareness.stepProtection = 0
    cfg.manageNotification = "off"
    return cfg
}
function slot(active = true) {
    const value = createIcmV2SessionState() as RecordsSession
    value.policy = createSessionState()
    value.policy.sessionId = SESSION
    value.policy.agentName = "build"
    value.policy.contextAwareness.managementPhaseActive = active
    return value
}
const rows = (name = "read", hosted = false) => [
    row(1, "goal", "user", { text: "Goal\n<icm-id>msg0000</icm-id>" }),
    row(2, "body", "assistant", {
        content: [
            { type: "text", text: "lead\n<icm-id>msg0001</icm-id>" },
            {
                ...tool("call_body123", name, {}, "body\n<icm-id>msg0001</icm-id>"),
                ...(hosted ? { executed: true } : {}),
            },
        ],
    }),
    row(5, "stage", "assistant", {
        content: [
            tool("call_PRUNE", "prune"),
            tool("call_DISTILL", "extract-distill", {
                targets: [{ id: "x", distillation: "full product ".repeat(400) }],
            }),
        ],
    }),
    row(8, "execute", "assistant", { content: [tool("call_EXECUTE", "execute-management")] }),
]
async function setup(source = rows(), labels = false) {
    const core = createFake(source, { sessionID: SESSION })
    await core.domain.register({
        ...FOUNDATION_OWNER,
        owns: async () => true,
        labels: labels ? template : null,
    })
    assert.equal(await core.drive.enroll(facts()), true)
    return core
}
async function read(
    core: Awaited<ReturnType<typeof setup>>,
    state = slot(),
    cfg = config(),
    boundary?: any,
) {
    let result!: Awaited<ReturnType<typeof readPolicyView>>
    await assert.doesNotReject(async () => {
        result = await readPolicyView(core.domain, SESSION, state, cfg, logger, boundary)
    })
    return result
}
const ref = (state: RecordsSession) =>
    [...state.policy!.manageableIdMap].find(([, call]) => call === "call_body123")?.[0]

test("guards H2/H3: explicit population persists and unnumbered rows never acquire ordinal refs", async () => {
    const core = await setup(fixtureRows().filter((entry) => [40, 60, 90].includes(entry.seq)))
    const state = slot()
    const first = await read(core, state, config(), { providerID: "test", id: "b" })
    const next = await read(core, state)
    assert.equal(next.basis.boundary, first.basis.boundary)
    assert.deepEqual(next.basis.view.population, first.basis.view.population)
    const mixed = await setup(sessionRows((entry) => entry.seq <= 11)),
        mixedState = slot()
    const numberedView = await read(mixed, mixedState)
    const numbered = numberedView.basis.view.rows.filter((entry) => entry.ordinal !== undefined)
    assert.equal(mixedState.policy!.messageRefs.byRawId.size, numbered.length)
    for (const entry of numberedView.basis.view.rows)
        assert.equal(
            mixedState.policy!.messageRefs.byRawId.has(entry.id),
            entry.ordinal !== undefined,
            entry.id,
        )
    assert.ok(Number.isFinite(mixedState.policy!.messageRefs.nextRef))
})

test("guards H5/I4: out-of-phase refs stay empty and hosted results stay bodyless", async () => {
    const core = await setup()
    const inactive = slot(false)
    await read(core, inactive)
    assert.equal(inactive.policy!.manageableIdMap.size, 0)
    const active = slot()
    await read(core, active)
    assert.ok(ref(active))
    const hosted = await setup(rows("read", true)),
        state = slot()
    const view = await read(hosted, state)
    assert.equal(ref(state), undefined)
    const body = view.active.get("call_body123")!
    for (const operation of ["prune", "extract-distill"] as const)
        assert.deepEqual(classifyOperation(body, operation), { kind: "reject", reason: "bodyless" })
})

test("guards H6: source-only echo stripping follows template and exempts hosted output", async () => {
    // Runtime assembly keeps model-side echo stripping from disguising this fixture's source.
    const tag = ["<icm", "-id>", "msg0001", "</icm", "-id>"].join("")
    for (const labels of [true, false])
        for (const hosted of [true, false]) {
            const source = rows("read", hosted)
            source[1] = row(2, "body", "assistant", {
                content: [
                    { type: "text", text: `lead\n${tag}` },
                    {
                        ...tool("call_body123", "read", {}, `body\n${tag}`),
                        ...(hosted ? { executed: true } : {}),
                    },
                ],
            })
            const core = await setup(source, labels)
            const view = await read(core)
            const raw = view.rawMessages.find((message) => message.info.id === id("body"))!
            assert.equal(
                (raw.parts.find((part) => part.type === "text") as any).text,
                `lead\n${tag}`,
            )
            const shown = view.messages.find((message) => message.info.id === id("body"))!
            assert.equal(
                (shown.parts.find((part) => part.type === "text") as any).text,
                labels ? "lead\n" : `lead\n${tag}`,
            )
            const output = (shown.parts.find((part) => part.type === "tool") as any).state.output
            assert.equal(output, labels && !hosted ? "body\n" : `body\n${tag}`)
        }
})

test("guards H7/H9: no render-time placeholder and masked withholding never supplies admission", async () => {
    const core = await setup(),
        state = slot(),
        cfg = config()
    const decoded: string[][] = []
    let callSet = state.policy!.overflowWithheldCallIds
    Object.defineProperty(state.policy!, "overflowWithheldCallIds", {
        get: () => callSet,
        set: (next: Set<string>) => {
            decoded.push([...next])
            callSet = next
        },
        configurable: true,
    })
    const before = await core.domain.view(SESSION, { presented: false })
    const product = {
        id: "product",
        kind: "replace" as const,
        field: "tool.output" as const,
        target: { messageID: id("body"), callID: "call_body123" },
        value: "full product ".repeat(400),
        meta: {
            v: 2,
            kind: "tool",
            source: "extract-distill",
            form: "extract-distill",
            authored: { seq: 5, callId: "call_DISTILL" },
            executor: "call_EXECUTE",
        },
    }
    const result = await core.domain.commit(SESSION, {
        base: before.revision,
        author: { kind: "tool-call", messageID: id("execute"), callID: "call_EXECUTE" },
        records: [
            {
                id: "withheld",
                kind: "replace",
                field: "tool.output",
                target: product.target,
                value: "withheld",
                recoverable: true,
                meta: { v: 2, kind: "withholding", tier: "rerun-safe" },
            },
            product,
        ],
        supersede: [{ by: "product", ids: ["withheld"] }],
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    const view = await read(core, state, cfg)
    assert.deepEqual(
        decoded,
        [[]],
        "masked history never enters the decoded admission set, even if a later renderer would clear it",
    )
    assert.equal(state.policy!.overflowWithheldCallIds.size, 0)
    assert.equal(
        view.basis.policyGraph.withholding.find((entry) => entry.id === "withheld")?.masked,
        true,
        "the masked-history negative actually reaches the decoder",
    )
    const call = view.messages
        .find((message) => message.info.id === id("stage"))!
        .parts.find((part) => part.type === "tool" && part.callID === "call_DISTILL") as any
    assert.equal(call.state.input.targets[0].distillation, "full product ".repeat(400))
})

test("guards I10: enumeration continuation observes population instead of unrelated time", () => {
    const state = slot().policy!
    state.lastCompaction = 99
    const old = captureScopeIdentity(state)
    state.icmPopulation = { boundary: 10, skipped: new Set(), seqByMessageId: new Map() }
    assert.equal(captureScopeIdentity(state).lastCompaction, 10)
    state.icmPopulation.boundary = 20
    assert.notDeepEqual(captureScopeIdentity(state), { ...old, lastCompaction: 10 })
    state.icmPopulation = undefined
    assert.equal(captureScopeIdentity(state).lastCompaction, 99)
})

test("guards I5/G5: native/legacy tool holds agree and body staging retains its own basis", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        for (const name of ["shell", "subagent"])
            for (const spelling of [name, name === "shell" ? "bash" : "task"]) {
                const core = await setup(rows(name)),
                    state = slot(),
                    cfg = config()
                cfg.tools.settings.protectedTools = [spelling]
                await read(core, state, cfg)
                assert.equal(
                    ref(state),
                    undefined,
                    `${name}/${spelling} is held at canonical admission`,
                )
                cfg.tools.settings.protectedTools = []
                await read(core, state, cfg)
                const target = ref(state)!
                assert.ok(target)
                await establishExactOwningCurrency(state.policy!, [id("stage")])
                const bridge = recordsToolBridge(core.domain, () => state, cfg, logger, {
                    ...recordTestPolicy,
                    revalue: nope,
                })
                const ctx: ManageToolContext = {
                    client: { session: { messages: nope }, tui: { showToast: nope } } as any,
                    getState: () => state.policy!,
                    logger,
                    config: cfg,
                    workingDirectory: "",
                    ...bridge,
                }
                const at = (callID: string) =>
                    ({
                        sessionID: SESSION,
                        messageID: id("stage"),
                        callID,
                        agent: "build",
                        directory: "",
                        worktree: "",
                        abort: new AbortController().signal,
                        metadata() {},
                        ask: nope,
                    }) as any
                await assert.doesNotReject(() =>
                    createPruneTool(ctx).execute({ ids: [target] }, at("call_PRUNE")),
                )
                assert.ok(state.queueBasis, "prune retains the first staged basis")
                const oldBasis = state.queueBasis
                await assert.doesNotReject(() =>
                    createDistillTool(ctx).execute(
                        { targets: [{ id: target, distillation: "distilled" }] },
                        at("call_DISTILL"),
                    ),
                )
                assert.ok(state.queueBasis)
                assert.notEqual(
                    state.queueBasis,
                    oldBasis,
                    "last successful staging retains its own fresh read",
                )
                assert.equal(state.queueBasis.revision, oldBasis.revision)
            }
    } finally {
        restore()
    }
})
