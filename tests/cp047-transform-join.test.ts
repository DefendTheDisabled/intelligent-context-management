/**
 * CP-ctx-047 §7 item 1 - SEAM 3: the join between the adapter and the carrier.
 *
 * THE GAP THIS CLOSES. Chunk 10 wired `buildTopologyBlock` into `hooks.ts` and covered both ENDS
 * of the chain: the builder at its own entry point, and `insertManagementContext` placing a block
 * it was handed. Nothing covered the JOIN - `hooks.ts` computing the block and passing it - and a
 * diagnostic mutation confirmed it: making `buildTopologyBlock` throw killed tests in exactly one
 * file, the adapter's own. A join that no test crosses is where a component that works in
 * isolation fails in place, and every later carrier component (§3.4's figure, §3.5's footer,
 * §3.6's coordinate, §3.7's queue line) lands behind this same join.
 *
 * WHAT MAKES THIS A JOIN TEST RATHER THAN A THIRD END TEST: nothing here hands the handler a
 * block. The test drives the REAL transform handler and asserts a `<context-topology>` element
 * appears in the messages it emits. The only way that can happen is if `hooks.ts` built one and
 * passed it. Its acceptance condition is therefore a mutation: breaking the join must kill a test
 * in THIS file, which is not the adapter's own.
 *
 * The harness is the one seven existing suites already use - `createChatMessageTransformHandler`
 * with a seeded `sessions` Map, which is the gate the handler checks before doing any work.
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, texts } from "./host-v2-a3-phaseb-fixture"
import { createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"

const TEST_XDG = join(tmpdir(), `icm-cp047-join-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})
__setPhysicalWriteForTests(async () => {})
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp047_join"
const PROVIDER = "provider-a"
const MODEL = "model-a"

function captureLogger(): any {
    const entries: any[] = []
    const logger: any = {
        entries,
        debug(message: string, details?: any) {
            entries.push({ level: "debug", message, details })
        },
        info(message: string, details?: any) {
            entries.push({ level: "info", message, details })
        },
        warn(message: string, details?: any) {
            entries.push({ level: "warn", message, details })
        },
        error(message: string, details?: any) {
            entries.push({ level: "error", message, details })
        },
        async saveContext() {},
    }
    logger.forSession = () => logger
    return logger
}

/** The handler only reads `client.config.providers`; nothing here needs a live host. */
function clientWith(contextLimit: number): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: {
                                [MODEL]: {
                                    limit: { context: contextLimit, output: 32_000 },
                                },
                            },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
    }
}

function config(over: Record<string, any> = {}): any {
    return {
        compactionAuto: false,
        compactionReserved: 20_000,
        snapshots: "off",
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            assessmentStepLimit: 6,
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            topologyAtCheckpoint: over.topologyAtCheckpoint === true,
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/** A session already inside a management phase - §3.2 renders the topology every step of one. */
function managementState(): any {
    const s: any = createSessionState()
    s.sessionId = SES
    s.agentName = "test-agent"
    s.modelId = "enrollment-model"
    s.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    s.contextAwareness.activated = true
    s.contextAwareness.managementPhaseActive = true
    s.contextAwareness.managementPhaseShown = true
    s.resolvedMode = "optimize"
    s.phaseReason = "agent-initiated"
    return s
}

function conversation(): any[] {
    return [
        {
            info: {
                id: "u1",
                sessionID: SES,
                role: "user",
                time: { created: 1 },
                agent: "test-agent",
                model: { providerID: PROVIDER, modelID: MODEL },
            },
            parts: [{ type: "text", text: "OPENING ".repeat(30) }],
        },
        {
            info: {
                id: "a1",
                sessionID: SES,
                role: "assistant",
                providerID: PROVIDER,
                modelID: MODEL,
                time: { created: 2, completed: 3 },
                finish: "stop",
                tokens: {
                    input: 40_000,
                    output: 500,
                    reasoning: 0,
                    cache: { read: 0, write: 12_000 },
                },
            },
            parts: [
                { type: "text", text: "REPLY ".repeat(30), id: "a1_t", messageID: "a1", sessionID: SES },
                {
                    type: "tool",
                    id: "p-read1",
                    callID: "call_join00aaaaaa",
                    tool: "read",
                    messageID: "a1",
                    sessionID: SES,
                    state: {
                        status: "completed",
                        input: { filePath: "join.txt" },
                        output: "JOINED ".repeat(200),
                    },
                },
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES },
            ],
        },
        {
            info: {
                id: "u2",
                sessionID: SES,
                role: "user",
                time: { created: 4 },
                agent: "test-agent",
                model: { providerID: PROVIDER, modelID: MODEL },
            },
            parts: [{ type: "text", text: "CONTINUE ".repeat(30) }],
        },
    ]
}

/** Everything the transform emitted, the way the incumbent injection suites read it. */
function emittedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

async function runTransform(
    opts: { managementActive?: boolean; checkpoint?: boolean; topologyAtCheckpoint?: boolean } = {},
): Promise<{
    messages: any[]
    tailCount: number
    text: string
    state: any
}> {
    // R47 map: all eight old host-join assertions below now execute the actual
    // assembly/services/C0-to-canonical-to-ALLOW-tail path. Checkpoints fire from
    // real bound reading growth, not a hand-supplied topology or phase verdict.
    const h = await createA3Fixture({ carrier: "allow", change(cfg) {
        cfg.contextAwareness.topologyAtCheckpoint = opts.topologyAtCheckpoint ?? false
        cfg.contextAwareness.accumulationInterval.optimize = 1000
        cfg.tools.settings.protectedTools = ["task", "write", "edit", "question"]
    } })
    try {
        await h.prepare("msg_join_warm")
        const s = h.state()
        if (opts.checkpoint) {
            await h.prepare("msg_join_growth")
            await h.complete("msg_join_growth", 12000)
        } else if (opts.managementActive !== false) {
            s.contextAwareness.activated = true
            s.contextAwareness.managementPhaseActive = true
            s.managementPhaseActiveLastStep = true
            s.phaseReason = "optimization-checkpoint"
        }
        const actual = await h.prepare("msg_join_current")
        return { messages: [...actual.event.messages, ...actual.event.tail!],
            tailCount: actual.event.tail!.length, text: texts(actual.event.tail!).join("\n"), state: s }
    } finally { await h.close() }
}

describe("CP-ctx-047 seam 3 - hooks.ts joins the adapter to the carrier", () => {
    it("FIXTURE GUARD: the transform actually ran and injected something", async () => {
        const { tailCount, text } = await runTransform()
        // Without this the two assertions below could both pass on a transform that did nothing:
        // a handler that returned early at the sessions-Map gate emits no carrier at all, and
        // "no topology" would then be true for a reason that has nothing to do with the join.
        assert.ok(tailCount > 0, "actual driver appended no tail - it never ran")
        assert.ok(text.includes("MANAGEMENT PHASE"), "no phase indicator - the carrier is absent")
    })

    it("THE JOIN: a topology block appears without anyone handing the handler one", async () => {
        const { text } = await runTransform()
        assert.ok(
            text.includes("<context-topology>"),
            "no topology element in the transform's output - hooks.ts did not build or pass one",
        )
        // Not merely the element: the grid proves the census ran end to end rather than the
        // adapter short-circuiting to its unavailable template on a broken input assembly.
        assert.ok(text.includes("1 (0-20%)"), "topology present but not a rendered grid")
        assert.ok(text.includes("fixed"), "topology grid missing its fixed line")
    })

    it("NEGATIVE CONTROL: outside a management phase the transform emits no topology", async () => {
        const { text } = await runTransform({ managementActive: false })
        assert.ok(
            !text.includes("<context-topology>"),
            "§3.2 gates the topology to a management step; it rendered outside one",
        )
    })
})

/**
 * CP-ctx-047 U-5 / item 13 - the checkpoint variant, END TO END through the real transform.
 *
 * Before item 13 the adapter accepted `omitBodyProtected` but no config path reached it, so the
 * variant was unreachable. Reachability needs BOTH gates: the build gate in `hooks.ts` and the
 * carry gate in `inject.ts`. These drive the real handler, so a break in either fails here.
 */
describe("CP-ctx-047 U-5 - topologyAtCheckpoint makes the checkpoint variant reachable", () => {
    it("FIXTURE GUARD: the checkpoint survives the transform and a carrier is emitted", async () => {
        const { tailCount, state } = await runTransform({ checkpoint: true, topologyAtCheckpoint: true })
        assert.equal(
            state.assessmentCheckpointActive,
            true,
            "the checkpoint closed during the transform - every assertion below would be true for the wrong reason",
        )
        assert.equal(state.contextAwareness.managementPhaseActive, false, "not a checkpoint at all")
        assert.ok(tailCount > 0, "actual driver appended nothing - it never ran")
    })

    it("DEFAULT OFF: a checkpoint renders no topology", async () => {
        const { text } = await runTransform({ checkpoint: true })
        assert.ok(
            !text.includes("<context-topology>"),
            "the checkpoint variant rendered with topologyAtCheckpoint defaulted off",
        )
    })

    it("ENABLED: the same checkpoint renders a real grid", async () => {
        const { text } = await runTransform({ checkpoint: true, topologyAtCheckpoint: true })
        assert.ok(text.includes("<context-topology>"), "no topology element at an enabled checkpoint")
        // Not merely the element: the grid proves the census ran rather than the adapter
        // short-circuiting to its unavailable template.
        assert.ok(text.includes("1 (0-20%)"), "topology present but not a rendered grid")
    })

    it("THE U-5 PROPERTY: the checkpoint variant omits body-protected, management keeps it", async () => {
        const mgmt = await runTransform()
        // POSITIVE CONTROL first. If a management render did not carry the column either, the
        // absence below would say nothing about the variant.
        assert.ok(
            mgmt.text.includes("body-protected"),
            "management render lacks body-protected - the contrast below cannot discriminate",
        )
        const cp = await runTransform({ checkpoint: true, topologyAtCheckpoint: true })
        assert.ok(
            !cp.text.includes("body-protected"),
            "§3.2: the checkpoint variant must omit the authority column",
        )
        // and it is the VARIANT, not an empty render - composition survives.
        assert.ok(cp.text.includes("<context-topology>"), "variant lost its block entirely")
    })

    it("NO ENUMERATION: a checkpoint render does not publish the observation spine", async () => {
        const mgmt = await runTransform()
        // POSITIVE CONTROL: management does publish it, so absence below is a real difference.
        assert.ok(mgmt.state.observationSpine, "management render published no spine")
        const cp = await runTransform({ checkpoint: true, topologyAtCheckpoint: true })
        assert.ok(
            !cp.state.observationSpine,
            "§3.2: a checkpoint render must not admit enumeration, which browses the spine",
        )
    })
})
