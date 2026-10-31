import assert from "node:assert/strict"
import { test } from "node:test"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility"
import { createSessionState, resetSessionState } from "../lib/state/state"
import { managementToolsView } from "../lib/request-context"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { defaultConfig } from "../lib/config"
import { insertManagementContext } from "../lib/messages/inject"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { createSystemPromptHandler } from "../lib/hooks"

const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }
const definition = { description: "fixture", input: { type: "object" as const } }
test("CP-078 v2 capabilities use event tools, not a guessed permission evaluation", async () => {
    const cfg = structuredClone(defaultConfig),
        state = createSessionState()
    state.sessionId = "ses_capability"
    state.agentName = "build"
    cfg.hostPermissions.agentToolPermissions.set("build", {
        deny: ["compress", "prune", "extract-distill", "execute-management"],
    })
    const offered = { compress: definition, "execute-management": definition, shell: definition }
    assert.deepEqual(observeManagementTools({ tools: offered }, state, cfg), {
        prune: false,
        distill: false,
        compress: true,
        anyStageTool: true,
        execute: true,
        hasUsableManagementAndExecutePath: true,
    })
    const target: { system: string[] } = { system: [] }
    const handler = createSystemPromptHandler(
        new Map([[state.sessionId!, state]]),
        logger,
        cfg,
        {} as any,
    )
    await handler({ sessionID: state.sessionId } as any, target)
    assert.ok(target.system[0].includes("compress"))
    assert.equal(target.system[0].includes("`extract-distill`"), false)
    const empty = observeManagementTools({ tools: {} }, state, cfg)
    assert.equal(empty.anyStageTool, false)
    assert.equal(empty.execute, false)
    observeManagementTools({ tools: { prune: definition } }, state, cfg)
    assert.equal(resolveManagementCapabilities(state, cfg).execute, false)
    assert.equal(resolveManagementCapabilities(state, cfg).hasUsableManagementAndExecutePath, false)
})

test("CP-078 wildcard deny surviving tools feed the unchanged v1 management-notice producer", () => {
    const cfg = structuredClone(defaultConfig),
        state = createSessionState()
    state.sessionId = "ses_notice"
    state.agentName = "build"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseEntryThisStep = true
    state.requestContext = {
        sessionID: state.sessionId,
        responseID: "msg_attempt",
        requestOnly: "refuse",
        purpose: "prompt",
    }
    applyEnrollmentContextAwarenessPolicy(state, cfg.contextAwareness, {
        sessionID: state.sessionId,
        isSubAgent: false,
        agentName: "build",
        modelId: "model",
        variant: undefined,
    })
    // Core K-13 already settled wildcard-deny discovery. ICM does not see/re-evaluate its rules.
    observeManagementTools(
        { tools: { compress: definition, prune: definition, "execute-management": definition } },
        state,
        cfg,
    )
    const produced = insertManagementContext(state, cfg, logger, [])
    assert.ok(produced, "wildcard-deny surviving management still produces the ordinary notice")
    assert.ok(JSON.stringify(produced).includes("MANAGEMENT PHASE"))
})

const none = {
    prune: false,
    distill: false,
    compress: false,
    anyStageTool: false,
    execute: false,
    hasUsableManagementAndExecutePath: false,
}
const all = {
    prune: true,
    distill: true,
    compress: true,
    anyStageTool: true,
    execute: true,
    hasUsableManagementAndExecutePath: true,
}
const names = ["prune", "extract-distill", "compress", "execute-management"]
const offer = (...names: string[]) => ({
    tools: Object.fromEntries(names.map((name) => [name, definition])),
})
test("C-29 unobserved v2, including reset, never consults the v1 permission view", () => {
    const cfg = structuredClone(defaultConfig),
        state = createSessionState(),
        other = createSessionState()
    state.agentName = "build"
    other.agentName = "plan"
    let reads = 0
    Object.defineProperty(cfg, "hostPermissions", {
        get() {
            reads++
            return { agentToolPermissions: new Map([["build", { deny: ["compress"] }]]) }
        },
    })
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        assert.deepEqual(managementToolsView(state.requestContext), { kind: "unobserved" })
        assert.deepEqual(resolveManagementCapabilities(state, cfg), none)
        assert.deepEqual(observeManagementTools(offer(...names), state, cfg), all)
        observeManagementTools(offer("prune", "execute-management"), other, cfg)
        assert.equal(resolveManagementCapabilities(other, cfg).compress, false)
        assert.deepEqual(resolveManagementCapabilities(state, cfg), all)
        assert.deepEqual(observeManagementTools(offer(), state, cfg), none)
        assert.deepEqual(managementToolsView(state.requestContext), { kind: "observed", names: [] })
        observeManagementTools(offer(...names), state, cfg)
        resetSessionState(state)
        state.agentName = "build"
        assert.deepEqual(managementToolsView(state.requestContext), { kind: "unobserved" })
        assert.deepEqual(resolveManagementCapabilities(state, cfg), none)
        assert.equal(reads, 0)
        cfg.tools.prune.permission =
            cfg.tools.distill.permission =
            cfg.tools.compress.permission =
                "deny"
        assert.deepEqual(observeManagementTools(offer(...names), state, cfg), none)
    } finally {
        restore()
    }
    assert.equal(managementToolsView(undefined).kind, "config")
    assert.equal(resolveManagementCapabilities({ agentName: "build" } as any, cfg).compress, false)
    assert.equal(reads, 1, "the bare v1 state still reads host config")
})
