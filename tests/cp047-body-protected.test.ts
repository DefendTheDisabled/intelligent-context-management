/**
 * CP-ctx-047 step 4b - `body-protected` (§5.2) over §5.1's composed admission.
 *
 * These are §10.2's confusable pairs, and they are the acceptance test rather than coverage: each
 * pair reads ALIKE to a naive implementation and must return OPPOSITE results. A census that
 * passes coverage tests and collapses a confusable pair is not built.
 *
 * Nine rows live here - §5.2's six body-protection rows and §5.1's three admission rows. The
 * remaining rows of the table belong to §3.5's footer and D-11's fragment rule, which are not this
 * module's surface.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    bodyProtectedUnits,
    bodyProtectedChars,
    bodyProtectedColumnApplies,
    type AdmissionInputs,
} from "../lib/messages/body-protected.js"
import { classifyOperation } from "../lib/messages/active-representation.js"
import { asyncRegionKey, classifyAsyncRegionOperation } from "../lib/messages/async-task-return.js"
import { regionGrantKey } from "../lib/messages/utils.js"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import type { Unit, UnitChannel } from "../lib/messages/context-observation.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

// --- fixtures ---------------------------------------------------------------------------------
// The module reads `active.kind`, `classifyOperation` reads `active.form`, and - since AUDIT B2 -
// `inputScrubReach` reads `canonicalPart.state.input` to resolve a scrub's MEMBER-level reach
// (5.2's "actual input values"). `address` is still unread, so it stays omitted rather than
// fabricated. A form that can yield `input-scrub` MUST supply its input here, or the fixture
// asserts a reach the scrub could not have performed.

const rawTerminal = (form: string, input?: Record<string, unknown>): any => ({
    kind: "raw-terminal",
    source: "raw",
    form,
    ...(input === undefined ? {} : { canonicalPart: { state: { input } } }),
})
const journalBody = (): any => ({
    kind: "journal-body",
    source: "extract-distill",
    form: "ordinary-completed",
    text: "active",
})
const journalPrune = (repr = "ordinary-stub"): any => ({
    kind: "journal-prune",
    source: "prune",
    representation: { kind: repr },
})
const journalPartRemoved = (): any => ({ kind: "journal-part-removed", source: "prune", form: "edit-completed" })
const externalBodyless = (reason: string): any => ({ kind: "external-bodyless", reason })

const unit = (
    channel: UnitChannel,
    text: string,
    owner: Partial<Unit["owner"]>,
    extra: Partial<Unit> = {},
): Unit =>
    ({
        owner: { messageId: "m1", ...owner },
        channel,
        text,
        managed: false,
        ...extra,
    }) as Unit

const CID = "call_abc123"
// CP-ctx-067 Part A: this file's subject is the column's PROTECTED relations, so the two
// managed-content relations are set on explicitly (they were hard-wired before Part A). The
// unprotected configurations have their own file, `cp067-protection-config.test.ts`.
const admission = (over: Partial<AdmissionInputs> = {}): AdmissionInputs => ({
    enabled: { prune: true, distill: true },
    active: new Map([[CID, rawTerminal("ordinary-completed")]]) as any,
    protectedTools: ["task"],
    ...LEGACY_MANAGED_PROTECTION,
    allPromoted: false,
    grants: new Set<string>(),
    toolNameFor: () => "task",
    ...over,
})

const charsIn = (units: readonly Unit[], inputs: AdmissionInputs): number =>
    bodyProtectedChars(units, inputs).chars

// --- FIXTURE GUARD ----------------------------------------------------------------------------

describe("FIXTURE GUARD - the operability matrix these rows assume", () => {
    it("raw ordinary-completed is SUPPORTED for both ops, reaching the result", () => {
        const a = rawTerminal("ordinary-completed")
        assert.deepEqual(classifyOperation(a, "prune"), { kind: "supported", transform: "stub" })
        assert.deepEqual(classifyOperation(a, "extract-distill"), {
            kind: "supported",
            transform: "replacement",
        })
    })

    it("question/error forms scrub the INPUT under prune and reject extract-distill", () => {
        for (const form of ["question-completed", "question-error", "ordinary-error"]) {
            const a = rawTerminal(form)
            assert.deepEqual(
                classifyOperation(a, "prune"),
                { kind: "supported", transform: "input-scrub" },
                `${form} prune`,
            )
            assert.equal(classifyOperation(a, "extract-distill").kind, "reject", `${form} ED`)
        }
    })

    it("edit/write forms are full-part-removal under prune only", () => {
        const a = rawTerminal("edit-completed")
        assert.deepEqual(classifyOperation(a, "prune"), {
            kind: "supported",
            transform: "full-part-removal",
        })
        assert.equal(classifyOperation(a, "extract-distill").kind, "reject")
    })

    it("journal-prune and journal-part-removed are IDEMPOTENT under prune, never supported", () => {
        assert.equal(classifyOperation(journalPrune(), "prune").kind, "idempotent")
        assert.equal(classifyOperation(journalPartRemoved(), "prune").kind, "idempotent")
    })

    it("external-bodyless rejects for both ops, on ONE row for both bodyless reasons", () => {
        for (const reason of ["overflow-withheld", "storage-only"]) {
            const a = externalBodyless(reason)
            assert.equal(classifyOperation(a, "prune").kind, "reject", reason)
            assert.equal(classifyOperation(a, "extract-distill").kind, "reject", reason)
        }
    })

    it("the REGION matrix is a separate one, and its bodyless arm is likewise total", () => {
        assert.equal(classifyAsyncRegionOperation({ kind: "bodyless" } as any, "prune").kind, "reject")
        assert.deepEqual(classifyAsyncRegionOperation({ kind: "raw", body: "b" } as any, "prune"), {
            kind: "supported",
            transform: "stub",
        })
    })
})

// --- §5.2 row 1 -------------------------------------------------------------------------------

describe("5.2 row 1 - raw S-protected Task: 20K input + 10K result contributes 10K, not 30K", () => {
    const input = unit("tool-input", "x".repeat(20000), { callId: CID }, { inputKey: "prompt" })
    const framing = unit("tool-input-framing", "{}", { callId: CID })
    const result = unit("tool-result", "y".repeat(10000), { callId: CID })

    it("counts the RESULT only - the call input is raw mass, not protected body reach", () => {
        assert.equal(charsIn([input, framing, result], admission()), 10000)
    })

    it("the confusable neighbour: an input-scrub form's affected units really ARE the input", () => {
        // The scrub must be able to REACH the member this unit names. A question-completed form
        // rewrites `questions` (withScrubbedQuestions) and nothing else, so naming the unit
        // `prompt` - as this fixture did before AUDIT B2 - asserted a pairing the producer cannot
        // emit, and passed only because reach was evaluated per channel rather than per member.
        const questions = unit("tool-input", "x".repeat(20000), { callId: CID }, { inputKey: "questions" })
        const inputs = admission({
            active: new Map([[CID, rawTerminal("question-completed", { questions: "x".repeat(20000) })]]) as any,
        })
        // prune reaches the input VALUES; extract-distill rejects the form entirely.
        assert.equal(charsIn([questions, framing, result], inputs), 20000)
    })

    it("AUDIT B2: the scrub does NOT reach a sibling member it leaves untouched", () => {
        const questions = unit("tool-input", "q".repeat(300), { callId: CID }, { inputKey: "questions" })
        const untouched = unit("tool-input", "z".repeat(20000), { callId: CID }, { inputKey: "other" })
        const inputs = admission({
            active: new Map([
                [CID, rawTerminal("question-completed", { questions: "q".repeat(300), other: "z".repeat(20000) })],
            ]) as any,
        })
        const members = bodyProtectedUnits([questions, untouched, framing, result], inputs).units
        assert.equal(members.has(questions), true, "the scrubbed member is reachable body")
        assert.equal(
            members.has(untouched),
            false,
            "5.2 counts a scrub's ACTUAL input values; counting every input value overstated this " +
                "column by every sibling member the scrub leaves alone",
        )
        assert.equal(charsIn([questions, untouched, framing, result], inputs), 300)
    })

    it("AUDIT B2: an ERROR form reaches every STRING member and no non-string one", () => {
        const msg = unit("tool-input", "m".repeat(400), { callId: CID }, { inputKey: "message" })
        const limit = unit("tool-input", "5", { callId: CID }, { inputKey: "limit" })
        const inputs = admission({
            active: new Map([[CID, rawTerminal("ordinary-error", { message: "m".repeat(400), limit: 5 })]]) as any,
        })
        const members = bodyProtectedUnits([msg, limit, framing], inputs).units
        assert.equal(members.has(msg), true, "withScrubbedErrorInputs replaces every string member")
        assert.equal(members.has(limit), false, "a non-string member is never rewritten")
    })

    it("and a scrub never reaches the framing spans between values", () => {
        const questions = unit("tool-input", "x".repeat(20000), { callId: CID }, { inputKey: "questions" })
        const inputs = admission({
            active: new Map([[CID, rawTerminal("question-completed", { questions: "x".repeat(20000) })]]) as any,
        })
        const members = bodyProtectedUnits([questions, framing, result], inputs).units
        assert.equal(members.has(framing), false)
    })
})

// --- §5.2 row 2 -------------------------------------------------------------------------------

describe("5.2 row 2 - raw S=0 body vs S=0 journal body without a re-refinement grant", () => {
    const result = unit("tool-result", "r".repeat(500), { callId: CID })
    // Same tool, same (empty) protection list: S=0 for both.
    const unprotected = { protectedTools: [] as string[], toolNameFor: () => "read" }

    it("raw body with S=0 is NOT body-protected", () => {
        const inputs = admission({
            ...unprotected,
            active: new Map([[CID, rawTerminal("ordinary-completed")]]) as any,
        })
        assert.equal(charsIn([result], inputs), 0)
    })

    it("journal body with S=0 STILL requires its re-refinement grant", () => {
        const inputs = admission({
            ...unprotected,
            active: new Map([[CID, journalBody()]]) as any,
        })
        assert.equal(charsIn([result], inputs), 500)
    })

    it("and the grant satisfies it", () => {
        const inputs = admission({
            ...unprotected,
            active: new Map([[CID, journalBody()]]) as any,
            grants: new Set([CID]),
        })
        assert.equal(charsIn([result], inputs), 0)
    })
})

// --- §5.2 row 3 -------------------------------------------------------------------------------

describe("5.2 row 3 - raw S=0/C=1 vs raw S=1/C=0", () => {
    const result = unit("tool-result", "r".repeat(300), { callId: CID })

    it("S=0/C=1 is NOT body-protected - a container hold is not body protection", () => {
        // C=1 is represented by its ABSENCE from this module's inputs: `compress.protectedTools`
        // is never read. S=0 because the tool name is not in the body list.
        const inputs = admission({ protectedTools: [], toolNameFor: () => "task" })
        assert.equal(charsIn([result], inputs), 0)
    })

    it("S=1/C=0 IS body-protected", () => {
        const inputs = admission({ protectedTools: ["task"], toolNameFor: () => "task" })
        assert.equal(charsIn([result], inputs), 300)
    })

    it("AdmissionInputs carries no compress list at all - the two reaches cannot be conflated", () => {
        assert.equal(Object.keys(admission()).includes("compressProtectedTools"), false)
    })
})

// --- §5.2 row 4 -------------------------------------------------------------------------------

describe("5.2 row 4 - bodyless / idempotent forms contribute nothing", () => {
    const result = unit("tool-result", "r".repeat(400), { callId: CID })

    it("external-bodyless contributes nothing even with the grant missing", () => {
        const inputs = admission({ active: new Map([[CID, externalBodyless("overflow-withheld")]]) as any })
        assert.equal(charsIn([result], inputs), 0)
    })

    it("journal-prune is IDEMPOTENT under prune and contributes nothing", () => {
        const inputs = admission({ active: new Map([[CID, journalPrune()]]) as any })
        assert.equal(charsIn([result], inputs), 0)
    })

    it("journal-part-removed contributes nothing", () => {
        const inputs = admission({ active: new Map([[CID, journalPartRemoved()]]) as any })
        assert.equal(charsIn([result], inputs), 0)
    })

    it("CONTRAST: the same unit on a supported form does contribute", () => {
        assert.equal(charsIn([result], admission()), 400)
    })

    it("STRUCTURAL: an idempotent classification carries no transform, so it reaches nothing", () => {
        // This is what ACTUALLY excludes idempotent forms. The module's `kind !== "supported"`
        // gate is deliberate defence-in-depth on top of it and is NOT independently killable:
        // flipping it to admit `idempotent` changes no outcome, because `reaches` has no arm for
        // an absent transform. Pinned here so that a future classification which gave
        // `idempotent` a transform would fail loudly instead of silently entering the column.
        const c = classifyOperation(journalPrune(), "prune")
        assert.equal(c.kind, "idempotent")
        assert.equal((c as any).transform, undefined)
    })
})

// --- §5.2 row 5 -------------------------------------------------------------------------------

describe("5.2 row 5 - block under prune-enabled vs compress-only", () => {
    const carrier = unit("block-carrier", "b".repeat(700), { blockId: 3 })

    it("prune enabled and the block grant missing: counted", () => {
        assert.equal(charsIn([carrier], admission()), 700)
    })

    it("the block grant is `block:<n>` in the ONE store, and satisfies it", () => {
        assert.equal(charsIn([carrier], admission({ grants: new Set(["block:3"]) })), 0)
    })

    it("prune DISABLED (distill only): a block has no extract-distill reach, so nothing counts", () => {
        const inputs = admission({ enabled: { prune: false, distill: true } })
        assert.equal(charsIn([carrier], inputs), 0)
    })

    it("allPromoted satisfies the block relation too", () => {
        assert.equal(charsIn([carrier], admission({ allPromoted: true })), 0)
    })
})

// --- §5.2 row 6 -------------------------------------------------------------------------------

describe("5.2 row 6 - protected-tool hold vs file-pattern hold", () => {
    const result = unit("tool-result", "r".repeat(600), { callId: CID })

    it("a protected-TOOL hold is in the column", () => {
        assert.equal(charsIn([result], admission({ protectedTools: ["task"], toolNameFor: () => "task" })), 600)
    })

    it("a file-pattern hold is NOT - it is a real hold, and not a missing grant", () => {
        // A file-held `read` whose tool name is not body-protected. It is ineligible for
        // management, and it is not body-protected: the column reports missing GRANT policy.
        const inputs = admission({ protectedTools: ["task"], toolNameFor: () => "read" })
        assert.equal(charsIn([result], inputs), 0)
    })

    it("the module takes no file-pattern input, so it cannot report one", () => {
        assert.equal(Object.keys(admission()).includes("protectedFilePatterns"), false)
    })
})

// --- §5.1 row 7 -------------------------------------------------------------------------------

describe("5.1 row 7 - all-tools vs compress-only: the column is OMITTED, not zero", () => {
    const result = unit("tool-result", "r".repeat(900), { callId: CID })

    it("all tools: the column applies and carries mass", () => {
        const inputs = admission()
        assert.equal(bodyProtectedColumnApplies(inputs), true)
        assert.equal(charsIn([result], inputs), 900)
    })

    it("compress-only: the column does NOT apply", () => {
        const inputs = admission({ enabled: { prune: false, distill: false } })
        assert.equal(bodyProtectedColumnApplies(inputs), false)
    })

    it("compress-only's total is zero - which is why a zero must never be RENDERED as one", () => {
        // The discriminator: an applicable column with genuinely no protected mass also totals 0.
        // Only `bodyProtectedColumnApplies` separates "inapplicable" from "none".
        const compressOnly = admission({ enabled: { prune: false, distill: false } })
        const applicableButEmpty = admission({ protectedTools: [], toolNameFor: () => "read" })
        assert.equal(charsIn([result], compressOnly), 0)
        assert.equal(charsIn([result], applicableButEmpty), 0)
        assert.notEqual(
            bodyProtectedColumnApplies(compressOnly),
            bodyProtectedColumnApplies(applicableButEmpty),
        )
    })
})

// --- §5.1 row 8 -------------------------------------------------------------------------------

describe("5.1 row 8 - live map entry vs FIFO-evicted tool-cache entry", () => {
    const result = unit("tool-result", "r".repeat(250), { callId: CID })
    // Eviction: `toolParameters` dropped the entry, so the tool NAME is unavailable.
    const evicted = { toolNameFor: () => undefined }

    it("live entry, protected name: decided IN", () => {
        const m = bodyProtectedUnits([result], admission())
        assert.equal(m.units.has(result), true)
        assert.equal(m.unknown.size, 0)
    })

    it("evicted raw-terminal: membership is UNKNOWN, not silently 'not protected'", () => {
        const m = bodyProtectedUnits([result], admission({ ...evicted }))
        assert.equal(m.units.has(result), false)
        assert.equal(m.unknown.has(result), true)
    })

    it("and the total is therefore reported as membership-unknown", () => {
        const total = bodyProtectedChars([result], admission({ ...evicted }))
        assert.equal(total.membershipUnknown, true)
    })

    it("evicted JOURNAL body: still fully decided - its relation never reads the tool name", () => {
        const m = bodyProtectedUnits(
            [result],
            admission({ ...evicted, active: new Map([[CID, journalBody()]]) as any }),
        )
        assert.equal(m.units.has(result), true)
        assert.equal(m.unknown.size, 0)
    })

    it("an evicted entry no operation reaches is decided OUT, never unknown", () => {
        const input = unit("tool-input", "i".repeat(100), { callId: CID }, { inputKey: "k" })
        // ordinary-completed reaches the result only, so the input is out on the form gate.
        const m = bodyProtectedUnits([input], admission({ ...evicted }))
        assert.equal(m.units.has(input), false)
        assert.equal(m.unknown.has(input), false)
    })

    // CP-ctx-067 Part A §A3.2 — with an EMPTY body list no tool name can be protected, so an
    // evicted raw output is decidably OUT. The paired case above (S = ["task"]) stays unknown,
    // which is what makes this one discriminate rather than pass by never reaching the name.
    it("CP-ctx-067: evicted raw-terminal with an empty body list is decided OUT, not unknown", () => {
        const m = bodyProtectedUnits([result], admission({ ...evicted, protectedTools: [] }))
        assert.equal(m.units.has(result), false)
        assert.equal(m.unknown.has(result), false)
        const total = bodyProtectedChars([result], admission({ ...evicted, protectedTools: [] }))
        assert.equal(total.membershipUnknown, false, "the column cannot render partial for it")
    })

    it("CP-ctx-067: an evicted journal body with an empty list is still IN while the key is on", () => {
        const m = bodyProtectedUnits(
            [result],
            admission({ ...evicted, protectedTools: [], active: new Map([[CID, journalBody()]]) as any }),
        )
        assert.equal(m.units.has(result), true)
        assert.equal(m.unknown.size, 0)
    })
})

// --- §5.1 row 9 -------------------------------------------------------------------------------

describe("5.1 row 9 - storage-only vs overflow-withheld", () => {
    // TWO IDENTITIES, MINTED BY THE REAL PRODUCERS - and that is the repair.
    //
    // This block previously used ONE literal, `"region:k"`, for the census key AND the grant key.
    // The module read the grant store with the census key, which in production never matches; the
    // fixture used the same string for both, so the pair agreed and stayed green while the
    // relation was broken. A fixture that cannot express a difference cannot test for it. Minting
    // each with its own producer makes a wrong-domain grant a WRITEABLE, FAILING case, which the
    // negative below now occupies.
    const REGION_TARGET = {
        kind: "async-task-return-region" as const,
        parentMessageId: "msg_callback",
        partId: "prt_callback",
        region: "task_result" as const,
    }
    const CENSUS_KEY = asyncRegionKey(REGION_TARGET)
    const GRANT_KEY = regionGrantKey("msg_callback", "prt_callback", "task_result")

    const interior = unit("callback-region", "i".repeat(800), { regionKey: CENSUS_KEY })
    const envelope = unit("callback-envelope", "e".repeat(50), { regionKey: CENSUS_KEY })
    const rawRegion = () => new Map([[CENSUS_KEY, { kind: "raw", body: "b" } as any]])

    it("FIXTURE GUARD - the two region identities are genuinely different strings", () => {
        assert.notEqual(CENSUS_KEY, GRANT_KEY)
        assert.equal(GRANT_KEY.startsWith("region:"), true)
        // The census key is the canonical-JSON supersession form, not the grant form.
        assert.equal(CENSUS_KEY.startsWith("region:"), false)
    })

    it("a raw region with its grant missing is counted, on the interior only", () => {
        const inputs = admission({ regionActive: rawRegion() })
        const m = bodyProtectedUnits([interior, envelope], inputs)
        assert.equal(m.units.has(interior), true)
        assert.equal(m.units.has(envelope), false)
    })

    it("BOTH bodyless reasons yield the same answer - they share one matrix row", () => {
        for (const reason of ["overflow-withheld", "storage-only"]) {
            const inputs = admission({
                regionActive: new Map([[CENSUS_KEY, { kind: "bodyless", reason } as any]]),
            })
            assert.equal(charsIn([interior], inputs), 0, reason)
        }
    })

    it("the region grant satisfies it, asked in the CENSUS key domain", () => {
        const inputs = admission({
            regionActive: rawRegion(),
            regionGrants: new Set([CENSUS_KEY]),
        })
        assert.equal(charsIn([interior], inputs), 0)
    })

    it("a grant in the GRANT-KEY domain does NOT satisfy it - the caller must convert", () => {
        // The defect, as a test. `promotedCallIds` holds `GRANT_KEY` for a promoted region, and
        // handing that set to this module unconverted leaves every lookup missing. The adapter
        // converts at the boundary precisely so this case cannot arise in production.
        const inputs = admission({
            regionActive: rawRegion(),
            regionGrants: new Set([GRANT_KEY]),
        })
        assert.equal(charsIn([interior], inputs), 800)
    })

    it("the legacy `grants` set is NOT consulted for regions, in either domain", () => {
        for (const key of [CENSUS_KEY, GRANT_KEY]) {
            const inputs = admission({ regionActive: rawRegion(), grants: new Set([key]) })
            assert.equal(charsIn([interior], inputs), 800, key)
        }
    })

    it("allPromoted satisfies the region relation without any key", () => {
        const inputs = admission({ regionActive: rawRegion(), allPromoted: true })
        assert.equal(charsIn([interior], inputs), 0)
    })

    it("a raw region is NOT counted when `task` is absent from the body list", () => {
        // The protected-NAME relation, which this arm previously skipped entirely: every supported
        // raw region was counted whatever the body list said, reporting ordinary manageable mass
        // under the protected column.
        const inputs = admission({ regionActive: rawRegion(), protectedTools: [] })
        assert.equal(charsIn([interior], inputs), 0)
    })

    it("a journal-body region needs a grant even when `task` is NOT protected", () => {
        // The second relation, and it does not consult the name - the same asymmetry
        // `toolGrantMissing` carries for journal bodies.
        const journal = new Map([[CENSUS_KEY, { kind: "journal-body", body: "b" } as any]])
        assert.equal(charsIn([interior], admission({ regionActive: journal, protectedTools: [] })), 800)
        assert.equal(
            charsIn(
                [interior],
                admission({
                    regionActive: journal,
                    protectedTools: [],
                    regionGrants: new Set([CENSUS_KEY]),
                }),
            ),
            0,
        )
    })

    it("a region with no observed form contributes nothing rather than defaulting IN", () => {
        assert.equal(charsIn([interior], admission({ regionActive: new Map() })), 0)
    })

    it("an ABSENT map is undecided, not a zero - supplying is what marks the class walked", () => {
        // `new Map()` above is "walked, none found". `undefined` is "not walked", and the two are
        // different claims: reporting the second as a zero asserts nothing is protected at exactly
        // the moment there is no evidence to say so. `membershipUnknown` makes the surface render
        // `partial` instead of a false total.
        const inputs = admission({ regionActive: undefined })
        const m = bodyProtectedUnits([interior], inputs)
        assert.equal(m.units.has(interior), false)
        assert.equal(m.unknown.has(interior), true)
        assert.equal(bodyProtectedChars([interior], inputs).membershipUnknown, true)
        // And the walked-but-empty case must NOT be undecided, or the distinction is lost.
        assert.equal(bodyProtectedChars([interior], admission({ regionActive: new Map() })).membershipUnknown, false)
    })

    it("an envelope is excluded even when it carries a callId", () => {
        // What this pins, stated exactly, because the obvious claim would be wrong. The module's
        // explicit `callback-envelope` early-continue is REDUNDANT BY CONSTRUCTION and no test
        // can kill it: with the guard removed, an envelope unit falls through to the tool branch
        // and is still excluded by `reaches`, which returns true only for `tool-*` channels. That
        // holds whether or not the owner carries a callId, which this shape demonstrates.
        // So the guard is documentation plus a second line that would only become load-bearing if
        // `reaches` ever gained a permissive arm - and THAT is what this test would catch.
        const envWithCall = unit("callback-envelope", "e".repeat(50), {
            regionKey: CENSUS_KEY,
            callId: CID,
        })
        const inputs = admission({ regionActive: rawRegion() })
        assert.equal(bodyProtectedUnits([envWithCall], inputs).units.has(envWithCall), false)
    })
})

// --- §10.2's eight capability combinations ----------------------------------------------------

describe("10.2 - all eight distill x prune x compress combinations, via resolveManagementCapabilities", () => {
    const result = unit("tool-result", "r".repeat(100), { callId: CID })

    const capsFor = (
        prune: boolean,
        distill: boolean,
        compress: boolean,
        hostDeny: string[] = [],
    ) => {
        const config: any = deepCloneConfig(defaultConfig)
        config.tools.prune.permission = prune ? "allow" : "deny"
        config.tools.distill.permission = distill ? "allow" : "deny"
        config.tools.compress.permission = compress ? "allow" : "deny"
        config.hostPermissions = { agentToolPermissions: new Map([["a", { deny: hostDeny }]]) }
        return resolveManagementCapabilities({ agentName: "a" } as any, config)
    }

    for (const p of [true, false]) {
        for (const d of [true, false]) {
            for (const c of [true, false]) {
                it(`prune=${p} distill=${d} compress=${c}`, () => {
                    const caps = capsFor(p, d, c)
                    assert.equal(caps.prune, p)
                    assert.equal(caps.distill, d)
                    assert.equal(caps.compress, c)
                    const inputs = admission({ enabled: { prune: caps.prune, distill: caps.distill } })
                    // The column applies iff a BODY tool exists - compress never makes it apply.
                    assert.equal(bodyProtectedColumnApplies(inputs), p || d)
                    assert.equal(charsIn([result], inputs), p || d ? 100 : 0)
                })
            }
        }
    }

    it("host deny is equivalent to config deny, and raw config alone would miss it", () => {
        const configAllowsAll = capsFor(true, true, true, ["prune", "extract-distill"])
        assert.equal(configAllowsAll.prune, false)
        assert.equal(configAllowsAll.distill, false)
        const inputs = admission({
            enabled: { prune: configAllowsAll.prune, distill: configAllowsAll.distill },
        })
        assert.equal(bodyProtectedColumnApplies(inputs), false)
    })

    it("compress-only via host deny still omits the column", () => {
        const caps = capsFor(true, true, true, ["prune", "extract-distill"])
        assert.equal(caps.compress, true)
        assert.equal(bodyProtectedColumnApplies({ ...admission(), enabled: caps }), false)
    })
})

// --- union / dedup ----------------------------------------------------------------------------

describe("5.2 - the union deduplicates across overlapping reaches", () => {
    it("prune and extract-distill both reach an ordinary result; it is counted ONCE", () => {
        const result = unit("tool-result", "r".repeat(1000), { callId: CID })
        assert.equal(charsIn([result], admission()), 1000)
        const m = bodyProtectedUnits([result], admission())
        assert.equal(m.units.size, 1)
    })

    it("prose never enters the column - no body operation reaches it", () => {
        const prose = unit("assistant-text", "p".repeat(5000), { partId: "p1" })
        assert.equal(charsIn([prose], admission()), 0)
    })
})
