import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { delimiter } from "node:path"
import { tool } from "../lib/host/tool"
import { cliIdentity } from "../lib/host/cli-env"
import { createShellEnvironment } from "../lib/host/v2/shell"
import { Activation } from "../lib/host/v2/activation"
import { acquireSweepLock, readSweepLockOwner } from "../lib/log-maintenance/lock"
import { Logger, flushLogs } from "../lib/logger"
import { sendIgnoredMessage } from "../lib/ui/notification"
import { sendToast, type NotificationSink } from "../lib/host/notifications"
import tui, { type IcmTuiContext } from "../tui"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("CP-ctx-074 architecture-independent scaffold", () => {
    it("identity tool helper preserves v1", () => {
        const definition = {
            description: "unchanged",
            args: { value: tool.schema.string() },
            execute: async () => "result",
        }
        assert.equal(tool(definition), definition)
    })

    it("SHELL-1: the v2 CLI reads only host-set identities; v1 keeps its own names", () => {
        const both = {
            ICM_SESSION_ID: "v1",
            OPENCODE_SESSION_ID: "v2",
            ICM_CALL_ID: "old",
            OPENCODE_TOOL_CALL_ID: "new",
        }
        // CP-ctx-074 §2.5 Revision 10: the v2 CLI never falls back to ICM_* names.
        assert.deepEqual(cliIdentity(both, "v2"), { sessionID: "v2", callID: "new" })
        assert.deepEqual(cliIdentity({ ICM_SESSION_ID: "v1", ICM_CALL_ID: "old" }, "v2"), {
            sessionID: undefined,
            callID: undefined,
        })
        assert.deepEqual(cliIdentity({ OPENCODE_SESSION_ID: "v2" }, "v2"), {
            sessionID: "v2",
            callID: undefined,
        })
        assert.deepEqual(cliIdentity({}, "v2"), { sessionID: undefined, callID: undefined })
        assert.deepEqual(cliIdentity(both, "v1"), { sessionID: "v1", callID: "old" })
        // Outside the v2 packet build, the module's own host is v1.
        assert.deepEqual(cliIdentity(both), { sessionID: "v1", callID: "old" })
    })

    it("SHELL-2: owned Core tool/session sources get their route; absent/foreign sources get none", () => {
        // CP-ctx-086: each listener mints a credential for exactly the source it is handed.
        const a = {
            url: "http://127.0.0.1:1",
            mint: (s: { type: string; messageID: string }) => `A:${s.type}:${s.messageID}`,
            runtime: "bun",
            cli: "a.js",
            shim: "a-bin",
        }
        const b = {
            ...a,
            url: "http://127.0.0.1:2",
            mint: (s: { type: string; messageID: string }) => `B:${s.type}:${s.messageID}`,
            cli: "b.js",
            shim: "b-bin",
        }
        const source = {
            type: "tool" as const,
            sessionID: "actual-session",
            messageID: "msg_shell",
            callID: "actual-call",
        }
        const userSource = {
            type: "session" as const,
            sessionID: "other-enrolled-session",
            messageID: "msg_user_shell",
        }
        const owned = (event: { source?: { sessionID: string } }) =>
            event.source?.sessionID === source.sessionID
        const userOwned = (event: { source?: { sessionID: string } }) =>
            event.source?.sessionID === userSource.sessionID
        const first = {
            env: {
                PATH: "prior",
                ICM_SESSION_ID: "stale",
                ICM_CALL_ID: "stale",
                OPENCODE_SESSION_ID: "stale",
                OPENCODE_TOOL_CALL_ID: "stale",
            } as Record<string, string>,
            source,
        }
        const second = { env: { PATH: "prior" } as Record<string, string>, source: userSource }
        createShellEnvironment(a, owned, process.platform, {})(first)
        createShellEnvironment(b, userOwned, process.platform, {})(second)
        assert.equal(first.env.ICM_IPC_URL, a.url)
        assert.equal(first.env.ICM_IPC_TOKEN, "A:tool:msg_shell")
        assert.equal(second.env.ICM_IPC_TOKEN, "B:session:msg_user_shell")
        assert.equal(first.env.PATH, "a-bin" + delimiter + "prior")
        assert.equal(second.env.PATH, "b-bin" + delimiter + "prior")
        assert.equal(second.env.ICM_MESSAGE_ID, userSource.messageID)
        assert.equal(second.env.ICM_SHELL_SOURCE, "session")
        assert.deepEqual(cliIdentity(second.env, "v2"), {
            sessionID: userSource.sessionID,
            callID: undefined,
            messageID: userSource.messageID,
            shellSource: "session",
        })
        const inherited = {
            opencode_session_id: "foreign",
            Opencode_Tool_Call_Id: "foreign-call",
            Icm_Ipc_Token: "foreign-token",
            Icm_Message_Id: "foreign-message",
            Icm_Shell_Source: "session",
        }
        const windows = {
            env: { Path: "prior", PATH: "confusable", ...inherited } as Record<string, string>,
            source,
        }
        createShellEnvironment(a, owned, "win32", inherited)(windows)
        assert.equal(windows.env.Path, "a-bin;prior")
        assert.equal(windows.env.PATH, undefined)
        for (const key of Object.keys(inherited)) assert.equal(windows.env[key], "", key)
        const posix = {
            env: { Path: "untouched", PATH: "prior" } as Record<string, string>,
            source,
        }
        createShellEnvironment(a, owned, "linux", {})(posix)
        assert.equal(posix.env.Path, "untouched")
        assert.equal(posix.env.PATH, "a-bin:prior")
        const operator = {
            env: { PATH: "prior", ICM_IPC_TOKEN: "inherited", ...inherited } as Record<string, string>,
        }
        // Even a permissive selector cannot turn a caller with no Core source into a session shell.
        createShellEnvironment(a, () => true, process.platform, {})(operator)
        assert.equal(operator.env.ICM_IPC_TOKEN, "")
        assert.equal(operator.env.ICM_IPC_URL, "")
        assert.equal(operator.env.ICM_RUNTIME, "")
        assert.equal(operator.env.ICM_CLI, "")
        assert.equal(operator.env.PATH, "prior")
        if (process.platform === "win32")
            for (const key of Object.keys(inherited)) assert.equal(operator.env[key], "", key)
        const foreign = {
            env: { PATH: "prior", ICM_IPC_TOKEN: "inherited" } as Record<string, string>,
            source: { ...source, sessionID: "foreign-session" },
        }
        createShellEnvironment(a, owned, process.platform, {})(foreign)
        assert.equal(foreign.env.ICM_IPC_TOKEN, "")
        assert.equal(foreign.env.PATH, "prior")
        const missingCall = {
            env: {} as Record<string, string>,
            source: { ...source, callID: "" },
        }
        createShellEnvironment(a, owned, process.platform, {})(missingCall)
        assert.equal(missingCall.env.ICM_IPC_TOKEN, "")
        const deferred = { env: {} as Record<string, string> }
        createShellEnvironment(a, undefined, process.platform, {})(deferred)
        assert.equal(deferred.env.ICM_IPC_TOKEN, "")
        assert.equal(deferred.env.ICM_IPC_URL, "")
        assert.deepEqual(cliIdentity(operator.env, "v2"), { sessionID: undefined, callID: undefined })
        // Shadowed with "", not deleted: the later process.env merge cannot restore a native ID.
        for (const env of [operator.env, first.env, second.env])
            for (const key of ["OPENCODE_SESSION_ID", "OPENCODE_TOOL_CALL_ID"])
                assert.equal(env[key], "", key)
        assert.equal(first.env.ICM_SESSION_ID, source.sessionID)
        assert.equal(first.env.ICM_CALL_ID, source.callID)
        // The host's caller-specific callback runs after this hook.
        first.env.OPENCODE_SESSION_ID = "actual-session"
        first.env.OPENCODE_TOOL_CALL_ID = "actual-call"
        assert.deepEqual(cliIdentity(first.env, "v2"), {
            sessionID: "actual-session",
            callID: "actual-call",
            messageID: source.messageID,
            shellSource: "tool",
        })
    })
    it("LIFE-1: disposal cancels delayed warnings and releases only its own locks", async () => {
        const root = await mkdtemp(join(tmpdir(), "icm3-lock-"))
        const other = await mkdtemp(join(tmpdir(), "icm3-peer-"))
        const a = new Activation()
        const b = new Activation()
        let fired = false
        try {
            const options = {
                sweepIntervalHours: 0,
                clock: () => new Date(),
                scheduleHeartbeat: false,
            }
            const first = await acquireSweepLock({ ...options, logRoot: root, activation: a })
            const peer = await acquireSweepLock({ ...options, logRoot: other, activation: b })
            assert.equal(first.status, "acquired")
            assert.equal(peer.status, "acquired")
            const contested = await acquireSweepLock({ ...options, logRoot: root, activation: b })
            assert.deepEqual(contested, { status: "not-acquired", reason: "held-by-live-owner" })
            const owner = await readSweepLockOwner(root, new Date())
            assert.equal(owner.kind, "owner")
            if (owner.kind === "owner") assert.equal(owner.activation, a.token)
            a.defer(() => {
                fired = true
            }, 10)
            await a.dispose()
            await new Promise((resolve) => setTimeout(resolve, 25))
            assert.equal(fired, false)
            assert.deepEqual(await readSweepLockOwner(root, new Date()), { kind: "absent" })
            assert.equal((await readSweepLockOwner(other, new Date())).kind, "owner")
            assert.deepEqual(await acquireSweepLock({ ...options, logRoot: root, activation: a }), {
                status: "not-acquired",
                reason: "activation-closed",
            })
        } finally {
            await a.dispose()
            await b.dispose()
            await rm(root, { recursive: true, force: true })
            await rm(other, { recursive: true, force: true })
        }
    })

    it("LIFE-2: activation logging drains without adding process handlers", async () => {
        const beforeExit = process.listenerCount("beforeExit")
        const exit = process.listenerCount("exit")
        const logger = new Logger(true, "off", false)
        logger.forSession("icm3-lifecycle-unit").info("activation-owned write")
        await flushLogs()
        assert.equal(process.listenerCount("beforeExit"), beforeExit)
        assert.equal(process.listenerCount("exit"), exit)
    })

    it("UI-1: injected notifications never admit a model message; v1 keeps noReply/ignored", async () => {
        const outputs: unknown[] = []
        const sink: NotificationSink = {
            toast: async (sessionID, body) => {
                outputs.push({ sessionID, body })
            },
            report: async (sessionID, text) => {
                outputs.push({ sessionID, text })
            },
        }
        const client = { notifications: sink }
        const logger = new Logger(false)
        await sendToast(client, "session-A", { body: { message: "notice" } })
        assert.deepEqual(outputs, [{ sessionID: "session-A", body: { message: "notice" } }])
        let admitted: any
        const v1 = {
            session: {
                prompt: async (input: unknown) => {
                    admitted = input
                },
            },
        }
        await sendIgnoredMessage(v1, "legacy", "legacy-report", {}, logger)
        assert.equal(admitted.path.id, "legacy")
        assert.equal(admitted.body.noReply, true)
        assert.deepEqual(admitted.body.parts, [
            { type: "text", text: "legacy-report", ignored: true },
        ])
    })

    it("UI-2: fast TUI subscriptions filter Location/workspace, present and unsubscribe", async () => {
        const handlers = new Map<string, (event: any) => void>()
        const shown: any[] = []
        let unsubscribed = 0
        const context: IcmTuiContext = {
            location: { directory: "A", workspaceID: "one" },
            client: {
                rpc: () => ({
                    events: {
                        on: (name: string, handler: (event: any) => void) => {
                            handlers.set(name, handler)
                            return () => {
                                unsubscribed++
                                handlers.delete(name)
                            }
                        },
                    },
                }),
            },
            ui: {
                toast: {
                    show: (value) => {
                        shown.push(value)
                    },
                },
                dialog: {
                    alert: async (value) => {
                        shown.push(value)
                    },
                },
            },
        }
        const cleanup = tui.setup(context)
        assert.equal(typeof cleanup, "function")
        handlers.get("toast")!({
            data: { directory: "B", workspaceID: "one", sessionID: "foreign", message: "no" },
        })
        handlers.get("toast")!({
            data: { directory: "A", workspaceID: "two", sessionID: "foreign", message: "no" },
        })
        handlers.get("toast")!({
            data: { directory: "A", workspaceID: "one", sessionID: "own", message: "yes" },
        })
        handlers.get("report")!({
            data: {
                directory: "A",
                workspaceID: "one",
                sessionID: "own",
                text: "full report",
                kind: "command",
            },
        })
        assert.equal(shown.length, 2)
        assert.equal(shown[0].sessionID, "own")
        assert.deepEqual(shown[1], { title: "ICM", message: "full report" })
        handlers.get("report")!({
            data: {
                directory: "A",
                workspaceID: "one",
                sessionID: "own",
                text: "notice",
                kind: "notice",
            },
        })
        assert.deepEqual(shown[2], { title: "ICM", message: "notice", sessionID: "own" })
        cleanup()
        assert.equal(unsubscribed, 2)
        assert.equal(handlers.size, 0)
    })
})
