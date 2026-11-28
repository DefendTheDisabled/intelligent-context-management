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
import { SESSION, facts, decodeRow, tokens } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig, getConfig } from "../lib/config"
import { formatContextFigure } from "../lib/messages/inject"
import { getDisplayCeiling, getEffectiveInputBoundary } from "../lib/shared-utils"
import { Activation } from "../lib/host/v2/activation"
import { activateIcmV2Services } from "../lib/host/v2/activation-services"
import { DAILY_LOG_DESTINATION } from "../lib/host/v2/maintenance"
import { formatHelpMessage } from "../lib/commands/help"
import { INSTRUCTION_REFRESH_ABSENT, INSTRUCTION_REFRESH_DESCRIPTION } from "../lib/host/v2/instruction-refresh"
import { loadContextRuntime } from "../lib/host/v2/capability"
import { hostToolBinding } from "../lib/host/tool-binding"
import { currentLogRoot, resetLogRootForTests } from "../lib/log-root"
import { archiveDetachedGeneration, createGenerationStagingDirectory } from "../lib/log-maintenance"
import { formatSnapshotKey } from "../lib/log-paths"
import { flushLogs } from "../lib/logger"
import { createIcmIpcServer } from "../lib/ipc-server"
import { readerShell, shellCredential } from "./ipc-test-credential"
import { digestTree } from "./log-tree-digest"
import { createIcmV2State } from "../lib/host/v2/state"
import { commitIcmV2State } from "../lib/host/v2/state-commit"
import { exitManagementPhase } from "../lib/state/phase-lifecycle"
import { __resetLogSweepForTests, handleLogSweep } from "../lib/commands/log-sweep"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { v1OracleSkip } from "./v1-phase-oracle"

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
        /** CP-ctx-080: Core's `session.refreshInstructions`, present only when given. */
        refresh?: (input: unknown) => Promise<unknown>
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
        definitions = new Map<string, any>(),
        commands = new Map<string, any>(),
        toasts: any[] = [],
        // M3a: the activation's maintenance schedule, recorded instead of sweeping the shared root.
        maintenance: any[] = [],
        // CP-ctx-080 I12: warning log lines (operator toasts are `toasts`, above).
        warns: string[] = []
    const hooks = new Map<string, (...args: any[]) => any>()
    const defaults = new Set<Array<{ action: string; resource: string; effect: string }>>()
    const log: any = { forSession: () => log, info() {}, debug() {}, warn(message: string) { warns.push(message) }, error() {} }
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
            ...(options.refresh ? { refreshInstructions: options.refresh } : {}),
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
        command: {
            transform: async (cb: any) => {
                trace.push("commands")
                cb({ add: (definition: any) => commands.set(definition.name, definition) })
                return {
                    dispose: async () => {
                        trace.push("dispose-commands")
                        commands.clear()
                    },
                }
            },
        },
        tool: {
            hook: async (name: string, callback: any) => {
                trace.push(`tool-${name}`)
                hooks.set(`tool-${name}`, callback)
                return {
                    dispose: async () => {
                        trace.push(`dispose-tool-${name}`)
                    },
                }
            },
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
            toast: async (input) => {
                toasts.push(input)
            },
            reportInactive: async (text) => {
                reports.push(text)
            },
            loadRuntime: async () => {
                trace.push("runtime")
                if (options.lazyFailure) throw new Error("runtime failure")
                return loadContextRuntime()
            },
            startMaintenance: (input) => {
                trace.push("maintenance")
                maintenance.push(input)
            },
        }))
    return {
        ctx,
        config,
        core,
        trace,
        reports,
        toasts,
        assertions,
        definitions,
        commands,
        maintenance,
        warns,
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

/**
 * CP-ctx-085 T-D2: the packaged entry's real setup on a fresh log root. Must stay first in this
 * file: the archive reader installs once per process, into the root current at that moment, and
 * the explicit sweep on the gated root below is this process's one first-install witness. Each
 * arm moves the log root to its own fresh XDG DATA home (CP-ctx-100: the root is
 * `<data>/opencode/log/icm`) and always restores it; the settings stay where this process first
 * resolved them, in the config home, which these arms never touch.
 *
 * Capture itself is split (review 2026-11-18T17-19 finding 6): this test pins what real setup
 * writes and schedules; host-v2-request-driver.test.ts (CP-ctx-081 T-6, its `snapshots = "off"`
 * arm) pins that the prepared hook hands a snapshot over only when selected, and the Logger's own
 * suites that its writer writes only in a selected mode.
 */
async function withFreshLogRoot(label: string, body: (root: string) => Promise<void>): Promise<void> {
    const had = Object.hasOwn(process.env, "XDG_DATA_HOME")
    const original = process.env.XDG_DATA_HOME
    const dataHome = fs.mkdtempSync(join(tmpdir(), `cp085-${label}-`))
    process.env.XDG_DATA_HOME = dataHome
    resetLogRootForTests()
    try {
        const root = currentLogRoot()
        assert.ok(root.available)
        // The root is the fresh data home's, not a folder under the (untouched) config home.
        assert.equal(root.path, fs.realpathSync.native(join(dataHome, "opencode", "log", "icm")))
        await body(root.path)
    } finally {
        if (had) process.env.XDG_DATA_HOME = original
        else delete process.env.XDG_DATA_HOME
        resetLogRootForTests()
    }
}

/** Real `server.setup` for a project; `during` runs while the activation is live. Disposal waits
 *  for any maintenance the activation started (reader install and sweep). */
async function realSetup(label: string, projectConfig?: Record<string, unknown>, during: () => Promise<void> = async () => {}) {
    const project = fs.mkdtempSync(join(tmpdir(), `cp085-${label}-project-`))
    if (projectConfig) {
        fs.mkdirSync(join(project, ".opencode"))
        fs.writeFileSync(join(project, ".opencode", "icm.jsonc"), JSON.stringify(projectConfig))
    }
    const h = await harness()
    h.ctx.location.directory = project
    let cleanup: Awaited<ReturnType<typeof server.setup>> = undefined
    try {
        cleanup = await server.setup(h.ctx)
        assert.equal(typeof cleanup, "function")
        await during()
    } finally {
        if (typeof cleanup === "function") await cleanup()
        await h.dispose()
        await flushLogs()
    }
}

async function untilExists(path: string, label: string): Promise<void> {
    const deadline = Date.now() + 60_000
    while (!fs.existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(fs.existsSync(path), label)
}

test("CP-ctx-085 T-D2: real setup with no ICM config writes nothing under the log root (log/icm); an opt-in still maintains", async () => {
    const globalConfig = join(String(process.env.XDG_CONFIG_HOME), "opencode", "icm.jsonc")
    // CP-ctx-100: the old layout, `<config>/opencode/logs`, must not appear in the config home.
    const oldLogs = join(String(process.env.XDG_CONFIG_HOME), "opencode", "logs")
    const sweepOptions = (root: string, args: string[]) => ({ config: deepCloneConfig(defaultConfig),
        logger: { info() {}, error() {} } as any, args, logRoot: root, channel: () => {}, reportingDestination: DAILY_LOG_DESTINATION })
    await withFreshLogRoot("defaults", async (root) => {
        // The gate decides synchronously in setup; a wrongly admitted start would install the reader
        // (tracked, so disposal waits for it) before anything else.
        await realSetup("defaults")
        assert.ok(fs.existsSync(globalConfig), "the default config template is still written, beside the config")
        assert.doesNotMatch(fs.readFileSync(globalConfig, "utf8"), /"snapshots"|"debug"/, "the template opts nothing in")
        assert.deepEqual(fs.readdirSync(root), [], "no reader, sweep state, debug log or snapshot")
        assert.equal(fs.existsSync(oldLogs), false, "no old-layout log root appears under the config home")

        // D-6 on the same gated root: the read-only status writes nothing; an explicit sweep installs
        // the reader there and records its sweep.
        __resetLogSweepForTests()
        const status = await handleLogSweep(sweepOptions(root, ["--status"]))
        assert.equal(status.success, true, status.message)
        assert.deepEqual(fs.readdirSync(root), [], "--status writes nothing")
        const swept = await handleLogSweep(sweepOptions(root, []))
        assert.equal(swept.success, true, swept.message)
        await untilExists(join(root, ".sweep-state.json"), "log-sweep is ungated: it records its sweep")
        assert.ok(fs.existsSync(join(root, "archive-reader")), "and installs the archive reader on the gated root")
    })
    await withFreshLogRoot("snapshots", async (root) => {
        // Closing the activation stops a sweep that has not begun, so the witness is awaited live.
        await realSetup("snapshots", { snapshots: "all" },
            () => untilExists(join(root, ".sweep-state.json"), "snapshots alone admits maintenance"))
    })
    await withFreshLogRoot("debug", async (root) => {
        await realSetup("debug", { debug: true },
            () => untilExists(join(root, ".sweep-state.json"), "debug alone admits maintenance"))
    })
    assert.equal(fs.existsSync(oldLogs), false, "nor after the opted-in arms, which do write, under the config home")
})

/**
 * CP-ctx-100 T-4: diagnostics off, starting from an empty, readable data folder. Unlike the arms
 * above, nothing resolves the root before setup, so setup itself is what creates the one folder.
 * After T-D2 on purpose: that test owns this process's first reader install.
 */
test("CP-ctx-100 T-4: diagnostics off from an empty data folder creates only an empty icm folder under <data>/opencode/log, no old root, and the template is still written", async () => {
    const configHome = String(process.env.XDG_CONFIG_HOME)
    const globalConfig = join(configHome, "opencode", "icm.jsonc")
    const oldLogs = join(configHome, "opencode", "logs")
    const had = Object.hasOwn(process.env, "XDG_DATA_HOME")
    const original = process.env.XDG_DATA_HOME
    const dataHome = fs.mkdtempSync(join(tmpdir(), "cp100-t4-data-"))
    assert.deepEqual(fs.readdirSync(dataHome), [], "premise: an empty, readable data folder")
    // Remove the template earlier tests left, so that its (re)creation is observed here.
    fs.rmSync(globalConfig, { force: true })
    process.env.XDG_DATA_HOME = dataHome
    resetLogRootForTests()
    try {
        await realSetup("cp100-t4")
        const logFolder = join(dataHome, "opencode", "log")
        assert.deepEqual(fs.readdirSync(logFolder), ["icm"], "only icm appears beside the host's own log files")
        assert.deepEqual(fs.readdirSync(join(logFolder, "icm")), [], "and it is empty")
        assert.equal(fs.existsSync(oldLogs), false, "no old log root appears under the configuration folder")
        assert.ok(fs.existsSync(globalConfig), "the settings template is still written, beside the settings")
        assert.doesNotMatch(fs.readFileSync(globalConfig, "utf8"), /"snapshots"|"debug"/, "and opts nothing in")
    } finally {
        if (had) process.env.XDG_DATA_HOME = original
        else delete process.env.XDG_DATA_HOME
        resetLogRootForTests()
    }
})

/**
 * CP-ctx-100 T-3: nothing in an old `<config>/opencode/logs/icm` is written, archived, moved or
 * deleted by the new build. It is seeded with exactly what a sweep acts on (a plain debug log past its
 * plain period, a plain snapshot session past its own, an archive whose originals still sit in staging,
 * a stale sweep record, an old reader copy), so a sweep or logger aimed at it could not leave it as it
 * was. The activation runs with diagnostics on, then an on-demand sweep runs on the process's root.
 * A tree digest cannot see a read: that nothing reads the old root rests on every log consumer
 * resolving through `currentLogRoot()`, which never names it.
 */
test("CP-ctx-100 T-3: an old <config>/opencode/logs/icm holding files is left byte-identical by activation and a sweep with diagnostics on", async () => {
    const DAY = 24 * 60 * 60 * 1000
    const configHome = String(process.env.XDG_CONFIG_HOME)
    const oldLogs = join(configHome, "opencode", "logs")
    const oldRoot = join(oldLogs, "icm")
    fs.rmSync(oldLogs, { recursive: true, force: true })
    fs.mkdirSync(oldRoot, { recursive: true })
    const canonicalOld = fs.realpathSync.native(oldRoot)
    const quiet = { info() {}, error() {} }

    const ago = (days: number) => new Date(Date.now() - days * DAY)
    const logFolder = join(canonicalOld, "daily", "2026-09-01")
    fs.mkdirSync(logFolder, { recursive: true })
    const oldLog = join(logFolder, "2026-09-01_ses_t3.log")
    fs.writeFileSync(oldLog, "an old plain debug log\n")
    fs.utimesSync(oldLog, ago(60), ago(60))
    fs.writeFileSync(join(canonicalOld, "daily", "2026-11-01.log"), "an old base log\n")
    const session = join(canonicalOld, "context", "ses_t3_plain")
    fs.mkdirSync(session, { recursive: true })
    for (const days of [80, 79]) fs.writeFileSync(join(session, `${formatSnapshotKey(ago(days))}.json`), "plain snapshot")
    // A published archive whose originals were never reaped: the recovery a sweep would complete.
    const staging = await createGenerationStagingDirectory(canonicalOld, "ses_t3_arch")
    for (const days of [90, 89]) fs.writeFileSync(join(staging, `${formatSnapshotKey(ago(days))}.json`), "staged")
    const published = await archiveDetachedGeneration({
        logRoot: canonicalOld,
        contextDirectory: join(canonicalOld, "context"),
        stagingDirectory: staging,
        sessionId: "ses_t3_arch",
        logger: quiet as any,
    })
    assert.notEqual(published.status, "failed", "premise: the old root's archive was built")
    fs.writeFileSync(join(canonicalOld, ".sweep-state.json"), JSON.stringify({ lastCompletedAt: ago(30).toISOString() }))
    fs.mkdirSync(join(canonicalOld, "archive-reader"))
    fs.writeFileSync(join(canonicalOld, "archive-reader", "read-archive.mjs"), "// an older reader copy\n")
    const before = digestTree(canonicalOld)
    assert.ok(before.length >= 10, "premise: the seeded old root holds files and folders")

    await withFreshLogRoot("cp100-t3", async (root) => {
        assert.notEqual(root, canonicalOld, "the process's root is not the old one")
        // Activation with diagnostics on maintains the NEW root: that is the control that it ran.
        await realSetup("cp100-t3", { debug: true, snapshots: "all" },
            () => untilExists(join(root, ".sweep-state.json"), "diagnostics on: the activation's sweep ran on the new root"))
        // An on-demand sweep on the process's own root (no `logRoot` override), reporting where it ran.
        __resetLogSweepForTests()
        const swept = await handleLogSweep({
            config: deepCloneConfig(defaultConfig),
            logger: quiet as any,
            args: [],
            channel: () => {},
            waitMs: 60_000,
        })
        assert.equal(swept.success, true, swept.message)
        assert.ok(swept.message.includes(`(log root ${root})`), swept.message)
    })
    await flushLogs()

    assert.deepEqual(digestTree(canonicalOld), before, "the old root's file list, bytes and times are unchanged")
})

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
        // CP-ctx-086: the hook issues this listener's credential for exactly Core's source.
        const credential: string = shell.env.ICM_IPC_TOKEN
        assert.ok(credential === result.ipc!.mint(shell.source), "the hook issued this listener's credential for Core's source")
        slot.policy!.resolvedMode = "compact"
        const command = {
            command: "init-management",
            args: [],
            sessionId: SESSION,
            shellSource: "tool",
            messageID: "msg_invoker",
            invokerCallId: "call_invoker",
        }
        // CP-ctx-086: a body naming another call or source than the credential is refused before
        // anything is read (an omitted ID is filled from the credential; ipc-session-binding covers it).
        for (const wrong of [
            { ...command, invokerCallId: "call_wrong" },
            { ...command, shellSource: "session", invokerCallId: undefined },
        ]) {
            const refusal = await h.fetch(
                new Request(`${result.ipc!.url}/command`, {
                    method: "POST",
                    headers: { authorization: `Bearer ${credential}` },
                    body: JSON.stringify(wrong),
                }),
            )
            assert.equal(refusal.status, 403)
            assert.equal(slot.policy!.contextAwareness.managementPhaseActive, false)
            assert.equal(slot.ownerState.initControlRecord, null)
        }
        const response = await h.fetch(
            new Request(`${result.ipc!.url}/command`, {
                method: "POST",
                headers: { authorization: `Bearer ${credential}` },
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
            "dispose-tool-execute.after",
            "dispose-session-text.completed",
            "dispose-commands",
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
        assert.equal(h.commands.size, 0)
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
            assert.equal(h.trace.includes("commands"), false)
            assert.equal(h.trace.includes("tool-execute.after"), false)
            assert.equal(h.trace.includes("session-text.completed"), false)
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

test("native activation IPC: maintenance starts last, reporting to ICM's base daily log (M3a, D-1)", async () => {
    __resetLogSweepForTests()
    const h = await harness()
    const root = currentLogRoot()
    assert.ok(root.available)
    const daily = join(root.path, "daily", `${new Date().toISOString().split("T")[0]}.log`)
    const state = join(root.path, ".sweep-state.json")
    try {
        const result = await h.start()
        assert.equal(h.maintenance.length, 1, "one schedule per operational activation")
        assert.equal(h.trace.at(-1), "maintenance", "started after every other setup step")
        const [started] = h.maintenance
        assert.equal(started.activation, h.activation)
        assert.equal(started.config, h.config)
        assert.equal(started.logger, h.logger)
        assert.equal(started.reporter.destination, DAILY_LOG_DESTINATION)
        const invoke = async (args: string[]) => {
            const reply = await h.fetch(
                new Request(`${result.ipc!.url}/command`, {
                    method: "POST",
                    headers: { authorization: `Bearer ${shellCredential(result.ipc!, readerShell("ses_unknown"))}` },
                    body: JSON.stringify({ command: "log-sweep", args, sessionId: "ses_unknown" }),
                }),
            )
            return (await reply.json()) as { success: boolean; message: string }
        }
        assert.equal(h.config.debug, false)
        const status = await invoke(["--status"])
        assert.equal(status.success, true, status.message)
        assert.match(status.message, /Maintenance failures are reported to ICM's base daily log/)
        // The IPC's reporter is v2's: a failed run lands in the daily log with debug off.
        await rm(daily, { force: true })
        await writeFile(state, "not json")
        const run = await invoke([])
        assert.equal(run.success, true, run.message)
        await flushLogs()
        const lines = (await readFile(daily, "utf8")).split("\n").filter(Boolean)
        assert.ok(lines.some((line) => /failure\(s\) this sweep/.test(line)), lines.join("\n"))
        assert.ok(
            lines.every((line) => / ERROR log-maintenance: \[ICM log-maintenance\] /.test(line)),
            lines.join("\n"),
        )
    } finally {
        await rm(state, { force: true })
        await h.dispose()
        __resetLogSweepForTests()
    }
})

test("activation: maintenance does not start for a missing, incompatible, failed or disabled activation", async () => {
    for (const options of [{ absent: true }, { incompatible: true }, { lazyFailure: true }, { toolFailure: true }]) {
        const h = await harness(options)
        try {
            await h.start().catch(() => {})
            assert.equal(h.maintenance.length, 0, JSON.stringify(options))
        } finally {
            await h.dispose()
        }
    }
    const off = await harness()
    off.config.enabled = false
    off.ctx.context.register = async () => {
        off.trace.push("register-declining")
        return { dispose: async () => {} }
    }
    try {
        await off.start()
        assert.ok(off.trace.includes("register-declining"), "control: the declining owner registered")
        assert.equal(off.maintenance.length, 0, "v1 swept nothing when disabled")
    } finally {
        await off.dispose()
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
                headers: { authorization: `Bearer ${shellCredential(ipc, readerShell("ses_unknown"))}` },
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

// --- C-33 wiring: `/icm`, S7 storage stripping. Expected v1 behaviour comes from the pinned v1
// checkout's own code (ICM_V1_PHASE_ORACLE), never from strings written here.
const V1_PIN = "8881b757daf91247a065de2bf4f61535c7893c4b"
async function v1Oracle() {
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.ok(root, "REQUIRED: ICM_V1_PHASE_ORACLE must name pinned canonical v1; no skip or local fallback")
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
    assert.equal(git("diff", V1_PIN, "--", "lib", "index.ts"), "", "the oracle's tracked source must match pinned v1")
    const load = (path: string) => import(pathToFileURL(`${root}/${path}`).href)
    const [hooks, state, requestContext] = await Promise.all([
        load("lib/hooks.ts"), load("lib/state/state.ts"), load("lib/request-context.ts")])
    /** v1's slash dispatcher over a state v1 holds in its session map; returns what it sent. */
    const slash = async (args: string, held: unknown, messages: unknown[], config: unknown) => {
        const sent: string[] = []
        const client = { session: {
            messages: async () => ({ data: messages }),
            prompt: async ({ body }: any) => { sent.push(body.parts.map((part: any) => part.text).join("\n")) },
        } }
        const handler = hooks.createCommandExecuteHandler(client, new Map([[SESSION, held]]),
            { forSession() { return this }, info() {}, debug() {}, warn() {}, error() {} }, config, process.cwd())
        await handler({ command: "icm", sessionID: SESSION, arguments: args }, { parts: [] })
            .catch((error: Error) => { if (!/^__ICM_[A-Z_]+_HANDLED__$/.test(error.message)) throw error })
        return sent
    }
    return { git, hooks, state, requestContext, slash }
}

async function commandHarness() {
    // A current Core: its refresh seam is present, so these tests see only the warnings they are about.
    const h = await harness({ refresh: async () => ({ status: "unchanged" }) })
    const emitted: Array<{ kind: string; sessionID: string; text: string }> = []
    h.ctx.rpc.register = async () => ({
        events: { emit: async (name: string, data: any) => { if (name === "report") emitted.push(data) } },
        dispose: async () => {},
    })
    const run = async (text: string) => {
        const before = emitted.length
        await h.commands.get("icm").execute({ sessionID: SESSION, prompt: { text }, delivery: "immediate" })
        return emitted.slice(before)
    }
    return { h, emitted, run }
}

test("C-33 /icm: one native command with v1's description; 3.x help, pinned-v1 refusals and context on the command channel", { skip: v1OracleSkip() }, async () => {
    const v1 = await v1Oracle()
    const { h, run } = await commandHarness()
    try {
        const result = await h.start()
        const declared = /command\["icm"\] = \{\s*template: "",\s*description: "([^"]+)"/.exec(v1.git("show", `${V1_PIN}:index.ts`))
        assert.ok(declared, "v1's registration is found in v1's own entry point")
        assert.deepEqual([...h.commands.keys()], ["icm"])
        assert.equal(h.commands.get("icm").description, declared[1])
        assert.ok(h.trace.indexOf("commands") > h.trace.indexOf("session-context"))
        // Unmanaged: help and CLI-only refusals need no state, as in v1; state readers decline.
        const fresh = v1.state.createSessionState()
        for (const args of ["help", "", "reset", "log-sweep"]) {
            const [report, ...rest] = await run(args)
            assert.equal(rest.length, 0, args)
            assert.equal(report.kind, "command", "an operator report, never a session prompt")
            // 3.x's help differs from v1's by design (C-27, T-HELP); the refusals stay v1's.
            const expected = args === "help" || args === "" ? [formatHelpMessage()] : await v1.slash(args, fresh, [], h.config)
            assert.deepEqual([report.text], expected, args)
        }
        for (const args of ["context", "stats", "sweep"]) {
            const [report] = await run(args)
            assert.equal(report.text, "ICM is not managing this session now; no runtime state is available.")
        }
        assert.equal(await h.core.drive.enroll(facts()), true)
        await h.core.drive.preRender(facts())
        const state = result.services!.getState(SESSION)!
        assert.ok(state)
        const messages = (await result.client!.session.messages({ path: { id: SESSION } })) as any[]
        const [context] = await run("context")
        assert.equal(context.kind, "command")
        assert.deepEqual([context.text], await v1.slash("context", state, messages, h.config),
            "v1's /icm context over the same live state and stored history")
        const [stats] = await run("stats")
        const [v1Stats] = await v1.slash("stats", state, messages, h.config)
        const sessionBlock = v1Stats.split("\n")
        const last = sessionBlock.findIndex((line: string) => line.trimStart().startsWith("Last managed:"))
        assert.ok(last > 0)
        // Disclosed v2 difference: v1's all-time block sums v1 sidecars, which v2 never writes.
        assert.equal(stats.text, sessionBlock.slice(0, last + 1).join("\n"))
        assert.ok(sessionBlock.length > last + 1, "v1 has the omitted all-time block")
        assert.equal(h.core.drive.snapshot().rows.length, 2, "no command writes a session row or prompt")
        await result.dispose()
        assert.equal(h.commands.size, 0, "disposal removes the registration")
    } finally {
        await h.dispose()
    }
})

// v1 restored a temporary state from the sidecar for a session not in memory. v2's analogue is
// the owner's own cold load of the durable K-8 history (CP-ctx-074 2.6), with no preparation.
test("C-33 /icm: a managed session this process has not prepared (a restart) loads its durable state for the command", { skip: v1OracleSkip() }, async () => {
    const v1 = await v1Oracle()
    const { h, run } = await commandHarness()
    try {
        const result = await h.start()
        assert.equal(await h.core.drive.enroll(facts()), true)
        // A settled, sweepable output, so the cold sweep below has a real target to decline.
        h.core.drive.append({ seq: h.core.drive.snapshot().clock + 1, message: decodeRow({ id: "msg_cold_read", type: "assistant",
            agent: "build", model: facts().model, time: { created: 3, completed: 4 }, content: [{ type: "tool", id: "call_cold_read",
                name: "read", state: { status: "completed", input: { path: "cold.ts" }, content: [{ type: "text", text: "cold evidence ".repeat(300) }] },
                time: { created: 3, completed: 4 } }] }) })
        // Durable history no process has loaded: a restart's starting point, no preRender here.
        const before = await h.core.domain.view(SESSION, { presented: false })
        const durable = { ...createIcmV2State(), writerSessionID: SESSION, activated: true,
            stats: { manageTokenCounter: 1234, totalManageTokens: 5678 } }
        const written = await commitIcmV2State(h.core.domain, SESSION,
            { base: before.revision, author: { kind: "operator" }, state: durable })
        assert.ok(written.ok)
        const rows = h.core.drive.snapshot().rows.length
        const [stats] = await run("stats")
        assert.equal(stats.kind, "command")
        const loaded = result.services!.getState(SESSION)
        assert.equal(loaded.stats.totalManageTokens, 5678, "the command read the durable counters")
        const messages = (await result.client!.session.messages({ path: { id: SESSION } })) as any[]
        const [v1Stats] = await v1.slash("stats", loaded, messages, h.config)
        const lines = v1Stats.split("\n")
        const last = lines.findIndex((line: string) => line.trimStart().startsWith("Last managed:"))
        assert.equal(stats.text, lines.slice(0, last + 1).join("\n"), "v1's /icm stats over the loaded state")
        const [context] = await run("context")
        assert.deepEqual([context.text], await v1.slash("context", loaded, messages, h.config))
        // Sweep needs a reading this process prepared (the kernel credits only against one), so
        // before the first preparation it says so and how to proceed, rather than v1's
        // no-reading text, which would be wrong here: the stored history has a reading.
        const commits = (await h.core.domain.view(SESSION, { presented: false })).revision
        const [sweep] = await run("sweep")
        assert.equal(sweep.text, "Nothing swept: ICM has not prepared a request in this session since OpenCode started. " +
            "Send a message in it, then run /icm sweep again.")
        assert.equal((await h.core.domain.view(SESSION, { presented: false })).revision, commits, "a declined sweep writes nothing")
        assert.equal(h.core.drive.snapshot().rows.length, rows, "the command writes no session row")
        // The next preparation adopts the loaded entry and still applies its enrollment policy.
        await h.core.drive.preRender(facts())
        assert.strictEqual(result.services!.getState(SESSION), loaded)
        assert.ok(loaded.enrolledContextAwareness, "the preparation's cold enrollment step still ran")
        assert.equal(loaded.stats.totalManageTokens, 5678)
        const [warm] = await run("sweep")
        assert.notEqual(warm.text, sweep.text, "once prepared, sweep runs its ordinary path")
    } finally {
        await h.dispose()
    }
})

test("C-33 /icm: a handed-over session this process has not prepared reports that ICM is not managing it", async () => {
    const { h, run } = await commandHarness()
    try {
        await h.start()
        assert.equal(await h.core.drive.enroll(facts()), true)
        assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
        const view = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        // The precondition the owner/enrolled gate cannot see: Core keeps both after a handover.
        assert.equal(view.owner, "icm")
        assert.notEqual(view.enrolledSeq, undefined)
        for (const args of ["context", "stats", "sweep"]) {
            const [report, ...rest] = await run(args)
            assert.equal(rest.length, 0, args)
            assert.equal(report.text, "ICM is not managing this session now; no runtime state is available.", args)
        }
    } finally {
        await h.dispose()
    }
})

test("C-33 /icm: commands.enabled false registers nothing; a closed activation answers nothing", async () => {
    const off = await commandHarness()
    off.h.config.commands.enabled = false
    try {
        await off.h.start()
        assert.equal(off.h.trace.includes("commands"), false)
        assert.equal(off.h.commands.size, 0)
    } finally {
        await off.h.dispose()
    }
    const { h, emitted } = await commandHarness()
    try {
        const result = await h.start()
        const command = h.commands.get("icm")
        await result.dispose()
        await command.execute({ sessionID: SESSION, prompt: { text: "help" }, delivery: "immediate" })
        assert.equal(emitted.length, 0)
    } finally {
        await h.dispose()
    }
})

test("C-33 S7: text.completed strips v1's tags from owned stored text only; a refused registration keeps activation", { skip: v1OracleSkip() }, async () => {
    const v1 = await v1Oracle()
    const h = await harness()
    try {
        const result = await h.start()
        const strip = h.hooks.get("text.completed")!
        assert.ok(strip, "registered on Core's text.completed")
        const samples = [
            "<icm-id>msg0001</icm-id>Answer",
            "before <icm-id>msg10000</icm-id> after",
            "<icm-id>msg0002</icm-id><icm-id>msg0003</icm-id>\nlist <icm-id> msg0004 </icm-id>",
            "no tag here",
        ]
        const v1Text = async (text: string) => {
            const output = { text }
            await v1.hooks.createTextCompleteHandler()({ sessionID: SESSION, messageID: "m", partID: "p" }, output)
            return output.text
        }
        const event = (text: string, sessionID = SESSION) =>
            ({ sessionID, agent: "build", model: facts().model, assistantMessageID: "msg_a", ordinal: 0, text })
        for (const text of samples) {
            const unowned = event(text)
            strip(unowned)
            assert.equal(unowned.text, text, "not ICM's session before enrollment")
        }
        assert.equal(await h.core.drive.enroll(facts()), true)
        await h.core.drive.preRender(facts())
        for (const text of samples) {
            const owned = event(text)
            strip(owned)
            assert.equal(owned.text, await v1Text(text), text)
            const other = event(text, "ses_other" as any)
            strip(other)
            assert.equal(other.text, text, "another session's text is not ICM's")
        }
        assert.notEqual(await v1Text(samples[1]), samples[1], "the oracle actually strips")
        await result.dispose()
        const closed = event(samples[0])
        strip(closed)
        assert.equal(closed.text, samples[0], "a closed activation owns nothing")
    } finally {
        await h.dispose()
    }
    const refused = await harness()
    const warnings: string[] = []
    refused.logger.warn = (text: string) => { warnings.push(text) }
    const hook = refused.ctx.session.hook
    refused.ctx.session.hook = async (name: string, callback: any) => {
        if (name === "text.completed") throw new Error("unknown hook")
        return hook(name, callback)
    }
    try {
        const result = await refused.start()
        assert.ok(result.ipc, "activation continues without storage stripping")
        assert.ok(warnings.includes("ICM storage stripping unavailable: text.completed not registered"))
    } finally {
        await refused.dispose()
    }
})

test("C-33 reset carrier: the registered execute.after hook appends v1's method to the live policy's invoking call once", { skip: v1OracleSkip() }, async () => {
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.ok(root, "REQUIRED: ICM_V1_PHASE_ORACLE")
    const v1 = await import(pathToFileURL(`${root}/lib/messages/reset-carrier.ts`).href)
    await v1Oracle() // pin check
    const h = await harness()
    try {
        const result = await h.start()
        const after = h.hooks.get("tool-execute.after")!
        assert.ok(after, "registered on Core's tool execute.after")
        assert.equal(await h.core.drive.enroll(facts()), true)
        await h.core.drive.preRender(facts())
        const policy = result.services!.getState(SESSION)!
        // The carrier the IPC fence would record for this row and call (fixture state, not a reset run).
        policy.resetActive = true
        policy.resetCarrier = { invoker: { kind: "tool-call", messageId: "msg_invoker", partId: "prt_call_invoker",
            callId: "call_invoker" }, appended: false, presentationPending: true, retargetedPhase: null } as any
        const shell = (sessionID: string = SESSION): any => ({ tool: "shell", status: "completed", sessionID,
            messageID: "msg_invoker", id: "call_invoker", input: { command: "icm-cmd reset" },
            result: { content: [{ type: "text", text: "Reset started." }], metadata: { truncated: false } } })
        const other = shell("ses_other")
        await after(other)
        assert.deepEqual(other.result.content, [{ type: "text", text: "Reset started." }], "another session's call")
        const event = shell()
        await after(event)
        assert.deepEqual(event.result.content,
            [{ type: "text", text: "Reset started." }, { type: "text", text: v1.renderResetMethodBlock() }])
        const again = shell()
        await after(again)
        assert.equal(again.result.content.length, 1, "once")
        await result.dispose()
        policy.resetCarrier!.appended = false
        const closed = shell()
        await after(closed)
        assert.equal(closed.result.content.length, 1, "a closed activation appends nothing")
    } finally {
        await h.dispose()
    }
})

test("CP-ctx-080 I12: an operational activation on an ACF host without the refresh seam reports it once, with its drawback; the argument is absent", async () => {
    const h = await harness()
    try {
        await h.start()
        await new Promise((done) => setImmediate(done))
        assert.equal(h.warns.filter((text) => text === INSTRUCTION_REFRESH_ABSENT).length, 1)
        assert.match(INSTRUCTION_REFRESH_ABSENT, /Without this OpenCode patch, instruction changes keep arriving as separate updates and agents cannot consolidate them\.$/)
        assert.deepEqual(h.toasts.filter((body) => body.message === INSTRUCTION_REFRESH_ABSENT), [{ title: "ICM", message: INSTRUCTION_REFRESH_ABSENT, variant: "warning" }])
        const schema = h.definitions.get("execute-management").input["~standard"].jsonSchema.input({ target: "draft-2020-12" })
        assert.deepEqual(Object.keys(schema.properties), ["continuity"])
    } finally {
        await h.dispose()
    }
})

test("CP-ctx-080 I12 control: with the seam there is no report and the registered execute-management carries the argument", async () => {
    const h = await harness({ refresh: async () => ({ status: "unchanged" }) })
    try {
        await h.start()
        await new Promise((done) => setImmediate(done))
        assert.equal(h.warns.includes(INSTRUCTION_REFRESH_ABSENT), false)
        assert.equal(h.toasts.some((body) => body.message === INSTRUCTION_REFRESH_ABSENT), false)
        // What Core converts for the model: the registered input's own Standard JSON Schema, not Core's converter.
        const schema = h.definitions.get("execute-management").input["~standard"].jsonSchema.input({ target: "draft-2020-12" })
        assert.deepEqual(schema.properties.refreshInstructions, { type: "boolean", description: INSTRUCTION_REFRESH_DESCRIPTION })
        assert.deepEqual(schema.required ?? [], [])
    } finally {
        await h.dispose()
    }
})

const CP093_MIXED = /did not apply or change your queue: this response also requested staging\. Check the staging results and restage only missing operations you still want\. Review the queue before calling execute-management in a later response\.$/
const CP093_UNVERIFIED = /could not verify the response and did not apply or change your queue\. Check the phase/
const cp093Running = (id: string, name = "execute-management", input: object = {}) => ({
    type: "tool", id, name, state: { status: "running", input, metadata: {} }, time: { created: 300, ran: 300 },
})
const cp093Done = (id: string, name: string, text: string, input: object = {}) => ({
    ...cp093Running(id, name, input), state: { status: "completed", input, content: [{ type: "text", text }] },
    time: { created: 300, ran: 300, completed: 301 },
})

/** Core's C0 fake supplies real row/body and commit semantics. We control dispatch and updates to the
 * row (not Core's scheduler) and call the actual activation's registered native definitions. */
async function cp093Scene() {
    const refreshes: unknown[] = []
    const h = await harness({ refresh: async (input) => { refreshes.push(input); return { status: "unchanged" } } })
    h.config.contextAwareness.mode = "compact"
    h.config.contextAwareness.stepProtection = 0
    h.config.stepProtection.enabled = false
    const bodyReads: unknown[] = []
    const readBody = h.core.domain.bodies
    const gates: { read?: typeof readBody } = {}
    h.ctx.context.bodies = (...args: Parameters<typeof readBody>) => {
        bodyReads.push(args)
        return (gates.read ?? readBody)(...args)
    }
    const model = facts().model
    const contents = (id: string, content: unknown[], settled = false) => decodeRow({
        id, type: "assistant", agent: "build", model, content,
        time: { created: 300, ...(settled ? { completed: 301 } : {}) },
        ...(settled ? { finish: "tool-calls", tokens: tokens(10_000) } : {}),
    })
    const append = (id: string, content: unknown[], settled = false) => {
        const row = contents(id, content, settled)
        h.core.drive.append({ seq: h.core.drive.snapshot().clock + 1, message: row })
        return (next: unknown[], done = false) => Object.assign(row, contents(id, next, done))
    }
    const preRender = () => ({ ...facts(h.core.drive.snapshot().revision),
        notices: { requestOnly: "refuse", source: "user" } as const })
    const prepare = async (id: string) => {
        const f = { ...preRender(), reading: (await h.core.domain.readings(SESSION, {})).at(-1) }
        await h.core.drive.preRender(f)
        const prepared = { assistantMessageID: id as never, attempt: 0,
            revision: h.core.drive.snapshot().revision, request: { system: [], messages: [], tools: [] } as never }
        assert.ok(await h.core.drive.project({ ...f, ...prepared, sources: new Map() }))
        await h.core.drive.prepared({ ...prepared, sessionID: SESSION, boundary: model })
    }
    const invoke = (name: string, messageID: string, id: string, args: object = {}, signal = new AbortController().signal) =>
        h.definitions.get(name).execute(args, { sessionID: SESSION, agent: "build", messageID, id, signal, progress: async () => {} })
    try {
        const result = await h.start()
        assert.equal(await h.core.drive.enroll(preRender()), true)
        await prepare("msg_cp093_basis")
        append("msg_cp093_basis", [cp093Done("call_EVIDENCE1", "read", "older evidence ".repeat(400)),
            cp093Done("call_RESERVE1", "read", "secondary evidence ".repeat(400))], true)
        h.core.drive.reading({ assistantMessageID: "msg_cp093_basis" as never, tokens: tokens(10_000) })
        await prepare("msg_cp093_mixed")
        const state = result.services!.getState(SESSION)
        assert.ok(state.ordinaryCounterEpoch, "fixture must establish a genuine accepted reading")
        // The activation fixture skips context rendering and the separate init-management command.
        state.resolvedMode = "compact"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        await result.services!.toolBridge.readPolicyView(SESSION)
        const ref = state.messageRefs.byRawId.get("msg_cp093_basis")
        assert.ok(ref, "the read result is addressable")
        bodyReads.length = 0
        return { h, state, gates, readBody, bodyReads, refreshes, append, invoke, prepare,
            prune: { ids: [`${ref}-EVIDEN`] }, otherPrune: { ids: [`${ref}-RESERV`] } }
    } catch (error) {
        await h.dispose()
        throw error
    }
}

test("CP-ctx-093: execute refuses before a streaming sibling starts; the stage then succeeds and a later response applies it", { timeout: 30_000 }, async () => {
    const f = await cp093Scene()
    const mixed = "msg_cp093_mixed", apply = cp093Running("call_apply")
    const stage = cp093Running("call_stage", "prune", f.prune)
    const update = f.append(mixed, [apply, { ...stage, state: { status: "streaming", input: JSON.stringify(f.prune) }, time: { created: 300 } }])
    const release = Promise.withResolvers<void>()
    const staging = release.promise.then(() => { update([apply, stage]); return f.invoke("prune", mixed, stage.id, f.prune) })
    void staging.catch(() => {}) // keep cleanup safe if the execute assertion fails first
    try {
        const before = f.h.core.drive.snapshot().revision
        const verdict = await f.invoke("execute-management", mixed, apply.id, { refreshInstructions: true }).then(
            (result: { content: string }) => result.content, (error: unknown) => error)
        assert.ok(verdict instanceof Error, `execute unexpectedly succeeded: ${verdict}`)
        assert.match(verdict.message, CP093_MIXED)
        assert.deepEqual(f.bodyReads, [[SESSION, [mixed], { presented: false }]], "exactly one bounded stored-row read")
        assert.equal(f.state.contextAwareness.managementPhaseActive, true)
        assert.equal(f.state.stagedOps.length, 0, "the sibling has not entered its handler")
        assert.equal(f.h.core.drive.snapshot().revision, before, "no apply or receipt writes")
        assert.deepEqual(f.refreshes, [], "the guard precedes opt-in refresh")

        release.resolve()
        const outcome = await staging
        assert.match(outcome.content, /^Queued prune/)
        assert.equal(f.state.stagedOps.length, 1)
        update([{ ...apply,
            state: { status: "error", input: {}, error: { type: "tool.execution", message: "mixed response" } },
            time: { ...apply.time, completed: 301 } }, cp093Done(stage.id, stage.name, outcome.content, f.prune)], true)
        const next = "msg_cp093_next"
        await f.prepare(next)
        const laterApply = cp093Running("call_apply_next")
        f.append(next, [laterApply])
        const result = await f.invoke("execute-management", next, laterApply.id)
        assert.match(result.content, /^Executed: 1 op/)
        assert.equal(f.state.stagedOps.length, 0)
        const records = (await f.h.core.domain.view(SESSION, { presented: false, bodies: true })).records
        assert.ok(records.some(({ record }) => record?.kind === "replace" && record.field === "tool.output" && record.target.callID === "call_EVIDENCE1"),
            "the successful sibling's real operation, not a substitute, applied in the later response")
    } finally {
        release.resolve()
        await staging.catch(() => {})
        await f.h.dispose()
    }
})

test("CP-ctx-093: local staging membership, not success or start order, guards a nonempty queue", async () => {
    const f = await cp093Scene()
    try {
        const earlier = "msg_cp093_stageonly", stage = cp093Running("call_prior", "prune", f.prune)
        const finish = f.append(earlier, [stage])
        const queued = await f.invoke("prune", earlier, stage.id, f.prune)
        assert.match(queued.content, /^Queued prune/, "staging alone is still admitted")
        finish([cp093Done(stage.id, stage.name, queued.content, f.prune)], true)

        const stageFirst = "msg_cp093_stagefirst", second = cp093Running("call_second", "prune", f.otherPrune)
        const execSecond = cp093Running("call_apply_after_stage")
        const update = f.append(stageFirst, [second, execSecond])
        const staged = await f.invoke("prune", stageFirst, second.id, f.otherPrune)
        assert.match(staged.content, /^Queued prune/)
        update([cp093Done(second.id, second.name, staged.content, f.otherPrune), execSecond])
        const plan = f.state.stagedOps.slice(), generation = f.state.planGeneration
        assert.equal(plan.length, 2, "both a prior stage and a same-response stage are queued")
        await assert.rejects(f.invoke("execute-management", stageFirst, execSecond.id), CP093_MIXED)
        assert.deepEqual(f.state.stagedOps, plan)
        update([cp093Done(second.id, second.name, staged.content, f.otherPrune), { ...execSecond,
            state: { status: "error", input: {}, error: { type: "tool.execution", message: "mixed response" } } }], true)
        for (const [i, sibling] of [
            cp093Done("call_done", "compress", "queued"),
            cp093Running("call_running", "extract-distill"),
            { ...cp093Running("call_invalid", "prune", { ids: [] }),
                state: { status: "error", input: { ids: [] }, error: { type: "tool.execution", message: "Missing ids" } } },
        ].entries()) {
            const id = `msg_cp093_nonempty_${i}`, before = f.h.core.drive.snapshot().revision
            const apply = cp093Running(`call_apply_${i}`)
            f.append(id, [sibling, apply])
            await assert.rejects(f.invoke("execute-management", id, apply.id), CP093_MIXED)
            assert.deepEqual(f.state.stagedOps, plan)
            assert.equal(f.state.planGeneration, generation, "refusal did not touch the reviewed plan")
            assert.equal(f.h.core.drive.snapshot().revision, before, "refusal did not enter the durable application path")
        }
        const invalid = "msg_cp093_bad_stage", bad = cp093Running("call_bad_stage", "prune", { ids: [] })
        const apply = cp093Running("call_apply_bad_stage")
        f.append(invalid, [apply, bad])
        await assert.rejects(f.invoke("execute-management", invalid, apply.id), CP093_MIXED)
        await assert.rejects(f.invoke("prune", invalid, bad.id, { ids: [] }), /Missing ids/)
        assert.deepEqual(f.state.stagedOps, plan, "the sibling's own failure did not spoil already staged work")
    } finally { await f.h.dispose() }
})

test("CP-ctx-093: an unrelated local tool or hosted same-name part cannot block an empty execute and refresh", async () => {
    const f = await cp093Scene()
    try {
        f.append("msg_cp093_prior", [cp093Done("call_prior", "compress", "queued in another response")], true)
        const id = "msg_cp093_clear", apply = cp093Running("call_apply")
        f.append(id, [apply, cp093Running("call_peer", "compress-extra"),
            { ...cp093Done("call_hosted", "prune", "hosted"), executed: true }, { type: "text", text: "extract-distill" }])
        const result = await f.invoke("execute-management", id, apply.id, { refreshInstructions: true })
        assert.match(result.content, /^Queue is empty — management phase closed\./)
        assert.match(result.content, /nothing refreshed\.$/)
        assert.equal(f.state.contextAwareness.managementPhaseActive, false)
        assert.deepEqual(f.refreshes, [{ sessionID: SESSION }])
        assert.deepEqual(f.bodyReads, [[SESSION, [id], { presented: false }]])
        await assert.rejects(f.invoke("execute-management", id, apply.id), /No management phase is open/)
        assert.equal(f.bodyReads.length, 1, "out of phase needs no response read")
    } finally { await f.h.dispose() }
})

test("CP-ctx-093: missing invoking evidence and host read failure refuse without applying, closing or refreshing", async () => {
    const f = await cp093Scene()
    try {
        const cases = ["msg_cp093_absent", "msg_cp093_wrong_call", "msg_cp093_throw"]
        const warnings: unknown[] = []
        const warn = f.h.logger.warn
        f.h.logger.warn = (message: string, details: unknown) => { warn(message, details); warnings.push(details) }
        f.append(cases[1], [cp093Running("call_wrong")])
        const before = f.state.planGeneration
        for (const id of cases) {
            if (id === cases[2]) f.gates.read = async () => { throw new Error("private host diagnostic") }
            await assert.rejects(f.invoke("execute-management", id, "call_apply", { refreshInstructions: true }), CP093_UNVERIFIED)
            assert.equal(f.state.planGeneration, before)
            assert.equal(f.state.contextAwareness.managementPhaseActive, true)
        }
        assert.deepEqual(f.refreshes, [])
        assert.deepEqual(warnings, cases.map((assistantMessageID) => ({ assistantMessageID })), "no raw host error or response body in warnings")
    } finally { await f.h.dispose() }
})

test("CP-ctx-093: an ended or replaced phase, or cancellation, wins across the read", async () => {
    const f = await cp093Scene()
    try {
        const id = "msg_cp093_late", apply = cp093Running("call_apply")
        f.append(id, [apply])
        await assert.rejects(f.invoke("execute-management", id, apply.id, {}, AbortSignal.abort(new Error("already cancelled"))), /already cancelled/)
        assert.deepEqual(f.bodyReads, [], "a cancelled invocation does not start the response read")
        for (const disposition of ["closed", "reopened", "abort"] as const) {
            f.state.contextAwareness.managementPhaseActive = true
            const controller = new AbortController()
            f.gates.read = async (...args) => {
                const read = await f.readBody(...args)
                if (disposition === "abort") controller.abort(new Error("cancelled by the caller"))
                else {
                    exitManagementPhase(f.state)
                    if (disposition === "reopened") f.state.contextAwareness.managementPhaseActive = true
                }
                return read
            }
            const refusal = disposition === "closed" ? /No management phase is open/ : disposition === "reopened" ?
                /The management state changed while execute-management checked this response\. This call did not apply or change your queue/ : /cancelled by the caller/
            await assert.rejects(f.invoke("execute-management", id, apply.id, { refreshInstructions: true }, controller.signal), refusal)
            assert.equal(f.state.contextAwareness.managementPhaseActive, disposition !== "closed")
        }
        assert.deepEqual(f.refreshes, [])
    } finally { await f.h.dispose() }
})

test("CP-ctx-080 I12: no absent-seam report for a missing, incompatible, failed or disabled activation", async () => {
    for (const options of [{ absent: true }, { incompatible: true }, { lazyFailure: true }, { toolFailure: true }]) {
        const h = await harness(options)
        try {
            await h.start().catch(() => {})
            await new Promise((done) => setImmediate(done))
            assert.equal(h.warns.includes(INSTRUCTION_REFRESH_ABSENT), false, JSON.stringify(options))
            assert.equal(h.toasts.some((body) => body.message === INSTRUCTION_REFRESH_ABSENT), false, JSON.stringify(options))
        } finally {
            await h.dispose()
        }
    }
    const off = await harness()
    off.config.enabled = false
    off.ctx.context.register = async () => ({ dispose: async () => {} })
    try {
        await off.start()
        assert.equal(off.warns.includes(INSTRUCTION_REFRESH_ABSENT), false)
    } finally {
        await off.dispose()
    }
})

// --- Q-AT (CP-ocp-097 v0.73 §17.32): ICM's chat receipts and /icm
// reports are titled user-only notes. Bodies come from pinned v1's own command code (v1Oracle).
function storeNotes(h: Awaited<ReturnType<typeof harness>>, fail = false) {
    const notes: Array<{ sessionID: string; title: string; body: string }> = []
    h.ctx.session.note = async (input: any) => {
        if (fail) throw new Error("injected note store failure")
        notes.push(structuredClone(input))
        return { id: `msg_note_${notes.length}` }
    }
    return notes
}
const warnings = (h: Awaited<ReturnType<typeof harness>>) => h.toasts.filter((toast) => toast.variant === "warning")

test("Q-AT /icm: each command output is one titled user-only note; 3.x help and pinned-v1 refusals; no operator report or warning", { skip: v1OracleSkip() }, async () => {
    const v1 = await v1Oracle()
    const { h, run } = await commandHarness()
    const notes = storeNotes(h)
    try {
        const result = await h.start()
        assert.equal(typeof result.client!.session.note, "function", "the kernel client's receipts become notes")
        const fresh = v1.state.createSessionState()
        for (const args of ["help", "", "reset", "log-sweep"]) {
            const before = notes.length
            assert.deepEqual(await run(args), [], `${args}: no operator report`)
            assert.equal(notes.length, before + 1, `${args}: one note`)
            // 3.x's help differs from v1's by design (C-27, T-HELP); the refusals stay v1's.
            const [expected] = args === "help" || args === "" ? [formatHelpMessage()] : await v1.slash(args, fresh, [], h.config)
            assert.equal(notes.at(-1)!.sessionID, SESSION)
            assert.equal(notes.at(-1)!.body, expected, `${args}: expected command text`)
            if (args === "help" || args === "") assert.equal(notes.at(-1)!.title, "ICM · Commands")
            else {
                assert.equal(expected.includes("\n"), false, "a one-line refusal")
                assert.equal(notes.at(-1)!.title, `ICM · ${args} is a CLI command for agents.`, `${args}: the refusal's first sentence`)
                assert.ok(expected.startsWith(`${args} is a CLI command for agents. `), "taken from v1's own sentence")
            }
        }
        for (const args of ["context", "stats", "sweep"]) {
            assert.deepEqual(await run(args), [], args)
            assert.equal(notes.at(-1)!.body, "ICM is not managing this session now; no runtime state is available.")
            assert.equal(notes.at(-1)!.title, notes.at(-1)!.body, "a sentence naming ICM stands as written")
        }
        assert.equal(await h.core.drive.enroll(facts()), true)
        await h.core.drive.preRender(facts())
        const state = result.services!.getState(SESSION)!
        const messages = (await result.client!.session.messages({ path: { id: SESSION } })) as any[]
        assert.deepEqual(await run("context"), [])
        assert.equal(notes.at(-1)!.title, "ICM · Context analysis")
        assert.deepEqual([notes.at(-1)!.body], await v1.slash("context", state, messages, h.config), "v1's /icm context")
        assert.deepEqual(await run("stats"), [])
        assert.equal(notes.at(-1)!.title, "ICM · Management statistics")
        const sessionBlock = (await v1.slash("stats", state, messages, h.config))[0].split("\n")
        const last = sessionBlock.findIndex((line: string) => line.trimStart().startsWith("Last managed:"))
        assert.equal(notes.at(-1)!.body, sessionBlock.slice(0, last + 1).join("\n"), "v1's session block (C-33's disclosed difference)")
        assert.deepEqual(await run("sweep"), [])
        assert.equal(notes.at(-1)!.title, "ICM · Sweep")
        assert.ok(notes.at(-1)!.body.trim(), "the sweep report is the body")
        assert.equal(h.core.drive.snapshot().rows.length, 2, "ICM writes no session row: Core stores the notes")
        assert.deepEqual(warnings(h), [], "a note-aware Core gets no fallback warning")
    } finally {
        await h.dispose()
    }
})

test("Q-AT fallback: on a Core without session.note, receipts and /icm keep today's operator reports, with one deferred warning", { skip: v1OracleSkip() }, async (t) => {
    const v1 = await v1Oracle()
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { h, emitted, run } = await commandHarness()
    const warned: string[] = []
    h.logger.warn = (message: string) => { warned.push(message) }
    try {
        const result = await h.start()
        assert.equal(result.client!.session.note, undefined, "no note writer on an older Core")
        const [report, ...rest] = await run("help")
        assert.equal(rest.length, 0)
        assert.equal(report.kind, "command", "today's command report")
        assert.deepEqual([report.text], [formatHelpMessage()], "3.x's help (C-27)")
        await run("reset")
        const receipt = await result.client!.session.prompt({ path: { id: SESSION }, body: { noReply: true,
            parts: [{ type: "text", text: "▣ ICM | Queued prune (1 output, ~2.1K planned)", ignored: true }] } } as any)
        assert.equal(receipt, undefined)
        assert.deepEqual({ kind: emitted.at(-1)!.kind, text: emitted.at(-1)!.text },
            { kind: "notice", text: "▣ ICM | Queued prune (1 output, ~2.1K planned)" }, "a management receipt keeps today's notice report")
        assert.deepEqual(warnings(h), [], "the warning waits, as config warnings do, so the TUI can show it")
        t.mock.timers.tick(7001)
        await new Promise((done) => setImmediate(done))
        assert.deepEqual(warnings(h).map((toast) => toast.message),
            ["This OpenCode build cannot keep ICM receipts in chat, so they appear as toasts and dialogs. Update OpenCode to keep them in chat."],
            "exactly one warning per activation, however many reports")
        assert.equal(warned.filter((message) => message.includes("no session.note")).length, 1)
    } finally {
        await h.dispose()
    }
})

test("Q-AT failure: a failed note write never fails the command or the receipt, and never falls back to a report", async () => {
    const { h, emitted, run } = await commandHarness()
    storeNotes(h, true)
    const warned: Array<{ message: string; data: any }> = []
    h.logger.warn = (message: string, data: any) => { warned.push({ message, data }) }
    try {
        const result = await h.start()
        assert.deepEqual(await run("help"), [], "the command completes without a report")
        assert.equal(emitted.length, 0)
        await result.client!.session.note!({ sessionID: SESSION, title: "ICM · Queued prune (1 output, ~2.1K planned)", body: "receipt" })
        assert.equal(warned.filter((entry) => entry.message === "ICM receipt note failed; the management action is unaffected").length, 2)
        assert.match(String(warned[0].data.error), /injected note store failure/)
        assert.deepEqual(warnings(h), [], "the writer exists, so no fallback warning")
    } finally {
        await h.dispose()
    }
})

// CP-ctx-074 §2.8: native compaction is off in every session ICM manages, so ICM's retained v1 boundary arithmetic
// takes its compaction-off branch whatever Core reports. Core d449 still sends its compaction ceiling (850K at 1M,
// llm.ts:338-351) as capacity.ceiling in managed sessions; the production config (getConfig) never sets the
// runtime capture, and unset reads as ON. Through the real activation, IPC and command handler: the headroom
// the status line shows reaches the limit it shows, on any route.
const STATUS_FIGURE = /\[context: ([\d.]+)K\/([\d.]+)K tokens \((\d+)%\) \| ~([\d.]+)K before model input limit\]/
async function statusThroughActivation(model: { providerID: string; id: string }, context = 1_000_000) {
    const h = await harness()
    try {
        assert.equal(h.config.compactionAuto, undefined, "the config arrives with the runtime capture unset")
        const result = await h.start()
        assert.equal(h.config.compactionAuto, false, "operational v2 activation captures native compaction off")
        const f = { ...facts(), model: { ...facts().model, ...model }, apiModelID: model.id,
            capacity: { ...facts().capacity, context, input: 1_000_000, output: 128_000, auto: false, ceiling: 850_000 } }
        assert.equal(await h.core.drive.enroll(f as never), true)
        await h.core.drive.preRender(f as never)
        // The preparation publishes its bound facts at `prepared`, as the A3 fixture's first request does.
        await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: "msg_invoker" as never, attempt: 0,
            revision: h.core.drive.snapshot().revision, boundary: f.model as never, request: { system: [], messages: [], tools: [] } as never })
        const state = result.services!.getState(SESSION)!
        assert.equal(state.contextAwareness.usableCapacity, 850_000, "Core's compaction ceiling is bound as usable capacity")
        assert.equal(state.modelInputLimit, 1_000_000)
        state.nextRequestEstimate = null
        state.contextAwareness.lastTokenCount = 240_000
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.contextAwareness.lastUsagePct = Math.round(240_000 / getDisplayCeiling(state) * 100)
        const response = await h.fetch(new Request(`${result.ipc!.url}/command`, {
            method: "POST",
            headers: { authorization: `Bearer ${shellCredential(result.ipc!,
                { type: "tool", sessionID: SESSION, messageID: "msg_invoker", callID: "call_invoker" })}` },
            body: JSON.stringify({ command: "context-status", args: [], sessionId: SESSION, shellSource: "tool",
                messageID: "msg_invoker", invokerCallId: "call_invoker" }),
        }))
        assert.equal(response.status, 200)
        const message: string = (await response.json()).message
        const match = STATUS_FIGURE.exec(message)
        assert.ok(match, message)
        return { used: Number(match[1]), limit: Number(match[2]), headroom: Number(match[4]), message,
            // What execute/queue-result (tool context) and the overflow directive compute from the same config object.
            boundary: getEffectiveInputBoundary(state, h.config), display: getDisplayCeiling(state),
            // The identical state under the unset capture: the pre-fix value, the discriminator for this test.
            unset: getEffectiveInputBoundary(state, { ...h.config, compactionAuto: undefined }),
            unsetStatus: formatContextFigure(state, { ...h.config, compactionAuto: undefined }) }
    } finally {
        await h.dispose()
    }
}

test("CP-ctx-074 §2.8: the production loader leaves the native-compaction capture unset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-compaction-off-"))
    try {
        const config = getConfig({ directory, client: { notifications: { toast: async () => {} } }, readHostPermissions: false })
        assert.equal(config.compactionAuto, undefined, "only v2 activation decides it")
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})

// CP-ctx-074 R-118 sets the shown limit per route: unaffected (input-limited GPT at 1,050,000 / 1,000,000) keeps
// 1,000,000; Claude 4.5+ on `anthropic` (lenient) is floor(0.99 x 1M) = 990,000; GLM (family unknown, conservative)
// is 990,000 - 32,000 = 958,000. Every case: the headroom shown reaches the limit shown.
for (const [model, context, limit, pct] of [
    [{ providerID: "openai", id: "gpt-6.1-sol" }, 1_050_000, 1000, 24],
    [{ providerID: "anthropic", id: "claude-opus-5-5" }, 1_000_000, 990, 24],
    [{ providerID: "opencode-go", id: "glm-5.3-flash" }, 1_000_000, 958, 25],
] as const)
    test(`CP-ctx-074 §2.8: with Core's 850K compaction ceiling, status headroom reaches the shown limit (${model.providerID}/${model.id})`, async () => {
        const status = await statusThroughActivation(model, context)
        assert.equal(status.limit, limit)
        assert.equal(status.used + status.headroom, status.limit, status.message)
        assert.equal(status.headroom, limit - 240)
        assert.equal(status.boundary, limit * 1000, "tool and directive boundaries use the same compaction-off arithmetic")
        assert.equal(status.boundary, status.display)
        // Before this capture: the same state reported Core's compaction ceiling as the input limit's headroom.
        assert.equal(status.unset, 850_000)
        assert.match(status.unsetStatus, new RegExp(`240\\.0K/${limit}\\.0K tokens \\(${pct}%\\) \\| ~610\\.0K before model input limit\\]`))
    })

test("DeepSeek output reserve through activation: with Core's 850K ceiling, status shows the reserved 958K limit and its headroom reaches it", async () => {
    // opencode-go/deepseek-v4.1-flash at a 1M window, output 128K: reserve min(128K, 32K) + (1M - floor(0.99 x 1M)) = 42K.
    const status = await statusThroughActivation({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
    assert.equal(status.limit, 958)
    assert.equal(status.used + status.headroom, status.limit, status.message)
    assert.equal(status.headroom, 718)
    assert.deepEqual([status.boundary, status.display], [958_000, 958_000], "the tool/directive boundary is the floor's")
    // Before the capture: Core's lower ceiling, the review's 240.0K/958.0K | ~610.0K.
    assert.equal(status.unset, 850_000)
    assert.match(status.unsetStatus, /240\.0K\/958\.0K tokens \(25%\) \| ~610\.0K before model input limit\]/)
})

/** Every node of a zod schema that carries a description, by its JSON-Schema-like path. */
function describedPaths(schema: any, path = "$", out = new Map<string, string>()): Map<string, string> {
    if (typeof schema?.description === "string") out.set(path, schema.description)
    const def = schema?.def ?? schema?._zod?.def
    if (def?.type === "object") for (const [key, value] of Object.entries(def.shape)) describedPaths(value, `${path}.properties.${key}`, out)
    else if (def?.type === "array") describedPaths(def.element, `${path}.items`, out)
    else if (def?.innerType) describedPaths(def.innerType, path, out)
    return out
}

test("A7-04: each registered ICM tool input lowers through its own Standard JSON Schema, keeping every parameter description", async () => {
    // Core lowers a plugin tool's Standard Schema input with the schema's own ~standard.jsonSchema
    // when present (acf-main-v2 packages/core/src/tool/runtime.ts:168-172), else with Core's zod,
    // which cannot read a description another zod copy registered privately (zod 4.1.8 did).
    const h = await harness()
    try {
        await h.start()
        assert.ok(h.definitions.has("compress"), "the management tools are registered")
        for (const [name, definition] of h.definitions) {
            const standard = definition.input["~standard"]
            assert.ok("jsonSchema" in standard, `${name}: Core lowers this input with its own converter`)
            const lowered = standard.jsonSchema.input({ target: "draft-2020-12" })
            const expected = describedPaths(definition.input)
            for (const [path, description] of expected) {
                const node = path.split(".").slice(1).reduce((value: any, key) => value?.[key], lowered)
                assert.equal(node?.description, description, `${name} ${path}`)
            }
            if (name === "compress") assert.ok(expected.size >= 4, "control: compress describes its parameters")
        }
    } finally {
        await h.dispose()
    }
})
