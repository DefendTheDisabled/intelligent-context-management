/** C14 fake-Core acceptance only. Byte witnesses are final canonical historical CONTENT
 * (role + full parts, including tool/result IDs and ICM labels), not internal row IDs or
 * provider wire/signed-thinking/cache behavior. The actual pinned converter and Core
 * presentation run; no helper-authored historical strings stand in for them. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { isAbsolute, relative } from "node:path"
import type { Message } from "@opencode/ai/effect"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { createA3Fixture, hash, phaseTrace, tool, model, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { decodeIcmV2State, accumulationAnchorFor } from "../lib/host/v2/state"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { handleInitManagement } from "../lib/commands/init-management"
import { handleReset } from "../lib/commands/reset"
import { handlePromote } from "../lib/commands/promote"
import { loadA3V1 } from "./host-v2-a3-v1"
import { v1OracleSkip } from "./v1-phase-oracle"

const bytes = (messages: readonly Message[]) => Buffer.from(messages.map((message) =>
    JSON.stringify({ role: message.role, content: message.content })).join("\n") + "\n", "utf8")

/** Execute CP-068's actual pinned v1 save + restore + first counted step. The
 * supplied numbers are the observed scalar inputs whose clamp is in question,
 * NOT an expected graph or projection borrowed from v2. All I/O is test-isolated. */
async function v1Clamp(input: { count: number; counter: number; resumedCount: number }, suffix: string) {
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.ok(root, "C14 clamp requires the external pinned v1 oracle, never a skipped comparison")
    const oracle = await loadA3V1(root)
    const config = oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig)
    config.contextAwareness.mode = "cyclic"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.accumulationInterval.cyclic = 0
    const sid = `ses_c14_clamp_${suffix}`
    const live = oracle.factory.createSessionState()
    const bind = (state: any) => Object.assign(state, { sessionId: sid, agentName: "build", modelId: "model",
        modelContextLimit: 1_000_000, modelInputLimit: 1_000_000,
        modelLimitsFor: { providerId: "test", modelId: "model", apiModelId: "model" } })
    bind(live)
    const log: any = { info() {}, debug() {}, warn() {}, error(message: string, detail: any) {
        throw new Error(`${message}: ${JSON.stringify(detail)}`)
    } }
    const history = (count: number) => [{ info: { id: "msg_clamp_usage", sessionID: sid, role: "assistant",
        providerID: "test", modelID: "model", time: { created: 100, completed: 101 },
        tokens: { input: count - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
        parts: [{ id: "prt_clamp_usage", type: "text", text: "counted reading" }] }]
    const raw = history(input.count)
    await oracle.prepared(live, "msg_clamp_usage")
    await oracle.prepareHistory(live, config, log, raw, "msg_clamp_save", "refuse", async () => "stored")
    assert.equal(live.contextAwareness.lastTokenCount, input.count)
    assert.ok(live.acceptedReadingBinding, "actual v1 forward preparation earned its binding")
    live.accumulationCounter = input.counter
    const anchor = oracle.persistence.effectiveAccumulationAnchor(live, log)
    const envelope = oracle.persistence.snapshotPersistedSessionState(live, undefined, log)
    assert.equal(envelope.session.accumulationAnchor, anchor)
    assert.ok(process.env.ICM_TEST_TMP_ORIGINAL && process.env.XDG_DATA_HOME, "isolating preload is mandatory before sidecar I/O")
    const child = relative(process.env.XDG_DATA_HOME, oracle.persistence.getSessionFilePath(sid))
    assert.ok(!isAbsolute(child) && !child.startsWith(".."), "external v1 sidecar stays under this test process's isolated XDG home")
    assert.equal(await oracle.persistence.saveCandidateSessionState(sid, envelope, log, raw), true)
    const cold = oracle.factory.createSessionState()
    bind(cold)
    assert.ok(await oracle.factory.restoreFromPersistence(cold, sid, log, history(input.resumedCount)))
    assert.equal(cold.accumulationAnchor, anchor)
    assert.equal(cold.accumulationNeedsDerive, true)
    await oracle.prepareHistory(cold, config, log, history(input.resumedCount), "msg_clamp_restore", "refuse", async () => "stored")
    assert.equal(cold.accumulationNeedsDerive, false)
    return { ...input, anchor, restoredCount: cold.contextAwareness.lastTokenCount,
        restoredCounter: cold.accumulationCounter, comparisons: oracle.comparisons(), pin: oracle.evidence.pin }
}

async function command(h: A3Fixture, name: "init-management" | "reset") {
    const id = `msg_command_${name}_${h.core.drive.snapshot().clock}`
    const created = (h.core.drive.snapshot().clock + 1) * 100
    h.append({ id, type: "shell", command: `icm-cmd ${name}`, shellID: "sh_123456789abc", status: "running",
        time: { created } })
    const services = createIcmV2CommandServices({ context: h.context, config: h.config, logger: h.toolContext.logger,
        getSlot: (sid) => h.runtime.owner.sessions.get(sid), activation: h.activation })
    const authority = await services.authorize({ command: name, args: [], sessionId: h.sid,
        shellSource: "session", messageID: id } as any)
    const messages = await services.readMessages(h.sid, authority.check)
    const ctx = { client: h.toolContext.client, state: h.state(), config: h.config, logger: h.toolContext.logger,
        sessionId: h.sid, messages, invoker: authority.invoker, check: authority.beforeInstall,
        persistCandidate: (candidate: any) => authority.persistCandidate(name, candidate) }
    const result = await (name === "reset" ? handleReset(ctx) : handleInitManagement(ctx))
    assert.equal(result.success, true, result.message)
    const native = h.core.drive.snapshot().rows.find((row) => row.message.id === id)!
    // fe23ae1491 packages/schema/src/{session-message,shell}.ts: row exit is
    // separate from Output; cursor/size are UTF-8 byte positions, not text chars.
    const size = Buffer.byteLength(result.message)
    Object.assign(native.message, decodeRow({ id, type: "shell", command: `icm-cmd ${name}`, shellID: "sh_123456789abc",
        status: "exited", exit: 0, output: { output: result.message, cursor: size, size, truncated: false },
        time: { created, completed: created + 1 } }))
    return result
}

test("C14 compact/refuse: twenty real new rows, reused-row retries, cold restart and actual fork preserve historical content bytes", async (t) => {
    let h = await createA3Fixture({ mode: "compact", carrier: "refuse" })
    const witnesses: any[] = []
    let prefix: Buffer | undefined, systemPrefix: Buffer | undefined, checked = 0
    try {
        await h.prepare("msg_byte_warm")
        await command(h, "init-management")
        await h.stage()
        const application = await h.execute()
        await h.complete("msg_execute", undefined, [tool("call_execute", String(application), "execute-management", {})])
        await h.prepare("msg_byte_settled")
        await h.complete("msg_byte_settled", 10000)
        assert.ok(h.core.drive.snapshot().entries.some((entry) => entry.record.kind === "carrier"),
            "the twenty-step window begins AFTER an actual retained-tool compression, not just on raw history")
        witnesses.push({ event: "real-application", records: h.core.drive.snapshot().entries.length })
        for (let index = 0; index < 20; index++) {
            const id = `msg_byte_${index}`
            const prepared = await h.prepare(id)
            assert.deepEqual(prepared.event.tail, [])
            assert.equal(h.state().resolvedMode, "compact")
            const body = bytes(prepared.request.messages)
            const system = Buffer.from(JSON.stringify(prepared.request.system), "utf8")
            if (prefix) assert.equal(body.subarray(0, prefix.length).equals(prefix), true, `historical prefix changed at ${index}`)
            if (systemPrefix) assert.equal(system.equals(systemPrefix), true, `system prefix changed at ${index}`)
            assert.ok(body.length > 1000, "a nonempty real source/tool/result prefix, not equal helper strings")
            const retry = await h.prepare(id, 1)
            assert.equal(bytes(retry.request.messages).equals(body), true, `reused row bytes changed at ${index}`)
            assert.equal(Buffer.from(JSON.stringify(retry.request.system), "utf8").equals(system), true)
            assert.equal(h.calls.afterFloor, 0)
            witnesses.push({ row: index, length: body.length, sha256: hash(body.toString("utf8")),
                system: hash(prepared.request.system), revision: prepared.prepared!.revision })
            prefix = body
            systemPrefix = system
            checked++
            await h.complete(id, 10000 + (index + 1) * 1000,
                [{ type: "text", text: `findings ${index} with literal <icm-id>msg9999</icm-id>` }])
            if (index === 7) {
                const snapshot = h.core.drive.snapshot()
                await h.close()
                h = await createA3Fixture({ mode: "compact", carrier: "refuse", snapshot })
                witnesses.push({ event: "cold-restart", storedRows: snapshot.rows.length, records: snapshot.entries.length })
            }
            if (index === 13) {
                const childID = "ses_c14_child" as typeof h.sid
                const fork = h.core.drive.fork({ sessionID: childID, eventID: "evt_c14_real_fork",
                    through: h.core.drive.snapshot().rows.at(-1)!.seq })
                assert.equal(fork.snapshot.fork!.parent, h.sid)
                assert.ok(fork.event.rows.length > 10)
                await h.close()
                h = await createA3Fixture({ mode: "compact", carrier: "refuse", sessionID: childID, snapshot: fork.snapshot })
                witnesses.push({ event: "Core-fork", remappedRows: fork.event.rows.length })
            }
        }
        assert.equal(checked, 20)
        t.diagnostic(JSON.stringify({ checkedNewRows: checked, comparedRetryRequests: checked, witnesses,
            qualification: "Core fake presentation plus source-executed native converter, no provider wire/reasoning-retention or native runner assertion" }))
    } finally { await h.close() }
})

test("C14 first compact mapping with explicit allow uses optimize, never assumes a refusing carrier", async () => {
    const h = await createA3Fixture({ mode: "compact", carrier: "allow" })
    try {
        const first = await h.prepare("msg_first_allow")
        assert.equal(h.state().resolvedMode, "optimize")
        assert.equal(h.state().requestContext.requestOnly, "allow")
        assert.equal(h.writes.length, 0)
        assert.ok(first.request.messages.length > 0)
    } finally { await h.close() }
})

test("C14 K8 real events and cold transient loss: command/activation writes, quiet steps do not write; phase/queue/grants do not restore", async (t) => {
    let h = await createA3Fixture({ mode: "compact", change: (config) => {
        config.tools.settings.protectedTools = ["read"]
    } })
    try {
        await h.prepare("msg_k8_base")
        const quiet = h.core.drive.snapshot().commits.length
        await h.prepare("msg_k8_quiet")
        await h.prepare("msg_k8_quiet", 1)
        assert.equal(h.core.drive.snapshot().commits.length, quiet, "ordinary quiet steps never write K8")
        const before = h.core.drive.snapshot().commits.length
        await command(h, "init-management")
        assert.ok(h.core.drive.snapshot().commits.length > before, "actual command candidate writes K8 before elevation")
        await h.prepare("msg_k8_management")
        const view = await h.services.toolBridge.readPolicyView(h.sid)
        const promotion = await handlePromote({ state: h.state(), config: h.config, logger: h.toolContext.logger,
            sessionId: h.sid, client: h.toolContext.client, messages: view.rawMessages, args: ["msg0001"] })
        assert.equal(promotion.success, true, promotion.message)
        assert.ok(h.state().promotedCallIds.size > 0, "a real protected-output promotion supplies a nonempty grant")
        await h.stage()
        assert.equal(h.state().stagedOps.length, 1)
        assert.equal(h.state().contextAwareness.managementPhaseActive, true)
        const durable = decodeIcmV2State(h.core.drive.snapshot().state!)
        assert.equal(durable.activated, true)
        assert.equal(durable.initManagementUsedThisEpoch, true)
        const snapshot = h.core.drive.snapshot()
        await h.close()
        h = await createA3Fixture({ mode: "compact", snapshot })
        await h.core.drive.preRender({ sessionID: h.sid, agent: "build" as any, model, apiModelID: model.id,
            revision: snapshot.revision, reading: await h.reading(), notices: { requestOnly: "refuse", source: "user" },
            capacity: { context: 1_000_000, input: 1_000_000, output: 0, ceiling: 1_000_000, auto: false } })
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(h.state().contextAwareness.activated, true)
        // A7-02 (v1 CP-ctx-068 R4, every mode): the restart cut the command's phase short, so the
        // opportunity it spent returns to the record's pre-command latch; the phase itself does not.
        assert.equal(durable.initControlRecord?.phaseOpen, true)
        assert.equal(h.state().initManagementUsedThisEpoch, durable.initControlRecord!.used)
        assert.equal(h.state().contextAwareness.managementPhaseActive, false)
        assert.equal(h.state().stagedOps.length, 0)
        assert.equal(h.state().promotedCallIds.size, 0)
        assert.equal(h.state().resetActive, false)
        assert.equal(h.state().allPromoted, false)
        t.diagnostic(JSON.stringify({ preserved: durable, transients: { phase: false, queue: 0, grants: 0 },
            foreignNativeTransfer: { status: "outside this C0 fixture; native assets own public export/import qualification",
                importFacts: typeof (h.core.drive as any).importFacts, available: Object.keys(h.core.drive),
                reason: "no private handler, snapshot surgery, or new Core API request" } }))
    } finally { await h.close() }
})

for (const route of ["unknown", "qualified-GPT"] as const)
test(`C14 real M2a application anchor ${route}: public-fact cold seed and v1 CP-068 clamp discrimination`, { skip: v1OracleSkip() }, async (t) => {
    const servingModel = route === "qualified-GPT" ? { providerID: "openai", id: "gpt-6.1-sol" } as typeof model : model
    let h = await createA3Fixture({ mode: "compact", model: servingModel, initialTotal: 1000, change: (config) => {
        config.contextAwareness.accumulationInterval.compact = 1_000_000
    } })
    const trace: any[] = []
    try {
        await h.prepare("msg_anchor_base")
        const unclampedInput = { count: h.state().contextAwareness.lastTokenCount!, counter: h.state().accumulationCounter,
            resumedCount: h.state().contextAwareness.lastTokenCount! }
        await h.complete("msg_anchor_base", 14000)
        await h.prepare("msg_anchor_growth")
        assert.equal(h.state().accumulationCounter, 13000)
        await command(h, "init-management")
        await h.stage()
        const execution = await h.execute()
        assert.equal(h.state().stagedOps.length, 0, String(execution))
        assert.ok(h.core.drive.snapshot().entries.length > 0)
        const effective = () => accumulationAnchorFor(h.state(), h.state().contextAwareness.lastTokenCount)
        trace.push({ event: "application", effective: effective(), D: h.state().contextAwareness.lastTokenCount,
            counter: h.state().accumulationCounter, stored: decodeIcmV2State(h.core.drive.snapshot().state!).accumulationAnchor })
        assert.equal(effective(), 0, "the actual guarded application, not an injected counter, yields a floored effective anchor")
        assert.equal(decodeIcmV2State(h.core.drive.snapshot().state!).accumulationAnchor, 0)
        await h.complete("msg_execute", undefined, [tool("call_execute", String(execution), "execute-management", {})])
        h.append({ id: "msg_anchor_post_work", type: "synthetic", text: "genuine post-application growth ".repeat(200) })
        await h.prepare("msg_anchor_after")
        trace.push({ event: "grow", effective: effective(), D: h.state().contextAwareness.lastTokenCount, counter: h.state().accumulationCounter })
        await command(h, "init-management")
        await h.stage("The secondary evidence is retained in this synthesis.", "msg0002", "_second")
        const second = await h.execute("_second")
        trace.push({ event: "remove-again", effective: effective(), D: h.state().contextAwareness.lastTokenCount,
            counter: h.state().accumulationCounter, stored: decodeIcmV2State(h.core.drive.snapshot().state!).accumulationAnchor })
        assert.equal(effective(), 0)
        await h.complete("msg_execute_second", undefined, [tool("call_execute_second", String(second), "execute-management", {})])
        h.append({ id: "msg_anchor_later_work", type: "synthetic", text: "further post-removal growth ".repeat(200) })
        await h.prepare("msg_anchor_later")
        trace.push({ event: "grow-again", effective: effective(), D: h.state().contextAwareness.lastTokenCount, counter: h.state().accumulationCounter })
        const before = await h.accountingWitness()
        const beforeFrame = h.services.accounting.getFrame(h.sid)!
        const beforeBytes = { messages: hash(bytes(beforeFrame.request.messages)), system: hash(beforeFrame.request.system) }
        const snapshot = h.core.drive.snapshot()
        const oldRuntime = h.runtime
        await h.close()
        h = await createA3Fixture({ mode: "compact", model: servingModel, snapshot, change: (config) => {
            config.contextAwareness.accumulationInterval.compact = 1_000_000
        } })
        const seeded = await h.accountingWitness()
        assert.notEqual(h.runtime, oldRuntime)
        assert.equal(seeded.policy, null, "the new plugin has no warm policy/held baseline")
        assert.equal(seeded.accounting, null, "the new accounting kernel has no warm fact cache")
        assert.deepEqual(seeded.public, before.public, "PUBLIC snapshot/reading revision+attempt/commits/normalization all survive the documented constructor seed")
        const coldRequest = await h.prepare("msg_anchor_cold")
        const after = await h.accountingWitness()
        const afterBytes = { messages: hash(bytes(coldRequest.request.messages)), system: hash(coldRequest.request.system) }
        assert.deepEqual(afterBytes, beforeBytes, "same actual historical content and system bytes, not a different model request")
        // This case gates the public-fact seed and CP-068 counter reconstruction,
        // not equality of warm HOLD D/P and cold measured D/P. Their provenance,
        // baseline, currencies and projection components remain explicit evidence.
        assert.deepEqual(after.public.readings, before.public.readings, "preparation has not erased or rebound the actual historical usage")
        for (const commit of before.public.view.commits)
            assert.deepEqual(after.public.view.commits.find((item) => item.revision === commit.revision), commit,
                "cold accounting does not erase/change a public commit or its normalization")
        const deltas = (w: typeof before) => w.accounting!.commits.filter((commit) => commit.delta !== undefined)
            .map(({ revision, authorSeq, delta, deltaStale }) => ({ revision, authorSeq, delta, deltaStale }))
        assert.deepEqual(deltas(after), deltas(before), "all delta-bearing accounting facts survive; pruned state-only facts are not debit loss")
        for (const credit of before.accounting!.credits)
            assert.deepEqual(after.accounting!.credits.find((item) => item.counter === credit.counter)?.value, credit.value,
                "common-currency reading-relative credit is not lost at cold load")
        trace.push({ event: "restart", effective: effective(), D: h.state().contextAwareness.lastTokenCount, counter: h.state().accumulationCounter })
        assert.equal(decodeIcmV2State(h.core.drive.snapshot().state!).accumulationAnchor, 0)
        assert.ok(h.state().accumulationCounter > 0)
        const sameD = await v1Clamp({ count: before.policy!.D!, counter: before.policy!.counter,
            resumedCount: before.policy!.D! }, `same_D_${route}`)
        const changedD = await v1Clamp({ count: before.policy!.D!, counter: before.policy!.counter,
            resumedCount: after.policy!.D! }, `changed_D_${route}`)
        const unclamped = await v1Clamp(unclampedInput, `unclamped_${route}`)
        assert.ok(unclamped.anchor! > 0, "confusable control: not every accepted save is a zero-anchor clamp")
        assert.equal(unclamped.restoredCounter, unclampedInput.counter)
        assert.equal(sameD.anchor, 0)
        assert.equal(changedD.anchor, 0)
        assert.equal(sameD.restoredCounter, before.policy!.D,
            "v1 CP-068 naturally cannot restore live counter excess above D when the saved effective anchor clamps at zero")
        assert.equal(after.policy!.counter, changedD.restoredCounter,
            "given the independently observed post-restart D, counter rebuild matches the actual pinned v1 restore path")
        const compact = (w: typeof before) => ({ policy: w.policy, accounting: { ...w.accounting,
            commits: w.accounting!.commits.map(({ revision, authorSeq, deltaStale, delta, valuations }) => {
                const amount = (value: any) => value && ({ counter: value.counter, total: value.total, pre: value.pre, post: value.post,
                    raw: value.raw, currencies: value.currencies?.map(amount),
                    scopes: value.scopes?.map(({ assistantMessageID, revision, pre, post }: any) => ({ assistantMessageID, revision, pre, post })) })
                return { revision, authorSeq, deltaStale, delta: amount(delta), valuations: valuations?.map(amount) }
            }) }, frame: w.frame,
            readings: w.public.readings, bindings: w.public.snapshot.bindings,
            normalization: w.public.view.commits.map(({ revision, authorSeq, deltaStale, normalized }) =>
                ({ revision, authorSeq, deltaStale, normalized })) })
        t.diagnostic(JSON.stringify({ route, trace, sameD, changedD, unclamped, beforeBytes, afterBytes,
            publicSeedExact: true, historicalReadingsExact: true, historicalCommitsExact: true,
            before: compact(before), seeded: { readings: seeded.public.readings, cache: seeded.accounting, policy: seeded.policy }, after: compact(after),
            actual: "M2a/recordsToolBridge/retained compress+execute", nativeTransfer: "not simulated" }))
    } finally { await h.close() }
})

test("A3 actual applications/reset/cycle traces in all modes and both carriers; USER !shell reset has no method carrier", async (t) => {
    for (const mode of ["optimize", "cyclic", "compact"] as const)
        for (const carrier of ["allow", "refuse"] as const)
            await t.test(`${mode}/${carrier}`, async () => {
                const h = await createA3Fixture({ mode, carrier })
                const trace: any[] = []
                try {
                    // This is the explicit-application/reset story, not an undriven
                    // overflowing request. Keep management's denominator while declaring
                    // a larger transport boundary; R91 must not be bypassed with D.
                    h.window(12000, 1_000_000)
                    await h.prepare("msg_capacity")
                    assert.equal(h.state().contextAwareness.managementPhaseActive, true)
                    trace.push({ event: "capacity", ...phaseTrace(h.state()) })
                    const before = h.core.drive.snapshot().entries.length
                    await h.stage()
                    assert.equal(h.core.drive.snapshot().entries.length, before, "stage is not apply")
                    const applied = await h.execute()
                    assert.equal(h.state().capacityManagementOccurred, true, String(applied))
                    await h.complete("msg_execute", undefined, [tool("call_execute", String(applied), "execute-management", {})])
                    await h.prepare("msg_applied_close")
                    assert.equal(h.state().contextAwareness.managementPhaseActive, false)
                    assert.equal(h.state().contextAwareness.managementCycleCount, 1)
                    trace.push({ event: "explicit-apply-close", ...phaseTrace(h.state()) })
                    await command(h, "reset")
                    assert.equal(h.state().resetActive, true)
                    assert.equal(h.state().allPromoted, true)
                    assert.equal(h.state().resetCarrier, null, "accepted CP2.12 USER !shell exception, no fabricated stored method")
                    trace.push({ event: "reset", ...phaseTrace(h.state()) })
                    await h.stage("Secondary evidence retained through reset.", "msg0002", "_reset")
                    const resetApply = await h.execute("_reset")
                    assert.equal(h.state().stagedOps.length, 0, String(resetApply))
                    await h.complete("msg_execute_reset", undefined, [tool("call_execute_reset", String(resetApply), "execute-management", {})])
                    await h.prepare("msg_reset_closed")
                    assert.equal(h.state().resetActive, false)
                    assert.equal(h.state().allPromoted, false)
                    assert.equal(h.state().resetCount, 1)
                    trace.push({ event: "reset-complete", ...phaseTrace(h.state()) })
                    const k8 = decodeIcmV2State(h.core.drive.snapshot().state!)
                    assert.equal(k8.resetCount, 1)
                    assert.ok(k8.stats.totalManageTokens > 0)
                    t.diagnostic(JSON.stringify({ mode, carrier, trace, stored: k8,
                        notices: h.writes.map(({ key, text }) => ({ key, sha256: hash(text) })) }))
                } finally { await h.close() }
            })
})

test("A3 phase close discards an actually staged queue, never auto-applies it", async (t) => {
    for (const mode of ["optimize", "cyclic", "compact"] as const)
        for (const carrier of ["allow", "refuse"] as const)
            await t.test(`${mode}/${carrier}`, async () => {
                const h = await createA3Fixture({ mode, carrier })
                try {
                    h.window(12000)
                    await h.prepare("msg_discard_capacity")
                    await h.stage()
                    h.window(1_000_000)
                    await h.prepare("msg_terminal")
                    await h.complete("msg_terminal", undefined, [{ type: "text", text: "done with this turn" }], { finish: "stop" })
                    await h.prepare("msg_after_terminal")
                    assert.equal(h.state().contextAwareness.managementPhaseActive, false)
                    assert.equal(h.state().stagedOps.length, 0)
                    assert.equal(h.core.drive.snapshot().entries.length, 0, "phase-close does not commit records")
                    assert.equal(h.state().stats.totalManageTokens, 0)
                    assert.equal(h.state().contextAwareness.managementCycleCount, 0)
                    assert.ok(h.logs.some((line) => /Queue discarded at phase close/.test(line.message)))
                } finally { await h.close() }
            })
})
