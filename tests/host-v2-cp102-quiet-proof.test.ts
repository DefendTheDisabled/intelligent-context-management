/**
 * CP-ctx-102: the restore selection's quiet proof with an aliased model.
 *
 * `quiet()` reuses the warm selection only when it can prove that derive would resolve the reading's
 * counter to the arithmetic already active. Before this CP the proof asked that BOTH the reading's API
 * identity and the same identity with no API ID resolve to the active counter. For a model configured
 * under an alias of its API ID (`opus-5-5` serving `claude-opus-5-5`) the second never does: with no API
 * ID the registry has nothing to recognize and returns its declared legacy fallback. Every preparation
 * then re-derived from two full Core views. CP-102 proves with the one identity derive's own currency
 * resolves (`readingCurrencyIdentity`, factored out of `observeReadingCurrency`), when the pair fails.
 *
 * The oracle is the CP-096 style twin run: one script, with the exact proof on and off, compared step by
 * step: the selection each consumer took, and the prepared request bytes. Off, the aliased route derives
 * (records-current); on, it reuses. Any difference is a reuse derive would not have returned.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, model as baseModel, tool } from "./host-v2-a3-phaseb-fixture"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { setQuietExactProofForTests, setRestoreSelectionObserverForTests } from "../lib/host/v2/cold-selection"
import type { AppliedCallSelection } from "../lib/host/v2/applied-call-policy"
import { injectedModernRegistry } from "./cp058-injected-modern-registry"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { observeReadingCurrency, readingCurrencyIdentity } from "../lib/state/reading-provenance"
import { readAccountingReading } from "../lib/host/v2/accounting"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { formatMessageRef } from "../lib/ref-grammar"

type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
type Path = "quiet" | "records-current" | "full"
type Taken = { kind: string; count: number; batch: string; suppressed: number[] }

const SILENT = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return this } } as any

/** Each route: the configured model, the API ID Core binds, and the registry that serves it. The Claude routes use
 * the injected Opus counter (no artifact load); the others use the production registry. */
const ROUTES = {
    "claude-alias": { model: { id: "opus-alias", providerID: "anthropic" }, api: "claude-opus-5", registry: async () => (await injectedModernRegistry()).registry },
    "claude-plain": { model: { id: "claude-opus-5", providerID: "anthropic" }, api: "claude-opus-5", registry: async () => (await injectedModernRegistry()).registry },
    "gpt-plain": { model: { id: "gpt-6-astra", providerID: "openai" }, api: "gpt-6-astra", registry: async () => createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger: SILENT }) },
    "gpt-alias": { model: { id: "gpt-alias", providerID: "openai" }, api: "gpt-6-astra", registry: async () => createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger: SILENT }) },
    legacy: { model: undefined, api: undefined, registry: async () => undefined },
} as const
type Route = keyof typeof ROUTES

async function fixtureFor(route: Route, snapshot?: Parameters<typeof createA3Fixture>[0] extends infer O ? O extends { snapshot?: infer S } ? S : never : never) {
    const spec = ROUTES[route]
    const ordinaryCounters = await spec.registry()
    return createA3Fixture({ carrier: "allow", snapshot,
        ...(spec.model ? { model: spec.model as any, apiModelID: spec.api } : {}),
        ...(ordinaryCounters ? { ordinaryCounters } : {}),
        change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
}

const PROBE = "Reference text for the counter. ".repeat(50)
const taken = (value: AppliedCallSelection): Taken =>
    ({ kind: value.counter.kind, count: value.counter.count(PROBE), batch: JSON.stringify(value.counter.countBatch([PROBE, "b"])), suppressed: [...value.suppressed].sort() })

/** The path each preparation of `run` took and the selection each consumer took (the restore selection's own observer). */
async function observe(run: () => Promise<unknown>) {
    const paths: Path[] = [], selected: Taken[] = []
    setRestoreSelectionObserverForTests({ path: (_id, _facts, path) => paths.push(path), selected: (_id, _facts, value) => selected.push(taken(value)) })
    try { await run() } finally { setRestoreSelectionObserverForTests(undefined) }
    return { paths, selected }
}

const withExactProof = async <T>(enabled: boolean, run: () => Promise<T>) => {
    setQuietExactProofForTests(enabled)
    try { return await run() } finally { setQuietExactProofForTests(true) }
}

// --- request-byte comparison, as CP-096's equivalence (minted UUIDs relabelled per run, everything else exact) ---
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const minted = (records: readonly { id: string }[]) => new Set(records.flatMap((record) => record.id.match(UUID) ?? []))
const canonical = (text: string, ids: ReadonlySet<string>, seen: Map<string, string>) =>
    text.replace(UUID, (uuid) => {
        if (!ids.has(uuid)) return uuid
        if (!seen.has(uuid)) seen.set(uuid, `\u0000${seen.size}\u0000`)
        return seen.get(uuid)!
    })
const firstDifference = (a: string, b: string) => {
    let at = 0
    while (at < a.length && at < b.length && a[at] === b[at]) at++
    return at === a.length && at === b.length ? undefined : { at, a: a.slice(Math.max(0, at - 120), at + 160), b: b.slice(Math.max(0, at - 120), at + 160) }
}
const filler = (n: number, seed: string) => (seed + " ").repeat(Math.ceil(n / (seed.length + 1))).slice(0, n)

type Entry = { k: string; request: string; paths: Path[]; selected: Taken[]; views: number }

/** One script: ordinary turns, one deliberate application (staged in one row, executed from the next), more turns, a
 * restart, and turns in the new process. Every preparation is observed. */
async function scripted(route: Route) {
    const spec = ROUTES[route]
    let h = await fixtureFor(route)
    const trace: Entry[] = []
    const measure = async (k: string) => {
        const before = h.selectionViews.length
        let step!: Awaited<ReturnType<Fixture["prepare"]>>
        const seen = await observe(async () => { step = await h.prepare(k) })
        trace.push({ k, request: JSON.stringify({ system: step.event.system, messages: step.request.messages }),
            paths: seen.paths, selected: seen.selected, views: h.selectionViews.slice(before).reduce((a, b) => a + b, 0) })
        return step
    }
    const turn = async (k: string, total: number) => { await measure(k); await h.complete(k, total) }
    for (let i = 0; i < 4; i++) {
        h.append({ id: `msg_q_u${i}`, type: "user", text: filler(200, `User request ${i}`) })
        await h.complete(`msg_q_a${i}`, 10100 + i, [{ type: "text", text: `Reading file ${i}.` }, tool(`call_rd${i}qq`, filler(4000, `line ${i}`), "read", { path: `src/f${i}.ts` })])
    }
    for (let i = 0; i < 4; i++) await turn(`msg_q_w${i}`, 10200 + i * 10)
    // One deliberate application: compress the first two user/assistant pairs.
    const rows = (await h.context.view(h.sid, { presented: false })).rows
    const ref = (id: string) => formatMessageRef((rows.find((item: any) => item.id === id) as any).ordinal)
    const args = { topic: "early reads", content: { startId: ref("msg_q_u0"), endId: ref("msg_q_a1"), summary: filler(1500, "Early reads established the layout") } }
    await measure("msg_q_stage")
    h.append({ id: "msg_q_stage", type: "assistant", agent: "build", model: (spec.model ?? baseModel) as any,
        content: [tool("call_q_stage", "staged", "compress", args)] })
    const state = h.state()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.managementPhaseActiveLastStep = true
    state.phaseReason = "optimization-checkpoint"
    const staged = String(await createCompressTool(h.toolContext).execute(args as any, h.invocation("msg_q_stage", "call_q_stage")))
    assert.equal(h.state().stagedOps.length, 1, `staged: ${staged}`)
    await h.complete("msg_q_stage", 10300, [tool("call_q_stage", "staged", "compress", args)])
    await measure("msg_q_exec")
    h.append({ id: "msg_q_exec", type: "assistant", agent: "build", model: (spec.model ?? baseModel) as any,
        content: [{ type: "tool", id: "call_q_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }] })
    const result = String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_q_exec", "call_q_exec")))
    assert.match(result, /^Executed: 1 op/, result)
    h.state().contextAwareness.managementPhaseActive = false
    await h.complete("msg_q_exec", 10350, [{ type: "tool", id: "call_q_exec", name: "execute-management",
        state: { status: "completed", input: {}, content: [{ type: "text", text: "Executed: 1 op" }] }, time: { created: 900, completed: 901 } }])
    for (let i = 0; i < 4; i++) await turn(`msg_q_after${i}`, 10400 + i * 10)
    // A restart: a new process from the same stored history.
    const snapshot = h.core.drive.snapshot()
    await h.close()
    h = await fixtureFor(route, snapshot)
    for (let i = 0; i < 4; i++) await turn(`msg_q_resumed${i}`, 10500 + i * 10)
    const view = await h.context.view(h.sid, { presented: false, bodies: true })
    const ids = minted(view.records), uuids = new Map<string, string>()
    for (const entry of trace) entry.request = canonical(entry.request, ids, uuids)
    await h.close()
    return trace
}

const ALL: Route[] = ["claude-alias", "claude-plain", "gpt-plain", "gpt-alias", "legacy"]
const tails = (trace: Entry[], prefix: string) => trace.filter((entry) => entry.k.startsWith(prefix)).map((entry) => entry.paths.join(","))

for (const route of ALL) {
    test(`CP-102 differential (${route}): with and without the exact proof, every preparation takes the same selection and sends the same bytes`, async () => {
        const on = await scripted(route)
        const off = await withExactProof(false, () => scripted(route))
        assert.equal(on.length, off.length)
        for (const [index, entry] of on.entries()) {
            const other = off[index]
            assert.equal(entry.k, other.k)
            assert.ok(entry.selected.length > 0, `${entry.k}: its consumer took a selection`)
            assert.deepEqual(entry.selected, other.selected, `${entry.k}: the same selection, with and without the exact proof`)
            assert.equal(firstDifference(entry.request, other.request), undefined, `${entry.k}: byte-identical prepared request`)
        }
        const quietOn = on.filter((entry) => entry.paths.includes("quiet")).length
        const quietOff = off.filter((entry) => entry.paths.includes("quiet")).length
        if (route === "claude-alias") {
            // Calibration: without the exact proof the alias never reuses; with it, every steady-state turn does.
            assert.equal(quietOff, 0, `alias without the exact proof derives every time: ${JSON.stringify(off.map((e) => e.paths))}`)
            // w0 derives in full (no proof yet). Its reading (msg_q_a3) was appended without a request, so its
            // accounting bound no API ID and the active counter is the legacy fallback. w1's reading was requested
            // with the API ID, so derive moves to the Opus counter: a genuine transition the exact proof must not
            // reuse across (records-current). From w2 on, steady state.
            assert.deepEqual(tails(on, "msg_q_w"), ["full", "records-current", "quiet", "quiet"], "a transition derives; steady state reuses")
            const kind = (k: string) => on.find((entry) => entry.k === k)!.selected.at(-1)!.kind
            assert.notEqual(kind("msg_q_w0"), kind("msg_q_w1"), "calibration: w1 is a counter transition")
            assert.equal(kind("msg_q_w3"), "claudeUtokV5Opus")
            assert.deepEqual(tails(on, "msg_q_after").slice(1), ["quiet", "quiet", "quiet"], "after the application, steady state reuses again")
            assert.deepEqual(tails(on, "msg_q_resumed").slice(-2), ["quiet", "quiet"], "a resumed process reuses once it has accounted a reading")
            const views = (trace: Entry[]) => trace.reduce((sum, entry) => sum + entry.views, 0)
            assert.ok(views(on) < views(off), `fewer Core views with the exact proof: ${views(on)} vs ${views(off)}`)
        } else {
            // Unchanged routes: the pair already proves, so the exact proof changes no path.
            assert.deepEqual(on.map((entry) => entry.paths), off.map((entry) => entry.paths), `${route}: the same paths`)
            assert.ok(quietOn > 0, `${route}: calibration - the pair alone reuses`)
        }
    })
}

/** A native checkpoint (a compaction row) stored before the process starts: the loaded state owes a compaction reset,
 * which clears derive's request observations, until the owner's restore records the checkpoint. The exact proof must
 * not stand in for derive while a reset is owed at its proof's derive. (Core does not add a compaction row to a session
 * an owner manages (CP-ocp-097 17.3), so a checkpoint reaches a managed session only from before its enrollment.) */
async function scriptedCheckpoint(route: Route) {
    let h = await fixtureFor(route)
    const trace: Entry[] = []
    const measure = async (k: string) => {
        let step!: Awaited<ReturnType<Fixture["prepare"]>>
        const seen = await observe(async () => { step = await h.prepare(k) })
        trace.push({ k, request: JSON.stringify({ system: step.event.system, messages: step.request.messages }), paths: seen.paths, selected: seen.selected, views: 0 })
    }
    try {
        for (let i = 0; i < 4; i++) { await measure(`msg_c_w${i}`); await h.complete(`msg_c_w${i}`, 10200 + i * 10) }
        const seq = h.core.drive.snapshot().clock + 1
        h.core.drive.append({ seq, message: decodeRow({ id: "msg_c_cut", type: "compaction", status: "completed", reason: "manual",
            summary: "native checkpoint", model: ROUTES[route].model ?? baseModel, time: { created: (seq + 1) * 100 } }) })
        const snapshot = h.core.drive.snapshot()
        await h.close()
        h = await fixtureFor(route, snapshot)
        for (let i = 0; i < 5; i++) { await measure(`msg_c_after${i}`); await h.complete(`msg_c_after${i}`, 10400 + i * 10) }
        return trace
    } finally { await h.close() }
}

test("CP-102 differential (claude-alias, checkpoint before a restart): a proof whose derive owed a compaction reset is not reused", async () => {
    const on = await scriptedCheckpoint("claude-alias")
    const off = await withExactProof(false, () => scriptedCheckpoint("claude-alias"))
    assert.equal(on.length, off.length)
    for (const [index, entry] of on.entries()) {
        assert.deepEqual(entry.selected, off[index].selected, `${entry.k}: the same selection`)
        assert.equal(firstDifference(entry.request, off[index].request), undefined, `${entry.k}: byte-identical prepared request`)
    }
    // after0 derives in full in the new process (owing the reset); after1's proof descends from that derive, so the
    // exact proof declines and derive runs (records-current); from after2 the proof descends from a reset-free derive.
    assert.deepEqual(tails(on, "msg_c_after"), ["full", "records-current", "quiet", "quiet", "quiet"])
    assert.deepEqual(tails(off, "msg_c_after"), ["full", "records-current", "records-current", "records-current", "records-current"])
})
// --- Unit controls on the reuse decision itself ---

/** A warm alias session whose next preparation would reuse; `tamper` runs just before that measured preparation. */
async function aliasMeasured(tamper?: (h: Fixture, readingID: string) => void) {
    const h = await fixtureFor("claude-alias")
    try {
        for (let i = 0; i < 3; i++) { await h.prepare(`msg_u_w${i}`); await h.complete(`msg_u_w${i}`, 10200 + i * 10) }
        const readingID = "msg_u_w2"
        tamper?.(h, readingID)
        const bodiesBefore = h.calls.bodies
        const seen = await observe(() => h.prepare("msg_u_measured"))
        return { h, seen, bodies: h.calls.bodies - bodiesBefore }
    } catch (error) { await h.close(); throw error }
}

test("CP-102 positive: an aliased Claude session reuses, and its exact identity carries the API ID", async () => {
    const { h, seen } = await aliasMeasured((h, readingID) => {
        const state = h.state()
        assert.notEqual(state.ordinaryReadingIdentity, null, "calibration: a running process has accounted a reading")
        const forward = state.ordinaryRequestObservations.get(readingID)
        assert.ok(forward, "calibration: the reading's request was observed")
        assert.equal(forward.apiModelId, "claude-opus-5")
    })
    try {
        assert.deepEqual(seen.paths, ["quiet"])
        assert.equal(seen.selected.at(-1)?.kind, "claudeUtokV5Opus")
    } finally { await h.close() }
})

test("CP-102 calibration: without the exact proof the same aliased preparation derives (records-current)", async () => {
    const { h, seen } = await withExactProof(false, () => aliasMeasured())
    try { assert.deepEqual(seen.paths, ["records-current"]) } finally { await h.close() }
})

test("CP-102 negative: a restored-continuity state (no accounted reading identity) is not proved quietly", async () => {
    const { h, seen, bodies } = await aliasMeasured((h) => { h.state().ordinaryReadingIdentity = null })
    try {
        assert.deepEqual(seen.paths, ["records-current"], "derive decides when R1's history-reading inference could apply")
        assert.ok(bodies >= 1, "calibration: derive read the reading")
    } finally { await h.close() }
})

test("CP-102 negative: a reading whose request named another API model is not reused under the active counter", async () => {
    const { h, seen } = await aliasMeasured((h, readingID) => {
        const state = h.state()
        const forward = state.ordinaryRequestObservations.get(readingID)!
        const other = { ...forward, apiModelId: "unrecognized-model-x" }
        assert.notEqual(state.ordinaryCounters!.resolvePreferred(other).profileId, "claudeUtokV5Opus",
            "calibration: the substituted API ID resolves another counter")
        assert.notEqual(state.acceptedReadingBinding?.reading.messageId, readingID, "calibration: the reading is newer than the binding")
        state.ordinaryRequestObservations.set(readingID, other)
    })
    try {
        assert.deepEqual(seen.paths, ["records-current"], "the exact identity resolves another counter, so derive decides")
        assert.notEqual(seen.selected.at(-1)?.kind, "claudeUtokV5Opus", "and derive indeed moves off the active counter")
    } finally { await h.close() }
})

test("CP-102 negative: a recorded conflict on the reading's request is not reused", async () => {
    const { h, seen } = await aliasMeasured((h, readingID) => { h.state().ordinaryRequestObservations.set(readingID, null as any) })
    try { assert.deepEqual(seen.paths, ["records-current"]) } finally { await h.close() }
})

test("CP-102 unit: readingCurrencyIdentity is the identity observeReadingCurrency binds, and needs no history in a running process", async () => {
    const h = await fixtureFor("claude-alias")
    try {
        for (let i = 0; i < 3; i++) { await h.prepare(`msg_i_w${i}`); await h.complete(`msg_i_w${i}`, 10200 + i * 10) }
        const state = h.state()
        assert.notEqual(state.ordinaryReadingIdentity, null, "calibration: a running process")
        const selected = await readAccountingReading(h.context, h.sid, await h.reading())
        assert.ok(selected, "calibration: the newest reading is readable")
        const clone = { ...state, ordinaryRequestObservations: new Map(state.ordinaryRequestObservations) }
        const bound = observeReadingCurrency(clone as any, [], selected)
        assert.ok(bound, "calibration: currency resolves")
        const exact = readingCurrencyIdentity(state, undefined, selected).identity
        assert.deepEqual(exact, bound.identity, "the helper is the identity currency binds")
        assert.deepEqual(readingCurrencyIdentity(state, [], selected).identity, exact, "no history domain changes nothing while an identity is accounted")
        assert.equal(exact.apiModelId, "claude-opus-5")
        // The pair's null member is what failed before this CP: with no API ID an alias resolves the declared fallback.
        const registry = state.ordinaryCounters!
        assert.equal(registry.resolvePreferred(exact).profileId, "claudeUtokV5Opus")
        assert.notEqual(registry.resolvePreferred({ ...exact, apiModelId: null }).profileId, "claudeUtokV5Opus")
        // A request observation for this reading under another configured model is a conflict: no API ID.
        const forward = state.ordinaryRequestObservations.get(selected.info.id)
        assert.ok(forward, "calibration: the reading's request was observed")
        const other = { ...state, ordinaryRequestObservations: new Map([[selected.info.id, { ...forward, modelId: "another-model" }]]) }
        const crossed = readingCurrencyIdentity(other as any, undefined, selected)
        assert.equal(crossed.conflicted, true)
        assert.equal(crossed.identity.apiModelId, null)
        const providerCrossed = readingCurrencyIdentity({ ...state, ordinaryRequestObservations: new Map([[selected.info.id, { ...forward, providerId: "another-provider" }]]) } as any, undefined, selected)
        assert.equal(providerCrossed.identity.apiModelId, null)
    } finally { await h.close() }
})

// --- Review findings (GPT-6.2 Sol, relay 2026-12-03T19-45_review_cp-ctx-102-quiet-proof.md) ---

/** Review F1: an older preparation's accounting resumes while a younger preparation's exact proof awaits its reading
 * row, and installs another epoch. The proof must decide on what is current after its awaits, not on the counter it
 * captured before them. `overlap: false` runs the same steps in order. */
async function overlapRun(on: boolean, overlap: boolean) {
    setQuietExactProofForTests(on)
    const h = await fixtureFor("claude-alias")
    const held = () => Promise.withResolvers<void>()
    const a = { arrived: held(), release: held() }, b = { arrived: held(), release: held() }
    let old: Promise<unknown> | undefined, younger: Promise<unknown> | undefined
    const bodies = h.core.domain.bodies
    try {
        let w!: Awaited<ReturnType<Fixture["prepare"]>>
        for (let i = 0; i < 4; i++) { w = await h.prepare(`msg_o_w${i}`); await h.complete(`msg_o_w${i}`, 10100 + i) }
        const hook = h.runtime.owner.registration.hooks.preRender
        const facts = async () => ({ ...w.f, revision: h.core.drive.snapshot().revision, reading: await h.reading() })
        const bind = async (id: string) => assert.ok(await h.core.drive.prepared({ ...(w as any).preparedInput, assistantMessageID: id, revision: h.core.drive.snapshot().revision }))
        const project = async (f: any, id: string, api = f.apiModelID) =>
            assert.ok(await h.core.drive.project({ ...f, apiModelID: api, assistantMessageID: id, attempt: 0, request: w.request, sources: (w as any).sources }))
        const kind = () => activeOrdinaryCounter(h.state()).profileId
        const older = "msg_o_conflict", newer = "msg_o_observed"
        // The older reading's request records conflicting API IDs, so its accounting falls back to the legacy counter.
        await bind(older); await project(await facts(), older, "claude-opus-4-8"); await h.complete(older, 10200)
        assert.equal(h.state().ordinaryRequestObservations.get(older), null, "calibration: a recorded conflict")
        const fa = await facts()
        let aReads = 0, bReads = 0
        ;(h.core.domain as any).bodies = (async (...args: Parameters<typeof bodies>) => {
            const row = args[1]?.length === 1 ? args[1][0] : undefined
            if (row === older && ++aReads === 2 && overlap) { a.arrived.resolve(); await a.release.promise }
            if (row === newer && ++bReads === 1 && overlap) { b.arrived.resolve(); await b.release.promise }
            return bodies(...args)
        }) as typeof bodies
        old = Promise.resolve(hook(fa))
        if (overlap) await Promise.race([a.arrived.promise, old.then(() => assert.fail("calibration: the older accounting did not pause"))])
        else await old
        assert.equal(kind(), overlap ? "claudeUtokV5Opus" : "legacy-claude2", "calibration: the older epoch is installed only after its release")
        await project(fa, newer); await bind(newer); await h.complete(newer, 10300)
        const fb = await facts()
        assert.equal(fb.reading!.assistantMessageID, newer)
        const out = { paths: [] as Path[], selected: [] as string[], inside: undefined as string | undefined }
        setRestoreSelectionObserverForTests({ path: (_i, f, p) => { if (f === fb) out.paths.push(p) }, selected: (_i, f, v) => { if (f === fb) out.selected.push(v.counter.kind) } })
        younger = Promise.resolve(hook(fb))
        if (overlap) {
            await Promise.race([b.arrived.promise, younger.then(() => assert.fail("calibration: the younger restore did not pause"))])
            a.release.resolve(); await old
            out.inside = kind()
            assert.equal(out.inside, "legacy-claude2", "calibration: the older accounting installed the legacy epoch inside the younger proof's await")
            b.release.resolve()
        }
        await younger
        return out
    } finally {
        a.release.resolve(); b.release.resolve()
        await Promise.allSettled([old, younger].filter(Boolean) as Promise<unknown>[])
        ;(h.core.domain as any).bodies = bodies
        setRestoreSelectionObserverForTests(undefined); await h.close(); setQuietExactProofForTests(true)
    }
}

test("CP-102 review F1: an epoch installed during the proof's awaits is not returned under the proof it captured", async () => {
    const on = await overlapRun(true, true), off = await overlapRun(false, true), ordered = await overlapRun(true, false)
    assert.deepEqual(off.selected, ["claudeUtokV5Opus", "claudeUtokV5Opus"], "calibration: derive takes the Opus counter")
    assert.deepEqual(on.selected, off.selected, "with the exact proof, both consumers take what derive takes")
    assert.notDeepEqual(on.paths, ["quiet"], "the proof declined: the active counter moved during its awaits")
    assert.deepEqual(ordered.selected, off.selected)
})

/** Review F2: an identity whose counter is preferred but whose epoch cannot be built (an API ID past the epoch's member
 * limit) makes derive refuse its currency; the exact proof must not reuse in its place. */
async function longIdRun(on: boolean, api: string) {
    setQuietExactProofForTests(on)
    const { registry } = await injectedModernRegistry()
    const h = await createA3Fixture({ carrier: "allow", model: ROUTES["claude-alias"].model as any, apiModelID: "claude-opus-5", ordinaryCounters: registry,
        change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
    try {
        let w!: Awaited<ReturnType<Fixture["prepare"]>>
        for (let i = 0; i < 4; i++) { w = await h.prepare(`msg_l_w${i}`); await h.complete(`msg_l_w${i}`, 10100 + i) }
        const f = async () => ({ ...w.f, apiModelID: api, revision: h.core.drive.snapshot().revision, reading: await h.reading() })
        const hook = h.runtime.owner.registration.hooks.preRender
        await hook(await f())
        const row = "msg_l_remapped"
        assert.ok(await h.core.drive.project({ ...(await f()), assistantMessageID: row as any, attempt: 0, request: w.request, sources: (w as any).sources }))
        assert.ok(await h.core.drive.prepared({ ...(w as any).preparedInput, assistantMessageID: row, revision: h.core.drive.snapshot().revision }))
        await h.complete(row, 10200)
        const id = h.state().ordinaryRequestObservations.get(row)!
        assert.equal(id.apiModelId, api); assert.equal(registry.resolvePreferred(id).profileId, "claudeUtokV5Opus")
        const out = { epoch: buildOrdinaryCounterEpoch(id, registry.resolvePreferred(id)) !== null, paths: [] as Path[], selected: [] as string[], error: null as string | null }
        setRestoreSelectionObserverForTests({ path: (_i, _f, p) => out.paths.push(p), selected: (_i, _f, v) => out.selected.push(v.counter.kind) })
        try { await hook(await f()) } catch (error: any) { out.error = error?.detail ?? String(error) }
        return out
    } finally { setRestoreSelectionObserverForTests(undefined); await h.close(); setQuietExactProofForTests(true) }
}

test("CP-102 review F2: an identity derive's currency would refuse (its epoch cannot be built) is not reused", async () => {
    const long = "claude-opus-5-" + "x".repeat(497), valid = "claude-opus-5-" + "x".repeat(494)
    const on = await longIdRun(true, long), off = await longIdRun(false, long), control = await longIdRun(true, valid)
    assert.equal(on.epoch, false, "calibration: the 511-byte API ID makes no epoch")
    assert.equal(off.error, "ICM restore selection's reading currency is unestablished", "calibration: derive refuses it")
    assert.deepEqual([on.error, on.selected], [off.error, off.selected], "with the exact proof, the same refusal and no selection")
    assert.equal(control.epoch, true); assert.equal(control.error, null)
    assert.deepEqual(control.paths, ["quiet"], "a 508-byte API ID that makes an epoch is still reused")
})
