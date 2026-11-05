import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    censusComposition,
    valueCensus,
    decideObservationCounter,
    firstReadingSharesBasis,
    FIXED_TIER_CAUSES,
    type CounterDecision,
} from "../lib/messages/context-observation.js"
import { buildTopologyObservation } from "../lib/messages/topology-observation.js"
import { renderTopology } from "../lib/messages/topology-surface.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { renderMessageRow } from "../lib/commands/enumerate.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { saveSessionState } from "../lib/state/persistence.js"
import { productionFixture, message, text, cold } from "./cp054-production-fixture.js"
import {
    injectedModernRegistry,
    INJECTED_OPUS_IDENTITY as IDENTITY,
} from "./cp058-injected-modern-registry.js"
import { harness, row, id, initialRows } from "./host-v2-services-fixture"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"

const lengthCounter: any = {
    profileId: "test-length",
    algorithmRevision: "1",
    assetId: "test",
    count: (t: string) => {
        assert.ok(!t.includes("ENCRYPTED"), "encrypted payload is never input to a text counter")
        return t.length
    },
    countBatch: (ts: readonly string[]) => ts.reduce((n, t) => n + t.length, 0),
}
const LENGTH: CounterDecision = {
    kind: "validated",
    counter: lengthCounter,
    counterId: "test-length",
    classProxyId: null,
}
const reasoning = (id: string, title: string, payload = "ENCRYPTED-PAYLOAD") => ({
    id,
    type: "reasoning",
    text: title,
    metadata: { openai: { reasoningEncryptedContent: payload } },
})
const finish = (r: number) => ({ id: `finish-${r}`, type: "step-finish", tokens: { reasoning: r } })
const walk = (messages: any[]) =>
    censusComposition({ messages, activeTable: new Map(), activeBlocks: new Map(), callbacks: [] })

describe("CP-ctx-067 T18/T19 — three prose columns and message-owned R", () => {
    it("T18: the three columns preserve text mass and add R once, without ignored or ICM text", () => {
        const user = message(
            "u",
            1,
            [text("u-text", "abc"), { ...text("ignored", "IGNORED"), ignored: true }],
            "user",
        )
        const a = message("a", 2, [
            text("reply", "answer"),
            reasoning("r1", "hint"),
            finish(600),
            reasoning("r2", "t"),
            finish(400),
        ])
        const unknown = message("unknown", 3, [reasoning("r3", "u", "ENCRYPTED-PAYLOAD!")]) // 18 chars → 3
        const claude = message("claude", 4, [
            {
                id: "c",
                type: "reasoning",
                text: "thought",
                metadata: { anthropic: { signature: "not-openai" } },
            },
            finish(5000),
        ])
        const changed = message("changed", 5, [reasoning("r4", "no"), finish(2000)])
        ;(changed.info as any).modelID = "other"
        const notice = message("msg_icm_summary_notice", 6, [text("notice", "INJECTED")], "user")
        const census = walk([user, a, unknown, claude, changed, notice])
        const valued = valueCensus(census, LENGTH)
        assert.equal(valued.kind, "valued")
        if (valued.kind !== "valued") return
        // CP-ctx-065 §7.4 adds the `notices` base column. The `msg_icm_summary_notice` fixture above
        // is an ICM-built carrier, NOT a stored notice (no H1 marker), so it stays excluded and the
        // column is a known zero.
        assert.deepEqual(valued.columns, {
            user: 3,
            notices: 0,
            assistant: 6,
            reasoning: 1018,
            tools: 0,
            regions: 0,
            blocks: 0,
        })
        assert.equal(
            valued.columns.user + valued.columns.assistant + valued.columns.reasoning,
            24 + 1003,
            "old visible prose plus known R and the unknown estimate",
        )
        assert.deepEqual(valued.overlay, { tools: 0, regions: 0, blocks: 0 })
        const amounts = census.units.filter((u: any) => u.replayedReasoning)
        assert.equal(amounts.length, 2)
        assert.ok(
            amounts.every((u) => !u.owner.partId && u.text === ""),
            "R is a message component, not encrypted text or a part",
        )
        const topology = buildTopologyObservation({
            messageIds: ["u", "a", "unknown", "claude", "changed", notice.info.id],
            census,
            decision: LENGTH,
            fixed: { kind: "available", tokens: 1000 },
        })
        assert.equal(topology.kind, "available")
        if (topology.kind === "available")
            assert.match(
                renderTopology(topology.input),
                /band +user +assistant +reasoning +tools +regions +blocks/,
            )
    })
    it("T18: the census reconstructs R from restored raw messages with empty process stores", async () => {
        const f = productionFixture()
        await f.compress([f.outputRef("keepAA")])
        await f.execute()
        const restored = await cold(f)
        assert.equal(restored.state.ordinaryRequestObservations.size, 0)
        assert.equal(restored.state.firstReadingIdentityMemo, null)
        const raw = [
            ...f.raw,
            message("cold-r", 10, [reasoning("cold-r-part", "title"), finish(700)]),
        ]
        const value = valueCensus(walk(raw), LENGTH)
        assert.equal(value.kind, "valued")
        if (value.kind === "valued") assert.equal(value.columns.reasoning, 705)
    })
    it("T19: the real spine and messages row include reasoning without separately addressable occurrences", () => {
        const raw = [
            message("u", 1, [text("u-text", "request")], "user"),
            message("a", 2, [text("reply", "reply"), reasoning("r", "hint"), finish(50)]),
        ]
        const spine = buildObservationSpine({
            protection: { protectedCompressedBlocks: false, protectedDistilledOutputs: false },
            transformGeneration: 1,
            presented: raw,
            census: walk(raw),
            decision: LENGTH,
            activeTable: new Map(),
        })
        assert.equal(spine.kind, "available")
        if (spine.kind !== "available") return
        const row = spine.messages.find((m) => m.messageId === "a")!
        assert.equal(row.columns.assistant, 5)
        assert.equal(row.columns.reasoning, 54)
        assert.equal(row.total, 59)
        assert.equal(spine.occurrences.length, 0)
        assert.match(
            renderMessageRow(
                row,
                createSessionState(),
                { distill: true, prune: true, compress: true },
                false,
                0,
            ),
            /a +~59, 3 parts: text ~5, reasoning ~54/,
        )
    })
})

async function resumed() {
    const { registry } = await injectedModernRegistry({ primitive: (t) => t.length })
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    const first = message("first-reading", 1.5, [text("first-reply", "first reply")])
    ;(first.info as any).providerID = IDENTITY.providerId
    ;(first.info as any).modelID = IDENTITY.modelId
    ;(first.info as any).tokens = {
        input: 5000,
        output: 100,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    ;(first.info as any).sessionID = f.state.sessionId
    f.raw.splice(1, 0, first)
    assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
    const state = createSessionState(registry)
    state.sessionId = f.state.sessionId
    assert.ok(await restoreFromPersistence(state, f.state.sessionId!, f.logger, f.raw))
    assert.equal(state.ordinaryRequestObservations.size, 0)
    assert.equal(state.firstReadingIdentityMemo, null)
    assert.notEqual(state.acceptedReadingBinding?.reading.messageId, first.info.id)
    // The current step hydrates these. No earlier process observation/memo is supplied.
    state.ordinaryReadingIdentity = state.acceptedReadingBinding!.identity
    state.modelLimitsFor = { ...IDENTITY }
    state.modelContextLimit = state.modelInputLimit = 20_000
    return { ...f, state, first, registry }
}
function view(f: Awaited<ReturnType<typeof resumed>>) {
    return buildTopologyView({
        state: f.state,
        raw: f.raw,
        presented: f.raw,
        activeTable: new Map(),
        activeBlocks: new Map(),
        callbacks: [],
        regionActive: new Map(),
        enabled: { prune: true, distill: true },
        protectedTools: [],
        protectedCompressedBlocks: false,
        protectedDistilledOutputs: false,
    })
}

describe("CP-ctx-067 T23 — fixed survives a real restore through the existing accepted binding", () => {
    it("T23: a later binding under the same configured model supplies a number after restore", async () => {
        const f = await resumed()
        assert.equal(
            firstReadingSharesBasis(
                f.state,
                f.first.info as any,
                decideObservationCounter(f.state),
            ),
            "shares",
        )
        const topology = view(f)
        assert.equal(topology.fixedCause, undefined)
        assert.match(topology.block, /fixed +~5\.0K +system prompt, tool definitions/)
    })
    it("T23: the same saved model under a fallback counter is a mismatch, not a number", async () => {
        const f = await resumed()
        f.state.ordinaryCounterEpoch = null
        assert.equal(view(f).fixedCause, FIXED_TIER_CAUSES.endpointBasisMismatch)
    })
    for (const why of [
        "configured-model",
        "conflicted",
        "api-null",
        "observed-conflict",
    ] as const) {
        it(`T23: ${why} withholds attribution rather than letting the later binding answer`, async () => {
            const f = await resumed()
            if (why === "configured-model") (f.first.info as any).modelID = "different-alias"
            if (why === "conflicted")
                f.state.acceptedReadingBinding = {
                    ...f.state.acceptedReadingBinding!,
                    conflicted: true,
                }
            if (why === "api-null")
                f.state.acceptedReadingBinding = {
                    ...f.state.acceptedReadingBinding!,
                    identity: { ...IDENTITY, apiModelId: null },
                }
            if (why === "observed-conflict")
                f.state.ordinaryRequestObservations.set(f.first.info.id, null)
            assert.equal(view(f).fixedCause, FIXED_TIER_CAUSES.endpointIdentityUnknown)
        })
    }
    for (const evidence of ["observation", "memo"] as const) {
        it(`T23: ${evidence} still wins over a later same-model binding`, async () => {
            const f = await resumed()
            const historical = { ...IDENTITY, apiModelId: "different-api" }
            if (evidence === "observation")
                f.state.ordinaryRequestObservations.set(f.first.info.id, historical)
            else
                f.state.firstReadingIdentityMemo = {
                    messageId: f.first.info.id,
                    identity: historical,
                }
            assert.equal(view(f).fixedCause, FIXED_TIER_CAUSES.endpointBasisMismatch)
        })
    }
    it("T23: /icm context derives the same restored System figure", async () => {
        const f = await resumed()
        const reports: any[] = []
        const { handleContextCommand } = await import("../lib/commands/context.js")
        await handleContextCommand({
            client: { session: { prompt: async (r: any) => reports.push(r) } },
            state: f.state,
            config: f.config,
            logger: f.logger,
            sessionId: f.state.sessionId!,
            messages: f.raw,
        } as any)
        assert.equal(reports.length, 1)
        const report = reports[0].body.parts.map((p: any) => p.text ?? "").join("\n")
        const system = report
            .split("\n")
            .find((line: string) => line.trimStart().startsWith("System"))!
        assert.ok(system)
        assert.doesNotMatch(system, /unavailable/)
        assert.match(system, /5K tokens/)
    })
    it("T23: actual v2 services route the withheld-tier line to the session logger", async () => {
        // An earlier usage-bearing row has no Core preparation binding. Actual fixed-tier screening must
        // withhold it, rather than assume its basis. "Earlier" than the bound reading is only possible for a
        // row that exists before enrollment (an appended row lands after the clock), so it is an initial row.
        const earlierTokens = { input: 5000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
        const h = await harness(undefined, { rows: [...initialRows(),
            row(1.5, "first-reading", "assistant", { content: [{ type: "text", text: "earlier reply" }], tokens: earlierTokens })] })
        const withEarlier = (name: string) => {
            const event = h.event(name)
            event.messages.splice(1, 0, { id: id("first-reading"), role: "assistant", content: [{ type: "text", text: "earlier reply" }] })
            return event
        }
        try {
        await h.prepare()
        await h.driver.context(withEarlier("warm-logger"))
        const root: string[] = [],
            scoped: string[] = []
        const sessions: string[] = []
        const scope: any = {
            debug: (m: string) => scoped.push(m),
            info: (m: string) => scoped.push(m),
            warn: (m: string) => scoped.push(m),
            error: (m: string) => scoped.push(m),
            forSession: () => scope,
        }
        Object.assign(h.logger, {
            debug: (m: string) => root.push(m),
            info: (m: string) => root.push(m),
            warn: (m: string) => root.push(m),
            error: (m: string) => root.push(m),
            forSession: (session: string) => { sessions.push(session); return scope },
        })
        const state = h.owner.sessions.get(SESSION)!.policy!
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        await h.prepare()
        await h.driver.context(withEarlier("native-logger"))
        // R47 retired the v1 transform's "Context usage updated" positive control.
        // Native replacement is the real driver-services.ts render producer and
        // its actual forSession call, not a copied logger statement in a helper.
        assert.ok(sessions.includes(SESSION), "actual native producer requested the session logger")
        assert.ok(scoped.includes("Topology fixed tier withheld"))
        assert.ok(!root.includes("Topology fixed tier withheld"))
        } finally { await h.close() }
    })
})
