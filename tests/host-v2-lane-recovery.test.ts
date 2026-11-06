import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { harness, id, row } from "./host-v2-services-fixture"
import { runNativeSweep } from "../lib/host/v2/sweep"
import { icmApplication, releaseIcmApplication } from "../lib/host/v2/state-commit"
import { LaneInstallError, LanePoisonedError, __resetLanesForTests, isLanePoisoned, runLocalMutation } from "../lib/state/mutation-lane"
import { V2_HOST_BINDING, V1_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"

/**
 * F-79 on 3.x (fu1 F3). v1: an install that throws after a successful persist tombstones the lane
 * (`runDurableMutation`); the next transform reloads live state from the authoritative sidecar,
 * clears the staged queue and clears the tombstone, and only on a successful reload
 * (V `lib/hooks.ts:2663-2697`). 3.x's authoritative store is Core and its reload is the
 * preparation's settle step (`driver-services.ts`), which restores the live policy from Core.
 * The faults are planted at the bridge's real accepted application, after Core has accepted it.
 */
beforeEach(() => __resetLanesForTests())

type Bridge = Awaited<ReturnType<typeof harness>>["services"]["toolBridge"]
/** The real bridge, faulted after Core accepted the application: "install" throws inside the install
 * (the operation still running); "authority" lands a real newer Core head first, so the bridge's own
 * beforeInstall finds the accepted application stale and throws (its designed lost-authority path). */
function faulty(h: Awaited<ReturnType<typeof harness>>, fault: "install" | "authority"): Bridge {
    const real = h.services.toolBridge
    return {
        readPolicyView: real.readPolicyView,
        commitPolicyGraph: async (input) => {
            const accepted = await real.commitPolicyGraph(input)
            if (!accepted) return accepted
            if (fault === "authority") {
                // Another writer's real commit (Core's own domain, outside ICM's readiness guard) moves the head.
                const head = await h.core.domain.view(SESSION, { presented: false })
                const moved = await h.core.domain.commit(SESSION, { base: head.revision, author: { kind: "operator" }, records: [], state: head.state })
                assert.ok(moved.ok && moved.revision > head.revision, JSON.stringify(moved))
                h.owner.sessions.get(SESSION)!.latestViewRevision = moved.revision
                return accepted
            }
            return { ...accepted, beforeInstall: () => {
                accepted.beforeInstall?.()
                throw new Error("planted install fault after Core accepted the application")
            } }
        },
    } as Bridge
}

const sweepRecords = (h: Awaited<ReturnType<typeof harness>>) => h.commits.filter((c) => c.author?.kind === "operator")
    .flatMap((c) => c.records.map((record: any) => record.id))

for (const fault of ["install", "authority"] as const)
test(`F-79 ${fault === "install" ? "an install fault" : "lost authority at install"}: the lane tombstones; the next preparation reloads from Core and clears it`, async () => {
    const h = await harness()
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        const live = entry.policy!
        await assert.rejects(runNativeSweep({ sessionID: SESSION, live, args: [], config: h.config, logger: h.logger,
            workingDirectory: "C:/repo", bridge: faulty(h, fault) }), LaneInstallError)
        const swept = sweepRecords(h)
        assert.equal(swept.length > 0, true, "Core accepted the sweep's records")
        assert.equal(isLanePoisoned(SESSION), true)
        await assert.rejects(runLocalMutation(SESSION, async () => "x"), LanePoisonedError, "v1's fail-closed lane")
        assert.equal(icmApplication(entry)?.running, false, "the accepted application is left for the settle step")
        const before = h.logs.length
        await h.prepare()
        assert.equal(icmApplication(entry), undefined, "the settle step restored and settled it")
        assert.equal(isLanePoisoned(SESSION), false, "a successful reload clears the tombstone")
        assert.equal(await runLocalMutation(SESSION, async () => "usable"), "usable")
        assert.ok(h.logs.slice(before).includes("Mutation lane recovered - live state reloaded from Core"))
        const view = await h.context.view(SESSION, { presented: false })
        for (const recordID of swept) assert.ok(view.records.some((record: any) => record.id === recordID && !record.retired), "the accepted records stay in Core")
    } finally { await h.close() }
})

test("F-79: a tombstone whose application a lifecycle already released still reloads at the next preparation", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        await assert.rejects(runNativeSweep({ sessionID: SESSION, live: entry.policy!, args: [], config: h.config, logger: h.logger,
            workingDirectory: "C:/repo", bridge: faulty(h, "install") }), LaneInstallError)
        releaseIcmApplication(h.context, SESSION, entry, "lifecycle released it")
        assert.equal(icmApplication(entry), undefined)
        assert.equal(isLanePoisoned(SESSION), true)
        await h.prepare()
        assert.equal(isLanePoisoned(SESSION), false, "no pending application is not proof that live state was reloaded")
        assert.ok(h.logs.includes("Mutation lane recovered - live state reloaded from Core"))
    } finally { await h.close() }
})

// fu1 D-11 review recheck: the application's authority is revoked (as a lifecycle release does) while the real
// bridge is still before its Core dispatch. Nothing reaches Core, so the bridge must say so with a typed refusal;
// an untyped error reads as a possibly accepted commit (execute would then land its held degrades).
test("D-11: an application whose authority is revoked before Core dispatch is a typed no-write refusal", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        const real = h.services.toolBridge
        let revoked = false
        const bridge = { readPolicyView: real.readPolicyView, commitPolicyGraph: (input: any) => {
            const pending = real.commitPolicyGraph(input) // admitted; its work is suspended at its first await
            revoked = icmApplication(entry) !== undefined
            releaseIcmApplication(h.context, SESSION, entry, "lifecycle released it")
            return pending
        } } as Bridge
        const before = h.commits.length
        const report = await runNativeSweep({ sessionID: SESSION, live: entry.policy!, args: [], config: h.config,
            logger: h.logger, workingDirectory: "C:/repo", bridge })
        assert.ok(revoked, "PREMISE: the real application was admitted and running when it was revoked")
        assert.equal(h.commits.length, before, "nothing reached Core")
        assert.match(report, /^Nothing swept: ICM application failed before Core dispatch: .*lifecycle released it/, "a typed refusal, reported")
        assert.equal(isLanePoisoned(SESSION), false)
    } finally { await h.close() }
})

test("F-79 NEGATIVE CONTROL: an ordinary sweep leaves no tombstone and logs no recovery", async () => {
    const h = await harness()
    try {
        await h.prepare()
        await runNativeSweep({ sessionID: SESSION, live: h.owner.sessions.get(SESSION)!.policy!, args: [], config: h.config,
            logger: h.logger, workingDirectory: "C:/repo", bridge: h.services.toolBridge })
        assert.equal(isLanePoisoned(SESSION), false)
        await h.prepare()
        assert.equal(h.logs.includes("Mutation lane recovered - live state reloaded from Core"), false)
    } finally { await h.close() }
})

test("F-79 explicit execute: the accepted queue is cleared with the failure, as v1 clears it with its reload", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness()
    try {
        await h.prepare()
        const args = { topic: "evidence", content: { startId: "msg0001", endId: "msg0001", summary: "The source establishes the needed evidence." } }
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "stage", "assistant", { content: [{ type: "tool", id: "call_compress", name: "compress",
            state: { status: "completed", input: args, content: [{ type: "text", text: "staged" }] }, time: { created: 400, completed: 401 } }] }))
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "execute", "assistant", { time: { created: 500 }, content: [{ type: "tool", id: "call_execute", name: "execute-management",
            state: { status: "running", input: {}, metadata: {} }, time: { created: 500 } }] }))
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!, policy = h.services.getState(SESSION)
        policy.contextAwareness.managementPhaseActive = true
        const bridge = faulty(h, "install")
        const ctx: ManageToolContext = { config: h.config, logger: h.logger, workingDirectory: "", getState: h.services.getState,
            client: { session: { messages: async () => { throw new Error("v1 SDK history forbidden") } },
                tui: { showToast: async () => {} } } as any, ...bridge }
        const invocation = (messageID: string, callID: string) => ({ sessionID: SESSION, messageID, callID,
            agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
        await createCompressTool(ctx).execute(args, invocation(id("stage"), "call_compress"))
        assert.equal(policy.stagedOps.length, 1)
        const before = h.commits.length
        await assert.rejects(createExecuteTool(ctx).execute({}, invocation(id("execute"), "call_execute")), LaneInstallError)
        const carrier = h.commits.slice(before).flatMap((c) => c.records).find((record: any) => record.kind === "carrier")
        assert.ok(carrier, "Core accepted the queue's compression")
        assert.equal(policy.stagedOps.length, 0, "its durably applied operations do not stay queued")
        assert.equal(policy.outputAuthority.records.length, 0, "the failed install wrote nothing live")
        await h.prepare()
        assert.equal(isLanePoisoned(SESSION), false)
        assert.ok(h.services.getState(SESSION).outputAuthority.records.length > 0, "the reload brings Core's compression into live state")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
