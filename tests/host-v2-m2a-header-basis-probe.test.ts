import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { projectOverflow } from "../lib/messages/overflow-protection"
import type { WithParts } from "../lib/state/types"
import type { OrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter"
import type { Reading } from "../lib/host/v2/owner-contract"
import { creditAfterReading, type AccountingFacts } from "../lib/host/v2/accounting-facts"

// Diagnostic oracle only, NOT an implemented v2 projector. A provider total D
// already includes its request headers. This isolates what charging all of the
// same headers again would do to v1's authoritative bound-kernel projection.
test("M2a basis probe: adding already-measured system/tools is not v1-equal", () => {
    const counter: OrdinaryBodyCounter & { kind: string } = {
        profileId: "probe-characters", algorithmRevision: "probe/1", assetId: "none",
        kind: "probe-characters", count: (text) => text.length,
        countBatch: (texts) => texts.join(" ").length,
    }
    const make = (id: string, role: string, texts: string[]): WithParts => ({
        info: { id, role, time: { created: id === "msg_anchor" ? 10 : 20 },
            providerID: "test", modelID: "model" },
        parts: texts.map((text, n) => ({ id: `${id}#${n}`, type: "text", text })),
    }) as unknown as WithParts
    const anchor = make("msg_anchor", "assistant", ["answer"])
    const next = make("msg_next", "user", ["next work"])
    const system = "unchanged system instructions ".repeat(100)
    const tools = JSON.stringify([{ name: "read", description: "unchanged tool", inputSchema: {
        type: "object", properties: { path: { type: "string" } },
    } }])
    const project = (messages: WithParts[]) => {
        const state = createSessionState()
        state.modelContextLimit = 100_000
        state.modelInputLimit = 100_000
        state.contextAwareness.usableCapacity = 95_000
        state.contextAwareness.lastTokenCount = 50_001
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.overflowBoundEffects.reading = {
            messageId: "msg_anchor", timeCreated: 10, stepFinishPartId: "msg_anchor#finish",
        }
        return projectOverflow(state, { ...defaultConfig, compactionAuto: false }, messages, new Set(), counter)!
    }
    const authoritative = project([anchor, next])
    const literalHeaderAddition = project([anchor, next, make("header-addition", "user", [system, tools])])
    const difference = system.length + tools.length + 2 + 4 // joined-batch separators + one message
    assert.equal(literalHeaderAddition.components.postReadingGrowth -
        authoritative.components.postReadingGrowth, difference)
    assert.equal(literalHeaderAddition.projected - authoritative.projected, difference +
        literalHeaderAddition.components.messageIdTags - authoritative.components.messageIdTags)
    // The artificial user carrier also earns v1's message/tag allowances; those
    // are NOT claimed as an actual v2 header cost. The repeated header body is
    // the scope conflict, independently of those representation allowances.
    assert.equal(difference - 5, counter.countBatch([system, tools]))
    assert.ok(difference > 3_000)
})

test("M2a basis probe: v1 has no projection with no usable base; zero-base estimate is a new convention", () => {
    const state = createSessionState()
    state.modelContextLimit = 100_000
    state.modelInputLimit = 100_000
    const message = { info: { id: "msg_initial", role: "user", time: { created: 1 } },
        parts: [{ id: "part_initial", type: "text", text: "initial input" }] } as unknown as WithParts
    const config = { ...defaultConfig, compactionAuto: false }
    const counter = { kind: "probe-characters", count: (text: string) => text.length,
        countBatch: (texts: readonly string[]) => texts.join(" ").length }
    assert.equal(projectOverflow(state, config, [message], new Set(), counter), null)
    // Positive control uses the same enabled feature and finite input boundary.
    // It is a hypothetical estimate, not an adopted M2a no-reading policy.
    state.contextAwareness.lastTokenCount = 0
    state.overflowBoundEffects.fullProjectionRequired = true
    assert.ok(projectOverflow(state, config, [message], new Set(), counter)!.projected > 0)
})

test("M2a composition probe: local net credit plus final restoration is not a reading-relative valuation", () => {
    // Ledger/kernel-function diagnostic, NOT a native path, queue-valuer run,
    // restoration pricer, or adopted credit policy. All local prices use one
    // deterministic character counter; these are not measured provider tokens.
    const counter = { kind: "probe-characters", count: (text: string) => text.length,
        countBatch: (texts: readonly string[]) => texts.join(" ").length }
    const oldManaged = "m".repeat(100), restored = "r".repeat(40_000), after = "p".repeat(50)
    const localPre = counter.count(restored) - counter.count(after)
    const reading = { assistantMessageID: "msg_anchor", revision: 2, seq: 10,
        tokens: { input: 100_100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } as Reading
    const facts: AccountingFacts = { expectedRevision: 4, carriers: new Map(), retired: new Set(["old-effect"]),
        commits: new Map([[4, { revision: 4, authorSeq: 20, deltaStale: false,
            delta: { total: localPre, pre: localPre, post: 0 } }]]),
        restorations: [{ revision: 3, targets: [{ messageID: "msg_source", callID: "c", field: "tool.output" }], carriers: [] }] }
    const project = (base: number) => {
        const state = createSessionState()
        state.modelContextLimit = state.modelInputLimit = 100_000
        state.contextAwareness.lastTokenCount = base
        state.contextAwareness.lastTokenCountProvenance = "derived"
        state.overflowBoundEffects.reading = { messageId: "msg_anchor", timeCreated: 10, stepFinishPartId: "finish" }
        const messages = [
            { info: { id: "msg_source", role: "assistant", time: { created: 1 } }, parts: [
                { id: "source-part", type: "tool", tool: "read", callID: "c", state: {
                    status: "completed", input: {}, output: after,
                } },
            ] },
            { info: { id: "msg_anchor", role: "assistant", time: { created: 10 } }, parts: [
                { id: "anchor-part", type: "text", text: "answer" },
            ] },
        ] as unknown as WithParts[]
        return projectOverflow(state, { ...defaultConfig, compactionAuto: false }, messages, new Set(), counter)!
    }
    // The old short head was in D; the returned raw head was not. A later local
    // prune's net delta is correct for raw -> stub, but wrong to debit from D.
    const incomplete = project(reading.tokens.input - creditAfterReading(facts, reading).pre + counter.count(after))
    const readingRelative = project(reading.tokens.input - counter.count(oldManaged) + counter.count(after))
    assert.equal(readingRelative.projected - incomplete.projected, 39_850)
    assert.equal(incomplete.projected > incomplete.triggerThreshold, false)
    assert.equal(readingRelative.projected > readingRelative.triggerThreshold, true)
    // Merely dropping a POSITIVE net delta is not generally conservative: a
    // mixed batch can remove 40K restored units while growing another head 10K.
    const mixedNet = counter.count(restored) - 10_000
    const deferredNet = mixedNet > 0 ? 0 : mixedNet
    assert.equal(project(reading.tokens.input + 10_000).projected -
        project(reading.tokens.input - deferredNet).projected, 10_000)
    // A candidate engineering invariant, not an adopted stored-delta contract:
    // adjustedPre = localPre + restoreAfter - restoreBefore, same total.
    const adjustedPre = localPre + counter.count(after) - counter.count(restored)
    assert.equal(adjustedPre, 0)
    assert.equal(reading.tokens.input - adjustedPre + counter.count(after),
        reading.tokens.input + counter.count(restored) - localPre)
})
