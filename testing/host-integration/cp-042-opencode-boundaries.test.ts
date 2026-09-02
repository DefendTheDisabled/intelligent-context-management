// CP-042 host-boundary integration gate.
//
// Normal invocation (PowerShell):
//   $env:OPENCODE_PACKAGE_ROOT = 'C:\path\to\opencode\packages\opencode'; npm run test:host:cp042
// Normal invocation (POSIX):
//   OPENCODE_PACKAGE_ROOT=/path/to/opencode/packages/opencode npm run test:host:cp042
//
// The package runner derives ICM_WORKTREE_ROOT, runs from the host root, and pins the
// 30-second timeout required by these real SessionPrompt integration cases.

import { expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

function requiredEnv(name: string): string {
    const value = process.env[name]
    if (!value) throw new Error(`${name} is required`)
    return path.resolve(value)
}

const HOST_ROOT = requiredEnv("OPENCODE_PACKAGE_ROOT")
const ICM_ROOT = requiredEnv("ICM_WORKTREE_ROOT")

if (path.resolve(process.cwd()) !== HOST_ROOT) {
    throw new Error(
        `Run this test from OPENCODE_PACKAGE_ROOT.\nExpected: ${HOST_ROOT}\nActual: ${process.cwd()}`,
    )
}

const hostRequire = createRequire(path.join(HOST_ROOT, "package.json"))
const packageModule = (specifier: string): Promise<any> =>
    import(pathToFileURL(hostRequire.resolve(specifier)).href)
const hostModule = (relativePath: string): Promise<any> =>
    import(pathToFileURL(path.join(HOST_ROOT, relativePath)).href)
const icmModule = (relativePath: string): Promise<any> =>
    import(pathToFileURL(path.join(ICM_ROOT, relativePath)).href)

const { Effect, Exit, Layer } = await packageModule("effect")
const { NodeFileSystem } = await packageModule("@effect/platform-node")
const { FetchHttpClient } = await packageModule("effect/unstable/http")
const { CrossSpawnSpawner } = await packageModule("@opencode-ai/core/cross-spawn-spawner")
const { Database } = await packageModule("@opencode-ai/core/database/database")
const { FSUtil } = await packageModule("@opencode-ai/core/fs-util")
const { locationServiceMapLayer } = await packageModule("@opencode-ai/core/location-services")
const { ModelV2 } = await packageModule("@opencode-ai/core/model")
const { ProviderV2 } = await packageModule("@opencode-ai/core/provider")
const { Ripgrep } = await packageModule("@opencode-ai/core/ripgrep")

const { EventV2Bridge } = await hostModule("src/event-v2-bridge.ts")
const { Agent: AgentSvc } = await hostModule("src/agent/agent.ts")
const { BackgroundJob } = await hostModule("src/background/job.ts")
const { Command } = await hostModule("src/command/index.ts")
const { Config } = await hostModule("src/config/config.ts")
const { Env } = await hostModule("src/env/index.ts")
const { RuntimeFlags } = await hostModule("src/effect/runtime-flags.ts")
const { Format } = await hostModule("src/format/index.ts")
const { Git } = await hostModule("src/git/index.ts")
const { Image } = await hostModule("src/image/image.ts")
const { LSP } = await hostModule("src/lsp/lsp.ts")
const { MCP } = await hostModule("src/mcp/index.ts")
const { Permission } = await hostModule("src/permission/index.ts")
const { Plugin } = await hostModule("src/plugin/index.ts")
const { Provider: ProviderSvc } = await hostModule("src/provider/provider.ts")
const { Question } = await hostModule("src/question/index.ts")
const { Instruction } = await hostModule("src/session/instruction.ts")
const { LLM } = await hostModule("src/session/llm.ts")
const { MessageV2 } = await hostModule("src/session/message-v2.ts")
const { AttachmentCoordinator } = await hostModule("src/session/attachment/coordinator.ts")
const { SessionClosure } = await hostModule("src/session/closure/coordinator.ts")
const { SessionCompaction } = await hostModule("src/session/compaction.ts")
const { SessionPhysical } = await hostModule("src/session/physical-interrupt.ts")
const { SessionProcessor } = await hostModule("src/session/processor.ts")
const { SessionPrompt } = await hostModule("src/session/prompt.ts")
const { SessionRevert } = await hostModule("src/session/revert.ts")
const { SessionRunState } = await hostModule("src/session/run-state.ts")
const { MessageID, PartID } = await hostModule("src/session/schema.ts")
const { Session } = await hostModule("src/session/session.ts")
const { SessionStatus } = await hostModule("src/session/status.ts")
const { SessionSummary } = await hostModule("src/session/summary.ts")
const { SystemPrompt } = await hostModule("src/session/system.ts")
const { Todo } = await hostModule("src/session/todo.ts")
const { Skill } = await hostModule("src/skill/index.ts")
const { Snapshot } = await hostModule("src/snapshot/index.ts")
const { ToolRegistry } = await hostModule("src/tool/registry.ts")
const { Truncate } = await hostModule("src/tool/truncate.ts")

const { TestInstance } = await hostModule("test/fixture/fixture.ts")
const { testEffect } = await hostModule("test/lib/effect.ts")
const { raw, TestLLMServer } = await hostModule("test/lib/llm-server.ts")

const { deepCloneConfig, defaultConfig } = await icmModule("lib/config.ts")
const { createChatMessageTransformHandler } = await icmModule("lib/hooks.ts")
const { Logger } = await icmModule("lib/logger.ts")
const { getLastUserMessage } = await icmModule("lib/shared-utils.ts")
const { __setPhysicalWriteForTests } = await icmModule("lib/state/persistence.ts")
const { createSessionState } = await icmModule("lib/state/state.ts")
const { invocationCallId, stageOperation } = await icmModule("lib/state/staged-queue.ts")
const { createCompressTool } = await icmModule("lib/tools/compress.ts")

const MODEL_REF = {
    providerID: ProviderV2.ID.make("test"),
    modelID: ModelV2.ID.make("test-model"),
}

const summaryLayer = Layer.succeed(
    SessionSummary.Service,
    SessionSummary.Service.of({
        summarize: () => Effect.void,
        diff: () => Effect.succeed([]),
        computeDiff: () => Effect.succeed([]),
    }),
)

const lspLayer = Layer.succeed(
    LSP.Service,
    LSP.Service.of({
        init: () => Effect.void,
        status: () => Effect.succeed([]),
        hasClients: () => Effect.succeed(false),
        touchFile: () => Effect.void,
        diagnostics: () => Effect.succeed({}),
        hover: () => Effect.succeed(undefined),
        definition: () => Effect.succeed([]),
        references: () => Effect.succeed([]),
        implementation: () => Effect.succeed([]),
        documentSymbol: () => Effect.succeed([]),
        workspaceSymbol: () => Effect.succeed([]),
        prepareCallHierarchy: () => Effect.succeed([]),
        incomingCalls: () => Effect.succeed([]),
        outgoingCalls: () => Effect.succeed([]),
    }),
)

function makeMcpLayer() {
    return Layer.succeed(
        MCP.Service,
        MCP.Service.of({
            status: () => Effect.succeed({}),
            clients: () => Effect.succeed({}),
            instructions: () => Effect.succeed([]),
            tools: () => Effect.succeed({}),
            prompts: () => Effect.succeed({}),
            resources: () => Effect.succeed({}),
            resourceTemplates: () => Effect.succeed({}),
            add: () => Effect.succeed({ status: { status: "disabled" as const } }),
            connect: () => Effect.void,
            disconnect: () => Effect.void,
            getPrompt: () => Effect.succeed(undefined),
            readResource: () => Effect.succeed(undefined),
            startAuth: () => Effect.die(new Error("unexpected MCP auth")),
            authenticate: () => Effect.die(new Error("unexpected MCP auth")),
            finishAuth: () => Effect.die(new Error("unexpected MCP auth")),
            removeAuth: () => Effect.void,
            supportsOAuth: () => Effect.succeed(false),
            hasStoredTokens: () => Effect.succeed(false),
            getAuthStatus: () => Effect.succeed("not_authenticated" as const),
        }),
    )
}

function makeHostLayer() {
    const session = Session.defaultLayer
    const config = Config.defaultLayer
    const events = EventV2Bridge.defaultLayer
    const flags = RuntimeFlags.layer({
        experimentalEventSystem: true,
        disableDefaultPlugins: true,
    })
    const plugins = Plugin.layer.pipe(
        Layer.provide(events),
        Layer.provide(config),
        Layer.provide(flags),
    )
    const status = SessionStatus.layer.pipe(Layer.provideMerge(events))
    const run = SessionPhysical.layer.pipe(
        Layer.provideMerge(SessionRunState.layer.pipe(Layer.provide(status))),
        Layer.provideMerge(SessionClosure.defaultLayer),
    )
    const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)

    const deps = Layer.mergeAll(
        session,
        SessionClosure.defaultLayer,
        AttachmentCoordinator.defaultLayer,
        Snapshot.defaultLayer,
        LLM.defaultLayer,
        Env.defaultLayer,
        AgentSvc.defaultLayer,
        Command.defaultLayer,
        Permission.defaultLayer,
        plugins,
        config,
        ProviderSvc.defaultLayer,
        lspLayer,
        makeMcpLayer(),
        FSUtil.defaultLayer,
        BackgroundJob.defaultLayer,
        status,
        Database.defaultLayer,
        events,
    ).pipe(Layer.provideMerge(infra))

    const question = Question.layer.pipe(Layer.provideMerge(deps))
    const todo = Todo.layer.pipe(Layer.provideMerge(deps))
    const registry = ToolRegistry.layer.pipe(
        Layer.provide(Skill.defaultLayer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(CrossSpawnSpawner.defaultLayer),
        Layer.provide(Git.defaultLayer),
        Layer.provide(Ripgrep.defaultLayer),
        Layer.provide(Format.defaultLayer),
        Layer.provide(flags),
        Layer.provideMerge(todo),
        Layer.provideMerge(question),
        Layer.provideMerge(deps),
    )
    const truncate = Truncate.layer.pipe(Layer.provideMerge(deps))
    const processor = SessionProcessor.layer.pipe(
        Layer.provide(summaryLayer),
        Layer.provide(Image.defaultLayer),
        Layer.provide(flags),
        Layer.provideMerge(deps),
    )
    const compaction = SessionCompaction.layer.pipe(
        Layer.provide(flags),
        Layer.provideMerge(processor),
        Layer.provideMerge(deps),
    )
    const prompt = SessionPrompt.layer.pipe(
        Layer.provide(SessionRevert.defaultLayer),
        Layer.provide(Image.defaultLayer),
        Layer.provide(summaryLayer),
        Layer.provideMerge(run),
        Layer.provideMerge(compaction),
        Layer.provideMerge(processor),
        Layer.provideMerge(registry),
        Layer.provideMerge(truncate),
        Layer.provide(Instruction.defaultLayer),
        Layer.provide(
            SystemPrompt.layer.pipe(
                Layer.provide(Skill.defaultLayer),
                Layer.provide(locationServiceMapLayer),
                Layer.provide(deps),
            ),
        ),
        Layer.provide(flags),
        Layer.provideMerge(deps),
        Layer.provide(summaryLayer),
    )

    return Layer.mergeAll(TestLLMServer.layer, prompt).pipe(
        Layer.provide(SessionClosure.defaultLayer),
    )
}

const it = testEffect(makeHostLayer())

function hostConfig(llmUrl: string, pluginFile: string, modelContextLimit = 1_000_000) {
    return {
        $schema: "https://opencode.ai/config.json",
        plugin: [pathToFileURL(pluginFile).href],
        compaction: { auto: false, prune: false, reserved: 8_000 },
        provider: {
            test: {
                name: "Test",
                id: "test",
                env: [],
                npm: "@ai-sdk/openai-compatible",
                models: {
                    "test-model": {
                        id: "test-model",
                        name: "Test Model",
                        attachment: false,
                        reasoning: false,
                        temperature: false,
                        tool_call: true,
                        release_date: "2025-01-01",
                        limit: { context: modelContextLimit, output: 10_000 },
                        cost: { input: 0, output: 0 },
                        options: {},
                    },
                },
                options: { apiKey: "test-key", baseURL: llmUrl },
            },
        },
    }
}

function fixtureKey(): string {
    return `__cp042_fixture_${randomUUID().replaceAll("-", "")}`
}

function installFixture(
    directory: string,
    llmUrl: string,
    key: string,
    factory: (ctx: any) => any,
    modelContextLimit?: number,
) {
    return Effect.gen(function* () {
        const pluginFile = path.join(directory, "cp-042-fixture-plugin.ts")
        yield* Effect.sync(() => {
            ;(globalThis as any)[key] = factory
        })
        yield* Effect.promise(async () => {
            await Bun.write(
                pluginFile,
                [
                    "export default async function cp042Fixture(ctx) {",
                    `  const factory = globalThis[${JSON.stringify(key)}]`,
                    '  if (typeof factory !== "function") throw new Error("CP-042 fixture factory is unavailable")',
                    "  return await factory(ctx)",
                    "}",
                    "",
                ].join("\n"),
            )
            await Bun.write(
                path.join(directory, "opencode.json"),
                JSON.stringify(hostConfig(llmUrl, pluginFile, modelContextLimit), null, 2),
            )
        })
    })
}

function deleteFixture(key: string): void {
    delete (globalThis as any)[key]
}

function boot() {
    return Effect.gen(function* () {
        const config = yield* Config.Service
        const plugin = yield* Plugin.Service
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const llm = yield* TestLLMServer
        yield* config.get()
        yield* plugin.init()
        const chat = yield* sessions.create({
            title: "Pinned",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        return { prompt, sessions, llm, chat }
    })
}

function admitUser(prompt: any, sessionID: string, text: string) {
    return prompt.prompt({
        sessionID,
        agent: "build",
        model: MODEL_REF,
        noReply: true,
        parts: [{ type: "text", text }],
    })
}

function seedTokenizedAssistant(prompt: any, sessions: any, sessionID: string, directory: string) {
    return Effect.gen(function* () {
        const oldUser = yield* admitUser(prompt, sessionID, "old user message")
        const now = Date.now()
        const assistant = {
            id: MessageID.ascending(),
            parentID: oldUser.info.id,
            sessionID,
            role: "assistant" as const,
            mode: "build",
            agent: "build",
            cost: 0,
            path: { cwd: directory, root: directory },
            tokens: {
                input: 47_999,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            },
            modelID: MODEL_REF.modelID,
            providerID: MODEL_REF.providerID,
            finish: "stop",
            time: { created: now, completed: now + 1 },
        }
        yield* sessions.updateMessage(assistant)
        yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: assistant.id,
            sessionID,
            type: "tool",
            callID: "call-prefix",
            tool: "read",
            state: {
                status: "completed",
                input: { filePath: "prefix.txt" },
                output: "x ".repeat(10_000),
                title: "",
                metadata: {},
                time: { start: now, end: now + 1 },
            },
        })
        return { oldUser, assistant }
    })
}

function seedProviderExecutedAssistant(
    prompt: any,
    sessions: any,
    sessionID: string,
    directory: string,
) {
    return Effect.gen(function* () {
        const oldUser = yield* admitUser(prompt, sessionID, "request a provider-side tool")
        const now = Date.now()
        const assistant = {
            id: MessageID.ascending(),
            parentID: oldUser.info.id,
            sessionID,
            role: "assistant" as const,
            mode: "build",
            agent: "build",
            cost: 0,
            path: { cwd: directory, root: directory },
            tokens: {
                input: 699_999,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            },
            modelID: MODEL_REF.modelID,
            providerID: MODEL_REF.providerID,
            finish: "stop",
            time: { created: now, completed: now + 1 },
        }
        yield* sessions.updateMessage(assistant)
        yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: assistant.id,
            sessionID,
            type: "tool",
            callID: "call-provider-executed",
            tool: "provider-search",
            metadata: { providerExecuted: true },
            state: {
                status: "completed",
                input: { query: "host evidence" },
                output: "provider result",
                title: "",
                metadata: {},
                time: { start: now, end: now + 1 },
            },
        })
        return { oldUser, assistant }
    })
}

function icmConfig() {
    const config = deepCloneConfig(defaultConfig)
    config.compactionAuto = false
    config.tools.compress.permission = "allow"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    return config
}

function prepareReplayState(input: {
    sessionID: string
    oldUserID: string
    priorAssistantID: string
    currentUserID: string
    sentinel?: Error
}) {
    const state = createSessionState()
    state.sessionId = input.sessionID
    state.agentName = "build"
    state.modelId = "test-model"
    state.resolvedMode = "cyclic"
    state.modelContextLimit = 50_000
    state.modelInputLimit = 50_000
    state.contextAwareness.usableCapacity = 50_000
    state.contextAwareness.lastTokenCount = 48_000
    state.contextAwareness.lastUsagePct = 96
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseActiveLastStep = true
    state.managementEntryTokenCount = 48_000
    state.accumulationAnchor = 48_000
    state.phaseReason = "capacity-threshold"
    state.phaseHadManagementTool = true
    state.lastObservedTerminalAssistantId = input.priorAssistantID
    state.lastUserMessageId = input.currentUserID

    stageOperation(state, {
        tool: "prune",
        callIDs: ["call-prefix"],
        plannedDelta: 10_000,
        origins: new Map([
            ["call-prefix", { source: "prune", originMessageId: input.oldUserID }],
        ]),
    })
    stageOperation(state, {
        tool: "compress",
        anchorMessageId: "missing-compress-anchor",
        expandedSummary: "operation two summary",
        consumedBlockIds: [],
        manageableToolIds: ["call-current"],
        manageableMessageIds: ["missing-current-message"],
        preserveCallIds: [],
        newSummaryTokens: 10,
        liveRemoved: 510,
        plannedDelta: 500,
        origins: new Map(),
    })
    stageOperation(state, {
        tool: "extract-distill",
        callID: "call-suffix",
        replacementText: "[extract-distill output]\n\nretained suffix",
        originalTokens: 1_000,
        replacementTokens: 10,
        plannedDelta: 990,
        origins: new Map([
            [
                "call-suffix",
                { source: "extract-distill", originMessageId: input.currentUserID },
            ],
        ]),
    })

    const backing = [
        {
            blockId: 1,
            anchorMessageId: "old-block-anchor",
            summary: "[Compressed conversation block b1]\nold\n\n",
        },
    ]
    if (input.sentinel) {
        let armed = true
        state.compressSummaries = new Proxy(backing, {
            get(target, property, receiver) {
                if (property === Symbol.iterator && armed) {
                    armed = false
                    throw input.sentinel
                }
                return Reflect.get(target, property, receiver)
            },
        })
    } else {
        state.compressSummaries = backing
    }
    return state
}

function capturePhysicalWrite() {
    let writeCount = 0
    let resolve!: (content: string) => void
    const submitted = new Promise<string>((done) => {
        resolve = done
    })
    __setPhysicalWriteForTests(async (_tmpPath: string, _filePath: string, content: string) => {
        writeCount++
        resolve(content)
    })
    return {
        submitted,
        get writeCount() {
            return writeCount
        },
    }
}

async function within<T>(promise: Promise<T>, label: string, timeoutMs = 3_000): Promise<T> {
    return Promise.race([
        promise,
        Bun.sleep(timeoutMs).then(() => {
            throw new Error(`Timed out waiting for ${label}`)
        }),
    ])
}

function realCompactionFixture() {
    const sessionID = "ses_cp042_compaction"
    const user = (id: string, created: number, text: string, synthetic = false) => ({
        info: {
            id,
            role: "user",
            sessionID,
            agent: "build",
            model: MODEL_REF,
            time: { created },
        },
        parts: [
            {
                id: `${id}-part`,
                messageID: id,
                sessionID,
                type: "text",
                text,
                ...(synthetic ? { synthetic: true, metadata: { compaction_continue: true } } : {}),
            },
        ],
    })
    const assistant = (
        id: string,
        parentID: string,
        created: number,
        finish: string,
        input: number,
        summary = false,
    ) => ({
        info: {
            id,
            role: "assistant",
            parentID,
            sessionID,
            mode: "build",
            agent: "build",
            cost: 0,
            path: { cwd: ICM_ROOT, root: ICM_ROOT },
            tokens: {
                input,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            },
            modelID: MODEL_REF.modelID,
            providerID: MODEL_REF.providerID,
            finish,
            ...(summary ? { summary: true } : {}),
            time: { created, completed: created + 1 },
        },
        parts: [],
    })

    const tailUser = user("msg_001", 1_000, "original prompt")
    const overflowAssistant = assistant("msg_002", "msg_001", 2_000, "tool-calls", 925_000)
    const compactionUser = {
        info: {
            id: "msg_003",
            role: "user",
            sessionID,
            agent: "build",
            model: MODEL_REF,
            time: { created: 3_000 },
        },
        parts: [
            {
                id: "msg_003-part",
                messageID: "msg_003",
                sessionID,
                type: "compaction",
                auto: true,
                tail_start_id: "msg_001",
            },
        ],
    }
    const summaryAssistant = assistant("msg_004", "msg_003", 4_000, "stop", 150_000, true)
    const continueUser = user(
        "msg_005",
        5_000,
        "Continue if you have next steps...",
        true,
    )

    // MessageV2.stream is newest-first. filterCompacted performs the host's real
    // [compaction-user, summary, retained tail, synthetic continue] reorder.
    const filtered = MessageV2.filterCompacted([
        continueUser,
        summaryAssistant,
        compactionUser,
        overflowAssistant,
        tailUser,
    ])
    return { filtered, sessionID }
}

function compactionState(sessionID: string) {
    const state = createSessionState()
    state.sessionId = sessionID
    state.agentName = "build"
    state.modelId = "test-model"
    state.resolvedMode = "optimize"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 770_000
    state.contextAwareness.lastUsagePct = 77
    state.contextAwareness.activated = true
    state.lastCompaction = 4_000
    state.lastUserMessageId = "msg_001"
    return state
}

test("preserves ICM user-boundary consumers under real filterCompacted ordering", async () => {
    const config = icmConfig()
    config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 0 }
    config.contextAwareness.accumulationInterval = { cyclic: 0, optimize: 999_999 }
    config.contextAwareness.assessmentStepLimit = 20
    const logger = new Logger(false)
    const client = { session: { prompt: async () => {} }, tui: { showToast: async () => {} } }

    const assessmentFixture = realCompactionFixture()
    expect(assessmentFixture.filtered.map((message: any) => message.info.id)).toEqual([
        "msg_003",
        "msg_004",
        "msg_001",
        "msg_002",
        "msg_005",
    ])
    // CP-040: the host-authored synthetic continuation is visible and carries the prompt-driving
    // fields, so it is the current turn boundary rather than an ignored transport artifact.
    expect(getLastUserMessage(assessmentFixture.filtered)?.info.id).toBe("msg_005")

    const assessment = compactionState(assessmentFixture.sessionID)
    assessment.assessmentCheckpointActive = true
    assessment.assessmentStepCounter = 2
    assessment.contextAwareness.postManagementBaseline = {
        active: true,
        baselineCount: 770_000,
        baselineUsagePct: 77,
        anchorMessageId: "msg_002",
        anchorCreatedAt: 2_000,
        overflowReasoningCarry: 0,
    }
    const assessmentSessions = new Map([[assessmentFixture.sessionID, assessment]])
    await createChatMessageTransformHandler(client, assessmentSessions, logger, config)(
        {},
        { messages: assessmentFixture.filtered },
    )

    expect(assessment.lastObservedTerminalAssistantId).toBe("msg_002")
    expect(assessment.turnBoundaryExit).toBe(false)
    expect(assessment.lastUserMessageId).toBe("msg_005")
    expect(assessment.isNewTurnThisStep).toBe(true)
    expect(assessment.assessmentCheckpointActive).toBe(false)
    expect(assessment.assessmentStepCounter).toBe(3)
    expect(assessment.assessmentCompletePending).toBe(false)
    expect(assessment.contextAwareness.postManagementBaseline?.anchorCreatedAt).toBe(5_000)

    const managementFixture = realCompactionFixture()
    const management = compactionState(managementFixture.sessionID)
    management.contextAwareness.managementPhaseActive = true
    management.phaseReason = "optimization-checkpoint"
    management.stepsSinceManagement = 2
    const managementSessions = new Map([[managementFixture.sessionID, management]])
    await createChatMessageTransformHandler(client, managementSessions, logger, config)(
        {},
        { messages: managementFixture.filtered },
    )

    expect(management.lastUserMessageId).toBe("msg_005")
    expect(management.isNewTurnThisStep).toBe(true)
    expect(management.stepsSinceManagement).toBe(1)
    expect(management.cooldownPending).toBe(false)
})

it.instance(
    "routes parseable schema-invalid compress input through ICM validation and retry state",
    () =>
        Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const llm = yield* TestLLMServer
            const key = fixtureKey()
            const stateBySession = new Map<string, any>()
            const config = icmConfig()
            const counters = { pluginExecute: 0, toolExecuteBefore: 0 }
            const factory = (ctx: any) => {
                const real = createCompressTool({
                    client: ctx.client,
                    getState(sessionID: string) {
                        const state = stateBySession.get(sessionID)
                        if (!state) throw new Error(`missing test state for ${sessionID}`)
                        return state
                    },
                    logger: new Logger(false),
                    config,
                    workingDirectory: ctx.directory,
                })
                return {
                    tool: {
                        compress: {
                            ...real,
                            async execute(args: unknown, toolCtx: unknown) {
                                counters.pluginExecute++
                                return Reflect.apply(real.execute, real, [args, toolCtx])
                            },
                        },
                    },
                    "tool.execute.before": async (input: { tool: string }) => {
                        if (input.tool === "compress") counters.toolExecuteBefore++
                    },
                }
            }

            try {
                yield* installFixture(directory, llm.url, key, factory)
                const host = yield* boot()
                const user = yield* admitUser(
                    host.prompt,
                    host.chat.id,
                    "call compress with malformed nested content",
                )
                const state = createSessionState()
                state.sessionId = host.chat.id
                state.contextAwareness.managementPhaseActive = true
                state.lastManagementSucceeded = true
                state.managementActivityGeneration = 41
                state.turnHasUnresolvedManagementRetry = false
                state.phaseHadManagementTool = true
                state.lastUserMessageId = user.info.id
                state.manage.toolIds.add("preexisting-applied")
                stateBySession.set(host.chat.id, state)
                const malformed = { topic: "Malformed", content: { startId: "msg0000" } }

                yield* host.llm.tool("compress", malformed)
                yield* host.llm.text("finished after invalid tool input")
                yield* host.prompt.loop({ sessionID: host.chat.id })

                expect(counters.pluginExecute).toBe(1)
                expect(counters.toolExecuteBefore).toBe(1)
                expect(state.lastManagementSucceeded).toBe(false)
                expect(state.turnHasUnresolvedManagementRetry).toBe(true)
                expect(state.contextAwareness.managementPhaseActive).toBe(true)
                expect(state.phaseHadManagementTool).toBe(true)
                expect(state.stagedOps).toHaveLength(0)
                expect(state.stagedPrimaryTargets.size).toBe(0)
                expect(state.managementActivityGeneration).toBe(41)
                expect(state.turnBoundaryExit).toBe(false)
                expect(state.turnBoundaryGeneration).toBeNull()
                expect(state.turnBoundaryVoluntary).toBe(false)
                expect([...state.manage.toolIds]).toEqual(["preexisting-applied"])
                expect("messageIds" in state.manage).toBe(false)
                expect(state.legacyCompressedMessageIds).toEqual([])
                expect(state.compressJournal).toEqual([])
                expect(state.extractDistillReplacements.size).toBe(0)
                expect(state.compressSummaries).toHaveLength(0)
                const transcript = yield* host.sessions.messages({ sessionID: host.chat.id })
                const toolPart = transcript
                    .flatMap((message: any) => message.parts)
                    .find((part: any) => part.type === "tool" && part.tool === "compress")
                expect(toolPart).toBeDefined()
                expect(toolPart.state.status).toBe("error")
                expect(toolPart.state.input).toEqual(malformed)
                expect(toolPart.state.error).toEqual(expect.any(String))
                expect(toolPart.state.error).toMatch(
                    /invalid|validation|schema|content|endId|summary/i,
                )
                expect(yield* host.llm.calls).toBeGreaterThanOrEqual(1)
            } finally {
                deleteFixture(key)
            }
        }),
)

function openAiChunk(delta: Record<string, unknown>, finishReason?: string) {
    return {
        id: "chatcmpl-cp042-unparseable",
        object: "chat.completion.chunk",
        choices: [
            {
                delta,
                ...(finishReason ? { finish_reason: finishReason } : {}),
            },
        ],
    }
}

test("CP-ctx-055 §8.4 reports an absent runtime callID as undefined", () => {
    const contextWithoutCallID = {
        sessionID: "ses_cp055_missing_call_id",
        messageID: "msg_cp055_missing_call_id",
    }

    expect(invocationCallId(contextWithoutCallID)).toBeUndefined()
})

it.instance(
    "forwards the provider call identifier through the plugin bridge to the created part",
    () =>
        Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const llm = yield* TestLLMServer
            const key = fixtureKey()
            const providerCallID = "call_cp055_bridge"
            const observed: { contextCallID?: string; helperCallID?: string } = {}
            const factory = () => ({
                tool: {
                    cp055_boundary_probe: {
                        description: "Observe the CP-ctx-055 plugin tool-context bridge.",
                        args: {},
                        async execute(_args: unknown, toolCtx: any) {
                            observed.contextCallID = toolCtx.callID
                            observed.helperCallID = invocationCallId(toolCtx)
                            return "bridge observed"
                        },
                    },
                },
            })

            try {
                yield* installFixture(directory, llm.url, key, factory)
                const host = yield* boot()
                yield* admitUser(host.prompt, host.chat.id, "run the call identity bridge probe")
                yield* host.llm.push(
                    raw({
                        chunks: [
                            openAiChunk({ role: "assistant" }),
                            openAiChunk({
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: providerCallID,
                                        type: "function",
                                        function: {
                                            name: "cp055_boundary_probe",
                                            arguments: "",
                                        },
                                    },
                                ],
                            }),
                            openAiChunk({
                                tool_calls: [
                                    {
                                        index: 0,
                                        function: { arguments: "{}" },
                                    },
                                ],
                            }),
                            openAiChunk({}, "tool_calls"),
                        ],
                    }),
                )
                yield* host.llm.text("finished after the call identity bridge probe")

                const exit = yield* host.prompt.loop({ sessionID: host.chat.id }).pipe(Effect.exit)
                expect(Exit.isSuccess(exit)).toBe(true)
                expect(observed.contextCallID).toBe(providerCallID)
                expect(observed.helperCallID).toBe(providerCallID)

                const transcript = yield* host.sessions.messages({ sessionID: host.chat.id })
                const createdPart = transcript
                    .flatMap((message: any) => message.parts)
                    .find(
                        (part: any) =>
                            part.type === "tool" &&
                            part.tool === "cp055_boundary_probe" &&
                            part.callID === providerCallID,
                    )
                expect(createdPart).toBeDefined()
                expect(observed.helperCallID).toBe(createdPart.callID)
            } finally {
                deleteFixture(key)
            }
        }),
)

it.instance(
    "keeps unparseable tool arguments outside the named ICM execute callback",
    () =>
        Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const llm = yield* TestLLMServer
            const key = fixtureKey()
            const stateBySession = new Map<string, any>()
            const config = icmConfig()
            const counters = { pluginExecute: 0, toolExecuteBefore: 0 }
            const factory = (ctx: any) => {
                const real = createCompressTool({
                    client: ctx.client,
                    getState(sessionID: string) {
                        const state = stateBySession.get(sessionID)
                        if (!state) throw new Error(`missing test state for ${sessionID}`)
                        return state
                    },
                    logger: new Logger(false),
                    config,
                    workingDirectory: ctx.directory,
                })
                return {
                    tool: {
                        compress: {
                            ...real,
                            async execute(args: unknown, toolCtx: unknown) {
                                counters.pluginExecute++
                                return Reflect.apply(real.execute, real, [args, toolCtx])
                            },
                        },
                    },
                    "tool.execute.before": async (input: { tool: string }) => {
                        if (input.tool === "compress") counters.toolExecuteBefore++
                    },
                }
            }

            try {
                yield* installFixture(directory, llm.url, key, factory)
                const host = yield* boot()
                const user = yield* admitUser(
                    host.prompt,
                    host.chat.id,
                    "emit syntactically invalid compress arguments",
                )
                const state = createSessionState()
                state.sessionId = host.chat.id
                state.contextAwareness.managementPhaseActive = true
                state.lastManagementSucceeded = true
                state.managementActivityGeneration = 73
                state.turnHasUnresolvedManagementRetry = false
                state.phaseHadManagementTool = true
                state.lastUserMessageId = user.info.id
                state.manage.toolIds.add("preexisting-applied")
                stateBySession.set(host.chat.id, state)
                const before = structuredClone(state)

                yield* host.llm.push(
                    raw({
                        chunks: [
                            openAiChunk({ role: "assistant" }),
                            openAiChunk({
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: "call_unparseable",
                                        type: "function",
                                        function: { name: "compress", arguments: "" },
                                    },
                                ],
                            }),
                            openAiChunk({
                                tool_calls: [
                                    {
                                        index: 0,
                                        function: {
                                            arguments: '{"topic":"Malformed","content":',
                                        },
                                    },
                                ],
                            }),
                            openAiChunk({}, "tool_calls"),
                        ],
                    }),
                )

                const exit = yield* host.prompt.loop({ sessionID: host.chat.id }).pipe(Effect.exit)
                expect(Exit.isSuccess(exit)).toBe(true)
                expect(counters.pluginExecute).toBe(0)
                expect(counters.toolExecuteBefore).toBe(0)
                expect(state).toEqual(before)
                // The host may make a corrective follow-up request after recording the parse
                // failure; the load-bearing boundary is zero ICM callback entries.
                expect(yield* host.llm.calls).toBeGreaterThanOrEqual(1)

                const transcript = yield* host.sessions.messages({ sessionID: host.chat.id })
                const assistant = transcript.find(
                    (message: any) =>
                        message.info.role === "assistant" &&
                        (message.info.error !== undefined ||
                            message.parts.some(
                                (part: any) =>
                                    part.type === "tool" &&
                                    part.callID === "call_unparseable",
                            )),
                )
                expect(assistant).toBeDefined()
                const toolPart = assistant.parts.find(
                    (part: any) =>
                        part.type === "tool" && part.callID === "call_unparseable",
                )
                expect(toolPart).toBeDefined()
                expect(toolPart.tool).toBe("invalid")
                expect(toolPart.state.status).toBe("completed")
                expect(toolPart.state.input.tool).toBe("compress")
                expect(toolPart.state.input.error).toMatch(/JSON parsing failed/i)
                expect(toolPart.state.output).toMatch(/arguments provided.*invalid/i)
            } finally {
                deleteFixture(key)
            }
        }),
)

it.instance(
    "retains a failed overflow queue replay and falls back to withholding",
    () =>
        Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const llm = yield* TestLLMServer
            const key = fixtureKey()
            const stateBySession = new Map<string, any>()
            const config = icmConfig()
            const factory = (ctx: any) => ({
                "experimental.chat.messages.transform": createChatMessageTransformHandler(
                    ctx.client,
                    stateBySession,
                    new Logger(false),
                    config,
                ),
            })
            let serializerSpy: any
            let writeCapture: ReturnType<typeof capturePhysicalWrite> | undefined

            try {
                yield* installFixture(directory, llm.url, key, factory, 50_000)
                const host = yield* boot()
                const seeded = yield* seedTokenizedAssistant(
                    host.prompt,
                    host.sessions,
                    host.chat.id,
                    directory,
                )
                const currentUser = yield* admitUser(
                    host.prompt,
                    host.chat.id,
                    "trigger overflow queue preflight",
                )
                const sentinel = new Error("CP-042 operation-two sentinel")
                const state = prepareReplayState({
                    sessionID: host.chat.id,
                    oldUserID: seeded.oldUser.info.id,
                    priorAssistantID: seeded.assistant.id,
                    currentUserID: currentUser.info.id,
                    sentinel,
                })
                state.contextAwareness.managementCycleCount = 2
                state.capacityManagementOccurred = false
                state.executeCompletedPendingExit = false
                stateBySession.set(host.chat.id, state)
                writeCapture = capturePhysicalWrite()
                serializerSpy = spyOn(MessageV2, "toModelMessagesEffect")
                serializerSpy.mockClear()
                expect(yield* host.llm.calls).toBe(0)

                const exit = yield* host.prompt.loop({ sessionID: host.chat.id }).pipe(Effect.exit)
                expect(Exit.isSuccess(exit)).toBe(true)
                expect(serializerSpy.mock.calls.length).toBeGreaterThan(0)
                expect(yield* host.llm.calls).toBeGreaterThan(0)

                expect(state.manage.toolIds.has("call-prefix")).toBe(false)
                expect(state.stagedOps.map((op: any) => op.seq)).toEqual([1, 2, 3])
                expect(state.stagedOps.map((op: any) => op.tool)).toEqual([
                    "prune",
                    "compress",
                    "extract-distill",
                ])
                expect([...state.stagedPrimaryTargets]).toEqual(["call-prefix", "call-suffix"])
                expect(state.manage.toolIds.has("call-current")).toBe(false)
                expect("messageIds" in state.manage).toBe(false)
                expect(state.legacyCompressedMessageIds).toEqual([])
                expect(state.extractDistillReplacements.has("call-suffix")).toBe(false)
                expect(state.compressSummaries).toHaveLength(1)
                expect(state.compressSummaries[0].blockId).toBe(1)
                expect(state.compressSummaries[0].anchorMessageId).toBe("old-block-anchor")
                expect(state.lastManagementSucceeded).toBe(false)
                expect(state.turnHasUnresolvedManagementRetry).toBe(true)
                expect(state.phaseHadManagementTool).toBe(true)
                expect(state.contextAwareness.managementCycleCount).toBe(2)
                expect(state.capacityManagementOccurred).toBe(false)
                expect(state.executeCompletedPendingExit).toBe(false)
                expect(state.contextAwareness.managementPhaseActive).toBe(true)
                expect(state.cooldownPending).toBe(false)
                expect(state.turnBoundaryExit).toBe(false)
                expect(state.turnBoundaryGeneration).toBeNull()
                expect(state.managementActivityGeneration).toBe(4)

                const persistedText = yield* Effect.promise(() =>
                    within(writeCapture!.submitted, "partial-replay persistence snapshot"),
                )
                expect(writeCapture.writeCount).toBe(1)
                const persisted = JSON.parse(persistedText)
                expect(persisted.manage.toolIds).not.toContain("call-prefix")
                expect(persisted.manage.toolIds).not.toContain("call-current")
                expect(persisted.compressSummaries).toHaveLength(1)
                expect("stagedOps" in persisted).toBe(false)
            } finally {
                serializerSpy?.mockRestore()
                __setPhysicalWriteForTests(null)
                deleteFixture(key)
            }
        }),
)

it.instance(
    "successful overflow queue replay reaches serialization and provider dispatch",
    () =>
        Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const llm = yield* TestLLMServer
            const key = fixtureKey()
            const stateBySession = new Map<string, any>()
            const config = icmConfig()
            const factory = (ctx: any) => ({
                "experimental.chat.messages.transform": createChatMessageTransformHandler(
                    ctx.client,
                    stateBySession,
                    new Logger(false),
                    config,
                ),
            })
            let serializerSpy: any
            let writeCapture: ReturnType<typeof capturePhysicalWrite> | undefined

            try {
                yield* installFixture(directory, llm.url, key, factory, 50_000)
                const host = yield* boot()
                const seeded = yield* seedTokenizedAssistant(
                    host.prompt,
                    host.sessions,
                    host.chat.id,
                    directory,
                )
                const currentUser = yield* admitUser(
                    host.prompt,
                    host.chat.id,
                    "run successful overflow queue preflight",
                )
                const state = prepareReplayState({
                    sessionID: host.chat.id,
                    oldUserID: seeded.oldUser.info.id,
                    priorAssistantID: seeded.assistant.id,
                    currentUserID: currentUser.info.id,
                })
                stateBySession.set(host.chat.id, state)
                writeCapture = capturePhysicalWrite()
                serializerSpy = spyOn(MessageV2, "toModelMessagesEffect")
                serializerSpy.mockClear()
                yield* host.llm.text("provider reached after transform")

                const exit = yield* host.prompt.loop({ sessionID: host.chat.id }).pipe(Effect.exit)
                expect(Exit.isSuccess(exit)).toBe(true)
                expect(serializerSpy.mock.calls.length).toBeGreaterThan(0)
                expect(yield* host.llm.calls).toBeGreaterThan(0)
                expect(state.stagedOps).toHaveLength(0)
                expect(state.stagedPrimaryTargets.size).toBe(0)
                expect(state.manage.toolIds.has("call-prefix")).toBe(true)
                expect(state.manage.toolIds.has("call-current")).toBe(true)
                expect(state.extractDistillReplacements.get("call-suffix")).toContain(
                    "retained suffix",
                )
                expect(state.phaseHadManagementTool).toBe(true)
                expect(state.lastManagementSucceeded).toBe(false)
                expect(state.turnHasUnresolvedManagementRetry).toBe(false)
                yield* Effect.promise(() =>
                    within(writeCapture!.submitted, "successful queue persistence flush"),
                )
            } finally {
                serializerSpy?.mockRestore()
                __setPhysicalWriteForTests(null)
                deleteFixture(key)
            }
        }),
)

it.instance(
    "provider-executed stop drives real Tier 2 Grade-I queue preservation",
    () =>
        Effect.gen(function* () {
            const { directory } = yield* TestInstance
            const llm = yield* TestLLMServer
            const key = fixtureKey()
            const stateBySession = new Map<string, any>()
            const observedAssistantIds: string[][] = []
            const config = icmConfig()
            config.contextAwareness.hardFloor.enabled = false
            const factory = (ctx: any) => {
                const transform = createChatMessageTransformHandler(
                    ctx.client,
                    stateBySession,
                    new Logger(false),
                    config,
                )
                return {
                    "experimental.chat.messages.transform": async (input: any, output: any) => {
                        observedAssistantIds.push(
                            output.messages
                                .filter((message: any) => message.info.role === "assistant")
                                .map((message: any) => message.info.id),
                        )
                        return transform(input, output)
                    },
                }
            }

            try {
                yield* installFixture(directory, llm.url, key, factory)
                const host = yield* boot()
                const seeded = yield* seedProviderExecutedAssistant(
                    host.prompt,
                    host.sessions,
                    host.chat.id,
                    directory,
                )
                const currentUser = yield* admitUser(
                    host.prompt,
                    host.chat.id,
                    "continue after the provider-side tool",
                )
                const state = createSessionState()
                state.sessionId = host.chat.id
                state.agentName = "build"
                state.modelId = "test-model"
                state.resolvedMode = "cyclic"
                state.modelContextLimit = 1_000_000
                state.modelInputLimit = 1_000_000
                state.contextAwareness.usableCapacity = 1_000_000
                state.contextAwareness.lastTokenCount = 700_000
                state.contextAwareness.lastUsagePct = 70
                state.contextAwareness.activated = true
                state.contextAwareness.managementPhaseActive = true
                state.managementPhaseActiveLastStep = true
                state.managementEntryTokenCount = 800_000
                state.phaseReason = "optimization-checkpoint"
                state.lastUserMessageId = currentUser.info.id
                stageOperation(state, {
                    tool: "prune",
                    callIDs: ["call-unapplied-tail"],
                    plannedDelta: 100,
                    origins: new Map(),
                })
                stateBySession.set(host.chat.id, state)
                yield* host.llm.text("provider reached after Grade-I HOLD")

                const exit = yield* host.prompt.loop({ sessionID: host.chat.id }).pipe(Effect.exit)
                expect(Exit.isSuccess(exit)).toBe(true)
                if (Exit.isFailure(exit)) throw new Error("Expected provider-executed host loop to succeed")
                expect(yield* host.llm.calls).toBeGreaterThan(0)
                expect(state.lastObservedTerminalAssistantId).toBe(seeded.assistant.id)
                const generatedAssistantId = exit.value.info.id
                expect(observedAssistantIds).toHaveLength(1)
                expect(observedAssistantIds[0]).toContain(seeded.assistant.id)
                expect(observedAssistantIds[0]).not.toContain(generatedAssistantId)
                const transcript = yield* host.sessions.messages({ sessionID: host.chat.id })
                expect(
                    transcript.some(
                        (message: any) =>
                            message.info.role === "assistant" &&
                            message.info.id === generatedAssistantId,
                    ),
                ).toBe(true)
                expect(state.contextAwareness.managementPhaseActive).toBe(true)
                expect(state.stagedOps).toHaveLength(1)
                expect(state.stagedOps[0].seq).toBe(1)
                expect(state.manage.toolIds.has("call-unapplied-tail")).toBe(false)
                expect(state.cooldownPending).toBe(false)
                expect(state.lastExitTier).toBeNull()
                expect(state.turnBoundaryExit).toBe(false)
                expect(state.turnBoundaryGeneration).toBeNull()
                expect(state.turnBoundaryVoluntary).toBe(false)
            } finally {
                deleteFixture(key)
            }
        }),
)
