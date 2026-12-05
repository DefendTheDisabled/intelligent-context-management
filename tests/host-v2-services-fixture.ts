import assert from "node:assert/strict"
import type { Message, LLMRequest } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { createIcmV2Lifecycle } from "../lib/host/v2/lifecycle"
import { createIcmV2RequestDriver, type IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import { createIcmV2Observation } from "../lib/host/v2/observation"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import type { ContextDomain, PreRenderFacts, Reading } from "../lib/host/v2/owner-contract"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { createS14Fixture } from "./instruments/icm3-s14-fixture"
import { createS14Log, primeRowIndex, rowIndexByDefault } from "./instruments/icm3-s14-log"
import type { SessionChangesRevision } from "../lib/host/v2/row-index"
import { takeLiveWriteViolationsForTests } from "../lib/host/v2/policy-view"
import { ICM_NOT_MANAGING, observeHandoverContext } from "../lib/host/v2/handover"

export const id = (value: string) => `msg_${value}` as Reading["assistantMessageID"]
export const usage = () => ({ input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } })
export const model = facts().model
export const body = "the original recoverable evidence ".repeat(300)
export const row = (seq: number, name: string, type: string, extra: object) => ({ seq, message: decodeRow({
    id: id(name), type, ...(type === "assistant" ? { agent: "build", model } : {}),
    time: { created: seq * 100, ...(type === "assistant" ? { completed: seq * 100 + 1 } : {}) }, ...extra,
}) })
export const initialRows = () => [
    row(1, "goal", "user", { text: "Investigate the evidence" }),
    row(2, "body", "assistant", { content: [{ type: "tool", id: "call_read", name: "read",
        state: { status: "completed", input: { path: "source.ts" }, content: [{ type: "text", text: body }] },
        time: { created: 200, completed: 201 } }] }),
    row(3, "reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() }),
]
export const request = (messages: Message[]): LLMRequest => ({ messages, system: [], tools: [] } as unknown as LLMRequest)

/** Exercise the lifecycle component's existing warm-restore contract, not a Core
 * return event. Unlike drop/return, restore publishes a successor without mutating
 * the captured entry's policy. This isolates slot identity from policy identity. */
export async function restoreLifetime(h: ServicesFixture) {
    const previous = h.owner.sessions.get(SESSION)!
    const policy = previous.policy
    const lifecycle = createIcmV2Lifecycle({ context: h.context, sessions: h.owner.sessions,
        reader: h.services.reader, invalidatePlaceholders() {}, queueDropped() {}, log() {} })
    const next = await lifecycle.restore(SESSION, await h.context.view(SESSION, { presented: false, boundary: "latest" }))
    assert.ok(next?.policy)
    assert.notEqual(next, previous)
    assert.equal(previous.policy, policy, "warm restore does not revoke by nulling the old policy")
    return next
}

export interface ServicesFixture {
    config: ReturnType<typeof deepCloneConfig>
    core: ReturnType<typeof createFake>
    context: ContextDomain
    services: ReturnType<typeof createIcmV2DriverServices>
    /** S2: the row index's own S14 pulls and body reads (not counted in `calls`). */
    indexIO: { changes: number; bodies: number; views: number }
    policyReads: () => number
    historyReads: () => number
    rowIndexOn: boolean
    /** Cold fix: publish the lazily built index through its production path (no counted reads). */
    primeIndex: (sessionID?: string) => Promise<void>
    applied: Pick<ReturnType<typeof createAppliedCallReconciler>, "status">
    drainAppliedJobs: () => Promise<void>
    owner: ReturnType<typeof createIcmV2Owner>
    driver: ReturnType<typeof createIcmV2RequestDriver>
    ordinaryCounters: Awaited<ReturnType<typeof createOrdinaryCounterRegistry>>
    reading: Reading
    prepare: (selected?: Reading, capacity?: PreRenderFacts["capacity"]) => Promise<PreRenderFacts>
    event: (name: string, growth?: string) => IcmV2ContextEvent
    sources: (event: IcmV2ContextEvent) => Map<Message, { row: ReturnType<typeof id>; item?: number }>
    calls: { view: number; allBodies: number; targetedBodies: number; readings: number; changes: number }
    /** S2: S14 pulls without a cursor (whole-history baselines) and capture-only revisions. */
    s14: { firstPulls: number; captures: number }
    clearCalls: () => void
    commits: Array<Parameters<ContextDomain["commit"]>[1]>
    logs: string[]
    details: { text: string; data: unknown }[]
    logger: any
    dropped: number[]
    reconciles: () => number
    close: () => Promise<void>
    /** CP-ctx-103: free the fake's single owner place (Core's handle only) while ICM's owner and services stay
     * alive, as for an ICM loaded in another project. `close` disposes it again; the fake's dispose is idempotent. */
    releaseOwnerPlace: () => Promise<void>
}

/** Extracted without changing the 19 driver-services assertions. Service-only composition:
 * actual C0 lifecycle/reader/accounting/floor/driver/policy writer, NOT a native runner.
 * Source rows, provider usage, config and explicit phase setup are fixture inputs.
 * No expected-policy branches, supplied figures or fabricated acceptance proofs. */
export async function harness(change?: (config: ReturnType<typeof deepCloneConfig>) => void, inputs: {
    rows?: ReturnType<typeof initialRows>
    /** Custom ACTIVE-session inputs: create their reading after real enrollment. */
    produceReadingAfterEnrollment?: true
    budgets?: Parameters<typeof createFake>[1]["budgets"]
    model?: typeof model
    delivery?: "allow" | "refuse"
    synthetic?: Parameters<typeof createIcmV2RequestDriver>[0]["synthetic"]
    /** Q-AT: the request driver's chat-warning writer (a note-aware Core). */
    chat?: Parameters<typeof createIcmV2RequestDriver>[0]["chat"]
    snapshot?: Parameters<typeof createFake>[1]["snapshot"]
    core?: ReturnType<typeof createFake>
    /** Mirror assembly.ts's lifecycle ports: invalidate selection and AP work at the START of each lifecycle event
     * and never at the end of a reconcile. The default invalidates at the end of each successful reconcile. */
    assemblyLifecycle?: true
    reading?: Reading
    wrapCommit?: (commit: ContextDomain["commit"]) => ContextDomain["commit"]
    wrapView?: (view: ContextDomain["view"]) => ContextDomain["view"]
    wrapBodies?: (bodies: ContextDomain["bodies"]) => ContextDomain["bodies"]
    wrapCounters?: (registry: Awaited<ReturnType<typeof createOrdinaryCounterRegistry>>) => Awaited<ReturnType<typeof createOrdinaryCounterRegistry>>
    wrapChanges?: (changes: ReturnType<typeof createS14Fixture>) => ReturnType<typeof createS14Fixture>
    changes?: false
    /** Cost fix S2: run the stored-row index over a multi-cursor S14 log (default: ICM_TEST_ROW_INDEX=1). */
    rowIndex?: boolean
    rowIndexBudgetBytes?: number
    wrapChangesRevision?: (capture: SessionChangesRevision) => SessionChangesRevision
    /** Cost fix D2: the owner's cold admission (assembly wires the process queue; tests supply their own). */
    admitCold?: (sessionID: string) => Promise<() => void>
    sessionID?: typeof SESSION
    /** CP-ctx-103 A2: observe what each preparation publishes as the session's request facts. */
    wrapObserveFacts?: (observe: (facts: PreRenderFacts) => void) => (facts: PreRenderFacts) => void
} = {}): Promise<ServicesFixture> {
    const sessionID = inputs.sessionID ?? SESSION
    const config = deepCloneConfig(defaultConfig)
    config.compactionAuto = false
    config.snapshots = "off"
    config.manageNotification = "off"
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.accumulationInterval = { optimize: 200000, cyclic: 0, compact: 250000 }
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    change?.(config)
    const boundary = inputs.model ?? model
    const rows = inputs.model ? (inputs.rows ?? initialRows()).map((source) => source.message.type === "assistant"
        ? { ...source, message: { ...source.message, model: boundary } } : source) : (inputs.rows ?? initialRows())
    const apiModelID = inputs.model ? boundary.id : facts().apiModelID
    const ownReading = !inputs.core && !inputs.snapshot && (!inputs.rows || inputs.produceReadingAfterEnrollment)
    const initialReading = rows.find((source) => source.message.id === id("reading"))
    const core = inputs.core ?? createFake(ownReading ? rows.filter((row) => row.message.id !== id("reading")) : rows,
        { sessionID, budgets: inputs.budgets, snapshot: inputs.snapshot })
    const calls = { view: 0, allBodies: 0, targetedBodies: 0, readings: 0, changes: 0 }, s14 = { firstPulls: 0, captures: 0 }
    // S2: the row index's own S14 pulls and body reads are counted here, not in `calls`, so the existing
    // I/O assertions keep meaning "other consumers' reads" (R-90's withholding pulls, a raw re-read).
    const indexIO = { changes: 0, bodies: 0, views: 0 }
    let fromIndex = false
    const commits: Array<Parameters<ContextDomain["commit"]>[1]> = []
    const logs: string[] = [], dropped: number[] = []
    const details: { text: string; data: unknown }[] = []
    const logger: any = { debug: (text: string) => logs.push(text), info: (text: string) => logs.push(text),
        warn: (text: string) => logs.push(text), error: (text: string) => logs.push(text), forSession: () => logger }
    let ownerPlace: { dispose(): Promise<void> } | undefined
    const coreContext: ContextDomain = { ...core.domain,
        register: async (...args) => { const handle = await core.domain.register(...args); ownerPlace = handle; return handle },
        view: (inputs.wrapView ?? ((view) => view))(async (...args) => { calls.view++; return core.domain.view(...args) }),
        bodies: (inputs.wrapBodies ?? ((bodies) => bodies))(async (...args) => { args[1] === undefined ? calls.allBodies++ : calls.targetedBodies++; return core.domain.bodies(...args) }),
        readings: async (...args) => { calls.readings++; return core.domain.readings(...args) },
        commit: (inputs.wrapCommit ?? ((commit) => commit))(async (...args) => { commits.push(args[1]); return core.domain.commit(...args) }),
    }
    let owner!: ReturnType<typeof createIcmV2Owner>
    // Mirrors assembly.ts: every Core view and commit ICM's services make passes the handover observation, which also
    // ends an entry's lifetime where a view shows a newer enrollment or another owner (CP-ctx-103 R6).
    const context = observeHandoverContext(coreContext,
        (sessionID, ended) => owner?.setAside(sessionID, ended === "returned" ? undefined : ICM_NOT_MANAGING),
        (sessionID) => owner?.sessions.get(sessionID)?.policy ?? undefined,
        (sessionID) => owner?.sessions.get(sessionID)?.enrollment)
    let active = true
    const authority = { getSlot: (sessionID: typeof SESSION) => owner.sessions.get(sessionID), active: () => active }
    let applied!: ReturnType<typeof createAppliedCallReconciler>
    const ordinaryCounters = (inputs.wrapCounters ?? ((registry) => registry))(await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger }))
    const services = createIcmV2DriverServices({ context, config, logger, ordinaryCounters,
        ...(inputs.changes !== false && (inputs.rowIndex ?? rowIndexByDefault()) ? (() => {
            const log = createS14Log(() => core.drive.snapshot().rows, { changes: (after) => {
                if (fromIndex) { indexIO.changes++; return }
                calls.changes++; if (after === undefined) s14.firstPulls++ },
                capture: () => { s14.captures++ } })
            const wrapChanges = inputs.wrapChanges ?? ((changes) => changes)
            const indexChanges: typeof log.changes = (input) => { fromIndex = true; try { return log.changes(input) } finally { fromIndex = false } }
            const wrapBodies = inputs.wrapBodies ?? ((bodies) => bodies)
            const indexBodies = wrapBodies(async (...args) => { indexIO.bodies++; return core.domain.bodies(...args) })
            return { changes: wrapChanges(log.changes), changesRevision: inputs.wrapChangesRevision ? inputs.wrapChangesRevision(log.changesRevision) : log.changesRevision,
                rowIndexBudgetBytes: inputs.rowIndexBudgetBytes,
                rowIndexIO: { changes: wrapChanges(indexChanges) as never, bodies: (id: typeof SESSION, ids: readonly any[]) => indexBodies(id, ids, { presented: false }) } }
        })() : {
        changes: inputs.changes === false ? undefined : (inputs.wrapChanges ?? ((changes) => changes))(createS14Fixture(() => core.drive.snapshot().rows, () => { calls.changes++ })),
        }),
        getSlot: (sessionID) => owner?.sessions.get(sessionID),
        applied: (sessionID, plan, revision, restoration) => {
            if (plan && revision !== undefined) applied.applied(sessionID, plan, revision, restoration)
        },
        queueDropped: (_id, count) => dropped.push(count),
    })
    const jobs = new Set<Promise<unknown>>()
    applied = createAppliedCallReconciler({ core: context, config, select: services.select, restored: services.restored,
        committed: services.committed, // mirrors assembly.ts
        track: (job) => { jobs.add(job); void job.finally(() => jobs.delete(job)).catch(() => {}) },
        log: (text) => logs.push(text), warn: (_id, text) => logs.push(text) })
    const observation = createIcmV2Observation(context, logger)
    let reconciles = 0
    const driver = createIcmV2RequestDriver({ config, logger,
        active: authority.active,
        getSlot: (sessionID) => owner.sessions.get(sessionID), accounting: services.accounting,
        reconcileAfterFloor: services.renderAfterFloor, floorFacts: services.floorFacts,
        appliedCalls: { preRender: applied.afterRestore, observePrepared: applied.observePrepared },
        synthetic: inputs.synthetic ?? (async () => { throw new Error("The default allow-only service harness must not store a notice") }),
        beginContext: services.beginContext, // mirrors assembly (recheck R3.1)
        warn: async (text) => { logs.push(text) },
        ...(inputs.chat ? { chat: inputs.chat } : {}),
        reconcile: async (event, f, entry) => {
            reconciles++
            return services.reconcile(event, f, entry, await observation.observe(event, entry))
        },
        persist: createPolicyEventWriter(context, logger, authority),
    })
    owner = createIcmV2Owner({ context }, { config, reader: services.reader, isSubagent: async () => false,
        hooks: driver.hooks,
        beforeRestoreAppliedCalls: services.settle,
        admitCold: inputs.admitCold ? async (sid) => { const release = await inputs.admitCold!(sid); return () => { services.dropColdRead(sid); release() } } : undefined,
        restoreAppliedCalls: (f, cold) => {
            const restore = applied.prepareRestore(f, () => owner.sessions.get(f.sessionID), cold, owner.sessions.get(f.sessionID))
            return (async () => { await services.prepareRestoreSelection(f); await restore() })()
        },
        observeFacts: (inputs.wrapObserveFacts ?? ((observe) => observe))(driver.observeFacts), observe: observation.seed, enrollmentReady: () => true,
        beginPreparation: (f) => services.beginPreparation?.(f), // mirrors assembly.ts (CP-ctx-103 A2)
        // Mirrors assembly.ts: owner.setAside (a Core handover the host reacted to, or a
        // refused handed-over write) drops the lifetime and then forgets its activation-local
        // work, so a returned entry never inherits the old lifetime's AP, driver or observation state.
        forget: (sessionID, entry) => {
            applied.forget(sessionID); driver.forget(sessionID); services.forget(sessionID)
            if (entry) observation.forget(entry)
        },
        observeLifecycle: inputs.assemblyLifecycle
            ? (event) => { applied.invalidate(event.sessionID); services.invalidateSelection(event.sessionID) } : undefined,
        invalidatePlaceholders: (sessionID) => {
            if (!inputs.assemblyLifecycle) { applied.invalidate(sessionID); services.invalidateSelection(sessionID) }
        },
        queueDropped: services.queueDropped,
        log: (text, data) => { logs.push(text); details.push({ text, data }) },
    })
    const registration = await owner.register()
    await core.drive.enroll({ ...facts(), sessionID, model: boundary, apiModelID })
    if (ownReading) core.drive.append({ seq: core.drive.snapshot().clock + 1,
        message: initialReading!.message })
    let reading = inputs.reading
    if (!reading && (inputs.snapshot || inputs.core)) reading = (await context.readings(sessionID, {})).at(-1)
    if (!reading) {
        const base = await context.view(sessionID, { presented: false })
        await core.drive.prepared({ sessionID, assistantMessageID: id("reading"), attempt: 0,
            revision: base.revision, boundary, request: request([]) })
        core.drive.reading({ assistantMessageID: id("reading"), tokens: ownReading ? (initialReading!.message as any).tokens : usage() })
        reading = (await context.readings(sessionID, {})).find((value) => value.assistantMessageID === id("reading"))!
        assert.equal(reading.revision, base.revision, "the fixture reading must carry an actual Core preparation binding")
    }
    const prepare = async (selected: Reading | undefined = reading, capacity?: PreRenderFacts["capacity"]) => {
        const current = await core.domain.view(sessionID, { presented: false })
        const f: PreRenderFacts = { ...facts(current.revision), sessionID, model: boundary, apiModelID,
            notices: { requestOnly: inputs.delivery ?? "allow", source: "user" },
            reading: selected, capacity: capacity ?? { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
        await owner.registration.hooks.preRender(f)
        return f
    }
    const event = (name: string, growth = "new work"): IcmV2ContextEvent => ({
        sessionID, assistantMessageID: id(name), agent: "build" as any, model: boundary,
        notices: { requestOnly: inputs.delivery ?? "allow", source: "user" },
        tools: { prune: { description: "prune", input: {} }, compress: { description: "compress", input: {} },
            "extract-distill": { description: "distill", input: {} }, "execute-management": { description: "execute", input: {} } },
        system: [{ type: "text", text: "system" }], tail: [], messages: [
            { id: id("goal"), role: "user", content: [{ type: "text", text: "Investigate the evidence" }] },
            { id: id("body"), role: "assistant", content: [{ type: "tool-call", id: "call_read", name: "read", input: { path: "source.ts" } }] },
            { role: "tool", content: [{ type: "tool-result", id: "call_read", name: "read", result: { type: "text", value: body } }] },
            { id: id("reading"), role: "assistant", content: [{ type: "text", text: "findings" }] },
            { role: "user", content: [{ type: "text", text: growth }] },
        ],
    })
    const sources = (e: IcmV2ContextEvent) => new Map(e.messages.slice(0, 4).map((message, index) => [message,
        { row: index === 0 ? id("goal") : index < 3 ? id("body") : id("reading"), ...(index === 1 || index === 2 ? { item: 0 } : {}) }]))
    const stat = () => services.rowIndex?.stats()
    let hydrationsAtClear = 0
    const clearCalls = () => { calls.view = calls.allBodies = calls.targetedBodies = calls.readings = calls.changes = s14.firstPulls = s14.captures = 0
        indexIO.changes = indexIO.bodies = indexIO.views = 0; hydrationsAtClear = stat()?.hydrations ?? 0 }
    /** Policy reads since clearCalls, in either mode: full raw reads plus indexed hydrations (S2). */
    const policyReads = () => calls.allBodies + (stat()?.hydrations ?? 0) - hydrationsAtClear
    /** Whole-history reads since clearCalls: full raw reads (a seed reuses its action's full read, so the
     * index adds none). */
    const historyReads = () => calls.allBodies
    const primeIndex = async (id: string = sessionID) => {
        await primeRowIndex(services.rowIndex, id, (boundary) => core.domain.view(id as typeof SESSION, { presented: false, boundary: boundary as never, bodies: true }),
            () => core.domain.bodies(id as typeof SESSION, undefined, { presented: false }))
        clearCalls()
    }
    return { config, core, context, services, indexIO, policyReads, historyReads, rowIndexOn: !!services.rowIndex, primeIndex, applied, drainAppliedJobs: async () => { await Promise.allSettled([...jobs]) },
        owner, driver, ordinaryCounters, reading, prepare, event, sources, calls, s14, clearCalls,
        releaseOwnerPlace: async () => { await ownerPlace?.dispose() },
        commits, logs, details, logger, dropped, reconciles: () => reconciles,
        close: async () => { active = false; applied.dispose(); await Promise.allSettled(jobs); await registration.dispose();
            // S2 (review F1): a detached attempt that wrote live state fails its test, even if a caller swallowed the throw.
            assert.deepEqual(takeLiveWriteViolationsForTests(), [], "no indexed attempt wrote live policy state before publication")
            driver.dispose(); services.dispose(); observation.dispose() } }
}
