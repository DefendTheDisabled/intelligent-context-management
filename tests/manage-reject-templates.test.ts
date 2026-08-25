import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { createSessionState } from "../lib/state/state.js"
import { createDistillTool } from "../lib/tools/distill.js"
import type { CommitBoundary, ToolRevision } from "../lib/state/types.js"

/**
 * CP-038 §4.15.6 — per-ref reject causes for `extract-distill`, proved by discrimination.
 *
 * The contract these tests exist to hold is not "each string appears somewhere". Before this
 * change `distill.ts` already *had* a reject string for all six of its sites; the defect was
 * that they were the SAME string. So the load-bearing assertion here is the distinctness
 * check at the end of each table: every cause must produce a string no other cause produces.
 * A regression that re-collapsed two causes would leave both individually "present" and only
 * that assertion would catch it.
 *
 * Fixtures, not assertions: each case builds the state and messages that genuinely put the
 * occurrence in its §2.13 variant, and reads the tool's real result. Nothing asserts against
 * an internal.
 */

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(overrides: any = {}): any {
    return {
        manageNotification: "none",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            stepProtection: 0,
            ...overrides.contextAwareness,
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
            ...overrides.tools,
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        ...overrides,
    }
}

const REF = "msg0001-aaaaaa"
const CALL = "call-target"

function toolPart(opts: {
    tool?: string
    status?: string
    output?: string
    input?: any
    callID?: string
}): any {
    const status = opts.status ?? "completed"
    return {
        type: "tool",
        id: `part-${opts.callID ?? CALL}`,
        callID: opts.callID ?? CALL,
        tool: opts.tool ?? "read",
        state: {
            status,
            input: opts.input ?? { filePath: "target.txt" },
            ...(status === "completed" ? { output: opts.output ?? "RAW OUTPUT ".repeat(60) } : {}),
            ...(status === "error" ? { error: "boom" } : {}),
        },
    }
}

function conversation(part: any, role: "assistant" | "user" = "assistant"): any[] {
    return [
        {
            info: { id: "u1", sessionID: "ses_rejects", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "go" }],
        },
        {
            info: { id: "a1", sessionID: "ses_rejects", role, time: { created: 200 } },
            parts: [part],
        },
    ]
}

function makeState(opts: { tool?: string; mapped?: boolean; mapTo?: string } = {}): any {
    const state: any = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    state.managementEntryTokenCount = 800
    if (opts.mapped !== false) state.manageableIdMap.set(REF, opts.mapTo ?? CALL)
    state.manageableIdMapFrozen = true
    // Seeding `toolParameters` here would be theatre: `syncToolCache` runs inside the tool
    // before validation and rebuilds the cache from `messages`. A metadata miss is therefore
    // reachable only when the mapped callID has no tool part to sync from — which is exactly
    // the stale-map case the code comments describe, and how the fixture below builds it.
    return state
}

/** A surviving revision: `legacy-message` survives while its message is in raw. */
function revise(state: any, representation: ToolRevision["representation"]): void {
    const commit: CommitBoundary = { kind: "legacy-message", messageId: "a1" }
    state.manage.revisions[CALL] = [{ representation, commit }]
}

async function distill(state: any, messages: any[], config = makeConfig()): Promise<string> {
    const client: any = {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
    const tool = createDistillTool({
        client,
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    } as any) as any
    return (await tool.execute(
        { targets: [{ id: REF, distillation: "short core" }] },
        { sessionID: null as any, messageID: "" },
    )) as string
}

describe("CP-038 §4.15.6 — extract-distill per-ref reject causes", () => {
    // Each entry: a fixture that genuinely produces the variant, and the §4.15.6 string.
    const cases: Array<{ cause: string; run: () => Promise<string>; expect: string }> = [
        {
            cause: "identity — ref resolves to no callID",
            run: () => distill(makeState({ mapped: false }), conversation(toolPart({}))),
            expect: `${REF}: no matching tool output — check the compound ref against <manageable-outputs>.`,
        },
        {
            cause: "identity — stale map entry, callID has no tool part to sync from",
            run: () =>
                distill(makeState({ mapTo: "call-ghost" }), conversation(toolPart({}))),
            expect: `${REF}: no matching tool output — check the compound ref against <manageable-outputs>.`,
        },
        {
            cause: "authority — protected tool, not promoted",
            run: () =>
                distill(
                    makeState({ tool: "task" }),
                    conversation(toolPart({ tool: "task" })),
                    makeConfig({ tools: { settings: { protectedTools: ["task"] } } }),
                ),
            expect: `${REF}: protected — run \`icm-cmd promote ${REF}\` first.`,
        },
        {
            cause: "hard guard — protected file path",
            run: () =>
                distill(
                    makeState(),
                    conversation(toolPart({})),
                    makeConfig({ protectedFilePatterns: ["**/target.txt"] }),
                ),
            expect: `${REF}: protected file path — not manageable.`,
        },
        {
            cause: "hard guard — user message",
            run: () => distill(makeState(), conversation(toolPart({}), "user")),
            expect: `${REF}: user message — not manageable.`,
        },
        {
            cause: "nonterminal — running",
            run: () => distill(makeState(), conversation(toolPart({ status: "running" }))),
            expect: `${REF}: still running — manage it once it has completed.`,
        },
        {
            cause: "nonterminal — pending",
            run: () => distill(makeState(), conversation(toolPart({ status: "pending" }))),
            expect: `${REF}: still pending — manage it once it has completed.`,
        },
        {
            cause: "bodyless — overflow-withheld",
            run: () => {
                const state = makeState()
                state.overflowWithheldCallIds.add(CALL)
                return distill(state, conversation(toolPart({})))
            },
            expect: `${REF}: no live body to distill (its output is in storage only).`,
        },
        {
            cause: "legacy-opaque — migrated question replacement",
            run: () => {
                const state = makeState({ tool: "question" })
                revise(state, {
                    kind: "legacy-opaque",
                    form: "question",
                    text: "migrated",
                    questionInput: "raw",
                })
                return distill(state, conversation(toolPart({ tool: "question" })))
            },
            expect: `${REF}: a migrated question replacement can't be re-refined; compress can still fold its containing message.`,
        },
        {
            cause: "full-part-removed — already-pruned edit",
            run: () => {
                const state = makeState({ tool: "edit" })
                revise(state, { kind: "prune" })
                return distill(state, conversation(toolPart({ tool: "edit" })))
            },
            expect: `${REF}: this part was already removed — nothing to distill.`,
        },
        {
            cause: "no-body — already an ordinary prune stub",
            run: () => {
                const state = makeState()
                revise(state, { kind: "prune" })
                return distill(state, conversation(toolPart({})))
            },
            expect: `${REF}: already a stub — nothing to distill.`,
        },
        {
            cause: "question-form — raw completed question",
            run: () =>
                distill(makeState({ tool: "question" }), conversation(toolPart({ tool: "question" }))),
            expect: `${REF}: a question output keeps its answer verbatim and can't be extract-distilled; prune scrubs its inputs instead.`,
        },
        {
            cause: "error-form — raw errored output",
            run: () => distill(makeState(), conversation(toolPart({ status: "error" }))),
            expect: `${REF}: an error output can't be extract-distilled; prune scrubs its inputs and keeps the error.`,
        },
        {
            cause: "edit-write-invisible — raw completed edit",
            run: () => distill(makeState({ tool: "edit" }), conversation(toolPart({ tool: "edit" }))),
            expect: `${REF}: an edit/write output has no distillable body; prune removes the whole part.`,
        },
    ]

    for (const c of cases) {
        it(`${c.cause}`, async () => {
            const result = await c.run()
            assert.ok(
                result.includes(c.expect),
                `expected the ${c.cause} template.\n  got: ${result}`,
            )
            // Every reject in this table is an all-target failure, so the tool reports the
            // failure header rather than a queued plan.
            assert.ok(result.startsWith("Extract-distill failed for all targets:"))
        })
    }

    it("POSITIVE CONTROL: a raw ordinary completed output is SUPPORTED, not rejected", async () => {
        // Without this the table proves only that distill can refuse. Distinctness among
        // refusals is worthless if every target now refuses.
        const result = await distill(makeState(), conversation(toolPart({})))
        assert.ok(result.startsWith("Queued extract-distill for 1 target(s):"), result)
    })

    it("DISCRIMINATION: no two distinct causes emit the same string", async () => {
        // The actual §4.15.6 contract. The old code satisfied "a reject string exists" for
        // all six of its sites while failing this, because the string was identical.
        const byCause = new Map<string, string>()
        for (const c of cases) byCause.set(c.cause, await c.run())

        // The two identity fixtures are deliberately one cause with two entry points, so
        // they are expected to agree; every other pair must differ.
        const identity = [...byCause].filter(([cause]) => cause.startsWith("identity"))
        assert.equal(identity.length, 2)
        assert.equal(identity[0][1], identity[1][1], "both identity entry points, one cause")

        const distinct = new Set([...byCause.values()])
        assert.equal(
            distinct.size,
            cases.length - 1,
            `expected ${cases.length - 1} distinct strings across ${cases.length} fixtures`,
        )
    })

    it("NEG: the undifferentiated multi-cause string is gone from every reject", async () => {
        // §4.15.6's negative corpus. Paired with the POSITIVE CONTROL above, which proves the
        // tool still produces real results rather than failing everything vacuously.
        for (const c of cases) {
            const result = await c.run()
            assert.ok(!result.includes("Invalid ref:"), `${c.cause} still emits Invalid ref:`)
            assert.ok(!result.includes("hard-guarded"), `${c.cause} emits the coined term`)
            assert.ok(!result.includes("canonical body"), `${c.cause} leaks transform vocabulary`)
        }
    })

    it("NEG: `still running` is interpolated, never a hardcoded literal", async () => {
        // Proved by the pending fixture: a hardcoded "running" would report a pending part
        // as running. The pending case above is the discriminating one — a source grep is
        // not, because the interpolated form contains the substring too.
        const pending = await distill(makeState(), conversation(toolPart({ status: "pending" })))
        assert.ok(pending.includes("still pending"))
        assert.ok(!pending.includes("still running"))
    })
})
