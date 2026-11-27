/**
 * CP-ctx-087 stages 1 and 3 — management refusals that state what is true, and an extract-distill
 * call that stages nothing recorded as an error.
 *
 * Each block pins one change's text against the evidence that licenses it, with a contrasting
 * control so a refusal cannot pass by the fixture failing for another reason:
 *   T-1  compress `preserve`: one body per parent cause (C1), in its precedence
 *   T-2  enumerate message sets: the unresolved-ref body (C2)
 *   T-3  enumerate with nothing recorded: the recording condition and retry (C3)
 *   T-4  promote of a message ref with nothing to release (C4)
 *   T-6  the phase gate's single constant (C6)
 *   T-7  an extract-distill call that stages nothing fails as an error (C7, stage 3)
 *   T-10 the step-hold texts (C10)
 *   T-11 the edited-placeholder grammar (C11)
 *   T-12 the copy refusals and the compress refusal suffix (C12, C12b)
 * T-3c/T-3d live with their fixtures (`host-v2-native-driver-repair`, `host-v2-own-application-wait`),
 * T-5/T-8a in `cli-gating`, T-8b in `ipc-session-binding`. The mutants are `scripts/cp087-guard-controls.json`.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { message, productionFixture, text, toolPart } from "./cp054-production-fixture.js"
import { fixture as cp077Fixture, IDENTITY, findTool, SUMMARY, execute as cp077Execute, appendExecute } from "./cp077-fixture.js"
import { createCompressTool, createDistillTool, createExecuteTool, createPruneTool, executePruneOperation } from "./kernel-tool-context.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { handlePromote } from "../lib/commands/promote.js"
import {
    handleEnumerate,
    NO_OBSERVATION_GUIDANCE,
    resolveMessageSet,
    unresolvedMessageRef,
} from "../lib/commands/enumerate.js"
import { createSessionState } from "../lib/state/state.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { identityReject, PHASE_GATE_REFUSAL, stepHeldReject } from "../lib/tools/manage-rejects.js"
import {
    COMPRESS_PLACEHOLDER_COPY_REFUSAL,
    isAppliedCallPlaceholder,
    validateCompressArgs,
} from "../lib/tools/compress-utils.js"
import { DISTILL_PLACEHOLDER_COPY_REFUSAL } from "../lib/tools/distill.js"

const REPO = fileURLToPath(new URL("../", import.meta.url))
const SUFFIX = "This call staged nothing and did not change your queue."

type Production = ReturnType<typeof productionFixture>

/** A stored-only row: a user message ICM did not build whose every part is ignored (CP-ctx-082). */
function storedOnly(f: Production, id: string, created: number) {
    const row = message(id, created, [{ ...text(`${id}-text`, "an operator receipt"), ignored: true }], "user")
    Object.assign(row.info as any, { sessionID: f.state.sessionId })
    return row
}

/** Insert rows into the fixture's history BEFORE any ref is assigned, so numbering follows the array. */
function insertAfter(f: Production, afterId: string, row: any) {
    const raw = f.raw.slice()
    const index = raw.findIndex((m) => m.info.id === afterId)
    assert.ok(index >= 0)
    raw.splice(index + 1, 0, row)
    f.raw = raw
}

async function preserveCall(
    f: Production,
    preserve: string[],
    startId: string,
    endId: string,
    callID = "compress-call",
): Promise<{ ok: boolean; error?: string }> {
    f.ready()
    await f.own("compress-author")
    try {
        await createCompressTool(f.context).execute(
            { topic: "cp087", content: { startId, endId, summary: "A consolidated summary of the selected range." }, preserve } as any,
            f.callContext("compress-author", callID),
        )
        return { ok: true }
    } catch (error: any) {
        return { ok: false, error: String(error?.message ?? error) }
    }
}

const activeBlockIds = (f: { state: any; raw: any[] }): number[] =>
    [...deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.keys()].sort((a, b) => a - b)

// ===========================================================================
// T-1 — compress `preserve`: one body per parent cause (C1)
// ===========================================================================

describe("CP-ctx-087 T-1 — compress preserve names each parent cause", () => {
    it("T-1a: a parent in view but outside the bounds names the range, for message and compound refs, canonically", async () => {
        const f = productionFixture()
        f.ready()
        const R1 = f.ref("R1"), P = f.ref("P"), R2 = f.ref("R2")
        const keep = f.outputRef("keepAA")
        const message = await preserveCall(f, [P], R1, R1)
        assert.equal(message.error, `preserve ref ${P}: its message is outside the range ${R1}..${R1}`)
        const compound = await preserveCall(f, [keep], R2, R2)
        assert.equal(compound.error, `preserve ref ${keep}: its message is outside the range ${R2}..${R2}`)
        // The agent's own arguments, canonicalized: whitespace and case never reach the text.
        const messy = await preserveCall(f, [P], `  ${R1.toUpperCase()}\n`, ` ${R1} `)
        assert.equal(messy.error, `preserve ref ${P}: its message is outside the range ${R1}..${R1}`)
        assert.equal(f.state.stagedOps.length, 0, "nothing staged")
    })

    it("T-1a (block bound) and T-1b/T-1c (folded parent): a block endpoint prints as given; a folded parent reads as out of view, wherever it lies", async () => {
        const f = productionFixture()
        const staged: any = await f.compress([], "R1", "R2")
        assert.ok(!staged?.isError, JSON.stringify(staged))
        const applied: any = await f.execute()
        assert.ok(!applied?.isError, JSON.stringify(applied))
        const [block] = activeBlockIds(f)
        assert.ok(block !== undefined, "FIXTURE GUARD: execute produced a block")
        const b = `b${block}`
        const P = f.ref("P"), instruction = f.ref("instruction"), bodyAuthor = f.ref("body-author"), opening = f.ref("opening")
        assert.ok(deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds.has("P"), "FIXTURE GUARD: P is folded")
        // T-1a: a block-ref bound, printed as the agent named it.
        const after = await preserveCall(f, [bodyAuthor], b, instruction, "compress-second")
        assert.equal(after.error, `preserve ref ${bodyAuthor}: its message is outside the range ${b}..${instruction}`)
        const before = await preserveCall(f, [opening], b, instruction, "compress-second")
        assert.equal(before.error, `preserve ref ${opening}: its message is outside the range ${b}..${instruction}`)
        // T-1b: folded and inside the bounds.
        const folded = await preserveCall(f, [P], b, instruction, "compress-second")
        assert.equal(folded.error, `preserve ref ${P}: its message is not available in the current conversation context`)
        // T-1c: folded AND outside the bounds — the view cause wins (no range can admit it).
        const both = await preserveCall(f, [P, bodyAuthor], b, b, "compress-second")
        assert.equal(both.error, `preserve ref ${P}: its message is not available in the current conversation context`)
        const outsideOnly = await preserveCall(f, [bodyAuthor], b, b, "compress-second")
        assert.equal(outsideOnly.error, `preserve ref ${bodyAuthor}: its message is outside the range ${b}..${b}`,
            "CONTROL: the same bounds give the range body to an in-view parent")
    })

    it("T-1d: an unmapped parent keeps `not found`", async () => {
        const f = productionFixture()
        f.ready()
        const R1 = f.ref("R1"), R2 = f.ref("R2")
        for (const ref of ["msg9999", "msg9999-abcdef"])
            assert.equal((await preserveCall(f, [ref], R1, R2)).error, `preserve ref ${ref}: not found`)
    })

    it("T-1e: an in-bounds row the range does not hold (an all-ignored user row) reads `not found`, not the range body", async () => {
        const f = productionFixture()
        insertAfter(f, "R1", storedOnly(f, "S1", 2.5))
        f.ready()
        const S1 = f.ref("S1"), R1 = f.ref("R1"), R2 = f.ref("R2")
        assert.equal(f.state.messageRefs.byRawId.get("S1"), S1, "FIXTURE GUARD: the stored-only row has a ref")
        assert.equal((await preserveCall(f, [S1], R1, R2)).error, `preserve ref ${S1}: not found`)
    })

    it("T-1f: POSITIVE CONTROL — a parent in range and in view is preserved and the call stages", async () => {
        const f = productionFixture()
        f.ready()
        const result = await preserveCall(f, [f.ref("P")], f.ref("R1"), f.ref("R2"))
        assert.equal(result.ok, true, result.error)
        assert.equal(f.state.stagedOps.length, 1)
    })

    it("T-1g: a side CP-ctx-082 normalization moved prints the ref compress used; the other prints as named", async () => {
        const f = productionFixture()
        insertAfter(f, "opening", storedOnly(f, "S0", 1.5))
        f.ready()
        const S0 = f.ref("S0"), R1 = f.ref("R1"), P = f.ref("P"), R2 = f.ref("R2")
        const result = await preserveCall(f, [R2], S0, P)
        assert.equal(result.error, `preserve ref ${R2}: its message is outside the range ${R1}..${P}`)
        assert.ok(f.events.some((e) => e.message === "Compress boundary normalized past stored-only rows"),
            "FIXTURE GUARD: the start really was normalized")
    })
})

// ===========================================================================
// T-2 / T-3 — enumerate (C2, C3)
// ===========================================================================

const ENUM_SES = "ses_cp087_enumerate"
const enumLogger = (): any => ({ info() {}, debug() {}, warn() {}, error() {} })

function enumerateConfig(): any {
    return {
        contextAwareness: { enabled: true, mode: "optimize", stepProtection: 4, positionHints: true, promotion: { enabled: true } },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: false,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/** Two presented messages (msg0001, msg0002) in an available spine; msg0003 maps to a message absent from it. */
function enumerateState(): any {
    const state: any = createSessionState()
    state.sessionId = ENUM_SES
    state.transformGeneration++
    state.currentStep = 99
    state.contextAwareness.managementPhaseActive = true
    const user = (id: string): any => ({ info: { id, sessionID: ENUM_SES, role: "user", time: { created: 1 } },
        parts: [{ type: "text", text: "a user turn", id: `${id}_p`, messageID: id, sessionID: ENUM_SES }] })
    const presented = [user("m_one"), user("m_two")]
    const activeTable = new Map()
    const census = censusComposition({ messages: presented, activeTable, activeBlocks: new Map(), callbacks: [],
        managedRegionKeys: new Set<string>(), withheldRegionKeys: new Set<string>() })
    const spine: any = buildObservationSpine({ protection: LEGACY_MANAGED_PROTECTION, transformGeneration: state.transformGeneration,
        presented, census, activeTable, decision: decideObservationCounter(state) })
    assert.equal(spine.kind, "available", "FIXTURE GUARD: an available spine")
    state.observationSpine = spine
    for (const [ref, id] of [["msg0001", "m_one"], ["msg0002", "m_two"], ["msg0003", "m_folded"]]) {
        state.messageRefs.byRawId.set(id, ref)
        state.messageRefs.byRef.set(ref, id)
    }
    state.presentationCoordinate = { transformGeneration: state.transformGeneration,
        indexById: new Map([["m_one", 0], ["m_two", 1]]), total: 2 }
    return state
}

describe("CP-ctx-087 T-2 — an unresolved message-set ref says where it could not be resolved", () => {
    const C2 = (ref: string) =>
        `${ref} could not be resolved in the messages ICM last recorded for management. That record does not include messages that compression had removed from view before it was taken, or messages added since.`

    it("T-2a: a mapped ref absent from the record names the FROM side", () => {
        const state = enumerateState()
        const r = resolveMessageSet([{ from: "msg0003", to: "msg0002" }], state.observationSpine, state)
        assert.equal(r.ids, null)
        assert.equal(r.error, C2("msg0003"))
        assert.equal(unresolvedMessageRef("msg0003"), C2("msg0003"))
    })

    it("T-2b: the TO side names the TO ref", () => {
        const state = enumerateState()
        const r = resolveMessageSet([{ from: "msg0001", to: "msg0003" }], state.observationSpine, state)
        assert.equal(r.error, C2("msg0003"))
    })

    it("T-2c: an unmapped single ref rejects the whole selector through the handler, with no rows", () => {
        const state = enumerateState()
        const result = handleEnumerate({ state, config: enumerateConfig(), logger: enumLogger(), args: ["msg0001", "msg0099"] })
        assert.equal(result.success, false)
        assert.equal(result.message, C2("msg0099"))
        const control = handleEnumerate({ state, config: enumerateConfig(), logger: enumLogger(), args: ["msg0001..msg0002"] })
        assert.equal(control.success, true, "CONTROL: refs in the record resolve")
        assert.match(control.message, /msg0001/)
    })
})

describe("CP-ctx-087 T-3 — enumerate with nothing recorded", () => {
    it("T-3a: no observation recorded: the cause, the recording condition and the retry, as a success", () => {
        const state = enumerateState()
        state.observationSpine = null
        const result = handleEnumerate({ state, config: enumerateConfig(), logger: enumLogger(), args: ["tools"] })
        assert.deepEqual(result, {
            success: true,
            message:
                "enumerate unavailable (no observation captured yet): ICM records the messages that enumerate reads only while processing a model request with a management phase open and extract-distill, compress or prune enabled for you. Calls in one batch all run before the next model request, so if the phase stays open and one of those tools is enabled for you, run enumerate again in your next batch of tool calls.",
        })
        assert.equal(result.message, `enumerate unavailable (no observation captured yet): ${NO_OBSERVATION_GUIDANCE}`)
    })

    it("T-3b: a recorded `unavailable` cause keeps its bare form", () => {
        const state = enumerateState()
        state.observationSpine = { kind: "unavailable", transformGeneration: state.transformGeneration, cause: "census walk incomplete: x" }
        const result = handleEnumerate({ state, config: enumerateConfig(), logger: enumLogger(), args: ["tools"] })
        assert.deepEqual(result, { success: true, message: "enumerate unavailable (census walk incomplete: x)" })
    })
})

// ===========================================================================
// T-4 — promote of a message ref with nothing to release (C4)
// ===========================================================================

describe("CP-ctx-087 T-4 — a message-ref promote with nothing protection holds", () => {
    const C4 = (ref: string) => `${ref}: nothing in this message has protection that promotion lifts.`
    const promote = (f: Production, ref: string) =>
        handlePromote({ client: {}, state: f.state, config: f.config, logger: f.logger, sessionId: f.state.sessionId, messages: f.raw, args: [ref] } as any)

    it("T-4a: outputs with no configured protection; a text-only message; a pending call; step-held outputs — each gets the C4 failure", async () => {
        const f = productionFixture()
        // A call still pending (no input settled yet) and one running: neither has output protection could hold.
        const pending = message("PEND", 9.5, [{ id: "p-pendCC", type: "tool", callID: "pendCCCCCC", tool: "read",
            state: { status: "pending", input: {}, raw: "" } }])
        const running = message("RUNN", 9.6, [{ id: "p-runnCC", type: "tool", callID: "runnCCCCCC", tool: "read",
            state: { status: "running", input: {}, title: "read", metadata: {}, time: { start: 1 } } }])
        for (const row of [pending, running]) Object.assign(row.info as any, { sessionID: f.state.sessionId })
        f.raw = [...f.raw, pending, running]
        f.ready()
        for (const id of ["P", "R1", "PEND", "RUNN"]) {
            const ref = f.ref(id)
            const result: any = await promote(f, ref)
            assert.equal(result.success, false, id)
            assert.equal(result.message, `Not promoted:\n${C4(ref)}`, id)
        }
        assert.equal(f.state.promotedCallIds.size, 0, "nothing granted")
        // Step-held outputs: promotion does not lift a step hold, and nothing else holds them.
        const held = productionFixture()
        held.config.contextAwareness.stepProtection = 100
        held.ready()
        const ref = held.ref("P")
        const result: any = await promote(held, ref)
        assert.equal(result.success, false)
        assert.equal(result.message, `Not promoted:\n${C4(ref)}`)
    })

    it("T-4b: CONTROL — an output whose tool is in a protection list is promoted", async () => {
        const f = productionFixture()
        f.config.tools.settings.protectedTools = ["read"]
        f.ready()
        const ref = f.ref("P")
        const result: any = await promote(f, ref)
        assert.equal(result.success, true, result.message)
        assert.ok(!result.message.includes("nothing in this message"), result.message)
        assert.ok(f.state.promotedCallIds.size > 0)
    })
})

// ===========================================================================
// T-6 — the phase gate (C6)
// ===========================================================================

function libFiles(dir = join(REPO, "lib")): string[] {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        return statSync(path).isDirectory() ? libFiles(path) : /\.(ts|md|mjs|js|json)$/.test(name) ? [path] : []
    })
}

describe("CP-ctx-087 T-6 — the phase gate states the condition", () => {
    it("T-6a: each of the five entry sites throws the one constant outside a phase", async () => {
        assert.equal(PHASE_GATE_REFUSAL, "No management phase is open; respect phase boundaries.")
        const f = productionFixture()
        f.ready()
        f.state.contextAwareness.managementPhaseActive = false
        const call = (id: string, callID: string) => f.callContext(id, callID)
        const sites: Array<[string, () => Promise<unknown>]> = [
            ["compress", () => createCompressTool(f.context).execute({ topic: "t", content: { startId: "msg0001", endId: "msg0001", summary: "s" } } as any, call("compress-author", "compress-call"))],
            ["extract-distill", () => createDistillTool(f.context).execute({ targets: [{ id: "msg0002-keepAA", distillation: "d" }] } as any, call("body-author", "distill-call"))],
            ["prune", () => createPruneTool(f.context).execute({ ids: ["msg0002-keepAA"] } as any, call("body-author", "prune-call"))],
            ["prune-shared", () => executePruneOperation(f.context, { sessionID: f.state.sessionId!, messageID: "body-author" }, ["msg0002-keepAA"], "noise" as any, "Prune")],
            ["execute-management", () => createExecuteTool(f.context).execute({} as any, call("execute-author", "execute-call"))],
        ]
        for (const [name, run] of sites)
            await assert.rejects(run(), (error: any) => {
                assert.equal(error?.message, PHASE_GATE_REFUSAL, name)
                return true
            })
        assert.equal(f.state.stagedOps.length, 0)
    })

    it("T-6b: no `Invalid ICM tool use` anywhere in lib/, comments included", () => {
        const hits = libFiles().filter((path) => readFileSync(path, "utf8").includes("Invalid ICM tool use"))
        assert.deepEqual(hits, [])
    })
})

// ===========================================================================
// T-10 — the step-hold texts (C10)
// ===========================================================================

/** CP-ctx-058 L9-R's anchor shape: `lateBBB` at the current step is held; older outputs are not (hold 1). */
function held() {
    const f = productionFixture()
    f.config.contextAwareness.stepProtection = 1
    const raw = f.raw.slice()
    const last: any = raw[raw.length - 1]
    const rebuilt = message(last.info.id, last.info.time.created,
        [{ id: "ss-1", type: "step-start" }, toolPart("earlyAA"), { id: "ss-2", type: "step-start" }, toolPart("lateBBB"), ...last.parts])
    for (const key of Object.keys(last.info)) (rebuilt.info as any)[key] = last.info[key]
    ;(rebuilt.info as any).tokens = { input: 10_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    raw[raw.length - 1] = rebuilt
    f.raw = raw
    return f
}

describe("CP-ctx-087 T-10 — step-hold texts say promotion does not lift the hold", () => {
    it("T-10a: the shared text exactly; `no action needed` appears nowhere in lib/", () => {
        assert.equal(
            stepHeldReject("msg0301-def456"),
            "msg0301-def456: delivered too recently to manage; step protection clears on its own, and promotion does not lift it.",
        )
        const hits = libFiles().filter((path) => /no action needed/i.test(readFileSync(path, "utf8")))
        assert.deepEqual(hits, [])
    })

    it("T-10b: each caller reports the text in its own line form; the held ref stages nothing, valid siblings stage", async () => {
        // extract-distill: a `Failed:` line beside a staged sibling.
        const d = held()
        d.ready()
        await d.own("body-author")
        const heldRef = `${d.ref("execute-author")}-lateBB`
        const sibling = d.outputRef("bodyBB")
        assert.equal(d.state.toolParameters.has("lateBBB"), false, "FIXTURE GUARD: the hold kept lateBBB out of the cache")
        const distilled = String(await createDistillTool(d.context).execute(
            { targets: [{ id: heldRef, distillation: "D" }, { id: sibling, distillation: "a valid distillation" }] } as any,
            d.callContext("body-author", "distill-call")))
        assert.match(distilled, /^Queued extract-distill for 1 target\(s\):/)
        assert.ok(distilled.includes(`Failed: ${stepHeldReject(heldRef)}`), distilled)
        assert.equal(d.state.stagedOps.length, 1)

        // prune beside a valid sibling: a `Skipped:` line.
        const p = held()
        p.ready()
        await p.own("body-author")
        const pruneSibling = p.outputRef("bodyBB")
        const pruned = String(await createPruneTool(p.context).execute({ ids: [heldRef, pruneSibling] } as any, p.callContext("body-author", "prune-call")))
        assert.ok(pruned.includes(`Skipped: ${stepHeldReject(heldRef)}`), pruned)
        assert.equal(p.state.stagedOps.length, 1)

        // prune with only the held ref: a `Failed:` line under the thrown all-failed header.
        const only = held()
        only.ready()
        await only.own("body-author")
        await assert.rejects(createPruneTool(only.context).execute({ ids: [heldRef] } as any, only.callContext("body-author", "prune-call")),
            (error: any) => {
                assert.equal(error?.message, `Prune failed for all targets:\nFailed: ${stepHeldReject(heldRef)}`)
                return true
            })
        assert.equal(only.state.stagedOps.length, 0)

        // promote's compound path: a `Not promoted:` line, and no grant.
        const g = held()
        g.config.tools.settings.protectedTools = ["read"]
        g.ready()
        const result: any = await handlePromote({ client: {}, state: g.state, config: g.config, logger: g.logger,
            sessionId: g.state.sessionId, messages: g.raw, args: [heldRef] } as any)
        assert.ok(result.message.includes(`Not promoted:\n${stepHeldReject(heldRef)}`), result.message)
        assert.equal(g.state.promotedCallIds.has("lateBBB"), false)
    })
})

// ===========================================================================
// T-7 — an extract-distill call that stages nothing fails as an error (C7, stage 3)
// ===========================================================================

/** A nonempty queue to protect (one staged prune) and known call-state fields the refusal must leave or set. */
async function seeded(f: Production) {
    f.ready()
    await f.own("body-author")
    await createPruneTool(f.context).execute({ ids: [f.outputRef("keepAA")] } as any, f.callContext("body-author", "prune-call"))
    assert.equal(f.state.stagedOps.length, 1, "PREMISE: one operation already queued")
    f.state.contextAwareness.lastManagementTimestamp = 12345
    f.state.turnHasUnresolvedManagementRetry = false
    f.state.lastManagementSucceeded = true
    return { queue: [...f.state.stagedOps], snapshot: queueSnapshot(f.state.stagedOps), plan: f.state.planGeneration }
}

/** The queue's content, Maps and null-prototype records included, as comparable text. */
const queueSnapshot = (ops: unknown[]) =>
    JSON.stringify(ops, (_key, value) => (value instanceof Map ? [...value] : value instanceof Set ? [...value] : value))

describe("CP-ctx-087 T-7 — an extract-distill call that stages nothing fails as an error", () => {
    const distillTargets = (f: Production, targets: unknown[]) =>
        createDistillTool(f.context).execute({ targets } as any, f.callContext("body-author", "distill-call"))

    for (const arm of ["identity miss", "hold only"] as const) {
        it(`T-7a (${arm}): rejects with the all-failed text; the queue, plan and timestamp are untouched; the retry flag is set`, async () => {
            const f = arm === "hold only" ? held() : productionFixture()
            const before = await seeded(f)
            const ref = arm === "hold only" ? `${f.ref("execute-author")}-lateBB` : `${f.ref("execute-author")}-nomatch`
            if (arm === "hold only") assert.equal(f.state.toolParameters.has("lateBBB"), false, "PREMISE: the hold kept lateBBB out of the cache")
            const line = arm === "hold only" ? stepHeldReject(ref) : identityReject(ref)
            await assert.rejects(distillTargets(f, [{ id: ref, distillation: "a distillation" }]), (error: any) => {
                assert.equal(error?.message, `Extract-distill failed for all targets:\nFailed: ${line}`)
                return true
            })
            assert.equal(f.state.stagedOps.length, before.queue.length, "the queue is unchanged")
            before.queue.forEach((op, i) => assert.equal(f.state.stagedOps[i], op, "the same operations"))
            assert.equal(queueSnapshot(f.state.stagedOps), before.snapshot, "with the same content")
            assert.equal(f.state.planGeneration, before.plan, "the plan is not recomposed")
            assert.equal(f.state.contextAwareness.lastManagementTimestamp, 12345, "the timestamp is not written")
            assert.equal(f.state.turnHasUnresolvedManagementRetry, true)
            assert.equal(f.state.lastManagementSucceeded, false)
        })
    }

    it("T-7b: a call that stages one target and fails another still completes and lists the failure", async () => {
        const f = productionFixture()
        const before = await seeded(f)
        const miss = `${f.ref("execute-author")}-nomatch`
        let result = ""
        await assert.doesNotReject(async () => {
            result = String(await distillTargets(f, [
                { id: miss, distillation: "a distillation" },
                { id: f.outputRef("bodyBB"), distillation: "A real distillation of this output, with its facts." },
            ]))
        }, "a call that stages a target completes")
        assert.match(result, /^Queued extract-distill for 1 target\(s\):/)
        assert.ok(result.includes(`\nFailed: ${identityReject(miss)}`), result)
        assert.equal(f.state.stagedOps.length, before.queue.length + 1, "the valid target stages beside the earlier work")
        before.queue.forEach((op, i) => assert.equal(f.state.stagedOps[i], op, "earlier queued work stays intact"))
        assert.equal(queueSnapshot(f.state.stagedOps.slice(0, before.queue.length)), before.snapshot, "with its content unchanged")
        assert.ok(f.state.planGeneration > before.plan, "the plan is recomposed")
        assert.notEqual(f.state.contextAwareness.lastManagementTimestamp, 12345)
        assert.equal(f.state.lastManagementSucceeded, true)
        assert.equal(f.state.turnHasUnresolvedManagementRetry, true, "a failed target still asks for a retry")
    })

    // A sibling call in the same response can succeed while this one awaits its policy read (Core runs
    // admitted tools concurrently). Before C7 the all-failed result left that success standing; the
    // throw must too, so C7 changes the call's status and not the Tier-3 sunset. The wrapper stands
    // in for the sibling: the history fetch inside the read sets the latch, before the call fails.
    for (const arm of ["all targets fail", "control: another error after the read"] as const) {
        it(`T-7d (${arm}): a sibling's success during the read ${arm === "all targets fail" ? "survives" : "does not survive"} the failure`, async () => {
            const f = productionFixture()
            await seeded(f)
            const session = f.context.client.session as { messages: (...args: any[]) => Promise<any> }
            const fetch = session.messages
            session.messages = async (...args: any[]) => {
                const response = await fetch.apply(session, args)
                f.state.lastManagementSucceeded = true
                if (arm !== "all targets fail") throw new Error("a fault after the read")
                return response
            }
            f.state.lastManagementSucceeded = false
            await assert.rejects(distillTargets(f, [{ id: `${f.ref("execute-author")}-nomatch`, distillation: "d" }]), (error: any) => {
                assert.match(String(error?.message), arm === "all targets fail" ? /^Extract-distill failed for all targets:/ : /^a fault after the read$/)
                return true
            })
            assert.equal(f.state.lastManagementSucceeded, arm === "all targets fail")
            assert.equal(f.state.turnHasUnresolvedManagementRetry, true)
        })
    }

    it("T-7 structural: the all-failed header is produced only by a throw", () => {
        const source = readFileSync(join(REPO, "lib", "tools", "distill.ts"), "utf8")
        assert.equal(source.split("Extract-distill failed for all targets:").length - 1, 1, "one producer")
        assert.match(source, /if \(!anySuccess\) \{[\s\S]{0,600}?throw new ExtractDistillTotalFailure\(\s*\[\s*"Extract-distill failed for all targets:"/)
    })
})

// ===========================================================================
// T-11 / T-12 — the copy guard and its refusals (C11, C12, C12b)
// ===========================================================================

const OBSERVED = [
    "[this text is a placeholder stub; this call's summary was applied as block b7]\n(b3)",
    "[this text is a placeholder stub; the summary was applied as block b12]",
    "[this text is a placeholder stub; the summary was applied to this range]",
    "[this text is a placeholder stub; this call's distillation was applied]",
]
const VARIANTS = [
    ...OBSERVED,
    "[this text is a placeholder stub;  the summary was applied as block b12]",
    "[this text is a placeholder stub; the summary\nwas applied to this range]",
    "[THIS TEXT IS A PLACEHOLDER STUB; THE SUMMARY WAS APPLIED AS BLOCK B12]",
    "  [this text is a placeholder stub; the summary was applied as block b4] (b1) (b2)\n",
]
const compressArgs = (summary: string): any => ({ topic: "t", content: { startId: "msg0001", endId: "msg0002", summary } })

describe("CP-ctx-087 T-11 — the copy guard also refuses edited placeholders", () => {
    it("T-11a: observed shapes and their whitespace/case variants are refused by both tools; nothing stages for them", async () => {
        for (const value of VARIANTS) {
            assert.ok(isAppliedCallPlaceholder(value), value)
            assert.throws(() => validateCompressArgs(compressArgs(value)), (error: Error) => {
                assert.equal(error.message, COMPRESS_PLACEHOLDER_COPY_REFUSAL)
                return true
            })
            const f = productionFixture()
            f.ready()
            await f.own("body-author")
            const refused = f.outputRef("bodyBB"), both = f.outputRef("keepAA")
            // Both targets refused, so the call fails as an error (C7).
            let result = ""
            await assert.rejects(createDistillTool(f.context).execute({ targets: [
                { id: refused, distillation: value },
                { id: both, extractions: [{ startString: "RAW", endString: "keepAA" }], distillation: value },
            ] } as any, f.callContext("body-author", "distill-call")), (error: any) => {
                result = String(error?.message)
                return true
            })
            assert.ok(result.includes(`Failed: ${DISTILL_PLACEHOLDER_COPY_REFUSAL(refused)}`), result)
            assert.ok(result.includes(`Failed: ${DISTILL_PLACEHOLDER_COPY_REFUSAL(both)}`), result)
            assert.equal(f.state.stagedOps.length, 0, "neither the distillation nor the extractions of a refused target stage")
        }
    })

    it("T-11a: the extract-distill arm — a valid sibling still stages beside a refused edited placeholder", async () => {
        const f = productionFixture()
        f.ready()
        await f.own("body-author")
        const refused = f.outputRef("bodyBB"), sibling = f.outputRef("keepAA")
        const result = String(await createDistillTool(f.context).execute({ targets: [
            { id: refused, distillation: OBSERVED[1] },
            { id: sibling, distillation: "A real distillation of the sibling output, with its facts." },
        ] } as any, f.callContext("body-author", "distill-call")))
        assert.match(result, /^Queued extract-distill for 1 target\(s\):/)
        assert.ok(result.includes(`Failed: ${DISTILL_PLACEHOLDER_COPY_REFUSAL(refused)}`), result)
        assert.equal(f.state.stagedOps.length, 1)
    })

    it("T-11b: confusables, quotations, substantive brackets and carry-only summaries pass the guard", () => {
        const cp = "[this text is a placeholder stub; this call's summary was applied as block b1]"
        const dp = "[this text is a placeholder stub; the distillation was applied to this target]"
        const accepted = [
            `${cp} is a historical marker; actual evidence follows.`,
            `The agent applied as block b7 and retained the evidence. ${dp}`,
            "[Applied as block b1; summary text omitted] is a historical marker; actual evidence follows.",
            `${cp}\nThe range established the producer's identity and its limits.`,
            "The earlier note said [this text is a placeholder stub; the summary was applied] and nothing else.",
            "[Draft] The investigation established the producer's identity.",
            "[this text is a placeholder stub; the CI run failed on the lockfile and the retry passed]",
            "[this text is a placeholder stub; the summary was applied as block b3, then the tests were rerun]",
            "(b3)",
            "(b3)\n(b4)",
        ]
        for (const value of accepted) {
            assert.equal(isAppliedCallPlaceholder(value), false, value)
            assert.doesNotThrow(() => validateCompressArgs(compressArgs(value)), value)
        }
    })

    it("T-11b: a carry-only summary over two blocks stages; one over a single block is refused by the re-wrap guard, not the copy guard", async () => {
        const f = cp077Fixture()
        // b(first) from R1, b(second) from R2, around the ordinary message P.
        findTool(f.raw, "compress-call").state.input = { topic: "CP054 proof", content: {
            startId: f.ref("R1"), endId: f.ref("R1"), summary: SUMMARY }, preserve: [], replace: [] }
        const one: any = await f.compress([], "R1", "R1", false, SUMMARY)
        assert.ok(!one?.isError, JSON.stringify(one))
        await cp077Execute(f)
        await appendCompress(f, "cmp-two", { startId: f.ref("R2"), endId: f.ref("R2"), summary: SUMMARY })
        assert.equal(f.state.stagedOps.length, 1)
        await appendExecute(f, "exe-two")
        assert.equal(f.state.stagedOps.length, 0)
        const [first, second] = activeBlockIds(f)
        assert.ok(first !== undefined && second !== undefined, "FIXTURE GUARD: two blocks")
        const rewrap = await appendCompress(f, "cmp-rewrap", { startId: `b${first}`, endId: `b${first}`, summary: `(b${first})` })
            .then(() => "", (error: any) => String(error?.message))
        assert.ok(rewrap.startsWith(`Compress failed: this would only re-wrap b${first} under a new block ID`), rewrap)
        assert.ok(rewrap.includes(SUFFIX), rewrap)
        assert.equal(f.state.stagedOps.length, 0)
        const carried = await appendCompress(f, "cmp-carry", { startId: `b${first}`, endId: `b${second}`, summary: `(b${first})\n(b${second})` })
            .then(() => "", (error: any) => String(error?.message))
        assert.equal(carried, "", "a carry-only summary over two blocks stages")
        assert.equal(f.state.stagedOps.length, 1)
    })

    it("T-11b: a substantive bracket and a placeholder line followed by a synthesis stage through real compress and extract-distill", async () => {
        const cp = "[this text is a placeholder stub; this call's summary was applied as block b1]"
        const values = [
            "[this text is a placeholder stub; the CI run failed on the lockfile and the retry passed]",
            `${cp}\nThe range established the producer's identity and its limits.`,
        ]
        for (const value of values) {
            const c = cp077Fixture()
            const queued = String(await appendCompress(c, "cmp-confusable", { startId: c.ref("R1"), endId: c.ref("R1"), summary: value }))
            assert.match(queued, /^Queued compress for message range /, queued)
            assert.equal(c.state.stagedOps.length, 1, "the compress staged")
            const d = productionFixture()
            d.ready()
            await d.own("body-author")
            const target = d.outputRef("keepAA")
            const result = String(await createDistillTool(d.context).execute({ targets: [{ id: target, distillation: value }] } as any,
                d.callContext("body-author", "distill-call")))
            assert.match(result, /^Queued extract-distill for 1 target\(s\):/, result)
            assert.ok(!result.includes("Failed:"), result)
            assert.equal(d.state.stagedOps.length, 1, "the extract-distill staged")
        }
    })

    it("T-11c: the four exact forms, old and new, with surrounding whitespace, stay refused", () => {
        for (const value of [
            "  [this text is a placeholder stub; this call's summary was applied as block b9]\n",
            "\t[this text is a placeholder stub; the distillation was applied to this target] ",
            " [Applied as block b9; summary text omitted]\n",
            "[Applied to this target; distillation text omitted]  ",
        ]) assert.ok(isAppliedCallPlaceholder(value), value)
    })
})

/** Append an authored compress call and run it, as a later turn would. */
async function appendCompress(f: ReturnType<typeof cp077Fixture>, id: string, content: { startId: string; endId: string; summary: string }) {
    const created = Math.max(...f.raw.map((m) => m.info.time.created)) + 1
    f.raw.push(message(id, created, [toolPart(id, "compress", "")]))
    Object.assign(f.raw.at(-1)!.info, { sessionID: f.state.sessionId, providerID: IDENTITY.providerId, modelID: IDENTITY.modelId })
    f.ready()
    await f.own(id)
    const args = { topic: "cp087", content, preserve: [], replace: [] }
    findTool(f.raw, id).state.input = structuredClone(args)
    return createCompressTool(f.context).execute(args as any, f.callContext(id, id))
}

describe("CP-ctx-087 T-12 — the copy refusals and the compress suffix", () => {
    it("T-12a: both refusals pinned; no bracket or placeholder wording; CP-ctx-082's opening sentences byte-identical", () => {
        assert.equal(COMPRESS_PLACEHOLDER_COPY_REFUSAL,
            "Compress failed: `content.summary` holds an applied-call placeholder. A placeholder marks an earlier call whose text was applied; it is not a synthesis. `content.summary` stages this call's synthesis of the range, and ICM assigns block IDs when the queue is applied. Write that synthesis in full, including on retries. This call staged nothing and did not change your queue.")
        assert.equal(DISTILL_PLACEHOLDER_COPY_REFUSAL("msg0003-abcdef"),
            "Target msg0003-abcdef not staged: its distillation holds an applied-call placeholder. A placeholder marks an earlier call whose text was applied; it is not a synthesis. `distillation` stages a synthesis of this target, or of what its extractions leave. Write that synthesis in full, including on retries.")
        for (const text of [COMPRESS_PLACEHOLDER_COPY_REFUSAL, DISTILL_PLACEHOLDER_COPY_REFUSAL("msg0003-abcdef")]) {
            assert.ok(!text.includes("["), text)
            assert.ok(!/placeholder stub|Applied as block|text omitted/i.test(text), text)
            assert.ok(!/displays/.test(text), "no claim about how ICM displays applied calls")
        }
        assert.ok(COMPRESS_PLACEHOLDER_COPY_REFUSAL.startsWith("Compress failed: `content.summary` holds an applied-call placeholder. "))
        assert.ok(DISTILL_PLACEHOLDER_COPY_REFUSAL("x").startsWith("Target x not staged: its distillation holds an applied-call placeholder. "))
        assert.ok(!DISTILL_PLACEHOLDER_COPY_REFUSAL("x").includes(SUFFIX), "valid siblings still stage, so no suffix")
    })

    it("T-12b: no compress refusal says `No changes applied`; every suffix site carries the new suffix", () => {
        const compress = readFileSync(join(REPO, "lib", "tools", "compress.ts"), "utf8")
        const utils = readFileSync(join(REPO, "lib", "tools", "compress-utils.ts"), "utf8")
        for (const [name, source] of [["compress.ts", compress], ["compress-utils.ts", utils]] as const)
            assert.equal(source.includes("No changes applied"), false, name)
        // compress.ts: the instruction, empty-range, non-block, ineligible, queued and re-wrap refusals.
        assert.equal(compress.split(SUFFIX).length - 1, 6)
        // compress-utils.ts: three misplaced-field refusals, the copy refusal, the hidden-only interval,
        // the range-resolution fault (CP-ctx-092 C3), the combined-issues frame, its docblock, and CP-ctx-095's
        // malformed carry marker.
        assert.equal(utils.split(SUFFIX).length - 1, 9)
        // Per site: each refusal's own literal carries the suffix after its causes. Every one of these literals is
        // on one line, so the next suffix after the site's opening must follow on that line, outside any comment,
        // with no other refusal (`throw`) in between.
        const site = (name: string, source: string, opening: string) => {
            const at = source.indexOf(opening)
            assert.ok(at >= 0 && source.indexOf(opening, at + 1) < 0, `${name}: one site opens with ${opening}`)
            const end = source.indexOf(SUFFIX, at)
            const between = end > at ? source.slice(at, end) : "\n"
            assert.ok(!/\n|\/\/|\/\*/.test(between), `${name}: ${opening} carries the suffix in its own literal`)
            assert.ok(!/\bthrow\b|new Error\(/.test(between), `${name}: no other refusal between ${opening} and its suffix`)
        }
        for (const opening of [
            "Compress failed: the range covers the instruction you are currently executing",
            "Nothing to compress in range \u2014 every message and tool output is retained",
            "is not a compressed-block ID. Use the canonical form",
            "is not eligible for management. Make it eligible",
            "is already targeted by a queued",
            "Compress failed: this would only re-wrap",
        ]) site("compress.ts", compress, opening)
        for (const opening of [
            "Compress failed: `content.replace` and `content.preserve` are misplaced",
            "Compress failed: `content.replace` is misplaced",
            "Compress failed: `content.preserve` is misplaced",
            "Compress failed: `content.summary` holds an applied-call placeholder",
            "so the range holds nothing to compress",
            "Compress failed: an internal ICM error, not a problem with the IDs you gave",
            'throwCombinedIssues(issues, { prefix: "Compress failed:", suffix:',
            "contains a malformed block carry marker:",
        ]) site("compress-utils.ts", utils, opening)
        // The empty-range step-hold form inserts its sentence after the causes and keeps the literal's suffix.
        assert.ok(compress.includes(`retained by compress protection, user-message protection, a file-pattern or step hold, or \`preserve\`. ${SUFFIX}`))
        assert.ok(compress.includes("and promotion does not lift it.${refusal.slice(causesEnd)}`"))
    })
})
