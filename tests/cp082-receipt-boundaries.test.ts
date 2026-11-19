/**
 * CP-ctx-082 C1 — compress boundaries that name a stored-only row (such as an ICM receipt).
 *
 * ICM numbers every stored message, but the host never sends a stored-only row and ICM gives it no
 * `<icm-id>` tag, so an agent counting from the gaps in its own numbering names one. C1 classifies
 * each endpoint, checks ordering on the NAMED rows, then moves a stored-only endpoint inward, within
 * the named interval, to the first boundary-admitted row (CP §3 steps 1–7). CP §4.1 claims that
 * cannot change what the call selects; the seeded oracle below is the test that claim has to
 * survive, and `scripts/verify-cp082-controls.mjs` shows each guard's tests failing without it.
 *
 * Receipts come from the REAL producer (`sendIgnoredMessage`), never a hand-built `ignored` part,
 * so a change to what the producer posts reaches these tests. Legacy blocks go through the real
 * compatibility path (`legacyRecordsFromV3` → `sealLegacyRecord`) and the real snapshot.
 *
 * LINE PARITY (CP §6.1). This file is carried from the v1 line with its bodies unchanged except
 * where marked LINE-SPECIFIC: the two imports, as in the CP-063/CP-064 suites, and the last test,
 * where v1's P19 deletion rebuild has no counterpart on this line (Core's ordinals supply refs).
 * On native v2 histories C1 never fires (CP §4.2, `cp082-v2-native-parity.test.ts`); these
 * fixtures build v1-shaped stored-only rows to show the carried resolver behaves identically.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { Logger } from "../lib/logger.js"
import { sendIgnoredMessage } from "../lib/ui/notification.js"
import { formatProgressBar } from "../lib/ui/utils.js"
// LINE-SPECIFIC: v1 numbers messages in-tree (`../lib/message-ids.js`); 3.x tests seed refs here.
import { assignMessageRefs } from "./message-refs-fixture.js"
// LINE-SPECIFIC: v1 builds this handler from `../lib/tools/compress.js`.
import { createCompressTool } from "./kernel-tool-context.js"
import { createSessionState } from "../lib/state/state.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { legacyRecordsFromV3, sealLegacyRecord } from "../lib/state/compress-journal.js"
import { stepChronology } from "../lib/state/utils.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { isProtectedUserMessage, isStoredOnlyUserRow } from "../lib/messages/utils.js"
import {
    HIDDEN_ONLY_INTERVAL_REFUSAL,
    buildSearchContext,
    parseBlockPlaceholders,
    resolveBoundaryIds,
    resolveRange,
    validateSummaryPlaceholders,
} from "../lib/tools/compress-utils.js"
import { createTestSessionState, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const CALLBACK_FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const SESSION = "ses_cp082_receipts"
const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

// --- messages -------------------------------------------------------------------------------

const textPart = (messageID: string, id: string, text: string, over: any = {}): any => ({
    id,
    messageID,
    sessionID: SESSION,
    type: "text",
    text,
    ...over,
})

const userInfo = (id: string): any => ({
    id,
    sessionID: SESSION,
    role: "user",
    agent: "build",
    model: { providerID: TEST_ORDINARY_READING.providerId, modelID: TEST_ORDINARY_READING.modelId },
    time: { created: 100 },
    variant: "test",
})

const user = (id: string, text = `user ${id}`): any => ({
    info: userInfo(id),
    parts: [textPart(id, `${id}_p`, text)],
})

const assistant = (id: string, parts: any[] = []): any => ({
    info: {
        id,
        sessionID: SESSION,
        role: "assistant",
        providerID: TEST_ORDINARY_READING.providerId,
        modelID: TEST_ORDINARY_READING.modelId,
        time: { created: 200 },
    },
    parts: [textPart(id, `${id}_t`, `assistant ${id}`), ...parts],
})

const toolPart = (messageID: string, callID: string, tool = "read"): any => ({
    id: `${messageID}_${callID}`,
    messageID,
    sessionID: SESSION,
    type: "tool",
    callID,
    tool,
    state: {
        status: "completed",
        input: { filePath: `${callID}.txt` },
        output: `OUTPUT ${callID} `.repeat(40),
    },
})

const stepStart = (messageID: string, n: number): any => ({
    id: `${messageID}_step${n}`,
    messageID,
    sessionID: SESSION,
    type: "step-start",
})

let producedReceipt: Promise<any> | undefined
/** The part the real receipt producer posts, captured once. */
function receiptPart(): Promise<any> {
    return (producedReceipt ??= (async () => {
        let request: any = null
        await sendIgnoredMessage(
            { session: { prompt: async (value: any) => void (request = value) } },
            SESSION,
            "▣ ICM | Compress queued — 3 message(s) planned for summary replacement.",
            { agent: "build", providerId: "anthropic", modelId: "claude-opus-5", variant: "max" },
            noopLogger,
        )
        assert.ok(request, "FIXTURE GUARD: the real producer must call session.prompt")
        const part = request.body.parts[0]
        assert.equal(part.ignored, true, "FIXTURE GUARD: the producer's receipt part is ignored")
        return part
    })())
}

const receiptFrom = (part: any, id: string): any => ({
    info: userInfo(id),
    parts: [{ ...part, id: `${id}_p`, messageID: id, sessionID: SESSION }],
})

async function receipt(id: string): Promise<any> {
    const message = receiptFrom(await receiptPart(), id)
    assert.ok(isStoredOnlyUserRow(message), "FIXTURE GUARD: a posted receipt is a stored-only row")
    return message
}

/** A stored notice whose marker is a `"context"` notice, with only `ignored` parts (CP §6.1). */
async function ignoredContextNotice(id: string): Promise<any> {
    const message = receiptFrom(await receiptPart(), id)
    message.info.notice = { producer: "sams", key: `start-${id}`, kind: "context" }
    assert.ok(isStoredOnlyUserRow(message), "FIXTURE GUARD: the notice row is stored-only")
    assert.ok(isProtectedUserMessage(message), "FIXTURE GUARD: its metadata makes it protected")
    return message
}

/** A persisted row with a caller-supplied `msg_icm_summary_*` ID (`messages/utils.ts:266–280`). */
const persistedIcmSummary = (id: string): any => ({
    info: userInfo(id),
    parts: [textPart(id, `${id}_p`, "a persisted row ICM classifies as its own")],
})

// --- legacy blocks, through the real compatibility path -----------------------------------------

interface BlockSpec {
    blockId: number
    anchorMessageId: string
    summary?: string
}

function installLegacyBlocks(state: any, blocks: readonly BlockSpec[], floor: readonly string[] = []): void {
    const summaries = blocks.map((b) => ({
        blockId: b.blockId,
        anchorMessageId: b.anchorMessageId,
        summary: b.summary ?? `[Compressed conversation b${b.blockId}] body ${b.blockId}`,
    }))
    state.outputAuthority.legacyCompressedMessageIds = [...floor]
    state.outputAuthority.records = legacyRecordsFromV3(summaries).map((record) =>
        sealLegacyRecord(record, floor),
    )
    state.outputAuthority.nextCompressBlockId = Math.max(1, ...summaries.map((s) => s.blockId + 1))
    state.compressSummaries = summaries.map((s) => ({ ...s }))
}

// --- resolver-level scene ---------------------------------------------------------------------

interface SceneOptions {
    blocks?: BlockSpec[]
    floor?: string[]
    /** The history compress reads, when it differs from the one refs were assigned over. */
    fetched?: any[]
}

function scene(messages: any[], options: SceneOptions = {}) {
    const state: any = createSessionState()
    state.sessionId = SESSION
    assignMessageRefs(state, messages)
    if (options.blocks) installLegacyBlocks(state, options.blocks, options.floor ?? [])
    const fetched = options.fetched ?? messages
    const search = buildSearchContext(state, fetched)
    const ref = (id: string): string => {
        const value = state.messageRefs.byRawId.get(id)
        assert.ok(value, `FIXTURE GUARD: ${id} received no ref`)
        return value
    }
    const resolve = (startId: string, endId: string) =>
        resolveBoundaryIds(search, state, startId, endId)
    const select = (startId: string, endId: string) => {
        const boundaries = resolve(startId, endId)
        const range = resolveRange(search, boundaries.startReference, boundaries.endReference)
        return {
            ...boundaries,
            selection: {
                messageIds: range.messageIds,
                toolIds: range.toolIds,
                requiredBlockIds: range.requiredBlockIds,
            },
        }
    }
    const refusal = (startId: string, endId: string): string => {
        try {
            resolve(startId, endId)
        } catch (error) {
            return (error as Error).message
        }
        assert.fail(`expected ${startId}..${endId} to be refused`)
    }
    return { state, search, fetched, ref, resolve, select, refusal }
}

const unavailable = (side: "startId" | "endId", ref: string): string =>
    `${side} ${ref} is not available in the current conversation context. Choose an injected ID visible in context.`

const reversed = (startRef: string, endRef: string): string =>
    `startId ${startRef} appears after endId ${endRef} in the conversation. Start must come before end.`

describe("CP-ctx-082 C1 — a boundary naming a receipt resolves inward", () => {
    it("start: a receipt resolves to the admitted row after it", async () => {
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), assistant("a3"), assistant("a4")])
        const resolved = s.select(s.ref("r2"), s.ref("a4"))
        assert.equal(resolved.startReference.messageId, "a3")
        assert.equal(resolved.endReference.messageId, "a4")
        assert.deepEqual(resolved.normalized, [
            { side: "start", named: s.ref("r2"), used: s.ref("a3"), skipped: 1 },
        ])
        assert.deepEqual(resolved.selection, s.select(s.ref("a3"), s.ref("a4")).selection)
    })

    it("end: a receipt resolves to the admitted row before it", async () => {
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), assistant("a3")])
        const resolved = s.select(s.ref("a1"), s.ref("r2"))
        assert.equal(resolved.endReference.messageId, "a1")
        assert.deepEqual(resolved.normalized, [
            { side: "end", named: s.ref("r2"), used: s.ref("a1"), skipped: 1 },
        ])
        assert.deepEqual(resolved.selection, s.select(s.ref("a1"), s.ref("a1")).selection)
    })

    it("an endpoint naming a shown message is not normalized", async () => {
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), assistant("a3")])
        assert.deepEqual(s.resolve(s.ref("a1"), s.ref("a3")).normalized, [])
    })

    for (const length of [2, 3]) {
        it(`runs of ${length}: either end resolves past the whole run and never jumps a shown row`, async () => {
            const first = await Promise.all(Array.from({ length }, (_, n) => receipt(`ra${n}`)))
            const second = await Promise.all(Array.from({ length }, (_, n) => receipt(`rb${n}`)))
            const s = scene([user("u0"), assistant("a1"), ...first, assistant("a2"), ...second, assistant("a3")])
            const ra = (n: number) => s.ref(`ra${n}`)
            const rb = (n: number) => s.ref(`rb${n}`)

            // From the far end of each run, the walk covers the whole run.
            const whole = s.resolve(ra(0), rb(length - 1))
            assert.deepEqual(whole.normalized, [
                { side: "start", named: ra(0), used: s.ref("a2"), skipped: length },
                { side: "end", named: rb(length - 1), used: s.ref("a2"), skipped: length },
            ])
            // From the near end, one row.
            const near = s.resolve(ra(length - 1), rb(0))
            assert.deepEqual(
                near.normalized.map((n) => [n.used, n.skipped]),
                [[s.ref("a2"), 1], [s.ref("a2"), 1]],
            )
            // The walk stops at a2; it does not continue to a3 past it.
            const stops = s.select(ra(0), s.ref("a3"))
            assert.equal(stops.startReference.messageId, "a2")
            assert.deepEqual(stops.selection.messageIds, ["a2", "a3"])
        })
    }
})

describe("CP-ctx-082 C1 — neighbours select exactly what naming the neighbour selects", () => {
    it("a block anchor: required blocks, carry and replace validation are identical", async () => {
        const messages = [user("u0"), assistant("a1"), await receipt("r2"), assistant("a3"), assistant("a4")]
        const s = scene(messages, { blocks: [{ blockId: 1, anchorMessageId: "a3" }] })
        assert.ok(s.search.summaryByBlockId.has(1), "FIXTURE GUARD: b1 is an active block")
        const normalized = s.select(s.ref("r2"), s.ref("a4"))
        const named = s.select(s.ref("a3"), s.ref("a4"))
        assert.equal(normalized.normalized.length, 1)
        assert.deepEqual(normalized.selection, named.selection)
        assert.deepEqual(normalized.selection.requiredBlockIds, [1])

        const outcome = (required: number[], summary: string, replace: number[] = []) => {
            try {
                validateSummaryPlaceholders(parseBlockPlaceholders(summary), required, s.search.summaryByBlockId, replace)
                return "valid"
            } catch (error) {
                return (error as Error).message
            }
        }
        for (const [summary, replace] of [["kept\n(b1)", []], ["rewritten", [1]], ["dropped", []]] as const) {
            assert.equal(
                outcome(normalized.selection.requiredBlockIds, summary, [...replace]),
                outcome(named.selection.requiredBlockIds, summary, [...replace]),
            )
        }
        assert.equal(outcome([1], "kept\n(b1)"), "valid")
        assert.notEqual(outcome([1], "dropped"), "valid", "an undisposed block is still refused")
    })

    it("an omitted message inside an older block's span: identical to naming that message", async () => {
        const messages = [user("u0"), assistant("a1"), await receipt("r2"), assistant("a3"), assistant("a4")]
        const s = scene(messages, { blocks: [{ blockId: 1, anchorMessageId: "a1" }], floor: ["a3"] })
        assert.ok(
            deriveCurrentCompressionSnapshot(s.state, messages).view.omittedMessageIds.has("a3"),
            "FIXTURE GUARD: a3 lies inside b1's span",
        )
        const normalized = s.select(s.ref("r2"), s.ref("a4"))
        assert.equal(normalized.startReference.messageId, "a3")
        assert.deepEqual(normalized.selection, s.select(s.ref("a3"), s.ref("a4")).selection)
    })

    it("a metadata-protected all-ignored context notice in the run: selection identical to naming the neighbour", async () => {
        const messages = [
            user("u0"),
            assistant("a1"),
            await receipt("r2"),
            await ignoredContextNotice("n3"),
            assistant("a4", [toolPart("a4", "call_a4")]),
            assistant("a5"),
        ]
        const s = scene(messages)
        const normalized = s.select(s.ref("r2"), s.ref("a5"))
        assert.deepEqual(normalized.normalized, [
            { side: "start", named: s.ref("r2"), used: s.ref("a4"), skipped: 2 },
        ])
        assert.deepEqual(normalized.selection, s.select(s.ref("a4"), s.ref("a5")).selection)
        // The selector already excludes the protected row from any range that spans it.
        assert.ok(!s.select(s.ref("a1"), s.ref("a5")).selection.messageIds.includes("n3"))
    })
})

// --- refusals --------------------------------------------------------------------------------

describe("CP-ctx-082 C1 — refusals", () => {
    it("an interval of only stored-only rows gets the interval-only refusal, with the agent's refs", async () => {
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), await receipt("r3"), assistant("a4")])
        assert.equal(
            s.refusal(s.ref("r2"), s.ref("r3")),
            "Compress failed: none of the messages from msg0002 to msg0003 is shown to you (they are hidden records, such as ICM receipts), so the range holds nothing to compress. This call staged nothing and did not change your queue. Choose injected IDs visible in context.",
        )
        assert.equal(s.refusal(s.ref("r2"), s.ref("r3")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0002", "msg0003"))
        // A single stored-only row is an interval of one.
        assert.equal(s.refusal(s.ref("r2"), s.ref("r2")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0002", "msg0002"))
    })

    it("the walk stays within the named interval: shown rows outside it never rescue the call", async () => {
        // a1 and a5 lie just outside [r2, r4]; a walk that left the interval would reach them.
        const s = scene([
            user("u0"),
            assistant("a1"),
            await receipt("r2"),
            await receipt("r3"),
            await receipt("r4"),
            assistant("a5"),
        ])
        assert.equal(s.refusal(s.ref("r2"), s.ref("r3")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0002", "msg0003"))
        assert.equal(s.refusal(s.ref("r3"), s.ref("r4")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0003", "msg0004"))
    })

    it("edges: all-stored-only intervals at the head, at the tail and as the whole history", async () => {
        const head = scene([await receipt("r0"), await receipt("r1"), assistant("a2"), assistant("a3")])
        assert.equal(head.refusal(head.ref("r0"), head.ref("r1")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0000", "msg0001"))
        assert.equal(head.refusal(head.ref("r0"), head.ref("r0")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0000", "msg0000"))
        // Control: the head receipt still normalizes when the interval holds a shown row.
        assert.deepEqual(head.resolve(head.ref("r0"), head.ref("a2")).normalized.map((n) => n.used), [head.ref("a2")])

        const tail = scene([user("u0"), assistant("a1"), await receipt("r2"), await receipt("r3")])
        assert.equal(tail.refusal(tail.ref("r2"), tail.ref("r3")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0002", "msg0003"))
        assert.equal(tail.refusal(tail.ref("r3"), tail.ref("r3")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0003", "msg0003"))
        assert.deepEqual(tail.resolve(tail.ref("a1"), tail.ref("r3")).normalized.map((n) => n.used), [tail.ref("a1")])

        const whole = scene([await receipt("r0"), await receipt("r1"), await receipt("r2")])
        assert.equal(whole.refusal(whole.ref("r0"), whole.ref("r2")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0000", "msg0002"))
        assert.equal(whole.refusal(whole.ref("r1"), whole.ref("r1")), HIDDEN_ONLY_INTERVAL_REFUSAL("msg0001", "msg0001"))
    })

    it("a reversed range gets today's ordering refusal, even with a stored-only side and shown rows between", async () => {
        const s = scene([user("u0"), await receipt("r1"), assistant("a2"), assistant("a3"), await receipt("r4"), assistant("a5")])
        // Both sides stored-only, visible rows between them in reverse order.
        assert.equal(s.refusal(s.ref("r4"), s.ref("r1")), reversed("msg0004", "msg0001"))
        // One side stored-only.
        assert.equal(s.refusal(s.ref("a5"), s.ref("r1")), reversed("msg0005", "msg0001"))
        assert.equal(s.refusal(s.ref("r4"), s.ref("u0")), reversed("msg0004", "msg0000"))
        // Adjacent stored-only rows named in reverse: ordering, not the interval-only text.
        const t = scene([user("u0"), await receipt("r1"), await receipt("r2"), assistant("a3")])
        assert.equal(t.refusal(t.ref("r2"), t.ref("r1")), reversed("msg0002", "msg0001"))
    })

    it("a stored-only side with an unknown counterpart: today's unavailable refusal for the unknown side only", async () => {
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), assistant("a3")])
        assert.equal(s.refusal(s.ref("r2"), "msg9999"), unavailable("endId", "msg9999"))
        assert.equal(s.refusal("msg9999", s.ref("r2")), unavailable("startId", "msg9999"))
        assert.equal(s.refusal(s.ref("r2"), "b9"), unavailable("endId", "b9"))
    })

    it("unknown, row-less, malformed and bN-miss IDs keep today's exact refusals", async () => {
        const r3 = await receipt("r3")
        const messages = [user("u0"), assistant("a1"), assistant("a2"), r3, assistant("a4")]
        const s = scene(messages, { fetched: messages.filter((m) => m.info.id !== "a2" && m !== r3) })
        // Unknown.
        assert.equal(s.refusal("msg9999", s.ref("a4")), unavailable("startId", "msg9999"))
        assert.equal(s.refusal(s.ref("a1"), "msg9999"), unavailable("endId", "msg9999"))
        // A ref with no current raw row: a shown row, and a receipt, alike.
        assert.equal(s.refusal(s.ref("a2"), s.ref("a4")), unavailable("startId", "msg0002"))
        assert.equal(s.refusal(s.ref("r3"), s.ref("a4")), unavailable("startId", "msg0003"))
        // Malformed.
        assert.equal(
            s.refusal("foo", s.ref("a4")),
            "startId is invalid. Use an injected message ID (msgNNNN) or block ID (bN).",
        )
        // A bN miss; blocks are never normalized.
        assert.equal(s.refusal("b99", s.ref("a4")), unavailable("startId", "b99"))
        // Both sides at once keep today's combined form.
        assert.equal(
            s.refusal("msg9998", "msg9999"),
            `- ${unavailable("startId", "msg9998")}\n- ${unavailable("endId", "msg9999")}`,
        )
    })

    it("an ordering error with no normalization keeps today's text", async () => {
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), assistant("a3")])
        assert.equal(s.refusal(s.ref("a3"), s.ref("a1")), reversed("msg0003", "msg0001"))
    })

    it("a stopping row the lookup does not admit (a persisted msg_icm_summary_* row) is never substituted", async () => {
        const carrier = persistedIcmSummary("msg_icm_summary_cp082")
        const s = scene([user("u0"), assistant("a1"), await receipt("r2"), carrier, assistant("a4"), await receipt("r5")])
        assert.ok(!isStoredOnlyUserRow(carrier), "FIXTURE GUARD: the persisted row is not stored-only")
        assert.equal(s.refusal(s.ref("msg_icm_summary_cp082"), s.ref("a4")), unavailable("startId", "msg0003"), "FIXTURE GUARD: it is not admitted")
        // Start side: the walk from r2 stops at the carrier, so nothing is substituted.
        assert.equal(s.refusal(s.ref("r2"), s.ref("a4")), unavailable("startId", "msg0002"))
        // Control: an end walk in the same history that stops at an admitted row normalizes.
        assert.deepEqual(s.resolve(s.ref("a1"), s.ref("r5")).normalized.map((n) => n.used), [s.ref("a4")])
        // End side: the walk from r3 back stops at the carrier.
        const t = scene([user("u0"), assistant("a1"), carrier, await receipt("r3"), assistant("a4")])
        assert.equal(t.refusal(t.ref("a1"), t.ref("r3")), unavailable("endId", "msg0003"))
    })
})

// --- a walk never passes a live block's anchor (CP §4.1, review F1) ---------------------------------

describe("CP-ctx-082 C1 — a legacy block anchored at a stored-only row stops the walk", () => {
    it("start: a walk that would pass the anchor gets today's unavailable refusal; nothing is substituted", async () => {
        const messages = [user("u0"), await receipt("r1"), assistant("a2"), assistant("a3")]
        const s = scene(messages, { blocks: [{ blockId: 1, anchorMessageId: "r1" }] })
        assertLegacyFixture(s, messages, "r1", 1)
        assert.equal(s.refusal(s.ref("r1"), s.ref("a3")), unavailable("startId", "msg0001"))
        // Control: the same history without the block normalizes.
        const control = scene(messages)
        assert.deepEqual(control.resolve(control.ref("r1"), control.ref("a3")).normalized.map((n) => n.used), [control.ref("a2")])
    })

    it("end: the mirror case", async () => {
        const messages = [user("u0"), assistant("a1"), await receipt("r2"), assistant("a3")]
        const s = scene(messages, { blocks: [{ blockId: 1, anchorMessageId: "r2" }] })
        assertLegacyFixture(s, messages, "r2", 1)
        assert.equal(s.refusal(s.ref("a1"), s.ref("r2")), unavailable("endId", "msg0002"))
        const control = scene(messages)
        assert.deepEqual(control.resolve(control.ref("a1"), control.ref("r2")).normalized.map((n) => n.used), [control.ref("a1")])
    })

    it("an anchor at a skipped row other than the named one also stops the walk", async () => {
        const messages = [user("u0"), await receipt("r1"), await receipt("r2"), assistant("a3"), assistant("a4")]
        const s = scene(messages, { blocks: [{ blockId: 1, anchorMessageId: "r2" }] })
        assertLegacyFixture(s, messages, "r2", 1)
        assert.equal(s.refusal(s.ref("r1"), s.ref("a4")), unavailable("startId", "msg0001"))
        // A walk that does not reach the anchor is unaffected: the anchored row is never skipped here.
        const t = scene([user("u0"), await receipt("r1"), assistant("a2"), await receipt("r3"), assistant("a4")], {
            blocks: [{ blockId: 1, anchorMessageId: "r3" }],
        })
        assert.deepEqual(t.resolve(t.ref("r1"), t.ref("a4")).normalized.map((n) => n.used), [t.ref("a2")])
    })
})

/**
 * The F1 fixture claims the review established, checked rather than assumed: the legacy block is
 * live at a stored-only row, the real renderer injects a non-ignored summary carrier at that row's
 * position, and the block is not itself an admitted boundary.
 */
function assertLegacyFixture(s: ReturnType<typeof scene>, messages: any[], anchorId: string, blockId: number): void {
    const block = s.search.summaryByBlockId.get(blockId)
    assert.equal(block?.anchorMessageId, anchorId, `FIXTURE GUARD: b${blockId} is active at ${anchorId}`)
    const anchor = messages.find((m) => m.info.id === anchorId)
    assert.ok(isStoredOnlyUserRow(anchor), `FIXTURE GUARD: ${anchorId} is a stored-only row`)
    const rendered = structuredClone(messages)
    applyManagement(s.state, noopLogger, {} as any, rendered)
    const carrier = rendered.findIndex(
        (m: any) =>
            m.info.id.startsWith("msg_icm_summary") &&
            m.parts.some((p: any) => p.type === "text" && !p.ignored && String(p.text).includes(`body ${blockId}`)),
    )
    assert.ok(carrier >= 0, `FIXTURE GUARD: b${blockId} renders a non-ignored summary carrier`)
    const anchorIndex = messages.findIndex((m) => m.info.id === anchorId)
    const before = rendered.slice(0, carrier).filter((m: any) => !m.info.id.startsWith("msg_icm_summary"))
    assert.deepEqual(
        before.map((m: any) => m.info.id),
        messages.slice(0, anchorIndex).map((m) => m.info.id),
        "FIXTURE GUARD: the carrier renders at the anchor's position",
    )
    assert.equal(
        s.refusal(`b${blockId}`, `b${blockId}`),
        `- ${unavailable("startId", `b${blockId}`)}\n- ${unavailable("endId", `b${blockId}`)}`,
        `FIXTURE GUARD: b${blockId} is not an admitted boundary`,
    )
}

// --- the equivalence oracle --------------------------------------------------------------------

type Kind = "receipt" | "empty-user" | "icm-generated" | "assistant" | "assistant-tools" | "user" | "callback"

/** Ground truth, from the generator alone: what the skip rule and the walk must do with a kind. */
const walkable = (kind: Kind): boolean => kind === "receipt" || kind === "empty-user"
const admitted = (kind: Kind): boolean => !walkable(kind) && kind !== "icm-generated"

function mulberry32(seed: number): () => number {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

const KIND_WEIGHTS: Array<[Kind, number]> = [
    ["receipt", 0.3],
    ["empty-user", 0.04],
    ["icm-generated", 0.04],
    ["assistant", 0.22],
    ["assistant-tools", 0.18],
    ["user", 0.12],
    ["callback", 0.1],
]

function pickKind(random: () => number): Kind {
    let roll = random()
    for (const [kind, weight] of KIND_WEIGHTS) {
        if ((roll -= weight) < 0) return kind
    }
    return "assistant"
}

function generateHistory(seed: number, part: any) {
    const random = mulberry32(seed)
    const length = 6 + Math.floor(random() * 14)
    const kinds: Kind[] = Array.from({ length }, () => pickKind(random))
    const messages = kinds.map((kind, i) => {
        const id = kind === "icm-generated" ? `msg_icm_summary_${seed}_${i}` : `m${seed}_${i}`
        switch (kind) {
            case "receipt":
                return receiptFrom(part, id)
            case "empty-user":
                return { info: userInfo(id), parts: [] }
            case "icm-generated":
                return { info: userInfo(id), parts: [textPart(id, `${id}_p`, "carrier", { synthetic: true })] }
            case "assistant":
                return assistant(id)
            case "assistant-tools":
                return assistant(id, [toolPart(id, `call_${seed}_${i}_a`), toolPart(id, `call_${seed}_${i}_b`)])
            case "user":
                return user(id)
            case "callback":
                return { info: userInfo(id), parts: [textPart(id, `${id}_p`, "<task>callback</task>", { synthetic: true })] }
        }
    })
    // Blocks anchor at admitted rows, as a fresh compress anchors them, and — as a legacy record
    // can (CP §4.1) — at stored-only receipts.
    const anchors = kinds
        .map((kind, i) => ((admitted(kind) && random() < 0.2) || (kind === "receipt" && random() < 0.15) ? i : -1))
        .filter((i) => i >= 0)
        .slice(0, 3)
    const blocks = anchors.map((index, n) => ({ blockId: n + 1, anchorMessageId: messages[index].info.id }))
    return { kinds, messages, blocks, anchors }
}

describe("CP-ctx-082 C1 — seeded equivalence oracle", () => {
    it("equivalence oracle: normalized selection equals the skip rule applied to the named interval", async (t) => {
        const part = await receiptPart()
        const tally = {
            pairs: 0,
            ordinary: 0,
            normalizedSelections: 0,
            intervalOnlyRefusals: 0,
            orderingWithStoredOnlySide: 0,
            anchorRefusals: 0,
            unadmittedStops: 0,
            unadmittedNamed: 0,
            blockSelections: 0,
        }
        for (let seed = 1; seed <= 80; seed++) {
            const { kinds, messages, blocks, anchors } = generateHistory(seed, part)
            const s = scene(messages, { blocks })
            const n = kinds.length
            const ref = (i: number) => s.ref(messages[i].info.id)
            const anchorAt = new Set(anchors)
            for (const block of blocks) {
                assert.ok(s.search.summaryByBlockId.has(block.blockId), `FIXTURE GUARD: seed ${seed} b${block.blockId} is active`)
            }

            for (let i = 0; i < n; i++) {
                for (let j = 0; j < n; j++) {
                    tally.pairs++
                    const where = `seed ${seed} [${kinds.join(",")}] anchors [${anchors.join(",")}] ${ref(i)}..${ref(j)}`
                    let actual: ReturnType<typeof s.select> | undefined
                    let refusal: string | undefined
                    try {
                        actual = s.select(ref(i), ref(j))
                    } catch (error) {
                        refusal = (error as Error).message
                    }
                    const combined = (issues: string[]) =>
                        issues.length === 1 ? issues[0] : issues.map((x) => `- ${x}`).join("\n")

                    // Step 2, from ground truth only.
                    const named = (k: number): "hit" | "stored-only" | "unavailable" =>
                        admitted(kinds[k]) ? "hit" : walkable(kinds[k]) ? "stored-only" : "unavailable"
                    const startClass = named(i)
                    const endClass = named(j)
                    if (startClass === "unavailable" || endClass === "unavailable") {
                        const issues: string[] = []
                        if (startClass === "unavailable") issues.push(unavailable("startId", ref(i)))
                        if (endClass === "unavailable") issues.push(unavailable("endId", ref(j)))
                        assert.equal(refusal, combined(issues), where)
                        tally.unadmittedNamed++
                        continue
                    }
                    // Step 3.
                    if (i > j) {
                        assert.equal(refusal, reversed(ref(i), ref(j)), where)
                        if (startClass === "stored-only" || endClass === "stored-only") tally.orderingWithStoredOnlySide++
                        continue
                    }
                    // Step 4, bounded by [i, j].
                    let startStop = i
                    if (startClass === "stored-only") {
                        startStop = -1
                        for (let k = i; k <= j; k++) if (!walkable(kinds[k])) { startStop = k; break }
                    }
                    let endStop = j
                    if (endClass === "stored-only") {
                        endStop = -1
                        for (let k = j; k >= i; k--) if (!walkable(kinds[k])) { endStop = k; break }
                    }
                    // Step 5, first bullet.
                    if (startStop < 0 || endStop < 0) {
                        assert.equal(refusal, HIDDEN_ONLY_INTERVAL_REFUSAL(ref(i), ref(j)), where)
                        tally.intervalOnlyRefusals++
                        continue
                    }
                    // Step 5, per side.
                    const issues: string[] = []
                    const sideFails = (from: number, stop: number): "anchor" | "unadmitted" | null => {
                        for (let k = Math.min(from, stop); k <= Math.max(from, stop); k++) {
                            if (k !== stop && anchorAt.has(k)) return "anchor"
                        }
                        return admitted(kinds[stop]) ? null : "unadmitted"
                    }
                    const startFail = startClass === "stored-only" ? sideFails(i, startStop) : null
                    const endFail = endClass === "stored-only" ? sideFails(j, endStop) : null
                    if (startFail) issues.push(unavailable("startId", ref(i)))
                    if (endFail) issues.push(unavailable("endId", ref(j)))
                    if (issues.length > 0) {
                        assert.equal(refusal, combined(issues), where)
                        for (const fail of [startFail, endFail]) {
                            if (fail === "anchor") tally.anchorRefusals++
                            if (fail === "unadmitted") tally.unadmittedStops++
                        }
                        continue
                    }

                    // Steps 6–7, and the equivalence itself.
                    assert.equal(refusal, undefined, where)
                    assert.ok(actual)
                    const expectedNormalized = [
                        ...(startClass === "stored-only"
                            ? [{ side: "start", named: ref(i), used: ref(startStop), skipped: startStop - i }]
                            : []),
                        ...(endClass === "stored-only"
                            ? [{ side: "end", named: ref(j), used: ref(endStop), skipped: j - endStop }]
                            : []),
                    ]
                    assert.deepEqual(actual.normalized, expectedNormalized, where)

                    // The oracle filters the NAMED raw interval [i, j] with the skip rule.
                    const kept: number[] = []
                    for (let k = i; k <= j; k++) if (admitted(kinds[k])) kept.push(k)
                    const toolIds = kept.flatMap((k) =>
                        messages[k].parts.filter((p: any) => p.type === "tool").map((p: any) => p.callID),
                    )
                    const requiredBlockIds = blocks
                        .map((block, b) => ({ block, index: anchors[b] }))
                        .filter(({ index }) => index >= i && index <= j && admitted(kinds[index]))
                        .sort((x, y) => x.index - y.index || x.block.blockId - y.block.blockId)
                        .map(({ block }) => block.blockId)
                    assert.deepEqual(
                        actual.selection,
                        { messageIds: kept.map((k) => messages[k].info.id), toolIds, requiredBlockIds },
                        where,
                    )
                    if (expectedNormalized.length > 0) tally.normalizedSelections++
                    else tally.ordinary++
                    if (expectedNormalized.length > 0 && requiredBlockIds.length > 0) tally.blockSelections++
                }
            }
        }
        // Nonvacuity: every outcome class the proof distinguishes was reached.
        t.diagnostic(JSON.stringify(tally))
        for (const [name, count] of Object.entries(tally)) {
            assert.ok(count > 0, `FIXTURE GUARD: the oracle never exercised ${name}`)
        }
    })
})

// --- the real compress tool ------------------------------------------------------------------

function stagingConfig(stepHold = 0): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        ...LEGACY_MANAGED_PROTECTION,
        compactionAuto: false,
        contextAwareness: { enabled: true, stepProtection: stepHold, promotion: { enabled: true } },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: stepHold > 0, steps: stepHold > 0 ? stepHold : 4 },
        commands: { enabled: true, protectedTools: [] },
    }
}

function stagingState(messages: any[]): any {
    const state: any = createTestSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    assignMessageRefs(state, messages)
    return state
}

/** The assistant message whose compress calls these tests stage, one tool part per invocation. */
const INVOKER = "inv"
const invoker = (...callIDs: string[]): any =>
    assistant(
        INVOKER,
        callIDs.map((callID) => ({
            id: `prt_${callID}`,
            messageID: INVOKER,
            sessionID: SESSION,
            type: "tool",
            tool: "compress",
            callID,
            state: { status: "running", input: {}, time: { start: 300 } },
        })),
    )
const VIA_NAMED = "call_cp082_named"
const VIA_NEIGHBOUR = "call_cp082_neighbour"
/** A normalization log line's fields for `INVOKER`'s call `callID`, in the CP's order (§3). */
const normalizedLine = (side: string, named: string, used: string, skipped: number, callID = VIA_NAMED) =>
    ({ side, named, used, skipped, messageID: INVOKER, callID })

interface StageOptions {
    /** This invocation's own tool call, in `INVOKER`. */
    callID?: string
    /** The history refs were assigned over, when it differs from the one the tool fetches (P19). */
    numberedOver?: any[]
    stepHold?: number
    prepare?: (state: any) => void
}

async function stageCompress(messages: any[], startId: string, endId: string, options: StageOptions = {}) {
    const state = stagingState(options.numberedOver ?? messages)
    if (options.stepHold) {
        state.currentStep = stepChronology(state, messages, new Set<string>()).total
    }
    options.prepare?.(state)
    const infos: Array<{ message: string; data: any }> = []
    const notifications: string[] = []
    const logger: any = {
        info(message: string, data?: any) {
            infos.push({ message, data })
        },
        debug() {},
        warn() {},
        error() {},
        forSession() {
            return logger
        },
    }
    const client = {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async (request: any) => void notifications.push(request?.body?.parts?.[0]?.text),
        },
        tui: { showToast: async () => {} },
    }
    const tool = createCompressTool({
        client,
        config: stagingConfig(options.stepHold ?? 0),
        workingDirectory: "",
        logger,
        getState: () => state,
    } as any) as any
    const logged = (message: string) => infos.filter((i) => i.message === message).map((i) => i.data)
    const outcome = (result: { result?: string; error?: string }) => ({
        ...result,
        staged: state.stagedOps as any[],
        normalizations: logged("Compress boundary normalized past stored-only rows"),
        hiddenOnly: logged("Compress refused - hidden-only interval"),
        rebuilds: logged("Message numbering rebuilt from stored history"),
        notifications,
        refs: state.messageRefs,
    })
    try {
        const result: string = await tool.execute(
            { topic: "Range", content: { startId, endId, summary: "short summary" } },
            {
                sessionID: null as any,
                messageID: options.callID ? INVOKER : "",
                ...(options.callID ? { callID: options.callID } : {}),
                ask: async () => {},
            },
        )
        return outcome({ result })
    } catch (error) {
        return outcome({ error: (error as Error).message })
    }
}

/**
 * Semantic staging identity (CP §6.1): every field of the two staged records is equal except
 * authored provenance, and each invocation keeps its own `authoredKey`. Provenance is never
 * removed to make them equal.
 */
function assertSameStagingExceptProvenance(viaNamed: any, viaNeighbour: any): void {
    assert.equal(viaNamed.error, undefined, viaNamed.error)
    assert.equal(viaNeighbour.error, undefined, viaNeighbour.error)
    assert.equal(viaNamed.staged.length, 1, "FIXTURE GUARD: the named range stages one record")
    assert.equal(viaNeighbour.staged.length, 1, "FIXTURE GUARD: the neighbour range stages one record")
    const [a, b] = [viaNamed.staged[0], viaNeighbour.staged[0]]
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    assert.deepEqual(
        keys.filter((key) => !isDeepStrictEqual(a[key], b[key])),
        ["authoredKey"],
        "only authored provenance differs",
    )
    assert.equal(a.authoredKey?.messageId, INVOKER)
    assert.equal(a.authoredKey?.callId, VIA_NAMED, "the named call keeps its own authoredKey")
    assert.equal(b.authoredKey?.callId, VIA_NEIGHBOUR, "the neighbour call keeps its own authoredKey")
}

const SENTENCE_ANCHOR = "planned for summary replacement."
const startSentence = (named: string, used: string) =>
    ` ${named} is not shown to you (such as an ICM receipt); the range starts at ${used}.`
const endSentence = (named: string, used: string) =>
    ` ${named} is not shown to you (such as an ICM receipt); the range ends at ${used}.`

describe("CP-ctx-082 C1 — staging is semantically identical to naming the neighbour", () => {
    async function history() {
        return [
            user("u0", "manage this"),
            assistant("a1", [toolPart("a1", "call_a1")]),
            assistant("a2"),
            await receipt("r3"),
            assistant("a4", [toolPart("a4", "call_a4")]),
            assistant("a5"),
            await receipt("r6"),
            assistant("a7"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
    }

    it("start: equal staged semantics with each call's own authoredKey; the result names both IDs", async () => {
        const messages = await history()
        const viaNamed = await stageCompress(messages, "msg0003", "msg0005", { callID: VIA_NAMED })
        const viaNeighbour = await stageCompress(messages, "msg0004", "msg0005", { callID: VIA_NEIGHBOUR })
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
        const op: any = viaNamed.staged[0]
        assert.equal(op.anchorMessageId, "a4")
        assert.deepEqual(op.manageableMessageIds, ["a4", "a5"])
        assert.deepEqual(op.manageableToolIds, ["call_a4"])

        assert.equal(
            viaNamed.result!.split("\n")[0],
            "Queued compress for message range msg0004 to msg0005: 2 message(s) (1 tool call(s)) planned for summary replacement. msg0003 is not shown to you (such as an ICM receipt); the range starts at msg0004.",
        )
        assert.equal(
            viaNamed.result,
            viaNeighbour.result!.replace(SENTENCE_ANCHOR, SENTENCE_ANCHOR + startSentence("msg0003", "msg0004")),
        )
        // One line per normalized endpoint, scalar fields in the CP's order.
        assert.deepEqual(viaNamed.normalizations, [normalizedLine("start", "msg0003", "msg0004", 1)])
        assert.deepEqual(Object.keys(viaNamed.normalizations[0]), ["side", "named", "used", "skipped", "messageID", "callID"])
        assert.equal(viaNeighbour.normalizations.length, 0, "an ordinary call logs no normalization")
    })

    it("end and both: each normalized side gets its own sentence and its own log line", async () => {
        const messages = await history()
        const neighbour = await stageCompress(messages, "msg0004", "msg0005", { callID: VIA_NEIGHBOUR })
        const endSide = await stageCompress(messages, "msg0004", "msg0006", { callID: VIA_NAMED })
        const both = await stageCompress(messages, "msg0003", "msg0006", { callID: VIA_NAMED })
        assertSameStagingExceptProvenance(endSide, neighbour)
        assertSameStagingExceptProvenance(both, neighbour)
        assert.equal(endSide.result, neighbour.result!.replace(SENTENCE_ANCHOR, SENTENCE_ANCHOR + endSentence("msg0006", "msg0005")))
        assert.equal(
            both.result,
            neighbour.result!.replace(
                SENTENCE_ANCHOR,
                SENTENCE_ANCHOR + startSentence("msg0003", "msg0004") + endSentence("msg0006", "msg0005"),
            ),
        )
        assert.deepEqual(both.normalizations, [
            normalizedLine("start", "msg0003", "msg0004", 1),
            normalizedLine("end", "msg0006", "msg0005", 1),
        ])
    })

    it("a protected user message beside a receipt: the protection outcome is unchanged", async () => {
        const messages = [
            user("u0", "earlier instruction"),
            assistant("a1"),
            await receipt("r2"),
            user("u3", "a later note"),
            assistant("a4", [toolPart("a4", "call_a4")]),
            assistant("a5"),
            user("u6", "current instruction"),
            assistant("a7"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        const viaNamed = await stageCompress(messages, "msg0002", "msg0005", { callID: VIA_NAMED })
        const viaNeighbour = await stageCompress(messages, "msg0003", "msg0005", { callID: VIA_NEIGHBOUR })
        assert.ok(
            !(viaNeighbour.staged[0] as any)?.manageableMessageIds.includes("u3"),
            "FIXTURE GUARD: u3 is held by user-message protection",
        )
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
    })

    it("a metadata-protected all-ignored context notice in the run: staging identical to naming the neighbour", async () => {
        const messages = [
            user("u0", "manage this"),
            assistant("a1"),
            await receipt("r2"),
            await ignoredContextNotice("n3"),
            assistant("a4", [toolPart("a4", "call_a4")]),
            assistant("a5"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        const viaNamed = await stageCompress(messages, "msg0002", "msg0005", { callID: VIA_NAMED })
        const viaNeighbour = await stageCompress(messages, "msg0004", "msg0005", { callID: VIA_NEIGHBOUR })
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
        assert.deepEqual(viaNamed.normalizations, [normalizedLine("start", "msg0002", "msg0004", 2)])
    })

    it("a classified Task callback beside a receipt keeps its region semantics", async () => {
        const callbackBytes = (name: string): string => {
            const found = CALLBACK_FIXTURE.cases.find((entry: any) => entry.name === name)
            assert.ok(found, `FIXTURE GUARD: callback fixture ${name} is missing`)
            return found.text
        }
        const child: string = CALLBACK_FIXTURE.childSessionId
        // Host-shaped part IDs: callback admission requires a well-formed `prt_` ID.
        const task = assistant("a1", [{
            id: "prt_cp082_task",
            messageID: "a1",
            sessionID: SESSION,
            type: "tool",
            tool: "task",
            callID: "toolu_cp082_task",
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: { background: true, sessionId: child, jobId: child, parentSessionId: SESSION },
                output: callbackBytes("running.started"),
            },
        }])
        const callback = {
            info: userInfo("c3"),
            parts: [textPart("c3", "prt_cp082_callback", callbackBytes("completed.plain"), { synthetic: true })],
        }
        const messages = [
            user("u0", "do the delegated analysis"),
            task,
            await receipt("r2"),
            callback,
            assistant("a4", [toolPart("a4", "call_a4")]),
            assistant("a5"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        assert.equal(
            (classifyAsyncCallbacks(messages).get("c3") as any)?.kind,
            "classified",
            "FIXTURE GUARD: c3 is a classified Task callback",
        )
        const viaNamed = await stageCompress(messages, "msg0002", "msg0005", { callID: VIA_NAMED })
        const viaNeighbour = await stageCompress(messages, "msg0003", "msg0005", { callID: VIA_NEIGHBOUR })
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
        assert.equal(
            viaNamed.result,
            viaNeighbour.result!.replace(SENTENCE_ANCHOR, SENTENCE_ANCHOR + startSentence("msg0002", "msg0003")),
        )
    })
})

describe("CP-ctx-082 C1 — tool-level guards and consumers equal direct naming of the neighbour", () => {
    it("the current-instruction guard refuses identically", async () => {
        const messages = [
            user("u0", "earlier instruction"),
            assistant("a1"),
            await receipt("r2"),
            user("u3", "current instruction"),
            assistant("a4", [toolPart("a4", "call_a4")]),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        // Reset's all-promoted grant makes the instruction selectable, so only this guard holds it.
        const prepare = (state: any) => void (state.allPromoted = true)
        const viaNamed = await stageCompress(messages, "msg0002", "msg0004", { callID: VIA_NAMED, prepare })
        const viaNeighbour = await stageCompress(messages, "msg0003", "msg0004", { callID: VIA_NEIGHBOUR, prepare })
        assert.match(
            viaNeighbour.error ?? "",
            /^Compress failed: the range covers the instruction you are currently executing \(msg0003\)/,
            "FIXTURE GUARD: the guard fires for the neighbour range",
        )
        assert.equal(viaNamed.error, viaNeighbour.error)
        assert.equal(viaNamed.staged.length, 0)
    })

    it("the empty-removal guard refuses identically, with its P6(c) step-hold sentence", async () => {
        const messages = [
            user("u0", "earlier instruction"),
            await receipt("r1"),
            assistant("a2", [stepStart("a2", 1), toolPart("a2", "call_a2")]),
            user("u3", "current instruction"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        const viaNamed = await stageCompress(messages, "msg0001", "msg0002", { callID: VIA_NAMED, stepHold: 2 })
        const viaNeighbour = await stageCompress(messages, "msg0002", "msg0002", { callID: VIA_NEIGHBOUR, stepHold: 2 })
        assert.ok(
            viaNeighbour.error?.startsWith("Nothing to compress in range") &&
                viaNeighbour.error.includes("From `msg0002` on, this range holds outputs delivered too recently to manage; step protection clears on its own, and promotion does not lift it."),
            `FIXTURE GUARD: the neighbour range gets the P6(c) refusal; got ${viaNeighbour.error}`,
        )
        assert.equal(viaNamed.error, viaNeighbour.error)
        assert.equal(viaNamed.staged.length, 0)
    })

    it("the operator progress bar reads the resolved indices", async () => {
        const messages = [
            user("u0", "manage this"),
            assistant("a1"),
            assistant("a2"),
            await receipt("r3"),
            await receipt("r4"),
            assistant("a5", [toolPart("a5", "call_a5")]),
            assistant("a6"),
            assistant("a7"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        const viaNamed = await stageCompress(messages, "msg0003", "msg0006", { callID: VIA_NAMED })
        const viaNeighbour = await stageCompress(messages, "msg0005", "msg0006", { callID: VIA_NEIGHBOUR })
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
        assert.notEqual(
            formatProgressBar(messages.length, 3, 6, 25),
            formatProgressBar(messages.length, 5, 6, 25),
            "FIXTURE GUARD: the bar distinguishes the named index from the resolved one",
        )
        assert.equal(viaNeighbour.notifications.length, 1, "FIXTURE GUARD: one operator notification")
        assert.ok(viaNeighbour.notifications[0].includes(formatProgressBar(messages.length, 5, 6, 25)))
        assert.deepEqual(viaNamed.notifications, viaNeighbour.notifications)
    })

    it("the operator progress bar reads the resolved end index", async () => {
        // The mirror of the start-side test: an admitted start and a normalized end, so a corrupted
        // end index cannot hide behind a correct start (GPT code audit M1).
        const messages = [
            user("u0", "manage this"),
            assistant("a1", [toolPart("a1", "call_a1")]),
            assistant("a2"),
            await receipt("r3"),
            await receipt("r4"),
            assistant("a5"),
            assistant("a6"),
            assistant("a7"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        const viaNamed = await stageCompress(messages, "msg0001", "msg0004", { callID: VIA_NAMED })
        const viaNeighbour = await stageCompress(messages, "msg0001", "msg0002", { callID: VIA_NEIGHBOUR })
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
        assert.deepEqual(viaNamed.normalizations, [normalizedLine("end", "msg0004", "msg0002", 2)])
        assert.notEqual(
            formatProgressBar(messages.length, 1, 4, 25),
            formatProgressBar(messages.length, 1, 2, 25),
            "FIXTURE GUARD: the bar distinguishes the named end index from the resolved one",
        )
        assert.equal(viaNeighbour.notifications.length, 1, "FIXTURE GUARD: one operator notification")
        assert.ok(viaNeighbour.notifications[0].includes(formatProgressBar(messages.length, 1, 2, 25)))
        assert.deepEqual(viaNamed.notifications, viaNeighbour.notifications)
    })

    it("an interval of only stored-only rows is refused through the tool, logged, and stages nothing", async () => {
        const messages = [user("u0", "manage this"), assistant("a1"), await receipt("r2"), await receipt("r3"), assistant("a4"), invoker(VIA_NAMED)]
        const refused = await stageCompress(messages, "msg0002", "msg0003", { callID: VIA_NAMED })
        assert.equal(refused.error, HIDDEN_ONLY_INTERVAL_REFUSAL("msg0002", "msg0003"))
        assert.equal(refused.staged.length, 0)
        assert.equal(refused.normalizations.length, 0)
        assert.deepEqual(refused.hiddenOnly, [{ start: "msg0002", end: "msg0003", messageID: INVOKER, callID: VIA_NAMED }])
        // An ordinary unavailable refusal is not logged as hidden-only.
        const unknown = await stageCompress(messages, "msg0002", "msg0099", { callID: VIA_NAMED })
        assert.equal(unknown.error, unavailable("endId", "msg0099"))
        assert.equal(unknown.hiddenOnly.length, 0)
    })

    it("both C1 log lines end with the invoking messageID and callID, as the analyzer joins them", async () => {
        // Two compress calls in one invoking message: each line must carry ITS call's ID.
        const messages = [
            user("u0", "manage this"),
            assistant("a1"),
            await receipt("r2"),
            await receipt("r3"),
            assistant("a4", [toolPart("a4", "call_a4")]),
            assistant("a5"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        const normalized = await stageCompress(messages, "msg0002", "msg0005", { callID: VIA_NEIGHBOUR })
        const refused = await stageCompress(messages, "msg0002", "msg0003", { callID: VIA_NAMED })
        assert.equal(normalized.error, undefined, normalized.error)
        assert.equal(refused.error, HIDDEN_ONLY_INTERVAL_REFUSAL("msg0002", "msg0003"))
        assert.deepEqual(normalized.normalizations, [normalizedLine("start", "msg0002", "msg0004", 2, VIA_NEIGHBOUR)])
        assert.deepEqual(refused.hiddenOnly, [{ start: "msg0002", end: "msg0003", messageID: INVOKER, callID: VIA_NAMED }])
        // Rendered by ICM's own logger formatter, the lines read as CP §3 specifies.
        const render = (data: unknown): string => (Logger.prototype as any).formatData.call(undefined, data)
        assert.equal(
            render(normalized.normalizations[0]),
            `side=start named=msg0002 used=msg0004 skipped=2 messageID=${INVOKER} callID=${VIA_NEIGHBOUR}`,
        )
        assert.equal(render(refused.hiddenOnly[0]), `start=msg0002 end=msg0003 messageID=${INVOKER} callID=${VIA_NAMED}`)
    })

    // LINE-SPECIFIC: v1 tests a P19 deletion rebuild here. This line has none: Core's row ordinals
    // supply the refs (`host/v2/policy-view.ts`) and compress never allocates or rebuilds them. CP
    // §4.1's identity claim is the same on both lines, though — resolution reads the current
    // `messageRefs` maps, never ordinal arithmetic — so this line tests it across an ordinal gap.
    it("refs with an ordinal gap, as Core's labels after a deletion: resolution reads the current maps", async () => {
        const messages = [
            user("u0", "manage this"),
            assistant("a1"),
            await receipt("r2"),
            assistant("a3", [toolPart("a3", "call_a3")]),
            assistant("a4"),
            invoker(VIA_NAMED, VIA_NEIGHBOUR),
        ]
        // A deleted row's ordinal is never reused, so the labels skip.
        const ordinals = [0, 1, 5, 7, 8, 9]
        const prepare = (state: any) => {
            state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 10 }
            messages.forEach((message, index) => {
                const ref = `msg${String(ordinals[index]).padStart(4, "0")}`
                state.messageRefs.byRawId.set(message.info.id, ref)
                state.messageRefs.byRef.set(ref, message.info.id)
            })
        }
        const viaNamed = await stageCompress(messages, "msg0005", "msg0008", { callID: VIA_NAMED, prepare })
        assert.equal(viaNamed.error, undefined, viaNamed.error)
        assert.deepEqual(viaNamed.normalizations, [normalizedLine("start", "msg0005", "msg0007", 1)])
        assert.equal(viaNamed.staged[0]?.anchorMessageId, "a3")
        // The spelling raw-index arithmetic would give names no current row.
        const arithmetic = await stageCompress(messages, "msg0003", "msg0008", { callID: VIA_NAMED, prepare })
        assert.equal(arithmetic.error, unavailable("startId", "msg0003"))
        const viaNeighbour = await stageCompress(messages, "msg0007", "msg0008", { callID: VIA_NEIGHBOUR, prepare })
        assert.equal(viaNeighbour.normalizations.length, 0)
        assertSameStagingExceptProvenance(viaNamed, viaNeighbour)
    })
})
