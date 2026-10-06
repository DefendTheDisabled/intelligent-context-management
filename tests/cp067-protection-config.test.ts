/**
 * CP-ctx-067 Part A — protection by configuration (§A7 T1-T5, T7, T8; T6's column cases live in
 * `cp047-topology-adapter.test.ts` and the region halves of T4/T5 in
 * `async-region-body-tools.test.ts`, beside the fixtures they need).
 *
 * RED-FIRST BY CONSTRUCTION. This file imports only APIs that already existed at `149f6fa`, so its
 * default-configuration cases run unchanged against that source and fail there for the reason the
 * CP names (the relation was hard-wired), not for a missing export. Each default case therefore
 * reads the default from `defaultConfig` rather than writing `false`: at `149f6fa` that value is
 * `undefined` and the relation is protected regardless.
 *
 * Every "off" case has an "on" twin through the shared legacy fixture, so an assertion that could
 * pass by the relation never firing is paired with one that requires it to fire.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
    defaultConfig,
    deepCloneConfig,
    getInvalidConfigKeys,
    validateConfigTypes,
} from "../lib/config.js"
import { handlePromote } from "../lib/commands/promote.js"
import { renderOccurrenceRow } from "../lib/commands/enumerate.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import { bodyProtectedUnits } from "../lib/messages/body-protected.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { blockGrantKey, messageGrantKey } from "../lib/messages/utils.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import { renderSystemPrompt, type ToolFlags } from "../lib/prompts/index.js"
import { createSystemPromptHandler } from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { productionFixture, message, toolPart } from "./cp054-production-fixture.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { hostSessionClient } from "./host-session-fixture.js"
import { withLegacyProtection, LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { cp067Fence } from "./cp067-prompt-fences.js"
import { beforeCp065 } from "./cp065-prompt-fences.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

/** The shipped defaults, read from `defaultConfig` (see the header on why not literals). */
function defaultsConfig(): any {
    return deepCloneConfig(defaultConfig)
}

/** Every protection on, exactly as at `149f6fa`. */
function legacyConfig(): any {
    return withLegacyProtection(deepCloneConfig(defaultConfig))
}

const ALL_ON = { distill: true, prune: true, compress: true }

// ============================================================================
// T1 — configuration
// ============================================================================

describe("CP-ctx-067 T1 — the two keys, their validation and the empty defaults", () => {
    it("the defaults are empty lists, both keys false and protectedUserMessages true", () => {
        const c: any = defaultConfig
        assert.deepEqual(c.tools.settings.protectedTools, [])
        assert.deepEqual(c.tools.compress.protectedTools, [])
        assert.deepEqual(c.commands.protectedTools, [])
        assert.equal(c.protectedCompressedBlocks, false)
        assert.equal(c.protectedDistilledOutputs, false)
        assert.equal(c.protectedUserMessages, true)
        // The two unchanged holds.
        assert.equal(c.contextAwareness.stepProtection, 4)
        assert.deepEqual(c.protectedFilePatterns, [])
    })

    it("both keys are known and validate as booleans; a wrong type warns", () => {
        assert.deepEqual(
            getInvalidConfigKeys({
                protectedCompressedBlocks: true,
                protectedDistilledOutputs: false,
            }),
            [],
        )
        assert.deepEqual(
            validateConfigTypes({
                protectedCompressedBlocks: true,
                protectedDistilledOutputs: false,
            }),
            [],
        )
        const errors = validateConfigTypes({
            protectedCompressedBlocks: "false",
            protectedDistilledOutputs: 1,
        })
        assert.deepEqual(
            errors.map((e: any) => [e.key, e.expected, e.actual]),
            [
                ["protectedCompressedBlocks", "boolean", "string"],
                ["protectedDistilledOutputs", "boolean", "number"],
            ],
        )
    })

    it("the deep clone carries both keys", () => {
        const clone: any = deepCloneConfig({
            ...deepCloneConfig(defaultConfig),
            protectedCompressedBlocks: true,
            protectedDistilledOutputs: true,
        } as any)
        assert.equal(clone.protectedCompressedBlocks, true)
        assert.equal(clone.protectedDistilledOutputs, true)
    })
})

// ============================================================================
// T2 / T3 — compressed blocks
// ============================================================================

/** A real compressed block b1 made by the public compress + execute tools. */
async function blockFixture(protectedBlocks: "default" | "on") {
    const f = productionFixture()
    await f.compress()
    await f.execute()
    assert.equal(
        deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.has(1),
        true,
        "FIXTURE GUARD: b1 is active",
    )
    f.raw.push(
        message("block-author", 20, [
            toolPart("block-prune", "prune", ""),
            toolPart("block-compress", "compress", ""),
        ]),
        message("block-executor", 21, [toolPart("block-execute", "execute-management", "")]),
    )
    f.state.contextAwareness.managementPhaseActive = true
    const cfg: any = f.config
    if (protectedBlocks === "default") {
        cfg.protectedCompressedBlocks = (defaultConfig as any).protectedCompressedBlocks
        cfg.protectedDistilledOutputs = (defaultConfig as any).protectedDistilledOutputs
    } else {
        Object.assign(cfg, LEGACY_MANAGED_PROTECTION)
    }
    return f
}
type BlockFixture = Awaited<ReturnType<typeof blockFixture>>

const pruneBlock = (f: BlockFixture) =>
    createPruneTool(f.context).execute(
        { ids: ["b1"] },
        f.callContext("block-author", "block-prune"),
    )
const replaceBlock = (f: BlockFixture) =>
    createCompressTool(f.context).execute(
        {
            topic: "Rewrite b1",
            content: { startId: "b1", endId: "b1", summary: "superseding text for b1" },
            replace: ["b1"],
        } as any,
        f.callContext("block-author", "block-compress"),
    )
const rewrapBlock = (f: BlockFixture) =>
    createCompressTool(f.context).execute(
        { topic: "Re-wrap b1", content: { startId: "b1", endId: "b1", summary: "(b1)" } } as any,
        f.callContext("block-author", "block-compress"),
    )
const promoteRefs = (f: BlockFixture, refs: string[]) =>
    handlePromote({
        client: f.context.client,
        state: f.state,
        config: f.config,
        logger: f.logger,
        sessionId: f.state.sessionId!,
        messages: f.raw,
        args: refs,
    })

function blockRow(state: any, config: any): string {
    const occ: any = {
        kind: "block",
        messageId: "m_anchor",
        blockId: 1,
        channels: { "block-carrier": 120 },
        total: 120,
        managed: 0,
    }
    return renderOccurrenceRow(occ, undefined, state, config, ALL_ON)
}

function blockCensus(config: any): { units: number; unknown: number } {
    const carrier: any = {
        owner: { messageId: "m_anchor", blockId: 1 },
        channel: "block-carrier",
        text: "b".repeat(700),
        managed: false,
    }
    const membership = bodyProtectedUnits([carrier], {
        enabled: { prune: true, distill: true },
        active: new Map(),
        protectedTools: config.tools.settings.protectedTools,
        protectedDistilledOutputs: config.protectedDistilledOutputs,
        protectedCompressedBlocks: config.protectedCompressedBlocks,
        allPromoted: false,
        grants: new Set<string>(),
        toolNameFor: () => undefined,
    } as any)
    return { units: membership.units.size, unknown: membership.unknown.size }
}

describe("CP-ctx-067 T2 — blocks under the defaults: nothing to promote", () => {
    it("prune bN stages without a promote", async () => {
        const f = await blockFixture("default")
        await pruneBlock(f)
        assert.equal(f.state.stagedOps.length, 1)
        assert.ok("blocks" in (f.state.stagedOps[0] as any), "a block prune was staged")
        assert.equal(f.state.promotedCallIds.size, 0, "no grant was needed or minted")
    })

    it('compress with replace: ["b1"] stages without a promote', async () => {
        const f = await blockFixture("default")
        await replaceBlock(f)
        assert.equal(f.state.stagedOps.length, 1)
        assert.deepEqual((f.state.stagedOps[0] as any).consumedBlockIds, [1])
        assert.equal(f.state.promotedCallIds.size, 0)
    })

    it("naming the block in replace is still required to rewrite it (EP-4)", async () => {
        const f = await blockFixture("default")
        await assert.rejects(
            () =>
                createCompressTool(f.context).execute(
                    {
                        topic: "Unnamed rewrite",
                        content: { startId: "b1", endId: "b1", summary: "superseding text for b1" },
                    } as any,
                    f.callContext("block-author", "block-compress"),
                ),
            /b1/,
        )
        assert.equal(f.state.stagedOps.length, 0)
    })

    it("the block's enumerate row carries no protected: field", () => {
        const state: any = createSessionState()
        assert.doesNotMatch(blockRow(state, defaultsConfig()), /protected:/)
    })

    it("the census does not count the block", () => {
        assert.deepEqual(blockCensus(defaultsConfig()), { units: 0, unknown: 0 })
    })

    it("promote bN answers `bN: already eligible` and mints no grant", async () => {
        const f = await blockFixture("default")
        const result = await promoteRefs(f, ["b1"])
        assert.equal(result.success, false)
        assert.equal(result.message, "Not promoted:\nb1: already eligible")
        assert.equal(f.state.promotedCallIds.has(blockGrantKey(1)), false)
        assert.equal(f.state.promotedCallIds.size, 0)
    })

    it("promote of a block that is not active still says so (resolution runs first)", async () => {
        const f = await blockFixture("default")
        const result = await promoteRefs(f, ["b9"])
        assert.match(result.message, /b9: no active compressed block/)
    })

    it("the re-wrap refusal renders the short form", async () => {
        const f = await blockFixture("default")
        await assert.rejects(
            () => rewrapBlock(f),
            (err: Error) => {
                assert.match(err.message, /would only re-wrap b1/)
                assert.match(err.message, /or name b1 in replace to supersede its text\./)
                assert.doesNotMatch(err.message, /make b1 eligible/)
                return true
            },
        )
    })
})

describe("CP-ctx-067 T3 — blocks with protectedCompressedBlocks on behave as at 149f6fa", () => {
    it("prune bN is refused until promoted", async () => {
        const f = await blockFixture("on")
        await assert.rejects(() => pruneBlock(f), /not eligible for management/)
        assert.equal(f.state.stagedOps.length, 0)
    })

    it("compress replace is refused until promoted", async () => {
        const f = await blockFixture("on")
        await assert.rejects(() => replaceBlock(f), /b1 is not eligible for management/)
        assert.equal(f.state.stagedOps.length, 0)
    })

    it("promote grants, and then both stage", async () => {
        const f = await blockFixture("on")
        const result = await promoteRefs(f, ["b1"])
        assert.equal(result.success, true)
        assert.deepEqual([...f.state.promotedCallIds], [blockGrantKey(1)])
        await pruneBlock(f)
        assert.equal(f.state.stagedOps.length, 1)
    })

    it("the row reads protected: prune and the census counts the block", () => {
        const state: any = createSessionState()
        assert.match(blockRow(state, legacyConfig()), /protected: prune/)
        assert.deepEqual(blockCensus(legacyConfig()), { units: 1, unknown: 0 })
        state.promotedCallIds.add(blockGrantKey(1))
        assert.doesNotMatch(blockRow(state, legacyConfig()), /protected:/, "a grant lifts it")
    })

    it("the re-wrap refusal renders the long form", async () => {
        const f = await blockFixture("on")
        await assert.rejects(
            () => rewrapBlock(f),
            /or make b1 eligible and name it in replace to supersede its text\./,
        )
    })
})

// ============================================================================
// T4 / T5 — extract-distilled synchronous outputs (regions: async-region-body-tools.test.ts)
// ============================================================================

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}
const DISTILLED_CALL = "toolu_distilled01"
const RAW_ID = "raw_a1"
const DISTILLED_REF = "msg0001-" + mintCallIdFragment(DISTILLED_CALL, [DISTILLED_CALL])

function distilledConversation(): any[] {
    return [
        {
            info: {
                id: "raw_u",
                sessionID: "ses_cp067",
                role: "user",
                time: { created: 1 },
                ...PROMPT_FIELDS,
            },
            parts: [
                {
                    type: "text",
                    text: "user turn",
                    id: "raw_u_p",
                    messageID: "raw_u",
                    sessionID: "ses_cp067",
                },
            ],
        },
        {
            info: { id: RAW_ID, sessionID: "ses_cp067", role: "assistant", time: { created: 2 } },
            parts: [
                {
                    type: "tool",
                    id: "p-distilled",
                    callID: DISTILLED_CALL,
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "/x" },
                        output: "RAW FILE BODY ".repeat(40),
                    },
                },
            ],
        },
    ]
}

/** A management-phase state whose one output's active form is an extract-distill replacement. */
function distilledState(mapBuilt: boolean): { state: any; messages: any[] } {
    const state: any = createTestSessionState()
    state.sessionId = "ses_cp067"
    // Enrollment needs an agent identity; without it the injector unwinds before building the map.
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "optimization-checkpoint"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 500_000
    state.contextAwareness.lastUsagePct = 50
    state.managementEntryTokenCount = 500_000
    state.toolParameters.set(DISTILLED_CALL, {
        tool: "read",
        parameters: { filePath: "/x" },
        step: 0,
        tokenCount: 100,
    })
    state.toolIdList = [DISTILLED_CALL]
    state.messageRefs.byRawId.set(RAW_ID, "msg0001")
    state.messageRefs.byRef.set("msg0001", RAW_ID)
    state.messageRefs.byRawId.set("raw_u", "msg0000")
    state.messageRefs.byRef.set("msg0000", "raw_u")
    seedCurrentOutputRepresentation(state, {
        callId: DISTILLED_CALL,
        replacement: "[extract-distill output]\n\nDistilled:\nthe earlier distillation",
    })
    // `mapBuilt: true` models a phase whose entry map was already frozen without this output.
    state.manageableIdMapFrozen = mapBuilt
    return { state, messages: distilledConversation() }
}

const promoteOn = (state: any, config: any, messages: any[], args: string[]) =>
    handlePromote({
        client: {},
        state,
        config,
        logger: noopLogger,
        sessionId: "ses_cp067",
        messages,
        args,
    })

async function pruneRef(state: any, messages: any[], config: any, ref: string): Promise<string> {
    const client: any = {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
    const ctx: any = {
        client,
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }
    try {
        return (await executePruneOperation(
            ctx,
            { sessionID: state.sessionId, messageID: "" } as any,
            [ref],
            "noise",
            "Prune",
        )) as string
    } catch (e) {
        return (e as Error).message
    }
}

/** The spine's frozen answer, the enumerate row and the census, for one journal-body output. */
function distilledSurfaces(config: any): { row: string; census: number } {
    const state: any = createSessionState()
    state.sessionId = "ses_cp067_rows"
    state.transformGeneration++
    state.currentStep = 999
    const presented = distilledConversation()
    state.outputAuthority.outputs.revisions[DISTILLED_CALL] = {
        renderFrom: 0,
        revisions: [
            {
                representation: { kind: "extract-distill", text: "REFINED" },
                commit: { kind: "legacy-unanchored" },
                source: "extract-distill",
            },
        ],
    }
    state.toolParameters.set(DISTILLED_CALL, {
        tool: "read",
        parameters: { filePath: "/x" },
        step: 0,
        tokenCount: 10,
    })
    const activeTable: any = buildManagementActiveView(state, presented as any, [DISTILLED_CALL])
    assert.equal(
        activeTable.get(DISTILLED_CALL)?.kind,
        "journal-body",
        "FIXTURE GUARD: a journal body",
    )
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        protection: {
            protectedDistilledOutputs: config.protectedDistilledOutputs,
            protectedCompressedBlocks: config.protectedCompressedBlocks,
        },
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
        decision: decideObservationCounter(state),
    } as any)
    const occ = spine.occurrences.find((o: any) => o.kind === "tool")
    assert.ok(occ, "FIXTURE GUARD: the walk minted a tool occurrence")
    const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
    const row = renderOccurrenceRow(occ, msg, state, config, ALL_ON)
    const membership = bodyProtectedUnits(census.units, {
        enabled: { prune: true, distill: true },
        active: activeTable,
        protectedTools: config.tools.settings.protectedTools,
        protectedDistilledOutputs: config.protectedDistilledOutputs,
        protectedCompressedBlocks: config.protectedCompressedBlocks,
        allPromoted: false,
        grants: new Set<string>(),
        toolNameFor: (id: string) => state.toolParameters.get(id)?.tool,
    } as any)
    return { row, census: membership.units.size + membership.unknown.size }
}

describe("CP-ctx-067 T4 — extract-distilled outputs under the defaults", () => {
    it("the entry map admits a journal-body output without a promote", () => {
        const { state, messages } = distilledState(false)
        insertManagementContext(state, defaultsConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.get(DISTILLED_REF), DISTILLED_CALL)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("prune reaches it through that admitted ref and stages", async () => {
        const { state, messages } = distilledState(false)
        const config = defaultsConfig()
        insertManagementContext(state, config, noopLogger, messages)
        const result = await pruneRef(state, messages, config, DISTILLED_REF)
        assert.equal(state.stagedOps.length, 1, result)
    })

    it("promote declines with `already eligible`, mints no grant, and admits the ref", async () => {
        const { state, messages } = distilledState(true)
        assert.equal(state.manageableIdMap.size, 0, "FIXTURE GUARD: the frozen map lacks it")
        const result = await promoteOn(state, defaultsConfig(), messages, [DISTILLED_REF])
        assert.equal(result.success, false)
        assert.equal(result.message, `Not promoted:\n${DISTILLED_REF}: already eligible`)
        assert.equal(state.promotedCallIds.size, 0, "no grant")
        assert.equal(
            state.manageableIdMap.get(DISTILLED_REF),
            DISTILLED_CALL,
            "admitted to the map",
        )
    })

    it("a message-ref promote skips the distilled part", async () => {
        const { state, messages } = distilledState(true)
        const result = await promoteOn(state, defaultsConfig(), messages, ["msg0001"])
        assert.equal(result.success, false)
        assert.match(result.message, /msg0001: no promotable tool parts in this message\./)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("the enumerate row and the census agree: not protected", () => {
        const { row, census } = distilledSurfaces(defaultsConfig())
        assert.doesNotMatch(row, /protected:/, row)
        assert.equal(census, 0)
    })
})

describe("CP-ctx-067 T5 — extract-distilled outputs with protectedDistilledOutputs on", () => {
    it("the entry map leaves it out until promoted", () => {
        const { state, messages } = distilledState(false)
        insertManagementContext(state, legacyConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(DISTILLED_REF), false)
    })

    it("prune is refused without the admitted ref", async () => {
        const { state, messages } = distilledState(false)
        const config = legacyConfig()
        insertManagementContext(state, config, noopLogger, messages)
        await pruneRef(state, messages, config, DISTILLED_REF)
        assert.equal(state.stagedOps.length, 0)
    })

    it("promote grants and admits", async () => {
        const { state, messages } = distilledState(true)
        const result = await promoteOn(state, legacyConfig(), messages, [DISTILLED_REF])
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(DISTILLED_CALL), true)
        assert.equal(state.manageableIdMap.get(DISTILLED_REF), DISTILLED_CALL)
    })

    it("a message-ref promote includes the distilled part", async () => {
        const { state, messages } = distilledState(true)
        const result = await promoteOn(state, legacyConfig(), messages, ["msg0001"])
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(DISTILLED_CALL), true)
    })

    it("the enumerate row and the census agree: protected", () => {
        const { row, census } = distilledSurfaces(legacyConfig())
        assert.match(row, /protected: /, row)
        assert.equal(census, 1)
    })

    it("the re-refinement relation holds even with an empty body list", () => {
        // The key alone protects: S = [] must not unprotect a journal body.
        const config = legacyConfig()
        config.tools.settings.protectedTools = []
        const { row, census } = distilledSurfaces(config)
        assert.match(row, /protected: /, row)
        assert.equal(census, 1)
    })
})

// ============================================================================
// T7 (and T6's legend) — the prompt
// ============================================================================

async function renderThroughHook(config: any): Promise<string> {
    const state: any = createSessionState()
    state.agentName = "test-agent"
    state.modelId = "test-model"
    const output = { system: ["ordinary base system"] }
    await createSystemPromptHandler(
        new Map([["ses_cp067_prompt", state]]),
        noopLogger,
        config,
        hostSessionClient([]),
    )(
        {
            sessionID: "ses_cp067_prompt",
            model: {
                id: "test-model",
                providerID: "test-provider",
                limit: { context: 200_000, output: 16_000 },
            },
        } as any,
        output,
    )
    return output.system.join("\n")
}

/** The §A3.5 clauses the conditional tags carry, as they read once rendered. */
const LEGEND = "; `body-protected` is the subset protected from"
const MANAGED_CLAUSE = " Promote managed content when it warrants further refinement."
const BLOCK_CLAUSE = "; a block ref (`b3`) promotes that block"
const TASK_CLAUSE = "; an async Task callback's message ref promotes its returned content"
const CONTROL = "Batch promotions in one call."

function toolsOn(config: any): any {
    config.tools.distill.permission = "allow"
    config.tools.prune.permission = "allow"
    config.tools.compress.permission = "allow"
    return config
}

describe("CP-ctx-067 T7 — the prompt describes only the configured kinds", () => {
    it("the default render lacks the three §A3.5.2 clauses and the §A3.5.1 legend", async () => {
        const text = await renderThroughHook(toolsOn(defaultsConfig()))
        assert.ok(text.includes(CONTROL), "CONTROL: the promote paragraph rendered")
        assert.ok(
            text.includes("`managed` is the subset already produced by management"),
            "CONTROL: the legend sentence rendered",
        )
        for (const clause of [LEGEND, MANAGED_CLAUSE, BLOCK_CLAUSE, TASK_CLAUSE]) {
            assert.equal(text.includes(clause), false, `absent under the defaults: ${clause}`)
        }
    })

    it("the all-on configuration renders all four", async () => {
        const text = await renderThroughHook(toolsOn(legacyConfig()))
        for (const clause of [LEGEND, MANAGED_CLAUSE, BLOCK_CLAUSE, TASK_CLAUSE]) {
            assert.equal(text.includes(clause), true, `present all-on: ${clause}`)
        }
    })

    it("each flag follows its own relation", async () => {
        const render = async (edit: (c: any) => void) => {
            const c = toolsOn(defaultsConfig())
            edit(c)
            return renderThroughHook(c)
        }
        const blocks = await render((c) => (c.protectedCompressedBlocks = true))
        assert.deepEqual(
            [LEGEND, MANAGED_CLAUSE, BLOCK_CLAUSE, TASK_CLAUSE].map((s) => blocks.includes(s)),
            [true, true, true, false],
            "blocks on: managed + block clauses, the legend (prune counts blocks), no Task clause",
        )
        const distilled = await render((c) => (c.protectedDistilledOutputs = true))
        assert.deepEqual(
            [LEGEND, MANAGED_CLAUSE, BLOCK_CLAUSE, TASK_CLAUSE].map((s) => distilled.includes(s)),
            [true, true, false, true],
            "distilled on: a distilled Task return is promoted through its message ref",
        )
        const taskInS = await render((c) => (c.tools.settings.protectedTools = ["task"]))
        assert.deepEqual(
            [LEGEND, MANAGED_CLAUSE, BLOCK_CLAUSE, TASK_CLAUSE].map((s) => taskInS.includes(s)),
            [true, false, false, true],
        )
        const taskInC = await render((c) => (c.tools.compress.protectedTools = ["task"]))
        assert.deepEqual(
            [LEGEND, MANAGED_CLAUSE, BLOCK_CLAUSE, TASK_CLAUSE].map((s) => taskInC.includes(s)),
            [false, false, false, true],
            "C holds task: the Task clause, but the column counts no compress relation",
        )
        const blocksNoPrune = await render((c) => {
            c.protectedCompressedBlocks = true
            c.tools.prune.permission = "deny"
        })
        assert.equal(
            blocksNoPrune.includes(LEGEND),
            false,
            "blocks count toward the column only with prune",
        )
    })
})

describe("CP-ctx-067 T7 — all-on renders map exactly back to 149f6fa's", () => {
    const baseline = JSON.parse(
        readFileSync(join(ROOT, "tests", "fixtures", "cp067-system-prompt-149f6fa.json"), "utf8"),
    ) as { variants: Record<string, string>; fullAllOnOptimize: string }
    const partB = JSON.parse(
        readFileSync(join(ROOT, "tests", "fixtures", "cp067-system-prompt-part-b.json"), "utf8"),
    ) as { variants: Record<string, string>; fullAllOnOptimize: string }
    // §A3.5.3 is an unconditional wording change inside the `promotion-enabled` CLI list, so no
    // configuration can reproduce 149f6fa's bytes where that list renders. The comparison
    // maps that line and B2's one approved legend clause back; all other bytes must stand.
    const CLI_OLD = "make protected outputs eligible during management"
    const CLI_NEW = "make protected content eligible during management"
    const LEGEND_OLD = "`text` is prose and reasoning"
    const LEGEND_NEW = "`user` and `assistant` are message text by role; `reasoning` is your earlier reasoning"
    const mappedBack = (text: string) => text.replace(CLI_NEW, CLI_OLD).replace(LEGEND_NEW, LEGEND_OLD)
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")
    const fence = cp067Fence("A3.5.3")

    it("the mapped-back fragment is exactly §A3.5.3's change", () => {
        assert.ok(fence.current.includes(CLI_OLD), "§A3.5.3 CURRENT carries the old fragment")
        assert.ok(fence.proposed.includes(CLI_NEW), "§A3.5.3 PROPOSED carries the new fragment")
        assert.equal(
            fence.current.replace(CLI_OLD, CLI_NEW),
            fence.proposed,
            "and nothing else differs",
        )
    })

    const ALL_ON_FLAGS = {
        taskProtected: true,
        managedProtected: true,
        blocksProtected: true,
        bodyProtection: true,
    }

    it("every one of the 128 captured variants, with the four flags on", () => {
        const keys = Object.keys(baseline.variants)
        assert.equal(keys.length, 128, "FIXTURE GUARD: all variants captured")
        assert.deepEqual(Object.keys(partB.variants), keys, "the regenerated fixture covers exactly the same flags")
        let mapped = 0
        for (const key of keys) {
            const flags: any = Object.fromEntries(
                key.split(",").map((kv) => {
                    const [k, v] = kv.split("=")
                    return [k, v === "1"]
                }),
            )
            // Retain the immutable Part-B oracle; invert only CP065's separately pinned layer.
            const text = beforeCp065(
                renderSystemPrompt({ ...flags, ...ALL_ON_FLAGS } as ToolFlags),
                "system.md",
            )
            const occurrences = text.split(CLI_NEW).length - 1
            assert.ok(occurrences <= 1, key)
            if (occurrences === 1) mapped++
            assert.equal(text.split(LEGEND_NEW).length - 1, 1, "the exact approved legend occurs once: " + key)
            assert.equal(sha(text), partB.variants[key], "raw Part B render: " + key)
            assert.equal(sha(mappedBack(text)), baseline.variants[key], "nothing else changed: " + key)
        }
        assert.ok(
            mapped > 0 && mapped < keys.length,
            "the mapping applied to some variants and not others",
        )
    })

    it("omitting the four flags renders the same bytes as setting them on (`?? true`)", () => {
        for (const key of Object.keys(baseline.variants)) {
            const flags: any = Object.fromEntries(
                key.split(",").map((kv) => {
                    const [k, v] = kv.split("=")
                    return [k, v === "1"]
                }),
            )
            assert.equal(
                renderSystemPrompt(flags as ToolFlags),
                renderSystemPrompt({ ...flags, ...ALL_ON_FLAGS } as ToolFlags),
                key,
            )
        }
    })

    it("the full all-on optimize text, compared as text", () => {
        const flags: ToolFlags = {
            distill: true,
            compress: true,
            prune: true,
            executeManagement: true,
            contextAwareness: true,
            modeOptimize: true,
            modeCyclic: false,
            promotionEnabled: true,
            taskCompressAnchored: true,
            protectedUserMessages: true,
            ...ALL_ON_FLAGS,
        } as ToolFlags
        const expected = baseline.fullAllOnOptimize.replace(CLI_OLD, CLI_NEW).replace(LEGEND_OLD, LEGEND_NEW)
        assert.notEqual(expected, baseline.fullAllOnOptimize, "FIXTURE GUARD: the line was present")
        const text = beforeCp065(renderSystemPrompt(flags), "system.md")
        assert.equal(text, expected)
        assert.equal(text, partB.fullAllOnOptimize)
        assert.equal(mappedBack(partB.fullAllOnOptimize), baseline.fullAllOnOptimize)
    })
})

// ============================================================================
// T8 — user-authored messages are unchanged under the new defaults
// ============================================================================

describe("CP-ctx-067 T8 — user-authored messages stay protected by default", () => {
    function conversation(): { state: any; messages: any[] } {
        const user = (id: string, created: number, text: string): any => ({
            info: {
                id,
                sessionID: "ses_cp067_user",
                role: "user",
                time: { created },
                ...PROMPT_FIELDS,
            },
            parts: [
                { type: "text", text, id: `${id}_p`, messageID: id, sessionID: "ses_cp067_user" },
            ],
        })
        const messages = [
            user("u_first", 100, "AN EARLIER REQUEST ".repeat(10)),
            {
                info: {
                    id: "a_mid",
                    sessionID: "ses_cp067_user",
                    role: "assistant",
                    time: { created: 200 },
                },
                parts: [
                    {
                        type: "text",
                        text: "a reply",
                        id: "a_mid_p",
                        messageID: "a_mid",
                        sessionID: "ses_cp067_user",
                    },
                ],
            },
            user("u_current", 300, "THE CURRENT INSTRUCTION"),
        ]
        const state: any = createTestSessionState()
        state.sessionId = "ses_cp067_user"
        state.contextAwareness.managementPhaseActive = true
        messages.forEach((m, i) => {
            const ref = `msg${String(i).padStart(4, "0")}`
            state.messageRefs.byRef.set(ref, m.info.id)
            state.messageRefs.byRawId.set(m.info.id, ref)
        })
        return { state, messages }
    }

    it("promoting an earlier user message still mints its grant", async () => {
        const { state, messages } = conversation()
        const result = await handlePromote({
            client: {},
            state,
            config: defaultsConfig(),
            logger: noopLogger,
            sessionId: "ses_cp067_user",
            messages,
            args: ["msg0000"],
        })
        assert.equal(result.success, true, result.message)
        assert.match(result.message, /user-authored message/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_first")), true)
    })

    it("the instruction being executed is still never promotable", async () => {
        const { state, messages } = conversation()
        const result = await handlePromote({
            client: {},
            state,
            config: defaultsConfig(),
            logger: noopLogger,
            sessionId: "ses_cp067_user",
            messages,
            args: ["msg0002"],
        })
        assert.equal(result.success, false)
        assert.equal(state.promotedCallIds.size, 0)
    })
})
