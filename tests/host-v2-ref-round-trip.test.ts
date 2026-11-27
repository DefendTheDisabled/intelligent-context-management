/** Native A6 §0.0 and CP-ctx-061 §3.1: every compound ref ICM mints for a synchronous output resolves
 * to that output on every ref-taking surface — prune, extract-distill, compress `preserve`,
 * `icm-cmd promote`, and `icm-cmd enumerate` output fed back to each.
 *
 * Producer-faithful: the actual native assembly over the C0 Core fake publishes the refs, and the
 * real tools and commands consume them through the policy view. CallIDs are legal Core
 * `ToolCallID` strings chosen to land in each class of the mint's codomain: region-shaped
 * (`a6_311`, `task_result`, `task_r`), outside both grammar alternatives (`acf_3_`, an
 * uppercase-and-underscore prefix, a digit-led prefix, a short ID that mints as itself) and an
 * ordinary CallID fragment. The expected fragments and grammar classes are literals stated here,
 * not computed by the code under test. Expected verdicts follow the v1 resolver's own contract:
 * concrete lookup first, and genuine misses keep their existing texts. An ambiguous ref is refused on
 * every surface; promotion refuses it in compress `preserve`'s `ambiguous, N candidates` form, even
 * when the admission map holds it. */
import assert from "node:assert/strict"
import { it } from "node:test"
import { handleEnumerate } from "../lib/commands/enumerate"
import { handlePromote } from "../lib/commands/promote"
import { handleQueueClear } from "../lib/commands/queue-clear"
import { classifyCompoundRefFragment } from "../lib/ref-grammar"
import { createCompressTool } from "../lib/tools/compress"
import { createDistillTool } from "../lib/tools/distill"
import { createPruneTool } from "../lib/tools/prune"
import { createSessionState } from "../lib/state"
import { createA3Fixture, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"

const callbackID = "msg_rt_callback", childID = "ses_rt_callback_child"

/** The Native subagent callback shape `host-v2-native-driver-repair.test.ts` uses: a launch, then
 * the synthetic completed return. Its exposed region is `task_result`. */
function appendCallback(h: A3Fixture, body: string) {
    const description = "round trip evidence"
    const launch = tool("call_rt_launch", "Async task started", "subagent", { description })
    Object.assign(launch.state, { metadata: { status: "running", sessionID: childID, notificationID: callbackID } })
    h.append({ id: "msg_rt_launch", type: "assistant", agent: "build", model: h.entry().boundary,
        content: [launch], time: { created: 5000, completed: 5001 }, finish: "tool-calls" })
    h.append({ id: callbackID, type: "synthetic", description,
        text: `<subagent sessionID="${childID}" state="completed" description="${description}">\n${body}\n</subagent>`,
        metadata: { source: "subagent", childID, state: "completed" } })
}

let clock = 2000
function appendOutputs(h: A3Fixture, id: string, calls: readonly string[]) {
    clock += 100
    h.append({ id, type: "assistant", agent: "build", model: h.entry().boundary,
        content: [{ type: "text", text: `working on ${id} `.repeat(20) },
            ...calls.map((call, index) => tool(call, `KEEP-${call}-BEGIN finding KEEP-${call}-END ` + `RAW ${call} `.repeat(120),
                "read", { path: `${id}-${index}.ts` }))],
        time: { created: clock, completed: clock + 1 }, finish: "tool-calls" })
}

/** Open a management phase the way the Native repair tests do, then render it so the phase's
 * address map is built and the observation spine published by the real driver. */
async function render(h: A3Fixture, id: string) {
    const state = h.state()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseActiveLastStep = true
    state.phaseReason = "optimization-checkpoint"
    await h.prepare(id)
    assert.ok(state.observationSpine?.kind === "available", "FIXTURE GUARD: a management render published the spine")
    return state
}

function enumerated(h: A3Fixture, view: "tools" | "regions"): string[] {
    const result = handleEnumerate({ state: h.state(), config: h.config, logger: h.toolContext.logger, args: [view] })
    assert.equal(result.success, true, result.message)
    return result.message.split("\n").filter((line) => /^msg\d{4,}-/.test(line)).map((line) => line.split("  ")[0])
}

/** A call expected to stage: its refusal is an assertion failure naming the cause, not a stray throw. */
const staged = <T>(call: Promise<T>): Promise<T> =>
    call.catch((error: any) => assert.fail(`expected staging, got refusal: ${String(error?.message ?? error)}`))

async function rawMessages(h: A3Fixture) {
    return (await h.services.toolBridge.readPolicyView(h.sid)).rawMessages
}

async function promote(h: A3Fixture, args: string[]) {
    const result = await handlePromote({ client: {}, state: h.state(), config: h.config, logger: h.toolContext.logger,
        sessionId: h.sid, messages: await rawMessages(h), args } as any)
    return result.message
}

async function clearQueue(h: A3Fixture) {
    handleQueueClear(h.state(), [], h.toolContext.logger, await rawMessages(h), h.config)
    assert.equal(h.state().stagedOps.length, 0, "FIXTURE GUARD: queue cleared between surfaces")
}

const stagedToolCalls = (state: any, toolName: string): string[] =>
    state.stagedOps.filter((op: any) => op.tool === toolName).flatMap((op: any) =>
        op.callIDs ?? (op.callID ? [op.callID] : []))

const stagedRegionRefs = (state: any, toolName: string): string[] =>
    state.stagedOps.filter((op: any) => op.tool === toolName).flatMap((op: any) =>
        [...(op.regions ?? []), ...(op.region ? [op.region] : [])].map((region: any) => region.ref))

// ------------------------------------------------------------------------------------------------
// The A6 reproduction: three genuine reads whose CallIDs mint region-shaped `a6_311` refs.
// ------------------------------------------------------------------------------------------------

it("Native A6 ref dispatch: extract-distill, compress and prune of published `a6_311` refs all stage and apply", async () => {
    const h = await createA3Fixture({ mode: "compact", carrier: "refuse" })
    try {
        await h.prepare("msg_a6_warm")
        appendOutputs(h, "msg_a6_five", ["call_a6_31141d76_5"])
        appendOutputs(h, "msg_a6_six", ["call_a6_31141d76_6"])
        appendOutputs(h, "msg_a6_seven", ["call_a6_31141d76_7"])
        const state = await render(h, "msg_a6_render")
        const refs = ["msg_a6_five", "msg_a6_six", "msg_a6_seven"].map((id) => `${state.messageRefs.byRawId.get(id)}-a6_311`)
        assert.deepEqual(enumerated(h, "tools").filter((ref) => ref.endsWith("-a6_311")), refs, "enumerate publishes the three A6 refs")
        for (const [ref, call] of refs.map((ref, index) => [ref, `call_a6_31141d76_${index + 5}`])) {
            assert.equal(state.manageableIdMap.get(ref), call, `admission maps ${ref} to its own output`)
        }
        assert.equal(classifyCompoundRefFragment("a6_311"), "region", "PREMISE: the published fragment is region-shaped")

        const authored = async (name: string, args: any, run: (id: string, call: string) => Promise<unknown>) => {
            const id = `msg_a6_${name}`, call = `call_a6_author_${name}`
            await h.prepare(id)
            h.append({ id, type: "assistant", agent: "build", model: h.entry().boundary,
                content: [tool(call, "queued", name, args)], time: { created: (clock += 100), completed: clock + 1 }, finish: "tool-calls" })
            return String(await run(id, call))
        }
        const distillArgs = { targets: [{ id: refs[0], extractions: [{ startString: "KEEP-call_a6_31141d76_5-BEGIN", endString: "KEEP-call_a6_31141d76_5-END" }],
            distillation: "A6 FIVE DISTILLED PRODUCT" }] }
        assert.match(await authored("extract-distill", distillArgs, (id, call) =>
            staged(createDistillTool(h.toolContext).execute(distillArgs, h.invocation(id, call)))), /^Queued extract-distill for 1 target/)
        const sixRef = state.messageRefs.byRawId.get("msg_a6_six")!
        const compressArgs = { topic: "A6 six", content: { startId: sixRef, endId: sixRef, summary: "A6 SIX COMPRESSED SUMMARY" } }
        assert.match(await authored("compress", compressArgs, (id, call) =>
            staged(createCompressTool(h.toolContext).execute(compressArgs, h.invocation(id, call)))), /Queued/)
        const pruneArgs = { ids: [refs[2]] }
        assert.match(await authored("prune", pruneArgs, (id, call) =>
            staged(createPruneTool(h.toolContext).execute(pruneArgs, h.invocation(id, call)))), /^Queued prune for 1 target/)
        assert.deepEqual(state.stagedOps.map((op: any) => op.tool), ["extract-distill", "compress", "prune"], "all three decisions staged")
        assert.deepEqual(stagedToolCalls(state, "prune"), ["call_a6_31141d76_7"])

        assert.match(String(await h.execute()), /Executed: 3 op/, "execute applies the three staged operations")
        const after = JSON.stringify((await h.prepare("msg_a6_after")).request)
        assert.ok(after.includes("A6 FIVE DISTILLED PRODUCT"), "the distill product is presented")
        assert.ok(after.includes("KEEP-call_a6_31141d76_5-BEGIN finding KEEP-call_a6_31141d76_5-END"), "the extracted span is kept")
        assert.equal(after.includes("RAW call_a6_31141d76_5"), false, "the distilled remainder is gone from the wire")
        assert.ok(after.includes("A6 SIX COMPRESSED SUMMARY"), "the compress product is presented")
        assert.equal(after.includes("RAW call_a6_31141d76_7"), false, "the pruned body is gone from the wire")
        assert.equal(after.includes("RAW call_a6_31141d76_6"), false, "the compressed source is gone from the wire")
    } finally { await h.close() }
})

// ------------------------------------------------------------------------------------------------
// The round-trip invariant over every surface.
// ------------------------------------------------------------------------------------------------

/** [message, CallID, expected minted fragment, its grammar class]. */
const OUTPUTS = [
    ["msg_rt_pair", "call_a6_31141d77_1", "a6_31141d77_1", "region"],
    ["msg_rt_pair", "call_a6_31141d77_2", "a6_31141d77_2", "region"],
    ["msg_rt_witness", "toolu_task_result", "task_result", "region"],
    ["msg_rt_witness", "toolu_task_resultX", "task_resultX", null],
    ["msg_rt_taskr", "toolu_task_resultXXXX", "task_r", "region"],
    ["msg_rt_acf", "call_acf_3_0", "acf_3_", null],
    ["msg_rt_vertex", "toolu_vrtx_01AbC111", "vrtx_01AbC", null],
    ["msg_rt_vertex", "toolu_vrtx_01AbD222", "vrtx_01AbD", null],
    ["msg_rt_short", "call_ab", "ab", null],
    ["msg_rt_digit", "call_0_d2f3c5a1-77", "0_d2f3", null],
    ["msg_rt_plain", "toolu_01NFqKabcdefghij", "01NFqK", "call-id"],
    // Real route shapes: v2 Core's Gemini fallback (`gemini.ts:789`, `tool_` + 32 hex, so every
    // such output is region-shaped); a DeepSeek ID logged live here on 2026-10-13; single Vertex Claude.
    ["msg_rt_gemini", "tool_3f2a9c1e0b7d4e5f8a6b2c9d0e1f2a3b", "tool_3", "region"],
    ["msg_rt_deepseek", "call_00_jcu5s6pqy3w80awvbi3s52ur", "00_jcu", null],
    ["msg_rt_vertex1", "toolu_vrtx_01J2abcDEFghiJKLmnoPQRst", "vrtx_0", "region"],
] as const
const MESSAGES = [...new Set(OUTPUTS.map(([message]) => message))]

async function roundTripFixture(change?: (config: any) => void) {
    const h = await createA3Fixture({ carrier: "allow", change })
    await h.prepare("msg_rt_warm")
    for (const message of MESSAGES) {
        appendOutputs(h, message, OUTPUTS.filter(([id]) => id === message).map(([, call]) => call))
    }
    // An unpreserved message, so a range that preserves every output still has something to fold.
    appendOutputs(h, "msg_rt_filler", [])
    appendCallback(h, "callback return body ".repeat(300))
    const state = await render(h, "msg_rt_render")
    const ref = (message: string, fragment: string) => `${state.messageRefs.byRawId.get(message)}-${fragment}`
    const published = OUTPUTS.map(([message, call, fragment]) => ({ call, ref: ref(message, fragment) }))
    const region = ref(callbackID, "task_result")
    return { h, state, ref, published, region }
}

it("round trip: enumerate publishes exactly the minted refs, each in its stated grammar class", async () => {
    const { h, state, published, region } = await roundTripFixture()
    try {
        for (const [, , fragment, kind] of OUTPUTS) {
            assert.equal(classifyCompoundRefFragment(fragment), kind, `PREMISE: ${fragment} exercises the ${kind} class`)
        }
        const tools = enumerated(h, "tools")
        for (const { call, ref } of published) {
            assert.ok(tools.includes(ref), `enumerate publishes ${ref}`)
            assert.equal(state.manageableIdMap.get(ref), call, `admission and enumeration agree on ${ref}`)
        }
        assert.deepEqual(enumerated(h, "regions"), [region], "the real callback region is published beside them")
    } finally { await h.close() }
})

it("round trip: prune stages every published output ref, and a real region ref in the same call", async () => {
    const { h, state, published, region } = await roundTripFixture()
    try {
        const result = String(await staged(createPruneTool(h.toolContext).execute({ ids: [...published.map(({ ref }) => ref), region] },
            h.invocation("msg_rt_render", "call_rt_prune"))))
        assert.doesNotMatch(result, /Failed|Skipped|not a recognized/, result)
        assert.deepEqual(stagedToolCalls(state, "prune").sort(), published.map(({ call }) => call).sort())
        assert.deepEqual(stagedRegionRefs(state, "prune"), [region], "the region still takes the region lane")
    } finally { await h.close() }
})

it("round trip: extract-distill stages every published output ref, and a real region ref in the same call", async () => {
    const { h, state, published, region } = await roundTripFixture()
    try {
        const targets = [...published.map(({ ref }) => ref), region].map((id) => ({ id, distillation: `distilled ${id}` }))
        const result = String(await staged(createDistillTool(h.toolContext).execute({ targets }, h.invocation("msg_rt_render", "call_rt_distill"))))
        assert.doesNotMatch(result, /Failed|not a recognized/, result)
        assert.deepEqual(stagedToolCalls(state, "extract-distill").sort(), published.map(({ call }) => call).sort())
        assert.deepEqual(stagedRegionRefs(state, "extract-distill"), [region])
    } finally { await h.close() }
})

it("round trip: compress `preserve` resolves every published output ref to its own CallID", async () => {
    const { h, state, published } = await roundTripFixture()
    try {
        const startId = state.messageRefs.byRawId.get(MESSAGES[0])!, endId = state.messageRefs.byRawId.get("msg_rt_filler")!
        await staged(createCompressTool(h.toolContext).execute({ topic: "round trip", content: { startId, endId, summary: "ROUND TRIP SUMMARY" },
            preserve: published.map(({ ref }) => ref) }, h.invocation("msg_rt_render", "call_rt_compress")))
        const [operation] = state.stagedOps.filter((op: any) => op.tool === "compress") as any[]
        assert.ok(operation, "compress staged")
        assert.deepEqual([...operation.preserveCallIds].sort(), published.map(({ call }) => call).sort())
        assert.deepEqual(operation.preserveRefLabels.map((label: any) => [label.ref, label.callID]),
            published.map(({ ref, call }) => [ref, call]), "each label pairs the submitted ref with its own output")
    } finally { await h.close() }
})

it("round trip: promote resolves every published ref; with S=[] each is already eligible under its own ref", async () => {
    const { h, published } = await roundTripFixture()
    try {
        const message = await promote(h, published.map(({ ref }) => ref))
        for (const { ref } of published) assert.ok(message.includes(`${ref}: already eligible`), `${ref} in:\n${message}`)
        assert.doesNotMatch(message, /invalid ref format|no matching tool part/, message)
    } finally { await h.close() }
})

it("round trip under S=[read]: body tools refuse before promotion, promote grants each ref's own output, then prune stages", async () => {
    const { h, state, published } = await roundTripFixture((config) => { config.tools.settings.protectedTools = ["read"] })
    try {
        const tools = enumerated(h, "tools")
        for (const { ref } of published) assert.ok(tools.includes(ref), `enumerate still publishes protected ${ref}`)
        assert.equal(published.some(({ ref }) => state.manageableIdMap.has(ref)), false, "PREMISE: S keeps them out of admission")
        await assert.rejects(() => createPruneTool(h.toolContext).execute({ ids: published.map(({ ref }) => ref) },
            h.invocation("msg_rt_render", "call_rt_refused")), (error: any) => {
            const text = String(error?.message)
            for (const { ref } of published) assert.ok(text.includes(`Failed: ${ref}: no matching tool output.`), `${ref} in:\n${text}`)
            assert.doesNotMatch(text, /async task return/, "a protected output is never misreported as a region")
            return true
        })
        assert.equal(state.stagedOps.length, 0)

        const message = await promote(h, published.map(({ ref }) => ref))
        assert.match(message, /^Promoted for management:/, message)
        for (const { ref, call } of published) {
            assert.ok(message.includes(`${ref}  read`), `${ref} promoted in:\n${message}`)
            assert.ok(state.promotedCallIds.has(call), `grant keyed on ${call}`)
            assert.equal(state.manageableIdMap.get(ref), call)
        }
        await staged(createPruneTool(h.toolContext).execute({ ids: published.map(({ ref }) => ref) }, h.invocation("msg_rt_render", "call_rt_granted")))
        assert.deepEqual(stagedToolCalls(state, "prune").sort(), published.map(({ call }) => call).sort())
    } finally { await h.close() }
})

it("round trip: an ambiguous region-shaped fragment stays an output question on every surface", async () => {
    const { h, state, ref } = await roundTripFixture()
    try {
        const ambiguous = ref("msg_rt_pair", "a6_311")
        assert.equal(classifyCompoundRefFragment("a6_311"), "region", "PREMISE: region-shaped")
        await assert.rejects(() => createPruneTool(h.toolContext).execute({ ids: [ambiguous] }, h.invocation("msg_rt_render", "call_rt_amb_p")),
            (error: any) => { assert.match(String(error?.message), new RegExp(`Failed: ${ambiguous}: no matching tool output\\.$`)); return true })
        // CP-ctx-087 C7: extract-distill's all-target failure throws, as prune's does.
        let distilled = ""
        await assert.rejects(() => createDistillTool(h.toolContext).execute({ targets: [{ id: ambiguous, distillation: "x" }] },
            h.invocation("msg_rt_render", "call_rt_amb_d")), (error: any) => { distilled = String(error?.message); return true })
        assert.match(distilled, new RegExp(`${ambiguous}: no matching tool output\\.`), distilled)
        assert.doesNotMatch(distilled, /async task return/, distilled)
        assert.equal(state.stagedOps.length, 0, "an ambiguous ref stages nothing")
        const startId = state.messageRefs.byRawId.get("msg_rt_pair")!
        await assert.rejects(() => createCompressTool(h.toolContext).execute({ topic: "ambiguous", content: { startId, endId: startId,
            summary: "s" }, preserve: [ambiguous] }, h.invocation("msg_rt_render", "call_rt_amb_c")),
            (error: any) => { assert.equal(error?.message, `preserve ref ${ambiguous}: ambiguous, 2 candidates`); return true })
        // No sibling minted `a6_311`, so the refusal names no ref.
        const promoted = await promote(h, [ambiguous])
        assert.ok(promoted.includes(`${ambiguous}: ambiguous, 2 candidates.`), promoted)
    } finally { await h.close() }
})

it("round trip: genuine misses keep their existing texts", async () => {
    const { h, state, ref, region } = await roundTripFixture()
    try {
        const regionShapedMiss = ref("msg_rt_pair", "zz_999"), outsideBothMiss = ref("msg_rt_acf", "acf_9_")
        const callIdMiss = ref("msg_rt_plain", "zzzzzz"), wrongTag = region.replace("task_result", "task_error")
        const pruned = await createPruneTool(h.toolContext).execute({ ids: [regionShapedMiss, outsideBothMiss, callIdMiss, wrongTag] },
            h.invocation("msg_rt_render", "call_rt_miss")).then(() => "", (error: any) => String(error?.message))
        assert.ok(pruned.includes(`Failed: ${regionShapedMiss}: this message is not a recognized async task return.`), pruned)
        assert.ok(pruned.includes(`Failed: ${outsideBothMiss}: no matching tool output.`), pruned)
        assert.ok(pruned.includes(`Failed: ${callIdMiss}: no matching tool output.`), pruned)
        assert.ok(pruned.includes(`Failed: ${wrongTag}: this callback exposes no region named "task_error"`), pruned)
        assert.equal(state.stagedOps.length, 0)
        const startId = state.messageRefs.byRawId.get("msg_rt_acf")!
        await assert.rejects(() => createCompressTool(h.toolContext).execute({ topic: "miss", content: { startId, endId: startId, summary: "s" },
            preserve: [outsideBothMiss] }, h.invocation("msg_rt_render", "call_rt_miss_c")), (error: any) => {
            assert.equal(error?.message, `preserve ref ${outsideBothMiss}: not a valid message ref or synchronous tool-output compound ref`)
            return true
        })
        assert.ok((await promote(h, [outsideBothMiss])).includes(`${outsideBothMiss}: invalid ref format`))
        await clearQueue(h)
    } finally { await h.close() }
})

it("round trip: identical stripped forms publish one ref for two outputs, and every body tool refuses it as ambiguous", async () => {
    const h = await createA3Fixture({ carrier: "allow" })
    try {
        await h.prepare("msg_rt_warm")
        appendOutputs(h, "msg_rt_twins", ["toolu_task_result", "call_task_result"])
        const state = await render(h, "msg_rt_render")
        const ref = `${state.messageRefs.byRawId.get("msg_rt_twins")}-task_result`
        assert.ok(["toolu_task_result", "call_task_result"].includes(state.manageableIdMap.get(ref)!),
            "PREMISE: the actual admission keeps ONE binding for the shared fragment")
        assert.equal(enumerated(h, "tools").filter((published) => published === ref).length, 2,
            "PREMISE: enumerate publishes the same ref for both outputs")
        await assert.rejects(() => createPruneTool(h.toolContext).execute({ ids: [ref] }, h.invocation("msg_rt_render", "call_rt_twin_p")),
            (error: any) => { assert.match(String(error?.message), new RegExp(`failed for all targets:\\nFailed: ${ref}: no matching tool output\\.$`)); return true })
        let distilled = ""
        await assert.rejects(() => createDistillTool(h.toolContext).execute({ targets: [{ id: ref, distillation: "x" }] },
            h.invocation("msg_rt_render", "call_rt_twin_d")), (error: any) => { distilled = String(error?.message); return true })
        assert.match(distilled, new RegExp(`${ref}: no matching tool output\\.`), distilled)
        assert.equal(state.stagedOps.length, 0, "the surviving admission binding does not choose a winner")
        const startId = state.messageRefs.byRawId.get("msg_rt_twins")!
        await assert.rejects(() => createCompressTool(h.toolContext).execute({ topic: "twins", content: { startId, endId: startId,
            summary: "s" }, preserve: [ref] }, h.invocation("msg_rt_render", "call_rt_twin_c")),
            (error: any) => { assert.equal(error?.message, `preserve ref ${ref}: ambiguous, 2 candidates`); return true })
        // Promotion refuses it too although the admission map holds it: no "already eligible" for an
        // arbitrary twin, and no ref named, because two outputs minted the fragment.
        const promoted = await promote(h, [ref])
        assert.ok(promoted.includes(`${ref}: ambiguous, 2 candidates.`), promoted)
        assert.doesNotMatch(promoted, /already eligible|names the output/, promoted)
        assert.equal(state.promotedCallIds.size, 0)
    } finally { await h.close() }
})

it("round trip: whole-message promotion grants every twin, under each protection that makes them promotable", async () => {
    // Twins share one minted ref, which compound-ref promotion refuses as ambiguous. Each twin's raw
    // CallID also resolves uniquely, but agents do not see raw CallIDs, so promoting the message is
    // the route that needs none. Each expansion step must grant the occurrence it was handed, not
    // whichever twin the admission map's one binding names.
    const TWINS = ["toolu_task_result", "call_task_result"]
    const settings: Array<[string, (config: any) => void]> = [
        ["S=[read]", (config) => { config.tools.settings.protectedTools = ["read"] }],
        ["C=[read]", (config) => { config.tools.compress.protectedTools = ["read"] }],
        ["S=C=[read]", (config) => { config.tools.settings.protectedTools = ["read"]; config.tools.compress.protectedTools = ["read"] }],
    ]
    for (const [label, change] of settings) {
        const h = await createA3Fixture({ carrier: "allow", change })
        try {
            await h.prepare("msg_rt_warm")
            appendOutputs(h, "msg_rt_twins", TWINS)
            const state = await render(h, "msg_rt_render")
            const messageRef = state.messageRefs.byRawId.get("msg_rt_twins")!
            const message = await promote(h, [messageRef])
            for (const call of TWINS) {
                assert.equal(state.promotedCallIds.has(call), true, `${label}: ${call} granted\n${message}`)
            }
            assert.doesNotMatch(message, /already promoted/, `${label}: no twin is answered for the other\n${message}`)
            assert.equal(message.split("\n").filter((line) => line.startsWith(`${messageRef}-task_result  read`)).length, 2,
                `${label}: one grant line per twin\n${message}`)
        } finally { await h.close() }
    }
})

it("round trip: whole-message promotion of a single protected output is unchanged", async () => {
    const { h, state, ref } = await roundTripFixture((config) => { config.tools.settings.protectedTools = ["read"] })
    try {
        const minted = ref("msg_rt_plain", "01NFqK")
        const message = await promote(h, [minted.slice(0, minted.indexOf("-"))])
        assert.match(message, /^Promoted for management:/, message)
        assert.ok(message.includes(`${minted}  read`), message)
        assert.equal(state.promotedCallIds.has("toolu_01NFqKabcdefghij"), true)
        assert.equal(state.manageableIdMap.get(minted), "toolu_01NFqKabcdefghij")
    } finally { await h.close() }
})

// ------------------------------------------------------------------------------------------------
// The exact-raw capture: a doubly-prefixed CallID mints a fragment that is a sibling's whole raw
// CallID. Before the capture rule, compress `preserve` and an unmapped promote named the SIBLING.
// ------------------------------------------------------------------------------------------------

const COLLIDE = ["call_call_abcdef111", "call_abcdef", "call_call_abcdeg222"] as const

async function collisionFixture(change?: (config: any) => void) {
    const h = await createA3Fixture({ carrier: "allow", change })
    await h.prepare("msg_rt_warm")
    appendOutputs(h, "msg_rt_collide", COLLIDE)
    appendOutputs(h, "msg_rt_filler", [])
    const state = await render(h, "msg_rt_render")
    const at = (fragment: string) => `${state.messageRefs.byRawId.get("msg_rt_collide")}-${fragment}`
    // [ref ICM publishes, the CallID that minted it]; literals, not computed by the code under test.
    const captured = at("call_abcdef"), others = [[at("abcdef"), COLLIDE[1]], [at("call_abcdeg"), COLLIDE[2]]] as const
    return { h, state, at, captured, others }
}

it("round trip: a captured minted ref is refused by `preserve` and the body tools; it never names the sibling whose raw CallID it spells", async () => {
    const { h, state, captured, others } = await collisionFixture()
    try {
        const tools = enumerated(h, "tools")
        for (const ref of [captured, ...others.map(([ref]) => ref)]) assert.ok(tools.includes(ref), `PREMISE: enumerate publishes ${ref}`)
        assert.equal(state.manageableIdMap.get(captured), COLLIDE[0], "PREMISE: admission binds the captured ref to its mint owner")

        await assert.rejects(() => createPruneTool(h.toolContext).execute({ ids: [captured] }, h.invocation("msg_rt_render", "call_rt_cap_p")),
            (error: any) => { assert.match(String(error?.message), new RegExp(`Failed: ${captured}: no matching tool output\\.$`)); return true })
        let distilled = ""
        await assert.rejects(() => createDistillTool(h.toolContext).execute({ targets: [{ id: captured, distillation: "x" }] },
            h.invocation("msg_rt_render", "call_rt_cap_d")), (error: any) => { distilled = String(error?.message); return true })
        assert.match(distilled, new RegExp(`${captured}: no matching tool output\\.`), distilled)
        assert.equal(state.stagedOps.length, 0, "the captured ref stages nothing on the body tools")
        const startId = state.messageRefs.byRawId.get("msg_rt_collide")!, endId = state.messageRefs.byRawId.get("msg_rt_filler")!
        await assert.rejects(() => createCompressTool(h.toolContext).execute({ topic: "capture", content: { startId, endId, summary: "s" },
            preserve: [captured] }, h.invocation("msg_rt_render", "call_rt_cap_c")),
            (error: any) => { assert.equal(error?.message, `preserve ref ${captured}: ambiguous, 2 candidates`); return true })

        // The message's other refs, and every surface's ordinary work on them, are untouched.
        await staged(createCompressTool(h.toolContext).execute({ topic: "others", content: { startId, endId, summary: "s" },
            preserve: others.map(([ref]) => ref) }, h.invocation("msg_rt_render", "call_rt_cap_c2")))
        const [operation] = state.stagedOps.filter((op: any) => op.tool === "compress") as any[]
        assert.deepEqual([...operation.preserveCallIds].sort(), others.map(([, call]) => call).sort())
        await clearQueue(h)
        await staged(createPruneTool(h.toolContext).execute({ ids: others.map(([ref]) => ref) }, h.invocation("msg_rt_render", "call_rt_cap_p2")))
        assert.deepEqual(stagedToolCalls(state, "prune").sort(), others.map(([, call]) => call).sort())
    } finally { await h.close() }
})

it("round trip under S=[read]: promote refuses the captured ref without granting the sibling; one more character reaches its owner", async () => {
    const { h, state, at, captured, others } = await collisionFixture((config) => { config.tools.settings.protectedTools = ["read"] })
    try {
        assert.equal(state.manageableIdMap.has(captured), false, "PREMISE: S keeps the outputs out of admission, so promote reads identity")
        const refused = await promote(h, [captured])
        assert.ok(refused.includes(`${captured}: ambiguous, 2 candidates; ${at("call_abcdef1")} names the output listed under that ref.`), refused)
        assert.equal(state.manageableIdMap.has(captured), false, "no binding was made")
        assert.equal(state.promotedCallIds.has(COLLIDE[1]), false, "the sibling whose raw CallID the ref spells was NOT granted")
        assert.equal(state.promotedCallIds.has(COLLIDE[0]), false)

        const granted = await promote(h, others.map(([ref]) => ref))
        for (const [ref, call] of others) {
            assert.ok(granted.includes(`${ref}  read`), `${ref} promoted in:\n${granted}`)
            assert.equal(state.manageableIdMap.get(ref), call)
        }
        const longer = at("call_abcdef1")
        const owner = await promote(h, [longer])
        assert.ok(owner.includes(`${longer}  read`), owner)
        assert.equal(state.manageableIdMap.get(longer), COLLIDE[0], "the longer fragment names the captured ref's own output")
        await staged(createPruneTool(h.toolContext).execute({ ids: [longer] }, h.invocation("msg_rt_render", "call_rt_cap_owner")))
        assert.deepEqual(stagedToolCalls(state, "prune"), [COLLIDE[0]])
    } finally { await h.close() }
})

it("round trip under S=[]: promoting the longer ref makes it the body tools' route to the captured output", async () => {
    const { h, state, at, captured } = await collisionFixture()
    try {
        assert.equal(state.manageableIdMap.get(captured), COLLIDE[0], "PREMISE: admitted, under the captured key only")
        const longer = at("call_abcdef1")
        // The mapped captured key is refused, and the refusal names the ref the agent then uses.
        const pointed = await promote(h, [captured])
        assert.ok(pointed.includes(`${captured}: ambiguous, 2 candidates; ${longer} names the output listed under that ref.`), pointed)
        assert.equal(state.manageableIdMap.has(longer), false, "a refusal admits nothing")
        const declined = await promote(h, [longer])
        assert.ok(declined.includes(`${longer}: already eligible`), `the decline names the ref that works:\n${declined}`)
        assert.equal(state.manageableIdMap.get(longer), COLLIDE[0])
        assert.equal(state.promotedCallIds.size, 0, "no protection grant: nothing was protected")
        await staged(createPruneTool(h.toolContext).execute({ ids: [longer] }, h.invocation("msg_rt_render", "call_rt_cap_alias_p")))
        assert.deepEqual(stagedToolCalls(state, "prune"), [COLLIDE[0]])
        await clearQueue(h)
        await staged(createDistillTool(h.toolContext).execute({ targets: [{ id: longer, distillation: "kept" }] },
            h.invocation("msg_rt_render", "call_rt_cap_alias_d")))
        assert.deepEqual(stagedToolCalls(state, "extract-distill"), [COLLIDE[0]])
        // Later promotions report the working ref, never the captured key, and add no further alias.
        const again = await promote(h, [longer])
        assert.ok(again.includes(`${longer}: already eligible`), again)
        const another = at("call_abcdef11")
        const viaAnother = await promote(h, [another])
        assert.ok(viaAnother.includes(`${longer}: already eligible`), `the existing working ref is the handle:\n${viaAnother}`)
        assert.equal(state.manageableIdMap.has(another), false, "no alias beyond the one the output needed")
        assert.ok(!`${again}\n${viaAnother}`.includes(`${captured}:`), "the captured key is never handed back")
    } finally { await h.close() }
})

it("round trip under S=[read]: after message-scale promotion, the longer ref still becomes the captured output's route", async () => {
    const { h, state, at, captured } = await collisionFixture((config) => { config.tools.settings.protectedTools = ["read"] })
    try {
        const messageRef = captured.slice(0, captured.indexOf("-"))
        const whole = await promote(h, [messageRef])
        assert.match(whole, /^Promoted for management:/, whole)
        assert.equal(state.promotedCallIds.has(COLLIDE[0]), true, "PREMISE: message promotion granted the captured output")
        const longer = at("call_abcdef1")
        const again = await promote(h, [longer])
        assert.ok(again.includes(`${longer}: already promoted`), again)
        assert.equal(state.manageableIdMap.get(longer), COLLIDE[0], "the duplicate grant still admits the unique ref")
        await staged(createPruneTool(h.toolContext).execute({ ids: [longer] }, h.invocation("msg_rt_render", "call_rt_cap_after_msg")))
        assert.deepEqual(stagedToolCalls(state, "prune"), [COLLIDE[0]])
    } finally { await h.close() }
})

it("round trip: an ordinary output promoted by a longer typed ref still declines under its minted ref, adding no alias", async () => {
    const { h, state, ref } = await roundTripFixture()
    try {
        const minted = ref("msg_rt_plain", "01NFqK"), typed = ref("msg_rt_plain", "01NFqKab")
        assert.equal(state.manageableIdMap.get(minted), "toolu_01NFqKabcdefghij", "PREMISE: the minted key names the output")
        const declined = await promote(h, [typed])
        assert.ok(declined.includes(`${minted}: already eligible`), `CP-ctx-054's decline names the minted ref:\n${declined}`)
        assert.equal(state.manageableIdMap.has(typed), false, "an output whose own key resolves gains no alias")
    } finally { await h.close() }
})

it("round trip: promotion refuses the captured key though the admission map holds it, and its named ref is granted", async () => {
    // Compress protection alone: the outputs are admitted, and promoting one mints a grant.
    const { h, state, at, captured } = await collisionFixture((config) => { config.tools.compress.protectedTools = ["read"] })
    try {
        assert.equal(state.manageableIdMap.get(captured), COLLIDE[0], "PREMISE: admitted under the captured key")
        const longer = at("call_abcdef1")
        const refused = await promote(h, [captured])
        assert.ok(refused.includes(`${captured}: ambiguous, 2 candidates; ${longer} names the output listed under that ref.`), refused)
        assert.equal(state.promotedCallIds.size, 0, "the map's binding grants nothing for an ambiguous ref")
        const granted = await promote(h, [longer])
        assert.ok(granted.includes(`${longer}  read`), granted)
        assert.equal(state.promotedCallIds.has(COLLIDE[0]), true, "the named ref reaches the output listed under the captured key")
        assert.equal(state.promotedCallIds.has(COLLIDE[1]), false, "the sibling whose raw CallID the key spells is never granted")
    } finally { await h.close() }
})

it("compress: an opaque ref's parent gate runs before any output lookup, so a minted ref and a miss read alike", async () => {
    const { h, state, ref } = await roundTripFixture()
    try {
        const startId = state.messageRefs.byRawId.get("msg_rt_plain")!
        for (const opaque of [ref("msg_rt_acf", "acf_3_"), ref("msg_rt_acf", "acf_9_")]) {
            await assert.rejects(() => createCompressTool(h.toolContext).execute({ topic: "gate", content: { startId, endId: startId,
                summary: "s" }, preserve: [opaque] }, h.invocation("msg_rt_render", "call_rt_gate")),
                // CP-ctx-087 C1: the parent lies outside the single-message range, and both refs
                // still read alike, now with the range body.
                (error: any) => {
                    assert.equal(error?.message, `preserve ref ${opaque}: its message is outside the range ${startId}..${startId}`)
                    return true
                })
        }
        assert.equal(state.stagedOps.length, 0)
    } finally { await h.close() }
})

// ------------------------------------------------------------------------------------------------
// The user-message hold must see through the same identity, not the grammar.
// ------------------------------------------------------------------------------------------------

it("promote: a grammar-unclassifiable ref to a tool output inside a user message is still refused by the user-message hold", async () => {
    const call = "call_acf_3_0", ref = "msg0001-acf_3_"
    assert.equal(classifyCompoundRefFragment("acf_3_"), null, "PREMISE: outside both grammar alternatives")
    const state: any = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.messageRefs.byRef.set("msg0001", "u2"); state.messageRefs.byRawId.set("u2", "msg0001")
    state.toolParameters.set(call, { tool: "read", parameters: { filePath: "target.txt" }, status: "completed", step: 0, tokenCount: 200 })
    const messages = [
        { info: { id: "u1", sessionID: "ses_rt_user", role: "user", time: { created: 100 } }, parts: [{ type: "text", text: "go" }] },
        { info: { id: "u2", sessionID: "ses_rt_user", role: "user", time: { created: 200 } }, parts: [{ type: "tool", id: "prt_u2", callID: call,
            tool: "read", messageID: "u2", sessionID: "ses_rt_user", state: { status: "completed", input: { filePath: "target.txt" },
                output: "user-container output", time: { start: 200, end: 201 } } }] },
    ]
    const config: any = (await import("../lib/config")).deepCloneConfig((await import("../lib/config")).defaultConfig)
    config.tools.settings.protectedTools = ["read"]
    config.protectedUserMessages = true
    const result = await handlePromote({ client: {}, state, config, logger: { info() {}, debug() {}, warn() {}, error() {} },
        sessionId: "ses_rt_user", messages, args: [ref] } as any)
    assert.equal(result.message, `Not promoted:\n${ref}: a tool output inside a user message — not promotable. \`icm-cmd promote msg0001\` promotes the message itself.`)
    assert.equal(state.promotedCallIds.has(call), false)
})
