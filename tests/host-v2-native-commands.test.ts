import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2State, encodeIcmV2State, decodeIcmV2State } from "../lib/host/v2/state"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { handleInitManagement } from "../lib/commands/init-management"
import { handleReset } from "../lib/commands/reset"
import { cliIdentity } from "../lib/host/cli-env"
import {
    createShellEnvironment,
    SHADOWED_IDENTITIES,
    shellMayReceiveIpc,
} from "../lib/host/v2/shell"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { runLocalMutation } from "../lib/state/mutation-lane"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"
import type { IpcPayload } from "../lib/ipc-server"

const mid = "msg_native_shell" as any
const call = "call_native_shell"
const log: any = { forSession: () => log, warn() {}, info() {}, error() {}, debug() {} }
// Initial history keeps sequence 2; a row that arrives after enrollment must take the next durable sequence.
/** CP-ctx-086: the stored states an invoker can be in; only `live` may authorize. */
type InvokerVariant =
    | "live"
    | "completed" // terminal status + completion time
    | "status-only" // terminal status, completion time missing
    | "time-only" // still `running`, but a completion time is set
    | "streaming" // admitted input not yet run: unresolved, not "finished"
    | "executed" // a provider-executed (hosted) part, otherwise live
const shellInput = (variant: InvokerVariant = "live") => ({
    id: mid,
    type: "shell",
    command: "icm-cmd init-management",
    shellID: "sh_123456789abc",
    status: variant === "completed" || variant === "status-only" ? "exited" : "running",
    ...(variant === "completed" || variant === "status-only" ? { exit: 0 } : {}),
    time: { created: 2, ...(variant === "completed" || variant === "time-only" ? { completed: 3 } : {}) },
})
const toolInput = (name = "shell", variant: InvokerVariant = "live") => ({
    id: mid,
    type: "assistant",
    agent: "build",
    model: facts().model,
    content: [
        {
            type: "tool",
            id: call,
            name,
            ...(variant === "executed" ? { executed: true } : {}),
            state:
                variant === "streaming"
                    ? { status: "streaming", input: "" }
                    : variant === "completed" || variant === "status-only"
                      ? {
                            status: "completed",
                            input: { command: "icm-cmd init-management" },
                            content: [{ type: "text", text: "done" }],
                        }
                      : { status: "running", input: { command: "icm-cmd init-management" }, metadata: {} },
            time: {
                created: 2,
                ...(variant === "streaming" ? {} : { ran: 2 }),
                ...(variant === "completed" || variant === "time-only" ? { completed: 3 } : {}),
            },
        },
    ],
    time: { created: 2 },
})
const shellRow = (seq = 2, variant: InvokerVariant = "live") => ({ seq, message: decodeRow(shellInput(variant)) })
const toolRow = (name = "shell", variant: InvokerVariant = "live") => ({
    seq: 2,
    message: decodeRow(toolInput(name, variant)),
})

async function harness(
    options: {
        session?: boolean
        name?: string
        reject?: boolean
        rejectCode?: "unknown-author" | "floor-window" | "handed-over"
        absent?: boolean
        stale?: boolean
        arriveAt?: number
        /** CP-ctx-086: the invoker's stored state at the start. */
        variant?: InvokerVariant
        /** CP-ctx-086: with `stale`, the invoker finishes before the rebase re-proof. */
        finishBeforeRebase?: boolean
        /** CP-ctx-086: the invoker finishes while the proof awaits its first view. */
        finishOnFirstView?: boolean
    } = {},
) {
    const rows = [
        {
            seq: 1,
            message: decodeRow({
                id: "msg_goal",
                type: "user",
                text: "goal",
                time: { created: 1 },
            }),
        },
        ...(!options.absent
            ? [options.session ? shellRow(2, options.variant) : toolRow(options.name, options.variant)]
            : []),
    ]
    const core = createFake(rows, { sessionID: SESSION })
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    const state = createSessionState()
    state.sessionId = SESSION
    applyEnrollmentContextAwarenessPolicy(state, config.contextAwareness, {
        sessionID: SESSION,
        isSubAgent: false,
        agentName: "build",
        modelId: facts().model.id,
        variant: undefined,
    })
    state.resolvedMode = "compact"
    const ownerState = createIcmV2State()
    ownerState.writerSessionID = SESSION
    ownerState.stats = { manageTokenCounter: 4, totalManageTokens: 8 }
    ownerState.accumulationAnchor = 123.5
    ownerState.labelTemplateBase = 0
    ownerState.labelTemplateHash = "held-template"
    const entry = createIcmV2SessionState() as IcmV2OwnerSession
    entry.ownerState = ownerState
    entry.policy = state
    const registration = await core.domain.register({
        owner: "icm",
        api: 1,
        owns: async () => true,
        labels: null,
        hooks: {
            preRender: async () => {},
            project: async () => ({ figure: 0, overTrigger: false }),
            floor: async () => ({}),
            prepared: async () => {},
            lifecycle: async () => {},
        },
    })
    await core.drive.enroll(facts())
    const initial = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const seed = await core.domain.commit(SESSION, {
        base: initial.revision,
        author: { kind: "operator" },
        records: [],
        state: encodeIcmV2State(ownerState),
    })
    assert.equal(seed.ok, true)
    const commits: any[] = [],
        reads: Array<readonly string[] | undefined> = []
    let tick = 0,
        delays = 0
    let first = true
    /** CP-ctx-086: Core projects the invoker's end (row, owner and phase stay as they are). */
    const finish = () => {
        const row: any = core.drive.snapshot().rows.find((item: any) => item.message.id === mid)!
        // A new message object, as a fresh read from storage would return: a body read taken
        // before this keeps its own (running) object, so stale-snapshot use stays detectable.
        row.message = decodeRow(options.session ? shellInput("completed") : toolInput(options.name ?? "shell", "completed"))
    }
    let viewed = false
    const context: ContextDomain = {
        ...core.domain,
        view: async (...args) => {
            const result = await core.domain.view(...args)
            if (options.finishOnFirstView && !viewed) {
                viewed = true
                finish()
            }
            return result
        },
        bodies: async (...args) => {
            reads.push(args[1])
            return core.domain.bodies(...args)
        },
        commit: async (id, input) => {
            commits.push(input)
            if (payload.command === "init-management") {
                assert.equal(
                    state.contextAwareness.managementPhaseActive,
                    false,
                    "candidate must precede phase install",
                )
                assert.equal(state.initManagementUsedThisEpoch, false)
            } else
                assert.equal(
                    state.resetActive,
                    false,
                    "reset candidate must precede transient elevation",
                )
            if (options.reject)
                return {
                    ok: false,
                    rejected: [{ code: options.rejectCode ?? "unknown-author", message: "control" }],
                } as any
            if (options.stale && first) {
                first = false
                const current = await core.domain.view(id, { presented: false, boundary: "latest" })
                const fresh = decodeIcmV2State(current.state)
                fresh.stats.totalManageTokens = 99
                assert.equal(
                    (
                        await core.domain.commit(id, {
                            base: current.revision,
                            author: { kind: "operator" },
                            records: [],
                            state: encodeIcmV2State(fresh),
                        })
                    ).ok,
                    true,
                )
                if (options.finishBeforeRebase) finish()
                return { ok: false, rejected: [{ code: "stale-base", message: "control" }] } as any
            }
            return core.domain.commit(id, input)
        },
    }
    const adapter = createIcmV2CommandServices({
        context,
        config,
        logger: log,
        activation: { closed: false },
        getSlot: () => entry,
        now: () => tick,
        sleep: async (ms) => {
            tick += ms
            delays++
            if (options.arriveAt === tick) core.drive.append(shellRow(core.drive.snapshot().clock + 1))
        },
    })
    const payload: IpcPayload = {
        command: "init-management",
        args: [],
        sessionId: SESSION,
        messageID: mid,
        shellSource: options.session ? "session" : "tool",
        ...(!options.session ? { invokerCallId: call } : {}),
    }
    const init = async () => {
        const authority = await adapter.authorize(payload)
        return runLocalMutation(SESSION, () =>
            handleInitManagement({
                client: {},
                state,
                config,
                logger: log,
                sessionId: SESSION,
                messages: [],
                invoker: authority.invoker,
                check: authority.beforeInstall,
                persistCandidate: (candidate) =>
                    authority.persistCandidate("init-management", candidate),
            }),
        )
    }
    return {
        core,
        state,
        config,
        entry,
        adapter,
        payload,
        init,
        reads,
        commits,
        finish,
        delays: () => delays,
        dispose: registration.dispose,
    }
}

test("native init: real handler commits exact source/seq/epoch before install and preserves unrelated K8", async () => {
    for (const session of [false, true]) {
        const h = await harness({ session })
        try {
            const outcome = await h.init().catch((error) => assert.fail(`a valid native invoker must authorize: ${String(error)}`))
            assert.equal(outcome.success, true, JSON.stringify({ outcome, commits: h.commits }))
            assert.equal(h.state.contextAwareness.managementPhaseActive, true)
            assert.equal(h.state.initManagementUsedThisEpoch, true)
            assert.equal(h.commits.length, 1)
            const write = h.commits[0]
            assert.deepEqual(write.records, [])
            assert.deepEqual(
                write.author,
                session
                    ? { kind: "operator" }
                    : { kind: "tool-call", messageID: mid, callID: call },
            )
            const stored = decodeIcmV2State(write.state)
            assert.deepEqual(stored.initControlRecord, {
                messageID: mid,
                seq: 2,
                source: session ? "session" : "tool",
                epoch: 0,
                used: false,
                // A7-02: the record carries v1's saved open-phase diagnostic from its first write.
                phaseOpen: true,
                ...(!session ? { callID: call } : {}),
            })
            assert.equal(stored.accumulationAnchor, 123.5)
            assert.equal(stored.stats.totalManageTokens, 8)
            assert.equal(stored.labelTemplateHash, "held-template")
            assert.equal(stored.writerSessionID, SESSION)
            assert.ok(
                h.reads.every((ids) => ids?.length === 1 && ids[0] === mid),
                "fence must not scan raw history",
            )
        } finally {
            await h.dispose()
        }
    }
})

test("native init: rejected Core author installs neither phase nor consumed opportunity", async () => {
    const h = await harness({ reject: true })
    try {
        const outcome = await h.init()
        assert.equal(outcome.success, false)
        assert.match(outcome.message, /could not durably record/)
        assert.equal(h.commits.length, 1)
        assert.equal(h.state.contextAwareness.managementPhaseActive, false)
        assert.equal(h.state.initManagementUsedThisEpoch, false)
        assert.equal(h.entry.ownerState.initControlRecord, null)
    } finally {
        await h.dispose()
    }
})

test("P2 native command refusals: only Part 2 codes replace the ordinary failure carrier", async () => {
    for (const code of ["unknown-author", "floor-window", "handed-over"] as const) {
        const h = await harness({ reject: true, rejectCode: code })
        try {
            if (code === "unknown-author") {
                let result: Awaited<ReturnType<typeof h.init>> | undefined
                await assert.doesNotReject(async () => { result = await h.init() })
                assert.equal(result!.success, false)
                assert.match(result!.message, /could not durably record/)
            } else await assert.rejects(h.init(), code === "floor-window"
                ? /busy.*retry after the current preparation/
                : /not managing this session now.*handed over/)
            assert.equal(h.commits.length, 1)
            assert.equal(h.state.contextAwareness.managementPhaseActive, false)
            assert.equal(h.state.initManagementUsedThisEpoch, false)
            assert.equal(h.entry.ownerState.initControlRecord, null)
        } finally { await h.dispose() }
    }
})

test("native init: one stale-base rebase keeps concurrent stats instead of transplanting the first candidate", async () => {
    const h = await harness({ stale: true })
    try {
        const outcome = await h.init()
        assert.equal(outcome.success, true, JSON.stringify({ outcome, commits: h.commits }))
        assert.equal(h.commits.length, 2)
        assert.equal(decodeIcmV2State(h.commits[1].state).stats.totalManageTokens, 99)
    } finally {
        await h.dispose()
    }
})

test("native invoker: missing/forged/wrong-source/non-native calls refuse; absent ! row waits only the bounded interval", async () => {
    const h = await harness()
    try {
        await assert.rejects(
            h.adapter.authorize({ ...h.payload, invokerCallId: undefined }),
            /no invoking native shell/,
        )
        await assert.rejects(
            h.adapter.authorize({ ...h.payload, invokerCallId: "wrong" }),
            /could not be resolved/,
        )
        await assert.rejects(
            h.adapter.authorize({ ...h.payload, messageID: "msg_wrong" }),
            /could not be resolved/,
        )
        await assert.rejects(
            h.adapter.authorize({ ...h.payload, shellSource: "session", invokerCallId: undefined }),
            /could not be resolved/,
        )
        assert.equal(h.commits.length, 0)
    } finally {
        await h.dispose()
    }
    const other = await harness({ name: "bash" })
    try {
        await assert.rejects(other.adapter.authorize(other.payload), /could not be resolved/)
    } finally {
        await other.dispose()
    }
    const absent = await harness({ session: true, absent: true })
    try {
        await assert.rejects(absent.adapter.authorize(absent.payload), /could not be resolved/)
        assert.equal(absent.delays(), 40)
        assert.equal(absent.commits.length, 0)
    } finally {
        await absent.dispose()
    }
})

test("native ! shell: a genuine row arriving during the bounded wait authorizes the operator commit", async () => {
    const h = await harness({ session: true, absent: true, arriveAt: 100 })
    try {
        const outcome = await h.init()
        assert.equal(outcome.success, true, outcome.message)
        assert.equal(h.delays(), 2)
        assert.equal(h.commits[0].author.kind, "operator")
    } finally {
        await h.dispose()
    }
})

test("native reset: failed candidate changes nothing; accepted candidate settles credit before transient reset", async () => {
    const h = await harness()
    try {
        h.state.contextAwareness.activated = true
        h.state.capacityManagementOccurred = true
        h.config.contextAwareness.reset.enabled = true
        observeManagementTools(
            { tools: { prune: {}, "execute-management": {} } } as any,
            h.state,
            h.config,
        )
        let persisted = 0
        const base = {
            client: {},
            state: h.state,
            config: h.config,
            logger: log,
            sessionId: SESSION,
            messages: [],
        }
        await assert.rejects(
            handleReset({
                ...base,
                persistCandidate: async () => {
                    persisted++
                    return false
                },
            }),
            /could not be persisted/,
        )
        assert.equal(persisted, 1)
        assert.equal(h.state.resetActive, false)
        assert.equal(h.state.allPromoted, false)
        assert.equal(h.state.contextAwareness.managementPhaseActive, false)
        h.state.contextAwareness.managementPhaseActive = true
        h.state.phaseHadManagementTool = true
        assert.equal(
            (
                await handleReset({
                    ...base,
                    persistCandidate: async (candidate) => {
                        assert.equal(h.state.resetActive, false)
                        assert.equal(h.state.contextAwareness.managementCycleCount, 0)
                        assert.equal(
                            (candidate.session.contextAwareness as any).managementCycleCount,
                            1,
                        )
                        return true
                    },
                })
            ).success,
            true,
        )
        assert.equal(h.state.contextAwareness.managementCycleCount, 1)
        assert.equal(h.state.resetActive, true)
    } finally {
        await h.dispose()
    }
})

test("native reset: real handler and Core writer retire the control and settle only earned cycle history", async () => {
    const h = await harness()
    try {
        h.payload.command = "reset"
        const current = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        const stored = decodeIcmV2State(current.state)
        stored.activated = true
        stored.capacityManagementOccurred = true
        stored.initControlRecord = {
            source: "tool",
            messageID: mid,
            seq: 2,
            callID: call,
            epoch: 0,
            used: false,
        }
        const seed = await h.core.domain.commit(SESSION, {
            base: current.revision,
            author: { kind: "operator" },
            records: [],
            state: encodeIcmV2State(stored),
        })
        assert.equal(seed.ok, true)
        h.entry.ownerState = stored
        h.state.contextAwareness.activated = true
        h.state.capacityManagementOccurred = true
        h.state.contextAwareness.managementPhaseActive = true
        h.state.phaseHadManagementTool = true
        h.config.contextAwareness.reset.enabled = true
        observeManagementTools(
            { tools: { prune: {}, "execute-management": {} } } as any,
            h.state,
            h.config,
        )
        const authority = await h.adapter.authorize(h.payload)
        const outcome = await runLocalMutation(SESSION, () =>
            handleReset({
                client: {},
                state: h.state,
                config: h.config,
                logger: log,
                sessionId: SESSION,
                messages: [],
                invoker: authority.invoker,
                check: authority.beforeInstall,
                persistCandidate: (candidate) => authority.persistCandidate("reset", candidate),
            }),
        )
        assert.equal(outcome.success, true)
        assert.equal(h.state.resetActive, true)
        const after = decodeIcmV2State(h.commits[0].state)
        assert.equal(after.initControlRecord, null)
        assert.equal(after.managementCycleCount, 1)
        assert.equal(after.capacityManagementOccurred, true)
        assert.equal(after.accumulationAnchor, 123.5)
        assert.deepEqual(after.stats, stored.stats)
        assert.equal(after.labelTemplateHash, stored.labelTemplateHash)
    } finally {
        await h.dispose()
    }
})

test("native shell environment and CLI: exact source only, inherited variants cleared, v1 default unchanged", () => {
    const coords = {
        url: "http://127.0.0.1:1",
        // CP-ctx-086: the credential names the exact source the hook was handed.
        mint: (s: { type: string; sessionID: string; messageID: string; callID?: string }) =>
            `owned:${s.type}:${s.sessionID}:${s.messageID}:${s.callID ?? "-"}`,
        runtime: "bun",
        cli: "v2-cli.js",
        shim: "bin",
    }
    const inherited = {
        opencode_session_id: "foreign",
        Icm_Ipc_Token: "foreign",
        ICM_RUNTIME: "foreign",
    }
    const hook = createShellEnvironment(
        coords,
        (event) => shellMayReceiveIpc(event, (id) => id === SESSION),
        "win32",
        inherited,
    )
    for (const source of [
        undefined,
        { type: "tool", sessionID: "other", messageID: mid, callID: call },
    ]) {
        const event: any = { env: { Path: "native", ...inherited }, source }
        hook(event)
        assert.equal(event.env.ICM_IPC_TOKEN, "")
        assert.equal(event.env.Icm_Ipc_Token, "")
        assert.equal(event.env.Path, "native")
    }
    for (const type of ["tool", "session"] as const) {
        const event: any = {
            env: { Path: "native", ...inherited },
            source: {
                type,
                sessionID: SESSION,
                messageID: mid,
                ...(type === "tool" ? { callID: call } : {}),
            },
        }
        hook(event)
        assert.equal(event.env.ICM_IPC_TOKEN, `owned:${type}:${SESSION}:${mid}:${type === "tool" ? call : "-"}`)
        assert.equal(event.env.ICM_MESSAGE_ID, mid)
        assert.equal(event.env.ICM_SHELL_SOURCE, type)
        assert.equal(event.env.ICM_SESSION_ID, SESSION)
        assert.equal(
            event.env.OPENCODE_SESSION_ID,
            "",
            "Core tool callback, not this hook, sets native IDs",
        )
        assert.equal(event.env.opencode_session_id, "")
        assert.ok(SHADOWED_IDENTITIES.every((key) => key in event.env))
        if (type === "tool") {
            event.env.OPENCODE_SESSION_ID = SESSION
            event.env.OPENCODE_TOOL_CALL_ID = call
        }
        assert.equal(cliIdentity(event.env, "v2").sessionID, SESSION)
        assert.equal(cliIdentity(event.env, "v2").messageID, mid)
        assert.equal(event.env.Path, "bin;native")
    }
    assert.equal(cliIdentity({ ICM_SESSION_ID: "foreign" }, "v2").sessionID, undefined)
    assert.deepEqual(cliIdentity({ ICM_SESSION_ID: "old", ICM_CALL_ID: "call-old" }), {
        sessionID: "old",
        callID: "call-old",
    })
})

// === CP-ctx-086 §2.4 — the invoker must be stored as running at the last proof ===

const FINISHED = /the shell call that ran it has already finished/
const UNRESOLVED = /could not be resolved/

test("CP-ctx-086 liveness: each conjunct on each source; streaming and hosted parts are unresolved, not finished", async () => {
    for (const session of [false, true]) {
        for (const variant of ["completed", "status-only", "time-only"] as const) {
            const h = await harness({ session, variant })
            try {
                await assert.rejects(h.adapter.authorize(h.payload), FINISHED, `${session ? "!" : "tool"} ${variant}`)
                assert.equal(h.commits.length, 0)
            } finally {
                await h.dispose()
            }
        }
        const live = await harness({ session })
        try {
            await assert.doesNotReject(live.adapter.authorize(live.payload), `${session ? "!" : "tool"} live control`)
        } finally {
            await live.dispose()
        }
    }
    for (const variant of ["streaming", "executed"] as const) {
        const h = await harness({ variant })
        try {
            await assert.rejects(
                h.adapter.authorize(h.payload),
                (error: Error) => UNRESOLVED.test(error.message) && !FINISHED.test(error.message),
                variant,
            )
        } finally {
            await h.dispose()
        }
    }
})

test("CP-ctx-086 liveness is judged on a fresh read after the view awaits, not the arrival snapshot", async () => {
    for (const session of [false, true]) {
        // Core projects the end while prove awaits its view: the arrival read saw `running`.
        const h = await harness({ session, finishOnFirstView: true })
        try {
            await assert.rejects(h.adapter.authorize(h.payload), FINISHED)
            assert.equal(h.commits.length, 0)
        } finally {
            await h.dispose()
        }
    }
})

test("CP-ctx-086 confirmLive: proves the stored invoker again and refuses once it has finished", async () => {
    for (const session of [false, true]) {
        const h = await harness({ session })
        try {
            const authority = await h.adapter.authorize(h.payload)
            await assert.doesNotReject(authority.confirmLive())
            h.finish()
            await assert.rejects(authority.confirmLive(), FINISHED)
        } finally {
            await h.dispose()
        }
    }
})

async function armReset(h: Awaited<ReturnType<typeof harness>>) {
    h.payload.command = "reset"
    const current = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const stored = decodeIcmV2State(current.state)
    stored.activated = true
    stored.capacityManagementOccurred = true
    const seed = await h.core.domain.commit(SESSION, {
        base: current.revision,
        author: { kind: "operator" },
        records: [],
        state: encodeIcmV2State(stored),
    })
    assert.equal(seed.ok, true)
    h.entry.ownerState = stored
    h.state.contextAwareness.activated = true
    h.state.capacityManagementOccurred = true
    h.state.contextAwareness.managementPhaseActive = true
    h.state.phaseHadManagementTool = true
    h.config.contextAwareness.reset.enabled = true
    observeManagementTools({ tools: { prune: {}, "execute-management": {} } } as any, h.state, h.config)
}

async function durable(h: Awaited<ReturnType<typeof harness>>, finishAfterAuthorize = false) {
    const command = h.payload.command as "init-management" | "reset"
    const authority = await h.adapter.authorize(h.payload)
    if (finishAfterAuthorize) h.finish()
    const input = {
        client: {},
        state: h.state,
        config: h.config,
        logger: log,
        sessionId: SESSION,
        messages: [],
        invoker: authority.invoker,
        check: authority.beforeInstall,
        persistCandidate: (candidate: any) => authority.persistCandidate(command, candidate),
    }
    return runLocalMutation(SESSION, () =>
        command === "reset" ? handleReset(input) : handleInitManagement(input),
    ).then(
        (result) => ({ result, error: undefined as Error | undefined }),
        (error: Error) => ({ result: undefined, error }),
    )
}

test("CP-ctx-086 durable writes: an invoker that finished before compose or before the rebase commits and installs nothing", async () => {
    for (const command of ["init-management", "reset"] as const) {
        for (const when of ["before-compose", "before-rebase"] as const) {
            const h = await harness(when === "before-rebase" ? { stale: true, finishBeforeRebase: true } : {})
            try {
                if (command === "reset") await armReset(h)
                const priorCycles = h.state.contextAwareness.managementCycleCount
                const seededCommits = h.commits.length
                const { result, error } = await durable(h, when === "before-compose")
                const message = error?.message ?? result?.message ?? ""
                assert.ok(error || result?.success === false, `${command} ${when}: refused`)
                assert.match(message, FINISHED, `${command} ${when}`)
                // before-compose submits nothing; before-rebase only the stale first attempt.
                assert.equal(h.commits.length - seededCommits, when === "before-rebase" ? 1 : 0, `${command} ${when} commits`)
                assert.equal(h.state.initManagementUsedThisEpoch, false, `${command} ${when}: no opportunity spent`)
                assert.equal(h.state.resetActive, false, `${command} ${when}: no reset installed`)
                assert.equal(h.state.contextAwareness.managementCycleCount, priorCycles)
                if (command === "init-management")
                    assert.equal(h.state.contextAwareness.managementPhaseActive, false, `${command} ${when}: no phase installed`)
            } finally {
                await h.dispose()
            }
        }
        // Still-running control through the same forced rebase: the write lands.
        const control = await harness({ stale: true })
        try {
            if (command === "reset") await armReset(control)
            const seededCommits = control.commits.length
            const { result, error } = await durable(control)
            assert.equal(error, undefined, `${command} control: ${error?.message}`)
            assert.equal(result!.success, true, `${command} control: ${result!.message}`)
            assert.equal(control.commits.length - seededCommits, 2)
        } finally {
            await control.dispose()
        }
    }
})
