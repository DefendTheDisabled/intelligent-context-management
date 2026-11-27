import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { createDistillTool, executePruneOperation } from "./kernel-tool-context.js"
import { handlePromote } from "../lib/commands/promote.js"
import {
    authorityReject,
    matrixReject,
    regionAuthorityReject,
} from "../lib/tools/manage-rejects.js"
import type {
    ActiveOutput,
    CommitBoundary,
    ExternalBodylessReason,
    MatrixOperation,
    ToolRevision,
} from "../lib/state/types.js"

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

/**
 * `tools` is merged AFTER the general spread deliberately. The shape this harness was
 * modelled on ends with `...overrides`, which silently replaces the whole merged `tools`
 * object whenever a caller overrides any part of it — so `config.tools.distill` becomes
 * undefined and the prune notification throws. That never fired there because its
 * `tools`-overriding cases all reject before reaching the notification; a case that
 * overrides `tools` AND succeeds is what exposes it.
 */
function makeConfig(overrides: any = {}): any {
    const { tools: toolOverrides, contextAwareness: ctxOverrides, ...rest } = overrides
    return {
        manageNotification: "none",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        ...rest,
        contextAwareness: {
            enabled: true,
            stepProtection: 0,
            // `handlePromote` gates on this before anything else; omitting it makes every
            // promote fixture throw at entry rather than exercise a branch.
            promotion: { enabled: true },
            ...ctxOverrides,
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
            ...toolOverrides,
        },
    }
}

const REF = "msg0001-aaaaaa"
const CALL = "call-target"

describe("CP-ctx-054 L7a authority rejects are truthful under promotion configuration", () => {
    it("keeps the actionable promote form under E=true", () => {
        assert.equal(
            regionAuthorityReject(REF, "msg0001", true, true),
            `${REF}: protected — run \`icm-cmd promote msg0001\` first.`,
        )
        assert.equal(
            authorityReject(REF, true, true),
            `${REF}: protected — run \`icm-cmd promote ${REF}\` first.`,
        )
    })

    it("distinguishes C=1 stop from C=0 relation-local standing under E=false", () => {
        assert.equal(
            regionAuthorityReject(REF, "msg0001", false, true),
            `${REF}: protected — promotion is disabled in this configuration.`,
        )
        assert.equal(
            regionAuthorityReject(REF, "msg0001", false, false),
            `${REF}: protected — promotion is disabled in this configuration; this return does not anchor its message against compress.`,
        )
        assert.equal(
            authorityReject(REF, false, true),
            `${REF}: protected — promotion is disabled in this configuration.`,
        )
        assert.equal(
            authorityReject(REF, false, false),
            `${REF}: protected — promotion is disabled in this configuration; this output does not anchor its containing message against compress.`,
        )
    })

    it("uses the same configuration vocabulary for whole-command refusal", async () => {
        const state: any = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ contextAwareness: { promotion: { enabled: false } } }),
            logger: noopLogger,
            sessionId: "ses_rejects",
            messages: [],
            args: [REF],
        })

        assert.equal(result.success, false)
        assert.equal(result.message, "Promotion is disabled in this configuration.")
    })
})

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
    state.outputAuthority.outputs.revisions[CALL] = { renderFrom: 0, revisions: [{ representation, commit }] }
}

/**
 * CP-ctx-087 C7: extract-distill reports an all-target refusal by THROWING, as prune does; a call
 * that stages at least one target returns its result. `threw` records the channel, `text` the
 * report from either.
 */
async function outcome(run: Promise<unknown>): Promise<{ threw: boolean; text: string }> {
    try {
        return { threw: false, text: String(await run) }
    } catch (e) {
        return { threw: true, text: (e as Error).message }
    }
}

function distillOutcome(state: any, messages: any[], config = makeConfig()) {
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
    return outcome(
        tool.execute(
            { targets: [{ id: REF, distillation: "short core" }] },
            { sessionID: null as any, messageID: "" },
        ),
    )
}

/**
 * Prune and extract-distill both report an all-target refusal by throwing (CP-ctx-087 C7). Both
 * channels are read the same way here so one table can cover either tool: the thrown message
 * IS the per-ref report.
 */
async function prune(
    state: any,
    messages: any[],
    config = makeConfig(),
    ref: string = REF,
): Promise<string> {
    const client: any = {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
    try {
        return await executePruneOperation(
            {
                client,
                config,
                workingDirectory: "",
                logger: noopLogger,
                getState: () => state,
            } as any,
            { sessionID: null as any, messageID: "" },
            [ref],
            "noise",
            "Prune",
        )
    } catch (e) {
        return (e as Error).message
    }
}

describe("CP-ctx-054 L7a E=false config reaches both synchronous body-tool reject sites", () => {
    for (const bodyProtected of [false, true]) {
        for (const compressAnchored of [false, true]) {
            it(`S=${Number(bodyProtected)}/C=${Number(compressAnchored)} stays relation-correct`, async () => {
                const config = makeConfig({
                    contextAwareness: { promotion: { enabled: false } },
                    tools: {
                        settings: { protectedTools: bodyProtected ? ["task"] : [] },
                        compress: {
                            permission: "ask",
                            showCompression: false,
                            protectedTools: compressAnchored ? ["task"] : [],
                        },
                    },
                })
                const messages = conversation(toolPart({ tool: "task" }))
                const expected = compressAnchored
                    ? `${REF}: protected — promotion is disabled in this configuration.`
                    : `${REF}: protected — promotion is disabled in this configuration; this output does not anchor its containing message against compress.`

                const distilled = await distillOutcome(makeState(), messages, config)
                // CP-ctx-087 C7: the protected call stages nothing, so it throws; the unprotected one stages and returns.
                assert.equal(distilled.threw, bodyProtected, distilled.text)
                const distillResult = distilled.text
                const pruneResult = await prune(makeState(), messages, config)
                if (bodyProtected) {
                    assert.ok(distillResult.includes(expected), distillResult)
                    assert.ok(pruneResult.includes(expected), pruneResult)
                } else {
                    assert.match(distillResult, /Queued extract-distill for 1 target/)
                    assert.match(pruneResult, /Queued prune for 1 target/)
                    assert.equal(distillResult.includes("Promotion is disabled"), false)
                    assert.equal(pruneResult.includes("Promotion is disabled"), false)
                }
            })
        }
    }
})

describe("CP-038 §4.15.6 — extract-distill per-ref reject causes", () => {
    // Each entry: a fixture that genuinely produces the variant, and the §4.15.6 string.
    const cases: Array<{ cause: string; run: () => Promise<{ threw: boolean; text: string }>; expect: string }> = [
        {
            cause: "identity — ref resolves to no callID",
            run: () => distillOutcome(makeState({ mapped: false }), conversation(toolPart({}))),
            expect: `${REF}: no matching tool output.`,
        },
        {
            cause: "identity — stale map entry, callID has no tool part to sync from",
            run: () => distillOutcome(makeState({ mapTo: "call-ghost" }), conversation(toolPart({}))),
            expect: `${REF}: no matching tool output.`,
        },
        {
            cause: "authority — protected tool, not promoted",
            run: () =>
                distillOutcome(
                    makeState({ tool: "task" }),
                    conversation(toolPart({ tool: "task" })),
                    makeConfig({ tools: { settings: { protectedTools: ["task"] } } }),
                ),
            expect: `${REF}: protected — run \`icm-cmd promote ${REF}\` first.`,
        },
        {
            cause: "hard guard — protected file path",
            run: () =>
                distillOutcome(
                    makeState(),
                    conversation(toolPart({})),
                    makeConfig({ protectedFilePatterns: ["**/target.txt"] }),
                ),
            expect: `${REF}: protected file path — not manageable.`,
        },
        {
            cause: "hard guard — user message",
            run: () => distillOutcome(makeState(), conversation(toolPart({}), "user")),
            expect: `${REF}: user message — not manageable.`,
        },
        {
            cause: "nonterminal — running",
            run: () => distillOutcome(makeState(), conversation(toolPart({ status: "running" }))),
            expect: `${REF}: still running — manage it once it has completed.`,
        },
        {
            cause: "nonterminal — pending",
            run: () => distillOutcome(makeState(), conversation(toolPart({ status: "pending" }))),
            expect: `${REF}: still pending — manage it once it has completed.`,
        },
        {
            cause: "bodyless — overflow-withheld",
            run: () => {
                const state = makeState()
                state.overflowWithheldCallIds.add(CALL)
                return distillOutcome(state, conversation(toolPart({})))
            },
            expect: `${REF}: no live body to distill (its output was withheld to keep the request sendable).`,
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
                return distillOutcome(state, conversation(toolPart({ tool: "question" })))
            },
            expect: `${REF}: a migrated question replacement can't be re-refined; compress can still fold its containing message.`,
        },
        {
            cause: "full-part-removed — already-pruned edit",
            run: () => {
                const state = makeState({ tool: "edit" })
                revise(state, { kind: "prune" })
                return distillOutcome(state, conversation(toolPart({ tool: "edit" })))
            },
            expect: `${REF}: this part was already removed — nothing to distill.`,
        },
        {
            cause: "no-body — already an ordinary prune stub",
            run: () => {
                const state = makeState()
                revise(state, { kind: "prune" })
                return distillOutcome(state, conversation(toolPart({})))
            },
            expect: `${REF}: already a stub — nothing to distill.`,
        },
        {
            cause: "question-form — raw completed question",
            run: () =>
                distillOutcome(
                    makeState({ tool: "question" }),
                    conversation(toolPart({ tool: "question" })),
                ),
            expect: `${REF}: a question output keeps its answer verbatim and can't be extract-distilled; prune scrubs its inputs instead.`,
        },
        {
            cause: "error-form — raw errored output",
            run: () => distillOutcome(makeState(), conversation(toolPart({ status: "error" }))),
            expect: `${REF}: an error output can't be extract-distilled; prune scrubs its inputs and keeps the error.`,
        },
        {
            cause: "edit-write-invisible — raw completed edit",
            run: () =>
                distillOutcome(makeState({ tool: "edit" }), conversation(toolPart({ tool: "edit" }))),
            expect: `${REF}: an edit/write output has no distillable body; prune removes the whole part.`,
        },
    ]

    for (const c of cases) {
        it(`${c.cause}`, async () => {
            const { threw, text: result } = await c.run()
            assert.ok(
                result.includes(c.expect),
                `expected the ${c.cause} template.\n  got: ${result}`,
            )
            // Every reject in this table is an all-target failure, so the tool fails with the
            // failure header rather than returning a queued plan (CP-ctx-087 C7: it throws).
            assert.equal(threw, true, "an all-target failure throws")
            assert.ok(result.startsWith("Extract-distill failed for all targets:"))
        })
    }

    it("POSITIVE CONTROL: a raw ordinary completed output is SUPPORTED, not rejected", async () => {
        // Without this the table proves only that distill can refuse. Distinctness among
        // refusals is worthless if every target now refuses.
        const { threw, text: result } = await distillOutcome(makeState(), conversation(toolPart({})))
        assert.equal(threw, false, result)
        assert.ok(result.startsWith("Queued extract-distill for 1 target(s):"), result)
    })

    it("DISCRIMINATION: no two distinct causes emit the same string", async () => {
        // The actual §4.15.6 contract. The old code satisfied "a reject string exists" for
        // all six of its sites while failing this, because the string was identical.
        const byCause = new Map<string, string>()
        for (const c of cases) byCause.set(c.cause, (await c.run()).text)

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
            const result = (await c.run()).text
            assert.ok(!result.includes("Invalid ref:"), `${c.cause} still emits Invalid ref:`)
            assert.ok(!result.includes("hard-guarded"), `${c.cause} emits the coined term`)
            assert.ok(!result.includes("canonical body"), `${c.cause} leaks transform vocabulary`)
        }
    })

    it("NEG: `still running` is interpolated, never a hardcoded literal", async () => {
        // Proved by the pending fixture: a hardcoded "running" would report a pending part
        // as running. The pending case above is the discriminating one — a source grep is
        // not, because the interpolated form contains the substring too.
        const { threw, text: pending } = await distillOutcome(makeState(), conversation(toolPart({ status: "pending" })))
        assert.equal(threw, true, "the only target fails, so the call throws (CP-ctx-087 C7)")
        assert.ok(pending.includes("still pending"))
        assert.ok(!pending.includes("still running"))
    })
})

describe("CP-038 §19 item 32 — `[extract-distill output]` stays matchable, and the failure moment says so", () => {
    /** The report from either channel; a single failed target fails the whole call, which throws (C7). */
    async function distillTarget(state: any, messages: any[], target: any, threw?: boolean): Promise<string> {
        const client: any = {
            session: { messages: async () => ({ data: messages }), prompt: async () => {} },
            tui: { showToast: async () => {} },
        }
        const tool = createDistillTool({
            client,
            config: makeConfig(),
            workingDirectory: "",
            logger: noopLogger,
            getState: () => state,
        } as any) as any
        const result = await outcome(tool.execute(
            { targets: [target] },
            { sessionID: null as any, messageID: "" },
        ))
        if (threw !== undefined) assert.equal(result.threw, threw, result.text)
        return result.text
    }

    const ACTIVE_TEXT = "[extract-distill output]\n\nDistilled:\nthe retained summary body"

    it("the tag is matchable: a re-distill boundary can name it and succeed", async () => {
        // This is defect 3 working end to end. Before the matrix wiring, distill read HOST RAW
        // for its boundary source, so an agent matching what it could actually see — the
        // distillation, tag and all — matched against text that was not there and failed
        // wholesale. The tag is only matchable because `getManageableBody` returns the ACTIVE
        // body.
        const state = makeState()
        revise(state, { kind: "extract-distill", text: ACTIVE_TEXT })
        const result = await distillTarget(state, conversation(toolPart({})), {
            id: REF,
            extractions: [{ startString: "[extract-distill output]", endString: "summary body" }],
        }, false)
        assert.ok(result.startsWith("Queued extract-distill for 1 target(s):"), result)
    })

    it("POSITIVE CONTROL: the same boundary fails against the raw body", async () => {
        // Without this the test above could pass for the wrong reason. The raw fixture body
        // contains no tag, so a run that still read raw MUST fail here — which is what makes
        // the success above evidence about WHICH body was read.
        const result = await distillTarget(makeState(), conversation(toolPart({})), {
            id: REF,
            extractions: [{ startString: "[extract-distill output]", endString: "summary body" }],
        }, true)
        assert.ok(result.includes("start boundary not found"), result)
    })

    for (const [label, extraction, detail] of [
        [
            "not found",
            { startString: "nowhere in this output", endString: "also nowhere" },
            "start boundary not found",
        ],
        [
            "multiple matches",
            { startString: "RAW OUTPUT", endString: "RAW OUTPUT" },
            "multiple matches for start boundary",
        ],
    ] as const) {
        it(`boundary mismatch (${label}) names both tags and the specific remedy`, async () => {
            const result = await distillTarget(makeState(), conversation(toolPart({})), {
                id: REF,
                extractions: [extraction],
            }, true)
            assert.ok(result.includes(detail), result)
            assert.ok(
                result.includes(
                    "Match the text exactly as it appears in the output now — including the [extract-distill output] tag when present, not the trailing <icm-id> tag;",
                ),
                result,
            )
            assert.ok(
                result.includes(
                    label === "multiple matches"
                        ? "use more specific boundary strings."
                        : "expand boundary strings with more surrounding context.",
                ),
                result,
            )
            // The superseded standalone-sentence forms, which said nothing about WHAT to match.
            assert.ok(!result.includes("Use more specific boundary strings."), result)
            assert.ok(
                !result.includes("Expand boundary strings with more surrounding context."),
                result,
            )
        })
    }
})

describe("CP-038 §4.15.5 — promote result branches", () => {
    /**
     * §4.15.5 requires "one full-string assertion for every success/reject branch with
     * concrete interpolation values, including active/inactive containing-message bodyless
     * cases", because the contract is that promotion changes ONE BINARY AUTHORITY and never
     * promises a body operation the active form cannot support. A branch that quietly emitted
     * the plain success line for a stub would be making exactly that false promise.
     *
     * "Is the containing message still active?" is asserted through BOTH of its outcomes: an
     * overflow-withheld occurrence keeps a live parent and promotes; one whose parent is in
     * the omit floor does not and rejects.
     */
    const PROMOTE_CALL = "toolu_promo01"
    const PROMOTE_REF = "msg0001-promo0"

    function promoteState(opts: { tool?: string; mapped?: boolean } = {}): any {
        const state: any = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.messageRefs.byRef.set("msg0001", "a1")
        state.messageRefs.byRawId.set("a1", "msg0001")
        if (opts.mapped !== false) state.manageableIdMap.set(PROMOTE_REF, PROMOTE_CALL)
        state.toolParameters.set(PROMOTE_CALL, {
            tool: opts.tool ?? "read",
            parameters: { filePath: "target.txt" },
            status: "completed",
            step: 0,
            tokenCount: 200,
        })
        return state
    }

    function promoteMessages(part: any, role: "assistant" | "user" = "assistant"): any[] {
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

    const promotePart = (o: { tool?: string; status?: string } = {}) =>
        toolPart({ ...o, callID: PROMOTE_CALL })

    function reviseP(state: any, representation: ToolRevision["representation"]): void {
        const commit: CommitBoundary = { kind: "legacy-message", messageId: "a1" }
        state.outputAuthority.outputs.revisions[PROMOTE_CALL] = { renderFrom: 0, revisions: [{ representation, commit }] }
    }

    const protectedConfig = () =>
        makeConfig({
            tools: {
                settings: { protectedTools: ["read", "question", "edit", "write"] },
                compress: {
                    permission: "ask",
                    showCompression: false,
                    protectedTools: ["read", "question", "edit", "write"],
                },
            },
        })

    async function promote(
        state: any,
        messages: any[],
        args: string[],
        config = protectedConfig(),
    ): Promise<string> {
        const client: any = {
            session: { messages: async () => ({ data: messages }), prompt: async () => {} },
            tui: { showToast: async () => {} },
        }
        const result = await handlePromote({
            client,
            state,
            config,
            logger: noopLogger,
            sessionId: "ses_rejects",
            messages,
            args,
        } as any)
        return result.message
    }

    const SUCCESS = "Promoted for management:\n"
    const FAIL = "Not promoted:\n"

    const successes: Array<{ branch: string; run: () => Promise<string>; expect: string }> = [
        {
            branch: "raw ordinary completed",
            run: () => promote(promoteState(), promoteMessages(promotePart()), [PROMOTE_REF]),
            // CP-ctx-060 BLOCK 2 — the row grammar: two-space head, size via
            // `formatTopologyTokens` (sub-1K renders bare and exact, so 200 → `~200`), and
            // `; `-joined exception fields pushed only when true. A size now renders on EVERY
            // branch; before this CP only raw-ordinary carried one.
            expect: `${PROMOTE_REF}  read, target.txt  ~200`,
        },
        {
            branch: "active extract-distill body",
            run: () => {
                const state = promoteState()
                reviseP(state, { kind: "extract-distill", text: "refined" })
                return promote(state, promoteMessages(promotePart()), [PROMOTE_REF])
            },
            // BLOCK 4 / §7 T-4 — byte-IDENTICAL to the raw-ordinary case above, and that is the
            // change working rather than a copy-paste slip: `managed content re-eligible` goes
            // because the standing prompt states the re-refinement lifecycle outright.
            expect: `${PROMOTE_REF}  read, target.txt  ~200`,
        },
        {
            branch: "raw question",
            run: () =>
                promote(
                    promoteState({ tool: "question" }),
                    promoteMessages(promotePart({ tool: "question" })),
                    [PROMOTE_REF],
                ),
            // `question, question` is not a typo: `${description}` is the EXISTING tool
            // description, which §4.15.5 keeps untouched, and `extractParameterKey` resolves
            // the question tool's key to its own name. Asserted as it truly renders rather
            // than reshaped by a tidier fixture — the clause is what this CP changes.
            expect: `${PROMOTE_REF}  question, question  ~200; prune only`,
        },
        {
            branch: "raw ordinary error",
            run: () =>
                promote(promoteState(), promoteMessages(promotePart({ status: "error" })), [
                    PROMOTE_REF,
                ]),
            expect: `${PROMOTE_REF}  read, target.txt  ~200; prune only`,
        },
        {
            branch: "raw question error",
            run: () =>
                promote(
                    promoteState({ tool: "question" }),
                    promoteMessages(promotePart({ tool: "question", status: "error" })),
                    [PROMOTE_REF],
                ),
            expect: `${PROMOTE_REF}  question, question  ~200; prune only`,
        },
        {
            branch: "raw edit",
            run: () =>
                promote(
                    promoteState({ tool: "edit" }),
                    promoteMessages(promotePart({ tool: "edit" })),
                    [PROMOTE_REF],
                ),
            // The `(removes the part)` arm SURVIVES the same test that deletes every
            // compress-only cause: here the agent's next action genuinely differs — pruning an
            // edit/write occurrence leaves no stub, so the content must be secured first.
            expect: `${PROMOTE_REF}  edit, target.txt  ~200; prune only (removes the part)`,
        },
        {
            branch: "raw write",
            run: () =>
                promote(
                    promoteState({ tool: "write" }),
                    promoteMessages(promotePart({ tool: "write" })),
                    [PROMOTE_REF],
                ),
            expect: `${PROMOTE_REF}  write, target.txt  ~200; prune only (removes the part)`,
        },
        {
            branch: "ordinary prune stub (defect-2 fix — was a reject)",
            run: () => {
                const state = promoteState()
                reviseP(state, { kind: "prune" })
                return promote(state, promoteMessages(promotePart()), [PROMOTE_REF])
            },
            // §7 T-5 — this and the six compress-only cases below render IDENTICALLY apart from
            // their label: all seven `${why}` causes are suppressed, because the agent's next
            // call is the same whichever condition produced the refusal. Distinct labels are what
            // keep the arms separately exercised (T-8.1's arm-separation mechanism).
            expect: `${PROMOTE_REF}  read, target.txt  ~200; compress only`,
        },
        {
            branch: "question prune overlay",
            run: () => {
                const state = promoteState({ tool: "question" })
                reviseP(state, { kind: "prune" })
                return promote(state, promoteMessages(promotePart({ tool: "question" })), [
                    PROMOTE_REF,
                ])
            },
            expect: `${PROMOTE_REF}  question, question  ~200; compress only`,
        },
        {
            branch: "error prune overlay",
            run: () => {
                const state = promoteState()
                reviseP(state, { kind: "prune" })
                return promote(state, promoteMessages(promotePart({ status: "error" })), [
                    PROMOTE_REF,
                ])
            },
            expect: `${PROMOTE_REF}  read, target.txt  ~200; compress only`,
        },
        {
            branch: "edit removed-part journal address",
            run: () => {
                const state = promoteState({ tool: "edit" })
                reviseP(state, { kind: "prune" })
                return promote(state, promoteMessages(promotePart({ tool: "edit" })), [PROMOTE_REF])
            },
            expect: `${PROMOTE_REF}  edit, target.txt  ~200; compress only`,
        },
        {
            branch: "write removed-part journal address",
            run: () => {
                const state = promoteState({ tool: "write" })
                reviseP(state, { kind: "prune" })
                return promote(state, promoteMessages(promotePart({ tool: "write" })), [
                    PROMOTE_REF,
                ])
            },
            expect: `${PROMOTE_REF}  write, target.txt  ~200; compress only`,
        },
        {
            branch: "external bodyless WITH an active containing message",
            run: () => {
                const state = promoteState()
                state.overflowWithheldCallIds.add(PROMOTE_CALL)
                return promote(state, promoteMessages(promotePart()), [PROMOTE_REF])
            },
            expect: `${PROMOTE_REF}  read, target.txt  ~200; compress only`,
        },
        {
            branch: "legacy opaque WITH an active containing message",
            run: () => {
                const state = promoteState({ tool: "edit" })
                reviseP(state, { kind: "legacy-opaque", form: "edit", text: "migrated" })
                return promote(state, promoteMessages(promotePart({ tool: "edit" })), [PROMOTE_REF])
            },
            expect: `${PROMOTE_REF}  edit, target.txt  ~200; compress only`,
        },
    ]

    for (const c of successes) {
        it(`success — ${c.branch}`, async () => {
            assert.equal(await c.run(), SUCCESS + c.expect)
        })
    }

    for (const { s, c, expected, granted } of [
        {
            s: false,
            c: false,
            granted: false,
            // BLOCK 7 — the default operation list, the C=false null result, and the structural
            // `— nothing to promote.` all go; the `Not promoted:` header states the disposition.
            expected: `${FAIL}${PROMOTE_REF}: already eligible`,
        },
        {
            s: false,
            c: true,
            granted: true,
            expected: `${SUCCESS}${PROMOTE_REF}  read, target.txt  ~200`,
        },
        {
            s: true,
            c: false,
            granted: true,
            // §7 T-1's DISCRIMINATING assertion, in table form: this C=false row and the C=true
            // row below are now BYTE-IDENTICAL. `compressProtected` is invisible on this
            // surface, which is what proves the anchor withdrawal landed rather than being
            // renamed — any surviving anchor text, in any form, breaks the equality.
            expected: `${SUCCESS}${PROMOTE_REF}  read, target.txt  ~200`,
        },
        {
            s: true,
            c: true,
            granted: true,
            expected: `${SUCCESS}${PROMOTE_REF}  read, target.txt  ~200`,
        },
    ]) {
        it(`CP-ctx-054 S=${Number(s)}/C=${Number(c)} reports relation-local raw authority`, async () => {
            const state = promoteState({ mapped: false })
            const config = makeConfig({
                tools: {
                    settings: { protectedTools: s ? ["read"] : [] },
                    compress: {
                        permission: "ask",
                        showCompression: false,
                        protectedTools: c ? ["read"] : [],
                    },
                },
            })
            assert.equal(
                await promote(state, promoteMessages(promotePart()), [PROMOTE_REF], config),
                expected,
            )
            assert.equal(state.promotedCallIds.has(PROMOTE_CALL), granted)
            assert.equal(
                state.manageableIdMap.get(PROMOTE_REF),
                PROMOTE_CALL,
                "raw output is admitted even when S=0/C=0 declines to mint",
            )
            // CP-ctx-047 step 6 (P-7): the surfaced-set assertion that stood here checked that
            // the S=0/C=0 result names its own admitted ref "so no duplicate delta is due" — a
            // claim entirely about the capacity delta's once-per-ref bookkeeping, which is
            // deleted with the list. What this matrix exists to prove is UNAFFECTED and still
            // fully asserted above: the exact relation-local authority sentence per S/C cell,
            // whether the grant was minted (`promotedCallIds`), and that the raw output is
            // admitted to the address map even in the cell that declines to mint. That last
            // assertion is the one the surfaced-set check leaned on, and `manageableIdMap` is
            // NOT retired (§10.3 control 6), so it still discriminates.
        })
    }

    const rejects: Array<{ branch: string; run: () => Promise<string>; expect: string }> = [
        {
            branch: "bodyless with NO active containing message",
            run: () => {
                const state = promoteState()
                state.overflowWithheldCallIds.add(PROMOTE_CALL)
                // Parent in the omit floor → folded into a block → no longer active.
                state.outputAuthority.legacyCompressedMessageIds = ["a1"]
                return promote(state, promoteMessages(promotePart()), [PROMOTE_REF])
            },
            expect: `${PROMOTE_REF}: nothing to promote — no live body, and its containing message is no longer active.`,
        },
        {
            branch: "nonterminal",
            run: () =>
                promote(promoteState(), promoteMessages(promotePart({ status: "running" })), [
                    PROMOTE_REF,
                ]),
            expect: `${PROMOTE_REF}: still running — promote it once it has completed.`,
        },
        {
            branch: "absent / unresolved (defect-1 fix — replaces bare `ref not found`)",
            run: () =>
                promote(promoteState({ mapped: false }), promoteMessages(promotePart()), [
                    "msg0001-zzzzzz",
                ]),
            // CP-ctx-047 Block 7 (E-12): the parenthetical explained why a PROTECTED target is
            // absent from the list — a fact with no surface left to state it. The defect-1
            // property this branch exists for is untouched: an unresolvable ref still gets a
            // named cause rather than the bare `ref not found` it replaced, and that is what the
            // byte-exact expectation below still pins.
            expect: `msg0001-zzzzzz: no matching tool part in the conversation.`,
        },
        {
            branch: "invalid syntax (kept verbatim)",
            run: () => promote(promoteState(), promoteMessages(promotePart()), ["not-a-ref"]),
            expect: `not-a-ref: invalid ref format`,
        },
        {
            branch: "hard guard — protected file path",
            run: () =>
                promote(
                    promoteState(),
                    promoteMessages(promotePart()),
                    [PROMOTE_REF],
                    makeConfig({ protectedFilePatterns: ["**/target.txt"] }),
                ),
            expect: `${PROMOTE_REF}: protected file path — not promotable.`,
        },
        {
            branch: "hard guard — user message",
            run: () =>
                promote(promoteState(), promoteMessages(promotePart(), "user"), [PROMOTE_REF]),
            // CP-037 F-10: the guard is unchanged; its TEXT moved because "user message — not
            // promotable" became false as a general statement once CP-037 made the message
            // promotable, and it misled at exactly the surface CP-037 changes. The expectation
            // moves with the text and does not weaken — still an exact full-string match, and
            // it now also pins the redirect, which is the part an agent needs to act on.
            expect: `${PROMOTE_REF}: a tool output inside a user message — not promotable. \`icm-cmd promote msg0001\` promotes the message itself.`,
        },
        {
            branch: "already eligible (kept verbatim)",
            run: () => {
                const state = promoteState()
                state.promotedCallIds.add(PROMOTE_CALL)
                return promote(state, promoteMessages(promotePart()), [PROMOTE_REF])
            },
            // BLOCK 6 — `in this phase` is structural (these lines render only inside a
            // management phase) and the default operation set is restated by the prompt.
            expect: `${PROMOTE_REF}: already promoted`,
        },
        {
            branch: "message-ref with nothing promotion lifts",
            run: () =>
                promote(promoteState(), promoteMessages(promotePart()), ["msg0001"], makeConfig()),
            expect: `msg0001: nothing in this message has protection that promotion lifts.`,
        },
        {
            branch: "message-ref naming no message",
            run: () => promote(promoteState(), promoteMessages(promotePart()), ["msg4242"]),
            expect: `msg4242: no message with that <icm-id> — check the tag.`,
        },
    ]

    for (const c of rejects) {
        it(`reject — ${c.branch}`, async () => {
            assert.equal(await c.run(), FAIL + c.expect)
        })
    }

    it("NEG: §4.15.5's removed vocabulary never reaches the agent", async () => {
        const all = [
            ...(await Promise.all(successes.map((c) => c.run()))),
            ...(await Promise.all(rejects.map((c) => c.run()))),
        ]
        // The positive control is the whole table above: every branch asserted a real string,
        // so these negatives cannot pass on empty output.
        for (const r of all) {
            assert.ok(!r.includes("nothing to re-manage"), r)
            assert.ok(!r.includes("(compress eligibility)"), r)
            assert.ok(!r.includes("re-distill to concentrate further"), r)
            assert.ok(!r.includes("ref not found"), r)
            assert.ok(!r.includes("message not found"), r)
            assert.ok(!r.includes("no promotable tool parts found in message"), r)
        }
        // "any success string offering body refinement for a stub/overlay/removed/bodyless/
        // legacy form" — the false-promise class the branch table exists to prevent.
        // Re-anchored for CP-ctx-060: the old filter keyed on `") — this output no longer
        // anchors"`, a phrase BLOCK 1 deletes. The population it selected is exactly the
        // compress-only set, which the settled grammar names directly — so the filter now
        // selects on the surviving field and the count below is unchanged.
        const bodyless = successes.filter((c) => c.expect.includes("; compress only"))
        assert.equal(bodyless.length, 7)
        for (const c of bodyless) {
            assert.ok(!c.expect.includes("re-distill"), c.branch)
            assert.ok(!c.expect.includes("extract-distill is"), c.branch)
        }
    })

    it("promotion changes AUTHORITY only — a promoted stub is not re-inflated", async () => {
        // §4.15.5's state assertion. The defect-2 fix must not undo the prune it makes
        // promotable: dropping the callID from the managed set would restore the original body
        // as a side effect of granting authority.
        const state = promoteState()
        seedCurrentOutputRepresentation(state, { callId: PROMOTE_CALL })
        reviseP(state, { kind: "prune" })
        const before = JSON.stringify(promoteMessages(promotePart()))
        const messages = promoteMessages(promotePart())

        const result = await promote(state, messages, [PROMOTE_REF])

        // Re-anchored for CP-ctx-060. The old pin was `"(pruned stub) — this output no longer
        // anchors"`, and this CP deletes BOTH halves: the cause by §2's action-changing ruling,
        // the standing sentence by BLOCK 1. What the assertion is FOR is untouched — a promoted
        // stub must still report a compress-only reach, because a stub that had been re-inflated
        // would take the raw-ordinary branch and render NO exception field at all. That is the
        // discriminating property, and it is now pinned by exact equality rather than
        // containment, per §7's standing rule.
        assert.equal(result, `${SUCCESS}${PROMOTE_REF}  read, target.txt  ~200; compress only`)
        assert.equal(state.promotedCallIds.has(PROMOTE_CALL), true, "authority granted")
        assert.equal(state.outputAuthority.outputs.revisions[PROMOTE_CALL].revisions.at(-1).representation.kind, "prune", "stub retained")
        assert.equal(JSON.stringify(messages), before, "canonical bytes unchanged")
    })
})

describe("CP-038 §4.15.6 — prune per-ref reject causes", () => {
    /**
     * Prune is the structural half of item 34. It did not merely emit one string for many
     * causes like distill — it emitted ONE VERDICT FOR THE WHOLE CALL,
     * `Invalid refs provided: [a, b, c]`, plus a partial-skip note that guessed at the cause
     * ("invalid, protected, or missing metadata") after the loop had already resolved it.
     * And it consulted neither form nor status: a nonterminal part, an absent occurrence, or
     * one already in its minimal form all queued silently as if prunable.
     */
    const cases: Array<{ cause: string; run: () => Promise<string>; expect: string }> = [
        {
            cause: "identity — ref resolves to no callID",
            run: () => prune(makeState({ mapped: false }), conversation(toolPart({}))),
            expect: `${REF}: no matching tool output.`,
        },
        {
            cause: "authority — protected tool, not promoted",
            run: () =>
                prune(
                    makeState({ tool: "task" }),
                    conversation(toolPart({ tool: "task" })),
                    makeConfig({ tools: { settings: { protectedTools: ["task"] } } }),
                ),
            expect: `${REF}: protected — run \`icm-cmd promote ${REF}\` first.`,
        },
        {
            cause: "hard guard — protected file path",
            run: () =>
                prune(
                    makeState(),
                    conversation(toolPart({})),
                    makeConfig({ protectedFilePatterns: ["**/target.txt"] }),
                ),
            expect: `${REF}: protected file path — not manageable.`,
        },
        {
            cause: "hard guard — user message",
            run: () => prune(makeState(), conversation(toolPart({}), "user")),
            expect: `${REF}: user message — not manageable.`,
        },
        {
            cause: "nonterminal — running",
            run: () => prune(makeState(), conversation(toolPart({ status: "running" }))),
            expect: `${REF}: still running — manage it once it has completed.`,
        },
        {
            cause: "nonterminal — pending",
            run: () => prune(makeState(), conversation(toolPart({ status: "pending" }))),
            expect: `${REF}: still pending — manage it once it has completed.`,
        },
        {
            cause: "bodyless — overflow-withheld",
            run: () => {
                const state = makeState()
                state.overflowWithheldCallIds.add(CALL)
                return prune(state, conversation(toolPart({})))
            },
            expect: `${REF}: no live body to prune (its output was withheld to keep the request sendable).`,
        },
        {
            cause: "stub-idempotent — already an ordinary prune stub",
            run: () => {
                const state = makeState()
                revise(state, { kind: "prune" })
                return prune(state, conversation(toolPart({})))
            },
            expect: `${REF}: already a stub — nothing to prune.`,
        },
        {
            cause: "active-prune-idempotent — question inputs already scrubbed",
            run: () => {
                const state = makeState({ tool: "question" })
                revise(state, { kind: "prune" })
                return prune(state, conversation(toolPart({ tool: "question" })))
            },
            expect: `${REF}: already reduced to its minimal form — nothing further to prune.`,
        },
        {
            cause: "legacy-opaque — migrated question keeps its distillation",
            run: () => {
                const state = makeState({ tool: "question" })
                revise(state, {
                    kind: "legacy-opaque",
                    form: "question",
                    text: "migrated",
                    questionInput: "scrubbed",
                })
                return prune(state, conversation(toolPart({ tool: "question" })))
            },
            expect: `${REF}: a distilled question keeps its distillation — nothing further to prune.`,
        },
        {
            cause: "legacy-opaque — migrated edit replacement",
            run: () => {
                const state = makeState({ tool: "edit" })
                revise(state, { kind: "legacy-opaque", form: "edit", text: "migrated" })
                return prune(state, conversation(toolPart({ tool: "edit" })))
            },
            expect: `${REF}: a migrated edit replacement keeps its text — nothing further to prune.`,
        },
    ]

    for (const c of cases) {
        it(`${c.cause}`, async () => {
            const result = await c.run()
            assert.ok(
                result.includes(c.expect),
                `expected the ${c.cause} template.\n  got: ${result}`,
            )
        })
    }

    it("POSITIVE CONTROL: a raw ordinary completed output is SUPPORTED, not rejected", async () => {
        const result = await prune(makeState(), conversation(toolPart({})))
        assert.ok(result.startsWith("Queued prune for 1 target(s):"), result)
    })

    it("POSITIVE CONTROL: prune still succeeds on every raw form the matrix supports", async () => {
        // §2.11 row 6 makes prune supported on error, question and edit/write forms where
        // extract-distill is not. Without this the table above could pass while prune had
        // quietly become unable to reach the special forms at all.
        for (const [tool, status] of [
            ["read", "error"],
            ["question", "completed"],
            ["edit", "completed"],
        ] as const) {
            const result = await prune(
                makeState({ tool }),
                conversation(toolPart({ tool, status })),
            )
            assert.ok(
                result.startsWith("Queued prune for 1 target(s):"),
                `${tool}/${status}: ${result}`,
            )
        }
    })

    it("DISCRIMINATION: the batch verdict is gone — each ref carries its own cause", async () => {
        const results = await Promise.all(cases.map((c) => c.run()))
        for (const r of results) {
            assert.ok(!r.includes("Invalid refs provided:"), `batch verdict survived: ${r}`)
            // The partial-skip note's guessed disjunction, which stood in for the cause the
            // loop had already resolved.
            assert.ok(!r.includes("invalid, protected, or missing metadata"), r)
            assert.ok(!r.includes("hard-guarded"), r)
        }
        // Every cause in this table emits its own string — no two collapse. §4.15.6 does
        // give ONE active-prune-idempotent template covering the non-stub minimal forms
        // (question scrub, error scrub, part-removed), so a future fixture adding a second
        // of those is expected to tie and must lower this count deliberately rather than by
        // weakening it to `<=`.
        assert.equal(new Set(results).size, cases.length)
    })

    it("a mixed call reports each skipped ref by cause while the valid one still queues", async () => {
        // The partial path, which is where a batch verdict did the most damage: the agent saw
        // a count and a ref list, and had to guess which of three causes applied to which ref.
        const state = makeState()
        const other = "call-protected"
        const otherRef = "msg0001-bbbbbb"
        state.manageableIdMap.set(otherRef, other)
        const messages = [
            {
                info: { id: "u1", sessionID: "ses_rejects", role: "user", time: { created: 100 } },
                parts: [{ type: "text", text: "go" }],
            },
            {
                info: {
                    id: "a1",
                    sessionID: "ses_rejects",
                    role: "assistant",
                    time: { created: 200 },
                },
                parts: [
                    toolPart({}),
                    toolPart({ callID: other, tool: "task", input: { description: "d" } }),
                ],
            },
        ]
        const client: any = {
            session: { messages: async () => ({ data: messages }), prompt: async () => {} },
            tui: { showToast: async () => {} },
        }
        const result = (await executePruneOperation(
            {
                client,
                config: makeConfig({ tools: { settings: { protectedTools: ["task"] } } }),
                workingDirectory: "",
                logger: noopLogger,
                getState: () => state,
            } as any,
            { sessionID: null as any, messageID: "" },
            [REF, otherRef],
            "noise",
            "Prune",
        )) as string

        assert.ok(result.startsWith("Queued prune for 1 target(s):"), result)
        assert.ok(
            result.includes(
                `Skipped: ${otherRef}: protected — run \`icm-cmd promote ${otherRef}\` first.`,
            ),
            result,
        )
        assert.ok(!result.includes("were skipped (invalid, protected, or missing metadata)"))
    })
})

describe("CP-ctx-054 L1 — sync external-bodyless causes are operation-specific and exhaustive", () => {
    const cases: Array<{
        reason: ExternalBodylessReason
        distill: string
        prune: string
    }> = [
        {
            reason: "compressed-parent",
            distill: `${REF}: its containing message is already folded into a compressed block — its output body is no longer live.`,
            prune: `${REF}: its containing message is already folded into a compressed block — its output body is no longer live.`,
        },
        {
            reason: "overflow-withheld",
            distill: `${REF}: no live body to distill (its output was withheld to keep the request sendable).`,
            prune: `${REF}: no live body to prune (its output was withheld to keep the request sendable).`,
        },
        {
            reason: "storage-only",
            distill: `${REF}: no live body to distill (its output is in storage only).`,
            prune: `${REF}: no live body to prune (its output is in storage only).`,
        },
        {
            reason: "native-compacted",
            distill: `${REF}: this output was removed by native compaction — its body is no longer live.`,
            prune: `${REF}: this output was removed by native compaction — its body is no longer live.`,
        },
    ]

    const reject = (reason: ExternalBodylessReason, op: MatrixOperation): string => {
        const active: ActiveOutput = { kind: "external-bodyless", reason }
        const result = matrixReject(REF, active, op)
        assert.ok(result, `${reason}/${op} must reject`)
        return result
    }

    for (const c of cases) {
        it(`${c.reason} reports its exact cause for both body tools`, () => {
            assert.equal(reject(c.reason, "extract-distill"), c.distill)
            assert.equal(reject(c.reason, "prune"), c.prune)
        })
    }

    it("DISCRIMINATION: the four causes remain distinguishable within each operation", () => {
        for (const op of ["extract-distill", "prune"] as const) {
            const results = cases.map((c) => reject(c.reason, op))
            assert.equal(new Set(results).size, cases.length)
        }
    })
})

// ===========================================================================
// CP-040 wave-end fix 3 — the identity reject must not send the agent somewhere
// the answer cannot be.
//
// A region ref is compound-SHAPED and reaches identity resolution, where it fails:
// a region has no callID and so no `manageableIdMap` entry. The generic cause then
// described it as a missing TOOL OUTPUT and — until CP-ctx-047 step 6 — sent the
// agent on to `<manageable-outputs>`, a list that could never contain a region
// because the list enumerated tool outputs. The agent was told to look somewhere
// the answer was definitionally absent, in language that reads as a typo.
//
// CP-ctx-047 step 6 removes the destination clause from the generic cause outright,
// so the "sent somewhere the answer cannot be" half is now satisfied STRUCTURALLY —
// there is no destination to send anyone to. The half that still has teeth, and the
// half this describe still tests, is the CLASS half: a region must not be described
// as a missing tool output. That is what the negatives below assert, and the
// POSITIVE CONTROL is what keeps them from passing vacuously.
// ===========================================================================

describe("CP-040 — a region ref earns an accurate cause, not a misdirection", () => {
    const REGION_REF = "msg0001-task_result"

    // REWRITTEN BY LANE B2, and what changed is the CONTRACT, not the intent.
    //
    // Fix 3 gave `identityReject` a region branch whose text said a region "is not addressable
    // by a body tool" and pointed at compress. That was true when written and this lane makes it
    // FALSE: prune and extract-distill now route region refs to the sibling domain. The branch
    // is retired, so the two tests that pinned its string are re-pointed at what replaced it.
    //
    // The enduring half — never send the agent to a list that cannot contain the answer — is
    // asserted below exactly as before, because it outlives the mechanism that satisfied it.
    //
    // The EXPOSED-vs-region-SHAPED discrimination fix 3 also guarded is not lost, and is now
    // tested better than it was here: `async-region-domain.test.ts` drives `msg0002-foo_bar` and
    // a wrong-tag ref through `resolveAsyncRegion` against a REAL classified callback and pins
    // `region-not-exposed` on each. That answers from the classifier's own evidence rather than
    // from a hardcoded tag list, which is why the branch could be retired rather than reworded.
    // At THIS fixture the message ref does not resolve at all, so resolution fails before any
    // tag is consulted — the discrimination is genuinely unobservable here, and a test claiming
    // to make it would be asserting its own fixture.

    it("prune on a region ref gets a region cause, never the tool-output misdirection", async () => {
        const message = await prune(
            makeState({ mapped: false }),
            conversation(toolPart({})),
            makeConfig(),
            REGION_REF,
        )
        assert.ok(
            message.includes(
                `${REGION_REF}: no message with that ref — check it against the \`<icm-id>\` tags.`,
            ),
            message,
        )
        // THE ENDURING ASSERTION, narrowed to the half that can still fail. The companion
        // `!includes("<manageable-outputs>")` check is RETIRED rather than kept: step 6 deletes
        // that string from every runtime cause, so no code path can produce it and the assertion
        // would pass on any implementation whatsoever — the degenerate shape this sweep exists to
        // avoid. Its property is now carried structurally (the generic cause has no destination
        // clause at all) and by the byte-exact positive above.
        //
        // This one still discriminates: the generic cause DOES still say "no matching tool
        // output", so a region that fell through to it would fail here. The POSITIVE CONTROL
        // below is what proves that — it asserts the generic cause is reachable and unchanged,
        // so this negative cannot be satisfied by the string having simply disappeared.
        assert.ok(
            !message.includes("no matching tool output"),
            `a region is not a tool output and must not be described as a missing one: ${message}`,
        )
    })

    it("POSITIVE CONTROL: an ordinary unresolved ref still gets the generic cause", async () => {
        // Same harness, same failure point, the ref class whose advice is CORRECT. Without
        // this, replacing the generic string outright would satisfy the assertions above.
        const message = await prune(makeState({ mapped: false }), conversation(toolPart({})))
        assert.ok(
            message.includes(
                `${REF}: no matching tool output.`,
            ),
            message,
        )
    })

    it("dispatch is on the ref's GRAMMAR, so a region-shaped ref never lands in the tool domain", async () => {
        // `msg0001-foo_bar` is region-SHAPED but names no region any envelope exposes. It still
        // routes to the sibling domain, because grammar decides DISPATCH and evidence decides
        // MEMBERSHIP (§3.4) — so it must not come back described as a missing tool output.
        const message = await prune(
            makeState({ mapped: false }),
            conversation(toolPart({})),
            makeConfig(),
            "msg0001-foo_bar",
        )
        // Same narrowing as above: the `<manageable-outputs>` negative is retired because step 6
        // makes it unfalsifiable, while "no matching tool output" still names a live string and
        // so still catches a region-shaped ref that landed in the tool domain.
        assert.ok(!message.includes("no matching tool output"), message)
    })
})
