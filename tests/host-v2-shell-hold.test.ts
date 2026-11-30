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
import {
    shellResultSpan,
    shellCallID,
    spliceShellBody,
    USER_SHELL_PREFIX,
} from "../lib/host/v2/shell-rows"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { createPruneTool } from "../lib/tools/prune"
import { createDistillTool } from "../lib/tools/distill"
import { createExecuteTool } from "../lib/tools/execute"
import { measureMessageTokensFor } from "../lib/tools/compress"
import { extractToolContent, calculateToolTokenReductions } from "../lib/token-utils"
import { countBody, selectedBodyCounter } from "../lib/state/ordinary-accounting"
import {
    isProtectedUserMessage,
    isUserAuthoredMessage,
    messageGrantKey,
} from "../lib/messages/utils"
import { handlePromote } from "../lib/commands/promote"
import {
    setHostToolBinding,
    V1_HOST_BINDING,
    V2_HOST_BINDING,
    configuredTool,
} from "../lib/host/tool-binding"
import {
    establishExactOwningCurrency,
    establishExactAcceptedReading,
} from "./ordinary-epoch-fixture"
import type { ManageToolContext } from "../lib/tools/types"
import type { CoreCommit } from "../lib/host/v2/records/types"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { readAppliedCallEvidence } from "../lib/host/v2/records/read"
import { readRecordGraph } from "./host-v2-record-oracle"
import {
    deriveAppliedCallIndex,
    APPLIED_DISTILLATION_PLACEHOLDER,
} from "../lib/messages/active-representation"
import { projectOverflow } from "../lib/messages/overflow-protection"

import { v1OracleSkip, v1PhaseOracle } from "./v1-phase-oracle"
const mid = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }
const nope = async (): Promise<never> => {
    throw new Error("Unexpected host/provider call")
}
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
const tool = (id: string, name: string, input: object = {}, output = "done") => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: output }] },
    time: { created: 2, completed: 3 },
})
const body = "source facts and their reasoning. ".repeat(400)
const sid = "sh_user_execution"
/** CP-ctx-101 C9: Core since the v2.4.3 merge writes `background-result`; stored rows keep `shell`. */
type Form = "shell" | "background-result"
const FORMS: readonly Form[] = ["shell", "background-result"]
let form: Form = "shell"
const head = (command: string) =>
    form === "shell"
        ? `${USER_SHELL_PREFIX}<shell id="${sid}" state="completed" command="${command}">\n`
        : `${USER_SHELL_PREFIX}<background-result kind="shell" id="${sid}" state="completed" command="${command}">\n`
const tailOf = () => (form === "shell" ? "\n</shell>" : "\n</background-result>")
function shellRows(command = "echo hello") {
    const tail = tailOf()
    return [
        row(2, "shell", "shell", {
            shellID: sid,
            command,
            status: "exited",
            exit: 0,
            metadata: { background: true },
            time: { created: 2, completed: 3 },
            output: { output: body, cursor: body.length, size: body.length, truncated: false },
        }),
        row(3, "result", "synthetic", {
            text: head(command) + body + tail,
            metadata: { source: "shell", shellID: sid, state: "completed" },
        }),
    ]
}
function slot(): RecordsSession {
    const entry = createIcmV2SessionState() as RecordsSession
    entry.policy = createSessionState()
    entry.policy.sessionId = SESSION
    entry.policy.agentName = "build"
    entry.policy.contextAwareness.managementPhaseActive = true
    return entry
}
async function setup(rows: CoreRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    await core.drive.enroll(facts())
    return core
}
const cfg = () => {
    const c = structuredClone(defaultConfig)
    c.manageNotification = "off"
    c.contextAwareness.stepProtection = 0
    c.stepProtection.enabled = false
    c.compactionAuto = false
    return c
}

test("T-SHELL producer parse fails closed on each confusable non-user result and ambiguous command", () => {
    for (form of FORMS) parseFailsClosed()
    form = "shell"
})
function parseFailsClosed() {
    const rows = shellRows('echo ">\nambiguous'),
        raw = rows.map((row) => row.message) as unknown as StoredRow[]
    assert.ok(shellResultSpan(raw[1], raw))
    assert.equal(shellResultSpan(raw[1], []), undefined)
    for (const value of [
        { ...raw[1], metadata: { source: "shell", state: "completed" } },
        { ...raw[1], text: String(raw[1].text).replace(USER_SHELL_PREFIX, "") },
        { ...raw[1], text: String(raw[1].text) + "unexpected" },
        { ...raw[1], metadata: { ...raw[1].metadata, source: "subagent" } },
        { ...raw[1], type: "user" },
    ])
        assert.equal(shellResultSpan(value, raw), undefined)
    const ordinary = shellRows()[1].message as unknown as StoredRow
    assert.ok(shellResultSpan(ordinary, []), "unambiguous producer text works on a targeted read")
    assert.equal(shellCallID(sid), shellCallID(sid))
    assert.match(shellCallID(sid), /^sh[a-f0-9]{22}$/)
}

test("T-SHELL long command is one counted string; native tool retains input and cycle overhead", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    try {
        for (form of FORMS) await longCommand()
    } finally {
        form = "shell"
        setHostToolBinding(V1_HOST_BINDING)
    }
})
async function longCommand() {
    const tail = tailOf()
    {
        const command = "echo " + "large-command-argument ".repeat(1000)
        const core = await setup([row(1, "user", "user", { text: "goal" }), ...shellRows(command)])
        const entry = slot(),
            c = cfg(),
            read = await readPolicyView(core.domain, SESSION, entry, c, logger)
        const shell = read.rawMessages.find((message) => message.info.id === mid("result"))!
        const part: any = shell.parts[0]
        assert.equal(shell.info.role, "assistant")
        assert.equal(isProtectedUserMessage(shell), false)
        assert.deepEqual(extractToolContent(part), [head(command) + body + tail])
        assert.equal(shell.parts.length, 1)
        const selected = selectedBodyCounter(entry.policy!)
        // Message framing is 15, and there is no 65-token tool cycle.
        assert.equal(
            measureMessageTokensFor(entry.policy!, new Set())(shell),
            countBody(selected, head(command) + body + tail) + 15,
        )
        const native = structuredClone(shell)
        delete (native.parts[0] as any).state.metadata.icmCounted
        assert.deepEqual(extractToolContent(native.parts[0]), [JSON.stringify({ command }), body])
        assert.equal(
            measureMessageTokensFor(entry.policy!, new Set())(native),
            countBody(selected, [JSON.stringify({ command }), body]) + 15 + 65,
        )
        const state = entry.policy!
        state.modelContextLimit = state.modelInputLimit = 500_000
        state.contextAwareness.usableCapacity = 500_000
        state.contextAwareness.lastTokenCount = 100
        const charCounter = {
            kind: "fixture-characters",
            count: (text: string) => text.length,
            countBatch: (texts: string[]) => texts.reduce((sum, text) => sum + text.length, 0),
        }
        const countedProjection = projectOverflow(state, c, [shell], new Set(), charCounter, {
            offCharge: 0,
        })
        const nativeProjection = projectOverflow(state, c, [native], new Set(), charCounter, {
            offCharge: 0,
        })
        assert.ok(countedProjection && nativeProjection, "the real overflow growth walker must run")
        assert.equal(countedProjection.components.providerToolOverhead, 0)
        assert.equal(nativeProjection.components.providerToolOverhead, 65)
        assert.equal(
            countedProjection.components.postReadingGrowth,
            (head(command) + body + tail).length + 4,
        )
        assert.equal(
            nativeProjection.components.postReadingGrowth,
            JSON.stringify({ command }).length + body.length + 4,
        )
        const reduction = calculateToolTokenReductions(
            entry.policy!,
            read.rawMessages,
            [part.callID],
            new Set(),
        )[part.callID]
        assert.equal(
            reduction,
            Math.max(
                0,
                countBody(selected, head(command) + body + tail) -
                    countBody(
                        selected,
                        head(command) + "[Output removed — information served its purpose]" + tail,
                    ),
            ),
        )
        assert.ok(configuredTool(["bash"], part.tool))
        assert.ok(configuredTool(["shell"], part.tool))
    }
}

test("T-SHELL real output prune and extract-distill compile body-only text, cold read equals Core and v1", { skip: v1OracleSkip() }, async () => {
    setHostToolBinding(V2_HOST_BINDING)
    try {
        for (form of FORMS) await realOutputManagement()
    } finally {
        form = "shell"
        setHostToolBinding(V1_HOST_BINDING)
    }
})
async function realOutputManagement() {
    const tail = tailOf()
    {
        for (const kind of ["prune", "extract-distill"]) {
            const command = "echo protected-command",
                product = "Selected grounded findings. ".repeat(20)
            const rows = [
                row(1, "goal", "user", { text: "goal" }),
                ...shellRows(command),
                row(4, "latest", "user", { text: "Manage the old output." }),
                row(5, "stage", "assistant", {
                    content: [
                        tool(
                            "call_STAGE123",
                            kind,
                            kind === "extract-distill"
                                ? { targets: [{ id: "shell-output", distillation: product }] }
                                : {},
                        ),
                    ],
                }),
                row(6, "execute", "assistant", {
                    content: [tool("call_EXECUTE", "execute-management")],
                    tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                }),
            ]
            const core = await setup(rows),
                entry = slot(),
                c = cfg(),
                state = entry.policy!
            state.contextAwareness.lastTokenCount = 10000
            state.contextAwareness.usableCapacity = 20000
            state.modelContextLimit = state.modelInputLimit = 20000
            const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
            await establishExactOwningCurrency(state, [mid("stage"), mid("execute")], identity)
            const first = await readPolicyView(core.domain, SESSION, entry, c, logger)
            establishExactAcceptedReading(
                state,
                first.rawMessages.find((message) => message.info.id === mid("execute"))!,
                identity,
            )
            const call = shellCallID(sid),
                ref = [...state.manageableIdMap].find(([, value]) => value === call)![0]
            assert.ok(ref.startsWith(state.messageRefs.byRawId.get(mid("result"))! + "-"))
            const batches: CoreCommit[] = []
            const bridge = recordsToolBridge(
                {
                    ...core.domain,
                    commit: async (id, batch) => {
                        batches.push(batch)
                        return core.domain.commit(id, batch)
                    },
                },
                () => entry,
                c,
                logger,
                { ...recordTestPolicy, revalue: nope },
            )
            const ctx: ManageToolContext = {
                client: { session: { messages: nope, prompt: nope } },
                getState: () => state,
                logger,
                config: c,
                workingDirectory: "",
                ...bridge,
            }
            const at = (messageID: string, callID: string): any => ({
                sessionID: SESSION,
                messageID,
                callID,
                agent: "build",
                directory: "",
                worktree: "",
                abort: new AbortController().signal,
                metadata() {},
                ask: nope,
            })
            if (kind === "prune")
                await createPruneTool(ctx).execute(
                    { ids: [ref] },
                    at(mid("stage"), "call_STAGE123"),
                )
            else
                await createDistillTool(ctx).execute(
                    { targets: [{ id: ref, distillation: product }] },
                    at(mid("stage"), "call_STAGE123"),
                )
            assert.equal(state.stagedOps.length, 1)
            await createExecuteTool(ctx).execute({}, at(mid("execute"), "call_EXECUTE"))
            assert.equal(state.stagedOps.length, 0)
            const record = batches[0].records.find((record) => record.kind === "replace")!
            assert.equal(record.kind, "replace")
            if (record.kind !== "replace") assert.fail("replacement expected")
            assert.equal(record.field, "text")
            assert.deepEqual(record.target, { messageID: mid("result") })
            assert.ok(String(record.value).startsWith(head(command)))
            assert.ok(String(record.value).endsWith(tail))
            const cold = slot(),
                policy = await readPolicyView(core.domain, SESSION, cold, c, logger)
            const actual: any = (
                await core.domain.bodies(SESSION, [mid("result")], {
                    presented: true,
                    boundary: "latest",
                })
            )[0]
            const part: any = policy.messages.find((m) => m.info.id === mid("result"))!.parts[0]
            assert.deepEqual(extractToolContent(part), [actual.text])
            if (kind === "extract-distill") {
                const v = await core.domain.view(SESSION, { presented: false, bodies: true })
                const raw = await core.domain.bodies(SESSION, undefined, { presented: false })
                const mapped = mapRows(SESSION, raw as unknown as StoredRow[], v.rows),
                    full = readRecordGraph(v, mapped)
                assert.deepEqual(
                    readAppliedCallEvidence(
                        v,
                        mapped,
                        new Map([[mid("result"), head(command) + body + tail]]),
                    ),
                    deriveAppliedCallIndex(full.graph, full.regions, () => true),
                    "shell product indexes exactly like the full reader",
                )
                const staged: any = (
                    await core.domain.bodies(SESSION, [mid("stage")], {
                        presented: true,
                        boundary: "latest",
                    })
                )[0]
                assert.equal(
                    staged.content[0].state.input.targets[0].distillation,
                    APPLIED_DISTILLATION_PLACEHOLDER,
                )
            }
            const oracle = await import(
                pathToFileURL(
                    v1PhaseOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/") + "messages/apply-management.ts",
                ).href
            )
            const cloned = structuredClone(policy.rawMessages)
            oracle.applyManagement(cold.policy, logger, c, cloned)
            assert.equal(
                (cloned.find((m: any) => m.info.id === mid("result"))!.parts[0] as any).state
                    .output,
                part.state.output,
            )
            const forked = core.drive.fork({
                sessionID: "ses_shell_child" as any,
                through: 6,
                eventID: "evt_shell_fork",
            })
            const child = createFake([], {
                sessionID: "ses_shell_child" as any,
                snapshot: forked.snapshot,
            })
            const childView = await child.domain.view("ses_shell_child" as any, {
                presented: false,
            })
            const mapped = mapRows(
                "ses_shell_child",
                (await child.domain.bodies("ses_shell_child" as any, undefined, {
                    presented: false,
                })) as unknown as StoredRow[],
                childView.rows,
            )
            assert.equal([...mapped.shells.values()][0].callID, call)
        }
    }
}

test("UD-6 path-scoped instructions join the configurable user hold, not authorship or tool-body reach", async () => {
    const rows = [
        row(1, "goal", "user", { text: "goal" }),
        row(2, "instruction", "synthetic", {
            text: "Path-scoped charter",
            metadata: { instruction: { paths: ["src/AGENTS.md"] } },
        }),
        row(3, "event", "synthetic", { text: "not an instruction", metadata: { source: "shell" } }),
        row(4, "skill", "skill", { skill: "skill_fixture", name: "fixture", text: "skill body" }),
        row(5, "latest", "user", { text: "new direction" }),
    ]
    const core = await setup(rows),
        entry = slot(),
        c = cfg()
    const read = await readPolicyView(core.domain, SESSION, entry, c, logger)
    const instruction = read.rawMessages.find((m) => m.info.id === mid("instruction"))!
    assert.equal(isProtectedUserMessage(instruction), true)
    assert.equal(isUserAuthoredMessage(instruction), false)
    assert.equal(
        isProtectedUserMessage(read.rawMessages.find((m) => m.info.id === mid("event"))!),
        false,
    )
    const skill = read.rawMessages.find((m) => m.info.id === mid("skill"))!
    assert.equal(isProtectedUserMessage(skill), true)
    assert.ok(skill.parts.every((part) => part.type !== "tool"))
    const ref = entry.policy!.messageRefs.byRawId.get(mid("instruction"))!
    const promoted = await handlePromote({
        client: {},
        state: entry.policy!,
        config: c,
        logger,
        sessionId: SESSION,
        messages: read.rawMessages,
        args: [ref],
    })
    assert.equal(promoted.success, true, promoted.message)
    assert.ok(entry.policy!.promotedCallIds.has(messageGrantKey(mid("instruction"))))
    assert.equal(entry.policy!.manageableIdMap.size, 0)
    c.protectedUserMessages = false
    const refused = await handlePromote({
        client: {},
        state: entry.policy!,
        config: c,
        logger,
        sessionId: SESSION,
        messages: read.rawMessages,
        args: [ref],
    })
    assert.equal(refused.success, false, "disabled relation supplies no redundant promotion grant")
})
