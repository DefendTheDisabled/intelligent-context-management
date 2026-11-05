import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts, tokens } from "../.c0/packages/core/test/acf/context/suite"
import type { ProjectInput, StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { mapRows, type StoredRow as IcmRow } from "../lib/host/v2/evidence"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { projectOverflow } from "../lib/messages/overflow-protection"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline"
import type { OrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter"

// Contract observations only: these tests do NOT implement or accept A2 accounting.
const id = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const synthetic = (seq: number, name: string, text: string, created = seq): StoredRow => ({
    seq,
    message: decodeRow({ id: id(name), type: "synthetic", text, time: { created } }),
})
const anchor: StoredRow = {
    seq: 10,
    message: decodeRow({
        id: id("anchor"), type: "assistant", agent: "build",
        model: { providerID: "test", id: "model" },
        content: [{ type: "text", text: "anchor answer" }],
        time: { created: 10, completed: 11 }, tokens: { ...tokens(100), output: 1 },
    }),
}
const emptyRequest = { system: [], messages: [], tools: [] } as unknown as ProjectInput["request"]
async function setup(rows: StoredRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    assert.equal(await core.drive.enroll(facts()), true)
    return core
}

test("M2a contract probe: since filters commits, not historical row or record metadata", async () => {
    const core = await setup([
        synthetic(1, "old", "old source"), anchor, synthetic(30, "tail", "tail"),
    ])
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const first = await core.domain.commit(SESSION, {
        base, author: { kind: "operator" },
        records: [{ id: "old-carrier", kind: "carrier", anchor: id("old"), text: "product" }],
    })
    assert.ok(first.ok, JSON.stringify(first))
    const second = await core.domain.commit(SESSION, {
        base: first.revision, author: { kind: "operator" }, records: [], delta: { total: 0 },
    })
    assert.ok(second.ok)
    const delta = await core.domain.view(SESSION, { presented: false, since: first.revision })
    assert.deepEqual(delta.commits.map((entry) => entry.revision), [second.revision])
    assert.deepEqual(delta.rows.map((row) => row.seq), [1, 10, 30])
    assert.deepEqual(delta.records.map((entry) => entry.id), ["old-carrier"])
    assert.equal(delta.records[0].createdSeq, first.revision)
})

test("M2a contract probe: targeted bodies do not supply source sequence metadata", async () => {
    const core = await setup([synthetic(1, "old", "same text"), anchor])
    const bodies = await core.domain.bodies(SESSION, [id("old")], { presented: false })
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].id, id("old"))
    assert.equal("seq" in bodies[0], false)
    const view = await core.domain.view(SESSION, { presented: false })
    assert.equal(view.rows.find((row) => row.id === bodies[0].id)?.seq, 1)
})

async function positionWorld(sourceSeq: number) {
    const core = await setup([
        synthetic(sourceSeq, "source", "same visible source", 1), anchor,
        synthetic(30, "tail", "same tail"),
    ])
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    await core.drive.prepared({
        sessionID: SESSION, assistantMessageID: id("anchor"), attempt: 0,
        revision: base, boundary: "latest", request: emptyRequest,
    })
    const committed = await core.domain.commit(SESSION, {
        base, author: { kind: "operator" },
        records: [{ id: "omit-anchor", kind: "omit", intervals: [{ lo: 10, hi: 10 }] }],
    })
    assert.ok(committed.ok, JSON.stringify(committed))
    const reading = (await core.domain.readings(SESSION, {}))[0]
    assert.equal(reading.revision, base)
    const presented = await core.domain.bodies(SESSION, undefined, {
        presented: true, boundary: "latest",
    })
    assert.deepEqual(presented.map((row) => row.id), [id("source"), id("tail")])
    // Canonical synthetic-row form, matching A's to-llm-message.ts. No source
    // position is invented; C0 intentionally leaves real conversion to Core.
    const messages = presented.map((row) => ({
        id: row.id, role: "user", content: [{ type: "text", text: "text" in row ? row.text : "" }],
    })) as Message[]
    const request = { ...emptyRequest, messages }
    const sources: ProjectInput["sources"] = new Map(messages.map((message, n) => [
        message, { row: presented[n].id },
    ]))
    const input: ProjectInput = {
        ...facts(committed.revision), reading,
        assistantMessageID: id("next"), attempt: 0, request, sources,
    }
    const metadata = await core.domain.view(SESSION, { presented: false, since: reading.revision })
    return { core, input, metadata }
}

test("M2a contract probe: C0 inputs omit seq evidence, not a proved v1 figure loss", async () => {
    const before = await positionWorld(1)
    const after = await positionWorld(20)
    assert.deepEqual(before.input, after.input)
    const side = (world: typeof before) => {
        const row = world.metadata.rows.find((entry) => entry.id === id("source"))!
        return row.seq > world.input.reading!.seq ? "growth" : "inside-reading"
    }
    assert.equal(side(before), "inside-reading")
    assert.equal(side(after), "growth")
    // Body identity/timestamps are not sequence evidence: the targeted source
    // bodies are byte-equivalent in these two decoded, schema-valid histories.
    assert.deepEqual(
        await before.core.domain.bodies(SESSION, [id("source")], { presented: false }),
        await after.core.domain.bodies(SESSION, [id("source")], { presented: false }),
    )
    assert.equal(before.input.sources.size, 2)
    assert.equal(after.input.reading!.seq, 10)
    const counter: OrdinaryBodyCounter & { kind: string } = {
        profileId: "probe-characters", algorithmRevision: "probe/1", assetId: "none",
        kind: "probe-characters", count: (text) => text.length,
        countBatch: (texts) => texts.join(" ").length,
    }
    const kernel = async (world: typeof before, authoritative: boolean) => {
        const raw = await world.core.domain.bodies(SESSION, undefined, { presented: false })
        const mapped = mapRows(SESSION, raw as unknown as IcmRow[], world.metadata.rows)
        const state = createSessionState()
        state.modelContextLimit = 100_000
        state.modelInputLimit = 90_000
        state.contextAwareness.usableCapacity = 95_000
        state.contextAwareness.lastTokenCount = 101
        const config = { ...defaultConfig, compactionAuto: false }
        const omitted = new Set<string>([id("anchor")])
        if (authoritative) {
            state.overflowBoundEffects.reading = {
                messageId: id("anchor"), timeCreated: 10,
                stepFinishPartId: `${id("anchor")}#step-finish`,
            }
        }
        return {
            projection: projectOverflow(state, config, authoritative
                ? mapped.messages.filter((message) => !omitted.has(message.info.id))
                : mapped.messages, omitted, counter)!,
            hold: estimatePostAnchorGrowth(state, mapped.messages, {
                active: true, baselineCount: 101, baselineUsagePct: 0,
                anchorMessageId: id("anchor"), anchorCreatedAt: 10,
                overflowReasoningCarry: 0,
            }, omitted, counter),
        }
    }
    // The raw-array UNBOUND fallback discriminates position, but is NOT v1's
    // authoritative post-management projection or its time-based HOLD oracle.
    const beforeRaw = await kernel(before, false), afterRaw = await kernel(after, false)
    assert.equal(beforeRaw.projection.components.postReadingGrowth, 13)
    assert.equal(afterRaw.projection.components.postReadingGrowth, 37)
    assert.equal(afterRaw.projection.projected - beforeRaw.projection.projected, 24)
    const beforeFinal = await kernel(before, true), afterFinal = await kernel(after, true)
    assert.equal(beforeFinal.projection.projected, afterFinal.projection.projected)
    assert.equal(beforeFinal.projection.components.postReadingGrowth, 37)
    assert.equal(beforeFinal.hold, afterFinal.hold)
    assert.equal(beforeFinal.hold, 13)
})
