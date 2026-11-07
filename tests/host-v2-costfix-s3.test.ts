/**
 * Cost fix S3 (director 2026-11-06, after the S2 re-measure): the within-request and cross-request
 * repeats the 20K management profile found, removed without changing any value.
 *
 *  - S3a-share: one raw message index per sealed policy read, shared by its consumers.
 *  - S3c: a process memo of large body counts, keyed by the underlying counter INSTANCE and the exact
 *    text, for the management-state valuation sites that opt in (`memoBodyCount`).
 *  - S3d: the topology observation and the observation spine value each census unit once.
 *
 * Each section has a discriminating leaf and a control; the mutants named in the build report fail them.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createOrdinaryBodyCounter, type OrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter"
import { COUNT_MEMO_DEFAULTS, countMemoStats, setCountMemoLimitForTests } from "../lib/accounting/count-memo"
import { memoBodyCount, sessionBoundCounter } from "../lib/state/ordinary-accounting"
import { createSessionState } from "../lib/state/state"
import { buildRawMessageIndex, rawIndexCountsForTests, sealMessagesForIndex } from "../lib/messages/active-representation"
import { buildTopologyView } from "../lib/messages/topology-adapter"
import { buildManagementActiveView } from "../lib/messages/target-classification"
import { INJECTED_OPUS_IDENTITY, injectedModernRegistry } from "./cp058-injected-modern-registry"
import { establishTestOrdinaryEpoch, observeTestReadingRequest } from "./ordinary-epoch-fixture"
import { close, compressed, fixture, managementRender } from "./host-v2-costfix-s2-scene"

const DESCRIPTOR = { profileId: "s3-test", algorithmRevision: "1", assetId: "s3-asset" }
function counting(perChar = 1): { counter: OrdinaryBodyCounter; calls: string[] } {
    const calls: string[] = []
    return { calls, counter: createOrdinaryBodyCounter(DESCRIPTOR, (text) => { calls.push(text); return Math.ceil(text.length / perChar) }) }
}
const big = (tag: string, size = COUNT_MEMO_DEFAULTS.minChars) => `${tag} `.padEnd(size, "x")

describe("cost fix S3c: the count memo", () => {
    it("a large text is counted once per counter instance; the hit returns the identical count", () => {
        const { counter, calls } = counting(), text = big("s3c-hit")
        const first = memoBodyCount(counter, text), second = memoBodyCount(counter, text)
        assert.equal(second, first)
        assert.equal(calls.filter((value) => value === text).length, 1, "the second count is a memo hit")
    })
    it("two instances with ONE descriptor never answer for each other (instance, not descriptor, keys the memo)", () => {
        const a = counting(1), b = counting(2), text = big("s3c-instances")
        const fromA = memoBodyCount(a.counter, text), fromB = memoBodyCount(b.counter, text)
        assert.equal(b.calls.length, 1, "the second instance counts for itself")
        assert.notEqual(fromB, fromA, "and gets its own arithmetic")
    })
    it("control: a text under minChars is counted directly, every time", () => {
        const { counter, calls } = counting(), text = "s3c short".padEnd(COUNT_MEMO_DEFAULTS.minChars - 1, "y")
        memoBodyCount(counter, text); memoBodyCount(counter, text)
        assert.equal(calls.length, 2)
    })
    it("a batch is ONE count of its join(\" \"), under that string's key", () => {
        const { counter, calls } = counting(), parts = [big("s3c-batch-a"), big("s3c-batch-b")]
        const batch = memoBodyCount(counter, parts)
        assert.equal(batch, counter.countBatch(parts), "same value as the counter's own batch")
        assert.equal(memoBodyCount(counter, parts.join(" ")), batch, "the joined string shares the batch's key")
        assert.equal(calls.filter((value) => value === parts.join(" ")).length, 2, "one memo miss plus the direct countBatch control")
        assert.equal(memoBodyCount(counter, []), 0, "an empty batch is zero, uncounted")
    })
    it("a hit through a session-bound counter still records the session's use mark", async () => {
        const { counter } = counting(), state: any = createSessionState((await injectedModernRegistry()).registry)
        const bound = sessionBoundCounter(state, counter), text = big("s3c-mark")
        memoBodyCount(bound, text)
        assert.ok(state.countedProfileIds.has(DESCRIPTOR.profileId), "the miss counts through the bound counter")
        state.countedProfileIds.clear()
        memoBodyCount(bound, text)
        assert.ok(state.countedProfileIds.has(DESCRIPTOR.profileId), "the hit marks use as the count it replaces would")
    })
    it("a count that throws is never cached", () => {
        let fail = true
        const counter = createOrdinaryBodyCounter(DESCRIPTOR, (text) => { if (fail) throw new Error("planted"); return text.length })
        const text = big("s3c-throw")
        assert.throws(() => memoBodyCount(counter, text))
        fail = false
        assert.equal(memoBodyCount(counter, text), text.length)
    })
    it("the memo is bounded, least recently used first", () => {
        setCountMemoLimitForTests(3)
        try {
            const { counter, calls } = counting(), texts = ["a", "b", "c", "d"].map((tag) => big(`s3c-lru-${tag}`))
            for (const text of texts.slice(0, 3)) memoBodyCount(counter, text)
            memoBodyCount(counter, texts[0]) // refreshes a
            memoBodyCount(counter, texts[3]) // evicts b, the least recently used
            assert.equal(countMemoStats().entries, 3)
            calls.length = 0
            memoBodyCount(counter, texts[0]); memoBodyCount(counter, texts[1])
            assert.deepEqual(calls, [texts[1]], "a stayed (hit); b was evicted (recounted)")
        } finally { setCountMemoLimitForTests(undefined) }
    })
})

describe("cost fix S3d: one valuation per census unit per render", () => {
    it("buildTopologyView counts each shown unit's text once, across the topology observation and the spine", async () => {
        const calls: string[] = []
        const { registry } = await injectedModernRegistry({ primitive: (text) => { calls.push(text); return Math.ceil(text.length / 4) } })
        const state: any = createSessionState(registry)
        state.sessionId = "ses_s3d"
        establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        const unit = "S3D-UNIT the one assistant reply this census values"
        const messages: any[] = [
            { info: { id: "u1", sessionID: "ses_s3d", role: "user", time: { created: 100 } },
                parts: [{ id: "u1a", type: "text", messageID: "u1", sessionID: "ses_s3d", text: "OPENING" }] },
            { info: { id: "a1", sessionID: "ses_s3d", role: "assistant", time: { created: 200 },
                providerID: INJECTED_OPUS_IDENTITY.providerId, modelID: INJECTED_OPUS_IDENTITY.modelId,
                tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } } },
                parts: [{ id: "a1t", type: "text", messageID: "a1", sessionID: "ses_s3d", text: unit },
                    { type: "step-finish", id: "sf-a1", messageID: "a1", sessionID: "ses_s3d" }] },
        ]
        await observeTestReadingRequest(state, "a1", INJECTED_OPUS_IDENTITY as any)
        state.managementListInitialized = true
        messages.forEach((m, i) => {
            const ref = `msg${String(i).padStart(4, "0")}`
            state.messageRefs.byRef.set(ref, m.info.id); state.messageRefs.byRawId.set(m.info.id, ref)
        })
        const input = { state, presented: messages, raw: messages, activeTable: buildManagementActiveView(state, messages, []),
            activeBlocks: new Map(), callbacks: [], regionActive: new Map(), enabled: { prune: true, distill: true },
            protectedTools: ["task", "write", "edit", "question"], toolStepByPart: new Map(), omitBodyProtected: false } as any
        const view = buildTopologyView(input)
        assert.ok(view.spine, "premise: the spine is built from this census")
        assert.equal(calls.filter((text) => text === unit).length, 1, "the unit is valued once, not once per consumer")
        // Control: a new render builds a new census, so its unit is valued again (no cross-render reuse
        // below the S3c threshold).
        calls.length = 0
        buildTopologyView({ ...input, activeTable: buildManagementActiveView(state, messages, []) })
        assert.equal(calls.filter((text) => text === unit).length, 1)
    })
})

describe("cost fix S3a-share: one raw index per sealed policy read", () => {
    const message = (id: string, call: string): any => ({ info: { id, sessionID: "ses_s3a", role: "assistant", time: { created: 1 } },
        parts: [{ id: `${id}p`, type: "tool", messageID: id, sessionID: "ses_s3a", callID: call, tool: "read",
            state: { status: "completed", input: {}, output: "out", title: "", metadata: {}, time: { start: 1, end: 2 } } }] })
    it("a sealed array's index is built once and shared; an unsealed array builds fresh (control)", () => {
        const sealed = [message("m1", "c1"), message("m2", "c2")], open = [message("m3", "c3")]
        sealMessagesForIndex(sealed)
        assert.equal(buildRawMessageIndex(sealed), buildRawMessageIndex(sealed))
        assert.notEqual(buildRawMessageIndex(open), buildRawMessageIndex(open))
    })
    it("test guard: a writer that reaches a sealed array after its index was shared fails loudly", () => {
        const sealed = [message("m4", "c4")]
        sealMessagesForIndex(sealed)
        buildRawMessageIndex(sealed)
        sealed[0].parts.push({ id: "m4q", type: "tool", messageID: "m4", sessionID: "ses_s3a", callID: "c5", tool: "read",
            state: { status: "completed", input: {}, output: "late", title: "", metadata: {}, time: { start: 1, end: 2 } } })
        assert.throws(() => buildRawMessageIndex(sealed), /sealed raw index changed after it was shared/)
    })
    it("production: a management render's policy read shares its raw index between its decodes", async () => {
        for (const index of [false, true]) {
            const h = await fixture(index)
            try {
                await compressed(h)
                if (index) await managementRender(h, "warm") // publishes the index
                const before = rawIndexCountsForTests().shared
                await managementRender(h, `share_${index}`)
                assert.ok(rawIndexCountsForTests().shared > before, `index ${index}: the read's consumers reuse one index`)
            } finally { await close(h) }
        }
    })
})
