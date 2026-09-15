import { describe, it, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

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
            assert.ok(clause.endsWith('; outcome unknown."') || clause.endsWith("; outcome unknown.`"))
        }
    })
})

// --- T-19 / BLOCK 38: driven through the real producer -----------------------

interface Harness {
    request: (body: unknown) => Promise<Response>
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
        client: { session: { messages: async () => ({ data: [] }) } },
        sessions: new Map([[SESSION, state]]),
        config: deepCloneConfig(defaultConfig),
        logger: noopLogger,
    })

    const fetchHandler = box.fetch
    assert.ok(fetchHandler, "Bun.serve stub captured the fetch handler")

    return {
        request: (body: unknown) =>
            Promise.resolve(
                fetchHandler(
                    new Request("http://127.0.0.1:9999/command", {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${server.token}`,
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
        })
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
