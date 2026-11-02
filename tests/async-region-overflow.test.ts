/** CP-040/R47: retained callback selection/codec kernels plus actual C0 floor joins.
 * RETIRE_H: v1 notice reapply/sweep, mutable-locator fallback-to-raw and fork ID remapper.
 * Core owns presentation/target lifetime; host-v2-records owns cold reconstruction.
 * R83's all-sibling orphan retirement/refusal/restoration cases are already in
 * region-persistence-v6 and are not duplicated here. Hidden PRESENTATION below
 * leaves raw correlation evidence intact, unlike an actually absent raw launch.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { createSessionState } from "../lib/state/state.js"
import { snapshotPersistedSessionState, PERSISTED_VERSION } from "../lib/state/persistence.js"
import { validatePersistedV4 } from "../lib/state/migration.js"
import { asyncRegionKey, asyncRegionTargetFor, callbackEnvelopePrefix, callbackEnvelopeSuffix,
    classifyAsyncRegionOperation } from "../lib/messages/async-task-return.js"
import { buildOverflowDirectiveText, buildOverflowRegionReplacementNotice, enterOverflowPhase,
    collectCandidates, resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { buildAsyncRegionContext, buildManagementActiveView, materializeRegionAt } from "../lib/messages/target-classification.js"
import { deriveCurrentCompressionSnapshot, REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/apply-management.js"
import { readPolicyView } from "../lib/host/v2/policy-view.js"
import { mapRows } from "../lib/host/v2/evidence.js"
import { classifyV2Callbacks } from "../lib/host/v2/async.js"
import { overflowSelectionFixture } from "./overflow-selection-fixture.js"
import { nativeRegionFloor } from "./native-region-floor-fixture.js"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture.js"
import type { WithParts } from "../lib/state/types.js"

const capture = JSON.parse(readFileSync(new URL("./fixtures/opencode-task-return-envelopes.json", import.meta.url), "utf8"))
const CHILD: string = capture.childSessionId, SESSION = "ses_overflow_region"
const started = capture.cases.find((item: any) => item.name === "running.started")
assert.ok(started, "captured notification-owning start is present")
const logger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return this } }
const bigBody = (words: number) => "async return body ".repeat(words)

function config(excludedTools: string[] = []) {
    const value = deepCloneConfig(defaultConfig)
    value.compactionAuto = false
    Object.assign(value.contextAwareness.overflowProtection, { safetyMargin: 2000, operationalRoom: 4000,
        deprioritizeBelowTokens: 100, maxWithheldOutputs: 16, anthropicTokenFactor: 1, excludedTools })
    return value
}
function state(count = 46000) {
    const value = createSessionState()
    value.sessionId = SESSION
    value.agentName = "build"
    value.modelContextLimit = value.modelInputLimit = 50000
    value.contextAwareness.usableCapacity = 50000
    value.contextAwareness.lastTokenCount = count
    return value
}
const tool = (callID: string, output: string): any => ({ id: `prt_${callID}`, type: "tool", tool: "read", callID,
    state: { status: "completed", input: { path: "/tmp/file" }, output } })
function scene(body: string, extra: any[] = []) {
    const rawText = callbackEnvelopePrefix(CHILD, "completed") + body + callbackEnvelopeSuffix("completed")
    const messages = [
        { info: { id: "u1", sessionID: SESSION, role: "user", time: { created: 1 }, agent: "build",
            model: { providerID: "anthropic", modelID: "claude-opus-5" } }, parts: [{ id: "u1-p", type: "text", text: "go" }] },
        { info: { id: "a-start", sessionID: SESSION, role: "assistant", time: { created: 2 } }, parts: [{
            id: "prt_start", type: "tool", tool: "task", callID: "toolu_start", state: { status: "completed",
                input: { description: "run the analysis" }, output: started.text,
                metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: SESSION } },
        }] },
        { info: { id: "cb1", sessionID: SESSION, role: "user", time: { created: 3 }, agent: "build",
            model: { providerID: "anthropic", modelID: "claude-opus-5" } },
            parts: [{ id: "prt_callback", type: "text", synthetic: true, text: rawText }] },
        { info: { id: "a1", sessionID: SESSION, role: "assistant", time: { created: 4 },
            tokens: { input: 39000, output: 1000, cache: { read: 0, write: 0 } } }, parts: extra },
    ] as unknown as WithParts[]
    const target = asyncRegionTargetFor({ parentMessageId: "cb1", partId: "prt_callback", region: "task_result" })!
    assert.ok(target)
    return { messages, key: asyncRegionKey(target), rawText }
}

describe("callback overflow selection — retained kernels, not application", () => {
    it("prices the exact complete envelope/recovery notice and selects the large region", () => {
        const live = state(), s = scene(bigBody(2000)), before = structuredClone(s.messages)
        const selected = overflowSelectionFixture(live, config(), s.messages)
        assert.ok(selected.projection.projected > selected.projection.triggerThreshold)
        assert.equal(selected.selected.length, 1)
        const candidate = selected.selected[0]
        assert.equal(candidate.kind, "async-region")
        if (candidate.kind !== "async-region") assert.fail("expected the callback")
        assert.equal(candidate.regionKey, s.key)
        assert.equal(candidate.entry.parentSessionId, SESSION)
        assert.equal(candidate.entry.parentMessageId, "cb1")
        assert.equal(candidate.entry.partId, "prt_callback")
        assert.equal(candidate.entry.childSessionId, CHILD)
        const notice = buildOverflowRegionReplacementNotice(candidate.entry)
        assert.equal(candidate.replacementText,
            callbackEnvelopePrefix(CHILD, "completed") + notice + callbackEnvelopeSuffix("completed"))
        assert.match(notice, /^\[ICM withheld this task return —/)
        assert.ok(notice.includes(`saved in parent session ${SESSION}`))
        assert.ok(notice.includes("Callback: message cb1 · part prt_callback"))
        assert.ok(notice.includes(`Task transcript: ${CHILD}`))
        assert.equal(candidate.replacementText.includes("async return body"), false)
        assert.deepEqual(s.messages, before, "selection cannot write the priced replacement")
        assert.equal(live.overflowWithheldRegionKeys.size, 0, "selection cannot invent Core acceptance")
        enterOverflowPhase(live, selected.projection.projected, logger)
        assert.equal(live.contextAwareness.managementPhaseActive, true)
        assert.equal(live.phaseReason, "overflow")
    })

    it("excluded task rejects the identical candidate that the permitted arm selects", () => {
        const s = scene(bigBody(2000)), before = structuredClone(s.messages)
        assert.equal(overflowSelectionFixture(state(), config(["task"]), s.messages).selected.length, 0)
        assert.ok(overflowSelectionFixture(state(), config(), s.messages).selected.some((item) => item.kind === "async-region"))
        assert.deepEqual(s.messages, before)
    })

    it("an existing ordinary revision prevents withholding; the identical unrefined region is selectable", () => {
        const s = scene(bigBody(2000)), managed = state()
        managed.manage.regionRevisions[s.key] = [{ representation: { kind: "prune" } } as any]
        assert.equal(overflowSelectionFixture(managed, config(), s.messages).selected.length, 0)
        assert.ok(overflowSelectionFixture(state(), config(), s.messages).selected.some((item) => item.kind === "async-region"))
    })

    it("R1 precedes R3, and R3 is reached only when R1 cannot cover the actual need", () => {
        for (const [base, words, readWords, regionSelected] of [[38000, 600, 4000, false], [46000, 1200, 3000, true]] as const) {
            const s = scene(bigBody(words), [tool("call-read", "read output ".repeat(readWords))])
            const result = overflowSelectionFixture(state(base), config(), s.messages)
            assert.equal(result.selected[0].kind, "tool-output")
            assert.equal(result.selected.some((item) => item.kind === "async-region"), regionSelected)
        }
    })
})

describe("callback withholding — actual C0 floor/reader", () => {
    it("replays the accepted notice byte-identically, preserves raw, and cannot credit it twice", async () => {
        const actual = await nativeRegionFloor()
        try {
            assert.equal(actual.outcome.floor.accepted, "commit")
            assert.ok(actual.entry)
            assert.ok(actual.shown.startsWith(actual.prefix) && actual.shown.endsWith(actual.suffix))
            assert.equal(actual.shown.includes("async return body"), false)
            await actual.h.prepare("msg_region_next")
            const next = await readPolicyView(actual.h.context, actual.h.sid, actual.h.entry(), actual.h.config, logger)
            const part = next.messages.find((message) => message.info.id === actual.callback)!.parts[0]
            assert.ok(part.type === "text")
            assert.equal(part.text, actual.shown)
            const raw = await actual.h.core.domain.bodies(actual.h.sid, [actual.callback as any], { presented: false })
            assert.equal((raw[0] as any).text, actual.rawText)
            const snapshot = deriveCurrentCompressionSnapshot(actual.h.state(), next.rawMessages)
            const candidates = collectCandidates(actual.h.state(), actual.h.config, next.rawMessages, new Set(),
                () => buildManagementActiveView(actual.h.state(), next.rawMessages, snapshot.raw.orderedToolCallIds, undefined, snapshot),
                () => next.classifications, resolveStepOverflowCounter(actual.h.state(), actual.h.config, next.rawMessages))
            assert.equal(candidates.some((candidate) => candidate.kind === "async-region"), false)
        } finally { await actual.h.close() }
    })

    it("records locator/estimate metadata only and itemises actual region withholding", async () => {
        const actual = await nativeRegionFloor()
        try {
            const live = actual.h.state(), saved: any = snapshotPersistedSessionState(live, actual.h.sid).session
            assert.equal(saved.overflowWithheldRegionKeys.length, 1)
            const entry = Object.values(saved.overflowWithheldRegions)[0] as any
            assert.equal(entry.parentMessageId, actual.callback)
            assert.equal(entry.childSessionId, actual.child)
            assert.ok(entry.estimatedTokens > 0)
            assert.equal(JSON.stringify(saved.overflowWithheldRegions).includes("async return body"), false)
            const text = buildOverflowDirectiveText(live, actual.h.config)
            assert.ok(text.includes(`· task return (message ${actual.callback}) ~`))
            assert.ok(text.includes("ICM withheld the output(s) below"))
            assert.equal(text.includes("No text tool output was withheld"), false)
        } finally { await actual.h.close() }
    })

    it("a withheld callback is bodyless, while the excluded otherwise-identical callback remains refinable", async () => {
        for (const excluded of [false, true]) {
            const actual = await nativeRegionFloor(excluded)
            try {
                const context = buildAsyncRegionContext(actual.h.state(), actual.view.rawMessages, actual.view.classifications)
                const target = materializeRegionAt(context, actual.callback, "task_result", "fixture-ref")
                assert.notEqual(target.resolution.kind, "absent")
                assert.equal(target.active.kind, excluded ? "raw" : "bodyless")
                assert.equal(classifyAsyncRegionOperation(target.active, "extract-distill").kind, excluded ? "supported" : "reject")
            } finally { await actual.h.close() }
        }
    })

    for (const presentation of ["hidden", "pruned"] as const) {
        it(`${presentation} launch PRESENTATION retains raw correlation for actual callback floor selection`, async () => {
            const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
                change(c) { c.contextAwareness.thresholds.managementPhase = 0
                    c.contextAwareness.accumulationInterval.optimize = 10000000
                    c.contextAwareness.overflowProtection.excludedTools = ["read"] } })
            try {
                h.window(50000)
                await h.prepare("msg_hidden_start_warm")
                const callback = "msg_hidden_start_callback", child = "ses_hidden_start_child"
                const prefix = `<subagent sessionID="${child}" state="completed" description="research">\n`
                const suffix = "\n</subagent>", rawText = prefix + bigBody(20000) + suffix
                const launch = h.append({ id: "msg_hidden_start_launch", type: "assistant", agent: "build",
                    model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
                    time: { created: 1000, completed: 1001 }, content: [{
                        type: "tool", id: "call_hidden_start", name: "subagent", state: { status: "completed",
                            input: { description: "research" }, content: [{ type: "text", text: "Async task started" }],
                            metadata: { status: "running", sessionID: child, notificationID: callback } },
                        time: { created: 1000, completed: 1001 },
                    }] })
                h.append({ id: callback, type: "synthetic", text: rawText, description: "research",
                    metadata: { source: "subagent", childID: child, state: "completed" } })
                const view = await h.core.domain.view(h.sid, { presented: false })
                const changed = await h.core.domain.commit(h.sid, { base: view.revision, author: { kind: "operator" }, records: presentation === "hidden" ? [{
                    id: "hidden_launch", kind: "omit", intervals: [{ lo: launch.seq, hi: launch.seq }], meta: { v: 2, kind: "floor" },
                }] : [{ id: "pruned_launch", kind: "replace", field: "tool.output",
                    target: { messageID: launch.message.id, callID: "call_hidden_start" }, value: REMOVED_TOOL_OUTPUT_REPLACEMENT,
                    meta: { v: 2, kind: "tool", source: "prune", form: "prune" } }] })
                assert.equal(changed.ok, true, JSON.stringify(changed))
                const before = await h.prepare("msg_hidden_start_floor", 0, { finish: false })
                assert.equal(before.projection.overTrigger, true)
                const visible = await h.core.domain.bodies(h.sid, undefined, { presented: true, boundary: "latest" })
                if (presentation === "hidden") assert.equal(visible.some((row) => row.id === launch.message.id), false)
                else {
                    const row = visible.find((row) => row.id === launch.message.id) as any
                    assert.equal(row.content[0].state.content[0].text, REMOVED_TOOL_OUTPUT_REPLACEMENT)
                }
                const original = await readPolicyView(h.context, h.sid, h.entry(), h.config, logger)
                assert.equal(original.classifications.get(callback)?.kind, "classified", JSON.stringify(original.classifications.get(callback)))
                const outcome = await h.floor(before)
                const frame = h.services.accounting.getFrame(h.sid)!
                const diagnostic = { outcome, classification: (await frame.classify()).get(callback),
                    editable: frame.canWithhold(`${callback}#0`), addresses: [...frame.view.addresses].map(([id, address]) => ({ id, row: address.row,
                        callID: address.callID, item: address.item, addressable: address.addressable })),
                    logs: h.logs.slice(-8), records: h.core.drive.snapshot().entries.map((entry) => ({ id: entry.record.id, kind: entry.record.kind, meta: entry.record.meta })) }
                assert.equal(outcome.floor.accepted, "commit", JSON.stringify(diagnostic))
                const accepted = await h.core.domain.view(h.sid, { presented: false, bodies: true })
                const record = accepted.records.find((entry) => (entry.meta as any)?.kind === "withholding" && entry.targets.includes(callback as any))
                assert.ok(record?.record?.kind === "replace" && record.record.field === "text", JSON.stringify(diagnostic))
                assert.ok(record.record.value.startsWith(prefix) && record.record.value.endsWith(suffix))
                assert.equal(record.record.value.includes("async return body"), false)
                const raw = await h.core.domain.bodies(h.sid, [callback as any], { presented: false })
                assert.equal((raw[0] as any).text, rawText)
            } finally { await h.close() }
        })
    }

    it("R83 withholding-only compatibility does not borrow a previously consumed same-child launch", async () => {
        const change = (c: ReturnType<typeof config>) => {
            c.contextAwareness.thresholds.managementPhase = 0
            c.contextAwareness.accumulationInterval.optimize = 10000000
            c.contextAwareness.overflowProtection.excludedTools = ["read"]
        }
        const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any, change })
        let childFixture: Awaited<ReturnType<typeof createA3Fixture>> | undefined
        try {
            h.window(50000)
            await h.prepare("msg_repeated_child_warm")
            const childID = "ses_repeated_native_child"
            const envelope = (body: string) => `<subagent sessionID="${childID}" state="completed" description="research">\n${body}\n</subagent>`
            const launch = (id: string, callback: string) => h.append({ id, type: "assistant", agent: "build",
                model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
                time: { created: 1000, completed: 1001 }, content: [{ type: "tool", id: `call_${id}`, name: "subagent",
                    time: { created: 1000, completed: 1001 }, state: { status: "completed", input: { description: "research" },
                        content: [{ type: "text", text: "Async task started" }],
                        metadata: { status: "running", sessionID: childID, notificationID: callback } } }] })
            const callback = (id: string, text: string) => h.append({ id, type: "synthetic", text, description: "research",
                metadata: { source: "subagent", childID, state: "completed" } })
            const first = "msg_repeated_callback_one", second = "msg_repeated_callback_two"
            launch("msg_repeated_launch_one", first)
            callback(first, envelope("earlier completed episode"))
            launch("msg_repeated_launch_two", second)
            const rawText = envelope(bigBody(20000))
            callback(second, rawText)
            const step = await h.prepare("msg_repeated_child_floor", 0, { finish: false })
            const outcome = await h.floor(step)
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
            const beforeFork = await h.core.domain.view(h.sid, { presented: false, bodies: true })
            const withholding = beforeFork.records.find((entry) => entry.targets.includes(second as any) &&
                (entry.meta as any)?.kind === "withholding")
            assert.ok(withholding, "the real floor authored the old-shape withholding; no region metadata is seeded")
            assert.equal((withholding.meta as any).region, undefined)
            h.core.drive.reopen("msg_repeated_launch_two" as any)
            const sessionID = "ses_repeated_native_fork" as typeof h.sid
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_repeated_native_fork", through: h.core.drive.snapshot().clock })
            assert.equal(fork.event.rows.some(([id]) => id === "msg_repeated_launch_two"), false)
            const copiedFirst = fork.event.rows.find(([id]) => id === first)![1]
            const copiedSecond = fork.event.rows.find(([id]) => id === second)![1]
            childFixture = await createA3Fixture({ sessionID, snapshot: structuredClone(fork.snapshot), carrier: "allow",
                model: { providerID: "openai", id: "gpt-6.1-sol" } as any, change })
            const view = await childFixture.core.domain.view(sessionID, { presented: false })
            const raw = await childFixture.core.domain.bodies(sessionID, undefined, { presented: false })
            const classified = classifyV2Callbacks(mapRows(sessionID, raw as any, view.rows).messages)
            assert.equal(classified.get(copiedFirst)?.kind, "classified", "the surviving earlier episode consumes its own launch")
            assert.equal(classified.get(copiedSecond)?.kind, "not-classified", "the later orphan cannot reuse that launch")
            await assert.doesNotReject(() => childFixture!.prepare("msg_repeated_fork_first"),
                "the child must enroll while recovering a withholding-only orphan")
            const shown = await childFixture.core.domain.bodies(sessionID, [copiedSecond], { presented: true, boundary: "latest" })
            assert.equal(shown[0].type === "synthetic" && shown[0].text, rawText,
                "R83 must retire the copied withholding even when another same-child launch is physically present")
            assert.ok(childFixture.entry().policy, "orphan recovery must not refuse enrollment")
            const repaired = await childFixture.core.domain.view(sessionID, { presented: false })
            assert.ok(repaired.records.find((entry) => entry.id === withholding.id)?.retired)
            assert.equal((await h.core.domain.bodies(h.sid, [second as any], { presented: false }))[0].type, "synthetic")
        } finally { await childFixture?.close(); await h.close() }
    })
})

describe("historical withholding codec — validated pairs, not current Core persistence", () => {
    const v6 = (over: object = {}) => ({ persistedVersion: 6, manage: { regionEvidence: {}, regionRevisions: {} }, ...over })
    const validate = (value: unknown) => validatePersistedV4(value, PERSISTED_VERSION, SESSION, "/tmp/sidecar.json")
    const pair = () => ({ key: scene("body").key, entry: { parentSessionId: SESSION, parentMessageId: "cb1",
        partId: "prt_callback", region: "task_result", childSessionId: CHILD, estimatedTokens: 1234 } })
    it("accepts a real canonical pair and the older absent pair", () => {
        const { key, entry } = pair()
        assert.doesNotThrow(() => validate(v6({ overflowWithheldRegionKeys: [key], overflowWithheldRegions: { [key]: entry } })))
        assert.doesNotThrow(() => validate(v6()))
    })
    it("rejects a malformed keys container", () => {
        assert.throws(() => validate(v6({ overflowWithheldRegionKeys: "not-an-array", overflowWithheldRegions: {} })), /overflowWithheldRegionKeys is not an array/)
    })
    it("recomputes the canonical locator key rather than trusting its presence", () => {
        const { key, entry } = pair()
        assert.throws(() => validate(v6({ overflowWithheldRegionKeys: [key], overflowWithheldRegions: {
            [key]: { ...entry, partId: "a-different-part" },
        } })), /is not its own locator's canonical key/)
    })
    it("rejects broken pairing in both directions and extra keys", () => {
        const { key, entry } = pair()
        assert.throws(() => validate(v6({ overflowWithheldRegionKeys: [key] })), /must be present together/)
        assert.throws(() => validate(v6({ overflowWithheldRegions: { [key]: entry } })), /must be present together/)
        assert.throws(() => validate(v6({ overflowWithheldRegionKeys: [key, "region:orphan"], overflowWithheldRegions: { [key]: entry } })), /entries for 2 withheld keys/)
    })
})
