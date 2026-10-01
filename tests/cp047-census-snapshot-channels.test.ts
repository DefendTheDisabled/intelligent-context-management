/**
 * CP-ctx-047 §2.2-§2.4 - the snapshot-dependent channels: `block-carrier`, `callback-envelope`
 * and `callback-region`. These close §10.2 confusable rows 8, 9 and the second half of row 4.
 *
 * THE ASSERTIONS ARE STRUCTURAL, NOT ARITHMETIC, AND THAT IS DELIBERATE. Asserting that the region
 * interior is some particular length would compute the expectation with the same matcher the
 * subject uses, so a wrong split and its expectation would move together. What cannot move together
 * is the PARTITION: the envelope spans plus the region span must reconstruct the part's presented
 * text exactly once, in order. That is the same invariant the `tool-input-framing` control pins,
 * applied to the other place characters can be silently misattributed.
 *
 * THE TRAP THIS FILE IS BUILT AGAINST. A classified verdict carries `bodyStart`/`bodyEnd` from the
 * PRE-management parse, and those offsets are stale the moment the region is replaced or withheld.
 * Spans must therefore be re-derived from the PRESENTED text. The `managed` and `withheld` scenes
 * below deliberately carry different interior lengths from the raw one, so an implementation that
 * trusted recorded offsets would attribute the wrong characters and fail the reconstruction.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import {
    censusComposition,
    baseColumnChars,
    managedOverlayChars,
    type CallbackVerdict,
} from "../lib/messages/context-observation.js"
import { matchCallbackEnvelope } from "../lib/messages/async-task-return.js"
import { generateStableId } from "../lib/messages/utils.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const SES = "ses_snapshot_channels"
const REGION_KEY = "region-key-1"

const envelope = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing`)
    return found.text
}

/** Rebuild a callback envelope around a DIFFERENT body, so interior length varies by scene. */
function envelopeWithBody(base: string, body: string): string {
    const span = matchCallbackEnvelope(base, CHILD, "completed")
    assert.ok(span, "fixture premise: the base envelope must itself match")
    return base.slice(0, span!.bodyStart) + body + base.slice(span!.bodyEnd)
}

const RAW_ENVELOPE = envelope("completed.evidence_line")
const MANAGED_ENVELOPE = envelopeWithBody(RAW_ENVELOPE, "[extract-distill replacement]")
const WITHHELD_ENVELOPE = envelopeWithBody(RAW_ENVELOPE, "[output withheld to keep the request sendable]")

const callbackMessage = (id: string, text: string): any => ({
    info: { id, sessionID: SES, role: "user", time: { created: 100 } },
    parts: [{ id: `${id}_p`, type: "text", synthetic: true, text, messageID: id, sessionID: SES }],
})

const verdictFor = (id: string): CallbackVerdict => ({
    messageId: id,
    partId: `${id}_p`,
    regionKey: REGION_KEY,
    // The census does not read the tag - it rides the verdict so the ADAPTER can convert between
    // the census key domain and `regionGrantKey`'s. Carried here to keep this fixture a shape a
    // real producer can emit.
    regionTag: "task_result",
    childSessionId: CHILD,
    state: "completed",
})

/** A complete walk: every snapshot input supplied, so `incomplete` can empty. */
const walkComplete = (messages: any[], opts: any = {}) =>
    censusComposition({
        messages,
        activeBlocks: opts.activeBlocks ?? new Map(),
        callbacks: opts.callbacks ?? [],
        managedRegionKeys: opts.managedRegionKeys,
        withheldRegionKeys: opts.withheldRegionKeys,
    })

const chan = (r: any, c: string) => r.units.filter((u: any) => c === "prose" ? ["user-text", "assistant-text", "reasoning"].includes(u.channel) : u.channel === c)

// ===============================================================================================
// Row 8 - retained envelope vs. managed region interior
// ===============================================================================================

describe("CP-ctx-047 §10.2 row 8: envelope not managed, interior managed", () => {
    it("the envelope and the interior partition the presented text exactly once", () => {
        const msg = callbackMessage("cb1", MANAGED_ENVELOPE)
        const r = walkComplete([msg], {
            callbacks: [verdictFor("cb1")],
            managedRegionKeys: new Set([REGION_KEY]),
        })
        const spans = r.units.filter((u: any) => u.owner.regionKey === REGION_KEY)
        assert.equal(
            spans.map((u: any) => u.text).join(""),
            MANAGED_ENVELOPE,
            "envelope prefix + interior + suffix must BE the part text, in order and once",
        )
        assert.equal(chan(r, "prose").length, 0, "a classified callback part is never also prose")
    })

    it("only the interior is managed; the retained envelope never is", () => {
        const r = walkComplete([callbackMessage("cb1", MANAGED_ENVELOPE)], {
            callbacks: [verdictFor("cb1")],
            managedRegionKeys: new Set([REGION_KEY]),
        })
        assert.ok(chan(r, "callback-envelope").length > 0, "premise: the envelope has framing spans")
        assert.ok(
            chan(r, "callback-envelope").every((u: any) => u.managed === false),
            "a RETAINED envelope is not managed (§2.4) - only its interior can be",
        )
        assert.deepEqual(
            chan(r, "callback-region").map((u: any) => u.managed),
            [true],
            "the transformed interior is the managed unit",
        )
        // Both land in `regions`; the overlay is an of-which over the same units.
        const base = baseColumnChars(r.units)
        const overlay = managedOverlayChars(r.units)
        assert.ok(overlay.regions > 0 && overlay.regions < base.regions, "of-which, never additive")
    })

    it("NEGATIVE CONTROL: an untransformed region is not managed at all", () => {
        const r = walkComplete([callbackMessage("cb1", RAW_ENVELOPE)], {
            callbacks: [verdictFor("cb1")],
            managedRegionKeys: new Set(),
        })
        assert.equal(managedOverlayChars(r.units).regions, 0)
        assert.ok(baseColumnChars(r.units).regions > 0, "but its mass is still counted")
    })
})

// ===============================================================================================
// Row 9 - withheld body vs. genuinely managed body (both "not raw")
// ===============================================================================================

describe("CP-ctx-047 §10.2 row 9: a withheld notice is valued once and is NOT managed", () => {
    it("withheld and managed read alike as `not raw` and must diverge", () => {
        const withheld = walkComplete([callbackMessage("cb1", WITHHELD_ENVELOPE)], {
            callbacks: [verdictFor("cb1")],
            withheldRegionKeys: new Set([REGION_KEY]),
        })
        const managed = walkComplete([callbackMessage("cb1", MANAGED_ENVELOPE)], {
            callbacks: [verdictFor("cb1")],
            managedRegionKeys: new Set([REGION_KEY]),
        })

        assert.equal(
            chan(withheld, "callback-region").length,
            1,
            "the presented notice is valued ONCE, in its owning body channel",
        )
        assert.equal(managedOverlayChars(withheld.units).regions, 0, "withholding is transport, not refinement")
        assert.ok(managedOverlayChars(managed.units).regions > 0, "a real transformation IS managed")
        assert.ok(
            baseColumnChars(withheld.units).regions > 0,
            "the notice still occupies the window and is counted",
        )
    })

    it("withholding wins even when a caller also claims the region is managed", () => {
        const r = walkComplete([callbackMessage("cb1", WITHHELD_ENVELOPE)], {
            callbacks: [verdictFor("cb1")],
            managedRegionKeys: new Set([REGION_KEY]),
            withheldRegionKeys: new Set([REGION_KEY]),
        })
        assert.equal(
            managedOverlayChars(r.units).regions,
            0,
            "enforced by the census rather than trusted to the caller",
        )
    })
})

// ===============================================================================================
// Row 4b - certified spans vs. lookalikes
// ===============================================================================================

describe("CP-ctx-047 §10.2 row 4b: own each certified span once, promote no lookalike", () => {
    const summary = { blockId: 3, anchorMessageId: "anchor-msg", summary: "THE CERTIFIED SUMMARY" }
    const carrierId = generateStableId("msg_icm_summary", summary.anchorMessageId)
    const carrierPartId = generateStableId("prt_icm_summary", summary.anchorMessageId)
    const carrier = (over: any = {}): any => ({
        info: { id: carrierId, sessionID: SES, role: "user", time: { created: 1 }, ...over.info },
        parts: over.parts ?? [
            { id: carrierPartId, type: "text", synthetic: true, text: summary.summary },
        ],
    })

    it("a genuine carrier is ONE block unit and no prose", () => {
        const r = walkComplete([carrier()], { activeBlocks: new Map([[3, summary]]) })
        assert.equal(chan(r, "block-carrier").length, 1)
        assert.equal(chan(r, "prose").length, 0, "the carrier's text is never re-emitted as prose")
        assert.equal(baseColumnChars(r.units).blocks, summary.summary.length)
        assert.equal(chan(r, "block-carrier")[0].managed, true, "carriers are managed by construction")
    })

    it("tag-shaped prose acquires NO region identity without a positive classification", () => {
        // The same bytes as a real callback, but no verdict names it.
        const r = walkComplete([callbackMessage("looks_like", RAW_ENVELOPE)], { callbacks: [] })
        assert.equal(chan(r, "callback-region").length, 0, "no region without host evidence")
        assert.equal(chan(r, "callback-envelope").length, 0)
        assert.deepEqual(chan(r, "prose").length, 1, "it is ordinary typed prose")
        assert.equal(
            chan(r, "prose")[0].owner.regionKey,
            undefined,
            "and it offers no region ref - a lookalike is never promoted into addressability",
        )
    })

    it("a carrier that occupies the ID but MISMATCHES is disclosed, never counted as blocks", () => {
        const cases: Array<[string, any]> = [
            ["wrong role", carrier({ info: { role: "assistant" } })],
            ["not synthetic", carrier({ parts: [{ id: carrierPartId, type: "text", text: summary.summary }] })],
            ["text differs", carrier({ parts: [{ id: carrierPartId, type: "text", synthetic: true, text: "OTHER" }] })],
            ["part id differs", carrier({ parts: [{ id: "prt_wrong", type: "text", synthetic: true, text: summary.summary }] })],
            ["extra part", carrier({ parts: [{ id: carrierPartId, type: "text", synthetic: true, text: summary.summary }, { id: "x", type: "text", text: "EXTRA" }] })],
        ]
        for (const [name, message] of cases) {
            const r = walkComplete([message], { activeBlocks: new Map([[3, summary]]) })
            assert.equal(baseColumnChars(r.units).blocks, 0, `${name}: never counted as blocks`)
            assert.equal(chan(r, "prose").length, 0, `${name}: and never re-attributed to prose`)
            assert.equal(r.unattributed.length, 1, `${name}: it is disclosed`)
        }
    })

    it("a failed envelope match is disclosed, not re-attributed to prose", () => {
        const r = walkComplete([callbackMessage("cb1", "NOT AN ENVELOPE AT ALL")], {
            callbacks: [verdictFor("cb1")],
        })
        assert.equal(chan(r, "prose").length, 0, "the bytes do not move to another class on failure")
        assert.equal(r.unattributed.length, 1)
        assert.match(r.unattributed[0]!.cause, /envelope did not match/)
    })
})

// ===============================================================================================
// The render guard, now that `incomplete` can genuinely empty
// ===============================================================================================

describe("CP-ctx-047 §2.6: the render guard still discriminates once the set can empty", () => {
    it("supplying every snapshot input EMPTIES `incomplete`", () => {
        const r = walkComplete([callbackMessage("cb1", RAW_ENVELOPE)], { callbacks: [verdictFor("cb1")] })
        assert.deepEqual([...r.incomplete], [], "a complete walk permits rendering")
    })

    it("NEGATIVE: omitting an input still withholds - the guard has not disappeared", () => {
        const noBlocks = censusComposition({ messages: [], callbacks: [] })
        const noCallbacks = censusComposition({ messages: [], activeBlocks: new Map() })
        assert.deepEqual([...noBlocks.incomplete], ["block-carrier"])
        assert.deepEqual([...noCallbacks.incomplete].sort(), ["callback-envelope", "callback-region"])
    })

    it("an EMPTY input is a known zero, not an unavailable class", () => {
        // The distinction §2.6 draws: "walked, none found" is `—`; "not walked" is unavailable.
        const r = walkComplete([{ info: { id: "m1", role: "assistant" }, parts: [{ id: "p", type: "text", text: "HI" }] }])
        assert.deepEqual([...r.incomplete], [])
        assert.equal(baseColumnChars(r.units).blocks, 0, "a real zero")
        assert.equal(baseColumnChars(r.units).regions, 0)
    })
})
