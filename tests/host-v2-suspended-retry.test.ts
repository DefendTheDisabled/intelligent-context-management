import assert from "node:assert/strict"
import { test } from "node:test"
import { harness } from "./host-v2-services-fixture"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { beginIcmApplication, icmApplication } from "../lib/host/v2/state-commit"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { pendingIcmV2Normalizations, bindIcmV2NormalizationReader } from "../lib/host/v2/loaded-state"

// N-1 (M2-exit correctness recheck at 705d694f). A lifecycle reaction that returned owed is retried at
// preRender, but the reaction itself declines while an application is suspended (assertIcmReady). The
// suspended application is resumed and settled only by the preparation's settle step. Retrying the
// reaction AHEAD of that step refused every later preparation and never settled the write.
//
// Discriminator: the SAME suspended application in both arms; only the lifecycle event differs. v1 has no
// counterpart retry (its S-6 obligation was simply lost and the session kept working), so the expected
// behaviour of the event arm is the no-event arm's: every preparation succeeds and the write settles. The
// event arm additionally owes, and must complete, its reconcile.
for (const withLifecycle of [false, true])
test(`N-1 a suspended application ${withLifecycle ? "with an owed lifecycle reaction" : "alone"}: preparation settles it and continues`, async () => {
    const h = await harness()
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        assert.ok(entry?.policy)
        beginIcmApplication(h.context, SESSION, entry).suspend()
        assert.equal(icmApplication(entry)?.running, false, "fixture: a suspended (failed-dispatch) application is pending")
        const before = h.logs.filter((log) => log === "Lifecycle reconcile").length
        if (withLifecycle) {
            // D4: the reaction declines while the write is suspended, but the hook returns normally: the
            // reaction stays owed for the retry after settlement, and Core never sees a failed owner.
            await assert.doesNotReject(Promise.resolve(h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })),
                "a reaction declined only for readiness does not fail the hook")
            assert.equal(entry.reconcilePending, true, "the declined reaction is owed, not lost")
        }
        for (let i = 1; i <= 3; i++) {
            await assert.doesNotReject(h.prepare(), `preparation ${i} must not be refused`)
            assert.equal(icmApplication(entry), undefined, `preparation ${i}: the suspended write was resumed and settled`)
            assert.equal(h.owner.sessions.get(SESSION)?.reconcilePending, false, `preparation ${i}: no reaction remains owed`)
        }
        assert.equal(h.logs.filter((log) => log === "Lifecycle reconcile").length, before + (withLifecycle ? 1 : 0),
            withLifecycle ? "the owed reaction ran exactly once, after settlement" : "no reaction was invented")
    } finally { await h.close() }
})

// Review G-2 (2026-11-06T01-55): the same wedge for a floor batch Core NORMALIZED, accepted before
// ICM's receipt observer reserves an application. The reaction refuses on the outstanding
// normalization (lifecycle.ts), which only the settle step's receipt observation settles. The SAME
// normalized acceptance in both arms; only the lifecycle event differs. No v1 counterpart exists
// (Core normalization is v2 machinery); the requirement is that ICM keeps preparing (1971, 2458).
for (const event of [false, true]) test(`G-2 Core-normalized floor batch before its observer, ${event ? "with" : "without"} a lifecycle event: every preparation succeeds and the normalization settles`, async () => {
    const h = await createA3Fixture({ initialTotal: 18200, carrier: "allow",
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) { config.protectedUserMessages = false
            config.contextAwareness.thresholds.managementPhase = 90
            config.contextAwareness.overflowProtection.safetyMargin = 2000
            config.contextAwareness.overflowProtection.excludedTools = ["read"] } })
    // A3's service callback ignores assembly's handover-wrapped context argument; bind that owner
    // context to the real accounting reader, as production's service factory does.
    const unbind = bindIcmV2NormalizationReader(h.runtime.owner.context, h.services.accounting.coldValues)
    try {
        h.window(20000)
        await h.prepare("msg_norm_warm")
        h.append({ id: "msg_norm_later_user", type: "user", text: "Continue after the initial goal", time: { created: 800 } })
        await h.prepare("msg_norm_before_stage")
        const target = h.state().messageRefs.byRawId.get("msg_goal")!
        assert.ok(target)
        await h.stage("Small normalized goal summary", target, "_norm")
        const step = await h.prepare("msg_norm_floor", 0, { finish: false })
        const offered = await h.services.accounting.floor({ sessionID: h.sid, revision: h.core.drive.snapshot().revision,
            tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, mode: "prepare", projected: step.projection.figure })
        assert.ok(offered.commit?.records.some((r: any) => r.kind === "omit"), "a genuine floor compression is offered")
        // Core's keep-only predicate changes before acceptance, so Core normalizes the batch.
        const goal = h.core.drive.snapshot().rows.find((r: any) => r.message.id === "msg_goal")!
        Object.assign(goal.message, { metadata: { source: "goal", goalID: "current-keeper" } })
        const accepted = await h.core.domain.commit(h.sid, { ...offered.commit!, author: { kind: "preparation" } } as any)
        assert.ok(accepted.ok && accepted.normalized?.length, JSON.stringify(accepted))
        const view = await h.core.domain.view(h.sid, { presented: false, boundary: "latest", bodies: true })
        assert.equal(pendingIcmV2Normalizations(view, decodeIcmV2State(view.state)).length, 1)
        assert.equal(icmApplication(h.entry()), undefined, "floor acceptance precedes ICM's receipt observer")
        if (event) {
            // D4: declined on the outstanding normalization, owed, and returned normally.
            await assert.doesNotReject(Promise.resolve(h.runtime.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: h.sid } as any)))
            assert.equal(h.entry().reconcilePending, true)
            assert.ok(h.logs.some((log) => log.message === "ICM hook deferred behind its own application" &&
                /normalization must settle before a lifecycle writer/.test(log.data?.reason)), "the decline is the normalization's")
        }
        const failures: unknown[] = []
        for (let i = 0; i < 3; i++) {
            let failure: unknown
            try { await h.runtime.owner.registration.hooks.preRender({ ...step.f, revision: h.core.drive.snapshot().revision }) }
            catch (error) { failure = error }
            failures.push(failure)
        }
        assert.deepEqual(failures, [undefined, undefined, undefined])
        assert.equal(h.entry().reconcilePending, false, "the reaction retried after settlement and completed")
        const settled = await h.core.domain.view(h.sid, { presented: false, boundary: "latest", bodies: true })
        assert.equal(pendingIcmV2Normalizations(settled, decodeIcmV2State(settled.state)).length, 0)
    } finally { unbind(); await h.close() }
})