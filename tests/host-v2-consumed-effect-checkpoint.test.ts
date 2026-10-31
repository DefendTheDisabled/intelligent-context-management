/**
 * Consumed-effect regression for the C7 record builder (CP-ctx-074 M1b).
 *
 * P compresses around a held parent (preserve c_hold), inducing a prune of c_body: a Core replace linked to
 * P's unit. U consumes P. CP-097 v0.20 makes P's surviving effect follow U's applicability, without changing
 * structural masks or copying products. The real fixture and assertions wait only for that verified pin.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow as CoreRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { formatMessageRef, mintCallIdFragment } from "../lib/ref-grammar"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"

const C_BODY = "call_cbody01"
const C_HOLD = "call_chold02"
const BODY = "BODY-RAW output of c_body. ".repeat(200)
const HOLD = "HOLD-RAW output of c_hold. ".repeat(200)
// Native compaction at seq 90 replays only on model a; model b falls back to the summary at seq 40.
const A: any = { providerID: "test", id: "a" }
const B: any = { providerID: "test", id: "b" }
const SHOWN_A = { c_body: "raw", c_hold: "raw", payload98: true, x93: false, blocks: [] }
const SHOWN_B = { c_body: "stub", c_hold: "raw", payload98: false, x93: false, blocks: ["b2"] }
const logger: any = { info() {}, warn() {}, debug() {}, error() {}, forSession: () => logger }
const toolBase = {
    sessionID: SESSION,
    agent: "build",
    directory: "",
    worktree: "",
    abort: new AbortController().signal,
    metadata() {},
    ask: async () => {},
}
const usage = { tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }
type Fake = ReturnType<typeof createFake>

const mid = (n: string) => `msg_${n}`
const model = (id: string) => ({ providerID: "test", id })
const row = (seq: number, name: string, type: string, extra: object = {}): CoreRow => ({
    seq,
    message: decodeRow({
        id: mid(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...extra,
    }),
})
const assistant = (seq: number, name: string, who: string, content: object[], extra = {}) =>
    row(seq, name, "assistant", { agent: "build", model: model(who), content, ...extra })
const done = (seq: number, id: string, name: string, input: object, text: string) => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text }] },
    time: { created: seq, completed: seq + 1 },
})
const compress = (startId: string, endId: string, summary: string, preserve: string[]) => ({
    topic: "consolidate",
    content: { startId, endId, summary },
    preserve,
})
/** One management turn pair: the staging call, then the execute-management call that applies it. */
function turns(tag: "P" | "U", who: string, seq: number, args: object): CoreRow[] {
    const stage = done(seq, `call_stage${tag}`, "compress", args, "staged")
    const exec = done(seq + 10, `call_exec${tag}`, "execute-management", {}, "Executed.")
    return [
        assistant(seq, `stage${tag}`, who, [stage]),
        assistant(seq + 10, `exec${tag}`, who, [exec], usage),
    ]
}
function config() {
    const value = structuredClone(defaultConfig)
    value.manageNotification = "off"
    value.contextAwareness.stepProtection = 0
    value.stepProtection.enabled = false
    value.compactionAuto = false
    return value
}
function freshSlot() {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState()
    slot.policy.sessionId = SESSION
    slot.policy.agentName = "build"
    slot.policy.contextAwareness.managementPhaseActive = true
    return slot
}

/** Real createCompressTool + createExecuteTool + bridge on fresh state; no SDK messages, no model call. */
async function manage(fake: Fake, tag: "P" | "U", who: string, args: object) {
    const cfg = config()
    const slot = freshSlot()
    const state = slot.policy!
    const [stage, exec] = [mid(`stage${tag}`), mid(`exec${tag}`)]
    state.contextAwareness.lastTokenCount = 10000
    state.contextAwareness.usableCapacity = 20000
    state.modelContextLimit = state.modelInputLimit = 20000
    const identity = { providerId: "test", modelId: who, apiModelId: "test-api" }
    await establishExactOwningCurrency(state, [stage, exec], identity)
    const initial = await readPolicyView(fake.domain, SESSION, slot, cfg, logger)
    const reading = initial.rawMessages.find((message) => message.info.id === exec)!
    establishExactAcceptedReading(state, reading, identity)
    const nope = async (): Promise<never> => {
        throw new Error("unexpected call")
    }
    const bridge = recordsToolBridge(fake.domain, () => slot, cfg, logger, { revalue: nope })
    const ctx: ManageToolContext = {
        client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } } as any,
        getState: () => state,
        logger,
        config: cfg,
        workingDirectory: "",
        commitPolicyGraph: bridge.commitPolicyGraph,
        readPolicyView: bridge.readPolicyView,
    }
    const at = (messageID: string, callID: string) => ({ ...toolBase, messageID, callID }) as any
    await createCompressTool(ctx).execute(args as any, at(stage, `call_stage${tag}`))
    assert.equal(state.stagedOps.length, 1, `${tag} staged`)
    await createExecuteTool(ctx).execute({}, at(exec, `call_exec${tag}`))
    assert.equal(state.stagedOps.length, 0, `${tag} applied`)
}

/** P compresses around the held parent94; U compresses to b1 and consumes P, re-preserving c_hold or not. */
async function scenario(shape: "reinduce" | "x93") {
    const x = shape === "x93"
    const fixture = (name: string) => fixtureRows().find((r) => r.message.id === mid(name))!
    const base = [fixture("summary"), fixture("between"), fixture("native")]
    // x93: P is anchored on a removable row BEFORE the held parent, so U's range ends before the parent.
    if (x) base.push(row(93, "x93", "synthetic", { text: "INTERLUDE note. ".repeat(40) }))
    base.push(
        assistant(94, "parent94", "a", [
            { type: "text", text: "Reading two files. " },
            done(94, C_BODY, "read", { path: "src/body.ts" }, BODY),
            done(95, C_HOLD, "read", { path: "src/hold.ts" }, HOLD),
        ]),
        row(98, "payload98", "synthetic", { text: "PAYLOAD after native. ".repeat(40) }),
        row(99, "instrP", "user", { text: "Please consolidate the parent turn." }),
    )
    const ref = (n: string) => formatMessageRef(base.findIndex((r) => r.message.id === mid(n)))
    const hold = `${ref("parent94")}-${mintCallIdFragment(C_HOLD, [C_BODY, C_HOLD])}`
    const summaryP = "P: the parent turn read both files; its payload restated the goal. ".repeat(3)
    const argsP = compress(ref(x ? "x93" : "parent94"), ref("payload98"), summaryP, [hold])
    const summaryU = "U: the earlier work and everything P consolidated, as one block.\n(b1)\n"
    const argsU = compress(ref("between"), "b1", summaryU, x ? [] : [hold])
    const fake = createFake([...base, ...turns("P", "a", 100, argsP)], { sessionID: SESSION })
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    await fake.drive.enroll(facts())
    await manage(fake, "P", "a", argsP)
    fake.drive.append(row(115, "instrU", "user", { text: "Now fold it into one block." }))
    for (const message of turns("U", "b", 120, argsU)) fake.drive.append(message)
    await manage(fake, "U", "b", argsU)
    return fake
}

/** The few body facts that decide the case. Core and ICM name their carriers differently, so blocks come from text. */
function shown(messages: ReturnType<typeof mapRows>["messages"]) {
    const parts = messages.flatMap((message) => message.parts)
    const kind = (callID: string) => {
        const output = (parts.find((p) => p.type === "tool" && p.callID === callID) as any)?.state
            .output
        return output === undefined ? "absent" : [BODY, HOLD].includes(output) ? "raw" : "stub"
    }
    const has = (name: string) => messages.some((message) => message.info.id === mid(name))
    const carriers = messages.filter((message) => /^(ctx_|msg_icm_summary_)/.test(message.info.id))
    const text = carriers.flatMap((message) =>
        message.parts.flatMap((p) => ("text" in p ? p.text : "")),
    )
    const blocks = [...text.join("").matchAll(/<icm-id>(b\d+)<\/icm-id>/g)].map((match) => match[1])
    return {
        c_body: kind(C_BODY),
        c_hold: kind(C_HOLD),
        payload98: has("payload98"),
        x93: has("x93"),
        blocks,
    }
}

/** What Core presents for a model, what ICM's policy view believes it presents, and the full history. */
async function observe(fake: Fake, boundary: any) {
    const view = await fake.domain.view(SESSION, { presented: true, boundary })
    const bodies = await fake.domain.bodies(SESSION, undefined, { presented: true, boundary })
    const policy = await readPolicyView(
        fake.domain,
        SESSION,
        freshSlot(),
        config(),
        logger,
        boundary,
    )
    // Full history, not the population projection; readPolicyView refuses an invalid graph.
    const history = policy.basis.history.graph.records.map((r: any) => {
        const consumed = (r.consumedBlocks ?? []).map((edge: any) => edge.blockId)
        const held = r.omittedMessageIds.includes(mid("parent94")) ? " and omits parent94" : ""
        return `b${r.createdBlockId} consumes [${consumed}] induces ${(r.outputEffects ?? []).length}${held}`
    })
    const core = shown(mapRows(SESSION, bodies as unknown as StoredRow[], view.rows).messages)
    return { population: view.population!.boundary, core, policy: shown(policy.messages), history }
}

/** Unit witness: P's carrier, omit and induced prune, U's carrier and U's own prune (if it has one). */
async function units(fake: Fake, pAnchor: number) {
    const { records } = await fake.domain.view(SESSION, { presented: false })
    const find = (kind: string, key: "anchorSeq" | "unit", value: unknown) =>
        records.find((r) => r.kind === kind && r[key] === value)
    const [pCarrier, uCarrier] = [
        find("carrier", "anchorSeq", pAnchor)!,
        find("carrier", "anchorSeq", 60)!,
    ]
    const pOmit = find("omit", "unit", pCarrier.id)
    return {
        pCarrier,
        uCarrier,
        pOmit,
        pEffect: find("replace", "unit", pCarrier.id),
        uEffect: find("replace", "unit", uCarrier.id),
    }
}
const masks = (...records: ({ masked: boolean } | undefined)[]) =>
    records.map((r) => (r === undefined ? "absent" : r.masked ? "masked" : "live")).join(" ")

test("consumed-effect checkpoint: U re-induces the held parent, A and B stay equal", async () => {
    const fake = await scenario("reinduce")
    const [a, b] = [await observe(fake, A), await observe(fake, B)]
    const u = await units(fake, 94)
    // U's range covers the held parent (b1's anchor) and re-preserves c_hold, so it re-induces c_body.
    assert.deepEqual(b.history, ["b1 consumes [] induces 1", "b2 consumes [1] induces 1"])
    // P's carrier, omit and prune are all masked; U's own linked prune carries c_body.
    assert.equal(masks(u.pCarrier, u.pOmit, u.pEffect, u.uEffect), "masked masked masked live")
    assert.deepEqual(a.core, a.policy)
    assert.deepEqual(b.core, b.policy)
    assert.deepEqual(a.core, SHOWN_A)
    assert.deepEqual(b.core, SHOWN_B)
})

test(
    "T-PV lineage: U leaves the held parent, A restores raw while B keeps P's prune",
    {
        skip: "Awaiting verified C0 v0.20 pin: consumed-unit presenting-carrier lineage (CP-ocp-097 e6c946a8)",
    },
    async () => {
        const fake = await scenario("x93")
        const [a, b] = [await observe(fake, A), await observe(fake, B)]
        const u = await units(fake, 93)
        // The shape: U consumed P (block 1) without covering the held parent and induced nothing.
        assert.deepEqual(b.history, ["b1 consumes [] induces 1", "b2 consumes [1] induces 0"])
        // The structural witness: P's carrier and omit are masked, its prune is
        // not, and on model A (population from 90) U's anchor is out while P's prune anchor is in.
        assert.equal(masks(u.pCarrier, u.pOmit, u.pEffect, u.uCarrier), "masked masked live live")
        assert.ok(u.uCarrier.anchorSeq! < a.population && u.pEffect!.anchorSeq! >= a.population)
        // Model B: U is in, and the held parent shows c_hold raw and c_body stubbed.
        assert.deepEqual(b.core, b.policy)
        assert.deepEqual(b.core, SHOWN_B)
        // Model A must not apply P's surviving effect while its presenting consumer U is out.
        assert.deepEqual(a.core, a.policy, "model A: Core and the policy view disagree")
        assert.equal(a.core.c_body, "raw", "model A: c_body must be raw while the consumer is out")
    },
)

test(
    "T-PV U-1: Core content-change retirement closes the whole linked unit",
    {
        skip: "Awaiting verified C0 v0.20 pin: unit-atomic content-change retirement (CP-ocp-097 U-1)",
    },
    async () => {
        const fake = await scenario("x93")
        await fake.drive.revert(120) // P alone, with its held-parent prune still live.
        const p = await units(fake, 93)
        await fake.drive.retire([p.pOmit!.id])
        const { records } = await fake.domain.view(SESSION, { presented: false })
        const unit = records.filter(
            (record) => record.id === p.pCarrier.id || record.unit === p.pCarrier.id,
        )
        assert.equal(unit.length, 3)
        assert.ok(unit.every((record) => record.retired?.reason === "content-changed"))
        for (const boundary of [A, B]) {
            const view = await observe(fake, boundary)
            assert.deepEqual(view.core, view.policy)
            assert.deepEqual(view.core, { ...SHOWN_A, x93: true })
        }
    },
)
