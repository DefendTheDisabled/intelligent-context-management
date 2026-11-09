/**
 * Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-09T09:01-06:00
 *
 * CP-ctx-058 §5.4 on ICM 3.x's READING path (F-3 recheck finding 5, Associate-GPT outer 021c0b03). A count failure in
 * the reading kernel's walk substitutes bytes for the failed term; its degraded status, original profile and term must
 * reach the estimate, the frame and the `Overflow projection` debug line, as a whole count's already do
 * (`accounting.ts` `completeView`). And a valuation (`cloneStateForValuation`) must own the transaction's degradation
 * record and its arrays: `recordDegradation`/`recordDroppedCandidate` append in place, so a shared record carried a
 * valuation's tentative failure onto the live ledger.
 *
 * Review R1 (Associate-GPT, relay 2026-11-09T10-01, outer fd7e3a62): the walk's two other byte fallbacks, the anchor
 * label's growth and a positive restoration charge, recorded nothing. They now record their term on the same
 * valuation copy.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { setup, logger, usage } from "./instruments/icm3-accounting-fixture"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { recordDegradation, recordDroppedCandidate } from "../lib/messages/overflow-currency"
import { labelSuffix } from "../lib/host/v2/canonical-counting"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"

const CLAUDE = { providerID: "anthropic", id: "claude-opus-5" } as any
const QUALIFIED = CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId
/** The only text whose count fails in the failing arm: a user row after the reading, so it is post-reading growth. */
const MARKER = "reading-path degradation marker"

/**
 * The real registry with the qualified profile's counts instrumented: a batch holding MARKER (or matching `batchFails`),
 * or a single text matching `singleFails`, throws while `fail`. Every other count goes to the real counter.
 */
function instrumented(registry: any, batchFails: (texts: string[]) => boolean = (texts) => texts.some((text) => text.includes(MARKER)),
    singleFails: (text: string) => boolean = () => false): { probe: { fail: boolean; thrown: number; marked: number }; registry: any } {
    const probe = { fail: false, thrown: 0, marked: 0 }
    const copy = (target: any, replace: Record<string, unknown>) => Object.freeze(Object.fromEntries(Reflect.ownKeys(target).map((key) => {
        const value = target[key]
        return [key, key in replace ? replace[key as string] : typeof value === "function" ? value.bind(target) : value]
    })))
    const wrap = (resolved: any) => copy(resolved, {
        countBatch: (texts: string[]) => {
            if (batchFails(texts)) {
                probe.marked++
                if (probe.fail) { probe.thrown++; throw new Error("injected reading-path count failure") }
            }
            return resolved.countBatch(texts)
        },
        count: (text: string) => {
            if (singleFails(text)) {
                probe.marked++
                if (probe.fail) { probe.thrown++; throw new Error("injected reading-path count failure") }
            }
            return resolved.count(text)
        },
    })
    return { probe, registry: copy(registry, {
        resolveDescriptor: (descriptor: any, ...rest: any[]) => {
            const resolved = registry.resolveDescriptor(descriptor, ...rest)
            return resolved && descriptor?.profileId === QUALIFIED ? wrap(resolved) : resolved
        },
    }) }
}
const lastProjectionLog = (logs: Array<{ message: string; data: any }>) => logs.filter((entry) => entry.message === "Overflow projection").at(-1)?.data

test("§5.4 reading path: a failed growth count's degradation reaches the frame, the estimate and the debug log, not the live ledger", async () => {
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        const { probe, registry } = instrumented(h.state().ordinaryCounters)
        h.state().ordinaryCounters = registry
        h.append({ id: "msg_marker", type: "user", text: `${MARKER}: ${"post reading growth words ".repeat(120)}` })
        // HEALTHY ARM: the reading path counts the marker row as growth after the reading.
        const healthy = await h.prepare("msg_rd", 0)
        const good = h.services.accounting.getFrame(h.sid)!
        assert.ok(good.view.anchorIndex >= 0, "PREMISE: a reading is selected (the reading path, not R-88's full view)")
        assert.equal(good.counter.kind, QUALIFIED, "PREMISE: the step's bound counter is the qualified profile")
        assert.ok(probe.marked > 0, "PREMISE: the marker row was counted in the qualified currency")
        assert.ok(!good.degradation, "a successful count records no degradation")
        assert.equal(h.state().nextRequestEstimate?.currency, QUALIFIED)
        assert.equal(h.state().nextRequestEstimate?.degradation, undefined)
        assert.equal(lastProjectionLog(h.logs)?.overflowDegradation, undefined, "PREMISE: the debug producer saw a healthy projection")
        // FAILING ARM: the same request; only the marker's batch count throws.
        probe.fail = true
        const failed = await h.prepare("msg_rd", 1)
        const bad = h.services.accounting.getFrame(h.sid)!
        assert.ok(probe.thrown > 0, "PREMISE: the injected failure fired")
        assert.ok(bad.view.anchorIndex >= 0, "PREMISE: still the reading path")
        assert.ok(failed.projection.figure > healthy.projection.figure, "bytes over-charge the failed term (the conservative fallback)")
        assert.equal(bad.degradation?.status, `bytelen-degraded-from-${QUALIFIED}`)
        assert.equal(bad.degradation?.profileId, QUALIFIED)
        assert.ok(bad.degradation!.terms.length > 0, `the failed term is named (${JSON.stringify(bad.degradation)})`)
        const estimate = h.state().nextRequestEstimate!
        assert.equal(estimate.count, failed.projection.figure)
        assert.equal(estimate.currency, bad.degradation!.status, "no number from bytes is reported solely as the qualified profile")
        assert.deepEqual(estimate.degradation, bad.degradation)
        assert.equal(estimate.requiresPValuation, true, "a byte-substituted figure withholds its after amount")
        assert.deepEqual(lastProjectionLog(h.logs)?.overflowDegradation, bad.degradation)
        assert.ok(!h.state().overflowBoundEffects.transaction?.degradation,
            "the live transaction gains nothing from the valuation's count")
        // A later healthy count is not left carrying the failure.
        probe.fail = false
        await h.prepare("msg_rd", 2)
        assert.ok(!h.services.accounting.getFrame(h.sid)!.degradation)
        assert.equal(h.state().nextRequestEstimate?.currency, QUALIFIED)
    } finally { await h.close() }
})

test("§5.4 isolation: a valuation owns the bound transaction's degradation record and arrays, sharing its currency", async () => {
    const t = await setup({ tokens: usage(400) }, "isolation evidence ".repeat(100))
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const live = t.slot.policy!.overflowBoundEffects.transaction!
    assert.ok(live, "PREMISE: the reading bound a live transaction")
    // An existing record: the case in which `recordDegradation` and `recordDroppedCandidate` append in place.
    live.degradation = { status: "seeded", profileId: live.currency.profile?.profileId ?? null, terms: ["seed"], droppedCandidates: ["seed-candidate"] }
    const valuation = cloneStateForValuation(t.slot.policy!), copy = valuation.overflowBoundEffects.transaction!
    assert.notEqual(copy, live, "the valuation has its own transaction")
    assert.equal(copy.currency, live.currency, "its currency (profile identity) is shared, not copied")
    recordDegradation(copy, "clone-only-term")
    recordDroppedCandidate(copy, "clone-only-candidate")
    assert.deepEqual([copy.degradation!.terms, copy.degradation!.droppedCandidates], [["seed", "clone-only-term"], ["seed-candidate", "clone-only-candidate"]])
    assert.deepEqual([live.degradation.terms, live.degradation.droppedCandidates], [["seed"], ["seed-candidate"]],
        "the live record is untouched by the valuation's failure")
    // No record yet: the valuation's first failure creates its own.
    live.degradation = null
    const fresh = cloneStateForValuation(t.slot.policy!).overflowBoundEffects.transaction!
    recordDegradation(fresh, "clone-only-term")
    assert.equal(live.degradation, null)
    assert.deepEqual(fresh.degradation?.terms, ["clone-only-term"])
})

/** The failing arm's shared assertions: the degraded status reaches the frame, the estimate and the log, naming `term`. */
function assertDegraded(h: any, failedFigure: number, term: string) {
    const bad = h.services.accounting.getFrame(h.sid)!
    assert.ok(bad.view.anchorIndex >= 0, "PREMISE: still the reading path")
    assert.equal(bad.degradation?.status, `bytelen-degraded-from-${QUALIFIED}`, JSON.stringify(bad.degradation))
    assert.equal(bad.degradation?.profileId, QUALIFIED)
    assert.deepEqual(bad.degradation?.terms, [term], "exactly the failed term is named")
    const estimate = h.state().nextRequestEstimate!
    assert.equal(estimate.count, failedFigure)
    assert.equal(estimate.currency, bad.degradation!.status, "no number from bytes is reported solely as the qualified profile")
    assert.equal(estimate.requiresPValuation, true, "the projected-after amount is withheld")
    assert.deepEqual(lastProjectionLog(h.logs)?.overflowDegradation, bad.degradation)
    assert.ok(!h.state().overflowBoundEffects.transaction?.degradation, "the live transaction gains nothing")
}

test("§5.4 reading path (review R1): a failed anchor-label growth count records label-growth", async () => {
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        const template = () => h.entry().accounting?.template?.template
        const isLabel = (text: string) => { const t = template(); return !!t && text.length > 0 && labelSuffix(text, t, true) === text }
        const { probe, registry } = instrumented(h.state().ordinaryCounters, () => false, isLabel)
        h.state().ordinaryCounters = registry
        const healthy = await h.prepare("msg_label_probe", 0)
        const good = h.services.accounting.getFrame(h.sid)!
        assert.ok(good.view.anchorIndex >= 0, "PREMISE: a reading is selected")
        assert.ok(probe.marked > 0, "PREMISE: a label suffix was counted on its own as growth")
        assert.ok(!good.degradation)
        assert.equal(h.state().nextRequestEstimate?.currency, QUALIFIED)
        const failed = await h.prepare("msg_label_probe", 1, { mutate: () => { probe.fail = true } })
        assert.ok(probe.thrown > 0, "PREMISE: the injected label failure fired")
        assert.ok(failed.projection.figure >= healthy.projection.figure, "bytes never under-charge the label")
        assertDegraded(h, failed.projection.figure, "label-growth")
    } finally { await h.close() }
})

test("§5.4 reading path (review R1): a failed retirement-restoration count records retirement-restoration", async () => {
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        const { probe, registry } = instrumented(h.state().ordinaryCounters, (texts) => texts.some((text) => text.includes("primary recoverable evidence")))
        h.state().ordinaryCounters = registry
        const view = await h.core.domain.view(h.sid, { presented: false })
        const changed = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
            records: [{ id: "review_restore", kind: "omit", intervals: [{ lo: 2, hi: 2 }] }] } as any)
        assert.equal(changed.ok, true, JSON.stringify(changed))
        await h.core.drive.retire(["review_restore"])
        const healthy = await h.prepare("msg_restore_probe", 0)
        const good = h.services.accounting.getFrame(h.sid)!
        assert.ok(good.view.anchorIndex >= 0, "PREMISE: a reading is selected")
        assert.equal(pendingRestorations(h.entry().accounting!, good.reading).length, 1, "PREMISE: one pending retirement restoration")
        assert.ok(probe.marked > 0, "PREMISE: the restored body was counted in the qualified currency")
        assert.ok(!good.degradation)
        const failed = await h.prepare("msg_restore_probe", 1, { mutate: () => { probe.fail = true } })
        assert.ok(probe.thrown > 0, "PREMISE: the injected restoration failure fired")
        assert.ok(failed.projection.figure > healthy.projection.figure, "bytes over-charge the restored body (conservative)")
        assertDegraded(h, failed.projection.figure, "retirement-restoration")
    } finally { await h.close() }
})
test("§5.4 reading path (review R3): a failed carrier-growth count takes bytes and records carrier-growth, never refusing project", async () => {
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        const MARK = "carrier-only price failure marker"
        const { probe, registry } = instrumented(h.state().ordinaryCounters, (texts) => texts.some((text) => text.includes(MARK)))
        h.state().ordinaryCounters = registry
        const view = await h.core.domain.view(h.sid, { presented: false })
        const changed = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
            records: [{ id: "review_carrier", kind: "carrier", anchor: "msg_body", text: `${MARK}: ${"carrier evidence ".repeat(120)}` }] } as any)
        assert.equal(changed.ok, true, JSON.stringify(changed))
        const healthy = await h.prepare("msg_carrier_probe", 0)
        const good = h.services.accounting.getFrame(h.sid)!
        assert.ok(good.view.anchorIndex >= 0, "PREMISE: a reading is selected")
        assert.ok(good.view.messages.some((message) => message.info.id === "ctx_review_carrier"), "PREMISE: the carrier is in the request")
        assert.ok(probe.marked > 0, "PREMISE: the carrier was priced as unpriced pre-anchor growth")
        assert.ok(!good.degradation)
        const failed = await h.prepare("msg_carrier_probe", 1, { mutate: () => { probe.fail = true } })
        assert.ok(probe.thrown > 0, "PREMISE: the injected carrier failure fired")
        assert.ok(failed.projection.figure >= healthy.projection.figure, "bytes never under-charge the carrier")
        assertDegraded(h, failed.projection.figure, "carrier-growth")
    } finally { await h.close() }
})

test("§5.4 application valuation (review R4): a failed BEFORE-restoration count refuses the valuation, as a failed removal count does", async () => {
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        // Whole-row restoration batches join the row's three text units; the raw tool part's price has two.
        const BODY = "primary recoverable evidence"
        let minimum = 3
        const { probe, registry } = instrumented(h.state().ordinaryCounters, (texts) => texts.length >= minimum && texts.some((text) => text.includes(BODY)))
        h.state().ordinaryCounters = registry
        const view = await h.core.domain.view(h.sid, { presented: false })
        const changed = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
            records: [{ id: "review_restore", kind: "omit", intervals: [{ lo: 2, hi: 2 }] }] } as any)
        assert.equal(changed.ok, true, JSON.stringify(changed))
        await h.core.drive.retire(["review_restore"])
        await h.prepare("msg_valuation_probe", 0)
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(pendingRestorations(h.entry().accounting!, frame.reading).length, 1, "PREMISE: one pending retirement restoration")
        const application = async () => {
            const current = await readPolicyView(h.context, h.sid, h.entry(), h.config, logger)
            const graph = structuredClone(h.state().outputAuthority)
            graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
                representation: { kind: "extract-distill", text: "small replacement" }, commit: { kind: "legacy-unanchored" } }] } as any
            return { basis: current.basis, finished: { graph, regions: h.state().manage.regionRevisions, state: h.entry().ownerState },
                effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
                    perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() },
                counter: frame.counter, beforeInputs: [], afterInputs: [] } as any
        }
        const healthy = await h.services.accounting.valueFloorApplication(await application())
        assert.ok(healthy.delta, "PREMISE: the healthy valuation succeeds")
        assert.ok(probe.marked > 0, "PREMISE: the restored row was counted in a batch of three or more")
        probe.fail = true
        const before = probe.thrown
        await assert.rejects(h.services.accounting.valueFloorApplication(await application()), /unvalued in P and must be retained/)
        assert.ok(probe.thrown > before, "PREMISE: only the whole-row restoration batch failed")
        // CONTROL: a failed removal count (the raw tool part's two-unit batch) refuses the same way.
        minimum = 2
        await assert.rejects(h.services.accounting.valueFloorApplication(await application()), /unvalued in P and must be retained/)
        assert.ok(!h.state().overflowBoundEffects.transaction?.degradation, "the live transaction gains nothing")
    } finally { await h.close() }
})
test("§5.4 application valuation (review R4): an after-figure the kernel had to degrade refuses the valuation", async () => {
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const h = await createA3Fixture({ model: CLAUDE })
    try {
        const template = () => h.entry().accounting?.template?.template
        const isLabel = (text: string) => { const t = template(); return !!t && text.length > 0 && labelSuffix(text, t, true) === text }
        const { probe, registry } = instrumented(h.state().ordinaryCounters, () => false, isLabel)
        h.state().ordinaryCounters = registry
        await h.prepare("msg_after_probe", 0)
        const frame = h.services.accounting.getFrame(h.sid)!
        const application = async () => {
            const current = await readPolicyView(h.context, h.sid, h.entry(), h.config, logger)
            const graph = structuredClone(h.state().outputAuthority)
            graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
                representation: { kind: "extract-distill", text: "small replacement" }, commit: { kind: "legacy-unanchored" } }] } as any
            return { basis: current.basis, finished: { graph, regions: h.state().manage.regionRevisions, state: h.entry().ownerState },
                effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
                    perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() },
                counter: frame.counter, beforeInputs: [], afterInputs: [] } as any
        }
        let figure: number | undefined
        await h.services.accounting.valueFloorApplication(await application(), (after) => { figure = after.figure })
        assert.ok(figure !== undefined && figure > 0, "PREMISE: the floor valuation computes the after-figure with the kernel")
        const marked = probe.marked
        assert.ok(marked > 0, "PREMISE: the after-figure counts an anchor label on its own")
        probe.fail = true
        await assert.rejects(h.services.accounting.valueFloorApplication(await application()), /after-figure \(label-growth\)/)
        assert.ok(probe.thrown > 0, "PREMISE: only the label count failed")
    } finally { await h.close() }
})