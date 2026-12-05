/**
 * CP-ctx-103 A2 (review r6, GPT-6.2 Astra, Dec 5): work that outlives its lifetime cannot reach its successor.
 * The lifetime registry and lifetime-scoped holders (lib/host/v2/lifetimes.ts), and the review's findings 1, 2 and 4
 * on the services fixture and the C0 fake (pin 21e32117e2). Findings 3 and 5 are in host-v2-floor.test.ts and
 * host-v2-a7-presentation.test.ts, beside their fixtures.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import type { PreRenderFacts, View } from "../lib/host/v2/owner-contract"
import { LifetimeCells, createSessionLifetimes, sessionLifetimes } from "../lib/host/v2/lifetimes"
import { observeHandoverContext } from "../lib/host/v2/handover"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import type { PolicyBasis } from "../lib/host/v2/policy-view"
import type { ShellResultSpan } from "../lib/host/v2/shell-rows"
import { harness, id, request } from "./host-v2-services-fixture"
import { beginIcmApplication } from "../lib/host/v2/state-commit"
import { loadA3HostConversion } from "./host-v2-a3-phaseb-host"

const raw = (core: ReturnType<typeof createFake>) => core.domain.view(SESSION, { presented: false })

/** Core hands the session back to native compaction and returns it to ICM, still registered here. */
async function returnToIcm(h: Awaited<ReturnType<typeof harness>>) {
    const before = await raw(h.core)
    assert.ok(await h.core.drive.handover(), "ICM handed the session over")
    assert.equal(await h.core.drive.enroll(facts()), true, "and Core returned it to ICM")
    const after = await raw(h.core)
    assert.ok(after.enrolledSeq! > before.enrolledSeq!, "a new enrollment, the same owner")
}

/** ICM hands over and leaves this place; another owner takes the session over. */
async function takeOver(h: Awaited<ReturnType<typeof harness>>) {
    assert.ok(await h.core.drive.handover())
    await h.releaseOwnerPlace()
    const z = await h.core.asOwner("fixture-z").register({ ...FOUNDATION_OWNER, owner: "fixture-z", owns: () => true } as any)
    assert.equal(await h.core.drive.enroll(facts()), true)
    assert.equal((await raw(h.core)).owner, "fixture-z")
    return z
}

test("CP-103 A2: a session's lifetime ends at a set-aside, another owner, or a newer enrollment; a stale view ends nothing", () => {
    const lifetimes = createSessionLifetimes(), id = "ses_lifetimes"
    const first = lifetimes.token(id)
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 4 }), undefined, "the first view only records its enrollment")
    assert.equal(lifetimes.current(id, first), true)
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 4 }), undefined, "the same enrollment: the same lifetime")
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 9 }), "returned", "a newer enrollment ends it")
    assert.equal(lifetimes.current(id, first), false)
    const second = lifetimes.token(id)
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 4 }), undefined, "a stale view ends nothing")
    assert.equal(lifetimes.current(id, second), true)
    assert.equal(lifetimes.observe(id, { owner: "fixture-z", enrolledSeq: 12 }), "not-managing", "another owner ends it")
    const third = lifetimes.token(id)
    assert.notEqual(third, second)
    assert.equal(lifetimes.observe(id, { owner: "fixture-z", enrolledSeq: 12 }), "not-managing")
    assert.equal(lifetimes.current(id, third), true, "the same other owner again ends nothing more")
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 15 }), "returned", "ICM's retake begins a new lifetime")
    const fourth = lifetimes.token(id)
    lifetimes.end(id)
    assert.equal(lifetimes.current(id, fourth), false, "a set-aside ends it")
    assert.equal(lifetimes.current("ses_other", lifetimes.token("ses_other")), true, "sessions are independent")
})

test("CP-103 A2: a lifetime-scoped holder drops what an ended lifetime's work writes or deletes", () => {
    const lifetimes = createSessionLifetimes(), cells = new LifetimeCells<string>(lifetimes), id = "ses_cells"
    const old = lifetimes.token(id)
    assert.equal(cells.set(id, old, "old"), true)
    lifetimes.end(id)
    assert.equal(cells.get(id), undefined, "the ended lifetime's value is invisible")
    const current = lifetimes.token(id)
    assert.equal(cells.set(id, old, "late"), false, "a late write under the old token does nothing")
    assert.equal(cells.get(id), undefined)
    assert.equal(cells.set(id, current, "successor"), true)
    cells.delete(id, old)
    assert.equal(cells.get(id), "successor", "a late delete under the old token leaves the successor's value")
    cells.delete(id, current)
    assert.equal(cells.get(id), undefined, "the owner of a value deletes it")
    assert.equal(cells.set(id, current, "again"), true)
    cells.forget(id)
    assert.equal(cells.get(id), undefined, "the lifecycle's own discard removes whatever is there")
})

test("CP-103 A2 (review r6 finding 1): a preparation the session has moved past publishes no request facts", async () => {
    for (const arm of ["control: no newer preparation", "a newer preparation after a return"] as const) {
        let hold: Promise<void> | undefined, reached!: () => void
        const observed: PreRenderFacts[] = []
        const h = await harness(undefined, {
            // The refresh read of the first preparation samples the session now and answers late.
            wrapView: (view) => async (...args) => {
                const result = await view(...args)
                const options = args[1] as { bodies?: boolean; boundary?: unknown } | undefined
                if (hold && options?.bodies === true && typeof options.boundary === "object") {
                    const gate = hold
                    hold = undefined
                    reached()
                    await gate
                }
                return result
            },
            wrapObserveFacts: (observe) => (facts) => { observed.push(facts); observe(facts) },
        })
        try {
            await h.prepare()
            const head = await raw(h.core)
            assert.ok((await h.core.domain.commit(SESSION, { base: head.revision, author: { kind: "operator" }, records: [] })).ok,
                "a later revision makes the next preparation refresh its accounting")
            let release!: () => void
            hold = new Promise<void>((resolve) => { release = resolve })
            const arrived = new Promise<void>((resolve) => { reached = resolve })
            const first = h.prepare(undefined, { context: 120_000, input: 120_000, output: 200, auto: false, ceiling: 120_000 })
            await arrived
            let second: PreRenderFacts | undefined
            if (arm === "a newer preparation after a return") {
                await returnToIcm(h)
                second = await h.prepare(undefined, { context: 900_000, input: 900_000, output: 200, auto: false, ceiling: 900_000 })
                assert.equal(observed.at(-1), second, "the newer preparation published its facts")
            }
            release()
            const late = await first
            if (arm === "control: no newer preparation") {
                assert.equal(observed.at(-1), late, "control: the session's current preparation publishes its facts")
                continue
            }
            assert.equal(observed.at(-1), second, "the obsolete preparation published nothing over the newer request's facts")
            assert.equal(observed.indexOf(late), -1, "and nothing at all")
        } finally { await h.close() }
    }
})

/** The request Core renders now, from the session's own presentation (withholding included). */
function rendered(h: Awaited<ReturnType<typeof harness>>, f: PreRenderFacts, name: string) {
    const presented = h.core.drive.present({}, f.model), host = loadA3HostConversion()
    const converted = host.convert(presented.rows.map((row) => row.message), h.core.drive.snapshot().rows.map((row) => row.message), presented.labels, f.model)
    const final = host.finish(converted.messages, presented.labels, converted.sources)
    return { assistantMessageID: id(name), attempt: 0, request: request(final.messages), sources: final.sources }
}
const small = { context: 12_000, input: 12_000, output: 200, auto: false, ceiling: 12_000 }
const liveWithholding = (view: View) => view.records.filter((entry) => !entry.retired && (entry.meta as { kind?: string } | undefined)?.kind === "withholding")

const RESTORED = "ICM restores this request's session: its hold ended and resumed during the request"
const tailSeq = (view: View) => view.rows.filter((row) => row.type === "assistant").at(-1)!.seq

test("CP-103 R9 (review r8 findings B1, B2): a request that first sees a return after preRender is counted on an entry restored for it: one answer, one floor commit, no failure for Core", async () => {
    for (const arm of ["control: same enrollment", "reference: preRender itself sees the return", "B1: preRender parked behind ICM's own application", "B2: another reader ended the entry first, after a prior project failure"] as const) {
        const h = await harness()
        try {
            await h.prepare(undefined, small)
            const first = h.owner.sessions.get(SESSION)!
            first.policy!.contextAwareness.managementPhaseActive = true
            first.policy!.promotedCallIds.add("call_r9_grant")
            const mark = h.commits.length
            let f: PreRenderFacts
            if (arm.startsWith("reference")) {
                await returnToIcm(h)
                f = await h.prepare(undefined, small)
                assert.notEqual(h.owner.sessions.get(SESSION), first, "reference: the preparation restored the entry")
            } else if (arm.startsWith("B1")) {
                // Native order (Astra r8 B1): Core returned the session to ICM before this preRender, but ICM's own application
                // (an operator sweep) still runs, so the preparation parks without the warm refresh that would see the return.
                const app = beginIcmApplication(h.context, SESSION, first)
                await returnToIcm(h)
                f = await h.prepare(undefined, small)
                assert.equal(h.owner.sessions.get(SESSION), first, "B1: the preparation parked without seeing the return")
                assert.ok(h.logs.includes("ICM preparation skipped behind its own running application"))
                app.finish()
            } else if (arm.startsWith("B2")) {
                f = await h.prepare(undefined, small)
                // A project failure Core already counted: one more and the session is failing.
                const hooks = h.driver.hooks as { project: typeof h.driver.hooks.project }, project = hooks.project
                hooks.project = async () => { hooks.project = project; throw new Error("planted project failure") }
                assert.equal(await h.core.drive.project({ ...f, ...rendered(h, f, "r9_strike") } as any), undefined, "the planted failure")
                await returnToIcm(h)
                await h.context.view(SESSION, { presented: false, boundary: "latest" })
                assert.equal(first.policy, null, "B2: another reader's view ended the entry before project")
            } else {
                assert.ok((await h.core.domain.commit(SESSION, { base: (await raw(h.core)).revision, author: { kind: "operator" }, records: [] })).ok)
                f = await h.prepare(undefined, small)
            }
            const head = await raw(h.core)
            const projected = await h.core.drive.project({ ...f, revision: head.revision, ...rendered(h, f, `r9_${arm.length}`) } as any)
            assert.deepEqual(h.core.drive.warnings().filter((warning) => warning.hook === "project"), [], "project answered within its budget")
            assert.ok(projected && projected.figure > 0 && projected.overTrigger, `${arm}: the request has ICM's figure (${projected?.figure})`)
            assert.equal(h.core.drive.status().status, "active", `${arm}: Core counts no project failure`)
            const entry = h.owner.sessions.get(SESSION)!
            if (arm.startsWith("control")) {
                assert.equal(entry, first, "control: the entry stays")
                assert.equal(h.logs.includes(RESTORED), false)
            } else if (!arm.startsWith("reference")) {
                assert.notEqual(entry, first, `${arm}: a fresh entry for the current enrollment`)
                assert.equal(first.policy, null)
                assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false, "no phase carried")
                assert.equal(entry.policy!.promotedCallIds.size, 0, "no grant carried")
                assert.deepEqual(entry.policy!.stagedOps, [], "no queue carried")
                // B1's parked preparation restored the entry itself; B2's projection restored it for its request.
                assert.equal(h.logs.filter((text) => text === RESTORED).length, arm.startsWith("B2") ? 1 : 0, `${arm}: restorations`)
            }
            // Condition 1: the restoration's own write is the one a preparation makes after a return (Core's reset owed at
            // the handover, as the reference arm's preRender makes it), once; the projection itself commits nothing.
            const own = h.commits.slice(mark).map((commit) => ({ author: commit.author.kind, records: commit.records.length, state: commit.state !== undefined }))
            assert.deepEqual(own, arm.startsWith("control") ? [] : [{ author: "preparation", records: 0, state: true }], `${arm}: ICM's own writes`)
            // Condition 1: one floor for the request, with the restored entry's authority.
            const before = liveWithholding(await h.core.domain.view(SESSION, { presented: false, bodies: true })).length
            const now = await raw(h.core)
            const floored = await h.core.drive.floor({ sessionID: SESSION, revision: now.revision, projected: projected!.figure, tailSeq: tailSeq(now), mode: "prepare" })
            assert.equal(floored.floor.accepted, "commit", `${arm}: the floor batch is accepted`)
            assert.equal(floored.results.filter((result) => result.ok).length, 1, "one accepted floor commit")
            assert.ok(liveWithholding(await h.core.domain.view(SESSION, { presented: false, bodies: true })).length > before, "and it withholds")
        } finally { await h.close() }
    }
})

test("CP-103 R9 (review r8 finding B2): a late round after Core stopped waiting for project waits for the request's restoration and second projection, and withholds", async () => {
    for (const arm of ["control: the projection finished before the late round", "the late round arrives while the restoration still runs"] as const) {
        let hold: Promise<void> | undefined, reached!: () => void
        const h = await harness(undefined, {
            // The restoration's cold read of the session answers only when released.
            wrapView: (view) => async (...args) => {
                const options = args[1] as { bodies?: boolean; boundary?: unknown } | undefined
                if (hold && options?.boundary === "latest" && !options.bodies) {
                    const gate = hold
                    hold = undefined
                    reached()
                    await gate
                }
                return view(...args)
            },
        })
        try {
            await h.prepare(undefined, small)
            const first = h.owner.sessions.get(SESSION)!
            const f = await h.prepare(undefined, small)
            await returnToIcm(h)
            await h.context.view(SESSION, { presented: false, boundary: "latest" })
            assert.equal(first.policy, null, "another reader ended the entry")
            const head = await raw(h.core)
            let release!: () => void
            const gate = new Promise<void>((resolve) => { release = resolve })
            const arrived = new Promise<void>((resolve) => { reached = resolve })
            if (!arm.startsWith("control")) hold = gate
            // Core stopped waiting for project: its answer is not awaited before the late round.
            const projecting = Promise.resolve(h.owner.registration.hooks.project({ ...f, revision: head.revision, ...rendered(h, f, "r9_late") } as any))
            if (arm.startsWith("control")) await projecting
            else await arrived
            const lateInput = async () => {
                const now = await raw(h.core)
                return { sessionID: SESSION, revision: now.revision, projected: 0, target: 0, rejected: { message: "prompt is too long" },
                    counts: { input: 13_000, limit: 12_000, unit: "tokens" }, tailSeq: tailSeq(now), mode: "late" } as any
            }
            const before = liveWithholding(await h.core.domain.view(SESSION, { presented: false, bodies: true })).length
            const late = h.owner.registration.hooks.floor(await lateInput())
            if (!arm.startsWith("control")) {
                assert.equal(h.owner.sessions.has(SESSION), false, "the late round began before the restoration finished")
                release()
            }
            const proposal = await late
            assert.ok(proposal.commit, `${arm}: the late floor proposes a batch on the restored entry`)
            const accepted = await h.core.domain.commit(SESSION, { ...proposal.commit!, author: { kind: "operator" } } as any)
            assert.ok(accepted.ok, "and Core can accept it")
            assert.ok(liveWithholding(await h.core.domain.view(SESSION, { presented: false, bodies: true })).length > before, "it withholds")
            assert.ok((await projecting).figure > 0, "the request's own projection answered too")
        } finally { await h.close() }
    }
})

test("CP-103 R9 (condition 2): another owner's session is never restored for a request; no figure, no commit", async () => {
    const h = await harness()
    let other: { dispose(): Promise<void> } | undefined
    try {
        const f = await h.prepare(undefined, small)
        const first = h.owner.sessions.get(SESSION)!
        other = await takeOver(h)
        const head = await raw(h.core), commits = h.commits.length
        await assert.rejects(Promise.resolve(h.owner.registration.hooks.project({ ...f, revision: head.revision, ...rendered(h, f, "r9_takeover") } as any)),
            /hold on this session ended|not managing this session now/, "no ICM figure")
        assert.equal(first.policy, null)
        assert.equal(h.owner.sessions.has(SESSION), false, "nothing restored")
        assert.equal(h.logs.includes(RESTORED), false, "no restoration was attempted")
        assert.equal(h.commits.length, commits, "no commit")
        assert.equal(sessionLifetimes(h.context).foreign(SESSION), true)
    } finally { await other?.dispose(); await h.close() }
})

test("CP-103 A2 (review r6 finding 4): an accepted applied-call write notifies only the work that is still current", async () => {
    const call = (callID: string, name: string, input: object) => ({ type: "tool", id: callID, name,
        state: { status: "completed", input, content: [{ type: "text", text: "body" }] }, time: { created: 1, completed: 2 } })
    const fullInput = { targets: [{ id: "msg0001-abcdef", distillation: "retained findings and their warrant ".repeat(100) }] }
    for (const arm of ["control: the same lifetime", "the lifetime ended during the write"] as const) {
        const rows = [
            { seq: 1, message: decodeRow({ id: id("a2_user"), type: "user", text: "goal", time: { created: 1 } }) },
            { seq: 2, message: decodeRow({ id: id("a2_stage"), type: "assistant", agent: "build", model: facts().model,
                content: [call("call_A2STAGE", "extract-distill", fullInput)], time: { created: 2, completed: 3 } }) },
        ]
        const core = createFake(rows, { sessionID: SESSION })
        const entry = createIcmV2SessionState<PolicyBasis, ShellResultSpan>(); entry.policy = createSessionState(); entry.policy.sessionId = SESSION
        let gate: Promise<void> | undefined, landed!: () => void
        const accepted = new Promise<void>((resolve) => { landed = resolve })
        const context = { ...core.domain, commit: async (sessionID: typeof SESSION, batch: any) => {
            const result = await core.domain.commit(sessionID, batch)
            if (gate && result.ok) { const wait = gate; gate = undefined; landed(); await wait }
            return result
        } }
        const notified: string[] = []
        const cfg = (await import("../lib/config")).deepCloneConfig((await import("../lib/config")).defaultConfig)
        cfg.tools.settings.appliedCallPlaceholders = false // restore the existing placeholder below
        const reconciler = createAppliedCallReconciler({ core: context as any, config: cfg,
            select: () => ({ counter: { kind: "test", count: (text) => text.length, countBatch: (texts) => texts.join(" ").length }, suppressed: new Set() }),
            track() {}, restored: () => { notified.push("restored") }, committed: () => { notified.push("committed") },
            log() {}, warn() {} })
        const handle = await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
        try {
            await core.drive.enroll(facts())
            const start = await raw(core)
            assert.ok((await core.domain.commit(SESSION, { base: start.revision, author: { kind: "operator" }, records: [{
                id: "a2_input", kind: "replace", field: "tool.input", target: { messageID: id("a2_stage"), callID: "call_A2STAGE" },
                value: { targets: [{ id: "msg0001-abcdef", distillation: "applied product placeholder" }] },
                meta: { v: 2, kind: "applied-call", counter: "old", basis: "character" },
            }] })).ok)
            let release!: () => void
            gate = new Promise<void>((resolve) => { release = resolve })
            const run = reconciler.preRender({ ...facts((await raw(core)).revision) } as any, entry as any)
            await accepted
            if (arm === "the lifetime ended during the write") {
                // The activation's set-aside: the lifetime ends and its work is forgotten; a successor's work begins.
                sessionLifetimes(context).end(SESSION)
                reconciler.forget(SESSION)
                reconciler.status(SESSION)
            }
            release()
            await run
            const restored = (await core.domain.view(SESSION, { presented: false, bodies: true })).records.find((record) => record.id === "a2_input")
            assert.equal(restored?.retired?.reason, "owner", `${arm}: Core accepted the restoration either way`)
            if (arm === "control: the same lifetime") assert.deepEqual(notified, ["committed", "restored"], "control: its work is notified")
            else assert.deepEqual(notified, [], "the ended lifetime's work notifies nothing its successor reads")
        } finally { reconciler.dispose(); await handle.dispose() }
    }
})

test("CP-103 A2: the activation's view wrapper advances the session lifetimes its holders read", async () => {
    let next: Record<string, unknown> = { owner: "icm", enrolledSeq: 4, revision: 1 }
    const core = { view: async () => next, commit: async () => ({ ok: true }) } as any
    const context = observeHandoverContext(core, () => {}, () => undefined)
    const lifetimes = sessionLifetimes(context), id = "ses_wrapper"
    await context.view(id as any, { presented: false } as any)
    const first = lifetimes.token(id)
    await context.view(id as any, { presented: false } as any)
    assert.equal(lifetimes.current(id, first), true, "control: the same enrollment again is the same lifetime")
    next = { owner: "icm", enrolledSeq: 9, revision: 2 }
    await context.view(id as any, { presented: false } as any)
    assert.equal(lifetimes.current(id, first), false, "a newer enrollment read through the wrapper ends the holders' lifetime")
    const second = lifetimes.token(id)
    next = { owner: "fixture-z", enrolledSeq: 12, revision: 3 }
    await context.view(id as any, { presented: false } as any)
    assert.equal(lifetimes.current(id, second), false, "another owner read through the wrapper ends it too")
})

test("CP-103 A2: a stale view neither ends a lifetime nor rewinds the newest enrollment seen", () => {
    const lifetimes = createSessionLifetimes(), id = "ses_stale"
    lifetimes.observe(id, { owner: "icm", enrolledSeq: 4 })
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 9 }), "returned")
    const token = lifetimes.token(id)
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 4 }), undefined, "a stale read")
    assert.equal(lifetimes.observe(id, { owner: "icm", enrolledSeq: 9 }), undefined, "the current enrollment again ends nothing")
    assert.equal(lifetimes.current(id, token), true)
})
