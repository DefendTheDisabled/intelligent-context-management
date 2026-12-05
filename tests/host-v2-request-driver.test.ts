import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@opencode/ai/effect"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Logger, flushLogs } from "../lib/logger"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, relative } from "node:path"
import { createSessionState } from "../lib/state/state"
import { setContextCount } from "../lib/state/context-count"
import { beginNoticePreparation, rememberNoticeKey } from "../lib/state/notice-delivery"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import {
    createIcmV2RequestDriver,
    retainNoticeReceiptRows,
    type IcmV2ContextEvent,
} from "../lib/host/v2/request-driver"
import { setHostToolBinding, V1_HOST_BINDING, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { TASK_FOLD_LINE } from "../lib/messages/task-fold-line"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import {
    accumulationAnchorFor,
    createIcmV2State,
    decodeIcmV2State,
    encodeIcmV2State,
} from "../lib/host/v2/state"
import { reconcileIcmV2Phases } from "../lib/host/v2/phases"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"
import type { ContextDomain, OwnerHooks, PreRenderFacts } from "../lib/host/v2/owner-contract"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { facts, fixtureRows, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility"
import { recordAccumulationZeroing } from "../lib/state/accumulation-zeroing"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import type { NoticeLifetime } from "../lib/state/notice-delivery"
import { Activation } from "../lib/host/v2/activation"
import { createActivationWarning } from "../lib/host/v2/operator"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { bindCapacity } from "../lib/host/v2/accounting-facts"
import { encodeSnapshot, snapshotFacts, type SnapshotCapture } from "../lib/host/v2/snapshot-record"
import { createSnapshotPublicationNames } from "../lib/log-paths"

type Prepared = Parameters<OwnerHooks["prepared"]>[0]
type Project = Parameters<OwnerHooks["project"]>[0]
const offered = (...names: string[]): IcmV2ContextEvent["tools"] =>
    Object.fromEntries(
        names.map((name) => [
            name,
            { description: "fixture offer", input: { type: "object" as const } },
        ]),
    )
const allOffered = () => offered("prune", "extract-distill", "compress", "execute-management")

async function harness(
    options: {
        compact?: boolean
        checkpoint?: boolean
        refuseStore?: boolean
        failStore?: boolean
        failCapture?: boolean
        failPrepared?: boolean
        /** Awaited inside accounting.prepared, so the hook does real asynchronous work. */
        preparedWork?: () => Promise<void>
        readingSeq?: number
        /** The policy figure every row reports; `setFigure` moves it between rows. */
        figure?: number
        deferPolicyWrites?: number
        failWarning?: boolean
        warning?: () => Promise<void>
        receiptKind?: "waiting" | "stored"
        floor?: OwnerHooks["floor"]
        sink?: Logger
        policyCore?: Pick<ContextDomain, "view" | "commit">
        /** CP-ctx-081: awaited inside accounting.project, so a test can hold the count unresolved. */
        projectGate?: () => Promise<void>
        /** CP-ctx-081: runs at the end of the fixture's reconcile, before the row capture samples its phase. */
        afterReconcile?: (state: ReturnType<typeof createSessionState>) => void
        /** CP-ctx-089: leave the global mode unset (ICM's own default) instead of optimize/compact. */
        unsetMode?: boolean
        /** CP-ctx-089: the serving model and API model ID of the facts and context events. */
        model?: PreRenderFacts["model"]
        apiModelID?: string
    } = {},
) {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    if (options.unsetMode) delete config.contextAwareness.mode
    else config.contextAwareness.mode = options.compact ? "compact" : "optimize"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.accumulationInterval.optimize = 1000
    config.contextAwareness.accumulationInterval.compact = 1000
    config.contextAwareness.thresholds = { advisory: 0, managementPhase: 80, critical: 0 }
    config.contextAwareness.assessmentStepLimit = 3
    const core = createFake(
        sessionRows((row) => row.seq <= 7),
        { sessionID: SESSION },
    )
    const entry = createIcmV2SessionState() as IcmV2OwnerSession
    entry.policy = createSessionState()
    const state = entry.policy
    const slots = new Map<string, IcmV2OwnerSession>([[SESSION, entry]])
    state.sessionId = SESSION
    const f: PreRenderFacts = {
        ...facts(),
        ...(options.model ? { model: options.model } : {}),
        ...(options.apiModelID === undefined ? {} : { apiModelID: options.apiModelID }),
        capacity: { ...facts().capacity, context: 1_000_000, input: 1_000_000, ceiling: 1_000_000 },
        ...(options.readingSeq === undefined
            ? {}
            : {
                  reading: {
                      assistantMessageID: "msg_anchor",
                      seq: options.readingSeq,
                      tokens: {},
                  } as any,
              }),
    }
    applyEnrollmentContextAwarenessPolicy(state, config.contextAwareness, {
        sessionID: SESSION,
        isSubAgent: false,
        agentName: f.agent,
        modelId: f.model.id,
        variant: undefined,
    })
    state.modelContextLimit = 1_000_000
    state.modelInputLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.accumulationCounter = options.checkpoint ? 1000 : 0
    const base: any = {
        info: {
            id: "msg_user",
            sessionID: SESSION,
            role: "user",
            agent: f.agent,
            model: { providerID: f.model.providerID, modelID: f.model.id },
            time: { created: 1 },
        },
        parts: [
            {
                id: "part_user",
                sessionID: SESSION,
                messageID: "msg_user",
                type: "text",
                text: "work",
            },
        ],
    }
    const logs: Array<{ message: string; data: any }> = []
    const snapshots: unknown[] = []
    /** CP-ctx-081: the frozen capture handed over with each snapshot, parallel to `snapshots`. */
    const snapshotCaptures: SnapshotCapture[] = []
    const log = {
        forSession: () => log,
        debug: (message: string, data: unknown) => { logs.push({ message, data }); options.sink?.forSession(SESSION).debug(message, data) },
        info: (message: string, data: unknown) => logs.push({ message, data }),
        warn: (message: string, data: unknown) => logs.push({ message, data }),
        error: (message: string, data: unknown) => logs.push({ message, data }),
        savePreparedRequest: async (_id: string, request: unknown, capture: SnapshotCapture) => {
            snapshots.push(request)
            snapshotCaptures.push(capture)
        },
    } as unknown as Logger
    const notices = new Map<string, { id: string; text: string; row: string; promoted: boolean }>()
    const droppedLists: string[][] = []
    let noticeSequence = 0
    let captures = 0,
        writes = 0,
        warnings = 0,
        previousRow: string | undefined
    let rejectProjection = false
    let policyWrites = 0
    let figure = options.figure ?? 1000
    let reported: { anchor: number | null } | undefined
    const authority = { getSlot: (id: typeof SESSION) => slots.get(id), active: () => true }
    const persist = createPolicyEventWriter({ ...core.domain, ...options.policyCore }, log, authority)
    const tracked: Promise<void>[] = []
    const appliedCalls = createAppliedCallReconciler({
        core: core.domain,
        config,
        select: recordTestPolicy.select,
        track: (job) => tracked.push(job),
        restored: () => {},
        log: (message, data) => log.debug(message, data),
        warn: (_id, message, data) => log.warn(message, data),
    })
    const driver = createIcmV2RequestDriver({
        config,
        logger: log,
        appliedCalls,
        getSlot: (id) => slots.get(id),
        active: authority.active,
        synthetic: async (input) => {
            writes++
            if (options.failStore) throw new Error("injected store failure")
            if (options.refuseStore) return { id: "" }
            const key = input.metadata.stored_notice.key
            const existing = notices.get(key)
            if (existing) return existing
            const notice = {
                id: `msg_notice_${++noticeSequence}`,
                text: input.text,
                row: slots.get(input.sessionID)!.policy!.requestContext.responseID!,
                promoted: false,
                ...(options.receiptKind ? { kind: options.receiptKind } : {}),
            }
            notices.set(key, notice)
            return notice
        },
        warn: async () => {
            warnings++
            if (options.failWarning) throw new Error("warning delivery failed")
            await options.warning?.()
        },
        reconcile: async (_event, _facts, owned) => {
            const state = owned.policy!
            captures++
            beginNoticePreparation(state, [base], false)
            setContextCount(state, {
                count: figure,
                usagePct: 0.1,
                provenance: "measured",
                basis: { kind: "establish", removalGuard: null },
            })
            const next = reconcileIcmV2Phases(state, config, log, {
                isNewTurn: false,
                freezeOrdinaryDecisions: false,
                resetsAccumulation: false,
            })
            if (options.failCapture) throw new Error("capture failed after the clock")
            // The fixture's counter never grows between rows, so on a row with no zeroing this is
            // the CURRENT figure, not the anchor: only the zeroing row's value may ever be stored.
            const zeroing = reported
            reported = undefined
            options.afterReconcile?.(state)
            return {
                messages: [base],
                accumulationAnchor: zeroing ? zeroing.anchor : accumulationAnchorFor(state, figure),
                accumulationReset: !!zeroing || !!(next?.checkpointFired || next?.capacityEntered),
            }
        },
        accounting: {
            project: async () => {
                if (options.projectGate) await options.projectGate()
                if (rejectProjection) throw new Error("counter failed")
                return { figure: 1000, overTrigger: false }
            },
            floor: options.floor ?? (async () => ({})),
            prepared: async () => {
                if (options.failPrepared) throw new Error("prepared accounting failed")
                await options.preparedWork?.()
            },
        },
        persist: async (...args) => {
            policyWrites++
            if (policyWrites <= (options.deferPolicyWrites ?? 0)) return false
            return persist(...args)
        },
    })
    await core.domain.register({
        owner: "icm",
        api: 1,
        owns: async () => true,
        hooks: { ...driver.hooks, lifecycle: async (event) => {
            if (event.type !== "revert") return
            droppedLists.push([...event.droppedSyntheticIDs])
            for (const [key, notice] of notices) if (event.droppedSyntheticIDs.includes(notice.id as any)) notices.delete(key)
            driver.revert(event)
        } },
    })
    assert.equal(await core.drive.enroll(f), true)
    entry.latestViewRevision = (await core.domain.view(SESSION, { presented: false })).revision
    const run = async (
        row: string,
        input: {
            attempt?: number
            policy?: "allow" | "refuse" | "absent"
            tail?: boolean
            deferPrepared?: boolean
            tools?: IcmV2ContextEvent["tools"]
            /** CP-ctx-089: this request's own API model ID, where it differs from the facts'. */
            apiModelID?: string
            /** CP-ctx-089: this request's serving model and agent, as on a same-row retry after a model switch. */
            model?: PreRenderFacts["model"]
            agent?: string
        } = {},
    ) => {
        if (row !== previousRow) {
            for (const notice of notices.values()) if (notice.row !== row) notice.promoted = true
            previousRow = row
        }
        const policy = input.policy ?? "refuse"
        const currentFacts = {
            ...f,
            revision: (await core.domain.view(SESSION, { presented: false })).revision,
            notices: {
                requestOnly: policy === "absent" ? ("allow" as const) : policy,
                source: "user" as const,
            },
        }
        driver.observeFacts(currentFacts)
        await driver.hooks.preRender(currentFacts)
        const message: Message = {
            id: "msg_user",
            role: "user",
            content: [{ type: "text", text: "work" }],
        }
        const promoted: Message[] = [...notices.values()]
            .filter((notice) => notice.promoted)
            .map((notice) => ({
                id: notice.id,
                role: "user",
                content: [{ type: "text", text: notice.text }],
            }))
        const originalSystem = {
            type: "text" as const,
            text: "Core instructions",
            metadata: {
                experimental: { instructions: [{ key: "core", text: "Core instructions" }] },
            },
        }
        const event: IcmV2ContextEvent = {
            sessionID: SESSION,
            assistantMessageID: row as any,
            agent: (input.agent ?? f.agent) as IcmV2ContextEvent["agent"],
            model: input.model ?? f.model,
            apiModelID: input.apiModelID ?? f.apiModelID,
            tools: input.tools ?? allOffered(),
            messages: [message, ...promoted],
            system: [originalSystem],
            ...(policy === "absent" ? {} : { notices: currentFacts.notices }),
            ...(input.tail === false ? {} : { tail: [] }),
        }
        const beforeMessages = [...event.messages]
        await driver.context(event)
        assert.deepEqual(event.messages, beforeMessages)
        event.messages.forEach((value, index) => assert.equal(value, beforeMessages[index]))
        assert.equal(event.system[0], originalSystem)
        assert.equal(originalSystem.text, originalSystem.metadata.experimental.instructions[0].text)
        const request: any = {
            system: event.system,
            messages: [...event.messages, ...(event.tail ?? [])],
            tools: [],
        }
        const sources = new Map(event.messages.map((value) => [value, { row: value.id as any }]))
        const project: Project = {
            ...currentFacts,
            assistantMessageID: row as any,
            attempt: input.attempt ?? 0,
            request,
            sources,
        }
        const prepared: Prepared = {
            sessionID: SESSION,
            assistantMessageID: row as any,
            attempt: input.attempt ?? 0,
            revision: currentFacts.revision,
            boundary: f.model,
            population: { boundary: 0, skipped: [] },
            intervals: [{ lo: 0, hi: 7 }],
            request,
        }
        if (!input.deferPrepared) {
            await driver.hooks.project(project)
            await driver.hooks.prepared(prepared)
        }
        return { event, request, project, prepared }
    }
    return {
        core,
        driver,
        state,
        entry,
        slots,
        config,
        logs,
        log,
        snapshots,
        snapshotCaptures,
        appliedCalls,
        tracked,
        notices,
        droppedLists,
        run,
        persist,
        authority,
        f,
        counts: () => ({ captures, writes, warnings }),
        policyWrites: () => policyWrites,
        rejectProjection: () => {
            rejectProjection = true
        },
        setFigure: (value: number) => {
            figure = value
        },
        /** The next row's actual zeroing path reports this anchor (a zeroing the kernel fixture
         * cannot repeat while its first checkpoint is still open). */
        reportZeroing: (anchor: number | null) => {
            reported = { anchor }
        },
    }
}

/**
 * This harness has a driver and a slot map but no owner, so it applies owner.setAside's observable effects directly:
 * lifecycle.drop nulls the entry's policy and deletes the slot, and options.forget reaches driver.forget.
 */
const setAside = (h: Pick<Awaited<ReturnType<typeof harness>>, "entry" | "slots" | "driver">) => {
    h.entry.policy = null
    h.slots.delete(SESSION)
    h.driver.forget(SESSION)
}

test("M2b XR5: own late and prepare proposals survive Core's late-only floor outcome without implying acceptance", async () => {
    // CP-ctx-100: the production logger writes under the data home's `opencode/log/icm`, so that is the
    // home this guard must find inside the isolated Temp root.
    assert.ok(process.env.XDG_DATA_HOME, "the reported test command installs xdg-isolate")
    const relativeHome = relative(tmpdir(), process.env.XDG_DATA_HOME!)
    assert.ok(!relativeHome.startsWith("..") && !isAbsolute(relativeHome), "production logger test stays in the existing isolated Temp root")
    const sink = new Logger(true, "off", false)
    const id = (mode: string, kind: string) => `icm_${mode}_${kind}_realistic_record_identifier_12345678901234567890`
    const h = await harness({ sink, floor: async (input) => ({
        commit: { base: input.revision, records: [{ id: id(input.mode, "proposal"), kind: "omit", intervals: [{ lo: 1, hi: 1 }] }], retire: [id(input.mode, "retired")] },
        fallback: { base: input.revision, records: [{ id: id(input.mode, "fallback"), kind: "omit", intervals: [{ lo: 1, hi: 1 }] }], retire: [id(input.mode, "fallback_retired")] },
    }) })
    const a = await h.run("msg_xr5", { deferPrepared: true })
    const before = h.counts()
    await h.driver.hooks.floor({ sessionID: SESSION, revision: 30, projected: 1, tailSeq: 7, mode: "prepare" })
    for (const mode of ["late", "prepare"] as const) {
        const result = await h.driver.hooks.floor({ sessionID: SESSION, revision: 31,
            projected: 9000, tailSeq: 7, ...(mode === "late" ? { mode, target: 5000, rejected: "fixture" } : { mode }) })
        assert.equal(result.commit!.records[0].id, id(mode, "proposal"))
    }
    const coreFloor: NonNullable<Prepared["floor"]> = { mode: "late", accepted: "none", rejected: [{ batch: "commit", rejections: [{ code: "stale-base", detail: "core_rejection_detail_kept_even_when_the_object_exceeds_fifty_characters" }] }] }
    const prepared: Prepared = { ...a.prepared, floor: coreFloor }
    await h.driver.hooks.prepared(prepared)
    const first = h.logs.filter((line) => line.message === "Prepared observed").at(-1)!.data
    const parse = (value: unknown): any => { assert.equal(typeof value, "string"); return JSON.parse(value as string) }
    // R12: the proposals are on the floor's own return line; prepared no longer re-serializes them.
    const own = h.logs.filter((line) => line.message === "ICM floor returned").slice(-2).map((line) => parse(line.data.floorReturn))
    assert.deepEqual(parse(first.floor), coreFloor)
    assert.equal(first.ownFloorReturns, undefined)
    assert.deepEqual(own.map((item: any) => item.mode), ["late", "prepare"])
    assert.deepEqual(own[1].commit?.records, [id("prepare", "proposal")])
    assert.deepEqual(own[1].fallback?.records, [id("prepare", "fallback")])
    assert.deepEqual(h.counts(), before, "debugging does not compose or deliver an overflow directive")
    await h.driver.hooks.prepared({ ...a.prepared, attempt: 1 })
    await h.driver.hooks.floor({ sessionID: SESSION, revision: 32, projected: 1, tailSeq: 7, mode: "prepare" })
    h.driver.forget(SESSION)
    h.slots.clear()
    await h.driver.hooks.prepared({ ...a.prepared, attempt: 2 })
    await h.driver.hooks.floor({ sessionID: SESSION, revision: 33, projected: 1, tailSeq: 7, mode: "prepare" })
    h.driver.dispose()
    await h.driver.hooks.prepared({ ...a.prepared, attempt: 3 })
    assert.ok(h.logs.filter((line) => line.message === "Prepared observed").every((line) => line.data.ownFloorReturns === undefined))
    await flushLogs()
    const scoped = sink.forSession(SESSION) as any
    const text = await readFile(scoped.getLogFilePath(scoped.logDir), "utf8")
    const observed = text.split("\n").find((line) => line.includes("Prepared observed") && line.includes("attempt=0"))!
    assert.ok(observed.includes("core_rejection_detail_kept_even_when_the_object_exceeds_fifty_characters"))
    assert.ok(!observed.includes(id("prepare", "proposal")), "R12: prepared no longer re-serializes ICM's own floor returns")
    const prepareReturned = text.split("\n").find((line) => line.includes("ICM floor returned") && line.includes(id("prepare", "proposal")))!
    assert.ok(prepareReturned.includes(id("prepare", "fallback")))
    assert.ok(prepareReturned.includes(id("prepare", "retired")))
    const returned = text.split("\n").find((line) => line.includes("ICM floor returned") && line.includes(id("late", "proposal")))
    assert.ok(returned?.includes(id("late", "fallback_retired")), "real production formatter/sink retains the complete proposal metadata")
})

test("M2b CP077: the actual reconciler receives current facts and the owned slot before policy", async () => {
    const h = await harness()
    const real = h.appliedCalls.preRender
    let seen: unknown, slot: unknown, before: number | undefined
    h.appliedCalls.preRender = async (facts, entry) => {
        seen = facts
        slot = entry
        before = h.counts().captures
        await real(facts, entry)
    }
    const current = { ...h.f, apiModelID: "current-serving-model" }
    h.driver.observeFacts(current)
    await h.driver.hooks.preRender(current)
    assert.equal(seen, current)
    assert.equal(slot, h.entry)
    assert.equal(before, 0)
    assert.equal(h.appliedCalls.status(SESSION).blocked, false)
    await Promise.all(h.tracked)
})

test("M2b CP077: required restoration finishes before context policy starts", async () => {
    const h = await harness()
    const real = h.appliedCalls.preRender
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>((resolve) => {
        enter = resolve
    })
    const gate = new Promise<void>((resolve) => {
        release = resolve
    })
    h.appliedCalls.preRender = async (...args) => {
        enter()
        await gate
        await real(...args)
    }
    const running = h.run("msg_ordered_restore")
    await entered
    try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(h.counts().captures, 0, "policy cannot price inputs before restoration")
    } finally {
        release()
    }
    await running
    assert.equal(h.counts().captures, 1)
    await Promise.all(h.tracked)
})

test("M2b CP077: the real contained restore defect leaves its input but never vetoes peer work", async () => {
    const h = await harness()
    const view = await h.core.domain.view(SESSION, { presented: false })
    const installed = await h.core.domain.commit(SESSION, {
        base: view.revision,
        author: { kind: "preparation" },
        records: [
            {
                id: "applied_head",
                kind: "replace",
                field: "tool.input",
                target: { messageID: "msg_tools" as any, callID: "c1" },
                value: { path: "head" },
                meta: { v: 1, kind: "applied-call", counter: "fixture-characters", basis: "token" },
            },
        ],
    })
    assert.equal(installed.ok, true)
    h.config.tools.settings.appliedCallPlaceholders = false
    const commit = h.core.domain.commit
    let refusals = 0
    ;(h.core.domain as any).commit = async (id: any, batch: any) => {
        if (batch.retire?.includes("applied_head")) {
            refusals++
            return {
                ok: false,
                rejected: [{ code: "schema", detail: "injected restoration defect" }],
            }
        }
        return commit(id, batch)
    }
    await assert.doesNotReject(h.run("msg_restore_defect"))
    await assert.doesNotReject(h.run("msg_restore_defect", { attempt: 1 }))
    assert.equal(refusals, 1, "blocked work waits for a raising event")
    assert.equal(h.appliedCalls.status(SESSION).blocked, true)
    assert.equal(h.counts().captures, 1)
    assert.equal(
        h.logs.filter((line) => line.message.includes("applied-call write rejected")).length,
        2,
        "the fixture receives both the defect log and operator warning",
    )
    assert.equal(
        (await h.core.domain.view(SESSION, { presented: false })).records.find(
            (record) => record.id === "applied_head",
        )?.retired,
        undefined,
    )
    ;(h.core.domain as any).commit = commit
    h.appliedCalls.invalidate(SESSION, "reconcile")
    await h.run("msg_restore_recovered")
    assert.equal(h.appliedCalls.status(SESSION).blocked, false)
    assert.ok(
        (await h.core.domain.view(SESSION, { presented: false })).records.find(
            (record) => record.id === "applied_head",
        )?.retired,
    )
    await Promise.all(h.tracked)
})

test("CP-103 Revision 8 (review r7 finding 7): a floor's return warns only on its own entry's prepared request", async () => {
    for (const arm of ["control: the same entry", "the entry was replaced while its floor ran"] as const) {
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const h = await harness({ floor: async (input) => {
            await gate
            return { commit: { base: input.revision, records: [{ id: "icm_r8_floor_proposal_record_identifier", kind: "omit", intervals: [{ lo: 1, hi: 1 }] }] } }
        } })
        const a = await h.run("msg_r8_floor", { deferPrepared: true })
        await h.driver.hooks.project(a.project)
        h.entry.policy!.lastOverflowProjection = { outcome: "prevention-failed" } as any
        const before = h.counts().warnings
        // The earlier lifetime's floor proposes a batch; only its completion is late.
        const floor = h.driver.hooks.floor({ sessionID: SESSION, revision: 31, projected: 9000, tailSeq: 7, mode: "prepare" })
        if (arm === "the entry was replaced while its floor ran") {
            setAside(h)
            const successor = createIcmV2SessionState() as IcmV2OwnerSession
            successor.policy = createSessionState()
            successor.policy.sessionId = SESSION
            successor.policy.lastOverflowProjection = { outcome: "prevention-failed" } as any
            h.slots.set(SESSION, successor)
        }
        release()
        assert.ok((await floor).commit, "the floor proposed a batch")
        // Core accepted nothing for the request now being prepared (its own floor proposed nothing).
        await h.driver.hooks.prepared({ ...a.prepared, floor: { mode: "prepare", accepted: "none" } })
        assert.equal(h.counts().warnings - before, arm === "control: the same entry" ? 1 : 0,
            arm === "control: the same entry" ? "control: its own proposal, accepted by nothing, warns" : "the earlier lifetime's return warns no later request")
    }
})

test("CP-103 R10 (review r9 finding 6): a floor's warning is decided once, for the request its entry projected", async () => {
    const arms = ["control: A's floor returns before A's prepared", "A's floor returns after A's prepared, before B projects",
        "A's floor returns after B projected", "A is interrupted: no prepared for A", "a late round pairs with its row's next prepared"] as const
    for (const arm of arms) {
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const h = await harness({ floor: async (input) => {
            await gate
            return { commit: { base: input.revision, records: [{ id: "icm_r10_floor_proposal_record_identifier", kind: "omit", intervals: [{ lo: 1, hi: 1 }] }] } }
        } })
        const failed = () => { h.entry.policy!.lastOverflowProjection = { outcome: "prevention-failed" } as any }
        const a = await h.run("msg_r10_floor_a", { deferPrepared: true })
        await h.driver.hooks.project(a.project)
        failed()
        const before = h.counts().warnings
        const mode = arm.startsWith("a late round") ? "late" as const : "prepare" as const
        // Request A's floor proposes a batch; Core accepted nothing for it (it stopped waiting at its budget, or refused).
        const floor = h.driver.hooks.floor({ sessionID: SESSION, revision: 31, projected: 9000, tailSeq: 7, mode,
            ...(mode === "late" ? { target: 9000, rejected: { message: "prompt is too long" } } : {}) } as any)
        const returned = async () => { release(); assert.ok((await floor).commit, "A's floor proposed a batch") }
        if (arm.startsWith("control")) await returned()
        if (!arm.startsWith("A is interrupted"))
            await h.driver.hooks.prepared({ ...a.prepared, ...(mode === "prepare" ? { floor: { mode, accepted: "none" } } : {}) })
        const atA = h.counts().warnings - before
        if (arm.startsWith("A's floor returns after A's prepared")) await returned()
        const atReturn = h.counts().warnings - before - atA
        if (mode === "late") {
            // Core retries A after its late round; that attempt's prepared reports the late floor's outcome.
            await returned()
            const retry = await h.run("msg_r10_floor_a", { attempt: 1, deferPrepared: true })
            await h.driver.hooks.project(retry.project)
            failed()
            await h.driver.hooks.prepared({ ...retry.prepared, floor: { mode: "late", accepted: "none" } })
            assert.equal(h.counts().warnings - before, 1, `${arm}: the late round's own proposal warns once, at its row's next prepared`)
            continue
        }
        // Request B on the same entry: its own floor proposed nothing, and Core accepted nothing.
        const b = await h.run("msg_r10_floor_b", { deferPrepared: true })
        await h.driver.hooks.project(b.project)
        failed()
        if (arm === "A's floor returns after B projected" || arm.startsWith("A is interrupted")) await returned()
        await h.driver.hooks.prepared({ ...b.prepared, floor: { mode: "prepare", accepted: "none" } })
        const atB = h.counts().warnings - before - atA - atReturn
        const expected = ({
            "control: A's floor returns before A's prepared": [1, 0, 0],
            "A's floor returns after A's prepared, before B projects": [0, 1, 0],
            // DD36: decided at its return only while the projection it would report is still A's.
            "A's floor returns after B projected": [0, 0, 0],
            "A is interrupted: no prepared for A": [0, 0, 0],
        } as Record<string, number[]>)[arm]
        assert.deepEqual([atA, atReturn, atB], expected, `${arm}: warnings at A's prepared, at A's return, at B's prepared`)
    }
})

test("M2b CP077: an unexpected failure and warning rejection are isolated from peer work", async () => {
    for (const synchronous of [true, false]) {
        const activation = new Activation(), failures: unknown[] = []
        const failure = new Error("injected operator send failure")
        // Assembly's actual warning producer contains delivery failures and owns their
        // drain. Inject at send, not an alternate warn that violates that contract.
        const warning = createActivationWarning(activation, () => {
            if (synchronous) throw failure
            return Promise.reject(failure)
        }, (error) => { failures.push(error) })
        const h = await harness({ warning: () => warning({ title: "ICM", message: "AP failure", variant: "warning" }) })
        h.appliedCalls.preRender = async () => { throw new Error("injected selection failure") }
        try {
            await assert.doesNotReject(h.run("msg_unexpected_restore"))
            await activation.dispose()
            assert.equal(h.counts().captures, 1)
            assert.equal(h.counts().warnings, 1)
            assert.deepEqual(failures, [failure])
            assert.ok(h.logs.some((line) => line.message === "ICM applied-call preparation failed; peer work continues"))
        } finally { await activation.dispose() }
    }
})

test("M2b CP077: a slow warning cannot spend the preRender budget", async () => {
    let release!: () => void
    const slow = new Promise<void>((resolve) => { release = resolve })
    const h = await harness({ warning: () => slow })
    h.appliedCalls.preRender = async () => { throw new Error("selection") }
    let done = false
    const run = h.run("msg_slow_warning").then(() => { done = true })
    try {
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(done, true)
    } finally {
        release()
        await run
    }
})

test("M2b receipt: a waiting acknowledgement is not raw-history evidence", async () => {
    const h = await harness({ checkpoint: true })
    await h.run("msg_waiting_ack")
    assert.equal(h.counts().writes, 1)
    assert.equal(h.state.historyHoldsNotice, false)
    assert.equal(h.driver.receipts(SESSION)[0].kind, "unknown")
})

test("M2b offered tools: the current offer survives request-context construction and precedes guidance", async () => {
    const h = await harness()
    h.config.hostPermissions.agentToolPermissions.set(h.f.agent, {
        deny: ["prune", "extract-distill", "compress", "execute-management"],
    })
    const first = await h.run("msg_offer", { tools: offered("prune", "execute-management") })
    assert.equal(resolveManagementCapabilities(h.state, h.config).prune, true)
    assert.equal(resolveManagementCapabilities(h.state, h.config).compress, false)
    assert.equal(resolveManagementCapabilities(h.state, h.config).execute, true)
    assert.equal(first.event.system.length, 2, "a usable offer renders ICM's own system part")
    const retry = await h.run("msg_offer", { tools: {}, attempt: 1 })
    assert.equal(resolveManagementCapabilities(h.state, h.config).anyStageTool, false)
    assert.equal(resolveManagementCapabilities(h.state, h.config).execute, false)
    assert.equal(retry.event.system.length, 1, "an empty offer suppresses unavailable guidance")
    assert.equal(h.counts().captures, 1, "offer observation never recomposes a repeated row")
    await Promise.all(h.tracked)
})

test("M2b row clock: start-snapshot failure plus provider rejection spends one row, not three attempts", async () => {
    const h = await harness({ checkpoint: true })
    const first = await h.run("msg_r1")
    assert.equal(h.state.assessmentStepCounter, 1)
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    // Both failures are after preparation. Core retries this row; it does not
    // promote its waiting notice or give ICM a new response-row clock tick.
    await h.run("msg_r1", { attempt: 1 })
    await h.run("msg_r1", { attempt: 2 })
    assert.deepEqual(h.counts(), { captures: 1, writes: 1, warnings: 0 })
    assert.equal(h.state.assessmentStepCounter, 1)
    assert.ok(
        h.entry.latestViewRevision! > first.prepared.revision,
        "state-only write is not the sent reading revision",
    )
    await h.run("msg_r2")
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_r2")
    assert.equal(h.state.assessmentStepCounter, 1)
    await h.run("msg_r3")
    assert.equal(h.state.assessmentStepCounter, 2)
    await h.run("msg_r4")
    assert.equal(h.state.assessmentCheckpointActive, false)
})

test("M2b row clock: no-output retry then success deduplicates the captured prep key", async () => {
    const h = await harness({ checkpoint: true })
    const a = await h.run("msg_retry")
    const b = await h.run("msg_retry", { attempt: 1 })
    assert.deepEqual(a.request, b.request)
    assert.equal(h.counts().captures, 1)
    assert.equal(h.counts().writes, 1)
    assert.deepEqual([...h.notices.keys()], ["prep:msg_retry"])
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    await h.run("msg_success")
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_success")
    assert.equal(h.state.assessmentStepCounter, 1)
})

test("M2b P10: failed and refused stored writes are consumed, not resent on a retry", async () => {
    for (const failure of [{ failStore: true }, { refuseStore: true }]) {
        const h = await harness({ checkpoint: true, ...failure })
        await h.run("msg_p10")
        await h.run("msg_p10", { attempt: 1 })
        assert.equal(h.counts().writes, 1)
        assert.equal(h.state.noticeDelivery.checkpoint, null)
        await h.run("msg_next")
        assert.equal(h.state.assessmentStepCounter, 2, "failed store created no lifetime gate")
        assert.equal(h.counts().writes, 1, "a new row is not a retry obligation")
        assert.ok(h.logs.some((line) => /ICM notice storage (failed|refused)/.test(line.message)))
    }
})

test("M2b notice absence: policy/tail defects use stored delivery, log once per session and warn once", async () => {
    const h = await harness({ compact: true, checkpoint: true, failWarning: true })
    let absentPolicy!: Awaited<ReturnType<typeof h.run>>
    await assert.doesNotReject(async () => {
        absentPolicy = await h.run("msg_absent", { policy: "absent" })
    })
    assert.equal(h.state.resolvedMode, "optimize")
    assert.deepEqual(absentPolicy.event.tail, [])
    await assert.doesNotReject(() =>
        h.run("msg_absent", { policy: "allow", tail: false, attempt: 1 }),
    )
    assert.equal(h.logs.filter((line) => line.message === "Notice stack absent").length, 1)
    assert.equal(h.counts().warnings, 1)
    assert.equal(h.counts().captures, 1)
    assert.equal(h.counts().writes, 1)
})

test("M2b allow: U1/U2 use only the native tail and the system is its own unchanged part", async () => {
    const h = await harness({ compact: true, checkpoint: true })
    const a = await h.run("msg_allow", { policy: "allow" })
    const b = await h.run("msg_allow", { policy: "allow", attempt: 1 })
    assert.equal(h.state.resolvedMode, "optimize", "explicit allow governs the first request")
    assert.ok(a.event.tail!.length > 0)
    assert.deepEqual(a.event.tail, b.event.tail)
    assert.deepEqual(a.event.system, b.event.system)
    assert.equal(a.event.system.length, 2)
    assert.equal(h.counts().writes, 0)
    assert.equal(h.counts().captures, 1)
})

test("M2b first sight: a ghost source, copied ID or different prepared request cannot credit a notice", async () => {
    const h = await harness({ checkpoint: true })
    await h.run("msg_open")
    const step = await h.run("msg_seen", { deferPrepared: true })
    const original = step.request.messages.find((message: Message) => message.id !== "msg_user")!
    const absent = {
        ...step.request,
        messages: step.request.messages.filter((message: Message) => message !== original),
    }
    await h.driver.hooks.project({ ...step.project, request: absent })
    await h.driver.hooks.prepared({ ...step.prepared, request: absent })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    const copied = {
        ...step.request,
        messages: step.request.messages.map((message: Message) => ({ ...message })),
    }
    await h.driver.hooks.project({ ...step.project, request: copied })
    await h.driver.hooks.prepared({ ...step.prepared, request: copied })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    await h.driver.hooks.project(step.project)
    // A different request: its own message list. (A request object over the SAME list is Core's max-tokens refit of
    // this one, which does credit: see "first sight survives Core's max-tokens refit".)
    await h.driver.hooks.prepared({ ...step.prepared, request: { ...step.request, messages: [...step.request.messages] } })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    await h.driver.hooks.prepared({ ...step.prepared, attempt: 1 })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared({ ...step.prepared, assistantMessageID: "msg_other" as any })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    h.state.noticeDelivery.checkpoint!.requestOnly = true
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    h.state.noticeDelivery.checkpoint!.requestOnly = false
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_seen")
    await h.driver.hooks.project({ ...step.project, assistantMessageID: "msg_later" as any })
    await h.driver.hooks.prepared({ ...step.prepared, assistantMessageID: "msg_later" as any })
    assert.equal(
        h.state.noticeDelivery.checkpoint?.firstResponseID,
        "msg_seen",
        "first sight never moves",
    )
})

test("M2b first sight: a projection counter failure does not erase already-observed presentation", async () => {
    const h = await harness({ checkpoint: true })
    await h.run("msg_open")
    const step = await h.run("msg_seen", { deferPrepared: true })
    h.rejectProjection()
    await assert.rejects(Promise.resolve(h.driver.hooks.project(step.project)), /counter failed/)
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_seen")
})

test("M2b prepared snapshot is the final canonical request, never a context-hook approximation", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const step = await h.run("msg_snapshot", { deferPrepared: true })
    assert.equal(h.snapshots.length, 0)
    step.request.messages.push({
        role: "user",
        content: [{ type: "text", text: "later plugin's final contribution" }],
    })
    step.request.tools = [{ name: "final-tool", description: "final definition" }]
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.snapshots.length, 1)
    assert.equal(h.snapshots[0], step.request)
    assert.ok(JSON.stringify(h.snapshots[0]).includes("final definition"))
    assert.ok(JSON.stringify(h.snapshots[0]).includes("later plugin's final contribution"))
})

/** Core's max-tokens refit (`prepare.ts` `fitted`): a NEW request object over the same messages, handed to `prepared`
 * when the figure lowers the output limit. ICM 88218dd0 keyed the snapshot capture and the first-sight probe by the
 * request object, so a refit lost both (the v2 lead's retries: snapshot header figure none, model/limits null). */
const refit = (request: any) => Object.assign(Object.create(Object.getPrototypeOf(request)), request,
    { generation: { ...(request.generation ?? {}), maxTokens: 1024 } })

test("anchorfix C: the prepared snapshot keeps project's figure, model, limits and sources across Core's max-tokens refit", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const step = await h.run("msg_refit", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    const fitted = refit(step.request)
    assert.notEqual(fitted, step.request)
    assert.equal(fitted.messages, step.request.messages, "PREMISE: Core's refit shares the message list")
    await h.driver.hooks.prepared({ ...step.prepared, request: fitted })
    assert.equal(h.snapshots.length, 1)
    assert.equal(h.snapshots[0], fitted, "the snapshot is the request Core sends")
    const capture = h.snapshotCaptures[0]
    assert.deepEqual(capture.header.figure, { state: "done", projected: 1000, overTrigger: false })
    assert.equal(capture.facts?.ref.id, h.f.model.id)
    assert.equal(capture.facts?.ref.providerID, h.f.model.providerID)
    assert.equal(capture.facts?.apiModelID, h.f.apiModelID)
    assert.equal(capture.facts?.limits.input, h.f.capacity.input)
    assert.equal(capture.sources, step.project.sources)
})

test("anchorfix C: a different preparation over the same message list never takes the capture", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const step = await h.run("msg_refit", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared({ ...step.prepared, attempt: 1, request: refit(step.request) })
    assert.equal(h.snapshots.length, 1)
    assert.deepEqual(h.snapshotCaptures[0].header.figure, { state: "none" })
    assert.equal(h.snapshotCaptures[0].facts, null)
})

test("anchorfix C: notice first sight survives Core's max-tokens refit", async () => {
    const h = await harness({ checkpoint: true })
    await h.run("msg_open")
    const step = await h.run("msg_seen", { deferPrepared: true })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared({ ...step.prepared, request: refit(step.request) })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_seen")
})

test("anchorfix C: a preparation differing only in revision credits no first sight; the matching one still takes its record once", async () => {
    const h = await harness({ checkpoint: true })
    h.config.snapshots = "all"
    await h.run("msg_open")
    const step = await h.run("msg_seen", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    // Same row, attempt and message list, another revision: not this preparation.
    await h.driver.hooks.prepared({ ...step.prepared, revision: step.prepared.revision + 1, request: refit(step.request) })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null, "a revision-only mismatch credits nothing")
    assert.deepEqual(h.snapshotCaptures.at(-1)!.header.figure, { state: "none" })
    // Another attempt over the same list, then the matching preparation: the mismatch did not consume the records.
    await h.driver.hooks.prepared({ ...step.prepared, attempt: 1, request: refit(step.request) })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    await h.driver.hooks.prepared({ ...step.prepared, request: refit(step.request) })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_seen")
    assert.deepEqual(h.snapshotCaptures.at(-1)!.header.figure, { state: "done", projected: 1000, overTrigger: false })
    // Taken once: a repeat of the matching prepared finds nothing left.
    await h.driver.hooks.prepared({ ...step.prepared, request: refit(step.request) })
    assert.deepEqual(h.snapshotCaptures.at(-1)!.header.figure, { state: "none" })
})

test("M2b C9: ordinary unchanged rows do not write K8", async () => {
    const h = await harness()
    const before = (await h.core.domain.view(SESSION, { presented: false })).revision
    for (let row = 0; row < 200; row++) await h.run(`msg_quiet_${row}`)
    const after = (await h.core.domain.view(SESSION, { presented: false })).revision
    assert.equal(after, before)
    assert.equal(h.entry.ownerState.accumulationAnchor, null)
    assert.equal(h.counts().writes, 0)
})

test("M2b C9: an event merges only its changed slots and installs the accepted history", async () => {
    const h = await harness()
    const view = await h.core.domain.view(SESSION, { presented: false })
    const newer = {
        ...createIcmV2State(),
        checkpointEpoch: 5,
        writerSessionID: SESSION,
        stats: { manageTokenCounter: 20, totalManageTokens: 30 },
        blockLabelHighWater: 9,
        capacityManagementOccurred: true,
        resetNoticeShown: true,
    }
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(newer),
            })
        ).ok,
        true,
    )
    h.state.checkpointEpoch = 1
    h.state.contextAwareness.activated = true
    h.state.persistPending = true
    h.state.persistPendingReason = "checkpoint-fire"
    await h.persist(SESSION, h.entry, 2000)
    assert.equal(h.entry.ownerState.checkpointEpoch, 6)
    assert.equal(h.state.checkpointEpoch, 6, "a later row must not undo the rebased increment")
    assert.deepEqual(h.entry.ownerState.stats, newer.stats)
    assert.deepEqual(h.state.stats, newer.stats)
    assert.equal(h.state.capacityManagementOccurred, true)
    assert.equal(h.state.resetNoticeShown, true)
    assert.equal(h.state.outputAuthority.nextCompressBlockId, 10)
    assert.equal(
        h.entry.ownerState.accumulationAnchor,
        2000,
        "the zeroing's own anchor is stored; the CAS view's rows and revision never move it",
    )
    const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
    await h.persist(SESSION, h.entry, 2000)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, revision)
})

test("M2b C9: two conflicts drop the write, and a later event can recompose it", async () => {
    const h = await harness()
    h.state.checkpointEpoch = 1
    let attempts = 0
    const writer = createPolicyEventWriter(
        {
            ...h.core.domain,
            commit: async () => {
                attempts++
                return { ok: false as const, rejected: [{ code: "stale-base" as const }] }
            },
        },
        h.log,
        h.authority,
    )
    const before = h.entry.latestViewRevision
    await writer(SESSION, h.entry, null)
    assert.equal(attempts, 2)
    assert.equal(h.entry.ownerState.checkpointEpoch, 0)
    assert.equal(h.entry.latestViewRevision, before)
    await h.persist(SESSION, h.entry, null)
    assert.equal(h.entry.ownerState.checkpointEpoch, 1)
})

// Part 2 has no release flag: Core refuses a state write on a handed-over session, and the writer drops the captured
// event without publishing it locally. (Assembly then answers the refusal with owner.setAside.)
test("M2b C9: a handed-over session's event writes are refused by Core and publish nothing", async () => {
    const h = await harness()
    assert.ok(await h.core.drive.handover({}, h.f), "the owner is enrolled and not yet handed over")
    h.state.checkpointEpoch = 1
    const before = (await h.core.domain.view(SESSION, { presented: false })).revision
    assert.equal(await h.persist(SESSION, h.entry, null), false)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, before)
    assert.equal(h.entry.ownerState.checkpointEpoch, 0, "nothing was published locally")
    assert.deepEqual(
        h.logs.filter((line) => line.message === "Commit rejected").map((line) => line.data.codes),
        [["handed-over"]],
    )
})

test("M2b C9: a phase write does not overwrite the kernel's unstored stats", async () => {
    const h = await harness()
    h.state.stats = { manageTokenCounter: 5, totalManageTokens: 7 }
    h.state.checkpointEpoch = 1
    await h.persist(SESSION, h.entry, null)
    assert.deepEqual(h.state.stats, { manageTokenCounter: 5, totalManageTokens: 7 })
    assert.deepEqual(h.entry.ownerState.stats, { manageTokenCounter: 0, totalManageTokens: 0 })
})

test("M2b C9: an older accept syncs the kernel from newer published history, not its stale receipt", async () => {
    const h = await harness()
    h.state.checkpointEpoch = 1
    h.state.persistPending = true
    h.state.persistPendingReason = "checkpoint-fire"
    let newestRevision = -1
    const writer = createPolicyEventWriter(
        {
            ...h.core.domain,
            commit: async (session, input) => {
                const accepted = await h.core.domain.commit(session, input)
                assert.equal(accepted.ok, true)
                if (!accepted.ok) return accepted
                const newer = {
                    ...h.entry.ownerState,
                    writerSessionID: SESSION,
                    checkpointEpoch: 6,
                    stats: { manageTokenCounter: 33, totalManageTokens: 44 },
                }
                const next = await h.core.domain.commit(session, {
                    base: accepted.revision,
                    author: { kind: "preparation" },
                    records: [],
                    state: encodeIcmV2State(newer),
                })
                assert.equal(next.ok, true)
                if (next.ok) newestRevision = next.revision
                h.entry.ownerState = newer
                h.entry.latestViewRevision = newestRevision
                return accepted
            },
        },
        h.log,
        h.authority,
    )
    await writer(SESSION, h.entry, null)
    assert.equal(h.entry.latestViewRevision, newestRevision)
    assert.equal(h.entry.ownerState.checkpointEpoch, 6)
    assert.equal(h.state.checkpointEpoch, 6)
    assert.deepEqual(h.state.stats, { manageTokenCounter: 33, totalManageTokens: 44 })
    assert.equal(h.state.persistPending, false)
    await h.persist(SESSION, h.entry, null)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, newestRevision)
})

test("M2b context admission: missing bookkeeping skips capture without failing the user request", async () => {
    const h = await harness()
    const event = {
        sessionID: SESSION,
        assistantMessageID: "msg_guard" as any,
        agent: h.f.agent,
        model: h.f.model,
        tools: allOffered(),
        messages: [],
        system: [],
        tail: [],
        notices: h.f.notices,
    }
    await assert.doesNotReject(h.driver.context(event))
    h.driver.observeFacts(h.f)
    await h.driver.hooks.preRender(h.f)
    await assert.doesNotReject(h.driver.context({ ...event, assistantMessageID: undefined }))
    await assert.doesNotReject(h.driver.context({ ...event, sessionID: "ses_foreign" as any }))
    const foreignFacts = { ...h.f, sessionID: "ses_foreign" as any }
    h.driver.observeFacts(foreignFacts)
    await assert.doesNotReject(Promise.resolve(h.driver.hooks.preRender(foreignFacts)))
    setAside(h) // a set-aside entry has no policy: the driver skips it silently, like an unknown session
    await assert.doesNotReject(h.driver.context(event))
    assert.deepEqual(h.counts(), { captures: 0, writes: 0, warnings: 0 })
    assert.equal(event.system.length, 2, "known system text survives both skips")
    assert.deepEqual(
        h.logs
            .filter((line) => line.message === "ICM context capture skipped")
            .map((line) => line.data.missing),
        ["preRender facts", "assistantMessageID"],
    )
})

test("M2b liveness: stored-row and dropped-waiting proofs rearm only the receipt id and compose fresh", async () => {
    for (const waiting of [true, false]) {
        const h = await harness({ checkpoint: true, receiptKind: "waiting" })
        await h.run("msg_liveness", { deferPrepared: true })
        const first = h.driver.receipts(SESSION)[0]
        assert.equal(first.kind, "waiting")
        assert.equal(h.state.noticeDelivery.checkpoint?.key, "prep:msg_liveness")
        if (!waiting) {
            await h.run("msg_seen")
            h.driver.observeReceiptRows(SESSION, [{ id: first.id, seq: 8, type: "synthetic", keepOnly: false }] as any)
            assert.equal(h.driver.receipts(SESSION).find((receipt) => receipt.id === first.id)?.kind, "stored")
        }
        const revert: any = { type: "revert", sessionID: SESSION, boundary: 9, deletedAssistantIDs: ["msg_liveness"], droppedSyntheticIDs: [] }
        h.driver.revert(revert)
        assert.equal(h.state.noticeDelivery.checkpoint?.key, "prep:msg_liveness", "the composing assistant is not the receipt row")
        const writes = h.counts().writes
        h.driver.revert({ ...revert, boundary: 8, droppedSyntheticIDs: waiting ? [first.id] : [] })
        assert.equal(h.state.noticeDelivery.checkpoint, null)
        assert.equal(h.state.noticeDelivery.checkpointRestatement, true)
        assert.equal(h.counts().writes, writes, "proof clears cadence, never sends the old draft")
        h.setFigure(900_000)
        await h.run("msg_recomposed")
        assert.ok(h.notices.has("prep:msg_recomposed"))
        assert.notEqual(h.notices.get("prep:msg_recomposed")!.text, h.notices.get("prep:msg_liveness")!.text)
        assert.equal(h.driver.receipts(SESSION).some((receipt) => receipt.id === first.id), false)
    }
})

test("M2b liveness: fork pairs copy stored receipt identities and rearm non-copied content only in the child", async () => {
    const h = await harness({ checkpoint: true })
    await h.run("msg_parent", { deferPrepared: true })
    const receipt = h.driver.receipts(SESSION)[0]
    h.driver.observeReceiptRows(SESSION, [{ id: receipt.id, seq: 6, type: "synthetic", keepOnly: false }] as any)
    h.state.resetNoticeShown = true
    rememberNoticeKey(h.state, "reset", "prep:msg_parent", "msg_parent")
    const child = (name: string) => {
        const slot = createIcmV2SessionState() as IcmV2OwnerSession
        slot.policy = createSessionState()
        slot.policy.resetNoticeShown = true
        h.slots.set(name, slot)
        return slot
    }
    const missing = child("ses_missing")
    const writes = h.counts().writes
    const finish = h.driver.fork({ type: "fork", sessionID: "ses_missing", parentID: SESSION, rows: [] } as any)
    rememberNoticeKey(h.state, "reset", "later-parent-key", "later-row")
    finish()
    assert.equal(missing.policy!.resetNoticeShown, false)
    assert.equal(h.state.resetNoticeShown, true)
    assert.equal(h.counts().writes, writes)
    rememberNoticeKey(h.state, "reset", "prep:msg_parent", "msg_parent")
    const copied = child("ses_copied")
    h.driver.fork({ type: "fork", sessionID: "ses_copied", parentID: SESSION, rows: [[receipt.id, "msg_child_notice"]] } as any)()
    assert.equal(copied.policy!.resetNoticeShown, true)
    assert.deepEqual(h.driver.receipts("ses_copied" as any), [{ id: "msg_child_notice", kind: "stored", seq: 6 }])
    h.driver.revert({ type: "revert", sessionID: "ses_copied", boundary: 6, deletedAssistantIDs: [], droppedSyntheticIDs: [] } as any)
    assert.equal(copied.policy!.resetNoticeShown, false)
    assert.equal(h.counts().writes, writes)
})

test("M2b liveness: fork pairs rearm a non-reset opener after an already-active child capture", async () => {
    const childID = "ses_notice_child" as typeof SESSION
    let childCore!: ReturnType<typeof createFake>
    let h!: Awaited<ReturnType<typeof harness>>
    h = await harness({ figure: 900_000, policyCore: {
        view: (...args) => (args[0] === childID ? childCore.domain : h.core.domain).view(...args),
        commit: (...args) => (args[0] === childID ? childCore.domain : h.core.domain).commit(...args),
    } })
    await h.run("msg_fork_parent", { deferPrepared: true })
    const receipt = h.driver.receipts(SESSION).find((item) => item.id ===
        h.notices.get(h.state.noticeDelivery.management!.key!)!.id)!
    assert.ok(receipt)
    const notice = h.notices.get(h.state.noticeDelivery.management!.key!)!
    const seq = h.core.drive.snapshot().clock + 1
    h.core.drive.append({ seq, message: decodeRow({ id: receipt.id, type: "synthetic", text: notice.text,
        metadata: { stored_notice: { producer: "icm", key: h.state.noticeDelivery.management!.key, kind: "event" } },
        time: { created: seq * 100 } }) })
    const parentView = await h.core.domain.view(SESSION, { presented: false })
    h.driver.observeReceiptRows(SESSION, parentView.rows)
    assert.equal(h.driver.receipts(SESSION).find((item) => item.id === receipt.id)!.seq, seq)
    const copied = h.core.drive.fork({ sessionID: childID, eventID: "evt_notice_child", through: seq - 1 })
    assert.equal(copied.event.rows.some(([source]) => source === receipt.id), false)
    const finish = h.driver.fork(copied.event)
    childCore = createFake([], { sessionID: childID, snapshot: copied.snapshot })
    await childCore.domain.register({ owner: "icm", api: 1, owns: async () => true,
        hooks: { ...h.driver.hooks, lifecycle: async () => {} } })
    const childView = await childCore.domain.view(childID, { presented: false, boundary: "latest" })
    const loaded = await loadIcmV2State(childCore.domain, childID, childView)
    const child = createIcmV2SessionState() as IcmV2OwnerSession
    child.ownerState = loaded.state
    child.policy = restorePolicyHistory(loaded.state, childID)
    applyEnrollmentContextAwarenessPolicy(child.policy, h.config.contextAwareness, {
        sessionID: childID, isSubAgent: false, agentName: h.f.agent, modelId: h.f.model.id, variant: undefined,
    })
    bindCapacity(child.policy, h.f.capacity)
    child.latestViewRevision = childView.revision
    h.slots.set(childID, child)
    const capture = async (row: string) => {
        h.driver.observeFacts({ ...h.f, sessionID: childID, revision: childCore.drive.snapshot().revision })
        const event: IcmV2ContextEvent = { sessionID: childID, assistantMessageID: row as any,
            agent: h.f.agent, model: h.f.model, notices: { requestOnly: "refuse", source: "user" },
            tools: allOffered(), messages: [], system: [], tail: [] }
        await h.driver.context(event)
        return event
    }
    // Source-derived callback ordering contract, not an observed worker schedule:
    // the child is published/captured before the delayed fork completion runs.
    await capture("msg_child_first")
    await capture("msg_child_warm")
    assert.equal(child.policy.noticeDelivery.firstPreparation, false)
    assert.equal(child.policy.contextAwareness.managementPhaseActive, true)
    assert.equal(child.policy.resetActive, false)
    assert.equal(child.policy.resetNoticeShown, false, "reset's independent repair cannot mask this witness")
    assert.ok(child.policy.noticeDelivery.management)
    const before = h.counts().writes
    finish()
    assert.equal(h.counts().writes, before, "fork completion never replays a draft")
    await capture("msg_child_fresh")
    const lifetime = child.policy.noticeDelivery.management!
    assert.equal(lifetime.key, "prep:msg_child_fresh", "missing copied receipt earns a fresh non-reset opener")
    assert.ok(h.notices.has(lifetime.key))
    assert.equal(lifetime.firstResponseID, null, "storing the fresh opener is not presentation")
    const fresh = h.notices.get(lifetime.key)!
    const shown: Message = { id: fresh.id, role: "user", content: [{ type: "text", text: fresh.text }] }
    const request: any = { system: [], messages: [shown], tools: [] }
    await h.driver.hooks.project({ ...h.f, sessionID: childID, assistantMessageID: "msg_child_seen" as any,
        revision: childCore.drive.snapshot().revision, attempt: 0, request, sources: new Map([[shown, { row: fresh.id as any }]]) })
    await h.driver.hooks.prepared({ sessionID: childID, assistantMessageID: "msg_child_seen" as any, attempt: 0,
        revision: childCore.drive.snapshot().revision, boundary: h.f.model, population: childView.population!, intervals: [], request })
    assert.equal(lifetime.firstResponseID, "msg_child_seen", "actual prepared/source evidence starts first sight")
    assert.equal(h.state.noticeDelivery.management!.key, "prep:msg_fork_parent", "parent cadence is untouched")
    await Promise.all(h.tracked)
})

for (const scenario of [
    { name: "own notice at the boundary", own: 8, rearm: true },
    { name: "foreign producer only", foreign: 9, rearm: false },
    { name: "required empty list", rearm: false },
    { name: "own survivor before the boundary", own: 7, rearm: false },
    { name: "mixed producers and an own survivor", own: 8, foreign: 9, mixed: true, rearm: true },
]) test(`Q-AJ2 waiting: ${scenario.name}`, async () => {
    const h = await harness({ checkpoint: true, receiptKind: "waiting" })
    await h.run("msg_waiting_drop", { deferPrepared: true })
    const first = h.driver.receipts(SESSION)[0]
    let survivor: string | undefined
    if (scenario.mixed) {
        h.state.noticeDelivery.phaseLine = null
        await h.run("msg_second_waiting", { deferPrepared: true })
        survivor = h.driver.receipts(SESSION).find((receipt) => receipt.id !== first.id)!.id
    }
    h.state.resetNoticeShown = true
    rememberNoticeKey(h.state, "reset", "prep:msg_waiting_drop", "msg_waiting_drop")
    const waiting: Array<{ id: any; type: "synthetic" | "user"; enqueuedSeq: number }> = []
    if (scenario.own !== undefined) waiting.push({ id: first.id, type: "synthetic", enqueuedSeq: scenario.own })
    if (scenario.foreign !== undefined) waiting.push({ id: "msg_sams_notice", type: "synthetic", enqueuedSeq: scenario.foreign })
    if (survivor) {
        waiting.push({ id: survivor, type: "synthetic", enqueuedSeq: 7 })
        waiting.push({ id: "msg_user_inbox", type: "user", enqueuedSeq: 10 })
    }
    const writes = h.counts().writes
    await h.core.drive.revert(8, waiting)
    assert.deepEqual(h.droppedLists, [[...(scenario.own !== undefined && scenario.own >= 8 ? [first.id] : []),
        ...(scenario.foreign !== undefined ? ["msg_sams_notice"] : [])]])
    assert.equal(h.state.resetNoticeShown, !scenario.rearm)
    assert.equal(h.driver.receipts(SESSION).some((receipt) => receipt.id === first.id), !scenario.rearm)
    if (survivor) assert.ok(h.driver.receipts(SESSION).some((receipt) => receipt.id === survivor))
    assert.equal(h.counts().writes, writes, "the lifecycle only clears cadence, never sends old text")
    assert.equal(h.logs.some((line) => line.message.includes("lacks droppedSyntheticIDs")), false)
    if (scenario.rearm) {
        h.setFigure(900_000)
        await h.run("msg_after_revert")
        assert.ok(h.notices.has("prep:msg_after_revert"))
        assert.equal(h.counts().writes, writes + 1)
    }
})

test("Q-AJ2 missing list: rearm unobserved waiting or unknown receipts, never an observed stored row", async () => {
    for (const kind of ["unknown", "waiting", "stored"] as const) {
        const h = await harness({ checkpoint: true, ...(kind === "waiting" ? { receiptKind: "waiting" as const } : {}) })
        await h.run("msg_mismatch", { deferPrepared: true })
        const first = h.driver.receipts(SESSION)[0]
        if (kind === "stored") {
            await h.run("msg_observed")
            h.driver.observeReceiptRows(SESSION, [{ id: first.id, seq: 7, type: "synthetic", keepOnly: false }] as any)
        }
        assert.equal(h.driver.receipts(SESSION).find((receipt) => receipt.id === first.id)!.kind, kind)
        h.state.resetNoticeShown = true
        rememberNoticeKey(h.state, "reset", "prep:msg_mismatch", "msg_mismatch")
        const writes = h.counts().writes
        h.driver.revert({ type: "revert", sessionID: SESSION, boundary: 8, deletedAssistantIDs: [] } as any)
        assert.equal(h.state.resetNoticeShown, kind === "stored")
        assert.equal(h.counts().writes, writes)
        assert.equal(h.logs.filter((line) => line.message.includes("lacks droppedSyntheticIDs")).length, 1)
    }
})

test("M2b stored seq: unknown stored seq rearms, but raw metadata alone never starts first sight", async () => {
    const h = await harness({ checkpoint: true, receiptKind: "stored" })
    await h.run("msg_seq_unknown", { deferPrepared: true })
    const receipt = h.driver.receipts(SESSION)[0]
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    const writes = h.counts().writes
    h.driver.revert({ type: "revert", sessionID: SESSION, boundary: 8, deletedAssistantIDs: [], droppedSyntheticIDs: [] })
    assert.equal(h.state.noticeDelivery.checkpoint, null)
    assert.equal(h.counts().writes, writes)
    assert.equal(h.driver.receipts(SESSION).some((item) => item.id === receipt.id), false)
    await h.run("msg_seq_fresh", { deferPrepared: true })
    const fresh = h.driver.receipts(SESSION)[0]
    h.driver.observeReceiptRows(SESSION, [{ id: fresh.id, seq: 0, type: "synthetic", keepOnly: false }] as any)
    assert.equal(h.driver.receipts(SESSION)[0].seq, 0, "native seq zero is valid")
    assert.equal((h.state.noticeDelivery.checkpoint as NoticeLifetime | null)?.firstResponseID, null)
    h.driver.revert({ type: "revert", sessionID: SESSION, boundary: 1, deletedAssistantIDs: [], droppedSyntheticIDs: [] })
    assert.equal((h.state.noticeDelivery.checkpoint as NoticeLifetime | null)?.key, "prep:msg_seq_fresh", "a known survivor stays consumed")
})

test("M2b stored seq: the ordinary unknown-kind SDK receipt rearms with an empty drop list, without resending", async () => {
    const h = await harness({ checkpoint: true })
    await h.run("msg_sdk_unknown", { deferPrepared: true })
    const receipt = h.driver.receipts(SESSION)[0]
    assert.equal(receipt.kind, "unknown")
    assert.equal(receipt.seq, undefined)
    const writes = h.counts().writes
    h.driver.revert({ type: "revert", sessionID: SESSION, boundary: 8, deletedAssistantIDs: [], droppedSyntheticIDs: [] })
    assert.equal(h.state.noticeDelivery.checkpoint, null)
    assert.equal(h.driver.receipts(SESSION).some((item) => item.id === receipt.id), false)
    assert.equal(h.counts().writes, writes, "unknown is not a proof of waiting survival; rearm never replays old text")
})

test("M2b stored seq D1: a later preparation invalidates waiting certainty before context, but keeps stored evidence", async () => {
    const h = await harness({ checkpoint: true, receiptKind: "waiting" })
    await h.run("msg_promotable", { deferPrepared: true })
    const receipt = h.driver.receipts(SESSION)[0]
    const writes = h.counts().writes
    await h.core.drive.revert(8)
    assert.equal(h.state.noticeDelivery.checkpoint?.key, "prep:msg_promotable", "no later preparation: a known waiting survivor remains consumed")
    // Revisions share the durable clock with rows, so the stored row takes the next seq the clock allows.
    const noticeSeq = h.core.drive.snapshot().clock + 1
    h.core.drive.append({ seq: noticeSeq, message: decodeRow({ id: receipt.id, type: "synthetic", text: "notice",
        metadata: { stored_notice: { producer: "icm", key: "prep:msg_promotable", kind: "event" } }, time: { created: noticeSeq } }) })
    h.driver.observeFacts(h.f) // owner's synchronous preparation entry, before any restore await
    await h.driver.hooks.preRender(h.f)
    assert.equal(h.driver.receipts(SESSION)[0].kind, "unknown")
    assert.equal(h.driver.receipts(SESSION)[0].seq, undefined)
    // No context or metadata observer ran. Core deletes a STORED row, so Q-AJ2 is empty.
    await h.core.drive.revert(8)
    assert.deepEqual(h.droppedLists, [[], []])
    assert.equal(h.state.noticeDelivery.checkpoint, null)
    assert.equal(h.driver.receipts(SESSION).length, 0)
    assert.equal(h.counts().writes, writes)
    const known = await harness({ checkpoint: true, receiptKind: "waiting" })
    await known.run("msg_known_seq", { deferPrepared: true })
    const stored = known.driver.receipts(SESSION)[0]
    known.driver.observeReceiptRows(SESSION, [{ id: stored.id, seq: 7, type: "synthetic", keepOnly: false }] as any)
    known.driver.observeFacts(known.f)
    assert.deepEqual(known.driver.receipts(SESSION), [{ id: stored.id, kind: "stored", seq: 7 }], "another preparation cannot erase actual stored evidence")
    await known.core.drive.revert(8)
    assert.equal(known.state.noticeDelivery.checkpoint?.key, "prep:msg_known_seq")
})

test("M2b stored seq: wrong-type or malformed metadata does not manufacture a stored seq", async () => {
    const h = await harness({ checkpoint: true, receiptKind: "waiting" })
    await h.run("msg_seq_bad", { deferPrepared: true })
    const receipt = h.driver.receipts(SESSION)[0]
    for (const [type, seq] of [["assistant", 1], ["synthetic", -1], ["synthetic", 1.5], ["synthetic", Infinity]])
        h.driver.observeReceiptRows(SESSION, [{ id: receipt.id, seq, type, keepOnly: false }] as any)
    assert.deepEqual(h.driver.receipts(SESSION), [receipt])
    assert.doesNotThrow(() => h.driver.observeReceiptRows(SESSION, [{ id: "msg_foreign", seq: 9, type: "synthetic", keepOnly: false }] as any))
    setAside(h)
    assert.doesNotThrow(() => h.driver.observeReceiptRows(SESSION, []))
    assert.doesNotThrow(() => h.driver.observeReceiptRows("ses_unknown" as any, []))
})

test("M2b stored seq: cold-parent fork and cold-revert K-8 latch without receipt ids compose fresh", async () => {
    const h = await harness()
    const makeCold = (id: string) => {
        const slot = createIcmV2SessionState() as IcmV2OwnerSession
        slot.ownerState = { ...createIcmV2State(), activated: true, resetNoticeShown: true, resetCount: 2 }
        slot.policy = restorePolicyHistory(slot.ownerState, id as any)
        h.slots.set(id, slot)
        return slot
    }
    const child = makeCold("ses_cold_child")
    assert.equal(Object.keys(child.ownerState).some((key) => /receipt/i.test(key)), false, "K-8 carries the reset latch, no receipt ledger")
    h.driver.fork({ type: "fork", sessionID: "ses_cold_child", parentID: "ses_unloaded", rows: [["msg_parent_notice", "msg_copied_notice"]] } as any)()
    assert.equal(child.policy!.resetNoticeShown, false)
    assert.equal(child.policy!.resetCount, 2)
    assert.equal(child.policy!.contextAwareness.activated, true)
    assert.equal(child.policy!.noticeDelivery.firstPreparation, true)
    assert.equal(child.policy!.persistPending, true)
    assert.deepEqual(h.driver.receipts("ses_cold_child" as any), [])
    const restarted = makeCold("ses_cold_restart")
    h.driver.revert({ type: "revert", sessionID: "ses_cold_restart", boundary: 9, deletedAssistantIDs: [], droppedSyntheticIDs: [] } as any)
    assert.equal(restarted.policy!.resetNoticeShown, false)
    assert.equal(restarted.policy!.persistPending, true)
    assert.equal(h.counts().writes, 0, "neither lifecycle repair sends a parent's old text")
    h.driver.revert({ type: "revert", sessionID: SESSION, boundary: 9, deletedAssistantIDs: [], droppedSyntheticIDs: [] })
    assert.equal(h.state.persistPending, false, "no durable latch means no repair write")
})

test("M2b zeroing consumer: an external source fact is captured once and request context is updated in place", async () => {
    const h = await harness()
    h.state.accumulationAnchor = 1000
    recordAccumulationZeroing(h.state, "reset-settlement")
    const context = h.state.requestContext
    context.declare = () => { throw new Error("old declaration must be cleared") }
    await h.run("msg_fact")
    assert.ok(h.state.requestContext === context)
    assert.equal(context.declare, undefined)
    assert.equal(h.entry.ownerState.accumulationAnchor, 1000)
    h.setFigure(2000)
    await h.run("msg_no_new_fact")
    assert.equal(h.entry.ownerState.accumulationAnchor, 1000)
    assert.ok(h.state.requestContext === context)
})

test("M2b receipt retention: five cadence slots retain their rows, stale rows are evicted", () => {
    const state = createSessionState()
    const rows = new Map<string, string>([["stale", "msg_stale"]])
    for (const slot of ["phase", "footer", "reset", "checkpoint", "management"] as const) {
        rememberNoticeKey(state, slot, `key:${slot}`, `row:${slot}`)
        rows.set(`key:${slot}`, `row:${slot}`)
    }
    state.noticeDelivery.checkpoint = {
        key: "key:checkpoint",
        firstResponseID: null,
        requestOnly: false,
    }
    state.noticeDelivery.management = {
        key: "key:management",
        firstResponseID: null,
        requestOnly: false,
    }
    retainNoticeReceiptRows(rows, state.noticeDelivery)
    assert.equal(rows.size, 5)
    assert.equal(rows.has("stale"), false)
    assert.equal(rows.get("key:checkpoint"), "row:checkpoint")
    assert.equal(rows.get("key:management"), "row:management")
})

test("M2b notice delta: absence from an incomplete observation is not raw deletion or an ICM restart bit", () => {
    const state = createSessionState()
    state.noticeDelivery.firstPreparation = false
    state.noticeDelivery.phaseLine = "held phase"
    state.requestContext = { responseID: "new" }
    rememberNoticeKey(state, "phase", "key:old", "old")
    beginNoticePreparation(state, [], false)
    assert.equal(state.noticeDelivery.phaseLine, "held phase")
    beginNoticePreparation(state, [], true)
    assert.equal(state.noticeDelivery.phaseLine, null)
    state.noticeDelivery.firstPreparation = true
    state.historyHoldsNotice = true
    beginNoticePreparation(state, [], false, false)
    assert.equal(state.noticeDelivery.restartPhaseDue, false)
    beginNoticePreparation(state, [], false, true)
    assert.equal(state.noticeDelivery.restartPhaseDue, true)
})

const testCapture = (): SnapshotCapture => ({
    names: createSnapshotPublicationNames(new Date(Date.UTC(2026, 10, 7, 12, 0, 0, 0))),
    header: {
        sessionID: SESSION, assistantMessageID: "msg_d3", attempt: 0, revision: 1,
        capture: { mode: "all", reasons: [] }, phase: null, figure: { state: "none" }, floor: null, messages: 1,
    },
    facts: null,
    sources: undefined,
})

test("M2b prepared serializer (cost fix D3, CP-ctx-081): the compact record is written after the hook's turn, never on it", async () => {
    const log = new Logger(false, "all", false)
    let captured: string | undefined, publishedAs: unknown
    ;(log as any).logDir = "unused-by-the-controlled-publisher"
    ;(log as any).saveSnapshot = async (_session: string, encode: () => string, names: unknown) => {
        await Promise.resolve()
        captured = encode()
        publishedAs = names
    }
    const request = {
        system: [{ type: "text", text: "final system" }],
        messages: [{ role: "user", content: [{ type: "text", text: "line one\nline two" }] }],
        tools: [{ name: "final-tool" }],
    }
    const capture = testCapture()
    const stringify = JSON.stringify
    let serializedOnCallerTurn = 0, onCallerTurn = true
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
        if (onCallerTurn) serializedOnCallerTurn++
        return stringify(...args)
    }) as typeof JSON.stringify
    let writing: Promise<void>
    try {
        writing = log.savePreparedRequest(SESSION, request, capture)
        // Microtasks the hook's own awaits would drain still run before serialization.
        await Promise.resolve(); await Promise.resolve()
        assert.equal(serializedOnCallerTurn, 0, "the hook's turn does no serialization")
        assert.equal(captured, undefined, "nothing is written before the hook's turn ends")
        onCallerTurn = false
        await writing
    } finally {
        JSON.stringify = stringify
    }
    // Compact, one line per snapshot, published under the name prepared allocated, and assembled independently:
    // the header, then the request's fields in order with each content field's own serialization.
    const written = captured as unknown as string // narrowed by the earlier undefined check
    assert.equal(publishedAs, capture.names)
    assert.equal(written, `{"icmSnapshot":1,"header":${stringify(capture.header)},"request":{"system":${stringify(request.system)},` +
        `"messages":${stringify(request.messages)},"tools":${stringify(request.tools)}},"sources":{"available":false,"rows":[null]}}`)
    assert.equal(written.includes("\n"), false, "compact JSON: newlines in content stay escaped")
    log.snapshotMode = "off"
    captured = undefined
    await log.savePreparedRequest(SESSION, request, capture)
    assert.equal(captured, undefined)
})

test("M2b prepared (cost fix D3): the real prepared hook neither serializes nor waits for the snapshot publisher", async () => {
    const h = await harness()
    const a = await h.run("msg_d3_snapshot", { deferPrepared: true })
    h.config.snapshots = "all"
    let calls = 0
    ;(h.log as any).savePreparedRequest = (_id: string, request: unknown, capture: SnapshotCapture) => {
        calls++
        assert.equal(request, a.prepared.request, "the final request is handed over as is")
        assert.equal(capture.header.assistantMessageID, "msg_d3_snapshot", "with the capture frozen at prepared")
        return new Promise<void>(() => {}) // a publisher that never finishes
    }
    const outcome = await Promise.race([
        Promise.resolve(h.driver.hooks.prepared(a.prepared)).then(() => "returned"),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 2000)),
    ])
    assert.equal(outcome, "returned", "prepared does not await the snapshot")
    assert.equal(calls, 1)
})
test("M2b prepared (cost fix D3): serialization never runs inside the hook's own wait, even when the hook awaits", async () => {
    // The hook's accounting work spans several macrotasks. The publisher mirrors the real logger's
    // schedule (logger.ts: a setImmediate, then JSON.stringify) and records whether the awaiting
    // caller, standing in for Core's bounded wait, had already observed the hook settle.
    const h = await harness({ preparedWork: async () => {
        for (let n = 0; n < 3; n++) await new Promise<void>((resolve) => setImmediate(resolve))
    } })
    const a = await h.run("msg_d3_order", { deferPrepared: true })
    h.config.snapshots = "all"
    let settled = false, serializedInsideWait: boolean | undefined
    ;(h.log as any).savePreparedRequest = (_id: string, _request: unknown) =>
        new Promise<void>((resolve) => setImmediate(resolve)).then(() => { serializedInsideWait = !settled })
    await Promise.resolve(h.driver.hooks.prepared(a.prepared)).then(() => { settled = true })
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    assert.equal(serializedInsideWait, false, "the snapshot is serialized only after the hook settled")
})
test("M2b prepared (cost fix D3): the hook returns without waiting for a slow snapshot publisher", async () => {
    const log = new Logger(false, "all", false)
    ;(log as any).logDir = "unused-by-the-controlled-publisher"
    let release!: () => void, published = false
    ;(log as any).saveSnapshot = async () => { await new Promise<void>((resolve) => { release = resolve }); published = true }
    const writing = log.savePreparedRequest(SESSION, { messages: [] }, testCapture())
    // The caller's `void` contract: a publisher still blocked does not hold the returned hook.
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(published, false, "the publisher is still blocked")
    release()
    await writing
    assert.equal(published, true)
})
test("M2b inject binding: a native subagent hold suppresses the task-fold suggestion", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    try {
        const held = await harness()
        held.config.tools.compress.protectedTools = ["subagent"]
        held.state.contextAwareness.managementPhaseActive = true
        held.state.contextAwareness.activated = true
        held.state.phaseReason = "optimization-checkpoint"
        await held.run("msg_native_hold")
        assert.equal(
            [...held.notices.values()].some((notice) =>
                notice.text.includes(TASK_FOLD_LINE.trim()),
            ),
            false,
        )
        const open = await harness()
        open.state.contextAwareness.managementPhaseActive = true
        open.state.contextAwareness.activated = true
        open.state.phaseReason = "optimization-checkpoint"
        await open.run("msg_native_open")
        assert.equal(
            [...open.notices.values()].some((notice) =>
                notice.text.includes(TASK_FOLD_LINE.trim()),
            ),
            true,
        )
    } finally {
        setHostToolBinding(V1_HOST_BINDING)
    }
})

test("M2b anchor: checkpoint plus E12 uses the explicit zeroing fact, never the overwritten reason", async () => {
    const h = await harness({ checkpoint: true, figure: 1500 })
    h.state.capacityManagementOccurred = true
    h.state.contextAwareness.activated = true
    await h.run("msg_e12", { policy: "allow" })
    assert.ok(h.logs.some((line) => line.message === "Reset availability notice injected (E.12)"))
    assert.equal(h.entry.ownerState.resetNoticeShown, true)
    assert.equal(h.entry.ownerState.accumulationAnchor, 1500, "the figure at the checkpoint fire")
    assert.equal(h.policyWrites(), 1, "phase and shown fields commit at one ordinary call site")
    const revision = h.entry.latestViewRevision
    h.state.persistPending = true
    h.state.persistPendingReason = "checkpoint-fire"
    await assert.doesNotReject(h.persist(SESSION, h.entry))
    assert.equal(
        h.entry.latestViewRevision,
        revision,
        "a stale diagnostic reason cannot move the anchor",
    )
})

test("M2b anchor: a dropped write keeps its first anchor for the next new row, not a retry", async () => {
    const h = await harness({ checkpoint: true, figure: 1500, deferPolicyWrites: 1 })
    await h.run("msg_deferred")
    assert.equal(h.entry.ownerState.accumulationAnchor, null)
    await h.run("msg_deferred", { attempt: 1 })
    assert.equal(h.policyWrites(), 1)
    h.setFigure(1900) // a later row reports another figure, but no zeroing happened on it
    await h.run("msg_next")
    assert.equal(h.entry.ownerState.accumulationAnchor, 1500, "the zeroing's anchor, not 1900")
    assert.equal(h.policyWrites(), 2)
    const revision = h.entry.latestViewRevision
    await h.run("msg_later")
    assert.equal(h.entry.latestViewRevision, revision)
})

test("M2b anchor: a genuinely new zeroing replaces a dropped older anchor", async () => {
    const h = await harness({ checkpoint: true, figure: 1500, deferPolicyWrites: 2 })
    await h.run("msg_first_zeroing")
    h.reportZeroing(2100)
    await h.run("msg_second_zeroing")
    assert.equal(h.entry.ownerState.accumulationAnchor, null, "both writes were dropped")
    await h.run("msg_after")
    assert.equal(h.entry.ownerState.accumulationAnchor, 2100, "the latest zeroing, not the first")
    assert.equal(h.policyWrites(), 3)
})

test("M2b capture failure: a possibly spent clock is consumed and no cached rejection breaks retries", async () => {
    const h = await harness({ checkpoint: true, failCapture: true })
    await assert.doesNotReject(h.run("msg_failed_capture"))
    assert.equal(h.state.assessmentStepCounter, 1)
    await assert.doesNotReject(h.run("msg_failed_capture", { attempt: 1 }))
    assert.equal(h.state.assessmentStepCounter, 1)
    assert.equal(h.counts().captures, 1)
    assert.equal(h.counts().writes, 0)
    assert.ok(h.logs.some((line) => line.message === "ICM row capture failed; row consumed"))
})

test("M2b snapshot entry: accounting failure cannot postpone serialization beyond the prepared entry", async () => {
    const h = await harness({ failPrepared: true })
    h.config.snapshots = "all"
    const step = await h.run("msg_early_snapshot", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    await assert.rejects(Promise.resolve(h.driver.hooks.prepared(step.prepared)), /prepared accounting failed/)
    assert.equal(h.snapshots.length, 1)
    assert.equal(h.snapshots[0], step.request)
    assert.deepEqual(Object.keys(h.entry.preparedPopulation!).sort(), [
        "assistantMessageID",
        "boundary",
        "intervals",
        "population",
    ])
})

test("M2b C9: stale local counters never subtract from the durable checkpoint or reset history", async () => {
    const h = await harness()
    const state = {
        ...h.entry.ownerState,
        writerSessionID: SESSION,
        checkpointEpoch: 7,
        resetCount: 5,
    }
    const out = await h.core.domain.commit(SESSION, {
        base: h.entry.latestViewRevision!,
        author: { kind: "preparation" },
        records: [],
        state: encodeIcmV2State(state),
    })
    assert.equal(out.ok, true)
    h.entry.ownerState = state
    await h.persist(SESSION, h.entry)
    assert.equal(h.entry.ownerState.checkpointEpoch, 7)
    assert.equal(h.entry.ownerState.resetCount, 5)
    assert.equal(h.state.checkpointEpoch, 7)
    assert.equal(h.state.resetCount, 5)
})

test("M2b first sight incremental: no pending opener scans nothing; an anchor bounds an unseen delta", async () => {
    const h = await harness({ checkpoint: true, readingSeq: 2 })
    await h.run("msg_probe_open")
    const step = await h.run("msg_probe_seen", { deferPrepared: true })
    const notice = step.request.messages.find((message: Message) => message.id !== "msg_user")!
    const anchor: Message = {
        id: "msg_anchor",
        role: "assistant",
        content: [{ type: "text", text: "anchor" }],
    }
    const old: Message[] = Array.from({ length: 1000 }, (_, i) => ({
        id: `msg_old_${i}`,
        role: "user",
        content: [{ type: "text", text: "old" }],
    }))
    const absent = { ...step.request, messages: [...old, anchor, step.request.messages[0]] }
    let reads = 0
    const originalGet = step.project.sources.get.bind(step.project.sources)
    const sources = new Map(step.project.sources)
    sources.get = (message) => {
        reads++
        return originalGet(message)
    }
    await h.driver.hooks.project({ ...step.project, request: absent, sources })
    assert.equal(reads, 1, "old rows before the bound reading are not scanned")
    await h.driver.hooks.prepared({ ...step.prepared, request: absent })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, null)
    const shown = { ...step.request, messages: [...old, anchor, step.request.messages[0], notice] }
    reads = 0
    await h.driver.hooks.project({ ...step.project, request: shown, sources })
    assert.equal(reads, 1, "stop as soon as the one pending opener is found")
    await h.driver.hooks.prepared({ ...step.prepared, request: shown })
    assert.equal(h.state.noticeDelivery.checkpoint?.firstResponseID, "msg_probe_seen")
    sources.get = () => assert.fail("no pending opener must not walk a request")
    await assert.doesNotReject(Promise.resolve(h.driver.hooks.project({ ...step.project, request: shown, sources })))
})

test("M2b anchor: a newer durable anchor supersedes a dropped older fact", async () => {
    const h = await harness({ checkpoint: true, figure: 1500, deferPolicyWrites: 1 })
    await h.run("msg_old_anchor")
    const newer = { ...h.entry.ownerState, writerSessionID: SESSION, accumulationAnchor: 700 }
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(newer),
            })
        ).ok,
        true,
    )
    h.entry.ownerState = newer
    await h.run("msg_new_anchor")
    assert.equal(h.entry.ownerState.accumulationAnchor, 700)
})

test("M2b anchor: a newer compaction reset supersedes a dropped pre-compaction anchor, though both anchors are null", async () => {
    const h = await harness({ checkpoint: true, figure: 1500, deferPolicyWrites: 1 })
    await h.run("msg_pre_compaction") // captured against a null anchor and marker; its write is dropped
    assert.equal(h.entry.ownerState.accumulationAnchor, null)
    // The reset a compaction reaction applied meanwhile: the marker advanced, the anchor is null
    // again, so comparing the anchor alone cannot tell the pending 1500 is from before it.
    const reset = {
        ...h.entry.ownerState,
        writerSessionID: SESSION,
        compactionProcessedSeq: 4,
        accumulationAnchor: null,
    }
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(reset),
            })
        ).ok,
        true,
    )
    h.entry.ownerState = reset
    await h.run("msg_post_compaction")
    assert.equal(h.entry.ownerState.accumulationAnchor, null, "the stale anchor is dropped")
    const durable = decodeIcmV2State(
        (await h.core.domain.view(SESSION, { presented: false })).state,
    )
    assert.equal(durable.accumulationAnchor, null, "and never written")
    assert.equal(durable.compactionProcessedSeq, 4)
    assert.equal(durable.checkpointEpoch, 1, "the flags and counters still recompose from policy")
})

test("M2b anchor: the writer's fresh CAS read cannot rewind another writer's newer anchor", async () => {
    const h = await harness()
    h.state.checkpointEpoch = 1
    const view = await h.core.domain.view(SESSION, { presented: false })
    const newer = { ...h.entry.ownerState, writerSessionID: SESSION, accumulationAnchor: 700 }
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(newer),
            })
        ).ok,
        true,
    )
    await h.persist(SESSION, h.entry, 2000)
    assert.equal(h.entry.ownerState.accumulationAnchor, 700)
})

test("M2b anchor: the writer applies no anchor over a newer compaction reset, though the held and durable anchors are equal", async () => {
    const h = await harness()
    const view = await h.core.domain.view(SESSION, { presented: false })
    // Durable: a reset already applied by the compaction reaction (marker 4, anchor null).
    // Memory has not installed it yet, so it still holds marker null: the writer's `before`.
    const reset = { ...h.entry.ownerState, writerSessionID: SESSION, compactionProcessedSeq: 4 }
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(reset),
            })
        ).ok,
        true,
    )
    assert.equal(h.entry.ownerState.compactionProcessedSeq, null)
    assert.equal(await h.persist(SESSION, h.entry, 2000), true)
    assert.equal(h.entry.ownerState.accumulationAnchor, null, "a pre-reset anchor is not applied")
    assert.equal(h.entry.ownerState.compactionProcessedSeq, 4)
})

test("M2b anchor: a deferred null anchor replaces a stored one; an identical anchor writes nothing", async () => {
    const h = await harness()
    await h.persist(SESSION, h.entry, 1500)
    assert.equal(h.entry.ownerState.accumulationAnchor, 1500)
    const stored = (await h.core.domain.view(SESSION, { presented: false })).revision
    await h.persist(SESSION, h.entry, 1500)
    await h.persist(SESSION, h.entry, undefined)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, stored)
    await h.persist(SESSION, h.entry, null)
    assert.equal(h.entry.ownerState.accumulationAnchor, null, "deferred: the next figure seeds it")
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, stored + 1)
})

test("M2b C9: reset cycle zero is intentional, and a new pending writer reason is not cleared", async () => {
    const h = await harness()
    const initial = { ...h.entry.ownerState, writerSessionID: SESSION, managementCycleCount: 4 }
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(initial),
            })
        ).ok,
        true,
    )
    h.entry.ownerState = initial
    h.state.persistPending = true
    h.state.persistPendingReason = "old-event"
    const writer = createPolicyEventWriter(
        {
            ...h.core.domain,
            commit: async (...args) => {
                const out = await h.core.domain.commit(...args)
                h.state.persistPendingReason = "newer-event"
                return out
            },
        },
        h.log,
        h.authority,
    )
    assert.equal(await writer(SESSION, h.entry), true)
    assert.equal(h.entry.ownerState.managementCycleCount, 0)
    assert.equal(h.state.persistPending, true)
    assert.equal(h.state.persistPendingReason, "newer-event")
})

test("M2b C9: only an old-epoch control is retired by a checkpoint event", async () => {
    const h = await harness()
    const initial = {
        ...h.entry.ownerState,
        writerSessionID: SESSION,
        initControlRecord: {
            messageID: "msg_control",
            seq: 2,
            source: "session" as const,
            epoch: 0,
            used: true,
        },
    }
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(initial),
            })
        ).ok,
        true,
    )
    h.entry.ownerState = initial
    h.state.resetNoticeShown = true
    await h.persist(SESSION, h.entry)
    assert.deepEqual(h.entry.ownerState.initControlRecord, initial.initControlRecord)
    h.state.checkpointEpoch = 1
    await h.persist(SESSION, h.entry)
    assert.equal(h.entry.ownerState.initControlRecord, null)
})

// ---------------------------------------------------------------------------
// CP-ctx-081: the snapshot header, its fallbacks and the per-request source map
// ---------------------------------------------------------------------------

const preparedLine = (h: Awaited<ReturnType<typeof harness>>) =>
    h.logs.filter((entry) => entry.message === "Prepared observed").map((entry) => entry.data)

test("CP-ctx-081 T-8/T-6a: the debug line names the capture's file; the header is a copy frozen at prepared", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const step = await h.run("msg_snap_name", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.snapshotCaptures.length, 1)
    const capture = h.snapshotCaptures[0]
    assert.equal(preparedLine(h).at(-1)!.snapshot, capture.names.finalName, "the logged name is the published name")
    assert.match(capture.names.finalName, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/)
    assert.deepEqual(capture.header, {
        sessionID: SESSION, assistantMessageID: "msg_snap_name", attempt: 0, revision: step.prepared.revision,
        capture: { mode: "all", reasons: [] },
        phase: { sampledAt: "row-capture", mode: h.state.resolvedMode ?? null, management: false, entered: false,
            checkpoint: false, checkpointClosing: false, overflow: false, cycle: h.state.contextAwareness.managementCycleCount },
        figure: { state: "done", projected: 1000, overTrigger: false },
        floor: null,
        messages: step.request.messages.length,
    })
    // Policy state changing after prepared, before the deferred serialization, does not reach the file.
    const frozen = JSON.stringify(capture.header)
    h.state.contextAwareness.managementPhaseActive = true
    h.state.contextAwareness.managementCycleCount += 5
    h.state.assessmentCheckpointActive = true
    assert.equal(JSON.stringify(capture.header), frozen)
    const written = JSON.parse(encodeSnapshot(capture, step.request))
    assert.deepEqual(written.header, JSON.parse(frozen))
    assert.deepEqual(written.sources, { available: true, rows: step.request.messages.map((message: Message) =>
        step.project.sources.get(message) ? [step.project.sources.get(message)!.row] : null) })
    // Not selected: the line says so and nothing is handed over.
    h.config.snapshots = "off"
    const off = await h.run("msg_snap_off")
    void off
    assert.equal(preparedLine(h).at(-1)!.snapshot, "none")
    assert.equal(h.snapshotCaptures.length, 1)
})

test("CP-ctx-081 T-6b: a count still running when the header freezes stays pending in the file; its facts are present", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = await harness({ projectGate: () => gate })
    h.config.snapshots = "all"
    const step = await h.run("msg_snap_pending", { deferPrepared: true })
    const projecting = h.driver.hooks.project(step.project)
    await h.driver.hooks.prepared(step.prepared)
    const capture = h.snapshotCaptures[0]
    assert.deepEqual(capture.header.figure, { state: "pending" })
    assert.deepEqual(capture.facts, snapshotFacts(step.project))
    assert.equal(capture.facts!.ref.id, step.project.model.id)
    release()
    await projecting
    assert.deepEqual(capture.header.figure, { state: "pending" }, "the later completion does not change the header")
    assert.deepEqual(JSON.parse(encodeSnapshot(capture, step.request)).header.figure, { state: "pending" })
})

test("CP-ctx-081 T-7: under management, an exiting step's file exists and shows the phase sampled at row capture", async () => {
    for (const flag of ["management", "checkpointClosing"] as const) {
        const h = await harness({ afterReconcile: (state) => {
            if (flag === "management") state.contextAwareness.managementPhaseActive = true
            else state.assessmentCompletePending = true
        } })
        h.config.snapshots = "management"
        const step = await h.run(`msg_snap_exit_${flag}`, { deferPrepared: true })
        // The step closes after its row capture, as notice insertion or a phase exit would close it.
        h.state.contextAwareness.managementPhaseActive = false
        h.state.assessmentCompletePending = false
        h.state.assessmentCheckpointActive = false
        h.state.managementPhaseEntryThisStep = false
        h.state.overflowEventThisStep = false
        await h.driver.hooks.project(step.project)
        await h.driver.hooks.prepared(step.prepared)
        assert.equal(h.snapshotCaptures.length, 1, `${flag}: the file exists`)
        const header = h.snapshotCaptures[0].header
        assert.deepEqual(header.capture, { mode: "management", reasons: ["phase"] })
        assert.equal(header.phase!.sampledAt, "row-capture")
        assert.equal(flag === "management" ? header.phase!.management : header.phase!.checkpointClosing, true)
    }
})

test("CP-ctx-081 T-5: a request never seen at project writes sources unavailable and never borrows another attempt's map", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const step = await h.run("msg_snap_retry", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    // A second attempt (or a floor rerender) prepared with a new request object, without its own project call.
    const request: any = { ...step.request, messages: [...step.request.messages] }
    await h.driver.hooks.prepared({ ...step.prepared, attempt: 1, request })
    const second = h.snapshotCaptures.at(-1)!
    assert.equal(second.header.attempt, 1)
    assert.deepEqual(second.header.figure, { state: "none" })
    assert.equal(second.facts, null)
    assert.equal(second.sources, undefined)
    assert.deepEqual(JSON.parse(encodeSnapshot(second, request)).sources, { available: false, rows: request.messages.map(() => null) })
    // The first attempt's own prepared still finds its own map.
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.snapshotCaptures.at(-1)!.sources, step.project.sources)
})

test("CP-ctx-081 T-10: off records no project facts and no phase sample", async () => {
    const h = await harness()
    h.config.snapshots = "off"
    const step = await h.run("msg_snap_offrecord", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    // Switched on only for prepared: nothing was recorded while off, so the header shows neither.
    h.config.snapshots = "all"
    await h.driver.hooks.prepared(step.prepared)
    const capture = h.snapshotCaptures[0]
    assert.deepEqual(capture.header.figure, { state: "none" }, "no project record while off")
    assert.equal(capture.header.phase!.sampledAt, "prepared", "no row-capture phase sample while off")
})

test("CP-ctx-081 T-12: without a policy entry, phase is null (never work phase); management needs an accepted floor", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const step = await h.run("msg_snap_noentry", { deferPrepared: true })
    await h.driver.hooks.project(step.project)
    h.slots.delete(SESSION)
    await h.driver.hooks.prepared(step.prepared)
    assert.equal(h.snapshotCaptures.length, 1, "all: written without an entry")
    const header = h.snapshotCaptures[0].header
    assert.equal(header.phase, null)
    assert.equal(header.assistantMessageID, "msg_snap_noentry")
    assert.equal(JSON.stringify(header).includes("\"management\":false"), false, "no work-phase booleans")
    h.config.snapshots = "management"
    await h.driver.hooks.prepared({ ...step.prepared, request: { ...step.request } as any })
    assert.equal(h.snapshotCaptures.length, 1, "management without an accepted floor batch: no file")
    await h.driver.hooks.prepared({ ...step.prepared, request: { ...step.request } as any,
        floor: { mode: "prepare", accepted: "commit" } })
    assert.equal(h.snapshotCaptures.length, 2, "management with an accepted floor batch: written")
    assert.deepEqual(h.snapshotCaptures[1].header.capture, { mode: "management", reasons: ["floor"] })
    assert.deepEqual(h.snapshotCaptures[1].header.floor, { mode: "prepare", accepted: "commit" })
})

test("CP-ctx-081 T-12: project never ran gives figure none; a count that throws gives failed and still propagates", async () => {
    const h = await harness()
    h.config.snapshots = "all"
    const never = await h.run("msg_snap_noproject", { deferPrepared: true })
    await h.driver.hooks.prepared(never.prepared)
    assert.deepEqual(h.snapshotCaptures[0].header.figure, { state: "none" })
    assert.equal(h.snapshotCaptures[0].facts, null)
    assert.equal(h.snapshotCaptures[0].sources, undefined)
    const failing = await h.run("msg_snap_failcount", { deferPrepared: true })
    h.rejectProjection()
    await assert.rejects(Promise.resolve(h.driver.hooks.project(failing.project)), /counter failed/)
    await h.driver.hooks.prepared(failing.prepared)
    assert.deepEqual(h.snapshotCaptures[1].header.figure, { state: "failed" })
    assert.notEqual(h.snapshotCaptures[1].facts, null, "facts recorded before the count")
})
// CP-ctx-089: the built-in compact choice reads THIS request's API model ID from its context event.
const OPUS_ALIAS = { id: "opus-5-5", providerID: "anthropic" } as PreRenderFacts["model"]

test("CP-ctx-089 driver: an unset mode gives a covered alias compact through the event's API model ID", async () => {
    const h = await harness({ unsetMode: true, model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    await h.run("msg_cp089_a")
    assert.equal(h.state.resolvedMode, "compact")
    assert.equal(h.state.enrolledContextAwareness?.modeSource, "reasoningBinding")
    const witness = h.logs.filter((line) => line.message === "Mode selected")
    assert.equal(witness.length, 1, "one debug witness at first selection")
    assert.equal(witness[0].data.modeSource, "reasoningBinding")
    assert.equal(witness[0].data.apiModelId, "claude-opus-5-5")
    await h.run("msg_cp089_b")
    assert.equal(h.logs.filter((line) => line.message === "Mode selected").length, 1, "no witness without a change")
})

test("CP-ctx-089 driver: the event's API model ID decides, not the facts the accounting cache was bound from", async () => {
    // The facts (and so modelLimitsFor) name Opus 5.5; this request's event names Opus 5.0 under the same alias.
    const h = await harness({ unsetMode: true, model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    // The fixture's accounting stub binds no cache; seed the stale same-tuple binding a skipped preparation leaves.
    const stale = { providerId: "anthropic", modelId: "opus-5-5", apiModelId: "claude-opus-5-5" }
    h.state.modelLimitsFor = stale
    await h.run("msg_cp089_old", { apiModelID: "claude-opus-5" })
    assert.deepEqual(h.state.modelLimitsFor, stale, "the cache still names Opus 5.5")
    assert.equal(h.state.resolvedMode, "optimize", "Opus 5.0 is not covered; the unset default, auto, gives optimize at this 1M window")
    assert.equal(h.state.enrolledContextAwareness?.modeSource, "global")
    await h.run("msg_cp089_new", { apiModelID: "claude-opus-5-5" })
    assert.equal(h.state.resolvedMode, "compact")
    const witness = h.logs.filter((line) => line.message === "Mode selected")
    assert.deepEqual(witness.map((line) => line.data.mode), ["optimize", "compact"])
})

test("CP-ctx-089 driver: an explicit global mode outranks the built-in choice; request-only keeps its optimize fallback", async () => {
    const explicit = await harness({ model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    await explicit.run("msg_cp089_explicit")
    assert.equal(explicit.state.resolvedMode, "optimize")
    assert.equal(explicit.state.enrolledContextAwareness?.modeSource, "global")
    const allow = await harness({ unsetMode: true, model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    await allow.run("msg_cp089_allow", { policy: "allow" })
    assert.equal(allow.state.resolvedMode, "optimize", "compact needs stored delivery")
    assert.equal(allow.state.enrolledContextAwareness?.modeSource, "reasoningBinding")
})

// CP-ctx-089 D7: Core can retry under the same row on another route or delivery policy. Every attempt chooses its own
// mode; the row's capture and stored write still happen once.
const RENEWAL = "## Structured Context Renewal"
const systemText = (run: { event: IcmV2ContextEvent }) =>
    run.event.system.map((part) => (part.type === "text" ? part.text : "")).join("\n")

test("CP-ctx-089 D7: a same-row retry under request-only leaves compact for optimize, without a second capture", async () => {
    const h = await harness({ unsetMode: true, checkpoint: true, model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    const first = await h.run("msg_cp089_retry")
    assert.equal(h.state.resolvedMode, "compact")
    assert.ok(systemText(first).includes(RENEWAL))
    const retry = await h.run("msg_cp089_retry", { attempt: 1, policy: "allow" })
    assert.equal(h.state.resolvedMode, "optimize", "compact needs stored delivery on THIS attempt")
    assert.ok(!systemText(retry).includes(RENEWAL), "no compact prompt beside request-only delivery")
    assert.equal(h.counts().captures, 1)
    assert.equal(h.counts().writes, 1)
    await h.run("msg_cp089_retry", { attempt: 2, policy: "allow" })
    assert.equal(h.counts().captures, 1)
    assert.equal(h.counts().writes, 1)
})

test("CP-ctx-089 D7: a same-row retry on a route with an exact rule follows that rule; an unchanged retry is identical", async () => {
    const h = await harness({ unsetMode: true, checkpoint: true, model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    h.config.contextAwareness.modelModes = { "anthropic/fable-5-2": "optimize" }
    const first = await h.run("msg_cp089_switch")
    const same = await h.run("msg_cp089_switch", { attempt: 1 })
    assert.deepEqual(first.request, same.request, "an unchanged retry sends the same request")
    assert.equal(h.state.resolvedMode, "compact")
    const switched = await h.run("msg_cp089_switch", {
        attempt: 2,
        model: { id: "fable-5-2", providerID: "anthropic" } as PreRenderFacts["model"],
        apiModelID: "claude-fable-5-2",
    })
    assert.equal(h.state.resolvedMode, "optimize")
    assert.equal(h.state.enrolledContextAwareness?.modeSource, "modelMode")
    assert.ok(!systemText(switched).includes(RENEWAL))
    assert.equal(h.counts().captures, 1)
    assert.equal(h.counts().writes, 1)
})

test("CP-ctx-089: the request's own agent chooses the mode, not the agent the accounting cache last bound", async () => {
    const h = await harness({ unsetMode: true, model: OPUS_ALIAS, apiModelID: "claude-opus-5-5" })
    h.config.contextAwareness.agentOverrides = { "state-manager": { mode: "cyclic" } }
    const interval = h.state.enrolledContextAwareness!.accumulationInterval
    h.state.agentName = "some-other-agent"
    await h.run("msg_cp089_agent", { agent: "state-manager" })
    assert.equal(h.state.resolvedMode, "cyclic")
    assert.equal(h.state.enrolledContextAwareness?.modeSource, "agentOverride")
    assert.deepEqual(h.state.enrolledContextAwareness?.accumulationInterval, interval, "numeric policy stays pinned")
    const witness = h.logs.filter((line) => line.message === "Mode selected").at(-1)
    assert.equal(witness?.data.servingModel, "anthropic/opus-5-5")
    assert.equal(witness?.data.agent, "state-manager")
})
