/**
 * CP-ctx-047 §4.1/§4.3/§5.3 — `enumerate`'s ROW COMPOSITION.
 *
 * WHAT THIS FILE IS FOR. §5.3 records that `protected:` "composes from THREE SOURCES; this section
 * states it as one", and §5.1 carries the user's ruling that the field is derived from POSITIVE
 * REASONS, never from a missing tool name. Both are statements about a derivation that reads alike
 * in several places and must not: the whole point is that two occurrences producing the SAME
 * observable have to come out different.
 *
 * THE CENTRAL FIXTURE, and why it is shaped the way it is. Step protection is applied upstream in
 * `syncToolCache` (`inject.ts:387-391`), so a step-held part never enters `toolParameters` and
 * `toolNameFor` returns `undefined` for it — BYTE-IDENTICAL to a FIFO-evicted entry. The census
 * meanwhile walks the PRESENTED array, so both are fully present and both ARE rows. A fixture that
 * gave every occurrence a live cache entry could not express that difference at all, and every
 * assertion over it would pass while observing nothing. So the fixtures below deliberately build
 * occurrences with NO cache entry and vary only the positive fact (`step` + `isStepProtected`).
 *
 * OCCURRENCES COME FROM THE REAL PRODUCER. Every `SpineOccurrence` here is minted by
 * `buildObservationSpine` over a real `censusComposition` walk — never a hand-written literal,
 * which would assert a contract the producer never signed. `activeBlocks`/`callbacks` are supplied
 * EMPTY rather than omitted, because omitting them marks the class incomplete and yields an
 * unavailable spine with no occurrences to assert over.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { capturePresentationCoordinate } from "../lib/messages/utils.js"
import {
    blockAuthority,
    capCodePoints,
    fillPage,
    formatProtected,
    formatRemainder,
    occurrenceLabel,
    occurrenceRef,
    regionAuthority,
    renderOccurrenceRow,
    toolAuthority,
    type EnabledOps,
} from "../lib/commands/enumerate.js"

const SES = "ses_cp047_rows"
const CALL_A = "toolu_01NFqKaaaa"
const ALL_ON: EnabledOps = { distill: true, prune: true, compress: true }

function makeConfig(over: any = {}): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            ...(over.contextAwareness ?? {}),
        },
        tools: {
            settings: { protectedTools: over.protectedTools ?? ["task", "write", "edit"] },
            distill: { permission: "allow", showDistillation: false },
            compress: {
                permission: "ask",
                showCompression: false,
                protectedTools: over.compressProtected ?? ["task"],
            },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: over.protectedFilePatterns ?? [],
        protectedUserMessages: over.protectedUserMessages ?? true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

const userMessage = (id: string): any => ({
    info: { id, sessionID: SES, role: "user", time: { created: 1 } },
    parts: [{ type: "text", text: "user turn", id: `${id}_p`, messageID: id, sessionID: SES }],
})

const assistantTool = (id: string, callID: string, tool: string, input: any, role = "assistant"): any => ({
    info: { id, sessionID: SES, role, time: { created: 1 } },
    parts: [
        {
            type: "tool",
            callID,
            tool,
            id: `${id}_t`,
            messageID: id,
            sessionID: SES,
            state: { status: "completed", input, output: "a tool output body of some length" },
        },
    ],
})

/** Drive the real producer; guard that it actually minted the occurrence under test. */
function spineOver(presented: any[], state: any) {
    const census = censusComposition({
        messages: presented,
        activeTable: new Map(),
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        transformGeneration: state.transformGeneration,
        presented,
        census,
        decision: decideObservationCounter(state),
    })
    assert.equal(spine.kind, "available", "FIXTURE GUARD: census complete and counter resolved")
    return spine
}

/**
 * A session whose presented array holds one tool occurrence, with NO cache entry for it.
 *
 * The missing entry is the whole point: it is what step protection and FIFO eviction share.
 */
function noEntryFixture(opts: { step?: number; currentStep?: number; role?: string } = {}) {
    const state: any = createSessionState()
    state.sessionId = SES
    state.transformGeneration++
    state.currentStep = opts.currentStep ?? 5
    const presented = [
        userMessage("m_user"),
        assistantTool("m_tool", CALL_A, "bash", { command: "npm test" }, opts.role ?? "assistant"),
    ]
    const spine = spineOver(presented, state)
    const occ = spine.occurrences.find((o: any) => o.kind === "tool")
    assert.ok(occ, "FIXTURE GUARD: the walk minted a tool occurrence")
    assert.equal(
        state.toolParameters.get(CALL_A),
        undefined,
        "FIXTURE GUARD: NO cache entry — the observable step-holds and eviction SHARE. Without " +
            "this the divergence test below cannot express its difference at all",
    )
    const withStep = opts.step === undefined ? occ : { ...occ, step: opts.step }
    const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
    return { state, occ: withStep, msg, spine }
}

// ============================================================================
// A. §5.1's RULING — the two confusable causes must diverge.
// ============================================================================

describe("CP-ctx-047 §5.1 — step-held and evicted share an observable and must NOT collapse", () => {
    it("a STEP-HELD occurrence is known-protected, named `(step)`, and protects every operation", () => {
        // currentStep 5, step 4, stepProtection 4 -> 5-4=1 < 4 -> HELD.
        const { state, occ, msg } = noEntryFixture({ step: 4, currentStep: 5 })
        const auth = toolAuthority(occ, msg, state, makeConfig(), ALL_ON)

        assert.equal(auth.hold, "step", "a hold was FOUND — a positive fact, not an absence")
        assert.equal(auth.deadAddress, false, "so the absent name is explained and is NOT residual")
        assert.equal(
            formatProtected(auth, ALL_ON),
            "protected: all (step)",
            "grounding §3.3: a step hold anchors the class against compress too, so `all`",
        )
    })

    it("an EVICTED occurrence is UNDECIDABLE — residual, no actionable ref, no protection claim", () => {
        // Same shape, but the step is ancient: 5-0=5, not < 4 -> NOT held.
        const { state, occ, msg } = noEntryFixture({ step: 0, currentStep: 5 })
        const auth = toolAuthority(occ, msg, state, makeConfig({ protectedUserMessages: false }), ALL_ON)

        assert.equal(auth.deadAddress, true, "no positive reason explains the missing name")
        assert.equal(auth.hold, null, "and none is claimed")
        assert.deepEqual(
            [...auth.protectedOps],
            [],
            "the residual must not assert protection it cannot establish — `unknown` is not `protected`",
        )
    })

    it("THE DIVERGENCE: the two render differently from the SAME missing-name observable", () => {
        const cfg = makeConfig({ protectedUserMessages: false })
        const held = noEntryFixture({ step: 4, currentStep: 5 })
        const evicted = noEntryFixture({ step: 0, currentStep: 5 })

        const heldRow = renderOccurrenceRow(held.occ, held.msg, held.state, cfg, ALL_ON)
        const evictedRow = renderOccurrenceRow(evicted.occ, evicted.msg, evicted.state, cfg, ALL_ON)

        assert.match(heldRow, /protected: all \(step\)/, "known-protected says so")
        assert.match(evictedRow, /no ref \(address evicted\)/, "undecidable names its dead address")
        assert.doesNotMatch(evictedRow, /protected:/, "and claims no protection")
        assert.notEqual(
            heldRow,
            evictedRow,
            "NEGATIVE CONTROL on the whole point: an implementation testing for the tool name " +
                "FIRST renders one of these as the other, which is the collapse §5.1 forbids",
        )
    })
})

// ============================================================================
// B. §5.3's THREE SOURCES — each reached from its own input.
// ============================================================================

describe("CP-ctx-047 §5.3 — `protected:` composes from three independent sources", () => {
    const liveFixture = (tool: string, input: any = { command: "x" }, role = "assistant") => {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 99 // far past any step hold
        const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A, tool, input, role)]
        const spine = spineOver(presented, state)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        // A LIVE cache entry — the ordinary case, where the name IS decidable.
        state.toolParameters.set(CALL_A, { tool, parameters: input })
        return { state, occ, msg }
    }

    it("SOURCE 1 (grants): an S-listed tool is body-protected, and a grant releases it", () => {
        const { state, occ, msg } = liveFixture("write", { filePath: "/tmp/a.txt" })
        const cfg = makeConfig({ protectedTools: ["write"], compressProtected: [] })

        const before = toolAuthority(occ, msg, state, cfg, ALL_ON)
        assert.deepEqual([...before.protectedOps], ["extract-distill", "prune"], "body ops only")
        assert.equal(before.hold, null, "a tool-name hold carries NO parenthetical — promotion is its route")

        state.promotedCallIds.add(CALL_A)
        const after = toolAuthority(occ, msg, state, cfg, ALL_ON)
        assert.deepEqual([...after.protectedOps], [], "the grant releases the body relation")
    })

    it("SOURCE 2 (file pattern): a hold promotion CANNOT release, named `(file)`", () => {
        const { state, occ, msg } = liveFixture("write", { filePath: "/repo/secrets/key.pem" })
        const cfg = makeConfig({ protectedTools: [], protectedFilePatterns: ["**/secrets/**"] })

        state.promotedCallIds.add(CALL_A) // a grant must NOT lift this
        const auth = toolAuthority(occ, msg, state, cfg, ALL_ON)
        assert.equal(auth.hold, "file", "named so the agent does not attempt a futile promote")
        assert.equal(
            formatProtected(auth, ALL_ON),
            "protected: all (file)",
            "a file pattern hard-anchors the containing message, so compress is included",
        )
    })

    it("SOURCE 3 (compress list): read from `tools.compress.protectedTools`, which body-protected never reads", () => {
        const { state, occ, msg } = liveFixture("task", { description: "review round 1" })
        // S omits `task`, C carries it: body-eligible, container-protected. The pair that proves
        // the two lists are genuinely separate inputs.
        const cfg = makeConfig({ protectedTools: [], compressProtected: ["task"] })

        const auth = toolAuthority(occ, msg, state, cfg, ALL_ON)
        assert.deepEqual(
            [...auth.protectedOps],
            ["compress"],
            "S=0/C=1 is NOT body-protected but IS container-protected — deriving the row from " +
                "§5.2's column alone loses the entire compress relation",
        )
    })

    it("CONJUGATE: S=1/C=0 is body-protected and its message still folds", () => {
        const { state, occ, msg } = liveFixture("task", { description: "review round 1" })
        const cfg = makeConfig({ protectedTools: ["task"], compressProtected: [] })
        const auth = toolAuthority(occ, msg, state, cfg, ALL_ON)
        assert.deepEqual([...auth.protectedOps], ["extract-distill", "prune"])
    })

    it("`all` is relative to what is ENABLED, so a single-op configuration reads `all`", () => {
        const { state, occ, msg } = liveFixture("task", { description: "d" })
        const cfg = makeConfig({ protectedTools: ["task"], compressProtected: [] })
        const pruneOnly: EnabledOps = { distill: false, prune: true, compress: false }
        const auth = toolAuthority(occ, msg, state, cfg, pruneOnly)
        assert.equal(formatProtected(auth, pruneOnly), "protected: all")
    })

    it("a user-role CONTAINER is body-held and named, but claims no compress anchor", () => {
        const { state, occ, msg } = liveFixture("bash", { command: "npm test" }, "user")
        const cfg = makeConfig({ protectedTools: [], compressProtected: [] })
        const auth = toolAuthority(occ, msg, state, cfg, ALL_ON)
        assert.equal(auth.hold, "user message")
        assert.deepEqual(
            [...auth.protectedOps],
            ["extract-distill", "prune"],
            "the parenthetical is sourced from `isManageableEligible`'s BODY gate; whether the " +
                "container also anchors a range is a question about AUTHORSHIP the spine's bare " +
                "`role` cannot answer, so it is not claimed",
        )
    })
})

// ============================================================================
// C. Row grammar — exceptions only (U-8).
// ============================================================================

describe("CP-ctx-047 §4.3 — a row states its exceptions and nothing else", () => {
    it("an unprotected, unqueued occurrence renders NO status tokens at all", () => {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 99
        const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A, "bash", { command: "npm test" })]
        const spine = spineOver(presented, state)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        state.toolParameters.set(CALL_A, { tool: "bash", parameters: { command: "npm test" } })

        const row = renderOccurrenceRow(occ, msg, state, makeConfig({ protectedTools: [], compressProtected: [] }), ALL_ON)

        assert.doesNotMatch(row, /eligible/, "absence states eligibility; no `eligible` token exists")
        assert.doesNotMatch(row, /protected:/, "nothing protects it")
        assert.doesNotMatch(row, /managed/, "`managed` appears ONLY when nonzero")
        assert.doesNotMatch(row, /queued:/, "nothing is staged")
        assert.match(row, /input ~|result ~/, "POSITIVE: the size breakdown really did render, so " +
            "the four absences above are absences in a row that exists")
    })

    it("`queued:` names the staged operation", () => {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 99
        const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A, "bash", { command: "x" })]
        const spine = spineOver(presented, state)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        state.toolParameters.set(CALL_A, { tool: "bash", parameters: { command: "x" } })
        state.stagedOps = [{ tool: "prune", callIDs: [CALL_A], seq: 1 }]

        const row = renderOccurrenceRow(occ, msg, state, makeConfig({ protectedTools: [] }), ALL_ON)
        assert.match(row, /queued: prune/)
    })

    // PORTED HERE BY CP-ctx-047 step 6, from `async-region-capacity-delta.test.ts`'s retired
    // "delists a withheld sync output..." - 10.3 control 3's WITHHELD meaning, which the CP says
    // must port as a MEANING rather than as the delta's display exclusion. The old form asserted
    // a withheld output vanished from a rendered list; the row form is stronger, because a row
    // still EXISTS and says why, which is 4.3's "withheld REPLACES a withheld result's size rather
    // than sitting beside it" (`enumerate.ts:1178`). Nothing pinned that before this port.
    it("a WITHHELD occurrence reports `withheld` in place of a size", () => {
        const build = (withhold: boolean) => {
            const state: any = createSessionState()
            state.sessionId = SES
            state.transformGeneration++
            state.currentStep = 99
            const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A, "bash", { command: "x" })]
            const spine = spineOver(presented, state)
            const occ = spine.occurrences.find((o: any) => o.kind === "tool")
            const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
            state.toolParameters.set(CALL_A, { tool: "bash", parameters: { command: "x" } })
            if (withhold) state.overflowWithheldCallIds.add(CALL_A)
            return renderOccurrenceRow(occ, msg, state, makeConfig({ protectedTools: [] }), ALL_ON)
        }

        const withheldRow = build(true)
        assert.match(withheldRow, /withheld/, "the row names the exception")
        assert.doesNotMatch(
            withheldRow,
            /input ~|result ~/,
            "and REPLACES the size rather than sitting beside it - a withheld result has no body to size",
        )

        // NEGATIVE CONTROL. Same fixture, same ref, withholding the ONLY difference. Without it the
        // pair above passes on a renderer that never emits a size breakdown at all, which is
        // exactly how the absence assertion would rot.
        const ordinaryRow = build(false)
        assert.match(ordinaryRow, /input ~|result ~/, "unwithheld, the size really does render")
        assert.doesNotMatch(ordinaryRow, /withheld/, "and claims no exception")
    })
})

// ============================================================================
// D. Identity — computed, never admitted (§4.2).
// ============================================================================

describe("CP-ctx-047 §4.2 — enumeration computes a ref and admits nothing", () => {
    it("the ref is minted over the MESSAGE's CallIDs and the admitted map is untouched", () => {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A, "bash", { command: "x" })]
        const spine = spineOver(presented, state)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        state.messageRefs.byRawId.set("m_tool", "msg0002")

        const before = state.manageableIdMap.size
        const ref = occurrenceRef(occ, msg, state)

        assert.equal(ref, "msg0002-01NFqK", "six characters of the prefix-stripped CallID, no collision")
        assert.equal(
            state.manageableIdMap.size,
            before,
            "NON-INTERFERENCE: displaying a ref must not widen what the body tools accept. " +
                "Writing into the admitted map for display is exactly what §4.2 forbids",
        )
    })

    it("no message ref means no address is invented", () => {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A, "bash", { command: "x" })]
        const spine = spineOver(presented, state)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        assert.equal(occurrenceRef(occ, msg, state), null, "rather than a ref the resolver rejects")
    })
})

// ============================================================================
// E. Labels — file NAMES, never paths (U-8).
// ============================================================================

describe("CP-ctx-047 §4.1 — the label carries a file name, never a path", () => {
    it("strips every directory from a file tool's path", () => {
        const state: any = createSessionState()
        const occ: any = { kind: "tool", callId: CALL_A, messageId: "m", channels: {}, total: 1, managed: 0, messageOrdinal: 0, partOrdinal: 0 }
        state.toolParameters.set(CALL_A, { tool: "read", parameters: { filePath: "/a/deep/nested/source.ts" } })
        const label = occurrenceLabel(occ, state)
        assert.equal(label, "read (source.ts)")
        assert.doesNotMatch(label!, /\//, "the agent already holds the path; the row spends no width on it")
    })

    it("is null when the cache entry is gone — the deliberate consequence of keeping the name off the spine", () => {
        const state: any = createSessionState()
        const occ: any = { kind: "tool", callId: CALL_A, messageId: "m", channels: {}, total: 1, managed: 0, messageOrdinal: 0, partOrdinal: 0 }
        assert.equal(occurrenceLabel(occ, state), null)
    })

    it("caps by CODE POINTS, so an astral character is not split in half", () => {
        const astral = "\u{1F600}".repeat(50)
        assert.equal([...capCodePoints(astral, 10)].length, 10)
        assert.equal(capCodePoints("short", 80), "short", "NEGATIVE CONTROL: under the cap, unchanged")
    })
})

// ============================================================================
// F. Paging and the remainder (§4.3, D-14).
// ============================================================================

describe("CP-ctx-047 §4.3 — a view returns its whole scope; only the byte bound divides one", () => {
    const rows = (n: number, size = 10): string[] => Array.from({ length: n }, () => "x".repeat(size))

    it("an unflagged view returns EVERY row and states no remainder", () => {
        const fill = fillPage(rows(40), null)
        assert.equal(fill.shown.length, 40, "D-14: there is no page size")
        assert.equal(fill.exhausted, true)
        assert.equal(formatRemainder([]), null, "an exhausted page states no remainder")
    })

    it("`--limit` asks for FEWER rows and the rest continue", () => {
        const fill = fillPage(rows(40), 3)
        assert.equal(fill.shown.length, 3)
        assert.equal(fill.remainingCount, 37)
        assert.equal(fill.exhausted, false)
    })

    it("the byte bound divides a scope WITHOUT splitting a row", () => {
        const fill = fillPage(rows(100, 100), null, 1000)
        assert.ok(fill.shown.length > 0 && fill.shown.length < 100, "it really did divide")
        for (const row of fill.shown) {
            assert.equal(row.length, 100, "every emitted row is COMPLETE — no row is split")
        }
        const bytes = fill.shown.reduce((n, r) => n + Buffer.byteLength(r, "utf8") + 1, 0)
        assert.ok(bytes <= 1000, `the page stays inside its bound (${bytes})`)
    })

    it("a single oversized row still advances, so a cursor is a boundary and not a loop", () => {
        const fill = fillPage(["y".repeat(5000)], null, 100)
        assert.equal(fill.shown.length, 1, "a nonempty remainder must advance by at least one row")
    })

    it("the remainder is computed over UNSHOWN members, never the whole scope", () => {
        // Shown: 10K. Unshown: 1K, 6K, 2K.
        const line = formatRemainder([1000, 6000, 2000])
        assert.equal(line, "remaining: 3 rows, ~9.0K; largest ~6.0K")
        assert.doesNotMatch(
            line!,
            /10/,
            "NEGATIVE CONTROL: a remainder computed over the whole scope would carry the shown " +
                "mass too, and the figure exists precisely to bound what is BELOW the page",
        )
    })
})

// ============================================================================
// G. Regions and blocks.
// ============================================================================

describe("CP-ctx-047 §5.2 — region and block relations are their own", () => {
    it("a block counts the block-prune grant relation, and ONLY where prune is enabled", () => {
        const state: any = createSessionState()
        const occ: any = { kind: "block", blockId: 3, messageId: "m", channels: {}, total: 100, managed: 0, messageOrdinal: 0, partOrdinal: 0 }

        assert.deepEqual([...blockAuthority(occ, state, ALL_ON).protectedOps], ["prune"])
        assert.deepEqual(
            [...blockAuthority(occ, state, { distill: true, prune: false, compress: true }).protectedOps],
            [],
            "compress replacement is a DIFFERENT operation with a different grant, not counted here",
        )

        state.promotedCallIds.add("block:3")
        assert.deepEqual([...blockAuthority(occ, state, ALL_ON).protectedOps], [], "the block grant releases it")
    })

    it("a region's grant is keyed by `grantKey`, and an absent one claims no release", () => {
        const state: any = createSessionState()
        const cfg = makeConfig({ protectedTools: ["task"], compressProtected: [] })
        const withKey: any = { kind: "region", regionKey: "rk", grantKey: "region:2:mm", messageId: "m", channels: {}, total: 10, managed: 0, messageOrdinal: 0, partOrdinal: 0 }

        assert.deepEqual([...regionAuthority(withKey, state, cfg, ALL_ON).protectedOps], ["extract-distill", "prune"])

        state.promotedCallIds.add("rk") // the CENSUS domain — must NOT release
        assert.deepEqual(
            [...regionAuthority(withKey, state, cfg, ALL_ON).protectedOps],
            ["extract-distill", "prune"],
            "asking the grant store in the census domain 'misses every time while reading as a " +
                "plain set lookup' (`body-protected.ts:92-101`)",
        )

        state.promotedCallIds.add("region:2:mm") // the GRANT domain
        assert.deepEqual([...regionAuthority(withKey, state, cfg, ALL_ON).protectedOps], [], "released")
    })
})

// ============================================================================
// H. POSITION - ported here by CP-ctx-047 step 6.
//
// This property was guarded against the `<manageable-outputs>` render, in
// `tests/cache-aware-operations.test.ts`'s F3a pair, until step 6 removed that surface. A row's
// `pos ~N%` (`enumerate.ts:1187`, `:1232`) is now one of the two carriers the coordinate survives
// on, and NOTHING pinned it before this port - so the guard is re-homed rather than retired.
//
// It is the CONTINUITY half only. The toggle half stays on promote's confirmation, because
// `positionPct` takes no config: an `enumerate` row reports position whether or not
// `positionHints` is set, so a toggle test written here would pass for the wrong reason.
// ============================================================================

describe("CP-ctx-047 3.6 - a row's position is the ONE coordinate, read continuously", () => {
    const CALL_EARLY = "toolu_01EARLYaa"
    const CALL_LATE = "toolu_01LATEbbb"

    /** Six presented messages, tools at index 1 and index 5 - so 1/5 and 5/5 of the span. */
    function twoToolFixture() {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 5
        const presented = [
            userMessage("m0"),
            assistantTool("m1", CALL_EARLY, "bash", { command: "echo early" }),
            userMessage("m2"),
            userMessage("m3"),
            userMessage("m4"),
            assistantTool("m5", CALL_LATE, "bash", { command: "echo late" }),
        ]
        const spine = spineOver(presented, state)
        const early = spine.occurrences.find((o: any) => o.callId === CALL_EARLY)
        const late = spine.occurrences.find((o: any) => o.callId === CALL_LATE)
        assert.ok(early && late, "FIXTURE GUARD: the walk minted BOTH tool occurrences")
        assert.notEqual(
            early.messageId,
            late.messageId,
            "FIXTURE GUARD: the two occurrences sit in DIFFERENT messages - same-message tools " +
                "share one coordinate, which would make the contrast below unobservable",
        )
        return { state, presented, spine, early, late }
    }

    const rowFor = (f: any, occ: any): string =>
        renderOccurrenceRow(occ, f.spine.messages.find((m: any) => m.messageId === occ.messageId), f.state, makeConfig(), ALL_ON)

    it("an early row reads low and the newest reads 100%", () => {
        const f = twoToolFixture()
        capturePresentationCoordinate(f.state, f.presented)

        assert.match(rowFor(f, f.early), /pos ~20%/, "index 1 of 6 is a fifth of the span")
        assert.match(rowFor(f, f.late), /pos ~100%/, "the newest message is the full span")
    })

    it("NEGATIVE CONTROL: with no captured coordinate a row states no position at all", () => {
        // Without this the two numbers above are not attributable to the COORDINATE - a renderer
        // deriving an ordinal from the array it was handed would satisfy them identically. Here
        // the same fixture and the same rows are asked with nothing captured, and must go silent.
        const f = twoToolFixture()

        assert.doesNotMatch(rowFor(f, f.early), /pos ~/)
        assert.doesNotMatch(rowFor(f, f.late), /pos ~/)
    })
})
