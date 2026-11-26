/** BOUNDED A3 ASSEMBLED SLICE -- NOT full A3 acceptance.
 * Real assembly + exported C0 fake + actual throwing snapshot/provider functions, driven by
 * a contract-simulated outcome loop. Governing figure/accumulation inputs are deliberate
 * fixtures until M2a. No real accounting, overflow/floor, native converter/runner, restart,
 * fork, twenty-step compact bytes, provider reasoning or A4 timing claim follows.
 * Expected policy/producers execute externally pinned v1; v1 retries keep immutable input.
 * Inbox promotion below is explicit test machinery, NOT a raw-absence/liveness inference.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@opencode/ai/effect"
import type { Logger } from "../lib/logger"
import type { SessionState } from "../lib/state/types"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { assembleIcmV2Driver } from "../lib/host/v2/assembly"
import { Activation } from "../lib/host/v2/activation"
import type { IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import { reconcileIcmV2Phases } from "../lib/host/v2/phases"
import { accumulationAnchorFor } from "../lib/host/v2/state"
import { setContextCount } from "../lib/state/context-count"
import { mapSourceRow } from "../lib/host/v2/evidence"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { loadA3V1, hostSource } from "./host-v2-a3-v1"
import { v1PhaseOracle, v1OracleSkip } from "./v1-phase-oracle"
import { afterCp091Notice } from "./cp091-prompt-fences"

// CP-ctx-091 C7 changed the checkpoint and management-entry directives after pinned v1, which never carries it: the
// v1 side of every notice comparison goes through C7's exact forward map (tests/cp091-prompt-fences.ts), and the
// test proves both directives were mapped, so the comparison still pins every other byte to v1.
const cp091 = { checkpoint: 0, entry: 0 }
const forward = (text: string) => { const r = afterCp091Notice(text); cp091.checkpoint += r.checkpoint; cp091.entry += r.entry; return r.text }

type Mode = "optimize" | "cyclic" | "compact"
type Carrier = "allow" | "refuse"
/** A route's limits as both sides bind them, and the boundary pinned v1 is expected to show and bound at. */
type Route = { label: string; context: number; input: number; v1Boundary: number }
/**
 * The routes compared. The model is C0's `test/model`, an unknown family to CP-ctx-074 R-118, with no catalog output
 * (output 0), so R-118's reference reply is 32,000. R-118 deliberately departs from v1 where it binds, and this slice
 * compares v1's notice payloads, so on the affected route the pinned-v1 side's expected boundary alone is adapted, to
 * the reviewed line (review C-2); nothing is read from the 3.x helper to make it.
 */
const ROUTES: readonly Route[] = [
    // Unaffected: floor(0.99 x 1,050,000) - 32,000 = 1,007,500 > 1,000,000, so both sides bound at the input limit.
    { label: "unaffected 1,050,000/1,000,000", context: 1_050_000, input: 1_000_000, v1Boundary: 1_000_000 },
    // Affected: floor(0.99 x 1,000,000) - 32,000 = 958,000, R-118's line for this route under its adopted 32,000
    // reference (builder report section 12.5; review section 4.4's arithmetic check). v1 bounds at 1,000,000.
    { label: "affected 1,000,000/1,000,000", context: 1_000_000, input: 1_000_000, v1Boundary: 958_000 },
]
type Case = {
    route: Route
    mode: Mode
    carrier: Carrier
    phase: "checkpoint" | "sunset"
    fault: "snapshot-reject" | "no-output"
    write?: "throw" | "refuse"
    terminalFirstSight?: boolean
    ghostAtFirstSight?: boolean
}
type Notice = {
    id: string
    key: string
    text: string
    row: string
    promoted: boolean
    seq?: number
    created?: number
}
type Decision = {
    checkpointFired: boolean
    assessmentClosed: string | null
    exited: boolean
    exitTier: number | null
}
type Oracle = Awaited<ReturnType<typeof loadA3V1>>
const textOf = (messages: readonly Message[]) => messages.map((message) =>
    typeof message.content === "string" ? message.content : message.content
        .filter((part) => part.type === "text").map((part) => part.text).join("\n"))
const logger = { forSession: () => logger, info() {}, debug() {}, warn() {}, error() {} } as unknown as Logger

function configure(config: typeof defaultConfig, c: Case) {
    config.snapshots = "off"
    config.tools.settings.appliedCallPlaceholders = false
    config.contextAwareness.mode = c.mode
    config.contextAwareness.modelModes = {}
    config.contextAwareness.accumulationInterval = { optimize: 1000, cyclic: 1000, compact: 1000 }
    config.contextAwareness.assessmentStepLimit = 3
    config.contextAwareness.thresholds = { advisory: 0, managementPhase: 80, critical: 0 }
    return config
}
function seed(state: SessionState, c: Case) {
    // The route's limits (`ROUTES`), set here on both sides: this slice's accounting service is a fixture that never
    // binds Core's capacity facts (`bindCapacity`), so the facts' capacity in `assembled` only mirrors them.
    state.modelContextLimit = c.route.context
    state.modelInputLimit = c.route.input
    state.contextAwareness.usableCapacity = c.route.input
    state.contextAwareness.lastTokenCount = 1000
    state.contextAwareness.activated = true
    state.accumulationNeedsDerive = false
    state.accumulationAnchor = 1000
    state.accumulationCounter = c.phase === "checkpoint" ? 1000 : 0
    state.contextAwareness.managementPhaseActive = c.phase === "sunset"
    state.phaseReason = c.phase === "sunset" ? "optimization-checkpoint" : null
    // Fixture antecedent: this already-open phase previously applied work. This tests
    // exit-time cycle policy, NOT an application or its accounting/anchor persistence.
    state.phaseHadManagementTool = c.phase === "sunset"
}
function policyTrace(state: SessionState) {
    return structuredClone({ mode: state.resolvedMode, activated: state.contextAwareness.activated,
        checkpoint: state.assessmentCheckpointActive, checkpointSteps: state.assessmentStepCounter,
        epoch: state.checkpointEpoch, management: state.contextAwareness.managementPhaseActive,
        sunset: state.stepsSinceManagement, cycles: state.contextAwareness.managementCycleCount,
        reason: state.phaseReason, exit: state.lastExitTier, counter: state.accumulationCounter,
        checkpointLifetime: state.noticeDelivery.checkpoint, managementLifetime: state.noticeDelivery.management,
        checkpointEvidence: state.noticeDelivery.checkpointEvidence, managementEvidence: state.noticeDelivery.managementEvidence,
    })
}

/** Restricted fixture lowering: only plain user/synthetic and our assistant text/completed-read
 * rows. C0 present supplies selection/echo stripping. Labels and native wrappers/conversion are
 * deliberately outside this notice-payload comparison; no native converter is in the export. */
function lower(rows: readonly any[]): Message[] {
    return rows.flatMap(({ message: row }): Message[] => {
        if (row.type === "user" || row.type === "synthetic") return [{ id: row.id, role: "user",
            content: [{ type: "text", text: row.text }] }]
        assert.equal(row.type, "assistant", "restricted lowering rejects an unsupported row type")
        const content = row.content.filter((item: any) => item.type === "text")
        const calls = row.content.filter((item: any) => item.type === "tool")
        return [...(content.length || calls.length ? [{ id: row.id, role: "assistant" as const,
            content: [...content, ...calls.map((item: any) => ({ type: "tool-call", id: item.id,
                name: item.name, input: item.state.input }))] }] : []),
            ...calls.map((item: any): Message => ({ role: "tool", content: [{ type: "tool-result",
                id: item.id, name: item.name, output: { type: "text", value: "fixture read" } }] as any }))]
    })
}

async function assembled(c: Case) {
    const config = configure(deepCloneConfig(defaultConfig), c)
    const core = createFake([{ seq: 1, message: decodeRow({ id: "msg_user", type: "user",
        text: "work", time: { created: 1 } }) }], { sessionID: SESSION })
    const inbox = new Map<string, Notice>()
    const writes: Array<{ key: string, text: string }> = []
    const causal: string[] = []
    let context!: (event: IcmV2ContextEvent) => Promise<void>, captures = 0, current = ""
    const decisions: Decision[] = []
    const ctx: any = { context: core.domain,
        session: {
            hook: async (_name: string, callback: typeof context) => {
                context = callback
                return { async dispose() {} }
            },
            synthetic: async (input: any) => {
                const { key } = input.metadata.stored_notice
                writes.push({ key, text: input.text })
                causal.push(`enqueue:${key}`)
                if (c.write === "throw") throw new Error("injected notice writer failure")
                if (c.write === "refuse") return { id: "" }
                const prior = inbox.get(key)
                if (prior) return { id: prior.id, kind: prior.promoted ? "stored" : "waiting", seq: prior.seq }
                const notice = { id: `msg_notice_${inbox.size}`, key, text: input.text, row: current, promoted: false }
                inbox.set(key, notice)
                return { id: notice.id, kind: "waiting" }
            },
        },
        model: { transform: async () => ({ async dispose() {} }) },
        event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
            await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))
        })() },
    }
    const runtime = (await assembleIcmV2Driver(ctx, new Activation(), { config, logger,
        isSubagent: async () => false, toast: async () => {},
        services: () => ({
            reader: { restore: async () => {}, operationsSurvive: async (_id, ops) => ops.map(() => true) },
            select: recordTestPolicy.select, restored: () => {}, queueDropped: () => {},
            accounting: { project: async () => ({ figure: 1000, overTrigger: false }),
                floor: async () => { throw new Error("M2a floor must not be invoked in this slice") }, prepared: async () => {} },
            reconcile: async (event, _facts, entry, observed) => {
                captures++
                const state = entry.policy!
                // The sole absent-kernel seam. No transport/billing inference from these fixtures.
                setContextCount(state, { count: 1000, usagePct: 0, provenance: "measured",
                    basis: { kind: "establish", removalGuard: null } })
                const next = reconcileIcmV2Phases(state, config, logger, { ...observed,
                    freezeOrdinaryDecisions: false, resetsAccumulation: false })!
                decisions.push({ checkpointFired: next.checkpointFired, assessmentClosed: next.assessmentClosed,
                    exited: next.exited, exitTier: next.exitTier })
                // Actual-side acquisition is exclusively C0's presented native rows and the
                // real v2 mapper. No v1-rendered history/notice payload feeds this producer.
                const messages = core.drive.present({}, "latest").rows.flatMap(({ message }) => {
                    const mapped = mapSourceRow(SESSION, message as any)
                    if (!mapped) return []
                    mapped.host!.request = { agent: event.agent, model: event.model }
                    return [mapped]
                })
                return { messages, accumulationAnchor: accumulationAnchorFor(state, 1000) }
            },
        }),
    }))!
    const f = () => ({ ...facts(core.drive.snapshot().revision), notices: { requestOnly: c.carrier, source: "user" as const },
        capacity: { context: c.route.context, input: c.route.input, output: 0, auto: false, buffer: 0, ceiling: c.route.input } })
    await core.drive.preRender(f())
    const state = runtime.owner.sessions.get(SESSION)!.policy!
    seed(state, c)
    return { core, runtime, state, writes, inbox, causal, decisions, captures: () => captures,
        setCurrent: (id: string) => { current = id },
        append(message: any) {
            const seq = core.drive.snapshot().clock + 1
            const row = { seq, message: decodeRow(message) }
            core.drive.append(row)
            return row.message as any
        },
        async prepare(id: string, attempt: number, hideKey?: string) {
            causal.push(`preRender:${id}:${attempt}`)
            await core.drive.preRender(f())
            const loaded = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
            const messages = lower(core.drive.present({}, "latest").rows)
            const system = { type: "text" as const, text: "fixture system", metadata: { fixture: true } }
            const originalMessages = [...messages]
            const event: IcmV2ContextEvent = { ...f(), assistantMessageID: id as any,
                tools: Object.fromEntries(["prune", "compress", "extract-distill", "execute-management"].map((name) =>
                    [name, { description: "fixture", input: {} }])), system: [system], messages, tail: [] }
            await context(event)
            assert.equal(event.system[0], system, "peer system part identity is preserved")
            assert.equal(event.system.length, 2, "ICM appends exactly its own system part")
            assert.deepEqual(event.messages, originalMessages)
            event.messages.forEach((message, index) => assert.equal(message, originalMessages[index]))
            if (c.carrier === "refuse") assert.deepEqual(event.tail, [], "hard no-request-only carrier")
            const request: any = { system: event.system, messages: [...event.messages, ...event.tail!], tools: [] }
            const sources = new Map(event.messages.filter((message) => !!message.id).map((message) => [message, { row: message.id! }]))
            if (hideKey) {
                const id = inbox.get(hideKey)!.id
                assert.ok([...sources.values()].some((source) => source.row === id), "confusable ghost source really exists")
                request.messages = request.messages.filter((message: Message) => message.id !== id)
            }
            const projected = await core.drive.project({ ...f(), assistantMessageID: id as any, attempt,
                revision: loaded.revision, request, sources: sources as any })
            assert.deepEqual(projected, { figure: 1000, overTrigger: false })
            const prepared = await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id as any, attempt,
                revision: loaded.revision, boundary: "latest", request })
            assert.ok(prepared)
            assert.equal(core.drive.status().status, "active", "fake hook failure/timeout is not a passing empty observation")
            causal.push(`prepared:${id}:${attempt}`)
            return { request, tail: textOf(event.tail!), visible: [...inbox.values()]
                .filter((notice) => request.messages.some((message: Message) => message.id === notice.id))
                .map(({ key, text }) => ({ key, text })) }
        },
    }
}

class ProviderRetry extends Error {}
class StartSnapshotError extends Error { readonly _tag = "Snapshot.Error" }
/** Actual functions execute/throw; the runner interpreting their outcomes is explicitly a
 * fixture. Snapshot failure is normalized and can publish Step.Started before provider output,
 * matching step.ts + snapshot-coverage.ts, not a fatal preparation error. */
async function exercise(oracle: Oracle, c: Case) {
    const h = await assembled(c)
    const config = configure(oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig), c)
    const expected = oracle.factory.createSessionState() as SessionState
    expected.sessionId = SESSION
    expected.agentName = "build"
    expected.modelId = "model"
    seed(expected, c)
    // The single adaptation (review C-2): the boundary pinned v1 shows and bounds at is the route's reviewed 3.x line.
    // Its policy, producers, payloads and every assertion below are unchanged; on the unaffected route this is a no-op.
    expected.modelInputLimit = c.route.v1Boundary
    const history: any[] = [{ info: { id: "msg_user", sessionID: SESSION, agent: "build",
        model: { providerID: "test", modelID: "model" }, role: "user", time: { created: 1 } },
        parts: [{ id: "part_user", type: "text", text: "work" }] }]
    const v1Stored = new Map<string, Notice>(), v1Writes: typeof h.writes = []
    const snapshots: ReturnType<typeof policyTrace>[] = [], attempts: string[] = []
    const providerCaptures: Array<{ row: string, attempt: number, visible: typeof h.writes }> = []
    let providerCalls = 0, snapshotFailures = 0, comparisons = 0
    const write = async (input: any) => {
        v1Writes.push({ key: input.key, text: input.text })
        if (c.write === "throw") throw new Error("injected v1 notice writer failure")
        if (c.write === "refuse") return "refused" as const
        if (v1Stored.has(input.key)) return "existing" as const
        v1Stored.set(input.key, { id: `msg_notice_${v1Stored.size}`, row: expected.requestContext.responseID!,
            key: input.key, text: input.text, promoted: true, created: history.length * 100 - 75 })
        return "stored" as const
    }
    try {
        // Ordinary rows continue through the fake provider's local-read outcome. A terminal
        // first-sight failure is followed by an explicit forced resume, not an invented retry.
        for (let row = 0; row < 9; row++) {
            const id = `msg_response_${row}`
            h.setCurrent(id)
            // Explicit ordinary boundary promotes waiting v2 notices. Reused-row retries below
            // NEVER do so. v1's stored row already exists, but its captured input is immutable.
            for (const notice of h.inbox.values()) if (!notice.promoted) {
                const message = h.append({ id: notice.id, type: "synthetic", text: notice.text,
                    metadata: { stored_notice: { producer: "icm", key: notice.key, kind: "event" } },
                    time: { created: h.core.drive.snapshot().clock + 1 } })
                notice.promoted = true
                notice.seq = h.core.drive.snapshot().rows.find((item) => item.message.id === message.id)!.seq
                h.causal.push(`promote:${notice.key}:${id}`)
            }
            const raw = [...history, ...[...v1Stored.values()].map((notice) => ({ info: { id: notice.id,
                role: "user", time: { created: notice.created! }, notice: { producer: "icm", key: notice.key, kind: "event" } },
                parts: [{ id: `${notice.id}#text`, type: "text", text: notice.text, synthetic: true }] }))]
                .sort((a, b) => a.info.time.created - b.info.time.created)
            const hideKey = c.ghostAtFirstSight && row === 1 ? "prep:msg_response_0" : undefined
            const preparedV1 = await oracle.prepare(expected, config, logger, raw, id, c.carrier, write, hideKey)
            const expectedVisible = raw.filter((message) => message.info.notice && message.info.notice.key !== hideKey)
                .map((message) => ({ key: message.info.notice.key, text: forward(message.parts[0].text) }))
            const retries = row === 0 ? (c.fault === "snapshot-reject" ? 2 : 1) : 0
            let native: any
            for (let attempt = 0; ; attempt++) {
                const captured = await h.prepare(id, attempt, hideKey)
                if (row === 0 && c.carrier === "allow") {
                    assert.ok(captured.tail.length > 0, "positive allow carrier is not an equal-empty comparison")
                    assert.ok(preparedV1.tail.length > 0, "the external producer genuinely rendered a tail")
                }
                assert.equal(h.captures(), row + 1, "R39: no second policy clock on a provider retry")
                assert.deepEqual(h.decisions.at(-1), preparedV1.decision, "per-row decision before injection clears exit fields")
                assert.deepEqual(policyTrace(h.state), policyTrace(expected), `${JSON.stringify(c)} row ${row} attempt ${attempt}`)
                assert.deepEqual(h.writes, v1Writes.map(({ key, text }) => ({ key, text: forward(text) })),
                    "captured prep:<row> payload/key/write cadence equals external v1 (CP-ctx-091 C7 applied)")
                assert.deepEqual(captured.tail, preparedV1.tail.map(forward), "allow tail bytes equal the external v1 producer (CP-ctx-091 C7 applied)")
                assert.deepEqual(captured.visible, expectedVisible, "actual prepared-request notice payload trace")
                comparisons++
                attempts.push(`${id}:${attempt}`)
                let started = false
                const start = () => {
                    if (started) return
                    started = true
                    h.causal.push(`Step.Started:${id}:${attempt}`)
                    if (!native) native = h.append({ id, type: "assistant", agent: "build", model: facts().model,
                        content: [], time: { created: row * 100 + 50 } })
                }
                const snapshotWriter = async () => {
                    if (row === 0 && attempt === 0 && c.fault === "snapshot-reject")
                        throw new StartSnapshotError("start-snapshot writer throws")
                    return { snapshot: "fixture-tree" }
                }
                const snapshot = snapshotWriter().catch((error) => {
                    assert.ok(error instanceof StartSnapshotError, "only the host's typed capture-failure class is normalized")
                    snapshotFailures++
                    h.causal.push(`snapshot-failed:${id}`)
                    start()
                    return { error }
                })
                const provider = async (request: typeof captured.request) => {
                    providerCalls++
                    h.causal.push(`dispatch:${id}:${attempt}`)
                    assert.ok(Array.isArray(request.system) && Array.isArray(request.messages))
                    // Capture at the fake provider boundary, not from a driver store log.
                    const visible = [...h.inbox.values()].filter((notice) => request.messages.some((message: Message) => message.id === notice.id))
                        .map(({ key, text }) => ({ key, text }))
                    providerCaptures.push({ row: id, attempt, visible: structuredClone(visible) })
                    assert.deepEqual(visible, expectedVisible, "provider-bound notice trace equals pinned v1's immutable row input")
                    await snapshot
                    if (attempt < retries) throw new ProviderRetry(c.fault === "snapshot-reject" && attempt === 0 ? "provider rejection" : "no output")
                    return c.terminalFirstSight && row === 1 ? "terminal-rejection" : "local-read"
                }
                let result: string
                try { result = await provider(captured.request) }
                catch (error) {
                    assert.ok(error instanceof ProviderRetry)
                    start() // actual Retry outcome establishes/reuses the assistant even without output
                    assert.deepEqual(native.content, [], "retryable failure produced no durable provider output")
                    assert.ok(h.core.drive.snapshot().rows.some((item) => item.message.id === id))
                    const lifetime = c.phase === "checkpoint" ? h.state.noticeDelivery.checkpoint : h.state.noticeDelivery.management
                    if (c.carrier === "refuse" && !c.write) assert.equal(lifetime?.firstResponseID, null,
                        "store ack and Step.Started do not prove presentation")
                    continue
                }
                start()
                native.time = { ...native.time, completed: native.time.created }
                const error = result === "terminal-rejection" ? { type: "api", message: "terminal provider rejection" } : undefined
                if (error) native.error = error
                else {
                    native.finish = "tool-calls"
                    native.content = [{ type: "tool", id: `call_${row}`, name: "read", state: { status: "completed",
                        input: { path: "fixture.txt" }, content: [{ type: "text", text: "fixture read" }] },
                        time: { created: native.time.created, completed: native.time.created } }]
                }
                history.push({ info: { id, role: "assistant", time: { created: row * 100 + 50 },
                    ...(error ? { error } : { finish: "tool-calls" }) }, parts: error ? [] : [{ type: "tool", id: `part_${row}`,
                    callID: `call_${row}`, tool: "read", state: { status: "completed", input: { path: "fixture.txt" },
                        output: "fixture read", title: "", time: { start: 1, end: 1 } } }] })
                break
            }
            snapshots.push(policyTrace(h.state))
        }
        assert.equal(providerCaptures.length, comparisons)
        assert.equal(providerCalls, comparisons, "every compared prepared request actually reaches the fake provider")
        assert.equal(snapshotFailures, c.fault === "snapshot-reject" ? 1 : 0)
        assert.equal(h.captures(), 9)
        assert.ok(h.core.drive.snapshot().bindings.length >= 9, "real C0 prepared path binds rows")
        assert.equal(new Set(h.writes.map((item) => item.key)).size, h.writes.length, "no retry resends a captured key")
        assert.equal(snapshots[0].mode, c.mode === "compact" && c.carrier === "allow" ? "optimize" : c.mode,
            "explicit allow on the first compact-mapped request must not assume refuse")
        if (c.carrier === "refuse" && !c.write) {
            const sight = c.ghostAtFirstSight ? 2 : 1
            const first = c.phase === "checkpoint" ? snapshots[sight].checkpointLifetime : snapshots[sight].managementLifetime
            assert.equal(first?.firstResponseID, `msg_response_${sight}`)
            assert.equal(c.phase === "checkpoint" ? snapshots[sight].checkpointEvidence : snapshots[sight].managementEvidence, false)
            assert.equal(c.phase === "checkpoint" ? snapshots[sight + 1].checkpointEvidence : snapshots[sight + 1].managementEvidence, true,
                "a later row supplies evidence even if the first-sight row was terminally rejected")
            assert.ok(h.causal.indexOf("promote:prep:msg_response_0:msg_response_1") > h.causal.indexOf("dispatch:msg_response_0:1"))
        }
        if (c.phase === "checkpoint") assert.ok(snapshots.some((item) => !item.checkpoint), "checkpoint closure exercised")
        if (c.phase === "sunset" && snapshots[0].mode !== "compact") {
            assert.ok(snapshots.some((item) => item.sunset > 0), "sunset clock genuinely advances")
            assert.ok(h.decisions.some((item) => item.exited && item.exitTier === 3), "sunset closure exercised")
            assert.ok(snapshots.some((item) => !item.management), "provisional exit really closes in the notice producer")
            assert.equal(snapshots.at(-1)!.cycles, 1, "completed cycle credit is compared, not just phase booleans")
        }
        return { comparisons, snapshots, attempts, providerCaptures, causal: h.causal }
    } finally { await h.runtime.dispose() }
}

// The external oracle is required, never skipped and never a local or canonical substitute: an unset
// ICM_V1_PHASE_ORACLE fails naming the variable and the pin (tests/v1-phase-oracle.ts).
test("A3 bounded assembled differential: external v1 policy/producers, real C0 fake, provider outcome loop", { skip: v1OracleSkip() }, async (t) => {
    const oracle = await loadA3V1(v1PhaseOracle())
    // Pin the ordering premises used by the contract simulation. This is source corroboration,
    // not execution of SessionStep or its Effect/DB/publisher services.
    const step = hostSource("packages/core/src/session/runner/step.ts")
    const snapshot = hostSource("packages/core/src/session/snapshot-coverage.ts")
    const runner = hostSource("packages/core/src/session/runner/llm.ts")
    assert.match(step, /SessionSnapshot\.capture\(snapshots\)\.pipe\(Effect\.forkScoped\)/)
    assert.match(snapshot, /Effect\.catchTag\("Snapshot\.Error", \(error\) => Effect\.succeed\(\{ error, observed \}\)\)/)
    assert.match(step, /publisher\.startAssistant\(\)[\s\S]*return Outcome\.Retry/)
    assert.match(runner, /!\(reused && SessionNotice\.policy\(serving\.served\)\.requestOnly === "refuse"\)/)
    assert.ok(!runner.replaceAll('requestOnly === "refuse"', 'requestOnly === "allow"')
        .includes('!(reused && SessionNotice.policy(serving.served).requestOnly === "refuse")'), "confusable policy control")
    let compared = 0
    for (const route of ROUTES) {
        for (const mode of ["optimize", "cyclic", "compact"] as const)
            for (const carrier of ["allow", "refuse"] as const)
                for (const phase of ["checkpoint", "sunset"] as const)
                    await t.test(`${route.label} ${mode}/${carrier}/${phase}: snapshot throw + rejection + no-output retry + success`, async () => {
                        compared += (await exercise(oracle, { route, mode, carrier, phase, fault: "snapshot-reject" })).comparisons
                    })
        await t.test(`${route.label} refuse checkpoint: independent no-output retry; terminally rejected first-sight row is later-row evidence`, async () => {
            compared += (await exercise(oracle, { route, mode: "optimize", carrier: "refuse", phase: "checkpoint",
                fault: "no-output", terminalFirstSight: true })).comparisons
        })
        for (const write of ["throw", "refuse"] as const)
            await t.test(`${route.label} P10 ${write}: failed/refused stored write consumed, never resent`, async () => {
                compared += (await exercise(oracle, { route, mode: "optimize", carrier: "refuse", phase: "checkpoint",
                    fault: "no-output", write })).comparisons
            })
        await t.test(`${route.label} first-sight negative control: promoted row in sources but absent from the final request is not presentation`, async () => {
            const result = await exercise(oracle, { route, mode: "optimize", carrier: "refuse", phase: "checkpoint",
                fault: "no-output", ghostAtFirstSight: true })
            assert.equal(result.snapshots[1].checkpointLifetime?.firstResponseID, null)
            assert.equal(result.providerCaptures.find((item) => item.row === "msg_response_1")!.visible.length, 0)
            compared += result.comparisons
        })
    }
    assert.equal(oracle.comparisons(), ROUTES.length * 16 * 9, "no skipped/empty external oracle run")
    assert.equal(compared, ROUTES.length * (12 * 11 + 4 * 10), "each fake-provider attempt compared")
    assert.ok(cp091.checkpoint > 0 && cp091.entry > 0, `CP-ctx-091 C7 map exercised on both directives: ${JSON.stringify(cp091)}`)
    t.diagnostic(JSON.stringify({ ...oracle.evidence, policyRows: oracle.comparisons(), comparedAttempts: compared,
        boundary: "fixture figures; restricted lowering; no M2a/native runner or converter/floor acceptance" }))
})
