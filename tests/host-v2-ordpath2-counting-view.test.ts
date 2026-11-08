// ordpath2 1a: one counting view per projection.
//
// v1 binds its counter and prices the request on one array: `updateContextUsage` and
// `applyOverflowProtection` both take `output.messages` (pinned v1 7e205dda `lib/hooks.ts:2960`, `:3097`),
// and there every user shell command is in its counted form - the v2 counting view's assistant `shell`
// part (host-v2-shell-hold "T-SHELL"). Before 1a, v2 bound on one view and priced on a second: the
// binding view lacked the counted form of a user shell row after the anchor whose span was not yet known.
// These tests establish that binding on that row's user form gives exactly v1's counted-form binding, so
// one view is not a behaviour change, and that an ordinary request now builds that view once.
import assert from "node:assert/strict"
import { test } from "node:test"
import { decodeRow, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { readAccountingReading } from "../lib/host/v2/accounting"
import { canonicalCountingView, transportAnchor, type CountingView } from "../lib/host/v2/canonical-counting"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { updateContextUsage } from "../lib/hooks"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline"
import type { SessionState } from "../lib/state/types"
import { setup, logger, id, canonical, request } from "./instruments/icm3-accounting-fixture"

const noJournal = () => ({ changes: [], postReadingOutputGrowth: 0, postReadingRegionGrowth: 0, compressionUndoGrowth: 0, restoredOutputGrowth: 0 })
const shellText = (shellID: string, body: string) =>
    `The following shell command was executed by the user:\n<shell id="${shellID}" state="completed" command="echo hi">\n${body}\n</shell>`
const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, item) =>
    item instanceof Set ? [...item] : item instanceof Map ? [...item] : item))
function differences(a: any, b: any, path = ""): string[] {
    if (JSON.stringify(a) === JSON.stringify(b)) return []
    if (a && b && typeof a === "object" && typeof b === "object")
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => differences(a[key], b[key], `${path}.${key}`))
    return [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`]
}

/** A session at its reading, optionally holding a post-management baseline, then a user shell row after the
 * reading whose span ICM has not yet read. */
async function shellAfterAnchor(hold: number | null, body: string) {
    const t = await setup()
    if (hold !== null) {
        await t.project([t.a, t.b, t.r])
        armPostManagementBaseline(t.slot.policy!, t.accounting.getFrame(SESSION)!.view.messages, hold, 0)
        await t.accounting.preRender(t.f)
    }
    const shellID = id("late_shell"), text = shellText("late", body)
    t.fake.drive.append({ seq: t.fake.drive.snapshot().clock + 1, message: decodeRow({ id: shellID, type: "synthetic", text,
        metadata: { source: "shell", shellID: "late", state: "completed" }, time: { created: 300 } }) })
    const shell = canonical("user", shellID, [{ type: "text", text }]), sources = new Map(t.sources)
    sources.set(shell, { row: shellID })
    return { t, shellID, shell, sources, sent: request([t.a, t.b, t.r, shell]) }
}

/** `bind`'s own call (accounting.ts), on a copy of the pre-projection state. */
function bindOn(t: Awaited<ReturnType<typeof setup>>, reference: SessionState, view: CountingView,
    selected: NonNullable<Awaited<ReturnType<typeof readAccountingReading>>>) {
    const state = cloneStateForValuation(reference), limit = state.modelContextLimit, before = JSON.stringify(view.messages)
    state.modelContextLimit ??= Infinity
    const message = view.messages.find((item) => item.info.id === selected.info.id) ?? selected.message
    try { updateContextUsage(state, { ...t.config, contextAwareness: { ...t.config.contextAwareness, enabled: true } }, logger,
        view.messages, new Set(), false, { selected: { ...selected, message }, currencySelected: selected, deferPhasePolicy: true,
            positionGrowth: true, resumeUnestablished: state.accumulationNeedsDerive, accumulate: t.config.contextAwareness.enabled,
            journalReconciliation: noJournal }) }
    finally { state.modelContextLimit = limit }
    assert.equal(JSON.stringify(view.messages), before, "binding writes policy state, never the view it binds on")
    return plain(state)
}

for (const [name, hold, body] of [["no hold", null, "RAW ".repeat(5)], ["held baseline", 4_000, "RAW ".repeat(5)],
    ["held baseline, large shell output", 9_000, "RAW ".repeat(800)]] as const)
test(`1a ${name}: a user shell row after the anchor binds exactly as its counted (v1) form`, async () => {
    const { t, sent, sources } = await shellAfterAnchor(hold, body)
    const knownShells = new Map(t.slot.shellResultSpans)
    const reference = cloneStateForValuation(t.slot.policy!)
    const selected = (await readAccountingReading(t.fake.domain, SESSION, t.f.reading))!
    await t.accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: sent, sources })
    const counted = t.accounting.getFrame(SESSION)!.view
    const userForm = canonicalCountingView(sent, t.f.reading, transportAnchor(sources), sources, {
        sessionID: SESSION, shells: knownShells, template: t.slot.accounting?.template?.template,
        evidence: new Map([[selected.info.id, selected.message]]), reasoning: t.slot.accounting?.reasoning,
        model: t.slot.policy!.replayedRequestModel ?? undefined })
    // Not vacuous: the two views genuinely differ in the shell row's role, form and creation time.
    assert.equal(userForm.messages.at(-1)!.info.role, "user")
    assert.equal(counted.messages.at(-1)!.info.role, "assistant")
    assert.equal((counted.messages.at(-1)!.parts[0] as any).tool, "shell")
    assert.notEqual(userForm.messages.at(-1)!.info.time.created, counted.messages.at(-1)!.info.time.created)
    const onUser = bindOn(t, reference, userForm, selected), onCounted = bindOn(t, reference, counted, selected)
    assert.deepEqual(differences(onUser, onCounted), [])
    // The projection's own binding is v1's counted-form binding, on every field the binding writes (the
    // request observation precedes it, and the valuation copy adds a counter cache the live state lacks).
    const bound = (state: any) => ({ contextAwareness: state.contextAwareness, accumulationCounter: state.accumulationCounter,
        ordinaryCounterEpoch: state.ordinaryCounterEpoch, ordinaryReadingIdentity: state.ordinaryReadingIdentity,
        acceptedReadingBinding: state.acceptedReadingBinding, overflowBoundEffects: state.overflowBoundEffects,
        contextCount: state.contextCount, contextCountBasis: state.contextCountBasis, accumulationNeedsDerive: state.accumulationNeedsDerive })
    assert.deepEqual(differences(bound(plain(t.slot.policy!)), bound(onCounted)), [])
    if (hold !== null) assert.equal(t.slot.policy!.contextAwareness.lastTokenCountProvenance, "derived", "the held baseline was exercised")
})

test("1a instrument calibration: the same comparison reports a counted form whose growth differs", async () => {
    const { t, sent, sources } = await shellAfterAnchor(9_000, "RAW ".repeat(800))
    const reference = cloneStateForValuation(t.slot.policy!)
    const selected = (await readAccountingReading(t.fake.domain, SESSION, t.f.reading))!
    await t.accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: sent, sources })
    const counted = t.accounting.getFrame(SESSION)!.view
    // A confusable view: the same counted shell with a shorter body. The instrument must not be silent.
    const shorter = structuredClone(counted)
    const part = shorter.messages.at(-1)!.parts[0] as any
    part.state.output = part.state.output.slice(0, 40)
    const lines = differences(bindOn(t, reference, counted, selected), bindOn(t, reference, shorter, selected))
    assert.ok(lines.some((line) => line.startsWith(".contextAwareness.lastTokenCount:")), lines.join("\n"))
})

// ordpath2 4a: with no pending restoration and no priced applied-call input, the restoration charge is 0 and
// the view is not partitioned. First, the premise, on the unchanged pricer.
test("4a premise: the restoration pricer charges exactly 0, and counts nothing, with nothing pending and no priced input", async () => {
    const { t, sent, sources } = await shellAfterAnchor(null, "RAW ".repeat(50))
    await t.accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: sent, sources })
    const view = t.accounting.getFrame(SESSION)!.view
    const { restorationPricer } = await import("../lib/host/v2/restoration-pricing")
    const throwing = { kind: "throwing", count: () => { throw new Error("counted") }, countBatch: () => { throw new Error("counted") } } as any
    const strictly = { kind: "strict", count: () => { throw new Error("counted") }, countBatch: () => { throw new Error("counted") } } as any
    const views = [view.messages, view.messages.slice(0, view.anchorIndex + 1), []]
    for (const messages of views) for (const inputs of [undefined, []]) for (const covered of [null, new Set(messages.map((m) => m.info.id))])
        for (const [counter, strict] of [[throwing, false], [strictly, true]] as const) {
            const charge = restorationPricer({ pending: [], inputs, facts: t.slot.accounting!, counter, strict, covered,
                reading: t.f.reading, anchorMessageID: t.f.reading?.assistantMessageID ?? null })
            assert.equal(charge(messages), 0)
        }
    // Not vacuous: one pending row target, or one priced input that grew, is charged.
    const chars = { kind: "chars", count: (text: string) => text.length, countBatch: (texts: string[]) => texts.reduce((n, s) => n + s.length, 0) } as any
    const row = view.messages[view.anchorIndex]
    assert.ok(restorationPricer({ pending: [{ revision: 9, targets: [{ messageID: row.info.id, field: "row" }], carriers: [] }],
        facts: t.slot.accounting!, counter: chars, covered: null, anchorMessageID: null })(view.messages) > 0)
    const call = view.messages.flatMap((m) => m.parts.flatMap((p: any) => p.type === "tool" ? [{ messageID: m.info.id, callID: p.callID }] : []))[0]
    assert.ok(call, "the view carries a tool call")
    assert.ok(restorationPricer({ pending: [], inputs: [{ ...call, assumed: 0 }], facts: t.slot.accounting!, counter: chars,
        covered: null, anchorMessageID: null })(view.messages) > 0)
})

test("4a: an ordinary projection's restoration charge is 0 without partitioning or reading the view", async () => {
    const t = await setup()
    const tail = canonical("user", id("tail"), [{ type: "text", text: "ordinary user text after the reading" }])
    await t.project([t.a, t.b, t.r, tail])
    const frame = t.accounting.getFrame(SESSION)!
    assert.equal((t.slot.accounting!.restorations ?? []).length, 0)
    let touched = false
    const probe = new Proxy(frame.view.messages, { get(target, key, receiver) { touched = true; return Reflect.get(target, key, receiver) } })
    assert.equal(frame.restoration(probe), 0)
    assert.equal(touched, false, "nothing to restore: the charge does not walk the view")
})

/** Records the request's view each time the projection reads `config.contextAwareness` (bind, kernel). */
function probeViews(t: Awaited<ReturnType<typeof setup>>) {
    const seen: (CountingView | undefined)[] = [], original = t.config.contextAwareness
    let active = false
    Object.defineProperty(t.config, "contextAwareness", { configurable: true, enumerable: true, get() {
        if (active) seen.push(t.accounting.request(t.slot)?.view)
        return original
    } })
    return { seen, run: async <T>(work: () => T | Promise<T>) => { active = true; try { return await work() } finally { active = false } } }
}

test("1a one view: an ordinary projection binds and prices on the view it builds once", async () => {
    const t = await setup()
    const probe = probeViews(t)
    const tail = canonical("user", id("tail"), [{ type: "text", text: "ordinary user text after the reading" }])
    const answer = await probe.run(() => t.project([t.a, t.b, t.r, tail]))
    const frame = t.accounting.getFrame(SESSION)!
    assert.ok(probe.seen.length >= 2, `bind and the kernel both read the configuration (${probe.seen.length})`)
    for (const view of probe.seen) assert.equal(view, frame.view, "every reader saw the one counting view")
    assert.equal(answer.figure, frame.figure)
})

test("1a one view: a shell row whose span is unread rebuilds the view after reading it", async () => {
    const { t, sent, sources, shellID } = await shellAfterAnchor(null, "RAW")
    const probe = probeViews(t)
    await probe.run(() => t.accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: sent, sources }))
    const frame = t.accounting.getFrame(SESSION)!
    assert.notEqual(probe.seen[0], frame.view, "bind's view lacked the counted form")
    assert.equal(probe.seen.at(-1), frame.view)
    assert.ok(t.slot.shellResultSpans.has(shellID))
    // The next request knows the span, so it builds one view again.
    const next = probeViews(t)
    await t.accounting.preRender(t.f)
    await next.run(() => t.accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 1, request: sent, sources }))
    for (const view of next.seen) assert.equal(view, t.accounting.getFrame(SESSION)!.view)
})
