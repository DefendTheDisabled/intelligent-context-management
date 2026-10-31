import assert from "node:assert/strict"
import { test } from "node:test"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { insertManagementContext } from "../lib/messages/inject"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { createSystemPromptHandler } from "../lib/hooks"

const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }
const definition = { description: "fixture", input: { type: "object" as const } }
test("CP-078 v2 capabilities use event tools, not a guessed permission evaluation", async () => {
    const cfg = structuredClone(defaultConfig), state = createSessionState()
    state.sessionId = "ses_capability"; state.agentName = "build"
    cfg.hostPermissions.agentToolPermissions.set("build", { deny: ["compress", "prune", "extract-distill", "execute-management"] })
    const offered = { compress: definition, "execute-management": definition, shell: definition }
    assert.deepEqual(observeManagementTools({ tools: offered }, state, cfg), {
        prune: false, distill: false, compress: true, anyStageTool: true, execute: true, hasUsableManagementAndExecutePath: true,
    })
    const target: { system: string[] } = { system: [] }
    const handler = createSystemPromptHandler(new Map([[state.sessionId!, state]]), logger, cfg, {} as any)
    await handler({ sessionID: state.sessionId } as any, target)
    assert.ok(target.system[0].includes("compress"))
    assert.equal(target.system[0].includes("`extract-distill`"), false)
    const empty = observeManagementTools({ tools: {} }, state, cfg)
    assert.equal(empty.anyStageTool, false); assert.equal(empty.execute, false)
    observeManagementTools({ tools: { prune: definition } }, state, cfg)
    assert.equal(resolveManagementCapabilities(state, cfg).execute, false)
    assert.equal(resolveManagementCapabilities(state, cfg).hasUsableManagementAndExecutePath, false)
})

test("CP-078 wildcard deny surviving tools feed the unchanged v1 management-notice producer", () => {
    const cfg = structuredClone(defaultConfig), state = createSessionState()
    state.sessionId = "ses_notice"; state.agentName = "build"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseEntryThisStep = true
    state.requestContext = { sessionID: state.sessionId, responseID: "msg_attempt", requestOnly: "refuse", purpose: "prompt" }
    applyEnrollmentContextAwarenessPolicy(state, cfg.contextAwareness, {
        sessionID: state.sessionId, isSubAgent: false, agentName: "build", modelId: "model", variant: undefined,
    })
    // Core K-13 already settled wildcard-deny discovery. ICM does not see/re-evaluate its rules.
    observeManagementTools({ tools: { compress: definition, prune: definition, "execute-management": definition } }, state, cfg)
    const produced = insertManagementContext(state, cfg, logger, [])
    assert.ok(produced, "wildcard-deny surviving management still produces the ordinary notice")
    assert.ok(JSON.stringify(produced).includes("MANAGEMENT PHASE"))
})
