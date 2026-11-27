import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { defaultConfig } from "../lib/config"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { prepareAppliedCallRestore } from "../lib/host/v2/applied-call-restorations"
import { createRestorationObservation } from "../lib/host/v2/restoration-observation"
import { appliedCompressNote } from "../lib/messages/applied-call-note"
import type { OwnerHooks } from "../lib/host/v2/owner-contract"
import type {
    CoreCommit,
    CoreRecord,
    CoreResult,
    CoreView,
    RecordCore,
} from "../lib/host/v2/records/types"

const mid = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const target = { recordID: "head", messageID: mid("stage"), callID: "call_STAGE" }
// CP-ctx-090 folds a compress call only when its note can restate the stored arguments: a topic and a canonical range.
const full = { topic: "staging", content: { startId: "msg0002", endId: "msg0002", summary: "durable staging text ".repeat(100), other: "retained detail" } }
const previous = { content: { summary: "[applied]", other: "[applied]" } }
const inputFact = { ...target, seq: 3, full, previous }
const prepared = (attempt: number, revision = 1, row = mid("request")) =>
    ({
        sessionID: SESSION,
        assistantMessageID: row,
        attempt,
        revision,
        boundary: "latest",
        population: { boundary: 4, skipped: [] },
        intervals: [],
        get request(): never {
            throw new Error("telemetry read request bodies")
        },
    }) as Parameters<OwnerHooks["prepared"]>[0]
const meter = () => {
    let time = 0
    const logs: { message: string; details: Record<string, unknown> }[] = []
    const log = (message: string, details: Record<string, unknown>) =>
        logs.push({ message, details })
    return {
        observation: createRestorationObservation({ now: () => time, log }),
        logs,
        log,
        now: () => time,
        time: (value: number) => {
            time = value
        },
    }
}

test("R77 observation: cold/warm entry-to-accept and first-including-load latency; no earlier history", () => {
    for (const cold of [false, true]) {
        const m = meter(),
            o = m.observation
        o.prepared(prepared(1)) // No activation: no metadata or request access.
        m.time(10)
        const run = o.begin(SESSION, cold)
        o.target(run, target, true, "product-retirement")
        m.time(25)
        o.accepted(run, 4, [inputFact], new Set(["head"]))
        m.time(30)
        o.accepted(run, 8, [inputFact], new Set(["head"])) // A replay cannot move first acceptance.
        assert.equal(m.logs.length, 0, "acceptance is not presentation")
        m.time(40)
        o.prepared(prepared(2, 4))
        assert.deepEqual(
            m.logs.map((log) => log.details),
            [
                {
                    sessionID: SESSION,
                    row: target.messageID,
                    call: target.callID,
                    head: "head",
                    cause: "product-retirement",
                    count: 0,
                    cold,
                    acceptedRevision: 4,
                    preparedRevision: 4,
                    acceptedMs: 15,
                    visibleMs: 30,
                },
            ],
        )
        o.prepared(prepared(3, 4))
        assert.equal(m.logs.length, 1, "completion clears the episode")
    }
})

test("R77 observation: late discovery retrocounts this run; old loaded revisions after ack still miss; dedup", () => {
    const m = meter(),
        o = m.observation
    const older = o.begin(SESSION, true)
    o.prepared(prepared(1))
    m.time(10)
    const run = o.begin(SESSION, true)
    o.prepared(prepared(2))
    o.prepared(prepared(2))
    o.prepared(prepared(3))
    o.target(run, target, true, "product-retirement")
    assert.equal(m.logs.length, 1)
    assert.equal(m.logs[0].details.count, 2)
    m.time(50)
    o.accepted(run, 9, [inputFact], new Set(["head"]))
    o.prepared(prepared(4, 8)) // Commit accepted, but this load predates it.
    o.prepared(prepared(4, 8))
    o.target(older, target, true, "retry") // Retrying cannot reset/extend observed history.
    m.time(70)
    o.prepared(prepared(5, 9))
    assert.equal(m.logs.length, 2, "only one past-one diagnostic per episode")
    assert.equal(m.logs[1].details.count, 3)
    assert.equal(m.logs[1].details.acceptedMs, 40)
    assert.equal(m.logs[1].details.visibleMs, 60)
})

test("R77 observation: identity includes the head; forget/dispose reject stale run metadata", () => {
    const m = meter(),
        o = m.observation,
        run = o.begin(SESSION, false)
    o.target(run, target, true, "retired")
    o.target(run, { ...target, recordID: "newer-head" }, true, "counter-change")
    o.accepted(run, 3, [inputFact], new Set(["head"]))
    o.prepared(prepared(1, 3))
    o.prepared(prepared(2, 3))
    assert.deepEqual(
        m.logs.map((log) => [log.details.head, log.details.count]),
        [
            ["head", 0],
            ["newer-head", 2],
        ],
    )
    o.forget(SESSION)
    assert.doesNotThrow(() => {
        o.target(run, target, true, "stale")
        o.prepared(prepared(3))
    })
    const fresh = o.begin(SESSION, true)
    o.target(fresh, target, true, "retired")
    o.accepted(run, 3, [inputFact], new Set(["head"]))
    o.prepared(prepared(4, 3))
    assert.equal(
        m.logs.length,
        2,
        "an old acceptance cannot complete the replacement activation's target",
    )
    o.dispose()
    o.target(fresh, target, true, "stale")
    o.prepared(prepared(5))
    assert.equal(m.logs.length, 2)
})

test("R77 observation: new row with the same attempt counts, but a repeated row/attempt does not", () => {
    const m = meter(),
        o = m.observation,
        run = o.begin(SESSION, false)
    o.target(run, target, true, "retired")
    o.prepared(prepared(0, 1, mid("first")))
    o.prepared(prepared(0, 1, mid("second")))
    o.prepared(prepared(0, 1, mid("second")))
    assert.equal(m.logs.length, 1)
    assert.equal(m.logs[0].details.count, 2)
    o.accepted(run, 2, [inputFact], new Set(["head"]))
    o.prepared(prepared(0, 2, mid("third")))
    assert.equal(m.logs.length, 2)
    assert.equal(m.logs[1].details.count, 2)
})

test("R77 observation: a proven no-restoration decision dismisses only its own head", () => {
    const m = meter(),
        o = m.observation,
        run = o.begin(SESSION, false)
    o.target(run, target, true, "candidate")
    o.target(run, { ...target, recordID: "other" }, true, "candidate")
    o.target(run, target, false, "proved-neutral")
    o.accepted(run, 2, [inputFact], new Set(["head"]))
    o.prepared(prepared(1, 2))
    o.prepared(prepared(2, 2))
    assert.equal(m.logs.length, 1)
    assert.equal(m.logs[0].details.head, "other")
})

test("R77 observation: fresh inactive heads cancel only unaccepted episodes; old views cannot revoke acceptance", () => {
    const m = meter(),
        o = m.observation,
        run = o.begin(SESSION, false)
    o.target(run, target, true, "candidate")
    o.target(run, { ...target, recordID: "masked" }, true, "candidate")
    o.accepted(run, 4, [inputFact], new Set(["head"]))
    o.reconcile(run, {
        revision: 4,
        records: [
            { id: "head", masked: false, retired: { reason: "owner", rev: 4 } },
            { id: "masked", masked: true },
        ],
    } as any)
    o.target(run, target, false, "not-an-unaccepted-candidate")
    o.prepared(prepared(1, 3))
    o.reconcile(run, { revision: 3, records: [{ id: "head", masked: false }] } as any)
    o.prepared(prepared(2, 4))
    o.prepared(prepared(3, 4))
    assert.equal(m.logs.length, 1)
    assert.equal(m.logs[0].message.includes("included"), true)
    assert.equal(m.logs[0].details.count, 1)
})

test("R77 observation: confusable row or call acceptance cannot complete another target", () => {
    for (const wrong of [{ messageID: mid("other") }, { callID: "other-call" }]) {
        const m = meter(),
            o = m.observation,
            run = o.begin(SESSION, false)
        o.target(run, target, true, "retired")
        o.accepted(run, 9, [{ ...inputFact, ...wrong }], new Set(["head"]))
        o.prepared(prepared(1, 9))
        o.prepared(prepared(2, 9))
        assert.equal(m.logs.length, 1)
        assert.equal(m.logs[0].details.count, 2)
        o.accepted(run, 9, [inputFact], new Set(["head"]))
        o.prepared(prepared(3, 9))
        assert.equal(m.logs.length, 2)
        assert.equal(m.logs[1].details.count, 2)
    }
})

test("R77 observation: a failed debug sink cannot veto or retain a completed restoration", () => {
    let calls = 0
    const o = createRestorationObservation({
        now: () => 1,
        log: () => {
            calls++
            throw new Error("debug sink unavailable")
        },
    })
    const run = o.begin(SESSION, true)
    assert.doesNotThrow(() => {
        o.target(run, target, true, "retired")
        o.prepared(prepared(1))
        o.prepared(prepared(2))
        o.accepted(run, 2, [inputFact], new Set(["head"]))
        o.prepared(prepared(3, 2))
        o.prepared(prepared(4, 2))
    })
    assert.equal(calls, 2, "one threshold and one completion, even when logging fails")
})

const tool = (id: string, name: string, input: object) => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: "raw output" }] },
    time: { created: 2, completed: 3 },
})
const row = (seq: number, name: string, type: string, extra: object = {}): StoredRow => ({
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
const head: CoreRecord = {
    id: "head",
    kind: "replace",
    field: "tool.input",
    target: { messageID: target.messageID, callID: target.callID },
    value: previous,
    meta: { v: 2, kind: "applied-call", counter: "A", basis: "token" },
}
const productRecord = (): CoreRecord => ({
    id: "product",
    kind: "carrier",
    anchor: mid("body"),
    text: full.content.summary + "\n",
    meta: {
        v: 2,
        kind: "exact-compress",
        blockId: 1,
        authored: { seq: 3, callId: target.callID },
        range: { startSeq: 2, endSeq: 2 },
        direct: [[2, 2]],
        effects: [],
    },
})
/** A genuine exact product selects AND omits the source row in its Core unit.
 * Adding only D to the old orphan carrier would not establish an exact operation. */
function productBatch(records: readonly CoreRecord[]) {
    const carriers = records.filter((record) => record.kind === "carrier")
    return { records: [...records, ...carriers.map((carrier): CoreRecord => ({
        id: `${carrier.id}_omit`, kind: "omit", intervals: [{ lo: 2, hi: 2 }],
        meta: { v: 2, kind: "exact-compress" },
    }))], units: carriers.map((carrier) => ({ carrier: carrier.id, records: [`${carrier.id}_omit`] })) }
}
/** CP-ctx-090: what the presenter qualifies for block 1, a pair: input `{}` (`head`) and the result note beside it. */
const qualifiedHead = (basis: "token" | "character" = "token"): CoreRecord => ({
    ...head,
    value: {},
    meta: { ...(head.meta as object), basis },
})
const qualifiedNote = (basis: "token" | "character" = "token"): CoreRecord => ({
    ...head,
    id: "head_note",
    field: "tool.output",
    value: appliedCompressNote(full, 1)!,
    meta: { ...(head.meta as object), basis },
})
/** The execute call applied the product: a deliberate author, so CP-ctx-090 admits its block. */
const EXECUTE_AUTHOR = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
async function fixture(records: readonly CoreRecord[] = [head], author: CoreCommit["author"] = { kind: "preparation" }) {
    const core = createFake(
        [
            row(1, "user", "user", { text: "goal" }),
            row(2, "body", "assistant", { content: [tool("call_BODY", "read", full)] }),
            row(3, "stage", "assistant", { content: [tool("call_STAGE", "compress", full)] }),
            row(4, "execute", "assistant", {
                content: [tool("call_EXECUTE", "execute-management", {})],
            }),
        ],
        { sessionID: SESSION },
    )
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    await core.drive.enroll(facts())
    const installed = await core.domain.commit(SESSION, {
        base: (await core.domain.view(SESSION, { presented: false })).revision,
        author,
        ...productBatch(records),
    })
    assert.ok(installed.ok)
    const config = structuredClone(defaultConfig),
        m = meter()
    const suppressed = new Set<number>()
    let reads = 0,
        viewReads = 0,
        bodyReads = 0,
        counts = 0,
        selects = 0,
        jobs = 0,
        active = true,
        reject: CoreResult | undefined
    let count = (text: string) => text.length,
        counterKind = "A"
    let beforeBodies: (() => Promise<void>) | undefined
    const batches: CoreCommit[] = [],
        pendingJobs: Promise<void>[] = [],
        warnings: unknown[] = []
    const domain: RecordCore = {
        ...core.domain,
        view: async (...args) => {
            reads++
            viewReads++
            return core.domain.view(...args)
        },
        bodies: async (...args) => {
            reads++
            bodyReads++
            await beforeBodies?.()
            return core.domain.bodies(...args)
        },
        commit: async (id, batch) => {
            batches.push(batch)
            return reject ?? core.domain.commit(id, batch)
        },
    }
    const driver = createAppliedCallReconciler({
        core: domain,
        config,
        now: m.now,
        log: m.log,
        active: () => active,
        select: () => {
            selects++
            assert.notEqual(
                config.tools.settings.appliedCallPlaceholders,
                false,
                "off must not select",
            )
            return {
                counter: {
                    kind: counterKind,
                    count: (text) => {
                        counts++
                        return count(text)
                    },
                    countBatch: (texts) => texts.join(" ").length,
                },
                suppressed,
            }
        },
        track: (job) => {
            jobs++
            pendingJobs.push(job)
        },
        restored: () => {},
        warn: (...args) => {
            warnings.push(args)
        },
    })
    return {
        core,
        domain,
        driver,
        config,
        m,
        batches,
        warnings,
        suppressed,
        get reads() {
            return reads
        },
        get selects() {
            return selects
        },
        get jobs() {
            return jobs
        },
        get calls() {
            return { view: viewReads, bodies: bodyReads, count: counts }
        },
        counter: (next: (text: string) => number, kind = "A") => {
            count = next
            counterKind = kind
        },
        drain: async () => {
            for (let n = 0; n < pendingJobs.length; n++) await pendingJobs[n]
        },
        reject: (value?: CoreResult) => {
            reject = value
        },
        bodyBarrier: (value?: () => Promise<void>) => {
            beforeBodies = value
        },
        close: () => {
            active = false
        },
    }
}

test("R77 prepareRestore captures hook entry before queue waits, cold/warm; off restores with no selector/slot/jobs", async () => {
    for (const cold of [false, true]) {
        const f = await fixture()
        if (!cold) await f.driver.restoreFirst(facts())
        f.config.tools.settings.appliedCallPlaceholders = false
        const oldRevision = (await f.core.domain.view(SESSION, { presented: false })).revision
        f.m.time(10)
        let slotReads = 0
        const queued = f.driver.prepareRestore(facts(), () => {
            slotReads++
            return undefined
        })
        const selects = f.selects
        f.m.time(20)
        f.driver.observePrepared(prepared(1, oldRevision))
        f.m.time(50)
        await queued()
        assert.equal(f.selects, selects)
        assert.equal(f.jobs, 0)
        assert.equal(slotReads, 1, "the getter is used only for accepted publication")
        const revision = (await f.core.domain.view(SESSION, { presented: false })).revision
        assert.ok(revision > oldRevision)
        f.driver.observePrepared(prepared(1, oldRevision)) // Same captured load, not a second request.
        f.m.time(70)
        f.driver.observePrepared(prepared(2, revision))
        const included = f.m.logs.filter((log) => log.message.includes("included"))
        assert.equal(included.length, 1)
        assert.equal(included[0].details.cold, cold)
        assert.equal(included[0].details.count, 1)
        assert.equal(included[0].details.acceptedMs, 40)
        assert.equal(included[0].details.visibleMs, 60)
        assert.ok(f.batches.every((batch) => batch.author.kind === "preparation" && !batch.state))
    }
})

test("R77 queued restore cannot recreate forgotten/released Work; same-Work invalidation remains repairable", async () => {
    for (const end of ["forget", "replace", "dispose", "inactive", "invalidate"] as const) {
        const f = await fixture()
        f.config.tools.settings.appliedCallPlaceholders = false
        const queued = f.driver.prepareRestore(facts())
        if (end === "forget" || end === "replace") f.driver.forget(SESSION)
        if (end === "replace") f.driver.prepareRestore(facts())
        if (end === "dispose") f.driver.dispose()
        if (end === "inactive") f.close()
        if (end === "invalidate") f.driver.invalidate(SESSION, "retired")
        await queued()
        assert.equal(f.batches.length, end === "invalidate" ? 1 : 0, end)
        if (end !== "invalidate") assert.equal(f.reads, 0, "ended queued work does not even read storage")
        assert.equal(f.reads > 0, end === "invalidate", end)
    }
})

test("R77 observePrepared with no pending never creates Work, selects policy, reads storage or request bodies", async () => {
    const f = await fixture()
    for (let attempt = 1; attempt <= 5; attempt++) f.driver.observePrepared(prepared(attempt))
    assert.equal(f.reads, 0)
    assert.equal(f.selects, 0)
    f.config.tools.settings.appliedCallPlaceholders = false
    await f.driver.restoreFirst(facts())
    f.driver.observePrepared(prepared(6, f.batches[0].base + 1))
    assert.equal(f.m.logs.find((log) => log.message.includes("included"))?.details.cold, true)
})

test("R77 required CAS exhaustion, non-stale refusal and raw-body failure remain pending; R64 warning unchanged", async () => {
    for (const failure of ["CAS", "refusal", "body"] as const) {
        const f = await fixture()
        f.config.tools.settings.appliedCallPlaceholders = false
        if (failure === "body")
            f.bodyBarrier(async () => {
                throw new Error("raw input unavailable")
            })
        else
            f.reject({
                ok: false,
                rejected: [{ code: failure === "CAS" ? "stale-base" : "schema" }],
            })
        await f.driver.restoreFirst(facts())
        assert.equal(f.batches.length, failure === "CAS" ? 2 : failure === "refusal" ? 1 : 0)
        assert.equal(f.warnings.length, failure === "CAS" ? 0 : 1)
        f.driver.observePrepared(prepared(1))
        assert.equal(f.m.logs.filter((log) => log.message.includes("past one")).length, 0)
        f.driver.observePrepared(prepared(2))
        f.driver.observePrepared(prepared(2))
        const delayed = f.m.logs.filter((log) => log.message.includes("past one"))
        assert.equal(delayed.length, 1, failure)
        assert.deepEqual(
            [delayed[0].details.row, delayed[0].details.call, delayed[0].details.count],
            [target.messageID, target.callID, 2],
        )
        f.reject()
        f.bodyBarrier()
        f.driver.invalidate(SESSION)
        f.m.time(30)
        await f.driver.restoreFirst(facts())
        const revision = (await f.core.domain.view(SESSION, { presented: false })).revision
        f.m.time(45)
        f.driver.observePrepared(prepared(3, revision))
        const included = f.m.logs.find((log) => log.message.includes("included"))!
        assert.equal(included.details.count, 2)
        assert.equal(included.details.acceptedMs, 30)
        assert.equal(included.details.visibleMs, 45)
    }
})

test("R77 F1: a real competing head retirement followed by stale CAS cancels, not completes, the candidate", async () => {
    const f = await fixture()
    f.config.tools.settings.appliedCallPlaceholders = false
    const commit = f.domain.commit
    let raced = false
    f.domain.commit = async (id, batch) => {
        if (!raced) {
            raced = true
            const competing = await f.core.domain.commit(id, {
                base: batch.base,
                author: { kind: "preparation" },
                records: [],
                retire: ["head"],
            })
            assert.ok(competing.ok)
        }
        return commit(id, batch)
    }
    await f.driver.restoreFirst(facts())
    assert.equal(f.batches.length, 1, "the fresh second build has no changes")
    assert.equal(f.m.logs.filter((log) => log.message.includes("CAS race")).length, 1)
    const revision = (await f.core.domain.view(SESSION, { presented: false })).revision
    f.driver.observePrepared(prepared(1, revision))
    f.driver.observePrepared(prepared(2, revision))
    assert.equal(f.m.logs.filter((log) => /past one|included/.test(log.message)).length, 0)
    assert.equal(f.warnings.length, 0)
})

test("R77 F1: fresh positive qualification cancels a stale candidate whose input head is still live", async () => {
    const f = await fixture([productRecord(), qualifiedHead(), qualifiedNote()], EXECUTE_AUTHOR)
    await f.core.drive.retire(["product"])
    const commit = f.domain.commit
    let raced = false
    f.domain.commit = async (id, batch) => {
        if (!raced) {
            raced = true
            const competing = await f.core.domain.commit(id, {
                base: batch.base,
                author: EXECUTE_AUTHOR,
                records: [{ ...productRecord(), id: "replacement-product" }],
            })
            assert.ok(competing.ok)
        }
        return commit(id, batch)
    }
    await f.driver.restoreFirst(facts())
    assert.equal(f.batches.length, 1)
    const view = await f.core.domain.view(SESSION, { presented: false })
    const live = view.records.find((entry) => entry.id === "head")!
    assert.equal(!!live.retired || live.masked, false, "this is not metadata removal")
    f.driver.observePrepared(prepared(1, view.revision))
    f.driver.observePrepared(prepared(2, view.revision))
    assert.equal(f.m.logs.filter((log) => /past one|included/.test(log.message)).length, 0)
    assert.equal(f.warnings.length, 0)
})

test("R77 F1: revert reviving an accepted head revokes its effect proof until a new restoration lands", async () => {
    const f = await fixture()
    const authorSeq = f.core.drive.snapshot().clock + 1 // the revert below deletes exactly this row
    f.core.drive.append(row(authorSeq, "restore-author", "user", { text: "new author boundary" }))
    f.config.tools.settings.appliedCallPlaceholders = false
    f.m.time(10)
    await f.driver.restoreFirst(facts())
    const accepted = (await f.core.domain.view(SESSION, { presented: false })).revision
    await f.core.drive.revert(authorSeq)
    f.driver.invalidate(SESSION, "revert")
    const revived = await f.core.domain.view(SESSION, { presented: false })
    assert.ok(revived.revision >= accepted)
    assert.equal(!!revived.records.find((entry) => entry.id === "head")!.retired, false)
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>((resolve) => (release = resolve))
    const reached = new Promise<void>((resolve) => (entered = resolve))
    f.bodyBarrier(async () => {
        entered()
        await waiting
    })
    f.m.time(30)
    const repair = f.driver.restoreFirst(facts())
    await reached
    f.m.time(50)
    f.driver.observePrepared(prepared(1, revived.revision))
    assert.equal(f.m.logs.filter((log) => log.message.includes("included")).length, 0)
    const rows = await f.core.domain.bodies(SESSION, [target.messageID], {
        presented: true,
        boundary: "latest",
    })
    const stage = rows[0] as any
    assert.deepEqual(
        stage.content.find((part: any) => part.id === target.callID).state.input,
        previous,
    )
    f.m.time(70)
    release()
    await repair
    const repaired = (await f.core.domain.view(SESSION, { presented: false })).revision
    f.m.time(90)
    f.driver.observePrepared(prepared(2, repaired))
    const included = f.m.logs.filter((log) => log.message.includes("included"))
    assert.equal(included.length, 1)
    assert.equal(included[0].details.acceptedRevision, repaired)
    assert.equal(included[0].details.count, 1)
    assert.equal(included[0].details.acceptedMs, 60, "the original episode start survives revert")
    assert.equal(included[0].details.visibleMs, 80)
})

async function warmFallback() {
    const f = await fixture([productRecord(), qualifiedHead("character"), qualifiedNote("character")], EXECUTE_AUTHOR)
    f.counter(() => {
        throw new Error("counter still unavailable")
    })
    for (let n = 0; n < 4; n++) {
        await f.driver.preRender(facts(), {} as any)
        await f.drain()
        if (!f.driver.status(SESSION).pending) break
    }
    assert.equal(f.driver.status(SESSION).pending, false)
    assert.equal(f.driver.status(SESSION).fallback, 2, "the character pair's two records await their recount")
    return f
}

test("R77 F2: a complete preparation reads and counts a warm fallback once, failing or recovering its basis", async () => {
    for (const recovers of [false, true]) {
        const f = await warmFallback()
        if (recovers) f.counter((text) => text.length)
        const before = f.calls,
            writes = f.batches.length,
            current = facts()
        await f.driver.preRender(current, {} as any)
        await f.drain()
        assert.deepEqual(
            Object.fromEntries(
                Object.entries(f.calls).map(([key, value]) => [
                    key,
                    value - before[key as keyof typeof before],
                ]),
            ),
            // CP-ctx-088 Revision 8 (code review M1): a recovery promotion raises the generation, so one
            // background job re-plans the call under the serving form (one view, one bodies read). This pair is
            // already in that form, so the job writes nothing: still one write, the promotion. CP-ctx-090: the
            // recount and the re-plan each count the pair's four texts (stored input, raw result, `{}`, note).
            recovers ? { view: 3, bodies: 2, count: 8 } : { view: 2, bodies: 1, count: 1 },
        )
        assert.equal(f.batches.length - writes, recovers ? 1 : 0)
        assert.equal(f.driver.status(SESSION).fallback, recovers ? 0 : 2)
        const view = await f.core.domain.view(SESSION, { presented: false, bodies: true })
        const pair = view.records.filter(
            (entry) =>
                !entry.retired && !entry.masked && (entry.meta as any)?.kind === "applied-call",
        )
        const byField = (name: string) => pair.find((entry) => (entry.record as any).field === name)!
        assert.equal(pair.length, 2)
        assert.deepEqual((byField("tool.input").record as any).value, (qualifiedHead() as any).value)
        assert.equal((byField("tool.output").record as any).value, (qualifiedNote() as any).value)
        for (const live of pair) assert.equal((live.meta as any).basis, recovers ? "token" : "character")
        f.driver.observePrepared(prepared(1, view.revision))
        f.driver.observePrepared(prepared(2, view.revision))
        assert.equal(f.m.logs.filter((log) => /past one|included/.test(log.message)).length, 0)
        if (recovers) {
            // Code review R2-N1: the re-plan's reads ran in its background job, counted above. Consuming its
            // no-op plan costs the next preparation one metadata view; the preparation after reads nothing.
            for (const expected of [{ view: 1, bodies: 0, count: 0 }, { view: 0, bodies: 0, count: 0 }]) {
                const mark = { ...f.calls }
                await f.driver.preRender(facts(), {} as any)
                await f.drain()
                assert.deepEqual(
                    Object.fromEntries(Object.entries(f.calls).map(([key, value]) => [key, value - mark[key as keyof typeof mark]])),
                    expected,
                )
            }
        }
    }
})

test("R77 F2: only the same facts and generation skip the late mandatory pass", async () => {
    for (const change of ["none", "facts", "lifecycle", "counter", "suppression"] as const) {
        const f = await warmFallback(),
            current = facts()
        await f.driver.restoreFirst(current)
        const before = f.calls
        let metadata = 0
        const view = f.domain.view
        f.domain.view = (id, options) => {
            if (!options.bodies) metadata++
            return view(id, options)
        }
        if (change === "lifecycle") f.driver.invalidate(SESSION, "reconcile")
        if (change === "counter")
            f.counter(() => {
                throw new Error("B unavailable")
            }, "B")
        if (change === "suppression") f.suppressed.add(1)
        await f.driver.afterRestore(change === "facts" ? { ...current } : current, {} as any)
        await f.drain()
        if (change === "none") assert.deepEqual(f.calls, before)
        assert.equal(metadata > 0, change !== "none", change)
        if (change === "counter" || change === "suppression")
            assert.ok(
                (await f.core.domain.view(SESSION, { presented: false })).records.find(
                    (entry) => entry.id === "head",
                )!.retired,
            )
    }
})

test("R77 restoreFirst splits a deferred restoring supersession from optional new hides", async () => {
    const f = await fixture()
    const view = await f.core.domain.view(SESSION, { presented: false })
    const restoring = {
        ...head,
        id: "restoring",
        value: { content: { summary: full.content.summary, other: "[applied]" } },
    }
    const hiding = {
        ...head,
        id: "new-hide",
        target: { messageID: mid("body"), callID: "call_BODY" },
    }
    f.driver.applied(
        SESSION,
        {
            records: [],
            retire: [],
            supersede: [],
            deferred: [hiding, restoring],
            waiting: 0,
            deferredSupersede: [{ by: "restoring", ids: ["head"] }],
        },
        view.revision,
    )
    await f.driver.restoreFirst(facts())
    assert.equal(f.batches.length, 1)
    assert.deepEqual(
        f.batches[0].records.map((record) => record.id),
        ["restoring"],
    )
    const current = await f.core.domain.view(SESSION, { presented: false })
    assert.equal(
        current.records.some((entry) => entry.id === "new-hide"),
        false,
    )
    assert.equal(f.jobs, 0)
    await f.driver.afterRestore(facts(), {} as any)
    assert.equal(
        f.batches.length,
        1,
        "an early accepted partial batch invalidates the old optional values",
    )
})

test("R77 restoreFirst skips new-hide-only deferred body work entirely", async () => {
    const f = await fixture(),
        revision = (await f.core.domain.view(SESSION, { presented: false })).revision
    f.driver.applied(
        SESSION,
        {
            records: [],
            retire: [],
            supersede: [],
            waiting: 0,
            deferred: [
                {
                    ...head,
                    id: "optional",
                    target: { messageID: mid("body"), callID: "call_BODY" },
                },
            ],
        },
        revision,
    )
    // Even a harmless intervening owner-state write cannot turn an optional hide
    // into a deadline-critical full replan.
    assert.ok((await f.core.domain.commit(SESSION, { base: revision, author: { kind: "preparation" },
        records: [], state: { version: 1, blob: { test: "unrelated-state-only" } } })).ok)
    f.bodyBarrier(async () => {
        throw new Error("optional hiding read before restore finished")
    })
    await f.driver.restoreFirst(facts())
    assert.deepEqual(f.calls, { view: 1, bodies: 0, count: 0 }, "a stale pure hide must not trigger a full-record replan either")
    assert.equal(f.batches.length, 0)
    assert.equal(f.warnings.length, 0)
    assert.equal(f.jobs, 0)
})

test("R77 restoreFirst does not commit a value/meta-identical deferred supersession", async () => {
    const f = await fixture(),
        revision = (await f.core.domain.view(SESSION, { presented: false })).revision
    f.driver.applied(
        SESSION,
        {
            records: [],
            retire: [],
            supersede: [],
            waiting: 0,
            deferred: [{ ...head, id: "same-value" }],
            deferredSupersede: [{ by: "same-value", ids: ["head"] }],
        },
        revision,
    )
    await f.driver.restoreFirst(facts())
    assert.equal(f.batches.length, 0)
    assert.equal(f.jobs, 0)
})

test("R77 F2: genuine deferred basis upkeep is early but never reported as restoration; a different target is not upkeep", async () => {
    for (const sameTarget of [true, false]) {
        const f = await fixture(),
            current = facts()
        f.counter(() => {
            throw new Error("counter unavailable")
        })
        const revision = (await f.core.domain.view(SESSION, { presented: false })).revision
        f.driver.applied(
            SESSION,
            {
                records: [],
                retire: [],
                supersede: [],
                waiting: 0,
                deferred: [
                    {
                        ...head,
                        id: "basis-upkeep",
                        meta: { ...(head.meta as object), basis: "character" },
                        ...(sameTarget
                            ? {}
                            : { target: { messageID: mid("body"), callID: "call_BODY" } }),
                    },
                ],
                deferredSupersede: [{ by: "basis-upkeep", ids: ["head"] }],
            },
            revision,
        )
        await f.driver.restoreFirst(current)
        assert.equal(f.batches.length, sameTarget ? 1 : 0)
        if (sameTarget) {
            assert.deepEqual(
                f.batches[0].records.map((record) => record.id),
                ["basis-upkeep"],
            )
            const before = f.calls
            await f.driver.afterRestore(current, {} as any)
            await f.drain()
            assert.deepEqual(
                f.calls,
                { view: before.view + 1, bodies: before.bodies + 1, count: before.count },
                "only the legitimate optional job reads; the already-tried fallback is not recounted",
            )
            assert.equal(f.jobs, 1)
            const latest = (await f.core.domain.view(SESSION, { presented: false })).revision
            f.driver.observePrepared(prepared(1, latest))
            f.driver.observePrepared(prepared(2, latest))
            assert.equal(f.m.logs.filter((log) => /past one|included/.test(log.message)).length, 0)
        }
    }
})

test("R77 selection set differences raise history repair without a manual invalidation, including in-place mutation", async () => {
    const f = await fixture(),
        before = await f.core.domain.view(SESSION, { presented: false })
    const result = await f.core.domain.commit(SESSION, {
        base: before.revision,
        author: { kind: "preparation" },
        ...productBatch([productRecord()]),
    })
    assert.ok(result.ok)
    await f.driver.restoreFirst(facts())
    assert.equal(f.batches.length, 0, "unchanged empty suppression does not restore")
    f.suppressed.add(1)
    await f.driver.restoreFirst(facts())
    assert.equal(f.batches.length, 1)
    assert.ok(f.batches[0].retire?.includes("head"))
    const revision = (await f.core.domain.view(SESSION, { presented: false })).revision
    f.driver.observePrepared(prepared(1, revision))
    assert.equal(
        f.m.logs.find((log) => log.message.includes("included"))?.details.cause,
        "suppression-change",
    )
})

test("R77 preparation observer distinguishes plan/basis-only replacement, uncertain raw absence, and proven removal", async () => {
    const m = meter(),
        o = m.observation,
        run = o.begin(SESSION, true)
    const view = {
        revision: 1,
        rows: [{ id: target.messageID, seq: 3 }],
        records: [
            {
                id: "head",
                targets: [target.messageID],
                record: head,
                meta: head.meta,
                masked: false,
            },
        ],
    } as unknown as CoreView
    let reads = 0
    let rows: any[] = []
    const core = {
        bodies: async () => {
            reads++
            return rows
        },
    } as unknown as RecordCore
    const observe = (found: typeof target, required: boolean) =>
        o.target(run, found, required, "retirement")
    await prepareAppliedCallRestore(core, SESSION, view, { records: [] }, observe)
    assert.equal(reads, 0, "a plan without transitions is not a restoration")
    // A known metadata row with unavailable raw bytes is NOT evidence of removal.
    assert.deepEqual(
        await prepareAppliedCallRestore(
            core,
            SESSION,
            view,
            { records: [], retire: ["head"] },
            observe,
        ),
        [],
    )
    o.prepared(prepared(1))
    o.prepared(prepared(2))
    assert.equal(m.logs.length, 1)
    rows = [{ id: target.messageID, type: "assistant", content: [] }]
    await prepareAppliedCallRestore(core, SESSION, view, { records: [], retire: ["head"] }, observe)
    o.prepared(prepared(3))
    assert.equal(m.logs.length, 1, "a proven removed call drops, not completes, its episode")
    rows = [
        {
            id: target.messageID,
            type: "assistant",
            content: [tool(target.callID, "compress", full)],
        },
    ]
    await prepareAppliedCallRestore(
        core,
        SESSION,
        view,
        {
            records: [
                { ...head, id: "basis", meta: { ...(head.meta as object), basis: "character" } },
            ],
            supersede: [{ by: "basis", ids: ["head"] }],
        },
        observe,
    )
    o.prepared(prepared(4))
    o.prepared(prepared(5))
    assert.equal(m.logs.length, 1, "basis-only replacement never starts an episode")
    const removed = { ...view, rows: [] }
    rows = []
    await prepareAppliedCallRestore(
        core,
        SESSION,
        removed,
        { records: [], retire: ["head"] },
        observe,
    )
    o.prepared(prepared(6))
    o.prepared(prepared(7))
    assert.equal(m.logs.length, 1, "proven removed metadata row also drops a candidate")
})
