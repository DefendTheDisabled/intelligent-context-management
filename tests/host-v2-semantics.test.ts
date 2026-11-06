// Owner: Partner-GPT ses_e6e34f7a8ffeOEXm47JkuIUb3u; purpose: M1b compiler QA.
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import {
    observePreparedPopulation,
    readPolicyView,
    type RecordsSession,
} from "../lib/host/v2/policy-view"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import type { CoreCommit, RecordCore } from "../lib/host/v2/records/types"
import { createSessionState } from "../lib/state/state"
import { getSessionFilePath } from "../lib/state/persistence"
import { stepChronology } from "../lib/state/utils"
import { defaultConfig } from "../lib/config"
import {
    setHostToolBinding,
    V1_HOST_BINDING,
    V2_HOST_BINDING,
    type HostToolBinding,
} from "../lib/host/tool-binding"
import { deriveAsyncRegionListEntries } from "../lib/messages/inject"
import { bodyProtectedUnits, type AdmissionInputs } from "../lib/messages/body-protected"
import { buildAsyncRegionContext, materializeRegionAt } from "../lib/messages/target-classification"
import { regionGrantKey } from "../lib/messages/utils"
import type { Unit } from "../lib/messages/context-observation"
import { getFilePathsFromParameters } from "../lib/protected-file-patterns"
import { mintCallIdFragment } from "../lib/ref-grammar"
import { createPruneTool } from "../lib/tools/prune"
import { createDistillTool } from "../lib/tools/distill"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import {
    establishExactOwningCurrency,
    establishExactAcceptedReading,
} from "./ordinary-epoch-fixture"

// Core fake + real retained consumers, not host/provider or M2-hook acceptance. No test entry imports.
type Read = Awaited<ReturnType<typeof readPolicyView>>
type BodyOperation = "prune" | "extract-distill"
const mid = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const CID = "call_BODY123"
const CHILD = "ses_semantic_child"
const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
const logger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession: () => logger }
const nope = async (): Promise<never> => {
    throw new Error("unexpected SDK, provider, notification or normalization call")
}

// Source regressions in a positive path must report ERR_ASSERTION, not an uncaught operational error.
async function ok<T>(work: () => Promise<T>): Promise<T> {
    let value!: T
    await assert.doesNotReject(async () => {
        value = await work()
    })
    return value
}
function sync<T>(work: () => T): T {
    let value!: T
    assert.doesNotThrow(() => {
        value = work()
    })
    return value
}
async function bound(binding: HostToolBinding, work: () => Promise<void>) {
    const restore = setHostToolBinding(binding)
    try {
        await work()
    } finally {
        restore()
    }
}
const row = (seq: number, name: string, type: string, extra: object = {}): StoredRow => ({
    seq,
    message: sync(() =>
        decodeRow({
            id: mid(name),
            type,
            time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
            ...(type === "assistant"
                ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
                : {}),
            ...extra,
        }),
    ),
})
const tool = (id: string, name = "read", input: object = {}, output = "body ".repeat(400)) => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: output }] },
    time: { created: 2, completed: 3 },
})
const envelope = (body: string) =>
    `<subagent sessionID="${CHILD}" state="completed" description="work">\n${body}\n</subagent>`
const callback = () =>
    row(3, "callback", "synthetic", {
        text: envelope("native result ".repeat(200)),
        description: "work",
        metadata: { source: "subagent", childID: CHILD, state: "completed" },
    })
const launch = () => {
    const part = tool(CID, "subagent", { description: "work" })
    return {
        ...part,
        state: {
            ...part.state,
            metadata: { status: "running", sessionID: CHILD, notificationID: mid("callback") },
        },
    }
}
function rows(name = "shell", input: object = {}, withCallback = false): StoredRow[] {
    return [
        row(1, "goal", "user", { text: "Investigate the fixture goal." }),
        row(2, "body", "assistant", {
            content: [
                withCallback ? launch() : tool(CID, name, input),
                tool("call_SIBLING", "read", { path: "unheld.md" }),
            ],
        }),
        withCallback
            ? callback()
            : row(3, "context", "synthetic", { text: "context ".repeat(200) }),
        row(4, "findings", "assistant", {
            content: [{ type: "text", text: "concluded findings ".repeat(200) }],
        }),
        row(5, "instruction", "user", { text: "Now consolidate the earlier work." }),
        row(6, "stage", "assistant", {
            content: [
                tool("call_PRUNE", "prune"),
                tool("call_DISTILL", "extract-distill"),
                tool("call_COMPRESS", "compress"),
            ],
        }),
        row(8, "execute", "assistant", {
            content: [tool("call_EXECUTE", "execute-management")],
            tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
}
function at(messageID = mid("stage"), callID = "call_PRUNE"): any {
    return {
        sessionID: SESSION,
        messageID,
        callID,
        agent: "build",
        directory: "",
        worktree: "",
        abort: new AbortController().signal,
        metadata() {},
        ask: nope,
    }
}
async function fixture(source = rows()) {
    const core = sync(() => createFake(source, { sessionID: SESSION }))
    await ok(async () => {
        await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
        assert.equal(await core.drive.enroll(facts()), true)
    })
    const slot = createIcmV2SessionState() as RecordsSession
    const state = (slot.policy = createSessionState())
    state.sessionId = SESSION
    state.agentName = "build"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 10000
    state.contextAwareness.usableCapacity = 20000
    state.modelContextLimit = state.modelInputLimit = 20000
    const config = structuredClone(defaultConfig)
    config.manageNotification = "off"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.compactionAuto = false
    await ok(() => establishExactOwningCurrency(state, [mid("stage"), mid("execute")], identity))
    const commits: CoreCommit[] = []
    const domain: RecordCore = {
        ...core.domain,
        async commit(session, input) {
            commits.push(input)
            return core.domain.commit(session, input)
        },
    }
    const reads: Read[] = []
    const bridge = recordsToolBridge(domain, () => slot, config, logger, {
        ...recordTestPolicy,
        revalue: nope,
    })
    const ctx: ManageToolContext = {
        client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } },
        getState: () => state,
        logger,
        config,
        workingDirectory: "",
        ...bridge,
        async readPolicyView(session) {
            const view = await bridge.readPolicyView(session)
            // Bridge spreads the full read result; its public interface deliberately narrows it.
            reads.push(view as unknown as Read)
            return view
        },
    }
    async function read() {
        const result = await ok(() => readPolicyView(domain, SESSION, slot, config, logger))
        reads.push(result)
        return result
    }
    const first = await read()
    sync(() =>
        establishExactAcceptedReading(
            state,
            first.rawMessages.find((message) => message.info.id === mid("execute"))!,
            identity,
        ),
    )
    return {
        core,
        domain,
        state,
        slot,
        config,
        commits,
        reads,
        ctx,
        read,
        get latest() {
            return reads.at(-1)!
        },
    }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
test("I8 compress keeps Core ordinals when a numbered background shell has no mapped message", async () => {
    await bound(V2_HOST_BINDING, async () => {
        const shellID = "sh_numbering_guard"
        const output = "Finished user shell result. ".repeat(300)
        const h = await fixture([
            row(1, "goal", "user", { text: "Investigate the fixture goal." }),
            row(2, "background", "shell", {
                shellID,
                command: "pwd",
                status: "exited",
                exit: 0,
                metadata: { background: true },
                output: { output, cursor: output.length, size: output.length, truncated: false },
                time: { created: 2, completed: 3 },
            }),
            row(3, "body", "synthetic", {
                text: `The following shell command was executed by the user:\n<shell id="${shellID}" state="completed" command="pwd">\n${output}\n</shell>`,
                metadata: { source: "shell", shellID, state: "completed", exit: 0 },
            }),
            row(4, "findings", "assistant", {
                content: [{ type: "text", text: "Concluded findings. ".repeat(200) }],
            }),
            row(5, "instruction", "user", { text: "Consolidate the earlier work." }),
            row(6, "stage", "assistant", { content: [tool("call_COMPRESS", "compress")] }),
            row(8, "execute", "assistant", {
                content: [tool("call_EXECUTE", "execute-management")],
                tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
        ])
        assert.equal(h.state.messageRefs.byRawId.get(mid("background")), "msg0001")
        assert.equal(
            h.latest.rawMessages.some((message) => message.info.id === mid("background")),
            false,
        )
        assert.equal(messageRef(h, mid("body")), "msg0002")
        const operation = await compress(h, mid("body"))
        assert.equal(
            messageRef(h, mid("body")),
            "msg0002",
            "a missing mapped shell is not a deletion",
        )
        assert.deepEqual(operation.manageableMessageIds, [mid("body"), mid("findings")])
        assert.equal(h.commits.length, 0)
    })
})

test("extra-witness I7 compress: prepared chronology releases an aged target that the raw clock would hold", async () => {
    await bound(V2_HOST_BINDING, async () => {
        const h = await fixture([
            row(1, "goal", "user", { text: "Investigate the fixture goal." }),
            row(2, "older", "assistant", { content: [tool("call_OLDER", "read")] }),
            row(4, "body", "assistant", { content: [tool(CID, "read", { path: "target.md" })] }),
            row(5, "findings", "assistant", {
                content: [{ type: "text", text: "concluded findings ".repeat(200) }],
            }),
            row(6, "aging", "assistant", {
                content: [{ type: "text", text: "later investigation ".repeat(100) }],
            }),
            row(7, "instruction", "user", { text: "Consolidate the earlier finished work." }),
            row(8, "stage", "assistant", { content: [tool("call_COMPRESS", "compress")] }),
            row(10, "execute", "assistant", {
                content: [tool("call_EXECUTE", "execute-management")],
                tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
        ])
        h.config.contextAwareness.stepProtection = 2
        h.state.manageableIdMap.clear()
        // Observed prepared fact, not a substitute Core selector or an M2-hook claim.
        sync(() =>
            observePreparedPopulation(h.slot, {
                assistantMessageID: mid("stage"),
                boundary: "latest",
                population: { boundary: 4, skipped: [] },
                intervals: [{ lo: 4, hi: 10 }],
            }),
        )
        await h.read()
        assert.equal(h.slot.population?.boundary, 0)
        assert.equal(h.slot.preparedPopulation?.population.boundary, 4)
        assert.equal(h.state.currentStep, 3)
        const preparedDelivery = h.latest.chronology.toolOccurrences.find(
            ({ part }) => part.callID === CID,
        )?.step
        const rawClock = sync(() =>
            stepChronology(h.state, h.latest.rawMessages, new Set(), { includeToolParts: true }),
        )
        assert.equal(preparedDelivery, 1)
        assert.equal(rawClock.toolOccurrences.find(({ part }) => part.callID === CID)?.step, 2)
        assert.equal(h.state.toolParameters.get(CID)?.step, 1)
        assert.equal(h.state.manageableIdMap.get(bodyRef(h)), CID)
        const reads = h.reads.length
        const operation = await compress(h, mid("body"))
        assert.equal(h.reads.length, reads + 1)
        assert.equal(h.state.currentStep, 3)
        assert.equal(operation.manageableMessageIds.includes(mid("body")), true)
        assert.equal(operation.manageableToolIds.includes(CID), true)
        const bases =
            operation.outputAuthorityEvidence?.externalBases.find(
                (entry) => entry.parentMessageId === mid("body"),
            )?.parentBases ?? []
        assert.equal(bases.includes("step-hold"), false)
        assert.equal(h.commits.length, 0)
    })
})

for (const operation of ["prune", "extract-distill"] as const)
    test(`extra-witness I5 ${operation}: journal-refinement compress advice binds legacy bash and native shell`, async () => {
        await bound(V2_HOST_BINDING, async () => {
            const h = await fixture(rows("shell"))
            const ref = bodyRef(h)
            await managed(h, [ref])
            assert.equal(h.latest.active.get(CID)?.kind, "journal-body")
            assert.equal(bodyPart(h).tool, "shell")
            h.config.protectedDistilledOutputs = true
            h.config.tools.settings.protectedTools = []
            h.config.contextAwareness.promotion.enabled = false
            assert.equal(h.state.allPromoted, false)
            assert.equal(h.state.promotedCallIds.has(CID), false)
            const commits = h.commits.length
            for (const spelling of ["bash", "shell"]) {
                h.config.tools.compress.protectedTools = [spelling]
                await refused(h, operation, ref, (message) => {
                    assert.match(message, /protected — promotion is disabled/)
                    assert.doesNotMatch(message, /does not anchor/)
                })
                assert.equal(h.latest.active.get(CID)?.kind, "journal-body")
                assert.deepEqual(h.config.tools.settings.protectedTools, [])
            }
            h.config.tools.compress.protectedTools = []
            await refused(
                h,
                operation,
                ref,
                /this output does not anchor its containing message against compress/,
            )
            assert.equal(h.state.manageableIdMap.get(ref), CID)
            assert.equal(h.state.stagedOps.length, 0)
            assert.equal(h.commits.length, commits)
        })
    })

function messageRef(h: Fixture, id: string) {
    const ref = h.state.messageRefs.byRawId.get(id)
    assert.ok(ref, `no message ref for ${id}`)
    return ref
}
function bodyRef(h: Fixture, callID = CID) {
    const entry = [...h.state.manageableIdMap].find(([, id]) => id === callID)
    assert.ok(entry, `no body ref for ${callID}`)
    return entry[0]
}
function bodyPart(h: Fixture, callID = CID) {
    const part = h.latest.rawMessages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.callID === callID)
    assert.ok(part?.type === "tool", `no raw tool ${callID}`)
    return part
}
function stage(h: Fixture, operation: BodyOperation, ref: string) {
    return operation === "prune"
        ? createPruneTool(h.ctx).execute({ ids: [ref] }, at())
        : createDistillTool(h.ctx).execute(
              { targets: [{ id: ref, distillation: "kept semantic result" }] },
              at(mid("stage"), "call_DISTILL"),
          )
}
async function staged(h: Fixture, operation: BodyOperation, ref: string) {
    const result = await ok(() => stage(h, operation, ref))
    assert.match(result, /^Queued /)
    assert.equal(h.state.lastManagementSucceeded, true)
    assert.ok(h.state.stagedOps.length > 0)
    assert.equal(
        existsSync(getSessionFilePath(SESSION)),
        false,
        "v2 staging must not write a v1 sidecar",
    )
    return result
}
async function refused(
    h: Fixture,
    operation: BodyOperation,
    ref: string,
    expected: RegExp | ((message: string) => void),
) {
    const before = structuredClone(h.state.stagedOps)
    const check = (message: string) => {
        if (expected instanceof RegExp) assert.match(message, expected)
        else expected(message)
    }
    if (operation === "prune") {
        await assert.rejects(
            () => stage(h, operation, ref),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                check(error.message)
                return true
            },
        )
    } else {
        // The retained distill handler returns per-target refusals; prune throws an all-failed call.
        const result = await ok(() => stage(h, operation, ref))
        assert.match(result, /^Extract-distill failed for all targets:/)
        check(result)
    }
    assert.equal(h.state.lastManagementSucceeded, false)
    assert.deepEqual(h.state.stagedOps, before)
}
function region(h: Fixture) {
    const context = sync(() => buildAsyncRegionContext(h.state, h.latest.rawMessages))
    const message = messageRef(h, mid("callback"))
    const ref = `${message}-task_result`
    const materialized = sync(() =>
        materializeRegionAt(context, mid("callback"), "task_result", ref),
    )
    assert.equal(materialized.resolution.kind, "present")
    assert.ok(materialized.resolution.kind === "present")
    const target = materialized.resolution.target
    return {
        ...materialized,
        key: materialized.resolution.key,
        grant: regionGrantKey(target.parentMessageId, target.partId, target.region),
        ref,
        message,
        context,
    }
}
async function managed(h: Fixture, refs: string[]) {
    const result = await ok(() =>
        createDistillTool(h.ctx).execute(
            { targets: refs.map((id) => ({ id, distillation: "accepted managed result" })) },
            at(mid("stage"), "call_DISTILL"),
        ),
    )
    assert.match(result, /^Queued extract-distill/)
    assert.equal(
        existsSync(getSessionFilePath(SESSION)),
        false,
        "managed staging stays out of the v1 sidecar store",
    )
    await ok(() => createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE")))
    assert.equal(
        existsSync(getSessionFilePath(SESSION)),
        false,
        "an accepted Core execute must not fall through to v1 persistence",
    )
    assert.equal(h.state.stagedOps.length, 0)
    assert.ok(h.commits.length > 0)
    h.state.contextAwareness.managementPhaseActive = true
    await h.read()
}
async function compress(h: Fixture, start: string, preserve: string[] = []) {
    const result = await ok(() =>
        createCompressTool(h.ctx).execute(
            {
                topic: "semantic holds",
                content: {
                    startId: messageRef(h, start),
                    endId: messageRef(h, mid("findings")),
                    summary: "Consolidated the finished investigation and its result.",
                },
                preserve,
            },
            at(mid("stage"), "call_COMPRESS"),
        ),
    )
    assert.match(result, /^Queued compress/)
    assert.equal(
        existsSync(getSessionFilePath(SESSION)),
        false,
        "compress staging stays out of the v1 sidecar store",
    )
    const operation = h.state.stagedOps.find((operation) => operation.tool === "compress")
    assert.ok(operation?.tool === "compress")
    return operation
}

for (const operation of ["prune", "extract-distill"] as const)
    test(`I5 ${operation}: stale minted body ref cannot bypass either configured vocabulary`, async () => {
        await bound(V2_HOST_BINDING, async () => {
            for (const [native, legacy] of [
                ["shell", "bash"],
                ["subagent", "task"],
            ])
                for (const spelling of [native, legacy]) {
                    const h = await fixture(rows(native))
                    const ref = bodyRef(h)
                    // A stale append-only address remains knowledge, never protection authority.
                    // This mutates only the fixture's config; it is not a live-reload claim.
                    h.config.tools.settings.protectedTools = [spelling]
                    h.config.contextAwareness.promotion.enabled = false
                    h.config.tools.compress.protectedTools = [spelling]
                    await refused(h, operation, ref, (message) => {
                        assert.match(message, /protected — promotion is disabled/)
                        assert.doesNotMatch(message, /does not anchor/)
                    })
                    assert.equal(h.state.manageableIdMap.get(ref), CID)
                    assert.equal(h.state.stagedOps.length, 0)
                    h.config.tools.compress.protectedTools = []
                    await refused(
                        h,
                        operation,
                        ref,
                        /this output does not anchor its containing message against compress/,
                    )
                    h.state.promotedCallIds.add(CID)
                    await staged(h, operation, ref)
                    assert.equal(h.state.toolParameters.get(CID)?.tool, native)
                    assert.equal(bodyPart(h).tool, native)
                    assert.equal(h.commits.length, 0, "staging is not a Core write")
                }
        })
    })

test("I5 plugin task is ordinary on v2; the retained consumers remain identity-bound on v1", async () => {
    for (const operation of ["prune", "extract-distill"] as const) {
        await bound(V2_HOST_BINDING, async () => {
            for (const spelling of ["task", "subagent"]) {
                const h = await fixture(rows("task"))
                const ref = bodyRef(h)
                h.config.tools.settings.protectedTools = [spelling]
                await staged(h, operation, ref)
                assert.equal(bodyPart(h).tool, "task", "stored plugin name is never v2:task")
                assert.equal(h.state.promotedCallIds.size, 0)
            }
        })
        // Binding/consumer control on the same fake transport, not a v1 host acceptance claim.
        await bound(V1_HOST_BINDING, async () => {
            const h = await fixture(rows("task"))
            const ref = bodyRef(h)
            h.config.tools.settings.protectedTools = ["task"]
            await refused(h, operation, ref, /protected — run/)
            h.config.tools.settings.protectedTools = ["subagent"]
            await staged(h, operation, ref)
        })
    }
})

test("I5 inject512/517: native callback list admission binds both names for raw and managed bodies", async () => {
    await bound(V2_HOST_BINDING, async () => {
        for (const form of ["raw", "journal-body"])
            for (const spelling of ["task", "subagent"]) {
                const h = await fixture(rows("subagent", {}, true))
                let r = region(h)
                if (form === "journal-body") {
                    await managed(h, [r.ref])
                    r = region(h)
                }
                assert.equal(r.active.kind, form)
                assert.equal(h.state.manageableIdMap.has(r.ref), false)
                h.config.tools.settings.protectedTools = [spelling]
                const derive = () =>
                    sync(() =>
                        deriveAsyncRegionListEntries(
                            h.state,
                            h.config,
                            {
                                context: r.context,
                                deliverySteps: h.latest.chronology.stepAtMessage,
                            },
                            () => 1,
                        ),
                    )
                derive()
                assert.equal(h.state.asyncRegionListMap.has(r.ref), false, `${form}/${spelling}`)
                h.config.tools.settings.protectedTools = []
                derive()
                assert.equal(h.state.asyncRegionListMap.has(r.ref), true)
                h.state.asyncRegionListMap.clear()
                if (form === "journal-body") {
                    h.config.protectedDistilledOutputs = true
                    derive()
                    assert.equal(h.state.asyncRegionListMap.has(r.ref), false)
                }
                h.config.tools.settings.protectedTools = [spelling]
                h.state.promotedCallIds.add(r.grant)
                derive()
                assert.equal(h.state.asyncRegionListMap.has(r.ref), true)
            }
    })
})

for (const operation of ["prune", "extract-distill"] as const)
    test(`I5 ${operation}: native callback protection and compress-advice use independent name relations`, async () => {
        await bound(V2_HOST_BINDING, async () => {
            for (const spelling of ["task", "subagent"]) {
                const h = await fixture(rows("subagent", {}, true))
                const r = region(h)
                assert.equal(h.state.manageableIdMap.has(r.ref), false)
                h.config.contextAwareness.promotion.enabled = false
                h.config.tools.settings.protectedTools = [spelling]
                h.config.tools.compress.protectedTools = [spelling]
                await refused(h, operation, r.ref, (message) => {
                    assert.match(message, /protected — promotion is disabled/)
                    assert.doesNotMatch(message, /does not anchor/)
                })
                h.config.tools.compress.protectedTools = []
                await refused(
                    h,
                    operation,
                    r.ref,
                    /this return does not anchor its message against compress/,
                )
                assert.equal(h.state.stagedOps.length, 0)
                h.state.promotedCallIds.add(r.grant)
                await staged(h, operation, r.ref)
                const intent = h.state.stagedOps[0]
                if (intent.tool === "extract-distill") {
                    assert.ok("region" in intent)
                    assert.equal(intent.region.regionKey, r.key)
                } else {
                    assert.ok("regions" in intent)
                    assert.equal(intent.regions[0].regionKey, r.key)
                }
                assert.equal(h.commits.length, 0)
            }
        })
    })

test("I5 body-protected363/397: native tool/region membership, literal plugin exclusion and refinement grants", async () => {
    await bound(V2_HOST_BINDING, async () => {
        const source = rows("subagent", {}, true)
        source[1] = row(2, "body", "assistant", {
            content: [tool("call_SHELL123", "shell"), launch(), tool("call_PLUGIN123", "task")],
        })
        const h = await fixture(source)
        let r = region(h)
        const unit = (channel: Unit["channel"], owner: Partial<Unit["owner"]>): Unit => ({
            owner: { messageId: mid("body"), ...owner },
            channel,
            text: "counted unit",
            managed: false,
        })
        const shell = unit("tool-result", { callId: "call_SHELL123" })
        const task = unit("tool-result", { callId: CID })
        const plugin = unit("tool-result", { callId: "call_PLUGIN123" })
        const input = unit("tool-input", { callId: CID })
        const interior = unit("callback-region", { messageId: mid("callback"), regionKey: r.key })
        const outside = unit("callback-envelope", { messageId: mid("callback"), regionKey: r.key })
        const units = [shell, task, plugin, input, interior, outside]
        const membership = (over: Partial<AdmissionInputs> = {}) => {
            const inputs: AdmissionInputs = {
                enabled: { prune: true, distill: true },
                active: h.latest.active,
                regionActive: new Map([[r.key, r.active]]),
                protectedTools: [],
                protectedDistilledOutputs: false,
                protectedCompressedBlocks: false,
                allPromoted: false,
                grants: new Set(),
                regionGrants: new Set(),
                toolNameFor: (call) => h.state.toolParameters.get(call)?.tool,
                ...over,
            }
            const result = sync(() => bodyProtectedUnits(units, inputs))
            assert.equal(result.unknown.size, 0)
            return [...result.units]
        }
        for (const names of [
            ["shell", "subagent"],
            ["bash", "task"],
        ]) {
            assert.deepEqual(membership({ protectedTools: names }), [shell, task, interior])
            assert.deepEqual(
                membership({ protectedTools: names, grants: new Set(["call_SHELL123"]) }),
                [task, interior],
            )
            assert.deepEqual(
                membership({ protectedTools: names, regionGrants: new Set([r.key]) }),
                [shell, task],
            )
            assert.deepEqual(membership({ protectedTools: names, allPromoted: true }), [])
        }
        await managed(h, [bodyRef(h, "call_SHELL123"), r.ref])
        r = region(h)
        assert.equal(r.active.kind, "journal-body")
        assert.equal(h.latest.active.get("call_SHELL123")?.kind, "journal-body")
        assert.deepEqual(membership({ protectedDistilledOutputs: true }), [shell, interior])
        assert.deepEqual(
            membership({
                protectedDistilledOutputs: true,
                grants: new Set(["call_SHELL123"]),
                regionGrants: new Set([r.key]),
            }),
            [],
        )
    })
})

test("I5 compress369: native callback whole-row hold, region grant and explicit message preserve", async () => {
    await bound(V2_HOST_BINDING, async () => {
        for (const spelling of ["task", "subagent"])
            for (const mode of ["held", "granted", "preserved"]) {
                const h = await fixture(rows("subagent", {}, true))
                const r = region(h)
                h.config.tools.compress.protectedTools = [spelling]
                h.config.tools.settings.protectedTools = []
                if (mode !== "held") h.state.promotedCallIds.add(r.grant)
                const op = await compress(
                    h,
                    mid("callback"),
                    mode === "preserved" ? [r.message] : [],
                )
                assert.equal(op.manageableMessageIds.includes(mid("callback")), mode === "granted")
                assert.equal(op.manageableMessageIds.includes(mid("findings")), true)
                const evidence = op.outputAuthorityEvidence?.externalBases.find(
                    (entry) => entry.parentMessageId === mid("callback"),
                )
                assert.deepEqual(
                    evidence?.parentBases ?? [],
                    mode === "held" ? ["callback-hold"] : [],
                )
                assert.deepEqual(
                    op.outputAuthorityEvidence?.messagePreserveIds,
                    mode === "preserved" ? [mid("callback")] : [],
                )
            }
    })
})

test("I5 compress429/465: native holds and compound preserve keep the parent, not an unprotected sibling", async () => {
    await bound(V2_HOST_BINDING, async () => {
        for (const [native, legacy] of [
            ["shell", "bash"],
            ["subagent", "task"],
        ])
            for (const spelling of [native, legacy])
                for (const mode of ["configured", "preserved", "granted"]) {
                    const h = await fixture(rows(native))
                    const parentRef = messageRef(h, mid("body"))
                    const preserve = `${parentRef}-${sync(() => mintCallIdFragment(CID, [CID, "call_SIBLING"]))}`
                    h.config.tools.compress.protectedTools = mode === "preserved" ? [] : [spelling]
                    if (mode === "preserved") {
                        h.config.tools.settings.protectedTools = [spelling]
                        h.state.manageableIdMap.clear()
                        await h.read()
                        assert.equal([...h.state.manageableIdMap.values()].includes(CID), false)
                    }
                    if (mode === "granted") h.state.promotedCallIds.add(CID)
                    const op = await compress(
                        h,
                        mid("body"),
                        mode === "preserved" ? [preserve] : [],
                    )
                    assert.equal(op.manageableMessageIds.includes(mid("body")), mode === "granted")
                    assert.equal(op.manageableToolIds.includes(CID), mode === "granted")
                    assert.equal(op.manageableToolIds.includes("call_SIBLING"), true)
                    const evidence = op.outputAuthorityEvidence?.externalBases.find(
                        (entry) => entry.parentMessageId === mid("body"),
                    )
                    assert.deepEqual(
                        evidence?.parentBases ?? [],
                        mode === "configured" ? ["configured-protection"] : [],
                    )
                    assert.deepEqual(op.preserveCallIds, mode === "preserved" ? [CID] : [])
                    if (mode !== "configured") continue
                    await ok(() =>
                        createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE")),
                    )
                    assert.equal(h.commits.length, 1)
                    const presented = sync(() => h.core.drive.present()).rows.find(
                        (entry) => entry.message.id === mid("body"),
                    )?.message
                    assert.ok(presented?.type === "assistant")
                    const kept = presented.content.find(
                        (part) => part.type === "tool" && part.id === CID,
                    )
                    assert.ok(kept?.type === "tool" && kept.state.status === "completed")
                    assert.equal(kept.name, native)
                    assert.deepEqual(kept.state.content, tool(CID, native).state.content)
                    const sibling = presented.content.find(
                        (part) => part.type === "tool" && part.id === "call_SIBLING",
                    )
                    assert.ok(sibling?.type === "tool" && sibling.state.status === "completed")
                    assert.notDeepEqual(sibling.state.content, tool("call_SIBLING").state.content)
                    assert.equal(h.state.stagedOps.length, 0)
                }
        const plugin = await fixture(rows("task"))
        plugin.config.tools.compress.protectedTools = ["subagent", "task"]
        const op = await compress(plugin, mid("body"))
        assert.equal(op.manageableMessageIds.includes(mid("body")), true)
        assert.equal(op.manageableToolIds.includes(CID), true)
        assert.deepEqual(op.outputAuthorityEvidence?.externalBases, [])
    })
})

test("I5 protected-file-patterns71: native path drives actual body and compress file holds without rewriting inputs", async () => {
    await bound(V2_HOST_BINDING, async () => {
        for (const name of ["read", "edit", "write"]) {
            const parameters = { path: "guard/locked.md" }
            assert.deepEqual(
                sync(() => getFilePathsFromParameters(name, parameters)),
                [parameters.path],
            )
            assert.deepEqual(parameters, { path: "guard/locked.md" })
            const h = await fixture(rows(name, parameters))
            const ref = bodyRef(h)
            h.config.protectedFilePatterns = ["guard/**"]
            h.state.allPromoted = true // File holds are not promotion-releasable.
            await refused(h, "prune", ref, /protected file path/)
            if (name === "read") await refused(h, "extract-distill", ref, /protected file path/)
            assert.deepEqual(bodyPart(h).state.input, parameters)
            const op = await compress(h, mid("body"))
            assert.equal(op.manageableMessageIds.includes(mid("body")), false)
            assert.equal(op.manageableToolIds.includes(CID), false)
            assert.deepEqual(
                op.outputAuthorityEvidence?.externalBases.find(
                    (entry) => entry.parentMessageId === mid("body"),
                )?.parentBases,
                ["file-hold"],
            )
            const safe = await fixture(rows(name, { path: "unheld/open.md" }))
            safe.config.protectedFilePatterns = ["guard/**"]
            await staged(safe, "prune", bodyRef(safe))
        }
    })
    await bound(V1_HOST_BINDING, async () => {
        for (const name of ["read", "edit", "write"]) {
            assert.deepEqual(
                sync(() => getFilePathsFromParameters(name, { path: "guard/a" })),
                [],
            )
            assert.deepEqual(
                sync(() => getFilePathsFromParameters(name, { filePath: "guard/a" })),
                ["guard/a"],
            )
        }
    })
})

test("I7 body staging preserves prepared-clock cache steps rather than resyncing from the fresh policy population", async () => {
    await bound(V2_HOST_BINDING, async () => {
        for (const operation of ["prune", "extract-distill"] as const) {
            const source = rows("read")
            source[1] = row(2, "older", "assistant", { content: [tool("call_OLDER", "read")] })
            source[2] = row(4, "body", "assistant", { content: [tool(CID, "read")] })
            source.splice(3, 1) // The target replaces findings at the same stored seq, not an alias.
            const h = await fixture(source)
            assert.equal(
                h.state.toolParameters.get(CID)?.step,
                2,
                "fresh policy population control",
            )
            // Manually seeded prior prepared fact. This is not a native-window selector or M2 hook.
            sync(() =>
                observePreparedPopulation(h.slot, {
                    assistantMessageID: mid("stage"),
                    boundary: "latest",
                    population: { boundary: 4, skipped: [] },
                    intervals: [{ lo: 4, hi: 8 }],
                }),
            )
            await h.read()
            assert.equal(h.slot.population?.boundary, 0)
            assert.equal(h.slot.preparedPopulation?.population.boundary, 4)
            const currentClock = sync(() =>
                stepChronology(h.state, h.latest.rawMessages, new Set(), {
                    includeToolParts: true,
                }),
            )
            assert.equal(
                currentClock.toolOccurrences.find(({ part }) => part.callID === CID)?.step,
                2,
                "the policy-only walk would overwrite the prepared step",
            )
            const step = h.state.toolParameters.get(CID)?.step
            assert.equal(step, 1)
            const readCount = h.reads.length
            await staged(h, operation, bodyRef(h))
            assert.equal(h.reads.length, readCount + 1, "actual handler performed its fresh read")
            assert.equal(h.state.toolParameters.get(CID)?.step, step)
            assert.equal(h.state.currentStep, 1)
            assert.equal(h.commits.length, 0)
        }
    })
})

test("G5 first extract-distill retains its read basis from an empty queue", async () => {
    const h = await fixture()
    assert.equal(h.slot.queueBasis, null)
    await staged(h, "extract-distill", bodyRef(h))
    assert.equal(h.state.stagedOps.length, 1)
    assert.strictEqual(h.slot.queueBasis, h.latest.basis)
    assert.equal(h.commits.length, 0)
})

test("G5 block-prune retains its latest first-stage basis and does not write Core", async () => {
    await bound(V2_HOST_BINDING, async () => {
        const h = await fixture()
        const initial = h.latest.basis.view
        const seeded = await ok(() =>
            h.domain.commit(SESSION, {
                base: initial.revision,
                author: { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" },
                records: [
                    {
                        id: "legacy-carrier",
                        kind: "carrier",
                        anchor: mid("body"),
                        text: "Retained legacy synthesis. ".repeat(100),
                        meta: { v: 2, kind: "legacy-compress", blockId: 1 },
                    },
                ],
            }),
        )
        assert.equal(seeded.ok, true, JSON.stringify(seeded))
        // The seeding commit consumed a revision, so the stage row takes the next durable sequence.
        sync(() =>
            h.core.drive.append(
                row(h.core.drive.snapshot().clock + 1, "block-stage", "assistant", {
                    content: [tool("call_BLOCKPRUNE", "prune")],
                }),
            ),
        )
        await ok(() => establishExactOwningCurrency(h.state, [mid("block-stage")], identity))
        h.config.protectedCompressedBlocks = true
        await h.read()
        assert.equal(h.latest.snapshot.view.activeBlocks.has(1), true)
        assert.equal(h.slot.queueBasis, null)
        const prune = () =>
            createPruneTool(h.ctx).execute(
                { ids: ["b1"] },
                at(mid("block-stage"), "call_BLOCKPRUNE"),
            )
        await assert.rejects(prune, /b1: not eligible for management/)
        h.state.allPromoted = true
        const commits = h.commits.length
        const revision = h.latest.basis.revision
        await ok(prune)
        assert.equal(
            existsSync(getSessionFilePath(SESSION)),
            false,
            "block pruning stays out of the v1 sidecar store",
        )
        assert.equal(h.state.stagedOps.length, 1)
        const intent = h.state.stagedOps[0]
        assert.ok(intent.tool === "prune" && "blocks" in intent)
        assert.equal(intent.blocks[0].blockId, 1)
        assert.equal(h.slot.queueBasis, h.latest.basis)
        assert.equal((h.slot as RecordsSession).queueBasis!.revision, revision)
        assert.equal(h.commits.length, commits)
        assert.equal(h.latest.basis.view.records.length, 1)
    })
})
