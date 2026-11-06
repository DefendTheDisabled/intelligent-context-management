import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@opencode/ai/effect"
import type { Logger } from "../lib/logger"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"
import type { IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import { createIcmV2Observation } from "../lib/host/v2/observation"
import { nativeNoticeMarker, mapSourceRow } from "../lib/host/v2/evidence"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { rememberNoticeKey } from "../lib/state/notice-delivery"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, decodeRow, SESSION } from "../.c0/packages/core/test/acf/context/suite"

const log: any = { debug() {}, warn() {}, error() {}, info() {}, forSession: () => log }
const mid = (name: string) => `msg_${name}` as ReturnType<typeof decodeRow>["id"]
const row = (seq: number, name: string, type: string, extra: object = {}) => ({ seq, message: decodeRow({
    id: mid(name), type, time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
    ...(type === "assistant" ? { agent: "build", model: facts().model, content: [] } : {}), ...extra,
}) })
const user = (name: string): Message => ({ id: mid(name), role: "user", content: [{ type: "text", text: name }] })
const event = (messages: Message[] = []): IcmV2ContextEvent => ({ sessionID: SESSION,
    assistantMessageID: mid("next"), agent: facts().agent, model: facts().model,
    notices: { requestOnly: "refuse", source: "user" }, tools: {}, messages, system: [], tail: [] })
const marker = (producer = "icm") => ({ stored_notice: { producer, key: "prep:old", kind: "event" } })
async function harness(rows: ReturnType<typeof row>[]) {
    const core = createFake(rows, { sessionID: SESSION })
    const entry = createIcmV2SessionState() as IcmV2OwnerSession
    entry.policy = createSessionState()
    entry.policy.sessionId = SESSION
    const reads: readonly string[][] = []
    const calls = reads as string[][], publications: string[][] = []
    let readGate: (() => Promise<void>) | undefined
    const observation = createIcmV2Observation({ ...core.domain, bodies: async (...args) => {
        calls.push([...(args[1] ?? [])])
        await readGate?.()
        return core.domain.bodies(...args)
    } }, log as Logger, { pending: () => [], observed: (_id, rows) => publications.push(rows.map((row) => row.id)), present: () => {} })
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    return { core, entry, state: entry.policy, observation, reads, publications, view,
        setReadGate: (gate?: () => Promise<void>) => { readGate = gate } }
}

test("M2b observer: native markers are strict, text imitation and malformed markers stay ordinary", () => {
    const valid = { id: mid("n"), type: "synthetic", metadata: marker(), text: "notice", time: { created: 1 } }
    assert.equal(nativeNoticeMarker(valid)?.producer, "icm")
    assert.equal(nativeNoticeMarker({ ...valid, metadata: { stored_notice: { producer: "p", key: "k", kind: "context" } } })?.kind, "context")
    for (const bad of [undefined, {}, { producer: "", key: "k", kind: "event" }, { producer: 7, key: "k", kind: "event" },
        { producer: ["p"], key: "k", kind: "event" }, { producer: "p", key: ["k"], kind: "event" },
        { producer: "p", key: "", kind: "event" }, { producer: "p", key: 7, kind: "event" },
        { producer: "p", key: "k" }, { producer: "p", key: "k", kind: "other" }]) {
        const raw = { ...valid, metadata: { stored_notice: bad } }
        assert.doesNotThrow(() => {
            assert.equal(nativeNoticeMarker(raw), undefined)
            assert.equal((mapSourceRow(SESSION, raw)?.info as any).notice, undefined)
        })
    }
    assert.equal(nativeNoticeMarker({ ...valid, type: "user" }), undefined)
    assert.equal(nativeNoticeMarker({ ...valid, metadata: {}, text: "<notice producer=icm>looks real</notice>" }), undefined)
    assert.equal(nativeNoticeMarker({ ...valid, metadata: marker("sams") })?.producer, "sams")
})

test("M2b observer: cold marker seed owns any-producer history but ICM alone rearms the restart indicator", async () => {
    for (const own of [true, false]) {
        const h = await harness([row(1, "u", "user", { text: "goal" }),
            row(2, "n", "synthetic", { text: "notice", metadata: marker(own ? "icm" : "sams") }),
            row(3, "ambient", "synthetic", { text: "new turn" })])
        await h.observation.seed(SESSION, h.entry, h.view)
        const seedCalls = h.reads.length
        await h.observation.observe(event([user("u"), user("n"), user("ambient")]), h.entry)
        assert.equal(h.state.historyHoldsNotice, true)
        assert.equal(h.state.noticeDelivery.restartPhaseDue, own)
        assert.equal(h.state.lastUserMessageId, mid("ambient"), "notice rows are not turns")
        assert.equal(h.reads.length, seedCalls, "a seeded identity avoids an ordinary prefix read")
    }
})

test("M2b observer: event ids bound new turns, an unrelated append and an unstored tail cannot move the cursor", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(3, "later", "user", { text: "later" }), row(5, "last", "user", { text: "last" })])
    await h.observation.seed(SESSION, h.entry, { ...h.view, rows: h.view.rows.filter((row) => row.seq === 1) })
    h.state.lastUserMessageId = mid("u")
    assert.equal((await h.observation.observe(event([user("u")]), h.entry)).isNewTurn, false)
    const absent = user("plugin-only")
    assert.equal((await h.observation.observe(event([user("u"), user("later"), absent]), h.entry)).isNewTurn, true)
    assert.deepEqual(h.reads.at(-1), [mid("plugin-only"), mid("later")])
    assert.equal(h.state.lastUserMessageId, mid("later"))
    assert.equal((await h.observation.observe(event([user("u"), user("later"), user("last"), absent]), h.entry)).isNewTurn, true)
    assert.equal(h.state.lastUserMessageId, mid("last"), "an unstored suffix never becomes the stopping identity")
    const calls = h.reads.length
    await assert.doesNotReject(h.observation.observe(event([user("u"), user("last"),
        { id: "ctx_carrier", role: "user", content: [{ type: "text", text: "summary" }] },
        { role: "user", content: [{ type: "text", text: "unsourced" }] }]), h.entry))
    assert.equal(h.reads.length, calls)
})

test("M2b observer: no raw absence rearms a waiting checkpoint or reset receipt", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "older", "assistant", { finish: "stop" })])
    h.state.assessmentCheckpointActive = true
    h.state.checkpointEpoch = 2
    h.state.assessmentStepCounter = 2
    h.state.resetNoticeShown = true
    h.state.noticeDelivery.checkpoint = { key: "prep:waiting", requestOnly: false, firstResponseID: null, epoch: 2 }
    rememberNoticeKey(h.state, "checkpoint", "prep:waiting", "old")
    rememberNoticeKey(h.state, "reset", "prep:waiting", "old")
    await h.observation.seed(SESSION, h.entry, h.view)
    await h.observation.observe(event([user("u")]), h.entry)
    assert.equal(h.state.assessmentStepCounter, 2)
    assert.equal(h.state.noticeDelivery.checkpoint?.key, "prep:waiting")
    assert.equal(h.state.resetNoticeShown, true)
    assert.equal(h.state.noticeDelivery.successfulKeys.reset?.key, "prep:waiting")
    assert.equal(h.state.noticeDelivery.checkpointEvidence, false)
})

test("M2b observer: exact preceding prepared id supplies native terminal fields even when conversion omitted it", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "a", "assistant", { finish: "stop" })])
    await h.observation.seed(SESSION, h.entry, h.view)
    h.state.contextAwareness.managementPhaseActive = true
    h.state.managementActivityGeneration = 7
    h.entry.preparedPopulation = { assistantMessageID: mid("a"), boundary: "latest", population: h.view.population!, intervals: [] }
    await h.observation.observe(event([user("u")]), h.entry)
    assert.deepEqual(h.reads.at(-1), [mid("a")])
    assert.equal(h.state.turnBoundaryExit, true)
    assert.equal(h.state.turnBoundaryVoluntary, true)
    assert.equal(h.state.turnBoundaryGeneration, 7)
    const calls = h.reads.length
    await h.observation.observe(event([user("u")]), h.entry)
    assert.equal(h.reads.length, calls, "same terminal id is observed once")
    h.state.lastObservedTerminalAssistantId = null
    h.state.contextAwareness.managementPhaseActive = false
    await h.observation.observe(event([user("u")]), h.entry)
    assert.equal(h.reads.length, calls, "inactive observation needs no large assistant body")
    assert.equal(h.state.turnBoundaryExit, false)
    assert.equal(h.state.lastObservedTerminalAssistantId, mid("a"))
})

test("M2b observer: missing terminal is not observed; management intent comes from the actual event", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "older", "assistant", { finish: "stop" })])
    await h.observation.seed(SESSION, h.entry, h.view)
    h.state.contextAwareness.managementPhaseActive = true
    h.entry.preparedPopulation = { assistantMessageID: mid("absent"), boundary: "latest", population: h.view.population!, intervals: [] }
    await h.observation.observe(event([user("u")]), h.entry)
    assert.equal(h.state.lastObservedTerminalAssistantId, null)
    await h.observation.observe(event([user("u"), { id: mid("absent"), role: "assistant", content: [{ type: "tool-call", id: "call_x", name: "prune", input: {} }] }]), h.entry)
    assert.equal(h.state.lastStepHadManagementTool, true)
    await h.observation.observe(event([user("u"), { id: mid("other"), role: "assistant", content: [{ type: "tool-call", id: "call_x", name: "prune", input: {} }] }]), h.entry)
    assert.equal(h.state.lastStepHadManagementTool, false)
})

test("M2b observer: forgetting repairs and population membership exclude stale/kept/skipped notices", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "n", "synthetic", { text: "notice", metadata: marker() })])
    await h.observation.seed(SESSION, h.entry, h.view)
    assert.equal(h.state.historyHoldsNotice, true)
    await h.observation.seed(SESSION, h.entry, { ...h.view, population: { boundary: 2, skipped: [2] } })
    assert.equal(h.state.historyHoldsNotice, false)
    await h.observation.seed(SESSION, h.entry, { ...h.view, rows: h.view.rows.map((row) => ({ ...row, keepOnly: row.seq === 2 })) })
    assert.equal(h.state.historyHoldsNotice, false)
    await h.observation.seed(SESSION, h.entry, { ...h.view, population: { boundary: 3, skipped: [] } })
    assert.equal(h.state.historyHoldsNotice, false)
    h.observation.forget(h.entry)
    await h.observation.observe(event([user("u"), user("n")]), h.entry)
    assert.equal(h.state.historyHoldsNotice, true, "forgotten state is rebuilt from a fresh view")
    await assert.rejects(h.observation.seed(SESSION, h.entry, { ...h.view, population: undefined }), /population/)
})

test("M2b observer: a failed warm seed is discarded, but its failure cannot erase an overlapping successful seed", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "n", "synthetic", { text: "notice", metadata: marker() })])
    h.setReadGate(async () => { throw new Error("synthetic read failed") })
    await assert.rejects(h.observation.seed(SESSION, h.entry, h.view), /synthetic read failed/)
    h.setReadGate()
    await h.observation.observe(event([]), h.entry)
    assert.equal(h.state.historyHoldsNotice, true, "observe reseeds instead of consuming a partial false flag")
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>((done) => release = done)
    const reached = new Promise<void>((done) => entered = done)
    h.setReadGate(async () => { entered(); await waiting; throw new Error("old seed failed") })
    const old = h.observation.seed(SESSION, h.entry, h.view)
    await reached
    h.setReadGate()
    await h.observation.seed(SESSION, h.entry, { ...h.view, population: { boundary: 3, skipped: [] } })
    release()
    await assert.rejects(old, /old seed failed/)
    const reads = h.reads.length
    await h.observation.observe(event([]), h.entry)
    assert.equal(h.reads.length, reads, "the newer successful seed survives the old rejection")
    assert.equal(h.state.historyHoldsNotice, false)
})

test("M2b observer: chunking stops only after both marker truth and the newest synthetic turn are known", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "turn", "synthetic", { text: "new turn" }),
        ...Array.from({ length: 33 }, (_, index) => row(index + 3, `n${index}`, "synthetic", { text: "notice", metadata: marker() }))])
    await h.observation.seed(SESSION, h.entry, h.view)
    assert.equal(h.reads.length, 3)
    assert.ok(h.reads.every((ids) => ids.length <= 16))
    await h.observation.observe(event([user("turn")]), h.entry)
    assert.equal(h.state.lastUserMessageId, mid("turn"))
    const old = await harness([...Array.from({ length: 33 }, (_, index) => row(index + 1, `n${index}`, "synthetic", { text: "notice", metadata: marker() })),
        row(50, "latest_user", "user", { text: "goal" })])
    await old.observation.seed(SESSION, old.entry, old.view)
    assert.equal(old.reads.length, 1, "older synthetics cannot be a newer turn once ICM/any-producer truth is known")
})

test("M2b observer: a native base turn needs no body read; missing synthetic bodies cannot become marker or deletion evidence", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" })])
    await h.observation.seed(SESSION, h.entry, h.view)
    await h.observation.observe(event([]), h.entry)
    assert.equal(h.state.lastUserMessageId, mid("u"))
    assert.equal(h.reads.length, 0)
    const ghost = { seq: 2, id: mid("gone"), type: "synthetic" as const, keepOnly: false }
    await assert.doesNotReject(h.observation.seed(SESSION, h.entry, { ...h.view, rows: [...h.view.rows, ghost] }))
    assert.equal(h.state.historyHoldsNotice, false)
})

// Part 2 removed the released flag: owner.setAside fans out to observation.forget(entry), and a seed prepared before
// that point must not publish into the set-aside entry. The sentinel `true` is what a late publish would overwrite.
test("M2b observer: a seed in flight when its entry is forgotten does not republish; the same seed without forget does", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" })])
    await h.observation.seed(SESSION, h.entry, h.view)
    const ghost = { seq: 2, id: mid("gone"), type: "synthetic" as const, keepOnly: false }
    const inFlight = async (forget: boolean) => {
        h.state.historyHoldsNotice = true
        let release!: () => void, entered!: () => void
        const waiting = new Promise<void>((done) => release = done)
        const reached = new Promise<void>((done) => entered = done)
        h.setReadGate(async () => { entered(); await waiting })
        const late = h.observation.seed(SESSION, h.entry, { ...h.view, rows: [...h.view.rows, ghost] })
        await reached
        if (forget) h.observation.forget(h.entry)
        h.setReadGate()
        release()
        await late
    }
    await inFlight(true)
    assert.equal(h.state.historyHoldsNotice, true, "a set-aside entry is not republished by a seed prepared before it")
    await h.observation.seed(SESSION, h.entry, h.view) // forget cleared the observation: re-establish it so both arms start alike
    await inFlight(false)
    assert.equal(h.state.historyHoldsNotice, false, "control: without forget the same seed publishes its observation")
})

test("M2b observer: a cold seed in flight with a dropped policy publishes nothing; the live control publishes", async () => {
    for (const dropped of [true, false]) {
        const h = await harness([row(1, "u", "user", { text: "goal" })])
        // No preceding seed: both the captured and current observation are
        // undefined even after forget. The policy guard has an independent duty.
        h.state.historyHoldsNotice = true
        const ghost = { seq: 2, id: mid("gone"), type: "synthetic" as const, keepOnly: false }
        let release!: () => void, entered!: () => void
        const waiting = new Promise<void>((done) => release = done)
        const reached = new Promise<void>((done) => entered = done)
        h.setReadGate(async () => { entered(); await waiting })
        const late = h.observation.seed(SESSION, h.entry, { ...h.view, rows: [...h.view.rows, ghost] })
        await reached
        if (dropped) {
            h.entry.policy = null // exact publication-contract value installed by lifecycle.drop
            h.observation.forget(h.entry)
        }
        h.setReadGate(); release()
        await assert.doesNotReject(late, "a revoked seed must be a quiet non-publication, not a null-policy crash")
        assert.equal(h.publications.length, dropped ? 0 : 1)
        assert.equal(h.state.historyHoldsNotice, dropped,
            "only a live seed may replace the captured policy's sentinel observation")
    }
})

test("M2b receipt metadata: reuse seeds and record once only a newly observed own row, without first-sight credit", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "n", "synthetic", { text: "notice", metadata: marker() }),
        row(3, "foreign", "synthetic", { text: "other", metadata: marker("sams") })])
    let pending: readonly string[] = [mid("n")]
    const seen: number[] = []
    const present: string[][] = []
    let views = 0
    // O1: the newly observed own row is recorded from the bodies this event already reads; no
    // metadata view is read for it (request-driver.ts NoticeReceipt.rowSeen; revert reads presence).
    const observer = createIcmV2Observation({ ...h.core.domain, view: async (...args) => { views++; return h.core.domain.view(...args) } }, log, {
        pending: () => pending,
        observed: (_id, rows) => { const native = rows.find((row) => row.id === mid("n")); if (native) { seen.push(native.seq); pending = [] } },
        present: (_id, rows) => { const ids = rows.map((row) => row.id).filter((id) => pending.includes(id)); present.push(ids); if (ids.length) pending = [] },
    })
    await observer.seed(SESSION, h.entry, { ...h.view, rows: h.view.rows.filter((row) => row.seq === 1) })
    await observer.observe(event([user("u"), user("foreign")]), h.entry)
    assert.deepEqual(present, [], "another producer's row causes no receipt record")
    pending = [mid("unstored")]
    await observer.observe(event([user("foreign"), user("unstored")]), h.entry)
    assert.deepEqual(present, [], "a matching but unstored suffix is not a stored receipt")
    pending = [mid("n")]
    await observer.observe(event([user("u"), user("foreign"), user("n")]), h.entry)
    assert.deepEqual(present, [[mid("n")]])
    await observer.observe(event([user("n")]), h.entry)
    assert.deepEqual(present, [[mid("n")]], "no per-step record after the receipt row is known")
    pending = [mid("n")]
    await observer.seed(SESSION, h.entry, { ...h.view, population: { boundary: 3, skipped: [] } })
    assert.deepEqual(seen, [2], "raw seq evidence survives omission/population, independently of presentation")
    assert.equal(views, 0, "lifecycle reuses its existing metadata read; observation reads none")
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID ?? null, null)
})

test("M2b receipt metadata: failed optional receipt-row lookup keeps the row usable and leaves conservative repair", async () => {
    const h = await harness([row(1, "u", "user", { text: "goal" }), row(2, "n", "synthetic", { text: "notice", metadata: marker() })])
    let observed = false
    const warnings: string[] = []
    const logger: any = { ...log, forSession: () => logger, warn: (message: string) => warnings.push(message) }
    // O1: the optional read is now the other pending receipts' rows by id; this event's own bodies are mandatory.
    const observer = createIcmV2Observation({ ...h.core.domain, bodies: async (...args) => {
        if (args[1]?.includes(mid("other"))) throw new Error("rows unavailable")
        return h.core.domain.bodies(...args)
    } }, logger, {
        pending: () => [mid("n"), mid("other")], observed: () => {}, present: (_id, rows) => { observed ||= rows.some((row) => row.id === mid("n")) },
    })
    await observer.seed(SESSION, h.entry, { ...h.view, rows: h.view.rows.filter((row) => row.seq === 1) })
    await assert.doesNotReject(observer.observe(event([user("u"), user("n")]), h.entry))
    assert.equal(observed, false)
    assert.equal(h.state.historyHoldsNotice, true)
    assert.equal(warnings.filter((message) => message.includes("receipt rows unavailable")).length, 1)
})
