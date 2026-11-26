/**
 * CP-ctx-080 P5 (CP-ctx-074 §2.18, C-19): the agent's opt-in instruction refresh at `execute-management`, through
 * Core's `session.refreshInstructions`. CP-ctx-080 §8.2's I1-I5, I7, I8, I11-I13 on the real assembly and records
 * bridge (A3 fixture) or the production kernel fixture, with no model; I6, I9's event case and I10 need Core's
 * retirement and run as the native walk (M3b report). A spy stands for the seam unless the case is the adapter's.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    createInstructionRefresh,
    INSTRUCTION_REFRESH_ABSENT,
    INSTRUCTION_REFRESH_DESCRIPTION,
    INSTRUCTION_REFRESH_LINES,
    type InstructionRefresh,
    type InstructionRefreshOutcome,
} from "../lib/host/v2/instruction-refresh"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { processConditionals, renderSystemPrompt } from "../lib/prompts"
import { SYSTEM } from "../lib/prompts/_codegen/system.generated"
import { createA3Fixture, model, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family"
import { productionFixture, message } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { createDistillTool, createExecuteTool as kernelExecuteTool } from "./kernel-tool-context.js"
import { callbackEnvelopePrefix, callbackEnvelopeSuffix } from "../lib/messages/async-task-return.js"
import { beforeCp080, CP080_PARAGRAPH, R20_SHELL } from "./cp080-prompt-fences"
import { beforeCp090 } from "./cp090-prompt-fences"
import { CP090_R8_PROVENANCE } from "./cp090-r8-prompt-fences"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const COMPACT_SENTENCE =
    "When your retained context, staged operations and `continuity` already carry forward what your earlier reasoning built, consider `refreshInstructions` on `execute-management`: it changes your next request from its start, so that reasoning may not carry through it, wherever your queue's changes sit."
const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)

/** A seam spy: records what the session looked like when the call began, then answers `outcome`. */
function refreshSpy(h: A3Fixture | undefined, outcome: InstructionRefreshOutcome | Error = "refreshed", events: string[] = []) {
    const calls: Array<{ sessionID: string; staged?: number; commits?: number; succeeded?: boolean; events: string[] }> = []
    const fn: InstructionRefresh = async (sessionID) => {
        calls.push({ sessionID, staged: h?.state().stagedOps.length, commits: h?.commits.length,
            succeeded: h?.state().lastManagementSucceeded, events: [...events] })
        events.push("refresh")
        if (outcome instanceof Error) throw outcome
        return outcome
    }
    return { calls, fn }
}

/** h.execute with the agent's arguments and a chosen tool context. */
async function execute(h: A3Fixture, ctx: ManageToolContext, args: Record<string, unknown>, suffix = "") {
    const id = `msg_execute${suffix}`, call = `call_execute${suffix}`
    await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model,
        content: [{ type: "tool", id: call, name: "execute-management",
            state: { status: "running", input: args, metadata: {} }, time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
    return createExecuteTool(ctx).execute(args as any, h.invocation(id, call))
}

/** A session with one staged compress, in a management phase. */
async function staged(options: Parameters<typeof createA3Fixture>[0] = {}) {
    const h = await createA3Fixture({ carrier: "allow", ...options })
    await h.prepare("msg_warm"); await h.complete("msg_warm", 10100)
    h.state().contextAwareness.managementPhaseActive = true
    await h.stage(SUMMARY)
    return h
}

const suffixOf = (result: string) => result.slice(result.lastIndexOf("\n\n") + 2)

describe("CP-ctx-080 P5: instruction refresh at execute-management", () => {
    it("I1: an effective queue with the argument installs, then calls the seam once, then notifies; the result ends with the refreshed line", async () => {
        const events: string[] = []
        const h = await staged({ change: (config) => {
            config.manageNotification = "detailed"
            config.manageNotificationType = "toast"
        } })
        try {
            const spy = refreshSpy(h, "refreshed", events)
            const commits = h.commits.length
            const client = { ...h.toolContext.client, tui: { showToast: async () => { events.push("notification") } } }
            const result = String(await execute(h, { ...h.toolContext, client, refreshInstructions: spy.fn }, { refreshInstructions: true }))
            assert.equal(spy.calls.length, 1, "one call")
            assert.equal(spy.calls[0].sessionID, h.sid)
            assert.equal(spy.calls[0].staged, 0, "the queue was installed before the call")
            assert.equal(spy.calls[0].commits, commits + 1, "Core accepted the application's commit before the call")
            assert.equal(spy.calls[0].succeeded, true)
            assert.deepEqual(spy.calls[0].events, [], "the operator's notification had not been sent")
            assert.deepEqual(events, ["refresh", "notification"])
            assert.match(result, /^Executed: 1 op, /)
            assert.equal(suffixOf(result), INSTRUCTION_REFRESH_LINES.refreshed)
            assert.equal(h.commits.length, commits + 1, "the refresh itself commits nothing (I9)")
        } finally { await h.close() }
    })

    it("I1 unchanged: the host's unchanged answer is reported as nothing refreshed", async () => {
        const h = await staged()
        try {
            const spy = refreshSpy(h, "unchanged")
            const result = String(await execute(h, { ...h.toolContext, refreshInstructions: spy.fn }, { refreshInstructions: true }))
            assert.equal(spy.calls.length, 1)
            assert.match(result, /^Executed: 1 op, /)
            assert.equal(suffixOf(result), INSTRUCTION_REFRESH_LINES.unchanged)
        } finally { await h.close() }
    })

    it("I2: projection and preparation with a staged queue, the argument false or absent, and an empty queue without it make no call", async () => {
        const h = await staged()
        try {
            const spy = refreshSpy(h)
            const ctx = { ...h.toolContext, refreshInstructions: spy.fn }
            await h.prepare("msg_project") // the project hook values the staged queue (projectPostInstallState)
            assert.equal(spy.calls.length, 0, "projection is not an application")
            const applied = String(await execute(h, ctx, { refreshInstructions: false }))
            assert.match(applied, /^Executed: 1 op, /)
            assert.doesNotMatch(applied, /refresh/i, "no refresh line without the request")
            h.state().contextAwareness.managementPhaseActive = true
            assert.equal(await execute(h, ctx, {}, "_empty"), "Queue is empty — nothing to execute.")
            assert.equal(spy.calls.length, 0)
        } finally { await h.close() }
    })

    it("I3: overflow's tier 0 applies a staged queue and never calls the seam", async () => {
        const h = await createA3Fixture({ carrier: "allow" })
        try {
            const spy = refreshSpy(h)
            // The spy sits where activation puts the adapter: only in the tool context.
            void { ...h.toolContext, refreshInstructions: spy.fn }
            h.config.contextAwareness.overflowProtection.safetyMargin = 8000
            h.config.contextAwareness.overflowProtection.operationalRoom = 12000
            h.window(12000)
            await h.prepare("msg_seed")
            assert.equal(h.state().contextAwareness.managementPhaseActive, true)
            await h.stage()
            const first = await h.prepare("msg_floor")
            const outcome = await h.floor(first)
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
            await h.prepare("msg_floor")
            assert.equal(h.services.floorFacts(h.sid)!.acceptedReceipts[0].tier0Applied, true, "tier 0 applied the queue")
            assert.equal(h.state().stagedOps.length, 0)
            assert.equal(spy.calls.length, 0, "never automatic")
        } finally { await h.close() }
    })

    it("I4: on a host without the seam the argument is absent and execute is unchanged; with it, the argument carries CP-ctx-080's description", async () => {
        const h = await createA3Fixture({ carrier: "allow" })
        try {
            const stock = createExecuteTool(h.toolContext) as any
            assert.deepEqual(Object.keys(stock.args), ["continuity"])
            const capable = createExecuteTool({ ...h.toolContext, refreshInstructions: refreshSpy(h).fn }) as any
            assert.deepEqual(Object.keys(capable.args), ["continuity", "refreshInstructions"])
            assert.equal(capable.args.refreshInstructions.description, INSTRUCTION_REFRESH_DESCRIPTION)
            assert.equal(capable.args.refreshInstructions.isOptional(), true)
            await h.prepare("msg_stock")
            h.state().contextAwareness.managementPhaseActive = true
            // A stray argument on a stock host is not a request: no capability, no line.
            assert.equal(await execute(h, h.toolContext, { refreshInstructions: true }, "_stock"), "Queue is empty — nothing to execute.")
        } finally { await h.close() }
    })

    for (const queue of ["effective", "empty"] as const)
        it(`I5 (${queue} queue): a throwing seam is contained by the adapter; management stands and the suffix is only the failed line`, async () => {
            const h = queue === "effective" ? await staged() : await createA3Fixture({ carrier: "allow" })
            try {
                let seen: unknown
                const seam = { refreshInstructions(input: unknown) { seen = input; return Promise.reject(new Error("InstructionsNotReadyError")) } }
                const ctx = { ...h.toolContext, refreshInstructions: createInstructionRefresh(seam, h.toolContext.logger)! }
                if (queue === "empty") { await h.prepare("msg_open"); h.state().contextAwareness.managementPhaseActive = true }
                const commits = h.commits.length
                const result = String(await execute(h, ctx, { refreshInstructions: true }))
                assert.deepEqual(seen, { sessionID: h.sid }, "the seam receives the session reference")
                assert.equal(suffixOf(result), INSTRUCTION_REFRESH_LINES.failed)
                if (queue === "effective") {
                    assert.match(result, /^Executed: 1 op, [^\n]*\n\nInstruction refresh did not report success\.$/)
                    assert.equal(h.commits.length, commits + 1, "the applied records are kept")
                    assert.equal(h.state().lastManagementSucceeded, true)
                    assert.equal(h.state().stagedOps.length, 0)
                } else assert.equal(result, `Queue is empty — nothing to execute.\n\n${INSTRUCTION_REFRESH_LINES.failed}`)
                assert.ok(h.logs.some((log) => log.message === "Instruction refresh did not report success"
                    && log.data.error === "InstructionsNotReadyError"), "the operator log keeps the cause")
            } finally { await h.close() }
        })

    for (const mode of ["compact", "optimize"] as const)
        it(`I7 (${mode}): an empty queue with the argument calls the seam; compact closes its below-capacity phase, optimize stays open`, async () => {
            const h = await createA3Fixture(mode === "compact" ? { mode } : { mode, carrier: "allow" })
            try {
                const spy = refreshSpy(h)
                await h.prepare("msg_open")
                h.state().contextAwareness.managementPhaseActive = true
                const result = await execute(h, { ...h.toolContext, refreshInstructions: spy.fn }, { refreshInstructions: true })
                assert.equal(spy.calls.length, 1)
                assert.equal(result, `${mode === "compact" ? "Queue is empty — management phase closed." : "Queue is empty — nothing to execute."}\n\n${INSTRUCTION_REFRESH_LINES.refreshed}`)
                assert.equal(h.state().contextAwareness.managementPhaseActive, mode !== "compact")
            } finally { await h.close() }
        })

    it("I8: a notification that throws after a successful refresh does not relabel the refresh a failure", async () => {
        const h = await staged({ change: (config) => {
            config.manageNotification = "detailed"
            config.manageNotificationType = "toast"
        } })
        try {
            const seam = { refreshInstructions: async () => ({ status: "refreshed", retired: 2 }) }
            const client = { ...h.toolContext.client, tui: { showToast: async () => { throw new Error("operator output failed") } } }
            const ctx = { ...h.toolContext, client, refreshInstructions: createInstructionRefresh(seam, h.toolContext.logger)! }
            await assert.rejects(execute(h, ctx, { refreshInstructions: true }), /operator output failed/)
            assert.ok(h.logs.some((log) => log.message === "Instruction refresh" && log.data.result === "refreshed" && log.data.retired === 2))
            assert.ok(!h.logs.some((log) => /refresh did not report success|unrecognized result/.test(log.message)))
        } finally { await h.close() }
    })

    it("I9 (unit part): the refresh writes no ICM state; the owner state and its compaction marker are unchanged by it", async () => {
        const h = await staged()
        try {
            let atCall: { commits: number; state: unknown } | undefined
            const fn: InstructionRefresh = async () => {
                atCall = { commits: h.commits.length, state: decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state) }
                return "refreshed"
            }
            await execute(h, { ...h.toolContext, refreshInstructions: fn }, { refreshInstructions: true })
            assert.ok(atCall)
            assert.equal(h.commits.length, atCall.commits, "no commit after the refresh began")
            const after = decodeIcmV2State((await h.core.domain.view(h.sid, { presented: false })).state)
            assert.deepEqual(after, atCall.state)
            assert.equal(after?.compactionProcessedSeq ?? null, null, "no compaction processed")
        } finally { await h.close() }
    })

})

/**
 * CP-ctx-080 I13 and I-6: the next projection after a refresh prices the request as assembled, in the step's
 * currency, with no relief credit for the refresh, including when counting fails. ICM 3.x prices an ordinary
 * request from Core's accepted reading plus growth after it; it counts the whole request, system text included,
 * only where no reading in the enrollment epoch exists (R-88). Both paths are exercised here against amounts
 * computed directly from the request's own texts. The native walk (testing/icm3-m3b) adds Core's real
 * retirement and a provider count of the whole request in the selected currency.
 */
describe("CP-ctx-080 I13: the request after a refresh is priced as assembled, in the step's currency", () => {
    const CLAUDE: any = { providerID: "anthropic", id: "claude-opus-5" }
    const BOOM = "BOOM-UNCOUNTABLE"
    const quiet: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return quiet } }
    /** The qualified Claude route's selected profile, counting with the legacy primitive; `fail` makes it throw on BOOM. */
    const counted = async (fail: boolean) => {
        const selected = createOrdinaryBodyCounter(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, (text) => {
            if (fail && text.includes(BOOM)) throw new Error("injected count failure")
            return LEGACY_BODY_COUNTER.count(text)
        })
        const ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger: quiet,
            registrations: MODEL_REGISTRATIONS, selectedCounterLoader: async () => selected,
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId })
        return { selected, ordinaryCounters }
    }
    /** Execute with or without the refresh; the execute row keeps its tool part and result, as Core stores it. */
    const twin = async (refresh: boolean, fail: boolean) => {
        const { selected, ordinaryCounters } = await counted(fail)
        const h = await createA3Fixture({ carrier: "allow", model: CLAUDE, ordinaryCounters })
        try {
            await h.prepare("msg_warm"); await h.complete("msg_warm", 10100)
            h.state().contextAwareness.managementPhaseActive = true
            await h.stage(SUMMARY)
            const id = "msg_execute", call = "call_execute", args = { refreshInstructions: refresh }
            await h.prepare(id)
            h.append({ id, type: "assistant", agent: "build", model: CLAUDE, content: [{ type: "tool", id: call, name: "execute-management",
                state: { status: "running", input: args, metadata: {} }, time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
            let witnessAtRefresh: unknown
            const fn: InstructionRefresh = async () => { witnessAtRefresh = await h.accountingWitness(); return "refreshed" }
            const result = await createExecuteTool({ ...h.toolContext, refreshInstructions: fn }).execute(args as any, h.invocation(id, call))
            if (refresh) assert.deepEqual(await h.accountingWitness(), witnessAtRefresh, "nothing credited or written by the refresh")
            await h.complete(id, 10300, [tool(call, result, "execute-management", args)])
            // Later growth both twins share; BOOM makes the failing profile throw on this request's growth.
            h.append({ id: "msg_user2", type: "user", text: `${BOOM} next instruction` })
            const next = await h.prepare("msg_after")
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(h.logs.filter((log) => /record read refused|capture failed/.test(log.message)).length, 0, "management stayed available")
            return { figure: next.projection.figure, counter: frame.counter.kind, base: frame.projection!.components.baseTokens,
                // CP-ctx-094 C-1: the execute call's input is inside the execute row's own reading (10,300); only its
                // result is growth, so the twins' growth differs by their results alone.
                texts: [result], selected }
        } finally { await h.close() }
    }

    it("reading path: the figure moves by exactly the counted difference of the two requests' growth; the refresh credits nothing", async () => {
        const a = await twin(true, false), b = await twin(false, false)
        assert.equal(a.counter, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId, "the qualified route's selected currency")
        assert.equal(a.base, b.base, "the same accepted reading and credits")
        const expected = a.texts.reduce((sum, text, i) => sum + a.selected.count(text) - a.selected.count(b.texts[i]), 0)
        assert.ok(expected > 0, "A's result carries the refreshed line")
        assert.equal(a.figure - b.figure, expected, "priced in the selected currency, with no refresh credit")
        const bytes = a.texts.reduce((sum, text, i) => sum + Buffer.byteLength(text) - Buffer.byteLength(b.texts[i]), 0)
        assert.notEqual(expected, bytes, "token and byte pricing discriminate here")
    })

    it("counting failure: the failed growth term degrades to its byte length in both twins; the refresh still credits nothing", async () => {
        const a = await twin(true, true), b = await twin(false, true)
        assert.equal(a.base, b.base)
        const bytes = a.texts.reduce((sum, text, i) => sum + Buffer.byteLength(text) - Buffer.byteLength(b.texts[i]), 0)
        const tokens = a.texts.reduce((sum, text, i) => sum + a.selected.count(text) - a.selected.count(b.texts[i]), 0)
        assert.notEqual(bytes, tokens)
        assert.equal(a.figure - b.figure, bytes, "the existing labelled byte degradation (CP-ctx-058 5.4), never a credit")
        const ok = await twin(false, false)
        assert.ok(b.figure > ok.figure, "the failure path really ran: bytes exceed tokens for the same growth")
    })

    it("full view (no reading in the epoch, R-88): a markup-heavy start copy and a small update are priced from the system text itself", async () => {
        const copy = (value: string) => ["<instructions>",
            ...Array.from({ length: 24 }, (_, n) => `  <context key="source-${n}" scope="project" priority="${n % 3}"><![CDATA[rule ${n}: keep {"path":"lib/${n}.ts","mode":"strict"} & <escape>]]></context>`),
            `  <context key="deploy-target">${value}</context>`, "</instructions>"].join("\n")
        const start = copy("M3B-ALPHA-VALUE"), refreshed = copy("M3B-BETA-VALUE extended by a small update")
        const priced = async (front: string) => {
            const h = await createA3Fixture({ model: CLAUDE })
            try {
                const step = await h.prepare("msg_full", 0, { reading: null, mutate: (request) => {
                    (request.system as any[])[0] = { ...(request.system[0] as any), text: front } } })
                const frame = h.services.accounting.getFrame(h.sid)!
                assert.equal(frame.view.anchorIndex, -1, "the whole request is counted")
                return { figure: step.projection.figure, counter: frame.counter }
            } finally { await h.close() }
        }
        const before = await priced(start), after = await priced(refreshed)
        assert.equal(before.counter.kind, after.counter.kind)
        const expected = after.counter.count(refreshed) - after.counter.count(start)
        assert.ok(expected > 0)
        assert.equal(after.figure - before.figure, expected, "the changed instruction copy is priced in the step's currency")
        assert.notEqual(expected, Buffer.byteLength(refreshed) - Buffer.byteLength(start))
    })
})

describe("CP-ctx-080 I2: an application whose every operation was dropped makes no call", () => {
    const CHILD = "ses_child00000000000000000000000000"
    const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
    async function region() {
        const { registry } = await injectedModernRegistry()
        const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
        setContextCount(f.state, { count: 19_999, usagePct: 100, provenance: "measured", basis: { kind: "establish" } })
        const start: any = { id: "p-startCC", type: "tool", callID: "startCC", tool: "task", state: { status: "completed", input: {},
            output: `<task id="${CHILD}" state="running">\n<summary>Async task started</summary>\n<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
            title: "task", metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: f.state.sessionId }, time: { start: 1, end: 2 } } }
        f.raw.find((m: any) => m.info.id === "R1")!.parts.push(start)
        const cb: any = message("callback", 3, [{ id: "prt_callback", type: "text", synthetic: true,
            text: callbackEnvelopePrefix(CHILD, "completed") + "RAW REGION BODY ".repeat(2000) + callbackEnvelopeSuffix("completed") }], "user")
        Object.assign(cb.info, { sessionID: f.state.sessionId, providerID: IDENTITY.providerId, modelID: IDENTITY.modelId,
            model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId } })
        f.raw.splice(3, 0, cb)
        f.ready()
        f.state.messageRefs.byRef.set("msg9000", "callback")
        f.state.messageRefs.byRawId.set("callback", "msg9000")
        await f.own("body-author")
        await createDistillTool(f.context).execute({ targets: [{ id: "msg9000-task_result", distillation: "SMALL REGION" }] },
            f.callContext("body-author", "distill-call"))
        assert.equal(f.state.stagedOps.length, 1, "fixture: a region distill is staged")
        return f
    }
    for (const route of ["exact", "degraded"] as const)
        it(`${route} route: ${route === "exact" ? "CONTROL: an applied operation calls" : "zero applied operations, no call"}`, async () => {
            const f = await region()
            const spy = refreshSpy(undefined)
            await f.own("execute-author")
            const result = String(await kernelExecuteTool({ ...f.context, refreshInstructions: spy.fn }).execute(
                { refreshInstructions: true } as any,
                f.callContext("execute-author", route === "exact" ? "execute-call" : "absent-execute-call")))
            assert.match(result, route === "exact" ? /^Executed: 1 op,/ : /^Executed: 0 ops,/)
            assert.equal(spy.calls.length, route === "exact" ? 1 : 0)
            assert.equal(result.endsWith(INSTRUCTION_REFRESH_LINES.refreshed), route === "exact")
        })
})

describe("CP-ctx-080 I-4a, I-5 and I-1: the shipped strings are CP-ctx-080 Revision 5's exact text", () => {
    it("argument description, result lines and the absent-seam drawback", () => {
        assert.equal(INSTRUCTION_REFRESH_DESCRIPTION, 'Optional. Consider true when instruction updates have accumulated in your context. After your queue applies, or with an empty queue, OpenCode replaces the instruction copy at the start of your context with the current values it observed for this step and stops sending the earlier updates. It does not reread files, reload activated skill bodies or path-scoped instructions, or change agent or plugin text. The session-start line and the "Date is now" lines are kept. Your next request changes from its start, so the conversation can need reprocessing. With no non-date update to consolidate, nothing changes. Later instruction changes still arrive as updates.')
        assert.deepEqual({ ...INSTRUCTION_REFRESH_LINES }, {
            refreshed: "OpenCode refreshed its instruction sources; your next request carries the current copy.",
            unchanged: "No non-date instruction updates to consolidate; nothing refreshed.",
            failed: "Instruction refresh did not report success.",
        })
        assert.ok(INSTRUCTION_REFRESH_ABSENT.endsWith("Without this OpenCode patch, instruction changes keep arriving as separate updates and agents cannot consolidate them."))
    })
})

describe("CP-ctx-080 I-2: the adapter", () => {
    const logger: any = { forSession: () => logger, info() {}, warn() {}, debug() {}, error() {} }
    it("is absent without the seam, so nothing registers", () => {
        assert.equal(createInstructionRefresh(undefined, logger), undefined)
        assert.equal(createInstructionRefresh({}, logger), undefined)
        assert.equal(createInstructionRefresh({ refreshInstructions: "yes" }, logger), undefined)
    })
    it("maps Core's results, calls once with the session reference on the session itself, and contains every failure", async () => {
        const answers: unknown[] = [{ status: "refreshed", retired: 3 }, { status: "unchanged" }, { status: "other" }, undefined]
        const calls: unknown[] = []
        const session = { refreshInstructions(this: unknown, input: unknown) { calls.push([this === session, input]); return Promise.resolve(answers.shift()) } }
        const refresh = createInstructionRefresh(session, logger)!
        assert.deepEqual([await refresh("ses_a"), await refresh("ses_a"), await refresh("ses_a"), await refresh("ses_a")],
            ["refreshed", "unchanged", "failed", "failed"])
        assert.deepEqual(calls[0], [true, { sessionID: "ses_a" }])
        assert.equal(calls.length, 4, "no retry")
        const sync = createInstructionRefresh({ refreshInstructions: () => { throw new Error("sync") } }, logger)!
        assert.equal(await sync("ses_a"), "failed")
    })
})

describe("CP-ctx-080 I-4 and I11: the rendered prompt corpus", () => {
    const base = { prune: true, distill: true, compress: true, executeManagement: true }
    const modes = { compact: { modeCompact: true }, optimize: { modeOptimize: true }, cyclic: { modeCyclic: true } } as const
    for (const [mode, flags] of Object.entries(modes))
        it(`${mode}: the compact sentence renders only in compact with the seam; without it nothing changes`, () => {
            const withSeam = renderSystemPrompt({ ...base, ...flags, instructionRefresh: true })
            const without = renderSystemPrompt({ ...base, ...flags, instructionRefresh: false })
            const omitted = renderSystemPrompt({ ...base, ...flags })
            assert.equal(withSeam.includes(COMPACT_SENTENCE), mode === "compact")
            assert.equal(without.includes("refreshInstructions"), false)
            assert.equal(omitted, without, "an omitted flag renders no I-4b")
            // Without the seam, the system text equals the template with the gated paragraph removed.
            const stripped = SYSTEM.replace(/<mode-compact><instruction-refresh>[\s\S]*?<\/instruction-refresh><\/mode-compact>/, "")
            assert.notEqual(stripped, SYSTEM, "fixture: the gated paragraph exists")
            assert.equal(processConditionals(SYSTEM, { ...base, ...flags, instructionRefresh: false }),
                processConditionals(stripped, { ...base, ...flags }))
        })
    it("the sentence follows 'Applications set the reprocessing cost' and precedes 'Completion is capability'", () => {
        const text = renderSystemPrompt({ ...base, modeCompact: true, instructionRefresh: true })
        const at = text.indexOf(COMPACT_SENTENCE)
        assert.ok(text.lastIndexOf("**Applications set the reprocessing cost.**", at) >= 0)
        assert.ok(text.indexOf("**Completion is capability, not capacity.**") > at)
    })
    it("the source fence: system.md is its M3b base with exactly these two edits, latest provenance; the inverse rejects confusables", () => {
        const payload = (value: string) => value.replaceAll("\r\n", "\n").replace(/^<!--[^\n]*-->\n/, "")
        const raw = readFileSync(new URL("../lib/prompts/system.md", import.meta.url), "utf8").replaceAll("\r\n", "\n")
        assert.match(raw.split("\n")[0], CP090_R8_PROVENANCE)
        const current = payload(raw)
        const base = payload(execFileSync("git", ["show", "d0292231:lib/prompts/system.md"],
            { encoding: "utf8", cwd: new URL("..", import.meta.url) }))
        const boundary = "Let signal value decide what deserves refinement."
        assert.equal(base.split(boundary).length - 1, 1)
        // CP-ctx-090's later clause edit is inverted first; the M3b layer is then exactly these two edits.
        assert.equal(beforeCp090(current), base.replace(boundary, `${boundary}\n\n${CP080_PARAGRAPH}`).replace(R20_SHELL.current, R20_SHELL.proposed))
        assert.equal(beforeCp080(current), base)
        assert.equal(current.split(CP080_PARAGRAPH).length - 1, 1)
        const confusable = `\n\n${CP080_PARAGRAPH.replace("may not carry", "might not carry")}`
        assert.equal(beforeCp080(confusable), confusable, "the inverse is exact, not a loose eraser")
        assert.equal(beforeCp080(R20_SHELL.proposed.replace("your shell", "the shell")), R20_SHELL.proposed.replace("your shell", "the shell"))
    })
    it("the shell wording names no Bash tool (R-20)", () => {
        const text = renderSystemPrompt({ ...base, modeOptimize: true })
        assert.match(text, /ICM provides CLI commands you \*run directly in your shell\*/)
        assert.doesNotMatch(text, /\bBash\b/)
    })
    for (const [mode, refresh] of [["compact", true], ["compact", false], ["optimize", true]] as const)
        it(`the context hook renders what assembly detected on the host (${mode}, seam ${refresh ? "present" : "absent"})`, async () => {
            const h = await createA3Fixture({ mode, carrier: mode === "compact" ? "refuse" : "allow",
                ...(refresh ? { refreshSeam: async () => ({ status: "unchanged" }) } : {}) })
            try {
                const step = await h.prepare("msg_render")
                const icm = step.event.system[1]
                assert.equal(icm?.type, "text")
                assert.equal((icm as { text: string }).text.includes(COMPACT_SENTENCE), mode === "compact" && refresh)
            } finally { await h.close() }
        })
})
