/**
 * Author: Partner-Opus (ses_e50a9950fffeDqxFqYm6WeLm4T) 2026-11-09T12:20-06:00
 *
 * CP-ctx-074 Rev 46 §2.24 R-123 (director's ruling: carry a degradation mark). v1 records every failed count on its
 * restoration terms on the live projection transaction, so the figure is labelled `bytelen-degraded-from-<profile>`
 * with its gate closed (canonical 7e205dda, code 92e6c4f: `lib/messages/journal-reconciliation.ts:439-446, 453-460,
 * 507-512`; `lib/messages/overflow-protection.ts:1498-1503`). 3.x prices the same restoration in two places v1 has
 * not: the floor's composition, whose delta Core stores (`floor.ts` `composition`), and the counter repair, whose
 * valuation is cached (`accounting.ts` `priceRevision`). Both keep the conservative byte arithmetic; the delta now
 * carries the failed terms (`AccountingDelta.degraded`), and the next estimate built from it records them.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"
import { decodeAccountingDelta } from "../lib/host/v2/accounting-facts"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"

const CLAUDE = { providerID: "anthropic", id: "claude-opus-5" } as any
const QUALIFIED = CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId
const DEGRADED = `bytelen-degraded-from-${QUALIFIED}`
/** The restored row's body. A whole-row restoration batch joins its three text units; the raw tool part's own
 * price, the candidate walk and the withholding replacement count two or fewer, so only restoration fails. */
const BODY = "primary recoverable evidence"

/** The real registry, its qualified profile's batch count instrumented as in host-v2-reading-degradation. */
function instrumented(registry: any, fails: (texts: string[]) => boolean): { probe: { fail: boolean; thrown: number; marked: number }; registry: any } {
    const probe = { fail: false, thrown: 0, marked: 0 }
    const copy = (target: any, replace: Record<string, unknown>) => Object.freeze(Object.fromEntries(Reflect.ownKeys(target).map((key) => {
        const value = target[key]
        return [key, key in replace ? replace[key as string] : typeof value === "function" ? value.bind(target) : value]
    })))
    const wrap = (resolved: any) => copy(resolved, {
        countBatch: (texts: string[]) => {
            if (fails(texts)) { probe.marked++; if (probe.fail) { probe.thrown++; throw new Error("injected restoration count failure") } }
            return resolved.countBatch(texts)
        },
    })
    return { probe, registry: copy(registry, {
        resolveDescriptor: (descriptor: any, ...rest: any[]) => {
            const resolved = registry.resolveDescriptor(descriptor, ...rest)
            return resolved && descriptor?.profileId === QUALIFIED ? wrap(resolved) : resolved
        },
    }) }
}

/** A floor over a pending retirement restoration, the failure armed for the floor call only; then the next figure. */
async function floorScene(failAtFloor: boolean) {
    const h = await createA3Fixture({ model: CLAUDE })
    const { probe, registry } = instrumented(h.state().ordinaryCounters, (texts) => texts.length >= 3 && texts.some((text) => text.includes(BODY)))
    h.state().ordinaryCounters = registry
    h.config.contextAwareness.overflowProtection.safetyMargin = 8000
    h.config.contextAwareness.overflowProtection.operationalRoom = 12000
    const view = await h.core.domain.view(h.sid, { presented: false })
    const changed = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
        records: [{ id: "rpdeg2_restore", kind: "omit", intervals: [{ lo: 2, hi: 2 }] }] } as any)
    assert.equal(changed.ok, true, JSON.stringify(changed))
    await h.core.drive.retire(["rpdeg2_restore"])
    h.window(12000)
    const first = await h.prepare("msg_rpdeg2_floor", 0)
    const frame = h.services.accounting.getFrame(h.sid)!
    assert.ok(frame.view.anchorIndex >= 0, "PREMISE: a reading is selected")
    assert.equal(frame.counter.kind, QUALIFIED, "PREMISE: the step's counter is the qualified profile")
    assert.equal(pendingRestorations(h.entry().accounting!, frame.reading).length, 1, "PREMISE: one pending retirement restoration")
    assert.ok(probe.marked > 0, "PREMISE: the restored row was counted in a batch of three or more")
    assert.ok(!frame.degradation, "PREMISE: the preparation itself counted healthily")
    assert.equal(first.projection.overTrigger, true, "PREMISE: the request is over the floor's trigger")
    const thrown = probe.thrown
    probe.fail = failAtFloor
    let outcome: any
    try { outcome = await h.floor(first) } finally { probe.fail = false }
    const firedAtFloor = probe.thrown - thrown
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
    const stored = (await h.core.domain.view(h.sid, { presented: false })).commits.at(-1)!
    const delta = decodeAccountingDelta(stored.delta, QUALIFIED)
    const next = await h.prepare("msg_rpdeg2_floor", 0)
    return { h, firedAtFloor, delta, next, estimate: h.state().nextRequestEstimate!, nextFrame: h.services.accounting.getFrame(h.sid)! }
}

test("R-123 floor composition: a failed restoration count marks the stored delta, and the next figure is labelled degraded with its gate closed", async (t) => {
    const healthy = await floorScene(false)
    try {
        assert.equal(healthy.firedAtFloor, 0)
        assert.ok(healthy.delta, "PREMISE: Core stored the floor's accounting delta")
        assert.equal(healthy.delta!.degraded, undefined, "a healthy composition stores no mark")
        assert.equal(healthy.estimate.currency, QUALIFIED, "HEALTHY: the next figure keeps the qualified currency")
        assert.equal(healthy.estimate.degradation, undefined)
        assert.equal(healthy.estimate.requiresPValuation, false, "HEALTHY: the gate stays open")
        const failed = await floorScene(true)
        try {
            t.diagnostic(JSON.stringify({ healthy: { figure: healthy.next.projection.figure, currency: healthy.estimate.currency },
                failed: { figure: failed.next.projection.figure, currency: failed.estimate.currency, terms: failed.estimate.degradation?.terms } }))
            assert.ok(failed.firedAtFloor > 0, "PREMISE: the injected failure fired inside the floor call")
            assert.ok(failed.next.projection.figure >= healthy.next.projection.figure, "the conservative byte arithmetic is unchanged: never under the healthy figure")
            assert.deepEqual(failed.delta!.degraded, ["floor-composition:retirement-restoration"], "the stored delta carries the failed term")
            assert.equal(failed.estimate.currency, DEGRADED, "no number from bytes is reported solely as the qualified profile")
            assert.equal(failed.estimate.requiresPValuation, true, "the next figure's gate is closed")
            assert.deepEqual(failed.estimate.degradation?.terms, ["floor-composition:retirement-restoration"])
            assert.equal(failed.nextFrame.degradation?.status, DEGRADED, "the frame carries the same record")
            assert.ok(!failed.h.state().overflowBoundEffects.transaction?.degradation, "the live transaction gains nothing")
        } finally { await failed.h.close() }
    } finally { await healthy.h.close() }
})

/** A revision whose stored delta has no price in the step's counter (an operator omit of `msg_spare`, priced in another
 * counter, as after a model switch), over the same pending retirement restoration; the kernel's counter repair prices it. The
 * failure is armed for the repairing preparation only; the next one counts healthily and repairs nothing. */
async function repairScene(failAtRepair: boolean) {
    const h = await createA3Fixture({ model: CLAUDE })
    const { probe, registry } = instrumented(h.state().ordinaryCounters, (texts) => texts.length >= 3 && texts.some((text) => text.includes(BODY)))
    h.state().ordinaryCounters = registry
    let view = await h.core.domain.view(h.sid, { presented: false })
    const omitted = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
        records: [{ id: "rpdeg2_restore", kind: "omit", intervals: [{ lo: 2, hi: 2 }] }] } as any)
    assert.equal(omitted.ok, true, JSON.stringify(omitted))
    await h.core.drive.retire(["rpdeg2_restore"])
    view = await h.core.domain.view(h.sid, { presented: false })
    const foreign = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
        records: [{ id: "rpdeg2_omit_spare", kind: "omit", intervals: [{ lo: 3, hi: 3 }], keep: [], meta: { v: ICM_RECORD_META_VERSION, kind: "floor" } }],
        delta: { total: 0, pre: 0, post: 0, counter: "legacy-claude2" } } as any)
    assert.equal(foreign.ok, true, JSON.stringify(foreign))
    const revision = (foreign as any).revision as number
    const thrown = probe.thrown
    probe.fail = failAtRepair
    try { await h.prepare("msg_rpdeg2_repair", 0) } finally { probe.fail = false }
    const firedAtRepair = probe.thrown - thrown
    const frame = h.services.accounting.getFrame(h.sid)!
    assert.ok(frame.view.anchorIndex >= 0, "PREMISE: a reading is selected")
    assert.equal(frame.counter.kind, QUALIFIED, "PREMISE: the step's counter is the qualified profile")
    assert.equal(pendingRestorations(h.entry().accounting!, frame.reading).length, 1, "PREMISE: one pending retirement restoration")
    assert.ok(probe.marked > 0, "PREMISE: the restored row was counted in a batch of three or more")
    const repaired = h.entry().accounting!.commits.get(revision)!.valuations?.find((price) => price.counter === QUALIFIED)
    assert.ok(repaired, "PREMISE: the counter repair priced the revision in the step's counter and cached it")
    const marked = probe.marked
    const next = await h.prepare("msg_rpdeg2_repair", 1)
    assert.ok(probe.marked > marked, "PREMISE: the next preparation counted the restored row again, healthily")
    return { h, firedAtRepair, repaired, next, estimate: h.state().nextRequestEstimate!, nextFrame: h.services.accounting.getFrame(h.sid)! }
}

test("R-123 counter repair: a failed restoration count marks the cached valuation, and the next figure is labelled degraded with its gate closed", async (t) => {
    const healthy = await repairScene(false)
    try {
        assert.equal(healthy.firedAtRepair, 0)
        assert.equal(healthy.repaired!.degraded, undefined, "a healthy repair caches no mark")
        assert.equal(healthy.estimate.currency, QUALIFIED, "HEALTHY: the next figure keeps the qualified currency")
        assert.equal(healthy.estimate.degradation, undefined)
        assert.equal(healthy.estimate.requiresPValuation, false, "HEALTHY: the gate stays open")
        const failed = await repairScene(true)
        try {
            t.diagnostic(JSON.stringify({ healthy: { figure: healthy.next.projection.figure, currency: healthy.estimate.currency },
                failed: { figure: failed.next.projection.figure, currency: failed.estimate.currency, terms: failed.estimate.degradation?.terms } }))
            assert.ok(failed.firedAtRepair > 0, "PREMISE: the injected failure fired in the repairing preparation")
            assert.ok(failed.next.projection.figure >= healthy.next.projection.figure, "the conservative byte arithmetic is unchanged: never under the healthy figure")
            assert.deepEqual(failed.repaired!.degraded, ["revision-price:retirement-restoration"], "the cached valuation carries the failed term")
            assert.equal(failed.estimate.currency, DEGRADED, "no number from bytes is reported solely as the qualified profile")
            assert.equal(failed.estimate.requiresPValuation, true, "the next figure's gate is closed")
            assert.deepEqual(failed.estimate.degradation?.terms, ["revision-price:retirement-restoration"],
                "only the cached valuation's term: the next preparation's own counts were healthy")
            assert.equal(failed.nextFrame.degradation?.status, DEGRADED)
            assert.ok(!failed.h.state().overflowBoundEffects.transaction?.degradation, "the live transaction gains nothing")
        } finally { await failed.h.close() }
    } finally { await healthy.h.close() }
})
test("R-123 scope: an application valued over a marked HOLD is not refused for the earlier mark; only its own failed counts refuse it", async () => {
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const { logger } = await import("./instruments/icm3-accounting-fixture")
    const failed = await floorScene(true)
    const h = failed.h
    try {
        assert.equal(h.state().nextRequestEstimate?.currency, DEGRADED, "PREMISE: the reading-path figure stands on the marked HOLD")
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
        assert.ok(figure !== undefined && figure > 0, "the after-figure is computed (CP-ctx-058 §5.4: an earlier change's degraded term is not this valuation's failed count)")
    } finally { await h.close() }
})
/** The repair scene's commits, then a restart-style rebuild of the HOLD (`restoreWork`, as fu2 Q9 drives it) over the
 * pending retirement restoration, the failure armed for the rebuild only; then the next figure. */
async function restoreScene(failAtRestore: boolean) {
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const { logger } = await import("./instruments/icm3-accounting-fixture")
    const h = await createA3Fixture({ model: CLAUDE })
    const { probe, registry } = instrumented(h.state().ordinaryCounters, (texts) => texts.length >= 3 && texts.some((text) => text.includes(BODY)))
    h.state().ordinaryCounters = registry
    let view = await h.core.domain.view(h.sid, { presented: false })
    const omitted = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
        records: [{ id: "rpdeg2_restore", kind: "omit", intervals: [{ lo: 2, hi: 2 }] }] } as any)
    assert.equal(omitted.ok, true, JSON.stringify(omitted))
    await h.core.drive.retire(["rpdeg2_restore"])
    view = await h.core.domain.view(h.sid, { presented: false })
    const foreign = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" },
        records: [{ id: "rpdeg2_omit_spare", kind: "omit", intervals: [{ lo: 3, hi: 3 }], keep: [], meta: { v: ICM_RECORD_META_VERSION, kind: "floor" } }],
        delta: { total: 0, pre: 0, post: 0, counter: "legacy-claude2" } } as any)
    assert.equal(foreign.ok, true, JSON.stringify(foreign))
    const step = await h.prepare("msg_rpdeg2_rework", 0)
    const slot = h.entry(), p = slot.policy!
    const read = await readPolicyView(h.context, h.sid, slot, h.config, logger)
    p.accumulationAnchor = 7000; p.accumulationCounter = 0; p.accumulationNeedsDerive = true
    const thrown = probe.thrown
    probe.fail = failAtRestore
    try { await h.services.accounting.restoreWork(step.f, slot as any, read) } finally { probe.fail = false }
    const firedAtRestore = probe.thrown - thrown
    assert.equal(p.accumulationNeedsDerive, false, "PREMISE: restoreWork rebuilt the HOLD")
    assert.equal(p.contextAwareness.postManagementBaseline?.active, true, "PREMISE: the rebuilt HOLD is armed")
    const next = await h.prepare("msg_rpdeg2_rework", 1)
    return { h, firedAtRestore, next, estimate: h.state().nextRequestEstimate! }
}

test("R-123 restoreWork (found while tracing consumers): a failed restoration count in the rebuilt HOLD labels the next figure degraded", async (t) => {
    const healthy = await restoreScene(false)
    try {
        assert.equal(healthy.firedAtRestore, 0)
        assert.equal(healthy.estimate.currency, QUALIFIED, "HEALTHY: the next figure keeps the qualified currency")
        assert.equal(healthy.estimate.requiresPValuation, false, "HEALTHY: the gate stays open")
        const failed = await restoreScene(true)
        try {
            t.diagnostic(JSON.stringify({ healthy: { figure: healthy.next.projection.figure, currency: healthy.estimate.currency },
                failed: { figure: failed.next.projection.figure, currency: failed.estimate.currency, terms: failed.estimate.degradation?.terms } }))
            assert.ok(failed.firedAtRestore > 0, "PREMISE: the injected failure fired in the rebuild")
            assert.ok(failed.next.projection.figure >= healthy.next.projection.figure, "the conservative byte arithmetic is unchanged")
            assert.equal(failed.estimate.currency, DEGRADED)
            assert.equal(failed.estimate.requiresPValuation, true)
            assert.deepEqual(failed.estimate.degradation?.terms, ["restore-work:retirement-restoration"])
        } finally { await failed.h.close() }
    } finally { await healthy.h.close() }
})