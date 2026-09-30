/**
 * CP-ctx-058 × CP-ctx-060 — the combined-candidate interaction leaves (L9-M).
 *
 * WHY THIS FILE EXISTS, AND WHY NEITHER BRANCH COULD HAVE WRITTEN IT. CP-060 redesigned promote's
 * size renderings onto `formatTopologyTokens` (`~1.1K`, and on the async row a two-space,
 * paren-less column). CP-058 moved the same amounts behind ONE memoized informational basis whose
 * defining property is that it may WITHHOLD: `countInformational` returns `undefined` rather than a
 * fabricated `0`, and "callers render an absent amount by omitting it, never by showing zero".
 *
 * Those two changes meet in four conflicted hunks of `lib/commands/promote.ts`, resolved at the
 * merge as *CP-060's rendering carrying CP-058's contract*. A rendering test alone cannot see the
 * withholding, and a withholding test alone cannot see the grammar. Each case below therefore runs
 * ONE site through the REAL command twice — once with a basis available, once withheld — and
 * asserts three things together: the available arm renders CP-060's exact form; the withheld arm
 * renders the SAME line minus the size; and the GRANT is byte-identical across both, because
 * promotion authority is independent of size.
 *
 * IT ALSO CLOSES A RESIDUAL CP-060 RECORDED AGAINST ITSELF. `cp060-runtime-surface-text.test.ts`
 * ends: "NOT COVERED HERE, and recorded rather than silently omitted: `promote.ts:695` (compressed
 * block) and `:985` (async callback) … The substitution therefore still survives at those two
 * sites." Those are the two sites this file drives, so a raw-integer substitution at either now
 * fails.
 *
 * INSTRUMENT DISCIPLINE. Every case asserts its own premise before its subject — that the basis
 * really is available in one arm and really is `unavailable` in the other — because an equality
 * whose two sides degrade together is as blind as a bare absence. The grant comparison is likewise
 * guarded: the grant set must be NON-EMPTY before "the two arms agree" means anything.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { handlePromote } from "../lib/commands/promote.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { stepChronology } from "../lib/state/utils.js"
import { resolveInformationalBasis } from "../lib/messages/informational-basis.js"
// The cause is taken from the SOURCE constant, never a copied literal: a reworded cause must
// re-point this premise, not silently satisfy it.
import { COUNTER_CAUSES } from "../lib/messages/context-observation.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const ENVELOPES = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = ENVELOPES.childSessionId
const PARENT = "ses_combined0000000000000000000000"

const envelope = (name: string): string => {
    const found = ENVELOPES.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

let seq = 0
const partId = () => `prt_combined${String(++seq).padStart(18, "0")}`

const makeConfig = (): any => withLegacyProtection(deepCloneConfig(defaultConfig))

const cmdCtx = (state: any, messages: any[], args: string[]): any => ({
    client: {},
    state,
    config: makeConfig(),
    logger: noopLogger,
    sessionId: PARENT,
    messages,
    args,
})

/**
 * THE ONE AXIS UNDER TEST. `createTestSessionState` is the steady-state entry point: an epoch, an
 * accepted reading, and a matching current request, so `decideObservationCounter` returns a usable
 * counter. Clearing `modelLimitsFor` alone takes its step-3 screen to
 * `unavailable (noCurrentRequest)` — CP-058's own named cause, and the cold-resume instant its
 * fixture split exists to distinguish. Nothing else about the session changes, so any difference
 * between the two arms is attributable to the basis and to nothing else.
 */
function withholdBasis(state: any): any {
    state.modelLimitsFor = null
    return state
}

/** Premise assertions. A case that skipped these could pass with both arms degraded. */
function assertBasisAvailable(state: any, where: string): void {
    const decision = resolveInformationalBasis(state)
    assert.notEqual(
        decision.kind,
        "unavailable",
        `PREMISE (${where}): this arm must have a usable basis, else it proves nothing`,
    )
}
function assertBasisWithheld(state: any, where: string): void {
    const decision: any = resolveInformationalBasis(state)
    assert.equal(
        decision.kind,
        "unavailable",
        `PREMISE (${where}): this arm must withhold, else it is the available arm twice`,
    )
    assert.equal(
        decision.cause,
        COUNTER_CAUSES.noCurrentRequest,
        `PREMISE (${where}): withheld for the expected cause, not an incidental one`,
    )
}

/** The size token a surface rendered (`~1.1K`, `~640`), or null when it rendered none. */
function sizeIn(text: string): string | null {
    const m = text.match(/~[0-9][0-9.]*K?/)
    return m ? m[0] : null
}

const K_FORM = /~\d+\.\dK/
const RAW_INTEGER = /~\d{4,}(?!\.)/

/**
 * Both arms must agree on the GRANT while differing on the SIZE.
 *
 * The non-empty guard is not ceremony: without it, two promotions that both granted nothing would
 * satisfy the equality perfectly and this helper would certify a dead command.
 */
function assertGrantUnaffected(available: any, withheld: any, expectedKey: string): void {
    const a = [...available.promotedCallIds].sort()
    const w = [...withheld.promotedCallIds].sort()
    assert.ok(a.length > 0, "PREMISE: the available arm actually granted something")
    assert.deepEqual(w, a, "the withheld arm records the identical grant")
    assert.ok(
        a.some((k: string) => k === expectedKey),
        `PREMISE: the grant is the expected key ${expectedKey}, not an unrelated one`,
    )
}

// ===========================================================================
// Case A — hunk 2: the user-authored message line (`promote.ts` §3.2 site)
// ===========================================================================

const userMsg = (id: string, text: string, created: number): any => ({
    info: { id, sessionID: PARENT, role: "user", time: { created } },
    parts: [{ type: "text", text, id: `${id}_p`, messageID: id, sessionID: PARENT }],
})

function userMessageFixture() {
    const state: any = createTestSessionState()
    state.sessionId = PARENT
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.transformGeneration++
    // A LATER user turn is required: with only one user message `getInstructionBeingExecuted`
    // selects it as the live instruction and promotion correctly refuses it.
    const target = userMsg("u_target", "token ".repeat(4000), 1)
    const later = userMsg("u_later", "the actual instruction", 99)
    state.messageRefs.byRawId.set("u_target", "msg0001")
    state.messageRefs.byRef.set("msg0001", "u_target")
    return { state, messages: [target, later], ref: "msg0001" }
}

describe("L9-M — CP-060 rendering carries CP-058's withheld contract: user-authored message", () => {
    it("user-authored message: available renders the K form, withheld renders no size", async () => {
        const open = userMessageFixture()
        assertBasisAvailable(open.state, "user-message available arm")
        const shown = await handlePromote(cmdCtx(open.state, open.messages, [open.ref]))

        const closed = userMessageFixture()
        withholdBasis(closed.state)
        assertBasisWithheld(closed.state, "user-message withheld arm")
        const omitted = await handlePromote(cmdCtx(closed.state, closed.messages, [closed.ref]))

        assert.equal(shown.success, true, shown.message)
        assert.equal(omitted.success, true, omitted.message)

        // CP-060's grammar for this site: ` (~N.NK)`, never the retired ` tokens` suffix and never
        // the raw integer the DD-3 substitution would produce.
        assert.match(shown.message, /msg0001: user-authored message \(~\d+\.\dK\)$/)
        assert.match(shown.message, K_FORM)
        assert.doesNotMatch(shown.message, RAW_INTEGER)
        assert.ok(!shown.message.includes(" tokens)"), "the retired ` tokens` suffix is gone")

        // CP-058's contract: the amount is OMITTED, not zero, and not an empty parenthetical.
        assert.match(omitted.message, /msg0001: user-authored message$/)
        assert.equal(sizeIn(omitted.message), null, "no size token at all")
        assert.ok(!omitted.message.includes("~0"), "never a fabricated zero")
        assert.ok(!omitted.message.includes("()"), "and never an empty parenthetical")

        // The two lines differ ONLY by the size. Asserted as a reconstruction rather than two
        // literals, so a change to the shared prose cannot pass by moving both.
        assert.equal(
            shown.message.replace(/ \(~[0-9][0-9.]*K?\)/, ""),
            omitted.message,
            "withholding removes the size and nothing else",
        )

        assertGrantUnaffected(open.state, closed.state, "msg:u_target")
    })
})

// ===========================================================================
// Case B — hunk 3: the compressed-block line
// (CP-060 recorded this site as NOT COVERED; the substitution survived here.)
// ===========================================================================

function blockFixture() {
    const state: any = createTestSessionState()
    state.sessionId = PARENT
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.transformGeneration++
    const anchor: any = {
        info: { id: "a_anchor", sessionID: PARENT, role: "assistant", time: { created: 1 } },
        parts: [{ type: "text", text: "anchor", id: "a_anchor_p", messageID: "a_anchor", sessionID: PARENT }],
    }
    // Long enough that the K form and a raw integer DIVERGE — a sub-1K summary would let the
    // substitution this case exists to kill pass byte-for-byte.
    seedCurrentLegacyBlocks(state, [
        { blockId: 2, anchorMessageId: "a_anchor", summary: "block summary text ".repeat(500) } as any,
    ])
    return { state, messages: [anchor], ref: "b2" }
}

describe("L9-M — CP-060 rendering carries CP-058's withheld contract: compressed block", () => {
    it("compressed block: available renders the K form, withheld renders no size", async () => {
        const open = blockFixture()
        assertBasisAvailable(open.state, "block available arm")
        const shown = await handlePromote(cmdCtx(open.state, open.messages, [open.ref]))

        const closed = blockFixture()
        withholdBasis(closed.state)
        assertBasisWithheld(closed.state, "block withheld arm")
        const omitted = await handlePromote(cmdCtx(closed.state, closed.messages, [closed.ref]))

        assert.equal(shown.success, true, shown.message)
        assert.equal(omitted.success, true, omitted.message)

        assert.match(shown.message, /b2: compressed block \(~\d+\.\dK\)$/)
        assert.doesNotMatch(shown.message, RAW_INTEGER)
        assert.ok(!shown.message.includes(" tokens)"), "the retired ` tokens` suffix is gone")

        assert.match(omitted.message, /b2: compressed block$/)
        assert.equal(sizeIn(omitted.message), null, "no size token at all")
        assert.ok(!omitted.message.includes("~0"), "never a fabricated zero")

        assert.equal(
            shown.message.replace(/ \(~[0-9][0-9.]*K?\)/, ""),
            omitted.message,
            "withholding removes the size and nothing else",
        )

        assertGrantUnaffected(open.state, closed.state, "block:2")
    })
})

// ===========================================================================
// Case C — hunk 4: the async Task callback ROW
// (CP-060 §4.3's grammar: two-space head, backticked address, two-space size column.)
// ===========================================================================

/**
 * The callback's part id is FIXED, not minted from the module counter.
 *
 * `regionGrantKey` embeds the part id, so a counter-minted id makes the two arms' grants differ by
 * construction — and the cross-arm equality below would then be comparing fixture serial numbers
 * rather than promotion behaviour. Pinning it is what lets that assertion mean "the grant does not
 * depend on whether the size could be counted". (This is not hypothetical: the counter-minted form
 * failed here first, with `…025` against `…005`.)
 */
const CALLBACK_PART_ID = "prt_callback_combined"

const callbackMessage = (text: string): any => ({
    info: {
        id: "msg_callback_combined",
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: CALLBACK_PART_ID, type: "text", synthetic: true, text }],
})

const taskStartMessage = (): any => ({
    info: {
        id: "msg_assistant_combined",
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        {
            id: partId(),
            type: "tool",
            tool: "task",
            callID: `toolu_combined${++seq}`,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
                output: envelope("running.started"),
            },
        },
    ],
})

const humanMessage = (text: string): any => ({
    info: {
        id: "msg_human_combined",
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_000_000 },
    },
    parts: [{ id: partId(), type: "text", text }],
})

/**
 * An aging assistant turn. The `step-start` part is LOAD-BEARING, not decoration: `stepChronology`
 * counts steps from it, so without it these messages age the callback by nothing and the delivery
 * gate correctly refuses the promotion at 0 steps — in BOTH arms, which would have made this case
 * prove nothing while looking like a basis result. `async-callback-promotion.test.ts` records the
 * same trap: "production assistant messages carry `step-start`, these did not."
 */
const asstText = (text: string): any => ({
    info: {
        id: `msg_aging${String(++seq).padStart(20, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_200_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        { id: partId(), type: "text", text },
    ],
})

function callbackFixture() {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        taskStartMessage(),
        callbackMessage(envelope("completed.plain")),
        // Comfortably past the default stepProtection (4).
        ...Array.from({ length: 5 }, (_, i) => asstText(`AGING STEP ${i}`)),
    ]
    const state: any = createTestSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.transformGeneration++
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return { state, messages, ref: "msg0002" }
}

describe("L9-M — CP-060 §4.3 row carries CP-058's withheld contract: async Task callback", () => {
    it("available basis renders the two-space size column; withheld closes the head after the address", async () => {
        const open = callbackFixture()
        assertBasisAvailable(open.state, "callback available arm")
        const shown = await handlePromote(cmdCtx(open.state, open.messages, [open.ref]))

        const closed = callbackFixture()
        withholdBasis(closed.state)
        assertBasisWithheld(closed.state, "callback withheld arm")
        const omitted = await handlePromote(cmdCtx(closed.state, closed.messages, [closed.ref]))

        assert.equal(shown.success, true, shown.message)
        assert.equal(omitted.success, true, omitted.message)

        // CP-060 §4.3's worked example: `msg0042  task return, \`msg0042-task_result\`  ~1.4K`.
        // The size column is TWO spaces and carries NO parentheses — the one site whose grammar
        // differs from the two prose lines above, and the hunk most easily resolved wrongly.
        assert.match(
            shown.message,
            /^Promoted for management:\nmsg0002 {2}task return, `msg0002-task_result` {2}~[0-9][0-9.]*K?$/,
        )
        assert.ok(!shown.message.includes("(~"), "the async row never parenthesises its size")
        assert.ok(!shown.message.includes(" tokens"), "and never carries the retired suffix")

        // Withheld: the identical head, closing after the address with no trailing column.
        assert.equal(
            omitted.message,
            "Promoted for management:\nmsg0002  task return, `msg0002-task_result`",
        )
        assert.equal(sizeIn(omitted.message), null, "no size token at all")
        assert.ok(!omitted.message.endsWith("  "), "and no orphaned separator left behind")

        assert.equal(
            shown.message.replace(/ {2}~[0-9][0-9.]*K?$/, ""),
            omitted.message,
            "withholding removes the size column and nothing else",
        )

        const grantedAvailable = [...open.state.promotedCallIds]
        const grantedWithheld = [...closed.state.promotedCallIds]
        assert.ok(grantedAvailable.length > 0, "PREMISE: the available arm actually granted")
        assert.deepEqual(
            grantedWithheld.sort(),
            grantedAvailable.sort(),
            "the region grant is identical whether or not its size could be counted",
        )
        assert.ok(
            grantedAvailable.some((k: string) => k.startsWith("region:")),
            "PREMISE: the grant is the region key this site mints",
        )
    })
})

// ===========================================================================
// Case D — the second withholding cause: an operation-time count failure
// ===========================================================================

describe("L9-M — a count FAILURE withholds exactly as an unavailable basis does", () => {
    it("omits the size and leaves the grant intact when the counter itself throws", async () => {
        const open = userMessageFixture()
        assertBasisAvailable(open.state, "count-failure control arm")
        const shown = await handlePromote(cmdCtx(open.state, open.messages, [open.ref]))

        // A basis that RESOLVES but whose counter throws at operation time. This is CP-058's other
        // withholding case, and it must be indistinguishable at the surface: `countInformational`
        // catches and returns `undefined` rather than letting a diagnostic take the request down.
        const closed = userMessageFixture()
        const decision: any = resolveInformationalBasis(closed.state)
        assert.notEqual(decision.kind, "unavailable", "PREMISE: the basis itself resolves here")
        closed.state.ordinaryCounters = {
            ...closed.state.ordinaryCounters,
            legacy: {
                ...closed.state.ordinaryCounters.legacy,
                count() {
                    throw new Error("counter unavailable at operation time")
                },
                countBatch() {
                    throw new Error("counter unavailable at operation time")
                },
            },
        }
        closed.state.ordinaryCounterEpoch = null // take branch 1 onto the throwing legacy counter
        const omitted = await handlePromote(cmdCtx(closed.state, closed.messages, [closed.ref]))

        assert.equal(shown.success, true, shown.message)
        assert.equal(omitted.success, true, omitted.message)
        assert.match(omitted.message, /msg0001: user-authored message$/)
        assert.equal(sizeIn(omitted.message), null, "a failed count withholds rather than reporting 0")
        assert.ok(!omitted.message.includes("~0"), "never a fabricated zero")
        assertGrantUnaffected(open.state, closed.state, "msg:u_target")
    })
})

// ===========================================================================
// Case E — the two CPs each own a word "withheld"; they must NOT be merged
// ===========================================================================

describe("L9-M — an uncounted size is OMITTED, never reported as `withheld`", () => {
    it("promote never borrows enumerate's overflow vocabulary for a basis it could not resolve", async () => {
        // `enumerate` renders the literal `withheld` when an occurrence's CONTENT was withheld by
        // overflow protection — a fact about the output (CP-060 §4.3, `enumerate.ts:1272-1275`).
        // CP-058's withholding is the opposite situation: the content is present and the COUNTER is
        // unavailable. Rendering enumerate's word here would assert something untrue of the
        // occurrence, which is exactly the class CP-060's Addendum 2 forbids — an arm claiming what
        // does not apply. Asserted across all three sites so one site cannot drift alone.
        const cases: Array<[string, () => Promise<string>]> = [
            [
                "user-authored message",
                async () => {
                    const f = userMessageFixture()
                    withholdBasis(f.state)
                    return (await handlePromote(cmdCtx(f.state, f.messages, [f.ref]))).message!
                },
            ],
            [
                "compressed block",
                async () => {
                    const f = blockFixture()
                    withholdBasis(f.state)
                    return (await handlePromote(cmdCtx(f.state, f.messages, [f.ref]))).message!
                },
            ],
            [
                "async callback row",
                async () => {
                    const f = callbackFixture()
                    withholdBasis(f.state)
                    return (await handlePromote(cmdCtx(f.state, f.messages, [f.ref]))).message!
                },
            ],
        ]

        for (const [name, run] of cases) {
            const message = await run()
            assert.ok(
                message.includes("Promoted for management:"),
                `PREMISE (${name}): the grant line was produced at all`,
            )
            assert.ok(!/withheld/i.test(message), `${name}: borrowed enumerate's content-withheld word`)
            assert.ok(!/unavailable/i.test(message), `${name}: leaked the basis cause into the grant line`)
            assert.ok(!/noCurrentRequest/i.test(message), `${name}: leaked the internal cause token`)
        }
    })
})
