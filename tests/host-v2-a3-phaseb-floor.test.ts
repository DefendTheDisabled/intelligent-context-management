/** Actual C0 validation/acceptance + real M2a/services/tool bridge, not native runner/A6. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { eligibleFloorTail } from "./host-v2-c0-sessions"
import { createA3Fixture, hash } from "./host-v2-a3-phaseb-fixture"

function full(text: string, withheld = true) {
    assert.match(text, /ICM · MANAGEMENT PHASE/)
    assert.match(text, /ICM · \[context:/)
    assert.match(text, /<context-topology>/)
    assert.match(text, /OVERFLOW-THRESHOLD/)
    if (withheld) {
        assert.match(text, /call_body|call_spare/)
        assert.doesNotMatch(text, /No text tool output was withheld/)
    } else {
        assert.match(text, /Your queued management/)
        assert.match(text, /No text tool output was withheld/)
    }
}

for (const carrier of ["allow", "refuse"] as const)
    test(`A3 prepare floor ${carrier}: real stage-first/accept/proof/SAME-row complete immutable suffix`, async (t) => {
        const h = await createA3Fixture({ carrier })
        try {
            h.config.contextAwareness.overflowProtection.safetyMargin = 8000
            h.config.contextAwareness.overflowProtection.operationalRoom = 12000
            h.window(12000)
            await h.prepare("msg_seed")
            assert.equal(h.state().contextAwareness.managementPhaseActive, true)
            const staged = await h.stage()
            const first = await h.prepare("msg_floor")
            assert.equal(first.projection.overTrigger, true)
            const before = h.core.drive.snapshot()
            assert.equal(before.entries.length, 0, "staging changed neither records nor presentation")
            const outcome = await h.floor(first)
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify({ outcome, logs: h.logs.slice(-8) }))
            assert.equal(h.state().stagedOps[0], staged.operation, "acceptance return is not yet the owner's proof")
            assert.equal(h.services.floorFacts(h.sid), undefined)
            const clock = h.calls.reconcile, steps = h.state().stepsSinceManagement
            const again = await h.prepare("msg_floor")
            assert.equal(h.state().stagedOps.length, 0)
            assert.equal(h.calls.reconcile, clock)
            assert.equal(h.state().stepsSinceManagement, steps)
            assert.equal(h.calls.afterFloor, 1)
            const proof = h.services.floorFacts(h.sid)!
            assert.equal(proof.acceptedReceipts.length, 1)
            assert.equal(proof.acceptedReceipts[0].tier0Applied, true)
            assert.equal(proof.acceptedReceipts[0].assistantMessageID, "msg_floor")
            const suffix = carrier === "allow" ? again.tail.slice(first.tail.length).join("\n") : h.inbox.get("prep:msg_floor:floor")!.text
            full(suffix, !!proof.acceptedReceipts[0].census?.selectedCount)
            if (carrier === "allow") assert.deepEqual(again.tail.slice(0, first.tail.length), first.tail)
            else {
                assert.equal(h.state().noticeDelivery.successfulKeys.phase!.key, "prep:msg_floor:floor")
                assert.equal(h.state().noticeDelivery.successfulKeys.phase!.responseID, "msg_floor")
                assert.equal(again.request.messages.some((message) => message.id === h.inbox.get("prep:msg_floor:floor")!.id), false)
            }
            const retry = await h.prepare("msg_floor", 1)
            assert.equal(h.calls.afterFloor, 1)
            assert.deepEqual(retry.tail, again.tail)
            assert.ok(h.core.drive.snapshot().entries.some((entry) => entry.record.kind === "carrier"))
            const next = await h.prepare("msg_ordinary")
            assert.equal(h.state().overflowEventThisStep, false)
            assert.doesNotMatch(carrier === "allow" ? next.tail.join("\n") : h.inbox.get("prep:msg_ordinary")?.text ?? "", /OVERFLOW-THRESHOLD/)
            t.diagnostic(JSON.stringify({ carrier, recordIDs: proof.recordIDs, revisions: proof.revisions,
                ordinaryHash: hash(first.tail), suffixHash: hash(suffix), projection: first.projection.figure,
                final: again.projection.figure, queueFirst: proof.acceptedReceipts[0].tier0Applied }))
        } finally { await h.close() }
    })

for (const route of ["unknown", "qualified-GPT"] as const)
test(`A3 floor residual recovery ${route}: queued raw relief must not strand an otherwise eligible spare above the recovery target`, async (t) => {
    const h = await createA3Fixture({ ...(route === "qualified-GPT" ? { model: { providerID: "openai", id: "gpt-6.1-sol" } as any } : {}) })
    try {
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        h.config.contextAwareness.overflowProtection.operationalRoom = 12000
        h.window(12000)
        await h.prepare("msg_address_seed")
        await h.stage()
        const first = await h.prepare("msg_address_floor")
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.canWithhold("msg_spare#0"), true, "positive control: the original final request has an editable spare")
        assert.equal(frame.view.addresses.get("msg_spare#0")!.item, 0)
        assert.equal(frame.projection!.recoveryTarget, 0, "this fixture still requires recovery after the queued removal")
        const addresses = [...frame.view.addresses].map(([id, address]) => ({ id, row: address.row, item: address.item,
            addressable: address.addressable, canWithhold: frame.canWithhold(id) }))
        await h.floor(first)
        const offers = h.entry().floor!.offers[0].batches
        const primary = offers.find((batch) => batch.name === "commit")!, fallback = offers.find((batch) => batch.name === "fallback")!
        const after = await h.prepare("msg_address_floor")
        t.diagnostic(JSON.stringify({ route, counter: frame.counter.kind, projection: first.projection.figure,
            after: after.projection.figure, target: frame.projection!.recoveryTarget, addresses,
            primary: { census: primary.census, delta: primary.batch.delta, records: primary.batch.records.map((record) => ({ id: record.id, kind: record.kind, meta: record.meta })) },
            fallback: { census: fallback.census, records: fallback.batch.records.map((record) => ({ id: record.id, kind: record.kind, meta: record.meta })) } }))
        assert.ok(fallback.census!.selectedCount > 0, "confusable negative: without applying the queue, actual withholding works")
        assert.ok(primary.census!.eligibleCount > 0,
            "remaining spare has a genuine raw ordinal and must retain transport eligibility after the application counterfactual")
        if (after.projection.figure > frame.projection!.recoveryTarget)
            assert.ok(primary.census!.selectedCount > 0,
                "primary still has a genuine eligible spare above the recovery target; count initial queue relief in P's actual guarded currency/scope")
    } finally { await h.close() }
})

for (const carrier of ["allow", "refuse"] as const)
    test(`A3 late floor ${carrier}: reject -> own late accept -> NEW ordinary key ONCE; prepare suffix with XR5 late-only report`, async (t) => {
        const h = await createA3Fixture({ carrier })
        try {
            h.config.contextAwareness.overflowProtection.safetyMargin = 0
            h.config.contextAwareness.overflowProtection.operationalRoom = 1
            const first = await h.prepare("msg_rejected")
            const provider = async () => { throw new Error("provider input rejection") }
            await assert.rejects(provider(), /provider input rejection/)
            const late = await h.floor(first, "late")
            assert.equal(late.floor.accepted, "commit")
            const recovered = await h.prepare("msg_recovery", 1, { finish: false })
            assert.equal(h.calls.afterFloor, 0, "late recovery gets a NEW row, not a same-row suffix")
            const ordinary = carrier === "allow" ? recovered.tail.join("\n") : h.inbox.get("prep:msg_recovery")!.text
            full(ordinary)
            assert.equal(h.inbox.has("prep:msg_rejected:floor"), false)
            h.window(12000)
            h.config.contextAwareness.overflowProtection.safetyMargin = 8000
            h.config.contextAwareness.overflowProtection.operationalRoom = 12000
            const before = await h.prepare("msg_recovery", 1, { finish: false })
            assert.equal(before.projection.overTrigger, true)
            const prepare = await h.floor(before)
            assert.equal(prepare.floor.accepted, "commit")
            const final = await h.prepare("msg_recovery", 1, { finish: false })
            assert.equal(h.calls.afterFloor, 1)
            const suffix = carrier === "allow" ? final.tail.slice(recovered.tail.length).join("\n") : h.inbox.get("prep:msg_recovery:floor")!.text
            full(suffix)
            await h.core.drive.prepared({ ...final.preparedInput, floor: late.floor })
            assert.deepEqual(h.services.floorFacts(h.sid)!.acceptedReceipts.map((receipt) => receipt.mode), ["late", "prepare"])
            const prior = [...h.writes]
            await h.prepare("msg_recovery", 2)
            assert.deepEqual(h.writes, prior)
            assert.equal(h.calls.afterFloor, 1)
            const next = await h.prepare("msg_late_following")
            assert.doesNotMatch(carrier === "allow" ? next.tail.join("\n") : h.inbox.get("prep:msg_late_following")?.text ?? "", /OVERFLOW-THRESHOLD/)
            t.diagnostic(JSON.stringify({ carrier, modes: h.services.floorFacts(h.sid)!.acceptedReceipts.map((receipt) => receipt.mode),
                row: "msg_recovery", ordinary: hash(ordinary), suffix: hash(suffix), reported: late.floor }))
        } finally { await h.close() }
    })

for (const variant of ["no-batch", "foreign-author", "substituted-id"] as const)
    test(`A3 floor proof negative ${variant}: no receipt/guidance from reported acceptance`, async () => {
        const h = await createA3Fixture({ change: (config) => {
            if (variant === "no-batch") config.contextAwareness.overflowProtection.excludedTools = ["read"]
        } })
        try {
            h.window(12000)
            const first = await h.prepare("msg_proof")
            const offered = await h.runtime.driver.hooks.floor({ sessionID: h.sid, mode: "prepare", revision: h.core.drive.snapshot().revision,
                projected: first.projection.figure, tailSeq: eligibleFloorTail(h.core.drive.snapshot().rows) })
            if (variant === "no-batch") assert.deepEqual(offered, {})
            else {
                assert.ok(offered.commit)
                const accepted = await h.context.commit(h.sid, { ...offered.commit,
                    author: { kind: variant === "foreign-author" ? "operator" : "preparation" },
                    ...(variant === "substituted-id" ? { records: offered.commit.records.map((record) => ({ ...record, id: `foreign_${record.id}` })) } : {}) })
                assert.equal(accepted.ok, true, JSON.stringify(accepted))
            }
            const again = await h.prepare("msg_proof")
            await h.core.drive.prepared({ ...again.preparedInput, floor: { mode: "prepare", accepted: "commit" } })
            assert.equal(h.services.floorFacts(h.sid), undefined)
            assert.equal(h.calls.afterFloor, 0)
            assert.equal(h.inbox.has("prep:msg_proof:floor"), false)
            assert.doesNotMatch(h.writes.map((write) => write.text).join("\n"), /OVERFLOW-THRESHOLD/)
        } finally { await h.close() }
    })

for (const floorFault of ["both", "commit"] as const)
    test(`A3 Core rejection ${floorFault}: actual validator, fallback queue truth`, async () => {
        const h = await createA3Fixture({ floorFault })
        try {
            h.window(12000)
            await h.prepare("msg_reject_seed")
            const staged = await h.stage()
            const first = await h.prepare("msg_reject_floor")
            const accepted = await h.floor(first)
            assert.equal(accepted.floor.accepted, floorFault === "both" ? "none" : "fallback", JSON.stringify(accepted))
            await h.prepare("msg_reject_floor")
            assert.equal(h.state().stagedOps[0], staged.operation, "rejected primary never consumes the staged work")
            assert.equal(h.services.floorFacts(h.sid)?.acceptedReceipts[0].tier0Applied ?? false, false)
            assert.equal(h.inbox.has("prep:msg_reject_floor:floor"), floorFault !== "both")
        } finally { await h.close() }
    })

for (const writeFault of ["throw", "refuse"] as const)
    test(`A3 P10 complete floor suffix ${writeFault}: genuine acceptance, captured once, no retry resend`, async () => {
        const h = await createA3Fixture({ writeFault })
        try {
            h.window(12000)
            const first = await h.prepare("msg_p10_floor")
            const accepted = await h.floor(first)
            assert.equal(accepted.floor.accepted, "commit")
            const after = await h.prepare("msg_p10_floor")
            const suffix = h.writes.filter((write) => write.key === "prep:msg_p10_floor:floor")
            assert.equal(suffix.length, 1)
            full(suffix[0].text)
            await h.prepare("msg_p10_floor", 1)
            await h.prepare("msg_p10_floor", 2)
            assert.deepEqual(h.writes.filter((write) => write.key === suffix[0].key), suffix)
            assert.equal(h.calls.afterFloor, 1)
            assert.deepEqual(after.event.tail, [], "a failed stored carrier never falls back to request-only bytes")
            assert.equal(h.inbox.size, 0)
        } finally { await h.close() }
    })
