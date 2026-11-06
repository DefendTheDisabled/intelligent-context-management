/** Real M2a/production mapper/canonical converter/C0 read paths; no arithmetic expectation
 * substitutes for the kernel. Fallback witnesses are boundary evidence, not field frequency. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, tool, model } from "./host-v2-a3-phaseb-fixture"

test("A3 Q-AC: bound-anchor ABSENT full-view fallbacks differ from UNBOUND and noReading, including converter omissions", async (t) => {
    const counts = { cases: 0, boundPresent: 0, boundAbsent: 0, unbound: 0, noReading: 0 }
    const witnesses: any[] = []
    for (const variant of ["present", "empty-assistant", "reasoning-omitted", "compression-omitted", "cotenant-removed", "unbound", "no-reading"] as const)
        await t.test(variant, async () => {
            const h = await createA3Fixture()
            try {
                if (variant === "empty-assistant") await h.complete("msg_reading", 10000, [])
                if (variant === "reasoning-omitted") await h.complete("msg_reading", 10000,
                    [{ type: "reasoning", text: "interrupted reasoning", time: { created: 400 } }],
                    { finish: "error", error: { type: "aborted", message: "interrupted" } })
                if (variant === "unbound") await h.complete("msg_unbound_usage", 14000)
                if (variant === "compression-omitted") {
                    h.window(12000)
                    await h.prepare("msg_omit_base")
                    await h.stage("The prior reading's findings are carried forward.", "msg0003")
                    await h.execute()
                    assert.ok(h.core.drive.snapshot().entries.some((entry) => entry.record.kind === "omit"))
                }
                const selected = await h.reading()
                const step = await h.prepare(`msg_ac_${variant}`, 0, {
                    ...(variant === "no-reading" ? { reading: null } : {}),
                    mutate: (request) => {
                        if (variant === "cotenant-removed") request.messages = request.messages.filter((message) => message.id !== selected!.assistantMessageID)
                    },
                })
                const frame = h.services.accounting.getFrame(h.sid)!
                assert.ok(frame, "no empty successful observation")
                counts.cases++
                if (variant === "no-reading") {
                    counts.noReading++
                    assert.ok(step.projection.figure > 0, "R88 bootstrap counts the actual complete request")
                    assert.equal(h.state().contextAwareness.lastTokenCount, null)
                    assert.equal(h.state().nextRequestEstimate!.count, step.projection.figure)
                    assert.equal(await h.services.accounting.policyFigure(h.sid, step.request), step.projection.figure)
                    const result = await h.floor(step)
                    assert.equal(result.floor.accepted, "none")
                } else {
                    assert.ok(step.projection.figure > 0)
                    assert.ok(h.state().contextAwareness.lastTokenCount! > 0)
                    if (variant === "unbound") {
                        counts.unbound++
                        assert.equal(selected!.revision, undefined, "actual Core usage row has no prepared binding")
                        assert.ok(frame.view.anchorIndex >= 0, "unbound is not absent")
                    } else if (variant === "present") {
                        counts.boundPresent++
                        assert.ok(selected!.revision !== undefined)
                        assert.ok(frame.view.anchorIndex >= 0)
                    } else {
                        counts.boundAbsent++
                        assert.ok(selected!.revision !== undefined)
                        assert.equal(frame.view.anchorIndex, -1)
                        assert.ok(frame.projection!.components.postReadingGrowth > 0,
                            "real full-view fallback charges the surviving context, not noReading/zero")
                    }
                }
                witnesses.push({ variant, binding: selected?.revision, anchorIndex: frame.view.anchorIndex,
                    figure: step.projection.figure, growth: frame.projection?.components.postReadingGrowth,
                    reachable: variant === "compression-omitted" ? "actual retained compression/Core presentation omission" :
                        variant === "cotenant-removed" ? "final peer hook" : variant === "unbound" ? "Core unprepared usage" :
                        variant === "no-reading" ? "no usage yet" : variant === "present" ? "ordinary completed text" :
                            "source-qualified converter omission of an allowed stored assistant shape; live frequency unmeasured" })
            } finally { await h.close() }
        })
    assert.deepEqual(counts, { cases: 7, boundPresent: 1, boundAbsent: 4, unbound: 1, noReading: 1 })
    t.diagnostic(JSON.stringify({ counts, witnesses, frequency: "constructed cases only, NOT a production denominator" }))
})

test("A3 actual topology: one fresh policy view per management render; checkpoint is composition-only and publishes no spine", async (t) => {
    const h = await createA3Fixture({ change: (config) => { config.contextAwareness.topologyAtCheckpoint = true } })
    try {
        // Policy reads in either mode: full raw reads plus indexed hydrations (S2).
        const reads = () => h.calls.allBodies + (h.services.rowIndex?.stats().hydrations ?? 0)
        await h.prepare("msg_topology_base")
        await h.complete("msg_topology_base", 14000)
        const before = reads()
        await h.prepare("msg_checkpoint_topology")
        assert.equal(h.state().assessmentCheckpointActive, true)
        assert.equal(reads() - before, 1)
        assert.equal(h.state().observationSpine, null)
        const checkpoint = h.inbox.get("prep:msg_checkpoint_topology")!.text
        assert.match(checkpoint, /<context-topology>/)
        assert.doesNotMatch(checkpoint, /body-protected|currently eligible|call_body|call_spare/)
        const quiet = reads()
        await h.prepare("msg_checkpoint_following")
        assert.equal(reads(), quiet, "checkpoint continuation does not reread eligibility")
        h.window(12000)
        const management = reads()
        await h.prepare("msg_management_topology")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true)
        assert.equal(reads() - management, 1)
        assert.ok(h.state().observationSpine)
        const again = reads()
        await h.prepare("msg_management_next")
        assert.equal(reads() - again, 1)
        t.diagnostic(JSON.stringify({ checkpointReads: 1, managementReads: 1, nextManagementReads: 1,
            actualProducer: "createIcmV2DriverServices/readPolicyView/buildTopologyView" }))
    } finally { await h.close() }
})

test("A3 regions: actual native launch/callback metadata, real policy reader/topology and canonical content", async () => {
    for (const paired of [true, false]) {
        const h = await createA3Fixture()
        try {
            if (paired) h.append({ id: "msg_launch", type: "assistant", agent: "build", model,
                time: { created: 500, completed: 501 }, content: [{ ...tool("call_launch", "Async task started", "subagent", { prompt: "research" }),
                    state: { status: "completed", input: { prompt: "research" }, content: [{ type: "text", text: "Async task started" }],
                        metadata: { status: "running", sessionID: "ses_child", notificationID: "msg_callback" } } }] })
            h.append({ id: "msg_callback", type: "synthetic", description: "research",
                text: '<subagent sessionID="ses_child" state="completed" description="research">\nchild findings\n</subagent>',
                metadata: { source: "subagent", state: "completed", childID: "ses_child" } })
            h.window(12000)
            const step = await h.prepare("msg_region_policy")
            const view = await h.services.toolBridge.readPolicyView(h.sid)
            const verdict = view.basis.mapped.messages.find((message) => message.info.id === "msg_callback")
            assert.ok(verdict?.host, "production mapper retains native source metadata")
            assert.equal(h.state().asyncRegionListMap.size, paired ? 1 : 0)
            assert.ok(h.state().observationSpine)
            assert.ok(step.request.messages.some((message) => message.id === "msg_callback"))
        } finally { await h.close() }
    }
})
