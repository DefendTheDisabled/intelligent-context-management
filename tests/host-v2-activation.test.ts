import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises"
import { basename, dirname, relative, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { syncBuiltinESMExports } from "node:module"
import ts from "typescript"
import server from "../server"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import { activateIcmV2Services } from "../lib/host/v2/activation-services"
import { loadContextRuntime } from "../lib/host/v2/capability"
import { hostToolBinding } from "../lib/host/tool-binding"
import { currentLogRoot } from "../lib/log-root"
import { flushLogs } from "../lib/logger"
import { createIcmIpcServer } from "../lib/ipc-server"
import { __resetLogSweepForTests } from "../lib/commands/log-sweep"

/** Native-shaped domains and the actual C0 owner/reader/kernel/handlers. Bun.serve is
 * captured in-process: this test launches no host, socket, provider or shell process. */
async function harness(
    options: {
        absent?: boolean
        incompatible?: boolean
        lazyFailure?: boolean
        toolFailure?: boolean
        defaultsFailure?: boolean
        deny?: boolean
    } = {},
) {
    const config = deepCloneConfig(defaultConfig)
    config.debug = false
    config.snapshots = "off"
    config.manageNotification = "off"
    config.tools.settings.appliedCallPlaceholders = false // cold selector has its owner's separate gate
    config.tools.compress.permission = "ask"
    const core = createFake(
        [
            {
                seq: 1,
                message: decodeRow({
                    id: "msg_goal",
                    type: "user",
                    text: "goal",
                    time: { created: 1 },
                }),
            },
            {
                seq: 2,
                message: decodeRow({
                    id: "msg_invoker",
                    type: "assistant",
                    agent: "build",
                    model: facts().model,
                    time: { created: 2 },
                    content: [
                        {
                            type: "tool",
                            id: "call_invoker",
                            name: "shell",
                            state: { status: "running", input: {}, metadata: {} },
                            time: { created: 2, ran: 2 },
                        },
                    ],
                }),
            },
        ],
        { sessionID: SESSION },
    )
    const trace: string[] = [],
        reports: string[] = [],
        assertions: any[] = [],
        definitions = new Map<string, any>()
    const hooks = new Map<string, (...args: any[]) => any>()
    const defaults = new Set<Array<{ action: string; resource: string; effect: string }>>()
    const log: any = { forSession: () => log, info() {}, debug() {}, warn() {}, error() {} }
    let fetcher!: (request: Request) => Promise<Response>
    const original = (globalThis as any).Bun
    ;(globalThis as any).Bun = {
        serve(input: any) {
            trace.push("ipc")
            fetcher = input.fetch
            return {
                port: 12345,
                stop() {
                    trace.push("stop-ipc")
                },
                unref() {},
            }
        },
    }
    const ctx: any = {
        location: { directory: process.cwd() },
        context: options.absent
            ? undefined
            : {
                  ...core.domain,
                  register: async (input: any) => {
                      trace.push("register")
                      assert.equal(input.owner, "icm")
                      assert.ok(input.labels)
                      if (options.incompatible) throw { _tag: "ContextApiIncompatible" }
                      assert.equal(await input.owns(SESSION, facts().agent, facts().model), true,
                          "the complete pure enrollment predicate never returns temporary false during registration")
                      const handle = await core.domain.register(input)
                      return {
                          dispose: async () => {
                              trace.push("dispose-owner")
                              await handle.dispose()
                          },
                      }
                  },
              },
        session: {
            get: async () => ({ parentID: undefined }),
            synthetic: async () => ({ id: "msg_notice" }),
            hook: async (name: string, callback: any) => {
                trace.push(`session-${name}`)
                hooks.set(name, callback)
                return {
                    dispose: async () => {
                        trace.push(`dispose-session-${name}`)
                    },
                }
            },
        },
        model: {
            transform: async (cb: any) => {
                trace.push("model")
                cb({ list: () => [], update() {} })
                return {
                    dispose: async () => {
                        trace.push("dispose-model")
                    },
                }
            },
        },
        event: {
            subscribe: (input: any) =>
                (async function* () {
                    await new Promise<void>((done) =>
                        input.signal.addEventListener(
                            "abort",
                            () => {
                                trace.push("abort-events")
                                done()
                            },
                            { once: true },
                        ),
                    )
                })(),
        },
        rpc: {
            register: async () => {
                trace.push("rpc")
                return {
                    events: { emit: async () => {} },
                    dispose: async () => {
                        trace.push("dispose-rpc")
                    },
                }
            },
        },
        tool: {
            transform: async (cb: any) => {
                trace.push("tools")
                if (options.toolFailure) throw new Error("tool install failure")
                cb({ add: (definition: any) => definitions.set(definition.name, definition) })
                return {
                    dispose: async () => {
                        trace.push("dispose-tools")
                        definitions.clear()
                    },
                }
            },
        },
        permission: {
            defaults: async (
                rules: Array<{ action: string; resource: string; effect: string }>,
            ) => {
                trace.push("defaults")
                if (options.defaultsFailure) throw new Error("default install failure")
                const entry = structuredClone(rules)
                defaults.add(entry)
                return {
                    dispose: async () => {
                        trace.push("dispose-defaults")
                        defaults.delete(entry)
                    },
                }
            },
            assert: async (input: any) => {
                assertions.push(input)
                if (options.deny) throw new Error("native denied")
            },
        },
        shell: {
            hook: async (name: string, callback: any) => {
                trace.push("shell")
                assert.equal(name, "create.before")
                hooks.set("shell", callback)
                return {
                    dispose: async () => {
                        trace.push("dispose-shell")
                    },
                }
            },
        },
    }
    const activation = new Activation()
    let result: Awaited<ReturnType<typeof activateIcmV2Services>> | undefined
    const start = async () =>
        (result = await activateIcmV2Services(ctx, {
            activation,
            config,
            logger: log,
            cli: "owned-v2-cli.js",
            shim: "owned-bin",
            toast: async () => {},
            reportInactive: async (text) => {
                reports.push(text)
            },
            loadRuntime: async () => {
                trace.push("runtime")
                if (options.lazyFailure) throw new Error("runtime failure")
                return loadContextRuntime()
            },
        }))
    return {
        ctx,
        config,
        core,
        trace,
        reports,
        assertions,
        definitions,
        defaults,
        hooks,
        logger: log,
        activation,
        start,
        fetch: (request: Request) => fetcher(request),
        dispose: async () => {
            try {
                await result?.dispose()
                await activation.dispose()
            } finally {
                ;(globalThis as any).Bun = original
            }
        },
    }
}

test("activation: real enrollment, lifecycle-owned policy, native tools/permission, CLI Core commit and exact-once cleanup", async () => {
    const prior = hostToolBinding()
    const h = await harness()
    try {
        const starting = h.start()
        await assert.doesNotReject(starting)
        const result = await starting
        assert.equal(h.trace.filter((value) => value === "register").length, 1)
        assert.ok(h.trace.indexOf("runtime") > h.trace.indexOf("register"))
        assert.ok(h.trace.indexOf("session-context") > h.trace.indexOf("runtime"),
            "Core handshake and shared-runtime validation precede every native policy hook")
        assert.equal(hostToolBinding().host, "v2")
        assert.deepEqual(
            [...h.definitions.keys()],
            ["prune", "extract-distill", "compress", "execute-management"],
        )
        assert.ok([...h.definitions.values()].every((value) => value.options.codemode === false))
        assert.deepEqual(
            [...h.defaults].flat(),
            [...h.definitions.keys()].map((action) => ({
                action,
                resource: "*",
                effect: "allow",
            })),
        )
        assert.ok(h.trace.indexOf("defaults") < h.trace.indexOf("tools"))
        assert.equal(await h.core.drive.enroll(facts()), true)
        await h.core.drive.preRender(facts())
        const slot = result.assembly!.owner.sessions.get(SESSION)!
        assert.equal(result.services!.getState(SESSION), slot.policy)
        for (const name of h.definitions.keys()) {
            await assert.rejects(
                h.definitions.get(name).execute(
                    {},
                    {
                        sessionID: SESSION,
                        messageID: "msg_invoker",
                        id: "call_invoker",
                        agent: "build",
                        signal: new AbortController().signal,
                        progress: async () => {},
                    },
                ),
                /respect phase boundaries/,
            )
        }
        assert.deepEqual(
            h.assertions.map((item) => item.action),
            [...h.definitions.keys()],
        )
        const shell: any = {
            env: {},
            source: {
                type: "tool",
                sessionID: SESSION,
                messageID: "msg_invoker",
                callID: "call_invoker",
            },
        }
        h.hooks.get("shell")!(shell)
        assert.equal(shell.env.ICM_IPC_TOKEN, result.ipc!.token)
        slot.policy!.resolvedMode = "compact"
        const command = {
            command: "init-management",
            args: [],
            sessionId: SESSION,
            shellSource: "tool",
            messageID: "msg_invoker",
            invokerCallId: "call_invoker",
        }
        for (const wrong of [
            { ...command, invokerCallId: undefined },
            { ...command, invokerCallId: "call_wrong" },
            { ...command, shellSource: "session", invokerCallId: undefined },
        ]) {
            const refusal = await h.fetch(
                new Request(`${result.ipc!.url}/command`, {
                    method: "POST",
                    headers: { authorization: `Bearer ${result.ipc!.token}` },
                    body: JSON.stringify(wrong),
                }),
            )
            assert.equal(refusal.status, 400)
            assert.equal(slot.policy!.contextAwareness.managementPhaseActive, false)
            assert.equal(slot.ownerState.initControlRecord, null)
        }
        const response = await h.fetch(
            new Request(`${result.ipc!.url}/command`, {
                method: "POST",
                headers: { authorization: `Bearer ${result.ipc!.token}` },
                body: JSON.stringify(command),
            }),
        )
        assert.equal(response.status, 200, await response.text())
        assert.equal(slot.policy!.contextAwareness.managementPhaseActive, true)
        assert.equal(slot.ownerState.initControlRecord?.seq, 2)
        const first = result.dispose()
        assert.equal(result.dispose(), first)
        await first
        for (const tag of [
            "dispose-tools",
            "dispose-defaults",
            "dispose-shell",
            "stop-ipc",
            "dispose-owner",
            "dispose-rpc",
        ])
            assert.equal(h.trace.filter((item) => item === tag).length, 1, tag)
        assert.ok(h.trace.indexOf("dispose-owner") < h.trace.indexOf("dispose-session-context"),
            "closing Core-owned callbacks still precedes native hook disposal")
        assert.equal(hostToolBinding(), prior)
        assert.equal(h.defaults.size, 0)
        assert.equal(h.definitions.size, 0)
    } finally {
        await h.dispose()
    }
})

test("activation: missing/incompatible Core report once and leave no owner, tools, shell, IPC or binding", async () => {
    for (const options of [{ absent: true }, { incompatible: true }]) {
        const prior = hostToolBinding(),
            h = await harness(options)
        try {
            await h.start()
            assert.equal(h.reports.length, 1)
            assert.equal(h.definitions.size, 0)
            assert.equal(h.defaults.size, 0)
            assert.equal(h.trace.includes("defaults"), false)
            assert.equal(h.trace.includes("runtime"), false)
            assert.equal(h.trace.includes("session-context"), false)
            assert.equal(h.trace.includes("model"), false)
            assert.equal(h.trace.includes("ipc"), false)
            assert.equal(h.trace.includes("shell"), false)
            assert.equal(hostToolBinding(), prior)
            assert.equal(h.activation.closed, true)
        } finally {
            await h.dispose()
        }
    }
})

test("activation: lazy/tool-install failures unwind accepted resources and the operational binding", async () => {
    for (const options of [
        { lazyFailure: true },
        { defaultsFailure: true },
        { toolFailure: true },
    ]) {
        const prior = hostToolBinding(),
            h = await harness(options)
        try {
            await assert.rejects(
                h.start(),
                /runtime failure|tool install failure|default install failure/,
            )
            assert.equal(h.trace.filter((item) => item === "dispose-owner").length, 1)
            assert.equal(h.trace.includes("ipc"), false)
            assert.equal(h.trace.includes("dispose-session-context"), !options.lazyFailure,
                "a failed lazy runtime never installed a native context hook")
            assert.equal(hostToolBinding(), prior)
            assert.equal(h.defaults.size, 0)
            assert.equal(h.definitions.size, 0)
            assert.equal(
                h.trace.filter((tag) => tag === "dispose-defaults").length,
                options.toolFailure ? 1 : 0,
            )
        } finally {
            await h.dispose()
        }
    }
})

test("activation: native permission denial runs no retained handler and config deny omits registration", async () => {
    const h = await harness({ deny: true })
    h.config.tools.prune.permission = "deny"
    try {
        await h.start()
        assert.equal(h.definitions.has("prune"), false)
        assert.equal(
            [...h.defaults].flat().some((rule) => rule.action === "prune"),
            false,
        )
        await assert.rejects(
            h.definitions.get("compress").execute(
                {},
                {
                    sessionID: SESSION,
                    messageID: "msg_invoker",
                    id: "call_invoker",
                    agent: "build",
                },
            ),
            /native denied/,
        )
        assert.equal(h.assertions.length, 1)
    } finally {
        await h.dispose()
    }
})

test("activation: disposing one Location does not restore v1 while another operational Location remains", async () => {
    const prior = hostToolBinding()
    const first = await harness()
    let second: Awaited<ReturnType<typeof harness>> | undefined
    try {
        const a = await first.start()
        second = await harness()
        const b = await second.start()
        await a.dispose()
        assert.equal(hostToolBinding().host, "v2")
        await b.dispose()
        assert.equal(hostToolBinding(), prior)
    } finally {
        try {
            await second?.dispose()
        } finally {
            await first.dispose()
        }
    }
})

test("activation: operator reports stay on RPC, never the native session prompt", async () => {
    const h = await harness()
    const emitted: any[] = []
    h.ctx.rpc.register = async () => ({
        events: { emit: async (...args: any[]) => emitted.push(args) },
        dispose: async () => {},
    })
    try {
        const result = await h.start()
        await result.client!.session.prompt({
            path: { id: SESSION },
            body: { parts: [{ type: "text", text: "operator result", ignored: true }] },
        })
        assert.equal(emitted[0][0], "report")
        assert.equal(emitted[0][1].text, "operator result")
        await assert.rejects(
            result.client!.session.prompt({
                path: { id: SESSION },
                body: { parts: [{ type: "text", text: "ordinary input" }] },
            }),
            /non-notification/,
        )
    } finally {
        await h.dispose()
    }
})

test("server producer: actual setup injects the flat CLI/bin coordinates shipped by the packet builder", async () => {
    const text = await readFile(new URL("../scripts/v2/build.ts", import.meta.url), "utf8")
    const source = ts.createSourceFile("build.ts", text, ts.ScriptTarget.Latest, true)
    let build!: ts.ObjectLiteralExpression
    let packetFolder!: string
    let copied!: string[]
    const strings = (node: ts.Node) => {
        assert.ok(ts.isArrayLiteralExpression(node))
        return node.elements.map((item) => {
            assert.ok(ts.isStringLiteral(item))
            return item.text
        })
    }
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && node.expression.getText(source) === "Bun.build") {
            assert.ok(ts.isObjectLiteralExpression(node.arguments[0]))
            build = node.arguments[0]
        }
        if (ts.isVariableDeclaration(node) && node.name.getText(source) === "packet") {
            assert.ok(node.initializer && ts.isCallExpression(node.initializer))
            const folder = node.initializer.arguments[1]
            assert.ok(ts.isStringLiteral(folder))
            packetFolder = folder.text
        }
        if (ts.isForOfStatement(node) && ts.isArrayLiteralExpression(node.expression)) {
            const values = node.expression.elements
            if (values.some((item) => ts.isStringLiteral(item) && item.text === "bin/icm-cmd")) {
                copied = strings(node.expression)
                assert.match(node.statement.getText(source), /const target = join\(packet, name\)/)
            }
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    assert.equal(packetFolder, "packet/v2")
    assert.ok(build && copied)
    const property = (name: string) => {
        const value = build.properties.find(
            (node) => ts.isPropertyAssignment(node) && node.name.getText(source) === name,
        )
        assert.ok(value && ts.isPropertyAssignment(value))
        return value.initializer
    }
    assert.equal(property("naming").getText(source), '"[name].[ext]"')
    assert.equal(property("outdir").getText(source), "packet")
    const entries = property("entrypoints")
    assert.ok(ts.isCallExpression(entries) && ts.isPropertyAccessExpression(entries.expression))
    const emitted = new Set(
        strings(entries.expression.expression).map((entry) =>
            basename(entry).replace(/\.ts$/, ".js"),
        ),
    )
    const shimFolders = new Set(copied.filter((entry) => entry.startsWith("bin/")).map(dirname))
    const validate = (cli: string, shim: string) => {
        assert.ok(emitted.has(cli), `CLI absent from builder outputs: ${cli}`)
        assert.ok(shimFolders.has(shim), `Shim folder absent from builder copy targets: ${shim}`)
    }
    assert.throws(() => validate("lib/cli.js", "bin"), /CLI absent/)
    assert.throws(() => validate("cli.js", "../bin"), /Shim folder absent/)
    const project = await mkdtemp(join(tmpdir(), "icm-entry-"))
    const h = await harness()
    h.ctx.location.directory = project
    let cleanup: Awaited<ReturnType<typeof server.setup>> = undefined
    try {
        cleanup = await server.setup(h.ctx)
        assert.equal(typeof cleanup, "function")
        assert.equal(await h.core.drive.enroll(facts()), true)
        // The first preparation publishes the lifecycle policy; enrollment alone
        // is deliberately not a usable IPC authority slot.
        await h.core.drive.preRender(facts())
        const event: any = {
            env: {},
            source: {
                type: "tool",
                sessionID: SESSION,
                messageID: "msg_invoker",
                callID: "call_invoker",
            },
        }
        h.hooks.get("shell")!(event)
        assert.ok(event.env.ICM_CLI, "the prepared, owned session gets server-produced coordinates")
        const moduleFolder = dirname(fileURLToPath(new URL("../server.ts", import.meta.url)))
        const path = Object.entries(event.env).find(([key]) => key.toLowerCase() === "path")?.[1]
        assert.equal(typeof path, "string")
        validate(
            relative(moduleFolder, event.env.ICM_CLI).replaceAll("\\", "/"),
            relative(
                moduleFolder,
                (path as string).split(process.platform === "win32" ? ";" : ":")[0],
            ).replaceAll("\\", "/"),
        )
        assert.equal(h.trace.filter((item) => item === "register").length, 1)
    } finally {
        if (typeof cleanup === "function") await cleanup()
        await h.dispose()
        await flushLogs()
        await rm(project, { recursive: true, force: true })
    }
})

test("activation: a missing K-13 method cannot masquerade as installed defaults", async () => {
    const prior = hostToolBinding(),
        h = await harness()
    delete h.ctx.permission.defaults
    try {
        await assert.rejects(h.start(), /require Core permission defaults/)
        assert.equal(h.defaults.size, 0)
        assert.equal(h.definitions.size, 0)
        assert.equal(h.trace.includes("ipc"), false)
        assert.equal(h.trace.filter((tag) => tag === "dispose-owner").length, 1)
        assert.equal(hostToolBinding(), prior)
    } finally {
        await h.dispose()
    }
})

test("activation: all staging denied installs neither tools nor permission defaults", async () => {
    const h = await harness()
    for (const name of ["prune", "distill", "compress"] as const)
        h.config.tools[name].permission = "deny"
    try {
        await h.start()
        assert.equal(h.defaults.size, 0)
        assert.equal(h.definitions.size, 0)
        assert.equal(h.trace.includes("defaults"), false)
        assert.equal(h.trace.includes("tools"), false)
    } finally {
        await h.dispose()
    }
})

test("native activation IPC: missing public host-log sink refuses before maintenance IO", async (t) => {
    __resetLogSweepForTests()
    const h = await harness()
    let probes: Array<{ mock: { restore(): void } }> = []
    let control!: string
    try {
        const result = await h.start()
        const root = currentLogRoot()
        assert.ok(root.available)
        await flushLogs()
        control = join(root.path, "guard-control.txt")
        await writeFile(control, "owned control")
        const io: string[] = []
        for (const name of [
            "mkdir",
            "open",
            "readFile",
            "writeFile",
            "appendFile",
            "readdir",
            "opendir",
            "stat",
            "lstat",
            "realpath",
            "readlink",
            "link",
            "rename",
            "unlink",
            "rm",
            "rmdir",
            "copyFile",
            "truncate",
        ] as const) {
            const original = fs.promises[name] as (...args: any[]) => any
            probes.push(
                t.mock.method(fs.promises, name, (...args: any[]) => {
                    const path = args[0] instanceof URL ? fileURLToPath(args[0]) : args[0]
                    if (typeof path === "string") {
                        const part = relative(root.path, resolve(path))
                        if (part === "" || (!part.startsWith("..") && !part.includes(":")))
                            io.push(name)
                    }
                    return Reflect.apply(original, fs.promises, args)
                }) as any,
            )
        }
        syncBuiltinESMExports()
        await readFile(control)
        assert.ok(io.includes("readFile"), "same-path positive proves the IO instrument is active")
        io.length = 0
        await readFile(new URL("../scripts/v2/build.ts", import.meta.url))
        assert.equal(io.length, 0, "another root is not maintenance IO")
        const reply = await h.fetch(
            new Request(`${result.ipc!.url}/command`, {
                method: "POST",
                headers: { authorization: `Bearer ${result.ipc!.token}` },
                body: JSON.stringify({ command: "log-sweep", args: [], sessionId: "ses_unknown" }),
            }),
        )
        const body: any = await reply.json()
        assert.equal(reply.status, 400)
        assert.equal(body.success, false)
        assert.match(
            body.message,
            /No host-safe maintenance reporting channel; no sweep was started/,
        )
        assert.deepEqual(io, [])
    } finally {
        for (const probe of probes) probe.mock.restore()
        syncBuiltinESMExports()
        if (control) await rm(control, { force: true })
        await h.dispose()
        __resetLogSweepForTests()
    }
})

test("native IPC explicit reporter seam: real log-sweep delivery and failed-delivery status, debug off", async () => {
    const h = await harness(),
        root = currentLogRoot()
    assert.ok(root.available)
    const delivered: string[] = [],
        attempts: string[] = []
    let reject = false,
        failure: string | undefined
    const reporter = {
        channel: (message: string) => {
            attempts.push(message)
            if (reject) failure = "fixture host-log delivery rejected"
            else delivered.push(message)
        },
        failure: () => failure,
    }
    const ipc = createIcmIpcServer({
        client: {},
        config: h.config,
        logger: h.logger,
        maintenanceReporter: reporter,
        native: {
            getState: () => {
                throw new Error("maintenance must not inspect a session")
            },
            capture: () => {
                throw new Error("maintenance must not capture command authority")
            },
            readMessages: async () => {
                throw new Error("maintenance must not read history")
            },
            authorize: async () => {
                throw new Error("maintenance must not authorize an invoker")
            },
        },
    })
    const invoke = async (args: string[]) => {
        const reply = await h.fetch(
            new Request(`${ipc.url}/command`, {
                method: "POST",
                headers: { authorization: `Bearer ${ipc.token}` },
                body: JSON.stringify({ command: "log-sweep", args, sessionId: "ses_unknown" }),
            }),
        )
        return (await reply.json()) as { success: boolean; message: string }
    }
    try {
        assert.equal(h.config.debug, false)
        for (const bad of [false, true]) {
            __resetLogSweepForTests()
            reject = bad
            attempts.length = 0
            await writeFile(join(root.path, ".sweep-state.json"), "not json")
            const result = await invoke([])
            assert.equal(result.success, true, result.message)
            assert.ok(attempts.some((line) => /failure\(s\) this sweep/.test(line)))
            if (!bad) {
                assert.ok(delivered.length)
                assert.equal(failure, undefined)
            } else {
                const status = await invoke(["--status"])
                assert.equal(status.success, true)
                assert.match(status.message, /Host-log delivery failed in this process/)
                assert.match(status.message, /fixture host-log delivery rejected/)
            }
        }
    } finally {
        ipc.stop()
        await h.dispose()
        __resetLogSweepForTests()
    }
})
