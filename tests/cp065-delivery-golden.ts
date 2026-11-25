import { createHash } from "node:crypto"
import {
    deepCloneConfig,
    defaultConfig,
    resolveEnrolledContextAwarenessPolicy,
} from "../lib/config"
import { insertManagementContext } from "../lib/messages/inject"
import { createTestSessionState } from "./ordinary-epoch-fixture"
import { beforeCp091 } from "./cp091-prompt-fences"
import { generateStableId } from "../lib/messages/utils"

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }

interface Tail {
    id: string
    parts: Array<{ id: string; type: string; text?: string }>
}
/** Seed prefixes inject.ts gives request-tail messages: `icm-u1:<phase>:<cycle>:` and `icm-u2:`. */
const TAIL_SEED_PREFIXES = [
    "icm-u2:",
    ...["management", "assessment", "work"].flatMap((phase) =>
        Array.from({ length: 21 }, (_, cycle) => `icm-u1:${phase}:${cycle}:`),
    ),
]
/**
 * CP-ctx-091 C7 later changed two directive strings. Tail message and part IDs are derived from
 * their content (`generateStableId(prefix, seed + content)`, inject.ts), so the pre-CP-091 tail is
 * the inverted text under the IDs its seed then produced. The seed prefix is recovered by matching
 * the actual ID - a positive calibration on every changed row - and an unrecovered seed fails.
 */
function beforeCp091Tail(tail: Tail): Tail {
    const [part, ...rest] = tail.parts
    if (!part || rest.length > 0 || typeof part.text !== "string") return tail
    const inverted = beforeCp091(part.text)
    if (inverted === part.text) return tail
    const prefix = TAIL_SEED_PREFIXES.find(
        (candidate) => generateStableId("msg_icm_summary", candidate + part.text) === tail.id,
    )
    if (!prefix) throw new Error(`CP-ctx-091 tail inverse: no seed reproduces ${tail.id}`)
    return {
        id: generateStableId("msg_icm_summary", prefix + inverted),
        parts: [{ id: generateStableId("prt_icm_summary", prefix + inverted), type: part.type, text: inverted }],
    }
}

/** Captured from 6006481 BEFORE stored-delivery edits. Hashes include raw rendered line endings. */
export function requestTailGolden(render = insertManagementContext, policy?: "allow") {
    const rows: unknown[] = []
    const scenarios = [
        "work",
        "turn",
        "entry",
        "management",
        "stage",
        "advisory",
        "critical",
        "checkpoint",
        "assessment-close",
        "unapplied-close",
        "applied-close",
        "discarded-close",
    ]
    for (const mode of ["optimize", "cyclic"] as const) {
        for (const tools of ["all", "compress-only", "disabled"]) {
            for (const cadence of ["event-gated", "every-step"] as const) {
                for (const scenario of scenarios) {
                    const cfg = deepCloneConfig(defaultConfig)
                    cfg.contextAwareness.mode = mode
                    cfg.contextAwareness.statusInjection = cadence
                    cfg.tools.prune.permission = tools === "all" ? "allow" : "deny"
                    cfg.tools.distill.permission = tools === "all" ? "allow" : "deny"
                    cfg.tools.compress.permission = tools !== "disabled" ? "allow" : "deny"
                    const state = createTestSessionState()
                    state.sessionId = "ses_delivery_golden"
                    state.agentName = "golden-agent"
                    if (policy) state.requestContext.requestOnly = policy
                    state.resolvedMode = mode
                    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                        cfg.contextAwareness,
                        state.agentName,
                    )
                    state.modelContextLimit = 200_000
                    state.contextAwareness.usableCapacity = 168_000
                    state.contextAwareness.activated = true
                    state.contextAwareness.lastTokenCount = 40_000
                    state.contextAwareness.lastTokenCountProvenance = "measured"
                    state.contextAwareness.lastUsagePct = 20
                    if (
                        [
                            "entry",
                            "management",
                            "stage",
                            "unapplied-close",
                            "applied-close",
                            "discarded-close",
                        ].includes(scenario)
                    ) {
                        state.contextAwareness.managementPhaseActive = true
                        state.phaseReason = "optimization-checkpoint"
                    }
                    if (scenario === "turn") state.isNewTurnThisStep = true
                    if (scenario === "entry") state.managementPhaseEntryThisStep = true
                    if (scenario === "stage") state.lastStepHadManagementTool = true
                    if (scenario === "advisory" || scenario === "critical") {
                        const pct =
                            scenario === "critical"
                                ? cfg.contextAwareness.thresholds.critical
                                : cfg.contextAwareness.thresholds.advisory
                        state.contextAwareness.lastTokenCount = (168_000 * pct) / 100
                        state.contextAwareness.lastUsagePct = Math.round(
                            (state.contextAwareness.lastTokenCount / 200_000) * 100,
                        )
                    }
                    if (scenario === "checkpoint") {
                        state.assessmentCheckpointActive = true
                        state.assessmentStepCounter = 1
                        state.checkpointEpoch = 2
                    }
                    if (scenario === "assessment-close") state.assessmentCompletePending = true
                    if (scenario.endsWith("-close") && scenario !== "assessment-close") {
                        state.cooldownPending = true
                        state.lastExitTier = 3
                        state.phaseHadManagementTool = scenario === "applied-close"
                    }
                    if (scenario === "discarded-close") {
                        state.stagedOps = [{ tool: "extract-distill", plannedDelta: 128 } as any]
                    }
                    const messages: any[] = [
                        {
                            info: {
                                id: "u_golden",
                                role: "user",
                                sessionID: state.sessionId,
                                agent: state.agentName,
                                model: { providerID: "test", modelID: "test" },
                                time: { created: 1 },
                            },
                            parts: [
                                {
                                    id: "p_golden",
                                    type: "text",
                                    text: "Work on the assigned problem.",
                                },
                            ],
                        },
                    ]
                    render(
                        state,
                        cfg,
                        logger,
                        messages,
                        undefined,
                        false,
                        undefined,
                        "<context-topology>\nbase composition\n</context-topology>",
                    )
                    const tails = messages
                        .slice(1)
                        .map((m) => beforeCp091Tail({
                            id: m.info.id,
                            parts: m.parts.map((p: any) => ({
                                id: p.id,
                                type: p.type,
                                text: p.text,
                            })),
                        }))
                    rows.push([
                        mode,
                        tools,
                        cadence,
                        scenario,
                        createHash("sha256").update(JSON.stringify(tails)).digest("hex"),
                    ])
                }
            }
        }
    }
    return {
        count: rows.length,
        digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
    }
}
