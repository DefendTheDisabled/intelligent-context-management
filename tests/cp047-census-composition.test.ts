/**
 * CP-ctx-047 §2.2-§2.4 - the unit census, composition half.
 *
 * THE ACCEPTANCE TEST IS §10.2's CONFUSABLE PAIRS, not coverage. Each pair reads alike to a naive
 * implementation and must return OPPOSITE results; a census that passes coverage assertions and
 * collapses a pair is not built. The pairs this file covers are the ones COMPOSITION owns. The
 * rest of §10.2's table tests other surfaces - see the note at the foot of this file, which is a
 * finding about the table rather than a gap in this file.
 *
 * THE PARTITION CONTROL IS FIRST because it is the invariant that fails SILENTLY. Every figure the
 * map ever renders for `tools` is a sum over these spans, so a partition that drops or
 * double-counts a framing character produces totals that look entirely plausible and are wrong by
 * an amount nobody can see. Coverage tests cannot catch it; only reconstruction can.
 *
 * ON MINIMAL `ActiveOutput` FIXTURES. The census reads exactly two things off a representation:
 * `kind`, and `questionInput` on the one kind that carries it. Test 0 asserts that dependency
 * directly, which is what makes the small literals below legitimate fixtures rather than casts
 * that dodge the real type - if the census ever starts reading more, that test fails first and
 * says so.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    partitionToolInput,
    censusComposition,
    baseColumnChars,
    managedOverlayChars,
} from "../lib/messages/context-observation.js"
import type { ActiveRepresentationTable } from "../lib/state/types.js"

const SES = "ses_census_composition"

/**
 * The census reads `kind`, `questionInput`, and - for `journal-prune` - `representation`; test 0
 * pins that. AUDIT B2 corrected this: the helper's cast lets a fixture omit `representation`, which
 * the type marks REQUIRED and `materializeActiveOutput` always sets (`active-representation.ts:573`,
 * its single construction site). A repr-less `journal-prune` is therefore unreachable in production
 * and is a fixture artifact, not a shape the predicate must tolerate.
 */
const table = (entries: Record<string, any>): ActiveRepresentationTable =>
    new Map(Object.entries(entries)) as unknown as ActiveRepresentationTable

const toolPart = (callID: string, input: unknown, output?: string, error?: string): any => ({
    type: "tool",
    id: `prt_${callID}`,
    callID,
    tool: "read",
    messageID: "a1",
    sessionID: SES,
    state: {
        status: error === undefined ? "completed" : "error",
        ...(input === undefined ? {} : { input }),
        ...(output === undefined ? {} : { output }),
        ...(error === undefined ? {} : { error }),
    },
})

const assistant = (id: string, parts: any[]): any => ({
    info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
    parts,
})

const walk = (parts: any[], active?: ActiveRepresentationTable) =>
    censusComposition({ messages: [assistant("a1", parts)], activeTable: active })

/** Units for one call id, by channel. */
const byChannel = (units: readonly any[], channel: string) =>
    units.filter((u) => channel === "prose" ? ["user-text", "assistant-text", "reasoning"].includes(u.channel) : u.channel === channel)

// ===============================================================================================
// 0. What the census actually depends on
// ===============================================================================================

describe("CP-ctx-047 §2.4: the managed predicate reads `kind`, `questionInput` and the prune REPRESENTATION", () => {
    it("a journal-prune is answered per representation, not per kind", () => {
        const parts = [toolPart("c1", { a: 1 }, "RESULT BODY")]
        const stub = walk(
            parts,
            table({
                c1: {
                    kind: "journal-prune",
                    representation: { kind: "ordinary-stub", form: "ordinary-completed", text: "RESULT BODY" },
                },
            }),
        )
        const scrub = walk(
            parts,
            table({
                c1: {
                    kind: "journal-prune",
                    representation: {
                        kind: "question-input-scrub",
                        form: "question-completed",
                        retained: "host-output",
                    },
                },
            }),
        )
        const raw = walk(parts, table({ c1: { kind: "raw-terminal" } }))
        assert.equal(
            byChannel(stub.units, "tool-result")[0].managed,
            true,
            "the ordinary-stub REPLACED the result, so the result is managed",
        )
        assert.equal(
            byChannel(scrub.units, "tool-result")[0].managed,
            false,
            "AUDIT B2: a scrub RETAINED the host answer - `retained` says so in the type - so " +
                "marking it managed reported an untouched answer as ICM-managed mass",
        )
        assert.equal(
            byChannel(raw.units, "tool-result")[0].managed,
            false,
            "raw-terminal is the untransformed body - the CP's prose never named this union, and " +
                "this is the mapping that closes it",
        )
    })
})

// ===============================================================================================
// 1. THE PARTITION CONTROL (§2.2) - every character exactly once
// ===============================================================================================

describe("CP-ctx-047 §2.2: the tool-input partition covers its serialization exactly once", () => {
    const inputs: Array<[string, unknown]> = [
        ["flat object", { a: 1, b: "x" }],
        ["nested value stays whole", { outer: { inner: [1, 2, 3] }, tail: true }],
        ["keys needing escapes", { 'a"quote': 1, "back\\slash": 2, "new\nline": 3 }],
        ["unicode key and value", { "ключ": "значение", emoji: "🙂" }],
        ["empty object", {}],
        ["value containing braces and commas", { s: '{"not":"structure"},' }],
        ["null and false members", { n: null, f: false, z: 0 }],
        ["array input", [1, 2, 3]],
        ["string input", "just a string"],
    ]

    for (const [name, value] of inputs) {
        it(`reconstructs exactly: ${name}`, () => {
            const spans = partitionToolInput(value)
            assert.ok(spans, `${name} must be supported`)
            const expected = JSON.stringify(value)
            assert.equal(
                spans!.map((s) => s.text).join(""),
                expected,
                "the joined spans must BE the serialization - character for character, in order",
            )
            // Disjointness is implied by reconstruction only if no span is empty: an empty span
            // could hide a dropped character behind an accidental match elsewhere.
            for (const s of spans!) assert.ok(s.text.length > 0, "no empty span")
        })
    }

    it("value spans carry the member serializations; framing carries the structure", () => {
        const spans = partitionToolInput({ a: 1, b: "x" })!
        const values = spans.filter((s) => s.kind === "value")
        assert.deepEqual(
            values.map((v) => [v.key, v.text]),
            [
                ["a", "1"],
                ["b", '"x"'],
            ],
            "each top-level member's COMPLETE serialized value, keyed",
        )
        assert.deepEqual(
            spans.filter((s) => s.kind === "framing").map((f) => f.text),
            ['{"a":', ',"b":', "}"],
            "braces, keys, colons and commas - the contiguous spans BETWEEN values",
        )
    })

    it("a nested object is ONE value span, not a recursive partition", () => {
        const spans = partitionToolInput({ outer: { deep: { deeper: 1 } } })!
        const values = spans.filter((s) => s.kind === "value")
        assert.equal(values.length, 1, "top-level members only (§2.2)")
        assert.equal(values[0]!.text, '{"deep":{"deeper":1}}')
    })

    it("unsupported serialization is DISCLOSED as null, never guessed", () => {
        const cyclic: any = { a: 1 }
        cyclic.self = cyclic
        assert.equal(partitionToolInput(cyclic), null, "a cycle cannot serialize - return null")
        assert.equal(partitionToolInput(undefined), null)
        // An object with its OWN `toJSON` is the real divergence case, and the reason the
        // reconstruction guard is load-bearing rather than decoration. `JSON.stringify` hands the
        // WHOLE object to `toJSON` and serializes the result, while any per-member rebuild walks
        // keys it should never have seen. This input serializes to `"REPLACED"` and rebuilds to
        // `{"a":1}`, so the partition must DISCLOSE it rather than emit spans that disagree with
        // the serialization every other consumer sees.
        const ownToJson = { toJSON: () => "REPLACED", a: 1 }
        assert.notEqual(
            JSON.stringify(ownToJson),
            JSON.stringify({ a: 1 }),
            "fixture premise: this input must actually diverge from a per-member rebuild",
        )
        assert.equal(
            partitionToolInput(ownToJson),
            null,
            "divergence is disclosed as unsupported - deleting the reconstruction guard makes " +
                "this return spans that silently disagree with the real serialization",
        )
    })

    it("an unsupported input is surfaced as unattributed, not counted as tool mass", () => {
        const cyclic: any = { a: 1 }
        cyclic.self = cyclic
        const result = walk([toolPart("c1", cyclic, "BODY")])
        assert.equal(result.unattributed.length, 1, "the input must be disclosed")
        assert.match(result.unattributed[0]!.cause, /unsupported/)
        assert.equal(
            byChannel(result.units, "tool-input").length,
            0,
            "no invented input units for an input the walk could not partition",
        )
        assert.equal(
            byChannel(result.units, "tool-result").length,
            1,
            "the result is independently observable and still counts",
        )
    })
})

// ===============================================================================================
// 2. §10.2 CONFUSABLE PAIRS that composition owns
// ===============================================================================================

describe("CP-ctx-047 §10.2: confusable pairs - composition", () => {
    it("PAIR: 20K Task input beside a 10-token pruned stub", () => {
        const big = "DELEGATION PROMPT ".repeat(1200)
        const stub = "[pruned]"
        const parts = [toolPart("c1", { description: "review", prompt: big }, stub)]
        const result = walk(
            parts,
            table({
                c1: {
                    kind: "journal-prune",
                    representation: { kind: "ordinary-stub", form: "ordinary-completed", text: stub },
                },
            }),
        )

        const base = baseColumnChars(result.units)
        const overlay = managedOverlayChars(result.units)

        // FIXTURE GUARD: the premise is that this is ONE occurrence carrying both.
        const callIds = new Set(result.units.map((u) => u.owner.callId))
        assert.deepEqual([...callIds], ["c1"], "one occurrence, both channels")

        assert.ok(base.tools > big.length, "the raw input mass is counted in `tools`")
        assert.equal(
            overlay.tools,
            stub.length,
            "the managed contribution is the STUB ONLY - an unchanged input contributes nothing " +
                "to the overlay even when its sibling result was pruned (§2.4)",
        )
        assert.ok(
            overlay.tools < base.tools / 100,
            "the two figures must not be confusable: they differ by orders of magnitude",
        )
    })

    it("PAIR: same input object before/after a question scrub", () => {
        const before = { questions: "THE ORIGINAL QUESTION TEXT", other: "UNTOUCHED" }
        const after = { questions: "[scrubbed]", other: "UNTOUCHED" }

        const rawWalk = walk(
            [toolPart("q1", before, "ANSWER")],
            table({ q1: { kind: "legacy-opaque-question", questionInput: "raw" } }),
        )
        const scrubWalk = walk(
            [toolPart("q1", after, "ANSWER")],
            table({ q1: { kind: "legacy-opaque-question", questionInput: "scrubbed" } }),
        )

        const framing = (r: any) =>
            byChannel(r.units, "tool-input-framing").map((u: any) => u.text)
        assert.deepEqual(
            framing(scrubWalk),
            framing(rawWalk),
            "unchanged framing keeps IDENTICAL diagnostic segmentation across the transformation",
        )

        const managedInputs = byChannel(scrubWalk.units, "tool-input").filter((u: any) => u.managed)
        assert.deepEqual(
            managedInputs.map((u: any) => u.inputKey),
            ["questions"],
            "an input transformation marks ONLY the value units it actually replaces - not keys, " +
                "not punctuation, not the untouched `other` value (§2.2)",
        )
        assert.equal(
            byChannel(rawWalk.units, "tool-input").filter((u: any) => u.managed).length,
            0,
            "negative control: nothing is managed before the scrub",
        )
        assert.ok(
            byChannel(scrubWalk.units, "tool-input-framing").every((u: any) => !u.managed),
            "framing is never managed",
        )
    })

    it("PAIR: question-input scrub vs. ordinary result prune - different channels", () => {
        const scrub = walk(
            [toolPart("q1", { questions: "[scrubbed]" }, "ANSWER")],
            table({ q1: { kind: "legacy-opaque-question", questionInput: "scrubbed" } }),
        )
        const prune = walk(
            [toolPart("p1", { filePath: "/f" }, "[pruned]")],
            table({
                p1: {
                    kind: "journal-prune",
                    representation: { kind: "ordinary-stub", form: "ordinary-completed", text: "[pruned]" },
                },
            }),
        )

        const channelsOf = (r: any) =>
            [...new Set(r.units.filter((u: any) => u.managed).map((u: any) => u.channel))].sort()

        assert.deepEqual(channelsOf(scrub), ["tool-input"], "a scrub transforms an INPUT member")
        assert.deepEqual(channelsOf(prune), ["tool-result"], "a prune transforms the RESULT")
        assert.notDeepEqual(
            channelsOf(scrub),
            channelsOf(prune),
            'both read as "managed" to a naive implementation; the CHANNEL is what differs',
        )
    })

    it("PAIR: whole-part removal vs. body-only prune", () => {
        const removed = walk(
            [toolPart("r1", { filePath: "/f" }, "BODY THAT IS GONE")],
            table({ r1: { kind: "journal-part-removed" } }),
        )
        const pruned = walk(
            [toolPart("r1", { filePath: "/f" }, "[pruned]")],
            table({
                r1: {
                    kind: "journal-prune",
                    representation: { kind: "ordinary-stub", form: "ordinary-completed", text: "[pruned]" },
                },
            }),
        )

        assert.equal(removed.units.length, 0, "a removed part has NO current units at all")
        assert.equal(baseColumnChars(removed.units).tools, 0, "zero base")
        assert.equal(managedOverlayChars(removed.units).tools, 0, "and zero managed - the map " +
            "reports CURRENT mass, never historical mass (§2.4)")

        assert.ok(pruned.units.length > 0, "positive control: a body-only prune still contributes")
        assert.ok(managedOverlayChars(pruned.units).tools > 0, "its result unit is managed")
    })

    it("PAIR: reasoning part vs. ordinary text part - both counted, distinct B2 columns", () => {
        const result = walk([
            { type: "text", id: "t1", text: "ORDINARY ASSISTANT TEXT" },
            { type: "reasoning", id: "t2", text: "REASONING CONTENT" },
        ])
        const prose = byChannel(result.units, "prose")
        assert.equal(prose.length, 2, "reasoning is counted, not skipped")
        assert.deepEqual(
            prose.map((u: any) => u.owner.partId),
            ["t1", "t2"],
            "each uses its REAL part identity and whole span",
        )
        assert.deepEqual(prose.map((u: any) => u.channel), ["assistant-text", "reasoning"])
        const columns = baseColumnChars(result.units)
        assert.equal(columns.assistant, "ORDINARY ASSISTANT TEXT".length)
        assert.equal(columns.reasoning, "REASONING CONTENT".length)
        assert.equal(columns.user, 0)
        assert.equal(columns.assistant + columns.reasoning, "ORDINARY ASSISTANT TEXT".length + "REASONING CONTENT".length)
    })
})

// ===============================================================================================
// 3. Coverage and values (§2.6) - what an incomplete walk may and may not say
// ===============================================================================================

describe("CP-ctx-047 §2.6: an incomplete census reports its gap rather than a partial sum", () => {
    it("the unimplemented owning classes are NAMED, not silently omitted", () => {
        const result = walk([toolPart("c1", { a: 1 }, "BODY")])
        assert.deepEqual(
            [...result.incomplete].sort(),
            ["block-carrier", "callback-envelope", "callback-region"].sort(),
            "a caller rendering a grid must treat a non-empty `incomplete` as unavailable - " +
                "totalling the supported classes would present a bounded number for an " +
                "unbounded gap, which is the failure §2.2's positive-extraction rule prevents",
        )
    })

    it("known zero and unavailable are different answers", () => {
        // A scene with no regions at all still reports the class as INCOMPLETE, because this
        // stage cannot distinguish "none present" from "not walked". Saying `—` here would be a
        // complete-known-zero claim the walk has not earned.
        const result = walk([{ type: "text", id: "t1", text: "PROSE ONLY" }])
        assert.equal(baseColumnChars(result.units).regions, 0, "no region units were emitted")
        assert.ok(
            result.incomplete.includes("callback-region"),
            "but the class is still unavailable, not a known zero - the distinction §2.6 draws",
        )
    })

    it("unattributed text is disclosed separately, never folded into a base class", () => {
        const cyclic: any = { a: 1 }
        cyclic.self = cyclic
        const result = walk([toolPart("c1", cyclic, "BODY")])
        const base = baseColumnChars(result.units)
        assert.equal(result.unattributed.length, 1)
        assert.equal(
            base.tools,
            "BODY".length,
            "only the attributable result contributes; the unattributed input is NOT " +
                "silently assigned to `tools`",
        )
    })
})

// ===============================================================================================
// 4. `fixed` stays outside the census (§10.2)
// ===============================================================================================

describe("CP-ctx-047: the fixed tier is excluded from the census by construction", () => {
    it("no walked unit can reach the tier, so the two cannot double-count", () => {
        const result = walk([toolPart("c1", { a: 1 }, "BODY")])
        const base = baseColumnChars(result.units)
        const walked = result.units.reduce((n, u) => n + u.text.length, 0)
        assert.equal(
            base.user + base.assistant + base.reasoning + base.tools + base.regions + base.blocks,
            walked,
            "the columns total exactly the walked text and nothing else - `fixed` is a " +
                "separately based tier OUTSIDE the observed array, so it is excluded rather " +
                "than reported as an unexplained residual",
        )
    })
})

/**
 * WHAT THE REST OF §10.2's TABLE ACTUALLY TESTS - a finding about the CP, not a gap here.
 *
 * The table is introduced as the census's acceptance test, and roughly half of its rows test
 * surfaces the census does not own:
 *
 *   - `body-protected` contribution (S-protected Task input, raw S=0/C=1 vs S=1/C=0, bodyless
 *     under a compress anchor, block under prune-enabled vs compress-only, protected-tool vs
 *     file-pattern hold) is §5.2's AUTHORITY metric, computed from grants and policy, not from
 *     the composition walk;
 *   - live-vs-FIFO-evicted entries and `storage-only` vs `overflow-withheld` are §5.1 ADMISSION;
 *   - observation-available-vs-unavailable and eligibility-unknown-vs-none are §3.5's FOOTER;
 *   - the six-character CallID collision pair is D-11's fragment rule.
 *
 * Composition owns the five pairs above plus the two that need the snapshot-dependent channels
 * (retained callback envelope vs. managed region interior; withheld body vs. genuinely managed
 * body), which land with those channels.
 */

/**
 * AUDIT S1 — the non-text population, driven through the REAL WALK.
 *
 * The disclosure tests in `cp047-topology-observation` hand `nonText` to the observation builder,
 * which proves the two populations are reported independently but says nothing about whether the
 * walk ever COLLECTS one. That was the actual defect: a file part matched neither the `tool` branch
 * nor the `text`/`reasoning` branch and fell out of the walk entirely — no unit, no disclosure, no
 * `incomplete` marker. These drive `censusComposition` itself.
 */
describe("CP-ctx-047 audit S1 — the census collects non-text content without valuing it", () => {
    const filePart = (id: string, mime?: string): any => ({
        type: "file",
        id,
        messageID: "a1",
        sessionID: SES,
        ...(mime === undefined ? {} : { mime }),
        url: "data:image/png;base64,PAYLOAD-THAT-MUST-NEVER-BE-TOKENIZED",
    })

    it("collects a file part, carrying its identity and mime but never its payload", () => {
        const r = walk([filePart("p1", "image/png")])
        assert.equal(r.nonText.length, 1)
        assert.deepEqual(r.nonText[0], {
            messageId: "a1",
            partId: "p1",
            partType: "file",
            mime: "image/png",
        })
        // The URL/data payload is the one thing that must not be retained: §2.2 keeps a record, not
        // a transcript copy, and a base64 image is the worst possible thing to hold or tokenize.
        assert.equal(
            JSON.stringify(r.nonText[0]).includes("PAYLOAD-THAT-MUST-NEVER-BE-TOKENIZED"),
            false,
            "the record must carry the media KIND, never its bytes",
        )
    })

    it("mints NO unit for it, so it cannot enter the token grid", () => {
        const r = walk([filePart("p1", "image/png")])
        assert.equal(r.units.length, 0, "a part with no text must not be summed into a column")
        assert.equal(
            baseColumnChars(r.units).user + baseColumnChars(r.units).assistant + baseColumnChars(r.units).reasoning,
            0,
            "§2.6's claim is observable TEXT — a file part contributes none",
        )
    })

    it("does NOT mark the walk incomplete: one image must not blank an otherwise correct map", () => {
        // `incomplete` makes the WHOLE map render `unavailable`. Observing something the counter
        // does not price is not a failed walk, and conflating the two would make the map
        // unavailable far more often than anything is actually unknown.
        //
        // ASSERTED DIFFERENTIALLY, and the first draft here got it wrong in an instructive way: it
        // asserted `incomplete` was EMPTY, which failed because this harness supplies no
        // `activeBlocks` and no `callbacks`, so those classes are correctly "not walked". That is a
        // property of the fixture, not of file parts. Comparing the two walks isolates the only
        // thing this test is about — whether the file part ADDS anything.
        const without = walk([{ type: "text", id: "t0", messageID: "a1", text: "x" } as any])
        const withFile = walk([
            { type: "text", id: "t0", messageID: "a1", text: "x" } as any,
            filePart("p1", "image/png"),
        ])
        assert.deepEqual(
            [...withFile.incomplete].sort(),
            [...without.incomplete].sort(),
            "a file part must not make any class unwalked",
        )
    })

    it("a file part with no declared mime is still counted, without inventing one", () => {
        const r = walk([filePart("p2")])
        assert.equal(r.nonText.length, 1)
        assert.equal(Object.hasOwn(r.nonText[0], "mime"), false, "absent means absent, not guessed")
    })

    it("ENUMERATION GUARD: internal marker parts are not non-text CONTENT", () => {
        // The reason the branch enumerates `file` instead of catching every unmatched part in an
        // `else`. These reach the same walk and are not user-visible content; counting them would
        // report a figure that reads as attached media and is not, replacing one misstated
        // population with another.
        const r = walk([
            { type: "step-start", id: "s1", messageID: "a1" } as any,
            { type: "step-finish", id: "s2", messageID: "a1" } as any,
            { type: "toast", id: "t1", messageID: "a1" } as any,
        ])
        assert.equal(r.nonText.length, 0)
        assert.equal(r.units.length, 0)
    })

    it("CONTROL: text still mints prose, and the two populations coexist in one message", () => {
        // Proves the new branch did not swallow the text path — a `continue` in the wrong place
        // would silently stop prose being collected, and every non-text assertion above would
        // still pass.
        const r = walk([
            { type: "text", id: "t0", messageID: "a1", text: "REAL PROSE" } as any,
            filePart("p1", "image/png"),
        ])
        assert.equal(byChannel(r.units, "prose").length, 1)
        assert.equal(byChannel(r.units, "prose")[0].text, "REAL PROSE")
        assert.equal(r.nonText.length, 1)
    })
})
