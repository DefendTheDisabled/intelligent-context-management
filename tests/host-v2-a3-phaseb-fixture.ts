/** A3/C14 fixture, deliberately not a general host framework. Actual C0 presentation and
 * assembly/service factory; the inbox/runner scheduling is a source-bounded simulation. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { Message, LLMRequest } from "@opencode/ai/effect"
import { DateTime } from "effect"
import { createFake, type Snapshot } from "../.c0/packages/core/test/acf/context/fake"
import { eligibleFloorTail } from "./host-v2-c0-sessions"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import { assembleIcmV2Driver } from "../lib/host/v2/assembly"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { takeLiveWriteViolationsForTests } from "../lib/host/v2/policy-view"
import type { IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import type { ContextDomain, PreRenderFacts, Reading } from "../lib/host/v2/owner-contract"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { creditAfterReading } from "../lib/host/v2/accounting-facts"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { loadA3HostConversion } from "./host-v2-a3-phaseb-host"
import { createS14Fixture } from "./instruments/icm3-s14-fixture"
import { createS14Log, primeRowIndex, rowIndexByDefault } from "./instruments/icm3-s14-log"

export type Mode = "optimize" | "cyclic" | "compact"
export type Carrier = "allow" | "refuse"
export const model = facts().model
/** CP-ctx-094 C-2: the writer identity Core binds to ICM's activation (plugin ID and install source, CP-ocp-124). */
export const ICM_WRITER = { pluginID: "icm", source: "icm-a3-install" }
export const usage = (total = 10000, reasoning = 0) => ({ input: total - 1, output: 1, reasoning,
    cache: { read: 0, write: 0 } })
export const tool = (id: string, text: string, name = "read", input: object = { path: "evidence.ts" }) => ({
    type: "tool", id, name, state: { status: "completed", input, content: [{ type: "text", text }] },
    time: { created: 200, completed: 201 },
})
/** CP-ctx-086: a call Core has admitted and is still running (the state an `icm-cmd` invoker is in). */
export const runningTool = (id: string, name = "shell", input: object = { command: "icm-cmd" }) => ({
    type: "tool", id, name, state: { status: "running", input, metadata: {} },
    time: { created: 200, ran: 200 },
})
export const initialInputs = () => [
    { id: "msg_goal", type: "user", text: "Investigate the evidence", time: { created: 100 } },
    { id: "msg_body", type: "assistant", agent: "build", model,
        content: [{ type: "text", text: "Read primary evidence" }, tool("call_body", "primary recoverable evidence ".repeat(500))],
        time: { created: 200, completed: 201 }, finish: "tool-calls" },
    { id: "msg_spare", type: "assistant", agent: "build", model,
        content: [tool("call_spare", "secondary recoverable evidence ".repeat(600))],
        time: { created: 300, completed: 301 }, finish: "tool-calls" },
    { id: "msg_reading", type: "assistant", agent: "build", model, content: [{ type: "text", text: "findings" }],
        time: { created: 400, completed: 401 }, tokens: usage(), finish: "tool-calls" },
]

/** Independent v1-shaped INPUT encoder, never a policy oracle or v2-request adapter. The
 * descriptors are chosen before either runtime runs. IDs/parts match v1's own vocabulary. */
export function v1Input(input: any) {
    if (["user", "synthetic"].includes(input.type)) return {
        info: { id: input.id, sessionID: SESSION, role: "user", time: { ...input.time }, agent: "build",
            model: { providerID: model.providerID, modelID: model.id },
            ...(input.metadata?.stored_notice ? { notice: input.metadata.stored_notice } : {}) },
        parts: [{ id: `prt_${input.id}`, type: "text", text: input.text,
            ...(input.type === "synthetic" ? { synthetic: true } : {}) }],
    }
    assert.equal(input.type, "assistant", "the independent input encoder rejects unsupported kinds")
    return { info: { id: input.id, sessionID: SESSION, role: "assistant", time: { ...input.time },
        providerID: model.providerID, modelID: model.id, agent: "build", mode: "build",
        ...(input.tokens ? { tokens: structuredClone(input.tokens) } : {}),
        ...(input.finish ? { finish: input.finish } : {}), ...(input.error ? { error: input.error } : {}) },
        parts: [{ id: `${input.id}#step-start`, type: "step-start" }, ...input.content.map((item: any, index: number) =>
            item.type !== "tool" ? { id: `prt_${input.id}_${index}`, type: item.type, text: item.text } : {
                id: `prt_${input.id}_${index}`, type: "tool", tool: item.name, callID: item.id, state: {
                    status: item.state.status, input: structuredClone(item.state.input),
                    output: item.state.content?.map((part: any) => part.text).join("\n\n") ?? "",
                    title: "", metadata: item.state.metadata, time: { start: input.time.created, end: input.time.completed },
                },
            }), ...(input.time.completed === undefined ? [] : [{ id: `${input.id}#step-finish`, type: "step-finish",
                reason: input.finish ?? "", tokens: input.tokens ?? { ...usage(1), output: 0 } }])] }
}

export function phaseTrace(state: any) {
    return structuredClone({ mode: state.resolvedMode, activated: state.contextAwareness.activated,
        checkpoint: state.assessmentCheckpointActive, checkpointSteps: state.assessmentStepCounter,
        epoch: state.checkpointEpoch, management: state.contextAwareness.managementPhaseActive,
        steps: state.stepsSinceManagement, cycles: state.contextAwareness.managementCycleCount,
        reason: state.phaseReason, exit: state.lastExitTier, counter: state.accumulationCounter,
        resets: state.resetCount, reset: state.resetActive, allPromoted: state.allPromoted,
        checkpointLifetime: state.noticeDelivery.checkpoint, managementLifetime: state.noticeDelivery.management,
        checkpointEvidence: state.noticeDelivery.checkpointEvidence, managementEvidence: state.noticeDelivery.managementEvidence })
}
export const texts = (messages: readonly Message[]) => messages.flatMap((message) => message.content
    .flatMap((part) => part.type === "text" ? [part.text] : []))
export const hash = (value: unknown) => createHash("sha256")
    .update(typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value)).digest("hex")

export async function createA3Fixture(options: {
    mode?: Mode; carrier?: Carrier; sessionID?: typeof SESSION; snapshot?: Snapshot
    initialTotal?: number
    model?: PreRenderFacts["model"]
    /** The served model's API ID Core binds into the facts (default: the model ID). */
    apiModelID?: string
    capacityAuto?: boolean
    toast?: Parameters<typeof assembleIcmV2Driver>[2]["toast"]
    writeFault?: "throw" | "refuse"; floorFault?: "both" | "commit"
    change?: (config: ReturnType<typeof deepCloneConfig>) => void
    captureWaitMs?: number
    /** Core fake hook budgets (default 2000 ms each) and the floor's late reprojection deadline (default 1500 ms,
     * inside that floor budget; production stops at ICM_FLOOR_REPROJECTION_MS of Core's 100 ms). */
    budgets?: Partial<Record<"preRender" | "project" | "prepared" | "floor" | "lifecycle", number>>
    floorReprojectionMs?: number
    /** Cost fix S2: run the stored-row index (default: ICM_TEST_ROW_INDEX=1). */
    rowIndex?: boolean
    /** CP-ctx-080: Core's `session.refreshInstructions` on the fixture host (default absent, a stock-seam host). */
    refreshSeam?: (input: unknown) => Promise<unknown>
    /** Q-AT: Core's session.note writer, present on a note-aware Core. */
    note?: (input: { sessionID: string; title: string; body: string }) => Promise<unknown>
    /** The ordinary counter registry (default: the legacy counter alone, no qualified route). */
    ordinaryCounters?: Awaited<ReturnType<typeof createOrdinaryCounterRegistry>>
    /** CP-ctx-099: false makes the C0 fake an older host that does not advertise "cache-anchor" (default: it does). */
    cacheAnchor?: false
    /** CP-ctx-094 C-2: route ICM's notices through C0's own inbox (CP-ocp-124), bound to ICM's writer identity, in place
     * of this fixture's stand-in; `promote` is then Core's step boundary. `withdraw` also offers Core's
     * `session.withdrawNotice` (a function receives the real one, for fault injection); absent by default. */
    noticeInbox?: { writer?: { pluginID: string; source: string }
        withdraw?: true | ((input: any, real: (input: any) => Promise<any>) => Promise<unknown>)
        /** Reshape the receipt Core returns (an older host's `{ id }` alone, say). */
        receipt?: (receipt: any) => any
        /** Hold a write's acknowledgement: Core has admitted it, ICM awaits its receipt until the promise settles. */
        acknowledge?: (key: string) => Promise<void> | undefined
        /** Hold a write before Core admits it, until the promise settles. */
        admit?: (key: string) => Promise<void> | undefined }
    /** Hold a row capture's render before it starts (and so before its figure is read) until the promise settles. */
    reconcileGate?: () => Promise<void> | undefined
} = {}) {
    const model = options.model ?? facts().model
    const config = deepCloneConfig(defaultConfig), sid = options.sessionID ?? SESSION
    config.snapshots = "off"
    config.compactionAuto = false
    config.manageNotification = "off"
    config.contextAwareness.mode = options.mode ?? "optimize"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.accumulationInterval = { optimize: 3000, cyclic: 0, compact: 3000 }
    config.contextAwareness.assessmentStepLimit = 3
    config.contextAwareness.thresholds = { advisory: 0, managementPhase: 80, critical: 0 }
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    options.change?.(config)
    const restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    const host = loadA3HostConversion()
    const inputs: any[] = initialInputs().map((input) => input.type === "assistant" ? { ...input, model } : input)
    if (options.initialTotal !== undefined) inputs[3] = { ...inputs[3], tokens: usage(options.initialTotal) }
    // Initial usage is produced only after the real owner enrollment, exactly as
    // later responses are. Pre-existing usage would be an R88 raw-history case.
    const core = createFake(inputs.slice(0, -1).map((input, index) => ({ seq: index + 1, message: decodeRow(input) })),
        { sessionID: sid, snapshot: options.snapshot, ...(options.cacheAnchor === false ? { cacheAnchor: false } : {}),
            budgets: { preRender: 2000, project: 2000, prepared: 2000, floor: 2000, lifecycle: 2000, ...options.budgets } })
    const calls = { view: 0, bodies: 0, allBodies: 0, readings: 0, reconcile: 0, afterFloor: 0 }
    /** Metadata heads (Core views) read inside each applied-call restore-selection preparation. */
    const selectionViews: number[] = []
    const logs: Array<{ level: string; message: string; data: any }> = [], commits: any[] = []
    const logger: any = { forSession: () => logger, savePreparedRequest: async () => {},
        ...Object.fromEntries(["info", "debug", "warn", "error"].map((level) => [level,
            (message: string, data: any) => logs.push({ level, message, data })])) }
    const poison = (batch: any) => ({ ...batch, records: [...batch.records, { id: `invalid_${batch.records[0]?.id}`,
        kind: "replace", field: "tool.output", target: { messageID: "msg_absent", callID: "absent" }, value: "bad" }] })
    // Assembly keeps its own copy of this object (observeHandoverContext spreads it), so redefining a method on
    // `context` after assembly reaches only the services built from it, never the owner. A Core read refusal is
    // injected through this late-bound hook instead, which every holder of the original `view` observes.
    const faults: { view?: ContextDomain["view"] } = {}
    // Q-AW (C0 dc53): one hook failure no longer makes Core's status failing, so status is no longer this fixture's
    // per-call failure witness. Record every owner-hook throw or rejection here instead, by hook. Each hook is looked
    // up at call time, so a test that later replaces a registration hook still reaches Core through this wrapper.
    const hookFailures: Array<{ hook: string; error: string }> = []
    type Registered = Parameters<ContextDomain["register"]>[0]
    const witnessed = (input: Registered): Registered => !input.hooks ? input : { ...input,
        hooks: Object.fromEntries(Object.keys(input.hooks).map((hook) => [hook, (...args: unknown[]) => {
            const fail = (error: unknown): never => { hookFailures.push({ hook, error: String(error) }); throw error }
            try {
                const value = (input.hooks as any)[hook](...args)
                return value && typeof value.then === "function" ? value.then(undefined, fail) : value
            } catch (error) { return fail(error) }
        }])) as unknown as Registered["hooks"] }
    /** Owner-hook throws since `from`, for the named hooks. */
    const failuresSince = (from: number, ...names: string[]) => hookFailures.slice(from).filter((entry) => names.includes(entry.hook))
    const context: ContextDomain = { ...core.domain,
        view: async (...args) => { calls.view++; return (faults.view ?? core.domain.view)(...args) },
        bodies: async (...args) => { calls.bodies++; if (args[1] === undefined) calls.allBodies++; return core.domain.bodies(...args) },
        readings: async (...args) => { calls.readings++; return core.domain.readings(...args) },
        commit: async (...args) => { commits.push(args[1]); return core.domain.commit(...args) },
        register: async (input) => core.domain.register(witnessed(!options.floorFault ? input : { ...input, hooks: {
            ...input.hooks!, floor: async (f) => {
                const offered = await input.hooks!.floor(f)
                return { ...offered, ...(offered.commit ? { commit: poison(offered.commit) } : {}),
                    ...(offered.fallback && options.floorFault === "both" ? { fallback: poison(offered.fallback) } : {}) }
            },
        } })),
    }
    const writes: Array<{ key: string; text: string; row?: string }> = []
    const inbox = new Map<string, { id: string; text: string; promoted: boolean }>()
    const hooks = new Map<string, (event: any) => Promise<void>>()
    let services!: ReturnType<typeof createIcmV2DriverServices>
    let runtime!: NonNullable<Awaited<ReturnType<typeof assembleIcmV2Driver>>>
    const ordinaryCounters = options.ordinaryCounters ?? await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const activation = new Activation()
    const c0Inbox = options.noticeInbox && core.asPlugin(options.noticeInbox.writer ?? ICM_WRITER)
    const withdrawOption = options.noticeInbox?.withdraw
    runtime = (await assembleIcmV2Driver({ context, session: {
        ...(options.refreshSeam ? { refreshInstructions: options.refreshSeam } : {}),
        ...(options.note ? { note: options.note } : {}),
        ...(c0Inbox && withdrawOption ? { withdrawNotice: (input: any) => withdrawOption === true
            ? c0Inbox.withdrawNotice(input) : withdrawOption(input, (value) => c0Inbox.withdrawNotice(value)) } : {}),
        hook: async (name: string, callback: any) => { hooks.set(name, callback); return { async dispose() {} } },
        synthetic: async (input: any) => {
            const key = input.metadata.stored_notice.key
            writes.push({ key, text: input.text, row: runtime?.owner.sessions.get(sid)?.policy?.requestContext.responseID })
            if (options.writeFault === "throw") throw new Error("injected synthetic writer failure")
            if (options.writeFault === "refuse") return { id: "" }
            if (c0Inbox) {
                const admitting = options.noticeInbox!.admit?.(key)
                if (admitting) await admitting
                const receipt = await c0Inbox.synthetic({ sessionID: input.sessionID, text: input.text, metadata: input.metadata })
                const held = options.noticeInbox!.acknowledge?.(key)
                if (held) await held
                return options.noticeInbox!.receipt ? options.noticeInbox!.receipt(receipt) : receipt
            }
            const prior = inbox.get(key)
            if (prior) return { id: prior.id, kind: prior.promoted ? "stored" : "waiting" }
            const item = { id: `msg_a3_notice_${core.drive.snapshot().clock}_${writes.length}`, text: input.text, promoted: false }
            inbox.set(key, item)
            return { id: item.id, kind: "waiting" }
        },
    } as any, model: { transform: async () => ({ async dispose() {} }) } as any,
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))
    })() } as any }, activation, { config, logger, toast: options.toast ?? (async () => {}), isSubagent: async () => false,
        captureWaitMs: options.captureWaitMs,
        services: (getSlot) => {
            services = createIcmV2DriverServices({ context, getSlot, config, logger, ordinaryCounters,
                floorReprojectionMs: options.floorReprojectionMs ?? 1500,
                // Cost fix S2: the stored-row index over a multi-cursor S14 log (default: ICM_TEST_ROW_INDEX=1).
                ...((options.rowIndex ?? rowIndexByDefault()) ? (() => { const log = createS14Log(() => core.drive.snapshot().rows)
                    return { changes: log.changes, changesRevision: log.changesRevision } })()
                    : { changes: createS14Fixture(() => core.drive.snapshot().rows) }),
                applied: (session, plan, revision, restoration) => {
                    if (plan && revision !== undefined) runtime.appliedCalls.applied(session, plan, revision, restoration)
                }, queueDropped: (_session, count) => logger.info("A3 queue dropped", { count }) })
            return { ...services,
                prepareRestoreSelection: async (...args) => {
                    const before = calls.view
                    try { return await services.prepareRestoreSelection(...args) } finally { selectionViews.push(calls.view - before) }
                },
                reconcile: (...args) => {
                    calls.reconcile++
                    const held = options.reconcileGate?.()
                    return held ? held.then(() => services.reconcile(...args)) : services.reconcile(...args)
                },
                renderAfterFloor: (...args) => { calls.afterFloor++; return services.renderAfterFloor(...args) } }
        },
    }))!
    assert.ok(runtime, "real assembly must install; missing assembly cannot pass")
    let carrier = options.carrier ?? "refuse", inputLimit = 1_000_000, usableCapacity = inputLimit, contextWindow = 1_000_000, previous: string | undefined
    const baseFacts = (): PreRenderFacts => ({ ...facts(core.drive.snapshot().revision), sessionID: sid, model,
        apiModelID: options.apiModelID ?? model.id, notices: { requestOnly: carrier, source: "user" },
        capacity: { context: contextWindow, input: inputLimit, output: inputLimit - usableCapacity,
            auto: options.capacityAuto ?? false, buffer: 0, ceiling: usableCapacity } })
    await core.drive.enroll(baseFacts())
    if (!options.snapshot) {
        await core.drive.prepared({ sessionID: sid, assistantMessageID: "msg_reading" as any, attempt: 0,
            revision: core.drive.snapshot().revision, boundary: model, request: { system: [], messages: [], tools: [] } as any })
        core.drive.append({ seq: core.drive.snapshot().clock + 1, message: decodeRow(inputs.at(-1)!) })
        core.drive.reading({ assistantMessageID: "msg_reading" as any, tokens: inputs.at(-1)!.tokens })
        // A genuine forward preparation after publication establishes the API identity too.
        // Otherwise alias:null -> observed API is a legitimate currency-zeroing event, not
        // lost checkpoint growth. This is the same producer path as ordinary later rows.
        const initialReading = (await core.domain.readings(sid, {})).at(-1)!
        await core.drive.preRender({ ...baseFacts(), reading: initialReading })
        await core.drive.prepared({ sessionID: sid, assistantMessageID: "msg_reading" as any, attempt: 0,
            revision: core.drive.snapshot().revision, boundary: model, request: { system: [], messages: [], tools: [] } as any })
    }
    const append = (input: any) => {
        const seq = core.drive.snapshot().clock + 1
        const row = { seq, message: decodeRow({ time: { created: seq * 100 }, ...input }) }
        core.drive.append(row)
        return row
    }
    const promote = () => {
        if (c0Inbox) return core.drive.deliverStepBoundary()
        for (const [key, item] of inbox) if (!item.promoted) {
            append({ id: item.id, type: "synthetic", text: item.text,
                metadata: { stored_notice: { producer: "icm", key, kind: "event" } } })
            item.promoted = true
        }
    }
    const reading = async () => (await core.domain.readings(sid, {})).at(-1)
    const prepare = async (id: string, attempt = 0, extra: {
        promote?: boolean; reading?: Reading | null; finish?: boolean
        mutate?: (request: Omit<LLMRequest, "messages"> & { messages: Message[] }, sources: Map<Message, any>) => void
        preparedIdentity?: { row?: string; attempt?: number }
        /** Extra tools the context event offers, beside ICM's own four, in the hook's name-keyed map shape. */
        eventTools?: Record<string, { description: string; input: Record<string, unknown> }>
        /** Run only the context hook, with no preRender of this request's own (Core can skip the owner's
         *  preparation), and return its event; nothing is projected or prepared. */
        skipPreRender?: boolean
        /** CP-ctx-103 R10: runs after Core's preRender returned (or its budget ended) and before Core renders. */
        afterPreRender?: () => void | Promise<void>
        /** CP-ctx-103 R10, Core's order: project and prepared carry the revision Core rendered at, not a later head
         *  (native `acf/context/prepare.ts:121-133`), so an owner write that lands after the render does not move them.
         *  The C0 fake's `drive.project` substitutes its current head (`fake.ts:565`), so this calls the owner's project
         *  hook as native Core's `observe` does, with the rendered revision, under Core's project budget. */
        renderedRevision?: boolean
    } = {}) => {
        if (extra.promote ?? previous !== id) promote()
        previous = id
        const f = { ...baseFacts(), reading: extra.reading === null ? undefined : extra.reading ?? await reading() }
        const failuresBefore = hookFailures.length
        if (!extra.skipPreRender) {
            await core.drive.preRender(f)
            assert.deepEqual(failuresSince(failuresBefore, "preRender"), [], `real C0 preRender failed: ${JSON.stringify(logs.slice(-3))}`)
            assert.equal(core.drive.status().status, "active", `real C0 preRender failed: ${JSON.stringify(logs.slice(-3))}`)
        }
        await extra.afterPreRender?.()
        const renderedAt = core.drive.snapshot().revision
        const presented = core.drive.present({}, model)
        const converted = host.convert(presented.rows.map((row) => row.message), core.drive.snapshot().rows.map((row) => row.message),
            presented.labels, model)
        const peer = { type: "text" as const, text: "Core instructions", metadata: {
            experimental: { instructions: [{ key: "core", text: "Core instructions" }] } } }
        const event: IcmV2ContextEvent = { sessionID: sid, assistantMessageID: id as any, agent: f.agent, model,
            notices: f.notices, tools: { ...Object.fromEntries(["prune", "compress", "extract-distill", "execute-management"]
                .map((name) => [name, { description: name, input: { type: "object" as const } }])), ...(extra.eventTools as any) },
            messages: converted.messages, system: [peer], tail: [] }
        const identities = [...event.messages], before = JSON.stringify(event.messages)
        await hooks.get("context")!(event)
        if (extra.skipPreRender) return { event, f } as unknown as never
        assert.equal(JSON.stringify(event.messages), before, "ICM does not mutate/re-convert the peer's canonical objects")
        event.messages.forEach((message, index) => assert.equal(message, identities[index]))
        assert.equal(event.system[0], peer)
        assert.equal(event.system.length, 2, "actual system prompt appended once")
        if (carrier === "refuse") assert.deepEqual(event.tail, [])
        const final = host.finish([...event.messages, ...event.tail!], presented.labels, converted.sources)
        // `model`: the request's provider, whose metadata key Core's Anthropic lowering reads (CP-ctx-099 R13).
        const request = { system: event.system, messages: final.messages, tools: [], model: { provider: model.providerID } } as unknown as
            Omit<LLMRequest, "messages"> & { messages: Message[] }
        extra.mutate?.(request, final.sources)
        // Core exposes ONLY surviving canonical identities, never a ghost map after another hook.
        const sources = new Map(request.messages.flatMap((message) => {
            const source = final.sources.get(message); return source ? [[message, source] as const] : []
        }))
        const input = { ...f, revision: extra.renderedRevision ? renderedAt : core.drive.snapshot().revision, assistantMessageID: id as any, attempt, request, sources }
        const projectBudget = options.budgets?.project ?? 2000
        const projection = extra.renderedRevision
            ? await Promise.race([Promise.resolve(runtime.owner.registration.hooks.project(input as any)).then((value) => value,
                (error) => { hookFailures.push({ hook: "project", error: String(error) }); return undefined }),
                new Promise<undefined>((done) => setTimeout(done, projectBudget, undefined))])
            : await core.drive.project(input)
        assert.ok(projection, `actual project failed: ${JSON.stringify(logs.slice(-3))}`)
        const preparedInput = { sessionID: sid, assistantMessageID: (extra.preparedIdentity?.row ?? id) as any,
            attempt: extra.preparedIdentity?.attempt ?? attempt, revision: extra.renderedRevision ? renderedAt : core.drive.snapshot().revision,
            boundary: model, request }
        const prepared = extra.finish === false ? undefined : await core.drive.prepared(preparedInput)
        if (extra.finish !== false) assert.ok(prepared)
        assert.deepEqual(failuresSince(failuresBefore, "project", "prepared"), [], `actual prepared failed: ${JSON.stringify(logs.slice(-3))}`)
        assert.equal(core.drive.status().status, "active", `actual prepared failed: ${JSON.stringify(logs.slice(-3))}`)
        return { event, f, request, sources, projection, prepared, preparedInput, labels: presented.labels,
            rows: presented.rows, tail: texts(event.tail!), trace: phaseTrace(runtime.owner.sessions.get(sid)!.policy!) }
    }
    const state = () => services.getState(sid)
    const entry = () => runtime.owner.sessions.get(sid)!
    const invocation = (messageID: string, callID: string) => ({ sessionID: sid, messageID, callID,
        agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
    const toolContext: ManageToolContext = { config, logger, workingDirectory: "", getState: services.getState,
        client: { session: { messages: async () => { throw new Error("A3 forbids the v1 SDK on the actual side") } },
            tui: { showToast: async () => {} } } as any,
        readPolicyView: services.toolBridge.readPolicyView, commitPolicyGraph: services.toolBridge.commitPolicyGraph,
        ...(runtime.staleStatus ? { bindStaleStatus: runtime.staleStatus } : {}) }
    /** Cold fix: publish the lazily built stored-row index through its production path. */
    const primeIndex = () => primeRowIndex(services.rowIndex, sid, (boundary) => core.domain.view(sid, { presented: false, boundary: boundary as never, bodies: true }),
        () => core.domain.bodies(sid, undefined, { presented: false }))
    return { core, context, faults, hookFailures, runtime, services, config, calls, selectionViews, commits, logs, writes, inbox, host, sid, state, entry, activation, primeIndex,
        append, promote, reading, prepare, invocation, toolContext,
        carrier: (value: Carrier) => { carrier = value }, window: (value: number, input = value) => { inputLimit = input; usableCapacity = value }, contextWindow: (value: number) => { contextWindow = value },
        /** Diagnostic metadata only. Public Core facts are sampled independently of
         * the live accounting cache, so a cold-seed omission cannot hide in the latter. */
        async accountingWitness() {
            const view = await core.domain.view(sid, { presented: false, bodies: true, boundary: model })
            const readings = await core.domain.readings(sid, {})
            const slot = runtime.owner.sessions.get(sid), live = slot?.policy, facts = slot?.accounting
            const frame = slot?.policy ? services.accounting.getFrame(sid) : undefined
            const currencies = live?.ordinaryCounterEpoch ? [activeOrdinaryCounter(live).profileId, frame?.counter.kind]
                .filter((kind, index, values) => kind && values.indexOf(kind) === index) as string[] : []
            return structuredClone({
                public: { snapshot: core.drive.snapshot(), readings, view },
                accounting: facts ? { expectedRevision: facts.expectedRevision, presentationRevision: facts.presentationRevision,
                    prunedThrough: facts.prunedThrough, commits: [...facts.commits.values()],
                    credits: currencies.map((counter) => ({ counter,
                        value: creditAfterReading(facts, readings.at(-1), counter) })) } : null,
                policy: live ? { D: live.contextAwareness.lastTokenCount, counter: live.accumulationCounter,
                    anchor: live.accumulationAnchor, needsDerive: live.accumulationNeedsDerive,
                    provenance: live.contextAwareness.lastTokenCountProvenance,
                    heldBaseline: live.contextAwareness.postManagementBaseline,
                    ordinaryIdentity: live.ordinaryReadingIdentity, epoch: live.ordinaryCounterEpoch,
                    acceptedBinding: live.acceptedReadingBinding } : null,
                frame: frame ? { reading: frame.reading, anchorIndex: frame.view.anchorIndex,
                    figure: frame.figure, counter: frame.counter.kind, projection: frame.projection } : null,
            })
        },
        async complete(id: string, total?: number, content: any[] = [{ type: "text", text: "processed" }], extra: any = {}) {
            const prior = core.drive.snapshot().rows.find((row) => row.message.id === id)
            const created = prior ? DateTime.toEpochMillis(prior.message.time.created) : (core.drive.snapshot().clock + 1) * 100
            const input = { id, type: "assistant", agent: "build", model, content, finish: "tool-calls",
                time: { created, completed: Math.max(created + 1, (core.drive.snapshot().clock + 1) * 100 + 1) },
                ...extra, ...(total === undefined ? {} : { tokens: usage(total) }) }
            if (prior) Object.assign(prior.message, decodeRow(input))
            else append(input)
            return input
        },
        async stage(summary = "The primary evidence establishes the needed facts.", target = "msg0001", suffix = "", extra: Record<string, unknown> = {}) {
            const args = { topic: "primary evidence", content: { startId: target, endId: target, summary }, ...extra }
            const id = `msg_stage${suffix}`, call = `call_stage${suffix}`
            await prepare(id) // the invoking row earns real prepared-model provenance before its tool runs
            append({ id, type: "assistant", agent: "build", model,
                time: { created: (core.drive.snapshot().clock + 1) * 100, completed: (core.drive.snapshot().clock + 1) * 100 + 1 },
                content: [tool(call, "staged", "compress", args)], finish: "tool-calls" })
            const result = await createCompressTool(toolContext).execute(args, invocation(id, call))
            assert.equal(state().stagedOps.length, 1, `real staging did not admit work: ${result}`)
            return { args, result, operation: state().stagedOps[0] }
        },
        async execute(suffix = "") {
            const id = `msg_execute${suffix}`, call = `call_execute${suffix}`
            await prepare(id)
            append({ id, type: "assistant", agent: "build", model,
                content: [{ type: "tool", id: call, name: "execute-management",
                    state: { status: "running", input: {}, metadata: {} }, time: { created: (core.drive.snapshot().clock + 1) * 100 } }] })
            return createExecuteTool(toolContext).execute({}, invocation(id, call))
        },
        async floor(step: Awaited<ReturnType<typeof prepare>>, mode: "prepare" | "late" = "prepare") {
            return core.drive.floor({ sessionID: sid, revision: core.drive.snapshot().revision, projected: step.projection.figure,
                tailSeq: eligibleFloorTail(core.drive.snapshot().rows),
                ...(mode === "late" ? { mode, target: step.projection.figure, rejected: { message: "fixture provider rejection" } } : { mode }) })
        },
        close: async () => { try { await runtime.dispose() } finally { restoreBinding() }
            assert.deepEqual(takeLiveWriteViolationsForTests(), [], "no indexed attempt wrote live policy state before publication") },
    }
}

export type A3Fixture = Awaited<ReturnType<typeof createA3Fixture>>
