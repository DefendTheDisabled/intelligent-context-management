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
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createSessionState } from "../lib/state/state.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { bodyProtectedUnits } from "../lib/messages/body-protected.js"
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
import { LEGACY_MANAGED_PROTECTION, withLegacyProtection } from "./legacy-protection-fixture.js"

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
function spineOver(presented: any[], state: any, activeTable: Map<string, any> = new Map()) {
    // ONE binding, given to BOTH — the census that values the forms and the spine that freezes
    // §5.2's re-refinement relation over them. Two `new Map()` literals would let a fixture
    // disagree with itself about the same observation, and the divergence would be silent.
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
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

        assert.deepEqual([...blockAuthority(occ, state, withLegacyProtection(makeConfig()), ALL_ON).protectedOps], ["prune"])
        assert.deepEqual(
            [...blockAuthority(occ, state, withLegacyProtection(makeConfig()), { distill: true, prune: false, compress: true }).protectedOps],
            [],
            "compress replacement is a DIFFERENT operation with a different grant, not counted here",
        )

        state.promotedCallIds.add("block:3")
        assert.deepEqual([...blockAuthority(occ, state, withLegacyProtection(makeConfig()), ALL_ON).protectedOps], [], "the block grant releases it")
    })

    it("a region's grant is keyed by `grantKey`, and an absent one claims no release", () => {
        const state: any = createSessionState()
        const cfg = makeConfig({ protectedTools: ["task"], compressProtected: [] })
        // `bodyOperable` states the form is body-operable, which is what this test is ABOUT: it
        // isolates the grant-key domain, so the applicability conjunct must not be what decides it.
        const withKey: any = { kind: "region", regionKey: "rk", grantKey: "region:2:mm", messageId: "m", channels: {}, total: 10, managed: 0, bodyOperable: { distill: true, prune: true }, messageOrdinal: 0, partOrdinal: 0 }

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

// ============================================================================
// I. CP-ctx-060 ADDENDUM - SOURCE 1'S SECOND RELATION: journal-body re-refinement.
//
// THE DEFECT. §5.3 line 685 states source 1 as TWO relations - "the S-list tool-name relation AND
// journal-body re-refinement" - and `toolAuthority`/`regionAuthority` implemented only the first.
// A journal body is ICM's own extract-distilled content: `inject.ts:574` keeps it out of
// `manageableIdMap` until a grant re-admits it, and `body-protected.ts` counts it in the ambient
// column. So `<context-topology>`'s `body-protected` total counted these occurrences while the row
// that exists to help the agent FIND them rendered no `protected:` field at all - which line 679
// defines as "currently eligible for every enabled operation that applies to its form".
//
// FIELD WITNESS (`ses_f5cfa4865ffeCME0Onmk7CRrWv`, canonical `54a33bc`): a row read
// `msg0083  ~5.6K, 5 parts: ...; managed ~606; pos ~73%` with no `protected:` field. Its single
// output had been extract-distilled in the previous cycle; targeting it returned "no matching tool
// output". Nine refs left `manageableIdMap` between two `Manageable map refs` snapshots, and they
// were exactly the nine callIDs of the extract-distill batch executed between them.
//
// WHY `managed` DOES NOT ALREADY CARRY THE SIGNAL, which is the obvious objection. `managed` and
// protection are INDEPENDENT: a PROMOTED journal body still renders `managed ~N` and is genuinely
// eligible (I-4 below), and `resultChannelManaged` also counts a pruned `ordinary-stub`, which no
// grant can reach at all. A reader cannot recover protection from `managed`.
//
// THE FORMS ARE MATERIALIZED BY PRODUCTION CODE, never asserted into existence: the fixture seeds
// the revision journal and lets `buildManagementActiveView` decide the form, so I-1's guard tests
// the fixture's own premise against the real materializer rather than against itself.
// ============================================================================

describe("CP-ctx-060 addendum §5.3 - a journal body states its re-refinement relation", () => {
    const CALL_J = "toolu_01JOURNALbb"

    /** `bash` is deliberately OUTSIDE the default body list, so only the FORM can speak. */
    function journalFixture(opts: { distilled?: boolean; cacheEntry?: boolean } = {}) {
        const distilled = opts.distilled !== false
        const cacheEntry = opts.cacheEntry !== false
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 999
        const presented = [
            userMessage("m_user"),
            assistantTool("m_tool", CALL_J, "bash", { command: "npm test" }),
        ]
        if (distilled) {
            state.outputAuthority.outputs.revisions[CALL_J] = {
                renderFrom: 0,
                revisions: [
                    {
                        representation: { kind: "extract-distill", text: "REFINED BODY" },
                        commit: { kind: "legacy-unanchored" },
                        source: "extract-distill",
                    },
                ],
            }
        }
        if (cacheEntry) {
            state.toolParameters.set(CALL_J, {
                tool: "bash",
                parameters: { command: "npm test" },
                step: 0,
                tokenCount: 10,
            })
        }
        const activeTable: any = buildManagementActiveView(state, presented as any, [CALL_J])
        const spine = spineOver(presented, state, activeTable)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        assert.ok(occ, "FIXTURE GUARD: the walk minted a tool occurrence")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        return { state, presented, spine, occ, msg, activeTable }
    }

    it("FIXTURE GUARD: the seeded journal really materializes `journal-body`, and raw does not", () => {
        const distilled = journalFixture()
        const raw = journalFixture({ distilled: false })

        assert.equal(
            distilled.activeTable.get(CALL_J).kind,
            "journal-body",
            "the PRODUCTION materializer decides the form; if it did not, every assertion below " +
                "would be about a fixture literal rather than about ICM's managed content",
        )
        assert.equal(
            raw.activeTable.get(CALL_J).kind,
            "raw-terminal",
            "CONTROL: without the revision the same fixture is an untransformed body, so the pair " +
                "below differs in the FORM and in nothing else",
        )
        assert.equal(distilled.occ.reRefinementGrantRequired, true, "the spine froze the form")
        assert.equal(raw.occ.reRefinementGrantRequired, false)
        assert.equal(distilled.occ.step, undefined, "FIXTURE GUARD: no step hold is in play")
    })

    it("a journal body is protected against the BODY operations, with no tool-name relation", () => {
        const f = journalFixture()
        const cfg = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })
        assert.equal(
            cfg.tools.settings.protectedTools.includes("bash"),
            false,
            "FIXTURE GUARD: the NAME arm must be silent, or this passes for the old reason",
        )

        const auth = toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON)
        assert.deepEqual([...auth.protectedOps], ["extract-distill", "prune"])
        assert.equal(
            formatProtected(auth, ALL_ON),
            "protected: extract-distill/prune",
            "BODY OPS ONLY - never `all`. Managed content stays an ordinary compress candidate, " +
                "and claiming compress here would discourage the one tool that still reaches it",
        )
        assert.equal(auth.hold, null, "promotion CAN release it, so no hold is named")
        assert.equal(auth.deadAddress, false, "the cache entry is live; nothing is residual here")
    })

    it("CONFUSABLE CONTROL: the same occurrence RAW states eligibility by saying nothing", () => {
        // The discriminator for the whole section. Same tool, same config, same cache entry, same
        // `managed`-free row - only the FORM differs. Without this, an implementation that marked
        // every occurrence protected would satisfy the assertion above.
        const f = journalFixture({ distilled: false })
        const cfg = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })

        const auth = toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON)
        assert.deepEqual([...auth.protectedOps], [])
        assert.equal(formatProtected(auth, ALL_ON), null, "absence states eligibility (line 679)")
    })

    it("the grant releases it - per occurrence, and through `allPromoted`", () => {
        const cfg = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })

        const granted = journalFixture()
        granted.state.promotedCallIds.add(CALL_J)
        assert.deepEqual([...toolAuthority(granted.occ, granted.msg, granted.state, cfg, ALL_ON).protectedOps], [])

        const all = journalFixture()
        all.state.allPromoted = true
        assert.deepEqual([...toolAuthority(all.occ, all.msg, all.state, cfg, ALL_ON).protectedOps], [])
    })

    it("the ROW carries `managed` and `protected:` TOGETHER - neither substitutes for the other", () => {
        const cfg = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })
        const f = journalFixture()

        const protectedRow = renderOccurrenceRow(f.occ, f.msg, f.state, cfg, ALL_ON)
        assert.match(protectedRow, /managed ~/, "its current content IS an ICM transformation")
        assert.match(protectedRow, /protected: extract-distill\/prune/)

        // ...and the same occurrence, PROMOTED, still reports `managed` while being eligible. This
        // is what proves `managed` cannot carry the protection signal: one row shows both fields,
        // the other shows `managed` alone, and the agent's next action differs between them.
        const g = journalFixture()
        g.state.promotedCallIds.add(CALL_J)
        const eligibleRow = renderOccurrenceRow(g.occ, g.msg, g.state, cfg, ALL_ON)
        assert.match(eligibleRow, /managed ~/, "still managed content")
        assert.doesNotMatch(eligibleRow, /protected:/, "but no longer protected")
    })

    it("§5.1's FORM-DEPENDENT eviction: a journal body stays decidable where a raw body does not", () => {
        // The Tool-cache row's demand, in its own terms: eviction hides the NAME, so the name
        // relation becomes undecidable while re-refinement - which never consults it - does not.
        // Both rows report the dead address; only one carries a decided protection beside it.
        const cfg = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })

        const evictedJournal = journalFixture({ cacheEntry: false })
        const journalAuth = toolAuthority(evictedJournal.occ, evictedJournal.msg, evictedJournal.state, cfg, ALL_ON)
        assert.equal(journalAuth.deadAddress, true, "the address is still evicted")
        assert.deepEqual(
            [...journalAuth.protectedOps],
            ["extract-distill", "prune"],
            "and the relation eviction CANNOT hide is still reported",
        )

        const evictedRaw = journalFixture({ cacheEntry: false, distilled: false })
        const rawAuth = toolAuthority(evictedRaw.occ, evictedRaw.msg, evictedRaw.state, cfg, ALL_ON)
        assert.equal(rawAuth.deadAddress, true)
        assert.deepEqual(
            [...rawAuth.protectedOps],
            [],
            "CONTROL: the NAME relation is undecidable here, and the row declines to claim it - " +
                "a single answer for both forms would be right for one by luck",
        )
    })

    it("NOT `managed > 0`: a PRUNED stub is managed mass that no grant can reach", () => {
        // THE NEAR-MISS THIS FIELD EXISTS TO AVOID. `resultChannelManaged`
        // (`context-observation.ts:311-333`) is true for a `journal-prune` whose representation is
        // `ordinary-stub`, so `managed` is a strictly WIDER population than `journal-body`. An
        // implementation reading `occ.managed > 0` instead of the form would report this row as
        // promotable, when `inject.ts:575` excludes a pruned stub permanently and NO grant lifts it.
        //
        // SCOPE NOTE, not a ruling. This pins the CURRENT boundary: `journal-prune` and
        // `journal-part-removed` are unreported by the row, exactly as `body-protected.ts` does not
        // count them, so the two surfaces AGREE today. Whether a spent stub should carry a marker
        // of its own is an open question recorded in the CP; if it is answered yes, this assertion
        // moves with it deliberately rather than failing by surprise.
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 999
        const presented = [
            userMessage("m_user"),
            assistantTool("m_tool", CALL_J, "bash", { command: "npm test" }),
        ]
        state.outputAuthority.outputs.revisions[CALL_J] = {
            renderFrom: 0,
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
        }
        state.toolParameters.set(CALL_J, { tool: "bash", parameters: { command: "npm test" }, step: 0, tokenCount: 10 })
        const activeTable: any = buildManagementActiveView(state, presented as any, [CALL_J])
        assert.equal(activeTable.get(CALL_J).kind, "journal-prune", "FIXTURE GUARD: really a prune")
        assert.equal(
            activeTable.get(CALL_J).representation.kind,
            "ordinary-stub",
            "FIXTURE GUARD: and the ONE prune representation that transforms the result, or " +
                "`managed` would be 0 here and the contrast could not be observed at all",
        )

        const spine = spineOver(presented, state, activeTable)
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)

        assert.ok(occ.managed > 0, "FIXTURE GUARD: this IS managed mass — the proxy would fire")
        assert.equal(occ.reRefinementGrantRequired, false, "but its relation is not re-refinement")
        const cfg = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })
        assert.equal(formatProtected(toolAuthority(occ, msg, state, cfg, ALL_ON), ALL_ON), null)
    })

    it("ADDENDUM 2 — an S-PROTECTED spent stub: the row and the column now AGREE, both silent", () => {
        // THIS TEST CHANGED DELIBERATELY IN ADDENDUM 2, and it is the reason it existed.
        //
        // As written in the Addendum 1 audit response it pinned the DEFECT: at S=1 the row rendered
        // `protected: extract-distill/prune` from the NAME arm while `bodyProtectedUnits` counted
        // nothing, because `toolAuthority`'s SOURCE 1 fired on the tool name without consulting
        // operability. It asserted current behaviour precisely so that correcting it could not
        // happen silently — and when Addendum 2 gated `bodyOps()` on `occ.bodyOperable`, this was
        // the ONE failing test in the suite. That failure is the intended signal, not a regression.
        //
        // It now pins the CORRECTED contract: §5.3 line 679 and §4.3 line 487 scope the row's
        // silence to "every enabled operation THAT APPLIES TO ITS FORM", and no body operation
        // applies to a spent stub — prune is `idempotent`, extract-distill is `reject`. So silence
        // is contract-correct, and the two surfaces agree by construction rather than by luck.
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 999
        const presented = [
            userMessage("m_user"),
            assistantTool("m_tool", CALL_J, "bash", { command: "npm test" }),
        ]
        state.outputAuthority.outputs.revisions[CALL_J] = {
            renderFrom: 0,
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
        }
        state.toolParameters.set(CALL_J, { tool: "bash", parameters: { command: "npm test" }, step: 0, tokenCount: 10 })
        const activeTable: any = buildManagementActiveView(state, presented as any, [CALL_J])
        assert.equal(activeTable.get(CALL_J).kind, "journal-prune", "FIXTURE GUARD: a spent stub")

        const census = censusComposition({
            messages: presented,
            activeTable,
            activeBlocks: new Map(),
            callbacks: [],
            managedRegionKeys: new Set<string>(),
            withheldRegionKeys: new Set<string>(),
        })
        const spine: any = buildObservationSpine({
            protection: LEGACY_MANAGED_PROTECTION,
            transformGeneration: state.transformGeneration,
            presented,
            census,
            activeTable,
            decision: decideObservationCounter(state),
        })
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        assert.equal(occ.reRefinementGrantRequired, false, "FIXTURE GUARD: the NEW arm is silent here")

        // `bash` is now IN the body list — the only change from the S=0 test above.
        const S = ["bash", "task", "write", "edit"]
        const cfg = makeConfig({ protectedTools: S, compressProtected: [] })

        // THE AMBIENT COLUMN: excluded on the form gate, before any grant relation is consulted.
        const column = bodyProtectedUnits(census.units, {
            enabled: { prune: true, distill: true },
            active: activeTable,
            regionActive: new Map(),
            protectedTools: S,
            ...LEGACY_MANAGED_PROTECTION,
            allPromoted: false,
            grants: new Set<string>(),
            regionGrants: new Set<string>(),
            toolNameFor: (id: string) => state.toolParameters?.get(id)?.tool,
        })
        assert.equal(column.units.size, 0, "the column counts NOTHING for a spent stub")
        assert.equal(column.unknown.size, 0, "and it is DECIDED, not undecidable")

        // THE ROW: now silent too. `bodyOperable` is false on both operations for this form.
        assert.deepEqual(occ.bodyOperable, { distill: false, prune: false }, "FIXTURE GUARD: inoperable")
        assert.equal(
            formatProtected(toolAuthority(occ, msg, state, cfg, ALL_ON), ALL_ON),
            null,
            "the row no longer claims a body protection the column does not count",
        )

        // THE CONTRAST THAT MUST SURVIVE: compress is NOT gated by body operability, because it
        // removes MESSAGES. A spent stub's containing message is still compressible, so a C-listed
        // spent stub still reports `compress` — silence would be the opposite over-correction.
        const cWithC = makeConfig({ protectedTools: S, compressProtected: ["bash"] })
        assert.equal(
            formatProtected(toolAuthority(occ, msg, state, cWithC, ALL_ON), ALL_ON),
            "protected: compress",
        )
    })

    it("CONSUMER ONLY: a REGION's form relation holds where its `task` name relation is configured away", () => {
        // SCOPE, stated because an audit found this test claiming more than it establishes: this
        // hand-constructs the occurrence and calls `regionAuthority` directly, so it pins the
        // CONSUMER arm and assumes the producer's output. Severing only the spine's region capture
        // left this green. The producer is driven in section J below, which is what kills that
        // mutation; this remains as the consumer-arm unit.
        //
        // Masked in the shipped default (`task` is in `protectedTools`), which is exactly why it
        // needs a test: the lists REPLACE rather than union at each config layer, so a
        // configuration without `task` silences the name arm while the grant is still required.
        const state: any = createSessionState()
        const cfg = makeConfig({ protectedTools: ["write", "edit"], compressProtected: [] })
        const base = { kind: "region", regionKey: "rk", grantKey: "region:2:mm", messageId: "m", channels: {}, total: 10, managed: 0, bodyOperable: { distill: true, prune: true }, messageOrdinal: 0, partOrdinal: 0 }
        const journal: any = { ...base, reRefinementGrantRequired: true }
        const raw: any = { ...base, reRefinementGrantRequired: false }

        assert.deepEqual([...regionAuthority(journal, state, cfg, ALL_ON).protectedOps], ["extract-distill", "prune"])
        assert.deepEqual(
            [...regionAuthority(raw, state, cfg, ALL_ON).protectedOps],
            [],
            "CONTROL: with `task` configured away a RAW region is genuinely unprotected",
        )

        state.promotedCallIds.add("region:2:mm")
        assert.deepEqual([...regionAuthority(journal, state, cfg, ALL_ON).protectedOps], [], "the grant releases it")
    })
})

// ============================================================================
// K. CP-ctx-060 ADDENDUM 2 - AN ARM MAY NOT CLAIM AN OPERATION THAT DOES NOT APPLY.
//
// TWO DEFECTS, ONE SHAPE: an authority arm claimed an operation without consulting the thing that
// governs whether that operation is available.
//   (a) the S-name arm claimed BODY operations without consulting OPERABILITY;
//   (b) the C-name arm claimed COMPRESS without consulting the live GRANT that compress honours.
//
// THE CONTRACT DECIDES (a) - it is not a design choice. CP-ctx-047 §5.3 line 679 and §4.3 line 487
// both scope the row's silence to "every enabled operation THAT APPLIES TO ITS FORM".
//
// SAMPLING. These tests move along three axes rather than one point each: FORM (ordinary-completed
// / write-completed / journal-body / journal-prune), the S and C lists, and ENABLED-OP
// configuration. The form axis matters most because `classifyOperation` diverges BY OPERATION for
// most raw forms, and the shipped S default is made of exactly those.
// ============================================================================

describe("CP-ctx-060 Addendum 2 - applicability and the live grant", () => {
    const CALL_K = "toolu_01ADDENDUM2"

    /** One occurrence, built through the production materializer, at a chosen tool and form. */
    function occurrenceFor(tool: string, input: any, revision?: any) {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 999
        const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_K, tool, input)]
        if (revision) {
            state.outputAuthority.outputs.revisions[CALL_K] = {
                renderFrom: 0,
                revisions: [{ representation: revision, commit: { kind: "legacy-unanchored" }, source: revision.kind === "prune" ? "prune" : "extract-distill" }],
            }
        }
        state.toolParameters.set(CALL_K, { tool, parameters: input, step: 0, tokenCount: 10 })
        const activeTable: any = buildManagementActiveView(state, presented as any, [CALL_K])
        const census = censusComposition({
            messages: presented, activeTable, activeBlocks: new Map(), callbacks: [],
            managedRegionKeys: new Set<string>(), withheldRegionKeys: new Set<string>(),
        })
        const spine: any = buildObservationSpine({
            protection: LEGACY_MANAGED_PROTECTION,
            transformGeneration: state.transformGeneration, presented, census, activeTable,
            decision: decideObservationCounter(state),
        })
        const occ = spine.occurrences.find((o: any) => o.kind === "tool")
        assert.ok(occ, "FIXTURE GUARD: the walk minted a tool occurrence")
        const msg = spine.messages.find((m: any) => m.messageId === occ.messageId)
        return { state, occ, msg, census, activeTable }
    }

    const columnFor = (f: any, S: string[]) =>
        bodyProtectedUnits(f.census.units, {
            enabled: { prune: true, distill: true }, active: f.activeTable, regionActive: new Map(),
            protectedTools: S, ...LEGACY_MANAGED_PROTECTION, allPromoted: false, grants: new Set<string>(), regionGrants: new Set<string>(),
            toolNameFor: (id: string) => f.state.toolParameters?.get(id)?.tool,
        })

    it("K-1 FORM AXIS, the ordinary-traffic case: a prune-only form reports `prune`, never extract-distill", () => {
        // THE CASE THAT MAKES THIS MORE THAN A SPENT-STUB CORNER. `write-completed` is prune-
        // supported (`full-part-removal`) and extract-distill REJECTED (`edit-write-invisible`) -
        // and `write` ships in the default S list, so this row is ordinary production traffic.
        const f = occurrenceFor("write", { filePath: "notes.txt", content: "hello" })
        assert.deepEqual(
            f.occ.bodyOperable,
            { distill: false, prune: true },
            "FIXTURE GUARD: prune-only. If this fires, the form assumption is wrong, not the arm",
        )
        const cfg = makeConfig({ protectedTools: ["write", "task"], compressProtected: [] })
        assert.equal(
            formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON), ALL_ON),
            "protected: prune",
            "extract-distill can never apply here, so claiming protection from it is an over-report",
        )
    })

    it("K-2 REGRESSION GUARD: applicability does NOT suppress Addendum 1's journal-body arm", () => {
        // The failure mode of fixing (a) carelessly: gating body ops on form could silence the very
        // arm Addendum 1 added. A journal body IS operable under both - merely grant-gated.
        const f = occurrenceFor("bash", { command: "x" }, { kind: "extract-distill", text: "REFINED" })
        assert.deepEqual(f.occ.bodyOperable, { distill: true, prune: true }, "FIXTURE GUARD: operable")
        assert.equal(f.occ.reRefinementGrantRequired, true, "FIXTURE GUARD: and grant-gated")
        const cfg = makeConfig({ protectedTools: ["task"], compressProtected: [] })
        assert.equal(
            formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON), ALL_ON),
            "protected: extract-distill/prune",
            "Addendum 1's arm must still fire in full",
        )
    })

    it("K-3 DEFECT (b) SYNC: promotion releases compress, and the row now says so", () => {
        const f = occurrenceFor("bash", { command: "x" })
        const cfg = makeConfig({ protectedTools: ["bash"], compressProtected: ["bash"] })

        assert.equal(
            formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON), ALL_ON),
            "protected: all",
            "S=1 and C=1 before promotion",
        )
        f.state.promotedCallIds.add(CALL_K)
        assert.equal(
            formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON), ALL_ON),
            null,
            "compress.ts:364-370 applies its C-name protection with a promotion override, so the " +
                "row must release compress too - it previously kept `protected: compress`",
        )
    })

    it("K-4 the FILE hold survives promotion, exactly as compress's own `hardHeldToolIds` does", () => {
        // The control for K-3: if the grant released everything, this would wrongly go silent.
        // compress checks hard holds BEFORE the grant, so a file hold must outlive promotion here.
        const f = occurrenceFor("read", { filePath: "/secrets/key.pem" })
        const cfg = makeConfig({ protectedTools: [], compressProtected: [], protectedFilePatterns: ["**/*.pem"] })
        f.state.promotedCallIds.add(CALL_K)
        assert.equal(
            formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, ALL_ON), ALL_ON),
            "protected: all (file)",
            "a file hold is never promotion-liftable",
        )
    })

    it("K-5 HOLD ARMS inherit applicability: a step-held spent stub reports compress ONLY", () => {
        // The arm the commissioning brief flagged as unchecked. A step hold calls `everyOp()`, so
        // before Addendum 2 it claimed both body operations for a form that supports neither.
        // Compress genuinely applies (it removes messages), so it survives - and the `(step)`
        // parenthetical rides it.
        const f = occurrenceFor("bash", { command: "x" }, { kind: "prune" })
        assert.deepEqual(f.occ.bodyOperable, { distill: false, prune: false }, "FIXTURE GUARD: spent")
        const held = { ...f.occ, step: 998 }
        const cfg = makeConfig({ protectedTools: ["bash"], compressProtected: [] })
        const auth = toolAuthority(held as any, f.msg, f.state, cfg, ALL_ON)
        assert.equal(auth.hold, "step", "the hold is still found")
        assert.equal(formatProtected(auth, ALL_ON), "protected: compress (step)")
    })

    it("K-6 ENABLED-OP AXIS: `all` stays relative to what is enabled, and body-only goes silent", () => {
        const f = occurrenceFor("bash", { command: "x" }, { kind: "prune" })
        const cfg = makeConfig({ protectedTools: ["bash"], compressProtected: ["bash"] })

        // Compress-only: the sole enabled op is the one that applies, so `all` is correct.
        const compressOnly: EnabledOps = { distill: false, prune: false, compress: true }
        assert.equal(formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, compressOnly), compressOnly), "protected: all")

        // Body-only on an inoperable form: nothing applies, so the row is silent.
        const bodyOnly: EnabledOps = { distill: true, prune: true, compress: false }
        assert.equal(formatProtected(toolAuthority(f.occ, f.msg, f.state, cfg, bodyOnly), bodyOnly), null)
    })

    it("K-7 ANTI-DRIFT: row and column agree on applicability across the form matrix", () => {
        // The guarantee Addendum 1 got from a shared predicate, asserted here as BEHAVIOUR across
        // four form points. Where no body operation applies, the column counts nothing and the row
        // claims nothing - with the tool S-protected in every case, so the NAME arm is always live
        // and only applicability can be what differs.
        const S = ["bash", "write", "task"]
        const cases: Array<{ name: string; f: any; operable: boolean }> = [
            { name: "raw ordinary-completed", f: occurrenceFor("bash", { command: "x" }), operable: true },
            { name: "raw write-completed", f: occurrenceFor("write", { filePath: "a.txt", content: "c" }), operable: true },
            { name: "journal-body", f: occurrenceFor("bash", { command: "x" }, { kind: "extract-distill", text: "R" }), operable: true },
            { name: "journal-prune stub", f: occurrenceFor("bash", { command: "x" }, { kind: "prune" }), operable: false },
        ]
        const cfg = makeConfig({ protectedTools: S, compressProtected: [] })
        for (const c of cases) {
            const counted = columnFor(c.f, S).units.size > 0
            const claimed = toolAuthority(c.f.occ, c.f.msg, c.f.state, cfg, ALL_ON).protectedOps.length > 0
            assert.equal(counted, c.operable, `${c.name}: column`)
            assert.equal(claimed, c.operable, `${c.name}: row must agree with the column`)
        }
    })

    it("K-8 DEFECT (b) REGION: promotion releases the region's compress anchor", () => {
        const state: any = createSessionState()
        const cfg = makeConfig({ protectedTools: [], compressProtected: ["task"] })
        const occ: any = { kind: "region", regionKey: "rk", grantKey: "region:2:mm", messageId: "m", channels: {}, total: 10, managed: 0, bodyOperable: { distill: true, prune: true }, reRefinementGrantRequired: false, messageOrdinal: 0, partOrdinal: 0 }

        assert.equal(formatProtected(regionAuthority(occ, state, cfg, ALL_ON), ALL_ON), "protected: compress")
        state.promotedCallIds.add("region:2:mm")
        assert.equal(
            formatProtected(regionAuthority(occ, state, cfg, ALL_ON), ALL_ON),
            null,
            "compress.ts:538-548 skips its C-name protection when the region grant holds",
        )
    })
})

// ============================================================================
// J. CP-ctx-060 ADDENDUM - THE ASYNC REGION PRODUCER, DRIVEN.
//
// WHY THIS EXISTS. An independent audit severed ONLY the spine's region capture branch - forcing
// `reRefinementGrantRequired: false` for every region while leaving the tool branch and both
// authority consumers intact - and all 3,989 tests stayed green. Section I's region test
// hand-constructs the occurrence and calls `regionAuthority` directly, so it validates the consumer
// while ASSUMING the producer's output: the project's own guide entry #11, "DRIVE THE PRODUCER, NOT
// A HAND-WRITTEN INPUT."
//
// So this section walks a REAL classified callback envelope through `censusComposition` and
// `buildObservationSpine`, and asserts the flag the spine froze. The region-capture mutation dies
// on I-J2.
// ============================================================================

describe("CP-ctx-060 addendum §5.3 - the async region form travels from the real producer", () => {
    const HERE = dirname(fileURLToPath(import.meta.url))
    const ENVELOPES = JSON.parse(
        readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
    )
    const CHILD: string = ENVELOPES.childSessionId
    const REGION_KEY = "region-key-rows"
    const REGION_TAG = "task_result"
    const GRANT_KEY = "region:5:m_cb:6:m_cb_p:task_result"

    const envelopeText = (name: string): string => {
        const found = ENVELOPES.cases.find((c: any) => c.name === name)
        assert.ok(found, `fixture case "${name}" is missing`)
        return found.text
    }

    const callbackMessage = (id: string, text: string): any => ({
        info: { id, sessionID: SES, role: "user", time: { created: 100 } },
        parts: [{ id: `${id}_p`, type: "text", synthetic: true, text, messageID: id, sessionID: SES }],
    })

    const VERDICT: any = {
        messageId: "m_cb",
        partId: "m_cb_p",
        regionKey: REGION_KEY,
        regionTag: REGION_TAG,
        childSessionId: CHILD,
        state: "completed",
    }

    /** Drive the real census + spine over a genuine callback envelope. */
    function regionSpine(regionActive: Map<string, any> | undefined) {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        state.currentStep = 999
        const presented = [
            userMessage("m_user"),
            callbackMessage("m_cb", envelopeText("completed.evidence_line")),
        ]
        const census = censusComposition({
            messages: presented,
            activeTable: new Map(),
            activeBlocks: new Map(),
            callbacks: [VERDICT],
            managedRegionKeys: new Set<string>([REGION_KEY]),
            withheldRegionKeys: new Set<string>(),
        })
        const spine: any = buildObservationSpine({
            protection: LEGACY_MANAGED_PROTECTION,
            transformGeneration: state.transformGeneration,
            presented,
            census,
            activeTable: new Map(),
            regionActive,
            decision: decideObservationCounter(state),
            regionGrantKeys: new Map([[REGION_KEY, GRANT_KEY]]),
            regionTags: new Map([[REGION_KEY, REGION_TAG]]),
        })
        assert.equal(spine.kind, "available", "FIXTURE GUARD: census complete and counter resolved")
        const regions = spine.occurrences.filter((o: any) => o.kind === "region")
        assert.equal(
            regions.length,
            1,
            "FIXTURE GUARD: the walk minted EXACTLY ONE region occurrence. A mismatched envelope " +
                "is reported as unattributed rather than as a region, which would leave every " +
                "assertion below vacuously true",
        )
        assert.equal(regions[0].regionKey, REGION_KEY, "FIXTURE GUARD: and it carries the expected key")
        return { state, spine, occ: regions[0] }
    }

    // `journal-prune` carries no `body` in the real union (`async-task-return.ts`), so the shape is
    // per-kind rather than one literal with a spare field — a fixture that hands an inoperable form
    // a body would be asserting against a shape the producer never emits.
    const asRegion = (kind: string): Map<string, any> =>
        new Map([
            [
                REGION_KEY,
                (kind === "journal-prune"
                    ? { kind, canonicalPartText: "x" }
                    : { kind, body: "a region body of some length", canonicalPartText: "x" }) as any,
            ],
        ])

    it("I-J1 FIXTURE GUARD: a real envelope produces one region, and a RAW form freezes false", () => {
        const f = regionSpine(asRegion("raw"))
        assert.equal(f.occ.reRefinementGrantRequired, false)
        assert.ok(f.occ.managed > 0, "and it IS managed mass, so `managed` cannot be the signal")
    })

    it("I-J2 a known `journal-body` region freezes TRUE and the row states it", () => {
        // THE DISCRIMINATOR. Severing the spine's region capture makes this false and this test
        // fails; nothing else in the suite observed that path.
        const f = regionSpine(asRegion("journal-body"))
        assert.equal(f.occ.reRefinementGrantRequired, true, "the producer froze the FORM")

        const cfg = makeConfig({ protectedTools: ["write", "edit"], compressProtected: [] })
        assert.equal(
            cfg.tools.settings.protectedTools.includes("task"),
            false,
            "FIXTURE GUARD: the NAME arm is silent, so only the FORM can speak here",
        )
        const auth = regionAuthority(f.occ, f.state, cfg, ALL_ON)
        assert.equal(formatProtected(auth, ALL_ON), "protected: extract-distill/prune")
    })

    it("I-J3 CONFUSABLE CONTROL: the same envelope with a RAW form states eligibility", () => {
        const f = regionSpine(asRegion("raw"))
        const cfg = makeConfig({ protectedTools: ["write", "edit"], compressProtected: [] })
        assert.equal(formatProtected(regionAuthority(f.occ, f.state, cfg, ALL_ON), ALL_ON), null)
    })

    it("I-J4 the live grant flips authority WITHOUT rebuilding the spine", () => {
        // §4.4's frozen-fact / live-grant split, on the region side: one captured occurrence,
        // two answers, because the grant is read at page time and the form is not.
        const f = regionSpine(asRegion("journal-body"))
        const cfg = makeConfig({ protectedTools: ["write", "edit"], compressProtected: [] })

        assert.deepEqual(
            [...regionAuthority(f.occ, f.state, cfg, ALL_ON).protectedOps],
            ["extract-distill", "prune"],
        )
        f.state.promotedCallIds.add(GRANT_KEY)
        assert.deepEqual(
            [...regionAuthority(f.occ, f.state, cfg, ALL_ON).protectedOps],
            [],
            "the SAME frozen occurrence is now eligible - authority was never frozen into the spine",
        )
    })

    it("I-J5 ACCEPTED DEFAULT: absent region evidence renders no `protected:` field", () => {
        // NOT a parity claim with §5.2's `unknown`, and not a "safe direction" - the row grammar
        // has no unknown channel, and `system.md:17` reads an absent field as eligible. This pins
        // the ACCEPTED DEFAULT under the user's 2026-09-15 ruling: build no mechanism, let a body
        // tool's own rejection surface the problem if this state is ever reached.
        //
        // Reachability, established: the only production path is a `client.session.messages`
        // failure (`hooks.ts:2207-2226`), which logs `Async region list evidence unavailable` and
        // has ZERO occurrences across 6,369 debug log files spanning 2026-06-11..2026-09-16.
        const f = regionSpine(undefined)
        assert.equal(f.occ.reRefinementGrantRequired, false, "no evidence, so no form fact")

        const cfg = makeConfig({ protectedTools: ["write", "edit"], compressProtected: [] })
        assert.equal(formatProtected(regionAuthority(f.occ, f.state, cfg, ALL_ON), ALL_ON), null)

        // CONTROL: under the SHIPPED default (`task` ∈ S) the name arm still protects it, which is
        // why this direction is masked in production rather than live.
        const shipped = makeConfig({ protectedTools: ["task", "write", "edit"], compressProtected: [] })
        assert.equal(
            formatProtected(regionAuthority(f.occ, f.state, shipped, ALL_ON), ALL_ON),
            "protected: extract-distill/prune",
        )
    })

    it("I-J6 APPLICABILITY, the REGION half — an inoperable region reports compress ONLY", () => {
        // S-2, from the Addendum 2 audit. Deleting the region applicability gate killed **0 of
        // 4,003 tests**: `asRegion` only ever produced `raw` and `journal-body`, both `{true,true}`,
        // so no test anywhere gave a region an inoperable form. Section J was genuinely
        // producer-driven for `reRefinementGrantRequired` and could not cover applicability — the
        // sampling-frame lesson (SAMS #12) one addendum after it was written down. This is that
        // test, and it must die under the region-gate mutation.
        const spent = regionSpine(asRegion("journal-prune"))
        assert.deepEqual(
            spent.occ.bodyOperable,
            { distill: false, prune: false },
            "FIXTURE GUARD: the producer really froze an inoperable form",
        )

        // Shipped defaults — `task` is in BOTH S and C, so the name arm is live on both axes.
        const cfg = makeConfig({ protectedTools: ["task"], compressProtected: ["task"] })
        assert.equal(
            formatProtected(regionAuthority(spent.occ, spent.state, cfg, ALL_ON), ALL_ON),
            "protected: compress",
            "the task-NAME arm must not claim body operations for a form that supports neither",
        )

        // CONTROL: same config, same producer, OPERABLE form — the name arm still claims both, so
        // the assertion above cannot pass merely because the region arm went inert.
        const live = regionSpine(asRegion("journal-body"))
        assert.deepEqual(live.occ.bodyOperable, { distill: true, prune: true }, "FIXTURE GUARD: operable")
        assert.equal(
            formatProtected(regionAuthority(live.occ, live.state, cfg, ALL_ON), ALL_ON),
            "protected: all",
        )
    })
})
