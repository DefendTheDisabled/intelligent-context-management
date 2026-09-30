/**
 * CP-ctx-047 §7 item 1 — the ADAPTER: proof that the census RUNS.
 *
 * Chunks 1-9 built the census (§2), the `body-protected` overlay (§5.2), the banded composition
 * (§3.1) and the renderer. Every one of them was fully tested and NONE had a production caller —
 * "the census exists" and "the census runs" are separate milestones, and §10.1's step 3 names only
 * the first. These tests are the second.
 *
 * WHAT THIS FILE DOES AND DOES NOT COVER, stated because the gap is the interesting part. There
 * are three seams:
 *
 *   1. `buildTopologyBlock(...)`                  — transform state becomes a rendered block
 *   2. `insertManagementContext(..., topologyBlock)` — a block reaches U1
 *   3. `hooks.ts` joining 1 to 2                  — NOT COVERED HERE
 *
 * Seams 1 and 2 are both driven below, at their real entry points. Seam 3 is the join, and driving
 * it needs the whole transform harness. Naming it is deliberate: a file that tested both ends and
 * implied end-to-end coverage would be asserting something it never exercised, which is the same
 * shape as a guard that cannot fail. What would close it is a transform-level test that runs the
 * hook and asserts a grid appears without anyone handing it one.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createRawSessionState,
    recordAliasProvenance,
    establishTestOrdinaryEpoch,
    TEST_REQUEST_OBSERVATION,
} from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { buildTopologyBlock } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { assignMessageRefs } from "../lib/message-ids.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

const TEST_XDG = join(tmpdir(), `icm-cp047-adapter-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp047_adapter"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

const A_READ = "call_aread0aaaaaa"
const B_READ = "call_bread0bbbbbb"

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

const readPart = (callID: string, output: string, messageID: string): any => ({
    type: "tool",
    id: `p-${callID}`,
    callID,
    tool: "read",
    messageID,
    sessionID: SES,
    state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
})

/**
 * The assistant carries a provider reading so `fixed` has its first endpoint (§2.6). Without it
 * the tier renders `unavailable`, which is correct behaviour but would make every grid assertion
 * below test the degenerate path instead of the real one.
 */
function conversation(): any[] {
    return [
        {
            info: {
                id: "u_first",
                sessionID: SES,
                role: "user",
                time: { created: 100 },
                ...PROMPT_FIELDS,
            },
            parts: [
                {
                    type: "text",
                    text: "OPENING INSTRUCTION ".repeat(20),
                    id: "u_first_p",
                    messageID: "u_first",
                    sessionID: SES,
                },
            ],
        },
        {
            info: {
                id: "a1",
                sessionID: SES,
                role: "assistant",
                time: { created: 200 },
                // CP-ctx-058 L4b: this is THE first reading — it carries the input-side total the
                // fixed tier subtracts from — so it must be attributable. Duty unchanged; see the
                // rationale in `cp047-fixed-tier.test.ts`.
                providerID: "anthropic",
                modelID: "claude-opus-5",
                tokens: { input: 40_000, output: 500, cache: { read: 0, write: 12_000 } },
            },
            parts: [
                {
                    type: "text",
                    text: "FIRST REPLY ".repeat(30),
                    id: "a1_t",
                    messageID: "a1",
                    sessionID: SES,
                },
                readPart(A_READ, "AAAA ".repeat(200), "a1"),
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES },
            ],
        },
        {
            info: { id: "a2", sessionID: SES, role: "assistant", time: { created: 300 } },
            parts: [
                {
                    type: "text",
                    text: "SECOND REPLY ".repeat(30),
                    id: "a2_t",
                    messageID: "a2",
                    sessionID: SES,
                },
                readPart(B_READ, "BBBB ".repeat(200), "a2"),
                { type: "step-finish", id: "sf2", messageID: "a2", sessionID: SES },
            ],
        },
        {
            info: {
                id: "u_current",
                sessionID: SES,
                role: "user",
                time: { created: 400 },
                ...PROMPT_FIELDS,
            },
            parts: [
                {
                    type: "text",
                    text: "THE LIVE INSTRUCTION ".repeat(20),
                    id: "u_current_p",
                    messageID: "u_current",
                    sessionID: SES,
                },
            ],
        },
    ]
}

function makeConfig(caps: { prune: boolean; distill: boolean; compress: boolean }): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.compactionAuto = false
    config.tools.prune.permission = caps.prune ? "allow" : "deny"
    config.tools.distill.permission = caps.distill ? "allow" : "deny"
    config.tools.compress.permission = caps.compress ? "allow" : "deny"
    return config
}

function stateFor(): any {
    const state: any = createRawSessionState()
    state.sessionId = SES // MUST match every message's sessionID
    // §2.7's six-step decision needs BOTH endpoints: an accepted reading AND a current request to
    // screen it against. Establishing only the epoch leaves step 3 answering `unavailable (no
    // current request to screen against)` - a CORRECT product answer that would have made every
    // grid assertion below silently exercise the degenerate path instead of the real one.
    establishTestOrdinaryEpoch(state)
    state.modelLimitsFor = TEST_REQUEST_OBSERVATION
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 218_000
    state.modelContextLimit = 250_000
    state.modelInputLimit = 0
    state.managementEntryTokenCount = 200_000
    state.resolvedMode = "optimize"
    state.phaseReason = "agent-initiated"
    state.managementListInitialized = false
    state.manageableIdMapFrozen = false
    for (const callID of [A_READ, B_READ]) {
        state.toolParameters.set(callID, {
            tool: "read",
            parameters: { filePath: `${callID}.txt` },
            step: 0,
            tokenCount: 500,
        })
        state.toolIdList.push(callID)
    }
    return state
}

/** Everything the adapter needs, assembled the way `hooks.ts` assembles it. */
function adapterInput(overrides: any = {}): any {
    // THE TWO ARRAYS MUST GENUINELY DIFFER, or a mutation swapping them is unkillable - two
    // identical copies make the distinction the adapter exists to preserve invisible to every
    // assertion. In production they differ by exactly this: compression folds early messages out
    // of the presented array while the stored array keeps them. Dropping the opening user message
    // from `presented` reproduces that, and it is load-bearing for `fixed`, whose two endpoints
    // §2.6 defines against the STORED array - derived from `presented` the tier goes unavailable,
    // which is what makes "derive `fixed` from the wrong array" a killable error.
    //
    // It must drop the opening exchange THROUGH the first token-bearing assistant, not merely the
    // first message: leaving that assistant in both arrays makes `findFirstProviderReading` return
    // the SAME message either way, and the swap stays invisible. Slicing one message short was the
    // first attempt here and the mutation survived it.
    const raw = conversation()
    const presented = conversation().slice(2)
    const state = overrides.state ?? stateFor()
    // CP-ctx-058 L4 fixes 2 (R2): attribute the readings in `raw`, which is what
    // `findFirstProviderReading` consumes. An alias on `info` is not attribution, and an
    // unattributable first reading now withholds the fixed tier — which changes this block enough
    // to fail its grid guard. Duty unchanged; see `recordAliasProvenance`.
    recordAliasProvenance(state, raw as any)
    assignMessageRefs(state, presented as any)
    const activeTable = buildManagementActiveView(state, presented as any, state.toolParameters.keys())
    return {
        state,
        presented,
        raw,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        enabled: { prune: true, distill: true },
        protectedTools: [],
        // CP-ctx-067 Part A: the two managed-content relations as they were hard-wired before it, so
        // the column still APPLIES under all-tools here (`cp067-protection-config.test.ts` owns the
        // omission under the new defaults).
        ...LEGACY_MANAGED_PROTECTION,
        countText: (t: string) => Math.ceil(t.length / 4),
        ...overrides,
    }
}

/** Collect every text/output string injection produced, the way the incumbent tests read U1/U2. */
function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

describe("CP-ctx-047 §7 item 1 - the adapter RUNS the census", () => {
    it("FIXTURE GUARD: with every class supplied the census completes and a real grid renders", () => {
        const block = buildTopologyBlock(adapterInput())
        // If this fails the fixture is malformed, not the product: every later assertion about
        // band rows and columns presupposes a COMPLETE walk rather than the unavailable template.
        assert.ok(
            !block.includes("unavailable ("),
            `fixture premise broken - the walk did not complete OR the counter did not validate. ` +
                `BOTH reach this form (§2.6's incomplete gate and §2.7's unavailable decision), so ` +
                `read the cause rather than assuming the census. Block was:\n${block}`,
        )
        assert.ok(block.startsWith("<context-topology>"), "block is not the topology element")
    })

    it("renders §3.1's five bands and the fixed line", () => {
        const block = buildTopologyBlock(adapterInput())
        for (const label of ["1 (0-20%)", "2 (20-40%)", "3 (40-60%)", "4 (60-80%)", "5 (80-100%)"]) {
            assert.ok(block.includes(label), `missing band row ${label}`)
        }
        assert.ok(block.includes("fixed"), "missing the fixed line")
        assert.ok(block.includes("system prompt, tool definitions"), "missing the fixed label")
        assert.ok(block.includes("body-protected"), "body-protected column absent under all-tools")
    })

    it("§2.6 STRUCTURAL: omitting a snapshot class yields `unavailable`, never a partial grid", () => {
        const withBlocks = buildTopologyBlock(adapterInput())
        const withoutBlocks = buildTopologyBlock(adapterInput({ activeBlocks: undefined }))
        // The pair is the whole point: the SAME fixture differing only in whether a class was
        // walked must produce a grid in one case and the compact unavailable form in the other.
        assert.ok(!withBlocks.includes("unavailable ("), "supplied case should render a grid")
        assert.ok(withoutBlocks.includes("unavailable ("), "omitted case should be unavailable")
        assert.ok(
            !withoutBlocks.includes("1 (0-20%)"),
            "unavailable must SUPPRESS the grid, not render a partial one",
        )
    })

    it("compress-only OMITS body-protected, and that is not the same as a zero", () => {
        const compressOnly = buildTopologyBlock(
            adapterInput({ enabled: { prune: false, distill: false } }),
        )
        const allTools = buildTopologyBlock(adapterInput())
        assert.ok(!compressOnly.includes("body-protected"), "column must be omitted entirely")
        assert.ok(allTools.includes("body-protected"), "control: column present under all-tools")
        // Discriminates omission from an applicable-but-empty column, which renders a zero row.
        assert.ok(compressOnly.includes("1 (0-20%)"), "composition still renders in compress-only")
    })

    it("the U-5 checkpoint variant omits body-protected while keeping composition", () => {
        const checkpoint = buildTopologyBlock(adapterInput({ omitBodyProtected: true }))
        assert.ok(!checkpoint.includes("body-protected"), "authority column must be absent")
        assert.ok(checkpoint.includes("managed"), "managed is composition and must remain")
        assert.ok(checkpoint.includes("1 (0-20%)"), "bands must still render")
    })

    // CP-ctx-067 Part A T6 — the column's question does not apply when no relation it counts is
    // configured, so under the defaults it is omitted rather than rendering zeros every time. The
    // legend clause follows the same function (T7 in `cp067-protection-config.test.ts`).
    it("CP-ctx-067 T6: under the defaults (S empty, both keys off) the column is omitted", () => {
        const defaults = buildTopologyBlock(
            adapterInput({ protectedDistilledOutputs: false, protectedCompressedBlocks: false }),
        )
        assert.ok(!defaults.includes("body-protected"), "column omitted under the defaults")
        assert.ok(defaults.includes("managed"), "composition still renders")
        assert.ok(defaults.includes("1 (0-20%)"), "bands still render")
    })

    it("CP-ctx-067 T6: any one counted relation configured brings the column back", () => {
        const off = { protectedDistilledOutputs: false, protectedCompressedBlocks: false }
        const cases: Array<[string, any, boolean]> = [
            ["S nonempty", { ...off, protectedTools: ["read"] }, true],
            ["distilled on", { ...off, protectedDistilledOutputs: true }, true],
            ["blocks on, prune enabled", { ...off, protectedCompressedBlocks: true }, true],
            [
                "blocks on, prune disabled (blocks are prune-only)",
                { ...off, protectedCompressedBlocks: true, enabled: { prune: false, distill: true } },
                false,
            ],
            [
                "distilled on, but no body tool enabled",
                { ...off, protectedDistilledOutputs: true, enabled: { prune: false, distill: false } },
                false,
            ],
        ]
        for (const [name, overrides, expected] of cases) {
            const block = buildTopologyBlock(adapterInput(overrides))
            assert.equal(block.includes("body-protected"), expected, name)
        }
    })

    // REMOVED (audit B1) - "callbackVerdictsFrom carries identity only, and drops unclassified
    // outcomes". It hand-built `{kind:"classified", messageId, partId, regionKey, ...}` through a
    // `Map<string, any>`: precisely the FLATTENED object the broken implementation expected, and a
    // shape `classifyAsyncTaskReturnPart` never emits. It even asserted `regionKey === "rk1"`, a
    // field the real classification has no equivalent of. Passing green, it certified a contract
    // the producer never signed - so re-pointing it here, or adding mutations to it, would have
    // preserved the wrong contract rather than caught it.
    //
    // BOTH properties it guarded survive, driven from the real producer over captured host bytes,
    // in `tests/cp047-callback-verdict-join.test.ts`: identity-only carriage with no stale
    // `bodyStart`/`bodyEnd` ("a genuine classification becomes exactly one verdict, with identity
    // from the witness"), and declined outcomes yielding nothing ("CONTROL: an unpaired callback
    // yields no verdict"). Deleted rather than relocated, because a hand-built input at THIS
    // boundary is the defect class itself.
})

describe("CP-ctx-047 §3.3 - the block reaches U1", () => {
    it("a supplied block lands in the injected content", () => {
        const state = stateFor()
        const presented = conversation()
        assignMessageRefs(state, presented as any)
        const before = presented.length
        insertManagementContext(
            state,
            makeConfig({ prune: true, distill: true, compress: true }),
            noopLogger,
            presented as any,
            undefined,
            false,
            undefined,
            "<context-topology>SENTINEL</context-topology>",
        )
        assert.ok(presented.length > before, "injection appended nothing")
        assert.ok(
            injectedText(presented).includes("<context-topology>SENTINEL</context-topology>"),
            "the supplied topology block never reached the injected content",
        )
    })

    it("NEGATIVE CONTROL: with no block supplied nothing topology-shaped is injected", () => {
        const state = stateFor()
        const presented = conversation()
        assignMessageRefs(state, presented as any)
        insertManagementContext(
            state,
            makeConfig({ prune: true, distill: true, compress: true }),
            noopLogger,
            presented as any,
        )
        assert.ok(
            !injectedText(presented).includes("<context-topology>"),
            "a topology element appeared without one being supplied",
        )
    })
})
