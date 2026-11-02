/**
 * CP-ctx-047 audit S2 - THE HOOKS-TO-ADAPTER WIRE, driven through the real transform.
 *
 * WHY A THIRD FILE. `cp047-body-protected.test.ts` pins the region ARM's logic with hand-built
 * units; `cp047-region-grant-domain.test.ts` pins the identity JOIN by calling `buildTopologyBlock`
 * with producer-minted keys. Neither can see the WIRE, because both supply `regionActive`
 * themselves. Deleting the argument from the `hooks.ts` topology call therefore killed nothing -
 * mutation M6 survived the whole suite - while silently returning production to "no region is ever
 * reported body-protected".
 *
 * A hand-assembled input supplies the very thing the production join fails to supply, so it passes
 * against the defect. Only `createChatMessageTransformHandler` builds the map the way production
 * builds it, which is why this file pays for the full harness.
 *
 * THE DISCRIMINATION. With the wire present the region carries a real form and its band renders a
 * FIGURE. With it absent the units are undecided, `membershipUnknown` is true, and the cell renders
 * `partial`. Those are different claims, and only the second is reachable by deleting the argument.
 * Note the failure mode is disclosed rather than false - that is what the `unknown`-on-absent-map
 * rule buys, and it is why this test asserts a figure rather than merely "not zero".
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { rm } from "node:fs/promises"

import { createA3Fixture, tool, texts } from "./host-v2-a3-phaseb-fixture"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const SES = "ses_regionwire0000000000000000000000"
const PROVIDER = "test-provider"
const MODEL = "test-model"

const TEST_XDG = join(HERE, ".tmp-region-wire")
process.env.XDG_DATA_HOME = TEST_XDG
__setPhysicalWriteForTests(async () => {})
after(async () => {
    __setPhysicalWriteForTests(null)
    await rm(TEST_XDG, { recursive: true, force: true })
})

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing - regenerate the capture`)
    return found.text
}

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
    saveContext() {},
}

/**
 * `session.messages` is REQUIRED here and absent from the withheld-form harness.
 *
 * `hooks.ts` reads storage for region evidence; if that call throws, the read is recorded as
 * FAILED, `regionActive` stays undefined and every region is undecided - which is the same surface
 * as the mutation this file exists to kill. A harness without it would make the test pass in the
 * mutated build too.
 */
function clientWith(contextLimit: number, messages: any[]): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: { [MODEL]: { limit: { context: contextLimit, output: 8_000 } } },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
        session: {
            messages: async () => ({ data: messages }),
        },
    }
}

function config(): any {
    return {
        compactionAuto: false,
        compactionReserved: 2_000,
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
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            topologyAtCheckpoint: false,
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
            // `task` MUST be body-protected, or the region is ordinary manageable mass and never
            // enters the column at all - the assertion below would then be vacuous.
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

function managementState(limit: number): any {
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
    s.modelContextLimit = limit
    s.modelInputLimit = limit
    s.contextAwareness.usableCapacity = Math.floor(limit * 0.955)
    s.contextAwareness.lastTokenCount = 40_000
    s.contextAwareness.lastUsagePct = 93
    s.modelLimitsFor = { providerId: PROVIDER, modelId: MODEL, apiModelId: null }
    return s
}

let seq = 0
const pid = () => `prt_wire${String(++seq).padStart(20, "0")}`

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
            parts: [{ id: pid(), type: "text", text: "OPENING ".repeat(30) }],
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
                tokens: { input: 30_000, output: 500, reasoning: 0, cache: { read: 0, write: 1_000 } },
            },
            parts: [
                { id: pid(), type: "step-start", messageID: "a1", sessionID: SES },
                {
                    id: pid(),
                    type: "tool",
                    tool: "task",
                    callID: "toolu_wiretask1",
                    messageID: "a1",
                    sessionID: SES,
                    state: {
                        status: "completed",
                        input: { description: "run the analysis" },
                        metadata: {
                            background: true,
                            sessionId: CHILD,
                            jobId: CHILD,
                            parentSessionId: SES,
                        },
                        output: bytes("running.started"),
                    },
                },
                { id: pid(), type: "step-finish", messageID: "a1", sessionID: SES },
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
            parts: [
                {
                    id: pid(),
                    type: "text",
                    synthetic: true,
                    text: bytes("completed.evidence_line"),
                    messageID: "u2",
                    sessionID: SES,
                },
            ],
        },
    ]
}
/**
 * NO TRAILING PLAIN-TEXT ASSISTANT - and its removal is a CORRECTION, not a tidy-up.
 *
 * This scene used to end with an assistant carrying only text and `finish: "stop"`. That is a
 * TURN BOUNDARY: ICM observes a terminal assistant with `liveContinuationTool: false` and TIER 2
 * (`phase-transitions.ts:131`) closes the management phase during this very transform. The topology
 * was still emitted afterwards - which is exactly the S4 defect - so this test was PASSING BECAUSE
 * OF IT, and would have gone red the moment the defect was fixed. It did.
 *
 * Nothing about the region wire needed a closing transform; the boundary was incidental to the
 * fixture. Ending mid-tool-call keeps the phase open, which is the state a management-phase
 * observation actually describes. The assertion in the test body now pins that, so this file can
 * never again depend on a closed phase without saying so.
 */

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

async function runTransform(): Promise<{ text: string; state: any }> {
    // R47 S2 replacement: actual native subagent launch/callback metadata is
    // classified and materialized by the services themselves. No test supplies
    // regionActive; the original figure-vs-partial assertions below test its wire.
    const h = await createA3Fixture({ carrier: "allow", change(cfg) {
        cfg.tools.settings.protectedTools = ["task"]
    } })
    try {
        await h.prepare("msg_region_warm")
        const launch = tool("call_region", "Child started", "subagent", { description: "Region evidence" })
        ;(launch.state as any).metadata = { status: "running", sessionID: CHILD, notificationID: "msg_callback" }
        await h.complete("msg_launch", undefined, [launch])
        h.append({ id: "msg_callback", type: "synthetic", description: "Region evidence",
            metadata: { source: "subagent", childID: CHILD, state: "completed" },
            text: `<subagent sessionID="${CHILD}" state="completed" description="Region evidence">\n${"region evidence ".repeat(300)}\n</subagent>` })
        const s = h.state()
        s.contextAwareness.activated = true
        s.contextAwareness.managementPhaseActive = true
        s.managementPhaseActiveLastStep = true
        s.phaseReason = "optimization-checkpoint"
        const actual = await h.prepare("msg_region_render")
        const read = await readPolicyView(h.context, h.sid, h.entry(), h.config, noopLogger)
        assert.ok(s.observationSpine?.kind === "available", JSON.stringify(s.observationSpine))
        assert.ok(s.observationSpine.occurrences.some((occurrence: any) => occurrence.kind === "region"),
            `actual native correlation must publish a region, not an unrelated tool figure: ${JSON.stringify({ classification: [...read.classifications], spine: s.observationSpine })}`)
        return { text: texts(actual.event.tail!).join("\n"), state: s }
    } finally { await h.close() }
}

function topologyOf(text: string): string {
    const m = text.match(/<context-topology>[\s\S]*?<\/context-topology>/)
    assert.ok(m, `no <context-topology> element in the transform's output:\n${text.slice(-1200)}`)
    return m[0]
}

/** The band row whose `regions` cell carries mass, with its body-protected cell. */
function regionBand(topology: string): { regions: string; bodyProtected: string } {
    for (const line of topology.split("\n")) {
        if (!/^\d \(\d+-\d+%\)/.test(line.trim())) continue
        const groups = line.split("\u2502")
        if (groups.length !== 3) continue
        const regions = groups[0].trim().split(/\s{2,}/)[5] ?? ""
        if (regions === "\u2014" || regions === "") continue
        return { regions, bodyProtected: groups[2].trim() }
    }
    assert.fail(`no band row carries a regions value:\n${topology}`)
}

describe("CP-ctx-047 S2: the regionActive wire, through the real transform", () => {
    it("a classified region is reported body-protected with a FIGURE, not `partial`", async () => {
        const { text, state } = await runTransform()

        // S4 GUARD. This scene must observe a LIVE management phase. It previously ended at a turn
        // boundary, so the phase closed mid-transform and the grid arrived only because topology
        // was appended after the close. Pinning the phase here keeps the region assertions below
        // measuring the wire rather than a defect that happened to leave the block in place.
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "the region scene must run under an ACTIVE phase - a closing transform emits no " +
                "topology, so every assertion below would be measuring the wrong situation",
        )

        const topology = topologyOf(text)

        // POSITIVE CONTROLS FIRST, both anchored. A bare `unavailable (` substring test would
        // report a false positive on a healthy grid, whose `fixed` line legitimately reads
        // "fixed unavailable (no provider reading in this session)".
        assert.equal(
            topology.includes("<context-topology>unavailable ("),
            false,
            `expected a rendered grid, got:\n${topology}`,
        )
        assert.equal(topology.includes("body-protected"), true)

        const band = regionBand(topology)

        // Reaching here already proves the region entered the census. What remains is whether the
        // overlay could DECIDE it, which is exactly what the wire supplies.
        assert.notEqual(
            band.bodyProtected,
            "partial",
            "the region's membership is undecided, which is what an unthreaded `regionActive` " +
                "produces: `hooks.ts` must pass the materialized map to `buildTopologyBlock`",
        )
        assert.match(
            band.bodyProtected,
            /^~\d/,
            `expected a counted figure for a body-protected region, got "${band.bodyProtected}" ` +
                `in:\n${topology}`,
        )
    })
})
