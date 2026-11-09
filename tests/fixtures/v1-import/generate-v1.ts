// Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T19:14-06:00
// Edited by: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:05-06:00 - S14-S16: v6 sidecars from the pinned v6 writer a69608d2, upgraded by each window pin
// M3d fixtures: synthetic v1 sessions whose ICM sidecars are written by the PINNED canonical v1
// writers. Run (from the ICM root):
//   node --import tsx --import ./tests/xdg-isolate.mjs tests/fixtures/v1-import/generate-v1.ts --write|--check [scenario...]
//
// No real session data: every ID, timestamp and text below is synthetic and fixed.
// Each scenario builds v1 OpenCode storage rows, drives the pin's own management code on the
// messages v1's reader rebuilds from those rows, saves through the pin's own writer, and computes
// its oracle with the pin's own numbering, loader and compression snapshot. The fixture JSON is a
// pure function of (pin code, this file): `--check` regenerates byte-identically.
//
// Needs Git (pinned blobs are the executable code) and the xdg-isolate preload (all sidecar I/O
// lands under the process-owned test XDG root). Never touches a live sidecar or real session.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
    pinnedV1At,
    releasePinnedV1At,
    type PinnedV1AtEngine,
} from "../../instruments/icm3-pinned-v1-at"
import { makePreCutoverOutputSidecar } from "../../output-authority-fixtures"

export const FIXTURE_DIR = dirname(fileURLToPath(import.meta.url))
export const V1_DIR = join(FIXTURE_DIR, "v1")
export const GENERATOR = "tests/fixtures/v1-import/generate-v1.ts"
export const FORMAT = "icm.v1-import-fixture/1"

/** The census's v7 writer shapes (CENSUS.md), plus the historical v3 writer S3/S3b start from. */
export const PINS = {
    d2d3d133: "d2d3d1334ca2cfa86923950e2085732c90e0cb5d",
    "54e39f49": "54e39f494f2f6b59ce1933a9db2274dd296e62db",
    "92e6c4f4": "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e",
    f864e26c: "f864e26c4ef984e808eb0d48c7ca5152a4076bbb",
    /** The pinned v6 producer cp054-source-overlay.mjs runs (CP-ctx-054, the day of the v7 cutover). */
    a69608d2: "a69608d2a80152a20810079a74a2218d81dd64d6",
} as const
export type Pin8 = keyof typeof PINS
export const V7_PINS: Pin8[] = ["d2d3d133", "54e39f49", "92e6c4f4"]
const LATEST: Pin8[] = ["92e6c4f4"]
export const V3_PIN: Pin8 = "f864e26c"
export const V6_PIN: Pin8 = "a69608d2"

export const MODULES = [
    "lib/state/state.ts",
    "lib/config.ts",
    "lib/message-ids.ts",
    "lib/messages/utils.ts",
    "lib/messages/apply-management.ts",
    "lib/messages/inject.ts",
    "lib/state/tool-cache.ts",
    "lib/messages/async-task-return.ts",
    "lib/messages/target-classification.ts",
    "lib/state/utils.ts",
    "lib/messages/sync.ts",
    "lib/tools/prune.ts",
    "lib/tools/distill.ts",
    "lib/tools/compress.ts",
    "lib/tools/execute.ts",
    "lib/state/persistence.ts",
    "lib/state/phase-lifecycle.ts",
    "lib/commands/promote.ts",
    "lib/commands/init-management.ts",
    "lib/state/current-compression.ts",
    "lib/state/compaction-witness.ts",
    "lib/accounting/registry.ts",
    "lib/accounting/legacy-body-counter.ts",
    "lib/logger.ts",
    "lib/messages/active-representation.ts",
    "lib/state/output-authority-candidate-render.ts",
    "tests/ordinary-epoch-fixture.ts",
] as const
/** The v3 writer's own staging/apply/save path (it predates the v7 graph and its fixtures). */
const V3_MODULES = [
    "lib/state/state.ts",
    "lib/config.ts",
    "lib/message-ids.ts",
    "lib/tools/compress.ts",
    "lib/tools/execute.ts",
    "lib/state/persistence.ts",
    "lib/state/phase-lifecycle.ts",
] as const

/** The v6 writer's own staging/promote/apply/save path (its tools fetch, restore and number). */
const V6_MODULES = [
    "lib/state/state.ts",
    "lib/config.ts",
    "lib/message-ids.ts",
    "lib/tools/compress.ts",
    "lib/tools/execute.ts",
    "lib/commands/promote.ts",
    "lib/state/persistence.ts",
    "lib/state/phase-lifecycle.ts",
    "lib/state/migration.ts",
] as const

export const engineFor = (pin8: Pin8) =>
    pinnedV1At(
        PINS[pin8],
        pin8 === V3_PIN ? V3_MODULES : pin8 === V6_PIN ? V6_MODULES : MODULES,
    )

/** The process counter registry exactly as the pin's plugin entry builds it (`index.ts`:
 * `createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })`), one per pin.
 * Its engines are verified against their pinned asset hashes when prepared. */
const registries = new Map<PinnedV1AtEngine, Promise<unknown>>()
export async function newSessionState(v1: PinnedV1AtEngine): Promise<any> {
    if (typeof v1.createOrdinaryCounterRegistry !== "function") return v1.createSessionState()
    let registry = registries.get(v1)
    if (registry === undefined) {
        registry = v1.createOrdinaryCounterRegistry({
            legacyCounter: v1.LEGACY_BODY_COUNTER,
            logger: new v1.Logger(false),
        }) as Promise<unknown>
        registries.set(v1, registry)
    }
    return v1.createSessionState(await registry)
}

// ---------------------------------------------------------------------------------------------
// Deterministic clock. Every pinned call that reads the time (save stamps, application and
// management timestamps) sees the simulated moment of the action it belongs to.
// ---------------------------------------------------------------------------------------------
const RealDate = Date
let clockNow: number | null = null
class FixedDate extends RealDate {
    constructor(...args: any[]) {
        if (args.length === 0) super(clockNow ?? RealDate.now())
        else super(...(args as [any]))
    }
    static now() {
        return clockNow ?? RealDate.now()
    }
}
export function setClock(ms: number) {
    clockNow = ms
    ;(globalThis as any).Date = FixedDate
}
export function releaseClock() {
    clockNow = null
    ;(globalThis as any).Date = RealDate
}

export const silentLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return silentLogger
    },
}

// ---------------------------------------------------------------------------------------------
// v1 storage rows. Shape confirmed from host source (acf-main f92dc8607a):
//   core/src/session/projector.ts messageData/partData strip `id`/`sessionID` (parts also
//   `messageID`) into the `data` column; message time_created = info.time.created.
//   opencode/src/session/message-v2.ts info()/part() rebuild `{...data, id, sessionID}` and
//   `{...data, id, sessionID, messageID}`; messages ordered by (time_created, id), parts by
//   (message_id, id). The v2 importer at a801b90e10 (v1-migration.bun.ts transformSession) decodes
//   the same `{...data, id, sessionID[, messageID]}` against SessionV1 and orders parts by id with
//   localeCompare; every synthetic ID here differs only in fixed-width digits, so both orders agree.
// ---------------------------------------------------------------------------------------------
export interface MessageRow {
    id: string
    session_id: string
    time_created: number
    time_updated: number
    data: string
}
export interface PartRow extends MessageRow {
    message_id: string
}
export interface FixtureSession {
    id: string
    parentID: string | null
    agent: string
    title: string
}
export interface Oracle {
    refs: Record<string, string>
    activeBlockIds: number[]
    omittedMessageIds: string[]
    /** Additive to the brief's contract: call ID -> the active managed form the pin's own
     * `buildManagementActiveView` renders (only calls `activeManagedCallIds` counts as managed).
     * A dead or absent revision leaves its call out. */
    activeManagedOutputs: Record<string, string>
}
export interface V1Fixture {
    format: typeof FORMAT
    scenario: string
    pin: string
    persistedVersion: number | null
    generator: string
    session: FixtureSession
    rows: { message: MessageRow[]; part: PartRow[] }
    sidecar: string | null
    oracle: Oracle & { notes: string }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** v1's reader: messages by (time_created, id); parts by (message_id, id); `{...data, id, ...}`. */
export function rebuildMessages(rows: V1Fixture["rows"]): any[] {
    const byMessage = new Map<string, PartRow[]>()
    for (const row of [...rows.part].sort(
        (a, b) => cmp(a.message_id, b.message_id) || cmp(a.id, b.id),
    )) {
        const list = byMessage.get(row.message_id)
        if (list) list.push(row)
        else byMessage.set(row.message_id, [row])
    }
    return [...rows.message]
        .sort((a, b) => a.time_created - b.time_created || cmp(a.id, b.id))
        .map((row) => ({
            info: { ...JSON.parse(row.data), id: row.id, sessionID: row.session_id },
            parts: (byMessage.get(row.id) ?? []).map((part) => ({
                ...JSON.parse(part.data),
                id: part.id,
                sessionID: part.session_id,
                messageID: part.message_id,
            })),
        }))
}

export interface Identity {
    providerId: string
    modelId: string
    apiModelId: string
}
/** An unregistered route: the pins resolve it to the legacy body counter (S1-S6, S8-S11). */
export const GPT = { providerId: "openai", modelId: "gpt-5.5", apiModelId: "gpt-5.5" }
/** A route the pins register exactly (claudeUtokV5Opus), for S7's modern ordinary epoch. */
export const CLAUDE = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
}
const CWD = "C:/synthetic/v1-import/project"
const T0 = RealDate.UTC(2026, 9, 20, 15, 0, 0) // 2026-10-20T15:00:00Z
const STEP = 60_000

interface StoredMessage {
    id: string
    time_created: number
    time_updated: number
    data: any
    parts: Array<{ id: string; time_created: number; time_updated: number; data: any }>
}
export interface CallRef {
    messageId: string
    partId: string
    callID: string
}

/** A synthetic v1 transcript held as storage rows; `view()` is v1's reader over them. */
export class Transcript {
    readonly messages: StoredMessage[] = []
    private count = 0
    private time: number
    private lastUser: string | null = null
    constructor(
        readonly tag: string,
        readonly session: FixtureSession,
        offset: number,
        readonly identity: Identity,
    ) {
        this.time = T0 + offset
    }
    get now() {
        return this.time
    }
    private nextId() {
        this.count++
        return `msg_v1fx_${this.tag}_${String(this.count).padStart(4, "0")}`
    }
    private find(id: string) {
        const found = this.messages.find((m) => m.id === id)
        assert.ok(found, `synthetic message ${id}`)
        return found
    }
    private addPart(message: StoredMessage, data: any, at = message.time_created) {
        const id = `prt_${message.id.slice(4)}_${String(message.parts.length + 1).padStart(2, "0")}`
        message.parts.push({ id, time_created: at, time_updated: at, data })
        return id
    }
    /** Message number + part index: distinct in the first six characters after `toolu_`. */
    private callId(messageId: string, index: number) {
        return `toolu_${messageId.slice(-4)}${String(index).padStart(2, "0")}${this.tag}v1fx`
    }
    user(
        parts: Array<
            | {
                  text: string
                  synthetic?: boolean
                  ignored?: boolean
                  metadata?: Record<string, unknown>
              }
            | { compaction: true }
        >,
    ) {
        this.time += STEP
        const id = this.nextId()
        const message: StoredMessage = {
            id,
            time_created: this.time,
            time_updated: this.time,
            data: {
                role: "user",
                time: { created: this.time },
                agent: this.session.agent,
                model: { providerID: this.identity.providerId, modelID: this.identity.modelId },
            },
            parts: [],
        }
        this.messages.push(message)
        for (const part of parts) {
            if ("compaction" in part) this.addPart(message, { type: "compaction", auto: false })
            else
                this.addPart(message, {
                    type: "text",
                    text: part.text,
                    ...(part.synthetic ? { synthetic: true } : {}),
                    ...(part.ignored ? { ignored: true } : {}),
                    ...(part.metadata ? { metadata: part.metadata } : {}),
                })
        }
        this.lastUser = id
        return id
    }
    /** IDs of the messages `prompted` wrote, in order. */
    readonly receipts: string[] = []
    /** The user message the host writes for `client.session.prompt({ noReply: true, ... })`
     * (acf-main f92dc8607a prompt.ts createUserMessage): `agent` and `model` (with `variant`
     * inside it) from the body, the host's defaults otherwise; each body part stored as given
     * (resolveUserPart's default branch is `{ ...part, messageID, sessionID }`). The pins'
     * producers send it while one of their own tool calls runs, so it is timed inside that call,
     * before its completion. It becomes the latest user message, which the host's
     * `MessageV2.latest` makes the next assistant message's parent. */
    prompted(body: {
        agent?: string
        model?: { providerID: string; modelID: string }
        variant?: string
        parts: Array<Record<string, unknown>>
    }) {
        let running: { time_created: number } | undefined
        for (const m of this.messages)
            for (const p of m.parts)
                if (p.data.type === "tool" && p.data.state.status === "running") {
                    assert.equal(running, undefined, "one running call sends the message")
                    running = p
                }
        assert.ok(running, "the pin wrote this message while one of its tool calls ran")
        const at = running.time_created + 250
        const id = this.nextId()
        const model = body.model ?? {
            providerID: this.identity.providerId,
            modelID: this.identity.modelId,
        }
        const message: StoredMessage = {
            id,
            time_created: at,
            time_updated: at,
            data: {
                role: "user",
                time: { created: at },
                agent: body.agent ?? this.session.agent,
                model: {
                    providerID: model.providerID,
                    modelID: model.modelID,
                    ...(body.variant ? { variant: body.variant } : {}),
                },
            },
            parts: [],
        }
        this.messages.push(message)
        for (const part of body.parts) this.addPart(message, { ...part }, at)
        this.lastUser = id
        this.receipts.push(id)
        return id
    }
    beginAssistant(options: { summary?: boolean; agent?: string } = {}) {
        this.time += STEP
        const id = this.nextId()
        const agent = options.agent ?? this.session.agent
        const message: StoredMessage = {
            id,
            time_created: this.time,
            time_updated: this.time,
            data: {
                role: "assistant",
                time: { created: this.time },
                parentID: this.lastUser ?? "msg_v1fx_none",
                modelID: this.identity.modelId,
                providerID: this.identity.providerId,
                mode: agent,
                agent,
                path: { cwd: CWD, root: CWD },
                ...(options.summary ? { summary: true } : {}),
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [],
        }
        this.messages.push(message)
        this.addPart(message, { type: "step-start" })
        return id
    }
    text(messageId: string, text: string) {
        const message = this.find(messageId)
        const at = message.time_created + 100 * message.parts.length
        return this.addPart(message, { type: "text", text, time: { start: at, end: at + 50 } }, at)
    }
    /** A tool call in its running state, as v1 holds it while the tool executes. */
    call(messageId: string, tool: string, input: Record<string, unknown>): CallRef {
        const message = this.find(messageId)
        const index = message.parts.length + 1
        const callID = this.callId(messageId, index)
        const at = message.time_created + 1000 * index
        const partId = this.addPart(
            message,
            {
                type: "tool",
                callID,
                tool,
                state: { status: "running", input, time: { start: at } },
            },
            at,
        )
        return { messageId, partId, callID }
    }
    private toolPart(call: CallRef) {
        const part = this.find(call.messageId).parts.find((p) => p.id === call.partId)
        assert.ok(part)
        return part
    }
    complete(
        call: CallRef,
        output: string,
        title?: string,
        metadata: Record<string, unknown> = {},
    ) {
        const part = this.toolPart(call)
        const start = part.data.state.time.start
        part.data.state = {
            status: "completed",
            input: part.data.state.input,
            output,
            title: title ?? part.data.tool,
            metadata,
            time: { start, end: start + 500 },
        }
    }
    fail(call: CallRef, error: string) {
        const part = this.toolPart(call)
        const start = part.data.state.time.start
        part.data.state = {
            status: "error",
            input: part.data.state.input,
            error,
            time: { start, end: start + 500 },
        }
    }
    /** Ordinary completed tool use in one go. */
    tool(
        messageId: string,
        tool: string,
        input: Record<string, unknown>,
        output: string,
        title?: string,
        metadata?: Record<string, unknown>,
    ) {
        const call = this.call(messageId, tool, input)
        this.complete(call, output, title, metadata)
        return call
    }
    finish(messageId: string, input: number, finish = "tool-calls") {
        const message = this.find(messageId)
        const tokens = { input, output: 400, reasoning: 0, cache: { read: 0, write: 0 } }
        const end = message.time_created + 30_000
        this.addPart(message, { type: "step-finish", reason: finish, cost: 0, tokens }, end)
        message.data.time = { created: message.time_created, completed: end }
        message.data.tokens = tokens
        message.data.finish = finish
        message.time_updated = end
    }
    /** v1 revert cleanup deletes a message and its parts from storage. */
    remove(messageId: string) {
        const index = this.messages.findIndex((m) => m.id === messageId)
        assert.ok(index >= 0)
        this.messages.splice(index, 1)
    }
    rows(): V1Fixture["rows"] {
        const ordered = [...this.messages].sort(
            (a, b) => a.time_created - b.time_created || cmp(a.id, b.id),
        )
        return {
            message: ordered.map((m) => ({
                id: m.id,
                session_id: this.session.id,
                time_created: m.time_created,
                time_updated: m.time_updated,
                data: JSON.stringify(m.data),
            })),
            part: ordered.flatMap((m) =>
                [...m.parts]
                    .sort((a, b) => cmp(a.id, b.id))
                    .map((p) => ({
                        id: p.id,
                        message_id: m.id,
                        session_id: this.session.id,
                        time_created: p.time_created,
                        time_updated: p.time_updated,
                        data: JSON.stringify(p.data),
                    })),
            ),
        }
    }
    view(): any[] {
        return rebuildMessages(this.rows())
    }
}

/** v1's transform history: from the latest completed compaction's user message onward
 * (acf-main message-v2.ts filterCompacted, no-tail form), else the whole stored history. */
export function transformHistory(raw: any[]): any[] {
    const completed = new Set<string>()
    for (const m of raw)
        if (m.info.role === "assistant" && m.info.summary && m.info.finish && !m.info.error)
            completed.add(m.info.parentID)
    let start = 0
    raw.forEach((m, index) => {
        if (
            m.info.role === "user" &&
            completed.has(m.info.id) &&
            m.parts.some((p: any) => p.type === "compaction")
        )
            start = index
    })
    return raw.slice(start)
}

// ---------------------------------------------------------------------------------------------
// The pinned production harness (after tests/instruments/icm3-a1-v1.ts nativeV1Harness):
// real tool/command handlers, the transform's own reconstruction order, real currency validators.
// ---------------------------------------------------------------------------------------------
export class Harness {
    state: any
    raw: any[] = []
    config: any
    context: any
    client: any
    private constructor(
        readonly v1: PinnedV1AtEngine,
        readonly t: Transcript,
    ) {}
    /** Failures inside the prompt hook (the pins' `sendIgnoredMessage` catches and logs them). */
    readonly hookErrors: unknown[] = []
    /** `receipts`: keep the pin's own chat-receipt defaults so every staging and execute call's
     * producer writes its report through `client.session.prompt` into the transcript. Without
     * it receipts are off, as every scenario before S12 was generated. */
    static async start(v1: PinnedV1AtEngine, t: Transcript, options: { receipts?: boolean } = {}) {
        const h = new Harness(v1, t)
        v1.__setPhysicalWriteForTests(null)
        h.raw = t.view()
        const state = await newSessionState(v1)
        Object.assign(state, {
            sessionId: t.session.id,
            agentName: t.session.agent,
            isSubAgent: t.session.parentID !== null,
            modelContextLimit: 400_000,
            modelInputLimit: 272_000,
        })
        h.state = state
        setClock(t.now)
        await v1.checkSession(state, silentLogger, transformHistory(h.raw))
        // Enrollment's capacity facts; activation stands for an earlier checkpoint/threshold event.
        Object.assign(state.contextAwareness, {
            activated: true,
            lastTokenCount: 12_000,
            usableCapacity: 250_000,
        })
        const config = structuredClone(v1.defaultConfig)
        if (options.receipts) {
            // The pin's own defaults: detailed reports, delivered in chat (config.ts defaults;
            // notification.ts send*Notification -> sendIgnoredMessage).
            assert.equal(config.manageNotification, "detailed", "pin default manageNotification")
            assert.equal(
                config.manageNotificationType,
                "chat",
                "pin default manageNotificationType",
            )
        } else config.manageNotification = "off"
        config.contextAwareness.stepProtection = 0
        config.stepProtection.enabled = false
        h.config = config
        h.client = {
            session: {
                messages: async () => ({ data: structuredClone(h.t.view()) }),
                prompt: async (input: any) => {
                    if (!options.receipts) return
                    try {
                        assert.equal(input.path.id, t.session.id, "prompt targets this session")
                        assert.equal(input.body.noReply, true, "receipts never ask for a reply")
                        h.t.prompted(input.body)
                    } catch (error) {
                        h.hookErrors.push(error)
                        throw error
                    }
                },
                get: async () => ({ data: { id: t.session.id } }),
            },
            tui: { showToast: async () => {} },
        }
        h.context = {
            client: h.client,
            config,
            logger: silentLogger,
            workingDirectory: CWD,
            getState: () => h.state,
        }
        return h
    }
    /** The transform's reconstruction, in its order, over the transform's history. */
    refresh() {
        const { v1, state, config } = this
        this.raw = transformHistory(this.t.view())
        v1.assignMessageRefs(state, this.raw)
        const compression = v1.deriveCurrentCompressionSnapshot(state, this.raw)
        v1.syncToolCache(state, config, silentLogger, this.raw, compression.view.omittedMessageIds)
        v1.buildToolIdList(state, this.raw, silentLogger, compression.view.omittedMessageIds)
        const regions = v1.buildAsyncRegionContext(state, this.raw, undefined, compression)
        const chronology = v1.stepChronology(state, this.raw, compression.view.omittedMessageIds)
        v1.insertManagementContext(state, config, silentLogger, structuredClone(this.raw), {
            context: regions,
            deliverySteps: chronology.stepAtMessage,
        })
    }
    /** A new assistant request: the transform's compaction check, chat.params, then the
     * accepted latest completed reading (through the pin's own validators). */
    async request(messageId: string) {
        const { v1, state } = this
        const identity = this.t.identity
        setClock(this.t.now)
        await v1.checkSession(state, silentLogger, transformHistory(this.t.view()))
        this.raw = transformHistory(this.t.view())
        // Production ingress prepares the identity's qualified counter at its last async point.
        await state.ordinaryCounters?.prepareFor?.(identity)
        await v1.establishExactOwningCurrency(state, [messageId], identity)
        const reading = v1.selectProviderReading(this.raw)?.message
        if (reading) v1.establishExactAcceptedReading(state, reading, identity)
    }
    openPhase(reason = "init-management") {
        this.state.contextAwareness.managementPhaseActive = true
        this.state.phaseReason ??= reason
        this.refresh()
    }
    /** The transform's ordinary cooldown close (cycle counted only when management applied). */
    closePhase() {
        const { v1, state } = this
        if (typeof v1.closeOrdinaryManagementPhase === "function")
            v1.closeOrdinaryManagementPhase(state)
        else {
            // d2d3d133 inlines the same two steps in inject.ts's cooldown branch.
            if (state.phaseHadManagementTool) state.contextAwareness.managementCycleCount++
            v1.exitManagementPhase(state)
        }
        state.phaseReason = null
    }
    ref(messageId: string): string {
        const ref = this.state.messageRefs.byRawId.get(messageId)
        assert.ok(ref, `numbered ${messageId}`)
        return ref
    }
    /** The compound ref this phase admitted for a call (never constructed by hand). */
    outputRef(callID: string): string {
        for (const [ref, id] of this.state.manageableIdMap) if (id === callID) return ref
        throw new Error(`no admitted compound ref for ${callID}`)
    }
    private toolContext(call: CallRef) {
        return {
            sessionID: this.t.session.id,
            messageID: call.messageId,
            callID: call.callID,
            agent: this.t.session.agent,
            directory: CWD,
            worktree: CWD,
            abort: new AbortController().signal,
            metadata() {},
            ask: async () => {},
        }
    }
    /** Run one staging call inside its assistant message and record its real output. */
    async manage(messageId: string, name: "prune" | "extract-distill" | "compress", args: any) {
        const { v1 } = this
        const call = this.t.call(messageId, name, args)
        const staged = this.state.stagedOps.length
        this.refresh()
        const factory =
            name === "prune"
                ? v1.createPruneTool
                : name === "compress"
                  ? v1.createCompressTool
                  : v1.createDistillTool
        const result = await factory(this.context).execute(args, this.toolContext(call))
        const output = typeof result === "string" ? result : JSON.stringify(result)
        assert.ok(this.state.stagedOps.length > staged, `${name} staged: ${output}`)
        this.t.complete(call, output, name)
        return call
    }
    async executeIn(messageId: string) {
        const call = this.t.call(messageId, "execute-management", {})
        this.refresh()
        const result = await this.v1
            .createExecuteTool(this.context)
            .execute({}, this.toolContext(call))
        const output = typeof result === "string" ? result : JSON.stringify(result)
        assert.equal(this.state.stagedOps.length, 0, `execute applied: ${output}`)
        this.t.complete(call, output, "execute-management")
        return call
    }
    /** `icm-cmd promote` through the pin's own command handler. */
    async promote(refs: string[]) {
        this.refresh()
        const result = await this.v1.handlePromote({
            client: this.client,
            state: this.state,
            config: this.config,
            logger: silentLogger,
            sessionId: this.t.session.id,
            messages: this.raw,
            args: refs,
        })
        assert.equal(result.success, true, result.message)
        return result.message as string
    }
    /** End-of-step flush through the pin's own snapshot + serializer; returns the file text. */
    async save(): Promise<string> {
        const { v1 } = this
        setClock(this.t.now + 45_000)
        const path = v1.getSessionFilePath(this.t.session.id)
        rmSync(path, { force: true })
        assert.equal(
            await v1.saveSessionState(this.state, silentLogger, this.t.view()),
            true,
            "pinned writer saved",
        )
        const text = readFileSync(path, "utf8")
        rmSync(path, { force: true })
        return text
    }
}

// ---------------------------------------------------------------------------------------------
// Oracle: the pin's own numbering, loader + certification and compression snapshot.
// ---------------------------------------------------------------------------------------------
/** Write the sidecar under the test XDG root and restore through the pin's own entry point. */
export async function loadUnderPin(
    v1: PinnedV1AtEngine,
    session: FixtureSession,
    raw: any[],
    sidecar: string | null,
) {
    const path = v1.getSessionFilePath(session.id)
    rmSync(path, { force: true })
    if (sidecar !== null) {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, sidecar, "utf8")
    }
    try {
        const state = await newSessionState(v1)
        await v1.ensureSessionInitialized(state, session.id, silentLogger, structuredClone(raw))
        assert.equal(
            state.persistedStateUnreadable ?? null,
            null,
            "the pin's loader certified the sidecar",
        )
        const after = existsSync(path) ? readFileSync(path, "utf8") : null
        return { state, after }
    } finally {
        rmSync(path, { force: true })
    }
}

function refsOf(v1: PinnedV1AtEngine, raw: any[]): Record<string, string> {
    const numbering = v1.createSessionState()
    const history = transformHistory(raw)
    v1.assignMessageRefs(numbering, history)
    const refs: Record<string, string> = {}
    for (const m of history) refs[m.info.id] = numbering.messageRefs.byRawId.get(m.info.id)
    return refs
}

export async function computeOracle(
    v1: PinnedV1AtEngine,
    session: FixtureSession,
    raw: any[],
    sidecar: string | null,
): Promise<Oracle> {
    const { state } = await loadUnderPin(v1, session, raw, sidecar)
    const snapshot = v1.deriveCurrentCompressionSnapshot(state, raw)
    const order = new Map(raw.map((m, index) => [m.info.id, index]))
    const index = v1.buildRawMessageIndex(raw)
    const table = v1.buildManagementActiveView(state, raw, index.orderedToolCallIds)
    const managed = v1.activeManagedCallIds(table) as Set<string>
    const activeManagedOutputs: Record<string, string> = {}
    for (const callID of index.orderedToolCallIds as string[])
        if (managed.has(callID)) activeManagedOutputs[callID] = table.get(callID).kind
    return {
        refs: refsOf(v1, raw),
        activeBlockIds: [...(snapshot.view.activeBlocks as Map<number, unknown>).keys()].sort(
            (a, b) => a - b,
        ),
        omittedMessageIds: [...(snapshot.view.omittedMessageIds as Set<string>)].sort(
            (a, b) => order.get(a)! - order.get(b)!,
        ),
        activeManagedOutputs,
    }
}

/** The v3 pin has no graph: its loader installs `compressSummaries` and the `manage.messageIds`
 * floor directly, which are its active blocks and omitted messages. */
export async function computeV3Oracle(
    v3: PinnedV1AtEngine,
    session: FixtureSession,
    raw: any[],
    sidecar: string,
): Promise<Oracle> {
    const path = v3.getSessionFilePath(session.id)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, sidecar, "utf8")
    try {
        const state = await newSessionState(v3)
        await v3.ensureSessionInitialized(state, session.id, silentLogger, structuredClone(raw))
        assert.equal(
            state.persistedStateUnreadable ?? null,
            null,
            "the v3 pin's loader read its own sidecar",
        )
        const order = new Map(raw.map((m, index) => [m.info.id, index]))
        // v3 has no active-representation table: its managed outputs are `manage.toolIds`
        // (pruned, including compress-folded calls) and `extractDistillReplacements` keys.
        const activeManagedOutputs: Record<string, string> = {}
        for (const callID of state.manage.toolIds as Set<string>)
            activeManagedOutputs[callID] = "v3-manage-toolIds"
        for (const callID of (state.extractDistillReplacements as Map<string, string>).keys())
            activeManagedOutputs[callID] = "v3-extract-distill"
        return {
            refs: refsOf(v3, raw),
            activeBlockIds: state.compressSummaries
                .map((s: any) => s.blockId)
                .sort((a: number, b: number) => a - b),
            omittedMessageIds: [...(state.manage.messageIds as Set<string>)].sort(
                (a, b) => order.get(a)! - order.get(b)!,
            ),
            activeManagedOutputs,
        }
    } finally {
        rmSync(path, { force: true })
    }
}

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------
interface Built {
    transcript: Transcript
    sidecar: string | null
    notes: string
    /** Set only when a scenario's file is not ordinary pin-writer output (S3b). */
    oracle?: Oracle
}
interface Scenario {
    name: string
    tag: string
    title: string
    pins: Pin8[]
    agent?: string
    parentID?: string
    identity?: Identity
    build(v1: PinnedV1AtEngine, t: Transcript, pin8: Pin8): Promise<Built>
}

const RAW = (label: string, lines = 24) =>
    Array.from(
        { length: lines },
        (_, i) =>
            `${label} line ${String(i + 1).padStart(2, "0")}: synthetic file content for the v1 import fixture.`,
    ).join("\n")
const read = (t: Transcript, messageId: string, name: string) =>
    t.tool(messageId, "read", { filePath: `${CWD}/src/${name}.ts` }, RAW(name), `src/${name}.ts`)

/** The host's replay marker, byte for byte (acf-main f92dc8607a
 * packages/opencode/src/session/content-filter-fallback.ts `REPLAY_KEY` and `replayMarker()`). */
const REPLAY_KEY = "content_filter_replay"
const replayMarker = () => ({
    type: "text" as const,
    text: "",
    synthetic: true,
    ignored: true,
    metadata: { [REPLAY_KEY]: true },
})
/** The first line every pin's chat receipt producer writes (notification.ts: the detailed
 * prune/compress/extract-distill stage reports and the execute report). */
const RECEIPT_TEXT =
    /^(\u25a3 ICM \| Queued (prune|compress|extract-distill) \(|Executed management queue \u2014 )/

/** One assistant turn: request, optional text, ordinary work, step finish. */
async function work(h: Harness, t: Transcript, text: string, reads: string[] = [], input = 12_000) {
    const id = t.beginAssistant()
    await h.request(id)
    t.text(id, text)
    const calls = reads.map((name) => read(t, id, name))
    t.finish(id, input, reads.length > 0 ? "tool-calls" : "stop")
    return { id, calls }
}

/** Stage a plan in one assistant message, then apply it with execute-management in the next. */
async function application(
    h: Harness,
    t: Transcript,
    stage: (messageId: string) => Promise<void>,
    input = 14_000,
    reason?: string,
) {
    const m = t.beginAssistant()
    await h.request(m)
    h.openPhase(reason)
    await stage(m)
    t.finish(m, input)
    const e = t.beginAssistant()
    await h.request(e)
    await h.executeIn(e)
    t.finish(e, input - 1_000)
    h.closePhase()
    return { stagingMessage: m, executeMessage: e }
}

const SCENARIOS: Scenario[] = [
    {
        name: "two-applications",
        tag: "s01",
        title: "S1 two-applications: two execute-management applications in different assistant messages",
        pins: V7_PINS,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: survey the fixture project's modules." }])
            const first = await work(h, t, "Reading the first modules.", ["alpha", "beta"])
            // The retained parent: one output preserved by compound ref, its sibling stubbed by
            // the compress (the compress-induced prune).
            const p = await work(h, t, "Two more reads.", ["gamma", "delta"], 16_000)
            const r = await work(
                h,
                t,
                "Interim notes: alpha and beta are stable; gamma holds the parser.",
                [],
                17_000,
            )
            t.user([{ text: "Consolidate what you have before continuing." }])
            const [keep, sibling] = p.calls
            const a1 = await application(h, t, async (m) => {
                await h.manage(m, "compress", {
                    topic: "Module survey",
                    content: {
                        startId: h.ref(first.id),
                        endId: h.ref(r.id),
                        summary:
                            "Surveyed alpha, beta and delta: stable helpers. gamma (kept below) holds the parser.",
                    },
                    preserve: [h.outputRef(keep.callID)],
                })
            })
            t.user([{ text: "Now inspect the remaining modules." }])
            const w = await work(
                h,
                t,
                "Reading the remaining modules.",
                ["epsilon", "zeta"],
                15_000,
            )
            const [epsilon, zeta] = w.calls
            const a2 = await application(h, t, async (m) => {
                await h.manage(m, "prune", { ids: [h.outputRef(epsilon.callID)] })
                await h.manage(m, "extract-distill", {
                    targets: [
                        {
                            id: h.outputRef(zeta.callID),
                            distillation: "zeta: 24 lines of synthetic helper content.",
                        },
                    ],
                })
            })
            return {
                transcript: t,
                sidecar: await h.save(),
                notes:
                    `Real tools. Application 1 (staged in ${a1.stagingMessage}, executed in ${a1.executeMessage}): exact compress ` +
                    `${first.id}..${r.id} with preserve of ${keep.callID}; its parent ${p.id} is retained and sibling ` +
                    `${sibling.callID} is the compress-induced prune. Application 2 (staged in ${a2.stagingMessage}, executed in ` +
                    `${a2.executeMessage}): prune of ${epsilon.callID} and extract-distill of ${zeta.callID}. Reverting from ` +
                    `${a2.stagingMessage} removes only application 2.`,
            }
        },
    },
    {
        name: "consumed",
        tag: "s02",
        title: "S2 consumed: an exact compress b1 consumed by a later compress.replace, and prune b2",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: compare the two storage layers." }])
            const a = await work(h, t, "Reading layer one.", ["store-one"])
            const b = await work(h, t, "Layer one appends rows; noted.", [], 13_000)
            t.user([{ text: "Then layer two." }])
            const c = await work(h, t, "Reading layer two.", ["store-two"], 15_000)
            const d = await work(h, t, "Layer two batches rows; noted.", [], 16_000)
            t.user([{ text: "Fold both explorations." }])
            const a1 = await application(h, t, async (m) => {
                await h.manage(m, "compress", {
                    topic: "Layer one",
                    content: {
                        startId: h.ref(a.id),
                        endId: h.ref(b.id),
                        summary: "Layer one appends rows one at a time.",
                    },
                })
                await h.manage(m, "compress", {
                    topic: "Layer two",
                    content: {
                        startId: h.ref(c.id),
                        endId: h.ref(d.id),
                        summary: "Layer two batches rows.",
                    },
                })
            })
            t.user([{ text: "Refine the layer-one summary and drop the layer-two block." }])
            const a2 = await application(h, t, async (m) => {
                await h.manage(m, "compress", {
                    topic: "Layer one, refined",
                    content: {
                        startId: "b1",
                        endId: "b1",
                        summary: "Layer one appends single rows; superseded by layer two.",
                    },
                    replace: ["b1"],
                })
                await h.manage(m, "prune", { ids: ["b2"] })
            })
            return {
                transcript: t,
                sidecar: await h.save(),
                notes:
                    `Real tools. Application 1 (executed in ${a1.executeMessage}): exact compresses b1 (${a.id}..${b.id}) and b2 ` +
                    `(${c.id}..${d.id}). Application 2 (executed in ${a2.executeMessage}): compress b1..b1 with replace [b1] ` +
                    `consumes b1 into b3, and prune b2 removes b2. Reverting from ${a2.stagingMessage} restores b1 and b2.`,
            }
        },
    },
    {
        name: "legacy",
        tag: "s03",
        title: "S3 legacy: a pre-v4 (v3) sidecar loaded by the pin's loader and re-saved by the pin's writer",
        pins: V7_PINS,
        async build(v1, t) {
            const { sidecar: v3 } = await legacyV3(t)
            const raw = t.view()
            // The pin's loader converts the v3 file (legacy records + legacy floor) and publishes the
            // conversion; the pin's writer then re-saves the restored state.
            setClock(t.now + 120_000)
            const { state, after } = await loadUnderPin(v1, t.session, raw, v3)
            assert.ok(
                after !== null && JSON.parse(after).persistedVersion === 7,
                "the loader published its v7 conversion",
            )
            const path = v1.getSessionFilePath(t.session.id)
            rmSync(path, { force: true })
            try {
                assert.equal(await v1.saveSessionState(state, silentLogger, raw), true)
                const sidecar = readFileSync(path, "utf8")
                const graph = JSON.parse(sidecar).graph
                assert.ok(
                    graph.records.some((r: any) => r.kind === "legacy-compress"),
                    "legacy-compress records",
                )
                assert.ok(graph.legacyCompressedMessageIds.length > 0, "legacy floor")
                return {
                    transcript: t,
                    sidecar,
                    notes:
                        `The v3 input is S3b's file (real tools at f864e26c). Loaded here through the pin's own loader, which ` +
                        `converted it to legacy-compress records plus legacyCompressedMessageIds and published that conversion; ` +
                        `the sidecar is the pin's writer re-saving the restored state. The v3 floor is non-contiguous: user ` +
                        `message ${t.messages[3].id} is kept between the two folded ranges.`,
                }
            } finally {
                rmSync(path, { force: true })
            }
        },
    },
    {
        name: "legacy-v3-raw",
        tag: "s03",
        title: "S3b legacy-v3-raw: the v3 sidecar itself, for the best-effort path",
        pins: [V3_PIN],
        async build(v3, t) {
            const { sidecar } = await legacyV3(t)
            const raw = t.view()
            setClock(t.now + 120_000)
            return {
                transcript: t,
                sidecar,
                oracle: await computeV3Oracle(v3, t.session, raw, sidecar),
                notes:
                    `Written by the historical v3 writer at f864e26c (persistedVersion 3, the last v3 writer before the ` +
                    `a28a51aa v3->v4 migration), driven by that commit's own compress + execute-management tools: two ` +
                    `compressSummaries anchored at ${t.messages[1].id} and ${t.messages[4].id}, manage.messageIds floor ` +
                    `${[1, 2, 4, 5].map((i) => t.messages[i].id).join(", ")} with user message ${t.messages[3].id} kept ` +
                    `between. The oracle is the v3 pin's own loaded state (compressSummaries/messageIds). Same rows and ` +
                    `session as S3 legacy, whose fixtures carry each v7 pin's conversion of this file.`,
            }
        },
    },
    {
        name: "forms",
        tag: "s04",
        title: "S4 forms: prune (completed, errored, question, edit) and extract-distill of a completed output",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: fix the config loader." }])
            const a = t.beginAssistant()
            await h.request(a)
            t.text(a, "Gathering context.")
            const ordinary = read(t, a, "config")
            const distilled = read(t, a, "loader")
            const errored = t.call(a, "bash", {
                command: "npm run build",
                description: "Build the fixture project",
            })
            t.fail(errored, "Error: synthetic build failure (exit code 2)")
            t.finish(a, 13_000)
            const q = t.beginAssistant()
            await h.request(q)
            const question = t.tool(
                q,
                "question",
                {
                    questions: [
                        {
                            question: "Keep the legacy key?",
                            header: "Legacy key",
                            options: [{ label: "Yes" }, { label: "No" }],
                        },
                    ],
                },
                'User has answered your questions: "Keep the legacy key?"="No". You can now continue with the user\'s answers in mind.',
                "Asked 1 question",
                { answers: [["No"]] },
            )
            t.finish(q, 13_500)
            const e = t.beginAssistant()
            await h.request(e)
            const edit = t.tool(
                e,
                "edit",
                {
                    filePath: `${CWD}/src/config.ts`,
                    oldString: "legacyKey: true",
                    newString: "legacyKey: false",
                },
                "Edit applied successfully.",
                "src/config.ts",
                { diff: "-legacyKey: true\n+legacyKey: false" },
            )
            t.finish(e, 14_000)
            await work(h, t, "The loader now ignores the legacy key.", [], 14_500)
            t.user([{ text: "Tidy up before the next change." }])
            const app = await application(h, t, async (m) => {
                await h.manage(m, "prune", {
                    ids: [ordinary, errored, question, edit].map((c) => h.outputRef(c.callID)),
                })
                await h.manage(m, "extract-distill", {
                    targets: [
                        {
                            id: h.outputRef(distilled.callID),
                            distillation: "loader.ts: reads config, then applies defaults.",
                        },
                    ],
                })
            })
            return {
                transcript: t,
                sidecar: await h.save(),
                notes:
                    `Real tools, one application (executed in ${app.executeMessage}): prune of a completed read ` +
                    `${ordinary.callID}, an errored bash ${errored.callID} (input scrub), a completed question ${question.callID} ` +
                    `and a completed edit ${edit.callID}; extract-distill of the completed read ${distilled.callID}.`,
            }
        },
    },
    {
        name: "region",
        tag: "s05",
        title: "S5 region: an async Task callback whose result region is extract-distilled",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            const child = "ses_v1fx_s05child"
            t.user([{ text: "Synthetic task: audit the fixture project in the background." }])
            const launch = t.beginAssistant()
            await h.request(launch)
            t.text(launch, "Launching a background audit.")
            // Pinned producer form (tests/instruments/icm3-a1-v1.ts nativeForm, 9d75c7495e task.ts
            // backgroundResult): the launch returns the running envelope with background metadata.
            const task = t.tool(
                launch,
                "task",
                {
                    description: "Background audit",
                    prompt: "Audit the synthetic project.",
                    subagent_type: "explore",
                },
                `<task id="${child}" state="running">\n<summary>Async task started</summary>\n<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
                "Background audit",
                { sessionId: child, jobId: child, parentSessionId: t.session.id, background: true },
            )
            t.finish(launch, 12_500)
            await work(h, t, "While the audit runs, I will wait.", [], 12_800)
            const body = Array.from(
                { length: 12 },
                (_, i) => `Finding ${i + 1}: synthetic audit observation.`,
            ).join("\n")
            const callback = t.user([
                {
                    text: `<task id="${child}" state="completed">\n<task_result>\n${body}\n</task_result>\n</task>`,
                    synthetic: true,
                },
            ])
            await work(h, t, "The audit returned twelve findings.", [], 14_000)
            const app = await application(h, t, async (m) => {
                await h.manage(m, "extract-distill", {
                    targets: [
                        {
                            id: `${h.ref(callback)}-task_result`,
                            distillation: "Audit: twelve synthetic observations, none blocking.",
                        },
                    ],
                })
            })
            return {
                transcript: t,
                sidecar: await h.save(),
                notes:
                    `Real tools. Launch ${task.callID} in ${launch} (background task, child ${child}); callback user message ` +
                    `${callback} (one synthetic text part, completed envelope). Application (executed in ${app.executeMessage}): ` +
                    `extract-distill of the callback's task_result region (a region revision with its witness in session.manage).`,
            }
        },
    },
    {
        name: "user-shapes",
        tag: "s06",
        title: "S6 user-shapes: mixed ordinary+synthetic, synthetic-only and ignored-only user messages, and a compress over the mixed one",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: summarize the attached notes." }])
            const a = await work(h, t, "Reading the notes file.", ["notes"])
            const mixed = t.user([
                { text: "Also consider this follow-up." },
                {
                    text: "<system-reminder>Synthetic reminder text appended by the host.</system-reminder>",
                    synthetic: true,
                },
            ])
            const b = await work(h, t, "Noted the follow-up.", [], 13_000)
            const syntheticOnly = t.user([
                { text: "Synthetic continuation prompt inserted by the host.", synthetic: true },
            ])
            const c = await work(h, t, "Continuing.", [], 13_500)
            const ignoredOnly = t.user([{ text: "Ignored operator note.", ignored: true }])
            await work(h, t, "Acknowledged.", [], 14_000)
            t.user([{ text: "Fold the notes discussion." }])
            const app = await application(h, t, async (m) => {
                // `icm-cmd promote` runs from a Bash call; its result is that call's output.
                const promote = t.call(m, "bash", {
                    command: `icm-cmd promote ${h.ref(mixed)}`,
                    description: "Promote the follow-up message",
                })
                t.complete(
                    promote,
                    await h.promote([h.ref(mixed)]),
                    "Promote the follow-up message",
                )
                await h.manage(m, "compress", {
                    topic: "Notes discussion",
                    content: {
                        startId: h.ref(a.id),
                        endId: h.ref(c.id),
                        summary:
                            "Read the notes, took the follow-up and the host continuation into account.",
                    },
                })
            })
            return {
                transcript: t,
                sidecar: await h.save(),
                notes:
                    `Real tools. ${mixed}: ordinary + synthetic text parts; ${syntheticOnly}: synthetic-only; ${ignoredOnly}: ` +
                    `ignored-only. The protected user message ${mixed} was promoted through the pin's promote command, then an ` +
                    `exact compress ${a.id}..${c.id} (executed in ${app.executeMessage}) covers it, ${b.id} and ${syntheticOnly}.`,
            }
        },
    },
    {
        name: "state",
        tag: "s07",
        title: "S7 state: populated K-8 inputs",
        pins: V7_PINS,
        identity: CLAUDE,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: long session with several management cycles." }])
            const a = await work(h, t, "Reading the first modules.", ["one", "two"], 150_000)
            // An earlier capacity-threshold cycle: the real execute path records capacity evidence.
            h.state.contextAwareness.lastTokenCount = 236_000
            const cap = await application(
                h,
                t,
                async (m) => {
                    await h.manage(m, "prune", { ids: [h.outputRef(a.calls[0].callID)] })
                },
                236_000,
                "capacity-threshold",
            )
            // Constructed process facts (no real checkpoint/notice runs in this harness): two
            // assessment checkpoints so far, the reset notice shown once, and the accumulation
            // counter the anchor is saved against.
            h.state.checkpointEpoch = 2
            h.state.resetNoticeShown = true
            h.state.contextAwareness.lastTokenCount = 118_000
            h.state.accumulationAnchor = 90_000
            h.state.accumulationCounter = 28_000
            h.state.accumulationNeedsDerive = false
            const b = await work(h, t, "More modules.", ["three", "four"], 118_000)
            // init-management through the pin's own command handler, invoked from a Bash call.
            const inv = t.beginAssistant()
            await h.request(inv)
            const bash = t.call(inv, "bash", {
                command: "icm-cmd init-management",
                description: "Enter management",
            })
            h.refresh()
            const init = await v1.handleInitManagement({
                client: h.client,
                state: h.state,
                config: h.config,
                logger: silentLogger,
                sessionId: t.session.id,
                messages: h.raw,
                invoker: {
                    kind: "tool-call",
                    messageId: inv,
                    partId: bash.partId,
                    callId: bash.callID,
                },
            })
            assert.equal(init.success, true, init.message)
            t.complete(bash, init.message, "Enter management")
            t.finish(inv, 118_500)
            const app = await application(
                h,
                t,
                async (m) => {
                    await h.manage(m, "prune", { ids: [h.outputRef(b.calls[0].callID)] })
                },
                119_000,
            )
            const s = h.state
            assert.ok(
                s.initControlRecord && s.initManagementUsedThisEpoch,
                "current-epoch init control record",
            )
            assert.ok(s.capacityManagementOccurred, "capacity evidence from the real execute path")
            const sidecar = await h.save()
            // Every populated K-8 input must survive the pin's own restore rules.
            const { state: restored } = await loadUnderPin(v1, t.session, t.view(), sidecar)
            assert.ok(restored.contextAwareness.activated)
            assert.equal(restored.checkpointEpoch, 2)
            assert.equal(restored.initManagementUsedThisEpoch, true)
            assert.equal(
                restored.initControlRecord?.checkpointEpoch,
                2,
                "current-epoch record kept (phase closed: no R4 repair)",
            )
            assert.ok(restored.contextAwareness.managementCycleCount >= 2)
            assert.equal(restored.capacityManagementOccurred, true)
            assert.equal(restored.resetNoticeShown, true)
            assert.ok(restored.acceptedReadingBinding, "binding validated")
            assert.ok(
                restored.ordinaryCounterEpoch,
                "modern epoch restored with its resolvable counter",
            )
            assert.ok(
                restored.accumulationAnchor !== undefined && restored.accumulationNeedsDerive,
                "anchor restored",
            )
            assert.ok(restored.stats.epochTotals, "stats epoch totals")
            return {
                transcript: t,
                sidecar,
                notes:
                    `Claude-opus-5 exact identity (registered body counter), so the binding carries a modern ordinary epoch. ` +
                    `Real paths: a capacity-threshold application (executed in ${cap.executeMessage}) sets ` +
                    `capacityManagementOccurred; ${bash.callID} in ${inv} runs the pin's init-management handler, which ` +
                    `saves the latch and the current-epoch initControlRecord; a second application (executed in ` +
                    `${app.executeMessage}); ordinary phase closes count managementCycleCount. Constructed process facts: ` +
                    `checkpointEpoch 2, resetNoticeShown, accumulationAnchor 90000 with counter 28000 at count 118000 ` +
                    `(the pin's writer saves the effective anchor).`,
            }
        },
    },
    {
        name: "compaction",
        tag: "s08",
        title: "S8 compaction: a processed completed compaction pair with later records, including a compress starting at the summary",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: a long investigation." }])
            await work(h, t, "Reading the early modules.", ["early-one", "early-two"], 40_000)
            await work(h, t, "Early findings recorded.", [], 41_000)
            // A completed native compaction pair (manual /compact): user message carrying the
            // compaction part, then the finished summary assistant.
            const marker = t.user([{ compaction: true }])
            const summary = t.beginAssistant({ summary: true, agent: "compaction" })
            t.text(
                summary,
                "Summary of the early investigation: early-one and early-two define the fixture's base types.",
            )
            t.finish(summary, 41_500, "stop")
            t.user([{ text: "Continue from the summary." }])
            const later = await work(h, t, "Reading the later modules.", ["late-one"], 9_000)
            const notes = await work(h, t, "Late findings recorded.", [], 9_500)
            t.user([{ text: "Fold the post-compaction work." }])
            const app = await application(
                h,
                t,
                async (m) => {
                    await h.manage(m, "compress", {
                        topic: "Post-compaction work",
                        content: {
                            startId: h.ref(summary),
                            endId: h.ref(notes.id),
                            summary:
                                "From the summary: base types; then late-one read and its findings recorded.",
                        },
                    })
                },
                10_000,
            )
            void later
            const sidecar = await h.save()
            // The pin's restore must decide this compaction already processed (R3): a seeded
            // lastCompaction, so the next checkSession does not reset the saved records.
            const loaded = await loadUnderPin(v1, t.session, t.view(), sidecar)
            assert.ok(loaded.state.lastCompaction > 0, "restore decided the compaction processed")
            return {
                transcript: t,
                sidecar,
                notes:
                    `Real tools. Completed compaction pair ${marker} (compaction part) + ${summary} (summary, finished). ` +
                    `The harness ran the pin's checkSession, which reset ICM at the compaction; the application (executed in ` +
                    `${app.executeMessage}) is post-compaction, so the pin's restore decides the compaction processed. Exact ` +
                    `compress ${summary}..${notes.id} starts at the summary message. refs are over v1's transform history, ` +
                    `which starts at ${marker}.`,
            }
        },
    },
    {
        name: "dead-record",
        tag: "s09",
        title: "S9 dead-record: an application whose execute message was removed after the save",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: clean up the fixture project." }])
            const a = await work(h, t, "Reading.", ["cleanup-one", "cleanup-two"])
            const a1 = await application(h, t, async (m) => {
                await h.manage(m, "prune", { ids: [h.outputRef(a.calls[0].callID)] })
            })
            const a2 = await application(
                h,
                t,
                async (m) => {
                    await h.manage(m, "prune", { ids: [h.outputRef(a.calls[1].callID)] })
                },
                13_000,
            )
            const sidecar = await h.save()
            // v1 revert to the last message: the execute message (the latest one) is deleted from
            // storage; the sidecar keeps the record whose commit it names.
            t.remove(a2.executeMessage)
            return {
                transcript: t,
                sidecar,
                notes:
                    `Real tools. Application 1 (executed in ${a1.executeMessage}) survives. Application 2 (staged in ` +
                    `${a2.stagingMessage}, executed in ${a2.executeMessage}) was saved, then its execute message was removed ` +
                    `from storage (v1 revert of the latest message); its prune of ${a.calls[1].callID} is a dead record under ` +
                    `the pin's commit-survival rule and the output shows raw.`,
            }
        },
    },
    {
        name: "child",
        tag: "s10",
        title: "S10 child: a subagent session with one ordinary application",
        pins: LATEST,
        agent: "explore",
        parentID: "ses_v1fx_s10parent",
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Explore the fixture project's test layout and report back." }])
            const a = await work(h, t, "Listing and reading tests.", ["test-helpers", "test-main"])
            const app = await application(h, t, async (m) => {
                await h.manage(m, "prune", { ids: [h.outputRef(a.calls[0].callID)] })
            })
            await work(h, t, "Report: the tests share one helper module.", [], 12_500)
            return {
                transcript: t,
                sidecar: await h.save(),
                notes: `Real tools. Subagent session (parentID set, agent explore); prune of ${a.calls[0].callID} executed in ${app.executeMessage}.`,
            }
        },
    },
    {
        name: "no-sidecar",
        tag: "s11",
        title: "S11 no-sidecar: an ordinary session ICM never saved state for",
        pins: LATEST,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: a short question." }])
            await work(h, t, "Reading.", ["short"])
            t.user([{ text: "Thanks." }])
            await work(h, t, "Done.", [], 12_200)
            return { transcript: t, sidecar: null, notes: "No sidecar file exists; labels only." }
        },
    },
    {
        name: "receipts",
        tag: "s12",
        title: "S12 receipts: the pin's own chat receipts inside a compress range and at the session tail",
        pins: V7_PINS,
        async build(v1, t) {
            const h = await Harness.start(v1, t, { receipts: true })
            const since = (from: number) => t.receipts.slice(from)
            t.user([{ text: "Synthetic task: audit the receipt modules." }])
            const a = await work(h, t, "Reading the first modules.", ["recv-one", "recv-two"])
            const b = await work(h, t, "recv-one parses; recv-two formats.", [], 13_000)
            let mark = t.receipts.length
            const a1 = await application(h, t, async (m) => {
                await h.manage(m, "prune", { ids: [h.outputRef(a.calls[0].callID)] })
            })
            const r1 = since(mark)
            const c = await work(h, t, "Reading the next module.", ["recv-three"], 14_000)
            const d = await work(h, t, "recv-three dispatches.", [], 14_500)
            t.user([{ text: "Fold the audit so far." }])
            mark = t.receipts.length
            const a2 = await application(
                h,
                t,
                async (m) => {
                    await h.manage(m, "compress", {
                        topic: "Receipt audit",
                        content: {
                            startId: h.ref(a.id),
                            endId: h.ref(d.id),
                            summary:
                                "recv-one parses, recv-two formats (its read pruned), recv-three dispatches.",
                        },
                    })
                },
                15_000,
            )
            const r2 = since(mark)
            // A replayed turn: ordinary text beside the host's empty replay marker part.
            const mixed = t.user([{ text: "Continue with the remaining modules." }, replayMarker()])
            const e = await work(h, t, "Reading the last modules.", ["recv-four", "recv-five"])
            mark = t.receipts.length
            const a3 = await application(
                h,
                t,
                async (m) => {
                    await h.manage(m, "extract-distill", {
                        targets: [
                            {
                                id: h.outputRef(e.calls[0].callID),
                                distillation: "recv-four: 24 lines of synthetic receipt helpers.",
                            },
                        ],
                    })
                },
                13_000,
            )
            const r3 = since(mark)
            assert.deepEqual(h.hookErrors, [], "every receipt reached the transcript")
            const raw = t.view()
            const byId = new Map(raw.map((m) => [m.info.id, m]))
            // Each application: its staging call's report, then its execute report.
            for (const [label, ids] of [
                ["application 1", r1],
                ["application 2", r2],
                ["application 3", r3],
            ] as const) {
                assert.equal(ids.length, 2, `${label}: stage + execute receipts`)
                assert.match(byId.get(ids[0])!.parts[0].text, /^\u25a3 ICM \| Queued /)
                assert.match(byId.get(ids[1])!.parts[0].text, /^Executed management queue /)
            }
            for (const id of t.receipts) {
                const m = byId.get(id)!
                assert.equal(m.info.role, "user", `${id} is a user message`)
                assert.equal(m.parts.length, 1, `${id} is standalone: one part`)
                const { type, text, ignored, ...rest } = m.parts[0]
                assert.deepEqual(
                    { type, ignored, rest: Object.keys(rest).sort() },
                    { type: "text", ignored: true, rest: ["id", "messageID", "sessionID"] },
                    `${id}: one ignored text part, nothing else`,
                )
                assert.match(text, RECEIPT_TEXT, `${id}: producer-written text`)
            }
            const sidecar = await h.save()
            const record = JSON.parse(sidecar).graph.records.find(
                (r: any) => r.kind === "exact-compress" && r.commit.messageId === a2.executeMessage,
            )
            assert.ok(record, "application 2's exact-compress record")
            // Application 1's receipts lie inside application 2's range by position...
            const position = new Map(raw.map((m, index) => [m.info.id, index]))
            const selected: string[] = record.selectedSourceMessageIds
            const [first, last] = [position.get(selected[0])!, position.get(selected.at(-1)!)!]
            const interior = t.receipts.filter(
                (id) => position.get(id)! > first && position.get(id)! < last,
            )
            assert.deepEqual(interior, r1, "application 1's receipts are inside the range")
            for (const id of [a1.stagingMessage, a1.executeMessage])
                assert.ok(record.omittedMessageIds.includes(id), `${id} folded`)
            // ...but never members of its sets: every pin's resolveRange (compress-utils.ts) skips a
            // user message whose parts are all ignored (`isVisibleHostUserMessage`).
            for (const id of t.receipts)
                for (const key of [
                    "selectedSourceMessageIds",
                    "removableMessageIds",
                    "omittedMessageIds",
                    "retainedMessageIds",
                ])
                    assert.ok(!record[key].includes(id), `receipt ${id} is not in ${key}`)
            const rows = t.rows().message
            assert.equal(
                rows.at(-1)!.id,
                r3[1],
                "the last stored row is application 3's execute receipt",
            )
            const replayed = byId
                .get(mixed)!
                .parts.map(({ id, sessionID, messageID, ...data }: any) => data)
            assert.deepEqual(
                replayed,
                [{ type: "text", text: "Continue with the remaining modules." }, replayMarker()],
                "the mixed message keeps both parts",
            )
            return {
                transcript: t,
                sidecar,
                notes:
                    `Real tools; receipts are the pin's own producers (config manageNotification "detailed", ` +
                    `manageNotificationType "chat", the pin defaults) through sendIgnoredMessage -> ` +
                    `client.session.prompt({ noReply: true }), each stored as a standalone user message with the body's ` +
                    `one ignored text part, timed inside the running call and parenting the next assistant message. ` +
                    `Application 1 (prune of ${a.calls[0].callID}; staged in ${a1.stagingMessage}, executed in ` +
                    `${a1.executeMessage}) writes receipts ${r1.join(", ")}. Application 2 (exact compress ${a.id}..${d.id}; ` +
                    `staged in ${a2.stagingMessage}, executed in ${a2.executeMessage}; receipts ${r2.join(", ")}) folds ` +
                    `${b.id}, ${c.id} and application 1's messages; application 1's receipts ${r1.join(", ")} lie inside ` +
                    `that range by position but are in none of its record's sets (selected, removable, omitted, retained): ` +
                    `the pin's resolveRange skips all-ignored user messages (isVisibleHostUserMessage). ${mixed} is a mixed user ` +
                    `message: ordinary text plus the host's replayMarker() part (text "", synthetic, ignored, ` +
                    `metadata.${REPLAY_KEY}); the host itself adds that marker only to a replay with no text part ` +
                    `(compaction.ts), so this text+marker pairing is constructed. Application 3 (extract-distill of ` +
                    `${e.calls[0].callID}; executed in ${a3.executeMessage}) writes ${r3.join(", ")}; the last stored ` +
                    `message is its execute receipt ${r3[1]}.`,
            }
        },
    },
    {
        name: "init-open",
        tag: "s13",
        title: "S13 init-open: init-management's phase still open at the last save (CP-ctx-068 R4)",
        pins: V7_PINS,
        async build(v1, t) {
            const h = await Harness.start(v1, t)
            t.user([{ text: "Synthetic task: review the init path." }])
            const a = await work(h, t, "Reading the init modules.", ["init-one", "init-two"])
            assert.equal(h.state.contextAwareness.managementPhaseActive, false, "phase inactive")
            assert.equal(h.state.initManagementUsedThisEpoch, false, "latch unspent")
            // init-management through the pin's own command handler, invoked from a Bash call.
            const inv = t.beginAssistant()
            await h.request(inv)
            const bash = t.call(inv, "bash", {
                command: "icm-cmd init-management",
                description: "Enter management",
            })
            h.refresh()
            const init = await v1.handleInitManagement({
                client: h.client,
                state: h.state,
                config: h.config,
                logger: silentLogger,
                sessionId: t.session.id,
                messages: h.raw,
                invoker: {
                    kind: "tool-call",
                    messageId: inv,
                    partId: bash.partId,
                    callId: bash.callID,
                },
            })
            assert.equal(init.success, true, init.message)
            t.complete(bash, init.message, "Enter management")
            t.finish(inv, 12_500)
            // A plan staged in the open phase and never executed.
            const m = t.beginAssistant()
            await h.request(m)
            h.refresh() // the open phase's transform admits the compound refs
            const staged = await h.manage(m, "prune", { ids: [h.outputRef(a.calls[0].callID)] })
            t.finish(m, 13_000)
            assert.equal(h.state.contextAwareness.managementPhaseActive, true, "phase still open")
            const sidecar = await h.save()
            const saved = JSON.parse(sidecar).session
            assert.equal(saved.contextAwareness.managementPhaseActive, true, "saved phase open")
            assert.equal(saved.initManagementUsedThisEpoch, true, "saved latch spent")
            assert.equal(
                saved.initControlRecord?.checkpointEpoch,
                saved.checkpointEpoch,
                "saved current-epoch init control record",
            )
            assert.equal(saved.initControlRecord.preCommandInitManagementUsedThisEpoch, false)
            assert.equal(saved.initControlRecord.invoker.callId, bash.callID)
            // The pin's own restore refunds the opportunity the lost phase spent (R4).
            const { state: restored } = await loadUnderPin(v1, t.session, t.view(), sidecar)
            assert.equal(
                restored.contextAwareness.managementPhaseActive,
                false,
                "no phase restored",
            )
            assert.equal(restored.initManagementUsedThisEpoch, false, "R4 refunded the latch")
            assert.equal(restored.initControlRecord, null, "R4 cleared the record")
            return {
                transcript: t,
                sidecar,
                notes:
                    `Real paths: ${bash.callID} in ${inv} runs the pin's init-management handler with the phase inactive ` +
                    `and the latch unspent; ${staged.callID} in ${m} stages a prune that is never executed; the pin's ` +
                    `writer then saves with the phase still open (managementPhaseActive true, latch spent, current-epoch ` +
                    `initControlRecord with preCommandInitManagementUsedThisEpoch false). The pin's restore applies ` +
                    `CP-ctx-068 R4: latch false, record cleared, phase inactive. S7 state is the closed-phase control.`,
            }
        },
    },
    {
        name: "v6-records",
        tag: "s14",
        title: "S14 v6-records: a v6 sidecar (three exact records) loaded by the pin's loader and re-saved by the pin's writer",
        pins: V7_PINS,
        async build(v1, t) {
            const v6 = await historicalV6(t)
            const { sidecar } = await upgradeUnderPin(v1, t, v6.sidecar)
            const records = JSON.parse(sidecar).graph.records
            assert.deepEqual(
                records.map((r: any) => r.kind),
                ["recorded-v6-exact-compress", "recorded-v6-exact-compress", "recorded-v6-exact-compress"],
                "the pin keeps each v6 exact record in its frozen historical form",
            )
            return {
                transcript: t,
                sidecar,
                notes:
                    `The input is a v6 sidecar written by the v6 writer's own compress, promote and execute-management ` +
                    `tools at a69608d2 (the producer cp054-source-overlay.mjs pins). Application 1 (executed in ` +
                    `${v6.app1.executeMessage}) compresses ${v6.a1}..${v6.a4} into b1; ${v6.a3}'s only output ` +
                    `${v6.held.callID} is configured-protected, so v6 leaves that message out of the selection and b1's D ` +
                    `is two runs. Application 2 (executed in ${v6.app2.executeMessage}) replaces b1 inside b2 (b1..b1, D ` +
                    `strictly inside O) and compresses ${v6.w1}..${v6.w2} into b3. The pin's loader upgraded the file to v7, ` +
                    `keeping each record as recorded-v6-exact-compress, and the pin's writer re-saved it.`,
            }
        },
    },
    {
        name: "v6-mixed",
        tag: "s15",
        title: "S15 v6-mixed: S14's v6 history upgraded by the pin, then a current application consuming one v6 block and removing the other",
        pins: V7_PINS,
        async build(v1, t) {
            const v6 = await historicalV6(t)
            const { state } = await upgradeUnderPin(v1, t, v6.sidecar)
            // The session resumes on the pin: its harness over the state the pin's loader restored.
            const h = await Harness.start(v1, t)
            Object.assign(state, {
                agentName: t.session.agent,
                isSubAgent: false,
                modelContextLimit: 400_000,
                modelInputLimit: 272_000,
            })
            Object.assign(state.contextAwareness, {
                activated: true,
                lastTokenCount: 12_000,
                usableCapacity: 250_000,
            })
            h.state = state
            const later = await work(h, t, "cache-two trace: entries carry a version stamp.", ["cache-three"], 13_000)
            t.user([{ text: "Fold the trace into the write-path summary and drop the cache block." }])
            const app = await application(h, t, async (m) => {
                await h.manage(m, "compress", {
                    topic: "Write path, traced",
                    content: {
                        startId: "b3",
                        endId: h.ref(later.id),
                        summary: "(b3)\nCache entries also carry a version stamp.",
                    },
                })
                await h.manage(m, "prune", { ids: ["b2"] })
            })
            const sidecar = await h.save()
            const records = JSON.parse(sidecar).graph.records
            assert.deepEqual(
                records.map((r: any) => r.kind),
                [
                    "recorded-v6-exact-compress",
                    "recorded-v6-exact-compress",
                    "recorded-v6-exact-compress",
                    "exact-compress",
                    "block-removal",
                ],
                "the historical records stay frozen beside the current ones",
            )
            return {
                transcript: t,
                sidecar,
                notes:
                    `S14's v6 history (b1 consumed by b2, b3; real v6 tools at a69608d2), upgraded by the pin's loader and ` +
                    `re-saved; the session then resumed on the pin. Its application (staged in ${app.stagingMessage}, executed ` +
                    `in ${app.executeMessage}) compresses b3..${later.id} carrying (b3) into b4, a current exact record that ` +
                    `consumes the v6 block b3 and inherits its omission, and prunes b2, a current block-removal of the v6 ` +
                    `block b2 (which consumed b1). Reverting from ${app.stagingMessage} restores b2 and b3.`,
            }
        },
    },
    {
        name: "v6-preserve",
        tag: "s16",
        title: "S16 v6-preserve: frozen v6 records with configured-protection and authored-preserve evidence, upgraded by the pin",
        pins: V7_PINS,
        async build(v1, t) {
            const v6 = await historicalV6(t)
            const frozen = await frozenV6Preserve(v6)
            const { sidecar } = await upgradeUnderPin(v1, t, frozen.sidecar)
            const graph = JSON.parse(sidecar).graph
            const [b1, , b3] = graph.records.map((r: any) => r.record)
            assert.deepEqual(b1.preserveEvidence.map((e: any) => e.reason), ["configured-protection"])
            assert.deepEqual(b3.preserveEvidence.map((e: any) => e.reason), ["authored-preserve"])
            assert.equal(graph.historicalOutputPrefix, "recorded-v6")
            return {
                transcript: t,
                sidecar,
                notes:
                    `S14's v6 file (real v6 tools at a69608d2) with b1 and b3 re-stated as frozen bind-contract records the v6 ` +
                    `grammar admits but the pinned producer cannot reach, resealed with the v6 writer's own digest: b1 also ` +
                    `selects ${v6.a3} and retains it on configured-protection evidence for ${v6.held.callID}, inducing a ` +
                    `prune of its sibling ${v6.heldSibling.callID}; b3 retains ${v6.w1} on authored-preserve evidence for ` +
                    `${frozen.w1Read} and removes only ${v6.w2}. The pin's loader upgraded the file to v7 and its writer ` +
                    `re-saved it; the induced prune is a migration-barrier revision.`,
            }
        },
    },
]

/** Load a historical sidecar through the pin's own loader (which publishes its v7 conversion)
 *  and re-save the restored state with the pin's own writer, as S3 does for v3. */
async function upgradeUnderPin(v1: PinnedV1AtEngine, t: Transcript, historical: string) {
    const raw = t.view()
    setClock(t.now + 120_000)
    const { state, after } = await loadUnderPin(v1, t.session, raw, historical)
    assert.ok(
        after !== null && JSON.parse(after).persistedVersion === 7,
        "the loader published its v7 conversion",
    )
    const path = v1.getSessionFilePath(t.session.id)
    rmSync(path, { force: true })
    try {
        assert.equal(await v1.saveSessionState(state, silentLogger, raw), true)
        return { state, sidecar: readFileSync(path, "utf8") }
    } finally {
        rmSync(path, { force: true })
    }
}

/** S3/S3b's shared input: a v3 sidecar produced by the v3 writer's own tools at f864e26c. */
async function legacyV3(t: Transcript): Promise<{ sidecar: string }> {
    const v3 = await engineFor(V3_PIN)
    t.user([{ text: "Synthetic task: map the legacy modules." }])
    const a1 = t.beginAssistant()
    read(t, a1, "legacy-one")
    t.finish(a1, 9_000)
    const a2 = t.beginAssistant()
    t.text(a2, "legacy-one maps ids to rows.")
    t.finish(a2, 9_200, "stop")
    t.user([{ text: "Keep going." }]) // kept between the two folded ranges
    const a3 = t.beginAssistant()
    read(t, a3, "legacy-two")
    t.finish(a3, 10_000)
    const a4 = t.beginAssistant()
    t.text(a4, "legacy-two caches rows.")
    t.finish(a4, 10_200, "stop")
    t.user([{ text: "Fold both explorations." }])
    const m = t.beginAssistant()
    setClock(t.now)
    const state = v3.createSessionState()
    state.sessionId = t.session.id
    state.agentName = t.session.agent
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    const config = structuredClone(v3.defaultConfig)
    config.manageNotification = "off"
    const client = {
        session: { messages: async () => ({ data: t.view() }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
    const context = {
        client,
        config,
        logger: silentLogger,
        workingDirectory: CWD,
        getState: () => state,
    }
    const ctx = (call: CallRef) => ({
        sessionID: t.session.id,
        messageID: call.messageId,
        callID: call.callID,
        agent: t.session.agent,
        directory: CWD,
        worktree: CWD,
        abort: new AbortController().signal,
        metadata() {},
        ask: async () => {},
    })
    v3.assignMessageRefs(state, t.view())
    const ref = (id: string) => state.messageRefs.byRawId.get(id)
    for (const [start, end, summary] of [
        [a1, a2, "legacy-one maps ids to rows."],
        [a3, a4, "legacy-two caches rows."],
    ] as const) {
        const args = {
            topic: "Legacy map",
            content: { startId: ref(start), endId: ref(end), summary },
        }
        const call = t.call(m, "compress", args)
        const out = String(await v3.createCompressTool(context).execute(args, ctx(call)))
        t.complete(call, out, "compress")
    }
    t.finish(m, 11_000)
    const e = t.beginAssistant()
    setClock(t.now)
    const exec = t.call(e, "execute-management", {})
    const out = String(await v3.createExecuteTool(context).execute({}, ctx(exec)))
    t.complete(exec, out, "execute-management")
    t.finish(e, 10_500)
    if (state.phaseHadManagementTool) state.contextAwareness.managementCycleCount++
    v3.exitManagementPhase(state)
    t.user([{ text: "Continue." }])
    const w = t.beginAssistant()
    t.text(w, "Continuing with the mapped modules.")
    t.finish(w, 10_800, "stop")
    // The end-of-step flush through the v3 writer itself.
    setClock(t.now + 45_000)
    const path = v3.getSessionFilePath(t.session.id)
    rmSync(path, { force: true })
    assert.equal(await v3.saveSessionState(state, silentLogger), true, "v3 writer saved")
    const sidecar = readFileSync(path, "utf8")
    rmSync(path, { force: true })
    const parsed = JSON.parse(sidecar)
    assert.equal(parsed.persistedVersion, 3)
    assert.equal(parsed.compressSummaries.length, 2)
    return { sidecar }
}

/** S14/S15's shared input: a v6 sidecar written by the v6 writer's own tools at a69608d2, the
 *  producer `cp054-source-overlay.mjs` pins. Application 1 compresses a1..a4 around a message
 *  whose only output is configured-protected, so v6 leaves it out of the selection (D is two
 *  runs). Application 2 replaces b1 inside b2 (D strictly inside O) and compresses w1..w2 (a
 *  removed message with a tool output) into b3. */
async function historicalV6(t: Transcript) {
    const v6 = await engineFor(V6_PIN)
    t.user([{ text: "Synthetic task: trace the cache layers." }])
    const a1 = t.beginAssistant()
    read(t, a1, "cache-one")
    t.finish(a1, 9_000)
    const a2 = t.beginAssistant()
    t.text(a2, "cache-one evicts entries by age.")
    t.finish(a2, 9_200, "stop")
    const a3 = t.beginAssistant()
    const held = t.tool(
        a3,
        "todowrite",
        { todos: [{ content: "trace cache-two", status: "pending" }] },
        "1 todo pending: trace cache-two",
        "todowrite",
    )
    const heldSibling = read(t, a3, "cache-notes")
    t.finish(a3, 9_400)
    const a4 = t.beginAssistant()
    read(t, a4, "cache-two")
    t.finish(a4, 9_600)
    t.user([{ text: "Fold the cache notes." }])
    const state = v6.createSessionState()
    state.sessionId = t.session.id
    state.agentName = t.session.agent
    state.contextAwareness.activated = true
    const config = structuredClone(v6.defaultConfig)
    config.manageNotification = "off"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.compress.protectedTools = ["todowrite"]
    const client = {
        session: { messages: async () => ({ data: t.view() }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
    const context = { client, config, logger: silentLogger, workingDirectory: CWD, getState: () => state }
    const ctx = (call: CallRef) => ({
        sessionID: t.session.id,
        messageID: call.messageId,
        callID: call.callID,
        agent: t.session.agent,
        directory: CWD,
        worktree: CWD,
        abort: new AbortController().signal,
        metadata() {},
        ask: async () => {},
    })
    const ref = (id: string) => {
        v6.assignMessageRefs(state, t.view())
        const value = state.messageRefs.byRawId.get(id)
        assert.ok(value, `v6 numbered ${id}`)
        return value as string
    }
    const compress = async (m: string, args: any) => {
        const call = t.call(m, "compress", args)
        const out = String(await v6.createCompressTool(context).execute(args, ctx(call)))
        t.complete(call, out, "compress")
        assert.ok(state.stagedOps.length > 0, `v6 compress staged: ${out}`)
    }
    const apply = async (stage: (m: string) => Promise<void>, input: number) => {
        const m = t.beginAssistant()
        setClock(t.now)
        state.contextAwareness.managementPhaseActive = true
        await stage(m)
        t.finish(m, input)
        const e = t.beginAssistant()
        setClock(t.now)
        const exec = t.call(e, "execute-management", {})
        const out = String(await v6.createExecuteTool(context).execute({}, ctx(exec)))
        t.complete(exec, out, "execute-management")
        assert.equal(state.stagedOps.length, 0, `v6 execute applied: ${out}`)
        t.finish(e, input - 500)
        if (state.phaseHadManagementTool) state.contextAwareness.managementCycleCount++
        v6.exitManagementPhase(state)
        return { stagingMessage: m, executeMessage: e }
    }
    const app1 = await apply(async (m) => {
        await compress(m, {
            topic: "Cache layers",
            content: {
                startId: ref(a1),
                endId: ref(a4),
                summary: "cache-one evicts entries by age; cache-two is read next.",
            },
        })
    }, 11_000)
    t.user([{ text: "Now the write path." }])
    const w1 = t.beginAssistant()
    const w1Read = read(t, w1, "write-path")
    t.finish(w1, 10_800)
    const w2 = t.beginAssistant()
    t.text(w2, "Writes go through the journal before the cache.")
    t.finish(w2, 11_000, "stop")
    t.user([{ text: "Tighten the cache summary and fold the write path." }])
    const app2 = await apply(async (m) => {
        setClock(t.now)
        const promoted = await v6.handlePromote({
            client,
            state,
            config,
            logger: silentLogger,
            sessionId: t.session.id,
            messages: t.view(),
            args: ["b1"],
        })
        assert.equal(promoted.success, true, promoted.message)
        await compress(m, {
            topic: "Cache layers, tightened",
            content: { startId: "b1", endId: "b1", summary: "Caches evict by age; cache-two is next." },
            replace: ["b1"],
        })
        await compress(m, {
            topic: "Write path",
            content: { startId: ref(w1), endId: ref(w2), summary: "Writes go through the journal first." },
        })
    }, 12_000)
    t.user([{ text: "Continue." }])
    const z = t.beginAssistant()
    t.text(z, "Continuing with the cache-two trace.")
    t.finish(z, 12_500, "stop")
    setClock(t.now + 45_000)
    const path = v6.getSessionFilePath(t.session.id)
    rmSync(path, { force: true })
    assert.equal(await v6.saveSessionState(state, silentLogger), true, "v6 writer saved")
    const sidecar = readFileSync(path, "utf8")
    rmSync(path, { force: true })
    const parsed = JSON.parse(sidecar)
    assert.equal(parsed.persistedVersion, 6)
    assert.deepEqual(
        parsed.compressJournal.map((r: any) => r.kind),
        ["exact-compress", "exact-compress", "exact-compress"],
    )
    return { sidecar, a1, a2, a3, a4, held, heldSibling, w1, w1Read, w2, z, app1, app2 }
}

/** S16's input: S14's v6 file with two records re-stated in shapes the v6 GRAMMAR admits but the
 *  pinned v6 producer cannot reach (its compound preserve fails, and a protected output keeps its
 *  whole message out of the selection), resealed with the v6 writer's own record digest. A frozen
 *  bind-contract witness like output-authority-historical-v6.test.ts's, not operational history:
 *   - b1 selects a3 and retains it on configured-protection evidence for its held output; v6
 *     induces a prune of the held output's sibling (a compress-induced revision plus the flat
 *     toolIds entry the old writer kept);
 *   - b3 retains w1 on authored-preserve evidence for its read output, removing only w2. */
async function frozenV6Preserve(v6: Awaited<ReturnType<typeof historicalV6>>) {
    const engine = await engineFor(V6_PIN)
    const file = JSON.parse(v6.sidecar)
    const [b1, , b3] = file.compressJournal
    const w1Read = v6.w1Read.callID
    assert.ok((file.manage.toolIds as string[]).includes(w1Read), "the v6 writer's flat state names w1's folded read")
    Object.assign(b1, {
        selectedSourceMessageIds: [v6.a1, v6.a2, v6.a3, v6.a4],
        retainedMessageIds: [v6.a3],
        inducedOutputIds: [v6.heldSibling.callID],
        preserveEvidence: [{ callId: v6.held.callID, parentMessageId: v6.a3, reason: "configured-protection" }],
    })
    b1.recordIntegrityFingerprint = engine.recomputeRecordIntegrity(b1)
    file.manage.revisions[v6.heldSibling.callID] = [
        { source: "compress-induced", representation: { kind: "prune" }, commit: b1.commit, authoredKey: b1.authoredKey },
    ]
    // The old writer's flat folding already lists the held sibling; b3's preserved read is not folded.
    assert.ok((file.manage.toolIds as string[]).includes(v6.heldSibling.callID), "the v6 writer folded the held sibling")
    Object.assign(b3, {
        removableMessageIds: [v6.w2],
        omittedMessageIds: [v6.w2],
        marginallyNewlyOmittedMessageIds: [v6.w2],
        retainedMessageIds: [v6.w1],
        anchorMessageId: v6.w2,
        preserveEvidence: [{ callId: w1Read, parentMessageId: v6.w1, reason: "authored-preserve" }],
    })
    b3.recordIntegrityFingerprint = engine.recomputeRecordIntegrity(b3)
    file.manage.toolIds = makePreCutoverOutputSidecar({
        toolIds: (file.manage.toolIds as string[]).filter((id) => id !== w1Read),
    }).manage!.toolIds
    for (const summary of file.compressSummaries ?? [])
        if (summary.blockId === 3) summary.anchorMessageId = v6.w2
    return { sidecar: JSON.stringify(file, null, 2), w1Read }
}

// ---------------------------------------------------------------------------------------------
// Generation, write and check.
// ---------------------------------------------------------------------------------------------
export const fixtureName = (scenario: string, pin8: Pin8) => `${scenario}.${pin8}.json`
export const SCENARIO_NAMES = SCENARIOS.map((s) => s.name)

export async function generate(only?: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    try {
        for (const scenario of SCENARIOS) {
            if (only && !only.includes(scenario.name)) continue
            for (const pin8 of scenario.pins) {
                const v1 = await engineFor(pin8)
                const session: FixtureSession = {
                    id: `ses_v1fx_${scenario.tag}`,
                    parentID: scenario.parentID ?? null,
                    agent: scenario.agent ?? "build",
                    title: `Synthetic v1 import fixture ${scenario.tag}`,
                }
                const offset = Number(scenario.tag.replace(/\D/g, "")) * 3_600_000
                const t = new Transcript(scenario.tag, session, offset, scenario.identity ?? GPT)
                const built = await scenario.build(v1, t, pin8)
                const rows = built.transcript.rows()
                const raw = rebuildMessages(rows)
                setClock(t.now + 600_000)
                const oracle =
                    built.oracle ?? (await computeOracle(v1, session, raw, built.sidecar))
                const fixture: V1Fixture = {
                    format: FORMAT,
                    scenario: scenario.name,
                    pin: PINS[pin8],
                    persistedVersion:
                        built.sidecar === null
                            ? null
                            : (JSON.parse(built.sidecar).persistedVersion ?? 0),
                    generator: GENERATOR,
                    session,
                    rows,
                    sidecar: built.sidecar,
                    oracle: { ...oracle, notes: `${scenario.title}. ${built.notes}` },
                }
                out.set(fixtureName(scenario.name, pin8), JSON.stringify(fixture, null, 2) + "\n")
            }
        }
    } finally {
        releaseClock()
    }
    return out
}

async function main() {
    const args = process.argv.slice(2)
    const mode = args.includes("--write") ? "write" : args.includes("--check") ? "check" : null
    assert.ok(mode, "usage: generate-v1.ts --write|--check [scenario...]")
    const only = args.filter((arg) => !arg.startsWith("--"))
    const generated = await generate(only.length > 0 ? only : undefined)
    mkdirSync(V1_DIR, { recursive: true })
    let failures = 0
    for (const [name, text] of generated) {
        const path = join(V1_DIR, name)
        if (mode === "write") writeFileSync(path, text, "utf8")
        else if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
            failures++
            console.error(`MISMATCH ${name}`)
        }
    }
    if (mode === "check" && only.length === 0)
        for (const name of readdirSync(V1_DIR))
            if (name.endsWith(".json") && !generated.has(name)) {
                failures++
                console.error(`UNEXPECTED ${name}`)
            }
    console.log(
        `${mode}: ${generated.size} fixture(s)${failures ? `, ${failures} failure(s)` : mode === "check" ? ", all byte-identical" : ""}`,
    )
    releasePinnedV1At()
    if (failures) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)))
    await main()
