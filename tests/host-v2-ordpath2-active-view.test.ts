// ordpath2 item 5: `insertManagementContext` builds its active table only in a management phase.
//
// Its three consumers (manageable-map build, map growth, starvation footer) are each gated on
// `managementPhaseActive`, and nothing between the build and them opens a phase (the phase-entry
// setters live in hooks.ts, overflow-protection.ts' enterOverflowPhase and the init-management/reset
// commands, none reachable from inject). So outside a management phase the table was built and never read.
// v1 always passed its renderer's own table (pinned 7e205dda `lib/hooks.ts:3150-3152`, `:3330`); v2's
// ordinary work-phase render supplies none, so this fallback build ran on every v2 work-phase request.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject"
import { buildManagementActiveView } from "../lib/messages/target-classification"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
const plain = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value, (_key, item) =>
    item instanceof Set ? [...item] : item instanceof Map ? [...item] : item))
function differences(a: any, b: any, path = ""): string[] {
    if (JSON.stringify(a) === JSON.stringify(b)) return []
    if (a && b && typeof a === "object" && typeof b === "object")
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => differences(a[key], b[key], `${path}.${key}`))
    return [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`]
}
const cid = (i: number) => `toolu_n${String(i).padStart(5, "0")}`
const RAW = "a_view"

function config(): any {
    return {
        contextAwareness: {
            enabled: true, mode: "cyclic",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6, promotion: { enabled: true }, reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6, stepProtection: 4, modeAutoThreshold: 300_000, modelModes: {}, agentModes: {}, disabledAgents: [],
            statusInjection: "event-gated", positionHints: false, topologyAtCheckpoint: false,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "multiedit", "apply_patch", "skill", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "allow", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [], protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/** An activated session with three read outputs, in work phase or a capacity management phase.
 * `duplicate` repeats the first call ID in a second assistant row: an ambiguous raw identity. */
function scene(management: boolean, duplicate = false) {
    const state: any = createTestSessionState()
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    const tokens = management ? 920_000 : 400_000
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round(tokens / 10_000)
    state.resolvedMode = "cyclic"
    state.contextAwareness.managementPhaseActive = management
    state.contextAwareness.managementPhaseShown = management
    if (management) state.phaseReason = "capacity-threshold"
    state.messageRefs.byRawId.set(RAW, "msg0001")
    state.messageRefs.byRef.set("msg0001", RAW)
    const parts = [1, 2, 3].map((i) => {
        state.toolParameters.set(cid(i), { tool: "read", parameters: { filePath: `/f/${i}` }, step: 0, tokenCount: 100 * i })
        state.toolIdList.push(cid(i))
        return { id: `p_${i}`, type: "tool", callID: cid(i), tool: "read", state: { status: "completed", output: "x".repeat(40 * i) } }
    })
    const user = { info: { id: "u_view", sessionID: "ses_test", role: "user", time: { created: 1 }, agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" } },
        parts: [{ type: "text", text: "u", id: "u_view_p", messageID: "u_view", sessionID: "ses_test" }] }
    const messages: any[] = [user, { info: { id: RAW, sessionID: "ses_test", role: "assistant", time: { created: 2 } }, parts }]
    if (duplicate) messages.push({ info: { id: "a_dup", sessionID: "ses_test", role: "assistant", time: { created: 3 } },
        parts: [{ id: "p_dup", type: "tool", callID: cid(1), tool: "read", state: { status: "completed", output: "dup" } }] })
    let builds = 0
    const keys = state.toolParameters.keys.bind(state.toolParameters)
    // The fallback build's own argument is the only `toolParameters.keys()` call on these paths.
    state.toolParameters.keys = () => { builds++; return keys() }
    return { state, messages, builds: () => builds }
}

/** The pre-change path exactly: the same table, built from the same inputs, supplied by the caller. */
function supplied(management: boolean) {
    const s = scene(management)
    const table = buildManagementActiveView(s.state, s.messages, s.state.toolParameters.keys())
    const notice = insertManagementContext(s.state, config(), logger, s.messages, undefined, false, table)
    return { notice: plain(notice), messages: plain(s.messages), state: plain(s.state) }
}

for (const management of [false, true]) {
    const phase = management ? "a management phase" : "work phase"
    test(`item 5, ${phase}: output and state equal the pre-change path that built the table`, () => {
        // Injected rows carry Date.now() creation times; one clock for both arms keeps the comparison exact.
        const now = Date.now
        Date.now = () => 1_800_000_000_000
        try {
            const expected = supplied(management)
            const s = scene(management)
            const notice = insertManagementContext(s.state, config(), logger, s.messages)
            assert.deepEqual(differences(plain(notice), expected.notice), [])
            assert.deepEqual(differences(plain(s.messages), expected.messages), [])
            assert.deepEqual(differences(plain(s.state), expected.state), [])
            if (management) assert.ok(s.state.manageableIdMap.size > 0, "not vacuous: the management call consumed the table")
        } finally { Date.now = now }
    })
}

test("item 5: work phase builds no active table; a management phase builds exactly one", () => {
    const work = scene(false)
    insertManagementContext(work.state, config(), logger, work.messages)
    assert.equal(work.builds(), 0, "work phase: no consumer, no build")
    const management = scene(true)
    insertManagementContext(management.state, config(), logger, management.messages)
    assert.equal(management.builds(), 1, "management phase: built once, as before")
    const table = buildManagementActiveView(management.state, management.messages, management.state.toolParameters.keys())
    const handed = scene(true)
    insertManagementContext(handed.state, config(), logger, handed.messages, undefined, false, table)
    assert.equal(handed.builds(), 0, "a supplied table is used, never rebuilt")
})

// The one difference, disclosed: the build validated the transcript's raw identities as a side effect, so an
// ambiguous one failed the work-phase call that never used the table. A management phase still fails where
// the table is consumed, as before.
test("item 5 disclosed difference: an ambiguous raw identity fails only where the table is consumed", () => {
    const management = scene(true, true)
    assert.throws(() => insertManagementContext(management.state, config(), logger, management.messages),
        /ambiguous raw identity in candidate materialization/)
    const work = scene(false, true)
    assert.doesNotThrow(() => insertManagementContext(work.state, config(), logger, work.messages))
})

test("item 5 driver: an ordinary v2 work-phase request builds no inject active table", async () => {
    const h = await createA3Fixture()
    try {
        await h.prepare("msg_seed")
        await h.complete("msg_seed", 12_000)
        const policy = h.entry().policy!
        // Activation is sticky and saved (state.ts restore); a session that reached a management phase once stays
        // activated through its later work phases, as the 50-session venue's restored sessions are.
        policy.contextAwareness.activated = true
        const params = policy.toolParameters, keys = params.keys.bind(params)
        let builds = 0
        params.keys = () => { builds++; return keys() }
        try {
            const step = await h.prepare("msg_next")
            assert.ok(step.projection, "the request projected")
            assert.equal(h.entry().policy, policy, "same policy object across the request")
            assert.equal(policy.toolParameters, params, "same tool-parameter map: the counter observes the real site")
            assert.equal(policy.contextAwareness.activated, true, "not vacuous: injection ran past the activation gate")
            assert.equal(policy.contextAwareness.managementPhaseActive, false, "work phase")
            assert.equal(builds, 0)
        } finally { params.keys = keys }
    } finally { await h.close() }
})
