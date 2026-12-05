/**
 * CP-ctx-103 Revision 10 (review r8 finding B1, review r9): Core's order, through the real assembly.
 *
 * Core settles a load's owner before it calls preRender (`acf/context/prepare.ts:106-118`), and one coordinator runs
 * each session's requests (`session/execution.ts:113-142`). The one place ICM could miss a return Core already settled is
 * preRender's park branch: behind ICM's own running application it skipped the refresh that would admit it. C50 reads
 * Core's view there, once, and only there. These tests drive the hooks in Core's order with Core's budgets (preRender
 * 50 ms, project 100, floor 100, prepared 25), the revision Core rendered at, and the continuations Core does not await,
 * through the real assembly (createA3Fixture) on the C0 fake.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { beginIcmApplication } from "../lib/host/v2/state-commit"
import { ICM_FLOOR_REPROJECTION_MS } from "../lib/host/v2/floor"
import { eligibleFloorTail } from "./host-v2-c0-sessions"

const BUDGETS = { preRender: 50, project: 100, floor: 100, prepared: 25 }
const PARKED = "ICM preparation skipped behind its own running application"

/** Core's floor for this request, at the revision Core rendered it at (`acf/context/prepare.ts:139-145`, `:69-99`). */
function floorAt(h: Awaited<ReturnType<typeof createA3Fixture>>, step: Awaited<ReturnType<Awaited<ReturnType<typeof createA3Fixture>>["prepare"]>>,
    mode: "prepare" | "late" = "prepare") {
    return h.core.drive.floor({ sessionID: h.sid, revision: step.preparedInput.revision, projected: step.projection.figure,
        tailSeq: eligibleFloorTail(h.core.drive.snapshot().rows),
        ...(mode === "late" ? { mode, target: step.projection.figure, rejected: { message: "prompt is too long" } } : { mode }) } as any)
}

async function scene() {
    const h = await createA3Fixture({ budgets: BUDGETS, floorReprojectionMs: ICM_FLOOR_REPROJECTION_MS, captureWaitMs: 300 })
    h.config.contextAwareness.overflowProtection.safetyMargin = 8000
    h.config.contextAwareness.overflowProtection.operationalRoom = 12000
    h.window(12000)
    await h.prepare("msg_r10_seed")
    return h
}

const arms = [
    "control: ICM's application parks preRender, no return",
    "B1: Core returned the session before preRender, ICM's application still running",
    "B1 (C48): the restoration outlives preRender's budget; Core renders before the reset lands",
    "B1, then a provider rejection: the late round",
] as const

test("CP-103 R10 (C50, review r8 B1; Core's order): a return Core settled before a parked preRender is admitted there; the request is counted, contributed to and floored on the current enrollment", async () => {
    for (const arm of arms) {
        const h = await scene()
        try {
            const first = h.entry()
            first.policy!.promotedCallIds.add("call_r10_grant")
            const app = beginIcmApplication(h.context, h.sid, first)
            const returned = !arm.startsWith("control")
            if (returned) assert.ok(await h.core.drive.handover(), "ICM handed the session to native compaction")
            if (arm.includes("C48")) {
                // The restoration's own cold read of the session (after C50's admission read) answers past preRender's budget.
                let reads = 0
                h.faults.view = async (...args) => {
                    const options = args[1] as { presented?: boolean; boundary?: unknown; bodies?: boolean } | undefined
                    if (options?.presented === false && options.boundary === "latest" && !options.bodies && ++reads === 2)
                        await new Promise((done) => setTimeout(done, 150))
                    return h.core.domain.view(...args)
                }
            }
            const commits = h.commits.length, logs = h.logs.length
            // drive.preRender enrolls first, as Core's load resolves ownership before preRender: the return lands there.
            const step = await h.prepare("msg_r10_request", 0, {
                afterPreRender: arm.startsWith("control") ? () => app.finish() : undefined,
                renderedRevision: true,
            })
            const parked = h.logs.slice(logs).some((log) => log.message === PARKED)
            const own = h.commits.slice(commits).filter((commit) => commit.author?.kind === "preparation")
                .map((commit) => ({ records: commit.records.length, state: commit.state !== undefined }))
            // The fixture asserted ICM's system part is in this request (two system parts) and that no hook failed.
            assert.ok(step.projection.figure > 0 && step.projection.overTrigger, `${arm}: the request has ICM's figure (${step.projection.figure})`)
            if (!returned) {
                assert.equal(parked, true, "control: the preparation parked behind the application")
                assert.equal(h.entry(), first, "control: the same entry")
                assert.equal(first.policy!.promotedCallIds.has("call_r10_grant"), true, "control: its grant stays")
            } else {
                assert.equal(parked, false, `${arm}: C50 admitted the return instead of parking`)
                assert.notEqual(h.entry(), first, `${arm}: a fresh entry for the current enrollment`)
                assert.equal(first.policy, null, `${arm}: the ended entry was set aside`)
                assert.equal(app.running, false, `${arm}: setting it aside finished its application`)
                assert.equal(h.entry().policy!.promotedCallIds.size, 0, `${arm}: no grant carried`)
                assert.deepEqual(h.entry().policy!.stagedOps, [], `${arm}: no queue carried`)
                assert.deepEqual(own, [{ records: 0, state: true }], `${arm}: the reset owed at the handover, written once`)
            }
            if (arm.includes("late round")) {
                const late = await floorAt(h, step, "late")
                assert.equal(late.floor.accepted, "commit", `${arm}: the late round withholds (${JSON.stringify(h.logs.slice(-4))})`)
                continue
            }
            const floored = await floorAt(h, step)
            if (arm.includes("C48")) assert.ok(step.preparedInput.revision < h.core.drive.snapshot().revision,
                "C48: Core rendered (and floors) at a revision before the restoration's reset")
            assert.equal(floored.floor.accepted, "commit", `${arm}: the prepare floor withholds (${JSON.stringify(h.logs.slice(-4))})`)
        } finally { await h.close() }
    }
})
