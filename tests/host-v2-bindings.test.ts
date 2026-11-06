import assert from "node:assert/strict"
import { it } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { registerManagementTools, registeredEffect } from "../lib/host/v2/tools"
import { appendNativeShellReset } from "../lib/host/v2/reset"
import { renderResetMethodBlock } from "../lib/messages/reset-carrier"
import { createSessionState } from "../lib/state/state"
import { Activation } from "../lib/host/v2/activation"
import { acquireSweepLock, readSweepLockOwner } from "../lib/log-maintenance/lock"
import { Logger } from "../lib/logger"
import { runNativeCommand, createOperatorOutput } from "../lib/host/v2/operator"
import { coordinationHolder, COORDINATION_PROTOCOL_VERSION } from "../lib/host/coordination"

function moduleGeneration(path: string, generation: string) {
    const url = new URL(path, import.meta.url)
    url.searchParams.set("icm-generation", generation)
    return import(url.href)
}

const native = {
    sessionID: "session",
    agent: "executing-agent",
    messageID: "assistant",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => {},
}

/** The permission fake answers the host's question, never an ICM classifier. */
function registrationHost(tools: any[], calls: any[] = [], defaults: any[] = []) {
    assert.equal(defaults.length, 0)
    return {
        location: { directory: "work" },
        permission: {
            defaults: async (rules: any[]) => {
                defaults.push(...structuredClone(rules))
                return {
                    dispose: async () => {
                        defaults.length = 0
                    },
                }
            },
            assert: async (input: any) => {
                calls.push(structuredClone(input))
            },
        },
        tool: {
            transform: async (fn: any) => {
                fn({ add: (tool: any) => tools.push(tool) })
                return {
                    dispose: async () => {
                        tools.length = 0
                    },
                }
            },
        },
    } as any
}

for (const effect of ["allow", "ask", "deny"] as const) {
    it(`TOOL-${effect}: registration switch and per-invocation host decision; native identity and unmodified content`, async () => {
        const tools: any[] = []
        const calls: any[] = []
        const defaults: any[] = []
        let ran = 0,
            received: any
        const definition = {
            description: "verbatim description",
            args: {},
            execute: async (_: any, ctx: any) => {
                // A retained handler's legacy petition must not add a second prompt.
                await ctx.ask({
                    permission: "compress",
                    patterns: ["*"],
                    always: ["*"],
                    metadata: {},
                })
                ran++
                received = ctx
                return "same result"
            },
        }
        const registration = await registerManagementTools(
            registrationHost(tools, calls, defaults),
            { compress: { effect, tool: definition } },
        )
        assert.equal(registeredEffect(effect), effect !== "deny")
        // deny: not registered, so the host's tool snapshot never offers it.
        assert.equal(tools.length, effect === "deny" ? 0 : 1)
        assert.deepEqual(
            defaults,
            effect === "deny" ? [] : [{ action: "compress", resource: "*", effect: "allow" }],
        )
        if (effect === "deny") {
            assert.equal(ran, 0)
            assert.equal(calls.length, 0)
            return
        }
        assert.equal(tools[0].name, "compress")
        assert.equal(tools[0].description, definition.description)
        assert.deepEqual(tools[0].options, { codemode: false })
        assert.deepEqual(await tools[0].execute({}, native), { content: "same result" })
        assert.equal(ran, 1)
        assert.equal(received.callID, native.id)
        assert.equal(received.messageID, native.messageID)
        assert.equal(received.abort, native.signal)
        assert.deepEqual(calls, [{
            sessionID: native.sessionID,
            agent: native.agent,
            action: "compress",
            resources: ["*"],
            save: ["*"],
            source: { type: "tool", messageID: native.messageID, id: native.id },
        }])
        await registration.dispose()
        assert.equal(defaults.length, 0)
        assert.equal(tools.length, 0)
    })
}

it("TOOL-closed: a closed activation refuses before core effects", async () => {
    const tools: any[] = []
    let ran = false
    let active = true
    await registerManagementTools(
        registrationHost(tools),
        {
            prune: {
                effect: "allow",
                tool: {
                    description: "d",
                    args: {},
                    execute: async () => {
                        ran = true
                        return "bad"
                    },
                },
            },
        },
        () => active,
    )
    active = false
    await assert.rejects(tools[0].execute({}, native), /activation is closed/)
    assert.equal(ran, false)
})
it("RESET-1: native shell keeps bounded output, every content item and metadata before marking appended", () => {
    for (const content of [
        "x".repeat(51_200),
        [
            { type: "text", text: "first" },
            { type: "file", uri: "file:///fixture", mime: "text/plain" },
            { type: "text", text: "last" },
        ],
    ]) {
        const state = createSessionState()
        state.resetActive = true
        state.resetCarrier = { invoker: { callId: "call", messageId: "assistant" }, appended: false } as any
        const metadata = { truncated: false, preserved: "yes" }
        const event: any = {
            ...native,
            tool: "shell",
            status: "completed",
            result: { content, metadata, output: { ignored: true } },
        }
        assert.equal(
            appendNativeShellReset(event, (id) => (id === "session" ? state : undefined), new Logger(false)),
            true,
        )
        assert.equal(event.result.metadata, metadata)
        assert.equal(state.resetCarrier!.appended, true)
        if (typeof content === "string")
            assert.equal(event.result.content, content + "\n\n" + renderResetMethodBlock())
        else
            assert.deepEqual(event.result.content, [
                ...content,
                { type: "text", text: renderResetMethodBlock() },
            ])
        assert.equal(
            appendNativeShellReset(event, (id) => (id === "session" ? state : undefined), new Logger(false)),
            false,
        )
    }
})

it("LIFE-3: dispose waits for tracked work before releasing its exclusion lock", async () => {
    const activation = new Activation(),
        order: string[] = []
    let finish!: () => void
    activation.track(
        new Promise<void>((resolve) => {
            finish = resolve
        }).then(() => {
            order.push("finished")
        }),
    )
    activation.ownLock({
        release: async () => {
            order.push("released")
        },
    })
    const disposal = activation.dispose()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(order, [])
    finish()
    await disposal
    assert.deepEqual(order, ["finished", "released"])
})

it("LIFE-4: closure during exclusive creation cannot leave a late-owned sweep lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "icm3-late-lock-")),
        activation = new Activation()
    let disposal: Promise<void> | undefined
    try {
        const result = await acquireSweepLock({
            logRoot: root,
            activation,
            sweepIntervalHours: 0,
            ignoreDebounce: true,
            scheduleHeartbeat: false,
            clock: () => {
                disposal ??= activation.dispose()
                return new Date()
            },
        })
        if (result.status === "acquired") await result.lock.release()
        assert.deepEqual(result, { status: "not-acquired", reason: "activation-closed" })
        await disposal
        assert.deepEqual(await readSweepLockOwner(root, new Date()), { kind: "absent" })
    } finally {
        await activation.dispose()
        await rm(root, { recursive: true, force: true })
    }
})

it("LIFE-5: two real module generations drain shared log tails; K-8 commits use Core", async () => {
    // The sidecar-save half retires. host-v2-foundation tests a K-8 Core commit
    // and cold read; TODO(C-9): event-time commits and restart re-derivation.
    const logsA = await moduleGeneration("../lib/logger.ts", "first")
    const shared = (globalThis as any)[Symbol.for("icm.coordination")].holder.logs
    let release!: () => void
    shared.writeChains.set(
        "generation-fixture",
        new Promise<void>((resolve) => {
            release = resolve
        }),
    )
    const logsB = await moduleGeneration("../lib/logger.ts", "second")
    assert.notEqual(logsA.Logger, logsB.Logger)
    let flushed = false
    const flush = logsB.flushLogs().then(() => {
        flushed = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(flushed, false)
    release()
    await flush
    shared.writeChains.delete("generation-fixture")
})

it("LIFE-6: one stable coordination slot is reused and an incompatible protocol cannot split serialization", () => {
    const envelope = (globalThis as any)[Symbol.for("icm.coordination")]
    assert.equal(envelope.protocolVersion, COORDINATION_PROTOCOL_VERSION)
    assert.equal(coordinationHolder(), envelope.holder)
    try {
        envelope.protocolVersion = 999
        assert.throws(() => coordinationHolder(), /incompatible/)
        assert.equal((globalThis as any)[Symbol.for("icm.coordination")], envelope)
    } finally {
        envelope.protocolVersion = COORDINATION_PROTOCOL_VERSION
    }
})

it("COMMAND-1: handled sentinels are consumed, genuine errors are not", async () => {
    await runNativeCommand(
        async () => {
            throw new Error("__ICM_HELP_HANDLED__")
        },
        "session",
        "help",
    )
    const failure = new Error("history unavailable")
    await assert.rejects(
        runNativeCommand(
            async () => {
                throw failure
            },
            "session",
            "stats",
        ),
        (error) => error === failure,
    )
})

it("COMMAND-2: CLI-only names refuse without querying the not-yet-installed reader", async () => {
    const reports: string[] = []
    for (const name of ["reset", "log-sweep"]) {
        await runNativeCommand(
            async () => {
                throw new Error("reader must not be queried")
            },
            "session",
            name,
            async (_sessionID, text) => {
                reports.push(text)
            },
        )
    }
    assert.match(reports[0], /CLI command for agents/)
    assert.match(reports[1], /log-sweep is a CLI command/)
})

it("UI-3: RPC payloads omit undefined and failed operator delivery cannot fail core work", async () => {
    const events: any[] = [],
        failures: unknown[] = []
    let fail = false
    const context: any = {
        location: { directory: "ordinary", workspaceID: undefined },
        rpc: {
            register: async () => ({
                dispose: async () => {},
                events: {
                    emit: async (kind: string, data: any) => {
                        assert.equal(Object.values(data).includes(undefined), false)
                        if (fail) throw new Error("RPC disposed")
                        events.push({ kind, data })
                    },
                },
            }),
        },
    }
    const output = await createOperatorOutput(context, (error) => {
        failures.push(error)
    })
    await output.notices.toast("session", { message: "notice", title: undefined })
    await output.commands.report("session", "report")
    assert.deepEqual(events, [
        { kind: "toast", data: { directory: "ordinary", sessionID: "session", message: "notice" } },
        {
            kind: "report",
            data: { directory: "ordinary", sessionID: "session", text: "report", kind: "command" },
        },
    ])
    fail = true
    await output.notices.toast("session", { message: "cannot invalidate an applied queue" })
    await output.notices.report("session", "cannot invalidate an applied queue")
    assert.equal(failures.length, 2)
})
