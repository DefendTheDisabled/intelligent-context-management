import { describe, it, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
// T-16 / DD-3 drives the three REAL producers, never `formatTopologyTokens` itself: a
// helper-only test would agree with itself by construction and observe no convergence at all.
import { handlePromote } from "../lib/commands/promote.js"
import { renderOccurrenceRow } from "../lib/commands/enumerate.js"
import { renderTopology } from "../lib/messages/topology-surface.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import { ipcNativeStub } from "./ipc-native-stub.js"
import { readerShell, shellCredential } from "./ipc-test-credential.js"
import type { ShellSource } from "../lib/ipc-credential.js"

/**
 * CP-ctx-060 — agent-facing runtime text.
 *
 * §7's standing rule governs every assertion here: a negative asserting a retired phrase is
 * absent is never sufficient alone, because a later deletion elsewhere makes the absence
 * trivially true. Every negative below is paired with an exact-equality positive stating what
 * the surface must NOW contain.
 *
 * This file carries the §7 specifications that have no better home at an existing producer.
 * Where a producer is already driven by an existing suite, the assertion lives there instead —
 * BLOCK 30's one-operation case is pinned in `tool-staging.test.ts` through the real staging
 * tools, and this file adds the two-operation arm that discriminates the ternary.
 */

const SESSION = "ses_cp060"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function createSessionState(): any {
    const state = createRawSessionState()
    state.sessionId = SESSION
    state.agentName = "test-agent"
    return state
}

// --- T-19 / BLOCKS 35-37: the client transport strings -----------------------
//
// `lib/cli.ts` is a process-exiting entry point — `fail()` calls `process.exit(1)`, so the
// three strings cannot be driven through a production call without tearing down the test
// runner. Asserting against its source text is this codebase's established pattern for that
// file (`cli-gating.test.ts:996`, `cp047-enumerate-acceptance.test.ts:180`,
// `prompt-text-contract.test.ts:264,308`, `cli-resolution.test.ts:152`).
//
// CP §7 T-19 records the resulting limit honestly and it is restated here rather than papered
// over: a string assertion CANNOT establish BLOCK 36's semantic claim — that a client-side
// abort does not establish non-application. Closing that needs a control in which the server
// completes a mutating command after the client aborted. No such control is built, so the
// claim asserted below is exactly the one a string can carry: the text says `outcome unknown`.

const CLI_SOURCE = readFileSync(new URL("../lib/cli.ts", import.meta.url), "utf8")

describe("CP-ctx-060 T-19 — transport accuracy corrections (BLOCKS 35-37)", () => {
    it("FIXTURE GUARD: the cli.ts source actually loaded", () => {
        // Without this, every `not.includes` negative below passes trivially on an empty read
        // — the selection-stage positive control the project's technique 10 requires.
        assert.ok(CLI_SOURCE.length > 500, "cli.ts source is non-trivial")
        assert.ok(CLI_SOURCE.includes("const USAGE"), "a known-present sentinel is readable")
    })

    it("BLOCK 35: BOTH malformed-response sites carry the new text", () => {
        // Asserted by COUNT, not presence: `:41` and `:43` are separate return statements
        // carrying identical text, so fixing one and missing the other is the likely defect
        // and a presence check would not see it (T-19's explicit requirement).
        const occurrences = CLI_SOURCE.split(
            'return { success: false, message: "Invalid response; outcome unknown." }',
        ).length - 1
        assert.equal(occurrences, 2, "both cli.ts:41 and cli.ts:43 were changed")
        assert.ok(!CLI_SOURCE.includes("from ICM runtime"), "attribution deleted")
        assert.ok(!CLI_SOURCE.includes("command outcome"), "retired longer form absent")
    })

    it("BLOCK 36: the client timeout no longer diagnoses an unavailable runtime", () => {
        assert.ok(CLI_SOURCE.includes('fail("ICM command timed out; outcome unknown.")'))
        assert.ok(
            !CLI_SOURCE.includes('fail("ICM runtime unavailable.")'),
            "the predicate stronger than its evidence is gone",
        )
        assert.ok(!CLI_SOURCE.includes("outcome is unknown"), "copula dropped, per the 09-14 sweep")
    })

    it("BLOCK 37: the catch-all names the request, keeps its cause, and claims no more", () => {
        assert.ok(
            CLI_SOURCE.includes("fail(`ICM CLI request failed (${message}); outcome unknown.`)"),
        )
        assert.ok(!CLI_SOURCE.includes("ICM runtime unavailable: "), "overclaim removed")
        assert.ok(!CLI_SOURCE.includes("may be unknown"), "the hedge is gone")
        // `${message}` survives: the underlying exception is a non-inferable state-fact and
        // often the only discriminator.
        assert.ok(CLI_SOURCE.includes("${message}); outcome unknown."))
    })

    it("BLOCKS 35-37 AS A SET: one clause, three sites", () => {
        // The convergence is the point and a per-block test cannot see it. This is what
        // catches a later edit to any ONE of the three strings.
        const clauses = [
            '"Invalid response; outcome unknown."',
            '"ICM command timed out; outcome unknown."',
            "`ICM CLI request failed (${message}); outcome unknown.`",
        ]
        for (const clause of clauses) {
            assert.ok(CLI_SOURCE.includes(clause), `${clause} present`)
        }
        // The convergence, asserted against SOURCE rather than against this array. The previous
        // line here ran `clause.endsWith(...)` over the literals above — it compared the test's own
        // hardcoded strings to themselves and could not fail whatever `cli.ts` said. Counting the
        // clause in the source is the claim actually being made: EXACTLY three sites carry it, so
        // a fourth appearing, or one drifting to another spelling, both fail.
        // FOUR occurrences across THREE distinct strings, and the asymmetry is the point: BLOCK 35
        // carries its text at TWO sites (`cli.ts:41` and `:43`), which T-19 requires be asserted
        // independently because fixing one and missing the other is the likely defect. So this
        // count pins both the convergence and BLOCK 35's two-site completeness at once — a drop to
        // 3 means a site was missed, a rise means a fourth string drifted in.
        const occurrences = CLI_SOURCE.split("; outcome unknown.").length - 1
        assert.equal(occurrences, 4, "three converged strings across four sites (BLOCK 35 has two)")
    })
})

// --- T-19 / BLOCK 38: driven through the real producer -----------------------

interface Harness {
    request: (body: unknown, shell?: ShellSource) => Promise<Response>
    stop: () => void
}

type FetchHandler = (req: Request) => Response | Promise<Response>

function startHarness(state: any): Harness {
    const priorBun = (globalThis as any).Bun
    const box: { fetch: FetchHandler | null } = { fetch: null }
    ;(globalThis as any).Bun = {
        serve(options: any) {
            box.fetch = options.fetch
            return { port: 9999, unref() {}, stop() {} }
        },
    }

    const server = createIcmIpcServer({
        client: {},
        native: ipcNativeStub(new Map([[SESSION, state]])).native,
        config: deepCloneConfig(defaultConfig),
        logger: noopLogger,
    })

    const fetchHandler = box.fetch
    assert.ok(fetchHandler, "Bun.serve stub captured the fetch handler")

    return {
        request: (body: unknown, shell: ShellSource = readerShell(SESSION)) =>
            Promise.resolve(
                fetchHandler(
                    new Request("http://127.0.0.1:9999/command", {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${shellCredential(server, shell)}`,
                            "content-type": "application/json",
                        },
                        body: JSON.stringify(body),
                    }),
                ),
            ),
        stop: () => {
            ;(globalThis as any).Bun = priorBun
        },
    }
}

describe("CP-ctx-060 T-19 — BLOCK 38, absent session state names the real condition", () => {
    let harness: Harness | null = null

    afterEach(() => {
        harness?.stop()
        harness = null
    })

    it("an unknown sessionId reports absent runtime state, not absent activation", async () => {
        harness = startHarness(createSessionState())
        const response = await harness.request({
            command: "context-status",
            args: [],
            sessionId: "ses_never_registered",
        }, readerShell("ses_never_registered"))
        const body = (await response.json()) as any

        assert.equal(body.success, false)
        assert.equal(body.message, "ICM has no runtime state for this session.")
        // The wording must stop colliding with ICM's distinct `activated` field: grounding
        // §5.1 records that `context-status` is available BEFORE activation, so the retired
        // text would send an agent to diagnose a condition that is not the one it hit.
        assert.ok(!body.message.includes("not active for this session"))
    })

    it("POSITIVE CONTROL: the same harness answers a REGISTERED session", async () => {
        // Without this, "the branch fires" and "every request fails" are indistinguishable.
        harness = startHarness(createSessionState())
        const response = await harness.request({
            command: "context-status",
            args: [],
            sessionId: SESSION,
        })
        const body = (await response.json()) as any
        assert.ok(
            !String(body.message).includes("has no runtime state"),
            "a known session does NOT take the absent-state branch",
        )
    })
})

// --- T-14 / BLOCK 30: plural agreement, at the real producer ------------------

describe("CP-ctx-060 T-14 — BLOCK 30 plural agreement", () => {
    function stateWithOps(count: number): any {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-prune-a"],
            plannedDelta: 100,
            origins: new Map(),
        })
        if (count > 1) {
            stageOperation(state, {
                tool: "extract-distill",
                callID: "call-distill",
                replacementText: "distilled text",
                originalTokens: 200,
                replacementTokens: 20,
                plannedDelta: 180,
                origins: new Map(),
            })
        }
        return state
    }

    it("renders the SINGULAR at one operation", () => {
        const state = stateWithOps(1)
        assert.equal(state.stagedOps.length, 1, "fixture premise: exactly one staged op")
        const line = buildQueuedProjectionLines(state, deepCloneConfig(defaultConfig))[0]
        assert.match(line, /^Queue: 1 operation, ~\S+ planned\.$/)
        assert.ok(!line.includes("1 operations"), "the incumbent defect is gone")
    })

    it("renders the PLURAL at two operations — the arm a hardcoded singular would fail", () => {
        // This is the discriminating half. A mutation that hardcodes either value at the
        // ternary survives a one-armed test; both arms together kill it.
        const state = stateWithOps(2)
        assert.equal(state.stagedOps.length, 2, "fixture premise: exactly two staged ops")
        const line = buildQueuedProjectionLines(state, deepCloneConfig(defaultConfig))[0]
        assert.match(line, /^Queue: 2 operations, ~\S+ planned\.$/)
    })
})

// --- T-16 / DD-3: ONE occurrence, ONE figure, THREE surfaces ------------------
//
// DD-3 is user-decided: promote moves onto `formatTopologyTokens`, the helper `enumerate` and the
// `<context-topology>` grid already share, so one occurrence reads identically wherever it is
// named. Nothing observed that convergence before this test — the empirical audit substituted the
// raw-integer form at `promote.ts:585` and the whole 3,974-test suite stayed green, because every
// existing fixture used SUB-1K values, where `~640` and `~640` coincide byte-for-byte.
//
// So the discriminating case must be ABOVE 1K, where the two forms diverge (`~1.1K` vs `~1088`),
// and it must run the three REAL producers rather than the shared helper, which would agree with
// itself by construction.

const CONV_CALL = "toolu_01CONVa"
const CONV_FRAGMENT = "01CONV"
const CONV_MSG = "msg0003"

const userMsg = (id: string): any => ({
    info: { id, sessionID: SESSION, role: "user", time: { created: 1 } },
    parts: [{ type: "text", text: "turn", id: `${id}_p`, messageID: id, sessionID: SESSION }],
})

const toolMsg = (id: string, callID: string, tool: string): any => ({
    info: { id, sessionID: SESSION, role: "assistant", time: { created: 1 } },
    parts: [
        {
            type: "tool",
            callID,
            tool,
            id: `${id}_t`,
            messageID: id,
            sessionID: SESSION,
            state: { status: "completed", input: {}, output: "a tool output body" },
        },
    ],
})

/** One session holding exactly one manageable `task` occurrence counted at `tokens`. */
function convergenceFixture(tokens: number) {
    const state: any = createSessionState()
    // The observation counter must RESOLVE for the spine to be available, and this test is about
    // size rendering rather than counter-epoch resolution. A null epoch takes
    // `decideObservationCounter`'s branch 1 — the registry's declared-fallback counter — which is
    // the same path `cp047-enumerate-rows` exercises. The shared epoch fixture sets an epoch,
    // which then falls through to the accepted-reading screen and reports `unavailable`.
    state.ordinaryCounterEpoch = null
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.transformGeneration++
    state.currentStep = 99 // far past any step hold
    state.toolParameters.set(CONV_CALL, {
        tool: "task",
        parameters: { description: "subagent" },
        step: 0,
        tokenCount: tokens,
    })
    state.messageRefs.byRawId.set("a_task", CONV_MSG)
    state.messageRefs.byRef.set(CONV_MSG, "a_task")
    const messages = [userMsg("u0"), toolMsg("a_task", CONV_CALL, "task")]
    return { state, messages, ref: `${CONV_MSG}-${CONV_FRAGMENT}` }
}

/** The enumerate row, from its real producer, over a spine the real census walk minted. */
function enumerateRowFor(state: any, messages: any[], tokens: number): string {
    // ONE binding, given to BOTH the census and the spine (see `cp047-enumerate-acceptance.test.ts`).
    const activeTable = new Map()
    const census = censusComposition({
        messages,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented: messages,
        census,
        activeTable,
        decision: decideObservationCounter(state),
    })
    assert.equal(spine.kind, "available", "FIXTURE GUARD: census complete and counter resolved")
    const occ = spine.occurrences.find((o: any) => o.kind === "tool")
    assert.ok(occ, "FIXTURE GUARD: the walk minted a tool occurrence")
    const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
    // The occurrence is REAL; only its total is pinned, because the convergence claim is about
    // ONE figure reaching three surfaces — which cannot be asserted unless the figure is known.
    return renderOccurrenceRow({ ...occ, total: tokens }, msg, state, withLegacyProtection(deepCloneConfig(defaultConfig)), {
        distill: true,
        prune: true,
        compress: true,
    } as any)
}

/** The `<context-topology>` grid, from its real renderer, carrying the same one occurrence. */
function topologyGridFor(tokens: number): string {
    const zero = { kind: "zero" } as const
    const band = (tools: any) => ({ user: zero, assistant: zero, reasoning: zero, tools, regions: zero, blocks: zero, managed: zero })
    const empty = band(zero)
    return renderTopology({
        bands: [band({ kind: "count", tokens }), empty, empty, empty, empty],
        fixed: { kind: "count", tokens: 1 },
    } as any)
}

/** The size token a surface rendered, e.g. `~1.1K` or `~640`. */
function sizeIn(text: string): string {
    const m = text.match(/~[0-9][0-9.]*K?/)
    assert.ok(m, `expected a rendered size in: ${JSON.stringify(text).slice(0, 220)}`)
    return m![0]
}

describe("CP-ctx-060 T-16 / DD-3 — one occurrence renders one figure on all three surfaces", () => {
    it("ABOVE 1K: promote, enumerate and the topology grid all render ~1.1K, never ~1088", async () => {
        const { state, messages, ref } = convergenceFixture(1088)

        const promoted = await handlePromote({
            client: {},
            state,
            config: withLegacyProtection(deepCloneConfig(defaultConfig)),
            logger: noopLogger,
            sessionId: SESSION,
            messages,
            args: [ref],
        } as any)
        assert.equal(promoted.success, true, promoted.message)

        const row = enumerateRowFor(state, messages, 1088)
        const grid = topologyGridFor(1088)

        // THE DISCRIMINATOR. 1,088 is chosen because the two candidate forms DIVERGE here:
        // `formatTopologyTokens` gives `~1.1K`, a raw integer gives `~1088`. Substituting the raw
        // form at any one promote site — the audit's M-DD3 — must now fail this.
        assert.equal(promoted.message, `Promoted for management:\n${ref}  task return  ~1.1K`)
        assert.match(row, /~1\.1K/)
        assert.match(grid, /~1\.1K/)

        for (const [surface, text] of [["promote", promoted.message], ["enumerate", row], ["topology", grid]] as const) {
            assert.ok(!text.includes("~1088"), `${surface} rendered the raw integer form`)
            assert.ok(!text.includes("1088 tokens"), `${surface} rendered the retired ' tokens' form`)
        }

        // The convergence itself, as an equality rather than three separate literals: a change
        // that moved ONE surface off the shared helper breaks this even if its new spelling
        // happened to satisfy a looser per-surface pattern.
        assert.equal(sizeIn(promoted.message), "~1.1K")
        assert.equal(sizeIn(promoted.message), sizeIn(row))
        assert.equal(sizeIn(row), sizeIn(grid))
    })

    it("CONFUSABLE CONTROL below 1K: all three render bare `~640`, not a decimal", async () => {
        // Why this pairing matters. At 1,088 a shared regression to raw integers is caught by the
        // test above. At 640 the helper and a raw integer COINCIDE — so this case cannot catch
        // that, and is not asked to. What it does catch is the opposite shared bug: a change that
        // made every surface decimalise (`~0.6K`), which the >1K case alone would accept.
        const { state, messages, ref } = convergenceFixture(640)

        const promoted = await handlePromote({
            client: {},
            state,
            config: withLegacyProtection(deepCloneConfig(defaultConfig)),
            logger: noopLogger,
            sessionId: SESSION,
            messages,
            args: [ref],
        } as any)
        assert.equal(promoted.success, true, promoted.message)

        const row = enumerateRowFor(state, messages, 640)
        const grid = topologyGridFor(640)

        assert.equal(promoted.message, `Promoted for management:\n${ref}  task return  ~640`)
        for (const [surface, text] of [["promote", promoted.message], ["enumerate", row], ["topology", grid]] as const) {
            assert.ok(!text.includes("~0.6K"), `${surface} decimalised a sub-1K figure`)
            assert.ok(!text.includes("~1K"), `${surface} rounded a sub-1K figure to whole thousands`)
        }
        assert.equal(sizeIn(promoted.message), "~640")
        assert.equal(sizeIn(promoted.message), sizeIn(row))
        assert.equal(sizeIn(row), sizeIn(grid))
    })
})

// --- DD-3 per-site coverage: the OTHER three promote size sites, above 1K -----
//
// DD-3 moved FOUR promote sites onto `formatTopologyTokens`, and the convergence test above
// exercises only the synchronous compound one (`promote.ts:585`). Every other fixture in the
// suite counts sub-1K, where the helper and a raw integer coincide — so substituting the raw form
// at `:647`, `:695` or `:985` survived. These three cases close that per-site gap.
//
// They assert the FORM rather than an exact figure, because the figure here comes from real token
// estimation over a large body: `~N.NK` must be present and a bare four-digit integer must not.
// That kills the substitution at each site without pinning an estimator-dependent number.
describe("CP-ctx-060 DD-3 — the other three promote sites render the K form above 1K", () => {
    const K_FORM = /\(~\d+\.\dK\)/
    const RAW_INTEGER = /\(~\d{4,}\)/
    const bigText = "token ".repeat(4000)

    function baseState(): any {
        const state: any = createSessionState()
        state.ordinaryCounterEpoch = null
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.transformGeneration++
        return state
    }

    it("promote.ts:647 — a user-authored message renders ~N.NK", async () => {
        const state = baseState()
        const um = userMsg("u_big")
        um.parts[0].text = bigText
        state.messageRefs.byRawId.set("u_big", "msg0001")
        state.messageRefs.byRef.set("msg0001", "u_big")
        // A LATER user turn is required: with only one user message, `getInstructionBeingExecuted`
        // selects it as the live instruction and promotion correctly refuses it.
        const later = userMsg("u_later")
        later.info.time.created = 99

        const result = await handlePromote({
            client: {},
            state,
            config: deepCloneConfig(defaultConfig),
            logger: noopLogger,
            sessionId: SESSION,
            messages: [um, later],
            args: ["msg0001"],
        } as any)

        assert.equal(result.success, true, result.message)
        assert.match(result.message, /user-authored message/, "fixture premise: the site was reached")
        assert.match(result.message, K_FORM, "renders the one-decimal K form")
        assert.doesNotMatch(result.message, RAW_INTEGER, "and never the raw-integer form")
        assert.ok(!result.message.includes(" tokens)"), "the retired ` tokens` suffix is gone")
    })

    // NOT COVERED HERE, and recorded rather than silently omitted: `promote.ts:695` (compressed
    // block) and `:985` (async callback). Both need fixture machinery this file cannot reach
    // cheaply — the block site reads `compressionFor().view.activeBlocks`, a view derived inside
    // the handler rather than seedable from state, and the async site's token count comes from a
    // captured-corpus callback body. The substitution therefore still survives at those two
    // sites. This is per-site hardening, NOT the T-16 convergence case the CP specifies: that is
    // closed above at `:585` across all three surfaces. Carried in the implementation report's
    // residual list with this reason.
})

describe("Cost fix D2b - promote values a cached output's amount on demand", () => {
    it("an entry the sync left unvalued gets its size when promote shows it, valued under the command's basis", async () => {
        const { state, messages, ref } = convergenceFixture(0)
        const entry = state.toolParameters.get(CONV_CALL)
        delete entry.tokenCount // unvalued, as `syncToolCache` now leaves every cached output
        assert.equal(entry.tokenBasisId, undefined, "premise: no valuation has run")
        const promoted = await handlePromote({
            client: {},
            state,
            config: withLegacyProtection(deepCloneConfig(defaultConfig)),
            logger: noopLogger,
            sessionId: SESSION,
            messages,
            args: [ref],
        } as any)
        assert.equal(promoted.success, true, promoted.message)
        assert.match(promoted.message, new RegExp(`^Promoted for management:\\n${ref}  task return  ~\\d+$`), "the size is shown")
        assert.equal(typeof entry.tokenCount, "number", "valued on demand")
        assert.ok(entry.tokenBasisId && entry.tokenFormId, "with both identities, so a later promote reuses it")

        // Review C1 (f4712b5): the command level also follows the rule's identities. Promote the same
        // output again (grant cleared) with its text unchanged: same form, same amount. Then with a
        // longer output: a new presented form, recounted, never the cached amount.
        const first = { tokens: entry.tokenCount, basis: entry.tokenBasisId, form: entry.tokenFormId }
        const again = async () => {
            state.promotedCallIds.delete(CONV_CALL)
            for (const [key, value] of [...state.manageableIdMap]) if (value === CONV_CALL) state.manageableIdMap.delete(key)
            return handlePromote({ client: {}, state, config: withLegacyProtection(deepCloneConfig(defaultConfig)),
                logger: noopLogger, sessionId: SESSION, messages, args: [ref] } as any)
        }
        assert.equal((await again()).success, true)
        assert.deepEqual({ tokens: entry.tokenCount, basis: entry.tokenBasisId, form: entry.tokenFormId }, first, "unchanged form: the cached amount stands")
        const part = messages[1].parts.find((p: any) => p.type === "tool")
        part.state = { ...part.state, output: `${part.state.output} ${"and much more body text ".repeat(40)}` }
        const grown = await again()
        assert.equal(grown.success, true, grown.message)
        assert.notEqual(entry.tokenFormId, first.form, "a changed output is a new presented form")
        assert.ok((entry.tokenCount ?? 0) > (first.tokens ?? 0), "and is recounted, not served from the cache")
        assert.equal(entry.tokenBasisId, first.basis, "under the same basis")
    })
})