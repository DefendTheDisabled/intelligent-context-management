import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    computeLiveRemoved,
    sumRemovedMessages,
    computeApproxNewTokens,
    computeLifetimeCredit,
} from "../lib/tools/compress.js"
import { calculateTokensSaved, countTokens } from "../lib/token-utils.js"
import { sendCompressNotification, sendDistillNotification } from "../lib/ui/notification.js"
import { formatTokenCount, truncateMiddle } from "../lib/ui/utils.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { Logger } from "../lib/logger.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { seedCurrentOutputRepresentation, seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"

// ================================================================
// Fixtures (loose `any` — mirrors post-management-baseline.test.ts)
// ================================================================
const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return noopLogger } }

function text(t: string): any {
    return { type: "text", text: t }
}
function reasoning(t: string): any {
    return { type: "reasoning", text: t }
}
function toolPart(
    callID: string,
    tool: string,
    status: string,
    input: any,
    output?: any,
    error?: any,
): any {
    return { type: "tool", callID, tool, state: { status, input, output, error } }
}
function msg(id: string, role: "assistant" | "user", created: number, parts: any[]): any {
    return { info: { id, role, time: { created } }, parts }
}

const noConfig = {} as any // applyManagement() does not read config (verified apply-management.ts)

// ================================================================
// computeLiveRemoved + sumRemovedMessages (§1.3.2)
// ================================================================
describe("computeLiveRemoved (§1.3.2)", () => {
    it("T1 clean range: counts content + overhead of removed messages; no consumed summaries", () => {
        const state = createSessionState()
        const msgs = [
            msg("m1", "assistant", 1000, [
                text("alpha bravo charlie delta echo foxtrot"),
                toolPart("t1", "read", "completed", { filePath: "x" }, "a fairly large tool output body to be counted"),
            ]),
        ]
        const r = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [])
        assert.ok(r)
        assert.equal(r!.consumedSummaryTokens, 0)
        assert.ok(r!.liveRemoved > 0, "non-empty removed message has positive live size")
    })

    it("T2 prune-then-compress same message: still counts the tool INPUT the old de-dup dropped", () => {
        const state = createSessionState()
        const bigInput = "BIG INPUT TOKENS ".repeat(50)
        const bigOutput = "BIG OUTPUT TOKENS ".repeat(50)
        const msgs = [
            msg("m1", "assistant", 1000, [
                text("ctx"),
                toolPart("t1", "read", "completed", { data: bigInput }, bigOutput),
            ]),
        ]
        // A PRIOR prune stubbed t1's OUTPUT (callID already in manage.toolIds), but the message
        // itself was never removed — so its text + tool INPUT are still live.
        seedCurrentOutputRepresentation(state, { callId: "t1" })
        const r = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [])
        assert.ok(r)
        // The whole message is removed by compress → its still-live INPUT is recovered and MUST be
        // counted. The OLD de-dup filter excluded the entire tool (callID in manage.toolIds),
        // dropping this input — the core regression.
        assert.ok(
            r!.liveRemoved > countTokens(bigInput),
            "tool input is counted (old code dropped it)",
        )
        // But the stubbed output is NOT counted at its original size.
        assert.ok(
            r!.liveRemoved < countTokens(bigInput) + countTokens(bigOutput),
            "previously-stubbed output not re-credited at full size",
        )
    })

    it("T3 distill-then-compress (message removed): distilled tool counted as REPLACEMENT", () => {
        const state = createSessionState()
        const bigOutput = "ORIGINAL OUTPUT CONTENT ".repeat(80)
        const replacement = "[extract-distill output]\n\nDistilled:\nshort"
        const msgs = [
            msg("m1", "assistant", 1000, [
                toolPart("t1", "read", "completed", { filePath: "x" }, bigOutput),
            ]),
        ]
        // Prior extract-distill: replacement overlay + added to manage.toolIds.
        seedCurrentOutputRepresentation(state, { callId: "t1", replacement })
        const r = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [])
        assert.ok(r)
        assert.ok(
            r!.liveRemoved < countTokens(bigOutput),
            "original output not counted — distilled item valued as its replacement",
        )
    })

    it("staged distill IN RANGE is valued at the committed form, without mutating live state", () => {
        // Gate C re-audit 3 INVERTED THIS ASSERTION, deliberately. It used to require that the
        // compress price the staged replacement (`liveRemoved < raw`). That is the C3-B2 defect:
        // the target's parent is inside the removal set, so the stub can never exist — the message
        // carrying it is about to leave the request whole. Pricing it made a compress earn a
        // temporary form's mass, in whichever direction the stub happened to differ from the body
        // (smaller for a large output, LARGER for a short one). The compress now prices the
        // COMMITTED representation, which also makes its figure independent of the queue.
        const state = createSessionState()
        const bigOutput = "ORIGINAL OUTPUT CONTENT ".repeat(80)
        const replacement = "[extract-distill output]\n\nDistilled:\nshort"
        const scene = () => [
            msg("m1", "assistant", 1000, [
                toolPart("t1", "read", "completed", { filePath: "x" }, bigOutput),
            ]),
        ]
        const bare = computeLiveRemoved(createSessionState(), noConfig, scene() as any, ["m1"], [])

        stageOperation(state, {
            tool: "extract-distill",
            callID: "t1",
            replacementText: replacement,
            originalTokens: countTokens(bigOutput),
            replacementTokens: countTokens(replacement),
            plannedDelta: countTokens(bigOutput) - countTokens(replacement),
            origins: new Map(),
        })

        const r = computeLiveRemoved(state, noConfig, scene() as any, ["m1"], [])

        assert.ok(r && bare)
        assert.ok(
            r!.liveRemoved >= countTokens(bigOutput),
            "the raw output is counted, not the stub that will never exist",
        )
        assert.equal(
            r!.liveRemoved,
            bare!.liveRemoved,
            "and the valuation is queue-INDEPENDENT: staging the operation changed nothing",
        )
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "estimate writes no live revision")
        assert.deepEqual(state.outputAuthority.records, [], "estimate writes no compression record")
    })

    it("prices a staged compress through a stack-scoped omission overlay without writing live flat state", () => {
        const state = createSessionState()
        const messages = [
            msg("m1", "assistant", 1000, [text("already claimed by a staged compress ".repeat(20))]),
        ]
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "m1",
            expandedSummary: "earlier staged summary",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: ["m1"],
            preserveCallIds: [],
            guardCurrentTurn: false,
            newSummaryTokens: 5,
            liveRemoved: 100,
            plannedDelta: 95,
            origins: new Map(),
        } as any)

        const estimate = computeLiveRemoved(state, noConfig, messages as any, ["m1"], [])

        assert.ok(estimate)
        assert.equal(
            estimate.liveRemoved,
            0,
            "the hypothetical view does not price bytes an earlier staged compress already removes",
        )
        assert.equal(
            Object.hasOwn(state.manage, "messageIds"),
            false,
            "the estimate never revives the retired field",
        )
        assert.equal(state.outputAuthority.records.length, 0, "the overlay does not become durable authority")
        assert.equal(state.stagedOps.length, 1, "the overlay is discarded without mutating the queue")
    })

    it("T8 standalone omission: a tool in a NON-removed (preserved) message contributes nothing", () => {
        const state = createSessionState()
        const keep = msg("mKeep", "assistant", 1000, [
            toolPart("tKeep", "read", "completed", { filePath: "x" }, "must NOT be counted ".repeat(40)),
        ])
        const remove = msg("mRemove", "assistant", 2000, [text("removed content body")])
        const both = computeLiveRemoved(state, noConfig, [keep, remove] as any, ["mRemove"], [])
        const onlyRemoved = computeLiveRemoved(state, noConfig, [remove] as any, ["mRemove"], [])
        assert.ok(both && onlyRemoved)
        assert.equal(
            both!.liveRemoved,
            onlyRemoved!.liveRemoved,
            "preserved message's tool output excluded from the estimate",
        )
    })

    it("T13 standalone edit/write in a non-removed message is not counted", () => {
        const state = createSessionState()
        const keep = msg("mKeep", "assistant", 1000, [
            toolPart("tE", "edit", "completed", { filePath: "x", content: "EDIT ".repeat(50) }, "ok"),
        ])
        const remove = msg("mRemove", "assistant", 2000, [text("small")])
        const r = computeLiveRemoved(state, noConfig, [keep, remove] as any, ["mRemove"], [])
        const onlyRemoved = computeLiveRemoved(state, noConfig, [remove] as any, ["mRemove"], [])
        assert.ok(r && onlyRemoved)
        assert.equal(r!.liveRemoved, onlyRemoved!.liveRemoved, "preserved edit not credited")
    })

    it("T12 consumed (bN) summary credited — read from certified graph before mutation", () => {
        const state = createSessionState()
        const priorSummary = "a previously compressed summary body that should be credited ".repeat(8)
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "anchorOther", summary: priorSummary }])
        const msgs = [msg("anchorOther", "assistant", 500, [text("anchor")]), msg("m1", "assistant", 1000, [text("x")])]
        const r = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [1])
        assert.ok(r)
        assert.ok(r!.consumedSummaryTokens > 0, "consumed summary credited (HIGH-1)")
        assert.equal(r!.consumedSummaryTokens, countTokens(priorSummary))
        assert.ok(
            r!.liveRemoved >= r!.consumedSummaryTokens,
            "liveRemoved includes the consumed summary tokens",
        )
    })

    /**
     * CP-040 §3.5.2 / adversarial audit F2 — a compress range covering a callback with a STAGED
     * region operation must price that callback POST-operation, or the queue's summed
     * `plannedTokens` claims the same bytes twice (measured 2,420 + 2,392 = 4,812 for a true
     * saving of 2,420).
     *
     * THE FIXTURE IS DELIBERATELY NOT CLASSIFIED, and that is the assertion behind the assertion.
     * The seed the tool-output side uses would need the canonical writer to classify this
     * callback, which `computeLiveRemoved`'s removed-message subset cannot guarantee. The credit
     * is a subtraction of the operation's own carried pair, so it must hold with no Task-start
     * stub, no correlation, and no envelope parsing anywhere in reach.
     *
     * EXACT DIFFERENCE, NOT "LESS THAN RAW". Two runs of the identical scene, differing only in
     * whether the operation is staged, must differ by exactly `beforeTokens − afterTokens`. A
     * `<` assertion would pass on any credit at all, including a wrong one, and would also pass
     * if both sides degraded together.
     */
    // THE PAIR IS DERIVED FROM THE SCENE, NOT PICKED. A first draft hard-coded the incident's
    // real 2,420/28 against a fixture body worth ~816 tokens; the subtraction went negative, the
    // zero floor absorbed it, and the assertion failed against CORRECT production code. A staged
    // pair that does not describe the fixture it is staged against tests nothing — so the
    // `beforeTokens` here IS this callback part's measured weight, and every case below asserts
    // that premise before trusting the difference.
    const CALLBACK_PART_TEXT = "ASYNC RETURN BODY ".repeat(160)
    const REGION_AFTER_TOKENS = 28

    const regionTarget = (over: any = {}) => ({
        regionKey: "region:3:cb1:6:prt_cb:11:task_result",
        parentMessageId: "cb1",
        partId: "prt_cb",
        region: "task_result",
        ref: "msg0002-task_result",
        beforeTokens: countTokens(CALLBACK_PART_TEXT),
        afterTokens: REGION_AFTER_TOKENS,
        ...over,
    })

    const callbackScene = () => [
        msg("a0", "assistant", 1000, [text("preamble")]),
        msg("cb1", "user", 2000, [text(CALLBACK_PART_TEXT)]),
    ]

    /** The floor in `computeLiveRemoved` must never be what produces the observed difference. */
    const assertCreditIsNotFloored = (uncredited: number, target: ReturnType<typeof regionTarget>) =>
        assert.ok(
            uncredited >= target.beforeTokens,
            `fixture premise: the uncredited estimate (${uncredited}) must carry the region's ` +
                `full weight (${target.beforeTokens}), or the zero floor decides the result`,
        )

    it("a staged region PRUNE inside the range does not move the compress valuation", () => {
        // Gate C re-audit 3 INVERTED THIS ASSERTION. It used to require that staging the region
        // reduce the compress's estimate by exactly the carried pair — `stagedRegionCreditWithin`,
        // now deleted. That subtraction froze a dependency at staging time, and the reversal it
        // needed at application was only correct while the queue had not changed since: a region
        // inserted LATER was never absorbed, and a SUPERSEDED region's old value could not be
        // recovered from the surviving array. The compress now prices the committed
        // representation and the covered region is subsumed at compile instead, so the estimate
        // must not move at all — which is what makes late insertion and replacement correct by
        // construction.
        const target = regionTarget()

        const bare = createSessionState()
        const withoutOp = computeLiveRemoved(bare, noConfig, callbackScene() as any, ["cb1"], [])

        const staged = createSessionState()
        stageOperation(staged, {
            tool: "prune",
            regions: [target],
            plannedDelta: target.beforeTokens - target.afterTokens,
            origins: new Map(),
        } as any)
        const withOp = computeLiveRemoved(staged, noConfig, callbackScene() as any, ["cb1"], [])

        assert.ok(bare && staged && withoutOp && withOp)
        // Premise retained: the estimate must carry the region's full weight, or an equality at
        // zero could be produced by the floor rather than by queue-independence.
        assertCreditIsNotFloored(withoutOp!.liveRemoved, target)
        assert.equal(
            withoutOp!.liveRemoved,
            withOp!.liveRemoved,
            "the compress valuation is independent of what else is staged",
        )
        assert.equal(staged.stagedOps.length, 1, "the estimate did not disturb the queue")
    })

    it("a staged region EXTRACT-DISTILL is treated identically — verified, not assumed", () => {
        // The Principal's open question. `StagedRegionExtractDistillOperation` carries ONE
        // `StagedRegionTarget` where the prune variant carries an array, and the before/after
        // pair is defined on that shared target type — so this is the same carried measurement
        // rather than a lookalike that happens to work. Asserted behaviourally because a type
        // sharing a field is not evidence that a consumer reads it.
        const target = regionTarget()

        const bare = createSessionState()
        const withoutOp = computeLiveRemoved(bare, noConfig, callbackScene() as any, ["cb1"], [])

        const staged = createSessionState()
        stageOperation(staged, {
            tool: "extract-distill",
            region: target,
            replacementText: "kept fragment",
            plannedDelta: target.beforeTokens - target.afterTokens,
            origins: new Map(),
        } as any)
        const withOp = computeLiveRemoved(staged, noConfig, callbackScene() as any, ["cb1"], [])

        assert.ok(withoutOp && withOp)
        assertCreditIsNotFloored(withoutOp!.liveRemoved, target)
        assert.equal(
            withoutOp!.liveRemoved,
            withOp!.liveRemoved,
            "both region variants leave the compress valuation untouched — see the prune sibling",
        )
    })

    it("a staged region OUTSIDE the range keeps its full delta — the scoping arm", () => {
        // Without this, "subtract every staged region" would pass both tests above and silently
        // under-report every compress that does not cover the callback.
        const target = regionTarget({ parentMessageId: "cb_elsewhere" })

        const bare = createSessionState()
        const withoutOp = computeLiveRemoved(bare, noConfig, callbackScene() as any, ["cb1"], [])

        const staged = createSessionState()
        stageOperation(staged, {
            tool: "prune",
            regions: [target],
            plannedDelta: target.beforeTokens - target.afterTokens,
            origins: new Map(),
        } as any)
        const withOp = computeLiveRemoved(staged, noConfig, callbackScene() as any, ["cb1"], [])

        assert.ok(withoutOp && withOp)
        // A DEGRADING EQUALITY WITHOUT THIS. Both sides floored to zero would compare equal and
        // "prove" the scoping arm while the credit was in fact swallowing the whole estimate.
        assertCreditIsNotFloored(withoutOp!.liveRemoved, target)
        assert.equal(
            withOp!.liveRemoved,
            withoutOp!.liveRemoved,
            "a callback this compress does not remove is not double counted by it",
        )
    })

    it("T15 log silence: estimate path completes with a disabled logger (no session-log pollution)", () => {
        // The internal applyManagement() pass runs with `new Logger(false)`. A removed message that anchors a
        // prior summary triggers filterCompressedRanges' logger.info path inside the clone — which
        // must stay silent. The one-argument constructor disables both daily logs and snapshots.
        const disabledLogger = new Logger(false)
        assert.equal(disabledLogger.enabled, false, "Logger(false) disables daily log writes")
        assert.equal(disabledLogger.snapshotMode, "off", "Logger(false) disables snapshot writes")
        const state = createSessionState()
        seedCurrentLegacyBlocks(state, [
            { blockId: 1, anchorMessageId: "m1", summary: "prior summary at the removed anchor" },
        ])
        const msgs = [msg("m1", "assistant", 1000, [text("body")])]
        const r = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [])
        assert.ok(r, "completes even when the clone's management injects a summary (silently)")
    })

})

describe("sumRemovedMessages (§1.3.2 helper)", () => {
    it("counts only ids in removedIds; skips others", () => {
        const state = createSessionState()
        const a = msg("a", "assistant", 1000, [text("aaaa bbbb cccc")])
        const b = msg("b", "assistant", 2000, [text("dddd eeee ffff")])
        const removed = new Set(["a"])
        const onlyA = sumRemovedMessages(state, removed, [a, b] as any, new Set<string>())
        const justA = sumRemovedMessages(state, removed, [a] as any, new Set<string>())
        assert.equal(onlyA, justA, "message 'b' not in removedIds contributes nothing")
        assert.ok(onlyA > 0)
    })

    it("skips compacted / already-managed messages", () => {
        const state = createSessionState()
        const a = msg("a", "assistant", 1000, [text("should be skipped")])
        // CP-ctx-051: the explicit replay set says "a" is outside the model view.
        assert.equal(
            sumRemovedMessages(state, new Set(["a"]), [a] as any, new Set(["a"])),
            0,
        )
    })

    it("counts text, reasoning, and tool content", () => {
        const state = createSessionState()
        const plain = msg("a", "assistant", 1000, [text("short")])
        const rich = msg("a", "assistant", 1000, [
            text("short"),
            reasoning("a long private reasoning chain that should be counted toward removal"),
            toolPart("t1", "read", "completed", { filePath: "x" }, "a tool output body that also counts"),
        ])
        const gPlain = sumRemovedMessages(state, new Set(["a"]), [plain] as any, new Set<string>())
        const gRich = sumRemovedMessages(state, new Set(["a"]), [rich] as any, new Set<string>())
        assert.ok(gRich > gPlain, "reasoning + tool content add to the sum")
    })
})

// ================================================================
// computeApproxNewTokens (T9) + computeLifetimeCredit clamp
// ================================================================
describe("computeApproxNewTokens (§1.3.3 / T9)", () => {
    it("normal: lastTokens − liveRemoved + newSummary", () => {
        assert.equal(computeApproxNewTokens(1000, 500, 100), 600)
    })
    it("T9 growth shown when summary > removed (NOT floored to lastTokens)", () => {
        const r = computeApproxNewTokens(1000, 100, 500)
        assert.equal(r, 1400)
        assert.ok(r > 1000, "context grew — surfaced, not hidden (HIGH-4)")
    })
    it("clamps at 0 only on impossible over-removal", () => {
        assert.equal(computeApproxNewTokens(1000, 5000, 0), 0)
    })
})

describe("computeLifetimeCredit (§1.3.3)", () => {
    it("positive saving passes through", () => {
        assert.equal(computeLifetimeCredit(500, 100), 400)
    })
    it("clamped at 0 on a growth op (cumulative savings never ticks negative)", () => {
        assert.equal(computeLifetimeCredit(100, 500), 0)
    })
})

// ================================================================
// calculateTokensSaved — per-tool-type prune parity (T11, §1.3.6)
// ================================================================
describe("calculateTokensSaved per-tool-type parity (T11, §1.3.6)", () => {
    it("normal completed tool: output − stub, NOT input + output", () => {
        const state = createSessionState()
        const bigInput = "INPUT ".repeat(60)
        const bigOutput = "OUTPUT ".repeat(60)
        const msgs = [
            msg("m1", "assistant", 1000, [
                toolPart("t1", "read", "completed", { data: bigInput }, bigOutput),
            ]),
        ]
        const saved = calculateTokensSaved(state, msgs as any, ["t1"], new Set<string>())
        assert.ok(saved > 0)
        assert.ok(
            saved <= countTokens(bigOutput),
            "saving is at most the output (input + wrapper survive the stub)",
        )
        assert.ok(
            saved < countTokens(bigInput) + countTokens(bigOutput),
            "input is NOT credited — the over-credit bug is fixed",
        )
    })

    it("edit: whole part removed → input IS credited", () => {
        const state = createSessionState()
        const bigInput = "EDIT CONTENT ".repeat(60)
        const msgs = [
            msg("m1", "assistant", 1000, [
                toolPart("t1", "edit", "completed", { filePath: "x", content: bigInput }, "ok"),
            ]),
        ]
        const saved = calculateTokensSaved(state, msgs as any, ["t1"], new Set<string>())
        assert.ok(saved > countTokens(bigInput), "edit input credited (removeManagedFullTools removes the whole part)")
    })

    it("question: questions-input delta only (output NOT credited → output-size invariant)", () => {
        const state = createSessionState()
        const questions = Array.from({ length: 8 }, (_, i) => ({ header: `Q${i} header`, body: "body ".repeat(20) }))
        const mkMsgs = (output: string) => [
            msg("m1", "assistant", 1000, [toolPart("t1", "question", "completed", { questions }, output)]),
        ]
        // Output survives the management op, so the saving must be INVARIANT to output size.
        const savedSmall = calculateTokensSaved(state, mkMsgs("ok") as any, ["t1"], new Set<string>())
        const savedHuge = calculateTokensSaved(
            state,
            mkMsgs("ANSWER OUTPUT ".repeat(300)) as any,
            ["t1"],
            new Set<string>(),
        )
        assert.equal(savedSmall, savedHuge, "output size does not change the saving — output is not credited")
        assert.ok(savedSmall > 0, "questions input IS credited")
    })

    it("errored tool: string-input delta only (error survives)", () => {
        const state = createSessionState()
        const bigCmd = "rm -rf ".repeat(60)
        const msgs = [
            msg("m1", "assistant", 1000, [
                toolPart("t1", "bash", "error", { command: bigCmd }, undefined, "permission denied"),
            ]),
        ]
        const saved = calculateTokensSaved(state, msgs as any, ["t1"], new Set<string>())
        assert.ok(saved > 0, "errored string input credited")
        assert.ok(saved <= countTokens(bigCmd), "only the input delta (error survives)")
    })

    it("already extract-distilled tool is skipped → 0 (delta credited to distill)", () => {
        const state = createSessionState()
        const msgs = [
            msg("m1", "assistant", 1000, [
                toolPart("t1", "read", "completed", { filePath: "x" }, "OUTPUT ".repeat(60)),
            ]),
        ]
        seedCurrentOutputRepresentation(state, {
            callId: "t1",
            replacement: "[extract-distill output] short",
            managed: false, // NOT added to manage.toolIds — exercises the extractDistillReplacements-only branch
        })
        assert.equal(calculateTokensSaved(state, msgs as any, ["t1"], new Set<string>()), 0)
    })

    it("ids not present contribute nothing", () => {
        const state = createSessionState()
        const msgs = [msg("m1", "assistant", 1000, [toolPart("t1", "read", "completed", { filePath: "x" }, "out")])]
        assert.equal(calculateTokensSaved(state, msgs as any, ["nonexistent"], new Set<string>()), 0)
    })
})

// ================================================================
// sendDistillNotification (queued planned-savings phrasing)
// ================================================================
describe("sendDistillNotification (queued planned-savings phrasing)", () => {
    const successes = [
        {
            ref: "msg0005-abc123",
            callID: "t1",
            description: "2 extractions + distillation",
            tokensSaved: 1400,
            originalTokens: 2400,
            replacementTokens: 1000,
        },
        {
            ref: "msg0006-def456",
            callID: "t2",
            description: "distillation only",
            tokensSaved: 300,
            originalTokens: 1000,
            replacementTokens: 700,
        },
    ]

    it("manageNotification 'off' → no notification, returns false", async () => {
        const state = createSessionState()
        let called = false
        const client = {
            session: { prompt: async () => { called = true } },
            tui: { showToast: async () => { called = true } },
        }
        const cfg = { manageNotification: "off", manageNotificationType: "chat" }
        const r = await sendDistillNotification(
            client as any, noopLogger, cfg as any, state, "ses", successes, new Map(), "", {},
        )
        assert.equal(r, false)
        assert.equal(called, false)
    })

    it("empty successes → returns false even when enabled", async () => {
        const state = createSessionState()
        const client = { session: { prompt: async () => {} }, tui: { showToast: async () => {} } }
        const cfg = { manageNotification: "detailed", manageNotificationType: "chat" }
        const r = await sendDistillNotification(
            client as any, noopLogger, cfg as any, state, "ses", [], new Map(), "", {},
        )
        assert.equal(r, false)
    })

    it("detailed + chat → sendIgnoredMessage carrying queued before→after totals and items", async () => {
        const state = createSessionState()
        state.stats.manageTokenCounter = 1700 // this op's delta (pre-fold), as the call site arranges
        let sent = ""
        const client = {
            session: { prompt: async (req: any) => { sent = req.body.parts[0].text } },
            tui: { showToast: async () => {} },
        }
        const cfg = { manageNotification: "detailed", manageNotificationType: "chat" }
        const r = await sendDistillNotification(
            client as any, noopLogger, cfg as any, state, "ses", successes, new Map(), "", { agent: "build" },
        )
        assert.equal(r, true)
        assert.match(sent, /Queued extract-distill/, "carries the queued extract-distill toolbox line")
        assert.match(
            sent,
            /Queued extract-distill \(~3\.4K → ~1\.7K tokens planned\)/,
            "header carries summed before→after tokens",
        )
        assert.match(
            sent,
            /msg0005-abc123 \(2 extractions \+ distillation\): ~2\.4K → ~1K tokens/,
            "first item carries before→after tokens",
        )
        assert.match(
            sent,
            /msg0006-def456 \(distillation only\): ~1K → ~700 tokens/,
            "second item carries before→after tokens",
        )
        assert.doesNotMatch(sent, /Extract-distilling|saved total|tokens saved/)
    })

    it("detailed + toast → showToast invoked with queued phrasing", async () => {
        const state = createSessionState()
        state.stats.manageTokenCounter = 3400
        let toast: any = null
        const client = {
            session: { prompt: async () => {} },
            tui: { showToast: async (req: any) => { toast = req.body } },
        }
        const cfg = { manageNotification: "detailed", manageNotificationType: "toast" }
        const r = await sendDistillNotification(
            client as any, noopLogger, cfg as any, state, "ses", successes, new Map(), "", {},
        )
        assert.equal(r, true)
        assert.ok(toast)
        assert.equal(toast.title, "ICM: Extract-Distill Notification")
        assert.match(toast.message, /Queued extract-distill/)
        assert.doesNotMatch(toast.message, /Extract-distilling|saved total|tokens saved/)
    })
})

// ================================================================
// sendCompressNotification (queued planned-savings phrasing)
// ================================================================
describe("sendCompressNotification (queued planned-savings phrasing)", () => {
    const baseCfg = {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        tools: { compress: { showCompression: false } },
    }
    const startResult = { messageId: "m0", messageIndex: 0 }
    const endResult = { messageId: "m50", messageIndex: 50 }

    function chatClient(capture: { sent: string }): any {
        return {
            session: {
                prompt: async (req: any) => {
                    capture.sent = req.body.parts[0].text
                },
            },
            tui: { showToast: async () => {} },
        }
    }

    it("manageNotification 'off' → no notification, returns false", async () => {
        const state = createSessionState()
        let called = false
        const client = {
            session: { prompt: async () => { called = true } },
            tui: { showToast: async () => { called = true } },
        }
        const cfg = { ...baseCfg, manageNotification: "off" }
        const r = await sendCompressNotification(
            client as any, noopLogger, cfg as any, state, "ses",
            ["t1", "t2"], ["m1"], "Topic", "summary text",
            startResult, endResult, 100, 1300, 3, 2800, {},
        )
        assert.equal(r, false)
        assert.equal(called, false)
    })

    it("detailed + chat → queued before→after header, Items counts, and preserved clause", async () => {
        const state = createSessionState()
        const cap = { sent: "" }
        const r = await sendCompressNotification(
            chatClient(cap), noopLogger, baseCfg as any, state, "ses",
            new Array(101).fill("t"), new Array(47).fill("m"), "Partner Empty Return",
            "summary text", startResult, endResult, 100, 1300, 3, 2800, { agent: "build" },
        )
        assert.equal(r, true)
        assert.match(
            cap.sent,
            /Queued compress \(~2\.8K → ~1\.3K tokens planned\)/,
            "header shows before→after footprint",
        )
        assert.match(cap.sent, /47 messages and 101 tools queued/, "Items line with queued counts")
        assert.match(cap.sent, /; 3 tools preserved/, "preserved clause when > 0")
        assert.ok(!/→ Output:/.test(cap.sent), "redundant Output line removed")
        assert.doesNotMatch(cap.sent, /Compressing|saved total|tokens saved|condensed/)
    })

    it("preservedCount 0 → no preserved clause; 1 → singular 'tool'", async () => {
        const state = createSessionState()
        const cap0 = { sent: "" }
        await sendCompressNotification(
            chatClient(cap0), noopLogger, baseCfg as any, state, "ses",
            ["t1"], ["m1"], "Topic", "summary", startResult, endResult, 100, 800, 0, 1600, {},
        )
        assert.ok(!/preserved/.test(cap0.sent), "no preserved clause when count is 0")

        const cap1 = { sent: "" }
        await sendCompressNotification(
            chatClient(cap1), noopLogger, baseCfg as any, state, "ses",
            ["t1"], ["m1"], "Topic", "summary", startResult, endResult, 100, 800, 1, 1600, {},
        )
        assert.match(cap1.sent, /; 1 tool preserved/, "singular 'tool' when count is 1")
        assert.ok(!/1 tools preserved/.test(cap1.sent), "no plural for count of 1")
    })

    it("before→after header present regardless of showCompression; summary text gated by it", async () => {
        const state = createSessionState()
        const capOn = { sent: "" }
        const cfgOn = { ...baseCfg, tools: { compress: { showCompression: true } } }
        await sendCompressNotification(
            chatClient(capOn), noopLogger, cfgOn as any, state, "ses",
            ["t1"], ["m1"], "Topic", "THE_SUMMARY_BODY", startResult, endResult, 100, 800, 0, 1600, {},
        )
        assert.match(capOn.sent, /→ Compression: THE_SUMMARY_BODY/, "summary shown when showCompression true")
        assert.match(
            capOn.sent,
            /Queued compress \(~1\.6K → ~800 tokens planned\)/,
            "before→after header present with showCompression true",
        )
        assert.ok(!/→ Output:/.test(capOn.sent), "Output line removed with showCompression true")

        const capOff = { sent: "" }
        await sendCompressNotification(
            chatClient(capOff), noopLogger, baseCfg as any, state, "ses",
            ["t1"], ["m1"], "Topic", "THE_SUMMARY_BODY", startResult, endResult, 100, 800, 0, 1600, {},
        )
        assert.ok(!/THE_SUMMARY_BODY/.test(capOff.sent), "summary text omitted when showCompression false")
        assert.match(
            capOff.sent,
            /Queued compress \(~1\.6K → ~800 tokens planned\)/,
            "before→after header present without showCompression",
        )
        assert.ok(!/→ Output:/.test(capOff.sent), "Output line removed without showCompression")
    })

    it("removedTokens null → after-only header fallback", async () => {
        const state = createSessionState()
        const cap = { sent: "" }
        await sendCompressNotification(
            chatClient(cap), noopLogger, baseCfg as any, state, "ses",
            ["t1"], ["m1"], "Topic", "summary", startResult, endResult, 100, 800, 0, null, {},
        )
        assert.match(
            cap.sent,
            /Queued compress \(~800 tokens planned\)/,
            "unknown before value falls back to after-only footprint",
        )
        assert.ok(!/→ ~800 tokens/.test(cap.sent), "fallback does not render a before→after arrow")
    })
})

describe("toolbox display helpers", () => {
    it("formatTokenCount bare mode omits the tokens suffix", () => {
        assert.equal(formatTokenCount(3400, false), "3.4K")
        assert.equal(formatTokenCount(234, false), "234")
        assert.equal(formatTokenCount(234), "234 tokens")
    })

    it("truncateMiddle preserves short strings and trailing filenames", () => {
        const short = "lib/ui/utils.ts"
        assert.equal(truncateMiddle(short, 60), short)

        const longPath = "C:/ai-work/DTD/context-management/intelligent-context-management/lib/ui/notification.ts"
        const truncated = truncateMiddle(longPath, 60)
        assert.equal(truncated.length, 60)
        assert.ok(truncated.includes("…"), "middle truncation marker present")
        assert.ok(truncated.endsWith("notification.ts"), "trailing filename retained")
    })
})
