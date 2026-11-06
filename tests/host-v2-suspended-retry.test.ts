import assert from "node:assert/strict"
import { test } from "node:test"
import { harness } from "./host-v2-services-fixture"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { beginIcmApplication, icmApplication } from "../lib/host/v2/state-commit"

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
            await assert.rejects(h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION }),
                /application settlement is pending/, "the reaction itself declines while the write is suspended")
            assert.equal(entry.reconcilePending, true, "fixture: the declined reaction is owed, not lost")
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
